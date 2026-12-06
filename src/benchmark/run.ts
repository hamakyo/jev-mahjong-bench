import { performance } from "node:perf_hooks";
import type { MahjongAgent } from "../agents/agent.js";
import type {
  AgentSummary,
  BenchmarkPairwiseComparison,
  DecisionRecord,
  DecisionSample,
  TagBreakdownEntry,
} from "../types.js";
import { ProviderRequestError, type ProviderCallRecord } from "../providers/types.js";
import type { PricingSnapshot } from "../providers/pricing.js";
import { BudgetTracker, type BenchmarkStopReason } from "./budget.js";
import {
  CHECKPOINT_RECORDS_FILENAME,
  CheckpointWriter,
  completedRecordsForAgent,
  computeSamplesFingerprint,
  loadCheckpoint,
  validateCheckpointCompatibility,
  type LoadedCheckpoint,
} from "./checkpoint.js";
import { computePairwiseComparisons, computeTagBreakdown, summarize } from "./metrics.js";
import {
  isAbortError,
  resolveAgentRpm,
  RpmRateLimiter,
  validateRpm,
  type RateLimiter,
  type RateLimiterClock,
} from "./rate-limit.js";
import { writeReport, type BenchmarkRunStatus, type ReferencePolicyCount } from "./report.js";

function isProviderCallRecord(value: unknown): value is ProviderCallRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const call = value as Record<string, unknown>;
  return typeof call.providerId === "string"
    && typeof call.modelId === "string"
    && typeof call.model === "string"
    && typeof call.endpointFamily === "string"
    && typeof call.canonicalInputBytes === "number"
    && typeof call.latencyMs === "number"
    && call.logicalCallCount === 1
    && typeof call.httpAttemptCount === "number"
    && typeof call.retryCount === "number";
}

function providerCallsFromError(error: unknown): ProviderCallRecord[] | undefined {
  if (error instanceof ProviderRequestError) return [structuredClone(error.providerCall)];
  if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
  const raw = error as Record<string, unknown>;
  if (isProviderCallRecord(raw.providerCall)) return [structuredClone(raw.providerCall)];

  // Hybrid failures are ordinary Errors, but their metadata contains the
  // call records for the providers that actually ran for this decision.
  const metadata = raw.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const hybrid = (metadata as Record<string, unknown>).hybrid;
  if (!hybrid || typeof hybrid !== "object" || Array.isArray(hybrid)) return undefined;
  const hybridRecord = hybrid as Record<string, unknown>;
  const calls: ProviderCallRecord[] = [];
  const primaryRecord = hybridRecord.primary ?? hybridRecord.jev;
  for (const record of [primaryRecord, hybridRecord.gpt]) {
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const providerCalls = (record as Record<string, unknown>).providerCalls;
    if (!Array.isArray(providerCalls)) continue;
    for (const call of providerCalls) if (isProviderCallRecord(call)) calls.push(structuredClone(call));
  }
  return calls.length ? calls : undefined;
}

async function decideOne(
  agent: MahjongAgent,
  sample: DecisionSample,
  signal?: AbortSignal,
): Promise<DecisionRecord> {
  const started = performance.now();
  try {
    const d = await agent.decide(sample, signal);
    const providerCalls = d.providerCalls?.map((call) => structuredClone(call));
    return {
      agentId: agent.id,
      sampleId: sample.id,
      action: d.action,
      ...(sample.referenceAction ? { referenceAction: sample.referenceAction } : {}),
      isLegal: sample.legalActions.includes(d.action),
      ...(sample.referenceAction ? { isMatch: d.action === sample.referenceAction } : {}),
      latencyMs: performance.now() - started,
      ...(typeof d.confidence === "number" ? { confidence: d.confidence } : {}),
      ...(d.probabilities ? { probabilities: d.probabilities } : {}),
      ...(typeof d.usage?.inputTokens === "number" ? { inputTokens: d.usage.inputTokens } : {}),
      ...(typeof d.usage?.outputTokens === "number" ? { outputTokens: d.usage.outputTokens } : {}),
      ...(d.normalizedUsage ? { normalizedUsage: d.normalizedUsage } : {}),
      ...(providerCalls ? { providerCalls } : {}),
      ...(providerCalls?.[0] ? { canonicalInputBytes: providerCalls[0].canonicalInputBytes } : {}),
      ...(d.metadata ? { metadata: d.metadata } : {}),
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const providerCalls = providerCallsFromError(error);
    const usage = providerCalls?.flatMap((call) => call.usage ? [call.usage] : [])[0];
    return {
      agentId: agent.id,
      sampleId: sample.id,
      ...(sample.referenceAction ? { referenceAction: sample.referenceAction, isMatch: false } : {}),
      isLegal: false,
      latencyMs: performance.now() - started,
      ...(providerCalls ? { providerCalls } : {}),
      ...(providerCalls?.[0] ? { canonicalInputBytes: providerCalls[0].canonicalInputBytes } : {}),
      ...(typeof usage?.inputTokens === "number" ? { inputTokens: usage.inputTokens } : {}),
      ...(typeof usage?.outputTokens === "number" ? { outputTokens: usage.outputTokens } : {}),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface RunAgentOptions {
  /** Completed (non-error) checkpoint records keyed by sampleId for this agent. */
  completedBySampleId?: ReadonlyMap<string, DecisionRecord>;
  /** Called immediately after each newly executed decision finishes. */
  onRecord?: (record: DecisionRecord, sampleIndex: number) => void | Promise<void>;
  /** Optional RPM rate limiter applied before each agent.decide() dispatch. */
  rateLimiter?: RateLimiter;
  /** Optional shared budget tracker; checked before dispatch and updated after each decision. */
  budget?: BudgetTracker;
  /** Optional AbortSignal to cancel waiting and in-flight decisions. */
  signal?: AbortSignal;
  /** Optional callback invoked if pending samples were skipped due to budget exhaustion or abort. */
  onEarlyStop?: (reason: BenchmarkStopReason) => void;
}

export async function runAgent(
  agent: MahjongAgent,
  samples: DecisionSample[],
  concurrency: number,
  options: RunAgentOptions = {},
): Promise<DecisionRecord[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");
  const records = new Array<DecisionRecord | undefined>(samples.length);
  const pendingIndices: number[] = [];

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (!sample) continue;
    const existing = options.completedBySampleId?.get(sample.id);
    if (existing && !existing.error) {
      records[i] = existing;
    } else {
      pendingIndices.push(i);
    }
  }

  if (pendingIndices.length === 0) {
    return records.filter((record): record is DecisionRecord => record !== undefined);
  }

  if (options.signal?.aborted) {
    options.onEarlyStop?.("aborted");
    return records.filter((record): record is DecisionRecord => record !== undefined);
  }
  if (options.budget?.isExceeded()) {
    options.onEarlyStop?.("budget_exceeded");
    return records.filter((record): record is DecisionRecord => record !== undefined);
  }

  const dispatchController = new AbortController();
  const onExternalAbort = () => dispatchController.abort(options.signal?.reason);
  if (options.signal) {
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
    if (options.signal.aborted) dispatchController.abort(options.signal.reason);
  }

  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      if (options.signal?.aborted || options.budget?.isExceeded()) return;
      const pendingPos = cursor++;
      if (pendingPos >= pendingIndices.length) return;
      const sampleIndex = pendingIndices[pendingPos]!;
      const sample = samples[sampleIndex];
      if (!sample) return;

      if (options.rateLimiter) {
        try {
          await options.rateLimiter.acquire(dispatchController.signal);
        } catch (error) {
          if (options.signal?.aborted || options.budget?.isExceeded() || isAbortError(error)) {
            return;
          }
          throw error;
        }
      }

      if (options.signal?.aborted || options.budget?.isExceeded()) return;

      let record: DecisionRecord;
      try {
        record = await decideOne(agent, sample, options.signal);
      } catch (error) {
        if (options.signal?.aborted) return;
        throw error;
      }

      records[sampleIndex] = record;
      await options.onRecord?.(record, sampleIndex);
      if (options.budget?.recordDecision(record)) {
        dispatchController.abort(new Error("budget exceeded"));
      }
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, pendingIndices.length) }, () => worker()),
    );
  } finally {
    options.signal?.removeEventListener("abort", onExternalAbort);
  }

  const hasUnexecutedPending = pendingIndices.some((sampleIndex) => records[sampleIndex] === undefined);
  if (hasUnexecutedPending) {
    if (options.signal?.aborted) {
      options.onEarlyStop?.("aborted");
    } else if (options.budget?.isExceeded()) {
      options.onEarlyStop?.("budget_exceeded");
    }
  }

  return records.filter((record): record is DecisionRecord => record !== undefined);
}

export interface RunBenchmarkOptions {
  agents: MahjongAgent[];
  requestedAgentNames?: string[];
  samples: DecisionSample[];
  concurrency: number;
  outDir: string;
  resume?: boolean;
  pricing?: PricingSnapshot;
  maxCostUsd?: number;
  rpm?: number;
  agentRpm?: Readonly<Record<string, number>>;
  clock?: RateLimiterClock;
  signal?: AbortSignal;
  datasetPath?: string;
  datasetBytes?: Buffer;
  metadata?: Record<string, unknown>;
  onProgress?: (message: string) => void;
}

export interface RunBenchmarkResult {
  records: DecisionRecord[];
  summaries: AgentSummary[];
  pairwiseComparisons?: BenchmarkPairwiseComparison[];
  tagBreakdown?: TagBreakdownEntry[];
  referenceLabel: string;
  referencePolicies: ReferencePolicyCount[];
  outDir: string;
  checkpointPath: string;
  resumed: boolean;
  skippedFromCheckpoint: number;
  retriedFromCheckpoint: number;
  ignoredCorruptedTailLines: number;
  stoppedEarly: boolean;
  stopReason?: BenchmarkStopReason;
  budgetUsd?: number;
  spentUsd?: number;
  unpricedDecisions: number;
}

export async function runBenchmark(options: RunBenchmarkOptions): Promise<RunBenchmarkResult> {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("concurrency must be a positive integer");
  }
  if (options.rpm !== undefined) validateRpm(options.rpm, "--rpm");
  if (options.agentRpm) {
    for (const [agentId, value] of Object.entries(options.agentRpm)) {
      validateRpm(value, `--agent-rpm (${agentId})`);
    }
  }

  // Validate budget/pricing preconditions before touching disk or dispatching calls.
  const budget = new BudgetTracker({
    ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
    ...(options.pricing ? { pricing: options.pricing } : {}),
  });

  const resume = options.resume ?? false;
  const fingerprint = computeSamplesFingerprint(options.samples, options.datasetBytes);
  let loaded: LoadedCheckpoint | undefined;

  if (resume) {
    loaded = await loadCheckpoint(options.outDir);
    validateCheckpointCompatibility(
      loaded,
      options.samples,
      options.agents.map((agent) => agent.id),
      fingerprint,
    );
    if (options.pricing) {
      const activeAgentIds = new Set(options.agents.map((agent) => agent.id));
      for (const record of loaded.completedByKey.values()) {
        if (activeAgentIds.has(record.agentId)) {
          budget.recordDecision(record);
        }
      }
    }
  }

  const writer = await CheckpointWriter.open(options.outDir, {
    resume,
    meta: {
      version: 1,
      ...fingerprint,
      ...(options.datasetPath ? { dataset: options.datasetPath } : {}),
      updatedAt: new Date().toISOString(),
    },
    ...(loaded ? { loaded } : {}),
  });

  const records: DecisionRecord[] = [];
  const summaries: AgentSummary[] = [];
  let skippedFromCheckpoint = 0;
  let retriedFromCheckpoint = 0;
  let stopReason: BenchmarkStopReason | undefined;

  try {
    for (let index = 0; index < options.agents.length; index += 1) {
      const agent = options.agents[index]!;
      const completedBySampleId = loaded ? completedRecordsForAgent(loaded, agent.id) : undefined;
      skippedFromCheckpoint += completedBySampleId?.size ?? 0;
      if (loaded) {
        for (const record of loaded.recordsByKey.values()) {
          if (record.agentId === agent.id && record.error) retriedFromCheckpoint += 1;
        }
      }

      const effectiveRpm = resolveAgentRpm(
        agent.id,
        options.requestedAgentNames?.[index],
        options.rpm,
        options.agentRpm,
      );
      const rateLimiter = effectiveRpm !== undefined
        ? new RpmRateLimiter(effectiveRpm, options.clock)
        : undefined;

      options.onProgress?.(
        `Running ${agent.id} on ${options.samples.length} states (concurrency=${options.concurrency}`
        + `${effectiveRpm !== undefined ? `, rpm=${effectiveRpm}` : ""}`
        + `${completedBySampleId?.size ? `, resumed=${completedBySampleId.size}` : ""})...`,
      );

      const rows = await runAgent(agent, options.samples, options.concurrency, {
        ...(completedBySampleId ? { completedBySampleId } : {}),
        onRecord: (record) => writer.append(record),
        ...(rateLimiter ? { rateLimiter } : {}),
        ...(options.pricing ? { budget } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        onEarlyStop: (reason) => {
          if (!stopReason) stopReason = reason;
        },
      });
      records.push(...rows);
      summaries.push(summarize(agent.id, rows, options.pricing));
    }
  } finally {
    await writer.close();
  }

  const refs = options.samples.filter((sample) => sample.referenceAction !== undefined);
  const mortalOnly = refs.length > 0 && refs.every((sample) => sample.referenceMetadata?.name.toLowerCase().startsWith("mortal"));
  const referenceLabel = mortalOnly ? "Mortal agreement" : "Reference agreement";
  const policyCounts = new Map<string, number>();
  for (const sample of refs) {
    const policy = sample.referenceMetadata?.name ?? "unknown";
    policyCounts.set(policy, (policyCounts.get(policy) ?? 0) + 1);
  }
  const referencePolicies: ReferencePolicyCount[] = [...policyCounts.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([policy, sampleCount]) => ({ policy, samples: sampleCount }));

  const stoppedEarly = stopReason !== undefined;
  const runStatus: BenchmarkRunStatus = {
    stoppedEarly,
    ...(stopReason ? { stopReason } : {}),
    ...(budget.budgetUsd !== undefined ? { budgetUsd: budget.budgetUsd } : {}),
    ...(options.pricing ? { spentUsd: budget.spentUsd } : {}),
    resumed: resume,
    skippedFromCheckpoint,
  };

  const ignoredCorruptedTailLines = loaded?.ignoredCorruptedTailLines ?? 0;
  const reportMetadata: Record<string, unknown> = {
    referenceLabel,
    referencePolicies,
    ...(options.metadata ?? {}),
    checkpointFile: CHECKPOINT_RECORDS_FILENAME,
    resumed: resume,
    skippedFromCheckpoint,
    ...(retriedFromCheckpoint > 0 ? { retriedFromCheckpoint } : {}),
    ...(ignoredCorruptedTailLines > 0 ? { ignoredCorruptedTailLines } : {}),
    stoppedEarly,
    ...(stopReason ? { stopReason } : {}),
    ...(budget.budgetUsd !== undefined ? { budgetUsd: budget.budgetUsd } : {}),
    ...(options.pricing ? { spentUsd: budget.spentUsd } : {}),
    ...(budget.unpricedDecisions > 0 ? { unpricedDecisions: budget.unpricedDecisions } : {}),
    ...(options.rpm !== undefined ? { rpm: options.rpm } : {}),
    ...(options.agentRpm && Object.keys(options.agentRpm).length > 0 ? { agentRpm: options.agentRpm } : {}),
  };

  const agentOrder = summaries.map((summary) => summary.agentId);
  const pairwiseComparisons = computePairwiseComparisons(records, agentOrder);
  const tagBreakdown = computeTagBreakdown(options.samples, records, agentOrder);

  await writeReport(
    options.outDir,
    summaries,
    records,
    reportMetadata,
    referenceLabel,
    referencePolicies,
    runStatus,
    {
      ...(pairwiseComparisons.length > 0 ? { pairwiseComparisons } : {}),
      ...(tagBreakdown.length > 0 ? { tagBreakdown } : {}),
    },
  );

  return {
    records,
    summaries,
    ...(pairwiseComparisons.length > 0 ? { pairwiseComparisons } : {}),
    ...(tagBreakdown.length > 0 ? { tagBreakdown } : {}),
    referenceLabel,
    referencePolicies,
    outDir: options.outDir,
    checkpointPath: writer.recordsPath,
    resumed: resume,
    skippedFromCheckpoint,
    retriedFromCheckpoint,
    ignoredCorruptedTailLines,
    stoppedEarly,
    ...(stopReason ? { stopReason } : {}),
    ...(budget.budgetUsd !== undefined ? { budgetUsd: budget.budgetUsd } : {}),
    ...(options.pricing ? { spentUsd: budget.spentUsd } : {}),
    unpricedDecisions: budget.unpricedDecisions,
  };
}
