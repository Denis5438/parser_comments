import assert from 'node:assert';
import { instagramScraper } from '../src/services/instagram.js';
import { youtubeScraper, parseCommentDate } from '../src/services/youtube.js';
import { vkScraper } from '../src/services/vk.js';

console.log('🧪 Запуск тестов Scrapers (Instagram, YouTube, VK)...');

// =========================================================================
// 1. INSTAGRAM SHORTCODE & REELS PARSING (Defect 1.4)
// =========================================================================
console.log('\n--- Тест 1: Instagram Shortcode Parsing & /reels/ Support (Defect 1.4) ---');

// Тест /reels/ с разным регистром и слэшами
const reelsUrl1 = 'https://www.instagram.com/reels/C_7xyz123-_/';
assert.strictEqual(
  instagramScraper.extractShortcode(reelsUrl1),
  'C_7xyz123-_',
  'Ссылка /reels/ должна корректно парситься'
);

const reelsUrl2 = 'https://instagram.com/reels/ABCDEF123?utm_source=ig_web_copy_link';
assert.strictEqual(
  instagramScraper.extractShortcode(reelsUrl2),
  'ABCDEF123',
  'Ссылка /reels/ с query-параметрами должна корректно парситься'
);

// Тест стандартного /reel/
const reelUrl = 'https://www.instagram.com/reel/C89abcdef/';
assert.strictEqual(instagramScraper.extractShortcode(reelUrl), 'C89abcdef');

// Тест публикации /p/
const postUrl = 'https://www.instagram.com/p/B_123456789/';
assert.strictEqual(instagramScraper.extractShortcode(postUrl), 'B_123456789');

// Тест IGTV /tv/
const tvUrl = 'https://www.instagram.com/tv/XYZ987654/';
assert.strictEqual(instagramScraper.extractShortcode(tvUrl), 'XYZ987654');

// Неподдерживаемые или профильные ссылки должны возвращать null
assert.strictEqual(instagramScraper.extractShortcode('https://www.instagram.com/username/'), null);
assert.strictEqual(instagramScraper.extractShortcode('https://www.instagram.com/explore/'), null);
assert.strictEqual(instagramScraper.extractShortcode('https://www.instagram.com/reels/audio/12345/'), null);
assert.strictEqual(instagramScraper.extractShortcode('https://www.instagram.com/share/reel/abc/'), null);
assert.strictEqual(instagramScraper.extractShortcode('invalid-url'), null);

// Проверка вычисления MediaId из shortcode
const mediaId = instagramScraper.shortcodeToMediaId('B_123456789');
assert.ok(typeof mediaId === 'string' && /^\d+$/.test(mediaId), 'MediaId должен быть строкой из цифр');

console.log('✅ Тест 1 пройден: Instagram shortcode парсер корректно поддерживает /reels/, /reel/, /p/, /tv/');

// =========================================================================
// 2. YOUTUBE VIDEO ID & DATE PARSER (Defect 1.5)
// =========================================================================
console.log('\n--- Тест 2: YouTube Video ID & Date Parser (Defect 1.5) ---');

// Тесты парсинга URL YouTube: watch?v=, youtu.be/, /shorts/, live/, embed/
assert.strictEqual(youtubeScraper.extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(youtubeScraper.extractVideoId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(youtubeScraper.extractVideoId('https://youtu.be/wieGWjd8mQM?is=wUw8ESEEu8PGPkcK'), 'wieGWjd8mQM');
assert.strictEqual(youtubeScraper.extractVideoId('https://youtu.be/wieGWjd8mQM/'), 'wieGWjd8mQM');
assert.strictEqual(youtubeScraper.extractVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ/'), 'dQw4w9WgXcQ');
assert.strictEqual(youtubeScraper.extractVideoId('https://www.youtube.com/live/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(youtubeScraper.extractVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(youtubeScraper.extractVideoId('https://youtu.be/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(youtubeScraper.extractVideoId('https://notyoutube.com/watch?v=dQw4w9WgXcQ'), null);

// Тест извлечения токена строго из comments-section (игнорируя рекомендации)
const mockInitialData = {
  contents: {
    twoColumnWatchNextResults: {
      results: {
        results: {
          contents: [
            { itemSectionRenderer: { targetId: 'related', contents: [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'WRONG_RELATED_TOKEN' } } } }] } },
            { itemSectionRenderer: { targetId: 'comments-section', contents: [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'CORRECT_COMMENTS_TOKEN' } } } }] } },
          ],
        },
      },
    },
  },
};
const parsedTokenResult = youtubeScraper.extractCommentsTokenFromInitialData(mockInitialData);
assert.strictEqual(parsedTokenResult.token, 'CORRECT_COMMENTS_TOKEN', 'Должен извлекаться токен именно из comments-section');
assert.strictEqual(parsedTokenResult.commentsDisabled, false);

// Тест парсинга современной схемы commentViewModel + frameworkUpdates.entityBatchUpdate.mutations
const mutMap = new Map<string, any>();
const mockWebResponse = {
  frameworkUpdates: {
    entityBatchUpdate: {
      mutations: [
        {
          entityKey: 'key_top_1',
          payload: {
            commentEntityPayload: {
              properties: {
                commentId: 'c_1',
                content: { content: 'Иван-поле!' },
                publishedTime: '2 часа назад',
              },
              author: {
                displayName: '@tester',
                channelId: 'UC_TEST_1',
                channelCommand: { innertubeCommand: { browseEndpoint: { canonicalBaseUrl: '/@tester' } } },
              },
            },
          },
        },
      ],
    },
  },
  onResponseReceivedEndpoints: [
    {
      reloadContinuationItemsCommand: {
        continuationItems: [
          {
            commentThreadRenderer: {
              commentViewModel: { commentViewModel: { commentKey: 'key_top_1' } },
              replies: {
                commentRepliesRenderer: {
                  contents: [
                    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'REPLY_CONT_1' } } } },
                  ],
                },
              },
            },
          },
          { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'NEXT_PAGE_1' } } } },
        ],
      },
    },
  ],
};
const parsedWebPage = youtubeScraper.parseInnertubePage(mockWebResponse, mutMap);
assert.strictEqual(parsedWebPage.threads.length, 1, 'Должен распарсить commentViewModel через mutations');
assert.strictEqual(parsedWebPage.threads[0].comment.commentText, 'Иван-поле!');
assert.strictEqual(parsedWebPage.threads[0].comment.username, '@tester');
assert.strictEqual(parsedWebPage.threads[0].comment.profileUrl, 'https://www.youtube.com/@tester');
assert.strictEqual(parsedWebPage.threads[0].replyContinuation, 'REPLY_CONT_1');
assert.strictEqual(parsedWebPage.nextContinuation, 'NEXT_PAGE_1');

// Тесты parseCommentDate
// 1) Точный timestamp в микросекундах (timestampUsec)
const usecDate = parseCommentDate('1700000000000000');
assert.strictEqual(usecDate.getTime(), 1700000000000, 'timestampUsec должен переводиться в миллисекунды');

// 2) Относительное время на русском
const nowMs = Date.now();
const dateHoursAgo = parseCommentDate(undefined, '2 часа назад');
const diffHours = (nowMs - dateHoursAgo.getTime()) / (3600 * 1000);
assert.ok(Math.abs(diffHours - 2) < 0.1, 'Разница должна составлять примерно 2 часа');

const dateDaysAgo = parseCommentDate(undefined, '3 дня назад');
const diffDays = (nowMs - dateDaysAgo.getTime()) / (86400 * 1000);
assert.ok(Math.abs(diffDays - 3) < 0.1, 'Разница должна составлять примерно 3 дня');

// 3) Относительное время на английском и сокращенные форматы (YT-2)
const baseNow = 1764720000000;
assert.strictEqual(parseCommentDate(undefined, 'только что', baseNow).getTime(), baseNow);
assert.strictEqual(parseCommentDate(undefined, 'just now', baseNow).getTime(), baseNow);
assert.strictEqual(parseCommentDate(undefined, 'час назад', baseNow).getTime(), baseNow - 3600 * 1000);
assert.strictEqual(parseCommentDate(undefined, '2 ч. назад', baseNow).getTime(), baseNow - 2 * 3600 * 1000);
assert.strictEqual(parseCommentDate(undefined, '3 дн. назад', baseNow).getTime(), baseNow - 3 * 86400 * 1000);
assert.strictEqual(parseCommentDate(undefined, '3mo ago', baseNow).getTime(), baseNow - 3 * 30 * 86400 * 1000);

const dateMinAgo = parseCommentDate(undefined, '10 minutes ago');
const diffMin = (nowMs - dateMinAgo.getTime()) / (60 * 1000);
assert.ok(Math.abs(diffMin - 10) < 0.1, 'Разница должна составлять примерно 10 минут');

console.log('✅ Тест 2 пройден: YouTube videoId и точные даты комментариев парсятся корректно');

// =========================================================================
// 3. VK URL PARSER
// =========================================================================
console.log('\n--- Тест 3: VK URL Parser ---');

const vkWall = vkScraper.parseUrl('https://vk.com/wall-123456_789');
assert.deepStrictEqual(vkWall, { type: 'wall', ownerId: -123456, itemId: 789 });

const vkVideo = vkScraper.parseUrl('https://vk.com/video-123456_999999');
assert.deepStrictEqual(vkVideo, { type: 'video', ownerId: -123456, itemId: 999999 });

const vkClip = vkScraper.parseUrl('https://vkvideo.ru/clip-123456_777888');
assert.deepStrictEqual(vkClip, { type: 'video', ownerId: -123456, itemId: 777888 });

const vkZVideo = vkScraper.parseUrl('https://vk.com/videos-123456?z=video-123456_555666');
assert.deepStrictEqual(vkZVideo, { type: 'video', ownerId: -123456, itemId: 555666 });

const vkFeedWall = vkScraper.parseUrl('https://vk.com/feed?w=wall100_200');
assert.deepStrictEqual(vkFeedWall, { type: 'wall', ownerId: 100, itemId: 200 });

console.log('✅ Тест 3 пройден: VK URL парсер корректно распознает wall, video, clip и ?z= ссылки');

console.log('\n🎉 ВСЕ ТЕСТЫ SCRAPERS УСПЕШНО ПРОЙДЕНЫ!');
