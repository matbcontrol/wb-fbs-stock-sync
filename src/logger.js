// Лог сервиса: по строке JSON на событие (JSONL), файлы с ротацией по размеру.
// Токен в лог открытым текстом не попадает: каждая строка перед записью проходит
// замену значения токена на ***, где бы оно ни встретилось (заголовок, адрес, текст ошибки, тело ответа).
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

export const MASK = '***';

/** Заменяет в тексте все вхождения секретов на ***. */
export function maskSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join(MASK);
  }
  return out;
}

/** В памяти длинные строки (тела запросов и ответов) держим обрезанными; в файл они идут целиком. */
export const MEMORY_STRING_LIMIT = 500;

function truncateStrings(value) {
  if (typeof value === 'string') {
    return value.length > MEMORY_STRING_LIMIT ? `${value.slice(0, MEMORY_STRING_LIMIT)}… (ещё ${value.length - MEMORY_STRING_LIMIT} симв., целиком в файле лога)` : value;
  }
  if (Array.isArray(value)) return value.map(truncateStrings);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncateStrings(v)]));
  return value;
}

/** Ошибка в виде, пригодном для лога: имя, текст, код и причина (у сетевых ошибок fetch она вложена). */
export function errorInfo(err) {
  if (!(err instanceof Error)) return { message: String(err) };
  const info = { name: err.name, message: err.message };
  if (err.code) info.code = err.code;
  if (err.cause) info.cause = errorInfo(err.cause);
  return info;
}

/**
 * @param {object} [opts]
 * @param {string|null} [opts.dir]        папка логов; null — писать только в память (для тестов)
 * @param {string} [opts.fileName]
 * @param {string[]} [opts.secrets]       значения, которые нельзя писать открытым текстом
 * @param {number} [opts.maxFileBytes]    размер файла, после которого начинается новый
 * @param {number} [opts.maxFiles]        сколько файлов хранить, считая текущий
 * @param {boolean} [opts.echo]           дублировать в консоль
 * @param {() => Date} [opts.now]
 */
export function createLogger({
  dir = null,
  fileName = 'wb-sync.log',
  secrets = [],
  maxFileBytes = 20 * 1024 * 1024,
  maxFiles = 10,
  echo = false,
  now = () => new Date(),
} = {}) {
  const entries = []; // последние записи в памяти (с обрезанными телами): для тестов и для страницы
  const MEMORY_LIMIT = 500;
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  const current = dir ? path.join(dir, fileName) : null;
  const numbered = (i) => path.join(dir, `${stem}.${i}${ext}`);
  let size = 0;

  if (dir) {
    mkdirSync(dir, { recursive: true });
    size = existsSync(current) ? statSync(current).size : 0;
  }

  function rotate() {
    // wb-sync.log -> wb-sync.1.log -> wb-sync.2.log …; самый старый удаляется
    const oldest = maxFiles - 1;
    if (oldest < 1) {
      rmSync(current, { force: true });
    } else {
      rmSync(numbered(oldest), { force: true });
      for (let i = oldest - 1; i >= 1; i--) {
        if (existsSync(numbered(i))) renameSync(numbered(i), numbered(i + 1));
      }
      renameSync(current, numbered(1));
    }
    size = 0;
  }

  function write(level, event, data = {}) {
    const line = maskSecrets(JSON.stringify({ ts: now().toISOString(), level, event, ...data }), secrets);
    entries.push(truncateStrings(JSON.parse(line)));
    if (entries.length > MEMORY_LIMIT) entries.shift();
    if (echo) console.log(line.length > 400 ? `${line.slice(0, 400)}…` : line);
    if (!dir) return;
    const bytes = Buffer.byteLength(line) + 1;
    if (size > 0 && size + bytes > maxFileBytes) rotate();
    appendFileSync(current, `${line}\n`);
    size += bytes;
  }

  return {
    entries,
    file: current,
    info: (event, data) => write('info', event, data),
    warn: (event, data) => write('warn', event, data),
    error: (event, data) => write('error', event, data),
  };
}
