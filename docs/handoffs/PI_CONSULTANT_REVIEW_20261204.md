# Outside consultant review — evidence before implementation

Date: 2026-12-04. Read-only source review; no remote commands, inference, deployment, service changes, or ledger mutations. This is analysis, not independently verified evidence.

## Decision

Do not implement either proposal as written. Keep explicit model selection and the single authoritative Operator seat. Investigate serving behavior before migrating backends. The original pi-ledger-snapshot.txt was incomplete and should not be treated as a comprehensive implementation audit: it omitted requested full source contents and left important specs unread.

## 1. Remote handoffs: proposed distributed ingestion contradicts the contract

`docs/specs/MACHINE_PROVENANCE_SPEC.md` explicitly defines one authoritative .operator seat on Desktop. Other machines are background producers; no second ledger for the same work, no sync/merge. Sequential record IDs make naive merging unsafe. Machine metadata is provenance, not authority; UID isolation is meaningful within a machine, not across hosts.

The spec also records historical unique Z13 ledger work and conflicting histories. That is a preservation/migration issue, not permission to delete or overwrite the remote ledger. Historical inventory is not a current remote audit.

The consultant's proposal to ingest a bundle into each target machine's ledger as a 'verified remote handoff' is therefore rejected. Neither SSH nor intercom delivery verifies a claim. Checksums establish byte consistency, not truth or verifier independence.

`operator:handoff_add_cmd` creates a new seat-side handoff ID, stamps the executing identity, copies six narrative fields, links the task and may update its next_action. The what_verified field is narrative, not a verification verdict. Feeding a remote handoff file directly to this command does not preserve a full remote-origin envelope or establish trusted verification. Calling these records immutable solely because they are YAML files is also unjustified.

Compatible future direction (design only): export a read-only brief from the seat to a background worker; return a bounded artifact with origin, source task/record reference, source revision, hashes, explicit uncertainties and evidence availability. Stage it outside authoritative records, review/confirm ingestion at the seat, and independently verify claims there. Never execute incoming verification commands on receipt. Define replay detection, size/schema limits, path traversal protection, task mapping and attribution before adding an importer. Existing export-brief and handoff-add surfaces should be evaluated before creating another transport API. Follow current restrictions on who may commit work products; historical spec language about git is not blanket agent commit authorization.

## 2. Ollama diagnosis: distinguish observed unload from explanation

`~/.dotfiles/machines/testbench/ollama-pinned/STATE.md` asserts that --keep 4 causes four-second idle unloading. This causal explanation is suspect: in standard llama.cpp CLI semantics, --keep is the number of prompt tokens retained on context shifting, not an idle lifetime. The exact deployed Ollama runner binary/version has not been inspected here, so this review does not establish its actual option semantics or deny the reported unload observation.

Do not replace Ollama based on this explanation alone. First collect the exact runner version and --help, process/service arguments, logs, /api/ps observations over time, and request-level keep_alive behavior in an owner-approved isolated test. Check process exit versus merely unloaded model, wrapper/service restarts, and client behavior separately. No inference or resident-model interruption was performed for this review.

Standalone llama-server is an option, not a guaranteed residency fix. It still has lifecycle, crashes, memory pressure and configured timeout behavior. Reusing a port does not preserve the native Ollama API: current activation calls /api/ps, /api/tags and /api/generate. Replacing those servers without updating profile kinds/readiness/unload logic would break the controller even if /v1 inference works.

## 3. Actual picker and activation behavior

Read in full:
- ~/.dotfiles/machines/desktop/pi-model-router/testbench-model-router.ts
- ~/.dotfiles/machines/testbench/pi-model-router/activate.py

The extension registers six virtual models under testbench-route, mapping to physical providers testbench, testbench-gpu0, testbench-gpu1 and testbench-router. A virtual route awaits SSH preparation before returning the physical model. model_select also prepares a selected known route and clears resources when leaving one. This automates resource preparation in response to explicit selection; it is not quota-driven provider failover.

Activation validates a six-profile allowlist, serializes helper calls with flock, atomically replaces active.json, unloads known Ollama models, stops the router, checks GPU occupancy, then prepares the selected profile. Actual inference happens later through Pi. 'ready' is preparation, not proof of successful inference or warm residency.

Review findings needing tests before any hardening patch:
- The helper lock ends before inference. Two sessions can serialize preparation successfully and still evict each other's active workload afterward. No request-lifetime ownership lease is present in these files.
- clear_known_models unloads known endpoints before the final GPU/process checks. The process-name allowlist is not proof of ownership, and unknown-workload checks do not make destructive preparation transactionally safe.
- Router unload fallback finds a PID using substring port matching in ss output and sends SIGKILL. Exact listener/process/unit ownership should be established before relying on this fallback in a broader deployment.
- The model_select handler catches preparation errors and only notifies. Virtual routing retries preparation and throws on failure; direct physical-model requests do not receive that virtual-route gate. Do not call all picker paths uniformly fail-closed.
- All three Ollama endpoints must answer /api/ps even when choosing a router profile. An unavailable endpoint fails preparation, rather than being silently treated as empty.
- Preparation can clear existing workloads before discovering the selected Ollama tag is absent. Failure does not restore previous residency.

These are source-derived limitations, not reproduced incidents. The pilot's single-user scope matters. Any future change should keep explicit owner intent, bounded profile allowlists, provenance and resource isolation; tests should cover concurrent preparation/inference, missing endpoints, missing tags, failure cleanup and exact process ownership.

## 4. Corrections to broader claims

- Operator workflows and provider routing are separate, but 'immune to provider quirks' is too strong: telemetry completeness, provenance and failed execution still matter.
- Cross-provider switching cannot transfer provider-private cache state; nevertheless, not every model switch necessarily destroys all caching or requires a conversation reset. Actual backend/provider semantics determine costs.
- No evidence establishes that Luna pricing/reset generosity caused the user's choice of default.
- No evidence supports zero-latency remote context continuity. Transfers, context preparation and inference have latency and can fail.
- /op:* handoffs do not themselves switch Pi models.

## Recommended next gate

Prioritize correcting the serving diagnosis with a bounded, non-disruptive runtime inspection when authorized, then design isolated tests for controller safety. Do not deploy standalone replacements or distributed ledger ingestion. Preserve the existing pilot and historical ledger data until concrete evidence justifies a change.
