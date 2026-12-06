export interface RateLimiterClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface RateLimiter {
  readonly rpm: number;
  readonly intervalMs: number;
  acquire(signal?: AbortSignal): Promise<void>;
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === "AbortError") return reason;
    const error = new Error(reason.message);
    error.name = "AbortError";
    return error;
  }
  const message = typeof reason === "string" && reason.trim() ? reason : "operation aborted";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const defaultRateLimiterClock: RateLimiterClock = {
  now: () => Date.now(),
  sleep: defaultSleep,
};

export function validateRpm(value: number, label = "--rpm"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number`);
  }
  return value;
}

export function parseAgentRpm(raw: string): Record<string, number> {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("--agent-rpm must contain at least one agentId=rpm pair");
  const result: Record<string, number> = {};
  for (const part of trimmed.split(",")) {
    const entry = part.trim();
    if (!entry) throw new Error(`Invalid --agent-rpm entry in "${raw}"; expected agentId=rpm,...`);
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0 || eqIndex === entry.length - 1 || entry.indexOf("=", eqIndex + 1) >= 0) {
      throw new Error(`Invalid --agent-rpm entry "${entry}"; expected agentId=rpm`);
    }
    const agentId = entry.slice(0, eqIndex).trim();
    const rawRpm = entry.slice(eqIndex + 1).trim();
    if (!agentId) throw new Error(`Invalid --agent-rpm entry "${entry}"; agent ID cannot be empty`);
    if (Object.prototype.hasOwnProperty.call(result, agentId)) {
      throw new Error(`Duplicate agent ID "${agentId}" in --agent-rpm`);
    }
    const rpm = Number(rawRpm);
    result[agentId] = validateRpm(rpm, `--agent-rpm (${agentId})`);
  }
  return result;
}

export function formatAgentRpm(map: Readonly<Record<string, number>>): string {
  return Object.entries(map)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([agentId, rpm]) => `${agentId}=${rpm}`)
    .join(",");
}

export interface ResolvedAgentRpm {
  rpm: number;
  key: string;
}

export function resolveAgentRpmMatch(
  agentId: string,
  requestedName: string | undefined,
  defaultRpm: number | undefined,
  agentRpm: Readonly<Record<string, number>> | undefined,
): ResolvedAgentRpm | undefined {
  if (agentRpm) {
    if (agentRpm[agentId] !== undefined) return { rpm: agentRpm[agentId]!, key: `agent-rpm:${agentId}` };
    if (requestedName && agentRpm[requestedName] !== undefined) {
      return { rpm: agentRpm[requestedName]!, key: `agent-rpm:${requestedName}` };
    }
    const atPrefix = agentId.split("@")[0];
    if (atPrefix && agentRpm[atPrefix] !== undefined) return { rpm: agentRpm[atPrefix]!, key: `agent-rpm:${atPrefix}` };
    const colonPrefix = agentId.split(":")[0];
    if (colonPrefix && agentRpm[colonPrefix] !== undefined) {
      return { rpm: agentRpm[colonPrefix]!, key: `agent-rpm:${colonPrefix}` };
    }
  }
  if (defaultRpm !== undefined) {
    return { rpm: defaultRpm, key: `rpm:${agentId}` };
  }
  return undefined;
}

export function resolveAgentRpm(
  agentId: string,
  requestedName: string | undefined,
  defaultRpm: number | undefined,
  agentRpm: Readonly<Record<string, number>> | undefined,
): number | undefined {
  return resolveAgentRpmMatch(agentId, requestedName, defaultRpm, agentRpm)?.rpm;
}

export interface AgentRateLimiterPoolOptions {
  rpm?: number;
  agentRpm?: Readonly<Record<string, number>>;
  clock?: RateLimiterClock;
}

/**
 * Maintains one shared RpmRateLimiter per resolved agent key across a run
 * (for example, across seats and rotated games in a tournament).
 */
export class AgentRateLimiterPool {
  private readonly defaultRpm: number | undefined;
  private readonly agentRpm: Readonly<Record<string, number>> | undefined;
  private readonly clock: RateLimiterClock;
  private readonly limiters = new Map<string, RateLimiter>();

  constructor(options: AgentRateLimiterPoolOptions = {}) {
    if (options.rpm !== undefined) validateRpm(options.rpm, "--rpm");
    if (options.agentRpm) {
      for (const [agentId, value] of Object.entries(options.agentRpm)) {
        validateRpm(value, `--agent-rpm (${agentId})`);
      }
    }
    this.defaultRpm = options.rpm;
    this.agentRpm = options.agentRpm;
    this.clock = options.clock ?? defaultRateLimiterClock;
  }

  forAgent(agentId: string, requestedName?: string): RateLimiter | undefined {
    const resolved = resolveAgentRpmMatch(agentId, requestedName, this.defaultRpm, this.agentRpm);
    if (!resolved) return undefined;
    const existing = this.limiters.get(resolved.key);
    if (existing) return existing;
    const created = new RpmRateLimiter(resolved.rpm, this.clock);
    this.limiters.set(resolved.key, created);
    return created;
  }
}

interface QueueEntry {
  grant: () => void;
  cleanup: () => void;
}

/**
 * Concurrency-safe paced token bucket (capacity 1, refill rate rpm / 60s).
 * Serializes dispatch slots in FIFO order so concurrent callers never exceed
 * `rpm` requests per minute, while supporting AbortSignal cancellation both
 * while queued and while sleeping.
 */
export class RpmRateLimiter implements RateLimiter {
  readonly rpm: number;
  readonly intervalMs: number;
  private readonly clock: RateLimiterClock;
  private nextAllowedAt = Number.NEGATIVE_INFINITY;
  private busy = false;
  private readonly queue: QueueEntry[] = [];

  constructor(rpm: number, clock: RateLimiterClock = defaultRateLimiterClock) {
    this.rpm = validateRpm(rpm, "rpm");
    this.intervalMs = 60_000 / this.rpm;
    this.clock = clock;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw createAbortError(signal.reason);
    await this.lock(signal);
    try {
      if (signal?.aborted) throw createAbortError(signal.reason);
      const waitMs = this.nextAllowedAt - this.clock.now();
      if (waitMs > 0) {
        await this.clock.sleep(waitMs, signal);
        if (signal?.aborted) throw createAbortError(signal.reason);
      }
      const dispatchedAt = this.clock.now();
      this.nextAllowedAt = Math.max(dispatchedAt, this.nextAllowedAt) + this.intervalMs;
    } finally {
      this.unlock();
    }
  }

  private lock(signal?: AbortSignal): Promise<void> {
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        cleanup();
        reject(createAbortError(signal?.reason));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const entry: QueueEntry = {
        grant: resolve,
        cleanup,
      };
      this.queue.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private unlock(): void {
    const next = this.queue.shift();
    if (next) {
      next.cleanup();
      next.grant();
    } else {
      this.busy = false;
    }
  }
}
