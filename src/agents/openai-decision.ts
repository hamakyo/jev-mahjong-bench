import { performance } from "node:perf_hooks";
import type {
  AgentDecision,
  DecisionSample,
  GameDecisionInput,
  TokenUsage,
} from "../types.js";
import { inspectGameDecisionInput } from "../game/input.js";
import {
  numericProviderCounters,
  requestJson,
  type HttpRetryOptions,
} from "../providers/http.js";
import { createProviderDecisionRequest } from "../providers/prompt.js";
import {
  ProviderRequestError,
  type NormalizedUsage,
  type ProviderCallRecord,
} from "../providers/types.js";
import {
  asObject,
  buildDecisionMetadata,
  buildDecisionProviderCall,
  buildDiscardDecisionOptions,
  buildGameDecisionOptions,
  buildSingleActionShortCircuitDecision,
  createAbortError,
  DISCARD_DECISION_INSTRUCTIONS,
  extractMappedProbabilities,
  finiteNumber,
  GAME_DECISION_INSTRUCTIONS,
  resolveDecisionsEndpoint,
  validateChoiceString,
  wrapDecisionError,
  type DecisionMahjongAgent,
  type DecisionOption,
  type DecisionProviderIdentity,
} from "./decision-common.js";

export const OPENAI_DECISION_AGENT_ID = "openai-decision" as const;
export const DEFAULT_OPENAI_DECISION_MODEL = "gpt-6-luna" as const;
export const DEFAULT_OPENAI_DECISIONS_BASE_URL = "https://api.openai.com/v1" as const;
export const OPENAI_DECISIONS_ENDPOINT_FAMILY = "openai-decisions" as const;
const MAX_OPENAI_DECISION_CHOICES = 255;

export interface OpenAiDecisionAgentOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  retry?: HttpRetryOptions;
}

interface ParsedOpenAiDecisionAnswer {
  choice: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

interface ParsedOpenAiDecisionResponse {
  answer: ParsedOpenAiDecisionAnswer;
  returnedModel?: string;
  normalizedUsage?: NormalizedUsage;
  usage?: TokenUsage;
}

export function resolveOpenAiDecisionsEndpoint(baseUrl?: string): string {
  return resolveDecisionsEndpoint(
    baseUrl,
    "OPENAI_DECISIONS_BASE_URL",
    DEFAULT_OPENAI_DECISIONS_BASE_URL,
    "v1",
  );
}

function parseUsage(rawUsage: unknown): { normalizedUsage?: NormalizedUsage; usage?: TokenUsage } {
  const usageObject = asObject(rawUsage);
  if (!usageObject) {
    return {
      usage: { outputTokens: 0 },
      normalizedUsage: { outputTokens: 0 },
    };
  }
  const inputDetails = asObject(usageObject.input_tokens_details);
  const outputDetails = asObject(usageObject.output_tokens_details);
  const inputTokens = finiteNumber(usageObject.input_tokens)
    ?? finiteNumber(usageObject.inputTokens);
  const outputTokens = finiteNumber(usageObject.output_tokens)
    ?? finiteNumber(usageObject.outputTokens)
    ?? 0;
  const cachedInputTokens = finiteNumber(inputDetails?.cached_tokens)
    ?? finiteNumber(usageObject.cached_tokens)
    ?? finiteNumber(usageObject.cached_input_tokens)
    ?? finiteNumber(usageObject.cachedInputTokens);
  const rawCacheWriteTokens = finiteNumber(inputDetails?.cache_write_tokens)
    ?? finiteNumber(inputDetails?.cache_creation_input_tokens)
    ?? finiteNumber(usageObject.cache_write_tokens)
    ?? finiteNumber(usageObject.cache_creation_input_tokens);
  const cacheCreationInputTokens = rawCacheWriteTokens !== undefined && rawCacheWriteTokens > 0
    ? rawCacheWriteTokens
    : undefined;
  const rawReasoningTokens = finiteNumber(outputDetails?.reasoning_tokens)
    ?? finiteNumber(usageObject.reasoning_tokens);
  const reasoningTokens = rawReasoningTokens !== undefined && rawReasoningTokens > 0
    ? rawReasoningTokens
    : undefined;
  const totalTokens = finiteNumber(usageObject.total_tokens)
    ?? finiteNumber(usageObject.totalTokens)
    ?? (inputTokens !== undefined ? inputTokens + outputTokens : undefined);
  const uncachedInputTokens = inputTokens === undefined
    ? undefined
    : Math.max(0, inputTokens - (cachedInputTokens ?? 0) - (cacheCreationInputTokens ?? 0));
  const providerReported = numericProviderCounters(usageObject);

  const normalizedUsage: NormalizedUsage = {
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokenAccounting: "inclusive" as const, inputTokens } : {}),
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(providerReported ? { providerReported } : {}),
  };
  const usage: TokenUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    outputTokens,
  };
  return { normalizedUsage, usage };
}

function parseDecisionResponse(
  raw: unknown,
  questionName: string,
  optionKeyToActionId: ReadonlyMap<string, string>,
): ParsedOpenAiDecisionResponse {
  const root = asObject(raw);
  const answers = Array.isArray(root?.answers) ? root.answers : undefined;
  if (!answers || answers.length === 0) {
    throw new Error("OpenAI Decisions response is missing answers");
  }
  const answer = answers
    .map((entry) => asObject(entry))
    .find((entry) => entry?.name === questionName)
    ?? (answers.length === 1 ? asObject(answers[0]) : undefined);
  if (!answer) {
    throw new Error(`OpenAI Decisions response is missing answer "${questionName}"`);
  }
  if (answer.type === "refusal") {
    throw new Error(`OpenAI Decisions API refused to answer "${questionName}"`);
  }
  if (answer.type !== undefined && answer.type !== "choice") {
    throw new Error(`OpenAI Decisions response returned unexpected answer type "${String(answer.type)}" for "${questionName}"`);
  }
  const rawChoice = validateChoiceString(
    answer.choice,
    `OpenAI Decisions response is missing choice for "${questionName}"`,
  );
  const mappedChoice = optionKeyToActionId.get(rawChoice) ?? rawChoice;

  let probabilities: Record<string, number> | undefined;
  if (Array.isArray(answer.probabilities)) {
    const entries: Array<[string, unknown]> = [];
    for (const entry of answer.probabilities) {
      const item = asObject(entry);
      if (!item || typeof item.value !== "string") continue;
      entries.push([item.value, item.probability]);
    }
    probabilities = extractMappedProbabilities(entries, optionKeyToActionId);
  }

  const confidence = finiteNumber(answer.confidence);
  const returnedModel = typeof root?.model === "string" && root.model ? root.model : undefined;
  const { normalizedUsage, usage } = parseUsage(root?.usage);
  return {
    answer: {
      choice: mappedChoice,
      ...(probabilities ? { probabilities } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
    },
    ...(returnedModel ? { returnedModel } : {}),
    ...(normalizedUsage ? { normalizedUsage } : {}),
    ...(usage ? { usage } : {}),
  };
}

export class OpenAiDecisionAgent implements DecisionMahjongAgent {
  readonly id = OPENAI_DECISION_AGENT_ID;
  readonly model: string;
  readonly endpoint: string;
  private readonly apiKey: string;
  private readonly retryOptions: HttpRetryOptions | undefined;
  lastProviderCalls: ProviderCallRecord[] | undefined;

  constructor(options: OpenAiDecisionAgentOptions = {}) {
    const apiKey = (options.apiKey ?? process.env.OPENAI_API_KEY ?? "").trim();
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is required for the OpenAI Decision agent");
    }
    this.apiKey = apiKey;
    this.model = (options.model ?? process.env.OPENAI_DECISION_MODEL ?? DEFAULT_OPENAI_DECISION_MODEL).trim()
      || DEFAULT_OPENAI_DECISION_MODEL;
    this.endpoint = resolveOpenAiDecisionsEndpoint(options.baseUrl);
    this.retryOptions = options.retry;
  }

  private identity(): DecisionProviderIdentity {
    return {
      agentId: this.id,
      providerId: "openai",
      model: this.model,
      endpointFamily: OPENAI_DECISIONS_ENDPOINT_FAMILY,
    };
  }

  private async requestChoice(
    canonicalInput: string,
    canonicalInputBytes: number,
    questionName: string,
    instructions: string,
    options: DecisionOption[],
    signal?: AbortSignal,
  ): Promise<AgentDecision> {
    this.lastProviderCalls = undefined;
    if (signal?.aborted) throw createAbortError();
    if (options.length === 0) {
      throw new Error("OpenAI Decision agent requires at least one legal action");
    }
    const identity = this.identity();
    if (options.length === 1) {
      const { decision, providerCall } = buildSingleActionShortCircuitDecision(
        identity,
        options[0]!.actionId,
        canonicalInputBytes,
      );
      this.lastProviderCalls = [structuredClone(providerCall)];
      return decision;
    }
    if (options.length > MAX_OPENAI_DECISION_CHOICES) {
      const call = buildDecisionProviderCall(
        identity,
        canonicalInputBytes,
        performance.now(),
        { attempts: 0, retryCount: 0, totalBackoffMs: 0, statuses: [] },
        { errorCategory: "invalid-request" },
      );
      this.lastProviderCalls = [structuredClone(call)];
      throw new ProviderRequestError(
        `OpenAI Decisions API supports 2 to ${MAX_OPENAI_DECISION_CHOICES} choices; received ${options.length}`,
        call,
        "invalid-request",
      );
    }

    const optionKeyToActionId = new Map<string, string>();
    const choices = options.map((option) => {
      optionKeyToActionId.set(option.actionId, option.actionId);
      return {
        value: option.actionId,
        description: option.description,
      };
    });

    const payload = {
      model: this.model,
      input: canonicalInput,
      questions: [
        {
          type: "choice",
          name: questionName,
          instructions,
          choices,
        },
      ],
    };

    const startedAt = performance.now();
    try {
      const response = await requestJson<ParsedOpenAiDecisionResponse>({
        url: this.endpoint,
        init: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        },
        ...(signal ? { signal } : {}),
        ...(this.retryOptions ? { retry: this.retryOptions } : {}),
        parse: (value) => parseDecisionResponse(value, questionName, optionKeyToActionId),
      });
      if (signal?.aborted) throw createAbortError();

      const parsed = response.body;
      const providerCall = buildDecisionProviderCall(identity, canonicalInputBytes, startedAt, response.metadata, {
        ...(parsed.normalizedUsage ? { usage: parsed.normalizedUsage } : {}),
        finishReason: "completed",
      });
      this.lastProviderCalls = [structuredClone(providerCall)];

      return {
        action: parsed.answer.choice,
        ...(parsed.answer.probabilities ? { probabilities: parsed.answer.probabilities } : {}),
        ...(parsed.answer.confidence !== undefined ? { confidence: parsed.answer.confidence } : {}),
        ...(parsed.usage ? { usage: parsed.usage } : {}),
        ...(parsed.normalizedUsage ? { normalizedUsage: parsed.normalizedUsage } : {}),
        providerCalls: [providerCall],
        metadata: buildDecisionMetadata(identity, canonicalInputBytes, response.metadata, {
          ...(parsed.returnedModel ? { returnedModel: parsed.returnedModel } : {}),
        }),
      };
    } catch (error) {
      const { wrapped, providerCall } = wrapDecisionError(
        identity,
        error,
        canonicalInputBytes,
        startedAt,
        signal ? { signal } : {},
      );
      this.lastProviderCalls = [structuredClone(providerCall)];
      throw wrapped;
    }
  }

  async decide(sample: DecisionSample, signal?: AbortSignal): Promise<AgentDecision> {
    if (signal?.aborted) throw createAbortError();
    const request = createProviderDecisionRequest(sample);
    return this.requestChoice(
      request.canonicalInput,
      request.canonicalInputBytes,
      "discard",
      DISCARD_DECISION_INSTRUCTIONS,
      buildDiscardDecisionOptions(sample.legalActions),
      signal,
    );
  }

  async decideGame(input: GameDecisionInput, signal?: AbortSignal): Promise<AgentDecision> {
    if (signal?.aborted) throw createAbortError();
    inspectGameDecisionInput(input);
    const request = createProviderDecisionRequest(input);
    return this.requestChoice(
      request.canonicalInput,
      request.canonicalInputBytes,
      "gameAction",
      GAME_DECISION_INSTRUCTIONS,
      buildGameDecisionOptions(input.legalActions),
      signal,
    );
  }
}
