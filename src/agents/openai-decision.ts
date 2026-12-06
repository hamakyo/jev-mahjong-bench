import { performance } from "node:perf_hooks";
import type { MahjongAgent } from "./agent.js";
import type {
  AgentDecision,
  DecisionSample,
  GameDecisionInput,
  TokenUsage,
} from "../types.js";
import { canonicalJson } from "../mjai/tiles.js";
import { inspectGameDecisionInput } from "../game/input.js";
import {
  numericProviderCounters,
  ProviderHttpError,
  requestJson,
  type HttpAttemptMetadata,
  type HttpRetryOptions,
} from "../providers/http.js";
import { createProviderDecisionRequest } from "../providers/prompt.js";
import {
  ProviderRequestError,
  type NormalizedUsage,
  type ProviderCallRecord,
  type ProviderErrorCategory,
} from "../providers/types.js";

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

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function abortError(): Error {
  const error = new Error("agent call aborted");
  error.name = "AbortError";
  return error;
}

export function resolveOpenAiDecisionsEndpoint(baseUrl?: string): string {
  const raw = baseUrl !== undefined
    ? baseUrl.trim()
    : (process.env.OPENAI_DECISIONS_BASE_URL?.trim() || DEFAULT_OPENAI_DECISIONS_BASE_URL);
  if (!raw) throw new Error("OPENAI_DECISIONS_BASE_URL must be a non-empty http(s) URL");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("OPENAI_DECISIONS_BASE_URL must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("OPENAI_DECISIONS_BASE_URL must be an absolute http(s) URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("OPENAI_DECISIONS_BASE_URL must not contain credentials");
  }
  const normalized = raw.replace(/\/+$/, "");
  if (normalized.endsWith("/decisions")) return normalized;
  if (normalized.endsWith("/v1")) return `${normalized}/decisions`;
  return `${normalized}/v1/decisions`;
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
    ...(inputTokens !== undefined ? { inputTokens } : {}),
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
  if (typeof answer.choice !== "string" || !answer.choice) {
    throw new Error(`OpenAI Decisions response is missing choice for "${questionName}"`);
  }
  const mappedChoice = optionKeyToActionId.get(answer.choice) ?? answer.choice;

  let probabilities: Record<string, number> | undefined;
  if (Array.isArray(answer.probabilities)) {
    const mapped: Record<string, number> = {};
    for (const entry of answer.probabilities) {
      const item = asObject(entry);
      if (!item || typeof item.value !== "string") continue;
      const probability = finiteNumber(item.probability);
      if (probability === undefined) continue;
      const actionId = optionKeyToActionId.get(item.value);
      if (actionId !== undefined) mapped[actionId] = probability;
    }
    if (Object.keys(mapped).length) probabilities = mapped;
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

function zeroUsage(): { usage: TokenUsage; normalizedUsage: NormalizedUsage } {
  return {
    usage: { inputTokens: 0, outputTokens: 0 },
    normalizedUsage: {
      uncachedInputTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
  };
}

export class OpenAiDecisionAgent implements MahjongAgent {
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

  private buildProviderCall(
    canonicalInputBytes: number,
    startedAt: number,
    metadata: HttpAttemptMetadata,
    extras: Partial<Pick<ProviderCallRecord, "usage" | "finishReason" | "errorCategory">> = {},
  ): ProviderCallRecord {
    return {
      providerId: "openai",
      modelId: this.id,
      model: this.model,
      endpointFamily: OPENAI_DECISIONS_ENDPOINT_FAMILY,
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

  private shortCircuitDecision(onlyAction: string, canonicalInputBytes: number): AgentDecision {
    const { usage, normalizedUsage } = zeroUsage();
    const providerCall: ProviderCallRecord = {
      providerId: "openai",
      modelId: this.id,
      model: this.model,
      endpointFamily: OPENAI_DECISIONS_ENDPOINT_FAMILY,
      canonicalInputBytes,
      latencyMs: 0,
      logicalCallCount: 1,
      httpAttemptCount: 0,
      retryCount: 0,
      usage: structuredClone(normalizedUsage),
      finishReason: "short-circuit-single-legal-action",
    };
    this.lastProviderCalls = [structuredClone(providerCall)];
    return {
      action: onlyAction,
      probabilities: { [onlyAction]: 1 },
      confidence: 1,
      usage,
      normalizedUsage,
      providerCalls: [providerCall],
      metadata: {
        provider: "openai",
        providerId: "openai",
        modelId: this.id,
        requestedModel: this.model,
        endpointFamily: OPENAI_DECISIONS_ENDPOINT_FAMILY,
        canonicalInputBytes,
        shortCircuited: true,
        shortCircuitReason: "single-legal-action",
      },
    };
  }

  private async requestChoice(
    canonicalInput: string,
    canonicalInputBytes: number,
    questionName: string,
    instructions: string,
    options: Array<{ actionId: string; description: string }>,
    signal?: AbortSignal,
  ): Promise<AgentDecision> {
    this.lastProviderCalls = undefined;
    if (signal?.aborted) throw abortError();
    if (options.length === 0) {
      throw new Error("OpenAI Decision agent requires at least one legal action");
    }
    if (options.length === 1) {
      return this.shortCircuitDecision(options[0]!.actionId, canonicalInputBytes);
    }
    if (options.length > MAX_OPENAI_DECISION_CHOICES) {
      const call = this.buildProviderCall(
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
      if (signal?.aborted) throw abortError();

      const parsed = response.body;
      const providerCall = this.buildProviderCall(canonicalInputBytes, startedAt, response.metadata, {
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
        metadata: {
          provider: "openai",
          providerId: "openai",
          modelId: this.id,
          requestedModel: this.model,
          ...(parsed.returnedModel ? { returnedModel: parsed.returnedModel } : {}),
          endpointFamily: OPENAI_DECISIONS_ENDPOINT_FAMILY,
          canonicalInputBytes,
          attempts: response.metadata.attempts,
          retryCount: response.metadata.retryCount,
          totalBackoffMs: response.metadata.totalBackoffMs,
          statuses: [...response.metadata.statuses],
          ...(response.metadata.requestIds?.length ? { requestIds: [...response.metadata.requestIds] } : {}),
        },
      };
    } catch (error) {
      const http = error instanceof ProviderHttpError ? error : undefined;
      const category: ProviderErrorCategory = signal?.aborted ? "aborted" : http?.category ?? "unknown";
      const metadata: HttpAttemptMetadata = http?.metadata ?? { attempts: 0, retryCount: 0, totalBackoffMs: 0, statuses: [] };
      const providerCall = this.buildProviderCall(canonicalInputBytes, startedAt, metadata, {
        errorCategory: category,
      });
      this.lastProviderCalls = [structuredClone(providerCall)];
      const wrapped = new ProviderRequestError(
        error instanceof Error ? error.message : String(error),
        providerCall,
        category,
        http?.status,
        http?.code,
        metadata,
      );
      if (category === "aborted") wrapped.name = "AbortError";
      Object.assign(wrapped, {
        metadata: {
          provider: "openai",
          providerId: "openai",
          modelId: this.id,
          requestedModel: this.model,
          endpointFamily: OPENAI_DECISIONS_ENDPOINT_FAMILY,
          canonicalInputBytes,
          attempts: metadata.attempts,
          retryCount: metadata.retryCount,
          totalBackoffMs: metadata.totalBackoffMs,
          statuses: [...metadata.statuses],
          ...(metadata.requestIds?.length ? { requestIds: [...metadata.requestIds] } : {}),
          errorCategory: category,
          ...(http?.status !== undefined ? { status: http.status } : {}),
          ...(http?.code ? { code: http.code } : {}),
        },
      });
      throw wrapped;
    }
  }

  async decide(sample: DecisionSample, signal?: AbortSignal): Promise<AgentDecision> {
    if (signal?.aborted) throw abortError();
    const request = createProviderDecisionRequest(sample);
    const seen = new Set<string>();
    const options: Array<{ actionId: string; description: string }> = [];
    for (const action of sample.legalActions) {
      if (seen.has(action)) continue;
      seen.add(action);
      options.push({
        actionId: action,
        description: `Discard ${action} if it is the best discard for the given state.`,
      });
    }
    return this.requestChoice(
      request.canonicalInput,
      request.canonicalInputBytes,
      "discard",
      "Which legal tile should the player discard now to maximize riichi-mahjong playing strength?",
      options,
      signal,
    );
  }

  async decideGame(input: GameDecisionInput, signal?: AbortSignal): Promise<AgentDecision> {
    if (signal?.aborted) throw abortError();
    inspectGameDecisionInput(input);
    const request = createProviderDecisionRequest(input);
    const seen = new Set<string>();
    const options: Array<{ actionId: string; description: string }> = [];
    for (const action of input.legalActions) {
      if (seen.has(action.id)) continue;
      seen.add(action.id);
      options.push({
        actionId: action.id,
        description: `Choose this legal operation: type=${action.type}; MJAI=${canonicalJson(action.mjai)}`,
      });
    }
    return this.requestChoice(
      request.canonicalInput,
      request.canonicalInputBytes,
      "gameAction",
      "Choose exactly one legal MJAI operation for this complete riichi-mahjong turn. The option id is an identifier; use the operation type and MJAI payload to make the decision. It may be a discard, call, riichi, win, draw, abortive draw, pass, or other legal operation.",
      options,
      signal,
    );
  }
}
