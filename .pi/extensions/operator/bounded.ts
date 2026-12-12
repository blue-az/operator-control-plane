import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Owner-approved bounds for the single experimental pilot only; these do not
// ratify general-use behavior while the PBC remains draft.
export const BOUNDED_MAX_TURNS = 8;
export const BOUNDED_TIMEOUT_MS = 1_200_000;
const MAX_CAPTURE_BYTES = 24 * 1024;
const MAX_RESPONSE_CHARS = 6_000;
const BOUNDED_REDACTION_MARKER = "[worker response withheld: known credential-like content detected]";
const RUN_ID_RE = /^run-[0-9a-f]{32}$/;
const KNOWN_SECRET_OUTPUT_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{24,}/i,
  /["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+\/-]{20,}/i,
];
const LOCAL_HELPER = fileURLToPath(new URL("../../../bounded_execution.py", import.meta.url));

function helperPath(ledgerRoot: string): string {
  const candidates = [LOCAL_HELPER, join(realpathSync(ledgerRoot), "bounded_execution.py")];
  const found = candidates.find((candidate) => existsSync(candidate) && lstatSync(candidate).isFile());
  if (!found) throw new Error("bounded_execution.py is missing from the Operator control-plane checkout");
  return realpathSync(found);
}

export interface BoundedManifestEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface BoundedRunInput {
  ledgerRoot: string;
  sourceRoot: string;
  paths: string[];
  manifest: BoundedManifestEntry[];
  taskId: string;
  task: string;
  carrierProvider: string;
  carrierModel: string;
  workerModel: string;
  adapterPath: string;
  codexHome: string;
  codexAuthSource: string;
  signal?: AbortSignal;
}

export interface BoundedRunResult {
  runId: string;
  status: "completed" | "incomplete" | "blocked" | "failed" | "timed_out" | "cancelled";
  recordPath: string;
  tracePath: string;
  workerOutput: string;
  outputTruncated: boolean;
  outputRedacted: boolean;
  successfulReads: string[];
  missingReads: string[];
  usage: Record<string, number> | null;
  error: string | null;
}

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  killed: boolean;
  truncated: boolean;
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number; signal?: AbortSignal },
): Promise<ProcessResult> {
  return new Promise((resolveResult) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let truncated = false;
    let killed = false;
    let settled = false;
    const maxBytes = options.maxBytes ?? MAX_CAPTURE_BYTES;
    let forceKill: NodeJS.Timeout | undefined;
    const killTree = (signal: NodeJS.Signals) => {
      if (child.pid && process.platform !== "win32") {
        try { process.kill(-child.pid, signal); } catch { /* already exited */ }
      } else if (!child.killed) child.kill(signal);
    };
    const stop = () => {
      if (killed) return;
      killed = true;
      killTree("SIGTERM");
      forceKill = setTimeout(() => killTree("SIGKILL"), 2_000);
      forceKill.unref?.();
    };
    const timer = setTimeout(stop, options.timeoutMs);
    const onAbort = () => stop();
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    const capture = (target: "stdout" | "stderr", chunk: Buffer) => {
      const room = maxBytes - outputBytes;
      if (chunk.length > room) {
        truncated = true;
        outputBytes = maxBytes;
        if (room > 0) {
          if (target === "stdout") stdout += chunk.subarray(0, room).toString("utf8");
          else stderr += chunk.subarray(0, room).toString("utf8");
        }
        stop();
        return;
      }
      outputBytes += chunk.length;
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => capture("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => capture("stderr", chunk));
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceKill);
      options.signal?.removeEventListener("abort", onAbort);
      resolveResult({ code, stdout, stderr, killed, truncated });
    };
    child.once("error", (err) => {
      stderr = stderr || err.message;
      finish(1);
    });
    child.once("close", (code, signal) => {
      finish(code ?? (signal ? 128 : 1));
    });
  });
}

function safePair(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || clean.length > 180 || /[\u0000-\u001f\u007f]/.test(clean)) {
    throw new Error(`${label} must be explicit and printable`);
  }
  return clean;
}

function safeLedgerRunDir(ledgerRoot: string, runId: string): string {
  const root = realpathSync(ledgerRoot);
  const operatorDir = join(root, ".operator");
  const runsDir = join(operatorDir, "runs");
  for (const directory of [operatorDir, runsDir]) {
    if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) {
      throw new Error("bounded run store must not traverse symlinks");
    }
  }
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const canonicalRuns = realpathSync(runsDir);
  if (dirname(canonicalRuns) !== realpathSync(operatorDir)) {
    throw new Error("bounded run store escaped .operator");
  }
  const path = join(canonicalRuns, runId);
  if (existsSync(path) || lstatIfExists(path)) throw new Error(`run id already exists: ${runId}`);
  mkdirSync(path, { mode: 0o700 });
  return path;
}

function lstatIfExists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

function saveRecord(path: string, record: Record<string, unknown>): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "w" });
  renameSync(temp, path);
}

function parseTrace(path: string) {
  const raw = readFileSync(path, "utf8");
  const events: Record<string, unknown>[] = [];
  let malformed = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== "object" || !Number.isSafeInteger(row.seq) || typeof row.event !== "string") {
        malformed = true;
        continue;
      }
      events.push(row);
    } catch {
      malformed = true;
    }
  }
  events.sort((a, b) => Number(a.seq) - Number(b.seq));
  if (events.some((row, index) => row.seq !== index + 1)) malformed = true;
  return { events, malformed };
}

function aggregateUsage(events: Record<string, unknown>[]): Record<string, number> | null {
  const usageEvents = events.filter((event) => event.event === "usage");
  if (usageEvents.length === 0) return null;
  const totals: Record<string, number> = {};
  for (const event of usageEvents) {
    for (const key of ["prompt_tokens", "completion_tokens", "cached_tokens", "cache_write_tokens"]) {
      const value = event[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) totals[key] = (totals[key] ?? 0) + value;
    }
  }
  return Object.keys(totals).length > 0 ? totals : null;
}

function writeRunRecord(path: string, record: Record<string, unknown>): void {
  saveRecord(join(path, "run.json"), record);
}

function removeTemp(path: string): void {
  try {
    const base = realpathSync(tmpdir());
    if (dirname(resolve(path)) !== base || !resolve(path).startsWith(`${base}/operator-bounded-run-`)) return;
    rmSync(path, { recursive: true, force: true });
  } catch { /* best-effort cleanup; delete/prune can remove deterministic leftovers */ }
}

function helperEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) };
}

export async function inspectBoundedManifest(ledgerRoot: string, sourceRoot: string, paths: string[]): Promise<BoundedManifestEntry[]> {
  const helper = helperPath(ledgerRoot);
  const result = await runProcess("python3", [helper, "validate", "--source-root", sourceRoot, "--paths-json", JSON.stringify(paths)], {
    cwd: dirname(helper), env: helperEnv(), timeoutMs: 15_000,
  });
  if (result.code !== 0 || result.killed || result.truncated) throw new Error(result.stderr.trim() || "manifest validation failed");
  const parsed = JSON.parse(result.stdout) as BoundedManifestEntry[];
  if (!Array.isArray(parsed)) throw new Error("manifest validator returned malformed data");
  return parsed;
}

export function selectedCodexAuthSource(): { directory: string; file: string } {
  const configured = process.env.CODEX_HOME?.trim();
  if (configured && !isAbsolute(configured)) throw new Error("CODEX_HOME must be an absolute path");
  const rawDirectory = configured ? resolve(configured) : join(homedir(), ".codex");
  const directory = realpathSync(rawDirectory);
  const file = join(directory, "auth.json");
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Codex CLI auth source must be a regular, non-symlink file");
  if ((info.mode & 0o077) !== 0) throw new Error("Codex CLI auth source permissions must be owner-only");
  return { directory, file };
}

export function boundedPreviewLines(input: {
  taskId: string;
  task: string;
  sourceRoot: string;
  manifest: BoundedManifestEntry[];
  carrierProvider: string;
  carrierModel: string;
  workerModel: string;
  adapterPath: string;
  authSource: string;
}): string[] {
  const total = input.manifest.reduce((sum, entry) => sum + entry.bytes, 0);
  return [
    `Operator task: ${input.taskId}`,
    `Task: ${input.task}`,
    "Task brief limit: 8192 UTF-8 bytes.",
    `Carrier: ${input.carrierProvider}/${input.carrierModel}`,
    `Oscar worker: openai-codex/${input.workerModel}`,
    `Oscar Pi extension: ${input.adapterPath}`,
    `Source root: ${input.sourceRoot} (only listed files are copied)`,
    `Worker auth: import only ${input.authSource} via Oscar's documented Codex CLI flow into fresh temporary OSCAR_HOME; never sent to the Pi carrier; removed after the run.`,
    `Selected manifest (${input.manifest.length}/12 files; ${total}/524288 bytes):`,
    ...input.manifest.map((entry) => `  ${entry.path} — ${entry.bytes} bytes`),
    "Tool grant: read_file only; Oscar workspace sandbox; no shell/write/network/browser/MCP tools; approvals denied. Provider inference still uses the selected external provider route.",
    `Limits: ≤12 files; ≤${128 * 1024} bytes/file; ≤${512 * 1024} bytes total; ${BOUNDED_MAX_TURNS} Oscar turns; ${BOUNDED_TIMEOUT_MS / 1000} seconds; one Pi process and at most one Oscar dispatch; no retry/fallback.`,
    "Owner-approved limits apply only to one experimental pilot; PBC remains draft and this is not authorization for ordinary use. Confirm this exact run and its data disclosure before dispatch.",
    "Redaction is representative known-pattern filtering only, not general DLP; arbitrary secrets may pass. Selected input file contents are intentionally disclosed to the Oscar worker provider.",
    "Trace cap: 256 metadata events / 64 KiB; response cap: 6,000 characters.",
    "Source-use gate: every selected file is required; completion needs a structured successful read_file result for each.",
    "Data flow: carrier receives task, selected filenames, and bounded Oscar response; worker provider receives task, selected filenames, and file contents returned by read_file. No other provider or fallback is used.",
    "Trace: metadata-only under .operator/runs/<id>; retained until owner deletion. Usage is provider-reported when present; cost otherwise unknown.",
    "Worker output is untrusted narration, separate from claims/evidence/verification. Confirm once to dispatch.",
  ];
}

export function redactKnownSecrets(text: string): { text: string; redacted: boolean } {
  if (text.includes(BOUNDED_REDACTION_MARKER)) return { text: BOUNDED_REDACTION_MARKER, redacted: true };
  return KNOWN_SECRET_OUTPUT_PATTERNS.some((pattern) => pattern.test(text))
    ? { text: BOUNDED_REDACTION_MARKER, redacted: true }
    : { text, redacted: false };
}

export async function runBoundedDispatch(input: BoundedRunInput): Promise<BoundedRunResult> {
  const workerModel = safePair(input.workerModel, "Oscar worker model");
  const carrierProvider = safePair(input.carrierProvider, "Pi carrier provider");
  const carrierModel = safePair(input.carrierModel, "Pi carrier model");
  const selectedAuth = selectedCodexAuthSource();
  if (selectedAuth.directory !== input.codexHome || selectedAuth.file !== input.codexAuthSource) {
    throw new Error("Codex auth source changed after preview; review the data-sharing preview again");
  }
  if (!input.task.trim() || Buffer.byteLength(input.task, "utf8") > 8 * 1024) throw new Error("task brief must contain 1–8192 UTF-8 bytes");
  if (input.paths.length === 0 || input.paths.length > 12 || input.paths.some((path, i) => input.manifest[i]?.path !== path) || input.manifest.length !== input.paths.length) {
    throw new Error("manifest paths do not exactly match the owner-entered file list");
  }
  const verifiedManifest = await inspectBoundedManifest(input.ledgerRoot, input.sourceRoot, input.paths);
  if (JSON.stringify(verifiedManifest) !== JSON.stringify(input.manifest)) {
    throw new Error("selected source changed after preview; review a new manifest before dispatch");
  }
  const adapterPath = input.adapterPath;
  if (!adapterPath || !isAbsolute(adapterPath) || !existsSync(adapterPath)) {
    throw new Error("OSCAR_PI_ADAPTER must name the installed Oscar contrib/pi-adapter/oscar.ts file");
  }
  const canonicalAdapter = realpathSync(adapterPath);
  const adapterDir = dirname(canonicalAdapter);
  for (const required of ["workspace.mjs", "trace.mjs"]) {
    if (!existsSync(join(adapterDir, required))) throw new Error(`Oscar adapter dependency missing: ${required}`);
  }
  if (input.signal?.aborted) {
    return { runId: "", status: "cancelled", recordPath: "", tracePath: "", workerOutput: "", outputTruncated: false, outputRedacted: false, successfulReads: [], missingReads: input.paths, usage: null, error: "cancelled before dispatch" };
  }
  // Resolve all host/setup dependencies before creating a retained run record.
  const helper = helperPath(input.ledgerRoot);
  const tempBase = realpathSync(tmpdir());
  const runId = `run-${randomUUID().replaceAll("-", "")}`;
  const recordPath = safeLedgerRunDir(input.ledgerRoot, runId);
  const tracePath = join(recordPath, "trace.jsonl");
  const workspace = join(tempBase, `operator-bounded-${runId}-workspace`);
  const oscarHome = join(tempBase, `operator-bounded-${runId}-oscar-home`);
  const responsePath = join(tempBase, `operator-bounded-${runId}-response`);
  const now = new Date().toISOString();
  const record: Record<string, unknown> = {
    schema: "operator-bounded-run/v1",
    run_id: runId,
    backend: "oscar-via-pi",
    status: "running",
    carrier: { provider: carrierProvider, model: carrierModel },
    worker: { provider: "openai-codex", model: workerModel },
    manifest: input.manifest,
    workspace_identity: createHash("sha256").update(randomUUID()).digest("hex").slice(0, 16),
    task_sha256: createHash("sha256").update(input.task).digest("hex"),
    tool_grant: ["read_file"],
    pi_dispatches: 0,
    oscar_dispatches: 0,
    max_turns: BOUNDED_MAX_TURNS,
    timeout_ms: BOUNDED_TIMEOUT_MS,
    retry_policy: "none",
    usage: { worker: null, carrier: null },
    cost: "unknown",
    source_checks: { required: input.paths, successful: [], missing: input.paths },
    started_at: now,
    terminal_at: null,
  };
  let recordWritten = false;
  let workerOutput = "";
  let outputTruncated = false;
  let outputRedacted = false;
  let status: BoundedRunResult["status"] = "failed";
  let error: string | null = null;
  let successfulReads: string[] = [];
  let missingReads = [...input.paths];
  let usage: Record<string, number> | null = null;
  let workspaceCreated = false;
  let homeCreated = false;
  const deadline = Date.now() + BOUNDED_TIMEOUT_MS;
  const remainingMs = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("bounded run exceeded its total time limit");
    return remaining;
  };
  try {
    writeFileSync(tracePath, "", { mode: 0o600, flag: "wx" });
    writeRunRecord(recordPath, record);
    recordWritten = true;
    mkdirSync(oscarHome, { mode: 0o700 });
    homeCreated = true;
    const imported = await runProcess(process.env.OSCAR_BIN ?? "oscar", [
      "--home", oscarHome, "auth", "login", "openai-codex", "--import-codex-cli",
    ], { cwd: input.ledgerRoot, env: { ...helperEnv(), CODEX_HOME: input.codexHome }, timeoutMs: Math.min(60_000, remainingMs()), signal: input.signal, maxBytes: 4_000 });
    if (imported.killed || imported.code !== 0) {
      status = input.signal?.aborted ? "cancelled" : "failed";
      error = imported.killed ? "temporary Oscar authentication import timed out or was cancelled" : "temporary Oscar authentication import failed";
      throw new Error(error);
    }
    const importedToken = join(oscarHome, "auth", "openai-codex.json");
    if (!existsSync(importedToken) || !lstatSync(importedToken).isFile()) {
      status = "failed";
      error = "temporary selected-provider sign-in was not created";
      throw new Error(error);
    }

    const staged = await runProcess("python3", [
      helper, "stage", "--source-root", input.sourceRoot,
      "--manifest-json", JSON.stringify(input.manifest), "--workspace", workspace,
    ], { cwd: dirname(helper), env: helperEnv(), timeoutMs: Math.min(20_000, remainingMs()), signal: input.signal });
    if (staged.code !== 0 || staged.killed || staged.truncated) throw new Error(staged.stderr.trim() || "workspace staging failed");
    workspaceCreated = existsSync(workspace);
    const workspaceInfo = JSON.parse(staged.stdout) as { workspace: string; identity: string };
    if (resolve(workspaceInfo.workspace) !== workspace) throw new Error("staged workspace identity mismatch");
    record.workspace_identity = workspaceInfo.identity;
    writeRunRecord(recordPath, record);

    const piHome = realpathSync(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
    const carrierEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? homedir(),
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      PI_CODING_AGENT_DIR: piHome,
      OSCAR_BIN: process.env.OSCAR_BIN ?? "oscar",
      OSCAR_BOUNDED_MODE: "1",
      OSCAR_EXPECTED_WORKSPACE: workspace,
      OSCAR_HOME: oscarHome,
      OSCAR_PROVIDER: "openai-codex",
      OSCAR_MODEL: workerModel,
      OSCAR_TIMEOUT_MS: String(remainingMs()),
      OSCAR_TRACE_PATH: tracePath,
      OSCAR_RESULT_PATH: responsePath,
      OSCAR_ALLOWED_PATHS: JSON.stringify(input.paths),
    };
    const prompt = [
      "Use the oscar tool exactly once for the bounded read-only task below. Do not claim to have read a file unless the tool result confirms it. Return a concise answer only; do not call other tools.",
      `Operator task ${input.taskId}: ${input.task}`,
      `Required files (read each with read_file): ${input.paths.join(", ")}`,
    ].join("\n\n");
    const piArgs = [
      "--agent-dir", piHome,
      "--provider", carrierProvider,
      "--model", carrierModel,
      "--print", "--mode", "text", "--no-session", "--no-extensions",
      "--extension", canonicalAdapter,
      "--no-builtin-tools", "--tools", "oscar", "--no-mcp", "--no-skills",
      "--no-prompt-templates", "--no-context-files", "--no-approve", "--thinking", "off",
      "--", prompt,
    ];
    record.pi_dispatches = 1;
    writeRunRecord(recordPath, record);
    const piResult = await runProcess(process.env.PI_BIN ?? "pi", piArgs, {
      cwd: workspace, env: carrierEnv, timeoutMs: remainingMs(), signal: input.signal,
    });
    if (existsSync(responsePath)) {
        const rawOutput = readFileSync(responsePath, "utf8").slice(0, MAX_RESPONSE_CHARS);
      const safeOutput = redactKnownSecrets(rawOutput);
      workerOutput = safeOutput.text;
      outputRedacted = safeOutput.redacted;
      outputTruncated = rawOutput.length >= MAX_RESPONSE_CHARS;
    }
    const trace = parseTrace(tracePath);
    record.oscar_dispatches = trace.events.filter((event) => event.event === "dispatch.start").length;
    const successSet = new Set(
      trace.events
        .filter((event) => event.event === "tool.result" && event.tool === "read_file" && event.outcome === "success" && typeof event.path === "string")
        .map((event) => event.path as string),
    );
    successfulReads = input.paths.filter((path) => successSet.has(path));
    missingReads = input.paths.filter((path) => !successSet.has(path));
    usage = aggregateUsage(trace.events);
    record.usage = { worker: usage, carrier: null };
    record.source_checks = { required: input.paths, successful: successfulReads, missing: missingReads };
    if (piResult.killed && !piResult.truncated && !input.signal?.aborted) status = "timed_out";
    else if (input.signal?.aborted) status = "cancelled";
    else if (piResult.truncated) {
      status = "incomplete";
      error = "carrier output exceeded its capture bound";
    }
    else if (piResult.code !== 0) {
      status = "failed";
      error = `Pi carrier exited ${piResult.code}`;
    } else if (trace.malformed || trace.events.some((event) => event.event === "protocol.error")) {
      status = "incomplete";
      error = "malformed or truncated structured worker trace";
    } else if (trace.events.some((event) => event.event === "approval.request" || (event.event === "tool.result" && (event.outcome === "error" || event.outcome === "refused")))) {
      status = "blocked";
    } else if (trace.events.filter((event) => event.event === "worker.done").length !== 1 || trace.events.at(-1)?.event !== "worker.done") {
      status = "incomplete";
      error = "missing, duplicate, or non-terminal structured Oscar completion event";
    } else if (trace.events.at(-1)?.outcome !== "success") {
      status = "failed";
      error = "Oscar worker returned a structured execution error";
    } else if (missingReads.length > 0) {
      status = "incomplete";
    } else {
      status = "completed";
    }
  } catch (err) {
    if (!error) error = err instanceof Error ? err.message : String(err);
    if (input.signal?.aborted) status = "cancelled";
    else if (Date.now() >= deadline) status = "timed_out";
  } finally {
    if (workspaceCreated) removeTemp(workspace);
    if (homeCreated) removeTemp(oscarHome);
    removeTemp(responsePath);
    record.status = status;
    record.usage = { worker: usage, carrier: null };
    record.cost = "unknown";
    record.source_checks = { required: input.paths, successful: successfulReads, missing: missingReads };
    record.terminal_at = new Date().toISOString();
    if (error) record.error_code = status === "failed" ? "execution_error" : status;
    if (recordWritten) {
      writeRunRecord(recordPath, record);
    } else {
      // No dispatch can have started before the initial record is durable.
      rmSync(recordPath, { recursive: true, force: true });
    }
  }
  return { runId, status, recordPath, tracePath, workerOutput, outputTruncated, outputRedacted, successfulReads, missingReads, usage, error };
}

export function listBoundedRuns(ledgerRoot: string): string[] {
  const operatorDir = join(realpathSync(ledgerRoot), ".operator");
  const runs = join(operatorDir, "runs");
  if (existsSync(operatorDir) && lstatSync(operatorDir).isSymbolicLink()) {
    throw new Error("bounded run store must not traverse symlinks");
  }
  if (!existsSync(runs)) return [];
  if (lstatSync(runs).isSymbolicLink()) throw new Error("bounded run store must not be a symlink");
  return (awaitlessReadDir(runs)).filter((name) => RUN_ID_RE.test(name)).sort().reverse();
}

function awaitlessReadDir(path: string): string[] {
  return readdirSync(path);
}

export async function exportBoundedRun(ledgerRoot: string, runId: string, destination: string): Promise<void> {
  if (!RUN_ID_RE.test(runId)) throw new Error("invalid bounded run id");
  if (!isAbsolute(destination)) throw new Error("export destination must be an absolute path");
  const helper = helperPath(ledgerRoot);
  const result = await runProcess("python3", [helper, "export", "--ledger-root", ledgerRoot, "--run-id", runId, "--destination", destination], {
    cwd: dirname(helper), env: helperEnv(), timeoutMs: 15_000,
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "run export failed");
}

export async function deleteBoundedRun(ledgerRoot: string, runId: string): Promise<void> {
  if (!RUN_ID_RE.test(runId)) throw new Error("invalid bounded run id");
  const helper = helperPath(ledgerRoot);
  const result = await runProcess("python3", [helper, "delete", "--ledger-root", ledgerRoot, "--run-id", runId], {
    cwd: dirname(helper), env: helperEnv(), timeoutMs: 15_000,
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "run delete failed");
}
