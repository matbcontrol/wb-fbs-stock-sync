// Правила перехода от баркодов файла к размерам WB.
// WB хранит один остаток на размер (chrtId), а у размера может быть несколько баркодов.
// Чистая функция: на входе разобранный файл и размеры из карточек, на выходе — что должно стоять на WB.
//
// Правила (решения описаны в README):
//   - у размера несколько баркодов в файле — остатки складываем;
//   - у размера нет ни одной строки в файле — не трогаем, показываем списком;
//   - у размера есть некорректная строка — не трогаем (сумму с неизвестным не посчитать);
//   - баркода из файла нет в карточках — пропускаем, показываем списком.

import { MAX_AMOUNT } from './csv.js';

/**
 * @typedef {object} Size  размер товара из карточки WB
 * @property {number} chrtId
 * @property {number} nmId
 * @property {string} vendorCode
 * @property {string} techSize
 * @property {string[]} skus   баркоды размера
 */

/**
 * @param {ReturnType<import('./csv.js').parseStocksCsv>} parsed
 * @param {Size[]} sizes
 */
export function buildDesired(parsed, sizes) {
  const inFile = (sku) => parsed.barcodes.has(sku) || parsed.skipped.has(sku);

  /** @type {Map<string, Size[]>} */
  const bySku = new Map();
  for (const size of sizes) {
    for (const sku of size.skus) {
      if (!bySku.has(sku)) bySku.set(sku, []);
      bySku.get(sku).push(size);
    }
  }

  // Баркод из файла, привязанный к нескольким размерам: чей это остаток, не понять.
  const ambiguousBarcodes = [];
  const ambiguousChrt = new Map();
  for (const [barcode, list] of bySku) {
    if (list.length > 1 && inFile(barcode)) {
      ambiguousBarcodes.push({ barcode, sizes: list });
      for (const s of list) ambiguousChrt.set(s.chrtId, barcode);
    }
  }

  /** @type {Map<number, {chrtId: number, amount: number, parts: {barcode: string, amount: number}[], size: Size}>} */
  const desired = new Map();
  const sizesNotInFile = [];
  const skippedSizes = [];
  const summedSizes = [];

  for (const size of sizes) {
    if (ambiguousChrt.has(size.chrtId)) {
      skippedSizes.push({
        size,
        reason: `баркод ${ambiguousChrt.get(size.chrtId)} привязан к нескольким размерам`,
        barcodes: size.skus.filter(inFile),
      });
      continue;
    }

    const parts = [];
    const invalid = [];
    for (const sku of size.skus) {
      const ok = parsed.barcodes.get(sku);
      if (ok) parts.push({ barcode: sku, amount: ok.amount });
      else if (parsed.skipped.has(sku)) invalid.push({ barcode: sku, reason: parsed.skipped.get(sku).reason });
    }

    if (invalid.length > 0) {
      skippedSizes.push({
        size,
        reason: invalid.map((b) => `баркод ${b.barcode}: ${b.reason}`).join('; '),
        barcodes: [...invalid.map((b) => b.barcode), ...parts.map((p) => p.barcode)],
      });
      continue;
    }
    if (parts.length === 0) {
      sizesNotInFile.push(size);
      continue;
    }

    const amount = parts.reduce((sum, p) => sum + p.amount, 0);
    if (amount > MAX_AMOUNT) {
      skippedSizes.push({
        size,
        reason: `сумма по баркодам ${amount} больше ${MAX_AMOUNT}, WB такое не примет`,
        barcodes: parts.map((p) => p.barcode),
      });
      continue;
    }

    desired.set(size.chrtId, { chrtId: size.chrtId, amount, parts, size });
    if (parts.length > 1) summedSizes.push({ size, amount, parts });
  }

  const unknownBarcodes = [];
  for (const [barcode, item] of parsed.barcodes) {
    if (!bySku.has(barcode)) unknownBarcodes.push({ barcode, amount: item.amount, lines: item.lines });
  }
  for (const [barcode, item] of parsed.skipped) {
    if (!bySku.has(barcode)) unknownBarcodes.push({ barcode, amount: null, lines: item.lines });
  }
  unknownBarcodes.sort((a, b) => a.lines[0] - b.lines[0]);

  return { desired, sizesNotInFile, skippedSizes, summedSizes, unknownBarcodes, ambiguousBarcodes };
}
