import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadDataset } from "../src/benchmark/dataset.js";
import { datasetStats, validateDataset } from "../src/benchmark/dataset-tools.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function runCli(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("pnpm", ["exec", "tsx", "src/cli.ts", ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
  });
  return stdout;
}

describe("dataset:generate CLI", () => {
  it("generates deterministic tagged samples that pass full dataset:validate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jev-dataset-generate-"));
    tempDirs.push(dir);
    const firstOut = join(dir, "seed42-a.jsonl");
    const secondOut = join(dir, "seed42-b.jsonl");

    const firstSummaryText = await runCli([
      "dataset:generate",
      "--seed", "42",
      "--games", "1",
      "--rule", "tenhou",
      "--mode", "4p-red-east",
      "--max-samples", "24",
      "--out", firstOut,
    ]);
    await runCli([
      "dataset:generate",
      "--seed", "42",
      "--games", "1",
      "--rule", "tenhou",
      "--mode", "4p-red-east",
      "--max-samples", "24",
      "--out", secondOut,
    ]);

    const firstSummary = JSON.parse(firstSummaryText) as { samples: number; rule: string; tagCounts: Record<string, number> };
    expect(firstSummary.samples).toBe(24);
    expect(firstSummary.rule).toBe("tenhou");
    expect(Object.keys(firstSummary.tagCounts).length).toBeGreaterThan(0);

    const [firstText, secondText] = await Promise.all([readFile(firstOut, "utf8"), readFile(secondOut, "utf8")]);
    expect(firstText).toBe(secondText);

    const tsValidation = await validateDataset(firstOut);
    expect(tsValidation).toEqual({ samples: 24, references: 0 });

    const cliValidation = JSON.parse(await runCli(["dataset:validate", "--dataset", firstOut])) as {
      valid: boolean;
      samples: number;
      exactReplayLegalSamples: number;
    };
    expect(cliValidation.valid).toBe(true);
    expect(cliValidation.samples).toBe(24);
    expect(cliValidation.exactReplayLegalSamples).toBe(24);

    const samples = await loadDataset(firstOut);
    expect(samples).toHaveLength(24);
    for (const sample of samples) {
      expect(sample.tags).toBeDefined();
      expect(sample.tags!.length).toBe(4);
      expect(sample.tags!.some((tag) => tag.startsWith("stage:"))).toBe(true);
      expect(sample.tags!.some((tag) => tag.startsWith("state:"))).toBe(true);
      expect(sample.tags!.some((tag) => tag.startsWith("seat:"))).toBe(true);
    }

    const stats = await datasetStats(firstOut);
    expect(stats.byTag).toBeDefined();
    expect(Object.keys(stats.byTag!).length).toBeGreaterThan(0);
  }, 30_000);

  it("supports optional --mortal-config to attach referenceAction while preserving tags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jev-dataset-generate-mortal-"));
    tempDirs.push(dir);
    const baseOut = join(dir, "base.jsonl");
    const mortalOut = join(dir, "with-mortal.jsonl");

    await runCli([
      "dataset:generate",
      "--seed", "42",
      "--games", "1",
      "--rule", "tenhou",
      "--mode", "4p-red-single",
      "--min-legal-actions", "1",
      "--out", baseOut,
    ]);

    const summaryText = await runCli([
      "dataset:generate",
      "--seed", "42",
      "--games", "1",
      "--rule", "tenhou",
      "--mode", "4p-red-single",
      "--min-legal-actions", "1",
      "--mortal-config", "tests/fixtures/fake-mortal-all.json",
      "--out", mortalOut,
    ], { FAKE_MORTAL_DATASET: baseOut });

    const summary = JSON.parse(summaryText) as { samples: number; referenceMetadata?: { name: string } };
    expect(summary.samples).toBeGreaterThan(0);
    expect(summary.referenceMetadata?.name).toBe("mortal");

    const cliValidation = JSON.parse(await runCli(["dataset:validate", "--dataset", mortalOut])) as {
      valid: boolean;
      samples: number;
      references: number;
      exactReplayLegalSamples: number;
    };
    expect(cliValidation).toMatchObject({
      valid: true,
      samples: summary.samples,
      references: summary.samples,
      exactReplayLegalSamples: summary.samples,
    });

    const samples = await loadDataset(mortalOut);
    expect(samples).toHaveLength(summary.samples);
    expect(samples.every((sample) => typeof sample.referenceAction === "string" && (sample.tags?.length ?? 0) === 4)).toBe(true);
  }, 30_000);
});
