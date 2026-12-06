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

export const GEMINI_DECISION_AGENT_ID = "gemini-decision" as const;
export const DEFAULT_GEMINI_DECISION_MODEL = "gemini-decision-1" as const;
export const DEFAULT_GEMINI_DECISIONS_BASE_URL = "https://generativelanguage.googleapis.com" as const;
export const GEMINI_DECISIONS_ENDPOINT_FAMILY = "gemini-decisions" as const;
const MAX_GEMINI_DECISION_CHOICES = 255;

export interface GeminiDecisionAgentOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  retry?: HttpRetryOptions;
}

interface ParsedGeminiDecisionAnswer {
  choice: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

interface ParsedGeminiDecisionResponse {
  answer: ParsedGeminiDecisionAnswer;
  normalizedUsage?: NormalizedUsage;
  usage?: TokenUsage;
}

export function resolveGeminiDecisionsEndpoint(baseUrl?: string): string {
  return resolveDecisionsEndpoint(
    baseUrl,
    "GEMINI_DECISIONS_BASE_URL",
    DEFAULT_GEMINI_DECISIONS_BASE_URL,
    "v1beta",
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
  const inputTokens = finiteNumber(usageObject.total_input_tokens)
    ?? finiteNumber(usageObject.totalInputTokens)
    ?? finiteNumber(usageObject.input_tokens)
    ?? finiteNumber(usageObject.inputTokens)
    ?? finiteNumber(usageObject.initial_input_tokens)
    ?? finiteNumber(usageObject.initialInputTokens);
  const outputTokens = finiteNumber(usageObject.total_output_tokens)
    ?? finiteNumber(usageObject.totalOutputTokens)
    ?? finiteNumber(usageObject.output_tokens)
    ?? finiteNumber(usageObject.outputTokens)
    ?? 0;
  const cachedInputTokens = finiteNumber(usageObject.cached_input_tokens)
    ?? finiteNumber(usageObject.cachedInputTokens);
  const totalTokens = finiteNumber(usageObject.total_tokens)
    ?? finiteNumber(usageObject.totalTokens)
    ?? (inputTokens !== undefined ? inputTokens + outputTokens : undefined);
  const uncachedInputTokens = inputTokens === undefined
    ? undefined
    : cachedInputTokens === undefined
      ? inputTokens
      : Math.max(0, inputTokens - cachedInputTokens);
  const providerReported = numericProviderCounters(usageObject);

  const normalizedUsage: NormalizedUsage = {
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokenAccounting: "inclusive" as const, inputTokens } : {}),
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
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
  questionKey: string,
  optionKeyToActionId: ReadonlyMap<string, string>,
): ParsedGeminiDecisionResponse {
  const root = asObject(raw);
  const answers = asObject(root?.answers);
  const answer = asObject(answers?.[questionKey]);
  if (!answer) {
    throw new Error(`Gemini Decisions response is missing answers.${questionKey}`);
  }
  const rawChoice = validateChoiceString(
    answer.choice,
    `Gemini Decisions response is missing answers.${questionKey}.choice`,
  );
  const mappedChoice = optionKeyToActionId.get(rawChoice) ?? rawChoice;

  const rawProbabilities = asObject(answer.probabilities);
  const probabilities = rawProbabilities
    ? extractMappedProbabilities(Object.entries(rawProbabilities), optionKeyToActionId)
    : undefined;

  const confidence = finiteNumber(answer.confidence);
  const { normalizedUsage, usage } = parseUsage(root?.usage);
  return {
    answer: {
      choice: mappedChoice,
      ...(probabilities ? { probabilities } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
    },
    ...(normalizedUsage ? { normalizedUsage } : {}),
    ...(usage ? { usage } : {}),
  };
}

export class GeminiDecisionAgent implements DecisionMahjongAgent {
  readonly id = GEMINI_DECISION_AGENT_ID;
  readonly model: string;
  readonly endpoint: string;
  private readonly apiKey: string;
  private readonly retryOptions: HttpRetryOptions | undefined;
  lastProviderCalls: ProviderCallRecord[] | undefined;

  constructor(options: GeminiDecisionAgentOptions = {}) {
    const apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is required for the Gemini Decision agent");
    }
    this.apiKey = apiKey;
    this.model = (options.model ?? process.env.GEMINI_DECISION_MODEL ?? DEFAULT_GEMINI_DECISION_MODEL).trim()
      || DEFAULT_GEMINI_DECISION_MODEL;
    this.endpoint = resolveGeminiDecisionsEndpoint(options.baseUrl);
    this.retryOptions = options.retry;
  }

  private identity(): DecisionProviderIdentity {
    return {
      agentId: this.id,
      providerId: "gemini",
      model: this.model,
      endpointFamily: GEMINI_DECISIONS_ENDPOINT_FAMILY,
    };
  }

  private async requestChoice(
    canonicalInput: string,
    canonicalInputBytes: number,
    questionKey: string,
    instructions: string,
    options: DecisionOption[],
    signal?: AbortSignal,
  ): Promise<AgentDecision> {
    this.lastProviderCalls = undefined;
    if (signal?.aborted) throw createAbortError();
    if (options.length === 0) {
      throw new Error("Gemini Decision agent requires at least one legal action");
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
    if (options.length > MAX_GEMINI_DECISION_CHOICES) {
      const call = buildDecisionProviderCall(
        identity,
        canonicalInputBytes,
        performance.now(),
        { attempts: 0, retryCount: 0, totalBackoffMs: 0, statuses: [] },
        { errorCategory: "invalid-request" },
      );
      this.lastProviderCalls = [structuredClone(call)];
      throw new ProviderRequestError(
        `Gemini Decisions API supports 2 to ${MAX_GEMINI_DECISION_CHOICES} choices; received ${options.length}`,
        call,
        "invalid-request",
      );
    }

    const optionKeyToActionId = new Map<string, string>();
    const criteria: Record<string, string> = {};
    for (const option of options) {
      optionKeyToActionId.set(option.actionId, option.actionId);
      criteria[option.actionId] = option.description;
    }

    const payload = {
      model: this.model,
      input: canonicalInput,
      questions: {
        [questionKey]: {
          type: "choice",
          instructions,
          criteria,
        },
      },
    };

    const startedAt = performance.now();
    try {
      const response = await requestJson<ParsedGeminiDecisionResponse>({
        url: this.endpoint,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.apiKey,
          },
          body: JSON.stringify(payload),
        },
        ...(signal ? { signal } : {}),
        ...(this.retryOptions ? { retry: this.retryOptions } : {}),
        parse: (value) => parseDecisionResponse(value, questionKey, optionKeyToActionId),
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
        metadata: buildDecisionMetadata(identity, canonicalInputBytes, response.metadata),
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
