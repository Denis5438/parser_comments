import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';

export interface CleanupStats {
  scannedFiles: number;
  deletedFiles: number;
  reclaimedBytes: number;
  errors: number;
}

export interface CleanupOptions {
  directories: string[];
  maxAgeMs: number;
  intervalMs: number;
}

export class CleanupService {
  private timer: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private readonly directories: string[];
  private readonly maxAgeMs: number;
  private readonly intervalMs: number;

  constructor(options?: Partial<CleanupOptions>) {
    // Дедупликация путей директорий на случай перекрытия или дублирования конфигурации
    const rawDirs = options?.directories || [
      config.downloadsDir,
      config.legacyOutputDir,
    ];
    this.directories = Array.from(
      new Set(rawDirs.filter((d) => typeof d === 'string' && d.trim().length > 0).map((d) => path.resolve(d)))
    );
    // Defect 5.6: Guard against 0 / NaN / negative config values
    const rawMaxAge = options?.maxAgeMs ?? config.excelMaxAgeMinutes * 60 * 1000;
    this.maxAgeMs = Number.isFinite(rawMaxAge) && rawMaxAge > 0 ? rawMaxAge : 30 * 60 * 1000;

    const rawInterval = options?.intervalMs ?? config.cleanupIntervalMinutes * 60 * 1000;
    const MAX_TIMEOUT_MS = 2147483647;
    this.intervalMs =
      Number.isFinite(rawInterval) && rawInterval > 0
        ? Math.min(rawInterval, MAX_TIMEOUT_MS)
        : 15 * 60 * 1000;
  }

  /**
   * Возвращает список директорий, за которыми следит служба.
   */
  public getDirectories(): string[] {
    return [...this.directories];
  }

  /**
   * Запускает периодическую очистку по таймеру и выполняет немедленный первичный прогон.
   */
  public start(): void {
    if (this.timer) {
      return;
    }

    console.log(
      `[CleanupService] Служба автоочистки запущена. Интервал: ${Math.round(
        this.intervalMs / 60000
      )} мин, порог возраста: ${Math.round(this.maxAgeMs / 60000)} мин.`
    );

    // Первичная очистка на старте
    this.runCleanup().catch((err) => {
      console.error('[CleanupService] Ошибка первичной очистки при старте:', err);
    });

    this.timer = setInterval(() => {
      this.runCleanup().catch((err) => {
        console.error('[CleanupService] Ошибка периодической очистки:', err);
      });
    }, this.intervalMs);

    // unref() чтобы таймер не блокировал завершение процесса
    this.timer.unref();
  }

  /**
   * Алиас для запуска при инициализации приложения
   */
  public bootstrap(): void {
    this.start();
  }

  /**
   * Останавливает таймер периодической очистки.
   */
  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('[CleanupService] Служба автоочистки остановлена.');
    }
  }

  /**
   * Алиас для остановки при graceful shutdown
   */
  public shutdown(): void {
    this.stop();
  }

  /**
   * Выполняет сканирование директорий и удаление устаревших Excel-файлов.
   */
  public async runCleanup(): Promise<CleanupStats> {
    if (this.isRunning) {
      console.log('[CleanupService] Предыдущий цикл очистки еще выполняется, пропуск.');
      return { scannedFiles: 0, deletedFiles: 0, reclaimedBytes: 0, errors: 0 };
    }

    this.isRunning = true;
    const stats: CleanupStats = {
      scannedFiles: 0,
      deletedFiles: 0,
      reclaimedBytes: 0,
      errors: 0,
    };

    const now = Date.now();

    try {
      for (const dir of this.directories) {
        try {
          await fs.access(dir);
        } catch {
          // Директория еще не создана — это штатная ситуация
          continue;
        }

        let entries: string[];
        try {
          entries = await fs.readdir(dir);
        } catch (err: any) {
          console.warn(`[CleanupService] Не удалось прочитать директорию ${dir}: ${err.message}`);
          stats.errors++;
          continue;
        }

        for (const file of entries) {
          const lower = file.toLowerCase();
          // Defect 5.4: Only delete files starting with giveaway_ and ending with .xlsx or .tmp
          if (!lower.startsWith('giveaway_') || (!lower.endsWith('.xlsx') && !lower.endsWith('.tmp'))) {
            continue;
          }

          stats.scannedFiles++;
          const fullPath = path.join(dir, file);

          try {
            const fileStat = await fs.lstat(fullPath);

            // Пропускаем директории и символические ссылки
            if (!fileStat.isFile()) {
              continue;
            }

            if (!Number.isFinite(fileStat.mtimeMs)) {
              continue;
            }

            const fileAgeMs = now - fileStat.mtimeMs;
            // Защита от удаления только что созданных/записываемых файлов даже при очень малом maxAgeMs
            const minSafeAgeMs = Math.max(this.maxAgeMs, 1000);

            if (fileAgeMs >= minSafeAgeMs) {
              const fileSize = fileStat.size;
              await fs.unlink(fullPath);
              stats.deletedFiles++;
              stats.reclaimedBytes += fileSize;
              console.log(
                `[CleanupService] Удален устаревший файл: ${file} (возраст: ${Math.round(
                  fileAgeMs / 60000
                )} мин, размер: ${Math.round(fileSize / 1024)} КБ)`
              );
            }
          } catch (err: any) {
            // Игнорируем если файл уже удален (ENOENT)
            if (err.code === 'ENOENT') {
              continue;
            }
            // Файл занят другим процессом (EBUSY / EPERM / EACCES)
            if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
              console.warn(
                `[CleanupService] Файл ${file} заблокирован или используется другим процессом. Пропуск.`
              );
              stats.errors++;
              continue;
            }
            console.error(`[CleanupService] Ошибка при удалении файла ${fullPath}:`, err.message);
            stats.errors++;
          }
        }
      }

      if (stats.deletedFiles > 0) {
        console.log(
          `[CleanupService] Очистка завершена: удалено ${stats.deletedFiles} файлов, освобождено ${(
            stats.reclaimedBytes /
            (1024 * 1024)
          ).toFixed(2)} МБ.`
        );
      }
    } finally {
      this.isRunning = false;
    }

    return stats;
  }
}

export const cleanupService = new CleanupService();

export function startCleanupJob(): void {
  cleanupService.start();
}

export function stopCleanupJob(): void {
  cleanupService.stop();
}

export function bootstrap(): void {
  cleanupService.bootstrap();
}

export function shutdown(): void {
  cleanupService.shutdown();
}
