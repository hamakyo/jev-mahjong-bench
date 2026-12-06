<div align="center">

# jev-mahjong-bench

**Jev vs GPT for riichi mahjong decisions and paired games**

Measure decision latency, reference-action agreement, legality, calibration, and usage on exactly the same mahjong states.

[![CI](https://github.com/hamakyo/jev-mahjong-bench/actions/workflows/ci.yml/badge.svg)](https://github.com/hamakyo/jev-mahjong-bench/actions/workflows/ci.yml)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![pnpm 10.34.5](https://img.shields.io/badge/pnpm-10.34.5-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Python 3.11+](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![RiichiEnv 0.4.10](https://img.shields.io/badge/RiichiEnv-0.4.10-4B5563)](https://github.com/smly/RiichiEnv)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

[日本語版](README.ja.md)

</div>

## What this repository measures

The first stage is a **decision benchmark**: given a riichi-mahjong state and its legal discards, each agent must return exactly one discard.

| Metric | Meaning |
| --- | --- |
| success rate | request completed without an agent/API error |
| legal-action rate | returned action was in `legalActions` |
| reference match | exact agreement with optional `referenceAction` |
| mean / p50 / p95 latency | wall-clock decision latency |
| average confidence | agent-reported confidence, when available |
| reference ECE | confidence calibration against reference agreement |
| Brier score | quality of a full probability distribution, when available |
| token usage | input/output usage when exposed by the provider |

> `referenceAction` is a comparison target, not mathematical ground truth. The bundled dataset is only a toy fixture for testing the harness.

## Why Jev fits

A discard is a closed-set decision: game state in, one legal action out. Jev's `Choice` primitive returns a choice plus probabilities/confidence, so the benchmark can measure speed and calibration as well as agreement.

GPT is constrained to the same action set with Structured Outputs. The default is `gpt-5.6-luna`, configurable with `OPENAI_MODEL`.

## Quick start

Requires Node.js 20+ and pnpm 10+.

```bash
pnpm install
pnpm check
pnpm bench:sample
```

The sample benchmark is fully offline.

The replay importer and full-game bridge use Python through `uv`.  The
RiichiEnv dependency is pinned to `0.4.10` in `pyproject.toml`/`uv.lock`.

### Unified local Web UI

Start the local experiment control plane and open the printed URL:

```bash
pnpm web -- --port 3001
```

The launchers below load `.env` when present and start the Web UI on
`http://127.0.0.1:3001`. Set `WEB_HOST` or `WEB_PORT` to override either value.

- macOS: double-click `scripts/start-web-macos.command`
- Linux: run `./scripts/start-web-linux.sh`
- Windows: double-click `scripts\\start-web-windows.bat`

The Web UI launches the existing CLI workflows rather than maintaining a
second benchmark implementation. It supports tournament, decision-benchmark,
and Hybrid-sweep runs; persists each run under `results/runs/<run-id>/run.json`;
stores subprocess stdout/stderr beside that metadata; and exposes configuration,
status, canonical results, artifacts, Live, and Replay from the run detail page.
A different store can be selected with `--runs-dir <path>`. The Hybrid-sweep
form uses the same `0.20,0.25,0.30,0.35,0.40,0.50` defaults as the CLI.
The research console also provides searchable run history, compatible-run
comparison, latest-result KPI snapshots, editable experiment templates, and a
Published Benchmarks view.

Run metadata is written atomically and includes a stable configuration hash.
An interrupted `queued` or `running` run is marked failed when the control
plane restarts, while its logs and benchmark artifacts are preserved. The
server binds to `127.0.0.1` by default and has no authentication, so it should
not be exposed to an untrusted network.

The API includes `GET/POST /api/runs`; `GET /api/runs/:runId`; run-scoped
`report`, `artifacts`, `artifact?path=...`, and `games` reads; `POST` routes for
`cancel`, `replay`, and explicit `publish`; research dashboard, comparison,
template, and published-benchmark reads; and Live `snapshot`, `events`, `control`,
`control/pause`, `control/resume`, and `control/step` routes. `GET /api/models`
reports only safe model metadata and credential availability; it never returns
credential values.

Generated runs stay ignored under `results/`. Promote a completed run into a
Git-tracked aggregate record under `benchmarks/` from Run Detail or with:

```bash
pnpm benchmark:publish -- --run-id <run-id> --category providers --slug jev-vs-gpt
```

See [`benchmarks/README.md`](benchmarks/README.md) for the retention, naming,
secret-safety, and external raw-artifact policy.

### Run Jev, Gemini Decisions, OpenAI Decisions, and GPT

```bash
cp .env.example .env
# fill TYPESAFE_API_KEY, GEMINI_API_KEY, and/or OPENAI_API_KEY
set -a && source .env && set +a

pnpm bench -- \
  --agents jev,gemini-decision,openai-decision,gpt,hybrid,random \
  --dataset datasets/sample.jsonl \
  --hybrid-threshold 0.75 \
  --pricing pricing.example.yaml \
  --out results/live
```

Optional:

```bash
OPENAI_MODEL=gpt-5.6-luna
OPENAI_REASONING_EFFORT=none
OPENAI_DECISION_MODEL=gpt-6-luna
# OPENAI_DECISIONS_BASE_URL=https://api.openai.com/v1
GEMINI_DECISION_MODEL=gemini-decision-1
# GEMINI_DECISIONS_BASE_URL=https://generativelanguage.googleapis.com
```

`jev`, `gemini-decision`, and `openai-decision` share a common decision-provider registry (`src/agents/decision-registry.ts`). `gemini-decision` calls the Gemini Decisions REST API (`POST /v1beta/decisions`) with `type: "choice"`, and `openai-decision` calls the OpenAI Decisions REST API (`POST /v1/decisions`, default model `gpt-6-luna`) with `type: "choice"`. All three return `action`, per-option `probabilities`, calibrated `confidence`, `normalizedUsage`, and `providerCalls`, and short-circuit without calling the API when only one legal action exists. Pricing for `gemini-decision-1` ($0.10 / 1M input tokens, $0 output) and `gpt-6-luna` ($0.10 / 1M input tokens, $0.01 / 1M cached input, $0 output) is included in `pricing.example.yaml`; add a `jev:` entry in your `pricing.yaml` to enable `costPerDecisionUsd` and `--max-cost-usd` budget guarding for Jev as well.

Three-provider Decisions comparison (`jev`, `gemini-decision`, `openai-decision`):

```bash
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision \
  --pricing pricing.example.yaml \
  --dataset datasets/sample.jsonl \
  --out results/decisions-3way
```

### Checkpointing, budget guard, and RPM pacing

Decision benchmarks append every completed `(agentId, sampleId)` decision to `<out>/records.jsonl` along with dataset metadata in `<out>/checkpoint.meta.json`.

- `--resume`: reload `<out>/records.jsonl`, skip already-succeeded `(agentId, sampleId)` decisions, retry previously errored rows, tolerate a truncated trailing JSON line, and assemble `report.json` / `report.md` in original dataset order. Dataset mismatches are rejected before execution.
- `--max-cost-usd <n>` (requires `--pricing <path>`): accumulate estimated USD cost after each decision and stop dispatching new requests once the budget is reached. Completed records and early-stop metadata (`stoppedEarly`, `stopReason: "budget_exceeded"`, `budgetUsd`, `spentUsd`) are written to `report.json` and `report.md`, so you can raise `--max-cost-usd` and continue with `--resume`.
- `--rpm <n>` and `--agent-rpm <agentId=n,...>`: pace dispatches per agent even when `--concurrency > 1`.

```bash
# Run with budget cap and per-agent RPM limits
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision \
  --dataset datasets/tenhou-mortal.jsonl \
  --pricing pricing.example.yaml \
  --concurrency 4 \
  --max-cost-usd 1.00 \
  --rpm 120 \
  --agent-rpm gemini-decision=1200,openai-decision=500,jev=60 \
  --out results/decisions-3way

# Resume after interruption or budget stop (with a higher budget)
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

## Dataset format

One JSON object per line:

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

For real evaluations, document the source of `referenceAction`. If Mortal is the reference, report **Mortal agreement**, not absolute accuracy. Mixed or undocumented policies use **Reference agreement** with a policy-count breakdown.

Replay-derived samples also contain `state.tileEncoding: "mpsz"`, visible
`state.mjaiEvents`, `observedAction`, and privacy-safe provenance.  The raw game
ID is never written; provenance stores only `sha256(platform + gameId)`.

## MJAI replay import

Tenhou XML and Mahjong Soul protobuf conversion is an external preprocessing
step.  This repository accepts the resulting MJAI JSONL (or `.mjson`) only.
Plain and gzip-compressed files are supported; directories are processed
recursively in dictionary order.

```bash
pnpm dataset:generate -- --seed 42 --games 20 --rule tenhou --out datasets/standard-seed42.jsonl
pnpm dataset:validate -- --dataset datasets/standard-seed42.jsonl

pnpm dataset:import -- \
  --input path/to/replays \
  --platform tenhou \
  --out datasets/tenhou.jsonl

# If start_game.id is absent:
pnpm dataset:import -- \
  --input one-game.jsonl \
  --platform majsoul \
  --game-id local-game-001 \
  --out datasets/majsoul.jsonl

pnpm dataset:validate -- --dataset datasets/tenhou.jsonl
pnpm dataset:stats -- --dataset datasets/tenhou.jsonl --out results/tenhou-stats.json
```

Validation compares `legalActions` exactly with the rule-aware legal discard
set returned by replaying the same MJAI prefix in RiichiEnv. This preserves
restrictions such as kuikae that cannot be derived from the hand alone, then
checks that the replayed state and observed action agree. Tenhou and Mahjong
Soul inputs use their corresponding RiichiEnv rules (`tenhou` and `mjsoul`).

`fixtures/mjai/seed-42.mjai.jsonl` is a small fixed-seed RiichiEnv fixture.
Replay-derived data may be subject to the terms of the original platform and
should not be redistributed without checking those terms.

## CLI

Key options (availability depends on the selected command):

```text
--agents <list>       jev,gemini-decision,openai-decision,gpt,hybrid,hybrid@0.30,hybrid:gemini-decision@0.30,hybrid:openai-decision@0.30,mortal,random
--dataset <path>      JSONL dataset
--out <dir>           report directory
--concurrency <n>     concurrent decisions per agent (default: 1)
--seed <n>            deterministic random seed (default: 42)
--hybrid-threshold <n> primary confidence threshold for hybrid (default: 0.75)
--hybrid-primary <id> primary decision agent for hybrid: jev, gemini-decision, or openai-decision (default: jev)
--hybrid-fallback <id> registered model used by hybrid escalation (default: gpt)
--models <path>       YAML model registry for pluggable providers
--pricing <path>      pinned YAML pricing snapshot
--resume              resume benchmark from <out>/records.jsonl (skip succeeded, retry errored)
--max-cost-usd <n>    stop dispatching new benchmark decisions once estimated USD cost reaches <n> (requires --pricing)
--rpm <n>             global per-agent requests-per-minute limit for decision benchmarks
--agent-rpm <spec>    per-agent RPM overrides, e.g. gemini-decision=1200,openai-decision=500,jev=60
--games <n>           tournament game count (default: 1)
--paired-runs <n>     paired tournament seed blocks (exclusive with --games)
--seat-policy <mode>  rotate or fixed (default: rotate)
--timeout-ms <n>      tournament decision timeout (default: 60000)
--host <host>         local server bind host (default: 127.0.0.1)
--port <n>            Live/Replay default: 3000; Web UI default: 3001; 0 is ephemeral
--exit-on-complete <bool> watch-only flag for CI smoke tests
--locale <en|ja>      deterministic video locale (default: en)
--runs-dir <path>     Web UI run metadata/artifact root (default: results/runs)
```

Mortal is configured with a JSON file. `command` is an argv array (never a
shell command), and `{seat}` is replaced with the numeric seat. `modelPath` is
hashed at runtime; it is not copied into the report.

```json
{
  "command": ["/path/to/mortal", "--seat", "{seat}"],
  "version": "mortal-v4",
  "modelPath": "/models/mortal.pth",
  "config": {"temperature": 0}
}
```

```bash
pnpm reference:mortal -- \
  --dataset datasets/tenhou.jsonl \
  --out datasets/tenhou-mortal.jsonl \
  --config mortal.json
```

Mortal subprocess execution is serialized (`concurrency=1`), reuses one
process per game/seat, sends only the new MJAI suffix, and restarts/replays the
prefix if observation order regresses. The bridge supplies a cumulative
per-seat MJAI history. A wrapper should emit one JSON response for each
response-triggering event; the adapter drains intermediate pass/call responses
and uses the final discard response for the requested state. Illegal,
malformed, crashed, or timed out responses are explicit errors.

Each run writes `report.json` and `report.md` (including Wilson 95% confidence intervals `exactMatchRateCi95`, pairwise exact McNemar significance tests `pairwiseComparisons` when comparing two or more agents on reference-labeled samples, and per-tag metrics `tagBreakdown` when samples include `tags`). Run `pnpm test:python` to execute the Python importer/validator/generator test suite.

## Full-game tournament

The long-lived Python bridge exposes `startGame`, `step`, and `finish`. v1 is
four-player only; Random, Jev, GPT, Hybrid, and Mortal agents can be mixed and seats
can rotate between games. Complete-game Jev/GPT prompts receive each legal
`{id,type,mjai}` action, so the model can select calls, riichi, wins, passes,
and draws as well as discards.

```bash
pnpm tournament -- \
  --seats jev,gpt,mortal,random \
  --games 10 \
  --mode 4p-red-half \
  --rule tenhou \
  --seed 42 \
  --seat-policy rotate \
  --mortal-config mortal.json \
  --out results/tournament
```

The output includes `tournament.json`, `games.jsonl`, `decisions.jsonl`,
`tournament.md`, `games/<gameId>.mjai.jsonl`, and `replay/`. Agent failures use legal `none`/pass when
available, otherwise the normalized MJAI action with the smallest stable JSON
ordering; requested and applied actions remain separate in every decision
record.

### Live tournament dashboard

`tournament:watch` adds a read-only observer path to the same tournament runner.
It does not change agent inputs, game actions, or the normal tournament
artifacts. The default bind address is loopback; `--port 0` is useful for tests.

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

Open the printed URL in a browser. The spectator stream removes concealed
`start_kyoku.tehais` and `tsumo.pai` fields. `?mode=debug` exposes local-only
diagnostics such as the current LLM state, legal actions, fallback information,
and provider metadata; do not expose debug mode beyond a trusted machine. Use
`--exit-on-complete true` for CI or smoke tests. The server uses only Node's
standard `http` module and keeps a bounded SSE replay buffer for reconnects.

While a watch run is active, the dashboard exposes phase-safe Pause, Resume, and
single-step controls. Pause waits for the current provider decision batch to
finish; it never changes the order of concurrent seat requests. Step advances
exactly one phase: game-start, decision-batch, environment-step, or game-end.

The Live and Replay dashboards share an English/Japanese language selector in
the header. Locale resolution is `?locale=en|ja`, then
`localStorage["jev-mahjong.locale"]`, then the browser's language list, and
finally English. The selector stores only that locale preference; tournament
snapshots, Replay cursors, events, and raw agent/model/action IDs remain
unchanged. For example, use `http://127.0.0.1:3000/?locale=ja` to force
Japanese for one page load.

The primary Spectator view is a fixed four-seat table: player indexes stay at
bottom/right/top/left while the current East/South/West/North wind and dealer
labels update at each hand. Hands, melds, and rivers use the same top-down
orientation in Live, Replay, and video export. Rivers wrap six tiles per row;
the current discard and riichi declaration are highlighted. Spectator exposes
concealed-hand counts and tile backs only. Debug mode may show reconstructed
hands and provider diagnostics.

The table keeps a 1:1 aspect ratio at every screen width. Melds occupy a separate
area at each player's right edge (bottom-right, top-right, top-left, bottom-left
for the bottom, right, top, left seats). Added kan tiles stack above the original
sideways pon tile. Run `pnpm test:layout` with Chromium installed to check actual
browser geometry at mobile, tablet, and desktop widths.

Tile faces are vendored locally from
[FluffyStuff/riichi-mahjong-tiles](https://github.com/FluffyStuff/riichi-mahjong-tiles)
under its public-domain/CC0 notice in
`src/live/dashboard/assets/tiles/NOTICE.md`. MJAI tile IDs, including red
fives, are mapped centrally in `src/live/dashboard/tiles.ts`.

### Offline replay

Normal tournament runs and tournament:watch save internal observer events,
privacy-safe checkpoints, and byte-offset indexes under the replay/ directory.
Replay never creates an agent or provider and reconstructs snapshots from the
nearest checkpoint.

```bash
pnpm replay:serve -- --input results/live --port 3000
```

The replay UI supports play/pause and decision-level navigation: previous/next
decision, previous/next hand, hand start/end, and playback speed. The URL
parameter `decision=<index>` is the primary selection; the existing
`cursor=<sequence>` remains a compatibility/debug entry point. Raw event
positions are shown only in Debug. Spectator replay applies the same public
projector as the live stream and contains only table state plus public
selection metadata; concealed tiles and provider diagnostics remain
unavailable. Debug places the selected decision's analysis inspector beside
the table.

### Video export

Video export is optional and requires the Playwright package, an installed
Chromium browser, and ffmpeg and ffprobe on PATH. After installing dependencies,
install the browser once with `pnpm exec playwright install chromium`. It reads
only the saved replay artifact and passes encoder arguments without a shell.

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

Spectator is the default. Debug video requires --debug true; the command also
writes a sidecar JSON containing source, cursor range, seed, viewport, codec,
tool versions, locale, and video SHA-256. Video export always passes the
explicit locale to the browser and does not use browser localStorage or
`navigator.language`; omit `--locale` to use English.

### LLM input and Mortal history

Complete-game observations keep two deliberately separate interfaces. The
bounded `state` contains only the current public state and is sent to Jev, GPT,
and Hybrid. It never contains `state.mjaiEvents`. Mortal receives the cumulative
per-seat `events` history and the append-only `newEvents` suffix instead. This
keeps long replay histories out of provider inputs while preserving the full
prefix required by an external Mortal process.

Before a provider call, the canonical UTF-8 JSON size is checked against the
16 KiB limit. Every game decision records `decisionInputBytes`, `stateBytes`,
and `recentEventCount` (currently zero because recent events are not part of
the initial contract). Tournament summaries include average and maximum input
bytes, escalation counts/rates, provider token totals, and retry counts.

GPT uses a shared Responses API request path for decision and full-game calls.
Temporary 429/503 responses are retried at most three times with a 30-second
retry budget, preferring `Retry-After` and otherwise using bounded exponential
backoff with jitter. Quota, billing, spend-limit, and other permanent errors
are not retried. Retry attempts, statuses, request IDs, and total backoff are
kept in decision metadata. Generic providers default to 128 output tokens;
each model may override that limit with `maxOutputTokens` in the registry.

For a paired benchmark, use `--paired-runs` instead of `--games`. Each base
seed runs every unique circular seat rotation, so four distinct agents produce
four games per pair block. Duplicate seat assignments are de-duplicated.

```bash
pnpm tournament -- \
  --seats jev,gpt,mortal,random \
  --paired-runs 25 \
  --mode 4p-red-half \
  --rule tenhou \
  --seed 42 \
  --seat-policy rotate \
  --mortal-config mortal.json \
  --out results/paired
```

`tournament.json` records the seed schedule, pair/rotation identifiers,
dependency versions, model metadata, and a canonical configuration SHA-256.
It also contains per-seat outcomes, Wilson rate intervals, pair-block score and
rank intervals, and pairwise differences. `tournament.md` is the compact human
comparison. Latency and token usage remain in the raw game and decision logs.

Multiple Hybrid thresholds can occupy separate seats in the same paired game:

```bash
pnpm tournament -- \
  --seats jev,gpt,hybrid@0.30,hybrid@0.40 \
  --paired-runs 25 \
  --mode 4p-red-half --rule tenhou --seed 42 \
  --out results/hybrid-calibration
```

`hybrid@<threshold>` is included in the agent ID and tournament configuration
hash. The legacy `hybrid` seat still uses `--hybrid-threshold` (default `0.75`).

### Confidence-gated Hybrid (`jev`, `gemini-decision`, or `openai-decision`)

Hybrid calls its primary decision agent first (`jev` by default, or `gemini-decision` / `openai-decision` with `--hybrid-primary <id>` or `hybrid:<primary>@<threshold>`). A legal primary action with confidence at or above the threshold is kept; missing, invalid, low-confidence, or illegal output is escalated once to the fallback model (`gpt` by default). The fallback is checked against the same closed legal-action set, and a legal primary action is recorded as an explicit fallback if escalation fails.

```bash
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision,gpt,hybrid:openai-decision@0.75 \
  --hybrid-primary openai-decision \
  --hybrid-threshold 0.75 \
  --pricing pricing.example.yaml \
  --dataset datasets/tenhou-mortal.jsonl \
  --out results/hybrid-decisions
```

```bash
pnpm bench -- \
  --agents jev,gpt,hybrid \
  --hybrid-threshold 0.75 \
  --dataset datasets/tenhou-mortal.jsonl \
  --out results/hybrid

pnpm hybrid:sweep -- \
  --dataset datasets/tenhou-mortal.jsonl \
  --out results/hybrid-sweep

# Reuse provider-calls.jsonl without making provider calls again.
pnpm hybrid:sweep -- \
  --dataset datasets/tenhou-mortal.jsonl \
  --cache-in results/hybrid-sweep/provider-calls.jsonl \
  --thresholds 0.10,0.60,0.70 \
  --out results/hybrid-sweep-re-eval
```

The sweep calls Jev and GPT exactly once per sample to produce same-sample
baselines, then derives every threshold result from those cached responses.
Threshold latency and token metrics count GPT only for decisions escalated by
that threshold, while `usage.physical` records the full collection cost and
`usage.estimatedByThreshold` records per-threshold usage. The default candidates
are `0.20,0.25,0.30,0.35,0.40,0.50`; `hybrid-sweep.json` includes confidence
distribution, provider-specific metrics, fallback/error reasons, and a Pareto
frontier. It writes `provider-calls.jsonl`, `hybrid-sweep.json`,
`hybrid-sweep.md`, and raw per-sample `decisions.jsonl`.

Split calibration and evaluation data by provenance game rather than by sample:

```bash
pnpm dataset:split -- \
  --dataset datasets/mortal-reference.jsonl \
  --calibration-out datasets/calibration.jsonl \
  --evaluation-out datasets/evaluation.jsonl \
  --ratio 0.7 --seed 42 --manifest datasets/split.json
```

The manifest records input/output SHA-256 values, sample/game counts, and the
assertion that no `gameIdHash` occurs in both split.

For a held-out study, run the full threshold sweep on calibration data, choose
at least two Pareto candidates before opening evaluation data, then evaluate
only those candidates. Do not retune the threshold from the held-out results.
The checked-in [calibration record](docs/hybrid-calibration.md) shows this order
with dataset hashes, two preselected candidates, held-out metrics, and paired
full-game results; the bundled toy fixture is explicitly not enough to change
the production default.

## Fair-comparison rules

1. Feed every agent exactly the same state and legal-action set.
2. Ask for only the action, never a chain-of-thought explanation.
3. Pin model IDs and record them with the experiment.
4. Use concurrency 1 for latency comparisons unless concurrency is the variable.
5. Report distributions (especially p50/p95), not only averages.
6. Separate provider/network effects from model latency in serious experiments.
7. Treat Jev confidence as its own signal; GPT is not assigned an invented confidence score.

## Architecture

```text
MJAI JSONL -> uv importer -> dataset.jsonl
            |
    v
Benchmark runner
    |
    +-- JevAgent ------> TypeSafe System One / Choice
    +-- GptAgent ------> OpenAI Responses API / Structured Outputs
    +-- HybridAgent ---> Jev confidence gate -> GPT escalation
    +-- RandomAgent ---> deterministic offline baseline
    +-- MortalAgent --> external MJAI JSONL subprocess
    |
    v
records -> metrics -> report.json + report.md

dataset.jsonl -> uv RiichiEnv bridge -> GameAgent tournament
                              |
                              v
             tournament.json + decisions.jsonl + MJAI logs
```

Tournament watch adds a read-only path:

```text
RiichiEnvBridge -> TournamentObserver -> public projector -> Snapshot/SSE -> browser
                                      \-> debug projector -> local debug view
```

## Roadmap

### Implemented scope

- [x] common agent contract
- [x] Jev adapter
- [x] GPT adapter
- [x] deterministic offline baseline
- [x] JSONL dataset loader
- [x] latency / legality / reference-match metrics
- [x] ECE and Brier score
- [x] JSON + Markdown reports
- [x] tests and GitHub Actions
- [x] import MJAI replay states with red tiles, calls, riichi, provenance, and deterministic IDs
- [x] Mortal reference adapter with model hashing and serialized subprocess execution
- [x] pinned RiichiEnv JSONL bridge and four-player tournament output
- [x] paired tournament schedules, outcome extraction, confidence intervals, and pairwise reports
- [x] Jev-confidence Hybrid agent and threshold sweep
- [x] read-only tournament observer, spectator/debug projector, snapshot store, SSE, and dashboard

### Explicitly out of scope for v1

- Tenhou XML or Mahjong Soul protobuf acquisition/conversion
- three-player mahjong, distributed execution, training, and online play
- Mortal weights, AGPL code, credentials, or automatic model downloads

## Pluggable providers and model registry

Generic LLM seats use the same bounded `GameDecisionInput` and must return one
legal action ID. Copy `models.example.yaml` to a local file, set only the
referenced environment variables, and run any registered model without adding
an agent class:

```bash
pnpm tournament -- \
  --seats jev,openai-luna,claude-sonnet,deepseek \
  --models models.yaml --games 10 --out results/llm-arena

pnpm bench -- \
  --agents openai-luna,claude-sonnet --models models.yaml \
  --pricing pricing.yaml --dataset datasets/evaluation.jsonl \
  --out results/providers
```

Supported providers are OpenAI Responses, Anthropic Messages, and generic
OpenAI-compatible Chat Completions (`requestMode: json|tool`). Registry hashes,
prompt/schema versions, canonical input bytes, request IDs, retry counts, and
normalized usage are saved in artifacts. API key values and custom header
values are never serialized; headers must reference an environment variable.
`gpt`, `jev`, `mortal`, `random`, and `hybrid` remain backwards-compatible.
Use `--hybrid-fallback <model-id>` to inject a registered fallback model.
`maxOutputTokens` applies to every generic provider; `reasoningEffort` is
currently supported only by OpenAI definitions.

## References

- [TypeSafe AI JavaScript SDK](https://github.com/typesafe-ai/typesafe-sdk-js)
- [OpenAI Responses API](https://developers.openai.com/api/docs/guides/migrate-to-responses)

## License

MIT
