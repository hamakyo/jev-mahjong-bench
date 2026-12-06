import type {
  AgentSummary,
  BenchmarkPairwiseComparison,
  DecisionRecord,
  DecisionSample,
  ExactMatchRateCi95,
  TagAgentBreakdown,
  TagBreakdownEntry,
} from "../types.js";
import type { ProviderCallRecord } from "../providers/types.js";
import { costPerDecisionUsd, type PricingSnapshot } from "../providers/pricing.js";

const Z95 = 1.959963984540054;
const LANCZOS_COEFFICIENTS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
] as const;

function logGamma(z: number): number {
  const x = z - 1;
  let acc = LANCZOS_COEFFICIENTS[0]!;
  for (let i = 1; i < LANCZOS_COEFFICIENTS.length; i += 1) {
    acc += LANCZOS_COEFFICIENTS[i]! / (x + i);
  }
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(acc);
}

/** Wilson score 95% confidence interval for a binomial proportion (successes / trials). */
export function wilsonScoreInterval(
  successes: number,
  trials: number,
  z = Z95,
): ExactMatchRateCi95 | undefined {
  if (!Number.isInteger(trials) || trials < 1) return undefined;
  if (!Number.isInteger(successes) || successes < 0 || successes > trials) return undefined;
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials));
  return {
    lower: successes === 0 ? 0 : Math.max(0, Math.min(1, center - margin)),
    upper: successes === trials ? 1 : Math.max(0, Math.min(1, center + margin)),
  };
}

/** Two-sided exact McNemar test (binomial exact p-value + Edwards continuity-corrected chi-square). */
export function mcnemarExactTest(
  leftOnlyCorrect: number,
  rightOnlyCorrect: number,
): { discordant: number; statistic: number; pValue: number; significantAt05: boolean } {
  if (!Number.isInteger(leftOnlyCorrect) || leftOnlyCorrect < 0 || !Number.isInteger(rightOnlyCorrect) || rightOnlyCorrect < 0) {
    throw new Error("McNemar discordant counts must be non-negative integers");
  }
  const n = leftOnlyCorrect + rightOnlyCorrect;
  if (n === 0) {
    return { discordant: 0, statistic: 0, pValue: 1, significantAt05: false };
  }
  const diff = Math.abs(leftOnlyCorrect - rightOnlyCorrect);
  const statistic = diff <= 1 ? 0 : ((diff - 1) ** 2) / n;
  const k = Math.min(leftOnlyCorrect, rightOnlyCorrect);
  if (k * 2 === n) {
    return { discordant: n, statistic, pValue: 1, significantAt05: false };
  }
  const logP = logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1) - n * Math.LN2;
  let term = Math.exp(logP);
  let tail = term;
  if (term > 0) {
    for (let i = k; i >= 1; i -= 1) {
      term *= i / (n - i + 1);
      tail += term;
      if (term <= tail * 1e-15) break;
    }
  }
  const pValue = Math.min(1, Math.max(0, 2 * tail));
  return { discordant: n, statistic, pValue, significantAt05: pValue < 0.05 };
}

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
function percentile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  const a = s[lo] ?? 0, b = s[hi] ?? a;
  return lo === hi ? a : a + (b - a) * (i - lo);
}
function ece(records: DecisionRecord[], bins = 10): number | undefined {
  const rs = records.filter((r): r is DecisionRecord & { confidence: number; isMatch: boolean } =>
    typeof r.confidence === "number" && typeof r.isMatch === "boolean");
  if (!rs.length) return undefined;
  let total = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    const low = bin / bins, high = (bin + 1) / bins;
    const group = rs.filter((r) => {
      const c = Math.max(0, Math.min(1, r.confidence));
      return bin === bins - 1 ? c >= low && c <= high : c >= low && c < high;
    });
    if (!group.length) continue;
    total += (group.length / rs.length) *
      Math.abs(mean(group.map((r) => r.isMatch ? 1 : 0)) - mean(group.map((r) => r.confidence)));
  }
  return total;
}
function brier(records: DecisionRecord[]): number | undefined {
  const scores: number[] = [];
  for (const r of records) {
    if (!r.referenceAction || !r.probabilities) continue;
    const entries = Object.entries(r.probabilities);
    if (!entries.length) continue;
    let s = entries.reduce((acc, [a, p]) => acc + (p - (a === r.referenceAction ? 1 : 0)) ** 2, 0);
    if (!(r.referenceAction in r.probabilities)) s += 1;
    scores.push(s);
  }
  return scores.length ? mean(scores) : undefined;
}

export function summarize(agentId: string, records: DecisionRecord[], pricing?: PricingSnapshot): AgentSummary {
  const successes = records.filter((r) => !r.error).length;
  const refs = records.filter((r) => typeof r.referenceAction === "string");
  const matches = refs.filter((r) => r.isMatch === true).length;
  const conf = records.flatMap((r) => typeof r.confidence === "number" ? [r.confidence] : []);
  const out: AgentSummary = {
    agentId,
    decisions: records.length,
    successes,
    successRate: records.length ? successes / records.length : 0,
    legalActionRate: records.length ? records.filter((r) => r.isLegal).length / records.length : 0,
    referenceCount: refs.length,
    exactMatches: matches,
    meanLatencyMs: mean(records.map((r) => r.latencyMs)),
    p50LatencyMs: percentile(records.map((r) => r.latencyMs), 0.5),
    p95LatencyMs: percentile(records.map((r) => r.latencyMs), 0.95),
    inputTokens: records.reduce((s, r) => s + (r.inputTokens ?? 0), 0),
    outputTokens: records.reduce((s, r) => s + (r.outputTokens ?? 0), 0),
  };
  const providerCalls: ProviderCallRecord[] = records.flatMap((record) => record.providerCalls ?? []);
  if (providerCalls.length) {
    const usageReported = providerCalls.filter((call) => call.usage !== undefined);
    const sumField = (field: "inputTokens" | "outputTokens" | "totalTokens" | "cachedInputTokens" | "reasoningTokens"): number | undefined => {
      const values = providerCalls.flatMap((call) => typeof call.usage?.[field] === "number" ? [call.usage[field]!] : []);
      return values.length ? values.reduce((sum, value) => sum + value, 0) : undefined;
    };
    const input = sumField("inputTokens");
    const output = sumField("outputTokens");
    const total = sumField("totalTokens");
    const cached = sumField("cachedInputTokens");
    const reasoning = sumField("reasoningTokens");
    const providerLatencies = providerCalls.map((call) => call.latencyMs);
    const canonicalBytes = providerCalls.map((call) => call.canonicalInputBytes);
    out.providerDecisionCount = providerCalls.length;
    out.modelDecisionCount = providerCalls.reduce((sum, call) => sum + call.logicalCallCount, 0);
    out.usageReportedDecisionCount = usageReported.length;
    out.latencyP50Ms = percentile(providerLatencies, 0.5);
    out.latencyP95Ms = percentile(providerLatencies, 0.95);
    if (records.length) out.canonicalInputBytesPerDecision = canonicalBytes.reduce((sum, value) => sum + value, 0) / records.length;
    if (pricing) {
      const cost = costPerDecisionUsd(providerCalls, pricing, records.length);
      if (cost !== undefined) out.costPerDecisionUsd = cost;
    }
    if (input !== undefined) {
      out.inputTokens = input;
      if (records.length) out.inputTokensPerDecision = input / records.length;
    }
    if (output !== undefined) {
      out.outputTokens = output;
      if (records.length) out.outputTokensPerDecision = output / records.length;
    }
    if (total !== undefined) {
      out.totalTokens = total;
      if (records.length) out.totalTokensPerDecision = total / records.length;
    }
    if (cached !== undefined) {
      out.cachedInputTokens = cached;
      if (records.length) out.cachedInputTokensPerDecision = cached / records.length;
    }
    if (reasoning !== undefined) {
      out.reasoningTokens = reasoning;
      if (records.length) out.reasoningTokensPerDecision = reasoning / records.length;
    }
  }
  if (refs.length) {
    out.exactMatchRate = matches / refs.length;
    const ci = wilsonScoreInterval(matches, refs.length);
    if (ci) out.exactMatchRateCi95 = ci;
  }
  if (conf.length) out.averageConfidence = mean(conf);
  const calibration = ece(records); if (calibration !== undefined) out.referenceEce = calibration;
  const bs = brier(records); if (bs !== undefined) out.brierScore = bs;
  return out;
}

function orderedAgentIds(records: DecisionRecord[], agentOrder?: string[]): string[] {
  if (agentOrder && agentOrder.length > 0) return [...new Set(agentOrder)];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const record of records) {
    if (!seen.has(record.agentId)) {
      seen.add(record.agentId);
      ordered.push(record.agentId);
    }
  }
  return ordered;
}

/** Pairwise two-sided exact McNemar comparisons across all agent pairs sharing reference-labeled samples. */
export function computePairwiseComparisons(
  records: DecisionRecord[],
  agentOrder?: string[],
): BenchmarkPairwiseComparison[] {
  const agents = orderedAgentIds(records, agentOrder);
  if (agents.length < 2) return [];

  const byAgent = new Map<string, Map<string, boolean>>();
  for (const agentId of agents) byAgent.set(agentId, new Map());
  for (const record of records) {
    if (typeof record.referenceAction !== "string" || typeof record.isMatch !== "boolean") continue;
    byAgent.get(record.agentId)?.set(record.sampleId, record.isMatch);
  }

  const comparisons: BenchmarkPairwiseComparison[] = [];
  for (let i = 0; i < agents.length; i += 1) {
    const leftAgentId = agents[i]!;
    const leftMap = byAgent.get(leftAgentId)!;
    for (let j = i + 1; j < agents.length; j += 1) {
      const rightAgentId = agents[j]!;
      const rightMap = byAgent.get(rightAgentId)!;
      let bothCorrect = 0;
      let leftOnlyCorrect = 0;
      let rightOnlyCorrect = 0;
      let bothIncorrect = 0;
      for (const [sampleId, leftMatch] of leftMap.entries()) {
        const rightMatch = rightMap.get(sampleId);
        if (rightMatch === undefined) continue;
        if (leftMatch && rightMatch) bothCorrect += 1;
        else if (leftMatch && !rightMatch) leftOnlyCorrect += 1;
        else if (!leftMatch && rightMatch) rightOnlyCorrect += 1;
        else bothIncorrect += 1;
      }
      const pairedSamples = bothCorrect + leftOnlyCorrect + rightOnlyCorrect + bothIncorrect;
      if (pairedSamples === 0) continue;
      const leftExactMatchRate = (bothCorrect + leftOnlyCorrect) / pairedSamples;
      const rightExactMatchRate = (bothCorrect + rightOnlyCorrect) / pairedSamples;
      const { discordant, statistic, pValue, significantAt05 } = mcnemarExactTest(leftOnlyCorrect, rightOnlyCorrect);
      comparisons.push({
        leftAgentId,
        rightAgentId,
        pairedSamples,
        bothCorrect,
        leftOnlyCorrect,
        rightOnlyCorrect,
        bothIncorrect,
        discordant,
        leftExactMatchRate,
        rightExactMatchRate,
        exactMatchRateDiff: leftExactMatchRate - rightExactMatchRate,
        statistic,
        pValue,
        method: "mcnemar-exact",
        significantAt05,
      });
    }
  }
  return comparisons;
}

/** Per-tag breakdown of benchmark metrics. Returns [] when no samples carry tags. */
export function computeTagBreakdown(
  samples: DecisionSample[],
  records: DecisionRecord[],
  agentOrder?: string[],
): TagBreakdownEntry[] {
  const tagToSampleIds = new Map<string, Set<string>>();
  for (const sample of samples) {
    if (!sample.tags || sample.tags.length === 0) continue;
    for (const rawTag of sample.tags) {
      const tag = rawTag.trim();
      if (!tag) continue;
      let ids = tagToSampleIds.get(tag);
      if (!ids) {
        ids = new Set<string>();
        tagToSampleIds.set(tag, ids);
      }
      ids.add(sample.id);
    }
  }
  if (tagToSampleIds.size === 0) return [];

  const agents = orderedAgentIds(records, agentOrder);
  const sortedTags = [...tagToSampleIds.keys()].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);

  return sortedTags.map((tag) => {
    const sampleIds = tagToSampleIds.get(tag)!;
    const tagAgents: TagAgentBreakdown[] = agents.map((agentId) => {
      const subset = records.filter((record) => record.agentId === agentId && sampleIds.has(record.sampleId));
      const summary = summarize(agentId, subset);
      return {
        agentId,
        decisions: summary.decisions,
        successes: summary.successes,
        successRate: summary.successRate,
        legalActionRate: summary.legalActionRate,
        referenceCount: summary.referenceCount,
        exactMatches: summary.exactMatches,
        ...(summary.exactMatchRate !== undefined ? { exactMatchRate: summary.exactMatchRate } : {}),
        ...(summary.exactMatchRateCi95 !== undefined ? { exactMatchRateCi95: summary.exactMatchRateCi95 } : {}),
        ...(summary.averageConfidence !== undefined ? { averageConfidence: summary.averageConfidence } : {}),
        ...(summary.referenceEce !== undefined ? { referenceEce: summary.referenceEce } : {}),
        ...(summary.brierScore !== undefined ? { brierScore: summary.brierScore } : {}),
      };
    });
    return {
      tag,
      sampleCount: sampleIds.size,
      agents: tagAgents,
    };
  });
}
