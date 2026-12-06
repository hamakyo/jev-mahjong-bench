# 3dec-vs-random-rpm18

## Setup

- Date: 2026-12-06
- Run type: tournament
- Source run: `cli-2026-12-06-3dec-vs-random-rpm18`
- Benchmark commit: `640c7c64b654e5784b1616176499c112eb52da52` (merged into `main` via PR #26)
- Configuration SHA-256: `ec99c6e3a6c6933073e5e621983d91410dad115364d9dedd16e0eca9835570e3`
- Dataset: Not configured (live RiichiEnv tournament, `riichienv` 0.4.10, Node v23.11.0)
- Schedule: `paired-runs = 1` (4 East-only games with full seat rotation, 24 hands total, 2,081 decisions total)
- Agents: `jev` (`system-one`, `reasoningEffort: default`), `gemini-decision` (`gemini-decision-1`), `openai-decision` (`gpt-6-luna`), `random`
- Rate limit: `--agent-rpm gemini-decision=18`
- Reliability: `errorCount: 0`, `retryCount: 0`, `fallbackCount: 0` across all 4 agents and all 2,081 decisions

## Experiment configuration

```json
{
  "seats": [
    "jev",
    "gemini-decision",
    "openai-decision",
    "random"
  ],
  "games": 4,
  "pairedRuns": 1,
  "mode": "4p-red-east",
  "rule": "tenhou",
  "seed": 42,
  "seatPolicy": "rotate",
  "timeoutMs": 60000,
  "agentRpm": {
    "gemini-decision": 18
  }
}
```

## Aggregate results

Score and rank columns show pair-block means. Because `pairedRuns = 1`, 95% confidence intervals are not defined (`[—]`).

| Agent | Games | Hands | Score mean [95% CI] | Rank mean [95% CI] | 1st | 4th | Win | Deal-in | Riichi | Call | Decisions | Agent p50 / p95 ms | Provider p50 / p95 ms | Input bytes avg / max | Escalation | Fallback | Error | Retries | In / out / total per decision | Cached per decision | Cost/decision (USD) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `gemini-decision` | 4 | 24 | 30875.0 [—] | 1.50 [—] | 75.0% | 0.0% | 12.5% | 0.0% | 20.8% | 12.5% | 592 | 417.8 / 538.0 | 416.2 / 536.8 | 2000 / 2864 | 0.0% | 0.0% | 0.0% | 0 | 1986.0 / 0.0 / 1986.0 | — | 0.000199 |
| `jev` | 4 | 24 | 22700.0 [—] | 3.00 [—] | 0.0% | 50.0% | 0.0% | 8.3% | 0.0% | 16.7% | 512 | 154.6 / 187.2 | 153.9 / 186.2 | 2161 / 2933 | 0.0% | 0.0% | 0.0% | 0 | 2859.2 / 675.6 / 3534.8 | — | — |
| `openai-decision` | 4 | 24 | 22675.0 [—] | 3.00 [—] | 0.0% | 50.0% | 0.0% | 4.2% | 0.0% | 58.3% | 483 | 227.0 / 385.8 | 225.7 / 384.8 | 2146 / 2790 | 0.0% | 0.0% | 0.0% | 0 | 1837.2 / 0.0 / 1837.2 | 34.9 | 0.000181 |
| `random` | 4 | 24 | 23750.0 [—] | 2.50 [—] | 25.0% | 0.0% | 0.0% | 0.0% | 0.0% | 87.5% | 494 | 0.1 / 0.3 | — | 2059 / 2673 | 0.0% | 0.0% | 0.0% | 0 | — / — / — | — | — |

### Pairwise differences

| Left − right | Pairs | Score difference [95% CI] | Rank difference [95% CI] |
| --- | ---: | ---: | ---: |
| `gemini-decision` − `jev` | 1 | 8175.0 [—] | -1.5 [—] |
| `gemini-decision` − `openai-decision` | 1 | 8200.0 [—] | -1.5 [—] |
| `gemini-decision` − `random` | 1 | 7125.0 [—] | -1.0 [—] |
| `jev` − `openai-decision` | 1 | 25.0 [—] | 0.0 [—] |
| `jev` − `random` | 1 | -1050.0 [—] | 0.5 [—] |
| `openai-decision` − `random` | 1 | -1075.0 [—] | 0.5 [—] |

## Companion same-day 100-sample decision benchmark

On 2026-12-06, the same three decision agents plus `deepseek` (`deepseek-flash`) were also evaluated on a locally generated 100-sample discard set (`seed = 42`, `tenhou` rules; generated dataset intentionally excluded from Git).

| Agent | Model | Legal / Success | p50 / p95 ms | Mean confidence | Agreement with `deepseek` (N = 93 legal) |
| --- | --- | ---: | ---: | ---: | ---: |
| `jev` | `system-one` | 100.0% / 100.0% | 157.4 / 189.4 | 0.216 | 11.8% (11/93) |
| `gemini-decision` | `gemini-decision-1` | 100.0% / 100.0% | 470.3 / 625.4 | 0.286 | 32.3% (30/93) |
| `openai-decision` | `gpt-6-luna` | 100.0% / 100.0% | 214.3 / 356.2 | 0.099 | 19.4% (18/93) |
| `deepseek` | `deepseek-flash` | 93.0% / 93.0% | 22066.9 / 79688.7 | — | Reference (93/100 legal) |

## Methodology and limitations

- **Pilot baseline scope**: This record is a 1-pair-block pilot baseline from 2026-12-06 (4 rotated East-only games, 24 hands total). Because `pairedRuns = 1`, 95% confidence intervals are uncomputed (`[—]`) and score/rank spreads carry high mahjong variance.
- **Rate limiting and cost basis**: `gemini-decision` ran under a Free Tier 50,000 TPM quota with `--agent-rpm gemini-decision=18`, completing all 592 decisions with 0 errors, 0 retries, and 0 fallbacks. Its `costPerDecisionUsd` (`0.000199`) reflects the Tier 1 reference rate in `pricing.example.yaml` (`$0.10 / 1M` input tokens, `$0` output), while actual Free Tier billing was `$0`. `openai-decision` (`0.000181`) reflects `$0.10 / 1M` input tokens, `$0.01 / 1M` cached read tokens, and `$0.10 / 1M` cache creation tokens; `jev` has no public unit price in `pricing.example.yaml` and is omitted (`—`).
- **Rate-limit latency isolation**: Waiting for the per-agent RPM bucket occurs outside the measured decision latency window (`gemini-decision` agent p50 `417.8 ms` vs provider p50 `416.2 ms`).
- **Artifact retention**: This record contains aggregate metrics only. Raw decisions, game logs, replay checkpoints, provider responses, logs, caches, video, and locally generated datasets are intentionally excluded from Git.
