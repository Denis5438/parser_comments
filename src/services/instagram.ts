import axios from 'axios';
import { RawComment, ScrapingOptions } from '../types.js';
import { config } from '../config.js';

const RESERVED_SHORTCODE_SEGMENTS = new Set([
  'audio',
  'videos',
  'effects',
  'tags',
  'locations',
  'hashtag',
  'explore',
  'create',
  'login',
  'accounts',
  'stories',
  'share',
]);

const MAX_PAGE_RETRIES = 3;
const REQUEST_PACING_MS = 400;

const SOFT_BLOCK_KEYWORDS = [
  'feedback_required',
  'sentry_block',
  'user_has_logged_out',
  'please wait a few minutes',
  'spam',
] as const;

export class InstagramScraper {
  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      const err: any = new Error('Сбор комментариев Instagram отменён.');
      err.name = 'AbortError';
      throw err;
    }
  }

  private parseRetryAfterMs(headers: any): number | null {
    const raw = headers?.['retry-after'] ?? headers?.['Retry-After'];
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw).trim();
    if (/^\d+(\.\d+)?$/.test(str)) {
      const ms = Math.round(Number(str) * 1000);
      return Number.isFinite(ms) ? Math.max(0, Math.min(ms, 30000)) : null;
    }
    const parsedDate = Date.parse(str);
    if (!Number.isNaN(parsedDate)) {
      const delta = parsedDate - Date.now();
      return Math.max(0, Math.min(delta, 30000));
    }
    return null;
  }

  private parseCreatedAt(rawCreatedAt: unknown, baseNow: number): Date {
    if (rawCreatedAt === undefined || rawCreatedAt === null || rawCreatedAt === '') {
      return new Date(baseNow);
    }
    const num = typeof rawCreatedAt === 'number' ? rawCreatedAt : Number(rawCreatedAt);
    if (Number.isFinite(num) && num > 0) {
      const d = new Date(num * 1000);
      if (!Number.isNaN(d.getTime())) {
        return d;
      }
    }
    return new Date(baseNow);
  }

  private buildAuthGuidance(context: string): string {
    if (config.instagramSessionId) {
      return `${context} Возможно, указанный INSTAGRAM_SESSION_ID устарел или истёк — обновите его в файле .env.`;
    }
    return `${context} Укажите INSTAGRAM_SESSION_ID в файле .env для авторизованного сбора.`;
  }

  private detectSoftBlock(payload: any): string | null {
    if (!payload || typeof payload !== 'object') return null;
    if (payload.spam === true) return 'spam';
    const combined = [
      payload.message,
      payload.error_type,
      payload.feedback_title,
      payload.feedback_message,
    ]
      .filter((v) => typeof v === 'string')
      .join(' ')
      .toLowerCase();

    for (const kw of SOFT_BLOCK_KEYWORDS) {
      if (combined.includes(kw)) {
        return kw;
      }
    }
    return null;
  }
  /**
   * Преобразует короткий код (shortcode) Инстаграма в числовой Media ID
   */
  public shortcodeToMediaId(shortcode: string): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let id = BigInt(0);
    for (let i = 0; i < shortcode.length; i++) {
      const char = shortcode[i];
      const index = alphabet.indexOf(char);
      if (index === -1) continue;
      id = id * BigInt(64) + BigInt(index);
    }
    return id.toString();
  }

  private isInstagramHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return (
      host === 'instagram.com' ||
      host.endsWith('.instagram.com') ||
      host === 'instagr.am' ||
      host.endsWith('.instagr.am')
    );
  }

  /**
   * Извлекает shortcode из прямой ссылки на публикацию/Reels Instagram
   */
  public extractShortcode(url: string): string | null {
    try {
      const parsed = new URL(url.trim());
      if (!this.isInstagramHost(parsed.hostname)) {
        return null;
      }

      const pathname = parsed.pathname;
      if (/^\/share(?:\/|$)/i.test(pathname)) {
        return null;
      }

      const match = pathname.match(/^\/(?:[^/]+\/)?(p|reels?|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/i);
      if (!match) {
        return null;
      }

      const code = match[2];
      if (RESERVED_SHORTCODE_SEGMENTS.has(code.toLowerCase())) {
        return null;
      }

      return code;
    } catch {
      return null;
    }
  }

  /**
   * Асинхронно определяет shortcode, разворачивая мобильные ссылки /share/... по редиректам
   */
  public async resolveShortcode(url: string, signal?: AbortSignal): Promise<string | null> {
    const direct = this.extractShortcode(url);
    if (direct) {
      return direct;
    }

    let parsed: URL;
    try {
      parsed = new URL(url.trim());
    } catch {
      return null;
    }

    if (!this.isInstagramHost(parsed.hostname)) {
      return null;
    }

    const isShareOrShortLink =
      /^\/share(?:\/|$)/i.test(parsed.pathname) ||
      parsed.hostname.toLowerCase().endsWith('instagr.am');
    if (!isShareOrShortLink) {
      return null;
    }

    this.throwIfAborted(signal);
    try {
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8',
      };
      if (config.instagramSessionId) {
        headers['Cookie'] = `sessionid=${config.instagramSessionId};`;
      }

      const res = await axios.get(parsed.toString(), {
        headers,
        timeout: 15000,
        maxRedirects: 5,
        signal,
      });

      const finalUrl = res.request?.res?.responseUrl || res.headers?.location || res.config?.url;
      if (typeof finalUrl === 'string') {
        const resolved = this.extractShortcodeFromRedirectTarget(finalUrl);
        if (resolved) {
          return resolved;
        }
      }

      if (typeof res.data === 'string') {
        const canonicalMatch =
          res.data.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ||
          res.data.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i);
        if (canonicalMatch?.[1]) {
          return this.extractShortcodeFromRedirectTarget(canonicalMatch[1]);
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
        this.throwIfAborted(signal);
      }
      const redirectLocation = err?.response?.headers?.location;
      if (typeof redirectLocation === 'string') {
        return this.extractShortcodeFromRedirectTarget(redirectLocation);
      }
      const status = err?.response?.status || err?.status;
      if (status === 429) {
        const rateErr: any = new Error(
          'Instagram временно ограничил запросы при раскрытии ссылки (HTTP 429 Too Many Requests). Повторите попытку позже.'
        );
        rateErr.status = 429;
        throw rateErr;
      }
      if (!err?.response || (typeof status === 'number' && status >= 500)) {
        const netErr: any = new Error(
          `Ошибка сети при раскрытии короткой ссылки Instagram: ${err?.message || err}`
        );
        if (status) netErr.status = status;
        if (err?.code) netErr.code = err.code;
        throw netErr;
      }
    }

    return null;
  }

  private extractShortcodeFromRedirectTarget(targetUrl: string): string | null {
    const direct = this.extractShortcode(targetUrl);
    if (direct) return direct;
    try {
      const parsed = new URL(targetUrl);
      const nextParam = parsed.searchParams.get('next');
      if (nextParam) {
        const nextUrl = nextParam.startsWith('http')
          ? nextParam
          : `https://www.instagram.com${nextParam.startsWith('/') ? '' : '/'}${nextParam}`;
        return this.extractShortcode(nextUrl);
      }
    } catch {}
    return null;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'User-Agent':
        'Instagram 278.0.0.19.115 (iPhone14,3; iOS 16_5; ru_RU; ru-RU; scale=3.00; 1284x2778; 475283402) AppleWebKit/420+',
      'X-IG-App-ID': '936619743392459',
      Accept: '*/*',
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8',
    };

    if (config.instagramSessionId) {
      headers['Cookie'] = `sessionid=${config.instagramSessionId};`;
    }

    return headers;
  }

  private async requestInstagramApi(
    apiUrl: string,
    params: Record<string, string | boolean>,
    headers: Record<string, string>,
    requestState: { count: number },
    getCollectedCount: () => number,
    signal?: AbortSignal
  ): Promise<any> {
    for (let attempt = 0; attempt <= MAX_PAGE_RETRIES; attempt++) {
      this.throwIfAborted(signal);
      try {
        if (requestState.count > 0) {
          await new Promise((resolve) => setTimeout(resolve, REQUEST_PACING_MS));
        }
        requestState.count++;

        const res = await axios.get(apiUrl, {
          params,
          headers,
          timeout: 15000,
          signal,
        });

        const data = res.data;

        // Отвергаем любые не-JSON / HTML / строковые ответы
        if (typeof data !== 'object' || data === null || Array.isArray(data)) {
          const textLower = typeof data === 'string' ? data.toLowerCase() : '';
          if (
            textLower.includes('<html') ||
            textLower.includes('<!doctype') ||
            textLower.includes('login')
          ) {
            const loginErr: any = new Error(
              this.buildAuthGuidance(
                'Инстаграм ограничил доступ к этой публикации (требуется вход в аккаунт).'
              )
            );
            loginErr.isNonRetryable = true;
            throw loginErr;
          }
          throw new Error(
            'Инстаграм вернул некорректный ответ вместо JSON (возможна блокировка или ограничение частоты запросов).'
          );
        }

        if (data.status === 'fail') {
          const softBlock = this.detectSoftBlock(data);
          if (softBlock) {
            const blockErr: any = new Error(
              `Инстаграм временно ограничил активность или запросил проверку (${softBlock}). ` +
                'Повторы остановлены, чтобы не рисковать блокировкой аккаунта. Попробуйте позже.'
            );
            blockErr.isNonRetryable = true;
            blockErr.status = 429;
            throw blockErr;
          }

          const msgLower = String(data.message || '').toLowerCase();
          const failErr: any = new Error(
            this.buildAuthGuidance(
              `Инстаграм отклонил запрос (${data.message || 'требуется авторизация'}).`
            )
          );
          if (
            data.require_login ||
            msgLower.includes('login') ||
            msgLower.includes('checkpoint') ||
            msgLower.includes('challenge')
          ) {
            failErr.isNonRetryable = true;
          }
          throw failErr;
        }

        return data;
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
          this.throwIfAborted(signal);
        }

        const status = err?.response?.status || err?.status;
        const softBlock = this.detectSoftBlock(err?.response?.data);
        if (softBlock) {
          const blockErr: any = new Error(
            `Инстаграм временно ограничил активность или запросил проверку (${softBlock}). ` +
              'Повторы остановлены, чтобы не рисковать блокировкой аккаунта. Попробуйте позже.'
          );
          blockErr.isNonRetryable = true;
          blockErr.status = status || 429;
          throw blockErr;
        }

        // Fail fast на HTTP 400 / 401 / 403 / 404 и явных non-retryable ошибках
        if (status === 400 || status === 401 || status === 403) {
          const authErr: any = new Error(
            this.buildAuthGuidance(
              `Инстаграм ограничил доступ к этой публикации (HTTP ${status}).`
            )
          );
          authErr.status = status;
          authErr.isNonRetryable = true;
          throw authErr;
        }
        if (status === 404) {
          const notFoundErr: any = new Error(
            'Публикация или комментарии Instagram не найдены (HTTP 404).'
          );
          notFoundErr.status = 404;
          notFoundErr.isNonRetryable = true;
          throw notFoundErr;
        }
        if (err?.isNonRetryable) {
          throw err;
        }

        if (attempt < MAX_PAGE_RETRIES) {
          const retryNumber = attempt + 1;
          const retryAfterMs = this.parseRetryAfterMs(err?.response?.headers);
          const backoff =
            retryAfterMs !== null ? retryAfterMs : 1500 * Math.pow(2, attempt);
          console.warn(
            `[Instagram] Ошибка при сборе комментариев (${err?.message || err}). Повтор ${retryNumber}/${MAX_PAGE_RETRIES} через ${backoff}мс...`
          );
          await new Promise((resolve) => setTimeout(resolve, backoff));
          continue;
        }

        const finalErr: any = new Error(
          `Сбор комментариев Instagram прерван из-за сетевой ошибки после ${MAX_PAGE_RETRIES} попыток: ${err?.message || err}. Собрано ${getCollectedCount()} шт.`
        );
        if (status !== undefined) {
          finalErr.status = status;
        }
        throw finalErr;
      }
    }
  }

  private mapComment(
    item: any,
    isReply: boolean,
    baseNow: number = Date.now(),
    fallbackIndex: number = 0
  ): RawComment {
    const user = item?.user || {};
    const rawId = item?.pk ?? item?.id;
    const commentId =
      rawId !== undefined && rawId !== null && rawId !== '' ? String(rawId) : undefined;
    const userId = String(
      user.pk || user.id || user.username || `unknown_ig_user:${commentId ?? fallbackIndex}`
    );
    const username = user.username || 'Пользователь Instagram';
    const profileUrl = user.username ? `https://www.instagram.com/${user.username}/` : '';
    const text = item?.text || '';
    const createdAt = this.parseCreatedAt(item?.created_at, baseNow);

    return {
      userId,
      username,
      profileUrl,
      commentText: text,
      createdAt,
      commentId,
      isReply,
    };
  }

  private appendUniqueComment(
    comment: RawComment,
    comments: RawComment[],
    seenCommentIds: Set<string>
  ): void {
    if (comment.commentId) {
      if (seenCommentIds.has(comment.commentId)) return;
      seenCommentIds.add(comment.commentId);
    }
    comments.push(comment);
  }

  private selectNextCursor(
    candidates: Array<{ active: boolean; param: 'max_id' | 'min_id'; value: unknown }>,
    seenCursors: Set<string>
  ): { cursor: string; paramName: 'max_id' | 'min_id' } | null {
    for (const c of candidates) {
      if (!c.active || c.value === undefined || c.value === null || c.value === '') {
        continue;
      }
      const cursorStr = String(c.value);
      const cursorKey = `${c.param}:${cursorStr}`;
      if (!seenCursors.has(cursorKey)) {
        seenCursors.add(cursorKey);
        return { cursor: cursorStr, paramName: c.param };
      }
    }
    return null;
  }

  private async fetchChildComments(
    mediaId: string,
    parentPk: string,
    headers: Record<string, string>,
    requestState: { count: number },
    comments: RawComment[],
    seenCommentIds: Set<string>,
    baseNow: number,
    signal?: AbortSignal
  ): Promise<void> {
    const seenChildCursors = new Set<string>();
    let childCursor: { cursor: string; paramName: 'max_id' | 'min_id' } | null = null;
    let hasMoreChildren = true;

    while (hasMoreChildren) {
      this.throwIfAborted(signal);
      const childUrl = `https://www.instagram.com/api/v1/media/${mediaId}/comments/${parentPk}/child_comments/`;
      const childParams: Record<string, string | boolean> = {};
      if (childCursor) {
        childParams[childCursor.paramName] = childCursor.cursor;
      }

      let childData: any;
      try {
        childData = await this.requestInstagramApi(
          childUrl,
          childParams,
          headers,
          requestState,
          () => comments.length,
          signal
        );
      } catch (childErr: any) {
        if (childErr?.name === 'AbortError' || signal?.aborted) {
          throw childErr;
        }
        if (childErr?.status === 404) {
          console.warn(
            `[Instagram] Ветка ответов комментария ${parentPk} не найдена (HTTP 404), пропуск.`
          );
          break;
        }
        throw childErr;
      }

      const childItems = childData?.child_comments || childData?.comments || [];
      if (!Array.isArray(childItems) || childItems.length === 0) {
        hasMoreChildren = false;
        break;
      }

      for (const child of childItems) {
        this.appendUniqueComment(
          this.mapComment(child, true, baseNow, comments.length),
          comments,
          seenCommentIds
        );
      }

      const nextChild = this.selectNextCursor(
        [
          {
            active: Boolean(childData?.has_more_tail_child_comments),
            param: 'max_id',
            value: childData?.next_max_child_cursor,
          },
          {
            active: Boolean(childData?.has_more_comments),
            param: 'max_id',
            value: childData?.next_max_id,
          },
          {
            active: Boolean(childData?.has_more_head_child_comments),
            param: 'min_id',
            value: childData?.next_min_child_cursor,
          },
          {
            active: Boolean(childData?.has_more_headload_comments),
            param: 'min_id',
            value: childData?.next_min_id,
          },
        ],
        seenChildCursors
      );

      if (!nextChild) {
        hasMoreChildren = false;
      } else {
        childCursor = nextChild;
      }
    }
  }

  /**
   * Выкачивает комментарии к публикации Instagram по чистому HTTPS без запуска браузера
   */
  public async fetchComments(url: string, options: ScrapingOptions): Promise<RawComment[]> {
    const baseNow = Date.now();
    const shortcode = await this.resolveShortcode(url, options.signal);
    if (!shortcode) {
      throw new Error(
        'Не удалось распознать ссылку Instagram. Поддерживаются ссылки вида instagram.com/p/..., instagram.com/reel/... или instagram.com/share/...'
      );
    }

    const mediaId = this.shortcodeToMediaId(shortcode);
    const comments: RawComment[] = [];
    const seenCommentIds = new Set<string>();
    const seenCursors = new Set<string>();
    const headers = this.buildHeaders();
    const requestState = { count: 0 };

    let nextCursor: { cursor: string; paramName: 'min_id' | 'max_id' } | null = null;
    let hasMore = true;

    while (hasMore) {
      this.throwIfAborted(options.signal);
      const apiUrl = `https://www.instagram.com/api/v1/media/${mediaId}/comments/`;
      const params: Record<string, string | boolean> = {
        can_support_threading: true,
      };
      if (nextCursor) {
        params[nextCursor.paramName] = nextCursor.cursor;
      }

      const data = await this.requestInstagramApi(
        apiUrl,
        params,
        headers,
        requestState,
        () => comments.length,
        options.signal
      );

      const items = data?.comments || [];
      if (!Array.isArray(items) || items.length === 0) {
        hasMore = false;
        break;
      }

      for (const item of items) {
        this.appendUniqueComment(
          this.mapComment(item, false, baseNow, comments.length),
          comments,
          seenCommentIds
        );

        if (options.includeReplies) {
          const inlineChildren = Array.isArray(item.child_comments)
            ? item.child_comments
            : Array.isArray(item.preview_child_comments)
            ? item.preview_child_comments
            : [];

          for (const child of inlineChildren) {
            this.appendUniqueComment(
              this.mapComment(child, true, baseNow, comments.length),
              comments,
              seenCommentIds
            );
          }

          const parentPk = item.pk ?? item.id;
          const totalChildCount = Number(item.child_comment_count || 0);
          const hasChildPaginationFlag = Boolean(
            item.has_more_tail_child_comments ||
              item.has_more_head_child_comments ||
              item.next_max_child_cursor ||
              item.next_min_child_cursor
          );
          if (parentPk && (totalChildCount > inlineChildren.length || hasChildPaginationFlag)) {
            await this.fetchChildComments(
              mediaId,
              String(parentPk),
              headers,
              requestState,
              comments,
              seenCommentIds,
              baseNow,
              options.signal
            );
          }
        }
      }

      if (options.onProgress) {
        await options.onProgress(comments.length);
      }

      const selected = this.selectNextCursor(
        [
          {
            active: Boolean(data?.has_more_comments),
            param: 'max_id',
            value: data?.next_max_id,
          },
          {
            active: Boolean(data?.has_more_headload_comments),
            param: 'min_id',
            value: data?.next_min_id,
          },
        ],
        seenCursors
      );

      if (!selected) {
        hasMore = false;
      } else {
        nextCursor = selected;
      }
    }

    return comments;
  }
}

export const instagramScraper = new InstagramScraper();
