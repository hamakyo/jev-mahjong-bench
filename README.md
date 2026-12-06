<div align="center">

# jev-mahjong-bench

**Reproducible riichi mahjong decision benchmark and four-player tournament harness for Decision APIs, LLMs, Hybrid, and Mortal**

Compare Decision APIs (Jev, Gemini Decision 1, OpenAI GPT-6 Luna), generic LLMs (OpenAI, Anthropic, DeepSeek, OpenAI-compatible), confidence-gated Hybrid agents, and Mortal on identical mahjong states and paired full games.

[![CI](https://github.com/hamakyo/jev-mahjong-bench/actions/workflows/ci.yml/badge.svg)](https://github.com/hamakyo/jev-mahjong-bench/actions/workflows/ci.yml)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![pnpm 10.34.5](https://img.shields.io/badge/pnpm-10.34.5-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Python 3.11+](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![RiichiEnv 0.4.10](https://img.shields.io/badge/RiichiEnv-0.4.10-4B5563)](https://github.com/smly/RiichiEnv)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

[日本語版](README.ja.md)

</div>

## Overview

`jev-mahjong-bench` evaluates riichi mahjong agents across two stages using MJAI JSONL as the common game format:

1. **Decision benchmark**: given a single riichi-mahjong state and its closed set of legal discards, each agent selects one legal discard.
2. **Four-player full-game tournament**: a long-lived Python bridge drives pinned `RiichiEnv 0.4.10` across single or paired rotated-seat games with full actions (discards, chi/pon/kan, riichi, ron/tsumo, pass), live observation, offline replay, and video export.

| Metric | Meaning |
| --- | --- |
| success rate | request completed without an agent or API error |
| legal-action rate | returned action was in `legalActions` |
| reference match + 95% CI | exact agreement with optional `referenceAction` and Wilson score 95% interval (`exactMatchRateCi95`) |
| pairwise significance | exact two-sided McNemar test (`pairwiseComparisons`) when comparing 2+ agents on reference-labeled samples |
| tag breakdown | per-situation metrics (`tagBreakdown`) when samples include `tags` |
| mean / p50 / p95 latency | wall-clock decision latency |
| average confidence | agent-reported confidence, when available |
| reference ECE | confidence calibration against reference agreement |
| Brier score | quality of a full probability distribution, when available |
| token usage & cost | normalized input/output/cached/reasoning tokens and USD cost per decision (with `--pricing`) |

> `referenceAction` (including Mortal output) is a comparison target, not mathematical ground truth. Report **Mortal agreement** when Mortal is the reference, or **Reference agreement** with a policy breakdown for mixed policies. `datasets/sample.jsonl` is only a toy fixture for testing the harness.

### Fair-comparison rules

1. Feed every agent the exact same state and closed legal-action set.
2. Request only the action ID, never chain-of-thought explanations.
3. Pin model IDs, reasoning settings, pricing snapshots, seeds, rules, and seat schedules in artifacts.
4. Use `--concurrency 1` for latency comparisons unless concurrency itself is the variable.
5. Report distributions (`p50`/`p95`) and uncertainty intervals, not only point averages.
6. Separate provider/network latency from model latency in serious studies.
7. Treat Decision API confidence as its own signal; generic LLMs are never assigned invented confidence scores.

### Architecture

```text
RiichiEnv self-play / MJAI JSONL -> uv generator or importer -> DecisionSample JSONL
                                                                        |
                                                                        v
Decision benchmark runner (checkpointing, --resume, --max-cost-usd, --rpm/--agent-rpm)
    +-- Decision APIs (src/agents/decision-registry.ts)
    |     +-- jev --------------> TypeSafe AI SDK (system-one / choice)
    |     +-- gemini-decision --> Gemini Decisions API (gemini-decision-1)
    |     +-- openai-decision --> OpenAI Decisions API (gpt-6-luna)
    +-- Generic LLMs (models.yaml)
    |     +-- gpt / openai -----> OpenAI Responses API (Structured Outputs)
    |     +-- anthropic --------> Anthropic Messages API (select_action tool)
    |     +-- openai-compatible > DeepSeek / compatible Chat Completions (json|tool)
    +-- HybridAgent ------------> Decision API confidence gate -> LLM fallback
    +-- MortalAgent ------------> External MJAI JSONL subprocess
    +-- RandomAgent ------------> Deterministic offline baseline
    |
    v
records.jsonl + checkpoint.meta.json -> metrics & stats -> report.json + report.md

Four-player tournament (uv RiichiEnv bridge):
RiichiEnvBridge -> GameAgent tournament -> tournament.json, games.jsonl, decisions.jsonl, games/*.mjai.jsonl, replay/
                -> TournamentObserver -> public projector -> Snapshot/SSE -> Live / Replay / Video export
                                      \-> debug projector -> local debug diagnostics

Unified local Web UI (`pnpm web`):
Browser <-> HTTP/SSE control plane (127.0.0.1) -> existing CLI runners -> results/runs/<run-id>/
```

## Quick start

Requires **Node.js 20+**, **pnpm 10+** (`10.34.5` pinned in `package.json`), **Python 3.11+**, and **uv** (`RiichiEnv 0.4.10` pinned in `pyproject.toml` / `uv.lock`).

```bash
pnpm install
pnpm check
pnpm test:python
pnpm bench:sample
```

The sample benchmark and both test suites run completely offline without API keys.

To run live API providers, copy `.env.example` to `.env` and fill only the keys you use (never commit `.env`):

```bash
cp .env.example .env
# Edit .env and set TYPESAFE_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, and/or ANTHROPIC_API_KEY
set -a && source .env && set +a
```

## Supported agents and providers

### Decision APIs (3 providers)

A closed-set mahjong choice maps directly to Decisions APIs: game state in, one legal choice plus per-option probabilities and confidence out. `jev`, `gemini-decision`, and `openai-decision` share a unified registry in [`src/agents/decision-registry.ts`](src/agents/decision-registry.ts).

| Agent ID | Provider | Endpoint / SDK | Default model | Model env var | API key env var | Optional env vars |
| --- | --- | --- | --- | --- | --- | --- |
| `jev` | TypeSafe AI | `@typesafe-ai/sdk` (`systemOne` / `choice`) | `system-one` | `TYPESAFE_MODEL` (fallback `TYPESAFE_DEFAULT_MODEL`) | `TYPESAFE_API_KEY` | `TYPESAFE_REASONING_EFFORT` (`default`) |
| `gemini-decision` | Google Gemini | `POST /v1beta/decisions` (`type: "choice"`) | `gemini-decision-1` | `GEMINI_DECISION_MODEL` | `GEMINI_API_KEY` | `GEMINI_DECISIONS_BASE_URL` |
| `openai-decision` | OpenAI | `POST /v1/decisions` (`type: "choice"`) | `gpt-6-luna` | `OPENAI_DECISION_MODEL` | `OPENAI_API_KEY` | `OPENAI_DECISIONS_BASE_URL` |

All three providers return `action`, per-option `probabilities`, calibrated `confidence`, `normalizedUsage`, and `providerCalls`. When only one legal action exists, all three short-circuit locally without making an API call.

### Generic LLMs and pluggable model registry

Built-in `gpt` calls the OpenAI Responses API with Structured Outputs (default model `gpt-5.6-luna`, `OPENAI_MODEL`, `OPENAI_REASONING_EFFORT=none`).

To evaluate additional LLMs without adding an agent class, copy [`models.example.yaml`](models.example.yaml) to `models.yaml`, set the referenced API key environment variables, and pass `--models models.yaml`:

- **OpenAI Responses** (`provider: openai`): `gptluna` and `openai-luna` (`gpt-5.6-luna`, supports `reasoningEffort`).
- **Anthropic Messages** (`provider: anthropic`): `claude-sonnet` (`claude-sonnet-4-20250514`, uses `select_action` tool).
- **OpenAI-compatible Chat Completions** (`provider: openai-compatible`, `requestMode: json|tool`):
  - `deepseek`: `model: deepseek-flash` (`https://api.deepseek.com/v1`, `DEEPSEEK_API_KEY`)
  - `deepseek-pro`: `model: deepseek-v4-pro` (`https://api.deepseek.com/v1`, `DEEPSEEK_API_KEY`)
  - `compatible-tool`: example with `requestMode: tool` and env-referenced custom headers

```bash
pnpm bench -- \
  --agents openai-luna,claude-sonnet,deepseek,deepseek-pro \
  --models models.yaml \
  --pricing pricing.example.yaml \
  --dataset datasets/sample.jsonl \
  --out results/providers

pnpm tournament -- \
  --seats jev,gptluna,claude-sonnet,deepseek \
  --models models.yaml \
  --games 4 \
  --out results/llm-arena
```

`maxOutputTokens` applies to every generic provider (default `128`); `reasoningEffort` applies only to OpenAI definitions. Registry hashes, prompt/schema versions, canonical input bytes, request IDs, retry counts, and normalized usage are saved in artifacts. API key values and custom header values are never serialized; custom headers may only reference environment variable names.

### Confidence-gated Hybrid

Hybrid queries a primary Decision API agent first (`jev` by default; selectable via `--hybrid-primary <jev|gemini-decision|openai-decision>` or inline `hybrid:<primary>@<threshold>`). If the primary returns a legal action with confidence at or above the threshold (default `0.75`), it is kept. Missing, out-of-range, low-confidence, or illegal primary output escalates once to the fallback LLM (`gpt` by default; override with `--hybrid-fallback <model-id>`). If escalation fails, a legal primary action is recorded as an explicit fallback.

Supported spellings: `hybrid`, `hybrid@0.30`, `hybrid:gemini-decision`, `hybrid:gemini-decision@0.30`, `hybrid:openai-decision@0.75`.

To calibrate thresholds offline without re-calling providers:

```bash
# Collect once per sample (primary + GPT) and evaluate default thresholds (0.20,0.25,0.30,0.35,0.40,0.50)
pnpm hybrid:sweep -- \
  --dataset datasets/tenhou-mortal.jsonl \
  --hybrid-primary jev \
  --out results/hybrid-sweep

# Re-evaluate new thresholds from cached provider-calls.jsonl without API calls
pnpm hybrid:sweep -- \
  --dataset datasets/tenhou-mortal.jsonl \
  --cache-in results/hybrid-sweep/provider-calls.jsonl \
  --thresholds 0.10,0.60,0.70 \
  --out results/hybrid-sweep-re-eval
```

`hybrid:sweep` separates full collection usage (`usage.physical`) from per-threshold escalated usage (`usage.estimatedByThreshold`) and writes `provider-calls.jsonl`, `hybrid-sweep.json` (confidence distribution, fallback/error reasons, Pareto frontier), `hybrid-sweep.md`, and `decisions.jsonl`.

For held-out calibration studies, split calibration and evaluation data by `gameIdHash` with `dataset:split`, select at least two Pareto candidates on calibration before inspecting evaluation, and never retune on held-out results. See the checked-in calibration evidence in [`docs/hybrid-calibration.md`](docs/hybrid-calibration.md).

### Mortal and Random

- **`mortal`**: runs an external MJAI JSONL subprocess configured by JSON (`--mortal-config mortal.json`). `command` is an argv array (never a shell command), `{seat}` is replaced with the numeric seat, and `modelPath` is SHA-256 hashed at runtime without copying weights. Subprocess execution is serialized (`concurrency=1`), reuses one process per game/seat, sends only the incremental MJAI suffix, and restarts/replays the prefix if observation order regresses. Illegal, malformed, crashed, or timed-out responses are recorded as explicit errors.

```json
{
  "command": ["/path/to/mortal", "--seat", "{seat}"],
  "version": "mortal-v4",
  "modelPath": "/models/mortal.pth",
  "config": { "temperature": 0 }
}
```

- **`random`**: deterministic offline baseline controlled by `--seed` (default `42`).

### Pricing snapshots

Pass `--pricing <path>` with a pinned YAML snapshot (USD per 1,000 or per 1,000,000 tokens; copy from [`pricing.example.yaml`](pricing.example.yaml)). Pricing lookup matches `modelId`, then `providerId:model`, then `model`. Models without complete pricing stay `undefined` rather than being guessed.

`pricing.example.yaml` ships entries for:

- `gemini-decision-1`: `$0.10 / 1M` input tokens, `$0` output
- `gpt-6-luna`: `$0.10 / 1M` input tokens, `$0.01 / 1M` cached input, `$0` output
- `deepseek-flash`: DeepSeek V4.1 Flash peak rates (`$0.30 / $1.20 / $0.006` per 1M input / output / cache hit; off-peak is 50% off)
- `deepseek-v4-pro`: DeepSeek V4 Pro peak rates (`$1.32 / $3.96 / $0.044` per 1M input / output / cache hit; off-peak is 50% off)
- `openai-luna` and `claude-sonnet`: illustrative entries (replace with your current/contracted rates before budget-guarding or publishing)
- commented `jev:` template: uncomment with your contracted TypeSafe AI / Jev rates to enable `costPerDecisionUsd` and `--max-cost-usd` for Jev

## Decision benchmark execution

Run a full comparison across Decision APIs, generic LLMs, Hybrid, and Random:

```bash
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision,gpt,hybrid,hybrid:openai-decision@0.75,random \
  --dataset datasets/sample.jsonl \
  --hybrid-threshold 0.75 \
  --pricing pricing.example.yaml \
  --out results/live
```

Three-provider Decision API comparison:

```bash
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision \
  --pricing pricing.example.yaml \
  --dataset datasets/sample.jsonl \
  --out results/decisions-3way
```

### Checkpointing, resume, budget guard, and RPM pacing

Every completed `(agentId, sampleId)` decision is appended immediately to `<out>/records.jsonl`, alongside dataset integrity metadata in `<out>/checkpoint.meta.json`.

- `--resume`: reloads `<out>/records.jsonl`, skips already-succeeded `(agentId, sampleId)` rows, retries previously errored rows, tolerates a truncated trailing JSON line, and writes `report.json` / `report.md` in the original dataset order. Dataset mismatches are rejected before execution.
- `--max-cost-usd <n>` (requires `--pricing <path>`): tracks estimated USD spend after each decision and stops dispatching new requests once the budget is reached. Completed records and early-stop metadata (`stoppedEarly`, `stopReason: "budget_exceeded"`, `budgetUsd`, `spentUsd`) are written to `report.json` and `report.md` so you can raise the cap and continue with `--resume`.
- `--rpm <n>` and `--agent-rpm <agentId=n,...>`: pace dispatches per agent even when `--concurrency > 1`.

```bash
# Run with a USD budget cap and per-agent RPM limits
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision \
  --dataset datasets/tenhou-mortal.jsonl \
  --pricing pricing.example.yaml \
  --concurrency 4 \
  --max-cost-usd 1.00 \
  --rpm 120 \
  --agent-rpm gemini-decision=1200,openai-decision=500,jev=60 \
  --out results/decisions-3way

# Resume after interruption or budget stop with a higher cap
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision \
  --dataset datasets/tenhou-mortal.jsonl \
  --pricing pricing.example.yaml \
  --concurrency 4 \
  --max-cost-usd 2.50 \
  --rpm 120 \
  --agent-rpm gemini-decision=1200,openai-decision=500,jev=60 \
  --resume \
  --out results/decisions-3way
```

### Statistical reporting, input bounds, and retries

Each run writes `report.json`, `report.md`, `records.jsonl`, and `checkpoint.meta.json`:

- **Wilson 95% confidence intervals** (`exactMatchRateCi95`) on reference-labeled agreement rates.
- **Pairwise exact McNemar tests** (`pairwiseComparisons`) whenever 2+ agents are evaluated on shared reference-labeled samples.
- **Tag breakdown** (`tagBreakdown`) whenever dataset samples include `tags`.
- **16 KiB input cap**: canonical UTF-8 JSON payloads exceeding 16 KiB are rejected before any provider call.
- **Bounded retries**: transient HTTP 429/503 responses are retried up to 3 times within a 30-second retry budget (honoring `Retry-After`, otherwise bounded exponential backoff with jitter). Quota, billing, spend-limit, and authentication errors are never retried.

## Dataset generation, import, validation, and splitting

### Dataset format

One JSON object (`DecisionSample`) per line:

```json
{
  "id": "example-001",
  "state": {
    "round": "E1",
    "seat": "S",
    "scores": [25000, 25000, 25000, 25000],
    "hand": ["1m", "2m", "3m", "4p", "5p", "6p", "2s", "3s", "4s", "7s", "8s", "9s", "5z"],
    "drawnTile": "9m",
    "doraIndicators": ["4p"],
    "discards": {"E": [], "S": [], "W": [], "N": []}
  },
  "legalActions": ["1m", "2m", "3m", "4p", "5p", "6p", "2s", "3s", "4s", "7s", "8s", "9s", "5z"],
  "referenceAction": "5z",
  "source": "your-source"
}
```

Replay-derived and generated samples also include `state.tileEncoding: "mpsz"`, visible `state.mjaiEvents`, `observedAction`, `tags` (when generated), and privacy-safe provenance. Raw game IDs are never written; provenance stores only `sha256(platform + gameId)`.

### Generate, import, validate, stats, split, and Mortal reference

Tenhou XML and Mahjong Soul protobuf conversion is an external preprocessing step; `dataset:import` accepts MJAI JSONL (`.jsonl` / `.mjson`, plain or `.gz`) and processes directories recursively in dictionary order.

```bash
# 1. Generate a reproducible standard dataset via fixed-seed RiichiEnv self-play
#    Auto-attaches situation tags (stage:early|mid|late, state:riichi-present|no-riichi,
#    state:open-hand|closed-hand, seat:dealer|non-dealer). Optional: --mortal-config mortal.json
pnpm dataset:generate -- --seed 42 --games 20 --rule tenhou --mode 4p-red-east --out datasets/standard-seed42.jsonl

# 2. Or import existing MJAI replays (specify --game-id if start_game.id is absent)
pnpm dataset:import -- --input path/to/replays --platform tenhou --out datasets/tenhou.jsonl
pnpm dataset:import -- --input one-game.jsonl --platform majsoul --game-id local-game-001 --out datasets/majsoul.jsonl

# 3. Validate legalActions against RiichiEnv replay (kuikae, red fives, calls, riichi, rule diffs)
pnpm dataset:validate -- --dataset datasets/standard-seed42.jsonl

# 4. Compute dataset statistics
pnpm dataset:stats -- --dataset datasets/standard-seed42.jsonl --out results/standard-stats.json

# 5. Attach Mortal reference actions (optional)
pnpm reference:mortal -- --dataset datasets/standard-seed42.jsonl --out datasets/standard-mortal.jsonl --config mortal.json

# 6. Split calibration / evaluation by gameIdHash with zero game leakage
pnpm dataset:split -- \
  --dataset datasets/standard-mortal.jsonl \
  --calibration-out datasets/calibration.jsonl \
  --evaluation-out datasets/evaluation.jsonl \
  --ratio 0.7 \
  --seed 42 \
  --manifest datasets/split.json
```

`fixtures/mjai/seed-42.mjai.jsonl` is a small fixed-seed RiichiEnv fixture used in tests and CI. Replay-derived data may be subject to the original platform's terms of service; check those terms before redistributing.

## Four-player tournaments, live dashboard, replay, and video export

### Full-game tournament

The long-lived Python bridge exposes `startGame`, `step`, and `finish` over four-player `RiichiEnv 0.4.10`. Any mix of Decision APIs (`jev`, `gemini-decision`, `openai-decision`), generic LLMs (`gpt` or `--models`), Hybrid seats (`hybrid`, `hybrid@0.30`, `hybrid:openai-decision@0.75`), `mortal`, and `random` can sit at the table. Full-game prompts receive every legal `{id, type, mjai}` action, covering calls, riichi, wins, passes, draws, and discards.

```bash
# Fixed count of games (with optional per-agent RPM pacing)
pnpm tournament -- \
  --seats jev,gemini-decision,openai-decision,gpt \
  --games 10 \
  --mode 4p-red-half \
  --rule tenhou \
  --seed 42 \
  --seat-policy rotate \
  --pricing pricing.example.yaml \
  --agent-rpm gemini-decision=18,openai-decision=120,jev=120 \
  --out results/tournament

# Paired benchmark: every unique circular seat rotation per base seed (exclusive with --games)
pnpm tournament -- \
  --seats jev,gpt,hybrid@0.30,hybrid@0.40 \
  --paired-runs 25 \
  --mode 4p-red-half \
  --rule tenhou \
  --seed 42 \
  --seat-policy rotate \
  --out results/paired
```

**Rate-limit pacing (`--rpm` / `--agent-rpm`)**: both `tournament` and `tournament:watch` support the same `--rpm <n>` and `--agent-rpm <agentId=n,...>` syntax as `bench`. One rate limiter per agent is shared across all rotated games in a tournament to prevent cross-game bursts, and pacing waits run before per-move `--timeout-ms` and `latencyMs` measurement so response latency metrics are not distorted and timeouts are not falsely triggered.

**LLM input vs Mortal history separation**: full-game LLM and Decision API agents receive only the bounded current public `state` (never `state.mjaiEvents`, capped at 16 KiB canonical UTF-8 JSON), whereas Mortal receives cumulative per-seat `events` and the incremental `newEvents` suffix.

Outputs written to `<out>`: `tournament.json` (seed schedule, pair/rotation IDs, dependency versions, model metadata, config SHA-256, per-seat outcomes, Wilson rate intervals, pair-block Student-t score/rank intervals, pairwise differences), `tournament.md`, `games.jsonl`, `decisions.jsonl`, `games/<gameId>.mjai.jsonl`, and `replay/`. On agent failure, the runner applies legal `none`/pass if available or otherwise the normalized MJAI action with the smallest canonical JSON ordering, keeping requested and applied actions separate in every record.

### Live tournament dashboard

`tournament:watch` attaches a read-only observer server (Node standard `http` + bounded SSE replay buffer) to the same tournament runner without changing agent inputs, game actions, or tournament artifacts:

```bash
pnpm tournament:watch -- \
  --seats jev,gpt,mortal,hybrid \
  --paired-runs 25 \
  --mode 4p-red-half \
  --rule tenhou \
  --seed 42 \
  --port 3000 \
  --out results/live
```

- **Spectator vs Debug**: Spectator strips concealed `start_kyoku.tehais` and `tsumo.pai` and displays only hand counts and tile backs. `?mode=debug` exposes local-only diagnostics (reconstructed hands, legal actions, fallback traces, provider metadata); never expose debug mode on an untrusted network. Use `--port 0` and `--exit-on-complete true` for CI smoke tests.
- **Phase-safe controls**: Pause waits for the active concurrent decision batch to finish without altering request order; Step advances exactly one phase (`game-start`, `decision-batch`, `environment-step`, or `game-end`).
- **Locale selector**: Live and Replay headers include an English/Japanese switcher resolved in order `?locale=en|ja` -> `localStorage["jev-mahjong.locale"]` -> browser language list -> English.
- **Table layout and tiles**: Fixed four-seat 1:1 table (bottom/right/top/left) rotating wind/dealer badges each hand, 6-tile river rows, separated meld zones per seat right edge, stacked added-kan tiles. Run `pnpm test:layout` with Chromium installed to verify geometry across mobile, tablet, and desktop viewports. Tile SVGs are vendored from [FluffyStuff/riichi-mahjong-tiles](https://github.com/FluffyStuff/riichi-mahjong-tiles) under CC0/public domain ([`src/live/dashboard/assets/tiles/NOTICE.md`](src/live/dashboard/assets/tiles/NOTICE.md), mapped in [`src/live/dashboard/tiles.ts`](src/live/dashboard/tiles.ts)).

### Offline replay

Both `tournament` and `tournament:watch` write privacy-safe checkpoints, internal events, and byte-offset indexes under `replay/`. Replay never instantiates agents or providers:

```bash
pnpm replay:serve -- --input results/live --port 3000
```

Supports play/pause, previous/next decision, previous/next hand, hand start/end, playback speed, and Spectator/Debug toggle. URLs use `decision=<index>` as the primary selector (`cursor=<sequence>` remains supported for compatibility/debug). Debug places the selected decision's Analysis inspector beside the table. See [`docs/issue-12-referent-table.md`](docs/issue-12-referent-table.md) for the Replay navigation and tile-layout design referents.

### Video export

Optional; requires Playwright, Chromium (`pnpm exec playwright install chromium`), and `ffmpeg` + `ffprobe` on `PATH`. Reads only saved `replay/` artifacts and invokes encoders without a shell:

```bash
pnpm video:export -- \
  --input results/live \
  --game-id GAME_ID \
  --locale ja \
  --format mp4 \
  --fps 30 \
  --speed 1 \
  --out results/live/replay.mp4
```

Spectator mode is the default; debug video requires `--debug true`. Always writes a sidecar JSON (`<out>.json`) containing source, cursor range, seed, viewport, codec, tool versions, locale, and video SHA-256. Locale is passed explicitly to the browser (`en` when omitted) and ignores `localStorage` and `navigator.language`.

## Unified local Web UI

Start the local experiment control plane on `http://127.0.0.1:3001`:

```bash
pnpm web -- --port 3001
```

OS launchers automatically load `.env` when present (override bind address/port with `WEB_HOST` and `WEB_PORT`):

- **macOS**: double-click `scripts/start-web-macos.command`
- **Linux**: run `./scripts/start-web-linux.sh`
- **Windows**: double-click `scripts\start-web-windows.bat`

The Web UI launches the existing CLI workflows (tournament, decision benchmark, Hybrid sweep) and persists run metadata atomically under `results/runs/<run-id>/run.json` (configurable via `--runs-dir <path>`) alongside subprocess stdout/stderr logs and canonical config hashes. Interrupted `queued` or `running` runs are marked failed on restart while preserving logs and artifacts. The research console adds searchable run history, compatible-run comparison, latest KPI snapshots, editable experiment templates, Live/Replay links, and a Published Benchmarks view.

> The server binds to `127.0.0.1` by default and has no authentication; do not expose it to an untrusted network.

Key HTTP/SSE endpoints:

- `GET/POST /api/runs`, `GET /api/runs/:runId`
- Run-scoped reads: `report`, `artifacts`, `artifact?path=...`, `games`
- Run actions (`POST`): `cancel`, `replay`, `publish`
- Research console: `GET /api/research/dashboard`, comparison, `GET /api/templates`, `GET /api/benchmarks`, `GET /api/datasets`
- Live watch: `snapshot`, `events`, `control`, `control/pause`, `control/resume`, `control/step`
- Safe catalog: `GET /api/models` (exposes provider/model IDs, adapters, and credential availability only; never returns secrets)

## Publishing benchmarks

Local working artifacts live under `results/` (Git-ignored; see [`results/README.md`](results/README.md)). Promote a completed run into a Git-tracked aggregate record under `benchmarks/<category>/<YYYY-MM-DD>-<slug>-<config-hash-6>/` from the Web UI Run Detail page or CLI:

```bash
pnpm benchmark:publish -- --run-id <run-id> --category providers --slug jev-vs-gpt
```

See [`benchmarks/README.md`](benchmarks/README.md) for naming rules, retention, secret-safety checks, and raw-artifact policy.

## CLI and script reference

### pnpm scripts (`package.json`)

| Script | Command | Purpose |
| --- | --- | --- |
| `pnpm bench` | `tsx src/cli.ts` | Run decision benchmark |
| `pnpm bench:sample` | `tsx src/cli.ts --agents random --dataset datasets/sample.jsonl --out results/sample` | Offline sample benchmark smoke run |
| `pnpm dataset:generate` | `tsx src/cli.ts dataset:generate` | Generate deterministic RiichiEnv self-play dataset |
| `pnpm dataset:import` | `tsx src/cli.ts dataset:import` | Import MJAI JSONL/gzip replays to `DecisionSample` JSONL |
| `pnpm dataset:validate` | `tsx src/cli.ts dataset:validate` | Validate dataset schema and RiichiEnv legal discards |
| `pnpm dataset:stats` | `tsx src/cli.ts dataset:stats` | Compute dataset statistics JSON |
| `pnpm dataset:split` | `tsx src/cli.ts dataset:split` | Split dataset by `gameIdHash` with SHA-256 manifest |
| `pnpm reference:mortal` | `tsx src/cli.ts reference:mortal` | Attach Mortal `referenceAction` to a dataset |
| `pnpm hybrid:sweep` | `tsx src/cli.ts hybrid:sweep` | Sweep Hybrid confidence thresholds (supports `--cache-in`) |
| `pnpm tournament` | `tsx src/cli.ts tournament` | Run four-player full-game tournament or paired schedule |
| `pnpm tournament:watch` | `tsx src/cli.ts tournament:watch` | Run tournament with Live spectator/debug dashboard |
| `pnpm replay:serve` | `tsx src/cli.ts replay:serve` | Serve offline Replay dashboard for a saved tournament |
| `pnpm video:export` | `tsx src/cli.ts video:export` | Export Replay game to MP4/WebM + sidecar metadata JSON |
| `pnpm web` | `tsx src/cli.ts web` | Start unified local Experiment Web UI |
| `pnpm benchmark:publish` | `tsx src/publish-cli.ts` | Publish a completed run into Git-tracked `benchmarks/` |
| `pnpm typecheck` | `tsc --noEmit` | Run TypeScript type check |
| `pnpm test` | `vitest run` | Run TypeScript test suite |
| `pnpm check` | `pnpm typecheck && pnpm test` | Run typecheck and Vitest suite |
| `pnpm test:python` | `uv run --project . python -m unittest discover -s python/tests -v` | Run Python importer/validator/generator test suite |
| `pnpm test:layout` | `tsx tests/browser/table-layout.ts` | Verify responsive 4-seat table layout in Chromium |

### CLI flags (`src/cli.ts` and `src/publish-cli.ts`)

#### Decision benchmark (`pnpm bench -- ...`)

| Flag | Default | Description |
| --- | --- | --- |
| `--agents <list>` | `random` | Comma-separated agents (`jev`, `gemini-decision`, `openai-decision`, `gpt`, `hybrid`, `hybrid@<t>`, `hybrid:<primary>@<t>`, `mortal`, `random`, or registered model IDs) |
| `--dataset <path>` | `datasets/sample.jsonl` | Input `DecisionSample` JSONL dataset |
| `--out <dir>` | `results/latest` | Output directory (`report.json`, `report.md`, `records.jsonl`, `checkpoint.meta.json`) |
| `--concurrency <n>` | `1` | Concurrent decisions per agent (forced to `1` if `mortal` is selected) |
| `--seed <n>` | `42` | Deterministic seed for `random` |
| `--hybrid-threshold <n>` | `0.75` | Default confidence threshold (`0`..`1`) for `hybrid` |
| `--hybrid-primary <id>` | `jev` | Default primary Decision API for `hybrid` (`jev`, `gemini-decision`, `openai-decision`) |
| `--hybrid-fallback <id>` | `gpt` | Fallback model ID for `hybrid` escalation |
| `--models <path>` | none | YAML model registry for pluggable LLM providers |
| `--pricing <path>` | none | Pinned YAML pricing snapshot |
| `--mortal-config <path>` | none | JSON configuration for `mortal` |
| `--resume` | `false` | Resume from `<out>/records.jsonl` (skip succeeded, retry errored) |
| `--max-cost-usd <n>` | none | Stop dispatching once estimated USD cost reaches `<n>` (requires `--pricing`) |
| `--rpm <n>` | none | Global per-agent requests-per-minute limit |
| `--agent-rpm <spec>` | none | Per-agent RPM overrides, e.g. `gemini-decision=1200,openai-decision=500,jev=60` |

#### Dataset and reference commands

| Command | Flags |
| --- | --- |
| `dataset:generate` | `--out <path>` (required), `--seed <n>` (`42`), `--games <n>` (`20`), `--rule <tenhou\|majsoul>` (`tenhou`), `--mode <4p-red-single\|4p-red-east\|4p-red-half>` (`4p-red-east`), `--min-legal-actions <n>` (`2`), `--max-samples <n>`, `--mortal-config <path>` |
| `dataset:import` | `--input <path>` (required), `--platform <tenhou\|majsoul>` (required), `--out <path>` (required), `--game-id <id>` |
| `dataset:validate` | `--dataset <path>` (required) |
| `dataset:stats` | `--dataset <path>` (required), `--out <path>` |
| `dataset:split` | `--dataset <path>`, `--calibration-out <path>`, `--evaluation-out <path>`, `--manifest <path>` (all required), `--ratio <n>` (`0.7`), `--seed <n>` (`42`) |
| `reference:mortal` | `--dataset <path>`, `--out <path>`, `--config <path>` (all required) |
| `hybrid:sweep` | `--dataset <path>`, `--out <dir>` (required), `--thresholds <list>` (`0.20,0.25,0.30,0.35,0.40,0.50`), `--hybrid-primary <id>` (`jev`), `--cache-in <path>`, `--gpt-input-cost-per-1k <n>`, `--gpt-output-cost-per-1k <n>` |

#### Tournament, Live, Replay, Video, Web, and Publish commands

| Command | Flags |
| --- | --- |
| `tournament` | `--seats <list>` (required), `--out <dir>` (required), `--games <n>` (`1`) or `--paired-runs <n>` (mutually exclusive), `--mode <mode>` (`4p-red-half`), `--rule <tenhou\|majsoul>` (`tenhou`), `--seed <n>` (`42`), `--seat-policy <rotate\|fixed>` (`rotate`), `--timeout-ms <n>` (`60000`), `--rpm <n>`, `--agent-rpm <spec>`, `--models <path>`, `--pricing <path>`, `--hybrid-primary <id>`, `--hybrid-fallback <id>`, `--hybrid-threshold <n>`, `--mortal-config <path>` |
| `tournament:watch` | All `tournament` flags plus `--host <host>` (`127.0.0.1`), `--port <n>` (`3000`; `0` ephemeral), `--exit-on-complete <true\|false>` (`false`) |
| `replay:serve` | `--input <dir>` (required), `--host <host>` (`127.0.0.1`), `--port <n>` (`3000`; `0` ephemeral) |
| `video:export` | `--input <dir>`, `--game-id <id>`, `--out <path>` (required), `--from <n>`, `--to <n>`, `--format <mp4\|webm>` (`mp4`), `--fps <n>` (`30`), `--speed <n>` (`1`), `--locale <en\|ja>` (`en`), `--debug <true\|false>` (`false`) |
| `web` | `--host <host>` (`127.0.0.1`), `--port <n>` (`3001`), `--runs-dir <path>` (`results/runs`) |
| `benchmark:publish` | `--run-id <id>` (required), `--category <name>`, `--slug <name>`, `--runs-dir <path>` (`results/runs`), `--project-root <path>` |

## Tests, CI, and scope

Run the full local offline checks:

```bash
pnpm check          # TypeScript typecheck + Vitest unit/integration tests
pnpm test:python    # Python importer, validator, and generator unittest suite
pnpm bench:sample   # Offline sample decision benchmark
pnpm test:layout    # Optional: Playwright Chromium responsive table geometry check
```

GitHub Actions (`.github/workflows/ci.yml`) runs two jobs on push to `main` and pull requests:

- **`check`**: `pnpm check`, `pnpm test:python`, `pnpm bench:sample`, `dataset:generate` + `dataset:validate`, Tenhou & Mahjong Soul fixture import/validation, fake-Mortal reference validation, paired `tournament` + `tournament:watch` smoke tests, and tournament replay re-import validation.
- **`video-smoke`**: installs FFmpeg and Playwright Chromium, runs `pnpm test:layout`, runs a 1-game tournament, and validates both English (`en`) and Japanese (`ja`) `video:export` MP4 outputs and sidecar JSON metadata.

### Explicitly out of scope for v1

- Tenhou XML or Mahjong Soul protobuf acquisition and conversion
- Three-player mahjong, distributed execution, model training, and online play
- Bundling Mortal weights, AGPL code, credentials, or automatic model downloads

### Related documentation and references

- [Hybrid calibration record](docs/hybrid-calibration.md)
- [Issue 12 Replay & tile-layout referent table](docs/issue-12-referent-table.md)
- [Published benchmarks policy](benchmarks/README.md)
- [Local results directory policy](results/README.md)
- [TypeSafe AI JavaScript SDK](https://github.com/typesafe-ai/typesafe-sdk-js)
- [OpenAI Responses API](https://developers.openai.com/api/docs/guides/migrate-to-responses)
- [RiichiEnv](https://github.com/smly/RiichiEnv)

## License

MIT
