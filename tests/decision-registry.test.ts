import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractMappedProbabilities,
  normalizeProbabilities,
} from "../src/agents/decision-common.js";
import {
  createDecisionAgent,
  createDecisionGameAgent,
  DECISION_AGENT_IDS,
  decisionAgentBenchmarkMetadata,
  decisionAgentTournamentMetadata,
  decisionAgentWebCatalogEntries,
  getDecisionAgent,
  isDecisionAgentId,
  isHybridPrimaryAgentId,
  listDecisionAgentIds,
  listDecisionAgents,
  listHybridPrimaryAgentIds,
  requireDecisionAgent,
} from "../src/agents/decision-registry.js";
import { createGameAgent, HybridGameAgent, JevGameAgent } from "../src/agents/game.js";
import { HybridAgent, isHybridPrimaryFallbackSource, validateHybridPrimary } from "../src/agents/hybrid.js";
import { JevAgent } from "../src/agents/jev.js";
import { createAgents } from "../src/agents/registry.js";
import { summarize } from "../src/benchmark/metrics.js";
import { runAgent, runBenchmark } from "../src/benchmark/run.js";
import { RESERVED_MODEL_IDS } from "../src/providers/model-schema.js";
import {
  costPerDecisionUsd,
  decisionRecordCostUsd,
  parsePricingSnapshot,
  resolveUncachedInputTokens,
} from "../src/providers/pricing.js";
import { createModelRegistry, loadModelRegistryFromYaml } from "../src/providers/registry.js";
import type { ProviderCallRecord } from "../src/providers/types.js";
import { publishBenchmark } from "../src/publish/benchmark.js";
import { webDashboardHtml } from "../src/server/dashboard.js";
import { RunManager } from "../src/server/run-manager.js";
import { RunStore } from "../src/server/run-store.js";
import { createWebServer } from "../src/server/server.js";
import type { DecisionSample, GameAction, GameDecisionInput, GameObservation } from "../src/types.js";

const FAKE_TYPESAFE_KEY = "ts_fake_typesafe_secret_key_for_unit_tests";
const FAKE_GEMINI_KEY = "AIzaFakeGeminiSecretKeyForUnitTestsOnly123456";
const FAKE_OPENAI_KEY = "sk-FakeOpenAiSecretKeyForUnitTestsOnly123456";
const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeSample(id: string, legalActions: string[] = ["5z", "9m"]): DecisionSample {
  return {
    id,
    state: {
      round: "E1",
      seat: "S",
      scores: [25000, 25000, 25000, 25000],
      hand: ["1m", "2m", "3m", "4p", "5p", "6p", "2s", "3s", "4s", "7s", "8s", "9s", "5z"],
      drawnTile: "9m",
      doraIndicators: ["4p"],
      discards: { E: [], S: [], W: [], N: [] },
    },
    legalActions,
    referenceAction: legalActions[0]!,
  };
}

const gameActions: GameAction[] = [
  { id: "act-discard-5z", type: "dahai", mjai: { type: "dahai", actor: 0, pai: "P", tsumogiri: false } },
  { id: "act-pass", type: "none", mjai: { type: "none" } },
];

const gameInput: GameDecisionInput = {
  id: "game-1/0/0",
  state: { round: "E1", hand: ["1m", "2m", "5z"] },
  legalActions: gameActions,
};

const jevPricingYaml = `
snapshotId: jev-pricing-test-2026
asOf: 2026-09-22
currency: USD
models:
  jev:
    inputPer1kTokens: 0.01
    outputPer1kTokens: 0.02
    cacheReadInputPer1kTokens: 0.002
`;

beforeEach(() => {
  vi.stubEnv("TYPESAFE_API_KEY", FAKE_TYPESAFE_KEY);
  vi.stubEnv("TYPESAFE_MODEL", "");
  vi.stubEnv("TYPESAFE_DEFAULT_MODEL", "");
  vi.stubEnv("GEMINI_API_KEY", FAKE_GEMINI_KEY);
  vi.stubEnv("GEMINI_DECISION_MODEL", "");
  vi.stubEnv("OPENAI_API_KEY", FAKE_OPENAI_KEY);
  vi.stubEnv("OPENAI_DECISION_MODEL", "");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("DecisionProvider registry unification", () => {
  it("lists metadata, validates credentials, and creates discard/game/Hybrid agents consistently for all registered providers", () => {
    expect(listDecisionAgentIds()).toEqual(["jev", "gemini-decision", "openai-decision"]);
    expect(listHybridPrimaryAgentIds()).toEqual(["jev", "gemini-decision", "openai-decision"]);
    expect(listDecisionAgents().map((item) => ({
      id: item.id,
      apiKeyEnvVar: item.apiKeyEnvVar,
      supportsHybridPrimary: item.supportsHybridPrimary,
    }))).toEqual([
      { id: "jev", apiKeyEnvVar: "TYPESAFE_API_KEY", supportsHybridPrimary: true },
      { id: "gemini-decision", apiKeyEnvVar: "GEMINI_API_KEY", supportsHybridPrimary: true },
      { id: "openai-decision", apiKeyEnvVar: "OPENAI_API_KEY", supportsHybridPrimary: true },
    ]);

    for (const id of DECISION_AGENT_IDS) {
      expect(isDecisionAgentId(id)).toBe(true);
      expect(isHybridPrimaryAgentId(id)).toBe(true);
      expect(RESERVED_MODEL_IDS.has(id)).toBe(true);
      expect(getDecisionAgent(id)?.id).toBe(id);
      expect(validateHybridPrimary(id)).toBe(id);
      expect(isHybridPrimaryFallbackSource(`${id}-fallback`)).toBe(true);
      expect(createDecisionAgent(id).id).toBe(id);
      expect(createDecisionGameAgent(id).id).toBe(id);
      expect(createGameAgent(id, 42).id).toBe(id);
      expect(webDashboardHtml).toContain(`<option value="${id}">${id}</option>`);
    }

    expect(isDecisionAgentId("unknown-provider")).toBe(false);
    expect(isHybridPrimaryAgentId("unknown-provider")).toBe(false);
    expect(isHybridPrimaryFallbackSource("unknown-fallback")).toBe(false);
    expect(() => requireDecisionAgent("unknown-provider")).toThrow(/Unknown decision agent/);
    expect(() => validateHybridPrimary("unknown-provider")).toThrow(/Invalid hybrid primary/);

    const created = createAgents(
      ["jev", "gemini-decision", "openai-decision", "hybrid", "hybrid:gemini-decision@0.4", "hybrid:openai-decision@0.6"],
      42,
      { hybridPrimary: "jev", hybridThreshold: 0.75 },
    );
    expect(created.map((agent) => agent.id)).toEqual([
      "jev",
      "gemini-decision",
      "openai-decision",
      "hybrid@0.75",
      "hybrid:gemini-decision@0.4",
      "hybrid:openai-decision@0.6",
    ]);

    const hybridDefault = new HybridAgent(0.75);
    expect(hybridDefault.primaryId).toBe("jev");
    expect(hybridDefault.id).toBe("hybrid@0.75");

    const hybridGame = new HybridGameAgent(0.5, undefined, undefined, "openai-decision");
    expect(hybridGame.primaryId).toBe("openai-decision");
    expect(hybridGame.id).toBe("hybrid:openai-decision@0.5");

    // Registry validates all decision provider credentials uniformly
    const modelRegistry = createModelRegistry();
    vi.stubEnv("TYPESAFE_API_KEY", "");
    expect(() => modelRegistry.validateSelected(["jev"])).toThrow(/TYPESAFE_API_KEY/);
    expect(() => modelRegistry.validateSelected(["jev"], false)).not.toThrow();
    expect(() => loadModelRegistryFromYaml("models:\n  jev:\n    provider: openai\n    model: x")).toThrow(/reserved/);
  });

  it("exposes all registered decision agents in GET /api/models and publication metadata without leaking secrets", async () => {
    const entries = decisionAgentWebCatalogEntries();
    expect(entries.map((entry) => entry.id)).toEqual(["jev", "gemini-decision", "openai-decision"]);
    expect(entries.every((entry) => entry.configured && entry.availability === "available" && entry.adapter === "decisions")).toBe(true);

    const benchMeta = decisionAgentBenchmarkMetadata(["jev", "gemini-decision", "openai-decision"]);
    expect(benchMeta).toMatchObject({
      jevModel: "system-one",
      geminiDecisionModel: "gemini-decision-1",
      openaiDecisionModel: "gpt-6-luna",
      decisionModels: {
        jev: { id: "jev", provider: "typesafe", model: "system-one" },
        "gemini-decision": { id: "gemini-decision", provider: "gemini", model: "gemini-decision-1" },
        "openai-decision": { id: "openai-decision", provider: "openai", model: "gpt-6-luna" },
      },
    });

    const tournamentMeta = decisionAgentTournamentMetadata(["openai-decision"]);
    expect(tournamentMeta).toMatchObject({
      jev: { provider: "typesafe", model: "system-one" },
      openaiDecision: { provider: "openai", model: "gpt-6-luna" },
    });
    expect(tournamentMeta).not.toHaveProperty("geminiDecision");

    // Verify GET /api/models includes jev alongside gemini-decision and openai-decision without leaking secrets
    const root = await temporaryDirectory("decision-registry-web-");
    const store = new RunStore(join(root, "runs"));
    const manager = new RunManager(store, resolve("."));
    await manager.init();
    const server = createWebServer({ manager, projectRoot: resolve("."), port: 0 });
    const port = await server.listen();
    try {
      const origin = `http://127.0.0.1:${port}`;
      const response = await (await fetch(`${origin}/api/models`)).json();
      expect(response.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "jev", provider: "typesafe", configured: true, availability: "available", adapter: "decisions" }),
        expect.objectContaining({ id: "gemini-decision", provider: "gemini", configured: true, availability: "available", adapter: "decisions" }),
        expect.objectContaining({ id: "openai-decision", provider: "openai", configured: true, availability: "available", adapter: "decisions" }),
      ]));
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain(FAKE_TYPESAFE_KEY);
      expect(serialized).not.toContain(FAKE_GEMINI_KEY);
      expect(serialized).not.toContain(FAKE_OPENAI_KEY);
      expect(serialized).not.toMatch(/apiKeyEnv|TYPESAFE_API_KEY|GEMINI_API_KEY|OPENAI_API_KEY/);

      vi.stubEnv("TYPESAFE_API_KEY", "");
      const missingResponse = await (await fetch(`${origin}/api/models`)).json();
      expect(missingResponse.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "jev", configured: false, availability: "missing-credentials" }),
      ]));
    } finally {
      await server.close();
    }

    // Verify publishBenchmark reads decisionModels generically
    const pubRoot = await temporaryDirectory("decision-registry-pub-");
    await mkdir(join(pubRoot, "datasets"), { recursive: true });
    await writeFile(join(pubRoot, "datasets", "sample.jsonl"), '{"id":"sample"}\n');
    const pubStore = new RunStore(join(pubRoot, "results", "runs"), () => new Date("2026-09-23T02:00:00.000Z"));
    await pubStore.init();
    const run = await pubStore.create("benchmark", {
      agents: ["jev", "gemini-decision", "openai-decision"],
      dataset: "datasets/sample.jsonl",
      concurrency: 1,
      seed: 42,
    });
    await writeFile(join(run.artifactDir, "report.json"), JSON.stringify({
      version: 2,
      metadata: benchMeta,
      summaries: [{ agentId: "jev", decisions: 1, legalActionRate: 1, exactMatchRate: 1, p95LatencyMs: 5 }],
    }));
    await pubStore.update(run.id, { status: "completed", finishedAt: "2026-09-23T03:00:00.000Z" });
    const published = await publishBenchmark({
      projectRoot: pubRoot,
      store: pubStore,
      runId: run.id,
      benchmarkCommit: "a".repeat(40),
    });
    expect(published.manifest.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "jev", provider: "typesafe", model: "system-one" }),
      expect.objectContaining({ id: "gemini-decision", provider: "gemini", model: "gemini-decision-1" }),
      expect.objectContaining({ id: "openai-decision", provider: "openai", model: "gpt-6-luna" }),
    ]));
  });

  it("extracts mapped probabilities and normalizes probability distributions safely", () => {
    const map = new Map([["5z", "5z"], ["9m", "9m"]]);
    expect(extractMappedProbabilities([["5z", 0.7], ["9m", 0.3], ["illegal", 0.5], ["5z", 0.7]], map)).toEqual({
      "5z": 0.7,
      "9m": 0.3,
    });
    expect(normalizeProbabilities({ "5z": 3, "9m": 1 })).toEqual({ "5z": 0.75, "9m": 0.25 });
    expect(normalizeProbabilities({ "5z": 0, "9m": 0 })).toBeUndefined();
    expect(normalizeProbabilities({ "5z": -1, "9m": Number.NaN })).toBeUndefined();
  });
});

describe("JevAgent and JevGameAgent providerCalls, normalizedUsage, and budget accounting", () => {
  it("emits providerCalls, normalizedUsage, retries, and accurate costPerDecisionUsd in summarize()", async () => {
    let calls = 0;
    const mockFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: { message: "temporary outage" } }, 503, { "x-typesafe-request-id": "ts-req-retry" });
      }
      return jsonResponse({
        model: "jev-latest",
        answers: {
          discard: {
            type: "choice",
            choice: "5z",
            confidence: 0.88,
            probabilities: { "5z": 0.88, "9m": 0.12, extra: 0.4 },
          },
        },
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
        },
      }, 200, { "x-typesafe-request-id": "ts-req-ok" });
    });

    const agent = new JevAgent({
      fetch: mockFetch,
      retry: { maxRetries: 2, backoffInitialMs: 1, backoffMaxMs: 1, backoffJitter: 0 },
    });
    const sample = makeSample("s-001");
    const decision = await agent.decide(sample);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(decision.action).toBe("5z");
    expect(decision.confidence).toBe(0.88);
    expect(decision.probabilities).toEqual({ "5z": 0.88, "9m": 0.12 });
    expect(decision.usage).toEqual({ inputTokens: 1000, outputTokens: 500 });
    expect(decision.normalizedUsage).toMatchObject({
      uncachedInputTokens: 1000,
      inputTokenAccounting: "inclusive",
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
    });
    expect(decision.providerCalls).toHaveLength(1);
    expect(decision.providerCalls?.[0]).toMatchObject({
      providerId: "jev",
      modelId: "jev",
      model: "jev-latest",
      endpointFamily: "decisions",
      logicalCallCount: 1,
      httpAttemptCount: 2,
      retryCount: 1,
      requestIds: ["ts-req-retry", "ts-req-ok"],
      finishReason: "completed",
      usage: {
        uncachedInputTokens: 1000,
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
      },
    });
    expect(decision.providerCalls?.[0]?.canonicalInputBytes).toBeGreaterThan(0);
    expect(JSON.stringify(decision)).not.toContain(FAKE_TYPESAFE_KEY);

    // Run through runAgent + summarize() with jev pricing -> $0.01 (1k input) + $0.01 (500 output) = $0.02
    const pricing = parsePricingSnapshot(jevPricingYaml, "jev-pricing.yaml");
    const records = await runAgent(agent, [sample], 1);
    const summary = summarize(agent.id, records, pricing);
    expect(summary.providerDecisionCount).toBe(1);
    expect(summary.modelDecisionCount).toBe(1);
    expect(summary.usageReportedDecisionCount).toBe(1);
    expect(summary.inputTokens).toBe(1000);
    expect(summary.outputTokens).toBe(500);
    expect(summary.totalTokens).toBe(1500);
    expect(summary.costPerDecisionUsd).toBeCloseTo(0.02, 10);
  });

  it("enforces --max-cost-usd budget guard accurately for JevAgent in runBenchmark()", async () => {
    const outDir = await temporaryDirectory("jev-budget-guard-");
    const executed: string[] = [];
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { state?: { extra?: { tag?: string } } };
      executed.push(String(payload.state?.extra?.tag ?? "unknown"));
      return jsonResponse({
        model: "jev-latest",
        answers: {
          discard: {
            type: "choice",
            choice: "5z",
            confidence: 0.9,
            probabilities: { "5z": 0.9, "9m": 0.1 },
          },
        },
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
        },
      });
    });

    const agent = new JevAgent({ fetch: mockFetch, retry: { maxRetries: 0 } });
    const samples = [1, 2, 3, 4].map((index) => {
      const sample = makeSample(`jev-s-${index}`);
      sample.state.extra = { tag: sample.id };
      return sample;
    });
    const pricing = parsePricingSnapshot(jevPricingYaml, "jev-pricing.yaml");

    // Each Jev call costs $0.02; budget $0.035 stops after 2 calls ($0.04 >= $0.035)
    const result = await runBenchmark({
      agents: [agent],
      samples,
      concurrency: 1,
      outDir,
      pricing,
      maxCostUsd: 0.035,
    });

    expect(executed).toEqual(["jev-s-1", "jev-s-2"]);
    expect(result.stoppedEarly).toBe(true);
    expect(result.stopReason).toBe("budget_exceeded");
    expect(result.spentUsd).toBeCloseTo(0.04, 10);
    expect(result.unpricedDecisions).toBe(0);
    expect(result.summaries[0]?.costPerDecisionUsd).toBeCloseTo(0.02, 10);
  });

  it("propagates providerCalls, usage, and errors in JevGameAgent and short-circuits single legal actions", async () => {
    const mockFetch = vi.fn(async () => jsonResponse({
      model: "jev-latest",
      answers: {
        gameAction: {
          type: "choice",
          choice: "act-discard-5z",
          confidence: 0.85,
          probabilities: { "act-discard-5z": 0.85, "act-pass": 0.15 },
        },
      },
      usage: { input_tokens: 400, output_tokens: 20 },
    }, 200, { "x-typesafe-request-id": "ts-game-1" }));

    const jevAgent = new JevAgent({ fetch: mockFetch, retry: { maxRetries: 0 } });
    const gameAgent = new JevGameAgent(jevAgent);
    const observation: GameObservation = {
      player: 0,
      newEvents: [],
      events: [],
      state: gameInput.state,
      legalActions: gameInput.legalActions,
      gameId: "game-1",
      handIndex: 0,
      turnIndex: 0,
    };

    const chosen = await gameAgent.act(observation);
    expect(chosen).toBe("act-discard-5z");
    expect(gameAgent.lastUsage).toEqual({ inputTokens: 400, outputTokens: 20 });
    expect(gameAgent.lastMetadata).toMatchObject({ provider: "typesafe", providerId: "jev", modelId: "jev" });
    expect(gameAgent.lastProviderCalls?.[0]).toMatchObject({
      providerId: "jev",
      modelId: "jev",
      model: "jev-latest",
      endpointFamily: "decisions",
      httpAttemptCount: 1,
      retryCount: 0,
      requestIds: ["ts-game-1"],
      usage: { uncachedInputTokens: 400, inputTokens: 400, outputTokens: 20, totalTokens: 420 },
    });
    expect(gameAgent.lastDiagnostics).toMatchObject({
      confidence: 0.85,
      probabilities: { "act-discard-5z": 0.85, "act-pass": 0.15 },
    });

    // Single legal action short-circuits without calling fetch
    mockFetch.mockClear();
    const singleDiscard = await jevAgent.decide(makeSample("single-1", ["5z"]));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(singleDiscard).toMatchObject({
      action: "5z",
      confidence: 1,
      probabilities: { "5z": 1 },
      usage: { inputTokens: 0, outputTokens: 0 },
      metadata: { shortCircuited: true, shortCircuitReason: "single-legal-action" },
    });
    expect(singleDiscard.providerCalls?.[0]).toMatchObject({
      providerId: "jev",
      modelId: "jev",
      endpointFamily: "decisions",
      httpAttemptCount: 0,
      retryCount: 0,
    });

    // API error wraps into ProviderRequestError with providerCall and propagates to JevGameAgent
    const failingAgent = new JevAgent({
      fetch: vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401, { "x-typesafe-request-id": "ts-err-401" })),
      retry: { maxRetries: 0 },
    });
    const failingGameAgent = new JevGameAgent(failingAgent);
    await expect(failingGameAgent.act(observation)).rejects.toMatchObject({
      name: "ProviderRequestError",
      category: "authentication",
      status: 401,
      providerCall: {
        providerId: "jev",
        modelId: "jev",
        endpointFamily: "decisions",
        errorCategory: "authentication",
        httpAttemptCount: 1,
        requestIds: ["ts-err-401"],
      },
    });
    expect(failingGameAgent.lastProviderCalls?.[0]).toMatchObject({
      providerId: "jev",
      errorCategory: "authentication",
    });
    expect(JSON.stringify(failingGameAgent.lastProviderCalls)).not.toContain(FAKE_TYPESAFE_KEY);

    // Pre-aborted signal never invokes fetch
    const unusedFetch = vi.fn();
    const abortAgent = new JevAgent({ fetch: unusedFetch, retry: { maxRetries: 0 } });
    const controller = new AbortController();
    controller.abort();
    await expect(abortAgent.decide(makeSample("aborted"), controller.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "agent call aborted",
    });
    expect(unusedFetch).not.toHaveBeenCalled();
  });
});

describe("generic cache input token accounting in pricing.ts", () => {
  it("calculates inclusive and exclusive cached input tokens without provider-name hardcoding", async () => {
    const snapshot = parsePricingSnapshot(`
snapshotId: generic-accounting
asOf: 2026-09-22
currency: USD
models:
  laya-v1:
    inputPer1kTokens: 0.001
    outputPer1kTokens: 0.004
    cacheReadInputPer1kTokens: 0.0002
    cacheCreationInputPer1kTokens: 0.002
  kev-v1:
    inputPer1kTokens: 0.001
    outputPer1kTokens: 0.004
    cacheReadInputPer1kTokens: 0.0002
    cacheCreationInputPer1kTokens: 0.002
`);

    // Future provider using inclusive accounting (without pre-computing uncachedInputTokens)
    const inclusiveCall: ProviderCallRecord = {
      providerId: "laya",
      modelId: "laya-v1",
      model: "laya-v1",
      endpointFamily: "decisions",
      canonicalInputBytes: 120,
      latencyMs: 5,
      logicalCallCount: 1,
      httpAttemptCount: 1,
      retryCount: 0,
      usage: {
        inputTokenAccounting: "inclusive",
        inputTokens: 1_000,
        cachedInputTokens: 200,
        cacheCreationInputTokens: 100,
        outputTokens: 500,
      },
    };
    // Uncached: 700 * 0.001/1k = 0.0007
    // Cache read: 200 * 0.0002/1k = 0.00004
    // Cache creation: 100 * 0.002/1k = 0.0002
    // Output: 500 * 0.004/1k = 0.002
    // Total = 0.00294
    expect(resolveUncachedInputTokens(inclusiveCall.usage!)).toBe(700);
    expect(costPerDecisionUsd([inclusiveCall], snapshot, 1)).toBeCloseTo(0.00294, 10);
    expect(decisionRecordCostUsd({ agentId: "laya-v1", providerCalls: [inclusiveCall] }, snapshot)).toBeCloseTo(0.00294, 10);

    // Future provider using exclusive accounting (base input is separate from cache counters)
    const exclusiveCall: ProviderCallRecord = {
      providerId: "kev",
      modelId: "kev-v1",
      model: "kev-v1",
      endpointFamily: "decisions",
      canonicalInputBytes: 120,
      latencyMs: 5,
      logicalCallCount: 1,
      httpAttemptCount: 1,
      retryCount: 0,
      usage: {
        inputTokenAccounting: "exclusive",
        inputTokens: 1_000,
        cachedInputTokens: 200,
        cacheCreationInputTokens: 100,
        outputTokens: 500,
      },
    };
    // Base input: 1000 * 0.001/1k = 0.001
    // Cache read: 200 * 0.0002/1k = 0.00004
    // Cache creation: 100 * 0.002/1k = 0.0002
    // Output: 500 * 0.004/1k = 0.002
    // Total = 0.00324
    expect(resolveUncachedInputTokens(exclusiveCall.usage!)).toBe(1_000);
    expect(costPerDecisionUsd([exclusiveCall], snapshot, 1)).toBeCloseTo(0.00324, 10);

    // Explicit uncachedInputTokens always takes precedence regardless of providerId or accounting flag
    const explicitUncachedCall: ProviderCallRecord = {
      ...exclusiveCall,
      usage: {
        uncachedInputTokens: 600,
        inputTokenAccounting: "exclusive",
        inputTokens: 1_000,
        cachedInputTokens: 200,
        cacheCreationInputTokens: 100,
        outputTokens: 500,
      },
    };
    expect(resolveUncachedInputTokens(explicitUncachedCall.usage!)).toBe(600);
    expect(costPerDecisionUsd([explicitUncachedCall], snapshot, 1)).toBeCloseTo(0.00284, 10);

    // Verify pricing.example.yaml remains valid YAML
    const example = parsePricingSnapshot(await readFile("pricing.example.yaml", "utf8"), "pricing.example.yaml");
    expect(example.models["gemini-decision-1"]).toBeDefined();
    expect(example.models["gpt-6-luna"]).toBeDefined();
  });
});
