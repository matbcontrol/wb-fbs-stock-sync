// Разница с WB и предохранитель на демо-данных: выгрузка, размеры и остатки из test/fixtures.
// Ожидаемые числа считает генератор (scripts/make-demo-data.js) и кладёт в manifest.json.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { manifest, sampleCsv, sampleDataLines, sampleSizes, sampleWbStocks } from '../mock/fixtures.js';
import { parseStocksCsv } from '../src/csv.js';
import { checkGuard } from '../src/guard.js';
import { buildPlan } from '../src/plan.js';
import { buildDesired } from '../src/rules.js';
import { fileCode } from '../src/source.js';

// Пороги по умолчанию, как в настройках
const LIMITS = { maxZeroedShare: 0.1, zeroedMinCount: 20, minRowsShare: 0.8 };
const current = new Map(sampleWbStocks);
const M = manifest.counts;
const C = manifest.cases;
const ROWS = M.rows;
const HALF = Math.floor(ROWS / 2);

function analyse(csv, { lastApplied = null, confirmCode = null } = {}) {
  const buffer = Buffer.isBuffer(csv) ? csv : Buffer.from(csv, 'utf8');
  const parsed = parseStocksCsv(buffer);
  const { desired } = buildDesired(parsed, sampleSizes);
  const plan = buildPlan({ desired, current, sizes: sampleSizes, parsed });
  const code = fileCode(buffer);
  const guard = checkGuard({ stats: plan.stats, rowCount: parsed.rowCount, lastApplied, limits: LIMITS, code, confirmCode });
  return { parsed, desired, plan, guard, code };
}

const csvOf = (lines) => `баркод;остаток\r\n${lines.join('\r\n')}\r\n`;

describe('разница с WB на демо-данных', () => {
  const { plan, desired } = analyse(sampleCsv);

  test('первый проход изменил бы около трети размеров', () => {
    assert.equal(desired.size, M.desired);
    assert.equal(plan.changes.length + plan.unchanged, M.desired);
    assert.equal(plan.changes.length, manifest.plan.toChange);
    const share = plan.changes.length / M.sizes;
    assert.ok(share > 0.25 && share < 0.45, `к изменению ${plan.changes.length} из ${M.sizes} (${(share * 100).toFixed(1)}%)`);
  });

  test('изменение знает, что было, что станет и из каких строк файла', () => {
    const twoBarcodes = plan.changes.find((c) => c.chrtId === C.twoBarcodes.chrtId);
    assert.deepEqual({ from: twoBarcodes.from, to: twoBarcodes.to, lines: twoBarcodes.lines.length }, { from: C.twoBarcodes.wb, to: C.twoBarcodes.amount, lines: 2 });
    const duplicate = plan.changes.find((c) => c.chrtId === C.duplicateConflict.chrtId);
    assert.deepEqual(
      { from: duplicate.from, to: duplicate.to, lines: duplicate.lines },
      { from: C.duplicateConflict.wb, to: Math.min(...C.duplicateConflict.values), lines: C.duplicateConflict.lines },
    );
    const negative = plan.changes.find((c) => c.chrtId === C.negative[0].chrtId);
    assert.deepEqual({ from: negative.from, to: negative.to }, { from: C.negative[0].wb, to: 0 });
  });

  test('единицы на WB при нуле в файле обнуляются; размеры вне файла и с плохими строками в план не попадают', () => {
    const toZero = plan.changes.filter((c) => c.to === 0);
    assert.equal(plan.stats.zeroed, toZero.length);
    assert.equal(plan.stats.zeroed, manifest.plan.zeroed);
    assert.equal(toZero.filter((c) => c.from === 1).length, manifest.plan.zeroedFromOne);
    for (const chrtId of C.notInFileChrtIds) {
      assert.equal(plan.changes.some((c) => c.chrtId === chrtId), false, `размер ${chrtId}`);
    }
    for (const k of C.skipped) assert.equal(plan.changes.some((c) => c.chrtId === k.chrtId), false, `${k.vendorCode} ${k.techSize}: ${k.reason}`);
  });

  test('размера нет в остатках WB — считаем нулём', () => {
    const parsed = parseStocksCsv('111;0\n222;4\n333;4\n');
    const sizes = [
      { chrtId: 1, nmId: 1, vendorCode: 'A', techSize: 'S', skus: ['111'] },
      { chrtId: 2, nmId: 1, vendorCode: 'A', techSize: 'M', skus: ['222'] },
      { chrtId: 3, nmId: 1, vendorCode: 'A', techSize: 'L', skus: ['333'] },
    ];
    const { desired: want } = buildDesired(parsed, sizes);
    const small = buildPlan({ desired: want, current: new Map([[3, 4]]), sizes, parsed });
    // 1: на WB записи нет, в файле 0 — менять нечего; 2: записи нет, в файле 4 — меняем с 0 на 4; 3: совпадает
    assert.deepEqual(small.changes.map((c) => [c.chrtId, c.from, c.to]), [[2, 0, 4]]);
    assert.equal(small.unchanged, 2);
    assert.deepEqual(small.stats, { zeroed: 0, withStock: 1, coveredWithStock: 1 });
  });
});

describe('предохранитель на демо-данных', () => {
  test('пример выгрузки его не включает: ни на первом запуске, ни после прошлого применённого файла', () => {
    const first = analyse(sampleCsv);
    assert.deepEqual(first.guard.reasons, []);
    assert.equal(first.guard.blocked, false);
    // обнуляется несколько процентов размеров с остатком — далеко до порога 10%
    assert.deepEqual(first.plan.stats, { zeroed: manifest.plan.zeroed, withStock: manifest.plan.withStock, coveredWithStock: manifest.plan.coveredWithStock });
    const share = first.plan.stats.zeroed / first.plan.stats.withStock;
    assert.ok(share > 0.02 && share < 0.06, `обнуляется ${first.plan.stats.zeroed} из ${first.plan.stats.withStock}`);
    // файл покрывает почти все размеры с остатком
    assert.ok(first.plan.stats.coveredWithStock / first.plan.stats.withStock > 0.97);

    const next = analyse(sampleCsv, { lastApplied: { rowCount: ROWS } });
    assert.equal(next.guard.blocked, false);
  });

  test('пример, обрезанный наполовину, на первом запуске: стоп, файл покрывает половину размеров', () => {
    const half = analyse(csvOf(sampleDataLines.slice(0, HALF)));
    assert.equal(half.guard.blocked, true);
    assert.equal(half.guard.reasons.length, 1);
    assert.match(half.guard.reasons[0], /^первый запуск: файл покрывает \d+ из \d+ размеров с остатком на WB \([45]\d[.\d]*%\), порог 80%$/);
  });

  test('пример, обрезанный наполовину, после полного файла: стоп, строк резко меньше', () => {
    const half = analyse(csvOf(sampleDataLines.slice(0, HALF)), { lastApplied: { rowCount: ROWS } });
    assert.equal(half.guard.blocked, true);
    assert.equal(half.guard.reasons.length, 1);
    assert.match(half.guard.reasons[0], new RegExp(`^в файле ${HALF} строк, а в прошлом применённом было ${ROWS} \\((49\\.9|50)%\\), порог 80%$`));
  });

  test('чуть меньше строк, чем в прошлый раз (минус 10%), — не повод останавливаться', () => {
    const fewer = analyse(csvOf(sampleDataLines.slice(0, Math.ceil(ROWS * 0.9))), { lastApplied: { rowCount: ROWS } });
    assert.equal(fewer.guard.blocked, false);
  });

  test('пример, где треть остатков обнулена: стоп, проход обнуляет слишком много', () => {
    const zeroed = sampleDataLines.map((line, i) => (i % 3 === 0 ? `${line.split(';')[0]};0` : line));
    for (const lastApplied of [null, { rowCount: ROWS }]) {
      const third = analyse(csvOf(zeroed), { lastApplied });
      assert.equal(third.guard.blocked, true);
      assert.equal(third.guard.reasons.length, 1);
      assert.match(third.guard.reasons[0], /^проход обнуляет \d+ из \d+ размеров с остатком \([34]\d[.\d]*%\), порог 10%$/);
    }
  });

  test('подтверждение кодом файла снимает стоп; чужой или пустой код — нет', () => {
    const csv = csvOf(sampleDataLines.slice(0, HALF));
    const blocked = analyse(csv);
    assert.match(blocked.code, /^[0-9a-f]{8}$/);
    assert.equal(blocked.guard.code, blocked.code);

    const confirmed = analyse(csv, { confirmCode: blocked.code });
    assert.deepEqual([confirmed.guard.triggered, confirmed.guard.blocked, confirmed.guard.confirmed], [true, false, true]);
    assert.equal(analyse(csv, { confirmCode: ` ${blocked.code.toUpperCase()} ` }).guard.blocked, false); // регистр и пробелы не важны

    for (const wrong of ['00000000', '', 'да', analyse(sampleCsv).code]) {
      assert.equal(analyse(csv, { confirmCode: wrong }).guard.blocked, true, `код «${wrong}»`);
    }
  });

  test('код подходит только к тому файлу, для которого выдан: изменился файл — нужен новый код', () => {
    const one = analyse(csvOf(sampleDataLines.slice(0, HALF)));
    const other = analyse(csvOf(sampleDataLines.slice(0, HALF - 1)), { confirmCode: one.code });
    assert.notEqual(one.code, other.code);
    assert.equal(other.guard.blocked, true);
  });

  test('пустой файл и файл из одного заголовка: стоп', () => {
    for (const csv of ['', 'баркод;остаток\r\n']) {
      assert.equal(analyse(csv).guard.blocked, true, 'первый запуск');
      assert.equal(analyse(csv, { lastApplied: { rowCount: ROWS } }).guard.blocked, true, 'после полного файла');
    }
  });
});

describe('предохранитель: пороги', () => {
  const guard = (stats, extra = {}) =>
    checkGuard({ stats: { coveredWithStock: stats.withStock, ...stats }, rowCount: 100, lastApplied: { rowCount: 100 }, limits: LIMITS, code: 'abcdef12', ...extra });

  test('обнуление: ровно порог — можно, больше порога — стоп', () => {
    assert.equal(guard({ zeroed: 100, withStock: 1000 }).blocked, false); // 10%
    assert.equal(guard({ zeroed: 101, withStock: 1000 }).blocked, true);
  });

  test('маленький ассортимент: пара закончившихся товаров стоп не вызывает', () => {
    assert.equal(guard({ zeroed: 3, withStock: 10 }).blocked, false); // 30%, но всего 3 размера
    assert.equal(guard({ zeroed: 20, withStock: 40 }).blocked, true); // 50% и уже 20 размеров
  });

  test('склад пустой — сравнивать не с чем, стопа нет', () => {
    assert.equal(guard({ zeroed: 0, withStock: 0 }, { lastApplied: null }).blocked, false);
  });
});
