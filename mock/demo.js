#!/usr/bin/env node
// Показ сервиса одной командой: свой мок WB на демо-данных (test/fixtures) и сервис, настроенный на этот мок.
// Настоящий WB не нужен, токен не нужен, в сеть ничего не уходит.
//
//   node mock/demo.js                  мок, сервис и страница состояния; остановить: Ctrl+C
//   node mock/demo.js --once           мок и один проход сервиса, потом выход
//   node mock/demo.js --dry-run        мок и сухой прогон
//   node mock/demo.js --mock-only      только мок: печатает настройки, с которыми сервис запускается вручную
//   --mock-port=8091 --port=8080       порты мока и страницы состояния; --dir=ПАПКА: рабочая папка показа
//
// Рабочая папка показа (по умолчанию demo-run/ в корне, в git не хранится) создаётся заново при каждом запуске:
// в ней выгрузка, файл кодов маркировки, состояние и логи. Время выгрузки ставится на 45 минут назад,
// сборочные задания сдвигаются во времени вместе с ней, так что часть заданий создана после выгрузки.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIN, SECOND, manifest, sampleCsvByWarehouse, sampleMarkingCodes, sampleOrders, sampleSizes, sampleWbStocks, sampleWbStocksSecond } from './fixtures.js';
import { startMockWb } from './wb-mock.js';

const MIN = 60_000;
const args = process.argv.slice(2);
const option = (name, fallback) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const mockOnly = args.includes('--mock-only');
const passThrough = args.filter((a) => a === '--once' || a === '--dry-run');
const root = fileURLToPath(new URL('..', import.meta.url));
const runDir = path.resolve(option('dir', path.join(root, 'demo-run')));
const pagePort = option('port', '8080');
const token = 'demo-token-not-a-secret';

// Выгрузка «пришла» 45 минут назад; задания демо-данных сдвигаем на ту же величину
const exportedAt = new Date(Math.floor((Date.now() - 45 * MIN) / 1000) * 1000);
const shift = exportedAt.getTime() - Date.parse(manifest.exportAt);
const orders = sampleOrders.map((o) => ({ ...o, createdAt: new Date(Date.parse(o.createdAt) + shift).toISOString().replace(/\.\d+Z$/, 'Z') }));

const mock = await startMockWb({
  port: Number(option('mock-port', '8091')),
  token,
  sizes: sampleSizes,
  warehouses: [
    { id: MAIN.id, name: MAIN.wbName },
    { id: SECOND.id, name: SECOND.wbName },
  ],
  stocks: { [MAIN.id]: Object.fromEntries(sampleWbStocks), [SECOND.id]: Object.fromEntries(sampleWbStocksSecond) },
  orders,
});

rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
mkdirSync(path.join(runDir, 'exchange'), { recursive: true });
const stocksFile = path.join(runDir, 'exchange', 'stocks.csv');
const codesFile = path.join(runDir, 'exchange', 'marking-codes.txt');
writeFileSync(stocksFile, sampleCsvByWarehouse);
utimesSync(stocksFile, exportedAt, exportedAt);
writeFileSync(codesFile, sampleMarkingCodes);

const settings = {
  WB_TOKEN: token,
  WB_CONTENT_API: mock.url,
  WB_MARKETPLACE_API: mock.url,
  WAREHOUSES: `${MAIN.name}:${MAIN.id},${SECOND.name}:${SECOND.id}`,
  WB_MARKETPLACE_INTERVAL_MS: '0',
  WB_CONTENT_INTERVAL_MS: '0',
  STOCKS_FILE: stocksFile,
  CODES_FILE: codesFile,
  STATE_DIR: path.join(runDir, 'state'),
  LOG_DIR: path.join(runDir, 'logs'),
  POLL_INTERVAL_SEC: '10',
  HTTP_PORT: pagePort,
};

console.log(`Мок WB слушает ${mock.url}: карточек ${manifest.counts.cards}, размеров ${manifest.counts.sizes}, склады «${MAIN.wbName}» и «${SECOND.wbName}», заданий ${orders.length}.`);
console.log(`Рабочая папка показа: ${runDir}`);
console.log(`Выгрузка: ${stocksFile}, время файла 45 минут назад. Через 15 минут сервис сочтёт её устаревшей: так работает правило устаревания.`);

if (mockOnly) {
  console.log('\nСервис не запущен. Настройки для запуска вручную (переменные окружения или .env; настоящего токена здесь нет):\n');
  for (const [key, value] of Object.entries(settings)) console.log(`${key}=${value}`);
  console.log('\nОстановить мок: Ctrl+C.');
  process.once('SIGINT', () => mock.close().then(() => process.exit(0)));
} else {
  if (passThrough.length === 0) console.log(`Страница состояния: http://127.0.0.1:${pagePort}/  Остановить: Ctrl+C.\n`);
  else console.log('');
  // Сервис запускается из рабочей папки показа, чтобы файл .env из корня репозитория в показ не попал
  const service = spawn(process.execPath, [path.join(root, 'src', 'main.js'), ...passThrough], { cwd: runDir, env: { ...process.env, ...settings }, stdio: 'inherit' });
  const stop = () => service.kill('SIGINT');
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  service.once('exit', async (code) => {
    await mock.close();
    process.exit(code ?? 0);
  });
}
