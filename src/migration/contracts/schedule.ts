import { batchComponents, type MigrationBatch } from "../../planner/index.js";

type Work = (batch: MigrationBatch, members: MigrationBatch[]) => Promise<void>;
interface Stages {
  design: Work;
  check(members: MigrationBatch[]): boolean;
  review: Work;
  publish(members: MigrationBatch[]): boolean;
}

// Внутри цикла партии стартуют вместе. Потребителям открываем весь цикл
// сразу, чтобы состав их контекста не зависел от скорости отдельных агентов.
export async function designInOrder(
  batches: MigrationBatch[],
  jobs: number,
  stages: Stages,
) {
  const groups = batchComponents(batches);
  const waiting = groups.map((group) => group.dependencies.size);
  const remaining: number[] = [];
  type Task = {
    batch: MigrationBatch;
    group: number;
    phase: "design" | "review";
  };
  const ready: Task[] = [];
  function enqueue(group: number, phase: Task["phase"]) {
    remaining[group] = groups[group].batches.length;
    for (const batch of groups[group].batches)
      ready.push({ batch, group, phase });
  }
  for (const [group, count] of waiting.entries()) {
    if (!count) enqueue(group, "design");
  }

  const running = new Map<MigrationBatch, Promise<Task>>();
  let cursor = 0;
  try {
    while (cursor < ready.length || running.size) {
      while (cursor < ready.length && running.size < jobs) {
        const task = ready[cursor++];
        running.set(
          task.batch,
          stages[task.phase](task.batch, groups[task.group].batches).then(
            () => task,
          ),
        );
      }
      const { batch, group, phase } = await Promise.race(running.values());
      running.delete(batch);
      if (--remaining[group]) continue;
      const members = groups[group].batches;
      // Обе стадии делят лимит jobs. До одобрения всего цикла потребители ждут.
      if (phase === "design") {
        if (stages.check(members)) enqueue(group, "review");
        continue;
      }
      if (!stages.publish(members)) continue;
      for (const importer of groups[group].importers) {
        if (--waiting[importer] === 0) enqueue(importer, "design");
      }
    }
  } finally {
    // При сбое даём уже запущенным агентам сохранить контрольные точки.
    await Promise.allSettled(running.values());
  }
}
