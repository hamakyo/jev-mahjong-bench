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

export function resolveGeminiDecisionsEndpoint(baseUrl?: string): string {
  const raw = baseUrl !== undefined
    ? baseUrl.trim()
    : (process.env.GEMINI_DECISIONS_BASE_URL?.trim() || DEFAULT_GEMINI_DECISIONS_BASE_URL);
  if (!raw) throw new Error("GEMINI_DECISIONS_BASE_URL must be a non-empty http(s) URL");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("GEMINI_DECISIONS_BASE_URL must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("GEMINI_DECISIONS_BASE_URL must be an absolute http(s) URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("GEMINI_DECISIONS_BASE_URL must not contain credentials");
  }
  const normalized = raw.replace(/\/+$/, "");
  if (normalized.endsWith("/decisions")) return normalized;
  if (normalized.endsWith("/v1beta")) return `${normalized}/decisions`;
  return `${normalized}/v1beta/decisions`;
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
    ...(inputTokens !== undefined ? { inputTokens } : {}),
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
  if (typeof answer.choice !== "string" || !answer.choice) {
    throw new Error(`Gemini Decisions response is missing answers.${questionKey}.choice`);
  }
  const mappedChoice = optionKeyToActionId.get(answer.choice) ?? answer.choice;

  let probabilities: Record<string, number> | undefined;
  const rawProbabilities = asObject(answer.probabilities);
  if (rawProbabilities) {
    const mapped: Record<string, number> = {};
    for (const [key, value] of Object.entries(rawProbabilities)) {
      const probability = finiteNumber(value);
      if (probability === undefined) continue;
      const actionId = optionKeyToActionId.get(key);
      if (actionId !== undefined) mapped[actionId] = probability;
    }
    if (Object.keys(mapped).length) probabilities = mapped;
  }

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

export class GeminiDecisionAgent implements MahjongAgent {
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

  private buildProviderCall(
    canonicalInputBytes: number,
    startedAt: number,
    metadata: HttpAttemptMetadata,
    extras: Partial<Pick<ProviderCallRecord, "usage" | "finishReason" | "errorCategory">> = {},
  ): ProviderCallRecord {
    return {
      providerId: "gemini",
      modelId: this.id,
      model: this.model,
      endpointFamily: GEMINI_DECISIONS_ENDPOINT_FAMILY,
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
      providerId: "gemini",
      modelId: this.id,
      model: this.model,
      endpointFamily: GEMINI_DECISIONS_ENDPOINT_FAMILY,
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
        provider: "gemini",
        providerId: "gemini",
        modelId: this.id,
        requestedModel: this.model,
        endpointFamily: GEMINI_DECISIONS_ENDPOINT_FAMILY,
        canonicalInputBytes,
        shortCircuited: true,
        shortCircuitReason: "single-legal-action",
      },
    };
  }

  private async requestChoice(
    canonicalInput: string,
    canonicalInputBytes: number,
    questionKey: string,
    instructions: string,
    options: Array<{ actionId: string; description: string }>,
    signal?: AbortSignal,
  ): Promise<AgentDecision> {
    this.lastProviderCalls = undefined;
    if (signal?.aborted) throw abortError();
    if (options.length === 0) {
      throw new Error("Gemini Decision agent requires at least one legal action");
    }
    if (options.length === 1) {
      return this.shortCircuitDecision(options[0]!.actionId, canonicalInputBytes);
    }
    if (options.length > MAX_GEMINI_DECISION_CHOICES) {
      const call = this.buildProviderCall(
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
          provider: "gemini",
          providerId: "gemini",
          modelId: this.id,
          requestedModel: this.model,
          endpointFamily: GEMINI_DECISIONS_ENDPOINT_FAMILY,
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
          provider: "gemini",
          providerId: "gemini",
          modelId: this.id,
          requestedModel: this.model,
          endpointFamily: GEMINI_DECISIONS_ENDPOINT_FAMILY,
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
