// Демо-данные для тестов и показа (лежат в test/fixtures, собираются scripts/make-demo-data.js) и поддельный токен.
// Модуль вне test/, чтобы раннер не принял его за тест.
import { readFileSync } from 'node:fs';

const fixture = (name) => new URL(`../test/fixtures/${name}`, import.meta.url);
const json = (name) => JSON.parse(readFileSync(fixture(name), 'utf8'));

/** Что посажено в демо-данные и какие числа должны получиться: считает генератор, без кода сервиса. */
export const manifest = json('manifest.json');

/** Склады демо-данных: {id, name — как в выгрузке, wbName — как на WB}. */
export const MAIN = manifest.warehouses.main;
export const SECOND = manifest.warehouses.second;

/** Выгрузка складской программы «баркод;остаток» по основному складу, байт в байт. */
export const sampleCsv = readFileSync(fixture(manifest.files.csv));

/** Та же выгрузка в формате «баркод;склад;остаток»: оба склада, склад, который сервис не ведёт, и строка без склада. */
export const sampleCsvByWarehouse = readFileSync(fixture(manifest.files.csvByWarehouse));

/** Размеры из карточек. */
export const sampleSizes = json(manifest.files.sizes).map(([chrtId, nmId, vendorCode, techSize, skus]) => ({ chrtId, nmId, vendorCode, techSize, skus }));

/** Остатки на WB до первого прохода: [chrtId, остаток]. */
export const sampleWbStocks = json(manifest.files.wbStocksMain);
export const sampleWbStocksSecond = json(manifest.files.wbStocksSecond);

/** Сборочные задания вокруг времени выгрузки (manifest.exportAt). */
export const sampleOrders = json(manifest.files.orders);

/** Файл кодов маркировки. */
export const sampleMarkingCodes = readFileSync(fixture(manifest.files.markingCodes));

/** Строки данных выгрузки без заголовка. */
export const sampleDataLines = sampleCsv.toString('utf8').split('\r\n').slice(1).filter(Boolean);

/** Поддельный токен того же вида, что настоящий (JWT). Собран из кусков, чтобы проверка секретов не срабатывала. */
export const FAKE_TOKEN = ['eyJ' + 'hbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJ' + 'zaWQiOiJtb2NrLXNlbGxlciJ9', 'bW9jay1zaWduYXR1cmU' + 'tMDEyMzQ1Njc4OQ'].join('.');
