import {
  RawComment,
  DeduplicationMode,
  DeduplicationResult,
  ContestParticipant,
  DuplicateRecord,
  KeywordMatchType,
} from '../types.js';

const INVISIBLE_CHARS_RE = /[\u200B\u200C\u2060\u00AD\uFEFF]/g;

type CompiledKeywordMatcher =
  | { type: 'literal'; value: string }
  | { type: 'regex'; regex: RegExp };

export class DeduplicationService {
  /**
   * Заменяет межсловные дефисы и тире на пробел ("Иван-поле" -> "Иван поле")
   * и схлопывает множественные пробелы/переносы строк
   */
  private normalizeInterWordSeparators(text: string): string {
    return text
      .replace(/(?<=[\p{L}\p{N}])\s*[-–—\u2212]+\s*(?=[\p{L}\p{N}])/gu, ' ')
      .replace(/\s+/g, ' ');
  }

  /**
   * Очищает строку от концевых и начальных знаков препинания, кавычек, многоточий и пробелов
   * Поддерживает Unicode нормализацию (NFC) и замену буквы ё -> е (Defect 4.1 & 4.2)
   */
  public cleanText(text: string): string {
    if (!text || typeof text !== 'string') return '';
    const trimmed = text
      .normalize('NFC')
      .replace(/ё/g, 'е')
      .replace(/Ё/g, 'е')
      .replace(INVISIBLE_CHARS_RE, '')
      .trim()
      .replace(
        /^[\s!?,.:;«»"“”‘’'—–\-\u2212…/\\()\[\]{}#*~`]+|[\s!?,.:;«»"“”‘’'—–\-\u2212…/\\()\[\]{}#*~`]+$/gu,
        ''
      );
    return this.normalizeInterWordSeparators(trimmed).toLowerCase();
  }

  /**
   * Нормализует произвольный текст комментария для поиска (NFC, ё -> е, межсловные дефисы -> пробел, lowercase)
   */
  private normalizeForSearch(text: string): string {
    if (!text || typeof text !== 'string') return '';
    const base = text
      .normalize('NFC')
      .replace(/ё/g, 'е')
      .replace(/Ё/g, 'е')
      .replace(INVISIBLE_CHARS_RE, '');
    return this.normalizeInterWordSeparators(base).toLowerCase();
  }

  /**
   * Компилирует матчеры ключевых слов с учетом Unicode word boundaries один раз на запуск
   */
  private compileKeywordMatchers(cleanKeywords: string[]): CompiledKeywordMatcher[] {
    return cleanKeywords.map((cleanKeyword) => {
      if (!/[\p{L}\p{N}]/u.test(cleanKeyword)) {
        return { type: 'literal', value: cleanKeyword };
      }
      const escapedWord = cleanKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return {
        type: 'regex',
        regex: new RegExp(`(^|[^\\p{L}\\p{N}])${escapedWord}([^\\p{L}\\p{N}]|$)`, 'u'),
      };
    });
  }

  private matchesAnyCompiledKeyword(text: string, matchers: CompiledKeywordMatcher[]): boolean {
    return matchers.some((matcher) =>
      matcher.type === 'literal' ? text.includes(matcher.value) : matcher.regex.test(text)
    );
  }

  private formatKeywordList(keywords?: string[]): string {
    if (!keywords || keywords.length === 0) return '';
    if (keywords.length <= 5) return keywords.join(' / ');
    return `${keywords.slice(0, 5).join(' / ')} и др.`;
  }

  private getSafeTimestamp(date: Date | unknown): number {
    if (date instanceof Date) {
      const t = date.getTime();
      return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
    }
    if (typeof date === 'number' || typeof date === 'string') {
      const t = new Date(date).getTime();
      return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
    }
    return Number.MAX_SAFE_INTEGER;
  }

  private compareCommentIds(idA?: string, idB?: string): number {
    if (idA === idB) return 0;
    if (idA !== undefined && idB === undefined) return -1;
    if (idA === undefined && idB !== undefined) return 1;
    if (idA === undefined || idB === undefined) return 0;

    const isNumA = /^\d+$/.test(idA);
    const isNumB = /^\d+$/.test(idB);
    if (isNumA && isNumB) {
      const bigA = BigInt(idA);
      const bigB = BigInt(idB);
      return bigA < bigB ? -1 : bigA > bigB ? 1 : 0;
    }
    if (isNumA !== isNumB) {
      return isNumA ? -1 : 1;
    }
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  }

  private compareCommentsChronologically(a: RawComment, b: RawComment): number {
    const ta = this.getSafeTimestamp(a.createdAt);
    const tb = this.getSafeTimestamp(b.createdAt);
    if (ta !== tb) {
      return ta < tb ? -1 : 1;
    }
    return this.compareCommentIds(a.commentId, b.commentId);
  }

  /**
   * Выполняет хронологическую сортировку, фильтрацию по списку кодовых слов, дедупликацию и присвоение номеров
   */
  public processComments(
    rawComments: RawComment[],
    mode: DeduplicationMode = 'first_wins',
    includeReplies: boolean = false,
    keywords?: string[],
    keywordMatchType: KeywordMatchType = 'exact'
  ): DeduplicationResult {
    // Очищаем и оставляем только непустые кодовые слова (с fallback для чисто пунктуационных ключей)
    const cleanKeywords = keywords
      ? keywords
          .map((k) => {
            const cleaned = this.cleanText(k);
            if (cleaned.length > 0) return cleaned;
            return k
              .normalize('NFC')
              .replace(INVISIBLE_CHARS_RE, '')
              .trim()
              .toLowerCase();
          })
          .filter((k) => k.length > 0)
      : [];

    const hasKeywords = cleanKeywords.length > 0;
    const exactKeywordSet = hasKeywords ? new Set<string>(cleanKeywords) : null;
    const keywordMatchers = hasKeywords ? this.compileKeywordMatchers(cleanKeywords) : [];
    const keywordsLabel = this.formatKeywordList(keywords);

    // 1. Фильтруем ответы в ветках, если они отключены
    const filteredComments = includeReplies
      ? rawComments
      : rawComments.filter((c) => !c.isReply);

    // 1b. Удаляем дубликаты по непустому commentId (на случай пересечения страниц пагинации)
    const seenCommentIds = new Set<string>();
    const uniqueFilteredComments = filteredComments.filter((c) => {
      const id = typeof c.commentId === 'string' ? c.commentId.trim() : '';
      if (!id) return true;
      if (seenCommentIds.has(id)) return false;
      seenCommentIds.add(id);
      return true;
    });

    // 2. Сортируем все комментарии строго по времени публикации (хронологически, с защитой от Invalid Date)
    const sortedComments = [...uniqueFilteredComments].sort((a, b) =>
      this.compareCommentsChronologically(a, b)
    );

    // 3. Группируем комментарии по уникальному идентификатору автора (userId)
    const userCommentsMap = new Map<string, RawComment[]>();
    for (const comment of sortedComments) {
      const existing = userCommentsMap.get(comment.userId) || [];
      existing.push(comment);
      userCommentsMap.set(comment.userId, existing);
    }

    const winningComments: RawComment[] = [];
    const duplicates: DuplicateRecord[] = [];

    for (const [, userComments] of userCommentsMap.entries()) {
      const author = userComments[0];
      const commentCount = userComments.length;

      // Если задан список кодовых слов
      let eligibleComments = userComments;
      if (hasKeywords) {
        if (keywordMatchType === 'exact') {
          // Строгий режим: комментарий должен быть в точности равен ОДНОМУ из слов списка
          eligibleComments = userComments.filter((c) => {
            const cleaned = this.cleanText(c.commentText);
            const candidate =
              cleaned.length > 0
                ? cleaned
                : c.commentText
                    .normalize('NFC')
                    .replace(INVISIBLE_CHARS_RE, '')
                    .trim()
                    .toLowerCase();
            return candidate.length > 0 && exactKeywordSet!.has(candidate);
          });

          if (eligibleComments.length === 0) {
            // Проверяем, встречалось ли хоть одно слово среди другого текста
            const containsAny = userComments.some((c) => {
              const normalized = this.normalizeForSearch(c.commentText);
              return this.matchesAnyCompiledKeyword(normalized, keywordMatchers);
            });

            const reason = containsAny
              ? `Содержит лишний текст (требовалось строго одно из кодовых слов: ${keywordsLabel})`
              : `Не содержит ни одного из кодовых слов (${keywordsLabel})`;

            duplicates.push({
              userId: author.userId,
              username: author.username,
              profileUrl: author.profileUrl,
              totalComments: commentCount,
              reason,
              comments: userComments.map((c) => ({
                text: c.commentText,
                createdAt: c.createdAt,
              })),
            });
            continue;
          }
        } else {
          // Мягкий режим: любое из слов списка может быть в любом месте текста с учетом границ слов
          eligibleComments = userComments.filter((c) => {
            const normalized = this.normalizeForSearch(c.commentText);
            return this.matchesAnyCompiledKeyword(normalized, keywordMatchers);
          });

          if (eligibleComments.length === 0) {
            duplicates.push({
              userId: author.userId,
              username: author.username,
              profileUrl: author.profileUrl,
              totalComments: commentCount,
              reason: `Не содержит ни одного из кодовых слов (${keywordsLabel})`,
              comments: userComments.map((c) => ({
                text: c.commentText,
                createdAt: c.createdAt,
              })),
            });
            continue;
          }
        }
      }

      const firstValidComment = eligibleComments[0];
      const entriesCount = hasKeywords ? eligibleComments.length : commentCount;

      if (entriesCount === 1) {
        // Честный единственный подходящий комментарий
        winningComments.push(firstValidComment);
      } else {
        // Участник оставил несколько подходящих комментариев
        if (mode === 'first_wins') {
          // Засчитываем только первый подходящий комментарий
          winningComments.push(firstValidComment);

          // Остальные комментарии отправляем в отчет о дубликатах
          const reason =
            hasKeywords && commentCount !== entriesCount
              ? `Оставлено ${entriesCount} подходящих коммент. из ${commentCount} (учтен только 1-й, остальные ${entriesCount - 1} отсеяны)`
              : `Оставлено ${commentCount} коммент. (учтен только 1-й, остальные ${commentCount - 1} отсеяны)`;

          duplicates.push({
            userId: author.userId,
            username: author.username,
            profileUrl: author.profileUrl,
            totalComments: commentCount,
            reason,
            comments: userComments.map((c) => ({
              text: c.commentText,
              createdAt: c.createdAt,
            })),
          });
        } else {
          // Режим 'disqualify': нарушитель дисквалифицирован за накрутку
          const reason =
            hasKeywords && commentCount !== entriesCount
              ? `Дисквалифицирован: оставлено ${entriesCount} подходящих комментариев из ${commentCount} (накрутка)`
              : `Дисквалифицирован: оставлено ${commentCount} комментариев (накрутка)`;

          duplicates.push({
            userId: author.userId,
            username: author.username,
            profileUrl: author.profileUrl,
            totalComments: commentCount,
            reason,
            comments: userComments.map((c) => ({
              text: c.commentText,
              createdAt: c.createdAt,
            })),
          });
        }
      }
    }

    // 4. Сортируем победившие комментарии хронологически по их winning createdAt и присваиваем номера 1..N
    winningComments.sort((a, b) => {
      const cmp = this.compareCommentsChronologically(a, b);
      if (cmp !== 0) return cmp;
      return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
    });

    const participants: ContestParticipant[] = winningComments.map((comment, idx) => ({
      number: idx + 1,
      userId: comment.userId,
      username: comment.username,
      profileUrl: comment.profileUrl,
      commentText: comment.commentText,
      createdAt: comment.createdAt,
    }));

    return {
      participants,
      duplicates,
      totalRawComments: rawComments.length,
      uniqueAuthorsCount: userCommentsMap.size,
      keywordFilter: hasKeywords ? keywords : undefined,
      keywordMatchType: hasKeywords ? keywordMatchType : undefined,
    };
  }
}

export const deduplicator = new DeduplicationService();
