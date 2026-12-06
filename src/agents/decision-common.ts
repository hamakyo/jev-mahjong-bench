import { performance } from "node:perf_hooks";
import type { GameAgentWithMetadata, MahjongAgent } from "./agent.js";
import type { LiveDecisionDiagnostics } from "../live/events.js";
import type {
  AgentDecision,
  DecisionSample,
  GameAction,
  GameDecisionInput,
  GameObservation,
  TokenUsage,
} from "../types.js";
import { canonicalJson } from "../mjai/tiles.js";
import { inspectGameDecisionInput } from "../game/input.js";
import {
  ProviderHttpError,
  type HttpAttemptMetadata,
} from "../providers/http.js";
import {
  ProviderRequestError,
  type NormalizedUsage,
  type ProviderCallRecord,
  type ProviderErrorCategory,
} from "../providers/types.js";

export const DISCARD_DECISION_INSTRUCTIONS =
  "Which legal tile should the player discard now to maximize riichi-mahjong playing strength?";

export const GAME_DECISION_INSTRUCTIONS =
  "Choose exactly one legal MJAI operation for this complete riichi-mahjong turn. The option id is an identifier; use the operation type and MJAI payload to make the decision. It may be a discard, call, riichi, win, draw, abortive draw, pass, or other legal operation.";

export interface DecisionOption {
  actionId: string;
  description: string;
}

export interface DecisionProviderIdentity {
  agentId: string;
  providerId: string;
  /** Safe provider label exposed in metadata (defaults to `providerId`). */
  provider?: string;
  model: string;
  endpointFamily: string;
}

/**
 * Common interface implemented by decision-specialized providers
 * (`jev`, `gemini-decision`, `openai-decision`, and future Decision APIs).
 */
export interface DecisionMahjongAgent extends MahjongAgent {
  readonly id: string;
  readonly model: string;
  lastProviderCalls?: ProviderCallRecord[] | undefined;
  decide(sample: DecisionSample, signal?: AbortSignal): Promise<AgentDecision>;
  decideGame(input: GameDecisionInput, signal?: AbortSignal): Promise<AgentDecision>;
}

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function createAbortError(): Error {
  const error = new Error("agent call aborted");
  error.name = "AbortError";
  return error;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

export function metadataFromError(error: unknown): Record<string, unknown> | undefined {
  const obj = asObject(error);
  return obj ? asObject(obj.metadata) : undefined;
}

export function zeroDecisionUsage(): { usage: TokenUsage; normalizedUsage: NormalizedUsage } {
  return {
    usage: { inputTokens: 0, outputTokens: 0 },
    normalizedUsage: {
      uncachedInputTokens: 0,
      inputTokenAccounting: "inclusive",
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
  };
}

export function resolveDecisionsEndpoint(
  baseUrl: string | undefined,
  envVarName: string,
  defaultBaseUrl: string,
  versionSegment: string,
): string {
  const raw = baseUrl !== undefined
    ? baseUrl.trim()
    : (process.env[envVarName]?.trim() || defaultBaseUrl);
  if (!raw) throw new Error(`${envVarName} must be a non-empty http(s) URL`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${envVarName} must be an absolute http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${envVarName} must be an absolute http(s) URL`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${envVarName} must not contain credentials`);
  }
  const normalized = raw.replace(/\/+$/, "");
  if (normalized.endsWith("/decisions")) return normalized;
  if (normalized.endsWith(`/${versionSegment}`)) return `${normalized}/decisions`;
  return `${normalized}/${versionSegment}/decisions`;
}

export function buildDiscardDecisionOptions(legalActions: readonly string[]): DecisionOption[] {
  const seen = new Set<string>();
  const options: DecisionOption[] = [];
  for (const action of legalActions) {
    if (seen.has(action)) continue;
    seen.add(action);
    options.push({
      actionId: action,
      description: `Discard ${action} if it is the best discard for the given state.`,
    });
  }
  return options;
}

export function buildGameDecisionOptions(legalActions: readonly GameAction[]): DecisionOption[] {
  const seen = new Set<string>();
  const options: DecisionOption[] = [];
  for (const action of legalActions) {
    if (seen.has(action.id)) continue;
    seen.add(action.id);
    options.push({
      actionId: action.id,
      description: `Choose this legal operation: type=${action.type}; MJAI=${canonicalJson(action.mjai)}`,
    });
  }
  return options;
}

export function validateChoiceString(value: unknown, errorMessage: string): string {
  if (typeof value !== "string" || !value) {
    throw new Error(errorMessage);
  }
  return value;
}

export function extractMappedProbabilities(
  entries: Iterable<[string, unknown]>,
  optionKeyToActionId: ReadonlyMap<string, string>,
): Record<string, number> | undefined {
  const mapped: Record<string, number> = {};
  for (const [key, value] of entries) {
    const probability = finiteNumber(value);
    if (probability === undefined) continue;
    const actionId = optionKeyToActionId.get(key);
    if (actionId !== undefined) mapped[actionId] = probability;
  }
  return Object.keys(mapped).length ? mapped : undefined;
}

/**
 * Normalize a map of non-negative finite weights/probabilities so values sum to 1.
 * Returns undefined if no positive finite entries exist.
 */
export function normalizeProbabilities(
  probabilities: Readonly<Record<string, number>>,
): Record<string, number> | undefined {
  const validEntries: Array<[string, number]> = [];
  let sum = 0;
  for (const [key, value] of Object.entries(probabilities)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
    validEntries.push([key, value]);
    sum += value;
  }
  if (!validEntries.length || sum <= 0) return undefined;
  const normalized: Record<string, number> = {};
  for (const [key, value] of validEntries) {
    normalized[key] = value / sum;
  }
  return normalized;
}

export function buildDecisionProviderCall(
  identity: DecisionProviderIdentity,
  canonicalInputBytes: number,
  startedAt: number,
  metadata: HttpAttemptMetadata,
  extras: Partial<Pick<ProviderCallRecord, "usage" | "finishReason" | "errorCategory">> = {},
): ProviderCallRecord {
  return {
    providerId: identity.providerId,
    modelId: identity.agentId,
    model: identity.model,
    endpointFamily: identity.endpointFamily,
    canonicalInputBytes,
    latencyMs: Math.max(0, performance.now() - startedAt),
    logicalCallCount: 1,
    httpAttemptCount: metadata.attempts,
    retryCount: metadata.retryCount,
    ...(metadata.requestIds?.length ? { requestIds: [...metadata.requestIds] } : {}),
    ...(extras.usage ? { usage: extras.usage } : {}),
    ...(extras.finishReason ? { finishReason: extras.finishReason } : {}),
    ...(extras.errorCategory ? { errorCategory: extras.errorCategory } : {}),
  };
}

export function buildDecisionMetadata(
  identity: DecisionProviderIdentity,
  canonicalInputBytes: number,
  metadata: HttpAttemptMetadata,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    provider: identity.provider ?? identity.providerId,
    providerId: identity.providerId,
    modelId: identity.agentId,
    requestedModel: identity.model,
    endpointFamily: identity.endpointFamily,
    canonicalInputBytes,
    attempts: metadata.attempts,
    retryCount: metadata.retryCount,
    totalBackoffMs: metadata.totalBackoffMs,
    statuses: [...metadata.statuses],
    ...(metadata.requestIds?.length ? { requestIds: [...metadata.requestIds] } : {}),
    ...extras,
  };
}

export function buildSingleActionShortCircuitDecision(
  identity: DecisionProviderIdentity,
  onlyAction: string,
  canonicalInputBytes: number,
): { decision: AgentDecision; providerCall: ProviderCallRecord } {
  const { usage, normalizedUsage } = zeroDecisionUsage();
  const providerCall: ProviderCallRecord = {
    providerId: identity.providerId,
    modelId: identity.agentId,
    model: identity.model,
    endpointFamily: identity.endpointFamily,
    canonicalInputBytes,
    latencyMs: 0,
    logicalCallCount: 1,
    httpAttemptCount: 0,
    retryCount: 0,
    usage: structuredClone(normalizedUsage),
    finishReason: "short-circuit-single-legal-action",
  };
  const decision: AgentDecision = {
    action: onlyAction,
    probabilities: { [onlyAction]: 1 },
    confidence: 1,
    usage,
    normalizedUsage,
    providerCalls: [providerCall],
    metadata: {
      provider: identity.provider ?? identity.providerId,
      providerId: identity.providerId,
      modelId: identity.agentId,
      requestedModel: identity.model,
      endpointFamily: identity.endpointFamily,
      canonicalInputBytes,
      shortCircuited: true,
      shortCircuitReason: "single-legal-action",
    },
  };
  return { decision, providerCall };
}

export function wrapDecisionError(
  identity: DecisionProviderIdentity,
  error: unknown,
  canonicalInputBytes: number,
  startedAt: number,
  options: {
    signal?: AbortSignal;
    category?: ProviderErrorCategory;
    metadata?: HttpAttemptMetadata;
    status?: number;
    code?: string;
  } = {},
): { wrapped: ProviderRequestError; providerCall: ProviderCallRecord } {
  const http = error instanceof ProviderHttpError ? error : undefined;
  const category: ProviderErrorCategory = options.signal?.aborted
    ? "aborted"
    : options.category ?? http?.category ?? "unknown";
  const metadata: HttpAttemptMetadata = http?.metadata
    ?? options.metadata
    ?? { attempts: 0, retryCount: 0, totalBackoffMs: 0, statuses: [] };
  const status = options.status ?? http?.status;
  const code = options.code ?? http?.code;
  const providerCall = buildDecisionProviderCall(identity, canonicalInputBytes, startedAt, metadata, {
    errorCategory: category,
  });
  const wrapped = new ProviderRequestError(
    error instanceof Error ? error.message : String(error),
    providerCall,
    category,
    status,
    code,
    metadata,
  );
  if (category === "aborted") wrapped.name = "AbortError";
  Object.assign(wrapped, {
    metadata: buildDecisionMetadata(identity, canonicalInputBytes, metadata, {
      errorCategory: category,
      ...(status !== undefined ? { status } : {}),
      ...(code ? { code } : {}),
    }),
  });
  return { wrapped, providerCall };
}

export function gameDecisionInputFromObservation(observation: GameObservation): GameDecisionInput {
  const input: GameDecisionInput = {
    id: `${observation.gameId}/${observation.turnIndex}/${observation.player}`,
    state: observation.state,
    legalActions: observation.legalActions,
  };
  inspectGameDecisionInput(input);
  return input;
}

export function diagnosticsForDecision(
  decision: { confidence?: number; probabilities?: Record<string, number>; metadata?: Record<string, unknown> },
): LiveDecisionDiagnostics {
  const confidence = finiteNumber(decision.confidence);
  return {
    ...(confidence !== undefined ? { confidence } : {}),
    ...(decision.probabilities ? { probabilities: { ...decision.probabilities } } : {}),
    ...(decision.metadata ? { providerMetadata: structuredClone(decision.metadata) } : {}),
  };
}

/**
 * Shared complete-game adapter for any `DecisionMahjongAgent`.
 * Propagates metadata, token usage, `providerCalls`, and live diagnostics on both
 * success and failure, and aborts in-flight calls on `cancel()` / `close()`.
 */
export class DecisionGameAgent<T extends DecisionMahjongAgent = DecisionMahjongAgent>
implements GameAgentWithMetadata {
  readonly id: string;
  protected readonly agent: T;
  private readonly controllers = new Set<AbortController>();
  lastMetadata: Record<string, unknown> | undefined;
  lastUsage: { inputTokens?: number; outputTokens?: number } | undefined;
  lastProviderCalls: ProviderCallRecord[] | undefined;
  lastDiagnostics: LiveDecisionDiagnostics | undefined;

  constructor(agent: T, id = agent.id) {
    this.agent = agent;
    this.id = id;
  }

  async act(observation: GameObservation, signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    this.controllers.add(controller);
    try {
      const decision = await this.agent.decideGame(gameDecisionInputFromObservation(observation), controller.signal);
      throwIfAborted(signal);
      throwIfAborted(controller.signal);
      this.lastMetadata = decision.metadata;
      this.lastUsage = decision.usage;
      this.lastProviderCalls = decision.providerCalls?.map((call) => structuredClone(call));
      this.lastDiagnostics = diagnosticsForDecision(decision);
      return decision.action;
    } catch (error) {
      this.lastMetadata = metadataFromError(error);
      this.lastProviderCalls = this.agent.lastProviderCalls?.map((call) => structuredClone(call));
      if (this.lastMetadata) this.lastDiagnostics = { providerMetadata: structuredClone(this.lastMetadata) };
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.controllers.delete(controller);
    }
  }

  cancel(): void {
    for (const controller of this.controllers) controller.abort();
  }

  async close(): Promise<void> {
    this.cancel();
    await this.agent.close?.();
  }
}
