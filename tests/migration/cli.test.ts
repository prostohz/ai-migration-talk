import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("runs a complete configured case through the public CLI", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const project = mkdtempSync(join(tmpdir(), "case-cli-"));
  const source = join(project, "upstream");
  const caseDir = join(project, "cases", "custom");
  function put(path: string, text: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  try {
    for (const path of [
      "src/migration",
      "src/planner",
      "src/scripts",
      "src/cases.ts",
      "tsconfig.json",
      "tsconfig.migrate.json",
      "package.json",
    ]) {
      cpSync(join(root, path), join(project, path), { recursive: true });
    }
    symlinkSync(
      join(root, "node_modules"),
      join(project, "node_modules"),
      "dir",
    );
    put(
      join(source, "package.json"),
      '{"name":"example","version":"1.0.0","type":"module"}',
    );
    put(join(source, ".gitignore"), ".prepared/\n");
    const entry =
      "#!/usr/bin/env node\nimport twice from '../core/twice.cjs';\nconsole.log(twice(4));\n";
    put(join(source, "bin/run.mjs"), entry);
    chmodSync(join(source, "bin/run.mjs"), 0o755);
    put(join(source, "core/twice.cjs"), "module.exports = n => n * 2;\n");
    put(
      join(source, "core/ignored.cjs"),
      "throw Error('outside migration scope');\n",
    );
    put(
      join(source, "build.cjs"),
      "require('node:fs').unlinkSync('.prepared/ready'); require('node:fs').writeFileSync('result',require('node:child_process').execFileSync('./bin/run.mjs'));",
    );
    put(
      join(source, "test.cjs"),
      "require('node:assert/strict').equal(require('node:fs').readFileSync('result','utf8'), '8\\n');",
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
    const config = {
      id: "demo",
      name: "Example",
      repository: source,
      commit: git("rev-parse", "HEAD"),
      sourceDir: "inputs/checkout",
      targetDir: "outputs/migrated",
      include: ["core/**/*.cjs", "bin/**/*.mjs"],
      exclude: ["core/ignored.cjs"],
      maxLines: 3,
      setup: [
        [
          "node",
          "-e",
          "require('node:fs').mkdirSync('.prepared',{recursive:true});require('node:fs').writeFileSync('.prepared/ready','')",
        ],
      ],
      build: ["node", "build.cjs"],
      test: ["node", "test.cjs"],
    };
    put(join(caseDir, "case.json"), JSON.stringify(config));
    put(join(caseDir, config.sourceDir, ".gitkeep"), "");
    const answers = {
      "bin/run.mts": entry,
      "core/twice.cts": "const twice = (n: number) => n * 2; export = twice;\n",
    };
    const codex = join(project, "tools", "codex");
    put(
      codex,
      `#!/usr/bin/env node
import fs from "node:fs";
import assert from "node:assert/strict";
assert.equal(process.argv[process.argv.indexOf("--model") + 1], "gpt-6.2-sol");
assert.equal(process.argv[process.argv.indexOf("--config") + 1], 'model_reasoning_effort="high"');
const prompt = fs.readFileSync(0,"utf8");
const output = process.argv[process.argv.indexOf("-o")+1];
if (!process.argv.includes("read-only") && fs.existsSync("core/twice.cjs")) {
  if (fs.existsSync("../../worker.interrupted-1")) {
    assert.ok(!fs.existsSync("core/twice.cts"));
  } else if (!fs.existsSync("core/twice.cts")) {
    fs.writeFileSync("core/twice.cts","incomplete");
    console.error("ERROR: workspace routing discovery timed out");
    process.exit(1);
  }
}
if (process.argv.includes("read-only")) {
  const schema = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--output-schema")+1],"utf8"));
  let result = {decision:"approve",findings:[],notes:[]};
  if (schema.properties.declarations) {
    result = fs.existsSync("core/twice.cjs")
      ? {declarations:[{file:"core/twice.cjs",text:"declare function twice(n:number):"+(prompt.includes("return a number")?"number":"string")+"; export = twice;"}],requirements:[]}
      : {declarations:[{file:"bin/run.mjs",text:"export {};"}],requirements:[{importer:"bin/run.mjs",dependency:"core/twice.cjs",code:"const n: number = dependency(4);"}]};
  } else if (prompt.includes("независимое ревью контракта")) {
    const contract = fs.readFileSync("contract.json", "utf8");
    if (schema.properties.resolutions) {
      assert.ok(prompt.includes("return a number"));
      assert.ok(prompt.includes("Проверь только изменения"));
      assert.ok(fs.readFileSync("previous-contract.json","utf8").includes("):string"));
      assert.ok(contract.includes("):number"));
      result = {decision:"approve",resolutions:[{index:1,status:"resolved",evidence:"matches JS multiplication"}],regressions:[],notes:[]};
    } else if (contract.includes("):string")) {
      result = {decision:"request_changes",findings:[{file:"core/twice.cjs",line:1,example:"twice(4) returns 8",acceptance:"return a number"}],notes:[]};
    }
  } else if (schema.properties.resolutions) {
    assert.ok(fs.existsSync("../reviewed/core/twice.cts"));
    assert.ok(prompt.includes("n should be a number"));
    result = {decision:"approve",resolutions:[{index:1,status:"resolved",evidence:"parameter is a number"}],regressions:[],notes:[]};
  } else if (prompt.includes(" → core/twice.cts")) {
    result = {decision:"request_changes",findings:[{file:"core/twice.cts",line:1,example:"twice(4)",acceptance:"n should be a number"}],notes:[]};
  }
  fs.writeFileSync(output,JSON.stringify(result));
} else {
  for (const [file,text] of Object.entries(${JSON.stringify(answers)})) {
    if (prompt.includes(" → "+file+"\\n")) fs.writeFileSync(file,text);
  }
  fs.writeFileSync(output,"ok");
}
`,
    );
    chmodSync(codex, 0o755);
    // Проверяем npm-скрипт один раз, затем повторно используем собранный CLI.
    execFileSync("npm", ["run", "migrate", "--", "--help"], { cwd: project });
    const cli = (...args: string[]) =>
      execFileSync(
        process.execPath,
        ["dist/pipeline/migration/cli.js", ...args],
        {
          cwd: project,
          encoding: "utf8",
          env: {
            ...process.env,
            MIGRATION_EFFORT: "high",
            MIGRATION_MODEL: "",
            PATH: dirname(codex) + ":" + process.env.PATH,
          },
        },
      );
    expect(() => cli("all")).toThrow(/Кейсы: demo/);
    expect(() => cli("demo", "--plan")).toThrow(/Unknown option.*--plan/);
    expect(existsSync(join(project, ".work", "migrations"))).toBe(false);
    expect(existsSync(join(caseDir, config.targetDir))).toBe(false);
    const paused = cli("demo", "--limit", "1", "--max-lines", "2");
    expect(paused).toContain("batch-1 · contract_changes_required");
    expect(paused).toContain("batch-1 · contract_approved");
    expect(paused).toContain("batch-1 · 2 · accepted");
    expect(paused).toContain("Принято партий: 1");
    expect(existsSync(join(caseDir, config.targetDir))).toBe(false);
    const id = paused.match(/--resume (run-\w+)/)![1];
    expect(
      readFileSync(
        join(
          project,
          ".work/migrations/demo",
          id,
          "batch-1/1/worker.interrupted-1/codex.log",
        ),
        "utf8",
      ),
    ).toContain("workspace routing discovery timed out");
    expect(
      readFileSync(
        join(project, ".work/migrations/demo", id, "accepted/core/twice.cts"),
        "utf8",
      ),
    ).toBe(answers["core/twice.cts"]);
    const mixed = cli("demo", "--resume", id, "--verify");
    expect(mixed).toContain("Проверена смешанная сборка");
    expect(mixed).toContain("проверено файлов: 1. Партий: 1");
    expect(existsSync(join(caseDir, config.targetDir))).toBe(false);
    const resumed = cli("demo", "--resume", id);
    expect(resumed).not.toContain("contract_review");
    expect(resumed).not.toContain("batch-1 · 1 · migrate");
    expect(resumed).toContain("проверено файлов: 2. Партий: 2");
    expect(
      readFileSync(join(caseDir, config.sourceDir, ".gitkeep"), "utf8"),
    ).toBe("");
    for (const [file, text] of Object.entries(answers))
      expect(readFileSync(join(caseDir, config.targetDir, file), "utf8")).toBe(
        text,
      );
    expect(readdirSync(join(caseDir, config.targetDir, "core"))).toEqual([
      "twice.cts",
    ]);
    expect(
      readFileSync(join(caseDir, config.sourceDir, "bin/run.mjs"), "utf8"),
    ).toBe(entry);
    const marker = join(caseDir, config.targetDir, "local.txt");
    put(marker, "existing result");
    const repeat = cli(
      "demo",
      "--no-publish",
      "--limit",
      "1",
      "--max-lines",
      "2",
    );
    const isolated = cli(
      "demo",
      "--resume",
      repeat.match(/--resume (run-\w+)/)![1],
    );
    const path = isolated.match(/Результат без публикации: (.+)/)![1];
    for (const [file, text] of Object.entries(answers))
      expect(readFileSync(join(path, file), "utf8")).toBe(text);
    const previous = isolated.match(/migrations\/demo\/(run-\w+)/)![1];
    const redo = [
      "demo",
      "--resume",
      previous,
      "--redo",
      "batch-1",
      "--redesign",
    ];
    expect(() => cli(...redo)).toThrow(/--feedback/);
    const reopened = cli(...redo, "--feedback", "return a number for twice(4)");
    expect(reopened).toContain("batch-1 · contract_reopened");
    expect(reopened).toContain("batch-1 · contract_approved");
    expect(reopened).not.toContain("batch-2 · design");
    expect(reopened.indexOf("Контракты согласованы")).toBeLessThan(
      reopened.indexOf("· migrate"),
    );
    expect(reopened).toContain("batch-2 · 1 · accepted");
    expect(reopened).toContain("Результат без публикации");
    expect(readFileSync(marker, "utf8")).toBe("existing result");
    rmSync(codex);
    const finalId = resumed.match(/migrations\/demo\/(run-\w+)/)![1];
    const report = cli("demo", "--report", finalId);
    expect(report).toContain("Попыток проектирования контрактов — 3");
    expect(report).toContain(
      "Ревью контрактов — 3, возвратов на исправление — 1",
    );
    expect(report).toContain("Принято партий 2/2, файлов 2/2");
    expect(report).toContain("Запусков — 2, попыток переноса — 3, ревью — 3");
    expect(report).toContain(id);
    expect(() => cli("demo", "--report", "../demo")).toThrow("Нужно имя");
    const verified = cli("custom", "--verify");
    expect(verified).toContain("проверено файлов: 2. Партий: 2");
    const verifyId = verified.match(/migrations\/demo\/(run-\w+)/)![1];
    const verification = cli("demo", "--report", verifyId);
    expect(verification).toContain("Проверено партий 2/2, файлов 2/2");
    expect(verification).toContain("попыток переноса — 0, ревью — 0");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}, 60_000);
