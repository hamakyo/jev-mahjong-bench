import type { MahjongAgent } from "./agent.js";
import { GeminiDecisionAgent } from "./gemini-decision.js";
import {
  DEFAULT_HYBRID_PRIMARY,
  DEFAULT_HYBRID_THRESHOLD,
  HybridAgent,
  parseHybridAgentSpec,
  validateHybridPrimary,
  type HybridPrimaryAgentId,
} from "./hybrid.js";
import { JevAgent } from "./jev.js";
import { MortalAgent, type MortalConfig } from "./mortal.js";
import { OpenAiDecisionAgent } from "./openai-decision.js";
import { RandomAgent } from "./random.js";
import { GenericLlmAgent } from "./llm.js";
import { createModelRegistry, ModelRegistry } from "../providers/registry.js";
import { createProvider } from "../providers/index.js";

export interface AgentFactoryOptions {
  mortalConfig?: MortalConfig;
  hybridThreshold?: number;
  hybridPrimary?: HybridPrimaryAgentId;
  hybridFallbackModel?: string;
  modelRegistry?: ModelRegistry;
}

export function createAgents(names: string[], seed: number, options: AgentFactoryOptions = {}): MahjongAgent[] {
  const registry = options.modelRegistry ?? createModelRegistry();
  const fallbackModelId = options.hybridFallbackModel ?? "gpt";
  const defaultPrimary = options.hybridPrimary ? validateHybridPrimary(options.hybridPrimary) : DEFAULT_HYBRID_PRIMARY;
  return names.map((raw) => {
    const name = raw.trim();
    const hybrid = parseHybridAgentSpec(name);
    if (hybrid) {
      const primaryId = hybrid.primary ?? defaultPrimary;
      const primary = primaryId === "gemini-decision"
        ? new GeminiDecisionAgent()
        : primaryId === "openai-decision"
          ? new OpenAiDecisionAgent()
          : new JevAgent();
      const fallbackModel = registry.resolve(fallbackModelId);
      const fallback = new GenericLlmAgent(createProvider(fallbackModel), fallbackModel);
      return new HybridAgent(
        hybrid.threshold ?? options.hybridThreshold ?? DEFAULT_HYBRID_THRESHOLD,
        primary,
        fallback,
        primaryId,
      );
    }
    if (name === "jev") return new JevAgent();
    if (name === "gemini-decision") return new GeminiDecisionAgent();
    if (name === "openai-decision") return new OpenAiDecisionAgent();
    if (name === "random") return new RandomAgent(seed);
    if (name === "mortal") {
      if (!options.mortalConfig) throw new Error("Mortal agent requires --mortal-config");
      return new MortalAgent(options.mortalConfig);
    }
    if (name === "gpt" || registry.has(name)) {
      const model = registry.resolve(name);
      return new GenericLlmAgent(createProvider(model), model, name === "gpt" ? `gpt:${model.model}` : undefined);
    }
    throw new Error(`Unknown agent "${name}". Expected: jev, gemini-decision, openai-decision, gpt, hybrid, mortal, random, or a registered model ID`);
  });
}
