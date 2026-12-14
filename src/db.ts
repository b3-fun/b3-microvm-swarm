import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentLogEntry,
  AgentNodeRecord,
  AgentRole,
  AgentStatus,
  BenchmarkMetrics,
  ExecutionMode,
  ExploitCheck,
  ServerTimingPhase,
  SwarmRecord,
  SwarmStats,
  SwarmStatus,
  SwarmSummary,
} from "./types.ts";

export class SwarmDB {
  readonly dbPath: string;
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA synchronous = NORMAL;");
    this.#db.exec("PRAGMA foreign_keys = ON;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#migrate();
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS swarms (
        id TEXT PRIMARY KEY,
        preset_id TEXT,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        vm_count INTEGER NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        execution_mode TEXT NOT NULL DEFAULT 'pending',
        fallback_reason TEXT,
        parent_sandbox_id TEXT,
        boot_ms REAL,
        seed_ms REAL,
        fork_ms REAL,
        fork_timing_json TEXT NOT NULL DEFAULT '[]',
        total_ms REAL,
        cleanup_ms REAL,
        sandboxes_total INTEGER NOT NULL DEFAULT 0,
        sandboxes_cleaned INTEGER NOT NULL DEFAULT 0,
        tests_passed INTEGER NOT NULL DEFAULT 0,
        tests_total INTEGER NOT NULL DEFAULT 0,
        exploits_blocked INTEGER NOT NULL DEFAULT 0,
        exploits_total INTEGER NOT NULL DEFAULT 0,
        egress_blocked INTEGER NOT NULL DEFAULT 0,
        speedup_x REAL,
        ops_per_sec REAL,
        cost_usd REAL NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        source_code TEXT NOT NULL,
        test_code TEXT NOT NULL,
        redteam_code TEXT NOT NULL,
        bench_code TEXT NOT NULL,
        patched_code TEXT,
        diff_text TEXT,
        diff_additions INTEGER NOT NULL DEFAULT 0,
        diff_deletions INTEGER NOT NULL DEFAULT 0,
        patch_sha256 TEXT,
        redteam_matrix_json TEXT NOT NULL DEFAULT '[]',
        benchmark_json TEXT,
        error_message TEXT,
        demo_mode INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_nodes (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        role_index INTEGER NOT NULL,
        label TEXT NOT NULL,
        subtitle TEXT NOT NULL,
        sandbox_id TEXT,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        infer_ms REAL,
        exec_ms REAL,
        total_ms REAL,
        exit_code INTEGER,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        headline_metric TEXT,
        summary_text TEXT,
        candidate_code TEXT,
        diff_text TEXT,
        diff_additions INTEGER NOT NULL DEFAULT 0,
        diff_deletions INTEGER NOT NULL DEFAULT 0,
        checks_json TEXT NOT NULL DEFAULT '[]',
        benchmark_json TEXT,
        stdout TEXT NOT NULL DEFAULT '',
        stderr TEXT NOT NULL DEFAULT '',
        logs_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        started_at TEXT,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_swarms_created_at ON swarms(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_nodes_swarm ON agent_nodes(swarm_id, role_index);
    `);
    // Replays recorded before inference tracking have no evidence.
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('swarms') WHERE name = 'inference_json'").get()) {
      this.#db.exec("ALTER TABLE swarms ADD COLUMN inference_json TEXT");
    }
  }

  ping(): boolean {
    if (this.#closed) return false;
    const row = this.#db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  countSwarms(): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS cnt FROM swarms").get() as { cnt: number };
    return row.cnt;
  }

  createSwarm(swarm: SwarmRecord): void {
    const insertSwarm = this.#db.prepare(`
      INSERT INTO swarms (
        id, preset_id, title, prompt, vm_count, model, status, execution_mode, fallback_reason,
        parent_sandbox_id, boot_ms, seed_ms, fork_ms, fork_timing_json, total_ms, cleanup_ms,
        sandboxes_total, sandboxes_cleaned, tests_passed, tests_total, exploits_blocked, exploits_total,
        egress_blocked, speedup_x, ops_per_sec, cost_usd, prompt_tokens, completion_tokens,
        source_code, test_code, redteam_code, bench_code, patched_code, diff_text,
        diff_additions, diff_deletions, patch_sha256, redteam_matrix_json, benchmark_json,
        error_message, demo_mode, created_at, finished_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `);

    const insertAgent = this.#db.prepare(`
      INSERT INTO agent_nodes (
        id, swarm_id, role, role_index, label, subtitle, sandbox_id, status,
        attempt, max_attempts, infer_ms, exec_ms, total_ms, exit_code,
        prompt_tokens, completion_tokens, headline_metric, summary_text,
        candidate_code, diff_text, diff_additions, diff_deletions,
        checks_json, benchmark_json, stdout, stderr, logs_json,
        error_message, started_at, finished_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?
      )
    `);

    this.#db.exec("BEGIN");
    try {
      insertSwarm.run(
        swarm.id,
        swarm.preset_id,
        swarm.title,
        swarm.prompt,
        swarm.vm_count,
        swarm.model,
        swarm.status,
        swarm.execution_mode,
        swarm.fallback_reason,
        swarm.parent_sandbox_id,
        swarm.boot_ms,
        swarm.seed_ms,
        swarm.fork_ms,
        JSON.stringify(swarm.fork_timing),
        swarm.total_ms,
        swarm.cleanup_ms,
        swarm.sandboxes_total,
        swarm.sandboxes_cleaned,
        swarm.tests_passed,
        swarm.tests_total,
        swarm.exploits_blocked,
        swarm.exploits_total,
        swarm.egress_blocked ? 1 : 0,
        swarm.speedup_x,
        swarm.ops_per_sec,
        swarm.cost_usd,
        swarm.prompt_tokens,
        swarm.completion_tokens,
        swarm.source_code,
        swarm.test_code,
        swarm.redteam_code,
        swarm.bench_code,
        swarm.patched_code,
        swarm.diff_text,
        swarm.diff_additions,
        swarm.diff_deletions,
        swarm.patch_sha256,
        JSON.stringify(swarm.redteam_matrix),
        swarm.benchmark ? JSON.stringify(swarm.benchmark) : null,
        swarm.error_message,
        swarm.demo_mode ? 1 : 0,
        swarm.created_at,
        swarm.finished_at,
      );

      for (const agent of swarm.agents) {
        insertAgent.run(
          agent.id,
          agent.swarm_id,
          agent.role,
          agent.role_index,
          agent.label,
          agent.subtitle,
          agent.sandbox_id,
          agent.status,
          agent.attempt,
          agent.max_attempts,
          agent.infer_ms,
          agent.exec_ms,
          agent.total_ms,
          agent.exit_code,
          agent.prompt_tokens,
          agent.completion_tokens,
          agent.headline_metric,
          agent.summary_text,
          agent.candidate_code,
          agent.diff_text,
          agent.diff_additions,
          agent.diff_deletions,
          JSON.stringify(agent.checks),
          agent.benchmark ? JSON.stringify(agent.benchmark) : null,
          agent.stdout,
          agent.stderr,
          JSON.stringify(agent.logs),
          agent.error_message,
          agent.started_at,
          agent.finished_at,
        );
      }
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  updateSwarm(swarmId: string, patch: Partial<Omit<SwarmRecord, "id" | "agents">>): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const setField = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.status !== undefined) setField("status", patch.status);
    if (patch.execution_mode !== undefined) setField("execution_mode", patch.execution_mode);
    if (patch.fallback_reason !== undefined) setField("fallback_reason", patch.fallback_reason);
    if (patch.parent_sandbox_id !== undefined) setField("parent_sandbox_id", patch.parent_sandbox_id);
    if (patch.boot_ms !== undefined) setField("boot_ms", patch.boot_ms);
    if (patch.seed_ms !== undefined) setField("seed_ms", patch.seed_ms);
    if (patch.fork_ms !== undefined) setField("fork_ms", patch.fork_ms);
    if (patch.fork_timing !== undefined) setField("fork_timing_json", JSON.stringify(patch.fork_timing));
    if (patch.total_ms !== undefined) setField("total_ms", patch.total_ms);
    if (patch.cleanup_ms !== undefined) setField("cleanup_ms", patch.cleanup_ms);
    if (patch.sandboxes_total !== undefined) setField("sandboxes_total", patch.sandboxes_total);
    if (patch.sandboxes_cleaned !== undefined) setField("sandboxes_cleaned", patch.sandboxes_cleaned);
    if (patch.tests_passed !== undefined) setField("tests_passed", patch.tests_passed);
    if (patch.tests_total !== undefined) setField("tests_total", patch.tests_total);
    if (patch.exploits_blocked !== undefined) setField("exploits_blocked", patch.exploits_blocked);
    if (patch.exploits_total !== undefined) setField("exploits_total", patch.exploits_total);
    if (patch.egress_blocked !== undefined) setField("egress_blocked", patch.egress_blocked ? 1 : 0);
    if (patch.speedup_x !== undefined) setField("speedup_x", patch.speedup_x);
    if (patch.ops_per_sec !== undefined) setField("ops_per_sec", patch.ops_per_sec);
    if (patch.inference !== undefined) setField("inference_json", JSON.stringify(patch.inference));
    if (patch.cost_usd !== undefined) setField("cost_usd", patch.cost_usd);
    if (patch.prompt_tokens !== undefined) setField("prompt_tokens", patch.prompt_tokens);
    if (patch.completion_tokens !== undefined) setField("completion_tokens", patch.completion_tokens);
    if (patch.source_code !== undefined) setField("source_code", patch.source_code);
    if (patch.test_code !== undefined) setField("test_code", patch.test_code);
    if (patch.patched_code !== undefined) setField("patched_code", patch.patched_code);
    if (patch.diff_text !== undefined) setField("diff_text", patch.diff_text);
    if (patch.diff_additions !== undefined) setField("diff_additions", patch.diff_additions);
    if (patch.diff_deletions !== undefined) setField("diff_deletions", patch.diff_deletions);
    if (patch.patch_sha256 !== undefined) setField("patch_sha256", patch.patch_sha256);
    if (patch.redteam_matrix !== undefined) setField("redteam_matrix_json", JSON.stringify(patch.redteam_matrix));
    if (patch.benchmark !== undefined) setField("benchmark_json", patch.benchmark ? JSON.stringify(patch.benchmark) : null);
    if (patch.error_message !== undefined) setField("error_message", patch.error_message);
    if (patch.finished_at !== undefined) setField("finished_at", patch.finished_at);

    if (sets.length === 0) return;
    values.push(swarmId);
    this.#db.prepare(`UPDATE swarms SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  updateAgent(agentId: string, patch: Partial<Omit<AgentNodeRecord, "id" | "swarm_id">>): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const setField = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.sandbox_id !== undefined) setField("sandbox_id", patch.sandbox_id);
    if (patch.status !== undefined) setField("status", patch.status);
    if (patch.attempt !== undefined) setField("attempt", patch.attempt);
    if (patch.infer_ms !== undefined) setField("infer_ms", patch.infer_ms);
    if (patch.exec_ms !== undefined) setField("exec_ms", patch.exec_ms);
    if (patch.total_ms !== undefined) setField("total_ms", patch.total_ms);
    if (patch.exit_code !== undefined) setField("exit_code", patch.exit_code);
    if (patch.prompt_tokens !== undefined) setField("prompt_tokens", patch.prompt_tokens);
    if (patch.completion_tokens !== undefined) setField("completion_tokens", patch.completion_tokens);
    if (patch.headline_metric !== undefined) setField("headline_metric", patch.headline_metric);
    if (patch.summary_text !== undefined) setField("summary_text", patch.summary_text);
    if (patch.candidate_code !== undefined) setField("candidate_code", patch.candidate_code);
    if (patch.diff_text !== undefined) setField("diff_text", patch.diff_text);
    if (patch.diff_additions !== undefined) setField("diff_additions", patch.diff_additions);
    if (patch.diff_deletions !== undefined) setField("diff_deletions", patch.diff_deletions);
    if (patch.checks !== undefined) setField("checks_json", JSON.stringify(patch.checks));
    if (patch.benchmark !== undefined) setField("benchmark_json", patch.benchmark ? JSON.stringify(patch.benchmark) : null);
    if (patch.stdout !== undefined) setField("stdout", patch.stdout);
    if (patch.stderr !== undefined) setField("stderr", patch.stderr);
    if (patch.logs !== undefined) setField("logs_json", JSON.stringify(patch.logs));
    if (patch.error_message !== undefined) setField("error_message", patch.error_message);
    if (patch.started_at !== undefined) setField("started_at", patch.started_at);
    if (patch.finished_at !== undefined) setField("finished_at", patch.finished_at);

    if (sets.length === 0) return;
    values.push(agentId);
    this.#db.prepare(`UPDATE agent_nodes SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  getSwarm(swarmId: string): SwarmRecord | null {
    const row = this.#db.prepare("SELECT * FROM swarms WHERE id = ?").get(swarmId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;

    const agentRows = this.#db
      .prepare("SELECT * FROM agent_nodes WHERE swarm_id = ? ORDER BY role_index ASC")
      .all(swarmId) as Array<Record<string, unknown>>;

    return {
      id: String(row.id),
      preset_id: row.preset_id === null ? null : String(row.preset_id),
      title: String(row.title),
      prompt: String(row.prompt),
      vm_count: Number(row.vm_count) === 2 ? 2 : 4,
      model: String(row.model),
      inference: parseJsonObject<NonNullable<SwarmRecord["inference"]>>(row.inference_json),
      status: String(row.status) as SwarmStatus,
      execution_mode: String(row.execution_mode) as ExecutionMode,
      fallback_reason: row.fallback_reason === null ? null : String(row.fallback_reason),
      parent_sandbox_id: row.parent_sandbox_id === null ? null : String(row.parent_sandbox_id),
      boot_ms: toNullableNumber(row.boot_ms),
      seed_ms: toNullableNumber(row.seed_ms),
      fork_ms: toNullableNumber(row.fork_ms),
      fork_timing: parseJsonArray<ServerTimingPhase>(row.fork_timing_json),
      total_ms: toNullableNumber(row.total_ms),
      cleanup_ms: toNullableNumber(row.cleanup_ms),
      sandboxes_total: Number(row.sandboxes_total ?? 0),
      sandboxes_cleaned: Number(row.sandboxes_cleaned ?? 0),
      tests_passed: Number(row.tests_passed ?? 0),
      tests_total: Number(row.tests_total ?? 0),
      exploits_blocked: Number(row.exploits_blocked ?? 0),
      exploits_total: Number(row.exploits_total ?? 0),
      egress_blocked: Boolean(row.egress_blocked),
      speedup_x: toNullableNumber(row.speedup_x),
      ops_per_sec: toNullableNumber(row.ops_per_sec),
      cost_usd: Number(row.cost_usd ?? 0),
      prompt_tokens: Number(row.prompt_tokens ?? 0),
      completion_tokens: Number(row.completion_tokens ?? 0),
      source_code: String(row.source_code),
      test_code: String(row.test_code),
      redteam_code: String(row.redteam_code),
      bench_code: String(row.bench_code),
      patched_code: row.patched_code === null ? null : String(row.patched_code),
      diff_text: row.diff_text === null ? null : String(row.diff_text),
      diff_additions: Number(row.diff_additions ?? 0),
      diff_deletions: Number(row.diff_deletions ?? 0),
      patch_sha256: row.patch_sha256 === null ? null : String(row.patch_sha256),
      redteam_matrix: parseJsonArray<ExploitCheck>(row.redteam_matrix_json),
      benchmark: parseJsonObject<BenchmarkMetrics>(row.benchmark_json),
      error_message: row.error_message === null ? null : String(row.error_message),
      demo_mode: Boolean(row.demo_mode),
      created_at: String(row.created_at),
      finished_at: row.finished_at === null ? null : String(row.finished_at),
      agents: agentRows.map(hydrateAgent),
    };
  }

  listSwarms(limit = 30): SwarmSummary[] {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.#db
      .prepare(`
        SELECT
          id, preset_id, title, vm_count, status, execution_mode,
          boot_ms, fork_ms, total_ms, tests_passed, tests_total,
          exploits_blocked, exploits_total, egress_blocked,
          speedup_x, ops_per_sec, cost_usd, diff_additions, diff_deletions,
          demo_mode, created_at, finished_at
        FROM swarms
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(safeLimit) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row.id),
      preset_id: row.preset_id === null ? null : String(row.preset_id),
      title: String(row.title),
      vm_count: Number(row.vm_count) === 2 ? 2 : 4,
      status: String(row.status) as SwarmStatus,
      execution_mode: String(row.execution_mode) as ExecutionMode,
      boot_ms: toNullableNumber(row.boot_ms),
      fork_ms: toNullableNumber(row.fork_ms),
      total_ms: toNullableNumber(row.total_ms),
      tests_passed: Number(row.tests_passed ?? 0),
      tests_total: Number(row.tests_total ?? 0),
      exploits_blocked: Number(row.exploits_blocked ?? 0),
      exploits_total: Number(row.exploits_total ?? 0),
      egress_blocked: Boolean(row.egress_blocked),
      speedup_x: toNullableNumber(row.speedup_x),
      ops_per_sec: toNullableNumber(row.ops_per_sec),
      cost_usd: Number(row.cost_usd ?? 0),
      diff_additions: Number(row.diff_additions ?? 0),
      diff_deletions: Number(row.diff_deletions ?? 0),
      demo_mode: Boolean(row.demo_mode),
      created_at: String(row.created_at),
      finished_at: row.finished_at === null ? null : String(row.finished_at),
    }));
  }

  deleteSwarm(swarmId: string): boolean {
    const res = this.#db.prepare("DELETE FROM swarms WHERE id = ?").run(swarmId);
    return Number(res.changes) > 0;
  }

  getStats(): SwarmStats {
    const agg = this.#db
      .prepare(`
        SELECT
          COUNT(*) AS total_swarms,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_swarms,
          AVG(boot_ms) AS avg_boot_ms,
          AVG(fork_ms) AS avg_fork_ms,
          MIN(fork_ms) AS fastest_fork_ms,
          COALESCE(SUM(exploits_blocked), 0) AS total_exploits_blocked,
          AVG(CASE WHEN cost_usd > 0 THEN cost_usd END) AS avg_cost_usd
        FROM swarms
      `)
      .get() as Record<string, unknown>;

    return {
      total_swarms: Number(agg.total_swarms ?? 0),
      completed_swarms: Number(agg.completed_swarms ?? 0),
      avg_boot_ms: toNullableRounded(agg.avg_boot_ms),
      avg_fork_ms: toNullableRounded(agg.avg_fork_ms),
      fastest_fork_ms: toNullableRounded(agg.fastest_fork_ms),
      total_exploits_blocked: Number(agg.total_exploits_blocked ?? 0),
      avg_cost_usd: agg.avg_cost_usd == null ? null : Math.round(Number(agg.avg_cost_usd) * 1_000_000) / 1_000_000,
    };
  }

  markInterruptedSwarms(): number {
    const now = new Date().toISOString();
    const res = this.#db
      .prepare(`
        UPDATE swarms
        SET status = 'failed',
            error_message = COALESCE(error_message, 'Service restarted while swarm was active'),
            finished_at = COALESCE(finished_at, ?)
        WHERE status IN ('booting', 'forking', 'running', 'synthesizing')
      `)
      .run(now);
    return Number(res.changes);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best-effort WAL checkpoint on shutdown.
    }
    this.#db.close();
  }
}

function hydrateAgent(row: Record<string, unknown>): AgentNodeRecord {
  return {
    id: String(row.id),
    swarm_id: String(row.swarm_id),
    role: String(row.role) as AgentRole,
    role_index: Number(row.role_index),
    label: String(row.label),
    subtitle: String(row.subtitle),
    sandbox_id: row.sandbox_id === null ? null : String(row.sandbox_id),
    status: String(row.status) as AgentStatus,
    attempt: Number(row.attempt ?? 1),
    max_attempts: Number(row.max_attempts ?? 2),
    infer_ms: toNullableNumber(row.infer_ms),
    exec_ms: toNullableNumber(row.exec_ms),
    total_ms: toNullableNumber(row.total_ms),
    exit_code: row.exit_code === null ? null : Number(row.exit_code),
    prompt_tokens: row.prompt_tokens === null ? null : Number(row.prompt_tokens),
    completion_tokens: row.completion_tokens === null ? null : Number(row.completion_tokens),
    headline_metric: row.headline_metric === null ? null : String(row.headline_metric),
    summary_text: row.summary_text === null ? null : String(row.summary_text),
    candidate_code: row.candidate_code === null ? null : String(row.candidate_code),
    diff_text: row.diff_text === null ? null : String(row.diff_text),
    diff_additions: Number(row.diff_additions ?? 0),
    diff_deletions: Number(row.diff_deletions ?? 0),
    checks: parseJsonArray<ExploitCheck>(row.checks_json),
    benchmark: parseJsonObject<BenchmarkMetrics>(row.benchmark_json),
    stdout: String(row.stdout ?? ""),
    stderr: String(row.stderr ?? ""),
    logs: parseJsonArray<AgentLogEntry>(row.logs_json),
    error_message: row.error_message === null ? null : String(row.error_message),
    started_at: row.started_at === null ? null : String(row.started_at),
    finished_at: row.finished_at === null ? null : String(row.finished_at),
  };
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function toNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function toNullableRounded(val: unknown): number | null {
  const num = toNullableNumber(val);
  return num === null ? null : Math.round(num * 100) / 100;
}
