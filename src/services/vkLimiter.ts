import { config } from '../config.js';

export interface RateLimiterOptions {
  tokensPerSecond: number;
  bucketCapacity: number;
  maxConcurrent: number;
  minIntervalMs: number;
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  circuitBreakerPauseMs?: number;
}

export class VkRateLimiter {
  private tokens: number;
  private lastRefillTime: number;
  private lastDispatchTime: number = 0;
  private activeRequests: number = 0;
  private pausedUntil: number = 0;
  private readonly tokensPerSecond: number;
  private readonly bucketCapacity: number;
  private readonly maxConcurrent: number;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly circuitBreakerPauseMs: number;
  private queue: Array<() => void> = [];
  private isProcessingQueue: boolean = false;

  constructor(options?: Partial<RateLimiterOptions>) {
    const validPositive = (val: unknown, fallback: number): number =>
      typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;
    const validNonNegative = (val: unknown, fallback: number): number =>
      typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : fallback;

    this.tokensPerSecond = validPositive(options?.tokensPerSecond, 2.5); // Максимум 2.5 req/sec (при лимите VK 3 req/sec)
    this.bucketCapacity = validPositive(options?.bucketCapacity, 1);     // Емкость 1 устраняет всплески при t=0

    const cfgMaxConcurrent = validPositive((config as any)?.vkMaxConcurrentRequests, 1);
    this.maxConcurrent = validPositive(options?.maxConcurrent, cfgMaxConcurrent); // Строгая сериализация: не более 1 активного запроса к VK API

    const defaultMinInterval = Math.max(1, Math.floor(1000 / this.tokensPerSecond));
    const cfgMinInterval = validPositive((config as any)?.vkMinRequestIntervalMs, defaultMinInterval);
    this.minIntervalMs = validPositive(options?.minIntervalMs, cfgMinInterval); // Межинтервальная пауза (400мс)

    const cfgMaxRetries = validNonNegative((config as any)?.vkMaxRetries, 5);
    this.maxRetries = validNonNegative(options?.maxRetries, cfgMaxRetries);

    this.baseDelayMs = validPositive(options?.baseDelayMs, 600);
    this.maxDelayMs = validPositive(options?.maxDelayMs, 12000);

    const cfgCircuitPause = validPositive((config as any)?.vkCircuitBreakerPauseMs, 1500);
    this.circuitBreakerPauseMs = validPositive(options?.circuitBreakerPauseMs, cfgCircuitPause);

    this.tokens = this.bucketCapacity;
    this.lastRefillTime = Date.now();
  }

  /**
   * Возвращает метку времени, до которой очередь заморожена глобальным предохранителем (Circuit Breaker).
   */
  public getPausedUntil(): number {
    return this.pausedUntil;
  }

  /**
   * Проверяет, активна ли пауза очереди после ошибки 6.
   */
  public isPaused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  /**
   * Возвращает количество выполняющихся в данный момент запросов к VK API.
   */
  public getActiveRequests(): number {
    return this.activeRequests;
  }

  /**
   * Возвращает количество задач в очереди ожидания.
   */
  public getQueueLength(): number {
    return this.queue.length;
  }

  /**
   * Пополняет токены в ведре на основе прошедшего времени.
   */
  private refillTokens(): void {
    const now = Date.now();
    const elapsedSeconds = (now - this.lastRefillTime) / 1000;
    const addedTokens = elapsedSeconds * this.tokensPerSecond;

    if (addedTokens > 0) {
      this.tokens = Math.min(this.bucketCapacity, this.tokens + addedTokens);
      this.lastRefillTime = now;
    }
  }

  /**
   * Ожидает доступности токена и резервирует его с соблюдением circuit breaker и сериализации.
   */
  public async acquireToken(): Promise<void> {
    const now = Date.now();
    this.refillTokens();

    const canDispatchImmediately =
      this.queue.length === 0 &&
      this.activeRequests < this.maxConcurrent &&
      now >= this.pausedUntil &&
      now - this.lastDispatchTime >= this.minIntervalMs &&
      this.tokens >= 1;

    if (canDispatchImmediately) {
      this.tokens -= 1;
      this.lastDispatchTime = now;
      this.activeRequests += 1;
      return;
    }

    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
      this.processQueue();
    });
  }

  private processQueue(): void {
    if (this.queue.length === 0) {
      return;
    }

    if (this.isProcessingQueue) {
      return;
    }

    this.isProcessingQueue = true;

    const checkInterval = 50;
    const timer = setInterval(() => {
      const now = Date.now();

      // Глобальный circuit breaker: если активна пауза, не диспатчим задачи
      if (now < this.pausedUntil) {
        return;
      }

      // Проверка максимальной параллельности (maxConcurrent: 1)
      if (this.activeRequests >= this.maxConcurrent) {
        return;
      }

      // Проверка межинтервальной паузы (minIntervalMs: 400ms)
      if (now - this.lastDispatchTime < this.minIntervalMs) {
        return;
      }

      this.refillTokens();

      if (this.tokens >= 1 && this.queue.length > 0) {
        this.tokens -= 1;
        this.lastDispatchTime = now;
        this.activeRequests += 1;
        const next = this.queue.shift();
        if (next) {
          next();
        }
      }

      if (this.queue.length === 0) {
        clearInterval(timer);
        this.isProcessingQueue = false;
      }
    }, checkInterval);
  }

  /**
   * Проверяет, является ли ошибка VK или сети повторимой (retryable).
   */
  public isRetryableError(error: any, depth: number = 0): boolean {
    if (!error || depth > 3) return false;

    // Ошибки VK API
    const code = error.code ?? error.error_code;
    if (code === 1 || code === 'UNKNOWN_ERROR') return true; // Unknown error occurred (transient)
    if (code === 6 || code === 'TOO_MANY') return true; // Слишком много запросов в секунду
    if (code === 9 || code === 'FLOOD') return true;    // Flood control
    if (code === 10 || code === 'INTERNAL_ERROR') return true; // Внутренняя ошибка сервера VK

    // HTTP status codes от прокси-балансировщиков VK
    const httpStatus = error.response?.status || error.statusCode || error.status;
    if (
      httpStatus === 429 ||
      httpStatus === 500 ||
      httpStatus === 502 ||
      httpStatus === 503 ||
      httpStatus === 504
    ) {
      return true;
    }

    // Ошибки сети / таймауты / AbortError / TimeoutError
    const errName = typeof error.name === 'string' ? error.name : '';
    if (errName === 'AbortError' || errName === 'TimeoutError') {
      return true;
    }

    const errCodeStr = String(code || '').toUpperCase();
    if (
      errCodeStr === 'ETIMEDOUT' ||
      errCodeStr === 'ECONNRESET' ||
      errCodeStr === 'ECONNREFUSED' ||
      errCodeStr === 'ECONNABORTED' ||
      errCodeStr === 'EAI_AGAIN' ||
      errCodeStr === 'ENOTFOUND' ||
      errCodeStr === 'UND_ERR_CONNECT_TIMEOUT' ||
      errCodeStr === 'UND_ERR_HEADERS_TIMEOUT' ||
      errCodeStr === 'UND_ERR_BODY_TIMEOUT' ||
      errCodeStr === 'UND_ERR_SOCKET'
    ) {
      return true;
    }

    const message = typeof error.message === 'string' ? error.message.toLowerCase() : '';
    if (
      message.includes('etimedout') ||
      message.includes('econnreset') ||
      message.includes('econnrefused') ||
      message.includes('econnaborted') ||
      message.includes('enotfound') ||
      message.includes('eai_again') ||
      message.includes('socket hang up') ||
      message.includes('network error') ||
      message.includes('fetch failed') ||
      message.includes('aborted') ||
      message.includes('timeout') ||
      message.includes('gateway timeout') ||
      message.includes('bad gateway') ||
      message.includes('service unavailable') ||
      message.includes('too many requests')
    ) {
      return true;
    }

    if (error.cause) {
      return this.isRetryableError(error.cause, depth + 1);
    }

    return false;
  }

  /**
   * Выполняет асинхронную операцию через рейт-лимитер с сериализацией, circuit breaker и экспоненциальным бэкоффом.
   * Defect 1.1 fix: release activeRequests in finally BEFORE sleeping for retry,
   * so concurrency stays strictly <= maxConcurrent.
   */
  public async execute<T>(fn: () => Promise<T>, taskName: string = 'VK API Request'): Promise<T> {
    let attempt = 0;

    while (true) {
      await this.acquireToken();
      let result: T;
      let hasResult = false;
      let thrownError: any = null;

      try {
        result = await fn();
        hasResult = true;
      } catch (error: any) {
        thrownError = error;
      } finally {
        this.activeRequests--;
        this.processQueue();
      }

      if (hasResult) {
        return result!;
      }

      // Handle the error outside the try/catch/finally so the slot is already released
      attempt++;
      const code = thrownError?.code || thrownError?.error_code;
      const errorMessage =
        thrownError !== null &&
        thrownError !== undefined &&
        typeof thrownError === 'object' &&
        'message' in thrownError &&
        thrownError.message !== undefined
          ? String(thrownError.message)
          : thrownError !== null && thrownError !== undefined
            ? String(thrownError)
            : 'Unknown error';

      // Глобальный circuit breaker: при ошибке 6 (TOO_MANY) замораживаем всю очередь
      if (code === 6 || code === 'TOO_MANY') {
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + this.circuitBreakerPauseMs);
        console.warn(
          `[VkRateLimiter] Получена ошибка 6 (TOO_MANY) в "${taskName}". Очередь глобально заморожена на ${this.circuitBreakerPauseMs}мс.`
        );
      }

      if (attempt > this.maxRetries || !this.isRetryableError(thrownError)) {
        console.error(
          `[VkRateLimiter] Задача "${taskName}" прервана (попытка ${attempt}/${this.maxRetries}). Ошибка:`,
          thrownError?.message || (thrownError ?? 'Unknown error')
        );
        throw thrownError;
      }

      // Экспоненциальный бэкофф с полным джиттером: delay = min(maxDelay, baseDelay * 2^(attempt-1) + jitter)
      const exponentialDelay = this.baseDelayMs * Math.pow(2, attempt - 1);
      const jitter = Math.floor(Math.random() * 400);
      const totalDelay = Math.min(this.maxDelayMs, exponentialDelay + jitter);

      // При ошибке 6 добавляем локальное ожидание
      const extraWait = code === 6 || code === 'TOO_MANY' ? 1000 : 0;
      const actualWait = totalDelay + extraWait;

      console.warn(
        `[VkRateLimiter] Перехвачена ошибка ${code || errorMessage} в "${taskName}". Повтор ${attempt}/${this.maxRetries} через ${actualWait}мс...`
      );

      // Sleep AFTER releasing the slot (finally already ran)
      await new Promise((resolve) => setTimeout(resolve, actualWait));
    }
  }
}

export class VkLimiter extends VkRateLimiter {}

export const vkRateLimiter = new VkRateLimiter();
export const vkLimiter = vkRateLimiter;
export default vkRateLimiter;
