import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { join, resolve } from "node:path";
import type {
  GameAction,
  GameDecisionRecord,
  GameObservation,
  SeatGameResult,
  TournamentGameResult,
} from "../types.js";
import type { ProviderCallRecord } from "../providers/types.js";
import { canonicalJson } from "../mjai/tiles.js";
import { createGameAgent, type GameAgentFactoryOptions, type GameAgentWithMetadata } from "../agents/game.js";
import {
  AgentRateLimiterPool,
  createAbortError,
  validateRpm,
  type RateLimiter,
  type RateLimiterClock,
} from "../benchmark/rate-limit.js";
import {
  decisionAgentHybridSettings,
  decisionAgentTournamentMetadata,
} from "../agents/decision-registry.js";
import {
  DEFAULT_HYBRID_PRIMARY,
  DEFAULT_HYBRID_THRESHOLD,
  hybridAgentId,
  isHybridAgentSpec,
  isHybridPrimaryFallbackSource,
  parseHybridAgentSpec,
  validateHybridPrimary,
  type HybridPrimaryAgentId,
} from "../agents/hybrid.js";
import { mortalReferencePolicy, type MortalConfig } from "../agents/mortal.js";
import { aggregateTournament, renderTournamentMarkdown, type TournamentMetrics } from "./metrics.js";
import { extractGameOutcomes } from "./outcomes.js";
import { RiichiEnvBridge } from "../game/bridge.js";
import { inspectGameDecisionInput, LlmInputContractError, type GameInputDiagnostics } from "../game/input.js";
import type { LiveDecisionDiagnostics, TournamentEvent } from "../live/events.js";
import type { TournamentControl } from "../live/control.js";
import { ReplayRecorder } from "../replay/recorder.js";
import { createModelRegistry, type ModelRegistry } from "../providers/registry.js";
import type { PricingSnapshot } from "../providers/pricing.js";
import { ACTION_SCHEMA_VERSION, PROMPT_VERSION, USAGE_MAPPING_VERSION } from "../providers/prompt.js";

export interface TournamentOptions {
  seats: string[];
  games?: number;
  pairedRuns?: number;
  mode: string;
  rule: string;
  seed: number;
  seatPolicy: "rotate" | "fixed";
  out: string;
  timeoutMs: number;
  rpm?: number;
  agentRpm?: Readonly<Record<string, number>>;
  hybridThreshold?: number;
  hybridPrimary?: HybridPrimaryAgentId;
  hybridFallbackModel?: string;
  modelRegistry?: ModelRegistry;
  pricing?: PricingSnapshot;
  mortalConfig?: MortalConfig;
}

export interface TournamentObserver {
  emit(event: TournamentEvent): void;
}

export interface TournamentRuntime {
  observer?: TournamentObserver;
  control?: TournamentControl;
  clock?: RateLimiterClock;
  signal?: AbortSignal;
  createAgent?: (
    name: string,
    seed: number,
    options: GameAgentFactoryOptions,
  ) => GameAgentWithMetadata;
}

export interface ScheduledTournamentGame {
  index: number;
  gameId: string;
  seed: number;
  baseSeed: number;
  pairId: string;
  rotationIndex: number;
  seats: string[];
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fileToken(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_");
}

function effectiveHybridThreshold(options: TournamentOptions): number | undefined {
  return options.hybridThreshold ?? (options.seats.some((seat) => isHybridAgentSpec(seat)) ? DEFAULT_HYBRID_THRESHOLD : undefined);
}

function effectiveHybridPrimary(options: TournamentOptions): HybridPrimaryAgentId {
  return options.hybridPrimary ? validateHybridPrimary(options.hybridPrimary) : DEFAULT_HYBRID_PRIMARY;
}

interface HybridTournamentAgentMetadata {
  seat: number;
  requestedAgent: string;
  agentId: string;
  primaryId: HybridPrimaryAgentId;
  threshold: number;
  settingsSha256: string;
}

function hybridTournamentAgents(options: TournamentOptions): HybridTournamentAgentMetadata[] {
  const fallback = effectiveHybridThreshold(options) ?? DEFAULT_HYBRID_THRESHOLD;
  const defaultPrimary = effectiveHybridPrimary(options);
  const registry = options.modelRegistry ?? createModelRegistry();
  const fallbackModelId = options.hybridFallbackModel ?? "gpt";
  const fallbackModel = registry.resolve(fallbackModelId);
  return options.seats.flatMap((requestedAgent, seat) => {
    const spec = parseHybridAgentSpec(requestedAgent.trim());
    if (!spec) return [];
    const primaryId = spec.primary ?? defaultPrimary;
    const threshold = spec.threshold ?? fallback;
    const agentId = hybridAgentId(threshold, primaryId);
    const settings = {
      requestedAgent,
      agentId,
      primaryId,
      threshold,
      ...decisionAgentHybridSettings(primaryId),
      gptModel: fallbackModel.model,
      gptReasoningEffort: fallbackModel.reasoningEffort ?? "none",
      fallbackModelId,
      fallbackModelFingerprint: fallbackModel.fingerprint,
    };
    return [{ seat, requestedAgent, agentId, primaryId, threshold, settingsSha256: sha256(canonicalJson(settings)) }];
  });
}

export function rotateSeats(seats: string[], rotationIndex: number): string[] {
  if (!seats.length) return [];
  const offset = ((rotationIndex % seats.length) + seats.length) % seats.length;
  return seats.map((_, index) => seats[(index + offset) % seats.length]!);
}

function gameId(
  options: TournamentOptions,
  index: number,
  seats: string[],
  seed: number,
  baseSeed: number,
  pairId: string,
  rotationIndex: number,
): string {
  const registry = options.modelRegistry ?? createModelRegistry();
  const hasHybrid = seats.some((seat) => isHybridAgentSpec(seat));
  const hybridPrimary = hasHybrid ? effectiveHybridPrimary(options) : null;
  const hybridFallbackModel = hasHybrid
    ? options.hybridFallbackModel ?? "gpt"
    : null;
  const registryModels = [...new Set([
    ...seats.filter((seat) => registry.has(seat)),
    ...(hybridFallbackModel ? [hybridFallbackModel] : []),
  ])].sort().map((id) => {
    const model = registry.resolve(id);
    return { id, fingerprint: model.fingerprint };
  });
  const digest = sha256(canonicalJson({
    mode: options.mode,
    rule: options.rule,
    index,
    seed,
    baseSeed,
    pairId,
    rotationIndex,
    seats,
    hybridThreshold: effectiveHybridThreshold(options) ?? null,
    ...(hybridPrimary && hybridPrimary !== DEFAULT_HYBRID_PRIMARY ? { hybridPrimary } : {}),
    registryHash: registry.hash,
    registryModels,
    hybridFallbackModel,
  }));
  return `seed-${seed}-base-${baseSeed}-pair-${fileToken(pairId)}-rotation-${rotationIndex}-seats-${seats.map(fileToken).join("_")}-${digest}`;
}

export function buildTournamentSchedule(options: TournamentOptions): ScheduledTournamentGame[] {
  if (options.games !== undefined && options.pairedRuns !== undefined) {
    throw new Error("--games and --paired-runs are mutually exclusive");
  }
  const schedule: ScheduledTournamentGame[] = [];
  if (options.pairedRuns !== undefined) {
    for (let pairIndex = 0; pairIndex < options.pairedRuns; pairIndex += 1) {
      const baseSeed = options.seed + pairIndex;
      const pairId = `pair-${pairIndex}`;
      const seen = new Set<string>();
      for (let rotationIndex = 0; rotationIndex < options.seats.length; rotationIndex += 1) {
        const seats = rotateSeats(options.seats, rotationIndex);
        const key = seats.join(",");
        if (seen.has(key)) continue;
        seen.add(key);
        const index = schedule.length;
        schedule.push({
          index,
          seed: baseSeed,
          baseSeed,
          pairId,
          rotationIndex,
          seats,
          gameId: gameId(options, index, seats, baseSeed, baseSeed, pairId, rotationIndex),
        });
      }
    }
    return schedule;
  }

  const games = options.games ?? 1;
  for (let index = 0; index < games; index += 1) {
    const baseSeed = options.seed + index;
    const rotationIndex = options.seatPolicy === "rotate" ? index % options.seats.length : 0;
    const seats = rotateSeats(options.seats, options.seatPolicy === "rotate" ? index : 0);
    const pairId = `single-${index}`;
    schedule.push({
      index,
      seed: baseSeed,
      baseSeed,
      pairId,
      rotationIndex,
      seats,
      gameId: gameId(options, index, seats, baseSeed, baseSeed, pairId, rotationIndex),
    });
  }
  return schedule;
}

export type AgentCallTails = WeakMap<GameAgentWithMetadata, Promise<void>>;
export interface AgentCallResult {
  action: string;
  metadata: Record<string, unknown> | undefined;
  usage: { inputTokens?: number; outputTokens?: number } | undefined;
  providerCalls?: ProviderCallRecord[];
  diagnostics?: LiveDecisionDiagnostics | undefined;
}

export interface AgentCall<T> {
  promise: Promise<T>;
  /** Resolves when the underlying call has settled, including after cancel. */
  settled?: Promise<void>;
  cancel: () => void;
}

const CANCEL_SETTLE_TIMEOUT_MS = 50;

function abortedError(): Error {
  const error = new Error("agent call aborted");
  error.name = "AbortError";
  return error;
}

export function serializedAgentAct(
  agent: GameAgentWithMetadata,
  observation: GameObservation,
  tails: AgentCallTails,
): AgentCall<AgentCallResult> {
  let cancelled = false;
  let controller: AbortController | undefined;
  const previous = tails.get(agent) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => {
    if (cancelled) throw abortedError();
    controller = new AbortController();
    agent.lastMetadata = undefined;
    agent.lastUsage = undefined;
    agent.lastProviderCalls = undefined;
    agent.lastDiagnostics = undefined;
    return agent.act(observation, controller.signal).then((action) => {
      if (cancelled || controller?.signal.aborted) throw abortedError();
      return {
        action,
        metadata: agent.lastMetadata,
        usage: agent.lastUsage,
        ...(agent.lastProviderCalls ? { providerCalls: structuredClone(agent.lastProviderCalls) } : {}),
        ...(agent.lastDiagnostics ? { diagnostics: structuredClone(agent.lastDiagnostics) } : {}),
      };
    });
  });
  const settled = current.then(() => undefined, () => undefined);
  tails.set(agent, settled);
  return {
    promise: current,
    settled,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      controller?.abort();
      agent.cancel?.();
    },
  };
}

export function timeout<T>(call: AgentCall<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    call.cancel();
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      call.cancel();
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      call.cancel();
      const error = new Error(`agent exceeded ${timeoutMs}ms timeout`);
      error.name = "TimeoutError";
      reject(error);
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    call.promise.then((value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    }, (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
  });
}

async function waitForCancelledCall(call: AgentCall<unknown>): Promise<void> {
  if (!call.settled) return;
  await Promise.race([
    call.settled,
    new Promise<void>((resolve) => setTimeout(resolve, CANCEL_SETTLE_TIMEOUT_MS)),
  ]);
}

function fallbackAction(observation: GameObservation): GameAction {
  const pass = observation.legalActions.find((action) => action.type === "none");
  if (pass) return pass;
  const sorted = [...observation.legalActions].sort((left, right) => {
    const a = canonicalJson(left.mjai), b = canonicalJson(right.mjai);
    return (a < b ? -1 : a > b ? 1 : 0) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  });
  const first = sorted[0];
  if (!first) throw new Error(`player ${observation.player} has no legal action`);
  return first;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function hybridMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return objectValue(metadata?.hybrid);
}

function hybridProviderMetadata(
  metadata: Record<string, unknown> | undefined,
  provider: "primary" | "jev" | "gpt",
): Record<string, unknown> | undefined {
  const hybrid = hybridMetadata(metadata);
  if (!hybrid) return undefined;
  if (provider === "primary") return objectValue(hybrid.primary) ?? objectValue(hybrid.jev);
  return objectValue(hybrid[provider]);
}

function providerRetryCount(
  metadata: Record<string, unknown> | undefined,
  provider: "primary" | "jev" | "gpt",
): number {
  return numberValue(objectValue(hybridProviderMetadata(metadata, provider)?.metadata)?.retryCount);
}

function retryCountFromMetadata(metadata: Record<string, unknown> | undefined): number {
  const hybrid = hybridMetadata(metadata);
  if (hybrid) {
    return providerRetryCount(metadata, "primary") + providerRetryCount(metadata, "gpt");
  }
  return numberValue(metadata?.retryCount);
}

function providerTokenUsage(
  record: GameDecisionRecord,
  provider: "jev" | "gpt",
  token: "inputTokens" | "outputTokens",
): number {
  const providerRecord = hybridProviderMetadata(record.metadata, provider);
  const usage = objectValue(providerRecord?.usage);
  if (usage) return numberValue(usage[token]);
  if (provider === "jev" && record.agentId === "jev") return record[token] ?? 0;
  if (provider === "gpt" && record.agentId.startsWith("gpt:")) return record[token] ?? 0;
  return 0;
}

function isHybridEscalated(metadata: Record<string, unknown> | undefined): boolean {
  return hybridMetadata(metadata)?.escalated === true;
}

function isJevFallback(metadata: Record<string, unknown> | undefined): boolean {
  return isHybridPrimaryFallbackSource(hybridMetadata(metadata)?.finalSource);
}

function emitLive(observer: TournamentObserver | undefined, event: TournamentEvent): void {
  if (!observer) return;
  try {
    // The observer is deliberately outside the tournament's mutation graph.
    // Clone before crossing the boundary and isolate observer failures.
    observer.emit(structuredClone(event));
  } catch {
    // Live monitoring must never stop or alter a benchmark run.
  }
}

export interface DecideOptions {
  rateLimiter?: RateLimiter;
  signal?: AbortSignal;
}

export async function decide(
  observation: GameObservation,
  agent: GameAgentWithMetadata,
  timeoutMs: number,
  tails: AgentCallTails,
  options: DecideOptions = {},
): Promise<{ action: GameAction; record: GameDecisionRecord; diagnostics?: LiveDecisionDiagnostics }> {
  const { rateLimiter, signal } = options;
  if (signal?.aborted) throw createAbortError(signal.reason);

  let inputDiagnostics: GameInputDiagnostics = {
    decisionInputBytes: 0,
    stateBytes: 0,
    recentEventCount: 0,
  };
  let requestedActionId: string | undefined;
  let callMetadata: Record<string, unknown> | undefined;
  let callUsage: { inputTokens?: number; outputTokens?: number } | undefined;
  let callProviderCalls: ProviderCallRecord[] | undefined;
  let callDiagnostics: LiveDecisionDiagnostics | undefined;
  let error: string | undefined;
  let fallbackReason: string | undefined;
  let inputContractError: unknown;
  let call: AgentCall<AgentCallResult> | undefined;
  try {
    inputDiagnostics = inspectGameDecisionInput({
      id: `${observation.gameId}/${observation.turnIndex}/${observation.player}`,
      state: observation.state,
      legalActions: observation.legalActions,
    });
  } catch (reason) {
    inputContractError = reason;
    if (reason instanceof LlmInputContractError) inputDiagnostics = reason.diagnostics;
  }

  // Acquire the per-agent RPM slot BEFORE starting the latency clock or per-move timeout
  // so pacing delays do not distort latency metrics or trigger false timeouts.
  if (!inputContractError && rateLimiter) {
    await rateLimiter.acquire(signal);
  }
  if (signal?.aborted) throw createAbortError(signal.reason);

  // A contract failure can happen before serializedAgentAct starts the
  // provider. Clear per-call diagnostics so a previous turn is never copied
  // into this failed decision record.
  agent.lastMetadata = undefined;
  agent.lastUsage = undefined;
  agent.lastProviderCalls = undefined;
  agent.lastDiagnostics = undefined;

  const started = performance.now();
  try {
    if (inputContractError) throw inputContractError;
    call = serializedAgentAct(agent, observation, tails);
    const result = await timeout(call, timeoutMs, signal);
    requestedActionId = result.action;
    callMetadata = result.metadata;
    callUsage = result.usage;
    callProviderCalls = result.providerCalls;
    callDiagnostics = result.diagnostics;
  } catch (reason) {
    if (signal?.aborted) {
      if (call) {
        call.cancel();
        await waitForCancelledCall(call);
      }
      throw createAbortError(signal.reason);
    }
    if (reason instanceof Error && reason.name === "TimeoutError" && call) {
      await waitForCancelledCall(call);
    }
    error = reason instanceof Error ? reason.message : String(reason);
    fallbackReason = reason instanceof LlmInputContractError
      ? "llm-input-contract"
      : error.includes("timeout") ? "timeout" : "agent-error";
    callMetadata = agent.lastMetadata;
    callUsage = agent.lastUsage;
    callProviderCalls = agent.lastProviderCalls ? structuredClone(agent.lastProviderCalls) : undefined;
    callDiagnostics = agent.lastDiagnostics;
  }
  const latencyMs = performance.now() - started;
  const requested = requestedActionId ? observation.legalActions.find((action) => action.id === requestedActionId) : undefined;
  if (!requested && !fallbackReason) fallbackReason = "illegal-action";
  const applied = requested ?? fallbackAction(observation);
  const record: GameDecisionRecord = {
    gameId: observation.gameId,
    handIndex: observation.handIndex,
    turnIndex: observation.turnIndex,
    player: observation.player,
    agentId: agent.id,
    ...(requestedActionId ? { requestedActionId } : {}),
    appliedActionId: applied.id,
    ...(requested ? { requestedAction: requested.mjai } : {}),
    appliedAction: applied.mjai,
    isLegal: Boolean(requested),
    ...(fallbackReason ? { fallbackReason } : {}),
    latencyMs,
    decisionInputBytes: inputDiagnostics.decisionInputBytes,
    stateBytes: inputDiagnostics.stateBytes,
    recentEventCount: inputDiagnostics.recentEventCount,
    retryCount: retryCountFromMetadata(callMetadata),
    ...(callProviderCalls?.length ? { providerCalls: callProviderCalls } : {}),
    ...(callUsage && typeof callUsage.inputTokens === "number" ? { inputTokens: callUsage.inputTokens } : {}),
    ...(callUsage && typeof callUsage.outputTokens === "number" ? { outputTokens: callUsage.outputTokens } : {}),
    ...(callMetadata ? { metadata: callMetadata } : {}),
    ...(error ? { error } : {}),
  };
  return {
    action: applied,
    record,
    ...(callDiagnostics ? { diagnostics: callDiagnostics } : {}),
  };
}

function playerResult(
  seat: number,
  records: GameDecisionRecord[],
  outcomes: ReturnType<typeof extractGameOutcomes>,
  scores: number[],
  ranks: number[],
  agentId: string,
  game: ScheduledTournamentGame,
): SeatGameResult {
  const ownRecords = records.filter((record) => record.player === seat);
  const outcome = outcomes.seats[seat]!;
  const inputBytes = ownRecords.map((record) => record.decisionInputBytes);
  return {
    gameId: game.gameId,
    seed: game.seed,
    pairId: game.pairId,
    baseSeed: game.baseSeed,
    rotationIndex: game.rotationIndex,
    agentId,
    seat,
    score: scores[seat] ?? 0,
    rank: ranks[seat] ?? 0,
    handCount: outcomes.handCount,
    wins: outcome.wins,
    dealIns: outcome.dealIns,
    riichi: outcome.riichi,
    calls: outcome.calls,
    decisions: ownRecords.length,
    legalDecisions: ownRecords.filter((record) => record.isLegal).length,
    fallbackCount: ownRecords.filter((record) => Boolean(record.fallbackReason)).length,
    errorCount: ownRecords.filter((record) => Boolean(record.error)).length,
    latenciesMs: ownRecords.map((record) => record.latencyMs),
    decisionInputBytes: inputBytes,
    stateBytes: ownRecords.map((record) => record.stateBytes),
    retryCount: ownRecords.reduce((sum, record) => sum + record.retryCount, 0),
    escalationCount: ownRecords.filter((record) => isHybridEscalated(record.metadata)).length,
    jevFallbackCount: ownRecords.filter((record) => isJevFallback(record.metadata)).length,
    jevInputTokens: ownRecords.reduce((sum, record) => sum + providerTokenUsage(record, "jev", "inputTokens"), 0),
    jevOutputTokens: ownRecords.reduce((sum, record) => sum + providerTokenUsage(record, "jev", "outputTokens"), 0),
    gptInputTokens: ownRecords.reduce((sum, record) => sum + providerTokenUsage(record, "gpt", "inputTokens"), 0),
    gptOutputTokens: ownRecords.reduce((sum, record) => sum + providerTokenUsage(record, "gpt", "outputTokens"), 0),
    gptRetryCount: ownRecords.reduce((sum, record) => {
      const provider = hybridProviderMetadata(record.metadata, "gpt");
      return sum + (provider ? providerRetryCount(record.metadata, "gpt") : record.agentId.startsWith("gpt:") ? record.retryCount : 0);
    }, 0),
    inputTokens: ownRecords.reduce((sum, record) => sum + (record.inputTokens ?? 0), 0),
    outputTokens: ownRecords.reduce((sum, record) => sum + (record.outputTokens ?? 0), 0),
    ...(ownRecords.some((record) => record.providerCalls?.length)
      ? { providerCalls: ownRecords.flatMap((record) => record.providerCalls ?? []).map((call) => structuredClone(call)) }
      : {}),
    rawEventCounts: outcome.rawEventCounts,
  };
}

async function runGame(
  options: TournamentOptions,
  game: ScheduledTournamentGame,
  observer: TournamentObserver | undefined,
  totalGames: number,
  control: TournamentControl | undefined,
  rateLimiters: AgentRateLimiterPool,
  signal: AbortSignal | undefined,
  agentFactory: (name: string, seed: number, options: GameAgentFactoryOptions) => GameAgentWithMetadata,
): Promise<{ result: TournamentGameResult; records: GameDecisionRecord[]; events: unknown[] }> {
  if (signal?.aborted) throw createAbortError(signal.reason);
  const bridge = new RiichiEnvBridge();
  const agents: GameAgentWithMetadata[] = [];
  const seatRateLimiters: Array<RateLimiter | undefined> = [];
  const records: GameDecisionRecord[] = [];
  const agentCallTails: AgentCallTails = new WeakMap();
  let observations: GameObservation[] = [];
  let done = false;
  try {
    for (const [seat, name] of game.seats.entries()) {
      const agent = agentFactory(name, game.seed + seat, {
        ...(options.mortalConfig ? { mortalConfig: options.mortalConfig } : {}),
        ...(options.hybridThreshold !== undefined ? { hybridThreshold: options.hybridThreshold } : {}),
        ...(options.hybridPrimary ? { hybridPrimary: options.hybridPrimary } : {}),
        ...(options.hybridFallbackModel ? { hybridFallbackModel: options.hybridFallbackModel } : {}),
        ...(options.modelRegistry ? { modelRegistry: options.modelRegistry } : {}),
      });
      agents.push(agent);
      seatRateLimiters.push(rateLimiters.forAgent(agent.id, name.trim()));
    }
    await control?.enter("game-start");
    if (signal?.aborted) throw createAbortError(signal.reason);
    const started = await bridge.startGame({ gameId: game.gameId, mode: options.mode, rule: options.rule, seed: game.seed });
    ({ observations, done } = started);
    emitLive(observer, {
      schemaVersion: 1,
      type: "game:start",
      gameId: game.gameId,
      pairId: game.pairId,
      rotationIndex: game.rotationIndex,
      seed: game.seed,
      baseSeed: game.baseSeed,
      seats: [...game.seats],
      gameIndex: game.index,
      totalGames,
    });
    for (const event of started.events) {
      emitLive(observer, {
        schemaVersion: 1,
        type: "mjai",
        gameId: game.gameId,
        pairId: game.pairId,
        rotationIndex: game.rotationIndex,
        source: "bridge",
        event,
      });
    }
    control?.completePhase("game-start", done ? "game-end" : "decision-batch");
    let guard = 0;
    while (!done) {
      if (signal?.aborted) throw createAbortError(signal.reason);
      if (++guard > 20_000) throw new Error("RiichiEnv game exceeded the safety turn limit");
      if (!observations.length) throw new Error("RiichiEnv returned no pending observations before game end");
      await control?.enter("decision-batch");
      if (signal?.aborted) throw createAbortError(signal.reason);
      const decisions = await Promise.all(
        observations
          .slice()
          .sort((left, right) => left.player - right.player)
          .map(async (observation) => {
            const agent = agents[observation.player];
            if (!agent) throw new Error(`No agent for player ${observation.player}`);
            const rateLimiter = seatRateLimiters[observation.player];
            emitLive(observer, {
              schemaVersion: 1,
              type: "decision:start",
              gameId: game.gameId,
              pairId: game.pairId,
              rotationIndex: game.rotationIndex,
              handIndex: observation.handIndex,
              turnIndex: observation.turnIndex,
              player: observation.player,
              agentId: agent.id,
              observation: {
                state: observation.state,
                legalActions: observation.legalActions,
                newEvents: observation.newEvents,
              },
            });
            const decision = await decide(observation, agent, options.timeoutMs, agentCallTails, {
              ...(rateLimiter ? { rateLimiter } : {}),
              ...(signal ? { signal } : {}),
            });
            emitLive(observer, {
              schemaVersion: 1,
              type: "decision:end",
              gameId: game.gameId,
              pairId: game.pairId,
              rotationIndex: game.rotationIndex,
              handIndex: observation.handIndex,
              turnIndex: observation.turnIndex,
              player: observation.player,
              agentId: agent.id,
              ...(decision.record.requestedActionId ? { requestedActionId: decision.record.requestedActionId } : {}),
              appliedActionId: decision.record.appliedActionId,
              ...(decision.record.requestedAction ? { requestedAction: decision.record.requestedAction } : {}),
              appliedAction: decision.record.appliedAction,
              isLegal: decision.record.isLegal,
              ...(decision.record.fallbackReason ? { fallbackReason: decision.record.fallbackReason } : {}),
              latencyMs: decision.record.latencyMs,
              ...(decision.record.inputTokens !== undefined ? { inputTokens: decision.record.inputTokens } : {}),
              ...(decision.record.outputTokens !== undefined ? { outputTokens: decision.record.outputTokens } : {}),
              retryCount: decision.record.retryCount,
              ...(decision.record.error ? { error: decision.record.error } : {}),
              ...(decision.diagnostics ? { diagnostics: decision.diagnostics } : {}),
              ...(decision.record.metadata ? { metadata: decision.record.metadata } : {}),
            });
            return decision;
          }),
      );
      decisions.sort((left, right) => left.record.player - right.record.player);
      for (const decision of decisions) records.push(decision.record);
      const actions = new Map(decisions.map((decision) => [decision.record.player, decision.action]));
      control?.completePhase("decision-batch", "environment-step");
      await control?.enter("environment-step");
      if (signal?.aborted) throw createAbortError(signal.reason);
      const stepped = await bridge.step(actions);
      ({ observations, done } = stepped);
      for (const event of stepped.events) {
        emitLive(observer, {
          schemaVersion: 1,
          type: "mjai",
          gameId: game.gameId,
          pairId: game.pairId,
          rotationIndex: game.rotationIndex,
          source: "bridge",
          event,
        });
      }
      control?.completePhase("environment-step", done ? "game-end" : "decision-batch");
    }
    await control?.enter("game-end");
    const final = await bridge.finish();
    const outcomes = extractGameOutcomes(final.events);
    const players = game.seats.map((_, seat) => playerResult(
      seat,
      records,
      outcomes,
      final.scores,
      final.ranks,
      agents[seat]!.id,
      game,
    ));
    const result: TournamentGameResult = {
      gameId: game.gameId,
      seed: game.seed,
      baseSeed: game.baseSeed,
      pairId: game.pairId,
      rotationIndex: game.rotationIndex,
      seats: game.seats,
      scores: final.scores,
      ranks: final.ranks,
      handCount: outcomes.handCount,
      eventCounts: outcomes.eventCounts,
      players,
      errorCount: records.filter((record) => Boolean(record.error)).length,
    };
    emitLive(observer, {
      schemaVersion: 1,
      type: "game:end",
      gameId: game.gameId,
      pairId: game.pairId,
      rotationIndex: game.rotationIndex,
      seed: game.seed,
      baseSeed: game.baseSeed,
      seats: [...game.seats],
      scores: [...result.scores],
      ranks: [...result.ranks],
      handCount: result.handCount,
      errorCount: result.errorCount,
      result,
    });
    control?.completePhase("game-end", game.index + 1 < totalGames ? "game-start" : "tournament-end");
    return { result, records, events: final.events };
  } finally {
    await Promise.all(agents.map((agent) => agent.close?.()));
    bridge.close();
  }
}

function validateOptions(options: TournamentOptions): void {
  if (options.seats.length !== 4) throw new Error("--seats must contain exactly four agents");
  if (options.games !== undefined && (!Number.isInteger(options.games) || options.games < 1)) {
    throw new Error("--games must be a positive integer");
  }
  if (options.pairedRuns !== undefined && (!Number.isInteger(options.pairedRuns) || options.pairedRuns < 1)) {
    throw new Error("--paired-runs must be a positive integer");
  }
  if (options.games !== undefined && options.pairedRuns !== undefined) {
    throw new Error("--games and --paired-runs are mutually exclusive");
  }
  if (options.mode !== "4p-red-half" && options.mode !== "4p-red-single" && options.mode !== "4p-red-east") {
    throw new Error("v1 tournament supports four-player red modes only");
  }
  if (options.rule !== "tenhou") throw new Error("v1 tournament supports only --rule tenhou");
  if (options.seatPolicy !== "rotate" && options.seatPolicy !== "fixed") throw new Error("--seat-policy must be rotate or fixed");
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error("--timeout-ms must be positive");
  if (options.rpm !== undefined) validateRpm(options.rpm, "--rpm");
  if (options.agentRpm) {
    for (const [agentId, value] of Object.entries(options.agentRpm)) {
      validateRpm(value, `--agent-rpm (${agentId})`);
    }
  }
  if (options.hybridThreshold !== undefined && (!Number.isFinite(options.hybridThreshold) || options.hybridThreshold < 0 || options.hybridThreshold > 1)) {
    throw new Error("--hybrid-threshold must be a finite number between 0 and 1");
  }
  if (options.hybridPrimary !== undefined) validateHybridPrimary(options.hybridPrimary);
  for (const seat of options.seats) parseHybridAgentSpec(seat.trim());
}

function modelMetadata(options: TournamentOptions, mortalPolicy: Record<string, unknown> | undefined): Record<string, unknown> {
  const hybridThreshold = effectiveHybridThreshold(options);
  const hybridPrimary = effectiveHybridPrimary(options);
  const hybridAgents = hybridTournamentAgents(options);
  const registry = options.modelRegistry ?? createModelRegistry();
  const hasHybrid = options.seats.some((seat) => isHybridAgentSpec(seat));
  const selectedDecisionIds = [
    ...options.seats.map((seat) => seat.trim()),
    ...hybridAgents.map((agent) => agent.primaryId),
  ];
  const modelIds = [...new Set([
    ...options.seats.filter((seat) => registry.has(seat)),
    ...(hasHybrid ? [options.hybridFallbackModel ?? "gpt"] : []),
  ])];
  return {
    registryHash: registry.hash,
    promptVersion: PROMPT_VERSION,
    actionSchemaVersion: ACTION_SCHEMA_VERSION,
    usageMappingVersion: USAGE_MAPPING_VERSION,
    registryModels: registry.definitionsFor(modelIds),
    hybridPrimary,
    hybridFallbackModel: options.hybridFallbackModel ?? "gpt",
    providerIds: modelIds.map((id) => registry.resolve(id).provider),
    selectedModelIds: modelIds,
    ...decisionAgentTournamentMetadata(selectedDecisionIds),
    gpt: {
      model: process.env.OPENAI_MODEL ?? "gpt-5.6-luna",
      reasoningEffort: process.env.OPENAI_REASONING_EFFORT ?? "none",
    },
    ...(hybridThreshold !== undefined ? { hybridThreshold } : {}),
    ...(hybridAgents.length ? { hybridAgents } : {}),
    ...(mortalPolicy ? { mortal: mortalPolicy } : {}),
  };
}

export async function runTournament(options: TournamentOptions, runtime: TournamentRuntime = {}): Promise<void> {
  const modelRegistry = options.modelRegistry ?? createModelRegistry();
  const effectiveOptions: TournamentOptions = { ...options, modelRegistry };
  validateOptions(effectiveOptions);
  const hybridPrimary = effectiveHybridPrimary(effectiveOptions);
  const parsedHybrids = effectiveOptions.seats
    .map((seat) => parseHybridAgentSpec(seat.trim()))
    .filter((spec): spec is NonNullable<typeof spec> => spec !== undefined);
  const selectedIds = [
    ...effectiveOptions.seats,
    ...(parsedHybrids.length ? [effectiveOptions.hybridFallbackModel ?? "gpt"] : []),
    ...new Set(parsedHybrids.map((spec) => spec.primary ?? hybridPrimary)),
  ];
  // Resolve IDs and credentials before constructing RiichiEnvBridge in runGame.
  if (!runtime.createAgent) {
    modelRegistry.validateSelected(selectedIds);
  }
  const agentFactory = runtime.createAgent ?? createGameAgent;
  const rateLimiters = new AgentRateLimiterPool({
    ...(effectiveOptions.rpm !== undefined ? { rpm: effectiveOptions.rpm } : {}),
    ...(effectiveOptions.agentRpm ? { agentRpm: effectiveOptions.agentRpm } : {}),
    ...(runtime.clock ? { clock: runtime.clock } : {}),
  });
  const normalizedAgentRpm = effectiveOptions.agentRpm && Object.keys(effectiveOptions.agentRpm).length > 0
    ? Object.fromEntries(Object.entries(effectiveOptions.agentRpm).sort(([left], [right]) => left.localeCompare(right)))
    : undefined;
  const schedule = buildTournamentSchedule(effectiveOptions);
  const output = resolve(effectiveOptions.out);
  const replay = new ReplayRecorder(output);
  const observer: TournamentObserver = {
    emit: (event) => {
      replay.record(event);
      emitLive(runtime.observer, event);
    },
  };
  const totalGames = schedule.length;
  emitLive(observer, {
    schemaVersion: 1,
    type: "tournament:start",
    totalGames,
    settings: {
      mode: effectiveOptions.mode,
      rule: effectiveOptions.rule,
      seed: effectiveOptions.seed,
      seatPolicy: effectiveOptions.pairedRuns !== undefined ? "rotate" : effectiveOptions.seatPolicy,
      requestedSeats: [...effectiveOptions.seats],
      timeoutMs: effectiveOptions.timeoutMs,
      pairedRuns: effectiveOptions.pairedRuns ?? null,
      registryHash: modelRegistry.hash,
      ...(effectiveOptions.rpm !== undefined ? { rpm: effectiveOptions.rpm } : {}),
      ...(normalizedAgentRpm ? { agentRpm: { ...normalizedAgentRpm } } : {}),
    },
    schedule: schedule.map(({ index, gameId, seed, baseSeed, pairId, rotationIndex, seats }) => ({
      index,
      gameId,
      seed,
      baseSeed,
      pairId,
      rotationIndex,
      seats: [...seats],
    })),
  });
  let completedGames = 0;
  try {
    await mkdir(join(output, "games"), { recursive: true });
    const allResults: TournamentGameResult[] = [];
    const allRecords: GameDecisionRecord[] = [];
    for (const game of schedule) {
      if (runtime.signal?.aborted) throw createAbortError(runtime.signal.reason);
      const finished = await runGame(
        effectiveOptions,
        game,
        observer,
        totalGames,
        runtime.control,
        rateLimiters,
        runtime.signal,
        agentFactory,
      );
      allResults.push(finished.result);
      allRecords.push(...finished.records);
      const eventLines = finished.events.map((event) => JSON.stringify(event)).join("\n") + "\n";
      await writeFile(join(output, "games", `${finished.result.gameId}.mjai.jsonl`), eventLines);
      completedGames += 1;
      emitLive(observer, {
        schemaVersion: 1,
        type: "tournament:progress",
        completedGames,
        totalGames,
        gameId: game.gameId,
        pairId: game.pairId,
        rotationIndex: game.rotationIndex,
      });
      console.log(`Finished game ${game.index + 1}/${schedule.length}: ${finished.result.gameId}`);
    }

    await runtime.control?.enter("tournament-end");
    const metrics: TournamentMetrics = aggregateTournament(allResults, allRecords, effectiveOptions.pricing);
    const mortalPolicy = effectiveOptions.mortalConfig
      ? await mortalReferencePolicy(effectiveOptions.mortalConfig) as unknown as Record<string, unknown>
      : undefined;
    const hybridThreshold = effectiveHybridThreshold(effectiveOptions);
    const settings = {
      schedule: effectiveOptions.pairedRuns !== undefined ? "paired" : "games",
      games: schedule.length,
      pairedRuns: effectiveOptions.pairedRuns ?? null,
      mode: effectiveOptions.mode,
      rule: effectiveOptions.rule,
      seed: effectiveOptions.seed,
      seatPolicy: effectiveOptions.pairedRuns !== undefined ? "rotate" : effectiveOptions.seatPolicy,
      timeoutMs: effectiveOptions.timeoutMs,
      requestedSeats: effectiveOptions.seats,
      registryHash: modelRegistry.hash,
      pricingSnapshot: effectiveOptions.pricing ? {
        snapshotId: effectiveOptions.pricing.snapshotId,
        asOf: effectiveOptions.pricing.asOf,
        currency: effectiveOptions.pricing.currency,
        sha256: effectiveOptions.pricing.sha256,
      } : null,
      ...(effectiveOptions.rpm !== undefined ? { rpm: effectiveOptions.rpm } : {}),
      ...(normalizedAgentRpm ? { agentRpm: { ...normalizedAgentRpm } } : {}),
      ...(hybridThreshold !== undefined ? { hybridThreshold } : {}),
      ...(hybridTournamentAgents(options).length ? { hybridAgents: hybridTournamentAgents(options) } : {}),
    };
    const dependencies = { riichienv: "0.4.10", node: process.version };
    const models = modelMetadata(effectiveOptions, mortalPolicy);
    const seedSchedule = schedule.map(({ index, gameId: id, seed, baseSeed, pairId, rotationIndex, seats }) => ({
      index,
      gameId: id,
      seed,
      baseSeed,
      pairId,
      rotationIndex,
      seats,
    }));
    const benchmarkConfig = {
      settings,
      dependencies,
      models,
      seedSchedule,
      pricingSnapshot: effectiveOptions.pricing ?? null,
    };
    const configSha256 = sha256(canonicalJson(benchmarkConfig));
    const summary = {
      version: 3,
      ...benchmarkConfig,
      configSha256,
      games: allResults,
      metrics,
      errorCount: allResults.reduce((sum, game) => sum + game.errorCount, 0),
    };
    await writeFile(join(output, "tournament.json"), `${JSON.stringify(summary, null, 2)}\n`);
    await writeFile(join(output, "games.jsonl"), allResults.map((result) => JSON.stringify(result)).join("\n") + "\n");
    await writeFile(join(output, "decisions.jsonl"), allRecords.map((record) => JSON.stringify(record)).join("\n") + "\n");
    await writeFile(join(output, "tournament.md"), `${renderTournamentMarkdown(metrics)}\n\n## Reproduction\n\nConfiguration SHA-256: \`${configSha256}\`\n`);
    emitLive(observer, {
      schemaVersion: 1,
      type: "tournament:end",
      completedGames,
      totalGames,
      errorCount: summary.errorCount,
    });
    await replay.finalize({
      status: "complete",
      configSha256,
      results: allResults,
    });
    runtime.control?.completePhase("tournament-end", null);
    runtime.control?.finish();
  } catch (error) {
    runtime.control?.fail();
    emitLive(observer, {
      schemaVersion: 1,
      type: "tournament:error",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error ? { errorName: error.name } : {}),
      completedGames,
      totalGames,
    });
    await replay.finalize({
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => undefined);
    throw error;
  }
}
