// Страница состояния: GET / — HTML, GET /api/status — то же самое в JSON, POST /confirm — подтверждение предохранителя.
// Слушает только адрес из настройки (по умолчанию 127.0.0.1). В WB отсюда запросов нет.
import http from 'node:http';
import { maskSecrets } from './logger.js';
import { renderPage } from './page.js';

// Скриптов и внешних ресурсов на странице нет; политика запрещает их и браузеру — на случай ошибки в экранировании.
const CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * @param {object} opts
 * @param {string} opts.host
 * @param {number} opts.port                     0 — любой свободный порт (для тестов)
 * @param {() => object} opts.getModel           модель состояния (buildStatusModel)
 * @param {(code: string) => void} opts.onConfirm  подтверждение принято
 * @param {string[]} [opts.secrets]              вычищаются из любого ответа: вторая линия защиты для токена
 * @param {{warn: Function, info: Function}} [opts.logger]
 */
export function createStatusServer({ host, port, getModel, onConfirm, secrets = [], logger }) {
  const send = (res, status, type, body, extra = {}) => {
    const text = maskSecrets(body, secrets);
    res.writeHead(status, {
      'Content-Type': `${type}; charset=utf-8`,
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': CSP,
      ...extra,
    });
    res.end(text);
  };
  const plain = (res, status, text) => send(res, status, 'text/plain', `${text}\n`);

  /** Запросы с чужим именем хоста не обслуживаем: страница на 127.0.0.1 не должна отвечать посторонним сайтам. */
  function hostAllowed(req) {
    if (!LOOPBACK.has(host)) return true; // адрес выбран настройкой осознанно
    const name = String(req.headers.host ?? '').replace(/:\d+$/, '');
    return LOOPBACK.has(name);
  }

  function readBody(req, limit = 2048) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          reject(new Error('слишком большой запрос'));
          req.destroy();
        } else chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!hostAllowed(req)) return plain(res, 403, 'Запрос с этого адреса не обслуживается.');

      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, 'text/html', renderPage(getModel()));
      if (req.method === 'GET' && url.pathname === '/api/status') return send(res, 200, 'application/json', JSON.stringify(getModel(), null, 2));

      if (url.pathname === '/confirm') {
        if (req.method !== 'POST') return plain(res, 405, 'Подтверждение отправляется кнопкой на странице (POST).');
        // Форму должна прислать сама страница, а не посторонний сайт, открытый в том же браузере.
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return plain(res, 403, 'Подтверждение принимается только со страницы сервиса.');
        const code = (new URLSearchParams(await readBody(req)).get('code') ?? '').trim().toLowerCase();
        const pending = getModel().guard;
        if (!/^[0-9a-f]{8}$/.test(code)) return plain(res, 400, 'Код подтверждения не похож на код файла (8 знаков 0-9, a-f).');
        if (!pending) return plain(res, 409, 'Сейчас подтверждать нечего: предохранитель не срабатывал.');
        if (pending.code !== code) return plain(res, 409, 'Этот код не от того файла, который ждёт подтверждения. Обновите страницу.');
        onConfirm(code);
        logger?.info('guard.confirmed', { code, via: 'page' });
        res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' });
        return res.end();
      }
      return plain(res, 404, 'Нет такой страницы. Состояние сервиса — на /');
    } catch (err) {
      logger?.warn('page.error', { message: err?.message });
      if (!res.headersSent) plain(res, 500, 'Страница не собралась. Подробности в логе сервиса.');
      else res.end();
    }
  });

  return {
    /** @returns {Promise<{url: string, port: number}>} */
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const actual = server.address().port;
          resolve({ port: actual, url: `http://${host.includes(':') ? `[${host}]` : host}:${actual}/` });
        });
      });
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
