import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  BOUNDED_MAX_TURNS,
  BOUNDED_TIMEOUT_MS,
  boundedPreviewLines,
  deleteBoundedRun,
  exportBoundedRun,
  inspectBoundedManifest,
  redactKnownSecrets,
  runBoundedDispatch,
} from "./bounded.ts";

const originalEnv = { ...process.env };
const temp = mkdtempSync(join(tmpdir(), "operator-bounded-e2e-"));
const ledger = join(temp, "ledger");
const source = join(temp, "source");
const fakeAdapter = join(temp, "adapter");
const fakeHome = join(temp, "home");
const fakeCodexHome = join(temp, "codex");
const fakePiHome = join(temp, "pi-home");
mkdirSync(join(ledger, ".operator"), { recursive: true });
mkdirSync(source);
mkdirSync(fakeAdapter);
mkdirSync(fakeHome);
mkdirSync(fakeCodexHome);
mkdirSync(fakePiHome);
writeFileSync(join(fakeCodexHome, "auth.json"), "test-only-auth-sentinel", { mode: 0o600 });
writeFileSync(join(source, "doc.txt"), "disposable local fixture\n", "utf8");
writeFileSync(join(fakeAdapter, "oscar.ts"), "// fake adapter path for controller tests\n");
writeFileSync(join(fakeAdapter, "workspace.mjs"), "// dependency placeholder\n");
writeFileSync(join(fakeAdapter, "trace.mjs"), "// dependency placeholder\n");

const fakeOscar = join(temp, "fake-oscar.mjs");
writeFileSync(fakeOscar, `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const home = args[args.indexOf("--home") + 1];
mkdirSync(join(home, "auth"), { recursive: true, mode: 0o700 });
writeFileSync(join(home, "auth", "openai-codex.json"), "test-only-auth-sentinel", { mode: 0o600 });
`);
chmodSync(fakeOscar, 0o700);

const fakePi = join(temp, "fake-pi.mjs");
const countPath = join(temp, "pi-count.log");
writeFileSync(countPath, "");
writeFileSync(fakePi, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const countPath = ${JSON.stringify(countPath)};
appendFileSync(countPath, "dispatch\\n");
const paths = JSON.parse(process.env.OSCAR_ALLOWED_PATHS);
const mode = (process.env.OSCAR_MODEL || "fake-worker-success").replace("fake-worker-", "");
const rows = [{seq:1,event:"dispatch.start",backend:"oscar"}];
if (mode !== "missing") {
  rows.push({seq:2,event:"tool.call",tool:"read_file",path:paths[0],outcome:"requested"});
  rows.push({seq:3,event:"tool.result",tool:"read_file",path:paths[0],outcome:mode === "refusal" ? "error" : "success"});
}
rows.push({seq:rows.length + 1,event:"worker.done",outcome:mode === "refusal" ? "error" : "success"});
writeFileSync(process.env.OSCAR_TRACE_PATH, rows.map((row) => JSON.stringify(row)).join("\\n") + (mode === "malformed" ? "\\n{bad\\n" : "\\n"));
writeFileSync(process.env.OSCAR_RESULT_PATH, "UNTRUSTED fake worker response");
if (mode === "failed") process.exitCode = 2;
`);
chmodSync(fakePi, 0o700);

Object.assign(process.env, {
  OSCAR_PI_ADAPTER: join(fakeAdapter, "oscar.ts"),
  OSCAR_BIN: fakeOscar,
  PI_BIN: fakePi,
  PI_CODING_AGENT_DIR: fakePiHome,
  HOME: fakeHome,
  CODEX_HOME: fakeCodexHome,
});

test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(temp, { recursive: true, force: true });
  for (const runId of [] as string[]) rmSync(join(tmpdir(), `operator-bounded-${runId}-workspace`), { recursive: true, force: true });
});

async function run(mode: string) {
  const manifest = await inspectBoundedManifest(ledger, source, ["doc.txt"]);
  return runBoundedDispatch({
    ledgerRoot: ledger,
    sourceRoot: source,
    paths: ["doc.txt"],
    manifest,
    taskId: "task-fixture",
    task: "Summarize the selected disposable fixture.",
    carrierProvider: "fake-provider",
    carrierModel: "fake-carrier",
    workerModel: `fake-worker-${mode}`,
    adapterPath: join(fakeAdapter, "oscar.ts"),
    codexHome: fakeCodexHome,
    codexAuthSource: join(fakeCodexHome, "auth.json"),
  });
}

test("pilot preview exposes owner-approved experimental runtime limits", () => {
  assert.equal(BOUNDED_MAX_TURNS, 8);
  assert.equal(BOUNDED_TIMEOUT_MS, 1_200_000);
  const preview = boundedPreviewLines({
    taskId: "pilot-fixture",
    task: "Review selected non-sensitive fixture",
    sourceRoot: source,
    manifest: [{ path: "doc.txt", bytes: 25, sha256: "fixture" }],
    carrierProvider: "fixture-carrier",
    carrierModel: "fixture-carrier-model",
    workerModel: "fixture-worker-model",
    adapterPath: join(fakeAdapter, "oscar.ts"),
    authSource: "temporary fixture auth",
  }).join("\\n");
  assert.match(preview, /8 Oscar turns; 1200 seconds/);
  assert.match(preview, /Owner-approved limits apply only to one experimental pilot/);
  assert.match(preview, /PBC remains draft/);
  assert.match(preview, /not general DLP; arbitrary secrets may pass/);
  assert.match(preview, /Selected input file contents are intentionally disclosed/);
});

test("one fake dispatch completes only from structured successful read events; output stays separate", async () => {
  const before = readFileSync(join(temp, "pi-count.log"), "utf8");
  const result = await run("success");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.successfulReads, ["doc.txt"]);
  assert.equal(result.workerOutput, "UNTRUSTED fake worker response");
  const recordPath = join(result.recordPath, "run.json");
  const recordText = readFileSync(recordPath, "utf8");
  const traceText = readFileSync(result.tracePath, "utf8");
  assert.equal(recordText.includes(result.workerOutput), false);
  assert.equal(traceText.includes(result.workerOutput), false);
  assert.equal(recordText.includes(source), false);
  const record = JSON.parse(recordText);
  assert.equal(record.pi_dispatches, 1);
  assert.equal(record.oscar_dispatches, 1);
  assert.equal(record.max_turns, 8);
  assert.equal(record.timeout_ms, 1_200_000);
  assert.deepEqual(record.source_checks.successful, ["doc.txt"]);
  assert.equal(record.cost, "unknown");
  assert.equal(readFileSync(join(temp, "pi-count.log"), "utf8").split("\n").filter(Boolean).length, before.split("\n").filter(Boolean).length + 1);
  assert.equal(existsSync(join(tmpdir(), `operator-bounded-${result.runId}-workspace`)), false);
  const bundle = join(temp, "run-export.zip");
  await exportBoundedRun(ledger, result.runId, bundle);
  assert.equal(existsSync(bundle), true);
  await deleteBoundedRun(ledger, result.runId);
  assert.equal(existsSync(result.recordPath), false);
});

test("host temp setup failure creates no retained running record", async () => {
  const manifest = await inspectBoundedManifest(ledger, source, ["doc.txt"]);
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = join(temp, "missing-temp-root");
  try {
    await assert.rejects(runBoundedDispatch({
      ledgerRoot: ledger,
      sourceRoot: source,
      paths: ["doc.txt"],
      manifest,
      taskId: "task-fixture",
      task: "bounded setup failure fixture",
      carrierProvider: "fake-provider",
      carrierModel: "fake-carrier",
      workerModel: "fake-worker-success",
      adapterPath: join(fakeAdapter, "oscar.ts"),
      codexHome: fakeCodexHome,
      codexAuthSource: join(fakeCodexHome, "auth.json"),
    }));
    assert.deepEqual((await import("node:fs")).readdirSync(join(ledger, ".operator", "runs")), []);
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  }
});

test("known credential-like worker output is withheld before the parent report", () => {
  assert.deepEqual(redactKnownSecrets("ordinary worker summary"), { text: "ordinary worker summary", redacted: false });
  const secret = redactKnownSecrets("key=sk-123456789012345678901234567890");
  assert.equal(secret.redacted, true);
  assert.equal(secret.text.includes("sk-123456789012345678901234567890"), false);
  assert.equal(redactKnownSecrets("secret=fixture-secret-value-1234567890").redacted, true);
  assert.equal(redactKnownSecrets("[worker response withheld: known credential-like content detected]").redacted, true);
});

test("missing reads, refusals, malformed protocol, and provider failures are not completed", async () => {
  assert.equal((await run("missing")).status, "incomplete");
  assert.equal((await run("refusal")).status, "blocked");
  assert.equal((await run("malformed")).status, "incomplete");
  assert.equal((await run("failed")).status, "failed");
});
