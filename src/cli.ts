import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgents } from "./agents/registry.js";
import {
  createDecisionAgent,
  decisionAgentBenchmarkMetadata,
  decisionAgentSweepMetadata,
} from "./agents/decision-registry.js";
import { GptAgent } from "./agents/gpt.js";
import { loadMortalConfig } from "./agents/mortal.js";
import { loadDataset } from "./benchmark/dataset.js";
import { datasetStats, splitDataset, validateDataset, writeStats } from "./benchmark/dataset-tools.js";
import {
  collectHybridCalls,
  DEFAULT_HYBRID_THRESHOLDS,
  evaluateHybridThresholds,
  readHybridSweepCache,
  writeHybridSweep,
} from "./benchmark/hybrid-sweep.js";
import { addMortalReferences } from "./benchmark/reference-mortal.js";
import { validateMaxCostUsd } from "./benchmark/budget.js";
import { parseAgentRpm, validateRpm } from "./benchmark/rate-limit.js";
import { runBenchmark } from "./benchmark/run.js";
import {
  DEFAULT_HYBRID_PRIMARY,
  DEFAULT_HYBRID_THRESHOLD,
  isHybridAgentSpec,
  parseHybridAgentSpec,
  validateHybridPrimary,
} from "./agents/hybrid.js";
import { runTournament, type TournamentOptions } from "./tournament/run.js";
import { LiveEventHub } from "./live/hub.js";
import { SnapshotStore } from "./live/snapshot.js";
import { createLiveServer } from "./live/server.js";
import { TournamentControl } from "./live/control.js";
import { createReplayServer } from "./replay/server.js";
import { loadReplay } from "./replay/loader.js";
import { ReplayTimeline } from "./replay/timeline.js";
import { exportReplayVideo } from "./export/video.js";
import { DEFAULT_LOCALE, isLocale } from "./live/dashboard/i18n.js";
import { loadModelRegistry } from "./providers/registry.js";
import { loadPricingSnapshot } from "./providers/pricing.js";
import { ACTION_SCHEMA_VERSION, PROMPT_VERSION, USAGE_MAPPING_VERSION } from "./providers/prompt.js";
import { RunStore } from "./server/run-store.js";
import { RunManager } from "./server/run-manager.js";
import { createWebServer } from "./server/server.js";

interface Flags { [key: string]: string; }

function parseFlags(argv: string[], booleanFlags: ReadonlySet<string> = new Set()): Flags {
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag?.startsWith("--")) throw new Error(`Unexpected argument: ${flag ?? ""}`);
    const name = flag.slice(2);
    const value = argv[index + 1];
    if (booleanFlags.has(name)) {
      if (value === undefined || value.startsWith("--")) {
        flags[name] = "true";
        continue;
      }
      flags[name] = value;
      index += 1;
      continue;
    }
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    flags[name] = value;
    index += 1;
  }
  return flags;
}

function integer(flags: Flags, name: string, fallback: number): number {
  const value = flags[name] === undefined ? fallback : Number.parseInt(flags[name]!, 10);
  if (!Number.isInteger(value)) throw new Error(`--${name} must be an integer`);
  return value;
}

function required(flags: Flags, name: string): string {
  const value = flags[name];
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

async function runBench(argv: string[]): Promise<void> {
  const flags = parseFlags(argv, new Set(["resume"]));
  const agentsArg = flags.agents ?? "random";
  const agentNames = agentsArg.split(",").map((value) => value.trim()).filter(Boolean);
  if (!agentNames.length) throw new Error("At least one agent is required");
  const concurrency = integer(flags, "concurrency", 1);
  if (concurrency < 1) throw new Error("--concurrency must be a positive integer");
  const seed = integer(flags, "seed", 42);
  const resume = booleanFlag(flags, "resume", false);
  const maxCostUsd = flags["max-cost-usd"] === undefined
    ? undefined
    : validateMaxCostUsd(Number(flags["max-cost-usd"]!.trim()), "--max-cost-usd");
  if (maxCostUsd !== undefined && !flags.pricing) {
    throw new Error("--max-cost-usd requires --pricing <path> so decision costs can be calculated");
  }
  const rpm = flags.rpm === undefined
    ? undefined
    : validateRpm(Number(flags.rpm.trim()), "--rpm");
  const agentRpm = flags["agent-rpm"] === undefined
    ? undefined
    : parseAgentRpm(flags["agent-rpm"]!);
  const datasetPath = resolve(flags.dataset ?? "datasets/sample.jsonl");
  const [samples, datasetBytes] = await Promise.all([loadDataset(datasetPath), readFile(datasetPath)]);
  const modelRegistry = await loadModelRegistry(flags.models ? resolve(flags.models) : undefined);
  const pricing = flags.pricing ? await loadPricingSnapshot(resolve(flags.pricing)) : undefined;
  const mortalConfig = flags["mortal-config"] ? await loadMortalConfig(resolve(flags["mortal-config"]!)) : undefined;
  const effectiveConcurrency = agentNames.includes("mortal") ? 1 : concurrency;
  const hybridThreshold = flags["hybrid-threshold"] === undefined
    ? DEFAULT_HYBRID_THRESHOLD
    : Number.parseFloat(flags["hybrid-threshold"]!);
  if (!Number.isFinite(hybridThreshold) || hybridThreshold < 0 || hybridThreshold > 1) {
    throw new Error("--hybrid-threshold must be a finite number between 0 and 1");
  }
  const hybridPrimary = flags["hybrid-primary"] === undefined
    ? DEFAULT_HYBRID_PRIMARY
    : validateHybridPrimary(flags["hybrid-primary"]!);
  const hybridFallbackModel = flags["hybrid-fallback"] ?? "gpt";
  const parsedHybrids = agentNames
    .map((agent) => parseHybridAgentSpec(agent))
    .filter((spec): spec is NonNullable<typeof spec> => spec !== undefined);
  const selectedDecisionIds = [
    ...agentNames,
    ...parsedHybrids.map((spec) => spec.primary ?? hybridPrimary),
  ];
  modelRegistry.validateSelected([
    ...agentNames,
    ...(parsedHybrids.length ? [hybridFallbackModel] : []),
    ...new Set(parsedHybrids.map((spec) => spec.primary ?? hybridPrimary)),
  ]);
  const agents = createAgents(agentNames, seed, {
    hybridThreshold,
    hybridPrimary,
    hybridFallbackModel,
    modelRegistry,
    ...(mortalConfig ? { mortalConfig } : {}),
  });
  const out = resolve(flags.out ?? "results/latest");
  try {
    const result = await runBenchmark({
      agents,
      requestedAgentNames: agentNames,
      samples,
      concurrency: effectiveConcurrency,
      outDir: out,
      resume,
      ...(pricing ? { pricing } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(rpm !== undefined ? { rpm } : {}),
      ...(agentRpm ? { agentRpm } : {}),
      datasetPath: flags.dataset ?? "datasets/sample.jsonl",
      datasetBytes,
      metadata: {
        dataset: flags.dataset ?? "datasets/sample.jsonl",
        sampleCount: samples.length,
        concurrency: effectiveConcurrency,
        requestedConcurrency: concurrency,
        seed,
        requestedAgents: agentNames,
        openaiModel: process.env.OPENAI_MODEL ?? "gpt-5.6-luna",
        openaiReasoningEffort: process.env.OPENAI_REASONING_EFFORT ?? "none",
        modelsFile: flags.models ?? null,
        registryHash: modelRegistry.hash,
        promptVersion: PROMPT_VERSION,
        actionSchemaVersion: ACTION_SCHEMA_VERSION,
        usageMappingVersion: USAGE_MAPPING_VERSION,
        registryModels: modelRegistry.definitionsFor([...agentNames, hybridFallbackModel]),
        hybridPrimary,
        hybridFallbackModel,
        ...decisionAgentBenchmarkMetadata(selectedDecisionIds),
        ...(pricing ? { pricingSnapshot: pricing } : {}),
      },
      onProgress: (message) => console.log(message),
    });
    if (result.stoppedEarly) {
      const budgetNote = result.budgetUsd !== undefined && result.spentUsd !== undefined
        ? ` (spent $${result.spentUsd.toFixed(6)} / budget $${result.budgetUsd.toFixed(6)} USD)`
        : "";
      console.log(`Stopped early (${result.stopReason ?? "unknown"})${budgetNote}. Re-run with --resume to continue.`);
    }
    console.log(`Wrote ${out}/report.json, report.md, and records.jsonl`);
    for (const summary of result.summaries) {
      const match = summary.exactMatchRate === undefined ? "n/a" : `${(summary.exactMatchRate * 100).toFixed(1)}%`;
      console.log(`${summary.agentId}: match=${match}, p50=${summary.p50LatencyMs.toFixed(1)}ms, p95=${summary.p95LatencyMs.toFixed(1)}ms`);
    }
  } finally {
    await Promise.all(agents.map((agent) => agent.close?.()));
  }
}

function projectRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

async function runPython(module: string, args: string[]): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn("uv", ["run", "--project", projectRoot(), "python", "-m", module, ...args], {
      cwd: projectRoot(),
      shell: false,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolvePromise() : reject(new Error(`${module} exited with code ${code ?? "unknown"}`)));
  });
}

async function runPythonJson(module: string, args: string[]): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolvePromise, reject) => {
    const child = spawn("uv", ["run", "--project", projectRoot(), "python", "-m", module, ...args], {
      cwd: projectRoot(),
      shell: false,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer | string) => { output += chunk.toString(); });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`${module} exited with code ${code ?? "unknown"}`));
        return;
      }
      try {
        const value: unknown = JSON.parse(output.trim());
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSON object");
        resolvePromise(value as Record<string, unknown>);
      } catch (error) {
        reject(new Error(`${module} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  });
}

async function runDatasetImport(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const args = ["--input", required(flags, "input"), "--platform", required(flags, "platform"), "--out", required(flags, "out")];
  if (flags["game-id"]) args.push("--game-id", flags["game-id"]!);
  await runPython("jev_mahjong_bench.importer", args);
}

async function runDatasetGenerate(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const seed = integer(flags, "seed", 42);
  const games = integer(flags, "games", 20);
  if (games < 1) throw new Error("--games must be a positive integer");
  const rule = flags.rule ?? "tenhou";
  if (rule !== "tenhou" && rule !== "majsoul") {
    throw new Error("--rule must be tenhou or majsoul");
  }
  const mode = flags.mode ?? "4p-red-east";
  if (mode !== "4p-red-single" && mode !== "4p-red-east" && mode !== "4p-red-half") {
    throw new Error("--mode must be 4p-red-single, 4p-red-east, or 4p-red-half");
  }
  const minLegalActions = integer(flags, "min-legal-actions", 2);
  if (minLegalActions < 1) throw new Error("--min-legal-actions must be a positive integer");
  const maxSamples = flags["max-samples"] === undefined ? undefined : integer(flags, "max-samples", 0);
  if (maxSamples !== undefined && maxSamples < 1) {
    throw new Error("--max-samples must be a positive integer");
  }
  const outPath = resolve(required(flags, "out"));
  const mortalConfig = flags["mortal-config"] ? resolve(flags["mortal-config"]!) : undefined;

  const baseArgs = [
    "--seed", String(seed),
    "--games", String(games),
    "--rule", rule,
    "--mode", mode,
    "--min-legal-actions", String(minLegalActions),
    ...(maxSamples !== undefined ? ["--max-samples", String(maxSamples)] : []),
  ];

  if (!mortalConfig) {
    const summary = await runPythonJson("jev_mahjong_bench.generator", [...baseArgs, "--out", outPath]);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const scratch = await mkdtemp(join(tmpdir(), "jev-dataset-generate-"));
  const intermediatePath = join(scratch, "generated.jsonl");
  try {
    const summary = await runPythonJson("jev_mahjong_bench.generator", [...baseArgs, "--out", intermediatePath]);
    const mortalResult = await addMortalReferences(intermediatePath, outPath, mortalConfig);
    console.log(JSON.stringify({ ...summary, samples: mortalResult.samples, referenceMetadata: mortalResult.policy }, null, 2));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function runDatasetValidate(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const dataset = resolve(required(flags, "dataset"));
  const summary = await validateDataset(dataset);
  const replay = await runPythonJson("jev_mahjong_bench.validator", ["--dataset", dataset]);
  console.log(JSON.stringify({ valid: true, ...summary, ...replay }));
}

async function runDatasetStats(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const stats = await datasetStats(resolve(required(flags, "dataset")));
  if (flags.out) {
    const output = resolve(flags.out);
    const target = output.toLowerCase().endsWith(".json") ? output : join(output, "stats.json");
    await mkdir(dirname(target), { recursive: true });
    await writeStats(target, stats);
  }
  console.log(JSON.stringify(stats, null, 2));
}

async function runDatasetSplit(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const ratio = flags.ratio === undefined ? 0.7 : Number.parseFloat(flags.ratio);
  const manifest = await splitDataset({
    inputPath: resolve(required(flags, "dataset")),
    calibrationOut: resolve(required(flags, "calibration-out")),
    evaluationOut: resolve(required(flags, "evaluation-out")),
    ratio,
    seed: integer(flags, "seed", 42),
    manifestPath: resolve(required(flags, "manifest")),
  });
  console.log(JSON.stringify(manifest, null, 2));
}

async function runReferenceMortal(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const result = await addMortalReferences(required(flags, "dataset"), required(flags, "out"), required(flags, "config"));
  console.log(JSON.stringify({ samples: result.samples, referenceMetadata: result.policy }, null, 2));
}

async function runHybridSweep(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const datasetPath = resolve(required(flags, "dataset"));
  const samples = await loadDataset(datasetPath);
  const thresholds = (flags.thresholds === undefined
    ? [...DEFAULT_HYBRID_THRESHOLDS]
    : flags.thresholds.split(",").map((value) => Number.parseFloat(value.trim())));
  if (thresholds.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
    throw new Error("--thresholds must be comma-separated finite numbers between 0 and 1");
  }
  const datasetSha256 = createHash("sha256").update(await readFile(datasetPath)).digest("hex");
  const hybridPrimary = flags["hybrid-primary"] === undefined
    ? DEFAULT_HYBRID_PRIMARY
    : validateHybridPrimary(flags["hybrid-primary"]!);
  const models = {
    jev: decisionAgentSweepMetadata(hybridPrimary),
    gpt: {
      model: process.env.OPENAI_MODEL ?? "gpt-5.6-luna",
      reasoningEffort: process.env.OPENAI_REASONING_EFFORT ?? "none",
    },
  };
  const inputCost = flags["gpt-input-cost-per-1k"] === undefined
    ? undefined : Number.parseFloat(flags["gpt-input-cost-per-1k"]!);
  const outputCost = flags["gpt-output-cost-per-1k"] === undefined
    ? undefined : Number.parseFloat(flags["gpt-output-cost-per-1k"]!);
  const cost = inputCost === undefined && outputCost === undefined ? undefined : {
    ...(inputCost !== undefined ? { gptInputPer1kTokens: inputCost } : {}),
    ...(outputCost !== undefined ? { gptOutputPer1kTokens: outputCost } : {}),
  };
  const cacheIn = flags["cache-in"];
  let cache;
  let result;
  if (cacheIn) {
    cache = await readHybridSweepCache(resolve(cacheIn));
    result = evaluateHybridThresholds(samples, cache, thresholds, {
      datasetSha256,
      models,
      ...(cost ? { cost } : {}),
    });
  } else {
    const jev = createDecisionAgent(hybridPrimary);
    const gpt = new GptAgent();
    cache = await collectHybridCalls(samples, { jev, gpt }, { datasetSha256, models });
    result = evaluateHybridThresholds(samples, cache, thresholds, {
      datasetSha256,
      models,
      ...(cost ? { cost } : {}),
    });
  }
  await writeHybridSweep(resolve(required(flags, "out")), result, cache);
  console.log(JSON.stringify({ thresholds: result.thresholds, samples: result.totalSamples, usage: result.usage }, null, 2));
}

async function runTournamentCommand(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  await runTournament(await tournamentOptionsFromFlags(flags));
}

async function tournamentOptionsFromFlags(flags: Flags): Promise<TournamentOptions> {
  const seats = required(flags, "seats").split(",").map((value) => value.trim()).filter(Boolean);
  const mortalConfig = flags["mortal-config"] ? await loadMortalConfig(resolve(flags["mortal-config"]!)) : undefined;
  const modelRegistry = await loadModelRegistry(flags.models ? resolve(flags.models) : undefined);
  const pricing = flags.pricing ? await loadPricingSnapshot(resolve(flags.pricing)) : undefined;
  const hasGames = flags.games !== undefined;
  const hasPairedRuns = flags["paired-runs"] !== undefined;
  if (hasGames && hasPairedRuns) throw new Error("--games and --paired-runs are mutually exclusive");
  const rpm = flags.rpm === undefined
    ? undefined
    : validateRpm(Number(flags.rpm.trim()), "--rpm");
  const agentRpm = flags["agent-rpm"] === undefined
    ? undefined
    : parseAgentRpm(flags["agent-rpm"]!);
  const hybridThreshold = flags["hybrid-threshold"] === undefined
    ? (seats.some((seat) => isHybridAgentSpec(seat)) ? DEFAULT_HYBRID_THRESHOLD : undefined)
    : Number.parseFloat(flags["hybrid-threshold"]!);
  if (hybridThreshold !== undefined && (!Number.isFinite(hybridThreshold) || hybridThreshold < 0 || hybridThreshold > 1)) {
    throw new Error("--hybrid-threshold must be a finite number between 0 and 1");
  }
  const hybridPrimary = flags["hybrid-primary"] === undefined
    ? undefined
    : validateHybridPrimary(flags["hybrid-primary"]!);
  const options: TournamentOptions = {
    seats,
    ...(hasPairedRuns ? { pairedRuns: integer(flags, "paired-runs", 0) } : { games: integer(flags, "games", 1) }),
    mode: flags.mode ?? "4p-red-half",
    rule: flags.rule ?? "tenhou",
    seed: integer(flags, "seed", 42),
    seatPolicy: (flags["seat-policy"] ?? "rotate") as "rotate" | "fixed",
    out: required(flags, "out"),
    timeoutMs: integer(flags, "timeout-ms", 60_000),
    ...(rpm !== undefined ? { rpm } : {}),
    ...(agentRpm ? { agentRpm } : {}),
    modelRegistry,
    ...(pricing ? { pricing } : {}),
    ...(hybridPrimary ? { hybridPrimary } : {}),
    ...(flags["hybrid-fallback"] ? { hybridFallbackModel: flags["hybrid-fallback"] } : {}),
    ...(hybridThreshold !== undefined ? { hybridThreshold } : {}),
    ...(mortalConfig ? { mortalConfig } : {}),
  };
  return options;
}

function booleanFlag(flags: Flags, name: string, fallback: boolean): boolean {
  const value = flags[name];
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`--${name} must be true or false`);
}

async function runTournamentWatchCommand(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const options = await tournamentOptionsFromFlags(flags);
  const port = integer(flags, "port", 3_000);
  const host = flags.host ?? "127.0.0.1";
  const exitOnComplete = booleanFlag(flags, "exit-on-complete", false);
  const hub = new LiveEventHub();
  const snapshots = new SnapshotStore(hub.streamId);
  const control = new TournamentControl();
  const abortController = new AbortController();
  const liveServer = createLiveServer({ hub, snapshots, control, host, port });
  const actualPort = await liveServer.listen();
  console.log(`Live tournament dashboard: http://${host}:${actualPort}/`);
  let stopping = false;
  const stop = async (exitCode?: number) => {
    if (stopping) return;
    stopping = true;
    abortController.abort(new Error("live tournament stopped"));
    control.close(new Error("live tournament stopped"));
    await liveServer.close().catch(() => undefined);
    if (exitCode !== undefined) process.exitCode = exitCode;
  };
  const onSignal = () => { void stop(130); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await runTournament(options, {
      observer: {
        emit: (event) => snapshots.apply(hub.emit(event)),
      },
      control,
      signal: abortController.signal,
    });
    if (exitOnComplete) await stop();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    if (exitOnComplete) {
      await stop(1);
      throw error;
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function runReplayServeCommand(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const data = await loadReplay(required(flags, "input"));
  const timeline = new ReplayTimeline(data);
  const host = flags.host ?? "127.0.0.1";
  const server = createReplayServer({ timeline, host, port: integer(flags, "port", 3_000) });
  const port = await server.listen();
  console.log("Replay dashboard: http://" + host + ":" + port + "/");
  await new Promise<void>((resolvePromise) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void server.close().finally(resolvePromise);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function runVideoExportCommand(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const debug = booleanFlag(flags, "debug", false);
  const output = required(flags, "out");
  const locale = flags.locale ?? DEFAULT_LOCALE;
  if (!isLocale(locale)) throw new Error("--locale must be en or ja");
  await exportReplayVideo({
    input: required(flags, "input"),
    gameId: required(flags, "game-id"),
    ...(flags.from !== undefined ? { from: integer(flags, "from", 0) } : {}),
    ...(flags.to !== undefined ? { to: integer(flags, "to", 0) } : {}),
    format: (flags.format ?? "mp4") as "mp4" | "webm",
    fps: integer(flags, "fps", 30),
    speed: flags.speed === undefined ? 1 : Number.parseFloat(flags.speed),
    out: output,
    locale,
    debug,
  });
  console.log("Wrote " + resolve(output) + " and metadata");
}

async function runWebCommand(argv: string[]): Promise<void> {
  const flags = parseFlags(argv);
  const host = flags.host ?? "127.0.0.1";
  const store = new RunStore(resolve(flags["runs-dir"] ?? "results/runs"));
  const manager = new RunManager(store, projectRoot());
  await manager.init();
  const server = createWebServer({
    manager,
    host,
    port: integer(flags, "port", 3_001),
    projectRoot: projectRoot(),
  });
  const port = await server.listen();
  console.log(`Experiment Web UI: http://${host}:${port}/`);
  await new Promise<void>((resolvePromise) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void server.close().finally(resolvePromise);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((argument) => argument !== "--");
  const command = argv[0];
  if (!command || command.startsWith("--") || command === "bench") return runBench(command === "bench" ? argv.slice(1) : argv);
  if (command === "dataset:import") return runDatasetImport(argv.slice(1));
  if (command === "dataset:generate") return runDatasetGenerate(argv.slice(1));
  if (command === "dataset:validate") return runDatasetValidate(argv.slice(1));
  if (command === "dataset:stats") return runDatasetStats(argv.slice(1));
  if (command === "dataset:split") return runDatasetSplit(argv.slice(1));
  if (command === "reference:mortal") return runReferenceMortal(argv.slice(1));
  if (command === "tournament") return runTournamentCommand(argv.slice(1));
  if (command === "tournament:watch") return runTournamentWatchCommand(argv.slice(1));
  if (command === "replay:serve") return runReplayServeCommand(argv.slice(1));
  if (command === "video:export") return runVideoExportCommand(argv.slice(1));
  if (command === "hybrid:sweep") return runHybridSweep(argv.slice(1));
  if (command === "web") return runWebCommand(argv.slice(1));
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
