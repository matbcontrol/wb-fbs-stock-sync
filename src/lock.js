// Замок от второго экземпляра. Два сервиса на одну папку обмена и одно состояние мешают друг другу:
// у каждого свой ограничитель скорости (WB отвечает 429 обоим), а задержавшийся экземпляр может
// записать остатки из более старого файла поверх свежих.
//
// Замок — файл service.lock в папке состояния с номером процесса. Он создаётся атомарно (флаг wx).
// Если файл остался от убитого процесса, следующий запуск видит, что такого процесса нет, и забирает замок.
import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';

/** Жив ли процесс с таким номером. */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // сигнал 0 ничего не посылает, только проверяет
    return true;
  } catch (err) {
    return err?.code === 'EPERM'; // процесс есть, но чужой
  }
}

/**
 * @param {string} dir   папка состояния
 * @param {string} mode  для сообщения: каким режимом занят замок
 * @returns {{ok: true, file: string, release: () => void} | {ok: false, file: string, pid: number, startedAt: string|null}}
 */
export function acquireLock(dir, mode) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'service.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, mode, startedAt: new Date().toISOString() }));
      closeSync(fd);
      let released = false;
      return {
        ok: true,
        file,
        release() {
          if (released) return;
          released = true;
          try {
            // снимаем только свой замок
            if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) rmSync(file, { force: true });
          } catch {
            /* замка уже нет или он не читается: снимать нечего */
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let owner = null;
      try {
        owner = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        /* замок битый или пустой: считаем, что владельца нет */
      }
      if (owner && owner.pid !== process.pid && alive(owner.pid)) {
        return { ok: false, file, pid: owner.pid, startedAt: owner.startedAt ?? null };
      }
      rmSync(file, { force: true }); // владелец мёртв: замок остался от убитого процесса
    }
  }
  throw new Error(`не удалось взять замок ${file}`);
}
