import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import {
  APIConnectionError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  choice,
  InternalServerError,
  PermissionDeniedError,
  RateLimitError,
  TypeSafeClient,
  UnprocessableEntityError,
  type Fetch,
  type RetryPolicy,
} from "@typesafe-ai/sdk";
import type {
  AgentDecision,
  DecisionSample,
  GameDecisionInput,
  TokenUsage,
} from "../types.js";
import { inspectGameDecisionInput } from "../game/input.js";
import {
  numericProviderCounters,
  type HttpAttemptMetadata,
} from "../providers/http.js";
import { createProviderDecisionRequest } from "../providers/prompt.js";
import type {
  NormalizedUsage,
  ProviderCallRecord,
  ProviderErrorCategory,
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
  validateChoiceString,
  wrapDecisionError,
  type DecisionMahjongAgent,
  type DecisionOption,
  type DecisionProviderIdentity,
} from "./decision-common.js";

export const JEV_AGENT_ID = "jev" as const;
export const DEFAULT_JEV_MODEL = "system-one" as const;
export const JEV_ENDPOINT_FAMILY = "decisions" as const;

export interface JevAgentOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  retry?: Partial<RetryPolicy>;
  fetch?: Fetch;
  /** Optional pre-configured client (primarily for offline unit tests). */
  client?: Pick<TypeSafeClient, "systemOne"> & { defaultModel?: string };
}

class InvalidJevResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidJevResponseError";
  }
}

const requestAttemptStorage = new AsyncLocalStorage<HttpAttemptMetadata>();

function parseJevUsage(rawUsage: unknown): { normalizedUsage?: NormalizedUsage; usage?: TokenUsage } {
  const usageObject = asObject(rawUsage);
  if (!usageObject) return {};
  const inputTokens = finiteNumber(usageObject.input_tokens)
    ?? finiteNumber(usageObject.inputTokens);
  const outputTokens = finiteNumber(usageObject.output_tokens)
    ?? finiteNumber(usageObject.outputTokens);
  const cachedInputTokens = finiteNumber(usageObject.cached_input_tokens)
    ?? finiteNumber(usageObject.cached_tokens)
    ?? finiteNumber(usageObject.cachedInputTokens);
  const cacheCreationInputTokens = finiteNumber(usageObject.cache_creation_input_tokens)
    ?? finiteNumber(usageObject.cache_write_tokens)
    ?? finiteNumber(usageObject.cacheCreationInputTokens);
  const totalTokens = finiteNumber(usageObject.total_tokens)
    ?? finiteNumber(usageObject.totalTokens)
    ?? (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);
  const uncachedInputTokens = inputTokens === undefined
    ? undefined
    : Math.max(0, inputTokens - (cachedInputTokens ?? 0) - (cacheCreationInputTokens ?? 0));
  const providerReported = numericProviderCounters(usageObject);

  if (
    inputTokens === undefined
    && outputTokens === undefined
    && totalTokens === undefined
    && cachedInputTokens === undefined
    && cacheCreationInputTokens === undefined
    && !providerReported
  ) {
    return {};
  }

  const normalizedUsage: NormalizedUsage = {
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokenAccounting: "inclusive" as const, inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(providerReported ? { providerReported } : {}),
  };
  const usage: TokenUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
  return { normalizedUsage, usage };
}

function classifyJevError(error: unknown, signal?: AbortSignal): {
  category: ProviderErrorCategory;
  status?: number;
  requestId?: string;
} {
  if (signal?.aborted || error instanceof APIUserAbortError) {
    return { category: "aborted" };
  }
  if (error instanceof InvalidJevResponseError) {
    return { category: "invalid-response" };
  }
  if (error instanceof AuthenticationError || error instanceof PermissionDeniedError) {
    return {
      category: "authentication",
      status: error.status,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    };
  }
  if (error instanceof RateLimitError) {
    const quota = /insufficient[_ -]?quota|quota|billing|spend[_ -]?limit|payment|credit/i.test(error.message);
    return {
      category: quota ? "quota" : "rate-limit",
      status: error.status,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    };
  }
  if (error instanceof BadRequestError || error instanceof UnprocessableEntityError) {
    return {
      category: "invalid-request",
      status: error.status,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    };
  }
  if (error instanceof InternalServerError) {
    return {
      category: "server",
      status: error.status,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    };
  }
  if (error instanceof APIError) {
    const status = error.status;
    const category: ProviderErrorCategory = status === 401 || status === 403
      ? "authentication"
      : status === 429
        ? "rate-limit"
        : status >= 500
          ? "server"
          : status === 400 || status === 422
            ? "invalid-request"
            : "unknown";
    return {
      category,
      status,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    };
  }
  if (error instanceof APIConnectionError) {
    return { category: "network" };
  }
  return { category: "unknown" };
}

export class JevAgent implements DecisionMahjongAgent {
  readonly id = JEV_AGENT_ID;
  readonly model: string;
  private readonly client: Pick<TypeSafeClient, "systemOne">;
  private readonly explicitModel: string | undefined;
  lastProviderCalls: ProviderCallRecord[] | undefined;

  constructor(options: JevAgentOptions = {}) {
    this.explicitModel = options.model?.trim() || undefined;
    if (options.client) {
      this.client = options.client;
      this.model = this.explicitModel
        ?? process.env.TYPESAFE_MODEL?.trim()
        ?? process.env.TYPESAFE_DEFAULT_MODEL?.trim()
        ?? options.client.defaultModel
        ?? DEFAULT_JEV_MODEL;
      return;
    }

    const apiKey = (options.apiKey ?? process.env.TYPESAFE_API_KEY ?? "").trim();
    if (!apiKey) {
      throw new Error("TYPESAFE_API_KEY is required for the Jev agent");
    }

    const trackedFetch: Fetch = async (input, init) => {
      const tracker = requestAttemptStorage.getStore();
      if (tracker) tracker.attempts += 1;
      const transport = options.fetch ?? (globalThis.fetch as Fetch);
      const response = await transport(input, init);
      if (tracker) {
        tracker.statuses.push(response.status);
        tracker.retryCount = Math.max(0, tracker.attempts - 1);
        const requestId = response.headers.get("x-typesafe-request-id")
          ?? response.headers.get("x-request-id")
          ?? response.headers.get("request-id");
        if (requestId) {
          tracker.requestIds ??= [];
          tracker.requestIds.push(requestId);
        }
      }
      return response;
    };

    const client = new TypeSafeClient({
      apiKey,
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
      ...(this.explicitModel ? { defaultModel: this.explicitModel } : {}),
      ...(options.retry ? { retry: options.retry } : {}),
      fetch: trackedFetch,
    });
    this.client = client;
    this.model = this.explicitModel
      ?? process.env.TYPESAFE_MODEL?.trim()
      ?? process.env.TYPESAFE_DEFAULT_MODEL?.trim()
      ?? client.defaultModel
      ?? DEFAULT_JEV_MODEL;
  }

  private identity(model = this.model): DecisionProviderIdentity {
    return {
      agentId: this.id,
      providerId: JEV_AGENT_ID,
      provider: "typesafe",
      model,
      endpointFamily: JEV_ENDPOINT_FAMILY,
    };
  }

  private async requestChoice(
    state: Record<string, unknown>,
    canonicalInputBytes: number,
    questionKey: string,
    instructions: string,
    options: DecisionOption[],
    signal?: AbortSignal,
  ): Promise<AgentDecision> {
    this.lastProviderCalls = undefined;
    if (signal?.aborted) throw createAbortError();
    if (options.length === 0) {
      throw new Error("Jev agent requires at least one legal action");
    }
    if (options.length === 1) {
      const { decision, providerCall } = buildSingleActionShortCircuitDecision(
        this.identity(),
        options[0]!.actionId,
        canonicalInputBytes,
      );
      this.lastProviderCalls = [structuredClone(providerCall)];
      return decision;
    }

    const optionKeyToActionId = new Map<string, string>();
    const criteria: Record<string, string> = {};
    for (const option of options) {
      optionKeyToActionId.set(option.actionId, option.actionId);
      criteria[option.actionId] = option.description;
    }

    const tracker: HttpAttemptMetadata = {
      attempts: 0,
      retryCount: 0,
      totalBackoffMs: 0,
      statuses: [],
    };
    const startedAt = performance.now();
    try {
      const response = await requestAttemptStorage.run(tracker, () =>
        this.client.systemOne(
          {
            state: state as any,
            questions: {
              [questionKey]: choice(instructions, criteria),
            },
            ...(this.explicitModel ? { model: this.explicitModel } : {}),
          },
          signal ? { signal } : undefined,
        ),
      );
      if (signal?.aborted) throw createAbortError();

      const root = asObject(response);
      const answers = asObject(root?.answers);
      const answer = asObject(answers?.[questionKey]);
      if (!answer) {
        throw new InvalidJevResponseError(`Jev response is missing answers.${questionKey}`);
      }
      const rawChoice = validateChoiceString(
        answer.choice,
        `Jev response is missing answers.${questionKey}.choice`,
      );
      const mappedChoice = optionKeyToActionId.get(rawChoice) ?? rawChoice;
      const rawProbabilities = asObject(answer.probabilities);
      const probabilities = rawProbabilities
        ? extractMappedProbabilities(Object.entries(rawProbabilities), optionKeyToActionId)
        : undefined;
      const confidence = finiteNumber(answer.confidence);
      const returnedModel = typeof root?.model === "string" && root.model.trim() ? root.model.trim() : undefined;
      const { normalizedUsage, usage } = parseJevUsage(root?.usage);

      const attemptMetadata: HttpAttemptMetadata = tracker.attempts > 0
        ? tracker
        : { attempts: 1, retryCount: 0, totalBackoffMs: 0, statuses: [] };
      const callIdentity = this.identity(returnedModel ?? this.model);
      const providerCall = buildDecisionProviderCall(
        callIdentity,
        canonicalInputBytes,
        startedAt,
        attemptMetadata,
        {
          ...(normalizedUsage ? { usage: normalizedUsage } : {}),
          finishReason: "completed",
        },
      );
      this.lastProviderCalls = [structuredClone(providerCall)];

      return {
        action: mappedChoice,
        ...(probabilities ? { probabilities } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(usage ? { usage } : {}),
        ...(normalizedUsage ? { normalizedUsage } : {}),
        providerCalls: [providerCall],
        metadata: buildDecisionMetadata(callIdentity, canonicalInputBytes, attemptMetadata, {
          ...(returnedModel ? { returnedModel } : {}),
        }),
      };
    } catch (error) {
      const classified = classifyJevError(error, signal);
      if (classified.requestId) {
        tracker.requestIds ??= [];
        if (!tracker.requestIds.includes(classified.requestId)) {
          tracker.requestIds.push(classified.requestId);
        }
      }
      const attemptMetadata: HttpAttemptMetadata = tracker.attempts > 0
        ? tracker
        : {
          attempts: classified.category === "aborted" ? 0 : 1,
          retryCount: 0,
          totalBackoffMs: 0,
          statuses: classified.status !== undefined ? [classified.status] : [],
          ...(tracker.requestIds?.length ? { requestIds: [...tracker.requestIds] } : {}),
        };
      const { wrapped, providerCall } = wrapDecisionError(
        this.identity(),
        error,
        canonicalInputBytes,
        startedAt,
        {
          ...(signal ? { signal } : {}),
          category: classified.category,
          metadata: attemptMetadata,
          ...(classified.status !== undefined ? { status: classified.status } : {}),
        },
      );
      this.lastProviderCalls = [structuredClone(providerCall)];
      throw wrapped;
    }
  }

  async decide(sample: DecisionSample, signal?: AbortSignal): Promise<AgentDecision> {
    if (signal?.aborted) throw createAbortError();
    const request = createProviderDecisionRequest(sample);
    const options = buildDiscardDecisionOptions(sample.legalActions);
    return this.requestChoice(
      { ...sample.state, legalActions: sample.legalActions },
      request.canonicalInputBytes,
      "discard",
      DISCARD_DECISION_INSTRUCTIONS,
      options,
      signal,
    );
  }

  async decideGame(input: GameDecisionInput, signal?: AbortSignal): Promise<AgentDecision> {
    if (signal?.aborted) throw createAbortError();
    inspectGameDecisionInput(input);
    const request = createProviderDecisionRequest(input);
    const options = buildGameDecisionOptions(input.legalActions);
    return this.requestChoice(
      {
        ...input.state,
        legalActions: input.legalActions.map((action) => ({
          id: action.id,
          type: action.type,
          mjai: action.mjai,
        })),
      },
      request.canonicalInputBytes,
      "gameAction",
      GAME_DECISION_INSTRUCTIONS,
      options,
      signal,
    );
  }
}
