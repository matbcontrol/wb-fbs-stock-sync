// Предохранитель: не даём одному плохому файлу или неполному ответу WB снять с продажи товары
// или оставить в продаже то, чего нет. Проход останавливается и ждёт подтверждения, если:
//
// по файлу
//   1) он обнуляет слишком большую долю размеров, у которых на WB сейчас есть остаток;
//   2) в нём резко меньше строк, чем в наибольшем из применённых файлов;
//   3) из него получено резко меньше остатков, чем раньше (строк столько же, но они некорректны);
//   4) первый запуск, а файл покрывает малую часть размеров с остатком;
// по ответам WB
//   5) большой доли баркодов файла нет в карточках (карточки пришли не все или файл от другого кабинета);
//   6) карточек стало резко меньше, чем в прошлый проход;
//   7) размеров с остатком на WB стало резко меньше, чем должно было остаться после прошлого прохода.
//
// Обычное расхождение остатков (первый проход на живом складе может менять треть размеров) его не включает:
// считаем не изменения вообще, а обнуления и пропажи.
// Точка отсчёта для файла — наибольший применённый файл: иначе файл, который каждый раз короче на 19%,
// прошёл бы незамеченным. Опустить её может только подтверждение человека.
// Подтверждение — код файла (первые 8 знаков SHA-256): он подходит только к этому содержимому.
// Чистая функция.

const percent = (share) => `${Math.round(share * 1000) / 10}%`;

/**
 * @param {object} args
 * @param {{zeroed: number, withStock: number, coveredWithStock: number}} args.stats  из buildPlan
 * @param {number} args.rowCount                       строк данных в файле
 * @param {{desired: number, sizes: number, unknownBarcodes: number, fileBarcodes: number}} [args.counts]
 *        сколько остатков получено из файла, сколько размеров в карточках, сколько баркодов файла без карточек
 * @param {{rowCount: number, desiredCount?: number, sizesCount?: number, withStock?: number}|null} args.lastApplied
 *        точка отсчёта от прошлых применённых проходов
 * @param {{maxZeroedShare: number, zeroedMinCount: number, minRowsShare: number, maxUnknownShare?: number}} args.limits
 * @param {string} args.code                           код этого файла
 * @param {string|null} [args.confirmCode]             код, которым человек подтвердил проход
 */
export function checkGuard({ stats, rowCount, counts = null, lastApplied, limits, code, confirmCode = null }) {
  const reasons = [];
  let wbSuspect = false; // причина в ответе WB, а не в файле: таблицу размеров из памяти надо выбросить

  // 1. Массовое обнуление
  if (stats.withStock > 0) {
    const share = stats.zeroed / stats.withStock;
    if (stats.zeroed >= limits.zeroedMinCount && share > limits.maxZeroedShare) {
      reasons.push(
        `проход обнуляет ${stats.zeroed} из ${stats.withStock} размеров с остатком (${percent(share)}), порог ${percent(limits.maxZeroedShare)}`,
      );
    }
  }

  if (lastApplied && lastApplied.rowCount > 0) {
    // 2. Строк резко меньше
    const share = rowCount / lastApplied.rowCount;
    if (share < limits.minRowsShare) {
      reasons.push(
        `в файле ${rowCount} строк, а в прошлом применённом было ${lastApplied.rowCount} (${percent(share)}), порог ${percent(limits.minRowsShare)}`,
      );
    }
    // 3. Пригодных остатков резко меньше
    if (counts && lastApplied.desiredCount > 0) {
      const usable = counts.desired / lastApplied.desiredCount;
      if (usable < limits.minRowsShare && share >= limits.minRowsShare) {
        reasons.push(
          `из файла получены остатки для ${counts.desired} размеров, а раньше для ${lastApplied.desiredCount} (${percent(usable)}), порог ${percent(limits.minRowsShare)}`,
        );
      }
    }
  } else if (stats.withStock > 0) {
    // 4. Первый запуск
    const share = stats.coveredWithStock / stats.withStock;
    if (share < limits.minRowsShare) {
      reasons.push(
        `первый запуск: файл покрывает ${stats.coveredWithStock} из ${stats.withStock} размеров с остатком на WB (${percent(share)}), порог ${percent(limits.minRowsShare)}`,
      );
    }
  }

  if (counts) {
    // 5. Баркодов файла нет в карточках
    const maxUnknown = limits.maxUnknownShare ?? 1;
    if (counts.fileBarcodes > 0 && counts.unknownBarcodes >= limits.zeroedMinCount) {
      const share = counts.unknownBarcodes / counts.fileBarcodes;
      if (share > maxUnknown) {
        wbSuspect = true;
        reasons.push(
          `${counts.unknownBarcodes} из ${counts.fileBarcodes} баркодов файла нет в карточках WB (${percent(share)}), порог ${percent(maxUnknown)}: карточки пришли не все или файл от другого кабинета`,
        );
      }
    }
    // 6. Карточек резко меньше
    if (lastApplied?.sizesCount > 0) {
      const share = counts.sizes / lastApplied.sizesCount;
      if (share < limits.minRowsShare) {
        wbSuspect = true;
        reasons.push(
          `WB вернул карточки для ${counts.sizes} размеров, а в прошлый раз было ${lastApplied.sizesCount} (${percent(share)}), порог ${percent(limits.minRowsShare)}: список карточек мог прийти не весь`,
        );
      }
    }
  }

  // 7. Размеров с остатком на WB резко меньше, чем должно было остаться
  if (lastApplied?.withStock >= limits.zeroedMinCount || (lastApplied?.withStock > 0 && stats.withStock === 0)) {
    const share = stats.withStock / lastApplied.withStock;
    if (share < limits.minRowsShare) {
      wbSuspect = true;
      reasons.push(
        `WB вернул остаток больше нуля для ${stats.withStock} размеров, а после прошлого прохода их было ${lastApplied.withStock} (${percent(share)}), порог ${percent(limits.minRowsShare)}: ответ WB мог прийти не весь`,
      );
    }
  }

  const triggered = reasons.length > 0;
  const confirmed = triggered && typeof confirmCode === 'string' && confirmCode.trim().toLowerCase() === code;
  return { triggered, blocked: triggered && !confirmed, confirmed, reasons, code, wbSuspect };
}
