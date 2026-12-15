import { join } from "node:path";
import { initCase, loadCases } from "../cases.js";

try {
  const root = process.cwd();
  const cases = loadCases(root);
  const requested = process.argv.slice(2);
  const selected = requested.length
    ? requested.map((name) => {
        const config = cases.find((item) => item.directory === name);
        if (!config) throw new Error(`Неизвестный кейс: ${name}`);
        return config;
      })
    : cases;
  for (const config of selected)
    initCase(join(root, "cases", config.directory), config);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
