# TestBench Pi profile-switch pilot — 2026-12-03

## Authorization and scope

The operator explicitly authorized live-test implementation, including Pi configuration, TestBench services, model residency, and inference checks. This pilot covers Desktop → TestBench only. It did not persistently edit `/home/blueaz/.pi/agent/models.json` or `settings.json`, change SSH tunnels, or alter hosted-model choices.

## Baseline and cleanup

- TestBench hostname: `TestBench`; live `nvidia-smi` showed two RTX 3090 24-GiB cards. Machine documentation claiming a single RTX 2080 is stale and needs reconciliation.
- At baseline, Ollama services on ports 11434, 18672, and 18673 were reachable, with no models resident. The llama.cpp router user service was inactive; its pre-existing unit uses `--models-preset .../nemotron-bolt-dual-contexts.ini`, `--models-max 2`, and `--models-autoload`.
- GPU memory was approximately 145 MiB / 22 MiB before tests.
- Installed `machines/testbench/pi-model-router/activate.py` as `~/.local/bin/pi-testbench-activate` on TestBench. It supports six exact routes plus `clear`/`status`; profile transitions unload known Ollama models, stop the old llama.cpp router, require both cards to be below a 512-MiB idle threshold, and fail closed on unknown GPU processes or endpoint/model mismatches.
- Added a Desktop Pi virtual-model extension and a non-persistent launcher. `settings.json` and `models.json` remain unchanged.

## Request-level checks

All short prompts were harmless (`Reply with exactly the word READY.`), used `--thinking off`, and returned `READY` through Pi. This is route dispatch evidence, not quality or long-context evidence.

Pi virtual route IDs and results:

| Virtual route | Physical route/profile | Result |
|---|---|---|
| `testbench-route/qwen3.6-35b-gpu0-64k` | GPU0 pinned Ollama, Q4_K_M, 64K | Pi returned `READY` |
| `testbench-route/qwen3.6-35b-gpu1-64k` | GPU1 pinned Ollama, Q4_K_M, 64K | Pi returned `READY` |
| `testbench-route/qwen3.6-35b-dual-512k` | llama.cpp preset `qwen3.6-35b-dual-512k` | Pi returned `READY` |
| `testbench-route/qwen3.8-27b-gpu0-64k` | GPU0 pinned Ollama, Q4_K_M, 64K | Pi returned `READY` |
| `testbench-route/qwen3.8-27b-gpu1-64k` | GPU1 pinned Ollama, Q4_K_M, 64K | Pi returned `READY` |

The automatic profile-transition sequence was tested across separate Pi CLI invocations: 35B GPU0 → dual 35B → 35B GPU1. Before the dual request, the manager unloaded the resident GPU0 profile; the dual route loaded in the router and used both cards. Before the GPU1 request, the manager stopped the dual router and cleared its residency; afterward GPU0 was at ~151 MiB and GPU1 held only the 35B GPU1 Ollama process (~23,362 MiB). Qwen3.8 GPU0 and GPU1 were also tested sequentially through the extension.

The TestBench router status for the 35B dual preset showed `--ctx-size 524288`, but `GET /v1/models` reported `context_length: 262144`. A short prompt does not verify use of 512K context. Advertised/effective 512K remains unverified.

## Current pilot interface

Run on Desktop:

```bash
~/.dotfiles/machines/desktop/pi-model-router/try-testbench-picker.sh
```

The one-off Pi process uses `--no-session`, loads only the explicit extension, and scopes `/model` to five hosted choices plus six local routes. It has not been visually accepted in an interactive TUI yet. Use scoped mode for the pilot; all mode still exposes physical catalog entries that bypass the virtual-route catalog.

The manager serializes activation/cleanup commands, but does not hold a GPU lease across an entire inference. Treat this as a single-session pilot: do not make a second TestBench request or change local profiles while a request is in flight. The extension prepares resources on route selection and rechecks before dispatch; the profile itself loads on the actual Pi request.

## Remaining blockers

- Qwen3.8 27B dual-GPU 512K now loads with q8_0 K/V cache, but no inference or long-context request has validated 512K use. The model metadata still reports a 262144 training context.
- Full 512K-context acceptance for Qwen3.6 35B is not established because server model metadata conflicts with the configured preset.
- Interactive `/model` selection/rendering, concurrent-request locking, rollback on activation failure, and multi-machine rollout remain unverified.
- The live TestBench hardware/service docs need updating to match the observed two-RTX-3090 state and current service topology.

## State after first pilot

Ran the manager's `clear` action after initial testing. Final observation at that point: router inactive, all three Ollama `/api/ps` inventories empty, GPU memory approximately 151 MiB / 22 MiB. No model remained resident.

## Follow-up: stale llama.cpp worker after tool continuation

During the operator's interactive trial, the selected dual-35B route answered initially and two local shell tool calls completed. The following Pi continuation returned `500 proxy error: Could not establish connection`.

Read-only diagnostics isolated the failing layer:

- Desktop SSH forwards remained active; local ports 11442, 11443, and 11444 returned HTTP 200.
- TestBench llama.cpp router on 18091 remained active and its `/models` response still said `qwen3.6-35b-dual-512k` was `loaded`.
- Router journal logged `proxying request to model qwen3.6-35b-dual-512k on port 35151`, then `http client error: Could not establish connection`.
- The worker process remained in the process table, but port 35151 had no listener and its `/health` check could not connect. This is stale worker/proxy state inside llama.cpp router, not a Desktop SSH tunnel failure or evidence of model-quality failure.
- The manager originally trusted router `/models` status. Updated and deployed it to check the child worker's `/health` before reusing a loaded route. A stale worker causes the managed transition to stop/restart the router and clear model residency. The route was re-prepared without inference; final state: router active, no model loaded, GPUs approximately 148 MiB / 25 MiB. The next Pi request will cold-load the profile.

Interactive tool-cycle acceptance is still pending; do not describe the dual route as reliable across tool continuations until it is retested.

## Follow-up: Qwen3.8 27B dual-512K KV-cache load test

The operator requested a real load-state test after the f16 K/V preset returned a misleading HTTP success. The manager unloaded the resident 35B dual-512K worker, stopped/restarted the router, confirmed both GPUs idle (about 148/25 MiB), and activated the Qwen3.8 dual profile. The route was advertised as `unloaded` before attempting a load.

- With the original f16 K/V preset, `POST /models/load` returned `{"success":true}` but that only queued the load. Status changed `unloaded → loading → failed`; the worker exited with code 1. The journal records a 16-GiB CUDA1 KV-buffer allocation failure after weights had loaded. This was a capacity failure, not a router advertisement timeout.
- Updated only the Qwen3.8 dual-512K preset entry to `cache-type-k = q8_0` and `cache-type-v = q8_0`. The complete active preset is now stored in the repository source tree at `machines/testbench/pi-model-router/nemotron-bolt-dual-contexts.ini`; it was deployed to TestBench and its checksum matched the source copy.
- After router restart, the route again advertised as unloaded. A new load request returned success, then `/models` transitioned `unloaded → loading → loaded` in about 8 seconds. The worker `/health` returned `{"status":"ok"}`; `/props` reported `n_ctx=524288`. GPU memory was about 20,243/19,528 MiB.
- `/models` still reports metadata `context_length: 262144`, reflecting the model training metadata. The configured/runtime 512K window is not equivalent to a validated 512K inference. No inference was sent. The Qwen3.8 dual model was left loaded; the previous 35B dual model remained unloaded.

The route is loadable with q8_0 K/V and the worker is healthy, but request success, tool continuation, and full 512K context behavior remain unverified.
