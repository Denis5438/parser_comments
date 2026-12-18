import dotenv from 'dotenv';
import path from 'path';
dotenv.config();

/**
 * Parses a positive integer from an environment variable string,
 * falling back safely on undefined, empty, non-numeric, zero, negative, or NaN values.
 */
export function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Parses a non-negative integer (0 allowed) from an environment variable string,
 * falling back safely on undefined, empty, non-numeric, negative, NaN, or Infinity values.
 */
export function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

const rawDownloadsDir = (process.env.DOWNLOADS_DIR || '').trim() || 'temp/downloads';

export const config = {
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  youtubeApiKey: (process.env.YOUTUBE_API_KEY || '').trim(),
  vkServiceToken: (process.env.VK_SERVICE_TOKEN || '').trim(),
  instagramSessionId: (process.env.INSTAGRAM_SESSION_ID || '')
    .trim()
    .replace(/^sessionid=/i, '')
    .trim(),
  port: parsePositiveInt(process.env.PORT, 3000),
  downloadsDir: path.resolve(process.cwd(), rawDownloadsDir),
  legacyOutputDir: path.resolve(process.cwd(), 'output'),
  excelMaxAgeMinutes: parsePositiveInt(process.env.EXCEL_MAX_AGE_MINUTES, 30),
  cleanupIntervalMinutes: parsePositiveInt(process.env.CLEANUP_INTERVAL_MINUTES, 15),
  vkMinRequestIntervalMs: parsePositiveInt(process.env.VK_MIN_REQUEST_INTERVAL_MS, 400),
  vkMaxConcurrentRequests: parsePositiveInt(process.env.VK_MAX_CONCURRENT_REQUESTS, 1),
  vkMaxRetries: parseNonNegativeInt(process.env.VK_MAX_RETRIES, 5),
  vkCircuitBreakerPauseMs: parsePositiveInt(process.env.VK_CIRCUIT_BREAKER_PAUSE_MS, 1500),
};

export function validateConfig(): { valid: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!config.telegramBotToken || !config.telegramBotToken.trim()) {
    missing.push('TELEGRAM_BOT_TOKEN');
  }
  return {
    valid: missing.length === 0,
    missing,
  };
}
