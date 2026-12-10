// Сводка прохода для консоли и код выхода. Чистые функции.
// Сводка собирается только из итога прохода: токена и заголовков запросов в ней нет.
import { localDateTime } from './time.js';

const MODE = { apply: 'запись', 'dry-run': 'сухой прогон' };

const STATUS = {
  ok: 'ГОТОВО',
  dry_run: 'СУХОЙ ПРОГОН',
  partial: 'ПРИМЕНЕНО НЕ ВСЁ',
  error: 'ОШИБКА',
  blocked: 'ЖДЁТ ПОДТВЕРЖДЕНИЯ',
  stale: 'ФАЙЛ УСТАРЕЛ',
  file_missing: 'ФАЙЛА НЕТ',
  file_busy: 'ФАЙЛ ЗАНЯТ',
  file_changed: 'ФАЙЛ СМЕНИЛСЯ',
  file_clock: 'ВРЕМЯ ФАЙЛА В БУДУЩЕМ',
  file_error: 'ФАЙЛ НЕ РАЗОБРАН',
};

/** Код выхода для режима одного прохода: 0 — всё в порядке, 1 — ошибки, 2 — ждёт подтверждения. */
export function exitCode(result) {
  if (result.status === 'blocked') return 2;
  return result.status === 'ok' || result.status === 'dry_run' ? 0 : 1;
}

// Время в сводке местное, как на странице; в логах оно остаётся в UTC.
const time = localDateTime;

/**
 * @param {Awaited<ReturnType<ReturnType<import('./sync.js').createSync>['runPass']>>} result
 * @param {{changesLimit?: number, deductedLimit?: number}} [opts]  сколько изменений и размеров с заданиями показать построчно
 */
export function formatSummary(result, { changesLimit = 0, deductedLimit = 30 } = {}) {
  const lines = [];
  const c = result.counts;
  const r = result.report;
  lines.push(`Проход ${time(result.startedAt)}, режим: ${MODE[result.mode] ?? result.mode}, длился ${(result.durationMs / 1000).toFixed(1)} с`);

  if (result.file) {
    const rows = result.file.rows === null ? '' : `, строк: ${result.file.rows}`;
    lines.push(`Файл: ${result.file.path}${rows}, изменён ${result.file.ageMin} мин назад, код файла ${result.file.code}`);
  } else {
    lines.push('Файл: не найден');
  }

  if (c.sizesTotal > 0) {
    lines.push(`Размеров в карточках WB: ${c.sizesTotal}; остаток из файла известен для ${c.desired}`);
    lines.push(`Совпадает с WB: ${c.unchanged}; к изменению: ${c.toChange} (из них обнуляется: ${c.zeroed})`);
  }
  if (result.mode === 'apply' && c.toChange > 0 && !['blocked', 'dry_run'].includes(result.status)) {
    lines.push(`Итог по размерам: подтверждено ${c.confirmed}, не подтверждено ${c.notConfirmed}, отклонено WB ${c.rejected}, не отправлено ${c.unsent}`);
  }

  // Сборочные задания после выгрузки: по размеру — в файле X, заданий Y, на WB должно быть Z
  const o = result.orders;
  if (o && !o.enabled) lines.push('Вычет сборочных заданий выключен (ORDERS_DEDUCT=off): на WB ставится число из файла');
  if (o?.enabled) {
    const extra = [
      o.cancelled > 0 ? `; отменённых (не считаем): ${o.cancelled}` : '',
      o.notInFile > 0 ? `; размеров с заданиями, которых нет в файле: ${o.notInFile}` : '',
      o.unmatched > 0 ? `; заданий, не найденных в карточках: ${o.unmatched}` : '',
    ].join('');
    lines.push(`Сборочных заданий после выгрузки (с ${time(o.since)}): ${o.counted}, размеров с заданиями: ${o.sizes}${extra}`);
    const deducted = r.deducted ?? [];
    for (const d of deducted.slice(0, deductedLimit)) {
      lines.push(`  ${d.vendorCode} ${d.techSize} (размер ${d.chrtId}): в файле ${d.fileAmount}, заданий после выгрузки ${d.reserved}, на WB должно быть ${d.target}, на WB до прохода ${d.wbAmount}`);
    }
    if (deducted.length > deductedLimit) lines.push(`  … и ещё ${deducted.length - deductedLimit}: полный список на странице состояния и в журнале изменений`);
  }

  const notes = [];
  if (r.issues.length > 0) notes.push(`замечаний по строкам файла: ${r.issues.length}`);
  if (r.skippedSizes.length > 0) notes.push(`размеров пропущено из-за некорректных строк: ${r.skippedSizes.length}`);
  if (r.unknownBarcodes.length > 0) notes.push(`баркодов без карточек: ${r.unknownBarcodes.length}`);
  if (r.sizesNotInFile.length > 0) notes.push(`размеров WB нет в файле: ${r.sizesNotInFile.length}`);
  if (r.summedSizes > 0) notes.push(`размеров с двумя баркодами (остатки сложены): ${r.summedSizes}`);
  if (r.notRaised?.length > 0) notes.push(`на WB меньше, чем в файле, обратно не поднимаем (файл тот же): ${r.notRaised.length}`);
  for (const o of result.file?.otherWarehouseRows ?? []) notes.push(`строк склада «${o.name}» в файле (не берём): ${o.rows}`);
  if (notes.length > 0) lines.push(`В отчёте: ${notes.join('; ')}`);

  if (changesLimit > 0 && result.changes.length > 0) {
    lines.push(`Изменения (первые ${Math.min(changesLimit, result.changes.length)} из ${result.changes.length}):`);
    for (const ch of result.changes.slice(0, changesLimit)) {
      const tail = ch.result === 'planned' ? '' : ` — ${ch.result}${ch.reason ? `: ${ch.reason}` : ''}`;
      const why = ch.reserved > 0 ? ` (в файле ${ch.fileAmount}, заданий после выгрузки ${ch.reserved})` : '';
      lines.push(`  ${ch.vendorCode} ${ch.techSize} (размер ${ch.chrtId}): ${ch.from} → ${ch.to}${why}${tail}`);
    }
  }

  lines.push(`${STATUS[result.status] ?? result.status}: ${result.message}`);
  if (result.status === 'blocked' && result.guard) {
    lines.push(`Чтобы применить этот файл: node src/main.js --once --confirm=${result.guard.code}`);
  }
  return lines.join('\n');
}

export const MARKING_STATUS = {
  done: 'код приложен',
  no_code: 'нет кода маркировки',
  planned: 'к обработке',
  assigned: 'код выбран, в поставку не добавлено',
  in_supply: 'в поставке, код не приложен',
  error: 'ошибка',
};

/** Сводка по маркированным заданиям для консоли. */
export function formatMarking(marked) {
  const lines = [`Маркированные задания${marked.mode === 'dry-run' ? ' (сухой прогон, ничего не отправлено)' : ''}: ${marked.message}`];
  for (const o of marked.orders) {
    lines.push(`  задание ${o.id} ${o.article ?? ''}: ${MARKING_STATUS[o.status] ?? o.status}${o.code ? `, код ${o.code}` : ''}${o.supplyId ? `, поставка ${o.supplyId}` : ''}${o.note ? ` (${o.note})` : ''}`);
  }
  return lines.join('\n');
}
