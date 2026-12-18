import axios from 'axios';
import { RawComment, ScrapingOptions } from '../types.js';

interface DzenMetadata {
  documentId: string;
  publicationPublisherId?: string;
}

interface DzenRateState {
  cooldownUntil: number;
}

const MAX_PAGE_RETRIES = 3;
const MAX_CHILD_RETRIES = 1;
const CHILD_FETCH_CONCURRENCY = 3;
const ALLOWED_DZEN_DOMAINS = ['dzen.ru', 'zen.yandex.ru'] as const;

export class DzenScraper {
  private readonly botHeaders = {
    'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
  };

  private readonly browserPageHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
  };

  private readonly apiHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    Referer: 'https://dzen.ru/',
  };

  private isSmartCaptchaHtml(html: string): boolean {
    const lower = html.toLowerCase();
    return (
      lower.includes('smartcaptcha') ||
      lower.includes('captcha.yandex') ||
      lower.includes('showcaptcha') ||
      lower.includes('вы не робот') ||
      lower.includes('are you not a robot')
    );
  }

  private isAllowedDzenHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return ALLOWED_DZEN_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  }

  private normalizeDzenUrl(rawUrl: string): URL | null {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      if (!this.isAllowedDzenHost(parsed.hostname)) {
        return null;
      }
      if (parsed.hostname.toLowerCase().endsWith('zen.yandex.ru')) {
        parsed.hostname = 'dzen.ru';
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      const err: any = new Error('Сбор комментариев Дзен отменён.');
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

  private parseCreatedAt(rawTs: unknown, baseNow: number): Date {
    if (rawTs === undefined || rawTs === null || rawTs === '') {
      return new Date(baseNow);
    }
    if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
      const d = new Date(rawTs);
      return Number.isNaN(d.getTime()) ? new Date(baseNow) : d;
    }
    if (typeof rawTs === 'string') {
      const trimmed = rawTs.trim();
      if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) {
          const d = new Date(num);
          return Number.isNaN(d.getTime()) ? new Date(baseNow) : d;
        }
      }
      const parsed = new Date(trimmed);
      return Number.isNaN(parsed.getTime()) ? new Date(baseNow) : parsed;
    }
    return new Date(baseNow);
  }

  /**
   * Извлекает documentId (native:/video:/article:/ugc:) и publicationPublisherId
   * со страницы публикации Дзена в обход капчи поисковым юзерагентом.
   */
  public async extractPublicationMetadata(
    url: string,
    signal?: AbortSignal
  ): Promise<DzenMetadata | null> {
    const parsedInput = this.normalizeDzenUrl(url);
    if (!parsedInput) {
      return null;
    }
    const normalizedUrl = parsedInput.toString();

    const headerAttempts = [this.botHeaders, this.browserPageHeaders];
    let lastError: any = null;

    for (let i = 0; i < headerAttempts.length; i++) {
      this.throwIfAborted(signal);
      try {
        const response = await axios.get(normalizedUrl, {
          headers: headerAttempts[i],
          timeout: 15000,
          maxRedirects: 5,
          signal,
        });

        const html = String(response.data || '');

        let documentId: string | null = null;
        let publicationPublisherId: string | undefined = undefined;

        // 1. Извлекаем из тега zen_object_id: <channelId>:<publicationId>
        const zenObjectMatch =
          html.match(/<meta[^>]+property=["']zen_object_id["'][^>]+content=["']([a-f0-9]{24}):([a-f0-9]{24})["']/i) ||
          html.match(/<meta[^>]+content=["']([a-f0-9]{24}):([a-f0-9]{24})["'][^>]+property=["']zen_object_id["']/i);
        if (zenObjectMatch) {
          publicationPublisherId = zenObjectMatch[1];
          documentId = `native:${zenObjectMatch[2]}`;
        }

        // 2. Если zen_object_id не найден, ищем documentId в теле скриптов (native/video/article/ugc)
        if (!documentId) {
          const docMatch =
            html.match(/"documentId"\s*:\s*"((?:native|video|article|ugc):[a-z0-9_-]+)"/i) ||
            html.match(/documentId=((?:native|video|article|ugc):[a-z0-9_-]+)/i);
          if (docMatch) {
            documentId = docMatch[1];
          }
        }

        // 3. Извлекаем publicationPublisherId, если еще не найден
        if (!publicationPublisherId) {
          const pubMatch =
            html.match(/publicationPublisherId=([a-f0-9]{24})/i) ||
            html.match(/"publicationPublisherId"\s*:\s*"([a-f0-9]{24})"/i) ||
            html.match(/"publisher"\s*:\s*\{\s*"id"\s*:\s*"([a-f0-9]{24})"/i);
          if (pubMatch) {
            publicationPublisherId = pubMatch[1];
          }
        }

        if (!documentId && this.isSmartCaptchaHtml(html)) {
          const captchaErr: any = new Error(
            'Дзен запросил проверку SmartCaptcha при загрузке публикации. Повторите попытку позже.'
          );
          captchaErr.status = 403;
          captchaErr.isSmartCaptcha = true;
          lastError = captchaErr;
          continue;
        }

        // 4. Запасной вариант: 24-значный hex ID строго в pathname (исключая ID канала после /id/)
        if (!documentId) {
          const parsedNormalized = new URL(normalizedUrl);
          const pathWithoutChannel = parsedNormalized.pathname.replace(/\/id\/[a-f0-9]{24}/gi, '');
          const hexMatch = pathWithoutChannel.match(/(?:^|[/-])([a-f0-9]{24})(?:$|\/)/i);
          if (hexMatch) {
            const prefix = /\/video\/watch\//i.test(parsedNormalized.pathname) ? 'video' : 'native';
            documentId = `${prefix}:${hexMatch[1]}`;
          }
        }

        if (documentId) {
          return { documentId, publicationPublisherId };
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
          this.throwIfAborted(signal);
        }
        if (err?.isSmartCaptcha) {
          lastError = err;
          continue;
        }
        const status = err?.response?.status || err?.status;
        if (status === 429) {
          const rateErr: any = new Error(
            'Дзен временно ограничил частоту запросов (HTTP 429 Too Many Requests). Повторите попытку позже.'
          );
          rateErr.status = 429;
          throw rateErr;
        }
        if (status === 403) {
          const forbiddenErr: any = new Error(
            'Дзен ограничил доступ к странице публикации (HTTP 403 / SmartCaptcha). Повторите попытку позже.'
          );
          forbiddenErr.status = 403;
          lastError = forbiddenErr;
          continue;
        }
        lastError = err;
      }
    }

    if (lastError) {
      if (lastError?.isSmartCaptcha || lastError?.status === 403 || lastError?.status === 429) {
        throw lastError;
      }
      throw new Error(
        `Ошибка подключения к Дзен при загрузке публикации: ${lastError?.message || lastError}`
      );
    }

    return null;
  }

  private assertValidJsonResponse(data: any, contextLabel: string): void {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      const preview = typeof data === 'string' ? data : '';
      const isCaptcha = typeof data === 'string' && this.isSmartCaptchaHtml(preview);
      const err: any = new Error(
        isCaptcha
          ? `Дзен заблокировал запрос проверкой SmartCaptcha (${contextLabel}).`
          : `Дзен вернул некорректный ответ вместо JSON (${contextLabel}).`
      );
      err.status = isCaptcha ? 403 : 502;
      err.isSmartCaptcha = isCaptcha;
      throw err;
    }

    if (data.type === 'captcha' || data.captcha) {
      const err: any = new Error(`Дзен заблокировал запрос проверкой SmartCaptcha (${contextLabel}).`);
      err.status = 403;
      err.isSmartCaptcha = true;
      throw err;
    }

    const hasErrorCode =
      (typeof data.code === 'number' && data.code >= 400) ||
      (typeof data.code === 'string' &&
        data.code.trim() !== '' &&
        data.code.trim() !== '0' &&
        data.code.trim().toLowerCase() !== 'ok');

    if (data.error || hasErrorCode) {
      const errMsg =
        typeof data.error === 'string'
          ? data.error
          : data.error?.message || data.message || `код ${data.code}`;
      const err: any = new Error(`Дзен вернул ошибку API (${contextLabel}): ${errMsg}`);
      const numericCode = Number(data.code ?? data.error?.code);
      if (Number.isFinite(numericCode) && numericCode >= 400) {
        err.status = numericCode;
      }
      throw err;
    }
  }

  private async requestCommentsApi(
    endpoint: 'root-comments' | 'child-comments',
    params: Record<string, string | number>,
    referer: string,
    getCollectedCount: () => number,
    allowMissingSkip: boolean = false,
    signal?: AbortSignal,
    rateState?: DzenRateState,
    shouldStop?: () => boolean
  ): Promise<any> {
    const maxRetries = endpoint === 'root-comments' ? MAX_PAGE_RETRIES : MAX_CHILD_RETRIES;
    const pacingMs = endpoint === 'root-comments' ? 80 : 40;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      this.throwIfAborted(signal);
      if (shouldStop?.()) {
        const stopErr: any = new Error('Запрос дочерних комментариев остановлен из-за фатальной ошибки.');
        stopErr.isStopped = true;
        throw stopErr;
      }

      if (rateState && rateState.cooldownUntil > Date.now()) {
        const waitMs = rateState.cooldownUntil - Date.now();
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        this.throwIfAborted(signal);
        if (shouldStop?.()) {
          const stopErr: any = new Error('Запрос дочерних комментариев остановлен из-за фатальной ошибки.');
          stopErr.isStopped = true;
          throw stopErr;
        }
      }

      try {
        const jitter = Math.floor(Math.random() * 40);
        await new Promise((resolve) => setTimeout(resolve, pacingMs + jitter));

        const res = await axios.get(`https://dzen.ru/api/comments/v2/${endpoint}`, {
          params,
          headers: {
            ...this.apiHeaders,
            Referer: referer,
          },
          timeout: endpoint === 'root-comments' ? 15000 : 10000,
          signal,
        });

        this.assertValidJsonResponse(res.data, endpoint);
        return res.data;
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
          this.throwIfAborted(signal);
        }

        const status = err?.response?.status || err?.status;
        if (allowMissingSkip && (status === 404 || status === 410)) {
          throw err;
        }

        // Fail-fast на явную блокировку (SmartCaptcha / 403), без долгих пустых повторов
        if (err?.isSmartCaptcha) {
          const captchaErr: any = new Error(
            `Сбор комментариев Дзен заблокирован проверкой SmartCaptcha. Собрано ${getCollectedCount()} шт.`
          );
          captchaErr.status = 403;
          captchaErr.isSmartCaptcha = true;
          throw captchaErr;
        }
        if (status === 403) {
          const forbiddenErr: any = new Error(
            `Дзен ограничил доступ к комментариям (HTTP 403 / SmartCaptcha). Собрано ${getCollectedCount()} шт.`
          );
          forbiddenErr.status = 403;
          throw forbiddenErr;
        }

        // Fail-fast на постоянные ошибки клиента (400 / 404 / 410)
        if (status === 400 || status === 404 || status === 410) {
          const permanentErr: any = new Error(
            `Дзен вернул постоянную ошибку HTTP ${status} (${endpoint}). Собрано ${getCollectedCount()} шт.`
          );
          permanentErr.status = status;
          throw permanentErr;
        }

        if (attempt < maxRetries) {
          const retryNumber = attempt + 1;
          const retryAfterMs = this.parseRetryAfterMs(err?.response?.headers);
          const jitter = Math.floor(Math.random() * 400);
          const backoff =
            retryAfterMs !== null
              ? retryAfterMs + jitter
              : 1500 * Math.pow(2, attempt) + jitter;

          if (rateState && (status === 429 || status === 503 || retryAfterMs !== null)) {
            rateState.cooldownUntil = Math.max(rateState.cooldownUntil, Date.now() + backoff);
          }

          console.warn(
            `[DZEN] Ошибка при сборе комментариев Дзен (${endpoint}: ${err?.message || err}). Повтор ${retryNumber}/${maxRetries} через ${backoff}мс...`
          );
          await new Promise((resolve) => setTimeout(resolve, backoff));
          continue;
        }

        const collected = getCollectedCount();
        if (status === 429) {
          const httpErr: any = new Error(
            `Дзен ограничил доступ к комментариям (HTTP 429) после ${maxRetries} попыток. Собрано ${collected} шт.`
          );
          httpErr.status = 429;
          throw httpErr;
        }

        throw new Error(
          `Сбор комментариев Дзен прерван из-за сетевой ошибки после ${maxRetries} попыток: ${err?.message || err}. Собрано ${collected} шт.`
        );
      }
    }
  }

  private mapDzenComment(
    item: any,
    usersById: Record<string, any>,
    isReply: boolean,
    baseNow: number = Date.now()
  ): RawComment | null {
    const ed = item?.entityData;
    if (!ed) return null;

    const hasValue = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
    const uidStr = hasValue(ed.authorUid) ? String(ed.authorUid) : '';
    const safeUidStr = hasValue(ed.authorSafeUid) ? String(ed.authorSafeUid) : '';

    const user =
      (uidStr ? usersById[uidStr] : undefined) ||
      (safeUidStr ? usersById[safeUidStr] : undefined) ||
      {};
    const username =
      user.displayName || user.name || (user.publisher ? user.publisher.name : '') || 'Пользователь Дзен';
    const channelPath =
      typeof user.publisher?.channelPath === 'string' ? user.publisher.channelPath : '';
    const profileUrl = user.publicId
      ? `https://dzen.ru/user/${user.publicId}`
      : channelPath
      ? channelPath.startsWith('http://') || channelPath.startsWith('https://')
        ? channelPath
        : `https://dzen.ru${channelPath.startsWith('/') ? '' : '/'}${channelPath}`
      : user.publisher?.id
      ? `https://dzen.ru/id/${user.publisher.id}`
      : '';

    return {
      userId: uidStr || safeUidStr || String(ed.id),
      username,
      profileUrl,
      commentText: ed.text || '',
      createdAt: this.parseCreatedAt(ed.createdTs, baseNow),
      commentId: ed.id !== undefined && ed.id !== null ? String(ed.id) : undefined,
      isReply,
    };
  }

  private appendUniqueComment(
    mapped: RawComment | null,
    comments: RawComment[],
    seenCommentIds: Set<string>
  ): boolean {
    if (!mapped) return false;
    if (mapped.commentId) {
      if (seenCommentIds.has(mapped.commentId)) return false;
      seenCommentIds.add(mapped.commentId);
    }
    comments.push(mapped);
    return true;
  }

  private shouldStopPagination(
    data: any,
    items: any[],
    nextCursor: unknown,
    seenCursors: Set<string>
  ): string | null {
    if (data?.hasMore === false) return null;
    if (!Array.isArray(items) || items.length === 0) return null;
    if (nextCursor === undefined || nextCursor === null || nextCursor === '') return null;
    const cursorKey = String(nextCursor);
    if (seenCursors.has(cursorKey)) return null;
    seenCursors.add(cursorKey);
    return cursorKey;
  }

  /**
   * Загружает комментарии через внутренний API Дзена v2
   */
  public async fetchComments(url: string, options: ScrapingOptions): Promise<RawComment[]> {
    const baseNow = Date.now();
    const meta = await this.extractPublicationMetadata(url, options.signal);
    if (!meta || !meta.documentId) {
      throw new Error(
        'Не удалось определить ID публикации Дзен. Убедитесь, что публикация существует и открыта для чтения.'
      );
    }

    const normalizedRefererUrl = this.normalizeDzenUrl(url);
    const safeReferer = normalizedRefererUrl ? normalizedRefererUrl.toString() : 'https://dzen.ru/';

    const { documentId, publicationPublisherId } = meta;
    const comments: RawComment[] = [];
    const seenCommentIds = new Set<string>();
    const seenRootCursors = new Set<string>();
    const rateState: DzenRateState = { cooldownUntil: 0 };
    let fetchAfterCommentId: number | string | null = null;
    let hasMore = true;

    while (hasMore) {
      this.throwIfAborted(options.signal);
      const params: Record<string, string | number> = {
        documentId,
        batchSize: 50,
        sorting: 'oldest',
      };
      if (publicationPublisherId) {
        params.publicationPublisherId = publicationPublisherId;
      }
      if (fetchAfterCommentId) {
        params.fetchAfterCommentId = fetchAfterCommentId;
      }

      const data = await this.requestCommentsApi(
        'root-comments',
        params,
        safeReferer,
        () => comments.length,
        false,
        options.signal,
        rateState
      );

      const items = data?.items;
      const usersById = data?.usersById || {};
      const metaByCommentId = data?.metaByCommentId || {};

      if (!Array.isArray(items) || items.length === 0) {
        hasMore = false;
        break;
      }

      const childRootIds: Array<string | number> = [];

      for (const item of items) {
        const mappedRoot = this.mapDzenComment(item, usersById, false, baseNow);
        this.appendUniqueComment(mappedRoot, comments, seenCommentIds);

        const ed = item?.entityData;
        if (options.includeReplies && ed?.id !== undefined && ed?.id !== null) {
          const commentMeta = metaByCommentId[String(ed.id)] || metaByCommentId[ed.id];
          if (commentMeta && commentMeta.childrenCount > 0) {
            childRootIds.push(ed.id);
          }
        }
      }

      if (options.onProgress) {
        await options.onProgress(comments.length);
      }

      if (options.includeReplies && childRootIds.length > 0) {
        const isGlobalBlockError = (err: any): boolean => {
          const status = err?.response?.status || err?.status;
          return Boolean(err?.isSmartCaptcha || status === 403 || status === 429);
        };

        let nextIdx = 0;
        let fatalChildError: any = null;

        const loadChildThread = async (rootCommentId: string | number) => {
          const seenChildCursors = new Set<string>();
          let childFetchAfter: string | number | null = null;
          let hasMoreChild = true;

          while (hasMoreChild && !fatalChildError) {
            this.throwIfAborted(options.signal);
            const childParams: Record<string, string | number> = {
              rootCommentId,
              documentId,
              batchSize: 50,
              sorting: 'oldest',
            };
            if (publicationPublisherId) {
              childParams.publicationPublisherId = publicationPublisherId;
            }
            if (childFetchAfter) {
              childParams.fetchAfterCommentId = childFetchAfter;
            }

            let childData: any;
            try {
              childData = await this.requestCommentsApi(
                'child-comments',
                childParams,
                safeReferer,
                () => comments.length,
                true,
                options.signal,
                rateState,
                () => Boolean(fatalChildError)
              );
            } catch (childErr: any) {
              if (childErr?.isStopped) {
                return;
              }
              if (childErr?.name === 'AbortError' || options.signal?.aborted) {
                throw childErr;
              }
              if (isGlobalBlockError(childErr)) {
                throw childErr;
              }
              const status = childErr?.response?.status || childErr?.status;
              console.warn(
                `[DZEN] Ветка ответов для комментария ${rootCommentId} пропущена (${status ? `HTTP ${status}` : childErr?.message || childErr}).`
              );
              break;
            }

            const childItems = childData?.items;
            const childUsers = childData?.usersById || {};

            if (!Array.isArray(childItems) || childItems.length === 0) {
              hasMoreChild = false;
              break;
            }

            for (const child of childItems) {
              const mappedChild = this.mapDzenComment(child, childUsers, true, baseNow);
              this.appendUniqueComment(mappedChild, comments, seenCommentIds);
            }

            const lastChild = childItems[childItems.length - 1];
            const nextChildCursor = this.shouldStopPagination(
              childData,
              childItems,
              lastChild?.entityData?.id,
              seenChildCursors
            );
            if (!nextChildCursor) {
              hasMoreChild = false;
            } else {
              childFetchAfter = nextChildCursor;
            }
          }
        };

        const workerCount = Math.min(CHILD_FETCH_CONCURRENCY, childRootIds.length);

        const workers = Array.from({ length: workerCount }, async () => {
          while (!fatalChildError && nextIdx < childRootIds.length) {
            if (options.signal?.aborted) {
              const err: any = new Error('Сбор комментариев Дзен отменён.');
              err.name = 'AbortError';
              fatalChildError = err;
              return;
            }
            const rootId = childRootIds[nextIdx++];
            try {
              await loadChildThread(rootId);
            } catch (err) {
              fatalChildError = err;
              return;
            }
            if (options.onProgress && !fatalChildError) {
              await options.onProgress(comments.length);
            }
          }
        });

        await Promise.all(workers);
        if (fatalChildError) {
          throw fatalChildError;
        }
      }

      const lastItem = items[items.length - 1];
      const nextRootCursor = this.shouldStopPagination(
        data,
        items,
        lastItem?.entityData?.id,
        seenRootCursors
      );
      if (!nextRootCursor) {
        hasMore = false;
      } else {
        fetchAfterCommentId = nextRootCursor;
      }
    }

    return comments;
  }
}

export const dzenScraper = new DzenScraper();
