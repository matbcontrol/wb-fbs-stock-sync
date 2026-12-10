import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { manifest, sampleCsv, sampleSizes } from '../mock/fixtures.js';
import { parseStocksCsv } from '../src/csv.js';
import { buildDesired } from '../src/rules.js';

const size = (chrtId, skus, vendorCode = 'A-1', techSize = 'M') => ({ chrtId, nmId: 1, vendorCode, techSize, skus });
// Ожидаемые числа считает генератор демо-данных (scripts/make-demo-data.js), а не код сервиса
const M = manifest.counts;
const C = manifest.cases;

describe('демо-выгрузка против карточек', () => {
  const result = buildDesired(parseStocksCsv(sampleCsv), sampleSizes);
  const amountOf = (c) => result.desired.get(c.chrtId)?.amount;

  test('остаток известен для всех размеров, кроме пропущенных и тех, которых нет в файле', () => {
    assert.equal(sampleSizes.length, M.sizes);
    assert.equal(result.desired.size, M.desired);
    assert.equal(result.desired.size + result.sizesNotInFile.length + result.skippedSizes.length, M.sizes);
    for (const d of result.desired.values()) {
      assert.ok(Number.isInteger(d.amount) && d.amount >= 0 && d.amount <= 100000);
    }
  });

  test('ноль в файле остаётся нулём, отрицательное становится нулём', () => {
    assert.equal([...result.desired.values()].filter((d) => d.amount === 0).length, M.zeroInFile);
    for (const c of C.negative) assert.equal(amountOf(c), 0, `${c.vendorCode} ${c.techSize}: «${c.raw}»`);
  });

  test('два баркода у размера: остатки сложены', () => {
    assert.equal(result.summedSizes.length, M.summedSizes);
    const d = result.desired.get(C.twoBarcodes.chrtId);
    assert.equal(d.amount, C.twoBarcodes.amount);
    assert.deepEqual(d.parts, C.twoBarcodes.parts);
    assert.equal(amountOf(C.twoBarcodesOneZero), C.twoBarcodesOneZero.amount); // остаток плюс ноль
    for (const s of result.summedSizes) {
      assert.equal(s.parts.length, 2);
      assert.equal(s.amount, s.parts[0].amount + s.parts[1].amount);
    }
  });

  test('некорректные строки: размеры пропущены, остаток на WB не меняем', () => {
    assert.deepEqual(
      result.skippedSizes.map((s) => [s.size.chrtId, s.reason]).sort((a, b) => a[0] - b[0]),
      C.skipped.map((k) => [k.chrtId, `баркод ${k.barcode}: ${k.reason}`]),
    );
    assert.equal(result.skippedSizes.length, M.skippedSizes);
    for (const s of result.skippedSizes) assert.equal(result.desired.has(s.size.chrtId), false);
    // у размера два баркода, одна строка некорректна: сумму с неизвестным не посчитать
    assert.equal(result.desired.has(C.twoBarcodesOneInvalid.chrtId), false);
  });

  test('дубли: одинаковые схлопнуты, из разных взято меньшее', () => {
    for (const c of C.duplicateSame) assert.equal(amountOf(c), c.amount);
    assert.equal(amountOf(C.duplicateConflict), Math.min(...C.duplicateConflict.values));
  });

  test('баркодов файла нет в карточках: пропущены, в отчёте с остатком и строкой', () => {
    assert.equal(result.unknownBarcodes.length, M.unknownBarcodes);
    const one = result.unknownBarcodes.find((b) => b.barcode === C.unknownBarcode.barcode);
    assert.equal(one.amount, C.unknownBarcode.amount);
    assert.deepEqual(one.lines, [C.unknownBarcode.line]);
    const known = new Set(sampleSizes.flatMap((s) => s.skus));
    for (const b of result.unknownBarcodes) assert.equal(known.has(b.barcode), false);
  });

  test('размеров нет в файле: не трогаем, показываем списком', () => {
    assert.equal(result.sizesNotInFile.length, M.sizesNotInFile);
    assert.deepEqual([...new Set(result.sizesNotInFile.map((s) => s.vendorCode))].sort(), C.notInFileVendorCodes);
    for (const s of result.sizesNotInFile) assert.equal(result.desired.has(s.chrtId), false);
  });

  test('неоднозначных баркодов в демо-данных нет', () => {
    assert.equal(result.ambiguousBarcodes.length, 0);
  });
});

describe('правила на маленьких примерах', () => {
  test('один баркод — один размер', () => {
    const r = buildDesired(parseStocksCsv('111;5\n222;0\n'), [size(1, ['111']), size(2, ['222'])]);
    assert.deepEqual([...r.desired.values()].map((d) => [d.chrtId, d.amount]), [
      [1, 5],
      [2, 0],
    ]);
    assert.equal(r.summedSizes.length + r.skippedSizes.length + r.sizesNotInFile.length + r.unknownBarcodes.length, 0);
  });

  test('у размера два баркода, в файле только один: берём его остаток', () => {
    const r = buildDesired(parseStocksCsv('111;5\n'), [size(1, ['111', '999'])]);
    assert.equal(r.desired.get(1).amount, 5);
    assert.equal(r.summedSizes.length, 0);
  });

  test('у размера два баркода, одна из строк некорректна: размер не трогаем', () => {
    const r = buildDesired(parseStocksCsv('111;5\n999;н/д\n'), [size(1, ['111', '999'])]);
    assert.equal(r.desired.has(1), false);
    assert.equal(r.skippedSizes.length, 1);
    assert.equal(r.skippedSizes[0].reason, 'баркод 999: не число');
    assert.deepEqual(r.skippedSizes[0].barcodes, ['999', '111']);
  });

  test('сумма по баркодам больше 100000: размер не трогаем', () => {
    const r = buildDesired(parseStocksCsv('111;60000\n999;60000\n'), [size(1, ['111', '999'])]);
    assert.equal(r.desired.has(1), false);
    assert.match(r.skippedSizes[0].reason, /120000 больше 100000/);
  });

  test('баркод привязан к двум размерам: оба не трогаем', () => {
    const r = buildDesired(parseStocksCsv('111;5\n222;3\n'), [size(1, ['111']), size(2, ['111']), size(3, ['222'])]);
    assert.deepEqual([...r.desired.keys()], [3]);
    assert.equal(r.ambiguousBarcodes.length, 1);
    assert.equal(r.ambiguousBarcodes[0].barcode, '111');
    assert.equal(r.skippedSizes.length, 2);
  });

  test('баркод привязан к двум размерам, но его нет в файле: это не мешает', () => {
    const r = buildDesired(parseStocksCsv('222;3\n'), [size(1, ['111']), size(2, ['111']), size(3, ['222'])]);
    assert.deepEqual([...r.desired.keys()], [3]);
    assert.equal(r.ambiguousBarcodes.length, 0);
    assert.equal(r.sizesNotInFile.length, 2);
  });

  test('неизвестный баркод с некорректным остатком тоже попадает в список неизвестных', () => {
    const r = buildDesired(parseStocksCsv('555;н/д\n666;4\n'), [size(1, ['111'])]);
    assert.deepEqual(
      r.unknownBarcodes.map((b) => [b.barcode, b.amount]),
      [
        ['555', null],
        ['666', 4],
      ],
    );
    assert.equal(r.sizesNotInFile.length, 1);
  });

  test('пустой файл: ничего не отправляем, все размеры в списке «нет в файле»', () => {
    const r = buildDesired(parseStocksCsv(''), [size(1, ['111']), size(2, ['222'])]);
    assert.equal(r.desired.size, 0);
    assert.equal(r.sizesNotInFile.length, 2);
  });
});
