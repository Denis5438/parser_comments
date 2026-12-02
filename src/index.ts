import { createBot } from './bot.js';
import { validateConfig, config } from './config.js';
import { startHealthServer, stopHealthServer } from './services/healthServer.js';
import { startCleanupJob, stopCleanupJob } from './services/cleanupService.js';

// Глобальные перехватчики ошибок для предотвращения падения процесса (Defect 3.2)
process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ [Process] Unhandled Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('⚠️ [Process] Uncaught Exception:', error);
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

  // Запуск службы автоматической периодической очистки Excel-файлов
  startCleanupJob();

  // Обработка мягкой остановки процесса (graceful shutdown)
  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\nПолучен сигнал ${signal}. Остановка бота...`);
    try {
      stopCleanupJob();
      await stopHealthServer(healthServer);
      await bot.stop();
      console.log('Бот успешно остановлен.');
      process.exit(0);
    } catch (err) {
      console.error('Ошибка при остановке бота:', err);
      process.exit(1);
    }
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  console.log('✅ Telegram бот инициализирован. Запуск long polling...');

  const MAX_CONFLICT_RETRIES = 5;
  const CONFLICT_RETRY_DELAY_MS = 3000;
  let conflictRetries = 0;

  while (!isShuttingDown) {
    try {
      try {
        await bot.api.deleteWebhook({ drop_pending_updates: false });
      } catch (webhookErr: any) {
        console.warn(
          `⚠️ [Bot] Не удалось выполнить deleteWebhook перед запуском: ${webhookErr?.message || webhookErr}`
        );
      }

      if (isShuttingDown) {
        break;
      }

      await bot.start({
        onStart: (botInfo) => {
          console.log(`🤖 Бот @${botInfo.username} успешно запущен и готов к работе!`);
        },
      });
      break;
    } catch (err: any) {
      if (isShuttingDown) {
        console.log('ℹ️ [Bot] Остановка процесса во время запуска.');
        break;
      }

      const isConflict409 = err?.error_code === 409 || err?.error?.error_code === 409;
      if (isConflict409 && conflictRetries < MAX_CONFLICT_RETRIES) {
        conflictRetries++;
        console.warn(
          `⚠️ [Bot] Получена ошибка 409 Conflict (rolling deploy). Повтор ${conflictRetries}/${MAX_CONFLICT_RETRIES} через ${CONFLICT_RETRY_DELAY_MS / 1000}с...`
        );
        await new Promise((resolve) => setTimeout(resolve, CONFLICT_RETRY_DELAY_MS));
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
