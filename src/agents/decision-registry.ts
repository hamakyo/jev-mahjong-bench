import { createHash } from "node:crypto";
import type { GameAgentWithMetadata } from "./agent.js";
import { DecisionGameAgent, type DecisionMahjongAgent } from "./decision-common.js";
import {
  DEFAULT_GEMINI_DECISION_MODEL,
  GEMINI_DECISION_AGENT_ID,
  GEMINI_DECISIONS_ENDPOINT_FAMILY,
  GeminiDecisionAgent,
} from "./gemini-decision.js";
import {
  DEFAULT_JEV_MODEL,
  JEV_AGENT_ID,
  JEV_ENDPOINT_FAMILY,
  JevAgent,
} from "./jev.js";
import {
  DEFAULT_OPENAI_DECISION_MODEL,
  OPENAI_DECISION_AGENT_ID,
  OPENAI_DECISIONS_ENDPOINT_FAMILY,
  OpenAiDecisionAgent,
} from "./openai-decision.js";
import { canonicalJson } from "../mjai/tiles.js";

export const DECISION_AGENT_IDS = [
  JEV_AGENT_ID,
  GEMINI_DECISION_AGENT_ID,
  OPENAI_DECISION_AGENT_ID,
] as const;

export type DecisionAgentId = (typeof DECISION_AGENT_IDS)[number];

export interface DecisionAgentDescriptor {
  readonly id: DecisionAgentId;
  readonly displayName: string;
  readonly providerId: string;
  /** Safe provider label exposed in metadata, Web UI, and published manifests. */
  readonly provider: string;
  readonly defaultModel: string;
  readonly modelEnvVar: string;
  readonly modelFallbackEnvVars?: readonly string[];
  readonly apiKeyEnvVar: string;
  readonly reasoningEffortEnvVar?: string;
  readonly defaultReasoningEffort?: string;
  readonly endpointFamily: string;
  readonly adapter: string;
  readonly supportsHybridPrimary: boolean;
  /** Key used in benchmark `report.json` metadata (e.g. `geminiDecisionModel`). */
  readonly benchmarkMetadataModelKey: string;
  /** Key used in tournament `tournament.json` `models` object (e.g. `geminiDecision`). */
  readonly tournamentMetadataKey: string;
  readonly alwaysIncludeInTournamentModels?: boolean;
  resolveModel(): string;
  resolveReasoningEffort?(): string;
  isConfigured(): boolean;
  createAgent(): DecisionMahjongAgent;
  createGameAgent(): GameAgentWithMetadata;
}

export interface DecisionAgentWebCatalogEntry {
  id: DecisionAgentId;
  provider: string;
  model: string;
  configured: boolean;
  availability: "available" | "missing-credentials";
  adapter: string;
  fingerprint: string;
}

export interface DecisionAgentModelSummary {
  id: DecisionAgentId;
  provider: string;
  model: string;
  reasoningEffort?: string;
}

function resolveEnvModel(
  defaultModel: string,
  primaryEnvVar: string,
  fallbackEnvVars: readonly string[] = [],
): string {
  for (const envName of [primaryEnvVar, ...fallbackEnvVars]) {
    const value = process.env[envName]?.trim();
    if (value) return value;
  }
  return defaultModel;
}

function isEnvConfigured(envName: string): boolean {
  return Boolean(process.env[envName]?.trim());
}

const DESCRIPTORS: readonly DecisionAgentDescriptor[] = [
  {
    id: JEV_AGENT_ID,
    displayName: "Jev (TypeSafe AI)",
    providerId: JEV_AGENT_ID,
    provider: "typesafe",
    defaultModel: DEFAULT_JEV_MODEL,
    modelEnvVar: "TYPESAFE_MODEL",
    modelFallbackEnvVars: ["TYPESAFE_DEFAULT_MODEL"],
    apiKeyEnvVar: "TYPESAFE_API_KEY",
    reasoningEffortEnvVar: "TYPESAFE_REASONING_EFFORT",
    defaultReasoningEffort: "default",
    endpointFamily: JEV_ENDPOINT_FAMILY,
    adapter: "decisions",
    supportsHybridPrimary: true,
    benchmarkMetadataModelKey: "jevModel",
    tournamentMetadataKey: "jev",
    alwaysIncludeInTournamentModels: true,
    resolveModel: () => resolveEnvModel(DEFAULT_JEV_MODEL, "TYPESAFE_MODEL", ["TYPESAFE_DEFAULT_MODEL"]),
    resolveReasoningEffort: () => process.env.TYPESAFE_REASONING_EFFORT?.trim() || "default",
    isConfigured: () => isEnvConfigured("TYPESAFE_API_KEY"),
    createAgent: () => new JevAgent(),
    createGameAgent: () => new DecisionGameAgent(new JevAgent(), JEV_AGENT_ID),
  },
  {
    id: GEMINI_DECISION_AGENT_ID,
    displayName: "Gemini Decisions",
    providerId: "gemini",
    provider: "gemini",
    defaultModel: DEFAULT_GEMINI_DECISION_MODEL,
    modelEnvVar: "GEMINI_DECISION_MODEL",
    apiKeyEnvVar: "GEMINI_API_KEY",
    endpointFamily: GEMINI_DECISIONS_ENDPOINT_FAMILY,
    adapter: "decisions",
    supportsHybridPrimary: true,
    benchmarkMetadataModelKey: "geminiDecisionModel",
    tournamentMetadataKey: "geminiDecision",
    resolveModel: () => resolveEnvModel(DEFAULT_GEMINI_DECISION_MODEL, "GEMINI_DECISION_MODEL"),
    isConfigured: () => isEnvConfigured("GEMINI_API_KEY"),
    createAgent: () => new GeminiDecisionAgent(),
    createGameAgent: () => new DecisionGameAgent(new GeminiDecisionAgent(), GEMINI_DECISION_AGENT_ID),
  },
  {
    id: OPENAI_DECISION_AGENT_ID,
    displayName: "OpenAI Decisions",
    providerId: "openai",
    provider: "openai",
    defaultModel: DEFAULT_OPENAI_DECISION_MODEL,
    modelEnvVar: "OPENAI_DECISION_MODEL",
    apiKeyEnvVar: "OPENAI_API_KEY",
    endpointFamily: OPENAI_DECISIONS_ENDPOINT_FAMILY,
    adapter: "decisions",
    supportsHybridPrimary: true,
    benchmarkMetadataModelKey: "openaiDecisionModel",
    tournamentMetadataKey: "openaiDecision",
    resolveModel: () => resolveEnvModel(DEFAULT_OPENAI_DECISION_MODEL, "OPENAI_DECISION_MODEL"),
    isConfigured: () => isEnvConfigured("OPENAI_API_KEY"),
    createAgent: () => new OpenAiDecisionAgent(),
    createGameAgent: () => new DecisionGameAgent(new OpenAiDecisionAgent(), OPENAI_DECISION_AGENT_ID),
  },
];

const BY_ID: ReadonlyMap<string, DecisionAgentDescriptor> = new Map(
  DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]),
);

export function listDecisionAgents(): readonly DecisionAgentDescriptor[] {
  return DESCRIPTORS;
}

export function listDecisionAgentIds(): readonly DecisionAgentId[] {
  return DESCRIPTORS.map((descriptor) => descriptor.id);
}

export function listHybridPrimaryAgents(): readonly DecisionAgentDescriptor[] {
  return DESCRIPTORS.filter((descriptor) => descriptor.supportsHybridPrimary);
}

export function listHybridPrimaryAgentIds(): readonly DecisionAgentId[] {
  return listHybridPrimaryAgents().map((descriptor) => descriptor.id);
}

export function isDecisionAgentId(id: string): id is DecisionAgentId {
  return BY_ID.has(id);
}

export function isHybridPrimaryAgentId(id: string): id is DecisionAgentId {
  return BY_ID.get(id)?.supportsHybridPrimary === true;
}

export function getDecisionAgent(id: string): DecisionAgentDescriptor | undefined {
  return BY_ID.get(id);
}

export function requireDecisionAgent(id: string): DecisionAgentDescriptor {
  const descriptor = BY_ID.get(id);
  if (!descriptor) {
    throw new Error(`Unknown decision agent "${id}". Expected: ${listDecisionAgentIds().join(", ")}`);
  }
  return descriptor;
}

export function createDecisionAgent(id: string): DecisionMahjongAgent {
  return requireDecisionAgent(id).createAgent();
}

export function createDecisionGameAgent(id: string): GameAgentWithMetadata {
  return requireDecisionAgent(id).createGameAgent();
}

export function decisionAgentWebCatalogEntries(): DecisionAgentWebCatalogEntry[] {
  return DESCRIPTORS.map((descriptor) => {
    const model = descriptor.resolveModel();
    const configured = descriptor.isConfigured();
    return {
      id: descriptor.id,
      provider: descriptor.provider,
      model,
      configured,
      availability: configured ? "available" : "missing-credentials",
      adapter: descriptor.adapter,
      fingerprint: createHash("sha256")
        .update(canonicalJson({ id: descriptor.id, provider: descriptor.provider, model }), "utf8")
        .digest("hex"),
    };
  });
}

export function decisionAgentBenchmarkMetadata(selectedAgentIds: Iterable<string>): Record<string, unknown> {
  const selected = new Set(selectedAgentIds);
  const result: Record<string, unknown> = {};
  const decisionModels: Record<string, DecisionAgentModelSummary> = {};
  for (const descriptor of DESCRIPTORS) {
    if (!selected.has(descriptor.id)) continue;
    const model = descriptor.resolveModel();
    const reasoningEffort = descriptor.resolveReasoningEffort?.();
    result[descriptor.benchmarkMetadataModelKey] = model;
    decisionModels[descriptor.id] = {
      id: descriptor.id,
      provider: descriptor.provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  if (Object.keys(decisionModels).length > 0) {
    result.decisionModels = decisionModels;
  }
  return result;
}

export function decisionAgentTournamentMetadata(selectedAgentIds: Iterable<string>): Record<string, Record<string, unknown>> {
  const selected = new Set(selectedAgentIds);
  const result: Record<string, Record<string, unknown>> = {};
  for (const descriptor of DESCRIPTORS) {
    if (!descriptor.alwaysIncludeInTournamentModels && !selected.has(descriptor.id)) continue;
    const reasoningEffort = descriptor.resolveReasoningEffort?.();
    result[descriptor.tournamentMetadataKey] = {
      provider: descriptor.provider,
      model: descriptor.resolveModel(),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  return result;
}

export function decisionAgentHybridSettings(primaryId: DecisionAgentId): Record<string, unknown> {
  const descriptor = requireDecisionAgent(primaryId);
  const reasoningEffort = descriptor.resolveReasoningEffort?.();
  if (descriptor.id === JEV_AGENT_ID) {
    return {
      jevModel: descriptor.resolveModel(),
      jevReasoningEffort: reasoningEffort ?? "default",
    };
  }
  return {
    [descriptor.benchmarkMetadataModelKey]: descriptor.resolveModel(),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function decisionAgentSweepMetadata(primaryId: DecisionAgentId): { model: string; reasoningEffort: string } {
  const descriptor = requireDecisionAgent(primaryId);
  return {
    model: descriptor.resolveModel(),
    reasoningEffort: descriptor.resolveReasoningEffort?.() ?? "default",
  };
}
