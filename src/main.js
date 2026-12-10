#!/usr/bin/env node
// Запуск сервиса.
//   node src/main.js                 постоянная работа: проход раз в POLL_INTERVAL_SEC
//   node src/main.js --once          один проход и выход (код 0 — всё применено, 1 — ошибки, 2 — ждёт подтверждения)
//   node src/main.js --dry-run       сухой прогон: читает файл и WB, показывает, что отправил бы, ничего не пишет
//   node src/main.js --once --confirm=КОД   один проход с подтверждением предохранителя
//   node src/main.js --confirm=КОД   постоянная работа; подтверждение записывается и действует на файл с этим кодом
//   node src/main.js confirm КОД     записать подтверждение для уже работающего сервиса
import { ConfigError, describeConfig, loadConfig } from './config.js';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { acquireLock } from './lock.js';
import { createLogger, maskSecrets } from './logger.js';
import { createScheduler } from './scheduler.js';
import { createStatusServer } from './server.js';
import { createState } from './state.js';
import { buildStatusModel } from './status.js';
import { createMarking } from './marking.js';
import { createOrdersReader } from './orders.js';
import { exitCode, formatMarking, formatSummary } from './summary.js';
import { createSync } from './sync.js';
import { localDateTime, localTime } from './time.js';
import { createWbClient } from './wbClient.js';

const USAGE = `Сервис остатков для Wildberries (FBS)

  node src/main.js                 постоянная работа: проход раз в POLL_INTERVAL_SEC
  node src/main.js --once          один проход и выход
  node src/main.js --dry-run       сухой прогон: показывает, что отправил бы, ничего не пишет
  node src/main.js --once --confirm=КОД   один проход с подтверждением предохранителя
  node src/main.js --confirm=КОД   постоянная работа; подтверждение записывается и действует на файл с этим кодом
  node src/main.js confirm КОД     записать подтверждение для уже работающего сервиса

Коды выхода для --once и --dry-run: 0 — всё в порядке, 1 — ошибки, 2 — проход ждёт подтверждения.
Настройки: переменные окружения или файл .env, образец — .env.example.`;

function parseArgs(argv) {
  const args = { mode: 'run', confirmCode: null, help: false, unknown: [] };
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') args.mode = 'once';
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a.startsWith('--confirm=')) args.confirmCode = a.slice('--confirm='.length);
    else if (a === 'confirm') {
      args.mode = 'confirm';
      args.confirmCode = argv[++i] ?? null;
    } else args.unknown.push(a);
  }
  // «Ничего не писать» сильнее любого другого флага, в каком бы порядке их ни дали:
  // «--dry-run --once» не должен превращаться в настоящий проход.
  if (dryRun) args.mode = 'dry-run';
  return args;
}

let secret = ''; // токен из настроек: вычищаем его из текста непредвиденной ошибки

/** Можно ли писать в папку: создаём её и пробный файл. Возвращает код ошибки или null. */
function writableDirProblem(dir) {
  const probe = path.join(dir, `.write-test-${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return null;
  } catch (err) {
    return err?.code ?? err?.message ?? 'ошибка';
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.unknown.length > 0) {
    console.error(`Не понял: ${args.unknown.join(' ')}\n\n${USAGE}`);
    return 1;
  }
  // Код подтверждения — это код файла из сводки: 8 знаков 0-9, a-f. Опечатку лучше поймать сразу.
  const confirmGiven = args.confirmCode !== null || args.mode === 'confirm';
  if (confirmGiven) {
    const code = (args.confirmCode ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(code)) {
      console.error(`Код подтверждения «${args.confirmCode ?? ''}» не похож на код файла: нужно 8 знаков из сводки прохода, например --confirm=3fa91c07`);
      return 1;
    }
    args.confirmCode = code;
  }

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(err.message);
    return 1;
  }

  secret = config.token;

  // Папки логов и состояния проверяем до первого запроса в WB: иначе сервис успевал записать остатки,
  // а потом падал на записи состояния, и код подтверждения предохранителя некуда было сохранить.
  const needState = args.mode !== 'dry-run'; // сухой прогон состояние не пишет
  // Склады: у первого состояние в самой папке состояния (как раньше), у остальных в подпапке с id склада.
  const stateDirOf = (w, i) => (i === 0 ? config.stateDir : path.join(config.stateDir, String(w.id)));
  for (const [dir, what, needed] of [
    [config.logDir, 'логов', true],
    ...config.warehouses.map((w, i) => [stateDirOf(w, i), 'состояния', needState]),
  ]) {
    const problem = needed ? writableDirProblem(dir) : null;
    if (problem) {
      console.error(`Папка ${what} «${dir}» недоступна для записи (${problem}). Сервис не запущен, в WB запросов не было.`);
      return 1;
    }
  }

  // Один экземпляр на папку состояния. Сухому прогону и команде confirm замок не нужен: они в WB не пишут.
  let lock = null;
  if (args.mode === 'run' || args.mode === 'once') {
    lock = acquireLock(config.stateDir, args.mode);
    if (!lock.ok) {
      console.error(
        `Сервис уже работает с этой папкой состояния (процесс ${lock.pid}, запущен ${localDateTime(lock.startedAt)}). Второй экземпляр не запущен, в WB запросов не было.\n` +
          `Если такого процесса на самом деле нет, удалите файл ${lock.file} и запустите снова.`,
      );
      return 1;
    }
    process.once('exit', lock.release); // снимаем замок при любом штатном завершении
  }

  const logOptions = { dir: config.logDir, secrets: [config.token], maxFileBytes: config.logMaxFileBytes, maxFiles: config.logMaxFiles };
  const logger = createLogger(logOptions);
  const changeLog = createLogger({ ...logOptions, fileName: 'changes.log' });
  const state = createState(config.stateDir);

  // На каждый склад свой проход по его строкам файла, своё состояние и свой предохранитель.
  const many = config.warehouses.length > 1;
  const units = config.warehouses.map((w, i) => {
    const unitConfig = i === 0 ? config : Object.freeze({ ...config, warehouseId: w.id, csvWarehouseName: w.name, stateDir: stateDirOf(w, i) });
    return { name: w.name, id: w.id, label: many ? `[${w.name ?? w.id}] ` : '', config: unitConfig, state: i === 0 ? state : createState(unitConfig.stateDir), sync: null, result: null };
  });
  // Подтверждение относится к тем складам, которые ждут именно этот код. Никто не ждёт — к основному, как раньше.
  const confirmTargets = (code) => {
    const waiting = units.filter((u) => u.state.load().pending?.code === code);
    return waiting.length > 0 ? waiting : [units[0]];
  };
  const saveConfirmation = (code = args.confirmCode) => {
    const targets = confirmTargets(code);
    for (const u of targets) u.state.update((s) => void (s.confirmed = { code, at: new Date().toISOString() }));
    return targets;
  };

  if (args.mode === 'confirm') {
    const targets = saveConfirmation();
    console.log(`Подтверждение ${args.confirmCode} записано${many ? ` (${targets.map((u) => u.name ?? u.id).join(', ')})` : ''}. Сервис применит файл с этим кодом на следующем проходе.`);
    return 0;
  }

  logger.info('service.start', { mode: args.mode, config: describeConfig(config) });
  const client = createWbClient({
    token: config.token,
    contentUrl: config.contentUrl,
    marketplaceUrl: config.marketplaceUrl,
    timeoutMs: config.requestTimeoutMs,
    retry: { attempts: config.retryAttempts, baseMs: config.retryBaseMs, maxMs: config.retryMaxMs },
    maxPauseMs: config.maxPauseMs,
    intervals: { marketplaceMs: config.marketplaceIntervalMs, contentMs: config.contentIntervalMs },
    batchSize: config.batchSize,
    logger,
  });
  // Клиент WB общий: один ограничитель скорости на все склады и на маркировку.
  // Сборочные задания после выгрузки читаем один раз за тик на все склады.
  const ordersReader = createOrdersReader({ client, cache: true });
  for (const u of units) u.sync = createSync({ config: u.config, client, logger, changeLog, state: u.state, orders: ordersReader });
  // Маркированные задания ведём на основном складе, один раз за тик.
  const marking = createMarking({ config, client, state, logger });

  if (args.mode === 'once' || args.mode === 'dry-run') {
    const passMode = args.mode === 'dry-run' ? 'dry-run' : 'apply';
    // Код подтверждения получают склады, которые его ждут; если не ждёт никто, то все (первый запуск с кодом).
    const waiting = args.confirmCode ? units.filter((u) => u.state.load().pending?.code === args.confirmCode) : [];
    const confirmFor = new Set(args.confirmCode ? (waiting.length > 0 ? waiting : units) : []);
    let code = 0;
    for (const u of units) {
      if (many) console.log(`=== Склад «${u.name}» (${u.id}) ===`);
      const result = await u.sync.runPass({ mode: passMode, confirmCode: confirmFor.has(u) ? args.confirmCode : null });
      console.log(formatSummary(result, { changesLimit: args.mode === 'dry-run' ? 20 : 0 }));
      code = Math.max(code, exitCode(result));
    }
    // Маркированные задания идут отдельным шагом: сбой остатков им не мешает, и наоборот.
    const marked = await marking.run({ mode: passMode });
    console.log(formatMarking(marked));
    console.log(`Лог запросов: ${logger.file}; журнал изменений: ${changeLog.file}`);
    return Math.max(code, marked.error || marked.counts.errors > 0 ? 1 : 0);
  }

  // Постоянная работа. Подтверждение из командной строки записываем так же, как команда confirm:
  // оно действует на файл с этим кодом и снимается, когда файл применён.
  if (args.confirmCode) {
    saveConfirmation();
    console.log(`Подтверждение ${args.confirmCode} записано: файл с этим кодом будет применён, даже если сработает предохранитель.`);
  }
  console.log(
    `Сервис запущен: файл ${config.stocksFile}, ${many ? `склады ${units.map((u) => `${u.name} ${u.id}`).join(', ')}` : `склад ${config.warehouseId}`}, проход раз в ${config.pollIntervalMs / 1000} с. Остановить: Ctrl+C`,
  );
  const stamp = () => localTime(); // местное время, как на странице

  // То, что сервис помнит в памяти для страницы: итог последнего прохода целиком и последнее падение.
  const holder = { lastResult: null, crash: null, startedAt: new Date().toISOString(), passRunning: false, passesRun: 0, skippedTicks: 0 };

  const scheduler = createScheduler({
    intervalMs: config.pollIntervalMs,
    task: async () => {
      holder.passRunning = true;
      try {
        // Склады по очереди за один тик. Падение прохода одного склада не отменяет остальные и маркировку.
        let failure = null;
        ordersReader.reset();
        for (const u of units) {
          try {
            u.result = await u.sync.runPass({ mode: 'apply' });
            if (u === units[0]) holder.lastResult = u.result;
            console.log(`${stamp()} ${u.label}${u.result.message}`);
          } catch (err) {
            failure ??= err;
            if (many) console.error(`${stamp()} ${u.label}проход упал: ${maskSecrets(String(err?.message ?? err), [config.token])}`);
          }
        }
        holder.marking = await marking.run({ mode: 'apply' });
        console.log(`${stamp()} ${holder.marking.message}`);
        if (failure) throw failure;
      } finally {
        holder.passRunning = false;
        holder.passesRun++;
      }
    },
    onSkip: (skipped) => {
      holder.skippedTicks = skipped;
      logger.warn('pass.skipped', { reason: 'прошлый проход ещё идёт', skipped });
      console.log(`${stamp()} прошлый проход ещё идёт, этот тик пропущен`);
    },
    onError: (err) => {
      // Упавший проход виден не только в консоли: он попадает в лог и на страницу.
      const message = maskSecrets(String(err?.message ?? err), [config.token]);
      holder.crash = { at: new Date().toISOString(), message: `${err?.code && !message.startsWith(err.code) ? `${err.code}: ` : ''}${message}` };
      console.error(`${stamp()} проход упал: ${message}`);
      // Сам обработчик падать не должен: если проход упал как раз из-за того, что лог не пишется,
      // запись о падении тоже не удастся, и раньше это завершало весь сервис.
      try {
        logger.error('pass.crashed', { message: err?.message, code: err?.code, stack: err?.stack });
      } catch (logError) {
        console.error(`${stamp()} и записать это в лог не удалось: ${logError?.code ?? logError?.message}`);
      }
    },
  });

  // Страница состояния. В WB она не ходит: показывает то, что сервис уже знает.
  let page = null;
  if (config.httpPort !== 0) {
    const fileStat = () => {
      try {
        const st = statSync(config.stocksFile);
        return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
      } catch {
        return null;
      }
    };
    page = createStatusServer({
      host: config.httpHost,
      port: config.httpPort,
      secrets: [config.token],
      logger,
      getModel: () =>
        buildStatusModel({
          config,
          holder,
          saved: state.load(),
          fileStat: fileStat(),
          now: Date.now(),
          extra: units.slice(1).map((u) => ({ name: u.name, id: u.id, result: u.result, saved: u.state.load() })),
        }),
      onConfirm: (code) => {
        saveConfirmation(code);
        scheduler.tick(); // не ждём следующего тика: применяем подтверждённый файл сразу, если проход не идёт
      },
    });
    try {
      const { url } = await page.start();
      console.log(`Страница состояния: ${url}`);
    } catch (err) {
      page = null;
      console.error(`Страница состояния не запущена (${err?.code ?? err?.message}): адрес ${config.httpHost}:${config.httpPort} занят или недоступен. Сервис работает без страницы; другой порт задаётся настройкой HTTP_PORT.`);
    }
  }

  scheduler.start();

  // Последний рубеж: что бы ни сломалось вне прохода (обработчик, таймер, страница), сервис,
  // который должен обновлять остатки, не завершается молча, а сообщает и работает дальше.
  const survive = (kind) => (err) => {
    const message = maskSecrets(String(err?.message ?? err), [config.token]);
    holder.crash = { at: new Date().toISOString(), message: `${kind}: ${message}` };
    console.error(`${stamp()} ${kind}: ${message}`);
  };
  process.on('unhandledRejection', survive('непредвиденная ошибка'));
  process.on('uncaughtException', survive('непредвиденная ошибка'));

  return new Promise((resolve) => {
    const stop = async () => {
      console.log('Останавливаюсь: дожидаюсь конца текущего прохода…');
      await scheduler.stop();
      if (page) await page.stop();
      try {
        logger.info('service.stop', {});
      } catch {
        /* лог недоступен: остановке это не мешает */
      }
      lock?.release();
      resolve(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    // Непредвиденная ошибка. Токен из текста на всякий случай вычищаем.
    console.error(`Ошибка: ${maskSecrets(String(err?.stack ?? err), [secret, process.env.WB_TOKEN ?? ''])}`);
    process.exitCode = 1;
  },
);
