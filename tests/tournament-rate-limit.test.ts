import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GameAgentWithMetadata } from "../src/agents/game.js";
import {
  AgentRateLimiterPool,
  createAbortError,
  RpmRateLimiter,
  type RateLimiterClock,
} from "../src/benchmark/rate-limit.js";
import { webDashboardHtml, webDashboardJs } from "../src/server/dashboard.js";
import { buildRunCommand, normalizeRunInput } from "../src/server/run-manager.js";
import {
  decide,
  runTournament,
  type AgentCallTails,
} from "../src/tournament/run.js";
import type { GameAction, GameObservation } from "../src/types.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const dummyAction: GameAction = {
  id: "action-none",
  type: "none",
  mjai: { type: "none", actor: 0 },
};

function makeObservation(turnIndex: number, extraState: Record<string, unknown> = {}): GameObservation {
  return {
    player: 0,
    newEvents: [JSON.stringify({ type: "start_game" })],
    events: [JSON.stringify({ type: "start_game" })],
    state: { round: "E1", hand: [], ...extraState },
    legalActions: [dummyAction],
    gameId: "test-game",
    handIndex: 0,
    turnIndex,
  };
}

function createFakeClock(): {
  clock: RateLimiterClock;
  getNow: () => number;
  sleeps: number[];
} {
  let now = 0;
  const sleeps: number[] = [];
  const clock: RateLimiterClock = {
    now: () => now,
    async sleep(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) throw createAbortError(signal.reason);
      sleeps.push(ms);
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      if (signal?.aborted) throw createAbortError(signal.reason);
      now += ms;
    },
  };
  return { clock, getNow: () => now, sleeps };
}

function createMockGameAgent(
  id: string,
  onAct?: (observation: GameObservation, signal?: AbortSignal) => void | Promise<void>,
): GameAgentWithMetadata {
  return {
    id,
    lastMetadata: undefined,
    lastUsage: undefined,
    lastProviderCalls: undefined,
    lastDiagnostics: undefined,
    async act(observation: GameObservation, signal?: AbortSignal): Promise<string> {
      if (signal?.aborted) throw createAbortError(signal.reason);
      await onAct?.(observation, signal);
      if (signal?.aborted) throw createAbortError(signal.reason);
      const pass = observation.legalActions.find((action) => action.type === "none");
      return (pass ?? observation.legalActions[0]!).id;
    },
  };
}

describe("tournament decide() rate limiting, timeout/latency isolation, and AbortSignal", () => {
  it("runs rate-limit wait before timeoutMs and latencyMs measurement", async () => {
    const waitMs = 120;
    let sleepCalls = 0;
    let currentTime = 0;
    const realDelayClock: RateLimiterClock = {
      now: () => currentTime,
      async sleep(ms: number, signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) throw createAbortError(signal.reason);
        sleepCalls += 1;
        await new Promise<void>((resolvePromise, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError(signal?.reason));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            currentTime += ms;
            resolvePromise();
          }, waitMs);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };
    const limiter = new RpmRateLimiter(60, realDelayClock); // 1000ms virtual interval, 120ms real sleep
    const agent = createMockGameAgent("gemini-decision");
    const tails: AgentCallTails = new WeakMap();

    // timeoutMs (50ms) is much shorter than the 120ms pacing wait.
    const first = await decide(makeObservation(0), agent, 50, tails, { rateLimiter: limiter });
    const second = await decide(makeObservation(1), agent, 50, tails, { rateLimiter: limiter });

    expect(sleepCalls).toBe(1);
    expect(first.record.isLegal).toBe(true);
    expect(first.record.fallbackReason).toBeUndefined();
    expect(second.record.isLegal).toBe(true);
    expect(second.record.fallbackReason).toBeUndefined();
    expect(second.record.error).toBeUndefined();
    // Pacing wait (120ms) must NOT be counted in record.latencyMs.
    expect(second.record.latencyMs).toBeLessThan(50);
  });

  it("still enforces per-move timeoutMs when the agent itself is slow after acquire", async () => {
    const { clock } = createFakeClock();
    const limiter = new RpmRateLimiter(18, clock);
    const slowAgent: GameAgentWithMetadata = {
      id: "slow-agent",
      lastMetadata: undefined,
      lastUsage: undefined,
      async act(_observation: GameObservation, signal?: AbortSignal): Promise<string> {
        await new Promise<void>((resolvePromise, reject) => {
          const timer = setTimeout(resolvePromise, 100);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(createAbortError(signal.reason));
          }, { once: true });
        });
        return dummyAction.id;
      },
      cancel: vi.fn(),
    };
    const tails: AgentCallTails = new WeakMap();

    const result = await decide(makeObservation(0), slowAgent, 25, tails, { rateLimiter: limiter });
    expect(result.record.fallbackReason).toBe("timeout");
    expect(result.record.error).toMatch(/timeout/);
  });

  it("does not consume a rate-limiter slot on llm-input-contract failure", async () => {
    const acquire = vi.fn(async () => undefined);
    const limiter = { rpm: 18, intervalMs: 60_000 / 18, acquire };
    const agent = createMockGameAgent("gemini-decision");
    const tails: AgentCallTails = new WeakMap();

    const result = await decide(
      makeObservation(0, { mjaiEvents: ["{}"] }),
      agent,
      50,
      tails,
      { rateLimiter: limiter },
    );
    expect(result.record.fallbackReason).toBe("llm-input-contract");
    expect(acquire).not.toHaveBeenCalled();
  });

  it("cancels rate-limit waiting immediately when AbortSignal aborts", async () => {
    // 1 RPM => 60,000ms interval; real sleep would block for a minute unless cancelled immediately.
    const limiter = new RpmRateLimiter(1);
    const act = vi.fn(async () => dummyAction.id);
    const agent: GameAgentWithMetadata = {
      id: "gemini-decision",
      lastMetadata: undefined,
      lastUsage: undefined,
      act,
    };
    const tails: AgentCallTails = new WeakMap();
    const controller = new AbortController();

    await decide(makeObservation(0), agent, 1_000, tails, {
      rateLimiter: limiter,
      signal: controller.signal,
    });
    expect(act).toHaveBeenCalledTimes(1);

    const startedAt = Date.now();
    const pending = decide(makeObservation(1), agent, 1_000, tails, {
      rateLimiter: limiter,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("tournament interrupted")), 10);

    await expect(pending).rejects.toMatchObject({
      name: "AbortError",
      message: "tournament interrupted",
    });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("shares one limiter per resolved agent across rotated seats and hybrid overrides", () => {
    const { clock } = createFakeClock();
    const pool = new AgentRateLimiterPool({
      rpm: 60,
      agentRpm: {
        "gemini-decision": 18,
        "hybrid:gemini-decision": 12,
        hybrid: 30,
      },
      clock,
    });

    const g1 = pool.forAgent("gemini-decision", "gemini-decision");
    const g2 = pool.forAgent("gemini-decision", "gemini-decision");
    expect(g1).toBeDefined();
    expect(g1).toBe(g2);
    expect(g1?.rpm).toBe(18);

    // More-specific hybrid:gemini-decision override takes precedence over hybrid
    const hg30 = pool.forAgent("hybrid:gemini-decision@0.30", "hybrid:gemini-decision@0.30");
    const hg40 = pool.forAgent("hybrid:gemini-decision@0.40", "hybrid:gemini-decision@0.40");
    expect(hg30?.rpm).toBe(12);
    expect(hg30).toBe(hg40);

    // Distinct agents falling back to --rpm get independent 60 RPM limiters
    const jev = pool.forAgent("jev", "jev");
    const openai = pool.forAgent("openai-decision", "openai-decision");
    expect(jev?.rpm).toBe(60);
    expect(openai?.rpm).toBe(60);
    expect(jev).not.toBe(openai);
  });
});

describe("runTournament() end-to-end RPM pacing with virtual clock", () => {
  it("enforces --rpm and --agent-rpm across multiple rotated games and preserves metadata/configSha256", async () => {
    const outPaced = await temporaryDirectory("jev-tourney-rpm-paced-");
    const { clock, getNow } = createFakeClock();
    const callsByAgent: Record<string, Array<{ gameId: string; at: number }>> = {
      "gemini-decision": [],
      "openai-decision": [],
      jev: [],
      random: [],
    };

    await runTournament({
      seats: ["gemini-decision", "openai-decision", "jev", "random"],
      games: 2,
      mode: "4p-red-single",
      rule: "tenhou",
      seed: 42,
      seatPolicy: "rotate",
      out: outPaced,
      timeoutMs: 1_000,
      rpm: 60, // 1000ms fallback for random
      agentRpm: {
        "gemini-decision": 18, // 3333.333...ms
        "openai-decision": 120, // 500ms
        jev: 120, // 500ms
      },
    }, {
      clock,
      createAgent: (name) => createMockGameAgent(name, (obs) => {
        callsByAgent[name]!.push({ gameId: obs.gameId, at: getNow() });
      }),
    });

    const expectedIntervals: Record<string, number> = {
      "gemini-decision": 60_000 / 18,
      "openai-decision": 60_000 / 120,
      jev: 60_000 / 120,
      random: 60_000 / 60,
    };

    for (const [agentId, entries] of Object.entries(callsByAgent)) {
      const uniqueGames = [...new Set(entries.map((entry) => entry.gameId))];
      expect(uniqueGames).toHaveLength(2);
      const minInterval = expectedIntervals[agentId]!;
      let checkedCrossGameBoundary = false;
      for (let i = 1; i < entries.length; i += 1) {
        const delta = entries[i]!.at - entries[i - 1]!.at;
        expect(delta).toBeGreaterThanOrEqual(minInterval - 1e-6);
        if (entries[i]!.gameId !== entries[i - 1]!.gameId) {
          checkedCrossGameBoundary = true;
        }
      }
      expect(checkedCrossGameBoundary).toBe(true);
    }

    const pacedReport = JSON.parse(await readFile(join(outPaced, "tournament.json"), "utf8")) as {
      settings: Record<string, unknown>;
      configSha256: string;
      errorCount: number;
    };
    expect(pacedReport.errorCount).toBe(0);
    expect(pacedReport.settings.rpm).toBe(60);
    expect(pacedReport.settings.agentRpm).toEqual({
      "gemini-decision": 18,
      jev: 120,
      "openai-decision": 120,
    });

    // When rpm/agentRpm are omitted, settings must not include them and configSha256 must stay stable.
    const outDefaultA = await temporaryDirectory("jev-tourney-rpm-default-a-");
    const outDefaultB = await temporaryDirectory("jev-tourney-rpm-default-b-");
    const baseOptions = {
      seats: ["gemini-decision", "openai-decision", "jev", "random"],
      games: 2,
      mode: "4p-red-single",
      rule: "tenhou",
      seed: 42,
      seatPolicy: "rotate" as const,
      timeoutMs: 1_000,
    };
    await runTournament({ ...baseOptions, out: outDefaultA }, {
      createAgent: (name) => createMockGameAgent(name),
    });
    await runTournament({ ...baseOptions, out: outDefaultB }, {
      createAgent: (name) => createMockGameAgent(name),
    });
    const reportA = JSON.parse(await readFile(join(outDefaultA, "tournament.json"), "utf8")) as {
      settings: Record<string, unknown>;
      configSha256: string;
    };
    const reportB = JSON.parse(await readFile(join(outDefaultB, "tournament.json"), "utf8")) as {
      settings: Record<string, unknown>;
      configSha256: string;
    };
    expect(reportA.settings).not.toHaveProperty("rpm");
    expect(reportA.settings).not.toHaveProperty("agentRpm");
    expect(reportA.configSha256).toBe(reportB.configSha256);
    expect(reportA.configSha256).not.toBe(pacedReport.configSha256);
  }, 30_000);

  it("maintains shared limiter state across --paired-runs rotations without throttling unspecified agents", async () => {
    const outDir = await temporaryDirectory("jev-tourney-paired-rpm-");
    const { clock, getNow, sleeps } = createFakeClock();
    const geminiCalls: Array<{ gameId: string; at: number }> = [];

    await runTournament({
      seats: ["gemini-decision", "random", "random", "random"],
      pairedRuns: 1, // 4 unique rotations
      mode: "4p-red-single",
      rule: "tenhou",
      seed: 11,
      seatPolicy: "rotate",
      out: outDir,
      timeoutMs: 1_000,
      agentRpm: { "gemini-decision": 30 }, // 2000ms interval; random is unthrottled
    }, {
      clock,
      createAgent: (name) => createMockGameAgent(name, (obs) => {
        if (name === "gemini-decision") {
          geminiCalls.push({ gameId: obs.gameId, at: getNow() });
        }
      }),
    });

    const uniqueGames = [...new Set(geminiCalls.map((call) => call.gameId))];
    expect(uniqueGames).toHaveLength(4);
    // Every sleep must correspond strictly to gemini-decision's 2000ms interval (random never slept).
    expect(sleeps).toHaveLength(geminiCalls.length - 1);
    for (const ms of sleeps) {
      expect(ms).toBeCloseTo(2_000, 6);
    }
    for (let i = 1; i < geminiCalls.length; i += 1) {
      expect(geminiCalls[i]!.at - geminiCalls[i - 1]!.at).toBeCloseTo(2_000, 6);
    }
  }, 30_000);

  it("aborts an in-progress tournament immediately when AbortSignal fires during rate-limit wait", async () => {
    const outDir = await temporaryDirectory("jev-tourney-abort-rpm-");
    const controller = new AbortController();
    let geminiTurns = 0;

    const startedAt = Date.now();
    await expect(
      runTournament({
        seats: ["gemini-decision", "random", "random", "random"],
        games: 1,
        mode: "4p-red-single",
        rule: "tenhou",
        seed: 42,
        seatPolicy: "fixed",
        out: outDir,
        timeoutMs: 1_000,
        agentRpm: { "gemini-decision": 1 }, // 60,000ms wait on 2nd call
      }, {
        signal: controller.signal,
        createAgent: (name) => createMockGameAgent(name, () => {
          if (name === "gemini-decision") {
            geminiTurns += 1;
            if (geminiTurns === 1) {
              // Abort shortly after the first call so the second call's 60s wait is cancelled immediately.
              setTimeout(() => controller.abort(new Error("user cancelled tournament")), 20);
            }
          }
        }),
      }),
    ).rejects.toMatchObject({
      name: "AbortError",
      message: "user cancelled tournament",
    });

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(geminiTurns).toBe(1);
    const manifest = JSON.parse(await readFile(join(outDir, "replay", "manifest.json"), "utf8")) as {
      status: string;
    };
    expect(manifest.status).toBe("failed");
  }, 20_000);
});

describe("CLI, RunManager, and Web Dashboard integration for tournament --rpm / --agent-rpm", () => {
  it("normalizes tournament rpm/agentRpm in RunManager, generates CLI flags, and exposes Web form fields", () => {
    const normalized = normalizeRunInput({
      type: "tournament",
      config: {
        seats: "gemini-decision,openai-decision,jev,random",
        games: 4,
        rpm: 60,
        agentRpm: "gemini-decision=18,openai-decision=120,jev=120",
      },
    });
    expect(normalized.config).toMatchObject({
      seats: ["gemini-decision", "openai-decision", "jev", "random"],
      games: 4,
      rpm: 60,
      agentRpm: {
        "gemini-decision": 18,
        "openai-decision": 120,
        jev: 120,
      },
    });

    const command = buildRunCommand("tournament", normalized.config, "/tmp/out", { port: 4321 });
    expect(command.script).toBe("tournament:watch");
    expect(command.args).toContain("--rpm");
    expect(command.args[command.args.indexOf("--rpm") + 1]).toBe("60");
    expect(command.args).toContain("--agent-rpm");
    expect(command.args[command.args.indexOf("--agent-rpm") + 1]).toBe(
      "gemini-decision=18,jev=120,openai-decision=120",
    );

    expect(() =>
      normalizeRunInput({
        type: "tournament",
        config: { seats: "random,random,random,random", rpm: 0 },
      }),
    ).toThrow(/positive finite number/i);

    expect(() =>
      normalizeRunInput({
        type: "tournament",
        config: { seats: "random,random,random,random", agentRpm: "gemini-decision=-1" },
      }),
    ).toThrow(/positive finite number/i);

    expect(webDashboardHtml).toContain('name="tournamentRpm"');
    expect(webDashboardHtml).toContain('name="tournamentAgentRpm"');
    expect(webDashboardJs).toContain("tournamentRpm");
    expect(webDashboardJs).toContain("tournamentAgentRpm");
    expect(() => new Function(webDashboardJs)).not.toThrow();
  });

  it("parses and enforces --rpm / --agent-rpm through tournament and tournament:watch CLIs offline", async () => {
    const outTourney = await temporaryDirectory("jev-cli-tourney-rpm-");
    const outWatch = await temporaryDirectory("jev-cli-watch-rpm-");

    await expect(
      execFileAsync(
        "pnpm",
        [
          "tournament",
          "--",
          "--seats",
          "random,random,random,random",
          "--games",
          "1",
          "--mode",
          "4p-red-single",
          "--rpm",
          "0",
          "--out",
          outTourney,
        ],
        { cwd: resolve(".") },
      ),
    ).rejects.toMatchObject({ stderr: expect.stringMatching(/--rpm must be a positive finite number/i) });

    await execFileAsync(
      "pnpm",
      [
        "tournament",
        "--",
        "--seats",
        "random,random,random,random",
        "--games",
        "1",
        "--mode",
        "4p-red-single",
        "--rule",
        "tenhou",
        "--seed",
        "42",
        "--rpm",
        "60000",
        "--agent-rpm",
        "random=60000",
        "--out",
        outTourney,
      ],
      { cwd: resolve(".") },
    );

    const tourneyReport = JSON.parse(await readFile(join(outTourney, "tournament.json"), "utf8")) as {
      errorCount: number;
      settings: Record<string, unknown>;
    };
    expect(tourneyReport.errorCount).toBe(0);
    expect(tourneyReport.settings).toMatchObject({
      rpm: 60000,
      agentRpm: { random: 60000 },
    });

    await execFileAsync(
      "pnpm",
      [
        "tournament:watch",
        "--",
        "--seats",
        "random,random,random,random",
        "--games",
        "1",
        "--mode",
        "4p-red-single",
        "--rule",
        "tenhou",
        "--seed",
        "42",
        "--rpm",
        "60000",
        "--agent-rpm",
        "random=60000",
        "--port",
        "0",
        "--exit-on-complete",
        "true",
        "--out",
        outWatch,
      ],
      { cwd: resolve(".") },
    );

    const watchReport = JSON.parse(await readFile(join(outWatch, "tournament.json"), "utf8")) as {
      errorCount: number;
      settings: Record<string, unknown>;
    };
    expect(watchReport.errorCount).toBe(0);
    expect(watchReport.settings).toMatchObject({
      rpm: 60000,
      agentRpm: { random: 60000 },
    });
  }, 40_000);
});
