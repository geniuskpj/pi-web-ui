# NVIDIA live provider bench

Updated 2026-12-21 (AAII metrics re-fetched from artificialanalysis.ai model pages on 2026-12-21; prior check 2026-12-06).

Source of truth for "what is currently available": NVIDIA provider API, not the stale `models.json` list.

- Provider endpoint checked: `GET https://integrate.api.nvidia.com/v1/models`
- Result: HTTP 200, **32 live model IDs** (was 33 on 2026-11-21)
- Cross-reference: Artificial Analysis model pages, fetched 2026-12-21.

Changes since the 2026-11-21 check: **removed** `google/gemma-4-31b-it`, `meta/muse-glimmer-30b`, `nvidia/nemotron-3-embed-1b`; **added** `perplexity-ai/pplx-decider-v1.3` (decision model, not chat) and `thinkingmachines/inkling-2-small`.

Important caveat: Artificial Analysis model metrics are model-level and often first-party API or median-across-providers. They are **not** necessarily measurements of NVIDIA `integrate.api.nvidia.com`. NVIDIA `/models` only proves availability, not speed/price on that endpoint.

## Live NVIDIA catalog checked

32 IDs returned by `/models`:

- `bigcode/starcoder2-15b`
- `fastino/gliner2-pii`
- `google/gemma-3-12b-it`
- `google/gemma-3-4b-it`
- `minimaxai/minimax-m3.1-flash`
- `mistralai/mistral-large-4-1t-a52b`
- `moonshotai/kimi-k3.1-pro`
- `nvidia/ai-synthetic-video-detector`
- `nvidia/cosmos-reason2-8b`
- `nvidia/embed-qa-4`
- `nvidia/ising-calibration-1.5-31b`
- `nvidia/llama-3.1-nemoguard-8b-topic-control`
- `nvidia/llama-3.1-nemotron-safety-guard-8b-v3`
- `nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1`
- `nvidia/llama-3.2-nv-embedqa-1b-v1`
- `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`
- `nvidia/nemotron-3-ultra-550b-a55b`
- `nvidia/nemotron-3.5-bolt-e4b`
- `nvidia/nemotron-3.5-content-safety`
- `nvidia/nemotron-3.5-embed-1b`
- `nvidia/nemotron-3.5-embed-8b`
- `nvidia/nemotron-3.5-lightning-30b-a3b`
- `nvidia/nemotron-3.5-super-vl-120b-a12b`
- `nvidia/nv-embedqa-mistral-7b-v2`
- `nvidia/nvclip`
- `nvidia/riva-translate-4b-instruct-v2`
- `perplexity-ai/pplx-decider-v1.3`
- `poolside/laguna-xs-2.1`
- `snowflake/arctic-embed-l`
- `stepfun-ai/step-5-preview`
- `thinkingmachines/inkling-2-small`
- `z-ai/glm-5.3-flash`

## General chat/code models with Artificial Analysis metrics

AA metrics fetched 2026-12-21. `N/A` = the model page does not report the metric on AAII's Intelligence Index v5.1. FrontierCode = FrontierCode-AA 2.0 score (see next section).

| NVIDIA live ID | AA Intelligence Index | Input / Output $/1M | Output speed | Time per task | First answer token | FrontierCode-AA | AA source |
|---|---:|---:|---:|---:|---:|---:|---|
| `moonshotai/kimi-k3.1-pro` | **43** | $2.00 / $10.00 | 37 tok/s | 36.8 min | 145.16s | 25.5% | https://artificialanalysis.ai/models/kimi-k3-1-pro |
| `thinkingmachines/inkling-2-small` | **28** | $0.30 / $1.00 | 146 tok/s | 22.7 min | 33.82s | 25.4% | https://artificialanalysis.ai/models/inkling-2-small |
| `minimaxai/minimax-m3.1-flash` | N/A | $0.15 / $0.60 | 153 tok/s | N/A | 48.96s | not listed | https://artificialanalysis.ai/models/minimax-m3-1-flash |
| `stepfun-ai/step-5-preview` | N/A | $1.00 / $2.70 | 152 tok/s | N/A | 18.76s | not listed | https://artificialanalysis.ai/models/step-5-preview |
| `z-ai/glm-5.3-flash` | **26** | $0.15 / $0.50 | 64 tok/s | 34.8 min | 86.94s | not listed | https://artificialanalysis.ai/models/glm-5-3-flash |
| `mistralai/mistral-large-4-1t-a52b` | **24** | $0.70 / $2.10 | 115 tok/s | 14.6 min | 33.02s | not listed | https://artificialanalysis.ai/models/mistral-large-4 |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 13 | $0.15 / $0.50 | **386 tok/s** | **4.8 min** | **7.81s** | 6.1% | https://artificialanalysis.ai/models/nemotron-3-5-super-vl |
| `nvidia/nemotron-3-ultra-550b-a55b` | N/A | $0.55 / $2.30 | 150 tok/s | N/A | 9.60s | not listed | https://artificialanalysis.ai/models/nemotron-3-ultra-550b-a55b |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | N/A | **$0.06 / $0.20** | 315 tok/s | N/A | 10.20s | not listed | https://artificialanalysis.ai/models/nemotron-3-5-lightning |

Metric changes vs the 2026-12-06 fetch: Kimi K3.1 Pro II 46 → **43** (time/task 39.1 → 36.8 min); Inkling 2 Small II 31 → **28**; GLM-5.3-Flash II 28 → **26** (time/task 39.6 → 34.8 min); Mistral Large 4 II 26 → **24** (time/task 21.7 → 14.6 min); Nemotron 3.5 Super VL output speed 303 → **386 tok/s**; Nemotron 3 Ultra output speed 226 → 150 tok/s. MiniMax-M3.1-Flash, Step-5-Preview, Nemotron 3 Ultra and 3.5 Lightning now report **N/A** on the Intelligence Index.

Deprecated since the 2026-11-21 check and therefore **removed from this table**: `google/gemma-4-31b-it` (was II 4), `meta/muse-glimmer-30b` (was II 6) — both absent from live `/models`.

## FrontierCode-AA 2.0 benchmark (frontier code)

FrontierCode-AA 2.0 is one of the 9 evaluations in AAII's Intelligence Index v5.1. Leaderboard fetched 2026-12-21 from https://artificialanalysis.ai/evaluations/frontiercode-2-0 — 29 models scored. This is the "frontier code" view: which frontier models are available on that benchmark and how they score.

| # | Model | FrontierCode-AA 2.0 | Intelligence Index |
|---:|---|---:|---:|
| 1 | Claude Fable 5.2 (Max) | **48.8%** | 61.6 |
| 2 | GPT-6.3 Astra (Max) | 48.4% | 61.5 |
| 3 | Claude Opus 5.5 (Max) | 46.9% | 55.1 |
| 4 | Gemini 4 Neon (Xhigh) | 44.4% | 59.1 |
| 5 | GPT-6.2 Sol (Max) | 44.4% | 53.8 |
| 6 | GPT-6.1 Terra (Max) | 42.1% | 47.0 |
| 7 | Claude Sonnet 5.5 (Max) | 41.9% | 52.0 |
| 8 | Gemini 4 Carbon (High) | 40.6% | 55.1 |
| 9 | Gemini Helium (Xhigh) | 40.2% | 54.8 |
| 10 | Muse Wonder Full (Max) | 37.8% | 46.5 |
| 11 | Claude Haiku 5.5 (Max) | 34.9% | 34.1 |
| 12 | MiniMax-M4 (Max) | 32.9% | 42.7 |
| 13 | Tencent Hy4 | 31.2% | 32.2 |
| 14 | Muse Ember 1.1 (Max) | 29.7% | 37.1 |
| 15 | Grok 4.7 (Xhigh) | 28.9% | 34.0 |
| 16 | Amazon Ergo | 28.8% | 34.8 |
| 17 | DeepSeek V4.1 Flash 1214 (Max) | 28.4% | 37.7 |
| 18 | GLM-5.4 (Max) | 28.2% | 37.2 |
| 19 | Muse Wonder (Max) | 27.9% | 39.9 |
| 20 | Qwen4 Max | 26.5% | 39.2 |
| 21 | Muse Glimmer 1.5 (Xhigh) | 26.2% | 31.0 |
| 22 | Kimi K3.1 Pro | 25.5% | 43.1 |
| 23 | Inkling 2 Small | 25.4% | 27.8 |
| 24 | GPT-6 Luna (Max) | 25.2% | 24.4 |
| 25 | Mistral 5 Flash (Max) | 24.9% | 36.7 |
| 26 | Solar Mini 4.5 | 16.8% | 22.7 |
| 27 | Qwen4 35B A3B (Xhigh) | 16.1% | 23.9 |
| 28 | Nemotron 3.5 Super VL | 6.1% | 12.5 |
| 29 | Beam 1.0 (Reflection) | 5.1% | 15.4 |

Available among the NVIDIA-live chat models: `moonshotai/kimi-k3.1-pro` (25.5%) and `thinkingmachines/inkling-2-small` (25.4%) — mid-pack, far below the frontier coding leaders (48–49%). `nvidia/nemotron-3.5-super-vl-120b-a12b` is scored at 6.1%. The other NVIDIA-live chat models are not listed on the benchmark.

## Live but specialized / no AA general-chat benchmark

`bigcode/starcoder2-15b`, `fastino/gliner2-pii`, `google/gemma-3-12b-it`, `google/gemma-3-4b-it`, `nvidia/ai-synthetic-video-detector`, `nvidia/cosmos-reason2-8b`, `nvidia/embed-qa-4`, `nvidia/ising-calibration-1.5-31b`, safety/guard models, embedding models, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `nvidia/nemotron-3.5-bolt-e4b`, `nvidia/nemotron-3.5-content-safety`, `nvidia/nv-embedqa-mistral-7b-v2`, `nvidia/nvclip`, `nvidia/riva-translate-4b-instruct-v2`, `poolside/laguna-xs-2.1`, `snowflake/arctic-embed-l`.

Newly live but not a chat model: `perplexity-ai/pplx-decider-v1.3` — a **decision/classifier model**
(returns probabilities for typed answers, not generated text). AA Decision Index 70 (#6/27), $0.02 per
1M input tokens with free output, ~289 ms/task — https://artificialanalysis.ai/decision-models/pplx-decider-v1-3.
Not usable as a general coding-chat model on this endpoint.

## Stale entries still in old `.pi/models.json` but absent from live `/models` (2026-12-06 check)

- `google/gemma-4-31b-it` *(deprecated since 2026-11-21)*
- `meta/muse-glimmer-30b` *(deprecated since 2026-11-21)*
- `qwen/qwen3.5-397b-a17b`
- `z-ai/glm-5.2`
- `z-ai/glm-5.1`
- `minimaxai/minimax-m3`
- `thinkingmachines/inkling` *(replaced by live `thinkingmachines/inkling-2-small`)*
- `deepseek-ai/deepseek-v4-pro`
- `deepseek-ai/deepseek-v4-flash-0731`
- `deepseek-ai/deepseek-v4-pro-0813`
- `google/diffusiongemma-26b-a4b-it`
- `nvidia/nemotron-3-nano-30b-a3b`
- `moonshotai/kimi-k3` *(replaced by live `moonshotai/kimi-k3.1-pro`)*
- `z-ai/glm-5.3` *(superseded by live `z-ai/glm-5.3-flash`)*

Still in `models.json` AND live (keep): `nvidia/nemotron-3-ultra-550b-a55b`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `nvidia/riva-translate-4b-instruct-v2`.

## Takeaways

- Highest intelligence among live NVIDIA-hosted general models: **Kimi K3.1 Pro** (II 43, FrontierCode 25.5%), but slow (36.8 min/task) and expensive ($2/$10).
- Best new open-weight option: **Inkling 2 Small** (II 28, FrontierCode 25.4%) — above GLM-5.3-Flash (26) on intelligence at $0.30/$1.00; 22.7 min/task is slow.
- Best intelligence-per-cost candidates: **GLM-5.3-Flash** (II 26, $0.15/$0.50) and **MiniMax-M3.1-Flash** ($0.15/$0.60, II N/A).
- Fastest / cheapest NVIDIA-hosted options: **Nemotron 3.5 Lightning** ($0.06/$0.20, 315 tok/s) and **Nemotron 3.5 Super VL** (386 tok/s, 4.8 min/task).
- **FrontierCode-AA 2.0 gap**: the frontier coding leaders are closed frontier models (Fable 5.2 48.8%, GPT-6.3 Astra 48.4%, Opus 5.5 46.9%); the best NVIDIA-live models sit at ~25% — roughly half the frontier coding capability.
