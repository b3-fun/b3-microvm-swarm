import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.ts";
import { B3IQError, HttpB3IQClient, estimateSwarmCostUsd, parseServerTiming } from "../src/b3iq.ts";
import type { B3IQClient, CreateSandboxParams, ForkSandboxResult, SandboxInfo } from "../src/b3iq.ts";
import { loadConfig } from "../src/config.ts";
import { SwarmDB } from "../src/db.ts";
import { DemoB3IQClient } from "../src/demo.ts";
import { createUnifiedDiff } from "../src/diff.ts";
import { MISSION_PRESETS, STACK_COMPARISON, buildCustomMissionFiles, findMissionPreset } from "../src/missions.ts";
import {
  SwarmEngine,
  extractCodeFromCompletion,
  parseBenchOutput,
  parseConcurrencySlots,
  parseRedTeamOutput,
  parseUnittestSummary,
} from "../src/swarm.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createTestHarness(client: B3IQClient = new DemoB3IQClient({ fast: true })) {
  const config = loadConfig({ PORT: "8000", DEMO_MODE: "1" }, []);
  const db = new SwarmDB(":memory:");
  const engine = new SwarmEngine(config, db, client);
  const app = createApp({ config, db, engine });
  return { config, db, engine, app };
}

test("mission presets and custom mission scaffold", () => {
  assert.equal(MISSION_PRESETS.length, 3);
  for (const preset of MISSION_PRESETS) {
    assert.ok(preset.id.length > 0);
    assert.ok(preset.source_code.length > 50);
    assert.ok(preset.test_code.includes("unittest"));
    assert.ok(preset.redteam_code.includes("REDTEAM_JSON:"));
    assert.ok(preset.bench_code.includes("BENCH_JSON:"));
    assert.equal(findMissionPreset(preset.id)?.id, preset.id);
  }
  assert.equal(findMissionPreset("missing-id"), null);

  const custom = buildCustomMissionFiles("Build a thread-safe TTL cache");
  assert.ok(custom.source_code.includes("TTL cache"));
  assert.ok(custom.redteam_code.includes("REDTEAM_JSON:"));
  assert.ok(custom.bench_code.includes("BENCH_JSON:"));
  assert.equal(STACK_COMPARISON.stacks.length, 3);
  assert.equal(STACK_COMPARISON.stacks[0].id, "b3iq");
});

test("unified diff, parsers, and cost estimator", () => {
  const diff = createUnifiedDiff(
    "def check(a, b):\n    return a == b\n",
    "import hmac\ndef check(a, b):\n    return hmac.compare_digest(a, b)\n",
    "service.py",
  );
  assert.equal(diff.stats.additions, 2);
  assert.equal(diff.stats.deletions, 1);
  assert.ok(diff.diff.includes("+    return hmac.compare_digest(a, b)"));

  const same = createUnifiedDiff("x = 1\n", "x = 1\n", "service.py");
  assert.equal(same.stats.additions, 0);
  assert.equal(same.stats.hunks, 0);

  const phases = parseServerTiming("pause;dur=0.25, snapshot;dur=12.4, total;dur=34.09");
  assert.deepEqual(phases, [
    { name: "pause", dur_ms: 0.25 },
    { name: "snapshot", dur_ms: 12.4 },
    { name: "total", dur_ms: 34.09 },
  ]);

  const code = extractCodeFromCompletion("Summary:\n```python\ndef ok():\n    return True\n```\n");
  assert.equal(code, "def ok():\n    return True\n");

  const ut = parseUnittestSummary("", "test_a ... ok\nRan 7 tests in 0.012s\n\nOK\n");
  assert.deepEqual(ut, { passed: 7, total: 7, failed: 0 });

  const utFail = parseUnittestSummary("", "Ran 5 tests in 0.010s\n\nFAILED (failures=2, errors=1)\n");
  assert.deepEqual(utFail, { passed: 2, total: 5, failed: 3 });

  const rt = parseRedTeamOutput(
    '[BLOCKED] SQLi\nREDTEAM_JSON:{"checks":[{"id":"c1","name":"SQLi","vector":"x","category":"security","baseline_vulnerable":true,"patched_blocked":true,"detail":"ok"}],"egress_blocked":true}\n',
  );
  assert.ok(rt);
  assert.equal(rt.egress_blocked, true);
  assert.equal(rt.checks.length, 1);

  const bm = parseBenchOutput(
    'BENCH_JSON:{"ops_per_sec":125000,"baseline_ops_per_sec":10000,"speedup_x":12.5,"p50_us":4.2,"p99_us":11.1,"samples":5000,"unit":"ops/s"}\n',
  );
  assert.ok(bm);
  assert.equal(bm.speedup_x, 12.5);

  const usd = estimateSwarmCostUsd({ promptTokens: 2000, completionTokens: 1000, vmSeconds: 10 });
  assert.ok(usd > 0.0005 && usd < 0.01);
});

test("parseConcurrencySlots and automatic 429 Wave MicroVM fallback with zero VM leaks", async () => {
  const err429 = new B3IQError(429, "concurrency_limited", "org already has 1 sandboxes running (limit of 3)");
  assert.equal(parseConcurrencySlots(err429), 2);

  const errGeneric429 = new B3IQError(429, "concurrency_limited", "sandbox concurrency cap reached");
  assert.equal(parseConcurrencySlots(errGeneric429), 1);

  assert.equal(parseConcurrencySlots(new B3IQError(500, "internal", "boom")), null);

  // Wrap DemoB3IQClient to reject bulk fork(count > 1) with 429 concurrency_limited,
  // while permitting single-slot wave forks (count === 1).
  const baseDemo = new DemoB3IQClient({ fast: true });
  let bulkForkRejects = 0;
  let waveForks = 0;
  const waveClient: B3IQClient = {
    createSandbox: (p, s) => baseDemo.createSandbox(p, s),
    writeFile: (id, fp, c, s) => baseDemo.writeFile(id, fp, c, s),
    forkSandbox: async (id, count, meta, s): Promise<ForkSandboxResult> => {
      if (count > 1) {
        bulkForkRejects += 1;
        throw new B3IQError(429, "concurrency_limited", "org already has 1 sandboxes running (limit of 3)");
      }
      waveForks += 1;
      return await baseDemo.forkSandbox(id, count, meta, s);
    },
    execCommand: (id, cmd, opts) => baseDemo.execCommand(id, cmd, opts),
    deleteSandbox: (id) => baseDemo.deleteSandbox(id),
    chatCompletion: (p) => baseDemo.chatCompletion(p),
  };

  const config = loadConfig({ PORT: "8000", DEMO_MODE: "0" }, []);
  const db = new SwarmDB(":memory:");
  const engine = new SwarmEngine(config, db, waveClient);

  const preset = MISSION_PRESETS[0];
  const { completion } = engine.launchSwarm({
    preset_id: preset.id,
    title: preset.label,
    prompt: preset.prompt,
    vm_count: 4,
    source_code: preset.source_code,
    test_code: preset.test_code,
    redteam_code: preset.redteam_code,
    bench_code: preset.bench_code,
  });

  const finished = await completion;
  assert.equal(bulkForkRejects, 1);
  assert.equal(waveForks, 4);
  assert.equal(finished.status, "completed");
  assert.equal(finished.execution_mode, "wave_microvm");
  assert.ok(finished.fallback_reason?.includes("concurrency cap"));
  assert.equal(finished.exploits_blocked, finished.exploits_total);
  assert.equal(finished.egress_blocked, true);
  assert.equal(finished.sandboxes_cleaned, finished.sandboxes_total);
  assert.equal(engine.activeSandboxCount, 0);
  db.close();
});

test("strict 1-slot concurrency cap falls back safely to isolated parent microVM without crashing", async () => {
  const baseDemo = new DemoB3IQClient({ fast: true });
  let created = 0;
  const strictClient: B3IQClient = {
    createSandbox: async (p: CreateSandboxParams, s): Promise<{ sandbox: SandboxInfo; duration_ms: number }> => {
      if (created >= 1) {
        throw new B3IQError(429, "concurrency_limited", "org already has 1 sandboxes running (limit of 1)");
      }
      created += 1;
      return await baseDemo.createSandbox(p, s);
    },
    writeFile: (id, fp, c, s) => baseDemo.writeFile(id, fp, c, s),
    forkSandbox: async () => {
      throw new B3IQError(429, "concurrency_limited", "org already has 1 sandboxes running (limit of 1)");
    },
    execCommand: (id, cmd, opts) => baseDemo.execCommand(id, cmd, opts),
    deleteSandbox: (id) => baseDemo.deleteSandbox(id),
    chatCompletion: (p) => baseDemo.chatCompletion(p),
  };

  const config = loadConfig({ PORT: "8000", DEMO_MODE: "0" }, []);
  const db = new SwarmDB(":memory:");
  const engine = new SwarmEngine(config, db, strictClient);

  const preset = MISSION_PRESETS[1];
  const { completion } = engine.launchSwarm({
    preset_id: preset.id,
    title: preset.label,
    prompt: preset.prompt,
    vm_count: 2,
    source_code: preset.source_code,
    test_code: preset.test_code,
    redteam_code: preset.redteam_code,
    bench_code: preset.bench_code,
  });

  const finished = await completion;
  assert.equal(finished.status, "completed");
  assert.equal(finished.execution_mode, "wave_microvm");
  assert.equal(finished.tests_passed, finished.tests_total);
  assert.equal(finished.exploits_blocked, finished.exploits_total);
  assert.equal(engine.activeSandboxCount, 0);
  db.close();
});

test("HTTP API endpoints, SQLite persistence, SSE stream, and evals/cases.jsonl", async () => {
  const { app, db, engine } = createTestHarness();

  // 1. /healthz
  const healthRes = await app.request("/healthz");
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.ok, true);
  assert.equal(health.app, "b3-microvm-swarm");
  assert.equal(healthRes.headers.get("cache-control"), "private, no-cache");

  // 2. /api/presets
  const presetsRes = await app.request("/api/presets");
  assert.equal(presetsRes.status, 200);
  const presetsBody = (await presetsRes.json()) as { presets: unknown[]; comparison: { stacks: unknown[] } };
  assert.equal(presetsBody.presets.length, 3);
  assert.equal(presetsBody.comparison.stacks.length, 3);

  // 3. Validation failure on invalid vm_count
  const badRes = await app.request("/api/swarms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset_id: "payments-zero-day", vm_count: 9 }),
  });
  assert.equal(badRes.status, 400);

  // 4. Launch real 4-VM swarm + attach SSE stream
  const launchRes = await app.request("/api/swarms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset_id: "payments-zero-day", vm_count: 4 }),
  });
  assert.equal(launchRes.status, 201);
  const { swarm } = (await launchRes.json()) as { swarm: { id: string; agents: unknown[] } };
  assert.equal(swarm.agents.length, 4);

  const sseRes = await app.request(`/api/swarms/${swarm.id}/events`);
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));
  const sseText = await sseRes.text();
  assert.ok(sseText.includes("event: snapshot"));
  assert.ok(sseText.includes("event: synthesis_done"));

  const finalSwarm = await engine.waitForSwarm(swarm.id);
  assert.ok(finalSwarm);
  assert.equal(finalSwarm.status, "completed");
  assert.equal(finalSwarm.tests_passed, 7);
  assert.equal(finalSwarm.tests_total, 7);
  assert.equal(finalSwarm.exploits_blocked, 4);
  assert.equal(finalSwarm.exploits_total, 4);
  assert.equal(finalSwarm.egress_blocked, true);
  assert.ok(finalSwarm.diff_additions > 0);
  assert.ok(finalSwarm.patch_sha256 && finalSwarm.patch_sha256.length === 12);
  assert.equal(engine.activeSandboxCount, 0);

  // 5. List + inspect + delete persisted SQLite history
  const listRes = await app.request("/api/swarms");
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { swarms: Array<{ id: string }>; stats: { total_swarms: number } };
  assert.equal(listBody.swarms.length, 1);
  assert.equal(listBody.stats.total_swarms, 1);

  const getRes = await app.request(`/api/swarms/${swarm.id}`);
  assert.equal(getRes.status, 200);

  const delRes = await app.request(`/api/swarms/${swarm.id}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal(db.countSwarms(), 0);

  // 6. Run every case in evals/cases.jsonl against /api/eval
  const casesPath = path.join(REPO_ROOT, "evals", "cases.jsonl");
  const caseLines = fs
    .readFileSync(casesPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  assert.ok(caseLines.length >= 4);

  for (const line of caseLines) {
    const row = JSON.parse(line) as { id: string; input: Record<string, unknown>; expected: { contains: string } };
    const evalRes = await app.request("/api/eval", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(row.input),
    });
    assert.equal(evalRes.status, 200, `eval case ${row.id} failed HTTP status`);
    const body = (await evalRes.json()) as { ok: boolean; summary: string };
    assert.equal(body.ok, true, `eval case ${row.id} returned ok=false`);
    assert.ok(
      body.summary.includes(row.expected.contains),
      `eval case ${row.id} summary "${body.summary}" did not contain "${row.expected.contains}"`,
    );
  }

  // 7. Static assets served cleanly
  for (const assetPath of ["/", "/b3iq-ui.css", "/styles.css", "/app.js", "/favicon.svg", "/manrope.woff2", "/geist-mono.woff2"]) {
    const res = await app.request(assetPath);
    assert.equal(res.status, 200, `static asset ${assetPath} failed`);
  }

  db.close();
});

test("SQLite markInterruptedSwarms recovers crashed runs cleanly", () => {
  const db = new SwarmDB(":memory:");
  const now = new Date().toISOString();
  db.createSwarm({
    id: "swm_interrupted",
    preset_id: "payments-zero-day",
    title: "Interrupted",
    prompt: "test",
    vm_count: 4,
    model: "b3iq/default",
    status: "running",
    execution_mode: "cow_fork",
    fallback_reason: null,
    parent_sandbox_id: "sbx_1",
    boot_ms: 15,
    seed_ms: 12,
    fork_ms: 40,
    fork_timing: [],
    total_ms: null,
    cleanup_ms: null,
    sandboxes_total: 5,
    sandboxes_cleaned: 0,
    tests_passed: 0,
    tests_total: 0,
    exploits_blocked: 0,
    exploits_total: 0,
    egress_blocked: false,
    speedup_x: null,
    ops_per_sec: null,
    cost_usd: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    source_code: "x=1\n",
    test_code: "x=1\n",
    redteam_code: "x=1\n",
    bench_code: "x=1\n",
    patched_code: null,
    diff_text: null,
    diff_additions: 0,
    diff_deletions: 0,
    patch_sha256: null,
    redteam_matrix: [],
    benchmark: null,
    error_message: null,
    demo_mode: true,
    created_at: now,
    finished_at: null,
    agents: [],
  });

  const changed = db.markInterruptedSwarms();
  assert.equal(changed, 1);
  const loaded = db.getSwarm("swm_interrupted");
  assert.equal(loaded?.status, "failed");
  assert.ok(loaded?.finished_at);
  db.close();
});

test("queue-deadlock (4 VMs) and custom mission (2 VMs) execute cleanly end-to-end", async () => {
  const { app, db, engine } = createTestHarness();

  // Queue deadlock 4-VM mission
  const qRes = await app.request("/api/swarms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset_id: "queue-deadlock", vm_count: 4 }),
  });
  assert.equal(qRes.status, 201);
  const { swarm: qSwarm } = (await qRes.json()) as { swarm: { id: string } };
  const qDone = await engine.waitForSwarm(qSwarm.id);
  assert.ok(qDone);
  assert.equal(qDone.status, "completed");
  assert.equal(qDone.tests_passed, qDone.tests_total);
  assert.equal(qDone.exploits_blocked, qDone.exploits_total);

  // Custom 2-VM mission
  const cRes = await app.request("/api/swarms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      preset_id: "custom",
      prompt: "Validate non-null input in process()",
      vm_count: 2,
    }),
  });
  assert.equal(cRes.status, 201);
  const { swarm: cSwarm } = (await cRes.json()) as { swarm: { id: string; agents: unknown[] } };
  assert.equal(cSwarm.agents.length, 2);
  const cDone = await engine.waitForSwarm(cSwarm.id);
  assert.ok(cDone);
  assert.equal(cDone.status, "completed");
  assert.equal(engine.activeSandboxCount, 0);

  db.close();
});

test("loadConfig model: b3iq/default by default, B3OS_MODEL as the fallback, B3IQ_MODEL wins", () => {
  assert.equal(loadConfig({}, []).model, "b3iq/default");
  assert.equal(loadConfig({ B3OS_MODEL: "b3os/legacy-model" }, []).model, "b3os/legacy-model");
  assert.equal(loadConfig({ B3IQ_MODEL: "b3iq/qwen3.5-9b", B3OS_MODEL: "b3os/legacy-model" }, []).model, "b3iq/qwen3.5-9b");
  assert.equal(loadConfig({ B3IQ_MODEL: "   ", B3OS_MODEL: "b3os/legacy-model" }, []).model, "b3os/legacy-model");
});

test("b3iq.yaml grants the node ID and sets the public default", () => {
  // Reads the manifest's plain block layout (infer: / models: / - id:, `KEY: value`, `- model/<id>`), not every form
  // YAML allows (flow style, anchors); quotes around a value are stripped.
  const manifest = fs.readFileSync(path.join(REPO_ROOT, "b3iq.yaml"), "utf8");
  const unquote = (value: string | undefined) => value?.replace(/^(["'])(.*)\1$/, "$2");
  const model = loadConfig({}, []).model;
  const declared = unquote(/^infer:\n\s+models:\n\s+-\s+id:\s*(\S+)/m.exec(manifest)?.[1]);
  const env = [...manifest.matchAll(/^\s+B3IQ_MODEL:\s*(\S+)\s*$/gm)].map((m) => unquote(m[1]));
  const grants = [...manifest.matchAll(/^\s+-\s+["']?model\/([^\s"']+)["']?\s*$/gm)].map((m) => m[1]);
  assert.equal(declared, "b3os/default", "infer.models[0].id");
  assert.ok(env.length > 0, "services[].env.B3IQ_MODEL");
  assert.ok(grants.length > 0, "services[].uses model/...");
  assert.deepEqual([...new Set(env)], [model]);
  assert.deepEqual([...new Set(grants)], [declared]);
});

test("retry only the default model's precise unavailable code once, within the original deadline", async (t) => {
  const client = new HttpB3IQClient(loadConfig({ B3IQ_API_URL: "https://test.invalid" }));
  const chat = (model = "b3iq/default", signal?: AbortSignal) =>
    client.chatCompletion({ model, messages: [{ role: "user", content: "hello" }], temperature: 0, signal });
  const replies: Response[] = [];
  const sent: RequestInit[] = [];
  const models = () => sent.map((init) => JSON.parse(String(init.body)).model);
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(init);
    return replies.shift() ?? assert.fail("unexpected retry");
  });
  const ok = () => Response.json({ choices: [{ message: { content: "hello" } }] });
  const unavailable = { code: "model_not_available" };
  replies.push(ok());
  assert.equal((await chat()).wire_model, "b3iq/default");
  assert.deepEqual(models(), ["b3iq/default"]);

  for (const body of [unavailable, { error: unavailable }]) {
    sent.length = 0;
    replies.push(Response.json(body, { status: 404 }), ok());
    const result = await chat();
    assert.equal(result.wire_model, "b3os/default");
    assert.equal(result.model, "b3os/default");
    assert.deepEqual(models(), ["b3iq/default", "b3os/default"]);
    assert.ok(sent[0].signal);
    assert.equal(sent[0].signal, sent[1].signal);
    assert.deepEqual(sent[1].body, String(sent[0].body).replace("b3iq/default", "b3os/default"));
  }

  for (const [status, body, model] of [
    [401, unavailable, "b3iq/default"],
    [429, unavailable, "b3iq/default"],
    [503, unavailable, "b3iq/default"],
    [404, { type: "model_not_available" }, "b3iq/default"],
    [404, { code: "unknown_route" }, "b3iq/default"],
    [404, unavailable, "b3iq/custom"],
    [404, unavailable, "b3os/default"],
  ] as const) {
    sent.length = 0;
    replies.push(Response.json(body, { status }));
    await assert.rejects(chat(model), { status });
    assert.deepEqual(models(), [model]);
  }
  sent.length = 0;
  replies.push(Response.json(unavailable, { status: 404 }), Response.json(unavailable, { status: 404 }));
  await assert.rejects(chat(), { status: 404, code: "model_not_available" });
  assert.deepEqual(models(), ["b3iq/default", "b3os/default"]);

  sent.length = 0;
  const controller = new AbortController();
  replies.push(Response.json(unavailable, { status: 404 }));
  const pending = chat("b3iq/default", controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(models(), ["b3iq/default"]);
});

test("live inference evidence follows required roles, independently of VM fallback or demo telemetry", async () => {
  for (const mode of ["demo", "unavailable", "direct", "compatibility"] as const) {
    const config = loadConfig({ DEMO_MODE: mode === "demo" ? "1" : "0" }, []);
    const db = new SwarmDB(":memory:");
    const client = new DemoB3IQClient({ fast: true });
    client.execCommand = async () => ({
      exit_code: 0, timed_out: false, stdout: "", stderr: "", signal: null, duration_ms: 1,
    });
    client.chatCompletion = async (params) => {
      if (mode === "unavailable" && params.messages[0].content.includes("Architect")) {
        throw new B3IQError(404, "model_not_available", "Unknown identifier");
      }
      return {
        content: "x = 1", duration_ms: 1, model: "test-model",
        wire_model: mode === "compatibility" ? "b3os/default" : params.model,
        prompt_tokens: 10, completion_tokens: 3,
      };
    };
    const engine = new SwarmEngine(config, db, client);
    const app = createApp({ config, db, engine });
    const { completion } = engine.launchSwarm({
      preset_id: null, title: "Test", prompt: "Test",
      vm_count: mode === "direct" ? 2 : 4,
      source_code: "x = 0", test_code: "", redteam_code: "", bench_code: "",
    });
    const finished = await completion;
    const response = await app.request(`/api/swarms/${finished.id}`);
    const { swarm } = await response.json() as { swarm: typeof finished };
    assert.equal(swarm.fallback_reason, null);
    assert.equal(swarm.status, mode === "unavailable" ? "failed" : "completed");
    assert.equal(swarm.inference?.verified, mode === "direct" || mode === "compatibility");
    assert.equal(swarm.inference?.alias_fallbacks, mode === "compatibility" ? 2 : 0);
    assert.deepEqual(swarm.inference?.models, mode === "demo" ? [] : ["test-model"]);
    assert.deepEqual(swarm.inference?.roles.sort(),
      mode === "demo" ? [] : mode === "compatibility" ? ["architect", "builder"] : ["builder"]);
    assert.equal(engine.activeSandboxCount, 0);
    db.close();
  }
});
