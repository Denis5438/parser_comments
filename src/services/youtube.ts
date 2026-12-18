import axios from 'axios';
import { google } from 'googleapis';
import { RawComment, ScrapingOptions } from '../types.js';
import { config } from '../config.js';

function resolveRelativeUnitMs(unit: string): number {
  // Check month prefixes ('мес', 'mo', 'month') BEFORE 'm' / 'min' so 'm' never shadows 'mo'
  if (unit.startsWith('мес') || unit.startsWith('mo')) {
    return 30 * 86400 * 1000;
  }
  if (unit.startsWith('мин') || unit.startsWith('min') || unit === 'm') {
    return 60 * 1000;
  }
  if (unit.startsWith('сек') || unit.startsWith('sec') || unit === 's') {
    return 1000;
  }
  if (
    unit.startsWith('час') ||
    unit.startsWith('hour') ||
    unit.startsWith('hr') ||
    unit === 'ч' ||
    unit === 'h'
  ) {
    return 3600 * 1000;
  }
  if (
    unit.startsWith('дн') ||
    unit.startsWith('ден') ||
    unit.startsWith('дня') ||
    unit.startsWith('дне') ||
    unit.startsWith('day') ||
    unit === 'д' ||
    unit === 'd'
  ) {
    return 86400 * 1000;
  }
  if (
    unit.startsWith('нед') ||
    unit.startsWith('week') ||
    unit.startsWith('wk') ||
    unit === 'н' ||
    unit === 'w'
  ) {
    return 7 * 86400 * 1000;
  }
  if (
    unit.startsWith('год') ||
    unit.startsWith('лет') ||
    unit.startsWith('year') ||
    unit.startsWith('yr') ||
    unit === 'г' ||
    unit === 'л' ||
    unit === 'y'
  ) {
    return 365 * 86400 * 1000;
  }
  return 0;
}

const SINGULAR_RELATIVE_PATTERNS: Array<[RegExp, number]> = [
  [/(?:^|\s)(?:секунду(?:\s+назад)?|a\s+second\s+ago)(?:\s|$)/i, 1000],
  [/(?:^|\s)(?:минуту(?:\s+назад)?|a\s+minute\s+ago)(?:\s|$)/i, 60 * 1000],
  [/(?:^|\s)(?:час\s+назад|an\s+hour\s+ago)(?:\s|$)/i, 3600 * 1000],
  [/(?:^|\s)(?:день\s+назад|a\s+day\s+ago)(?:\s|$)/i, 86400 * 1000],
  [/(?:^|\s)(?:неделю(?:\s+назад)?|a\s+week\s+ago)(?:\s|$)/i, 7 * 86400 * 1000],
  [/(?:^|\s)(?:месяц\s+назад|a\s+month\s+ago)(?:\s|$)/i, 30 * 86400 * 1000],
  [/(?:^|\s)(?:год\s+назад|a\s+year\s+ago)(?:\s|$)/i, 365 * 86400 * 1000],
];

export function parseCommentDate(
  timestampUsec?: string,
  publishedTimeText?: string,
  baseNow: number = Date.now()
): Date {
  if (timestampUsec) {
    const ms = Math.floor(parseInt(timestampUsec, 10) / 1000);
    if (!isNaN(ms) && ms > 0) {
      return new Date(ms);
    }
  }
  if (!publishedTimeText) {
    return new Date(baseNow);
  }

  const clean = publishedTimeText
    .toLowerCase()
    .replace(/\((изменено|edited)\)/gi, '')
    .trim();

  if (!clean) {
    return new Date(baseNow);
  }

  const numMatch = clean.match(/(\d+)\s*([а-яёa-z]+)/i);
  if (numMatch) {
    const num = parseInt(numMatch[1], 10);
    const unit = numMatch[2].toLowerCase();
    const isYearUnit =
      unit.startsWith('год') ||
      unit.startsWith('лет') ||
      unit.startsWith('year') ||
      unit.startsWith('yr') ||
      unit === 'г' ||
      unit === 'л' ||
      unit === 'y';
    const isStandaloneCalendarYear =
      isYearUnit &&
      num >= 1900 &&
      num <= 2100 &&
      !clean.includes('назад') &&
      !clean.includes('ago');
    if (!isStandaloneCalendarYear) {
      const unitMs = resolveRelativeUnitMs(unit);
      if (unitMs > 0 && !isNaN(num)) {
        return new Date(baseNow - num * unitMs);
      }
    }
  }

  if (clean.includes('вчера') || clean.includes('yesterday')) {
    return new Date(baseNow - 86400 * 1000);
  }

  if (
    clean.includes('только что') ||
    clean.includes('just now') ||
    clean.includes('seconds ago') ||
    clean.includes('секунды назад') ||
    clean.includes('несколько секунд назад')
  ) {
    return new Date(baseNow);
  }

  for (const [pattern, diffMs] of SINGULAR_RELATIVE_PATTERNS) {
    if (pattern.test(clean)) {
      return new Date(baseNow - diffMs);
    }
  }

  return new Date(baseNow);
}

interface InnertubeClientConfig {
  clientName: 'WEB' | 'MWEB';
  clientVersion: string;
  headers: Record<string, string>;
}

const NON_RETRYABLE_GOOGLE_REASONS = new Set([
  'commentsDisabled',
  'keyInvalid',
  'accessNotConfigured',
  'ipRefererBlocked',
  'quotaExceeded',
  'dailyLimitExceeded',
  'videoNotFound',
  'channelNotFound',
  'processingFailure',
]);

export class YouTubeScraper {
  private readonly defaultApiKey = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';

  private readonly browserHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: '*/*',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    Cookie: 'SOCS=CAESEwgDEgk2ODEwNjIxMjcaAmVuIAEaBgiA_LyaBg; CONSENT=PENDING+999;',
  };

  private readonly webApiHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    'Content-Type': 'application/json',
    Origin: 'https://www.youtube.com',
  };

  private readonly mwebHeaders = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    Accept: '*/*',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    'Content-Type': 'application/json',
  };

  private readonly clientConfigs: InnertubeClientConfig[] = [
    { clientName: 'WEB', clientVersion: '2.20260301.00.00', headers: this.webApiHeaders },
    { clientName: 'MWEB', clientVersion: '2.20260101.01.00', headers: this.mwebHeaders },
  ];

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      const err: any = new Error('Сбор комментариев YouTube отменён.');
      err.name = 'AbortError';
      throw err;
    }
  }

  private buildProfileUrl(rawChannelId?: string, canonicalUrl?: string): string {
    if (!rawChannelId) return '';
    if (canonicalUrl) {
      if (canonicalUrl.startsWith('http://') || canonicalUrl.startsWith('https://')) {
        return canonicalUrl;
      }
      return `https://www.youtube.com${canonicalUrl.startsWith('/') ? '' : '/'}${canonicalUrl}`;
    }
    return `https://www.youtube.com/channel/${rawChannelId}`;
  }

  private extractJsonObjectAfterMarker(html: string, markerRegex: RegExp): string | null {
    const match = markerRegex.exec(html);
    if (!match) return null;
    const start = html.indexOf('{', match.index + match[0].length - 1);
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          return html.slice(start, i + 1);
        }
      }
    }

    return null;
  }

  private isAllowedYouTubeHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    );
  }

  /**
   * Извлекает videoId из различных форматов ссылок YouTube
   */
  public extractVideoId(url: string): string | null {
    return this.extractVideoIdInternal(url, true);
  }

  private extractVideoIdInternal(url: string, allowAttribution: boolean): string | null {
    try {
      const parsed = new URL(url.trim());
      if (!this.isAllowedYouTubeHost(parsed.hostname)) {
        return null;
      }

      const host = parsed.hostname.toLowerCase();

      if (allowAttribution && parsed.pathname.startsWith('/attribution_link')) {
        const uParam = parsed.searchParams.get('u');
        if (uParam) {
          const innerUrl =
            uParam.startsWith('http://') || uParam.startsWith('https://')
              ? uParam
              : `https://www.youtube.com${uParam.startsWith('/') ? '' : '/'}${uParam}`;
          return this.extractVideoIdInternal(innerUrl, false);
        }
        return null;
      }

      if (host === 'youtu.be') {
        const firstSeg = parsed.pathname.replace(/^\/+/, '').split('/')[0];
        if (firstSeg && firstSeg !== 'watch') {
          return firstSeg;
        }
        return parsed.searchParams.get('v') || null;
      }

      for (const prefix of ['/shorts/', '/live/', '/embed/', '/v/']) {
        if (parsed.pathname.includes(prefix)) {
          const part = parsed.pathname.split(prefix)[1];
          const id = part?.split('/')[0];
          if (id) {
            if (prefix === '/embed/' && id.toLowerCase() === 'videoseries') {
              return null;
            }
            return id;
          }
        }
      }

      return parsed.searchParams.get('v') || null;
    } catch {
      return null;
    }
  }

  private isHttp429(err: any): boolean {
    const status = err?.response?.status || err?.status || (typeof err?.code === 'number' ? err.code : undefined);
    const msg = String(err?.message || '').toLowerCase();
    return status === 429 || msg.includes('status code 429') || msg.includes('too many requests');
  }

  private isRetryableNetworkOrRateError(err: any): boolean {
    if (err?.name === 'AbortError' || err?.name === 'CanceledError') return false;
    if (this.isHttp429(err)) return true;
    const status =
      err?.response?.status ||
      err?.status ||
      (typeof err?.code === 'number' ? err.code : undefined);
    if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
      return true;
    }
    const code = String(err?.code || '').toUpperCase();
    if (
      code === 'ETIMEDOUT' ||
      code === 'ECONNRESET' ||
      code === 'ECONNREFUSED' ||
      code === 'ECONNABORTED' ||
      code === 'EAI_AGAIN' ||
      code === 'ENOTFOUND'
    ) {
      return true;
    }
    const msg = String(err?.message || '').toLowerCase();
    return msg.includes('timeout');
  }

  private extractGoogleApiErrorReason(err: any): string | undefined {
    return (
      err?.errors?.[0]?.reason ||
      err?.response?.data?.error?.errors?.[0]?.reason ||
      err?.cause?.errors?.[0]?.reason ||
      undefined
    );
  }

  private formatOfficialApiFatalError(err: any): Error | null {
    const reason = this.extractGoogleApiErrorReason(err);
    const detailsReason = err?.response?.data?.error?.details?.[0]?.reason;
    const msg = String(err?.message || '');

    if (err?.isCommentsDisabled || reason === 'commentsDisabled') {
      return new Error('Комментарии к этому видео отключены автором.');
    }
    if (reason === 'keyInvalid' || detailsReason === 'API_KEY_INVALID' || msg.includes('API key not valid')) {
      return new Error(
        'Указанный YOUTUBE_API_KEY недействителен. Проверьте правильность API-ключа YouTube Data API v3.'
      );
    }
    if (reason === 'accessNotConfigured' || detailsReason === 'SERVICE_DISABLED') {
      return new Error(
        'YouTube Data API v3 не включён для указанного YOUTUBE_API_KEY в Google Cloud Console.'
      );
    }
    if (
      reason === 'ipRefererBlocked' ||
      detailsReason === 'API_KEY_HTTP_REFERRER_BLOCKED' ||
      detailsReason === 'API_KEY_IP_ADDRESS_BLOCKED'
    ) {
      return new Error(
        'Доступ по YOUTUBE_API_KEY заблокирован ограничениями IP-адреса или HTTP Referer в настройках Google Cloud.'
      );
    }
    if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
      return new Error(
        'Дневная квота YouTube Data API v3 для YOUTUBE_API_KEY исчерпана. Попробуйте завтра или обновите ключ.'
      );
    }
    if (reason === 'rateLimitExceeded') {
      return new Error(
        'Превышен лимит частоты запросов для YOUTUBE_API_KEY (rateLimitExceeded). Повторите попытку позже.'
      );
    }
    if (reason === 'videoNotFound') {
      return new Error(
        'Видео не найдено на YouTube. Возможно, оно было удалено или ссылка содержит неверный идентификатор.'
      );
    }
    if (reason === 'channelNotFound') {
      return new Error('Канал автора видео не найден на YouTube.');
    }
    if (reason === 'processingFailure') {
      return new Error('Видео ещё обрабатывается YouTube или недоступно из-за ошибки обработки.');
    }

    return null;
  }

  /**
   * Извлекает токен секции комментариев строго из структуры ytInitialData
   */
  public extractCommentsTokenFromInitialData(data: any): {
    token: string | null;
    commentsDisabled: boolean;
  } {
    const candidates: any[] = [];
    const twoCol = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
    const singleCol = data?.contents?.singleColumnWatchNextResults?.results?.results?.contents;
    if (Array.isArray(twoCol)) candidates.push(...twoCol);
    if (Array.isArray(singleCol)) candidates.push(...singleCol);

    if (Array.isArray(data?.engagementPanels)) {
      for (const panel of data.engagementPanels) {
        const renderer = panel?.engagementPanelSectionListRenderer;
        if (
          renderer?.targetId === 'engagement-panel-comments-section' &&
          renderer?.content?.sectionListRenderer?.contents
        ) {
          candidates.push(...renderer.content.sectionListRenderer.contents);
        }
      }
    }

    for (const c of candidates) {
      const section = c?.itemSectionRenderer;
      if (section?.targetId === 'comments-section' || section?.sectionIdentifier === 'comment-item-section') {
        const items = section.contents || [];
        for (const item of items) {
          const tok =
            item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
            item?.continuationItemRenderer?.button?.buttonRenderer?.command?.continuationCommand?.token;
          if (tok) {
            return { token: tok, commentsDisabled: false };
          }
          const msgText =
            item?.messageRenderer?.text?.runs?.map((r: any) => r.text).join('') ||
            item?.messageRenderer?.text?.simpleText ||
            '';
          if (
            msgText.toLowerCase().includes('turned off') ||
            msgText.toLowerCase().includes('отключены')
          ) {
            return { token: null, commentsDisabled: true };
          }
        }
      }
    }

    return { token: null, commentsDisabled: false };
  }

  private async resolveDirectNextEntry(
    videoId: string,
    client: InnertubeClientConfig,
    innertubeKey: string = this.defaultApiKey,
    signal?: AbortSignal
  ): Promise<{ token: string | null; commentsDisabled: boolean }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      this.throwIfAborted(signal);
      try {
        const res = await axios.post(
          `https://www.youtube.com/youtubei/v1/next?key=${encodeURIComponent(innertubeKey)}`,
          {
            context: {
              client: {
                clientName: client.clientName,
                clientVersion: client.clientVersion,
                hl: 'ru',
                gl: 'RU',
              },
            },
            videoId,
          },
          {
            headers: client.headers,
            timeout: 15000,
            signal,
          }
        );

        return this.extractCommentsTokenFromInitialData(res.data);
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
          this.throwIfAborted(signal);
        }
        if (this.isRetryableNetworkOrRateError(err) && attempt < 2) {
          const delay = 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
          console.warn(
            `[YouTube] Прямой /next (${client.clientName}) вернул ошибку (${err?.message || err}). Повтор через ${delay}мс...`
          );
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw err;
      }
    }

    return { token: null, commentsDisabled: false };
  }

  /**
   * Извлекает токен и API-ключ со страницы /watch с ретраями и fallback через прямой /youtubei/v1/next
   */
  private async resolveCommentsEntry(
    videoId: string,
    signal?: AbortSignal
  ): Promise<{
    innertubeKey: string;
    continuationToken: string | null;
    commentsDisabled: boolean;
    sourceClient: 'WEB' | 'MWEB';
    webClientVersion?: string;
  }> {
    let lastError: any = null;
    let extractedKey: string = this.defaultApiKey;
    let extractedWebVersion: string | undefined = undefined;

    // Попытка 1: Загрузка watch-страницы (до 2 попыток при временных сбоях, при 429 сразу идем в direct /next)
    for (let attempt = 0; attempt < 2; attempt++) {
      this.throwIfAborted(signal);
      try {
        const pageRes = await axios.get(`https://www.youtube.com/watch?v=${videoId}`, {
          headers: this.browserHeaders,
          timeout: 15000,
          signal,
        });
        const html = String(pageRes.data);
        const keyMatch = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
        if (keyMatch) {
          extractedKey = keyMatch[1];
        }
        const versionMatch = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/);
        if (versionMatch && versionMatch[1].startsWith('2.')) {
          extractedWebVersion = versionMatch[1];
        }

        // Сначала парсим ytInitialData (гарантирует токен именно секции комментариев, а не похожих видео)
        let continuationToken: string | null = null;
        let commentsDisabled = false;
        const ytDataJson = this.extractJsonObjectAfterMarker(html, /var\s+ytInitialData\s*=\s*\{/);
        if (ytDataJson) {
          try {
            const data = JSON.parse(ytDataJson);
            const parsed = this.extractCommentsTokenFromInitialData(data);
            continuationToken = parsed.token;
            commentsDisabled = parsed.commentsDisabled;
          } catch {}
        }

        // Fallback regex на случай нестандартного форматирования ytInitialData
        if (!continuationToken && !commentsDisabled) {
          const ytDataMatch = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
          if (ytDataMatch) {
            try {
              const data = JSON.parse(ytDataMatch[1]);
              const parsed = this.extractCommentsTokenFromInitialData(data);
              continuationToken = parsed.token;
              commentsDisabled = parsed.commentsDisabled;
            } catch {}
          }
        }

        // Резервный regex-поиск именно внутри блока comments-section
        if (!continuationToken && !commentsDisabled) {
          const sectionMatch = html.match(
            /"comments-section"[\s\S]{0,1500}?"continuationCommand":\s*\{\s*"token":\s*"([^"]+)"/
          );
          if (sectionMatch) {
            continuationToken = sectionMatch[1];
          }
        }

        if (continuationToken || commentsDisabled) {
          return {
            innertubeKey: extractedKey,
            continuationToken,
            commentsDisabled,
            sourceClient: 'WEB',
            webClientVersion: extractedWebVersion,
          };
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
          this.throwIfAborted(signal);
        }
        lastError = err;
        if (this.isHttp429(err)) {
          console.warn(`[YouTube] /watch вернул 429 для ${videoId}, переключаемся на прямой Innertube /next...`);
          break;
        }
        if (attempt === 0 && this.isRetryableNetworkOrRateError(err)) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
      }
    }

    // Попытка 2 (Direct /next Fallback): обходит GET /watch HTML, снижая риск 429 и consent-заглушек
    for (const client of this.clientConfigs) {
      this.throwIfAborted(signal);
      const effectiveClient: InnertubeClientConfig =
        client.clientName === 'WEB' && extractedWebVersion
          ? { ...client, clientVersion: extractedWebVersion }
          : client;
      try {
        const parsed = await this.resolveDirectNextEntry(
          videoId,
          effectiveClient,
          extractedKey,
          signal
        );
        if (parsed.token || parsed.commentsDisabled) {
          return {
            innertubeKey: extractedKey,
            continuationToken: parsed.token,
            commentsDisabled: parsed.commentsDisabled,
            sourceClient: effectiveClient.clientName,
            webClientVersion: extractedWebVersion,
          };
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
          this.throwIfAborted(signal);
        }
        lastError = err;
      }
    }

    if (lastError && this.isHttp429(lastError)) {
      throw new Error(
        'YouTube временно ограничил запросы с IP-адреса сервера (ошибка 429 Too Many Requests). ' +
          'Попробуйте через пару минут или добавьте бесплатный YOUTUBE_API_KEY в переменные окружения.'
      );
    }

    if (lastError) {
      throw new Error(`Ошибка подключения к YouTube: ${lastError?.message || lastError}`);
    }

    throw new Error(
      'Не удалось получить доступ к комментариям YouTube. Возможно, комментарии к видео отключены автором или YouTube ограничил анонимный доступ с IP сервера.'
    );
  }

  /**
   * Извлекает комментарий из современной Entity-схемы (commentViewModel + commentEntityPayload)
   */
  public parseCommentFromEntityPayload(
    payload: any,
    isReply: boolean,
    baseNow: number = Date.now()
  ): RawComment | null {
    const props = payload?.properties;
    const authorObj = payload?.author;
    if (!props) return null;

    const text = props.content?.content ?? '';
    const commentId = props.commentId || undefined;
    const author = authorObj?.displayName || props.authorButtonA11y || 'Аноним';
    const rawChannelId = authorObj?.channelId || undefined;
    const userId = rawChannelId || `name:${author}`;
    const canonicalUrl =
      authorObj?.channelCommand?.innertubeCommand?.browseEndpoint?.canonicalBaseUrl;
    const profileUrl = this.buildProfileUrl(rawChannelId, canonicalUrl);

    const commentDate = parseCommentDate(undefined, props.publishedTime, baseNow);

    return {
      userId,
      username: author,
      profileUrl,
      commentText: text,
      createdAt: commentDate,
      commentId,
      isReply,
    };
  }

  /**
   * Извлекает комментарий из классической Renderer-схемы (commentRenderer)
   */
  public parseCommentFromRenderer(
    c: any,
    isReply: boolean,
    baseNow: number = Date.now()
  ): RawComment | null {
    if (!c) return null;

    const author =
      c.authorText?.runs?.map((r: any) => r.text).join('') ||
      c.authorText?.simpleText ||
      'Аноним';
    const text =
      c.contentText?.runs?.map((r: any) => r.text).join('') ||
      c.contentText?.simpleText ||
      '';
    const rawChannelId = c.authorEndpoint?.browseEndpoint?.browseId || undefined;
    const userId = rawChannelId || `name:${author}`;
    const canonicalUrl = c.authorEndpoint?.browseEndpoint?.canonicalBaseUrl;
    const profileUrl = this.buildProfileUrl(rawChannelId, canonicalUrl);

    const commentDate = parseCommentDate(
      c.timestampUsec,
      c.publishedTimeText?.runs?.[0]?.text || c.publishedTimeText?.simpleText,
      baseNow
    );

    return {
      userId,
      username: author,
      profileUrl,
      commentText: text,
      createdAt: commentDate,
      commentId: c.commentId || undefined,
      isReply,
    };
  }

  /**
   * Извлекает commentKey/commentRenderer и собирает все комментарии из Innertube ответа
   */
  public parseInnertubePage(
    responseData: any,
    mutationMap: Map<string, any>,
    baseNow: number = Date.now()
  ): {
    nextContinuation: string | null;
    threads: Array<{
      comment: RawComment;
      inlineReplies: RawComment[];
      replyContinuation: string | null;
    }>;
    flatReplies: RawComment[];
    sawCommentStructure: boolean;
  } {
    const mutations = responseData?.frameworkUpdates?.entityBatchUpdate?.mutations || [];
    for (const m of mutations) {
      if (m?.entityKey && m?.payload?.commentEntityPayload) {
        mutationMap.set(m.entityKey, m.payload.commentEntityPayload);
      }
    }

    const threads: Array<{
      comment: RawComment;
      inlineReplies: RawComment[];
      replyContinuation: string | null;
    }> = [];
    const flatReplies: RawComment[] = [];
    let nextContinuation: string | null = null;
    let sawCommentStructure = mutations.length > 0;

    const getContinuationToken = (item: any): string | null =>
      item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
      item?.continuationItemRenderer?.button?.buttonRenderer?.command?.continuationCommand?.token ||
      null;

    const resolvedKeys = new Set<string>();
    const resolveNode = (node: any, isReply: boolean): RawComment | null => {
      const vmKey = node?.commentViewModel?.commentKey || node?.commentKey;
      if (vmKey && mutationMap.has(vmKey)) {
        sawCommentStructure = true;
        resolvedKeys.add(vmKey);
        return this.parseCommentFromEntityPayload(mutationMap.get(vmKey), isReply, baseNow);
      }
      const renderer = node?.commentRenderer || (node?.authorText ? node : null);
      if (renderer) {
        sawCommentStructure = true;
        return this.parseCommentFromRenderer(renderer, isReply, baseNow);
      }
      return null;
    };

    const endpoints: any[] = responseData?.onResponseReceivedEndpoints || [];
    for (const ep of endpoints) {
      const cmd = ep.reloadContinuationItemsCommand || ep.appendContinuationItemsAction;
      if (!cmd) continue;

      for (const item of cmd.continuationItems || []) {
        const pageTok = getContinuationToken(item);
        if (pageTok) {
          nextContinuation = pageTok;
        }

        // Если это дочерняя страница ответов (элементы прямо commentViewModel / commentRenderer / comment)
        if (item.commentViewModel || item.commentRenderer || item.comment) {
          const parsedReply = resolveNode(
            item.commentViewModel || item.commentRenderer || item.comment,
            true
          );
          if (parsedReply) {
            flatReplies.push(parsedReply);
          }
          continue;
        }

        const thread = item.commentThreadRenderer;
        if (!thread) continue;

        sawCommentStructure = true;
        const topComment =
          resolveNode(thread.commentViewModel, false) ||
          resolveNode(thread.comment, false);
        if (!topComment) continue;

        const inlineReplies: RawComment[] = [];
        let replyContinuation: string | null = null;
        const replyContents = thread.replies?.commentRepliesRenderer?.contents || [];
        for (const rItem of replyContents) {
          const rTok = getContinuationToken(rItem);
          if (rTok) {
            replyContinuation = rTok;
          }
          const parsedR = resolveNode(
            rItem.commentViewModel || rItem.commentRenderer || rItem.comment,
            true
          );
          if (parsedR) {
            inlineReplies.push(parsedR);
          }
        }

        threads.push({ comment: topComment, inlineReplies, replyContinuation });
      }
    }

    for (const key of resolvedKeys) {
      mutationMap.delete(key);
    }

    return { nextContinuation, threads, flatReplies, sawCommentStructure };
  }

  /**
   * Основной метод сбора
   */
  public async fetchComments(url: string, options: ScrapingOptions): Promise<RawComment[]> {
    const videoId = this.extractVideoId(url);
    if (!videoId) {
      throw new Error('Не удалось извлечь идентификатор видео из ссылки YouTube.');
    }

    console.log(`[YouTube] Запуск сбора комментариев для видео: ${videoId}`);

    if (config.youtubeApiKey) {
      try {
        const comments = await this.fetchViaOfficialApi(videoId, options);
        console.log(`[YouTube API] Собрано через Google API: ${comments.length}`);
        return comments;
      } catch (err: any) {
        const fatalApiError = this.formatOfficialApiFatalError(err);
        if (fatalApiError) {
          throw fatalApiError;
        }
        console.warn(`[YouTube API] Ошибка официального API (${err?.message}). Переключаемся на автономный сбор...`);
      }
    }

    return await this.fetchWithoutApiKey(videoId, options);
  }

  /**
   * Выполняет POST-запрос к /youtubei/v1/next с ретраями при 429 / сетевых сбоях
   */
  private async postInnertubeNext(
    innertubeKey: string,
    clientName: 'WEB' | 'MWEB',
    clientVersion: string,
    continuation: string,
    signal?: AbortSignal
  ): Promise<any> {
    const maxRetries = 4;
    const headers = clientName === 'WEB' ? this.webApiHeaders : this.mwebHeaders;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      this.throwIfAborted(signal);
      try {
        const res = await axios.post(
          `https://www.youtube.com/youtubei/v1/next?key=${encodeURIComponent(innertubeKey)}`,
          {
            context: {
              client: {
                clientName,
                clientVersion,
                hl: 'ru',
                gl: 'RU',
              },
            },
            continuation,
          },
          { headers, timeout: 15000, signal }
        );
        return res.data;
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'CanceledError' || signal?.aborted) {
          this.throwIfAborted(signal);
        }
        if (attempt < maxRetries && this.isRetryableNetworkOrRateError(err)) {
          const extra429 = this.isHttp429(err) ? 1500 : 0;
          const backoff = extra429 + 1200 * Math.pow(2, attempt) + Math.floor(Math.random() * 500);
          console.warn(
            `[YouTube] Сетевая ошибка/лимит ${clientName} (${err?.message || err}). Повтор ${attempt + 1}/${maxRetries} через ${backoff}мс...`
          );
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Сбор через Innertube (WEB commentViewModel + MWEB фолбэк) без API-ключа
   */
  public async fetchWithoutApiKey(videoId: string, options: ScrapingOptions): Promise<RawComment[]> {
    const baseNow = Date.now();
    const {
      innertubeKey,
      continuationToken: initialToken,
      commentsDisabled,
      sourceClient,
      webClientVersion,
    } = await this.resolveCommentsEntry(videoId, options.signal);

    console.log(
      `[YouTube] Ключ: ${Boolean(innertubeKey)}, Токен: ${Boolean(initialToken)}, Клиент: ${sourceClient}, Отключены: ${commentsDisabled}`
    );

    if (commentsDisabled) {
      throw new Error('Комментарии к этому видео отключены автором.');
    }

    if (!initialToken) {
      throw new Error(
        'Не удалось получить доступ к комментариям YouTube. Возможно, комментарии к видео отключены автором.'
      );
    }

    const effectiveClients: InnertubeClientConfig[] = this.clientConfigs.map((cfg) =>
      cfg.clientName === 'WEB' && webClientVersion
        ? { ...cfg, clientVersion: webClientVersion }
        : cfg
    );

    let lastClientError: any = null;

    for (const clientCfg of effectiveClients) {
      this.throwIfAborted(options.signal);
      try {
        let clientInitialToken: string | null = initialToken;

        // Если текущий клиент отличается от клиента, выдавшего initialToken, запрашиваем свежий токен
        if (clientCfg.clientName !== sourceClient) {
          try {
            const freshEntry = await this.resolveDirectNextEntry(
              videoId,
              clientCfg,
              innertubeKey,
              options.signal
            );
            if (freshEntry.commentsDisabled) {
              throw new Error('Комментарии к этому видео отключены автором.');
            }
            if (freshEntry.token) {
              clientInitialToken = freshEntry.token;
            }
          } catch (freshErr: any) {
            if (freshErr?.name === 'AbortError' || options.signal?.aborted) {
              throw freshErr;
            }
            if (this.isHttp429(freshErr)) {
              throw freshErr;
            }
            if (freshErr?.message?.includes('отключены автором')) {
              throw freshErr;
            }
            console.warn(
              `[YouTube] Не удалось получить свежий токен ${clientCfg.clientName}, пробуем исходный (${freshErr?.message || freshErr})`
            );
          }
        }

        const comments: RawComment[] = [];
        const seenCommentIds = new Set<string>();
        const seenTokens = new Set<string>();
        const mutationMap = new Map<string, any>();

        const pushUnique = (c: RawComment) => {
          if (c.commentId) {
            if (seenCommentIds.has(c.commentId)) return;
            seenCommentIds.add(c.commentId);
          }
          comments.push(c);
        };

        let continuationToken: string | null = clientInitialToken;
        let pageIndex = 0;

        while (continuationToken) {
          this.throwIfAborted(options.signal);
          if (seenTokens.has(continuationToken)) {
            console.warn('[YouTube] Повторный continuation token: обнаружен цикл пагинации, завершение.');
            break;
          }
          seenTokens.add(continuationToken);
          pageIndex++;

          const data = await this.postInnertubeNext(
            innertubeKey,
            clientCfg.clientName,
            clientCfg.clientVersion,
            continuationToken,
            options.signal
          );

          const parsed = this.parseInnertubePage(data, mutationMap, baseNow);

          for (const th of parsed.threads) {
            pushUnique(th.comment);

            if (options.includeReplies) {
              for (const inlineReply of th.inlineReplies) {
                pushUnique({ ...inlineReply, isReply: true });
              }

              const replyTokenQueue: string[] = [];
              if (th.replyContinuation) {
                replyTokenQueue.push(th.replyContinuation);
              }
              const seenReplyTokens = new Set<string>();

              while (replyTokenQueue.length > 0) {
                this.throwIfAborted(options.signal);
                const replyToken = replyTokenQueue.shift()!;
                if (seenReplyTokens.has(replyToken)) continue;
                seenReplyTokens.add(replyToken);

                await new Promise((r) => setTimeout(r, 40));

                let replyData: any;
                try {
                  replyData = await this.postInnertubeNext(
                    innertubeKey,
                    clientCfg.clientName,
                    clientCfg.clientVersion,
                    replyToken,
                    options.signal
                  );
                } catch (replyErr: any) {
                  if (replyErr?.name === 'AbortError' || options.signal?.aborted) {
                    throw replyErr;
                  }
                  if (this.isHttp429(replyErr)) {
                    throw replyErr;
                  }
                  console.warn(
                    `[YouTube] Не удалось догрузить ветку ответов (${replyErr?.message || replyErr})`
                  );
                  break;
                }

                const parsedReplies = this.parseInnertubePage(replyData, mutationMap, baseNow);
                for (const fr of parsedReplies.flatReplies) {
                  pushUnique({ ...fr, isReply: true });
                }
                for (const rThread of parsedReplies.threads) {
                  pushUnique({ ...rThread.comment, isReply: true });
                  for (const inlineR of rThread.inlineReplies) {
                    pushUnique({ ...inlineR, isReply: true });
                  }
                  if (rThread.replyContinuation && !seenReplyTokens.has(rThread.replyContinuation)) {
                    replyTokenQueue.push(rThread.replyContinuation);
                  }
                }
                if (parsedReplies.nextContinuation && !seenReplyTokens.has(parsedReplies.nextContinuation)) {
                  replyTokenQueue.push(parsedReplies.nextContinuation);
                }
              }
            }
          }

          if (options.onProgress) {
            await options.onProgress(comments.length);
          }

          // Если первая страница от клиента не дала ни одного комментария, пробуем следующий клиент
          if (pageIndex === 1 && comments.length === 0 && !parsed.nextContinuation) {
            if (!parsed.sawCommentStructure) {
              lastClientError = new Error(
                `YouTube (${clientCfg.clientName}) вернул ответ без структуры комментариев (возможна защита от ботов или изменение формата).`
              );
            }
            break;
          }

          continuationToken = parsed.nextContinuation;
        }

        if (comments.length > 0) {
          console.log(
            `[YouTube] (${clientCfg.clientName}) Успешно выгружено комментариев: ${comments.length}`
          );
          return comments;
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || options.signal?.aborted) {
          throw err;
        }
        lastClientError = err;
        console.warn(
          `[YouTube] Ошибка клиента ${clientCfg.clientName}: ${err?.message || err}`
        );
        if (this.isHttp429(err)) {
          break;
        }
      }
    }

    if (lastClientError) {
      if (this.isHttp429(lastClientError)) {
        throw new Error(
          'YouTube временно ограничил запросы с IP-адреса сервера (ошибка 429 Too Many Requests). ' +
            'Попробуйте позже или добавьте бесплатный YOUTUBE_API_KEY в настройки Render.'
        );
      }
      throw lastClientError;
    }

    return [];
  }

  private mapOfficialComment(snippet: any, commentId: string | undefined, isReply: boolean): RawComment {
    const author = snippet.authorDisplayName || 'Аноним';
    const rawChannelId = snippet.authorChannelId?.value || undefined;
    const userId = rawChannelId || `name:${author}`;
    const profileUrl = rawChannelId
      ? snippet.authorChannelUrl || `https://www.youtube.com/channel/${rawChannelId}`
      : '';

    return {
      userId,
      username: author,
      profileUrl,
      commentText: snippet.textDisplay || snippet.textOriginal || '',
      createdAt: new Date(snippet.publishedAt || Date.now()),
      commentId: commentId || undefined,
      isReply,
    };
  }

  /**
   * Резервный/приоритетный сбор через официальный YouTube Data API v3
   */
  private async fetchViaOfficialApi(videoId: string, options: ScrapingOptions): Promise<RawComment[]> {
    const youtube = google.youtube({
      version: 'v3',
      auth: config.youtubeApiKey,
      timeout: 15000,
    });

    const comments: RawComment[] = [];
    const seenIds = new Set<string>();
    let nextPageToken: string | undefined = undefined;
    const seenPageTokens = new Set<string>();

    const callWithRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        this.throwIfAborted(options.signal);
        try {
          return await fn();
        } catch (err: any) {
          if (err?.name === 'AbortError' || err?.name === 'CanceledError' || options.signal?.aborted) {
            this.throwIfAborted(options.signal);
          }
          const reason = this.extractGoogleApiErrorReason(err);
          if (reason === 'commentsDisabled') {
            const disabledErr: any = new Error('Комментарии к этому видео отключены автором.');
            disabledErr.isCommentsDisabled = true;
            throw disabledErr;
          }
          if (reason && NON_RETRYABLE_GOOGLE_REASONS.has(reason)) {
            throw err;
          }
          if (attempt < 2 && this.isRetryableNetworkOrRateError(err)) {
            await new Promise((r) => setTimeout(r, 1200 * Math.pow(2, attempt)));
            continue;
          }
          throw err;
        }
      }
      throw new Error('YouTube Data API retry limit exceeded');
    };

    const appendOfficialComment = (snippet: any, id: string | undefined, isReply: boolean) => {
      if (!snippet) return;
      if (id && seenIds.has(id)) return;
      if (id) seenIds.add(id);
      comments.push(this.mapOfficialComment(snippet, id, isReply));
    };

    do {
      this.throwIfAborted(options.signal);
      if (nextPageToken) {
        if (seenPageTokens.has(nextPageToken)) break;
        seenPageTokens.add(nextPageToken);
      }

      const response: any = await callWithRetry(() =>
        youtube.commentThreads.list(
          {
            part: ['snippet', 'replies'],
            videoId: videoId,
            maxResults: 100,
            pageToken: nextPageToken,
            textFormat: 'plainText',
          },
          { timeout: 15000, signal: options.signal }
        )
      );

      const items = response.data.items || [];
      for (const item of items) {
        const topSnippet = item.snippet?.topLevelComment?.snippet;
        const topId = item.snippet?.topLevelComment?.id || item.id;
        appendOfficialComment(topSnippet, topId, false);

        if (options.includeReplies && (item.snippet?.totalReplyCount || 0) > 0) {
          const loadedReplies = item.replies?.comments || [];

          for (const reply of loadedReplies) {
            appendOfficialComment(reply.snippet, reply.id, true);
          }

          if (item.snippet.totalReplyCount > loadedReplies.length && item.id) {
            let replyPageToken: string | undefined = undefined;
            const seenReplyTokens = new Set<string>();
            do {
              this.throwIfAborted(options.signal);
              if (replyPageToken) {
                if (seenReplyTokens.has(replyPageToken)) break;
                seenReplyTokens.add(replyPageToken);
              }
              try {
                const repliesRes: any = await callWithRetry(() =>
                  youtube.comments.list(
                    {
                      part: ['snippet'],
                      parentId: item.id,
                      maxResults: 100,
                      pageToken: replyPageToken,
                      textFormat: 'plainText',
                    },
                    { timeout: 15000, signal: options.signal }
                  )
                );

                for (const r of repliesRes.data?.items || []) {
                  appendOfficialComment(r.snippet, r.id, true);
                }

                replyPageToken = repliesRes.data?.nextPageToken || undefined;
              } catch (replyErr: any) {
                if (
                  replyErr?.name === 'AbortError' ||
                  replyErr?.name === 'CanceledError' ||
                  options.signal?.aborted
                ) {
                  this.throwIfAborted(options.signal);
                }
                const status = replyErr?.response?.status || replyErr?.status || replyErr?.code;
                const reason = this.extractGoogleApiErrorReason(replyErr);
                if (
                  replyErr?.isCommentsDisabled ||
                  reason === 'commentsDisabled' ||
                  reason === 'commentNotFound' ||
                  reason === 'parentCommentNotFound' ||
                  reason === 'notFound' ||
                  status === 404
                ) {
                  console.warn(
                    `[YouTube API] Ветка ответов для комментария ${item.id} недоступна (${reason || status}), пропуск.`
                  );
                  break;
                }
                throw replyErr;
              }
            } while (replyPageToken);
          }
        }
      }

      if (options.onProgress) {
        await options.onProgress(comments.length);
      }

      nextPageToken = response.data.nextPageToken || undefined;
    } while (nextPageToken);

    return comments;
  }
}

export const youtubeScraper = new YouTubeScraper();
