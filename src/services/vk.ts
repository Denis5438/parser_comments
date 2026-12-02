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

const VK_USER_FIELDS = ['screen_name', 'first_name', 'last_name'] as const;
const FATAL_VK_ERROR_CODES = new Set([5, 15, 29, 212]);

export class VkScraper {
  /**
   * Извлекает тип объекта (wall или video), owner_id и item_id из ссылки ВКонтакте
   */
  public parseUrl(url: string): { type: 'wall' | 'video'; ownerId: number; itemId: number } | null {
    try {
      const parsed = new URL(url.trim());
      const pathname = parsed.pathname;

      // Форматы с query-параметрами: ?w=wall-123_456, ?w=video-123_456, ?w=clip-123_456, ?z=...
      for (const paramName of ['w', 'z']) {
        const paramVal = parsed.searchParams.get(paramName);
        if (paramVal) {
          const match = paramVal.match(/(wall|video|clip)(-?\d+)_(\d+)/i);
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
      const directMatch = pathname.match(/\/(wall|video|clip)(-?\d+)_(\d+)/i);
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

    return {
      userId: String(fromId),
      username: authorName,
      profileUrl: this.buildProfileUrl(fromId),
      commentText: item.text ?? item.message ?? '',
      createdAt: new Date((item.date || 0) * 1000),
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
    commentId?: number
  ): Promise<any> {
    const baseParams = {
      owner_id: target.ownerId,
      offset,
      count,
      extended: 1,
      fields: [...VK_USER_FIELDS] as any,
      need_likes: 0,
      sort: 'asc' as const,
      ...(commentId !== undefined ? { comment_id: commentId } : { thread_items_count: 10 }),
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
    if (code === 100) return true;
    const msg = String(err?.message || '').toLowerCase();
    return (
      msg.includes('not found') ||
      msg.includes('deleted') ||
      msg.includes('unknown thread') ||
      msg.includes('comment_id')
    );
  }

  private async collectThreadReplies(
    vk: VK,
    target: { type: 'wall' | 'video'; ownerId: number; itemId: number },
    parentItem: any,
    profilesMap: Map<number, string>,
    comments: RawComment[],
    seenCommentIds: Set<string>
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
        const threadResponse = await vkLimiter.execute(
          () => this.callCommentsEndpoint(vk, target, threadOffset, 100, parentItem.id),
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

    let offset = 0;
    const count = 100;
    let totalCount = Infinity;

    while (offset < totalCount) {
      const response = await vkLimiter.execute(
        () => this.callCommentsEndpoint(vk, target, offset, count),
        `${target.type}.getComments (offset ${offset})`
      );

      totalCount = typeof response?.count === 'number' ? response.count : totalCount;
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
          await this.collectThreadReplies(vk, target, item, profilesMap, comments, seenCommentIds);
        }
      }

      offset += count;
      if (options.onProgress) {
        await options.onProgress(comments.length);
      }
    }

    return comments;
  }
}

export const vkScraper = new VkScraper();
