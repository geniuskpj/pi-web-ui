# NVIDIA live provider bench — 2026-12-06

Source of truth for "what is currently available": NVIDIA provider API, not the stale `models.json` list.

- Provider endpoint checked: `GET https://integrate.api.nvidia.com/v1/models`
- Result: HTTP 200, **32 live model IDs** (was 33 on 2026-11-21)
- Cross-reference: Artificial Analysis model pages / leaderboard, fetched 2026-12-06.

Changes since the 2026-11-21 check: **removed** `google/gemma-4-31b-it`, `meta/muse-glimmer-30b`,
`nvidia/nemotron-3-embed-1b`; **added** `perplexity-ai/pplx-decider-v1.3` (decision model, not chat) and
`thinkingmachines/inkling-2-small`.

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

| NVIDIA live ID | AA Intelligence Index | Input / Output $/1M | Output speed | Time per task | First answer token | AA source |
|---|---:|---:|---:|---:|---:|---|
| `moonshotai/kimi-k3.1-pro` | **46** | $2.00 / $10.00 | 31 tok/s | 39.1 min | 154.39s | https://artificialanalysis.ai/models/kimi-k3-1-pro |
| `thinkingmachines/inkling-2-small` | **31** | $0.30 / $1.00 | 114 tok/s | 21.9 min | 36.42s | https://artificialanalysis.ai/models/inkling-2-small |
| `minimaxai/minimax-m3.1-flash` | **29** | $0.15 / $0.60 | 124 tok/s | 18.5 min | 53.58s | https://artificialanalysis.ai/models/minimax-m3-1-flash |
| `stepfun-ai/step-5-preview` | **29** | $1.00 / $2.70 | 128 tok/s | 14.7 min | 33.88s | https://artificialanalysis.ai/models/step-5-preview |
| `z-ai/glm-5.3-flash` | **28** | $0.15 / $0.50 | 56 tok/s | 39.6 min | 89.84s | https://artificialanalysis.ai/models/glm-5-3-flash |
| `mistralai/mistral-large-4-1t-a52b` | **26** | $0.70 / $2.10 | 63 tok/s | 21.7 min | 74.54s | https://artificialanalysis.ai/models/mistral-large-4 |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 14 | $0.15 / $0.50 | **303 tok/s** | 4.5 min | 12.84s | https://artificialanalysis.ai/models/nemotron-3-5-super-vl |
| `nvidia/nemotron-3-ultra-550b-a55b` | 12 | $0.55 / $2.30 | 226 tok/s | **3.8 min** | **8.43s** | https://artificialanalysis.ai/models/nemotron-3-ultra-550b-a55b |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 6 | **$0.06 / $0.20** | 269 tok/s | **4.0 min** | 18.23s | https://artificialanalysis.ai/models/nemotron-3-5-lightning |

Deprecated since the 2026-11-21 check and therefore **removed from this table**:
`google/gemma-4-31b-it` (was II 4), `meta/muse-glimmer-30b` (was II 6) — both absent from live `/models`.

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

Still in `models.json` AND live (keep): `nvidia/nemotron-3-ultra-550b-a55b`,
`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `nvidia/riva-translate-4b-instruct-v2`.

## Takeaways

- Highest intelligence among live NVIDIA-hosted general models: **Kimi K3.1 Pro** (II 46), but slow and expensive.
- Best new open-weight option: **Inkling 2 Small** (II 31) — above GLM-5.3-Flash/MiniMax-M3.1-Flash (29) on intelligence, at $0.30/$1.00, but ~22 min/task is slow.
- Best intelligence-per-cost candidates: **GLM-5.3-Flash**, **MiniMax-M3.1-Flash**.
- Fastest / cheapest NVIDIA-hosted options: **Nemotron 3.5 Lightning** and **Nemotron 3.5 Super VL**.
- Lowest latency/time-per-task but lower intelligence: **Nemotron 3 Ultra 550B A55B**.
