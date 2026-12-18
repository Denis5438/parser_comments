import { Bot, InlineKeyboard, InputFile } from 'grammy';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { config, validateConfig } from './config.js';
import {
  Platform,
  DeduplicationMode,
  DeduplicationResult,
  RawComment,
  KeywordMatchType,
} from './types.js';
import { youtubeScraper } from './services/youtube.js';
import { vkScraper } from './services/vk.js';
import { dzenScraper } from './services/dzen.js';
import { instagramScraper } from './services/instagram.js';
import { deduplicator } from './services/deduplicator.js';
import { excelService } from './services/excel.js';

/** Telegram HTML entity escaping (Defect 2.1) */
function escapeHtml(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Telegram limits */
const TELEGRAM_MAX_LENGTH = 4096;
const TELEGRAM_CAPTION_MAX_LENGTH = 1024;
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 часов
const SESSION_CLEANUP_INTERVAL_MS = 15 * 60 * 1000; // 15 минут
const MAX_SESSIONS = 200;
const SCRAPE_TIMEOUT_MS = 10 * 60 * 1000; // 10 минут
const MAX_KEYWORDS = 200;
const MAX_KEYWORD_LENGTH = 150;
const MAX_TELEGRAM_FILE_BYTES = 49 * 1024 * 1024; // 49 МБ (лимит Bot API ~50 МБ)

const SCRAPING_LOCK_ALERT =
  '⏳ Идет сбор комментариев. Дождитесь окончания перед изменением настроек.';

const KEYWORD_PROMPT_HTML =
  '✍️ <b>Отправьте кодовые слова — каждое с новой строки:</b>\n\n' +
  '<code>Easy\nУчаствую\nХочу приз\n+</code>\n\n' +
  '<i>(Или отправьте 0 для отмены)</i>';

const HTML_FORMATTING_TAGS = new Set([
  'b',
  'strong',
  'i',
  'em',
  'u',
  'ins',
  's',
  'strike',
  'del',
  'code',
  'pre',
  'a',
  'tg-spoiler',
  'blockquote',
]);

/** Безопасная обрезка строки по длине с учетом суррогатных пар UTF-16 */
function truncateText(text: string, maxLen: number): string {
  if (!text) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  let end = maxLen - 3;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end) + '...';
}

/** Обрезает исходный текст ДО экранирования HTML и гарантирует лимит после экранирования */
function escapeAndCapHtml(raw: string, maxRawLen: number, maxEscapedLen: number): string {
  const truncated = truncateText(raw, maxRawLen);
  const escaped = escapeHtml(truncated);
  if (escaped.length <= maxEscapedLen) {
    return escaped;
  }

  let lo = 0;
  let hi = truncated.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (escapeHtml(truncateText(raw, mid)).length <= maxEscapedLen) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return escapeHtml(truncateText(raw, lo));
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function isTelegramHtmlParseError(err: any): boolean {
  const code = err?.error_code || err?.status;
  const msg = String(err?.description || err?.message || '');
  return (
    code === 400 &&
    /parse|entities|tag|html|can't find end/i.test(msg)
  );
}

/**
 * Находит безопасную позицию разреза, не разрывая HTML-теги (<...>),
 * HTML-сущности (&...;) и суррогатные пары UTF-16.
 */
function adjustSplitIndex(text: string, candidate: number, maxLen: number): number {
  let splitAt = candidate;

  // Не разрываем суррогатную пару
  if (splitAt > 0 && splitAt < text.length) {
    const code = text.charCodeAt(splitAt - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      splitAt -= 1;
    }
  }

  // Не разрываем внутри <tag ...>
  const lastOpenBracket = text.lastIndexOf('<', splitAt - 1);
  if (lastOpenBracket !== -1) {
    const closingAfterOpen = text.indexOf('>', lastOpenBracket);
    if (closingAfterOpen === -1 || closingAfterOpen >= splitAt) {
      if (lastOpenBracket > 0) {
        splitAt = lastOpenBracket;
      } else if (closingAfterOpen !== -1 && closingAfterOpen + 1 <= maxLen) {
        splitAt = closingAfterOpen + 1;
      }
    }
  }

  // Не разрываем внутри HTML-сущности (&amp;, &#123; и т.д.)
  const prefix = text.slice(0, splitAt);
  const entityMatch = prefix.match(/&[a-zA-Z0-9#]{1,10}$/);
  if (entityMatch && splitAt - entityMatch[0].length > 0) {
    splitAt -= entityMatch[0].length;
  }

  if (splitAt <= 0) {
    return Math.min(text.length, maxLen);
  }
  return splitAt;
}

/**
 * Возвращает открытые и незакрытые HTML-теги в фрагменте,
 * чтобы корректно закрыть их в конце чанка и переоткрыть в следующем.
 */
function getOpenHtmlTags(fragment: string): Array<{ name: string; openTag: string }> {
  const stack: Array<{ name: string; openTag: string }> = [];
  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(fragment)) !== null) {
    const fullTag = match[0];
    const tagName = match[1].toLowerCase();
    if (!HTML_FORMATTING_TAGS.has(tagName)) continue;

    if (fullTag.startsWith('</')) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name === tagName) {
          stack.splice(i, 1);
          break;
        }
      }
    } else if (!fullTag.endsWith('/>')) {
      stack.push({ name: tagName, openTag: fullTag });
    }
  }

  return stack;
}

/** Безопасное разбиение простого текста без HTML-тегов и без разрыва суррогатных пар */
function splitPlainText(plain: string, maxLen: number = TELEGRAM_MAX_LENGTH): string[] {
  if (plain.length <= maxLen) return [plain];
  const chunks: string[] = [];
  let remaining = plain;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let splitAt = remaining.lastIndexOf('\n', maxLen);
    if (splitAt <= 0) {
      splitAt = remaining.lastIndexOf(' ', maxLen);
    }
    if (splitAt <= 0) {
      splitAt = maxLen;
    }
    if (splitAt > 0 && splitAt < remaining.length) {
      const code = remaining.charCodeAt(splitAt - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        splitAt -= 1;
      }
    }
    if (splitAt <= 0) {
      splitAt = Math.min(remaining.length, maxLen);
    }
    chunks.push(remaining.slice(0, splitAt));
    let rest = remaining.slice(splitAt);
    if (rest.startsWith('\n') || rest.startsWith(' ')) {
      rest = rest.slice(1);
    }
    remaining = rest;
  }
  return chunks;
}

/** Обрезает кодовое слово до maxLen без разрыва суррогатных пар (без добавления "...") */
function capKeywordLength(keyword: string, maxLen: number): string {
  if (keyword.length <= maxLen) return keyword;
  let end = maxLen;
  const code = keyword.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return keyword.slice(0, end).trim();
}

/** Split a message into chunks that fit Telegram's 4096 char limit without breaking HTML tags */
function splitMessage(text: string, maxLen: number = TELEGRAM_MAX_LENGTH): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  const tagReserve = maxLen > 128 ? 64 : 0;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }

    const searchLimit = Math.max(1, maxLen - tagReserve);
    let splitAt = remaining.lastIndexOf('\n', searchLimit);
    if (splitAt <= 0) {
      splitAt = remaining.lastIndexOf(' ', searchLimit);
    }
    if (splitAt <= 0) {
      splitAt = searchLimit;
    }

    splitAt = adjustSplitIndex(remaining, splitAt, searchLimit);
    let chunk = remaining.slice(0, splitAt);
    let openTags = getOpenHtmlTags(chunk);
    let closingSuffix = openTags
      .slice()
      .reverse()
      .map((t) => `</${t.name}>`)
      .join('');

    // Ограниченный цикл сжатия: гарантируем (chunk + closingSuffix).length <= maxLen
    let shrinkAttempts = 0;
    while (chunk.length + closingSuffix.length > maxLen && splitAt > 1 && shrinkAttempts < 16) {
      shrinkAttempts++;
      const target = Math.max(
        1,
        Math.min(splitAt - 1, maxLen - closingSuffix.length - (shrinkAttempts > 1 ? shrinkAttempts : 0))
      );
      const candidateSplit = adjustSplitIndex(remaining, target, target);
      splitAt =
        candidateSplit < splitAt
          ? candidateSplit
          : Math.max(1, splitAt - Math.max(1, chunk.length + closingSuffix.length - maxLen));
      chunk = remaining.slice(0, splitAt);
      openTags = getOpenHtmlTags(chunk);
      closingSuffix = openTags
        .slice()
        .reverse()
        .map((t) => `</${t.name}>`)
        .join('');
    }

    if (chunk.length + closingSuffix.length > maxLen) {
      return splitPlainText(stripHtmlTags(text), maxLen);
    }

    chunks.push(chunk + closingSuffix);

    let rest = remaining.slice(splitAt);
    if (rest.startsWith('\n') || (rest.startsWith(' ') && splitAt <= searchLimit)) {
      rest = rest.slice(1);
    }
    const reopenPrefix = openTags.map((t) => t.openTag).join('');
    const nextRemaining = rest.length > 0 ? reopenPrefix + rest : '';
    if (rest.length > 0 && nextRemaining.length >= remaining.length) {
      // Не отбрасываем reopenPrefix (чтобы не оставлять осиротевшие закрывающие теги)
      return splitPlainText(stripHtmlTags(text), maxLen);
    }
    remaining = nextRemaining;
  }

  return chunks;
}

/** Извлекает первый URL http(s)://... из произвольного текста (например, из "Поделиться" на телефоне) */
function extractFirstUrl(text: string): string | null {
  const match = text.match(/https?:\/\/\S+/i);
  if (!match) return null;

  const cleaned = match[0]
    .replace(/[.,!?;:'"»”’)\]}>?]+$/u, '')
    .replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase());

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return cleaned;
  } catch {
    return null;
  }
}

function matchesHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/** Строгий определитель платформы по hostname URL */
function detectPlatform(url: string): Platform {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'unknown';
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!hostname) return 'unknown';

    if (
      matchesHost(hostname, 'youtube.com') ||
      matchesHost(hostname, 'youtu.be') ||
      matchesHost(hostname, 'youtube-nocookie.com')
    ) {
      return 'youtube';
    }
    if (
      matchesHost(hostname, 'vk.com') ||
      matchesHost(hostname, 'vk.ru') ||
      matchesHost(hostname, 'vkvideo.ru')
    ) {
      return 'vk';
    }
    if (matchesHost(hostname, 'dzen.ru') || matchesHost(hostname, 'zen.yandex.ru')) {
      return 'dzen';
    }
    if (matchesHost(hostname, 'instagram.com') || matchesHost(hostname, 'instagr.am')) {
      return 'instagram';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Формирует платформо-специфичное сообщение об ошибке */
function buildScrapeErrorMessage(error: any, scrapedPlatform: Platform): string {
  const errorCode = error?.code || error?.error_code;
  const httpStatus = error?.response?.status || error?.status || error?.statusCode;
  const rawMessage = String(error?.message || '');
  const lowerMessage = rawMessage.toLowerCase();
  const apiReason = String(
    error?.errors?.[0]?.reason ||
      error?.response?.data?.error?.errors?.[0]?.reason ||
      ''
  ).toLowerCase();

  const is429 =
    httpStatus === 429 ||
    /status(?:\s+code)?\s*:?\s*429|\bhttp\s+429\b|too many requests/i.test(rawMessage);

  if (error?.name === 'AbortError' || lowerMessage.includes('scrape timeout')) {
    return (
      '⏱️ <b>Превышено время ожидания сбора комментариев (10 минут).</b>\n\n' +
      'Публикация может быть слишком большой или платформа отвечает слишком медленно. Попробуйте повторить попытку позже.'
    );
  }

  if (scrapedPlatform === 'vk') {
    if (
      errorCode === 29 ||
      errorCode === 'RATE_LIMIT' ||
      lowerMessage.includes('rate limit reached')
    ) {
      return '⚠️ <b>Лимит запросов к VK API исчерпан</b> на сегодня. Платформа VK временно ограничивает выгрузку. Пожалуйста, повторите сбор завтра.';
    }

    if (errorCode === 15 || errorCode === 'ACCESS_DENIED') {
      return '🔒 <b>Ошибка доступа ВКонтакте</b>: запись или сообщество закрыто, либо доступ к комментариям ограничен.';
    }

    if (errorCode === 212 || errorCode === 'ACCESS_TO_COMMENTS_DENIED') {
      return '🚫 <b>Комментарии отключены</b> автором к этой публикации ВКонтакте.';
    }

    if (
      errorCode === 28 ||
      errorCode === 'APP_AUTH' ||
      lowerMessage.includes('application authorization failed')
    ) {
      return (
        '🔑 <b>Ограничение сервисного ключа VK API (ошибка 28).</b>\n\n' +
        'Если видео не найдено на стене сообщества с помощью сервисного ключа, отправьте прямую ссылку на запись на стене (например, <code>https://vk.com/wall-...</code>).'
      );
    }

    if (errorCode === 5 || errorCode === 'AUTH') {
      return (
        '🔑 <b>Ошибка авторизации VK API (ошибка 5).</b>\n\n' +
        'Проверьте корректность и срок действия переменной окружения <code>VK_SERVICE_TOKEN</code>.'
      );
    }
  }

  if (scrapedPlatform === 'youtube') {
    if (
      apiReason === 'quotaexceeded' ||
      apiReason === 'dailylimitexceeded' ||
      lowerMessage.includes('quotaexceeded') ||
      lowerMessage.includes('quota exceeded') ||
      (lowerMessage.includes('exceeded') && lowerMessage.includes('quota'))
    ) {
      return (
        '⚠️ <b>Превышена дневная квота YouTube Data API (quotaExceeded).</b>\n\n' +
        'Попробуйте повторить сбор после сброса квоты или укажите другой ключ <code>YOUTUBE_API_KEY</code>.'
      );
    }

    if (
      apiReason === 'keyinvalid' ||
      lowerMessage.includes('keyinvalid') ||
      lowerMessage.includes('api key not valid') ||
      lowerMessage.includes('invalid api key') ||
      lowerMessage.includes('api key expired')
    ) {
      return (
        '🔑 <b>Недействительный ключ <code>YOUTUBE_API_KEY</code>.</b>\n\n' +
        'Проверьте значение переменной окружения <code>YOUTUBE_API_KEY</code> в настройках сервера.'
      );
    }
  }

  if (
    scrapedPlatform === 'dzen' &&
    (error?.isSmartCaptcha || lowerMessage.includes('smartcaptcha') || httpStatus === 403)
  ) {
    return (
      '🛡 <b>Дзен ограничил доступ проверкой SmartCaptcha (HTTP 403) с IP-адреса сервера.</b>\n\n' +
      'Подождите несколько минут и повторите попытку сбора.' +
      (rawMessage ? `\n\n<i>Детали: ${escapeAndCapHtml(rawMessage, 300, 900)}</i>` : '')
    );
  }

  if (
    is429 ||
    (scrapedPlatform === 'vk' && (errorCode === 6 || errorCode === 'TOO_MANY'))
  ) {
    if (scrapedPlatform === 'youtube') {
      return (
        '⏳ <b>YouTube временно ограничил запросы с IP-адреса сервера (ошибка 429).</b>\n\n' +
        'Попробуйте запустить сбор через 1–2 минуты. Для постоянной работы без ограничений на сервере добавьте бесплатный ключ <code>YOUTUBE_API_KEY</code> в переменные окружения Render.'
      );
    }
    if (scrapedPlatform === 'instagram') {
      return (
        '⏳ <b>Instagram временно ограничил запросы с IP-адреса сервера (ошибка 429).</b>\n\n' +
        'Попробуйте повторить сбор через несколько минут. Для более стабильного доступа укажите актуальный <code>INSTAGRAM_SESSION_ID</code> в переменных окружения.'
      );
    }
    if (scrapedPlatform === 'dzen') {
      return (
        '⏳ <b>Дзен временно ограничил количество запросов с IP-адреса сервера (ошибка 429).</b>\n\n' +
        'Пожалуйста, подождите 1–3 минуты и повторите попытку сбора.'
      );
    }
    if (scrapedPlatform === 'vk') {
      return (
        '⏳ <b>ВКонтакте временно ограничил частоту запросов (ошибка 429 / лимит запросов).</b>\n\n' +
        'Пожалуйста, подождите 1–2 минуты и повторите попытку сбора.'
      );
    }
    return (
      '⏳ <b>Платформа временно ограничила запросы (ошибка 429).</b>\n\n' +
      'Подождите 1–2 минуты и повторите попытку сбора.'
    );
  }

  let errorMessage =
    '❌ Произошла ошибка при сборе данных. Попробуйте позже или проверьте ссылку.';
  if (rawMessage) {
    errorMessage += `\n\n<i>Детали: ${escapeAndCapHtml(rawMessage, 500, 1500)}</i>`;
  }
  return errorMessage;
}

interface UserSession {
  url: string;
  platform: Platform;
  mode: DeduplicationMode;
  includeReplies: boolean;
  keywords?: string[];
  keywordMatchType: KeywordMatchType;
  awaitingKeywordInput?: boolean;
  lastResult?: DeduplicationResult;
  isScraping?: boolean;
  isPickingWinner?: boolean;
  pickedWinnerNumbers?: Set<number>;
  updatedAt: number;
}

const sessions = new Map<number, UserSession>();

/** Очищает устаревшие (> 6 часов) и лишние (LRU при size > 200) сессии, сохраняя активные сборы */
function cleanupExpiredSessions(): void {
  const now = Date.now();

  for (const [chatId, sess] of sessions.entries()) {
    if (!sess.isScraping && now - sess.updatedAt > SESSION_TTL_MS) {
      sessions.delete(chatId);
    }
  }

  if (sessions.size <= MAX_SESSIONS) {
    return;
  }

  const evictable = Array.from(sessions.entries())
    .filter(([, sess]) => !sess.isScraping)
    .sort((a, b) => a[1].updatedAt - b[1].updatedAt);

  for (const [chatId] of evictable) {
    if (sessions.size <= MAX_SESSIONS) break;
    sessions.delete(chatId);
  }
}

export function createBot(): Bot {
  const { valid, missing } = validateConfig();
  if (!valid) {
    console.warn(`[ВНИМАНИЕ] Не заполнены переменные окружения: ${missing.join(', ')}`);
  }

  const bot = new Bot(config.telegramBotToken || 'DUMMY_TOKEN_FOR_BUILD', {
    client: { timeoutSeconds: 40 },
  });

  // Периодическая очистка устаревших сессий (не блокирует выход процесса)
  const sessionCleanupTimer = setInterval(cleanupExpiredSessions, SESSION_CLEANUP_INTERVAL_MS);
  sessionCleanupTimer.unref();

  // Глобальный обработчик ошибок (чтобы бот НИКОГДА не падал и не молчал без следа)
  bot.catch(async (err: any) => {
    const inner = err?.error || err;
    const msg = String(inner?.description || inner?.message || inner || '');
    console.error('[GrammY] Перехвачена ошибка в обработчике:', msg);

    const chatId = err?.ctx?.chat?.id;
    const isUnreachable =
      /bot was blocked|chat not found|user is deactivated|forbidden/i.test(msg);
    if (chatId && !isUnreachable && err?.ctx?.api) {
      try {
        await err.ctx.api.sendMessage(
          chatId,
          '⚠️ Произошла внутренняя ошибка при обработке сообщения. Попробуйте повторить через минуту.'
        );
      } catch {}
    }
  });

  // Безопасный ответ на callback_query
  const safeAnswerCallback = async (ctx: any, text?: string, showAlert = false) => {
    try {
      if (text) {
        await ctx.answerCallbackQuery({ text, ...(showAlert ? { show_alert: true } : {}) });
      } else {
        await ctx.answerCallbackQuery();
      }
    } catch {}
  };

  // Безопасная отправка HTML-сообщения с разбиением на чанки и plain-text фолбэком при ошибке парсинга HTML
  async function replyHtmlSafe(
    ctx: any,
    htmlText: string,
    extraOptions: Record<string, any> = {}
  ): Promise<void> {
    const { reply_markup, parse_mode: _ignoredParseMode, ...baseOptions } = extraOptions;
    const chunks = splitMessage(htmlText);

    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const chunkOptions = {
        ...baseOptions,
        ...(isLast && reply_markup ? { reply_markup } : {}),
      };

      try {
        await ctx.reply(chunks[i], {
          ...chunkOptions,
          parse_mode: 'HTML',
        });
      } catch (err: any) {
        if (!isTelegramHtmlParseError(err)) {
          throw err;
        }
        const plainChunks = splitPlainText(stripHtmlTags(chunks[i]));
        for (let j = 0; j < plainChunks.length; j++) {
          const isLastPlain = isLast && j === plainChunks.length - 1;
          await ctx.reply(plainChunks[j], {
            ...baseOptions,
            ...(isLastPlain && reply_markup ? { reply_markup } : {}),
          });
        }
      }
    }
  }

  // Получение активной сессии для редактирования настроек (с блокировкой во время сбора)
  async function getEditableSession(ctx: any): Promise<UserSession | null> {
    const chatId = ctx.chat?.id;
    const session = chatId ? sessions.get(chatId) : undefined;
    if (!session) {
      await safeAnswerCallback(ctx, 'Сессия устарела, отправьте ссылку заново.');
      return null;
    }
    if (session.isScraping) {
      await safeAnswerCallback(ctx, SCRAPING_LOCK_ALERT, true);
      return null;
    }
    session.updatedAt = Date.now();
    return session;
  }

  function buildSettingsView(session: UserSession): { text: string; keyboard: InlineKeyboard } {
    const platformNames: Record<Platform, string> = {
      youtube: 'YouTube 🔴',
      vk: 'ВКонтакте 🔵',
      dzen: 'Дзен 🟠',
      instagram: 'Instagram 🟣',
      unknown: 'Неизвестно',
    };

    const modeLabel =
      session.mode === 'first_wins'
        ? '<b>Засчитывать только 1-й комментарий</b> (дубли отсеиваются)'
        : '<b>Дисквалификация нарушителей</b>';

    const repliesLabel = session.includeReplies
      ? '<b>Включая ветки (все 100% комментов)</b>'
      : '<b>Только основные комменты (без веток)</b>';

    let keywordDesc = 'Все комментарии (без фильтрации по словам)';
    if (session.keywords && session.keywords.length > 0) {
      const wordsPreview =
        session.keywords.length <= 3
          ? session.keywords.map((k) => `«${escapeAndCapHtml(k, 40, 120)}»`).join(', ')
          : session.keywords
              .slice(0, 3)
              .map((k) => `«${escapeAndCapHtml(k, 40, 120)}»`)
              .join(', ') + ' и др.';

      keywordDesc =
        session.keywordMatchType === 'exact'
          ? `Строго одно из слов: ${wordsPreview} (без лишнего текста)`
          : `Любое из слов: ${wordsPreview} (в любом месте фразы)`;
    }

    const keywordBtnText =
      session.keywords && session.keywords.length > 0
        ? `🔤 Слова (${session.keywords.length} шт.): сбросить`
        : `🔤 Задать кодовые слова (в столбик)`;

    const keyboard = new InlineKeyboard()
      .text(
        session.mode === 'first_wins' ? '🟢 1-й коммент (выбран)' : '⚪ Засчитать 1-й',
        'mode_first_wins'
      )
      .text(
        session.mode === 'disqualify' ? '🔴 Дисквалификация (выбрана)' : '⚪ Дисквалификация',
        'mode_disqualify'
      )
      .row()
      .text(
        session.includeReplies ? '💬 Включая ветки (все комменты)' : '❌ Только основные (без веток)',
        'toggle_replies'
      )
      .row()
      .text(keywordBtnText, 'prompt_keyword');

    if (session.keywords && session.keywords.length > 0) {
      keyboard.row().text(
        session.keywordMatchType === 'exact'
          ? '🎯 Режим: Строго точные слова'
          : '🔹 Режим: В любом месте фразы',
        'toggle_match_type'
      );
    }

    keyboard.row().text('🚀 Начать сбор и присвоение номеров', 'start_scraping');

    const text =
      `🔗 <b>Ссылка принята:</b> ${platformNames[session.platform]}\n\n` +
      `⚙️ <b>Параметры проверки:</b>\n` +
      `• Повторы: ${modeLabel}\n` +
      `• Ветки: ${repliesLabel}\n` +
      `• Фильтр слов: ${keywordDesc}\n\n` +
      `Настройте параметры кнопками ниже или нажмите <b>«Начать сбор»</b>:`;

    return { text, keyboard };
  }

  async function sendSettingsMenu(ctx: any, session: UserSession) {
    const { text, keyboard } = buildSettingsView(session);
    try {
      await replyHtmlSafe(ctx, text, {
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      });
    } catch (err: any) {
      console.error(
        `[BOT] Ошибка отправки меню настроек (chat=${ctx.chat?.id}, platform=${session.platform}):`,
        err?.description || err?.message || err
      );
      throw err;
    }
  }

  async function updateSettingsMessage(ctx: any, session: UserSession) {
    const { text, keyboard } = buildSettingsView(session);
    try {
      await ctx.editMessageText(text, {
        parse_mode: 'HTML',
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      });
    } catch {}
  }

  // Команда /start
  bot.command('start', async (ctx) => {
    const session = ctx.chat ? sessions.get(ctx.chat.id) : undefined;
    if (session) {
      session.awaitingKeywordInput = false;
      session.updatedAt = Date.now();
    }

    const welcome =
      `👋 <b>Привет! Я бот для проведения честных розыгрышей и конкурсов.</b>\n\n` +
      `Я умею:\n` +
      `✅ Автоматически собирать комментарии под публикацией\n` +
      `✅ <b>Исключать повторы</b> — тех, кто хитрит и пишет по несколько раз\n` +
      `✅ <b>Фильтровать по списку кодовых слов</b> (каждое с новой строки)\n` +
      `✅ <b>Режимы поиска</b>: строго точное совпадение или в любом месте текста\n` +
      `✅ Учитывать или игнорировать вложенные ответы в ветках\n` +
      `✅ Присваивать каждому участнику честный порядковый номер (1, 2, 3...)\n` +
      `✅ Формировать стильную таблицу Excel для аудита\n` +
      `✅ Определять победителя через встроенный рандомайзер\n\n` +
      `<b>Поддерживаемые площадки:</b>\n` +
      `• YouTube (видео и Shorts)\n` +
      `• ВКонтакте (посты и видео)\n` +
      `• Дзен (статьи, посты и видео)\n` +
      `• Instagram (посты и Reels)\n\n` +
      `👇 <i>Просто отправьте мне ссылку на публикацию с конкурсом!</i>`;

    await ctx.reply(welcome, { parse_mode: 'HTML' });
  });

  // Команда /words
  bot.command('words', async (ctx) => {
    const session = ctx.chat ? sessions.get(ctx.chat.id) : undefined;
    if (!session) {
      await ctx.reply('ℹ️ Сначала отправьте ссылку на публикацию, а затем задайте кодовые слова.');
      return;
    }
    if (session.isScraping) {
      await ctx.reply(SCRAPING_LOCK_ALERT);
      return;
    }
    session.awaitingKeywordInput = true;
    session.updatedAt = Date.now();
    await ctx.reply(KEYWORD_PROMPT_HTML, { parse_mode: 'HTML' });
  });

  // Обработка текстовых сообщений и подписей к медиа
  bot.on(['message:text', 'message:caption'], async (ctx) => {
    const text = (ctx.message.text ?? ctx.message.caption ?? '').trim();
    const session = sessions.get(ctx.chat.id);

    // Если бот ожидал ввод ключевых слов от пользователя
    if (session && session.awaitingKeywordInput) {
      session.awaitingKeywordInput = false;
      session.updatedAt = Date.now();

      if (session.isScraping) {
        await ctx.reply(SCRAPING_LOCK_ALERT);
        return;
      }

      // Разбиваем строго по переводу строки (\n)
      const rawLines = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

      const lowerSingle = rawLines.length === 1 ? rawLines[0].toLowerCase() : '';
      if (
        rawLines.length === 1 &&
        (rawLines[0] === '0' ||
          lowerSingle === 'сброс' ||
          lowerSingle === 'отмена' ||
          lowerSingle === 'все' ||
          lowerSingle === 'всё')
      ) {
        session.keywords = undefined;
        await ctx.reply('✅ Фильтр по словам сброшен: собираем <b>все</b> комментарии.', {
          parse_mode: 'HTML',
        });
      } else if (rawLines.length === 0) {
        await ctx.reply('⚠️ Список кодовых слов пуст. Настройки фильтра не изменены.');
      } else {
        const wasCountTruncated = rawLines.length > MAX_KEYWORDS;
        let truncatedWordCount = 0;
        const lines = rawLines.slice(0, MAX_KEYWORDS).map((word) => {
          if (word.length > MAX_KEYWORD_LENGTH) {
            truncatedWordCount++;
            return capKeywordLength(word, MAX_KEYWORD_LENGTH);
          }
          return word;
        });

        session.keywords = lines;
        session.keywordMatchType = 'exact'; // По умолчанию строгое совпадение

        const maxPreviewWords = 20;
        const maxListChars = 3000;
        const previewLines: string[] = [];
        let currentChars = 0;

        for (let i = 0; i < Math.min(lines.length, maxPreviewWords); i++) {
          const lineStr = `  ${i + 1}. «<b>${escapeAndCapHtml(lines[i], 80, 200)}</b>»`;
          if (previewLines.length > 0 && currentChars + lineStr.length + 1 > maxListChars) {
            break;
          }
          previewLines.push(lineStr);
          currentChars += lineStr.length + 1;
        }

        const hiddenCount = lines.length - previewLines.length;
        const overflowNotice =
          hiddenCount > 0 ? `\n  <i>...и еще ${hiddenCount} слов(а)</i>` : '';

        const truncationNotices: string[] = [];
        if (wasCountTruncated) {
          truncationNotices.push(
            `сохранены первые ${MAX_KEYWORDS} из ${rawLines.length} слов`
          );
        }
        if (truncatedWordCount > 0) {
          truncationNotices.push(
            `усечены ${truncatedWordCount} слов(а) длиннее ${MAX_KEYWORD_LENGTH} символов`
          );
        }
        const truncationWarning =
          truncationNotices.length > 0
            ? `\n\n⚠️ <i>Применены ограничения: ${truncationNotices.join('; ')}.</i>`
            : '';

        const confirmMsg =
          `✅ Установлены кодовые слова (${lines.length} шт.):\n` +
          `${previewLines.join('\n')}${overflowNotice}${truncationWarning}\n\n` +
          `По умолчанию включен режим: <b>«🎯 Строго точное совпадение»</b> (комментарий должен быть равен любому из этих слов без лишнего текста).`;

        await replyHtmlSafe(ctx, confirmMsg);
      }
      await sendSettingsMenu(ctx, session);
      return;
    }

    const extractedUrl = extractFirstUrl(text);
    if (!extractedUrl) {
      await ctx.reply('❌ Пожалуйста, отправьте корректную ссылку на публикацию (начинается с https://)');
      return;
    }

    const platform = detectPlatform(extractedUrl);
    if (platform === 'unknown') {
      await ctx.reply(
        '❌ Не удалось распознать платформу. Поддерживаются ссылки на YouTube, ВКонтакте, Дзен и Instagram.'
      );
      return;
    }

    console.log(
      `[BOT] Пользователь @${ctx.from?.username || ctx.from?.id} прислал ссылку: ${extractedUrl} (${platform})`
    );

    // Defect 2.3: Prevent overwriting an ongoing session if isScraping is true
    const existingSession = sessions.get(ctx.chat.id);
    if (existingSession?.isScraping) {
      existingSession.updatedAt = Date.now();
      await ctx.reply('⚠️ В данный момент уже выполняется сбор комментариев. Дождитесь его завершения.');
      return;
    }

    const newSession: UserSession = {
      url: extractedUrl,
      platform,
      mode: 'first_wins',
      includeReplies: true, // По умолчанию: собирать 100% комментариев, включая ветки
      keywords: undefined,
      keywordMatchType: 'exact',
      awaitingKeywordInput: false,
      updatedAt: Date.now(),
    };
    sessions.set(ctx.chat.id, newSession);
    cleanupExpiredSessions();

    await sendSettingsMenu(ctx, newSession);
  });

  // Переключение типа совпадения слов
  bot.callbackQuery('toggle_match_type', async (ctx) => {
    const session = await getEditableSession(ctx);
    if (!session) return;

    session.keywordMatchType = session.keywordMatchType === 'exact' ? 'contains' : 'exact';
    const statusText =
      session.keywordMatchType === 'exact'
        ? 'Режим: Строго точные слова (без лишнего текста)'
        : 'Режим: В любом месте фразы';

    await safeAnswerCallback(ctx, statusText);
    await updateSettingsMessage(ctx, session);
  });

  // Колбэк запроса ключевых слов
  bot.callbackQuery('prompt_keyword', async (ctx) => {
    const session = await getEditableSession(ctx);
    if (!session) return;

    if (session.keywords && session.keywords.length > 0) {
      session.keywords = undefined;
      session.awaitingKeywordInput = false;
      await safeAnswerCallback(ctx, 'Фильтр по словам сброшен');
      await updateSettingsMessage(ctx, session);
      return;
    }

    session.awaitingKeywordInput = true;
    await safeAnswerCallback(ctx);
    await ctx.reply(KEYWORD_PROMPT_HTML, { parse_mode: 'HTML' });
  });

  // Переключение режима отсева дубликатов
  bot.callbackQuery('mode_first_wins', async (ctx) => {
    const session = await getEditableSession(ctx);
    if (!session) return;

    session.mode = 'first_wins';
    await safeAnswerCallback(ctx, 'Режим: Засчитывать первый комментарий');
    await updateSettingsMessage(ctx, session);
  });

  bot.callbackQuery('mode_disqualify', async (ctx) => {
    const session = await getEditableSession(ctx);
    if (!session) return;

    session.mode = 'disqualify';
    await safeAnswerCallback(ctx, 'Режим: Полная дисквалификация нарушителей');
    await updateSettingsMessage(ctx, session);
  });

  bot.callbackQuery('toggle_replies', async (ctx) => {
    const session = await getEditableSession(ctx);
    if (!session) return;

    session.includeReplies = !session.includeReplies;
    await safeAnswerCallback(
      ctx,
      session.includeReplies
        ? 'Ветки: Включены (собираем все 100% комментов)'
        : 'Ветки: Отключены (только основные)'
    );
    await updateSettingsMessage(ctx, session);
  });

  // Запуск сбора и обработки (не блокирует цикл обновлений grammY)
  bot.callbackQuery('start_scraping', async (ctx) => {
    const chatId = ctx.chat?.id;
    const session = chatId ? sessions.get(chatId) : undefined;
    if (!chatId || !session) {
      await safeAnswerCallback(ctx, 'Сессия устарела, отправьте ссылку заново.');
      return;
    }

    if (session.isScraping) {
      await safeAnswerCallback(
        ctx,
        '⚠️ Сбор комментариев уже запущен! Пожалуйста, дождитесь окончания процесса.'
      );
      return;
    }

    // 🔒 Синхронная установка блокировки и снимок параметров ДО любых await
    session.isScraping = true;
    session.awaitingKeywordInput = false;
    session.updatedAt = Date.now();

    const scrapeConfig = {
      url: session.url,
      platform: session.platform,
      mode: session.mode,
      includeReplies: session.includeReplies,
      keywords: session.keywords ? [...session.keywords] : undefined,
      keywordMatchType: session.keywordMatchType,
    };

    let dispatched = false;
    try {
      await safeAnswerCallback(ctx);
      dispatched = true;

      void (async () => {
        let statusMsg: any = null;
        const abortController = new AbortController();
        const scrapeTimer = setTimeout(() => {
          abortController.abort(new Error('scrape timeout'));
        }, SCRAPE_TIMEOUT_MS);
        scrapeTimer.unref?.();

        try {
          statusMsg = await ctx.reply('⏳ <b>Инициализация подключения к платформе...</b>', {
            parse_mode: 'HTML',
          });

          let lastProgressUpdate = 0;
          const onProgress = async (count: number) => {
            const now = Date.now();
            if (now - lastProgressUpdate > 2500 && statusMsg) {
              lastProgressUpdate = now;
              try {
                await ctx.api.editMessageText(
                  chatId,
                  statusMsg.message_id,
                  `⏳ <b>Выполняется сбор комментариев...</b>\nСобрано: <b>${count}</b> шт.`,
                  { parse_mode: 'HTML' }
                );
              } catch {}
            }
          };

          let rawComments: RawComment[] = [];

          console.log(`[BOT] Старт сбора: URL=${scrapeConfig.url}, платформа=${scrapeConfig.platform}`);

          const scrapingOptions = {
            includeReplies: scrapeConfig.includeReplies,
            keywords: scrapeConfig.keywords,
            keywordMatchType: scrapeConfig.keywordMatchType,
            onProgress,
            signal: abortController.signal,
          };

          if (scrapeConfig.platform === 'youtube') {
            rawComments = await youtubeScraper.fetchComments(scrapeConfig.url, scrapingOptions);
          } else if (scrapeConfig.platform === 'vk') {
            rawComments = await vkScraper.fetchComments(scrapeConfig.url, scrapingOptions);
          } else if (scrapeConfig.platform === 'dzen') {
            rawComments = await dzenScraper.fetchComments(scrapeConfig.url, scrapingOptions);
          } else if (scrapeConfig.platform === 'instagram') {
            rawComments = await instagramScraper.fetchComments(scrapeConfig.url, scrapingOptions);
          }

          if (abortController.signal.aborted) {
            const timeoutErr = new Error('scrape timeout');
            timeoutErr.name = 'AbortError';
            throw timeoutErr;
          }

          console.log(`[BOT] Собрано сырых комментариев: ${rawComments.length}`);

          if (rawComments.length === 0) {
            const emptyMsg =
              'ℹ️ <b>Комментарии не найдены</b> или публикация закрыта настройками приватности.';
            try {
              if (statusMsg) {
                await ctx.api.editMessageText(chatId, statusMsg.message_id, emptyMsg, {
                  parse_mode: 'HTML',
                });
              } else {
                await replyHtmlSafe(ctx, emptyMsg);
              }
            } catch {
              await replyHtmlSafe(ctx, emptyMsg);
            }
            return;
          }

          if (statusMsg) {
            try {
              await ctx.api.editMessageText(
                chatId,
                statusMsg.message_id,
                `⚙️ <i>Обработка комментариев (${rawComments.length} шт.), фильтрация и присвоение номеров...</i>`,
                { parse_mode: 'HTML' }
              );
            } catch {}
          }

          // 1. Дедупликация, проверка списка ключевых слов и нумерация
          const deduplicationResult = deduplicator.processComments(
            rawComments,
            scrapeConfig.mode,
            scrapeConfig.includeReplies,
            scrapeConfig.keywords,
            scrapeConfig.keywordMatchType
          );
          const duplicatesCount = deduplicationResult.duplicates.length;

          // 2. Генерация Excel-отчета
          const excelFilePath = await excelService.generateReport(
            deduplicationResult,
            scrapeConfig.url
          );

          // Освобождаем тяжелый массив duplicates из RAM после записи Excel-файла
          session.lastResult = {
            ...deduplicationResult,
            duplicates: [],
          };
          session.pickedWinnerNumbers = new Set<number>();

          // 3. Проверка лимита размера файла Telegram (~50 МБ) и отправка документа
          const fileStat = await fs.stat(excelFilePath);
          if (fileStat.size > MAX_TELEGRAM_FILE_BYTES) {
            await fs.unlink(excelFilePath).catch(() => {});
            const sizeMb = (fileStat.size / (1024 * 1024)).toFixed(1);
            const tooBigMsg =
              `⚠️ <b>Сформированный файл слишком большой (${sizeMb} МБ).</b>\n\n` +
              'Telegram Bot API позволяет отправлять файлы не больше 50 МБ. ' +
              'Попробуйте сузить выборку (например, задайте кодовые слова или отключите ветки комментариев).';
            try {
              if (statusMsg) {
                await ctx.api.editMessageText(chatId, statusMsg.message_id, tooBigMsg, {
                  parse_mode: 'HTML',
                });
              } else {
                await replyHtmlSafe(ctx, tooBigMsg);
              }
            } catch {
              await replyHtmlSafe(ctx, tooBigMsg);
            }
            return;
          }

          let wordCaption = '';
          if (scrapeConfig.keywords && scrapeConfig.keywords.length > 0) {
            const wordsStr = scrapeConfig.keywords.slice(0, 3).join(', ');
            const suffix = scrapeConfig.keywords.length > 3 ? ' и др.' : '';
            wordCaption =
              scrapeConfig.keywordMatchType === 'exact'
                ? ` (строго слова: ${wordsStr}${suffix})`
                : ` (содержит слова: ${wordsStr}${suffix})`;
          }

          const caption = truncateText(
            `📊 Список участников с номерами (1...${deduplicationResult.participants.length})${wordCaption}`,
            TELEGRAM_CAPTION_MAX_LENGTH
          );

          try {
            await ctx.replyWithDocument(new InputFile(excelFilePath), {
              caption,
            });
          } catch (uploadErr: any) {
            console.error('[BOT] Ошибка отправки Excel-документа:', uploadErr);
            const uploadErrMsg =
              '⚠️ <b>Сбор и обработка завершились, но не удалось отправить Excel-файл в Telegram.</b>\n\n' +
              'Попробуйте повторить позже.' +
              (uploadErr?.message
                ? `\n\n<i>Детали: ${escapeAndCapHtml(String(uploadErr.message), 300, 900)}</i>`
                : '');
            await replyHtmlSafe(ctx, uploadErrMsg);
            try {
              if (statusMsg) {
                await ctx.api.deleteMessage(chatId, statusMsg.message_id);
              }
            } catch {}
            return;
          }

          // 4. Формируем итоговую статистику
          let wordStat = '';
          if (scrapeConfig.keywords && scrapeConfig.keywords.length > 0) {
            const typeStr =
              scrapeConfig.keywordMatchType === 'exact'
                ? 'Строго точные слова'
                : 'В любом месте фразы';
            const previewWords = scrapeConfig.keywords
              .slice(0, 5)
              .map((w) => `«${escapeAndCapHtml(w, 60, 180)}»`)
              .join(', ');
            const extraCount =
              scrapeConfig.keywords.length > 5
                ? ` и еще ${scrapeConfig.keywords.length - 5} слов`
                : '';
            wordStat = `• Список кодовых слов (${scrapeConfig.keywords.length} шт.): ${previewWords}${extraCount} (<i>${typeStr}</i>)\n`;
          }

          const summaryText =
            `🎉 <b>Обработка успешно завершена!</b>\n\n` +
            `📈 <b>Итоги розыгрыша:</b>\n` +
            `• Всего комментариев проверено: <b>${deduplicationResult.totalRawComments}</b>\n` +
            `• Уникальных пользователей: <b>${deduplicationResult.uniqueAuthorsCount}</b>\n` +
            wordStat +
            `• <b>Валидных участников (получили номера): ${deduplicationResult.participants.length}</b>\n` +
            `• Отсеяно дубликатов / не по правилам: <b>${duplicatesCount}</b>\n\n` +
            `📋 <i>Подробная таблица с номерами и отчетом по исключенным прикреплена выше.</i>\n\n` +
            `Вы можете определить победителя прямо сейчас:`;

          const winnerKeyboard = new InlineKeyboard().text(
            '🎲 Выбрать случайного победителя',
            'pick_random_winner'
          );

          await replyHtmlSafe(ctx, summaryText, {
            reply_markup: winnerKeyboard,
          });

          try {
            if (statusMsg) {
              await ctx.api.deleteMessage(chatId, statusMsg.message_id);
            }
          } catch {}
        } catch (error: any) {
          console.error('Ошибка при обработке:', error);
          const errorMessage = buildScrapeErrorMessage(error, scrapeConfig.platform);

          try {
            if (statusMsg && errorMessage.length <= TELEGRAM_MAX_LENGTH) {
              try {
                await ctx.api.editMessageText(chatId, statusMsg.message_id, errorMessage, {
                  parse_mode: 'HTML',
                });
              } catch {
                await replyHtmlSafe(ctx, errorMessage);
                try {
                  await ctx.api.deleteMessage(chatId, statusMsg.message_id);
                } catch {}
              }
            } else {
              await replyHtmlSafe(ctx, errorMessage);
              if (statusMsg) {
                try {
                  await ctx.api.deleteMessage(chatId, statusMsg.message_id);
                } catch {}
              }
            }
          } catch (notifyErr) {
            console.error('[BOT] Не удалось отправить сообщение об ошибке:', notifyErr);
          }
        } finally {
          clearTimeout(scrapeTimer);
          session.isScraping = false;
          session.updatedAt = Date.now();
          cleanupExpiredSessions();
        }
      })();
    } finally {
      if (!dispatched) {
        session.isScraping = false;
        session.updatedAt = Date.now();
      }
    }
  });

  // Рандомайзер победителя
  bot.callbackQuery('pick_random_winner', async (ctx) => {
    const session = sessions.get(ctx.chat?.id || 0);
    if (!session || !session.lastResult || session.lastResult.participants.length === 0) {
      await safeAnswerCallback(
        ctx,
        'Список участников пуст или сессия истекла. Запустите обработку заново.'
      );
      return;
    }

    if (session.isScraping) {
      await safeAnswerCallback(
        ctx,
        '⏳ Идет сбор комментариев. Дождитесь окончания перед выбором победителя.',
        true
      );
      return;
    }

    // Defect 2.4: Debounce/locking to prevent double-click race condition
    if (session.isPickingWinner) {
      await safeAnswerCallback(ctx, '⏳ Определение победителя уже выполняется...');
      return;
    }
    session.isPickingWinner = true;
    session.updatedAt = Date.now();

    try {
      const resultRef = session.lastResult;
      const participants = resultRef.participants;
      if (!session.pickedWinnerNumbers) {
        session.pickedWinnerNumbers = new Set<number>();
      }
      const winnerSet = session.pickedWinnerNumbers;

      let available = participants.filter((p) => !winnerSet.has(p.number));
      let startedNewRound = false;

      if (available.length === 0) {
        winnerSet.clear();
        available = participants;
        startedNewRound = true;
      }

      // Defect 2.7: Use crypto.randomInt instead of Math.random()
      const randomIndex = crypto.randomInt(0, available.length);
      const winner = available[randomIndex];

      await safeAnswerCallback(ctx, `🎉 Выбран победитель №${winner.number}!`);

      const roundNotice = startedNewRound
        ? `🔄 <i>Все участники (${participants.length} чел.) уже были выбраны — начат новый раунд!</i>\n\n`
        : '';

      const safeUsername = escapeAndCapHtml(winner.username, 150, 400);
      const safeProfileUrl = winner.profileUrl
        ? escapeAndCapHtml(winner.profileUrl, 300, 600)
        : 'не указан';
      const safeCommentText = escapeAndCapHtml(winner.commentText, 1000, 2200);
      const formattedCreatedAt =
        winner.createdAt instanceof Date && !Number.isNaN(winner.createdAt.getTime())
          ? winner.createdAt.toLocaleString('ru-RU', {
              timeZone: 'Europe/Moscow',
            })
          : '—';

      // Defect 2.1: HTML escaping for winner announcement dynamic fields
      const winnerText =
        `${roundNotice}` +
        `🏆 <b>ПОБЕДИТЕЛЬ РОЗЫГРЫША!</b>\n\n` +
        `🎯 <b>Счастливый номер:</b> №${winner.number}\n` +
        `👤 <b>Участник:</b> ${safeUsername}\n` +
        `🔗 <b>Профиль:</b> ${safeProfileUrl}\n` +
        `💬 <b>Комментарий:</b> «<i>${safeCommentText}</i>»\n` +
        `📅 <b>Дата публикации:</b> ${formattedCreatedAt}\n\n` +
        `<i>(Победитель выбран случайно из диапазона 1...${participants.length})</i>`;

      const nextKeyboard = new InlineKeyboard().text(
        '🔄 Выбрать другого (переиграть)',
        'pick_random_winner'
      );

      await replyHtmlSafe(ctx, winnerText, {
        reply_markup: nextKeyboard,
        link_preview_options: { is_disabled: true },
      });

      if (session.lastResult === resultRef) {
        winnerSet.add(winner.number);
      }
    } finally {
      setTimeout(() => {
        session.isPickingWinner = false;
      }, 500);
    }
  });

  return bot;
}
