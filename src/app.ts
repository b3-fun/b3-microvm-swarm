import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { B3IQError, estimateSwarmCostUsd, parseServerTiming } from "./b3iq.ts";
import type { AppConfig } from "./config.ts";
import type { SwarmDB } from "./db.ts";
import { createUnifiedDiff } from "./diff.ts";
import {
  MISSION_PRESETS,
  STACK_COMPARISON,
  buildCustomMissionFiles,
  findMissionPreset,
} from "./missions.ts";
import { parseConcurrencySlots } from "./swarm.ts";
import type { SwarmEngine } from "./swarm.ts";
import type { CreateSwarmInput, SwarmEvent } from "./types.ts";

const PUBLIC_DIR = fileURLToPath(new URL("../public", import.meta.url));
const APP_VERSION = "1.0.0";

const STATIC_FILES: Record<string, { file: string; contentType: string; binary?: boolean }> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/b3iq-ui.css": { file: "b3iq-ui.css", contentType: "text/css; charset=utf-8" },
  "/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", contentType: "image/svg+xml" },
  "/manrope.woff2": { file: "manrope.woff2", contentType: "font/woff2", binary: true },
  "/geist-mono.woff2": { file: "geist-mono.woff2", contentType: "font/woff2", binary: true },
};

export interface AppDependencies {
  config: AppConfig;
  db: SwarmDB;
  engine: SwarmEngine;
}

export function createApp({ config, db, engine }: AppDependencies): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-cache");
    c.header("X-Content-Type-Options", "nosniff");
  });

  app.get("/healthz", (c) => {
    const dbOk = db.ping();
    return c.json(
      {
        ok: dbOk,
        app: "b3-microvm-swarm",
        version: APP_VERSION,
        db: dbOk ? "ok" : "error",
        model: config.model,
        api_url: config.b3iqApiUrl,
        demo_mode: config.demoMode,
        active_vms: engine.activeSandboxCount,
        running_swarms: engine.runningSwarmCount,
        total_swarms: dbOk ? db.countSwarms() : 0,
      },
      dbOk ? 200 : 503,
    );
  });

  app.get("/api/presets", (c) => {
    return c.json({
      presets: MISSION_PRESETS,
      comparison: STACK_COMPARISON,
    });
  });

  app.get("/api/swarms", (c) => {
    const rawLimit = c.req.query("limit");
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 30;
    const swarms = db.listSwarms(Number.isFinite(limit) ? limit : 30);
    const stats = db.getStats();
    return c.json({ swarms, stats });
  });

  app.post("/api/swarms", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid_json", detail: "Request body must be valid JSON" }, 400);
    }

    const parsed = validateSwarmInput(body);
    if (!parsed.ok) {
      return c.json({ error: "validation_error", detail: parsed.error }, 400);
    }

    const { swarm } = engine.launchSwarm(parsed.value);
    return c.json({ swarm }, 201);
  });

  app.get("/api/swarms/:id", (c) => {
    const swarm = db.getSwarm(c.req.param("id"));
    if (!swarm) {
      return c.json({ error: "not_found", detail: "Swarm run not found" }, 404);
    }
    return c.json({ swarm });
  });

  app.delete("/api/swarms/:id", (c) => {
    const id = c.req.param("id");
    if (engine.isSwarmRunning(id)) {
      return c.json({ error: "swarm_running", detail: "Cannot delete a swarm while microVMs are active" }, 409);
    }
    const deleted = db.deleteSwarm(id);
    if (!deleted) {
      return c.json({ error: "not_found", detail: "Swarm run not found" }, 404);
    }
    return c.json({ ok: true, deleted: id });
  });

  app.get("/api/swarms/:id/events", (c) => {
    const swarmId = c.req.param("id");
    const initialSwarm = db.getSwarm(swarmId);
    if (!initialSwarm) {
      return c.json({ error: "not_found", detail: "Swarm run not found" }, 404);
    }

    c.header("X-Accel-Buffering", "no");

    return streamSSE(c, async (stream) => {
      let seq = 0;
      const sendEvent = async (event: SwarmEvent) => {
        seq += 1;
        await stream.writeSSE({
          id: String(seq),
          event: event.type,
          data: JSON.stringify(event),
        });
      };

      await sendEvent({
        type: "snapshot",
        swarm_id: swarmId,
        ts: new Date().toISOString(),
        payload: {
          swarm: initialSwarm,
          active_vms: engine.activeSandboxCount,
        },
      });

      if (initialSwarm.status === "completed" || initialSwarm.status === "failed") {
        return;
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearInterval(heartbeat);
          unsubscribe();
          resolve();
        };

        const queue: SwarmEvent[] = [];
        let flushing = false;
        const flush = async () => {
          if (flushing) return;
          flushing = true;
          try {
            while (queue.length > 0 && !settled) {
              const ev = queue.shift()!;
              await sendEvent(ev);
              if (ev.type === "synthesis_done" || ev.type === "swarm_error") {
                finish();
                break;
              }
            }
          } catch {
            finish();
          } finally {
            flushing = false;
          }
        };

        const unsubscribe = engine.subscribe(swarmId, (event) => {
          queue.push(event);
          void flush();
        });

        const current = db.getSwarm(swarmId);
        if (current && (current.status === "completed" || current.status === "failed")) {
          queue.push({
            type: "synthesis_done",
            swarm_id: swarmId,
            ts: new Date().toISOString(),
            payload: { swarm: current, active_vms: engine.activeSandboxCount },
          });
          void flush();
          return;
        }

        const heartbeat = setInterval(() => {
          if (settled) return;
          stream.write(": ping\n\n").catch(() => finish());
        }, 12_000);

        stream.onAbort(() => {
          finish();
        });
      });
    });
  });

  app.post("/api/eval", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, summary: "Invalid JSON body" }, 400);
    }

    const action = typeof body.action === "string" ? body.action : "validate_presets";

    if (action === "validate_presets") {
      const valid = MISSION_PRESETS.every(
        (p) =>
          p.id.length > 0 &&
          p.source_code.trim().length > 20 &&
          p.test_code.trim().length > 20 &&
          p.redteam_code.includes("REDTEAM_JSON:") &&
          p.bench_code.includes("BENCH_JSON:"),
      );
      return c.json({
        ok: valid && MISSION_PRESETS.length === 3,
        action,
        count: MISSION_PRESETS.length,
        preset_ids: MISSION_PRESETS.map((p) => p.id),
        summary: `${MISSION_PRESETS.length} flagship missions verified`,
      });
    }

    if (action === "diff_check") {
      const before = typeof body.before === "string" ? body.before : "";
      const after = typeof body.after === "string" ? body.after : "";
      const result = createUnifiedDiff(before, after, "service.py");
      return c.json({
        ok: result.stats.additions > 0 || result.stats.deletions > 0,
        action,
        stats: result.stats,
        summary: result.diff,
      });
    }

    if (action === "parse_server_timing") {
      const header = typeof body.header === "string" ? body.header : "";
      const phases = parseServerTiming(header);
      const summary = phases.map((p) => `${p.name}=${p.dur_ms}ms`).join(", ");
      return c.json({
        ok: phases.length > 0,
        action,
        phases,
        summary,
      });
    }

    if (action === "concurrency_fallback") {
      const status = typeof body.status === "number" ? body.status : 429;
      const code = typeof body.code === "string" ? body.code : "concurrency_limited";
      const detail = typeof body.detail === "string" ? body.detail : "limit of 3";
      const slots = parseConcurrencySlots(new B3IQError(status, code, detail));
      return c.json({
        ok: slots !== null && slots >= 1,
        action,
        slots,
        summary: slots !== null ? `wave_microvm fallback ready (slots=${slots})` : "not concurrency limited",
      });
    }

    if (action === "cost_estimate") {
      const promptTokens = typeof body.prompt_tokens === "number" ? body.prompt_tokens : 2000;
      const completionTokens = typeof body.completion_tokens === "number" ? body.completion_tokens : 1000;
      const vmSeconds = typeof body.vm_seconds === "number" ? body.vm_seconds : 10;
      const usd = estimateSwarmCostUsd({ promptTokens, completionTokens, vmSeconds });
      return c.json({
        ok: usd > 0 && usd < 1,
        action,
        usd,
        summary: `usd=$${usd.toFixed(6)}`,
      });
    }

    if (action === "live_swarm") {
      const preset = findMissionPreset(
        typeof body.preset_id === "string" ? body.preset_id : "payments-zero-day",
      );
      if (!preset) {
        return c.json({ ok: false, action, summary: "Unknown preset_id" }, 400);
      }
      const vmCount = body.vm_count === 2 ? 2 : 4;
      const { completion } = engine.launchSwarm({
        preset_id: preset.id,
        title: preset.label,
        prompt: preset.prompt,
        vm_count: vmCount,
        source_code: preset.source_code,
        test_code: preset.test_code,
        redteam_code: preset.redteam_code,
        bench_code: preset.bench_code,
      });
      const finished = await completion;
      return c.json({
        ok: finished.status === "completed",
        action,
        swarm_id: finished.id,
        execution_mode: finished.execution_mode,
        fork_ms: finished.fork_ms,
        exploits_blocked: finished.exploits_blocked,
        exploits_total: finished.exploits_total,
        summary:
          finished.status === "completed"
            ? `${finished.title} passed (${finished.tests_passed}/${finished.tests_total} tests, ${finished.exploits_blocked}/${finished.exploits_total} exploits blocked, mode=${finished.execution_mode})`
            : `Swarm failed: ${finished.error_message ?? "unknown error"}`,
      });
    }

    return c.json({ ok: false, action, summary: `Unknown eval action: ${action}` }, 400);
  });

  for (const [routePath, meta] of Object.entries(STATIC_FILES)) {
    app.get(routePath, (c) => {
      const fullPath = path.join(PUBLIC_DIR, meta.file);
      if (!fs.existsSync(fullPath)) {
        return c.text("Not Found", 404);
      }
      c.header("Content-Type", meta.contentType);
      if (meta.binary) {
        const buf = fs.readFileSync(fullPath);
        return c.body(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 200);
      }
      return c.body(fs.readFileSync(fullPath, "utf8"), 200);
    });
  }

  return app;
}

export function validateSwarmInput(
  body: Record<string, unknown>,
): { ok: true; value: CreateSwarmInput } | { ok: false; error: string } {
  const presetId = typeof body.preset_id === "string" && body.preset_id.trim() ? body.preset_id.trim() : null;
  const preset = findMissionPreset(presetId);

  const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
  const rawSource = typeof body.source_code === "string" ? body.source_code : "";
  const rawTests = typeof body.test_code === "string" ? body.test_code : "";

  const rawVmCount = body.vm_count ?? 4;
  const parsedVmCount =
    typeof rawVmCount === "number" ? Math.trunc(rawVmCount) : Number.parseInt(String(rawVmCount), 10);
  if (parsedVmCount !== 2 && parsedVmCount !== 4) {
    return { ok: false, error: "vm_count must be 2 or 4" };
  }
  const vmCount: 2 | 4 = parsedVmCount;

  if (preset && presetId !== "custom") {
    const sourceCode = rawSource.trim().length > 0 ? rawSource : preset.source_code;
    const testCode = rawTests.trim().length > 0 ? rawTests : preset.test_code;
    if (sourceCode.length > 100_000 || testCode.length > 100_000) {
      return { ok: false, error: "source_code and test_code must each be <= 100 KB" };
    }
    return {
      ok: true,
      value: {
        preset_id: preset.id,
        title: (rawTitle || preset.label).slice(0, 120),
        prompt: (rawPrompt || preset.prompt).slice(0, 2000),
        vm_count: vmCount,
        source_code: sourceCode,
        test_code: testCode,
        redteam_code: preset.redteam_code,
        bench_code: preset.bench_code,
      },
    };
  }

  if (!rawPrompt && !rawSource.trim()) {
    return { ok: false, error: "Provide a preset_id, a custom prompt, or source_code" };
  }
  if (rawSource.length > 100_000 || rawTests.length > 100_000) {
    return { ok: false, error: "source_code and test_code must each be <= 100 KB" };
  }

  const customPrompt = rawPrompt || "Harden and verify the provided Python module against unit and edge-case checks.";
  const customFiles = buildCustomMissionFiles(customPrompt, rawSource, rawTests);
  const derivedTitle = rawTitle || customPrompt.slice(0, 56).replace(/\s+$/, "");

  return {
    ok: true,
    value: {
      preset_id: "custom",
      title: derivedTitle.slice(0, 120),
      prompt: customPrompt.slice(0, 2000),
      vm_count: vmCount,
      source_code: customFiles.source_code,
      test_code: customFiles.test_code,
      redteam_code: customFiles.redteam_code,
      bench_code: customFiles.bench_code,
    },
  };
}
