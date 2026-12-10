// Что отправлять: сравниваем остаток из файла с тем, что сейчас стоит на WB.
// Решаем только по файлу и по свежим остаткам WB, а не по памяти о прошлых проходах:
// если остаток на WB изменили руками или откатили, следующий проход это увидит и исправит.
// Чистая функция.

/**
 * @param {object} args
 * @param {Map<number, {chrtId: number, amount: number, parts: {barcode: string}[], size: import('./rules.js').Size}>} args.desired
 * @param {Map<number, number>} args.current   остатки WB; размера нет в ответе WB — значит ноль
 * @param {import('./rules.js').Size[]} args.sizes
 * @param {ReturnType<import('./csv.js').parseStocksCsv>|null} [args.parsed]  чтобы показать строки файла
 */
export function buildPlan({ desired, current, sizes, parsed = null }) {
  const changes = [];
  let unchanged = 0;
  let zeroed = 0;

  for (const item of desired.values()) {
    const from = current.get(item.chrtId) ?? 0;
    if (from === item.amount) {
      unchanged++;
      continue;
    }
    if (item.amount === 0) zeroed++;
    const lines = parsed ? item.parts.flatMap((p) => parsed.barcodes.get(p.barcode)?.lines ?? []) : [];
    changes.push({
      chrtId: item.chrtId,
      vendorCode: item.size.vendorCode,
      techSize: item.size.techSize,
      from,
      to: item.amount,
      lines,
    });
  }

  // Размеры, у которых на WB сейчас есть остаток, и сколько из них файл «видит».
  let withStock = 0;
  let coveredWithStock = 0;
  for (const size of sizes) {
    if ((current.get(size.chrtId) ?? 0) > 0) {
      withStock++;
      if (desired.has(size.chrtId)) coveredWithStock++;
    }
  }

  return { changes, unchanged, stats: { zeroed, withStock, coveredWithStock } };
}
