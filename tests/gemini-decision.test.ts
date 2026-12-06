import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GEMINI_DECISION_MODEL,
  GeminiDecisionAgent,
  resolveGeminiDecisionsEndpoint,
} from "../src/agents/gemini-decision.js";
import { createGameAgent, GeminiDecisionGameAgent, HybridGameAgent } from "../src/agents/game.js";
import { HybridAgent, parseHybridAgentSpec, runHybridDecision } from "../src/agents/hybrid.js";
import { createAgents } from "../src/agents/registry.js";
import { summarize } from "../src/benchmark/metrics.js";
import { runAgent } from "../src/benchmark/run.js";
import { parsePricingSnapshot } from "../src/providers/pricing.js";
import { createModelRegistry, loadModelRegistryFromYaml } from "../src/providers/registry.js";
import { redactLog } from "../src/server/health.js";
import { normalizeRunInput, RunManager } from "../src/server/run-manager.js";
import { RunStore } from "../src/server/run-store.js";
import { createWebServer } from "../src/server/server.js";
import type { AgentDecision, DecisionSample, GameAction, GameDecisionInput, GameObservation } from "../src/types.js";

const FAKE_GEMINI_KEY = "AIzaFakeGeminiSecretKeyForUnitTestsOnly123456";
const temporaryDirectories: string[] = [];

const sampleTwoChoices: DecisionSample = {
  id: "sample-001",
  state: {
    round: "E1",
    seat: "S",
    scores: [25000, 25000, 25000, 25000],
    hand: ["1m", "2m", "3m", "4p", "5p", "6p", "2s", "3s", "4s", "7s", "8s", "9s", "5z"],
    drawnTile: "9m",
    doraIndicators: ["4p"],
    discards: { E: [], S: [], W: [], N: [] },
  },
  legalActions: ["5z", "9m"],
  referenceAction: "5z",
};

const sampleSingleChoice: DecisionSample = {
  ...sampleTwoChoices,
  id: "sample-single",
  legalActions: ["5z"],
  referenceAction: "5z",
};

const gameActions: GameAction[] = [
  { id: "act-discard-5z", type: "dahai", mjai: { type: "dahai", actor: 0, pai: "P", tsumogiri: false } },
  { id: "act-pass", type: "none", mjai: { type: "none" } },
];

const gameInput: GameDecisionInput = {
  id: "game-1/0/0",
  state: { round: "E1", hand: ["1m", "2m", "5z"] },
  legalActions: gameActions,
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

describe("GeminiDecisionAgent", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", FAKE_GEMINI_KEY);
    vi.stubEnv("GEMINI_DECISION_MODEL", "");
    vi.stubEnv("GEMINI_DECISIONS_BASE_URL", "");
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await Promise.all(temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("resolves default and overridden Decisions API endpoints safely", () => {
    expect(resolveGeminiDecisionsEndpoint()).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(resolveGeminiDecisionsEndpoint("https://proxy.example.com")).toBe("https://proxy.example.com/v1beta/decisions");
    expect(resolveGeminiDecisionsEndpoint("https://proxy.example.com/v1beta/")).toBe("https://proxy.example.com/v1beta/decisions");
    expect(resolveGeminiDecisionsEndpoint("https://proxy.example.com/v1beta/decisions")).toBe("https://proxy.example.com/v1beta/decisions");
    expect(() => resolveGeminiDecisionsEndpoint("ftp://invalid.example.com")).toThrow(/http\(s\) URL/);
    expect(() => resolveGeminiDecisionsEndpoint("https://user:pass@example.com")).toThrow(/credentials/);
  });

  it("requires GEMINI_API_KEY at construction and during registry validation", () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    expect(() => new GeminiDecisionAgent()).toThrow(/GEMINI_API_KEY/);
    const registry = createModelRegistry();
    expect(() => registry.validateSelected(["gemini-decision"])).toThrow(/GEMINI_API_KEY/);
    expect(() => registry.validateSelected(["gemini-decision"], false)).not.toThrow();
  });

  it("sends a v1beta/decisions choice request for decide() and maps probabilities, confidence, and zero output tokens", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({
      answers: {
        discard: {
          type: "choice",
          choice: "5z",
          confidence: 0.92,
          probabilities: { "5z": 0.92, "9m": 0.08, unknown: 0.5 },
        },
      },
      usage: {
        total_tokens: 240,
        total_input_tokens: 240,
        input_tokens_by_modality: [{ modality: "text", tokens: 240 }],
        total_output_tokens: 0,
      },
    }, 200, { "x-request-id": "gemini-req-1" }));
    vi.stubGlobal("fetch", fetchMock);

    const agent = new GeminiDecisionAgent({ retry: { initialBackoffMs: 0, jitterMs: 0 } });
    const result = await agent.decide(sampleTwoChoices);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe(FAKE_GEMINI_KEY);
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe(DEFAULT_GEMINI_DECISION_MODEL);
    expect(typeof body.input).toBe("string");
    expect(body.questions.discard).toMatchObject({
      type: "choice",
      instructions: expect.any(String),
      criteria: {
        "5z": expect.stringContaining("5z"),
        "9m": expect.stringContaining("9m"),
      },
    });

    expect(result.action).toBe("5z");
    expect(result.confidence).toBe(0.92);
    expect(result.probabilities).toEqual({ "5z": 0.92, "9m": 0.08 });
    expect(result.usage).toEqual({ inputTokens: 240, outputTokens: 0 });
    expect(result.normalizedUsage).toMatchObject({
      uncachedInputTokens: 240,
      inputTokens: 240,
      outputTokens: 0,
      totalTokens: 240,
    });
    expect(result.providerCalls?.[0]).toMatchObject({
      providerId: "gemini",
      modelId: "gemini-decision",
      model: "gemini-decision-1",
      endpointFamily: "gemini-decisions",
      httpAttemptCount: 1,
      retryCount: 0,
      requestIds: ["gemini-req-1"],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_GEMINI_KEY);

    // Verify full benchmark metrics + pricing.example.yaml calculation
    const pricing = parsePricingSnapshot(await readFile("pricing.example.yaml", "utf8"));
    const records = await runAgent(agent, [sampleTwoChoices], 1);
    const summary = summarize(agent.id, records, pricing);
    expect(summary.legalActionRate).toBe(1);
    expect(summary.exactMatchRate).toBe(1);
    expect(summary.averageConfidence).toBeCloseTo(0.92, 6);
    expect(summary.referenceEce).toBeCloseTo(0.08, 6);
    expect(summary.brierScore).toBeCloseTo((0.92 - 1) ** 2 + 0.08 ** 2, 6);
    expect(summary.inputTokens).toBe(240);
    expect(summary.outputTokens).toBe(0);
    expect(summary.costPerDecisionUsd).toBeCloseTo((240 * 0.0001) / 1000, 10);
  });

  it("handles decideGame() and GeminiDecisionGameAgent with complete-game actions", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({
      answers: {
        gameAction: {
          type: "choice",
          choice: "act-discard-5z",
          confidence: 0.87,
          probabilities: { "act-discard-5z": 0.87, "act-pass": 0.13 },
        },
      },
      usage: {
        total_input_tokens: 310,
        total_output_tokens: 0,
        total_tokens: 310,
      },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const agent = new GeminiDecisionAgent({ model: "gemini-decision-1", retry: { initialBackoffMs: 0, jitterMs: 0 } });
    const decision = await agent.decideGame(gameInput);
    expect(decision.action).toBe("act-discard-5z");
    expect(decision.confidence).toBe(0.87);
    expect(decision.probabilities).toEqual({ "act-discard-5z": 0.87, "act-pass": 0.13 });
    expect(decision.usage).toEqual({ inputTokens: 310, outputTokens: 0 });

    const reqBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(reqBody.questions.gameAction.type).toBe("choice");
    expect(reqBody.questions.gameAction.criteria["act-discard-5z"]).toContain("type=dahai");
    expect(reqBody.questions.gameAction.criteria["act-pass"]).toContain("type=none");

    const gameAgent = new GeminiDecisionGameAgent(agent);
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
    expect(gameAgent.lastUsage).toEqual({ inputTokens: 310, outputTokens: 0 });
    expect(gameAgent.lastProviderCalls?.[0]?.model).toBe("gemini-decision-1");
    expect(gameAgent.lastDiagnostics).toMatchObject({
      confidence: 0.87,
      probabilities: { "act-discard-5z": 0.87, "act-pass": 0.13 },
    });
  });

  it("short-circuits without calling the API when legalActions.length === 1", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const agent = new GeminiDecisionAgent();
    const discardDecision = await agent.decide(sampleSingleChoice);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(discardDecision).toMatchObject({
      action: "5z",
      confidence: 1,
      probabilities: { "5z": 1 },
      usage: { inputTokens: 0, outputTokens: 0 },
      normalizedUsage: {
        uncachedInputTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      metadata: { shortCircuited: true, shortCircuitReason: "single-legal-action" },
    });
    expect(discardDecision.providerCalls?.[0]?.httpAttemptCount).toBe(0);

    const singleGameDecision = await agent.decideGame({
      ...gameInput,
      legalActions: [gameActions[0]!],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(singleGameDecision).toMatchObject({
      action: "act-discard-5z",
      confidence: 1,
      probabilities: { "act-discard-5z": 1 },
      usage: { inputTokens: 0, outputTokens: 0 },
    });

    const pricing = parsePricingSnapshot(await readFile("pricing.example.yaml", "utf8"));
    const records = await runAgent(agent, [sampleSingleChoice], 1);
    const summary = summarize(agent.id, records, pricing);
    expect(summary.legalActionRate).toBe(1);
    expect(summary.exactMatchRate).toBe(1);
    expect(summary.averageConfidence).toBe(1);
    expect(summary.referenceEce).toBe(0);
    expect(summary.brierScore).toBe(0);
    expect(summary.costPerDecisionUsd).toBe(0);
  });

  it("propagates API errors without leaking secrets and respects AbortSignal", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ error: { message: "Invalid API key", code: "UNAUTHENTICATED" } }, 401),
    );
    vi.stubGlobal("fetch", fetchMock);

    const agent = new GeminiDecisionAgent({ retry: { maxRetries: 1, initialBackoffMs: 0, jitterMs: 0 } });
    await expect(agent.decide(sampleTwoChoices)).rejects.toMatchObject({
      category: "authentication",
      status: 401,
      providerCall: { providerId: "gemini", errorCategory: "authentication", httpAttemptCount: 1 },
    });
    expect(JSON.stringify(agent.lastProviderCalls)).not.toContain(FAKE_GEMINI_KEY);

    // Pre-aborted signal never touches fetch
    fetchMock.mockClear();
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(agent.decide(sampleTwoChoices, preAborted.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "agent call aborted",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // In-flight abort rejects cleanly
    const inFlightController = new AbortController();
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      inFlightController.abort();
    })));
    await expect(agent.decide(sampleTwoChoices, inFlightController.signal)).rejects.toMatchObject({
      name: "AbortError",
      category: "aborted",
    });
  });

  it("supports gemini-decision as Hybrid primary for both non-escalation and escalation paths", async () => {
    const makePrimaryDecision = (action: string, confidence: number): AgentDecision => ({
      action,
      confidence,
      probabilities: { "5z": confidence, "9m": 1 - confidence },
      usage: { inputTokens: 200, outputTokens: 0 },
      normalizedUsage: { uncachedInputTokens: 200, inputTokens: 200, outputTokens: 0, totalTokens: 200 },
      providerCalls: [{
        providerId: "gemini",
        modelId: "gemini-decision",
        model: "gemini-decision-1",
        endpointFamily: "gemini-decisions",
        canonicalInputBytes: 128,
        latencyMs: 12,
        logicalCallCount: 1,
        httpAttemptCount: 1,
        retryCount: 0,
        usage: { uncachedInputTokens: 200, inputTokens: 200, outputTokens: 0, totalTokens: 200 },
      }],
    });
    const makeGptDecision = (action: string): AgentDecision => ({
      action,
      usage: { inputTokens: 150, outputTokens: 20 },
      providerCalls: [{
        providerId: "openai",
        modelId: "openai-luna",
        model: "gpt-5.6-luna",
        endpointFamily: "openai-responses",
        canonicalInputBytes: 128,
        latencyMs: 80,
        logicalCallCount: 1,
        httpAttemptCount: 1,
        retryCount: 0,
        usage: { uncachedInputTokens: 150, inputTokens: 150, outputTokens: 20, totalTokens: 170 },
      }],
    });

    // Non-escalation path
    let gptCalls = 0;
    const kept = await runHybridDecision(sampleTwoChoices, sampleTwoChoices.legalActions, 0.75, {
      primaryId: "gemini-decision",
      primary: async () => makePrimaryDecision("5z", 0.9),
      gpt: async () => { gptCalls += 1; return makeGptDecision("9m"); },
    });
    expect(gptCalls).toBe(0);
    expect(kept.action).toBe("5z");
    expect(kept.usage).toEqual({ inputTokens: 200, outputTokens: 0 });
    expect(kept.metadata).toMatchObject({
      hybrid: {
        primaryId: "gemini-decision",
        escalated: false,
        finalSource: "gemini-decision",
        finalAction: "5z",
      },
    });
    expect(kept.providerCalls).toHaveLength(1);

    // Escalation path
    const escalated = await runHybridDecision(sampleTwoChoices, sampleTwoChoices.legalActions, 0.75, {
      primaryId: "gemini-decision",
      primary: async () => makePrimaryDecision("9m", 0.4),
      gpt: async () => { gptCalls += 1; return makeGptDecision("5z"); },
    });
    expect(gptCalls).toBe(1);
    expect(escalated.action).toBe("5z");
    expect(escalated.usage).toEqual({ inputTokens: 350, outputTokens: 20 });
    expect(escalated.providerCalls).toHaveLength(2);
    expect(escalated.metadata).toMatchObject({
      hybrid: {
        primaryId: "gemini-decision",
        escalated: true,
        escalationReason: "below-threshold",
        finalSource: "gpt",
        finalAction: "5z",
      },
    });

    // Fallback to primary when GPT fails
    const fallback = await runHybridDecision(sampleTwoChoices, sampleTwoChoices.legalActions, 0.75, {
      primaryId: "gemini-decision",
      primary: async () => makePrimaryDecision("5z", 0.4),
      gpt: async () => { throw new Error("GPT outage"); },
    });
    expect(fallback.action).toBe("5z");
    expect(fallback.metadata).toMatchObject({
      hybrid: {
        primaryId: "gemini-decision",
        escalated: true,
        finalSource: "gemini-decision-fallback",
        finalAction: "5z",
      },
    });

    // HybridAgent & HybridGameAgent IDs and spec parsing
    expect(parseHybridAgentSpec("hybrid:gemini-decision")).toEqual({
      name: "hybrid",
      primary: "gemini-decision",
      explicitThreshold: false,
    });
    expect(parseHybridAgentSpec("hybrid:gemini-decision@0.40")).toEqual({
      name: "hybrid",
      primary: "gemini-decision",
      threshold: 0.4,
      explicitThreshold: true,
    });
    expect(() => parseHybridAgentSpec("hybrid:unknown@0.4")).toThrow(/Invalid hybrid primary/);

    const primaryAgent = new GeminiDecisionAgent();
    const fakeFallback = { id: "gpt", decide: async () => makeGptDecision("5z") };
    const hybridAgent = new HybridAgent(0.6, primaryAgent, fakeFallback, "gemini-decision");
    expect(hybridAgent.id).toBe("hybrid:gemini-decision@0.6");

    const hybridGameAgent = new HybridGameAgent(
      0.6,
      { decideGame: async () => makeGptDecision("act-discard-5z") },
      primaryAgent,
      "gemini-decision",
    );
    expect(hybridGameAgent.id).toBe("hybrid:gemini-decision@0.6");
  });

  it("integrates with CLI factories, registry, run normalization, log redaction, and GET /api/models without leaking secrets", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test-openai-secret");

    expect(() => loadModelRegistryFromYaml("models:\n  gemini-decision:\n    provider: openai\n    model: x")).toThrow(/reserved/);

    const agents = createAgents(["gemini-decision", "hybrid", "hybrid:gemini-decision@0.4"], 42, {
      hybridPrimary: "gemini-decision",
      hybridThreshold: 0.5,
    });
    expect(agents.map((a) => a.id)).toEqual([
      "gemini-decision",
      "hybrid:gemini-decision@0.5",
      "hybrid:gemini-decision@0.4",
    ]);

    const gameAgent = createGameAgent("gemini-decision", 42);
    expect(gameAgent.id).toBe("gemini-decision");
    const hybridGame = createGameAgent("hybrid", 42, { hybridPrimary: "gemini-decision", hybridThreshold: 0.35 });
    expect(hybridGame.id).toBe("hybrid:gemini-decision@0.35");

    expect(normalizeRunInput({
      type: "benchmark",
      config: { agents: "gemini-decision,hybrid", hybridPrimary: "gemini-decision" },
    }).config).toMatchObject({
      agents: ["gemini-decision", "hybrid"],
      hybridPrimary: "gemini-decision",
    });
    expect(() => normalizeRunInput({
      type: "tournament",
      config: { seats: "hybrid,random,random,random", hybridPrimary: "invalid" },
    })).toThrow(/Invalid hybrid primary/);

    expect(redactLog(`X-Goog-Api-Key: ${FAKE_GEMINI_KEY}\nkey=${FAKE_GEMINI_KEY}`)).not.toContain(FAKE_GEMINI_KEY);

    const root = await temporaryDirectory("gemini-web-");
    const store = new RunStore(join(root, "runs"));
    const manager = new RunManager(store, resolve("."));
    await manager.init();
    const server = createWebServer({ manager, projectRoot: resolve("."), port: 0 });
    const port = await server.listen();
    try {
      const origin = `http://127.0.0.1:${port}`;
      const configuredResponse = await (await fetch(`${origin}/api/models`)).json();
      expect(configuredResponse.models).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "gemini-decision",
          provider: "gemini",
          model: "gemini-decision-1",
          configured: true,
          availability: "available",
          adapter: "decisions",
        }),
      ]));
      const serialized = JSON.stringify(configuredResponse);
      expect(serialized).not.toContain(FAKE_GEMINI_KEY);
      expect(serialized).not.toMatch(/apiKeyEnv|baseUrl|headers|GEMINI_API_KEY|OPENAI_API_KEY/);

      vi.stubEnv("GEMINI_API_KEY", "");
      const missingResponse = await (await fetch(`${origin}/api/models`)).json();
      expect(missingResponse.models).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "gemini-decision",
          configured: false,
          availability: "missing-credentials",
        }),
      ]));
    } finally {
      await server.close();
    }
  });
});
