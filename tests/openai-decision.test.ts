import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OPENAI_DECISION_MODEL,
  OpenAiDecisionAgent,
  resolveOpenAiDecisionsEndpoint,
} from "../src/agents/openai-decision.js";
import { createGameAgent, HybridGameAgent, OpenAiDecisionGameAgent } from "../src/agents/game.js";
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

const FAKE_OPENAI_KEY = "sk-FakeOpenAiSecretKeyForUnitTestsOnly123456";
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

describe("OpenAiDecisionAgent", () => {
  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", FAKE_OPENAI_KEY);
    vi.stubEnv("OPENAI_DECISION_MODEL", "");
    vi.stubEnv("OPENAI_DECISIONS_BASE_URL", "");
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await Promise.all(temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("resolves default and overridden Decisions API endpoints safely", () => {
    expect(resolveOpenAiDecisionsEndpoint()).toBe("https://api.openai.com/v1/decisions");
    expect(resolveOpenAiDecisionsEndpoint("https://api.openai.com")).toBe("https://api.openai.com/v1/decisions");
    expect(resolveOpenAiDecisionsEndpoint("https://proxy.example.com")).toBe("https://proxy.example.com/v1/decisions");
    expect(resolveOpenAiDecisionsEndpoint("https://proxy.example.com/v1/")).toBe("https://proxy.example.com/v1/decisions");
    expect(resolveOpenAiDecisionsEndpoint("https://proxy.example.com/v1/decisions")).toBe("https://proxy.example.com/v1/decisions");
    expect(() => resolveOpenAiDecisionsEndpoint("ftp://invalid.example.com")).toThrow(/http\(s\) URL/);
    expect(() => resolveOpenAiDecisionsEndpoint("https://user:pass@example.com")).toThrow(/credentials/);
  });

  it("requires OPENAI_API_KEY at construction and during registry validation", () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(() => new OpenAiDecisionAgent()).toThrow(/OPENAI_API_KEY/);
    const registry = createModelRegistry();
    expect(() => registry.validateSelected(["openai-decision"])).toThrow(/OPENAI_API_KEY/);
    expect(() => registry.validateSelected(["openai-decision"], false)).not.toThrow();
  });

  it("sends a v1/decisions choice request for decide() and maps probabilities, confidence, cached input, and zero output tokens", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({
      model: "gpt-6-luna",
      answers: [
        {
          type: "choice",
          name: "discard",
          choice: "5z",
          confidence: 0.91,
          probabilities: [
            { value: "5z", probability: 0.91 },
            { value: "9m", probability: 0.09 },
            { value: "unknown", probability: 0.5 },
          ],
        },
      ],
      usage: {
        input_tokens: 240,
        input_tokens_details: {
          cached_tokens: 40,
          cache_write_tokens: 0,
        },
        output_tokens: 0,
        output_tokens_details: {
          reasoning_tokens: 0,
        },
        total_tokens: 240,
      },
    }, 200, { "x-request-id": "openai-req-1" }));
    vi.stubGlobal("fetch", fetchMock);

    const agent = new OpenAiDecisionAgent({ retry: { initialBackoffMs: 0, jitterMs: 0 } });
    const result = await agent.decide(sampleTwoChoices);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/decisions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_OPENAI_KEY}`);
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe(DEFAULT_OPENAI_DECISION_MODEL);
    expect(typeof body.input).toBe("string");
    expect(body.questions).toEqual([
      {
        type: "choice",
        name: "discard",
        instructions: expect.any(String),
        choices: [
          { value: "5z", description: expect.stringContaining("5z") },
          { value: "9m", description: expect.stringContaining("9m") },
        ],
      },
    ]);

    expect(result.action).toBe("5z");
    expect(result.confidence).toBe(0.91);
    expect(result.probabilities).toEqual({ "5z": 0.91, "9m": 0.09 });
    expect(result.usage).toEqual({ inputTokens: 240, outputTokens: 0 });
    expect(result.normalizedUsage).toMatchObject({
      uncachedInputTokens: 200,
      inputTokens: 240,
      cachedInputTokens: 40,
      outputTokens: 0,
      totalTokens: 240,
    });
    expect(result.providerCalls?.[0]).toMatchObject({
      providerId: "openai",
      modelId: "openai-decision",
      model: "gpt-6-luna",
      endpointFamily: "openai-decisions",
      httpAttemptCount: 1,
      retryCount: 0,
      requestIds: ["openai-req-1"],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_OPENAI_KEY);

    // Verify full benchmark metrics + pricing.example.yaml calculation with cached input discount
    const pricing = parsePricingSnapshot(await readFile("pricing.example.yaml", "utf8"));
    const records = await runAgent(agent, [sampleTwoChoices], 1);
    const summary = summarize(agent.id, records, pricing);
    expect(summary.legalActionRate).toBe(1);
    expect(summary.exactMatchRate).toBe(1);
    expect(summary.averageConfidence).toBeCloseTo(0.91, 6);
    expect(summary.referenceEce).toBeCloseTo(0.09, 6);
    expect(summary.brierScore).toBeCloseTo((0.91 - 1) ** 2 + 0.09 ** 2, 6);
    expect(summary.inputTokens).toBe(240);
    expect(summary.cachedInputTokens).toBe(40);
    expect(summary.outputTokens).toBe(0);
    expect(summary.costPerDecisionUsd).toBeCloseTo((200 * 0.0001 + 40 * 0.00001) / 1000, 10);
  });

  it("handles decideGame() and OpenAiDecisionGameAgent with complete-game actions", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({
      model: "gpt-6-luna",
      answers: [
        {
          type: "choice",
          name: "gameAction",
          choice: "act-discard-5z",
          confidence: 0.88,
          probabilities: [
            { value: "act-discard-5z", probability: 0.88 },
            { value: "act-pass", probability: 0.12 },
          ],
        },
      ],
      usage: {
        input_tokens: 310,
        input_tokens_details: {
          cached_tokens: 100,
          cache_write_tokens: 0,
        },
        output_tokens: 0,
        output_tokens_details: {
          reasoning_tokens: 0,
        },
        total_tokens: 310,
      },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const agent = new OpenAiDecisionAgent({ model: "gpt-6-luna", retry: { initialBackoffMs: 0, jitterMs: 0 } });
    const decision = await agent.decideGame(gameInput);
    expect(decision.action).toBe("act-discard-5z");
    expect(decision.confidence).toBe(0.88);
    expect(decision.probabilities).toEqual({ "act-discard-5z": 0.88, "act-pass": 0.12 });
    expect(decision.usage).toEqual({ inputTokens: 310, outputTokens: 0 });
    expect(decision.normalizedUsage).toMatchObject({
      uncachedInputTokens: 210,
      inputTokens: 310,
      cachedInputTokens: 100,
      outputTokens: 0,
      totalTokens: 310,
    });

    const reqBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(reqBody.questions[0]).toMatchObject({
      type: "choice",
      name: "gameAction",
      choices: [
        { value: "act-discard-5z", description: expect.stringContaining("type=dahai") },
        { value: "act-pass", description: expect.stringContaining("type=none") },
      ],
    });

    const gameAgent = new OpenAiDecisionGameAgent(agent);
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
    expect(gameAgent.lastProviderCalls?.[0]?.model).toBe("gpt-6-luna");
    expect(gameAgent.lastDiagnostics).toMatchObject({
      confidence: 0.88,
      probabilities: { "act-discard-5z": 0.88, "act-pass": 0.12 },
    });
  });

  it("short-circuits without calling the API when legalActions.length === 1", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const agent = new OpenAiDecisionAgent();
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

  it("propagates API errors and refusals without leaking secrets and respects AbortSignal", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ error: { message: "Incorrect API key provided", code: "invalid_api_key" } }, 401),
    );
    vi.stubGlobal("fetch", fetchMock);

    const agent = new OpenAiDecisionAgent({ retry: { maxRetries: 1, initialBackoffMs: 0, jitterMs: 0 } });
    await expect(agent.decide(sampleTwoChoices)).rejects.toMatchObject({
      category: "authentication",
      status: 401,
      providerCall: { providerId: "openai", errorCategory: "authentication", httpAttemptCount: 1 },
    });
    expect(JSON.stringify(agent.lastProviderCalls)).not.toContain(FAKE_OPENAI_KEY);

    // Refusal answer rejects with invalid-response category
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      jsonResponse({
        model: "gpt-6-luna",
        answers: [{ type: "refusal", name: "discard" }],
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 100,
        },
      }),
    ));
    await expect(agent.decide(sampleTwoChoices)).rejects.toMatchObject({
      category: "invalid-response",
      message: expect.stringContaining("refused"),
    });

    // Pre-aborted signal never touches fetch
    const unusedFetch = vi.fn();
    vi.stubGlobal("fetch", unusedFetch);
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(agent.decide(sampleTwoChoices, preAborted.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "agent call aborted",
    });
    expect(unusedFetch).not.toHaveBeenCalled();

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

  it("supports openai-decision as Hybrid primary for both non-escalation and escalation paths", async () => {
    const makePrimaryDecision = (action: string, confidence: number): AgentDecision => ({
      action,
      confidence,
      probabilities: { "5z": confidence, "9m": 1 - confidence },
      usage: { inputTokens: 200, outputTokens: 0 },
      normalizedUsage: { uncachedInputTokens: 200, inputTokens: 200, outputTokens: 0, totalTokens: 200 },
      providerCalls: [{
        providerId: "openai",
        modelId: "openai-decision",
        model: "gpt-6-luna",
        endpointFamily: "openai-decisions",
        canonicalInputBytes: 128,
        latencyMs: 10,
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
      primaryId: "openai-decision",
      primary: async () => makePrimaryDecision("5z", 0.9),
      gpt: async () => { gptCalls += 1; return makeGptDecision("9m"); },
    });
    expect(gptCalls).toBe(0);
    expect(kept.action).toBe("5z");
    expect(kept.usage).toEqual({ inputTokens: 200, outputTokens: 0 });
    expect(kept.metadata).toMatchObject({
      hybrid: {
        primaryId: "openai-decision",
        escalated: false,
        finalSource: "openai-decision",
        finalAction: "5z",
      },
    });
    expect(kept.providerCalls).toHaveLength(1);

    // Escalation path
    const escalated = await runHybridDecision(sampleTwoChoices, sampleTwoChoices.legalActions, 0.75, {
      primaryId: "openai-decision",
      primary: async () => makePrimaryDecision("9m", 0.4),
      gpt: async () => { gptCalls += 1; return makeGptDecision("5z"); },
    });
    expect(gptCalls).toBe(1);
    expect(escalated.action).toBe("5z");
    expect(escalated.usage).toEqual({ inputTokens: 350, outputTokens: 20 });
    expect(escalated.providerCalls).toHaveLength(2);
    expect(escalated.metadata).toMatchObject({
      hybrid: {
        primaryId: "openai-decision",
        escalated: true,
        escalationReason: "below-threshold",
        finalSource: "gpt",
        finalAction: "5z",
      },
    });

    // Fallback to primary when GPT fails
    const fallback = await runHybridDecision(sampleTwoChoices, sampleTwoChoices.legalActions, 0.75, {
      primaryId: "openai-decision",
      primary: async () => makePrimaryDecision("5z", 0.4),
      gpt: async () => { throw new Error("GPT outage"); },
    });
    expect(fallback.action).toBe("5z");
    expect(fallback.metadata).toMatchObject({
      hybrid: {
        primaryId: "openai-decision",
        escalated: true,
        finalSource: "openai-decision-fallback",
        finalAction: "5z",
      },
    });

    // HybridAgent & HybridGameAgent IDs and spec parsing
    expect(parseHybridAgentSpec("hybrid:openai-decision")).toEqual({
      name: "hybrid",
      primary: "openai-decision",
      explicitThreshold: false,
    });
    expect(parseHybridAgentSpec("hybrid:openai-decision@0.40")).toEqual({
      name: "hybrid",
      primary: "openai-decision",
      threshold: 0.4,
      explicitThreshold: true,
    });
    expect(() => parseHybridAgentSpec("hybrid:unknown@0.4")).toThrow(/Invalid hybrid primary/);

    const primaryAgent = new OpenAiDecisionAgent();
    const fakeFallback = { id: "gpt", decide: async () => makeGptDecision("5z") };
    const hybridAgent = new HybridAgent(0.6, primaryAgent, fakeFallback, "openai-decision");
    expect(hybridAgent.id).toBe("hybrid:openai-decision@0.6");

    const hybridGameAgent = new HybridGameAgent(
      0.6,
      { decideGame: async () => makeGptDecision("act-discard-5z") },
      primaryAgent,
      "openai-decision",
    );
    expect(hybridGameAgent.id).toBe("hybrid:openai-decision@0.6");
  });

  it("integrates with CLI factories, registry, run normalization, log redaction, and GET /api/models without leaking secrets", async () => {
    expect(() => loadModelRegistryFromYaml("models:\n  openai-decision:\n    provider: openai\n    model: x")).toThrow(/reserved/);

    const agents = createAgents(["openai-decision", "hybrid", "hybrid:openai-decision@0.4"], 42, {
      hybridPrimary: "openai-decision",
      hybridThreshold: 0.5,
    });
    expect(agents.map((a) => a.id)).toEqual([
      "openai-decision",
      "hybrid:openai-decision@0.5",
      "hybrid:openai-decision@0.4",
    ]);

    const gameAgent = createGameAgent("openai-decision", 42);
    expect(gameAgent.id).toBe("openai-decision");
    const hybridGame = createGameAgent("hybrid", 42, { hybridPrimary: "openai-decision", hybridThreshold: 0.35 });
    expect(hybridGame.id).toBe("hybrid:openai-decision@0.35");

    expect(normalizeRunInput({
      type: "benchmark",
      config: { agents: "openai-decision,hybrid", hybridPrimary: "openai-decision" },
    }).config).toMatchObject({
      agents: ["openai-decision", "hybrid"],
      hybridPrimary: "openai-decision",
    });
    expect(() => normalizeRunInput({
      type: "tournament",
      config: { seats: "hybrid,random,random,random", hybridPrimary: "invalid" },
    })).toThrow(/Invalid hybrid primary/);

    expect(redactLog(`Authorization: Bearer ${FAKE_OPENAI_KEY}\nkey=${FAKE_OPENAI_KEY}`)).not.toContain(FAKE_OPENAI_KEY);

    const root = await temporaryDirectory("openai-decision-web-");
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
          id: "openai-decision",
          provider: "openai",
          model: "gpt-6-luna",
          configured: true,
          availability: "available",
          adapter: "decisions",
        }),
      ]));
      const serialized = JSON.stringify(configuredResponse);
      expect(serialized).not.toContain(FAKE_OPENAI_KEY);
      expect(serialized).not.toMatch(/apiKeyEnv|baseUrl|headers|GEMINI_API_KEY|OPENAI_API_KEY/);

      vi.stubEnv("OPENAI_API_KEY", "");
      const missingResponse = await (await fetch(`${origin}/api/models`)).json();
      expect(missingResponse.models).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "openai-decision",
          configured: false,
          availability: "missing-credentials",
        }),
      ]));
    } finally {
      await server.close();
    }
  });
});
