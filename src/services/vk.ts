import { VK, APIError, APIErrorCode, APIRequest, SequentialWorker } from 'vk-io';
import { RawComment, ScrapingOptions } from '../types.js';
import { config } from '../config.js';
import { vkLimiter } from './vkLimiter.js';

/**
 * Custom SequentialWorker that surfaces Error 6 (TOO_MANY) immediately
 * instead of swallowing and requeuing it infinitely inside vk-io,
 * allowing VkRateLimiter to enforce circuit-breaker backoff and maxRetries.
 */
class NoTooManyRetryWorker extends SequentialWorker {
  override async handleError(request: APIRequest, error: APIError): Promise<void> {
    if (error.code === APIErrorCode.TOO_MANY) {
      request.captchaValidate?.reject(error);
      request.reject(error);
      return;
    }
    await super.handleError(request, error);
  }
}

// Shared singleton VK client
let sharedVkClient: VK | null = null;
export function getVkClient(): VK {
  if (!sharedVkClient) {
    sharedVkClient = new VK({
      token: config.vkServiceToken,
      apiLimit: 2.5,
      apiMode: 'sequential',
      apiRequestMode: 'sequential',
      apiRetryLimit: 0,
      apiWait: 0,
    });
    const apiWithWorker = sharedVkClient.api as unknown as {
      worker: SequentialWorker;
      getWorker: () => SequentialWorker;
    };
    apiWithWorker.getWorker = () => new NoTooManyRetryWorker(sharedVkClient!.api);
    apiWithWorker.worker = apiWithWorker.getWorker();
  } else if (config.vkServiceToken && sharedVkClient.api.options.token !== config.vkServiceToken) {
    sharedVkClient.api.options.token = config.vkServiceToken;
  }
  return sharedVkClient;
}

const VK_USER_FIELDS = ['first_name', 'last_name'] as const;
const FATAL_VK_ERROR_CODES = new Set([5, 15, 28, 29, 212]);
const MAX_WALL_SEARCH_PAGES = 5;

const ALLOWED_VK_DOMAINS = ['vk.com', 'vk.ru', 'vkvideo.ru'] as const;
const VK_OBJECT_REGEX = /(?:^|[^a-zA-Z0-9])(wall|video|clip)(-?\d+)_(\d+)(?:$|[^a-zA-Z0-9])/i;

export class VkScraper {
  private isAllowedVkHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return ALLOWED_VK_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      const err: any = new Error('Сбор комментариев VK отменён.');
      err.name = 'AbortError';
      throw err;
    }
  }

  /**
   * Извлекает тип объекта (wall или video), owner_id и item_id из ссылки ВКонтакте
   */
  public parseUrl(url: string): { type: 'wall' | 'video'; ownerId: number; itemId: number } | null {
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      if (!this.isAllowedVkHost(parsed.hostname)) {
        return null;
      }
      const pathname = parsed.pathname;

      // Форматы с query-параметрами: ?w=wall-123_456, ?w=video-123_456, ?w=clip-123_456, ?z=...
      for (const paramName of ['w', 'z']) {
        const paramVal = parsed.searchParams.get(paramName);
        if (paramVal) {
          const match = paramVal.match(VK_OBJECT_REGEX);
          if (match) {
            return {
              type: match[1].toLowerCase() === 'wall' ? 'wall' : 'video',
              ownerId: parseInt(match[2], 10),
              itemId: parseInt(match[3], 10),
            };
          }
        }
      }

      // Прямые форматы: /wall-123_456, /video-123_456, /clip-123_456 (в т.ч. vkvideo.ru/clip-123_456)
      const directMatch = pathname.match(VK_OBJECT_REGEX);
      if (directMatch) {
        return {
          type: directMatch[1].toLowerCase() === 'wall' ? 'wall' : 'video',
          ownerId: parseInt(directMatch[2], 10),
          itemId: parseInt(directMatch[3], 10),
        };
      }

      return null;
    } catch {
      return null;
    }
  }

  private mergeAuthors(response: any, profilesMap: Map<number, string>): void {
    for (const p of response?.profiles || []) {
      const fullName = `${p.first_name || ''} ${p.last_name || ''}`.trim();
      profilesMap.set(p.id, fullName || `ID ${p.id}`);
    }
    for (const g of response?.groups || []) {
      profilesMap.set(-g.id, g.name || 'Сообщество');
    }
  }

  private buildProfileUrl(fromId: number): string {
    if (fromId > 0) return `https://vk.com/id${fromId}`;
    if (fromId < 0) return `https://vk.com/club${Math.abs(fromId)}`;
    return '';
  }

  private mapComment(
    item: any,
    profilesMap: Map<number, string>,
    isReplyOverride?: boolean
  ): RawComment | null {
    if (!item || item.deleted) return null;
    if (!item.from_id && item.from_id !== 0) return null;

    const fromId = Number(item.from_id);
    if (Number.isNaN(fromId)) return null;

    const authorName = profilesMap.get(fromId) || `ID ${fromId}`;
    const isReply = isReplyOverride ?? Boolean(item.reply_to_comment || item.reply_to_user);
    const userId = fromId === 0 ? `0:${item.id ?? ''}` : String(fromId);
    const createdAt =
      typeof item?.date === 'number' && item.date > 0
        ? new Date(item.date * 1000)
        : new Date(NaN);

    return {
      userId,
      username: authorName,
      profileUrl: this.buildProfileUrl(fromId),
      commentText: item.text ?? item.message ?? '',
      createdAt,
      commentId: item.id !== undefined && item.id !== null ? String(item.id) : undefined,
      isReply,
    };
  }

  private appendUniqueComment(
    raw: RawComment | null,
    comments: RawComment[],
    seenCommentIds: Set<string>
  ): void {
    if (!raw) return;
    if (raw.commentId) {
      if (seenCommentIds.has(raw.commentId)) return;
      seenCommentIds.add(raw.commentId);
    }
    comments.push(raw);
  }

  private callCommentsEndpoint(
    vk: VK,
    target: { type: 'wall' | 'video'; ownerId: number; itemId: number },
    offset: number,
    count: number,
    commentId?: number,
    includeReplies: boolean = true
  ): Promise<any> {
    const baseParams = {
      owner_id: target.ownerId,
      offset,
      count,
      extended: 1,
      fields: [...VK_USER_FIELDS] as any,
      need_likes: 0,
      sort: 'asc' as const,
      ...(commentId !== undefined
        ? { comment_id: commentId }
        : { thread_items_count: includeReplies ? 10 : 0 }),
    };

    if (target.type === 'wall') {
      return vk.api.wall.getComments({
        ...baseParams,
        post_id: target.itemId,
      });
    }

    return vk.api.video.getComments({
      ...baseParams,
      video_id: target.itemId,
    });
  }

  private isMissingThreadError(err: any): boolean {
    const code = Number(err?.code ?? err?.error_code);
    if (FATAL_VK_ERROR_CODES.has(code)) return false;
    const msg = String(err?.message || '').toLowerCase();
    if (
      msg.includes('not found') ||
      msg.includes('deleted') ||
      msg.includes('unknown thread')
    ) {
      return true;
    }
    if (code === 100) {
      return (
        msg.includes('does not exist') ||
        msg.includes('no such') ||
        msg.includes('missing')
      );
    }
    return false;
  }

  private postContainsVideo(post: any, ownerId: number, videoId: number): boolean {
    const hasMatchingAttachment = (attachments: any): boolean => {
      if (!Array.isArray(attachments)) return false;
      return attachments.some(
        (a: any) =>
          a?.type === 'video' &&
          a?.video?.owner_id === ownerId &&
          a?.video?.id === videoId
      );
    };

    if (hasMatchingAttachment(post?.attachments)) {
      return true;
    }

    if (Array.isArray(post?.copy_history)) {
      for (const repost of post.copy_history) {
        if (this.postContainsVideo(repost, ownerId, videoId)) {
          return true;
        }
      }
    }

    return false;
  }

  private async resolveVideoToWallPost(
    vk: VK,
    ownerId: number,
    videoId: number,
    signal?: AbortSignal
  ): Promise<{ type: 'wall'; ownerId: number; itemId: number } | null> {
    this.throwIfAborted(signal);

    let videoDate: number | null = null;
    try {
      const videoInfo: any = await vkLimiter.execute(
        () => vk.api.video.get({ videos: `${ownerId}_${videoId}` }),
        `video.get (${ownerId}_${videoId})`
      );
      const firstVideo = videoInfo?.items?.[0];
      if (typeof firstVideo?.date === 'number' && firstVideo.date > 0) {
        videoDate = firstVideo.date;
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
      console.warn(
        `[VK] Не удалось получить метаданные видео ${ownerId}_${videoId} через video.get: ${err?.message || err}`
      );
    }

    let offset = 0;
    const pageSize = 100;

    for (let page = 0; page < MAX_WALL_SEARCH_PAGES; page++) {
      this.throwIfAborted(signal);

      let wallResponse: any;
      try {
        wallResponse = await vkLimiter.execute(
          () =>
            vk.api.wall.get({
              owner_id: ownerId,
              count: pageSize,
              offset,
            }),
          `wall.get (${ownerId}, offset ${offset})`
        );
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw err;
        }
        console.warn(
          `[VK] Не удалось просмотреть стену ${ownerId} для поиска видео ${ownerId}_${videoId}: ${err?.message || err}`
        );
        return null;
      }

      const items: any[] = Array.isArray(wallResponse?.items) ? wallResponse.items : [];
      if (items.length === 0) {
        break;
      }

      let oldestNonPinnedDate: number | null = null;
      for (const post of items) {
        if (typeof post?.id === 'number' && this.postContainsVideo(post, ownerId, videoId)) {
          return { type: 'wall', ownerId, itemId: post.id };
        }
        if (!post?.is_pinned && typeof post?.date === 'number' && post.date > 0) {
          oldestNonPinnedDate =
            oldestNonPinnedDate === null ? post.date : Math.min(oldestNonPinnedDate, post.date);
        }
      }

      if (
        videoDate !== null &&
        oldestNonPinnedDate !== null &&
        oldestNonPinnedDate < videoDate - 86400
      ) {
        break;
      }

      offset += items.length;
      if (typeof wallResponse?.count === 'number' && offset >= wallResponse.count) {
        break;
      }
    }

    return null;
  }

  private async collectThreadReplies(
    vk: VK,
    target: { type: 'wall' | 'video'; ownerId: number; itemId: number },
    parentItem: any,
    profilesMap: Map<number, string>,
    comments: RawComment[],
    seenCommentIds: Set<string>,
    signal?: AbortSignal
  ): Promise<void> {
    const thread = parentItem?.thread;
    if (!thread || !thread.count || thread.count <= 0) {
      return;
    }

    const threadComments: any[] = [];
    if (Array.isArray(thread.items) && thread.items.length > 0) {
      threadComments.push(...thread.items);
    }

    try {
      let threadOffset = threadComments.length;
      while (threadOffset < thread.count) {
        this.throwIfAborted(signal);
        const threadResponse = await vkLimiter.execute(
          () => this.callCommentsEndpoint(vk, target, threadOffset, 100, parentItem.id, true),
          `${target.type}.getComments thread ${parentItem.id} (offset ${threadOffset})`
        );

        this.mergeAuthors(threadResponse, profilesMap);

        if (!threadResponse?.items || threadResponse.items.length === 0) {
          break;
        }

        threadComments.push(...threadResponse.items);
        threadOffset += threadResponse.items.length;
      }
    } catch (threadErr: any) {
      if (threadErr?.name === 'AbortError' || signal?.aborted) {
        throw threadErr;
      }
      if (!this.isMissingThreadError(threadErr)) {
        throw threadErr;
      }
      console.warn(
        `[VK Scraper] Не удалось загрузить ветку ответов для комментария ${parentItem.id}: ${threadErr?.message || threadErr}`
      );
    }

    for (const reply of threadComments) {
      const mapped = this.mapComment(reply, profilesMap, true);
      this.appendUniqueComment(mapped, comments, seenCommentIds);
    }
  }

  /**
   * Выкачивает комментарии к публикации или видео ВКонтакте
   */
  public async fetchComments(url: string, options: ScrapingOptions): Promise<RawComment[]> {
    const target = this.parseUrl(url);
    if (!target) {
      throw new Error(
        'Не удалось распознать ссылку VK. Поддерживаются ссылки вида vk.com/wall-123_456, vk.com/video-123_456 или vk.com/clip-123_456'
      );
    }

    if (!config.vkServiceToken) {
      throw new Error(
        'Не указан VK_SERVICE_TOKEN в файле .env. Создайте приложение на vk.com/dev и скопируйте сервисный ключ.'
      );
    }

    const vk = getVkClient();
    const comments: RawComment[] = [];
    const seenCommentIds = new Set<string>();
    const profilesMap = new Map<number, string>();

    let activeTarget = target;
    let videoFallbackAttempted = false;
    let offset = 0;
    const count = 100;
    let totalCount = Infinity;

    while (offset < totalCount) {
      this.throwIfAborted(options.signal);

      let response: any;
      try {
        response = await vkLimiter.execute(
          () =>
            this.callCommentsEndpoint(
              vk,
              activeTarget,
              offset,
              count,
              undefined,
              options.includeReplies
            ),
          `${activeTarget.type}.getComments (offset ${offset})`
        );
      } catch (err: any) {
        const errCode = Number(err?.code ?? err?.error_code);
        if (errCode === 28 && activeTarget.type === 'video' && !videoFallbackAttempted) {
          videoFallbackAttempted = true;
          this.throwIfAborted(options.signal);
          const post = await this.resolveVideoToWallPost(
            vk,
            activeTarget.ownerId,
            activeTarget.itemId,
            options.signal
          );
          if (post) {
            console.log(
              `[VK] Видео ${activeTarget.ownerId}_${activeTarget.itemId} автоматически связано с постом wall${post.ownerId}_${post.itemId}`
            );
            activeTarget = post;
            offset = 0;
            totalCount = Infinity;
            continue;
          }
          const guidanceErr: any = new Error(
            'Сервисный ключ VK не имеет доступа к комментариям видео и клипов (ошибка VK 28: video.getComments), ' +
              'и связанный пост на стене сообщества автоматически не найден. ' +
              'Пожалуйста, отправьте прямую ссылку на пост на стене сообщества (например, https://vk.com/wall-123456_789).'
          );
          guidanceErr.code = 28;
          throw guidanceErr;
        }
        throw err;
      }

      const reportedCount =
        typeof response?.current_level_count === 'number'
          ? response.current_level_count
          : response?.count;
      totalCount = typeof reportedCount === 'number' ? reportedCount : totalCount;

      if (!response?.items || response.items.length === 0) {
        break;
      }

      this.mergeAuthors(response, profilesMap);

      for (const item of response.items) {
        // Добавляем родительский комментарий только если он не удален и не является ответом при includeReplies=false
        if (!item?.deleted) {
          const isReply = Boolean(item?.reply_to_comment || item?.reply_to_user);
          if (options.includeReplies || !isReply) {
            const mapped = this.mapComment(item, profilesMap, isReply);
            this.appendUniqueComment(mapped, comments, seenCommentIds);
          }
        }

        // Извлекаем ветку ответов (threads) даже если сам родительский комментарий удален
        if (options.includeReplies && item?.thread && item.thread.count > 0) {
          await this.collectThreadReplies(
            vk,
            activeTarget,
            item,
            profilesMap,
            comments,
            seenCommentIds,
            options.signal
          );
        }
      }

      offset += response.items.length;
      if (options.onProgress) {
        await options.onProgress(comments.length);
      }
    }

    return comments;
  }
}

export const vkScraper = new VkScraper();
