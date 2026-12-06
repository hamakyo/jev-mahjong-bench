import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentSummary,
  BenchmarkPairwiseComparison,
  DecisionRecord,
  ExactMatchRateCi95,
  TagBreakdownEntry,
} from "../types.js";
import type { BenchmarkStopReason } from "./budget.js";

const pct = (v?: number) => v === undefined ? "—" : `${(v * 100).toFixed(1)}%`;
const num = (v?: number, d = 1) => v === undefined ? "—" : v.toFixed(d);
const ci95 = (ci?: ExactMatchRateCi95) => ci === undefined ? "—" : `[${(ci.lower * 100).toFixed(1)}%, ${(ci.upper * 100).toFixed(1)}%]`;
const signedPp = (v: number) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}pp`;
const fmtPValue = (p: number) => p < 0.0001 ? "<0.0001" : p.toFixed(4);

export interface ReferencePolicyCount {
  policy: string;
  samples: number;
}

export interface BenchmarkRunStatus {
  stoppedEarly: boolean;
  stopReason?: BenchmarkStopReason;
  budgetUsd?: number;
  spentUsd?: number;
  resumed?: boolean;
  skippedFromCheckpoint?: number;
}

export interface ReportExtras {
  pairwiseComparisons?: BenchmarkPairwiseComparison[];
  tagBreakdown?: TagBreakdownEntry[];
}

function renderRunStatusSection(runStatus?: BenchmarkRunStatus): string {
  if (!runStatus) return "";
  const lines: string[] = [];
  if (runStatus.stoppedEarly) {
    const reason = runStatus.stopReason ?? "unknown";
    const budgetDetail = runStatus.budgetUsd !== undefined && runStatus.spentUsd !== undefined
      ? ` (spent $${runStatus.spentUsd.toFixed(6)} / budget $${runStatus.budgetUsd.toFixed(6)} USD)`
      : runStatus.spentUsd !== undefined
        ? ` (spent $${runStatus.spentUsd.toFixed(6)} USD)`
        : "";
    lines.push(`> **Stopped early** (\`${reason}\`)${budgetDetail}. Completed records are saved in \`records.jsonl\`; re-run with \`--resume\` to continue.`);
  } else if (runStatus.budgetUsd !== undefined && runStatus.spentUsd !== undefined) {
    lines.push(`> Budget usage: spent $${runStatus.spentUsd.toFixed(6)} of $${runStatus.budgetUsd.toFixed(6)} USD.`);
  }
  if (runStatus.resumed && (runStatus.skippedFromCheckpoint ?? 0) > 0) {
    lines.push(`> Resumed from checkpoint (\`records.jsonl\`): reused ${runStatus.skippedFromCheckpoint} completed decision(s).`);
  }
  return lines.length ? `\n${lines.join("\n\n")}\n` : "";
}

function renderPairwiseSection(comparisons: BenchmarkPairwiseComparison[]): string {
  if (comparisons.length === 0) return "";
  const rows = comparisons.map((c) =>
    `| ${c.leftAgentId} | ${c.rightAgentId} | ${c.pairedSamples} | ${pct(c.leftExactMatchRate)} | ${pct(c.rightExactMatchRate)} | ${signedPp(c.exactMatchRateDiff)} | ${c.leftOnlyCorrect} / ${c.rightOnlyCorrect} | ${num(c.statistic, 3)} | ${fmtPValue(c.pValue)} | ${c.significantAt05 ? "yes" : "no"} |`);
  return `
## Pairwise significance (McNemar exact test)

| Left | Right | Paired N | Left match | Right match | Diff | Left-only / Right-only | chi2 (cc) | p-value (exact) | p < 0.05 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
${rows.join("\n")}
`;
}

function renderTagBreakdownSection(tagBreakdown: TagBreakdownEntry[], referenceLabel: string): string {
  if (tagBreakdown.length === 0) return "";
  const rows: string[] = [];
  for (const entry of tagBreakdown) {
    for (const agent of entry.agents) {
      rows.push(
        `| ${entry.tag} | ${entry.sampleCount} | ${agent.agentId} | ${agent.decisions} | ${pct(agent.legalActionRate)} | ${pct(agent.exactMatchRate)} | ${ci95(agent.exactMatchRateCi95)} | ${num(agent.averageConfidence, 3)} | ${num(agent.referenceEce, 3)} | ${num(agent.brierScore, 3)} |`,
      );
    }
  }
  if (rows.length === 0) return "";
  return `
## Tag breakdown

| Tag | Samples | Agent | N | Legal | ${referenceLabel} | 95% CI | Avg conf | Ref ECE | Brier |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows.join("\n")}
`;
}

export function renderMarkdown(
  summaries: AgentSummary[],
  referenceLabel = "Reference agreement",
  referencePolicies: ReferencePolicyCount[] = [],
  runStatus?: BenchmarkRunStatus,
  extras?: ReportExtras,
): string {
  const rows = summaries.map((s) =>
    `| ${s.agentId} | ${s.decisions} | ${pct(s.successRate)} | ${pct(s.legalActionRate)} | ${pct(s.exactMatchRate)} | ${ci95(s.exactMatchRateCi95)} | ${num(s.meanLatencyMs)} | ${num(s.p50LatencyMs)} | ${num(s.p95LatencyMs)} | ${num(s.averageConfidence, 3)} | ${num(s.referenceEce, 3)} | ${num(s.brierScore, 3)} | ${s.inputTokens} / ${s.outputTokens} | ${num(s.modelDecisionCount)} / ${num(s.usageReportedDecisionCount)} | ${num(s.inputTokensPerDecision)} / ${num(s.outputTokensPerDecision)} / ${num(s.totalTokensPerDecision)} | ${num(s.cachedInputTokensPerDecision)} / ${num(s.reasoningTokensPerDecision)} | ${num(s.canonicalInputBytesPerDecision, 0)} | ${num(s.costPerDecisionUsd, 6)} |`);
  const statusSection = renderRunStatusSection(runStatus);
  const policySection = referencePolicies.length === 0 ? "" : `
## Reference policy breakdown

| Policy | Samples |
| --- | ---: |
${referencePolicies.map((item) => `| ${item.policy} | ${item.samples} |`).join("\n")}
`;
  const pairwiseSection = renderPairwiseSection(extras?.pairwiseComparisons ?? []);
  const tagSection = renderTagBreakdownSection(extras?.tagBreakdown ?? [], referenceLabel);
  return `# Benchmark report

| Agent | N | Success | Legal | ${referenceLabel} | 95% CI | Mean ms | p50 ms | p95 ms | Avg conf | Ref ECE | Brier | Tokens in/out | Calls / usage | In / out / total per decision | Cached / reasoning per decision | Canonical bytes/decision | Cost/decision |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows.join("\n")}

> ${referenceLabel} is agreement with the dataset's \`referenceAction\`, not absolute mahjong accuracy.
${statusSection}${policySection}${pairwiseSection}${tagSection}`;
}

export async function writeReport(
  outDir: string,
  summaries: AgentSummary[],
  records: DecisionRecord[],
  metadata: Record<string, unknown>,
  referenceLabel = "Reference agreement",
  referencePolicies: ReferencePolicyCount[] = [],
  runStatus?: BenchmarkRunStatus,
  extras?: ReportExtras,
) {
  await mkdir(outDir, { recursive: true });
  const pairwiseComparisons = extras?.pairwiseComparisons ?? [];
  const tagBreakdown = extras?.tagBreakdown ?? [];
  const reportPayload = {
    version: 2,
    generatedAt: new Date().toISOString(),
    referenceLabel,
    referencePolicies,
    metadata,
    summaries,
    ...(pairwiseComparisons.length > 0 ? { pairwiseComparisons } : {}),
    ...(tagBreakdown.length > 0 ? { tagBreakdown } : {}),
    records,
  };
  await Promise.all([
    writeFile(join(outDir, "report.json"), JSON.stringify(reportPayload, null, 2) + "\n"),
    writeFile(join(outDir, "report.md"), renderMarkdown(summaries, referenceLabel, referencePolicies, runStatus, extras)),
  ]);
}
