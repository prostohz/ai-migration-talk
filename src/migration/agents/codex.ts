import {
  existsSync,
  symlinkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { CaseConfig } from "../../cases.js";
import type {
  ContractReviewRequest,
  DesignRequest,
} from "../contracts/agreement.js";
import { designSchema } from "../contracts/validation.js";
import { diagnosisSchema } from "../contracts/revision.js";
import { writeContext } from "../context/context.js";
import {
  AgentUnavailable,
  type Attempt,
  type Sources,
} from "../orchestrator.js";
import { parseReview, reviewSchema, recheckSchema } from "./review.js";
import { command, CommandError } from "../process.js";
import { writeConfig, tsPath } from "../validation/types.js";
import {
  contractReviewPrompt,
  designPrompt,
  diagnosisPrompt,
  migrationPrompt,
  reviewPrompt,
} from "./prompts.js";
import { readSources, writeSources } from "../workspace.js";

type Job = { prompt: string } & (
  | { role: "designer"; attempt: DesignRequest }
  | { role: "contract-reviewer"; attempt: ContractReviewRequest }
  | {
      role: "worker" | "reviewer" | "diagnosis";
      attempt: Attempt;
      files: Sources;
    }
);

export function migrationModel() {
  return process.env.MIGRATION_MODEL?.trim() || "gpt-6.2-sol";
}

function codexArgs(job: Job, run: string, effort: string, output: string) {
  const { role } = job;
  const schema =
    role === "diagnosis"
      ? "diagnosis"
      : role === "designer"
        ? "design"
        : (role === "reviewer" && job.attempt.reviewed) ||
            (role === "contract-reviewer" &&
              job.attempt.previous?.findings.length)
          ? "recheck"
          : "review";
  return [
    "codex",
    "exec",
    "--model",
    migrationModel(),
    "--config",
    `model_reasoning_effort="${effort}"`,
    "--disable",
    "memories",
    "--ephemeral",
    "--sandbox",
    role === "worker" ? "workspace-write" : "read-only",
    ...(role !== "worker"
      ? ["--output-schema", join(run, schema + "-schema.json")]
      : []),
    "-o",
    output,
    "-",
  ];
}

export function codexAgents(
  config: CaseConfig,
  run: string,
  dependencies: string,
) {
  const effort = z
    .enum(["low", "medium", "high"])
    .default("high")
    .parse(process.env.MIGRATION_EFFORT);
  for (const [name, model] of Object.entries({
    design: designSchema,
    diagnosis: diagnosisSchema,
    review: reviewSchema,
    recheck: recheckSchema,
  })) {
    const schema = z.toJSONSchema(model);
    delete schema.$schema;
    writeFileSync(join(run, name + "-schema.json"), JSON.stringify(schema));
  }
  async function invoke<T>(
    job: Job,
    result: (work: string, output: string) => T,
  ) {
    const { attempt, role } = job;
    const dir = join(run, attempt.batch.id, String(attempt.number), role);
    for (let retry = 0; ; retry++) {
      try {
        return await runAgent(job, dir, result);
      } catch (error) {
        if (
          !(error instanceof AgentUnavailable) ||
          !(error.cause instanceof CommandError) ||
          !/^ERROR: (?:workspace routing discovery timed out|stream disconnected before completion|error sending request for url)\b/im.test(
            error.cause.message,
          ) ||
          retry >= 2
        )
          throw error;
        // У исполнителя мог остаться недописанный файл. Запускаем ту же
        // попытку в чистой копии с последним полным черновиком.
        renameSync(dir, dir + ".interrupted-" + (retry + 1));
        console.warn(
          `${attempt.batch.id} · ${role} · повтор после сбоя соединения ${retry + 1}/2`,
        );
        await delay(1000 * 2 ** retry);
      }
    }
  }
  async function runAgent<T>(
    job: Job,
    dir: string,
    result: (work: string, output: string) => T,
  ) {
    const { attempt, prompt } = job;
    const reviewed = job.role === "reviewer" ? job.attempt.reviewed : undefined;
    mkdirSync(dir, { recursive: true });
    const work = join(dir, "checkout");
    const log = join(dir, "codex.log");
    try {
      writeContext(work, attempt.context);
      if ("files" in job) writeSources(work, job.files);
      await command(["git", "init", "--quiet"], work, log);
      if (existsSync(dependencies))
        symlinkSync(dependencies, join(work, "node_modules"), "dir");
      if ("files" in job)
        writeConfig(work, attempt.batch.files, undefined, config.declarations);
      if (reviewed) {
        writeSources(join(dir, "reviewed"), reviewed);
      }

      writeFileSync(join(dir, "prompt.txt"), prompt);
      const output = join(dir, "response.txt");
      await command(
        codexArgs(job, run, effort, output),
        work,
        log,
        prompt,
      ).catch((error: unknown) => {
        throw new AgentUnavailable(
          `Ошибка запуска Codex для ${attempt.batch.id}. ${String(error)}`,
          { cause: error },
        );
      });
      return result(work, output);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  return {
    async diagnose(attempt: Attempt, contracts: string[]) {
      return invoke(
        {
          role: "diagnosis",
          attempt,
          files: attempt.previous,
          prompt: diagnosisPrompt(config, attempt, contracts),
        },
        (_work, output) =>
          diagnosisSchema.parse(JSON.parse(readFileSync(output, "utf8"))),
      );
    },
    async design(request: DesignRequest) {
      return invoke(
        {
          role: "designer",
          attempt: request,
          prompt: designPrompt(config, request),
        },
        (_work, output) =>
          designSchema.parse(JSON.parse(readFileSync(output, "utf8"))),
      );
    },
    async reviewContract(request: ContractReviewRequest) {
      const { previous, design, batch } = request;
      const context = new Map(request.context);
      context.set("contract.json", JSON.stringify(design, null, 2));
      if (previous)
        context.set(
          "previous-contract.json",
          JSON.stringify(previous.design, null, 2),
        );
      return invoke(
        {
          role: "contract-reviewer",
          attempt: { ...request, context },
          prompt: contractReviewPrompt(config, request),
        },
        (_work, output) =>
          parseReview(
            JSON.parse(readFileSync(output, "utf8")),
            batch.files,
            previous?.findings.length
              ? JSON.stringify(previous.findings)
              : undefined,
          ),
      );
    },
    async migrate(attempt: Attempt) {
      return invoke(
        {
          role: "worker",
          attempt,
          files: attempt.previous,
          prompt: migrationPrompt(config, attempt),
        },
        (work) => {
          const proposal = readSources(work, attempt.batch.files);
          writeSources(join(work, "..", "proposal"), proposal);
          return proposal;
        },
      );
    },

    async review(attempt: Attempt, proposal: Sources) {
      return invoke(
        {
          role: "reviewer",
          attempt,
          files: proposal,
          prompt: reviewPrompt(config, attempt, run),
        },
        (_work, output) =>
          parseReview(
            JSON.parse(readFileSync(output, "utf8")),
            attempt.batch.files.map(tsPath),
            attempt.reviewed ? attempt.reviewFeedback : undefined,
          ),
      );
    },
  };
}
