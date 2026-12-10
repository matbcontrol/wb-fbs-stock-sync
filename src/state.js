// Состояние сервиса между запусками: прошлый применённый файл, ожидание подтверждения, итог последнего прохода.
// Остатки здесь не хранятся: что слать, каждый проход решает заново по файлу и по WB.
// Запись атомарная: сначала во временный файл, потом переименование.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const EMPTY = () => ({ lastApplied: null, pending: null, confirmed: null, lastPass: null });

/** @param {string|null} dir  папка состояния; null — только в памяти (для тестов) */
export function createState(dir) {
  const file = dir ? path.join(dir, 'state.json') : null;
  let memory = EMPTY();

  function load() {
    if (!file) return memory;
    if (!existsSync(file)) return EMPTY();
    try {
      return { ...EMPTY(), ...JSON.parse(readFileSync(file, 'utf8')) };
    } catch {
      return EMPTY(); // файл состояния повреждён: начинаем с чистого, это безопасно (сработает правило первого запуска)
    }
  }

  function save(value) {
    if (!file) {
      memory = value;
      return;
    }
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, file);
  }

  /** Читает, меняет и записывает. Возвращает новое состояние. */
  function update(change) {
    const value = load();
    change(value);
    save(value);
    return value;
  }

  return { file, load, save, update };
}
