// Настройки сервиса: переменные окружения и файл .env (окружение важнее файла).
// В коде нет ни адресов, ни токена, ни id склада.
import { existsSync, readFileSync } from 'node:fs';
import { DEFAULT_AMOUNT_HEADERS, DEFAULT_BARCODE_HEADERS, DEFAULT_WAREHOUSE_HEADERS } from './csv.js';

export class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Настройки не приняты:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** Разбирает текст .env: строки KEY=VALUE, комментарии с #, кавычки по краям снимаются. */
export function parseEnvText(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    out[key] = value;
  }
  return out;
}

/**
 * Проверяет значения и собирает настройки. Все ошибки возвращает разом, значение токена в них не попадает.
 * @param {Record<string, string|undefined>} values
 */
export function buildConfig(values) {
  const problems = [];
  // Значение настройки в тексте ошибки помогает её исправить, но токен, вписанный не в ту строку,
  // так попал бы в консоль. Длинные значения и всё похожее на токен (JWT) показываем только длиной.
  const show = (v) => (v.length > 40 || /eyJ[\w-]{8,}/.test(v) ? `значение из ${v.length} символов` : `«${v}»`);
  const get = (name) => {
    const v = values[name];
    return v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim();
  };

  const required = (name, hint) => {
    const v = get(name);
    if (v === undefined) problems.push(`${name}: не задано (${hint})`);
    return v;
  };

  const url = (name, { optional = false } = {}) => {
    const v = optional ? get(name) : required(name, 'адрес API');
    if (v === undefined) return null;
    try {
      const u = new URL(v);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
      return v.replace(/\/+$/, '');
    } catch {
      problems.push(`${name}: ${show(v)} — не адрес вида https://…`);
      return null;
    }
  };

  const int = (name, def, min, max) => {
    const v = get(name);
    if (v === undefined) return def;
    if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) {
      problems.push(`${name}: ${show(v)} — нужно целое число от ${min} до ${max}`);
      return def;
    }
    return Number(v);
  };

  // Список через запятую, например: баркод,штрихкод,ean
  const list = (name, def) => {
    const v = get(name);
    if (v === undefined) return [...def];
    const items = v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (items.length === 0 || items.some((x) => /[;\d]/.test(x))) {
      problems.push(`${name}: ${show(v)} — нужен список названий через запятую, без цифр и «;»`);
      return [...def];
    }
    return items;
  };

  const oneOf = (name, def, allowed) => {
    const v = get(name);
    if (v === undefined) return def;
    if (!allowed.includes(v.toLowerCase())) {
      problems.push(`${name}: ${show(v)} — допустимо: ${allowed.join(', ')}`);
      return def;
    }
    return v.toLowerCase();
  };

  const token = required('WB_TOKEN', 'токен продавца WB');
  // Токен уходит в заголовке: пробел, кириллица или перевод строки внутри — это ошибка вставки.
  // Такой запрос даже не отправится, поэтому говорим об этом сразу. Само значение не показываем.
  if (token !== undefined && !/^[\x21-\x7e]+$/.test(token)) {
    problems.push('WB_TOKEN: в значении есть недопустимые символы (пробел, кириллица, перевод строки) — проверьте, как он вставлен');
  }
  // Несколько складов из одной выгрузки: WAREHOUSES=Центральный:520011,Северный:520022
  // (название склада в файле : id склада WB). Первый в списке — основной: на нём маркированные задания.
  // Не задано — один склад из WB_WAREHOUSE_ID и CSV_WAREHOUSE_NAME, как раньше.
  const warehousesRaw = get('WAREHOUSES');
  let warehouses = null;
  if (warehousesRaw !== undefined) {
    warehouses = [];
    for (const part of warehousesRaw.split(',').map((x) => x.trim()).filter(Boolean)) {
      const m = /^(.+):(\d+)$/.exec(part);
      if (!m || Number(m[2]) <= 0) {
        problems.push(`WAREHOUSES: ${show(part)} — нужна запись вида Название:id, например Центральный:520011`);
        continue;
      }
      warehouses.push({ name: m[1].trim(), id: Number(m[2]) });
    }
    if (new Set(warehouses.map((w) => w.id)).size !== warehouses.length || new Set(warehouses.map((w) => w.name.toLowerCase())).size !== warehouses.length) {
      problems.push('WAREHOUSES: название и id склада не должны повторяться');
    }
    if (warehouses.length === 0) problems.push('WAREHOUSES: список складов пуст');
  }
  const warehouseRaw = warehouses ? get('WB_WAREHOUSE_ID') : required('WB_WAREHOUSE_ID', 'id склада продавца, в который пишем остатки');
  let warehouseId = null;
  if (warehouseRaw !== undefined) {
    if (/^\d+$/.test(warehouseRaw) && Number(warehouseRaw) > 0) warehouseId = Number(warehouseRaw);
    else problems.push(`WB_WAREHOUSE_ID: ${show(warehouseRaw)} — нужен числовой id склада`);
  }
  if (warehouses?.length > 0) {
    if (warehouseId !== null && warehouseId !== warehouses[0].id) problems.push('WB_WAREHOUSE_ID не совпадает с первым складом в WAREHOUSES: оставьте что-то одно');
    warehouseId = warehouses[0].id;
  }

  const config = {
    token,
    contentUrl: url('WB_CONTENT_API'),
    marketplaceUrl: url('WB_MARKETPLACE_API'),
    commonUrl: url('WB_COMMON_API', { optional: true }),
    warehouseId,

    // Клиент WB
    requestTimeoutMs: int('WB_REQUEST_TIMEOUT_MS', 15000, 100, 600000),
    marketplaceIntervalMs: int('WB_MARKETPLACE_INTERVAL_MS', 1100, 0, 600000),
    contentIntervalMs: int('WB_CONTENT_INTERVAL_MS', 700, 0, 600000),
    retryAttempts: int('WB_RETRY_ATTEMPTS', 5, 1, 50),
    retryBaseMs: int('WB_RETRY_BASE_MS', 1000, 1, 600000),
    retryMaxMs: int('WB_RETRY_MAX_MS', 30000, 1, 3600000),
    // Если WB в ответе 429 просит ждать дольше, проход не засыпает, а заканчивается ошибкой
    maxPauseMs: int('WB_MAX_PAUSE_SEC', 60, 1, 3600) * 1000,
    batchSize: int('WB_BATCH_SIZE', 1000, 1, 1000),

    // Проход
    stocksFile: get('STOCKS_FILE') ?? 'exchange/stocks.csv',
    pollIntervalMs: int('POLL_INTERVAL_SEC', 60, 1, 86400) * 1000,
    staleAfterMs: int('STALE_AFTER_MIN', 60, 1, 525600) * 60 * 1000,
    // Что делать, если файла нет или он устарел: keep — остатки на WB не трогать (по умолчанию),
    // set1 — поставить всем размерам остаток 1, так было в исходной постановке.
    staleAction: oneOf('STALE_ACTION', 'keep', ['keep', 'set1']),
    fileSettleMs: int('FILE_SETTLE_MS', 2000, 0, 600000),
    // Вычет сборочных заданий, созданных после выгрузки: на WB ставим «файл минус такие задания».
    // off — если складская программа сама вычитает принятые заказы из выгрузки.
    ordersDeduct: oneOf('ORDERS_DEDUCT', 'on', ['on', 'off']) === 'on',
    // Время выгрузки считаем по времени изменения файла минус запас: файл попадает в папку позже, чем складская
    // программа сняла остатки, а задание, созданное за минуты до выгрузки, склад собрать ещё не успел.
    // Случай из практики: задания созданы в 01:43:31, а время файла 01:43:34. Без запаса они бы не вычлись.
    ordersExportLagMs: int('ORDERS_EXPORT_LAG_MIN', 5, 0, 525600) * 60 * 1000,
    cardsTtlMs: int('CARDS_TTL_SEC', 600, 0, 86400) * 1000,
    stateDir: get('STATE_DIR') ?? 'state',
    // Файл с кодами маркировки для сборочных заданий: по одному коду в строке
    codesFile: get('CODES_FILE') ?? 'exchange/marking-codes.txt',

    // Страница состояния. HTTP_PORT=0 — страницу не запускать.
    httpHost: get('HTTP_HOST') ?? '127.0.0.1',
    httpPort: int('HTTP_PORT', 8080, 0, 65535),
    // Как часто проверять остатки на других складах продавца (предупреждение на странице); 0 — не проверять
    otherWarehousesTtlMs: int('OTHER_WAREHOUSES_CHECK_SEC', 600, 0, 86400) * 1000,

    // Предохранитель
    guardMaxZeroedShare: int('GUARD_MAX_ZEROED_PERCENT', 10, 0, 100) / 100,
    guardZeroedMinCount: int('GUARD_ZEROED_MIN_COUNT', 20, 1, 1000000),
    guardMaxUnknownShare: int('GUARD_MAX_UNKNOWN_PERCENT', 20, 0, 100) / 100,
    guardMinRowsShare: int('GUARD_MIN_ROWS_PERCENT', 80, 0, 100) / 100,

    // Выгрузка: какие названия колонок считаем заголовком «баркод;остаток»
    csvBarcodeHeaders: list('CSV_BARCODE_HEADERS', DEFAULT_BARCODE_HEADERS),
    csvAmountHeaders: list('CSV_AMOUNT_HEADERS', DEFAULT_AMOUNT_HEADERS),
    // Выгрузка по нескольким складам («баркод;склад;остаток»): как в файле называется склад WB_WAREHOUSE_ID.
    // Берутся только его строки. Не задано — файл с колонкой «склад» не принимается.
    csvWarehouseHeaders: list('CSV_WAREHOUSE_HEADERS', DEFAULT_WAREHOUSE_HEADERS),
    csvWarehouseName: warehouses?.[0]?.name ?? get('CSV_WAREHOUSE_NAME') ?? null,
    // Все склады, которые ведём: [{name, id}], первый — основной
    warehouses: Object.freeze(warehouses?.length > 0 ? warehouses : [{ name: get('CSV_WAREHOUSE_NAME') ?? null, id: warehouseId }]),

    // Лог
    logDir: get('LOG_DIR') ?? 'logs',
    // При проходе раз в минуту лог запросов растёт примерно на 290 МБ в сутки (замер: 144 КБ на проход
    // без изменений и 617 КБ на чтение карточек раз в 10 минут). 50 МБ × 40 файлов — около недели.
    logMaxFileBytes: int('LOG_MAX_FILE_MB', 50, 1, 10240) * 1024 * 1024,
    logMaxFiles: int('LOG_MAX_FILES', 40, 1, 1000),
  };

  if (problems.length > 0) {
    // и на всякий случай вычищаем само значение WB_TOKEN, где бы оно ни встретилось
    const safe = token && token.length >= 6 ? problems.map((p) => p.split(token).join('***')) : problems;
    throw new ConfigError(safe);
  }
  return Object.freeze(config);
}

/**
 * Читает настройки из окружения и файла .env. Переменная окружения важнее строки в файле.
 * @param {{env?: Record<string, string|undefined>, envFile?: string|null}} [opts]
 */
export function loadConfig({ env = process.env, envFile = '.env' } = {}) {
  const fromFile = envFile && existsSync(envFile) ? parseEnvText(readFileSync(envFile, 'utf8')) : {};
  const fromEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && String(value).trim() !== '') fromEnv[key] = value;
  }
  return buildConfig({ ...fromFile, ...fromEnv });
}

/** Настройки для вывода на экран и в лог: вместо токена только его длина. */
export function describeConfig(config) {
  return { ...config, token: `задан, ${config.token.length} символов` };
}
