import type { Server } from 'http';
import { createBot } from './bot.js';
import { validateConfig, config } from './config.js';
import { startHealthServer, stopHealthServer } from './services/healthServer.js';
import { startCleanupJob, stopCleanupJob } from './services/cleanupService.js';

let activeHealthServer: Server | null = null;
let fatalExitStarted = false;

// Глобальные перехватчики ошибок
process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ [Process] Unhandled Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('💥 [Process] Fatal Uncaught Exception:', error);
  if (fatalExitStarted) return;
  fatalExitStarted = true;
  const forceTimer = setTimeout(() => process.exit(1), 1500);
  forceTimer.unref();
  Promise.resolve()
    .then(() => stopCleanupJob())
    .then(() => (activeHealthServer ? stopHealthServer(activeHealthServer) : undefined))
    .catch(() => {})
    .finally(() => {
      clearTimeout(forceTimer);
      process.exit(1);
    });
});

async function bootstrap() {
  console.log('--------------------------------------------------');
  console.log('🚀 Запуск бота для розыгрышей (Giveaway Contest Bot)...');
  console.log('--------------------------------------------------');

  const { valid, missing } = validateConfig();
  if (!valid) {
    console.error('❌ Ошибка запуска: отсутствуют обязательные переменные:');
    for (const key of missing) {
      console.error(`  - ${key}`);
    }
    console.error('\nУкажите их в файле .env (см. пример в .env.example)');
    process.exit(1);
  }

  const bot = createBot();

  // Запуск HTTP health-сервера (нужен для Render + UptimeRobot).
  // Стартует до bot.start(), чтобы Render сразу получил бинд на порт (Defect 3.1).
  const healthServer = await startHealthServer(config.port, () => bot.isRunning());
  activeHealthServer = healthServer;

  // Запуск службы автоматической периодической очистки Excel-файлов
  startCleanupJob();

  // Обработка мягкой остановки процесса (graceful shutdown)
  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\nПолучен сигнал ${signal}. Остановка бота...`);
    const forceExitTimer = setTimeout(() => {
      console.error('⏱️ [Process] Превышен таймаут остановки (10с). Принудительный выход.');
      process.exit(1);
    }, 10_000);
    forceExitTimer.unref();

    try {
      stopCleanupJob();
      await Promise.race([
        Promise.resolve(bot.stop()).catch((stopErr) => {
          console.warn(`⚠️ [Bot] Предупреждение при bot.stop(): ${stopErr?.message || stopErr}`);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
      await stopHealthServer(healthServer);
      console.log('Бот успешно остановлен.');
      clearTimeout(forceExitTimer);
      process.exit(0);
    } catch (err) {
      console.error('Ошибка при остановке бота:', err);
      clearTimeout(forceExitTimer);
      process.exit(1);
    }
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  console.log('✅ Telegram бот инициализирован. Запуск long polling...');

  const MAX_CONFLICT_RETRIES = 12;
  const CONFLICT_RETRY_DELAYS_MS = [3000, 5000, 8000, 10000];
  let conflictRetries = 0;

  while (!isShuttingDown) {
    try {
      await bot.start({
        timeout: 25,
        onStart: (botInfo) => {
          conflictRetries = 0;
          console.log(`🤖 Бот @${botInfo.username} успешно запущен и готов к работе!`);
        },
      });
      if (!isShuttingDown) {
        console.error('❌ [Bot] Polling unexpectedly stopped while not shutting down. Exiting...');
        process.exit(1);
      }
      break;
    } catch (err: any) {
      if (isShuttingDown) {
        console.log('ℹ️ [Bot] Остановка процесса во время запуска.');
        break;
      }

      const isConflict409 = err?.error_code === 409 || err?.error?.error_code === 409;
      if (isConflict409 && conflictRetries < MAX_CONFLICT_RETRIES) {
        const delayMs =
          CONFLICT_RETRY_DELAYS_MS[Math.min(conflictRetries, CONFLICT_RETRY_DELAYS_MS.length - 1)];
        conflictRetries++;
        console.warn(
          `⚠️ [Bot] Получена ошибка 409 Conflict (rolling deploy). Повтор ${conflictRetries}/${MAX_CONFLICT_RETRIES} через ${delayMs / 1000}с...`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      throw err;
    }
  }
}

bootstrap().catch((err) => {
  console.error('Критическая ошибка:', err);
  process.exit(1);
});
