// Чтение файла выгрузки из папки обмена.
// Берём только устоявшийся файл: складская программа может писать его прямо сейчас.
//   - файла нет                      → 'missing';
//   - файл изменён только что        → ждём, пока пройдёт settleMs с его изменения;
//   - файл изменился, пока мы читали → читаем заново; не устоялся за несколько попыток → 'busy';
//   - файл занят другой программой (EBUSY, EPERM, EACCES) → ждём и пробуем снова; не отдали → 'busy';
//   - время изменения заметно в будущем (сбитые часы) → 'future': свежим такой файл не считаем;
//   - файл старше порога             → 'stale' (что с этим делать, решает проход);
//   - иначе                          → 'ok'.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Насколько время изменения файла может опережать наши часы, чтобы это ещё считалось
// обычным расхождением часов двух компьютеров.
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60_000;

// Складская программа держит файл открытым на запись: Windows отвечает такими кодами.
const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Код файла: первые 8 знаков SHA-256 от содержимого. Им подтверждают проход, остановленный предохранителем. */
export function fileCode(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 8);
}

/**
 * @param {object} opts
 * @param {string} opts.file
 * @param {number} opts.staleAfterMs   файл старше этого считается устаревшим
 * @param {number} [opts.settleMs]     сколько файл должен пролежать без изменений
 * @param {number} [opts.maxWaits]     сколько раз ждём, пока файл устоится
 * @param {() => number} [opts.now]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @param {{stat: typeof stat, readFile: typeof readFile}} [opts.fs]
 */
export async function readSource({ file, staleAfterMs, settleMs = 2000, maxWaits = 5, now = Date.now, sleep = realSleep, fs = { stat, readFile } }) {
  let reason = 'файл выгрузки сейчас меняется';
  for (let attempt = 0; attempt <= maxWaits; attempt++) {
    let before;
    let buffer;
    let after;
    try {
      before = await fs.stat(file);
      if (!before.isFile()) return { status: 'missing' };

      const sinceChange = now() - before.mtimeMs;
      // Время изменения заметно в будущем — это сбитые часы. Такой файл нельзя считать свежим:
      // он оставался бы «свежим», пока часы не догонят его время, даже если выгрузка давно встала.
      if (sinceChange < -CLOCK_SKEW_TOLERANCE_MS) {
        return { status: 'future', mtimeMs: before.mtimeMs, aheadMs: -sinceChange };
      }
      if (sinceChange < 0) {
        // Часы расходятся на минуты: по времени изменения покой не оценить, поэтому смотрим,
        // не меняется ли файл за settleMs.
        await sleep(Math.max(1, settleMs));
        const again = await fs.stat(file);
        if (again.size !== before.size || again.mtimeMs !== before.mtimeMs) {
          reason = 'файл выгрузки сейчас меняется';
          continue;
        }
      } else if (sinceChange < settleMs) {
        reason = 'файл выгрузки сейчас меняется';
        await sleep(Math.max(1, settleMs - sinceChange));
        continue;
      }

      buffer = await fs.readFile(file);
      after = await fs.stat(file);
    } catch (err) {
      if (err?.code === 'ENOENT') return { status: 'missing' };
      if (!LOCKED.has(err?.code)) throw err;
      // Файл занят: это не поломка, а «ещё пишут». Ждём и пробуем снова.
      reason = `файл выгрузки занят другой программой (${err.code})`;
      await sleep(Math.max(1, settleMs));
      continue;
    }
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || buffer.length !== before.size) {
      reason = 'файл выгрузки сейчас меняется';
      await sleep(Math.max(1, settleMs));
      continue;
    }

    const ageMs = Math.max(0, now() - before.mtimeMs);
    return {
      status: ageMs > staleAfterMs ? 'stale' : 'ok',
      buffer,
      size: before.size,
      mtimeMs: before.mtimeMs,
      ageMs,
      code: fileCode(buffer),
    };
  }
  return { status: 'busy', reason };
}
