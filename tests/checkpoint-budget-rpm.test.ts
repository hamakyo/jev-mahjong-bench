import { execFile } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { MahjongAgent } from "../src/agents/agent.js";
import { BudgetTracker } from "../src/benchmark/budget.js";
import {
  CHECKPOINT_RECORDS_FILENAME,
  loadCheckpoint,
} from "../src/benchmark/checkpoint.js";
import {
  createAbortError,
  formatAgentRpm,
  parseAgentRpm,
  resolveAgentRpm,
  RpmRateLimiter,
  type RateLimiterClock,
} from "../src/benchmark/rate-limit.js";
import { runAgent, runBenchmark } from "../src/benchmark/run.js";
import { parsePricingSnapshot, type PricingSnapshot } from "../src/providers/pricing.js";
import type { ProviderCallRecord } from "../src/providers/types.js";
import { webDashboardHtml, webDashboardJs } from "../src/server/dashboard.js";
import { normalizeRunInput } from "../src/server/run-manager.js";
import type { DecisionRecord, DecisionSample } from "../src/types.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const pricingYaml = `
snapshotId: test-pricing-2026
asOf: 2026-09-22
currency: USD
models:
  mock-priced:
    inputPer1kTokens: 0.01
    outputPer1kTokens: 0.02
  jev:
    inputPer1kTokens: 0.005
    outputPer1kTokens: 0.01
`;

function testPricing(): PricingSnapshot {
  return parsePricingSnapshot(pricingYaml, "test-pricing.yaml");
}

function makeSamples(count: number): DecisionSample[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `s-${String(index + 1).padStart(3, "0")}`;
    return {
      id,
      state: { round: "E1", hand: ["1m", "2m", "3m"] },
      legalActions: ["1m", "2m", "3m"],
      referenceAction: "1m",
      referenceMetadata: { name: "mortal-v4" },
    };
  });
}

function pricedCall(modelId: string, inputTokens: number, outputTokens: number): ProviderCallRecord {
  return {
    providerId: "openai",
    modelId,
    model: modelId,
    endpointFamily: "responses",
    canonicalInputBytes: 256,
    latencyMs: 5,
    logicalCallCount: 1,
    httpAttemptCount: 1,
    retryCount: 0,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
}

function createFakeClock(): {
  clock: RateLimiterClock;
  getNow: () => number;
  sleeps: number[];
} {
  let now = 0;
  const sleeps: number[] = [];
  const clock: RateLimiterClock = {
    now: () => now,
    async sleep(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) throw createAbortError(signal.reason);
      sleeps.push(ms);
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      if (signal?.aborted) throw createAbortError(signal.reason);
      now += ms;
    },
  };
  return { clock, getNow: () => now, sleeps };
}

describe("incremental checkpointing and --resume", () => {
  it("writes records.jsonl incrementally, resumes skipping succeeded rows, retries errors, and preserves original sample order", async () => {
    const outDir = await temporaryDirectory("jev-ckpt-resume-");
    const samples = makeSamples(5);
    const run1Calls: string[] = [];
    const controller = new AbortController();

    const failingAndInterruptedAgent: MahjongAgent = {
      id: "mock-agent",
      async decide(sample: DecisionSample) {
        run1Calls.push(sample.id);
        if (sample.id === "s-002") {
          throw new Error("transient failure on s-002");
        }
        if (sample.id === "s-003") {
          // Simulate an interruption right after s-003 completes (before s-004/s-005 start)
          setTimeout(() => controller.abort(new Error("simulated crash")), 0);
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
        return {
          action: sample.id === "s-001" ? "1m" : "2m",
          confidence: 0.9,
        };
      },
    };

    const first = await runBenchmark({
      agents: [failingAndInterruptedAgent],
      samples,
      concurrency: 1,
      outDir,
      resume: false,
      signal: controller.signal,
    });

    expect(first.stoppedEarly).toBe(true);
    expect(first.stopReason).toBe("aborted");
    expect(run1Calls).toEqual(["s-001", "s-002", "s-003"]);

    const checkpointLinesBefore = (await readFile(join(outDir, CHECKPOINT_RECORDS_FILENAME), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as DecisionRecord);
    expect(checkpointLinesBefore.map((record) => [record.sampleId, Boolean(record.error)])).toEqual([
      ["s-001", false],
      ["s-002", true],
      ["s-003", false],
    ]);

    // Resume: s-001 and s-003 must be skipped; s-002 (failed), s-004, s-005 must run.
    const run2Calls: string[] = [];
    const recoveredAgent: MahjongAgent = {
      id: "mock-agent",
      async decide(sample: DecisionSample) {
        run2Calls.push(sample.id);
        return {
          action: "1m",
          confidence: 0.85,
        };
      },
    };

    const second = await runBenchmark({
      agents: [recoveredAgent],
      samples,
      concurrency: 2,
      outDir,
      resume: true,
    });

    expect(second.stoppedEarly).toBe(false);
    expect(second.resumed).toBe(true);
    expect(second.skippedFromCheckpoint).toBe(2);
    expect(second.retriedFromCheckpoint).toBe(1);
    expect(run2Calls.sort()).toEqual(["s-002", "s-004", "s-005"]);
    // Output order must match original sample order exactly.
    expect(second.records.map((record) => record.sampleId)).toEqual([
      "s-001",
      "s-002",
      "s-003",
      "s-004",
      "s-005",
    ]);
    // s-001 and s-003 retained their original checkpoint actions; retried s-002 now succeeded with "1m".
    expect(second.records.map((record) => record.action)).toEqual(["1m", "1m", "2m", "1m", "1m"]);
    expect(second.summaries[0]).toMatchObject({
      agentId: "mock-agent",
      decisions: 5,
      successes: 5,
      successRate: 1,
      exactMatches: 4,
      exactMatchRate: 0.8,
    });

    const reportJson = JSON.parse(await readFile(join(outDir, "report.json"), "utf8")) as {
      metadata: Record<string, unknown>;
      records: DecisionRecord[];
      summaries: Array<Record<string, unknown>>;
    };
    expect(reportJson.records.map((record) => record.sampleId)).toEqual([
      "s-001",
      "s-002",
      "s-003",
      "s-004",
      "s-005",
    ]);
    expect(reportJson.metadata.resumed).toBe(true);
    expect(reportJson.metadata.skippedFromCheckpoint).toBe(2);
    expect(reportJson.metadata.stoppedEarly).toBe(false);
  });

  it("recovers safely from a truncated trailing JSON line and resolves duplicate rows with last-write-wins", async () => {
    const outDir = await temporaryDirectory("jev-ckpt-corrupt-tail-");
    const samples = makeSamples(3);
    const recordsPath = join(outDir, CHECKPOINT_RECORDS_FILENAME);

    const line1: DecisionRecord = {
      agentId: "mock-agent",
      sampleId: "s-001",
      action: "2m",
      referenceAction: "1m",
      isLegal: true,
      isMatch: false,
      latencyMs: 10,
    };
    const line2Duplicate: DecisionRecord = {
      agentId: "mock-agent",
      sampleId: "s-001",
      action: "1m",
      referenceAction: "1m",
      isLegal: true,
      isMatch: true,
      latencyMs: 12,
    };
    // Write two lines for s-001 plus a corrupted truncated trailing line with no newline
    await writeFile(
      recordsPath,
      `${JSON.stringify(line1)}\n${JSON.stringify(line2Duplicate)}\n{"agentId":"mock-agent","sampleId":"s-002","act`,
      "utf8",
    );

    const loaded = await loadCheckpoint(outDir);
    expect(loaded.duplicateCount).toBe(1);
    expect(loaded.ignoredCorruptedTailLines).toBe(1);
    expect(loaded.needsRepair).toBe(true);
    expect(loaded.completedByKey.size).toBe(1);

    const called: string[] = [];
    const agent: MahjongAgent = {
      id: "mock-agent",
      async decide(sample) {
        called.push(sample.id);
        return { action: "1m" };
      },
    };

    const result = await runBenchmark({
      agents: [agent],
      samples,
      concurrency: 1,
      outDir,
      resume: true,
    });

    expect(called).toEqual(["s-002", "s-003"]);
    expect(result.ignoredCorruptedTailLines).toBe(1);
    // Last-write-wins for s-001 -> action "1m" (latency 12)
    expect(result.records[0]?.action).toBe("1m");
    expect(result.records[0]?.latencyMs).toBe(12);
    expect(result.records.map((record) => record.sampleId)).toEqual(["s-001", "s-002", "s-003"]);

    // Verify records.jsonl was repaired cleanly (all lines parse as valid JSON)
    const repairedLines = (await readFile(recordsPath, "utf8")).trim().split("\n");
    expect(() => repairedLines.map((line) => JSON.parse(line))).not.toThrow();
  });

  it("rejects corrupted non-trailing JSON lines and rejects dataset mismatches on --resume", async () => {
    const outDir = await temporaryDirectory("jev-ckpt-guard-");
    const samples = makeSamples(3);
    const agent: MahjongAgent = {
      id: "mock-agent",
      async decide() {
        return { action: "1m" };
      },
    };

    await runBenchmark({
      agents: [agent],
      samples,
      concurrency: 1,
      outDir,
      resume: false,
    });

    // Attempting to resume with a different dataset must fail fast.
    const differentSamples = makeSamples(4);
    await expect(
      runBenchmark({
        agents: [agent],
        samples: differentSamples,
        concurrency: 1,
        outDir,
        resume: true,
      }),
    ).rejects.toThrow(/dataset mismatch/i);

    // Mid-file corruption (not the last line) must fail rather than silently dropping records.
    const corruptDir = await temporaryDirectory("jev-ckpt-mid-corrupt-");
    await writeFile(
      join(corruptDir, CHECKPOINT_RECORDS_FILENAME),
      `{"not-valid-json\n${JSON.stringify({ agentId: "mock-agent", sampleId: "s-001", action: "1m", isLegal: true, latencyMs: 1 })}\n`,
      "utf8",
    );
    await expect(loadCheckpoint(corruptDir)).rejects.toThrow(/Corrupted checkpoint JSONL/i);
  });
});

describe("budget guard (--max-cost-usd)", () => {
  it("rejects --max-cost-usd when --pricing is missing", async () => {
    const outDir = await temporaryDirectory("jev-budget-noprice-");
    const samples = makeSamples(2);
    const agent: MahjongAgent = {
      id: "mock-priced",
      async decide() {
        return { action: "1m" };
      },
    };

    expect(() => new BudgetTracker({ maxCostUsd: 0.5 })).toThrow(/requires --pricing/i);
    await expect(
      runBenchmark({
        agents: [agent],
        samples,
        concurrency: 1,
        outDir,
        maxCostUsd: 0.5,
      }),
    ).rejects.toThrow(/requires --pricing/i);
  });

  it("stops safely when cumulative cost reaches --max-cost-usd, records metadata, and resumes when budget is raised", async () => {
    const outDir = await temporaryDirectory("jev-budget-resume-");
    const samples = makeSamples(5);
    const pricing = testPricing();
    // Each call: 1000 input ($0.01) + 500 output ($0.01) = $0.02 per decision
    const executedRun1: string[] = [];
    const agentRun1: MahjongAgent = {
      id: "mock-priced",
      async decide(sample) {
        executedRun1.push(sample.id);
        return {
          action: "1m",
          usage: { inputTokens: 1000, outputTokens: 500 },
          providerCalls: [pricedCall("mock-priced", 1000, 500)],
        };
      },
    };

    // Budget $0.035 -> sample 1 ($0.02), sample 2 ($0.04 >= $0.035) -> stops before sample 3.
    const first = await runBenchmark({
      agents: [agentRun1],
      samples,
      concurrency: 1,
      outDir,
      pricing,
      maxCostUsd: 0.035,
    });

    expect(executedRun1).toEqual(["s-001", "s-002"]);
    expect(first.stoppedEarly).toBe(true);
    expect(first.stopReason).toBe("budget_exceeded");
    expect(first.budgetUsd).toBe(0.035);
    expect(first.spentUsd).toBeCloseTo(0.04, 10);
    expect(first.records.map((r) => r.sampleId)).toEqual(["s-001", "s-002"]);

    const reportJson1 = JSON.parse(await readFile(join(outDir, "report.json"), "utf8")) as {
      metadata: Record<string, unknown>;
      records: DecisionRecord[];
    };
    expect(reportJson1.metadata).toMatchObject({
      stoppedEarly: true,
      stopReason: "budget_exceeded",
      budgetUsd: 0.035,
    });
    expect(reportJson1.metadata.spentUsd as number).toBeCloseTo(0.04, 10);

    const reportMd1 = await readFile(join(outDir, "report.md"), "utf8");
    expect(reportMd1).toContain("Stopped early");
    expect(reportMd1).toContain("budget_exceeded");
    expect(reportMd1).toContain("--resume");

    // Re-running with the SAME budget must NOT dispatch any new requests.
    const executedSameBudget: string[] = [];
    const agentSameBudget: MahjongAgent = {
      id: "mock-priced",
      async decide(sample) {
        executedSameBudget.push(sample.id);
        return {
          action: "1m",
          providerCalls: [pricedCall("mock-priced", 1000, 500)],
        };
      },
    };
    const sameBudget = await runBenchmark({
      agents: [agentSameBudget],
      samples,
      concurrency: 1,
      outDir,
      resume: true,
      pricing,
      maxCostUsd: 0.035,
    });
    expect(executedSameBudget).toEqual([]);
    expect(sameBudget.stoppedEarly).toBe(true);
    expect(sameBudget.stopReason).toBe("budget_exceeded");

    // Raise budget to $0.12 -> completes remaining s-003, s-004, s-005 (total $0.10 <= $0.12).
    const executedRun2: string[] = [];
    const agentRun2: MahjongAgent = {
      id: "mock-priced",
      async decide(sample) {
        executedRun2.push(sample.id);
        return {
          action: "1m",
          usage: { inputTokens: 1000, outputTokens: 500 },
          providerCalls: [pricedCall("mock-priced", 1000, 500)],
        };
      },
    };

    const second = await runBenchmark({
      agents: [agentRun2],
      samples,
      concurrency: 2,
      outDir,
      resume: true,
      pricing,
      maxCostUsd: 0.12,
    });

    expect(executedRun2.sort()).toEqual(["s-003", "s-004", "s-005"]);
    expect(second.stoppedEarly).toBe(false);
    expect(second.stopReason).toBeUndefined();
    expect(second.skippedFromCheckpoint).toBe(2);
    expect(second.spentUsd).toBeCloseTo(0.10, 10);
    expect(second.records.map((r) => r.sampleId)).toEqual([
      "s-001",
      "s-002",
      "s-003",
      "s-004",
      "s-005",
    ]);

    const reportJson2 = JSON.parse(await readFile(join(outDir, "report.json"), "utf8")) as {
      metadata: Record<string, unknown>;
    };
    expect(reportJson2.metadata.stoppedEarly).toBe(false);
    expect(reportJson2.metadata.stopReason).toBeUndefined();
    expect(reportJson2.metadata.spentUsd as number).toBeCloseTo(0.10, 10);
  });

  it("does not mark stoppedEarly when the final sample reaches the exact budget", async () => {
    const outDir = await temporaryDirectory("jev-budget-exact-");
    const samples = makeSamples(2);
    const pricing = testPricing();
    const agent: MahjongAgent = {
      id: "mock-priced",
      async decide() {
        return {
          action: "1m",
          providerCalls: [pricedCall("mock-priced", 1000, 500)], // $0.02 each
        };
      },
    };

    const result = await runBenchmark({
      agents: [agent],
      samples,
      concurrency: 1,
      outDir,
      pricing,
      maxCostUsd: 0.04,
    });
    expect(result.records).toHaveLength(2);
    expect(result.stoppedEarly).toBe(false);
    expect(result.spentUsd).toBeCloseTo(0.04, 10);
  });
});

describe("RPM rate limiter (--rpm and --agent-rpm)", () => {
  it("paces concurrent dispatches deterministically using an injected clock", async () => {
    const { clock, getNow, sleeps } = createFakeClock();
    const limiter = new RpmRateLimiter(60, clock); // 1000ms interval
    const samples = makeSamples(5);
    const dispatchTimes: number[] = [];

    const agent: MahjongAgent = {
      id: "paced-agent",
      async decide() {
        dispatchTimes.push(getNow());
        return { action: "1m" };
      },
    };

    const records = await runAgent(agent, samples, 4, { rateLimiter: limiter });
    expect(records).toHaveLength(5);
    expect(dispatchTimes).toEqual([0, 1000, 2000, 3000, 4000]);
    expect(sleeps).toEqual([1000, 1000, 1000, 1000]);
  });

  it("supports per-agent RPM overrides over global --rpm", async () => {
    const outDir = await temporaryDirectory("jev-rpm-per-agent-");
    const samples = makeSamples(3);
    const { clock, getNow } = createFakeClock();
    const timesByAgent: Record<string, number[]> = {
      "gemini-decision": [],
      "openai-decision": [],
      "other-agent": [],
    };

    const makeMock = (id: string): MahjongAgent => ({
      id,
      async decide() {
        timesByAgent[id]!.push(getNow());
        return { action: "1m" };
      },
    });

    const parsed = parseAgentRpm("gemini-decision=1200,openai-decision=600");
    expect(parsed).toEqual({ "gemini-decision": 1200, "openai-decision": 600 });
    expect(formatAgentRpm(parsed)).toBe("gemini-decision=1200,openai-decision=600");
    expect(resolveAgentRpm("gpt:gpt-5.6-luna", "gpt", 60, { gpt: 30 })).toBe(30);
    expect(resolveAgentRpm("hybrid@0.75", "hybrid", 60, { hybrid: 45 })).toBe(45);
    expect(resolveAgentRpm("random", "random", 60, { gpt: 30 })).toBe(60);

    await runBenchmark({
      agents: [makeMock("gemini-decision"), makeMock("openai-decision"), makeMock("other-agent")],
      samples,
      concurrency: 3,
      outDir,
      rpm: 60, // 1000ms interval fallback
      agentRpm: parsed, // gemini: 50ms, openai: 100ms
      clock,
    });

    // Differences between consecutive dispatches must match each agent's interval
    const diffs = (xs: number[]) => xs.slice(1).map((value, idx) => value - xs[idx]!);
    expect(diffs(timesByAgent["gemini-decision"]!)).toEqual([50, 50]);
    expect(diffs(timesByAgent["openai-decision"]!)).toEqual([100, 100]);
    expect(diffs(timesByAgent["other-agent"]!)).toEqual([1000, 1000]);
  });

  it("cancels waiting and queued acquires immediately when AbortSignal aborts", async () => {
    const controller = new AbortController();
    // 1 RPM -> 60,000ms interval so real sleep would block for a minute unless cancelled immediately.
    const limiter = new RpmRateLimiter(1);
    await limiter.acquire(); // consumes immediate first slot

    const secondPromise = limiter.acquire(controller.signal);
    const thirdPromise = limiter.acquire(controller.signal);

    const startedAt = Date.now();
    controller.abort(new Error("stop waiting"));

    await expect(secondPromise).rejects.toThrow("stop waiting");
    await expect(thirdPromise).rejects.toThrow("stop waiting");
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it("cancels queued rate-limit waiters cleanly when budget is exceeded in another worker", async () => {
    const outDir = await temporaryDirectory("jev-rpm-budget-abort-");
    const samples = makeSamples(4);
    const pricing = testPricing();

    // Real timer with very slow RPM (1 RPM = 60s wait):
    // Worker 1 takes immediate slot 0, completes with cost $0.02 >= budget $0.015,
    // which immediately aborts Worker 2 waiting in the rate limiter!
    const started = Date.now();
    const called: string[] = [];
    const agent: MahjongAgent = {
      id: "mock-priced",
      async decide(sample) {
        called.push(sample.id);
        return {
          action: "1m",
          providerCalls: [pricedCall("mock-priced", 1000, 500)], // $0.02
        };
      },
    };

    const result = await runBenchmark({
      agents: [agent],
      samples,
      concurrency: 2,
      outDir,
      pricing,
      maxCostUsd: 0.015,
      rpm: 1,
    });

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(called).toEqual(["s-001"]);
    expect(result.stoppedEarly).toBe(true);
    expect(result.stopReason).toBe("budget_exceeded");
  });

  it("rejects malformed --agent-rpm specifications", () => {
    expect(() => parseAgentRpm("")).toThrow();
    expect(() => parseAgentRpm("jev")).toThrow();
    expect(() => parseAgentRpm("jev=0")).toThrow();
    expect(() => parseAgentRpm("jev=-5")).toThrow();
    expect(() => parseAgentRpm("jev=abc")).toThrow();
    expect(() => parseAgentRpm("jev=60,jev=120")).toThrow(/Duplicate/i);
  });
});

describe("CLI and Web UI integration for checkpoint, budget, and RPM options", () => {
  it("validates CLI --max-cost-usd without --pricing and supports --resume offline with random agent", async () => {
    const outDir = await temporaryDirectory("jev-cli-ckpt-");

    // 1. --max-cost-usd without --pricing must fail before running.
    await expect(
      execFileAsync(
        "pnpm",
        ["bench", "--", "--agents", "random", "--dataset", "datasets/sample.jsonl", "--max-cost-usd", "1", "--out", outDir],
        { cwd: resolve(".") },
      ),
    ).rejects.toMatchObject({ stderr: expect.stringMatching(/requires --pricing/i) });

    // 2. Fresh run writes records.jsonl, checkpoint.meta.json, report.json, report.md.
    await execFileAsync(
      "pnpm",
      [
        "bench",
        "--",
        "--agents",
        "random",
        "--dataset",
        "datasets/sample.jsonl",
        "--pricing",
        "pricing.example.yaml",
        "--max-cost-usd",
        "1.0",
        "--rpm",
        "60000",
        "--agent-rpm",
        "random=60000",
        "--out",
        outDir,
      ],
      { cwd: resolve(".") },
    );

    const recordsRaw = await readFile(join(outDir, CHECKPOINT_RECORDS_FILENAME), "utf8");
    const recordLines = recordsRaw.trim().split("\n");
    expect(recordLines.length).toBeGreaterThan(0);

    // Append a broken trailing line and run with standalone --resume flag.
    await appendFile(join(outDir, CHECKPOINT_RECORDS_FILENAME), '{"agentId":"random","broken', "utf8");
    await execFileAsync(
      "pnpm",
      [
        "bench",
        "--",
        "--agents",
        "random",
        "--dataset",
        "datasets/sample.jsonl",
        "--pricing",
        "pricing.example.yaml",
        "--max-cost-usd",
        "1.0",
        "--resume",
        "--out",
        outDir,
      ],
      { cwd: resolve(".") },
    );

    const report = JSON.parse(await readFile(join(outDir, "report.json"), "utf8")) as {
      metadata: Record<string, unknown>;
      records: DecisionRecord[];
    };
    expect(report.metadata.resumed).toBe(true);
    expect(report.metadata.skippedFromCheckpoint).toBe(recordLines.length);
    expect(report.metadata.ignoredCorruptedTailLines).toBe(1);
    expect(report.records).toHaveLength(recordLines.length);
  }, 25_000);

  it("normalizes benchmark resume, maxCostUsd, rpm, and agentRpm in Web UI RunManager and exposes form fields", () => {
    expect(
      normalizeRunInput({
        type: "benchmark",
        config: {
          agents: "random",
          dataset: "datasets/sample.jsonl",
          pricing: "pricing.example.yaml",
          resume: true,
          maxCostUsd: 2.5,
          rpm: 120,
          agentRpm: "gemini-decision=1200,openai-decision=500",
        },
      }).config,
    ).toMatchObject({
      agents: ["random"],
      pricing: "pricing.example.yaml",
      resume: true,
      maxCostUsd: 2.5,
      rpm: 120,
      agentRpm: {
        "gemini-decision": 1200,
        "openai-decision": 500,
      },
    });

    expect(() =>
      normalizeRunInput({
        type: "benchmark",
        config: {
          agents: "random",
          maxCostUsd: 1.0,
        },
      }),
    ).toThrow(/requires pricing/i);

    expect(() =>
      normalizeRunInput({
        type: "benchmark",
        config: {
          agents: "random",
          rpm: 0,
        },
      }),
    ).toThrow(/positive finite number/i);

    expect(webDashboardHtml).toContain('name="maxCostUsd"');
    expect(webDashboardHtml).toContain('name="rpm"');
    expect(webDashboardHtml).toContain('name="agentRpm"');
    expect(webDashboardHtml).toContain('name="resume"');
    expect(() => new Function(webDashboardJs)).not.toThrow();
  });
});
