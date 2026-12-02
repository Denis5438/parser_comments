import axios from 'axios';
import { google } from 'googleapis';
import { RawComment, ScrapingOptions } from '../types.js';
import { config } from '../config.js';

export function parseCommentDate(timestampUsec?: string, publishedTimeText?: string): Date {
  if (timestampUsec) {
    const ms = Math.floor(parseInt(timestampUsec, 10) / 1000);
    if (!isNaN(ms) && ms > 0) {
      return new Date(ms);
    }
  }
  if (!publishedTimeText) {
    return new Date();
  }
  const lower = publishedTimeText.toLowerCase().trim();
  const match = lower.match(/(\d+)\s*([а-яa-z]+)/);
  if (match) {
    const num = parseInt(match[1], 10);
    const unit = match[2];
    const now = Date.now();
    let diffMs = 0;
    if (unit.startsWith('сек') || unit.startsWith('sec')) diffMs = num * 1000;
    else if (unit.startsWith('мин') || unit.startsWith('min')) diffMs = num * 60 * 1000;
    else if (unit.startsWith('час') || unit.startsWith('hour') || unit.startsWith('hr')) diffMs = num * 3600 * 1000;
    else if (unit.startsWith('ден') || unit.startsWith('дня') || unit.startsWith('дне') || unit.startsWith('day')) diffMs = num * 86400 * 1000;
    else if (unit.startsWith('нед') || unit.startsWith('week')) diffMs = num * 7 * 86400 * 1000;
    else if (unit.startsWith('мес') || unit.startsWith('month')) diffMs = num * 30 * 86400 * 1000;
    else if (unit.startsWith('год') || unit.startsWith('лет') || unit.startsWith('year') || unit.startsWith('yr')) diffMs = num * 365 * 86400 * 1000;

    if (diffMs > 0) {
      return new Date(now - diffMs);
    }
  }
  return new Date();
}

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

  /**
   * Извлекает videoId из различных форматов ссылок YouTube
   */
  public extractVideoId(url: string): string | null {
    try {
      const parsed = new URL(url);
      if (parsed.hostname.includes('youtu.be')) {
        const id = parsed.pathname.slice(1).split('/')[0].split('?')[0];
        return id || null;
      }
      for (const prefix of ['/shorts/', '/live/', '/embed/', '/v/']) {
        if (parsed.pathname.includes(prefix)) {
          const part = parsed.pathname.split(prefix)[1];
          const id = part?.split('/')[0].split('?')[0];
          return id || null;
        }
      }
      return parsed.searchParams.get('v');
    } catch {
      return null;
    }
  }

  private isHttp429(err: any): boolean {
    const status = err?.response?.status || err?.status;
    const msg = String(err?.message || '').toLowerCase();
    return status === 429 || msg.includes('status code 429') || msg.includes('too many requests');
  }

  private isRetryableNetworkOrRateError(err: any): boolean {
    if (this.isHttp429(err)) return true;
    const status = err?.response?.status || err?.status;
    if (status === 500 || status === 502 || status === 503 || status === 504) return true;
    const code = String(err?.code || '').toUpperCase();
    return (
      code === 'ETIMEDOUT' ||
      code === 'ECONNRESET' ||
      code === 'ECONNREFUSED' ||
      code === 'EAI_AGAIN' ||
      code === 'ENOTFOUND'
    );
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

  /**
   * Извлекает токен и API-ключ со страницы /watch с ретраями и fallback через прямой /youtubei/v1/next
   */
  private async resolveCommentsEntry(videoId: string): Promise<{
    innertubeKey: string;
    continuationToken: string | null;
    commentsDisabled: boolean;
  }> {
    let lastError: any = null;

    // Попытка 1: Загрузка watch-страницы (до 2 попыток при временных сбоях, при 429 сразу идем в direct /next)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const pageRes = await axios.get(`https://www.youtube.com/watch?v=${videoId}`, {
          headers: this.browserHeaders,
          timeout: 15000,
        });
        const html = String(pageRes.data);
        const keyMatch = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
        const innertubeKey = keyMatch ? keyMatch[1] : this.defaultApiKey;

        // Сначала парсим ytInitialData (гарантирует токен именно секции комментариев, а не похожих видео)
        let continuationToken: string | null = null;
        let commentsDisabled = false;
        const ytDataMatch = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
        if (ytDataMatch) {
          try {
            const data = JSON.parse(ytDataMatch[1]);
            const parsed = this.extractCommentsTokenFromInitialData(data);
            continuationToken = parsed.token;
            commentsDisabled = parsed.commentsDisabled;
          } catch {}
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
          return { innertubeKey, continuationToken, commentsDisabled };
        }
      } catch (err: any) {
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
    const clientCandidates = [
      { clientName: 'WEB', clientVersion: '2.20241120.01.00', headers: this.webApiHeaders },
      { clientName: 'MWEB', clientVersion: '2.20260101.01.00', headers: this.mwebHeaders },
    ];

    for (const client of clientCandidates) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await axios.post(
            `https://www.youtube.com/youtubei/v1/next?key=${this.defaultApiKey}`,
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
            }
          );

          const parsed = this.extractCommentsTokenFromInitialData(res.data);
          if (parsed.token || parsed.commentsDisabled) {
            return {
              innertubeKey: this.defaultApiKey,
              continuationToken: parsed.token,
              commentsDisabled: parsed.commentsDisabled,
            };
          }
          break;
        } catch (err: any) {
          lastError = err;
          if (this.isRetryableNetworkOrRateError(err) && attempt < 2) {
            const delay = 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
            console.warn(
              `[YouTube] Прямой /next (${client.clientName}) вернул ошибку (${err?.message || err}). Повтор через ${delay}мс...`
            );
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          break;
        }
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
  public parseCommentFromEntityPayload(payload: any, isReply: boolean): RawComment | null {
    const props = payload?.properties;
    const authorObj = payload?.author;
    if (!props) return null;

    const text = props.content?.content ?? '';
    const commentId = props.commentId || undefined;
    const author = authorObj?.displayName || props.authorButtonA11y || 'Аноним';
    const channelId = authorObj?.channelId || commentId || 'unknown_user';
    const canonicalUrl =
      authorObj?.channelCommand?.innertubeCommand?.browseEndpoint?.canonicalBaseUrl;
    const profileUrl = canonicalUrl
      ? `https://www.youtube.com${canonicalUrl}`
      : `https://www.youtube.com/channel/${channelId}`;

    const commentDate = parseCommentDate(undefined, props.publishedTime);

    return {
      userId: channelId,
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
  public parseCommentFromRenderer(c: any, isReply: boolean): RawComment | null {
    if (!c) return null;

    const author =
      c.authorText?.runs?.map((r: any) => r.text).join('') ||
      c.authorText?.simpleText ||
      'Аноним';
    const text =
      c.contentText?.runs?.map((r: any) => r.text).join('') ||
      c.contentText?.simpleText ||
      '';
    const channelId =
      c.authorEndpoint?.browseEndpoint?.browseId || c.commentId || 'unknown_user';
    const canonicalUrl = c.authorEndpoint?.browseEndpoint?.canonicalBaseUrl;
    const profileUrl = canonicalUrl
      ? `https://www.youtube.com${canonicalUrl}`
      : `https://www.youtube.com/channel/${channelId}`;

    const commentDate = parseCommentDate(
      c.timestampUsec,
      c.publishedTimeText?.runs?.[0]?.text || c.publishedTimeText?.simpleText
    );

    return {
      userId: channelId,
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
    mutationMap: Map<string, any>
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

    const resolveNode = (node: any, isReply: boolean): RawComment | null => {
      const vmKey = node?.commentViewModel?.commentKey || node?.commentKey;
      if (vmKey && mutationMap.has(vmKey)) {
        sawCommentStructure = true;
        return this.parseCommentFromEntityPayload(mutationMap.get(vmKey), isReply);
      }
      const renderer = node?.commentRenderer || (node?.authorText ? node : null);
      if (renderer) {
        sawCommentStructure = true;
        return this.parseCommentFromRenderer(renderer, isReply);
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

        // Если это дочерняя страница ответов (элементы прямо commentViewModel / commentRenderer)
        if (item.commentViewModel || item.commentRenderer) {
          const parsedReply = resolveNode(item.commentViewModel || item.commentRenderer, true);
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
          const parsedR = resolveNode(rItem.commentViewModel || rItem.commentRenderer, true);
          if (parsedR) {
            inlineReplies.push(parsedR);
          }
        }

        threads.push({ comment: topComment, inlineReplies, replyContinuation });
      }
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
        if (err?.isCommentsDisabled) {
          throw new Error('Комментарии к этому видео отключены автором.');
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
    continuation: string
  ): Promise<any> {
    const maxRetries = 4;
    const headers = clientName === 'WEB' ? this.webApiHeaders : this.mwebHeaders;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await axios.post(
          `https://www.youtube.com/youtubei/v1/next?key=${innertubeKey}`,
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
          { headers, timeout: 15000 }
        );
        return res.data;
      } catch (err: any) {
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
    const { innertubeKey, continuationToken: initialToken, commentsDisabled } =
      await this.resolveCommentsEntry(videoId);

    console.log(
      `[YouTube] Ключ: ${Boolean(innertubeKey)}, Токен: ${Boolean(initialToken)}, Отключены: ${commentsDisabled}`
    );

    if (commentsDisabled) {
      throw new Error('Комментарии к этому видео отключены автором.');
    }

    if (!initialToken) {
      throw new Error(
        'Не удалось получить доступ к комментариям YouTube. Возможно, комментарии к видео отключены автором.'
      );
    }

    const clientsToTry: Array<{ clientName: 'WEB' | 'MWEB'; clientVersion: string }> = [
      { clientName: 'WEB', clientVersion: '2.20241120.01.00' },
      { clientName: 'MWEB', clientVersion: '2.20260101.01.00' },
    ];

    let lastClientError: any = null;

    for (const clientCfg of clientsToTry) {
      try {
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

        let continuationToken: string | null = initialToken;
        let pageIndex = 0;

        while (continuationToken) {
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
            continuationToken
          );

          const parsed = this.parseInnertubePage(data, mutationMap);

          for (const th of parsed.threads) {
            pushUnique(th.comment);

            if (options.includeReplies) {
              for (const inlineReply of th.inlineReplies) {
                pushUnique(inlineReply);
              }

              let replyToken = th.replyContinuation;
              const seenReplyTokens = new Set<string>();
              while (replyToken && !seenReplyTokens.has(replyToken)) {
                seenReplyTokens.add(replyToken);
                await new Promise((r) => setTimeout(r, 40));

                let replyData: any;
                try {
                  replyData = await this.postInnertubeNext(
                    innertubeKey,
                    clientCfg.clientName,
                    clientCfg.clientVersion,
                    replyToken
                  );
                } catch (replyErr: any) {
                  if (this.isHttp429(replyErr)) {
                    throw replyErr;
                  }
                  console.warn(
                    `[YouTube] Не удалось догрузить ветку ответов (${replyErr?.message || replyErr})`
                  );
                  break;
                }

                const parsedReplies = this.parseInnertubePage(replyData, mutationMap);
                for (const fr of parsedReplies.flatReplies) {
                  pushUnique(fr);
                }
                replyToken = parsedReplies.nextContinuation;
              }
            }
          }

          if (options.onProgress) {
            await options.onProgress(comments.length);
          }

          // Если первая страница от клиента не дала ни одного комментария, а структура отличается — пробуем следующий клиент
          if (pageIndex === 1 && comments.length === 0 && !parsed.nextContinuation) {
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
        lastClientError = err;
        console.warn(
          `[YouTube] Ошибка клиента ${clientCfg.clientName}: ${err?.message || err}`
        );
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

  /**
   * Резервный/приоритетный сбор через официальный YouTube Data API v3
   */
  private async fetchViaOfficialApi(videoId: string, options: ScrapingOptions): Promise<RawComment[]> {
    const youtube = google.youtube({
      version: 'v3',
      auth: config.youtubeApiKey,
    });

    const comments: RawComment[] = [];
    const seenIds = new Set<string>();
    let nextPageToken: string | undefined = undefined;
    const seenPageTokens = new Set<string>();

    const callWithRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await fn();
        } catch (err: any) {
          const reason = err?.errors?.[0]?.reason || err?.response?.data?.error?.errors?.[0]?.reason;
          if (reason === 'commentsDisabled') {
            const disabledErr: any = new Error('Комментарии к этому видео отключены автором.');
            disabledErr.isCommentsDisabled = true;
            throw disabledErr;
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

    do {
      if (nextPageToken) {
        if (seenPageTokens.has(nextPageToken)) break;
        seenPageTokens.add(nextPageToken);
      }

      const response: any = await callWithRetry(() =>
        youtube.commentThreads.list({
          part: ['snippet', 'replies'],
          videoId: videoId,
          maxResults: 100,
          pageToken: nextPageToken,
          textFormat: 'plainText',
        })
      );

      const items = response.data.items || [];
      for (const item of items) {
        const topSnippet = item.snippet?.topLevelComment?.snippet;
        const topId = item.snippet?.topLevelComment?.id || item.id;
        if (topSnippet && (!topId || !seenIds.has(topId))) {
          if (topId) seenIds.add(topId);
          const authorChannelId =
            topSnippet.authorChannelId?.value || topSnippet.authorDisplayName || 'unknown';

          comments.push({
            userId: authorChannelId,
            username: topSnippet.authorDisplayName || 'Аноним',
            profileUrl:
              topSnippet.authorChannelUrl ||
              (authorChannelId !== 'unknown'
                ? `https://www.youtube.com/channel/${authorChannelId}`
                : ''),
            commentText: topSnippet.textDisplay || topSnippet.textOriginal || '',
            createdAt: new Date(topSnippet.publishedAt || Date.now()),
            commentId: topId || undefined,
            isReply: false,
          });
        }

        if (options.includeReplies && (item.snippet?.totalReplyCount || 0) > 0) {
          const loadedReplies = item.replies?.comments || [];

          for (const reply of loadedReplies) {
            const replySnippet = reply.snippet;
            if (replySnippet) {
              if (reply.id && seenIds.has(reply.id)) continue;
              if (reply.id) seenIds.add(reply.id);
              const replyAuthorId =
                replySnippet.authorChannelId?.value ||
                replySnippet.authorDisplayName ||
                'unknown';

              comments.push({
                userId: replyAuthorId,
                username: replySnippet.authorDisplayName || 'Аноним',
                profileUrl:
                  replySnippet.authorChannelUrl ||
                  (replyAuthorId !== 'unknown'
                    ? `https://www.youtube.com/channel/${replyAuthorId}`
                    : ''),
                commentText: replySnippet.textDisplay || replySnippet.textOriginal || '',
                createdAt: new Date(replySnippet.publishedAt || Date.now()),
                commentId: reply.id || undefined,
                isReply: true,
              });
            }
          }

          if (item.snippet.totalReplyCount > loadedReplies.length && item.id) {
            let replyPageToken: string | undefined = undefined;
            const seenReplyTokens = new Set<string>();
            do {
              if (replyPageToken) {
                if (seenReplyTokens.has(replyPageToken)) break;
                seenReplyTokens.add(replyPageToken);
              }
              try {
                const repliesRes: any = await callWithRetry(() =>
                  youtube.comments.list({
                    part: ['snippet'],
                    parentId: item.id,
                    maxResults: 100,
                    pageToken: replyPageToken,
                    textFormat: 'plainText',
                  })
                );

                for (const r of repliesRes.data?.items || []) {
                  if (r.id && seenIds.has(r.id)) continue;
                  if (r.id) seenIds.add(r.id);

                  const rSnippet = r.snippet;
                  if (rSnippet) {
                    const rAuthorId =
                      rSnippet.authorChannelId?.value ||
                      rSnippet.authorDisplayName ||
                      'unknown';

                    comments.push({
                      userId: rAuthorId,
                      username: rSnippet.authorDisplayName || 'Аноним',
                      profileUrl:
                        rSnippet.authorChannelUrl ||
                        (rAuthorId !== 'unknown'
                          ? `https://www.youtube.com/channel/${rAuthorId}`
                          : ''),
                      commentText: rSnippet.textDisplay || rSnippet.textOriginal || '',
                      createdAt: new Date(rSnippet.publishedAt || Date.now()),
                      commentId: r.id || undefined,
                      isReply: true,
                    });
                  }
                }

                replyPageToken = repliesRes.data?.nextPageToken || undefined;
              } catch {
                break;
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
