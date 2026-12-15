import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { lock } from "proper-lockfile";

// Разные CLI одного кейса разделяют CPU и браузеры. Блокируем только полную
// сборку и тесты, исполнители и ревьюеры продолжают работать параллельно.
export async function withTestLock(
  runsDir: string,
  check: () => Promise<void>,
) {
  const release = await lock(runsDir, {
    stale: 120_000,
    retries: { retries: 1800, factor: 1, minTimeout: 1000 },
  });
  try {
    await check();
  } finally {
    await release();
  }
}

export class CommandError extends Error {
  constructor(
    readonly code: number | null,
    message: string,
  ) {
    super(message);
  }
}

// Команды больших кейсов могут печатать сотни тысяч строк.
export async function command(
  args: readonly string[],
  cwd: string,
  log: string,
  input?: string,
): Promise<void> {
  const fd = openSync(log, "a+");
  const start = fstatSync(fd).size;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(args[0], args.slice(1), {
        cwd,
        stdio: [input === undefined ? "ignore" : "pipe", fd, fd],
      });
      let spawnError: Error | undefined;
      child.on("error", (error) => {
        spawnError = error;
      });
      child.on("close", (code, signal) => {
        if (spawnError) return reject(spawnError);
        if (code === 0) return resolve();
        const end = fstatSync(fd).size;
        const tail = Buffer.alloc(Math.min(end - start, 6000));
        readSync(fd, tail, 0, tail.length, end - tail.length);
        reject(
          new CommandError(
            code,
            `${args[0]} (${code ?? signal}). Журнал: ${log}\n${tail.toString()}`,
          ),
        );
      });
      if (input !== undefined) {
        child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE") spawnError = error;
        });
        child.stdin?.end(input);
      }
    });
  } finally {
    closeSync(fd);
  }
}

export function serialized() {
  let last = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = last.then(task);
    last = next.then(
      () => {},
      () => {},
    );
    return next;
  };
}

// При ошибке не выдаём новую работу, но даём активным задачам сохранить результат.
export async function parallel<T>(
  items: readonly T[],
  jobs: number,
  task: (item: T) => Promise<void>,
) {
  let cursor = 0;
  let stopped = false;
  async function worker() {
    while (!stopped && cursor < items.length) {
      try {
        await task(items[cursor++]);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }
  const workers = Array.from({ length: Math.min(jobs, items.length) }, worker);
  const results = await Promise.allSettled(workers);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}
