import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computePairwiseComparisons,
  computeTagBreakdown,
  mcnemarExactTest,
  summarize,
  wilsonScoreInterval,
} from "../src/benchmark/metrics.js";
import { renderMarkdown, writeReport } from "../src/benchmark/report.js";
import { runBenchmark } from "../src/benchmark/run.js";
import type { MahjongAgent } from "../src/agents/agent.js";
import type { DecisionRecord, DecisionSample } from "../src/types.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("summarize", () => {
  it("calculates core metrics", () => {
    const records: DecisionRecord[] = [
      { agentId:"x", sampleId:"a", action:"1m", referenceAction:"1m", isLegal:true, isMatch:true, latencyMs:10, confidence:0.8, probabilities:{"1m":0.8,"2m":0.2}, inputTokens:100, outputTokens:2 },
      { agentId:"x", sampleId:"b", action:"1m", referenceAction:"2m", isLegal:true, isMatch:false, latencyMs:30, confidence:0.6, probabilities:{"1m":0.6,"2m":0.4}, inputTokens:120, outputTokens:2 }
    ];
    const s = summarize("x", records);
    expect(s.successRate).toBe(1);
    expect(s.exactMatchRate).toBe(0.5);
    expect(s.exactMatchRateCi95).toBeDefined();
    expect(s.exactMatchRateCi95!.lower).toBeGreaterThan(0);
    expect(s.exactMatchRateCi95!.upper).toBeLessThan(1);
    expect(s.meanLatencyMs).toBe(20);
    expect(s.p50LatencyMs).toBe(20);
    expect(s.inputTokens).toBe(220);
    expect(s.brierScore).toBeCloseTo(0.4);
    expect(s.referenceEce).toBeDefined();
  });

  it("counts errors as failures", () => {
    const s = summarize("x", [{ agentId:"x", sampleId:"a", referenceAction:"1m", isLegal:false, isMatch:false, latencyMs:50, error:"boom" }]);
    expect(s.successRate).toBe(0);
    expect(s.exactMatchRate).toBe(0);
    expect(s.exactMatchRateCi95?.lower).toBe(0);
  });

  it("omits exactMatchRateCi95 when referenceCount is 0", () => {
    const s = summarize("x", [{ agentId: "x", sampleId: "a", action: "1m", isLegal: true, latencyMs: 5 }]);
    expect(s.referenceCount).toBe(0);
    expect(s.exactMatchRate).toBeUndefined();
    expect(s.exactMatchRateCi95).toBeUndefined();
  });

  it("uses decision count, not provider call count, for provider averages", () => {
    const providerCall = {
      providerId: "openai",
      modelId: "demo",
      model: "demo",
      endpointFamily: "test",
      canonicalInputBytes: 100,
      latencyMs: 1,
      logicalCallCount: 1 as const,
      httpAttemptCount: 1,
      retryCount: 0,
      usage: { inputTokens: 100, outputTokens: 10 },
    };
    const records: DecisionRecord[] = [
      { agentId: "hybrid", sampleId: "a", action: "x", isLegal: true, latencyMs: 1, providerCalls: [providerCall] },
      { agentId: "hybrid", sampleId: "b", action: "x", isLegal: true, latencyMs: 1 },
    ];
    const summary = summarize("hybrid", records);
    expect(summary.inputTokensPerDecision).toBe(50);
    expect(summary.outputTokensPerDecision).toBe(5);
    expect(summary.canonicalInputBytesPerDecision).toBe(50);
  });
});

describe("wilsonScoreInterval", () => {
  it("computes boundary intervals for 0/N, N/N, and 50/100", () => {
    const zeroOfTen = wilsonScoreInterval(0, 10)!;
    expect(zeroOfTen.lower).toBe(0);
    expect(zeroOfTen.upper).toBeCloseTo(0.27754, 4);

    const tenOfTen = wilsonScoreInterval(10, 10)!;
    expect(tenOfTen.lower).toBeCloseTo(0.72246, 4);
    expect(tenOfTen.upper).toBe(1);

    const fiftyOfHundred = wilsonScoreInterval(50, 100)!;
    expect(fiftyOfHundred.lower).toBeCloseTo(0.40383, 4);
    expect(fiftyOfHundred.upper).toBeCloseTo(0.59617, 4);
  });

  it("returns undefined for invalid trials or successes", () => {
    expect(wilsonScoreInterval(0, 0)).toBeUndefined();
    expect(wilsonScoreInterval(-1, 10)).toBeUndefined();
    expect(wilsonScoreInterval(11, 10)).toBeUndefined();
  });
});

describe("mcnemarExactTest and computePairwiseComparisons", () => {
  it("handles significant, non-significant, tied, discordant=0, and large-sample cases", () => {
    const zeroDiscordant = mcnemarExactTest(0, 0);
    expect(zeroDiscordant).toEqual({ discordant: 0, statistic: 0, pValue: 1, significantAt05: false });

    const tied = mcnemarExactTest(5, 5);
    expect(tied.pValue).toBe(1);
    expect(tied.statistic).toBe(0);
    expect(tied.significantAt05).toBe(false);

    const notSig = mcnemarExactTest(5, 0);
    expect(notSig.pValue).toBeCloseTo(2 / 32, 12);
    expect(notSig.significantAt05).toBe(false);

    const sigSmall = mcnemarExactTest(6, 0);
    expect(sigSmall.pValue).toBeCloseTo(2 / 64, 12);
    expect(sigSmall.significantAt05).toBe(true);

    const sig14 = mcnemarExactTest(12, 2);
    expect(sig14.pValue).toBeCloseTo(212 / 16384, 12);
    expect(sig14.statistic).toBeCloseTo(81 / 14, 10);
    expect(sig14.significantAt05).toBe(true);

    const largeBalanced = mcnemarExactTest(500, 400);
    expect(Number.isFinite(largeBalanced.pValue)).toBe(true);
    expect(largeBalanced.pValue).toBeGreaterThan(0);
    expect(largeBalanced.pValue).toBeLessThan(0.001);
    expect(largeBalanced.significantAt05).toBe(true);

    const extremeLarge = mcnemarExactTest(1000, 0);
    expect(Number.isFinite(extremeLarge.pValue)).toBe(true);
    expect(extremeLarge.pValue).toBeGreaterThanOrEqual(0);
    expect(extremeLarge.pValue).toBeLessThan(1e-100);
    expect(extremeLarge.significantAt05).toBe(true);
  });

  it("pairs agents on shared reference-labeled samples and computes contingency tables", () => {
    const records: DecisionRecord[] = [];
    for (let i = 0; i < 12; i += 1) {
      const sampleId = `s-${i}`;
      records.push({
        agentId: "strong",
        sampleId,
        action: "1m",
        referenceAction: "1m",
        isLegal: true,
        isMatch: true,
        latencyMs: 1,
      });
      records.push({
        agentId: "weak",
        sampleId,
        action: i < 2 ? "1m" : "2m",
        referenceAction: "1m",
        isLegal: true,
        isMatch: i < 2,
        latencyMs: 1,
      });
    }
    const comparisons = computePairwiseComparisons(records, ["strong", "weak"]);
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0]).toMatchObject({
      leftAgentId: "strong",
      rightAgentId: "weak",
      pairedSamples: 12,
      bothCorrect: 2,
      leftOnlyCorrect: 10,
      rightOnlyCorrect: 0,
      bothIncorrect: 0,
      discordant: 10,
      leftExactMatchRate: 1,
      rightExactMatchRate: 2 / 12,
      method: "mcnemar-exact",
      significantAt05: true,
    });
    expect(comparisons[0]!.pValue).toBeCloseTo(2 / 1024, 12);
  });

  it("returns empty array when fewer than two agents or no reference actions exist", () => {
    expect(computePairwiseComparisons([
      { agentId: "a", sampleId: "1", action: "1m", referenceAction: "1m", isLegal: true, isMatch: true, latencyMs: 1 },
    ])).toEqual([]);
    expect(computePairwiseComparisons([
      { agentId: "a", sampleId: "1", action: "1m", isLegal: true, latencyMs: 1 },
      { agentId: "b", sampleId: "1", action: "1m", isLegal: true, latencyMs: 1 },
    ])).toEqual([]);
  });
});

describe("computeTagBreakdown and report rendering", () => {
  it("returns empty array when samples have no tags", () => {
    const samples: DecisionSample[] = [
      { id: "s1", state: { round: "E1", hand: ["1m"] }, legalActions: ["1m", "2m"], referenceAction: "1m" },
    ];
    const records: DecisionRecord[] = [
      { agentId: "a", sampleId: "s1", action: "1m", referenceAction: "1m", isLegal: true, isMatch: true, latencyMs: 5 },
    ];
    expect(computeTagBreakdown(samples, records)).toEqual([]);
  });

  it("aggregates overlapping multiple tags per agent with confidence, ECE, and Wilson CI", () => {
    const samples: DecisionSample[] = [
      { id: "s1", state: { round: "E1", hand: ["1m"] }, legalActions: ["1m", "2m"], referenceAction: "1m", tags: ["stage:early", "state:closed-hand"] },
      { id: "s2", state: { round: "E1", hand: ["1m"] }, legalActions: ["1m", "2m"], referenceAction: "2m", tags: ["stage:early", "state:riichi-present"] },
      { id: "s3", state: { round: "E1", hand: ["1m"] }, legalActions: ["1m", "2m"], referenceAction: "1m", tags: ["stage:late", "state:closed-hand"] },
    ];
    const records: DecisionRecord[] = [
      { agentId: "a", sampleId: "s1", action: "1m", referenceAction: "1m", isLegal: true, isMatch: true, latencyMs: 5, confidence: 0.9 },
      { agentId: "a", sampleId: "s2", action: "1m", referenceAction: "2m", isLegal: true, isMatch: false, latencyMs: 5, confidence: 0.4 },
      { agentId: "a", sampleId: "s3", action: "1m", referenceAction: "1m", isLegal: true, isMatch: true, latencyMs: 5, confidence: 0.8 },
    ];
    const breakdown = computeTagBreakdown(samples, records, ["a"]);
    expect(breakdown.map((entry) => [entry.tag, entry.sampleCount])).toEqual([
      ["stage:early", 2],
      ["stage:late", 1],
      ["state:closed-hand", 2],
      ["state:riichi-present", 1],
    ]);

    const early = breakdown.find((entry) => entry.tag === "stage:early")!;
    expect(early.agents[0]).toMatchObject({
      agentId: "a",
      decisions: 2,
      referenceCount: 2,
      exactMatches: 1,
      exactMatchRate: 0.5,
      averageConfidence: 0.65,
    });
    expect(early.agents[0]!.exactMatchRateCi95).toBeDefined();
    expect(early.agents[0]!.referenceEce).toBeDefined();

    const closed = breakdown.find((entry) => entry.tag === "state:closed-hand")!;
    expect(closed.agents[0]).toMatchObject({
      decisions: 2,
      exactMatches: 2,
      exactMatchRate: 1,
    });
    expect(closed.agents[0]!.averageConfidence).toBeCloseTo(0.85, 10);
  });

  it("writes CI95, pairwiseComparisons, and tagBreakdown to report.json/report.md and omits optional sections when absent", async () => {
    const outTagged = await mkdtemp(join(tmpdir(), "jev-report-tagged-"));
    const outPlain = await mkdtemp(join(tmpdir(), "jev-report-plain-"));
    tempDirs.push(outTagged, outPlain);

    const taggedSamples: DecisionSample[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `t-${idx}`,
      state: { round: "E1", hand: ["1m", "2m"] },
      legalActions: ["1m", "2m"],
      referenceAction: "1m",
      tags: [idx < 4 ? "stage:early" : "stage:late", "state:closed-hand"],
    }));
    const always1m: MahjongAgent = {
      id: "agent-a",
      async decide() { return { action: "1m", confidence: 0.9, probabilities: { "1m": 0.9, "2m": 0.1 } }; },
    };
    const always2m: MahjongAgent = {
      id: "agent-b",
      async decide() { return { action: "2m", confidence: 0.7, probabilities: { "1m": 0.3, "2m": 0.7 } }; },
    };

    const result = await runBenchmark({
      agents: [always1m, always2m],
      samples: taggedSamples,
      concurrency: 1,
      outDir: outTagged,
    });
    expect(result.pairwiseComparisons).toHaveLength(1);
    expect(result.pairwiseComparisons![0]!.significantAt05).toBe(true);
    expect(result.tagBreakdown).toHaveLength(3);

    const reportJson = JSON.parse(await readFile(join(outTagged, "report.json"), "utf8")) as Record<string, unknown>;
    expect(reportJson.version).toBe(2);
    expect(Array.isArray(reportJson.pairwiseComparisons)).toBe(true);
    expect(Array.isArray(reportJson.tagBreakdown)).toBe(true);
    expect((reportJson.summaries as Array<{ exactMatchRateCi95?: unknown }>)[0]?.exactMatchRateCi95).toBeDefined();

    const reportMd = await readFile(join(outTagged, "report.md"), "utf8");
    expect(reportMd).toContain("95% CI");
    expect(reportMd).toContain("## Pairwise significance (McNemar exact test)");
    expect(reportMd).toContain("## Tag breakdown");
    expect(reportMd).toContain("stage:early");

    const plainSamples: DecisionSample[] = [
      { id: "p-1", state: { round: "E1", hand: ["1m", "2m"] }, legalActions: ["1m", "2m"], referenceAction: "1m" },
    ];
    await runBenchmark({
      agents: [always1m],
      samples: plainSamples,
      concurrency: 1,
      outDir: outPlain,
    });
    const plainJson = JSON.parse(await readFile(join(outPlain, "report.json"), "utf8")) as Record<string, unknown>;
    expect(plainJson).not.toHaveProperty("pairwiseComparisons");
    expect(plainJson).not.toHaveProperty("tagBreakdown");

    const plainMd = await readFile(join(outPlain, "report.md"), "utf8");
    expect(plainMd).not.toContain("## Pairwise significance");
    expect(plainMd).not.toContain("## Tag breakdown");

    // Backwards-compatible direct renderMarkdown / writeReport calls without extras still work.
    const mdDirect = renderMarkdown(result.summaries);
    expect(mdDirect).toContain("# Benchmark report");
    await writeReport(outPlain, result.summaries, result.records, {});
  });
});
