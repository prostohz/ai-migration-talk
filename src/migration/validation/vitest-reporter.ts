import { writeFileSync } from "node:fs";
import type { Reporter } from "vitest/reporters";

// Загружается самим Vitest из рабочего клона. Стек меняется после компиляции.
export default class MigrationReporter implements Reporter {
  onTestRunEnd: NonNullable<Reporter["onTestRunEnd"]> = (
    modules,
    errors,
    reason,
  ) => {
    if (reason === "interrupted" || errors.length) return;
    const results = [];
    for (const file of modules) {
      if (
        file.errors().length ||
        [...file.children.allSuites()].some((suite) => suite.errors().length)
      )
        return;
      for (const test of file.children.allTests()) {
        const result = test.result();
        if (result.state === "pending") return;
        results.push({
          name: [file.project.name, file.relativeModuleId, test.fullName].join(
            " | ",
          ),
          status: result.state,
          errors:
            result.errors?.map((error) =>
              [error.name, error.message].join(": "),
            ) ?? [],
        });
      }
    }
    writeFileSync(".migration-tests.json", JSON.stringify(results));
  };
}
