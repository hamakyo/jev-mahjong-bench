<div align="center">

# jev-mahjong-bench

**Decision API 3社・汎用LLM・Hybrid・Mortal のためのリーチ麻雀意思決定ベンチマーク＆4人対局ハーネス**

Decision API 3社（Jev / Gemini Decision 1 / OpenAI GPT-6 Luna）・汎用LLM（OpenAI / Anthropic / DeepSeek / OpenAI互換）・確信度ゲート付きHybrid・Mortalを、同一の麻雀局面と条件を揃えた4人対局で再現可能に比較します。

[![CI](https://github.com/hamakyo/jev-mahjong-bench/actions/workflows/ci.yml/badge.svg)](https://github.com/hamakyo/jev-mahjong-bench/actions/workflows/ci.yml)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![pnpm 10.34.5](https://img.shields.io/badge/pnpm-10.34.5-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Python 3.11+](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![RiichiEnv 0.4.10](https://img.shields.io/badge/RiichiEnv-0.4.10-4B5563)](https://github.com/smly/RiichiEnv)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

[English](README.md)

</div>

## 概要

`jev-mahjong-bench` は、MJAI JSONL を共通フォーマットとして2段階でリーチ麻雀エージェントを評価します。

1. **判断ベンチマーク**：単一の麻雀局面と合法打牌の閉集合を与え、各エージェントに1つの合法打牌を選ばせます。
2. **4人完全対局ハーネス**：長寿命 Python ブリッジ経由で `RiichiEnv 0.4.10` を駆動し、捨て牌・鳴き（チー/ポン/カン）・立直・ロン/ツモ・パスを含む4人対局、ペア対局、ライブ観戦、オフラインリプレイ、動画書き出しを行います。

| 指標 | 意味 |
| --- | --- |
| 成功率 | エージェントまたはAPIエラーなしで応答を完了した割合 |
| 合法手率 | 返却された行動が `legalActions` に含まれた割合 |
| 参照一致率 + 95%信頼区間 | 任意の `referenceAction` との一致率と Wilson スコア95%信頼区間（`exactMatchRateCi95`） |
| ペア有意差検定 | 参照ラベル付きサンプルで2体以上を比較する両側正確 McNemar 検定（`pairwiseComparisons`） |
| タグ別内訳 | サンプルに `tags` がある場合の局面別指標（`tagBreakdown`） |
| 平均 / p50 / p95 レイテンシ | 判断1回あたりの実測応答時間 |
| 平均確信度 | エージェントが返す確信度（取得可能な場合） |
| Reference ECE | 参照一致率に対する確信度の校正誤差 |
| Brier score | 全合法手の確率分布の品質（取得可能な場合） |
| トークン使用量・コスト | 正規化された入力/出力/キャッシュ/推論トークン数と1判断あたりUSDコスト（`--pricing` 指定時） |

> `referenceAction`（Mortal の出力を含む）は比較基準であり、数学的な正解ではありません。Mortal を参照にした場合は **Mortal agreement**（Mortal一致率）として報告し、混在ポリシーではポリシー内訳付きの **Reference agreement** として扱います。同梱の `datasets/sample.jsonl` はハーネス動作確認用のトイデータです。

### 公平比較の原則

1. すべてのエージェントに同一の局面と合法手の閉集合を渡す。
2. 思考過程の説明は求めず、行動IDだけを返させる。
3. モデルID・推論設定・価格スナップショット・seed・ルール・席順を成果物へ固定記録する。
4. 並列数自体が検証対象でない限り、速度比較は `--concurrency 1` で行う。
5. 平均値だけでなく分布（`p50`/`p95`）と不確実性区間を報告する。
6. 本格的な実験ではプロバイダ／ネットワーク遅延とモデル遅延を分けて解釈する。
7. Decision API の確信度はそのまま評価し、汎用LLMに根拠のない確信度を捏造しない。

### アーキテクチャ

```text
RiichiEnv自己対局 / MJAI JSONL -> uv generator または importer -> DecisionSample JSONL
                                                                        |
                                                                        v
判断ベンチマーク実行器（逐次保存・--resume・--max-cost-usd・--rpm/--agent-rpm）
    +-- Decision API 3社（src/agents/decision-registry.ts）
    |     +-- jev --------------> TypeSafe AI SDK（system-one / choice）
    |     +-- gemini-decision --> Gemini Decisions API（gemini-decision-1）
    |     +-- openai-decision --> OpenAI Decisions API（gpt-6-luna）
    +-- 汎用LLM（models.yaml）
    |     +-- gpt / openai -----> OpenAI Responses API（Structured Outputs）
    |     +-- anthropic --------> Anthropic Messages API（select_action tool）
    |     +-- openai-compatible > DeepSeek / OpenAI互換 Chat Completions（json|tool）
    +-- HybridAgent ------------> Decision API 確信度ゲート -> 汎用LLMエスカレーション
    +-- MortalAgent ------------> 外部 MJAI JSONL サブプロセス
    +-- RandomAgent ------------> 決定論的オフラインベースライン
    |
    v
records.jsonl + checkpoint.meta.json -> 集計・統計検定 -> report.json + report.md

4人完全対局（uv RiichiEnv ブリッジ）：
RiichiEnvBridge -> GameAgent 対局 -> tournament.json, games.jsonl, decisions.jsonl, games/*.mjai.jsonl, replay/
                -> TournamentObserver -> 公開projector -> Snapshot/SSE -> ライブ観戦 / リプレイ / 動画出力
                                      \-> debug projector -> ローカル診断画面

統合ローカル Web UI（`pnpm web`）：
ブラウザ <-> HTTP/SSE コントロールプレーン（127.0.0.1） -> 既存CLI実行 -> results/runs/<run-id>/
```

## クイックスタート

**Node.js 20以上**、**pnpm 10以上**（`package.json` で `10.34.5` を固定）、**Python 3.11以上**、**uv**（`pyproject.toml` / `uv.lock` で `RiichiEnv 0.4.10` を固定）が必要です。

```bash
pnpm install
pnpm check
pnpm test:python
pnpm bench:sample
```

サンプルベンチマークと2種類のテストスイートは、APIキーなしで完全にオフライン実行できます。

実APIプロバイダを使う場合は `.env.example` を `.env` にコピーし、利用するキーだけを設定します（`.env` は絶対にコミットしないでください）。

```bash
cp .env.example .env
# .env を編集し TYPESAFE_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY のうち使うものを設定
set -a && source .env && set +a
```

## 対応エージェントとプロバイダ

### Decision API 3社

麻雀の打牌・行動選択は合法手の閉集合から1手を選ぶタスクであり、Decision API と直接噛み合います。`jev`・`gemini-decision`・`openai-decision` は共通レジストリ [`src/agents/decision-registry.ts`](src/agents/decision-registry.ts) で一元管理しています。

| エージェントID | プロバイダ | エンドポイント / SDK | 既定モデル | モデル環境変数 | APIキー環境変数 | 任意環境変数 |
| --- | --- | --- | --- | --- | --- | --- |
| `jev` | TypeSafe AI | `@typesafe-ai/sdk`（`systemOne` / `choice`） | `system-one` | `TYPESAFE_MODEL`（フォールバック `TYPESAFE_DEFAULT_MODEL`） | `TYPESAFE_API_KEY` | `TYPESAFE_REASONING_EFFORT`（`default`） |
| `gemini-decision` | Google Gemini | `POST /v1beta/decisions`（`type: "choice"`） | `gemini-decision-1` | `GEMINI_DECISION_MODEL` | `GEMINI_API_KEY` | `GEMINI_DECISIONS_BASE_URL` |
| `openai-decision` | OpenAI | `POST /v1/decisions`（`type: "choice"`） | `gpt-6-luna` | `OPENAI_DECISION_MODEL` | `OPENAI_API_KEY` | `OPENAI_DECISIONS_BASE_URL` |

3社とも選択結果 `action`、各合法手の `probabilities`、校正された `confidence`、`normalizedUsage`、`providerCalls` を返します。合法手が1手だけの局面ではAPIを呼び出さずローカルで即座にその1手を返します。

### 汎用LLMとプラガブルなモデルレジストリ

組み込みの `gpt` は OpenAI Responses API の Structured Outputs を使います（既定モデル `gpt-5.6-luna`、`OPENAI_MODEL`、`OPENAI_REASONING_EFFORT=none`）。

エージェントクラスを増やさずに他の汎用LLMを追加するには、[`models.example.yaml`](models.example.yaml) を `models.yaml` にコピーして参照先のAPIキー環境変数を設定し、`--models models.yaml` を指定します。

- **OpenAI Responses**（`provider: openai`）：`gptluna`・`openai-luna`（`gpt-5.6-luna`、`reasoningEffort` 対応）
- **Anthropic Messages**（`provider: anthropic`）：`claude-sonnet`（`claude-sonnet-4-20250514`、`select_action` ツール使用）
- **OpenAI互換 Chat Completions**（`provider: openai-compatible`、`requestMode: json|tool`）：
  - `deepseek`：`model: deepseek-flash`（`https://api.deepseek.com/v1`、`DEEPSEEK_API_KEY`）
  - `deepseek-pro`：`model: deepseek-v4-pro`（`https://api.deepseek.com/v1`、`DEEPSEEK_API_KEY`）
  - `compatible-tool`：`requestMode: tool` と環境変数参照ヘッダの例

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

`maxOutputTokens` は全汎用プロバイダ共通（既定 `128`）、`reasoningEffort` は OpenAI 定義のみ対応です。成果物にはレジストリハッシュ・プロンプト／スキーマバージョン・正規化入力バイト数・リクエストID・リトライ回数・共通usageを保存します。APIキーやカスタムヘッダの実値は保存せず、カスタムヘッダは環境変数名の参照のみ許可します。

### 確信度ゲート付きHybrid

Hybrid はまず一次の Decision API エージェント（既定 `jev`、`--hybrid-primary <jev|gemini-decision|openai-decision>` またはインライン指定 `hybrid:<primary>@<threshold>` で切替可能）を呼び出します。合法な一次手の確信度が閾値（既定 `0.75`）以上なら採用し、欠落・範囲外・閾値未満・非合法手の場合はフォールバックLLM（既定 `gpt`、`--hybrid-fallback <model-id>` で変更可）へ1回だけエスカレーションします。エスカレーションが失敗した場合は合法な一次手を明示的なフォールバックとして採用します。

指定記法：`hybrid`、`hybrid@0.30`、`hybrid:gemini-decision`、`hybrid:gemini-decision@0.30`、`hybrid:openai-decision@0.75`。

プロバイダを再呼び出しせずに閾値をオフライン校正するには `hybrid:sweep` を使います。

```bash
# 各サンプルで一次モデルとGPTを1回ずつ実行し、既定候補（0.20,0.25,0.30,0.35,0.40,0.50）を評価
pnpm hybrid:sweep -- \
  --dataset datasets/tenhou-mortal.jsonl \
  --hybrid-primary jev \
  --out results/hybrid-sweep

# 保存済み provider-calls.jsonl を再利用してAPI再呼び出しなしで別閾値を評価
pnpm hybrid:sweep -- \
  --dataset datasets/tenhou-mortal.jsonl \
  --cache-in results/hybrid-sweep/provider-calls.jsonl \
  --thresholds 0.10,0.60,0.70 \
  --out results/hybrid-sweep-re-eval
```

`hybrid:sweep` は全サンプルの物理収集コスト（`usage.physical`）と閾値ごとのエスカレーション推定コスト（`usage.estimatedByThreshold`）を分離し、`provider-calls.jsonl`、`hybrid-sweep.json`（確信度分布・フォールバック／エラー理由・パレートフロンティア）、`hybrid-sweep.md`、`decisions.jsonl` を出力します。

held-out 校正実験では、`dataset:split` で `gameIdHash` 単位に calibration / evaluation を分離し、evaluation を見る前に calibration のパレートフロンティアから2候補以上を事前選択したうえで評価します。実測の校正記録は [`docs/hybrid-calibration.md`](docs/hybrid-calibration.md) を参照してください。

### Mortal と Random

- **`mortal`**：JSON設定ファイル（`--mortal-config mortal.json`）で指定した外部 MJAI JSONL サブプロセスとして実行します。`command` はシェルを介さない argv 配列、`{seat}` は座席番号へ置換され、`modelPath` は重みファイルを複製せず実行時に SHA-256 を記録します。並列実行は直列化（`concurrency=1`）され、ゲーム・座席ごとにプロセスを再利用して差分MJAIサフィックスのみ送信し、イベント順が戻った場合は再起動してprefixを再生します。非合法手・異常終了・タイムアウト・不正JSONは明示的エラーとして記録します。

```json
{
  "command": ["/path/to/mortal", "--seat", "{seat}"],
  "version": "mortal-v4",
  "modelPath": "/models/mortal.pth",
  "config": { "temperature": 0 }
}
```

- **`random`**：`--seed`（既定 `42`）で再現可能なオフラインベースラインです。

### 価格スナップショット

`--pricing <path>` に固定の価格YAML（1,000トークンあたりまたは100万トークンあたりのUSD単価、[`pricing.example.yaml`](pricing.example.yaml) からコピー）を渡します。照合順は `modelId` → `providerId:model` → `model` です。単価が揃っていないモデルのコストは推測せず `undefined` にします。

`pricing.example.yaml` の収録項目：

- `gemini-decision-1`：入力 `$0.10 / 1M` tokens、出力 `$0`
- `gpt-6-luna`：入力 `$0.10 / 1M` tokens、キャッシュ入力 `$0.01 / 1M` tokens、出力 `$0`
- `deepseek-flash`：DeepSeek V4.1 Flash ピーク単価（入力 `$0.30` / 出力 `$1.20` / キャッシュヒット `$0.006` per 1M、オフピークは半額）
- `deepseek-v4-pro`：DeepSeek V4 Pro ピーク単価（入力 `$1.32` / 出力 `$3.96` / キャッシュヒット `$0.044` per 1M、オフピークは半額）
- `openai-luna`・`claude-sonnet`：記述例（予算ガードや公開前に最新の契約単価へ差し替えてください）
- コメントアウトされた `jev:` 例：TypeSafe AI / Jev の契約単価を追記すると、Jev でも `costPerDecisionUsd` と `--max-cost-usd` が有効になります

## 判断ベンチマークの実行

Decision API 3社・汎用LLM・Hybrid・Random をまとめて実行する例：

```bash
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision,gpt,hybrid,hybrid:openai-decision@0.75,random \
  --dataset datasets/sample.jsonl \
  --hybrid-threshold 0.75 \
  --pricing pricing.example.yaml \
  --out results/live
```

Decision API 3社比較（`jev` / `gemini-decision` / `openai-decision`）の例：

```bash
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision \
  --pricing pricing.example.yaml \
  --dataset datasets/sample.jsonl \
  --out results/decisions-3way
```

### 逐次保存・途中再開・予算上限・RPM制御

判断ベンチマークは1問完了するごとに `(agentId, sampleId)` の結果を `<out>/records.jsonl` へ逐次追記し、データセット整合性メタデータを `<out>/checkpoint.meta.json` に保存します。

- `--resume`：既存の `<out>/records.jsonl` を読み込み、成功済みの `(agentId, sampleId)` をスキップして未処理分と失敗行のみ再実行し、元データセット順で `report.json` / `report.md` を生成します。末尾の不完全なJSON行は安全に無視し、データセット不一致は実行前にエラーで停止します。
- `--max-cost-usd <n>`（`--pricing <path>` 必須）：1問ごとに推定USDコストを加算し、上限到達時点で未開始リクエストの起動を停止します。完了済みレコードと途中停止メタデータ（`stoppedEarly`、`stopReason: "budget_exceeded"`、`budgetUsd`、`spentUsd`）を `report.json` / `report.md` に書き出すため、上限を引き上げて `--resume` で継続できます。
- `--rpm <n>`・`--agent-rpm <agentId=n,...>`：`--concurrency > 1` の並列実行時でもエージェントごとの毎分リクエスト上限を超えないペースで送信します。

```bash
# 予算上限とエージェント別RPM付きで実行
pnpm bench -- \
  --agents jev,gemini-decision,openai-decision \
  --dataset datasets/tenhou-mortal.jsonl \
  --pricing pricing.example.yaml \
  --concurrency 4 \
  --max-cost-usd 1.00 \
  --rpm 120 \
  --agent-rpm gemini-decision=1200,openai-decision=500,jev=60 \
  --out results/decisions-3way

# 中断または予算到達後に上限を引き上げて途中再開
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

### 統計指標・入力サイズ上限・リトライ方針

実行ごとに `report.json`、`report.md`、`records.jsonl`、`checkpoint.meta.json` を出力します。

- **Wilson 95% 信頼区間**（`exactMatchRateCi95`）：参照ラベル付き一致率の信頼区間。
- **ペア正確 McNemar 検定**（`pairwiseComparisons`）：参照ラベル付きサンプルで2体以上を比較した際の有意差検定。
- **タグ別集計**（`tagBreakdown`）：サンプルに `tags` が含まれる場合の局面別成績。
- **16 KiB 入力上限**：正規化 UTF-8 JSON が 16 KiB を超える入力はプロバイダ呼び出し前に拒否します。
- **上限付きリトライ**：一時的な HTTP 429/503 は最大3回・総リトライ予算30秒まで再試行します（`Retry-After` 優先、未指定時はジッター付き指数バックオフ）。quota・billing・spend limit・認証エラーなどの恒久エラーは再試行しません。

## データセット生成・取り込み・検証・分割

### データセット形式

1行につき1つの JSON オブジェクト（`DecisionSample`）を記述します。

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

牌譜取り込み・自動生成サンプルには `state.tileEncoding: "mpsz"`、観測可能な `state.mjaiEvents`、`observedAction`、局面 `tags`（生成時）、プライバシー安全な provenance も含まれます。生のゲームIDは保存せず、`sha256(platform + gameId)` のみを保存します。

### 生成・取り込み・検証・統計・分割・Mortal参照付与

Tenhou XML や雀魂 protobuf から MJAI JSONL への変換は外部前処理です。`dataset:import` は変換後の MJAI JSONL（`.jsonl` / `.mjson`、平文および `.gz` 対応）を入力とし、ディレクトリ指定時は辞書順で再帰処理します。

```bash
# 1. 固定シードの RiichiEnv 自己対局から再現可能な標準データセットを生成
#    局面タグ（stage:early|mid|late, state:riichi-present|no-riichi,
#    state:open-hand|closed-hand, seat:dealer|non-dealer）を自動付与。任意で --mortal-config 指定可
pnpm dataset:generate -- --seed 42 --games 20 --rule tenhou --mode 4p-red-east --out datasets/standard-seed42.jsonl

# 2. または既存の MJAI 牌譜を取り込む（start_game.id が無い場合は --game-id を指定）
pnpm dataset:import -- --input path/to/replays --platform tenhou --out datasets/tenhou.jsonl
pnpm dataset:import -- --input one-game.jsonl --platform majsoul --game-id local-game-001 --out datasets/majsoul.jsonl

# 3. RiichiEnv 再生で legalActions を完全一致検証（喰い替え・赤牌・副露・立直・Tenhou/雀魂ルール差）
pnpm dataset:validate -- --dataset datasets/standard-seed42.jsonl

# 4. データセット統計を出力
pnpm dataset:stats -- --dataset datasets/standard-seed42.jsonl --out results/standard-stats.json

# 5. 任意で Mortal 参照方策を付与
pnpm reference:mortal -- --dataset datasets/standard-seed42.jsonl --out datasets/standard-mortal.jsonl --config mortal.json

# 6. gameIdHash 単位でリークなく calibration / evaluation に分割
pnpm dataset:split -- \
  --dataset datasets/standard-mortal.jsonl \
  --calibration-out datasets/calibration.jsonl \
  --evaluation-out datasets/evaluation.jsonl \
  --ratio 0.7 \
  --seed 42 \
  --manifest datasets/split.json
```

`fixtures/mjai/seed-42.mjai.jsonl` はテスト・CI用の小規模な固定シードフィクスチャです。牌譜由来データには元プラットフォームの利用規約が適用される場合があるため、再配布前に規約を確認してください。

## 4人完全対局・ライブ監視・リプレイ・動画出力

### 4人完全対局

長寿命 Python ブリッジの `startGame`・`step`・`finish` を通じて4人制の `RiichiEnv 0.4.10` を実行します。Decision API（`jev`、`gemini-decision`、`openai-decision`）、汎用LLM（`gpt` や `--models`）、Hybrid（`hybrid`、`hybrid@0.30`、`hybrid:openai-decision@0.75`）、`mortal`、`random` を自由に混在させられます。完全対局プロンプトには各合法手 `{id, type, mjai}` が渡されるため、捨て牌だけでなく鳴き・立直・和了・パス・ツモも選択できます。

```bash
# 半荘数を指定して対局（任意でエージェント別RPM制御を指定可能）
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

# ペア対局：同じ base seed で一意な循環席替えをすべて実行（--games と排他）
pnpm tournament -- \
  --seats jev,gpt,hybrid@0.30,hybrid@0.40 \
  --paired-runs 25 \
  --mode 4p-red-half \
  --rule tenhou \
  --seed 42 \
  --seat-policy rotate \
  --out results/paired
```

**RPM制御（`--rpm` / `--agent-rpm`）**：`tournament` と `tournament:watch` でも `bench` と同じ `--rpm <n>`・`--agent-rpm <agentId=n,...>` 記法を使えます。レートリミッターは席ローテーションや複数局をまたいでトーナメント全体で共有され、局切り替え時の瞬間バーストを防ぎます。待機は各手の `--timeout-ms` や `latencyMs` 計測の前に実行されるため、実応答レイテンシを歪めずタイムアウトも誤発火しません。

**LLM入力とMortal履歴の分離**：完全対局の LLM / Decision API エージェントには現在の公開局面だけの有界な `state`（`state.mjaiEvents` を含まず 16 KiB 上限）を渡し、Mortal には座席ごとの累積 `events` と差分 `newEvents` を渡します。

`<out>` への出力：`tournament.json`（seedスケジュール・pair/rotation ID・依存バージョン・モデル情報・設定SHA-256・座席別成績・Wilson区間・ペアブロックのStudent-t点差/順位区間・ペア差分）、`tournament.md`、`games.jsonl`、`decisions.jsonl`、`games/<gameId>.mjai.jsonl`、`replay/`。エージェント失敗時は合法な `none`/パス、無ければ正規化JSON順で最小の合法手を適用し、要求手と適用手を別フィールドで記録します。

### ライブ対局ダッシュボード

`tournament:watch` は同じ対局ランナーへ読み取り専用の監視サーバー（Node標準 `http` + 有限件数SSEリプレイバッファ）を追加します。エージェント入力・対局行動・通常成果物は一切変えません。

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

- **Spectator と Debug**：Spectator ストリームは非公開の `start_kyoku.tehais` と `tsumo.pai` を除去し、手牌枚数と牌背のみ表示します。`?mode=debug` はローカル専用の診断情報（復元手牌・合法手・フォールバック履歴・プロバイダ情報）を表示するため、信頼できないネットワークへ公開しないでください。CIやスモークテストでは `--port 0` と `--exit-on-complete true` を指定します。
- **安全な一時停止とステップ実行**：Pause は実行中の並列判断バッチ完了まで待ってから停止し、Step は `game-start`・`decision-batch`・`environment-step`・`game-end` のいずれか1フェーズだけ進めます。
- **言語切替**：Live・Replay のヘッダに English／日本語セレクタを備えます。解決順は `?locale=en|ja` → `localStorage["jev-mahjong.locale"]` → ブラウザ言語一覧 → 英語です。
- **卓上レイアウトと牌素材**：画面下・右・上・左の4席固定（1:1アスペクト比）で局ごとに東南西北と親表示だけを更新し、河は6枚折り返し、副露は各家右端の別領域へ分離、加槓牌は元の横向きポン牌へ重ねます。Chromium導入環境で `pnpm test:layout` を実行するとモバイル／タブレット／デスクトップ幅の座標を検証できます。牌SVGは [FluffyStuff/riichi-mahjong-tiles](https://github.com/FluffyStuff/riichi-mahjong-tiles)（CC0／パブリックドメイン）をローカル同梱しています（[`src/live/dashboard/assets/tiles/NOTICE.md`](src/live/dashboard/assets/tiles/NOTICE.md)、マッピング [`src/live/dashboard/tiles.ts`](src/live/dashboard/tiles.ts)）。

### オフラインリプレイ

通常の `tournament` と `tournament:watch` は、`replay/` 配下にプライバシー安全なチェックポイント・内部イベント・バイトオフセット索引を保存します。リプレイ再生ではエージェントもプロバイダも生成しません。

```bash
pnpm replay:serve -- --input results/live --port 3000
```

再生／停止、判断単位の前後移動、前後の局、局頭／局末、再生速度変更、Spectator／Debug 切替に対応します。URLは `decision=<index>` が主選択（互換・Debug用に `cursor=<sequence>` も維持）で、Debug では卓の横に選択判断の Analysis inspector を表示します。リプレイ操作と牌レイアウトの設計対応表は [`docs/issue-12-referent-table.md`](docs/issue-12-referent-table.md) にあります。

### 動画書き出し

任意機能です。Playwright、Chromium（`pnpm exec playwright install chromium`）、`PATH` 上の `ffmpeg`・`ffprobe` が必要です。保存済み `replay/` のみを入力とし、エンコーダはシェルを介さず起動します。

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

既定は Spectator で、Debug 動画は `--debug true` を明示したときだけ出力できます。入力元・cursor範囲・seed・viewport・codec・ツールバージョン・locale・動画SHA-256 を含むサイドカーJSON（`<out>.json`）を必ず併せて書き出します。`--locale` はブラウザへ明示的に渡され（省略時は `en`）、`localStorage` や `navigator.language` は参照しません。

## 統合ローカル Web UI

実験管理用のローカルコントロールプレーンを `http://127.0.0.1:3001` で起動します。

```bash
pnpm web -- --port 3001
```

OS別の起動スクリプトは `.env` があれば自動読み込みします（接続先とポートは `WEB_HOST`・`WEB_PORT` で上書き可能）。

- **macOS**：`scripts/start-web-macos.command` をダブルクリック
- **Linux**：`./scripts/start-web-linux.sh` を実行
- **Windows**：`scripts\start-web-windows.bat` をダブルクリック

Web UI は別実装を持たず既存の CLI 経路（対局・判断ベンチマーク・Hybridスイープ）を起動します。各Runのメタデータは `results/runs/<run-id>/run.json`（`--runs-dir <path>` で変更可）へ原子的に保存し、サブプロセスの標準出力／標準エラーログと安定した設定ハッシュを併せて保持します。再起動時に中断されていた `queued` / `running` のRunは failed と明示しつつログと成果物を残します。リサーチ画面では検索可能なRun履歴、互換Runの比較、最新KPIスナップショット、編集可能な実験テンプレート、Live／Replay導線、公開済みベンチマーク一覧を利用できます。

> 既定のバインド先は `127.0.0.1` で認証機能はありません。信頼できないネットワークへ公開しないでください。

主な HTTP / SSE エンドポイント：

- `GET/POST /api/runs`、`GET /api/runs/:runId`
- Run単位の読み取り：`report`、`artifacts`、`artifact?path=...`、`games`
- Run操作（`POST`）：`cancel`、`replay`、`publish`
- リサーチ画面：`GET /api/research/dashboard`、比較API、`GET /api/templates`、`GET /api/benchmarks`、`GET /api/datasets`
- ライブ監視：`snapshot`、`events`、`control`、`control/pause`、`control/resume`、`control/step`
- 安全なカタログ：`GET /api/models`（プロバイダ／モデルID・アダプタ・資格情報の設定有無のみ返し、秘密値は返しません）

## 結果の公開と管理

ローカル実行の生成物は `results/`（Git除外、[`results/README.md`](results/README.md)）に置かれます。完了したRunを Git 管理の集計記録 `benchmarks/<category>/<YYYY-MM-DD>-<slug>-<config-hash-6>/` へ昇格するには、Web UI の Run 詳細画面または次のコマンドを使います。

```bash
pnpm benchmark:publish -- --run-id <run-id> --category providers --slug jev-vs-gpt
```

命名規則・保持方針・秘密情報検査・生データ保管ルールは [`benchmarks/README.md`](benchmarks/README.md) を参照してください。

## CLI オプション・スクリプト一覧

### pnpm スクリプト（`package.json`）

| スクリプト | コマンド | 用途 |
| --- | --- | --- |
| `pnpm bench` | `tsx src/cli.ts` | 判断ベンチマークを実行 |
| `pnpm bench:sample` | `tsx src/cli.ts --agents random --dataset datasets/sample.jsonl --out results/sample` | オフラインのサンプルベンチマーク動作確認 |
| `pnpm dataset:generate` | `tsx src/cli.ts dataset:generate` | 固定シードの RiichiEnv 自己対局から標準データセットを生成 |
| `pnpm dataset:import` | `tsx src/cli.ts dataset:import` | MJAI JSONL / gzip 牌譜を `DecisionSample` JSONL へ変換 |
| `pnpm dataset:validate` | `tsx src/cli.ts dataset:validate` | データセット形式と RiichiEnv 合法打牌を検証 |
| `pnpm dataset:stats` | `tsx src/cli.ts dataset:stats` | データセット統計JSONを算出 |
| `pnpm dataset:split` | `tsx src/cli.ts dataset:split` | `gameIdHash` 単位でデータセットを分割しマニフェスト出力 |
| `pnpm reference:mortal` | `tsx src/cli.ts reference:mortal` | データセットへ Mortal の `referenceAction` を付与 |
| `pnpm hybrid:sweep` | `tsx src/cli.ts hybrid:sweep` | Hybrid の確信度閾値をスイープ（`--cache-in` 対応） |
| `pnpm tournament` | `tsx src/cli.ts tournament` | 4人完全対局またはペア対局を実行 |
| `pnpm tournament:watch` | `tsx src/cli.ts tournament:watch` | ライブ観戦／診断ダッシュボード付きで対局を実行 |
| `pnpm replay:serve` | `tsx src/cli.ts replay:serve` | 保存済み対局のオフラインリプレイ画面を起動 |
| `pnpm video:export` | `tsx src/cli.ts video:export` | リプレイ対局を MP4 / WebM とサイドカーJSONへ書き出し |
| `pnpm web` | `tsx src/cli.ts web` | 統合ローカル Web UI を起動 |
| `pnpm benchmark:publish` | `tsx src/publish-cli.ts` | 完了Runを Git 管理の `benchmarks/` へ公開 |
| `pnpm typecheck` | `tsc --noEmit` | TypeScript 型チェックを実行 |
| `pnpm test` | `vitest run` | TypeScript テストスイートを実行 |
| `pnpm check` | `pnpm typecheck && pnpm test` | 型チェックと Vitest を連続実行 |
| `pnpm test:python` | `uv run --project . python -m unittest discover -s python/tests -v` | Python の importer / validator / generator テストを実行 |
| `pnpm test:layout` | `tsx tests/browser/table-layout.ts` | Chromium 上で4席卓レイアウト座標を検証 |

### CLI オプション（`src/cli.ts`・`src/publish-cli.ts`）

#### 判断ベンチマーク（`pnpm bench -- ...`）

| オプション | 既定値 | 説明 |
| --- | --- | --- |
| `--agents <list>` | `random` | カンマ区切りエージェント一覧（`jev`, `gemini-decision`, `openai-decision`, `gpt`, `hybrid`, `hybrid@<t>`, `hybrid:<primary>@<t>`, `mortal`, `random`, または登録モデルID） |
| `--dataset <path>` | `datasets/sample.jsonl` | 入力 `DecisionSample` JSONL データセット |
| `--out <dir>` | `results/latest` | 出力ディレクトリ（`report.json`, `report.md`, `records.jsonl`, `checkpoint.meta.json`） |
| `--concurrency <n>` | `1` | エージェントあたりの並列判断数（`mortal` を含む場合は `1` に固定） |
| `--seed <n>` | `42` | `random` 用の決定論的シード |
| `--hybrid-threshold <n>` | `0.75` | `hybrid` の既定確信度閾値（`0`..`1`） |
| `--hybrid-primary <id>` | `jev` | `hybrid` の既定一次 Decision API（`jev`, `gemini-decision`, `openai-decision`） |
| `--hybrid-fallback <id>` | `gpt` | `hybrid` のエスカレーション先モデルID |
| `--models <path>` | なし | 汎用LLM用 YAML モデルレジストリ |
| `--pricing <path>` | なし | 固定の価格スナップショット YAML |
| `--mortal-config <path>` | なし | `mortal` 用 JSON 設定ファイル |
| `--resume` | `false` | `<out>/records.jsonl` から再開（成功済みスキップ・失敗行リトライ） |
| `--max-cost-usd <n>` | なし | 推定USDコストが `<n>` に達したら新規リクエストを停止（`--pricing` 必須） |
| `--rpm <n>` | なし | エージェント共通の毎分リクエスト上限 |
| `--agent-rpm <spec>` | なし | エージェント別RPM上書き（例：`gemini-decision=1200,openai-decision=500,jev=60`） |

#### データセット・参照方策・Hybridスイープ

| コマンド | オプション |
| --- | --- |
| `dataset:generate` | `--out <path>`（必須）, `--seed <n>`（`42`）, `--games <n>`（`20`）, `--rule <tenhou\|majsoul>`（`tenhou`）, `--mode <4p-red-single\|4p-red-east\|4p-red-half>`（`4p-red-east`）, `--min-legal-actions <n>`（`2`）, `--max-samples <n>`, `--mortal-config <path>` |
| `dataset:import` | `--input <path>`（必須）, `--platform <tenhou\|majsoul>`（必須）, `--out <path>`（必須）, `--game-id <id>` |
| `dataset:validate` | `--dataset <path>`（必須） |
| `dataset:stats` | `--dataset <path>`（必須）, `--out <path>` |
| `dataset:split` | `--dataset <path>`, `--calibration-out <path>`, `--evaluation-out <path>`, `--manifest <path>`（いずれも必須）, `--ratio <n>`（`0.7`）, `--seed <n>`（`42`） |
| `reference:mortal` | `--dataset <path>`, `--out <path>`, `--config <path>`（いずれも必須） |
| `hybrid:sweep` | `--dataset <path>`, `--out <dir>`（必須）, `--thresholds <list>`（`0.20,0.25,0.30,0.35,0.40,0.50`）, `--hybrid-primary <id>`（`jev`）, `--cache-in <path>`, `--gpt-input-cost-per-1k <n>`, `--gpt-output-cost-per-1k <n>` |

#### 対局・ライブ監視・リプレイ・動画・Web UI・公開

| コマンド | オプション |
| --- | --- |
| `tournament` | `--seats <list>`（必須）, `--out <dir>`（必須）, `--games <n>`（`1`）または `--paired-runs <n>`（排他）, `--mode <mode>`（`4p-red-half`）, `--rule <tenhou\|majsoul>`（`tenhou`）, `--seed <n>`（`42`）, `--seat-policy <rotate\|fixed>`（`rotate`）, `--timeout-ms <n>`（`60000`）, `--rpm <n>`, `--agent-rpm <spec>`, `--models <path>`, `--pricing <path>`, `--hybrid-primary <id>`, `--hybrid-fallback <id>`, `--hybrid-threshold <n>`, `--mortal-config <path>` |
| `tournament:watch` | `tournament` の全オプションに加え `--host <host>`（`127.0.0.1`）, `--port <n>`（`3000`、`0` は自動割当）, `--exit-on-complete <true\|false>`（`false`） |
| `replay:serve` | `--input <dir>`（必須）, `--host <host>`（`127.0.0.1`）, `--port <n>`（`3000`、`0` は自動割当） |
| `video:export` | `--input <dir>`, `--game-id <id>`, `--out <path>`（必須）, `--from <n>`, `--to <n>`, `--format <mp4\|webm>`（`mp4`）, `--fps <n>`（`30`）, `--speed <n>`（`1`）, `--locale <en\|ja>`（`en`）, `--debug <true\|false>`（`false`） |
| `web` | `--host <host>`（`127.0.0.1`）, `--port <n>`（`3001`）, `--runs-dir <path>`（`results/runs`） |
| `benchmark:publish` | `--run-id <id>`（必須）, `--category <name>`, `--slug <name>`, `--runs-dir <path>`（`results/runs`）, `--project-root <path>` |

## テスト・CI・対象範囲

ローカルでのオフライン検証コマンド：

```bash
pnpm check          # TypeScript 型チェック + Vitest 単体・統合テスト
pnpm test:python    # Python importer / validator / generator テストスイート
pnpm bench:sample   # オフラインのサンプル判断ベンチマーク
pnpm test:layout    # 任意：Playwright Chromium によるレスポンシブ卓座標検証
```

GitHub Actions（`.github/workflows/ci.yml`）では `main` への push および Pull Request ごとに2つのジョブを実行します。

- **`check`**：`pnpm check`、`pnpm test:python`、`pnpm bench:sample`、`dataset:generate` + `dataset:validate`、Tenhou / 雀魂フィクスチャの取り込み検証、fake-Mortal 参照検証、ペア `tournament` + `tournament:watch` スモークテスト、対局ログの再取り込み検証。
- **`video-smoke`**：FFmpeg と Playwright Chromium を導入し、`pnpm test:layout`、1ゲーム対局、英語（`en`）と日本語（`ja`）両方の `video:export` MP4 およびサイドカーJSONメタデータを検証。

### v1の対象外

- Tenhou XML や雀魂 protobuf の取得・直接変換
- 三人麻雀、分散実行、モデル学習、オンライン対局
- Mortal の重みファイル・AGPLコード・資格情報の同梱および自動ダウンロード

### 関連ドキュメント・リファレンス

- [Hybrid 校正記録](docs/hybrid-calibration.md)
- [Issue 12 リプレイ＆牌レイアウト指示対象表](docs/issue-12-referent-table.md)
- [公開ベンチマーク管理方針](benchmarks/README.md)
- [ローカル結果ディレクトリ方針](results/README.md)
- [TypeSafe AI JavaScript SDK](https://github.com/typesafe-ai/typesafe-sdk-js)
- [OpenAI Responses API](https://developers.openai.com/api/docs/guides/migrate-to-responses)
- [RiichiEnv](https://github.com/smly/RiichiEnv)

## ライセンス

MIT
