import { performance } from "node:perf_hooks";
import type {
  AgentDecision,
  DecisionSample,
  GameDecisionInput,
  TokenUsage,
} from "../types.js";
import {
  createDecisionAgent,
  isHybridPrimaryAgentId,
  listHybridPrimaryAgentIds,
  type DecisionAgentId,
} from "./decision-registry.js";
import { GptAgent } from "./gpt.js";
import type { MahjongAgent } from "./agent.js";
import { inspectGameDecisionInput } from "../game/input.js";
import type { ProviderCallRecord, ProviderRequestError } from "../providers/types.js";

export const DEFAULT_HYBRID_THRESHOLD = 0.75;
export type HybridPrimaryAgentId = DecisionAgentId;
export const DEFAULT_HYBRID_PRIMARY: HybridPrimaryAgentId = "jev";

function formatExpectedList(ids: readonly string[]): string {
  if (ids.length <= 1) return ids[0] ?? "";
  if (ids.length === 2) return `${ids[0]} or ${ids[1]}`;
  return `${ids.slice(0, -1).join(", ")}, or ${ids[ids.length - 1]}`;
}

export function validateHybridPrimary(value: string): HybridPrimaryAgentId {
  const normalized = value.trim();
  if (isHybridPrimaryAgentId(normalized)) return normalized;
  throw new Error(`Invalid hybrid primary "${value}"; expected ${formatExpectedList(listHybridPrimaryAgentIds())}`);
}

export function isHybridPrimaryFallbackSource(source: unknown): boolean {
  if (typeof source !== "string" || !source.endsWith("-fallback")) return false;
  return isHybridPrimaryAgentId(source.slice(0, -"-fallback".length));
}

export function hybridAgentId(threshold: number, primaryId: HybridPrimaryAgentId = DEFAULT_HYBRID_PRIMARY): string {
  return primaryId === "jev" ? `hybrid@${threshold}` : `hybrid:${primaryId}@${threshold}`;
}

export interface HybridAgentSpec {
  name: "hybrid";
  primary?: HybridPrimaryAgentId;
  threshold?: number;
  explicitThreshold: boolean;
}

/** Parse the public agent spelling used by both benchmark and tournament CLIs. */
export function parseHybridAgentSpec(value: string): HybridAgentSpec | undefined {
  if (value === "hybrid") return { name: "hybrid", explicitThreshold: false };
  if (!value.startsWith("hybrid@") && !value.startsWith("hybrid:")) return undefined;

  let rest = value.slice("hybrid".length);
  let primary: HybridPrimaryAgentId | undefined;
  if (rest.startsWith(":")) {
    rest = rest.slice(1);
    const atIndex = rest.indexOf("@");
    const rawPrimary = atIndex >= 0 ? rest.slice(0, atIndex) : rest;
    if (!rawPrimary) throw new Error(`Invalid hybrid agent "${value}"; expected hybrid:<primary> or hybrid:<primary>@<threshold>`);
    primary = validateHybridPrimary(rawPrimary);
    rest = atIndex >= 0 ? rest.slice(atIndex) : "";
  }
  if (!rest) {
    return { name: "hybrid", ...(primary ? { primary } : {}), explicitThreshold: false };
  }
  if (!rest.startsWith("@")) {
    throw new Error(`Invalid hybrid agent "${value}"; expected hybrid@<threshold>`);
  }
  const rawThreshold = rest.slice(1);
  if (!rawThreshold) throw new Error(`Invalid hybrid agent "${value}"; expected hybrid@<threshold>`);
  const threshold = Number(rawThreshold);
  if (!Number.isFinite(threshold)) {
    throw new Error(`Invalid hybrid agent "${value}"; threshold must be a finite number`);
  }
  return {
    name: "hybrid",
    ...(primary ? { primary } : {}),
    threshold: validateHybridThreshold(threshold),
    explicitThreshold: true,
  };
}

export function isHybridAgentSpec(value: string): boolean {
  try {
    return parseHybridAgentSpec(value.trim()) !== undefined;
  } catch {
    return false;
  }
}

export interface HybridProviderRecord {
  action?: string;
  confidence: number | null;
  latencyMs: number;
  usage: TokenUsage;
  metadata?: Record<string, unknown>;
  providerCalls?: ProviderCallRecord[];
  error?: string;
}

export type HybridTraceProviderRecord = HybridProviderRecord & {
  probabilities?: Record<string, number>;
};

export type HybridFinalSource =
  | HybridPrimaryAgentId
  | `${HybridPrimaryAgentId}-fallback`
  | "gpt"
  | "error";

export interface HybridTrace {
  threshold: number;
  primaryId?: HybridPrimaryAgentId;
  primary?: HybridTraceProviderRecord;
  jev?: HybridTraceProviderRecord;
  gpt?: HybridTraceProviderRecord;
  escalated: boolean;
  escalationReason?: string;
  finalSource?: HybridFinalSource;
  finalAction?: string;
}

export type HybridTraceCallback = (trace: HybridTrace) => void;

export interface HybridMetadata {
  threshold: number;
  primaryId?: HybridPrimaryAgentId;
  primary?: HybridProviderRecord;
  jev?: HybridProviderRecord;
  escalated: boolean;
  escalationReason?: string;
  gpt?: HybridProviderRecord;
  finalSource: HybridFinalSource;
  finalAction?: string;
  error?: string;
}

export interface HybridProvider<T> {
  decide(input: T, signal?: AbortSignal): Promise<AgentDecision>;
}

export interface HybridProviderCalls<T> {
  primaryId?: HybridPrimaryAgentId;
  primary?: (input: T, signal?: AbortSignal) => Promise<AgentDecision>;
  jev?: (input: T, signal?: AbortSignal) => Promise<AgentDecision>;
  gpt: (input: T, signal?: AbortSignal) => Promise<AgentDecision>;
}

export function validateHybridThreshold(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error("hybrid threshold must be a finite number between 0 and 1");
  }
  return value;
}

function usage(value: TokenUsage | undefined): TokenUsage {
  return {
    ...(typeof value?.inputTokens === "number" ? { inputTokens: value.inputTokens } : {}),
    ...(typeof value?.outputTokens === "number" ? { outputTokens: value.outputTokens } : {}),
  };
}

function sumUsage(left: TokenUsage | undefined, right: TokenUsage | undefined): TokenUsage {
  const input = (left?.inputTokens ?? 0) + (right?.inputTokens ?? 0);
  const output = (left?.outputTokens ?? 0) + (right?.outputTokens ?? 0);
  return {
    ...(left?.inputTokens !== undefined || right?.inputTokens !== undefined ? { inputTokens: input } : {}),
    ...(left?.outputTokens !== undefined || right?.outputTokens !== undefined ? { outputTokens: output } : {}),
  };
}

function providerRecord(
  decision: AgentDecision | undefined,
  latencyMs: number,
  error?: string,
  failureMetadata?: Record<string, unknown>,
  failureProviderCalls?: ProviderCallRecord[],
): HybridProviderRecord {
  const confidence = typeof decision?.confidence === "number" && Number.isFinite(decision.confidence)
    ? decision.confidence
    : null;
  return {
    ...(typeof decision?.action === "string" ? { action: decision.action } : {}),
    confidence,
    latencyMs,
    usage: usage(decision?.usage),
    ...(decision?.providerCalls ? { providerCalls: structuredClone(decision.providerCalls) } : failureProviderCalls ? { providerCalls: structuredClone(failureProviderCalls) } : {}),
    ...(decision?.metadata ? { metadata: decision.metadata } : failureMetadata ? { metadata: failureMetadata } : {}),
    ...(error ? { error } : {}),
  };
}

function errorText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function errorMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const metadata = (value as { metadata?: unknown }).metadata;
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : undefined;
}

function providerCallsFromHybridMetadata(metadata: Record<string, unknown> | undefined): ProviderCallRecord[] | undefined {
  const hybrid = metadata?.hybrid;
  if (!hybrid || typeof hybrid !== "object" || Array.isArray(hybrid)) return undefined;
  const hybridRecord = hybrid as Record<string, unknown>;
  const calls: ProviderCallRecord[] = [];
  const primaryRecord = hybridRecord.primary ?? hybridRecord.jev;
  for (const record of [primaryRecord, hybridRecord.gpt]) {
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const providerCalls = (record as Record<string, unknown>).providerCalls;
    if (Array.isArray(providerCalls)) calls.push(...structuredClone(providerCalls) as ProviderCallRecord[]);
  }
  return calls.length ? calls : undefined;
}

function primaryFields<T>(primaryId: HybridPrimaryAgentId, record: T): { primaryId: HybridPrimaryAgentId; primary?: T; jev?: T } {
  return primaryId === "jev"
    ? { primaryId, jev: record }
    : { primaryId, primary: record };
}

function hybridFailure(
  message: string,
  threshold: number,
  primaryId: HybridPrimaryAgentId,
  primary: HybridProviderRecord,
  gpt: HybridProviderRecord,
  escalationReason: string | undefined,
): Error {
  const error = new Error(message);
  const metadata: HybridMetadata = {
    threshold,
    ...primaryFields(primaryId, primary),
    escalated: true,
    ...(escalationReason ? { escalationReason } : {}),
    gpt,
    finalSource: "error",
    error: message,
  };
  Object.assign(error, { metadata: { hybrid: metadata } });
  return error;
}

function publicConfidence(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function emitTrace(callback: HybridTraceCallback | undefined, trace: HybridTrace): void {
  if (!callback) return;
  try { callback(trace); } catch { /* diagnostics cannot change the decision */ }
}

function traceRecord(record: HybridProviderRecord, decision: AgentDecision | undefined): HybridTraceProviderRecord {
  return {
    ...record,
    ...(decision?.probabilities ? { probabilities: { ...decision.probabilities } } : {}),
  };
}

/** Run one primary/fallback Hybrid decision and return provider-neutral Hybrid metadata. */
export async function runHybridDecision<T>(
  input: T,
  legalActions: string[],
  threshold: number,
  calls: HybridProviderCalls<T>,
  signal?: AbortSignal,
  trace?: HybridTraceCallback,
): Promise<AgentDecision> {
  validateHybridThreshold(threshold);
  if (signal?.aborted) throw new Error("agent call aborted");

  const primaryId = calls.primaryId ?? DEFAULT_HYBRID_PRIMARY;
  const primaryCall = calls.primary ?? calls.jev;
  if (!primaryCall) throw new Error("Hybrid decision requires a primary provider call");

  const primaryStarted = performance.now();
  let primaryDecision: AgentDecision | undefined;
  let primaryError: string | undefined;
  let primaryFailureMetadata: Record<string, unknown> | undefined;
  let primaryFailureProviderCalls: ProviderCallRecord[] | undefined;
  try {
    primaryDecision = await primaryCall(input, signal);
  } catch (error) {
    primaryError = errorText(error);
    primaryFailureMetadata = errorMetadata(error);
    if (error && typeof error === "object" && "providerCall" in error) {
      primaryFailureProviderCalls = [structuredClone((error as ProviderRequestError).providerCall)];
    }
  }
  const primaryLatency = performance.now() - primaryStarted;
  const primaryRecord = providerRecord(
    primaryDecision,
    primaryLatency,
    primaryError,
    primaryFailureMetadata,
    primaryFailureProviderCalls,
  );
  const primaryLegal = typeof primaryDecision?.action === "string" && legalActions.includes(primaryDecision.action);
  const confidence = primaryDecision?.confidence;
  const confidenceValid = typeof confidence === "number" && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1;

  let escalationReason: string | undefined;
  if (primaryError) escalationReason = `${primaryId}-error`;
  else if (!primaryLegal) escalationReason = `illegal-${primaryId}-action`;
  else if (typeof confidence !== "number") escalationReason = "missing-confidence";
  else if (!confidenceValid) escalationReason = "invalid-confidence";
  else if (confidence < threshold) escalationReason = "below-threshold";

  const primaryTrace = traceRecord(primaryRecord, primaryDecision);
  emitTrace(trace, {
    threshold,
    ...primaryFields(primaryId, primaryTrace),
    escalated: Boolean(escalationReason),
    ...(escalationReason ? { escalationReason } : {}),
  });

  if (!escalationReason && primaryDecision) {
    const finalConfidence = publicConfidence(primaryDecision.confidence);
    const metadata: HybridMetadata = {
      threshold,
      ...primaryFields(primaryId, primaryRecord),
      escalated: false,
      finalSource: primaryId,
      finalAction: primaryDecision.action,
    };
    emitTrace(trace, {
      threshold,
      ...primaryFields(primaryId, primaryTrace),
      escalated: false,
      finalSource: primaryId,
      finalAction: primaryDecision.action,
    });
    return {
      action: primaryDecision.action,
      ...(primaryDecision.probabilities ? { probabilities: primaryDecision.probabilities } : {}),
      ...(finalConfidence !== undefined ? { confidence: finalConfidence } : {}),
      usage: usage(primaryDecision.usage),
      ...(primaryDecision.normalizedUsage ? { normalizedUsage: structuredClone(primaryDecision.normalizedUsage) } : {}),
      ...(primaryRecord.providerCalls ? { providerCalls: structuredClone(primaryRecord.providerCalls) } : {}),
      metadata: { hybrid: metadata },
    };
  }

  if (signal?.aborted) {
    const gptRecord = providerRecord(undefined, 0, "agent call aborted");
    emitTrace(trace, {
      threshold,
      ...primaryFields(primaryId, primaryTrace),
      escalated: true,
      ...(escalationReason ? { escalationReason } : {}),
      gpt: gptRecord,
      finalSource: "error",
    });
    const aborted = hybridFailure("agent call aborted", threshold, primaryId, primaryRecord, gptRecord, escalationReason);
    aborted.name = "AbortError";
    throw aborted;
  }
  const gptStarted = performance.now();
  let gptDecision: AgentDecision | undefined;
  let gptError: string | undefined;
  let gptFailureMetadata: Record<string, unknown> | undefined;
  let gptFailureProviderCalls: ProviderCallRecord[] | undefined;
  try {
    gptDecision = await calls.gpt(input, signal);
  } catch (error) {
    gptError = errorText(error);
    gptFailureMetadata = errorMetadata(error);
    if (error && typeof error === "object" && "providerCall" in error) {
      gptFailureProviderCalls = [structuredClone((error as ProviderRequestError).providerCall)];
    }
  }
  const gptRecord = providerRecord(gptDecision, performance.now() - gptStarted, gptError, gptFailureMetadata, gptFailureProviderCalls);
  emitTrace(trace, {
    threshold,
    ...primaryFields(primaryId, primaryTrace),
    escalated: true,
    ...(escalationReason ? { escalationReason } : {}),
    gpt: traceRecord(gptRecord, gptDecision),
  });
  if (signal?.aborted) {
    const aborted = hybridFailure("agent call aborted", threshold, primaryId, primaryRecord, gptRecord, escalationReason);
    aborted.name = "AbortError";
    throw aborted;
  }
  const gptLegal = typeof gptDecision?.action === "string" && legalActions.includes(gptDecision.action);
  if (gptLegal && gptDecision) {
    const finalConfidence = publicConfidence(gptDecision.confidence);
    const metadata: HybridMetadata = {
      threshold,
      ...primaryFields(primaryId, primaryRecord),
      escalated: true,
      ...(escalationReason ? { escalationReason } : {}),
      gpt: gptRecord,
      finalSource: "gpt",
      finalAction: gptDecision.action,
    };
    emitTrace(trace, {
      threshold,
      ...primaryFields(primaryId, primaryTrace),
      escalated: true,
      ...(escalationReason ? { escalationReason } : {}),
      gpt: traceRecord(gptRecord, gptDecision),
      finalSource: "gpt",
      finalAction: gptDecision.action,
    });
    return {
      action: gptDecision.action,
      ...(gptDecision.probabilities ? { probabilities: gptDecision.probabilities } : {}),
      ...(finalConfidence !== undefined ? { confidence: finalConfidence } : {}),
      usage: sumUsage(primaryDecision?.usage, gptDecision.usage),
      ...(primaryRecord.providerCalls || gptRecord.providerCalls ? { providerCalls: [...(primaryRecord.providerCalls ?? []), ...(gptRecord.providerCalls ?? [])] } : {}),
      metadata: { hybrid: metadata },
    };
  }

  if (primaryLegal && primaryDecision) {
    const finalConfidence = publicConfidence(primaryDecision.confidence);
    const fallbackError = gptError ?? "GPT returned an illegal action";
    const fallbackSource: HybridFinalSource = `${primaryId}-fallback`;
    const metadata: HybridMetadata = {
      threshold,
      ...primaryFields(primaryId, primaryRecord),
      escalated: true,
      ...(escalationReason ? { escalationReason } : {}),
      gpt: { ...gptRecord, error: fallbackError },
      finalSource: fallbackSource,
      finalAction: primaryDecision.action,
    };
    emitTrace(trace, {
      threshold,
      ...primaryFields(primaryId, primaryTrace),
      escalated: true,
      ...(escalationReason ? { escalationReason } : {}),
      gpt: { ...traceRecord(gptRecord, gptDecision), error: fallbackError },
      finalSource: fallbackSource,
      finalAction: primaryDecision.action,
    });
    return {
      action: primaryDecision.action,
      ...(primaryDecision.probabilities ? { probabilities: primaryDecision.probabilities } : {}),
      ...(finalConfidence !== undefined ? { confidence: finalConfidence } : {}),
      usage: sumUsage(primaryDecision.usage, gptDecision?.usage),
      ...(primaryRecord.providerCalls || gptRecord.providerCalls ? { providerCalls: [...(primaryRecord.providerCalls ?? []), ...(gptRecord.providerCalls ?? [])] } : {}),
      metadata: { hybrid: metadata },
    };
  }

  const failure = gptError ?? "GPT returned an illegal action";
  emitTrace(trace, {
    threshold,
    ...primaryFields(primaryId, primaryTrace),
    escalated: true,
    ...(escalationReason ? { escalationReason } : {}),
    gpt: traceRecord(gptRecord, gptDecision),
    finalSource: "error",
  });
  throw hybridFailure(`Hybrid decision failed: ${failure}`, threshold, primaryId, primaryRecord, gptRecord, escalationReason);
}

export class HybridAgent implements MahjongAgent {
  readonly id: string;
  readonly primaryId: HybridPrimaryAgentId;
  private readonly threshold: number;
  private readonly primary: MahjongAgent;
  private readonly gpt: MahjongAgent;
  lastProviderCalls: ProviderCallRecord[] | undefined;

  constructor(
    threshold = DEFAULT_HYBRID_THRESHOLD,
    primary?: MahjongAgent,
    gpt?: MahjongAgent,
    primaryId?: HybridPrimaryAgentId,
  ) {
    this.threshold = validateHybridThreshold(threshold);
    this.primaryId = primaryId
      ?? (primary?.id && isHybridPrimaryAgentId(primary.id)
        ? primary.id
        : DEFAULT_HYBRID_PRIMARY);
    this.id = hybridAgentId(this.threshold, this.primaryId);
    this.primary = primary ?? createDecisionAgent(this.primaryId);
    this.gpt = gpt ?? new GptAgent();
  }

  async decide(sample: DecisionSample, signal?: AbortSignal): Promise<AgentDecision> {
    this.lastProviderCalls = undefined;
    try {
      const result = await runHybridDecision(sample, sample.legalActions, this.threshold, {
        primaryId: this.primaryId,
        primary: (input, providerSignal) => this.primary.decide(input, providerSignal),
        gpt: (input, providerSignal) => this.gpt.decide(input, providerSignal),
      }, signal);
      this.lastProviderCalls = result.providerCalls?.map((call) => structuredClone(call));
      return result;
    } catch (error) {
      const metadata = errorMetadata(error);
      this.lastProviderCalls = providerCallsFromHybridMetadata(metadata);
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.primary.close?.();
    await this.gpt.close?.();
  }
}

export interface HybridGameProviders {
  primaryId?: HybridPrimaryAgentId;
  primary?: HybridProvider<GameDecisionInput>;
  jev?: HybridProvider<GameDecisionInput>;
  gpt: HybridProvider<GameDecisionInput>;
}

export function hybridGameDecision(
  input: GameDecisionInput,
  threshold: number,
  providers: HybridGameProviders,
  signal?: AbortSignal,
  trace?: HybridTraceCallback,
): Promise<AgentDecision> {
  inspectGameDecisionInput(input);
  const primaryProvider = providers.primary ?? providers.jev;
  if (!primaryProvider) throw new Error("Hybrid game decision requires a primary provider");
  return runHybridDecision(input, input.legalActions.map((action) => action.id), threshold, {
    ...(providers.primaryId ? { primaryId: providers.primaryId } : {}),
    primary: (value, providerSignal) => primaryProvider.decide(value, providerSignal),
    gpt: (value, providerSignal) => providers.gpt.decide(value, providerSignal),
  }, signal, trace);
}
