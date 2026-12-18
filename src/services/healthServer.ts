import http, { Server } from 'http';

const START_TIME = Date.now();

/**
 * Формирует статус для /health
 */
function buildHealthPayload(status: 'ok' | 'degraded' = 'ok') {
  return {
    status,
    service: 'giveaway-contest-bot',
    uptimeSec: Math.floor((Date.now() - START_TIME) / 1000),
    timestamp: new Date().toISOString(),
  };
}

/**
 * Запускает легковесный HTTP-сервер для Render и пингеров (UptimeRobot, cron-job)
 * Возвращает Promise, который резолвится при наступлении события 'listening' (Defect 3.1)
 */
export function startHealthServer(
  port: number = 3000,
  isHealthy?: () => boolean
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const checkHealthy = (): boolean => {
      if (!isHealthy) return true;
      try {
        return Boolean(isHealthy());
      } catch {
        return false;
      }
    };

    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';

      // Разрешаем только безопасные методы GET и HEAD для health-check
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, HEAD',
        });
        return res.end('Method Not Allowed');
      }

      const isHead = req.method === 'HEAD';

      // /ping — ультралегкий текстовый ответ для UptimeRobot
      if (urlPath === '/ping') {
        const healthy = checkHealthy();
        res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'text/plain; charset=utf-8' });
        return isHead ? res.end() : res.end(healthy ? 'pong' : 'degraded');
      }

      // /health — подробный JSON статус
      if (urlPath === '/health') {
        const healthy = checkHealthy();
        const statusCode = healthy ? 200 : 503;
        const payload = buildHealthPayload(healthy ? 'ok' : 'degraded');
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        return isHead ? res.end() : res.end(JSON.stringify(payload, null, 2));
      }

      // Главная страница /
      if (urlPath === '/') {
        const healthy = checkHealthy();
        const payload = {
          service: 'giveaway-contest-bot',
          status: healthy ? 'running' : 'degraded',
          endpoints: ['/ping', '/health'],
          uptimeSec: Math.floor((Date.now() - START_TIME) / 1000),
        };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return isHead ? res.end() : res.end(JSON.stringify(payload, null, 2));
      }

      // Все остальные пути — 404 (для GET и HEAD)
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return isHead ? res.end() : res.end('Not Found');
    });

    const onError = (err: any) => {
      console.error(`⚠️ [HealthServer] Ошибка сервера: ${err?.message || err}`);
      reject(err);
    };

    server.once('error', onError);

    server.listen(port, () => {
      server.removeListener('error', onError);
      server.on('error', (err: any) => {
        console.error(`⚠️ [HealthServer] Ошибка сервера: ${err?.message || err}`);
      });
      console.log(`🌐 Health-сервер слушает порт ${port} (доступны GET /ping, /health, /)`);
      resolve(server);
    });
  });
}

/**
 * Корректное закрытие сервера при остановке приложения
 */
export async function stopHealthServer(server: Server | Promise<Server> | null | undefined): Promise<void> {
  const actualServer = await server;
  return new Promise((resolve) => {
    if (!actualServer) return resolve();
    actualServer.close((err) => {
      if (err) {
        console.warn(`⚠️ [HealthServer] Предупреждение при закрытии: ${err.message}`);
      } else {
        console.log('🌐 Health-сервер успешно остановлен.');
      }
      resolve();
    });
    (actualServer as any).closeAllConnections?.();
    // Таймаут на случай незакрытых соединений
    setTimeout(() => resolve(), 3000).unref();
  });
}
