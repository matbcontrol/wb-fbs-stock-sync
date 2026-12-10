#!/usr/bin/env node
// Генератор демо-данных: карточки, остатки двух складов на WB, выгрузка складской программы в двух форматах,
// сборочные задания вокруг времени выгрузки и файл кодов маркировки. Данные выдуманы целиком.
//
//   node scripts/make-demo-data.js            записать в test/fixtures
//   node scripts/make-demo-data.js <папка>    записать в другую папку
//
// Зерно фиксированное: повторный запуск даёт те же файлы байт в байт.
// Все особые случаи посажены намеренно, а рядом пишется manifest.json с ожидаемыми числами по каждому случаю.
// Числа в manifest.json считаются здесь же по построению, без кода сервиса: тесты сверяют с ними сервис.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEED = 20260314;
const CARDS = 240;
const EXPORT_AT = '2026-03-14T06:00:00Z'; // время выгрузки складской программы
const MAIN = { id: 520011, name: 'Центральный', wbName: 'Склад Центральный' };
const SECOND = { id: 520022, name: 'Северный', wbName: 'Склад Северный' };
const TRANSIT = 'Транзитный'; // склад из выгрузки, который сервис не ведёт

// ---------- случайные числа с зерном ----------
let seed = SEED;
function random() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (min, max) => min + Math.floor(random() * (max - min + 1));
const chance = (p) => random() < p;
function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = int(0, i);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- идентификаторы ----------
const usedBarcodes = new Set();
/** Баркод EAN-13 с верной контрольной цифрой. */
function newBarcode() {
  for (;;) {
    let body = '46';
    for (let i = 0; i < 10; i++) body += int(0, 9);
    const sum = [...body].reduce((s, d, i) => s + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
    const barcode = body + ((10 - (sum % 10)) % 10);
    if (!usedBarcodes.has(barcode)) {
      usedBarcodes.add(barcode);
      return barcode;
    }
  }
}

// ---------- карточки и размеры ----------
const SIZE_NAMES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const cards = [];
const sizes = [];
let chrtSeq = 51000000;
let nmSeq = 3100000;
for (let i = 1; i <= CARDS; i++) {
  nmSeq += int(3, 19);
  const card = { nmId: nmSeq, vendorCode: `DM-${String(i).padStart(4, '0')}`, sizes: [] };
  const count = int(2, 5);
  const from = int(0, SIZE_NAMES.length - count);
  for (const techSize of SIZE_NAMES.slice(from, from + count)) {
    chrtSeq += int(2, 9);
    const size = {
      chrtId: chrtSeq,
      nmId: card.nmId,
      vendorCode: card.vendorCode,
      techSize,
      skus: [newBarcode()],
      rows: [], // строки выгрузки основного склада: {barcode, raw}
      file: null, // что по правилам должно получиться из файла; null — размер не трогаем
      wb: 0, // остаток на основном складе WB до первого прохода
      secondFile: null,
      secondWb: 0,
      tags: [],
    };
    card.sizes.push(size);
    sizes.push(size);
  }
  cards.push(card);
}
const name = (s) => `${s.vendorCode}/${s.techSize}`;
const brief = (s) => ({ chrtId: s.chrtId, vendorCode: s.vendorCode, techSize: s.techSize });

// ---------- посаженные случаи ----------
// Карточки и размеры под случаи берём из перемешанного списка, каждый размер служит одному случаю.
const cardPool = shuffle(cards);
const notInFileCards = [cardPool.pop(), cardPool.pop()];
const markedCards = [cardPool.pop(), cardPool.pop()];
const reserved = new Set([...notInFileCards, ...markedCards].flatMap((c) => c.sizes));
const pool = shuffle(sizes.filter((s) => !reserved.has(s)));
const take = (tag) => {
  const s = pool.pop();
  s.tags.push(tag);
  return s;
};
const amount = () => int(2, 250);
const cases = {};

// Размеры, которых нет в файле: две карточки целиком и ещё один размер
const notInFile = [...notInFileCards.flatMap((c) => c.sizes), take('notInFile')];
for (const s of notInFile) if (!s.tags.includes('notInFile')) s.tags.push('notInFile');

// Два баркода у размера: остатки складываются
const twoBarcodes = [];
for (let i = 0; i < 8; i++) {
  const s = take('twoBarcodes');
  s.skus.push(newBarcode());
  const parts = [amount(), amount()];
  s.rows = s.skus.map((barcode, k) => ({ barcode, raw: String(parts[k]) }));
  s.file = parts[0] + parts[1];
  twoBarcodes.push(s);
}
{
  const s = take('twoBarcodesOneZero');
  s.skus.push(newBarcode());
  const a = amount();
  s.rows = [{ barcode: s.skus[0], raw: String(a) }, { barcode: s.skus[1], raw: '0' }];
  s.file = a;
  twoBarcodes.push(s);
  cases.twoBarcodesOneZero = { ...brief(s), parts: [a, 0], amount: a };
}
cases.twoBarcodes = { ...brief(twoBarcodes[0]), parts: twoBarcodes[0].rows.map((r) => ({ barcode: r.barcode, amount: Number(r.raw) })), amount: twoBarcodes[0].file };

// Некорректные значения: размер пропускается
const skipped = [];
for (const [key, raw, reason] of [
  ['notNumber', 'н/д', 'не число'],
  ['empty', '', 'пустое значение'],
  ['fractional', '12,5', 'дробное значение'],
]) {
  const s = take(key);
  s.rows = [{ barcode: s.skus[0], raw }];
  skipped.push({ size: s, barcode: s.skus[0], raw, reason });
  cases[key] = { ...brief(s), barcode: s.skus[0], raw, reason };
}
{
  // Два баркода, одна из строк некорректна: сумму с неизвестным не посчитать
  const s = take('twoBarcodesOneInvalid');
  s.skus.push(newBarcode());
  s.rows = [{ barcode: s.skus[0], raw: String(amount()) }, { barcode: s.skus[1], raw: 'н/д' }];
  skipped.push({ size: s, barcode: s.skus[1], raw: 'н/д', reason: 'не число' });
  cases.twoBarcodesOneInvalid = { ...brief(s), barcode: s.skus[1], raw: 'н/д', reason: 'не число' };
}

// Отрицательные остатки: считаем нулём
const negatives = [];
for (const raw of ['-1', '-3']) {
  const s = take('negative');
  s.rows = [{ barcode: s.skus[0], raw }];
  s.file = 0;
  negatives.push(s);
}
cases.negative = negatives.map((s) => ({ ...brief(s), barcode: s.skus[0], raw: s.rows[0].raw }));

// Дубли: одинаковые берём один раз, из разных берём меньшее
const duplicateSame = [];
for (const value of [0, amount()]) {
  const s = take('duplicateSame');
  s.rows = [{ barcode: s.skus[0], raw: String(value) }, { barcode: s.skus[0], raw: String(value) }];
  s.file = value;
  duplicateSame.push(s);
}
cases.duplicateSame = duplicateSame.map((s) => ({ ...brief(s), barcode: s.skus[0], amount: s.file }));
const conflict = take('duplicateConflict');
{
  const low = int(40, 120);
  const high = low + int(15, 60);
  conflict.rows = [{ barcode: conflict.skus[0], raw: String(low) }, { barcode: conflict.skus[0], raw: String(high) }];
  conflict.file = low;
  cases.duplicateConflict = { ...brief(conflict), barcode: conflict.skus[0], values: [low, high], amount: low };
}

// Последняя единица на складе: на неё придут два задания
const lastOne = take('lastOne');
lastOne.rows = [{ barcode: lastOne.skus[0], raw: '1' }];
lastOne.file = 1;

// Остальные размеры: обычные строки, часть с нулём
for (const s of sizes) {
  if (s.rows.length > 0 || s.tags.includes('notInFile')) continue;
  const value = chance(0.08) ? 0 : amount();
  s.rows = [{ barcode: s.skus[0], raw: String(value) }];
  s.file = value;
}

// Баркоды, которых нет ни в одной карточке
const unknownRows = [];
for (let i = 0; i < 6; i++) unknownRows.push({ barcode: newBarcode(), raw: String(amount()), unknown: true });

// ---------- остатки на WB до первого прохода ----------
for (const s of sizes) {
  if (s.file === null) {
    s.wb = chance(0.7) ? amount() : 0; // размер вне файла или с некорректной строкой: что стояло, то и останется
  } else if (s.file === 0) {
    s.wb = chance(0.35) ? (chance(0.5) ? 1 : amount()) : 0; // часть нулей на WB ещё продаётся
  } else if (chance(0.66)) {
    s.wb = s.file; // две трети размеров уже совпадают с файлом
  } else {
    do s.wb = chance(0.15) ? 0 : amount();
    while (s.wb === s.file);
  }
}
// у посаженных случаев остаток на WB заведомо отличается от файла: они попадут в план
for (const s of [twoBarcodes[0], conflict, ...negatives]) s.wb = s.file + int(5, 40);
lastOne.wb = 1;

// ---------- второй склад ----------
for (const s of sizes) {
  if (chance(0.3)) {
    s.secondFile = chance(0.1) ? 0 : amount();
    s.secondWb = chance(0.6) ? s.secondFile : chance(0.2) ? 0 : amount();
  } else if (chance(0.04)) {
    s.secondWb = amount(); // на втором складе товар есть, а в выгрузке по нему строки нет
  }
}

// ---------- выгрузка: две колонки, только основной склад ----------
const mainRows = shuffle([...sizes.flatMap((s) => s.rows.map((r) => ({ ...r, size: s }))), ...unknownRows]);
// у дубля с разными остатками порядок строк известен: сначала меньшее
{
  const idx = mainRows.map((r, i) => (r.size === conflict ? i : -1)).filter((i) => i >= 0);
  const [low, high] = cases.duplicateConflict.values;
  mainRows[idx[0]].raw = String(low);
  mainRows[idx[1]].raw = String(high);
}
mainRows.forEach((r, i) => (r.line = i + 2)); // первая строка файла — заголовок
const csv = `баркод;остаток\r\n${mainRows.map((r) => `${r.barcode};${r.raw}`).join('\r\n')}\r\n`;

const linesOf = (barcode) => mainRows.filter((r) => r.barcode === barcode).map((r) => r.line);
const issues = [
  ...skipped.map((k) => ({ type: 'invalid_value', lines: linesOf(k.barcode), barcode: k.barcode, raws: [k.raw], action: 'skip' })),
  ...negatives.map((s) => ({ type: 'negative', lines: linesOf(s.skus[0]), barcode: s.skus[0], raws: [s.rows[0].raw], action: 'zero' })),
  ...duplicateSame.map((s) => ({ type: 'duplicate_same', lines: linesOf(s.skus[0]), barcode: s.skus[0], raws: [String(s.file), String(s.file)], action: 'collapse' })),
  { type: 'duplicate_conflict', lines: linesOf(conflict.skus[0]), barcode: conflict.skus[0], raws: cases.duplicateConflict.values.map(String), action: 'min' },
].sort((a, b) => a.lines[0] - b.lines[0]);
for (const key of ['notNumber', 'empty', 'fractional', 'twoBarcodesOneInvalid']) cases[key].line = linesOf(cases[key].barcode)[0];
cases.duplicateConflict.lines = linesOf(conflict.skus[0]);
cases.lastRow = { barcode: mainRows.at(-1).barcode, raw: mainRows.at(-1).raw, line: mainRows.at(-1).line };
cases.firstRow = { barcode: mainRows[0].barcode, raw: mainRows[0].raw, line: 2 };
cases.unknownBarcode = { barcode: unknownRows[0].barcode, amount: Number(unknownRows[0].raw), line: unknownRows[0].line };

// ---------- выгрузка: три колонки, оба склада ----------
const transitRows = [take('transit'), take('transit')].map((s) => ({ barcode: s.skus[0], warehouse: TRANSIT, raw: String(amount()) }));
const noWarehouseRow = { barcode: take('noWarehouse').skus[0], warehouse: '', raw: String(amount()) };
const secondRows = sizes.filter((s) => s.secondFile !== null).map((s) => ({ barcode: s.skus[0], warehouse: SECOND.name, raw: String(s.secondFile) }));
const allRows = shuffle([...mainRows.map((r) => ({ barcode: r.barcode, warehouse: MAIN.name, raw: r.raw, main: r })), ...secondRows, ...transitRows, noWarehouseRow]);
// порядок двух строк дубля с разными остатками и здесь: сначала меньшее
{
  const pair = allRows.filter((r) => r.main?.size === conflict);
  const [low, high] = cases.duplicateConflict.values;
  pair[0].raw = String(low);
  pair[1].raw = String(high);
}
const csvByWarehouse = `баркод;склад;остаток\r\n${allRows.map((r) => `${r.barcode};${r.warehouse};${r.raw}`).join('\r\n')}\r\n`;

// ---------- сборочные задания ----------
const exportMs = Date.parse(EXPORT_AT);
const at = (offsetSec) => new Date(exportMs + offsetSec * 1000).toISOString().replace('.000Z', 'Z');
let orderSeq = 7300000100;
const orders = [];
function addOrder(size, warehouse, offsetSec, extra = {}) {
  orderSeq += int(1, 7);
  const order = {
    id: orderSeq,
    warehouseId: warehouse.id,
    chrtId: size.chrtId,
    skus: [size.skus[0]],
    article: size.vendorCode,
    createdAt: at(offsetSec),
    supplierStatus: 'new',
    wbStatus: 'waiting',
    ...extra,
  };
  orders.push(order);
  return order;
}
const HOUR = 3600;
const MINUTE = 60;
// Размеры под задания: остаток из файла не меньше 5, ни в каком другом случае не участвуют
const plain = shuffle(sizes.filter((s) => s.tags.length === 0 && s.file !== null && s.file >= 5 && !markedCards.includes(cards.find((c) => c.nmId === s.nmId))));
const next = () => plain.pop();

// До выгрузки: складская программа их уже учла
for (let i = 0; i < 12; i++) {
  const status = i < 8 ? { supplierStatus: 'complete', wbStatus: 'sold' } : i < 10 ? { supplierStatus: 'confirm', wbStatus: 'waiting' } : { supplierStatus: 'cancel', wbStatus: 'canceled' };
  addOrder(next(), MAIN, -int(1 * HOUR, 72 * HOUR), status);
}
// За три секунды до времени файла: без запаса по времени не вычитается, с запасом вычитается
const withinLag = next();
addOrder(withinLag, MAIN, -3);

// После выгрузки
const expected = new Map(); // размер → число заданий, которые надо вычесть (порог ровно по времени выгрузки)
const count = (size, n = 1) => expected.set(size, (expected.get(size) ?? 0) + n);
for (let i = 0; i < 10; i++) {
  const s = next();
  addOrder(s, MAIN, int(30, 40 * MINUTE), i < 3 ? { supplierStatus: 'confirm' } : i === 3 ? { supplierStatus: 'complete', wbStatus: 'sold' } : {});
  count(s);
}
for (let i = 0; i < 2; i++) {
  const s = next(); // два задания на один размер
  addOrder(s, MAIN, int(30, 20 * MINUTE));
  addOrder(s, MAIN, int(20 * MINUTE, 40 * MINUTE));
  count(s, 2);
}
const atExport = next();
addOrder(atExport, MAIN, 0); // создано ровно в момент выгрузки: считаем
count(atExport);
const byBarcode = next();
delete addOrder(byBarcode, MAIN, int(30, 40 * MINUTE)).chrtId; // без chrtId: размер ищется по баркоду
count(byBarcode);
addOrder(lastOne, MAIN, 120);
addOrder(lastOne, MAIN, 240); // заданий больше, чем товара: остаток ноль, а не минус один
count(lastOne, 2);
// Отменённые после выгрузки: товар остался на складе
const cancelledOnly = [next(), next()];
for (const s of cancelledOnly) addOrder(s, MAIN, int(30, 40 * MINUTE), { supplierStatus: 'cancel', wbStatus: 'canceled_by_client' });
const mixed = next(); // одно действующее и одно отменённое задание
addOrder(mixed, MAIN, int(30, 20 * MINUTE));
addOrder(mixed, MAIN, int(20 * MINUTE, 40 * MINUTE), { supplierStatus: 'cancel', wbStatus: 'canceled' });
count(mixed);
// На размер, которого нет в файле: остаток этого размера не трогаем
const orderNotInFile = notInFile[0];
addOrder(orderNotInFile, MAIN, int(30, 40 * MINUTE));
// Размера нет в карточках
orderSeq += 3;
orders.push({ id: orderSeq, warehouseId: MAIN.id, chrtId: 99000001, skus: [newBarcode()], article: 'DM-9999', createdAt: at(600), supplierStatus: 'new', wbStatus: 'waiting' });

// Маркированные товары: задания требуют код маркировки
const markedSizes = markedCards.flatMap((c) => c.sizes).filter((s) => s.file !== null && s.file >= 5);
const markedOrders = markedSizes.slice(0, 3).map((s, i) => {
  const order = addOrder(s, MAIN, 300 + i * 60, { requiredMeta: ['sgtin'] });
  count(s);
  return { order, size: s };
});

// Второй склад
const secondPlain = shuffle(sizes.filter((s) => s.secondFile !== null && s.secondFile >= 5 && s.tags.length === 0));
const expectedSecond = new Map();
for (let i = 0; i < 3; i++) addOrder(secondPlain.pop(), SECOND, -int(HOUR, 48 * HOUR), { supplierStatus: 'complete', wbStatus: 'sold' });
for (let i = 0; i < 4; i++) {
  const s = secondPlain.pop();
  addOrder(s, SECOND, int(30, 40 * MINUTE));
  expectedSecond.set(s, 1);
}
addOrder(secondPlain.pop(), SECOND, int(30, 40 * MINUTE), { supplierStatus: 'cancel', wbStatus: 'canceled_by_client' });
orders.sort((a, b) => a.id - b.id);

// ---------- коды маркировки ----------
const GS = '\u001d';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const chars = (n) => Array.from({ length: n }, () => ALPHABET[int(0, ALPHABET.length - 1)]).join('');
/** Код вида 01 + GTIN (баркод с ведущим нулём) + 21 + серийный номер, GS, 91 + ключ, GS, 92 + подпись. */
const markingCode = (barcode) => `010${barcode}21${chars(13)}${GS}91${chars(4)}${GS}92${chars(44)}`;
const spareSize = markedSizes[3] ?? markedCards[1].sizes.at(-1); // код есть, задания нет
const codes = [markingCode(markedOrders[0].size.skus[0]), markingCode(markedOrders[1].size.skus[0]), markingCode(spareSize.skus[0])];
const codesFile = codes.map((c) => `${c}\r\n`).join('');

// ---------- ожидаемые числа ----------
const desired = sizes.filter((s) => s.file !== null);
const planOf = (list, file, wb) => ({
  toChange: list.filter((s) => file(s) !== wb(s)).length,
  unchanged: list.filter((s) => file(s) === wb(s)).length,
  raised: list.filter((s) => file(s) > wb(s)).length,
  lowered: list.filter((s) => file(s) < wb(s)).length,
  zeroed: list.filter((s) => file(s) === 0 && wb(s) > 0).length,
  zeroedFromOne: list.filter((s) => file(s) === 0 && wb(s) === 1).length,
});
const distinctBarcodes = new Set(mainRows.map((r) => r.barcode)).size;
const deducted = (map, file) =>
  [...map]
    .filter(([s]) => file(s) !== null)
    .map(([s, n]) => ({ ...brief(s), fileAmount: file(s), reserved: n, target: Math.max(0, file(s) - n) }))
    .sort((a, b) => a.chrtId - b.chrtId);
const mainOrders = orders.filter((o) => o.warehouseId === MAIN.id);
const secondOrders = orders.filter((o) => o.warehouseId === SECOND.id);
const after = (list) => list.filter((o) => Date.parse(o.createdAt) >= exportMs);
const cancelled = (o) => o.supplierStatus === 'cancel';
const secondDesired = sizes.filter((s) => s.secondFile !== null);

const manifest = {
  note: 'Собрано scripts/make-demo-data.js. Руками не править: перезапустить генератор.',
  seed: SEED,
  exportAt: EXPORT_AT,
  warehouses: { main: MAIN, second: SECOND, notServed: TRANSIT },
  files: {
    sizes: 'demo-sizes.json',
    csv: 'demo-stocks.csv',
    csvByWarehouse: 'demo-stocks-by-warehouse.csv',
    wbStocksMain: 'demo-wb-stocks-main.json',
    wbStocksSecond: 'demo-wb-stocks-second.json',
    orders: 'demo-orders.json',
    markingCodes: 'demo-marking-codes.txt',
  },
  counts: {
    cards: cards.length,
    sizes: sizes.length,
    rows: mainRows.length,
    distinctBarcodes,
    acceptedBarcodes: distinctBarcodes - skipped.length,
    issues: issues.length,
    desired: desired.length,
    zeroInFile: desired.filter((s) => s.file === 0).length,
    summedSizes: twoBarcodes.length,
    skippedSizes: skipped.length,
    sizesNotInFile: notInFile.length,
    unknownBarcodes: unknownRows.length,
  },
  plan: {
    ...planOf(desired, (s) => s.file, (s) => s.wb),
    withStock: sizes.filter((s) => s.wb > 0).length,
    coveredWithStock: desired.filter((s) => s.wb > 0).length,
  },
  issues,
  cases: {
    ...cases,
    twoBarcodes: { ...cases.twoBarcodes, wb: twoBarcodes[0].wb },
    duplicateConflict: { ...cases.duplicateConflict, wb: conflict.wb },
    negative: cases.negative.map((c, i) => ({ ...c, wb: negatives[i].wb })),
    skipped: skipped.map((k) => ({ ...brief(k.size), barcode: k.barcode, reason: k.reason })).sort((a, b) => a.chrtId - b.chrtId),
    notInFileVendorCodes: [...new Set(notInFile.map((s) => s.vendorCode))].sort(),
    notInFileChrtIds: notInFile.map((s) => s.chrtId).sort((a, b) => a - b),
  },
  byWarehouse: {
    rows: allRows.length,
    main: { rows: mainRows.length, otherWarehouses: [{ name: SECOND.name, rows: secondRows.length }, { name: TRANSIT, rows: transitRows.length }] },
    second: {
      rows: secondRows.length,
      desired: secondDesired.length,
      ...planOf(secondDesired, (s) => s.secondFile, (s) => s.secondWb),
      otherWarehouses: [{ name: MAIN.name, rows: mainRows.length }, { name: TRANSIT, rows: transitRows.length }],
    },
    rowsWithoutWarehouse: 1,
  },
  otherWarehouse: {
    // ноль в файле основного склада, а на втором складе товар есть: он продолжает продаваться оттуда
    zeroInFileStockOnSecond: {
      sizes: desired.filter((s) => s.file === 0 && s.secondWb > 0).length,
      units: desired.filter((s) => s.file === 0 && s.secondWb > 0).reduce((n, s) => n + s.secondWb, 0),
    },
  },
  orders: {
    total: orders.length,
    main: {
      total: mainOrders.length,
      beforeExport: mainOrders.length - after(mainOrders).length,
      // порог ровно по времени выгрузки
      afterExport: after(mainOrders).length,
      cancelled: after(mainOrders).filter(cancelled).length,
      unmatched: 1,
      counted: after(mainOrders).filter((o) => !cancelled(o)).length - 1, // без задания на размер, которого нет в карточках
      sizes: expected.size + 1, // и размер, которого нет в файле
      notInFile: 1,
      deducted: deducted(expected, (s) => s.file),
      clampedToZero: brief(lastOne),
      byBarcodeOnly: brief(byBarcode),
      withinLag: { ...brief(withinLag), fileAmount: withinLag.file, secondsBeforeExport: 3 },
      cancelledOnly: cancelledOnly.map(brief),
    },
    second: {
      total: secondOrders.length,
      afterExport: after(secondOrders).length,
      cancelled: after(secondOrders).filter(cancelled).length,
      counted: after(secondOrders).filter((o) => !cancelled(o)).length,
      sizes: expectedSecond.size,
      deducted: deducted(expectedSecond, (s) => s.secondFile),
    },
  },
  marking: {
    codes: codes.length,
    orders: markedOrders.map(({ order, size }, i) => ({ id: order.id, article: order.article, barcode: size.skus[0], hasCode: i < 2 })),
    spareCodeBarcode: spareSize.skus[0],
  },
};

// ---------- запись ----------
const outDir = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../test/fixtures/', import.meta.url)));
mkdirSync(outDir, { recursive: true });
const rowsJson = (list) => `[\n${list.map((x) => `  ${JSON.stringify(x)}`).join(',\n')}\n]\n`;
const files = {
  [manifest.files.sizes]: rowsJson(sizes.map((s) => [s.chrtId, s.nmId, s.vendorCode, s.techSize, s.skus])),
  [manifest.files.csv]: csv,
  [manifest.files.csvByWarehouse]: csvByWarehouse,
  [manifest.files.wbStocksMain]: rowsJson(sizes.map((s) => [s.chrtId, s.wb])),
  [manifest.files.wbStocksSecond]: rowsJson(sizes.filter((s) => s.secondWb > 0 || s.secondFile !== null).map((s) => [s.chrtId, s.secondWb])),
  [manifest.files.orders]: rowsJson(orders),
  [manifest.files.markingCodes]: codesFile,
  'manifest.json': `${JSON.stringify(manifest, null, 2)}\n`,
};
for (const [file, content] of Object.entries(files)) writeFileSync(path.join(outDir, file), content);
console.log(`Демо-данные записаны в ${outDir}: карточек ${cards.length}, размеров ${sizes.length}, строк выгрузки ${mainRows.length}, заданий ${orders.length}.`);
