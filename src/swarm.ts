import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { B3IQError, estimateSwarmCostUsd } from "./b3iq.ts";
import type { B3IQClient, ChatCompletionResult, ChatMessage, SandboxInfo } from "./b3iq.ts";
import type { AppConfig } from "./config.ts";
import type { SwarmDB } from "./db.ts";
import { createUnifiedDiff } from "./diff.ts";
import type {
  AgentLogEntry,
  AgentNodeRecord,
  AgentRole,
  BenchmarkMetrics,
  CreateSwarmInput,
  ExecutionMode,
  ExploitCheck,
  ServerTimingPhase,
  SwarmEvent,
  SwarmEventType,
  SwarmRecord,
} from "./types.ts";

const WORKSPACE_DIR = "/workspace/swarm";
const MAX_BUILDER_ATTEMPTS = 2;

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function errorMessage(err: unknown): string {
  if (err instanceof B3IQError && err.status !== null) return `${err.code} (HTTP ${err.status}): ${err.detail}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

export function shouldFallbackToParallelCreate(err: unknown): boolean {
  if (!(err instanceof B3IQError)) return false;
  if (err.status === 404 || err.status === 501) return true;
  if (err.status === 409 && err.code.includes("fork")) return true;
  return false;
}

export function parseConcurrencySlots(err: unknown): number | null {
  if (!(err instanceof B3IQError) || err.status !== 429) return null;
  if (!err.code.includes("concurrency") && !err.code.includes("limit") && !/limit of \d+/i.test(err.detail)) {
    return null;
  }
  const match = err.detail.match(/already has (\d+) sandboxes.*?limit of (\d+)/i);
  if (match) {
    const current = Number.parseInt(match[1], 10);
    const limit = Number.parseInt(match[2], 10);
    return Math.max(1, limit - current);
  }
  return 1;
}

export function extractCodeFromCompletion(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Model returned an empty completion");
  }
  const fenceRegex = /```(?:[a-zA-Z0-9_+-]*)?\r?\n([\s\S]*?)```/g;
  let best = "";
  let match: RegExpExecArray | null = fenceRegex.exec(trimmed);
  while (match !== null) {
    const candidate = match[1].trimEnd();
    if (candidate.length > best.length) best = candidate;
    match = fenceRegex.exec(trimmed);
  }
  if (best.trim().length > 0) {
    return `${best.trimEnd()}\n`;
  }
  const stripped = trimmed.replace(/^```[a-zA-Z0-9_+-]*\r?\n?/, "").replace(/\r?\n?```$/, "").trimEnd();
  if (!stripped) {
    throw new Error("Model completion contained no usable Python source code");
  }
  return `${stripped}\n`;
}

export function parseUnittestSummary(stdout: string, stderr: string): {
  passed: number;
  total: number;
  failed: number;
} {
  const combined = `${stdout}\n${stderr}`;
  const ranMatch = combined.match(/Ran\s+(\d+)\s+tests?\s+in/i);
  const total = ranMatch ? Number.parseInt(ranMatch[1], 10) : 0;
  let failed = 0;
  const failMatch = combined.match(/failures=(\d+)/i);
  const errMatch = combined.match(/errors=(\d+)/i);
  if (failMatch) failed += Number.parseInt(failMatch[1], 10);
  if (errMatch) failed += Number.parseInt(errMatch[1], 10);
  if (failed === 0 && /FAILED\b/.test(combined) && total > 0) {
    failed = 1;
  }
  const passed = Math.max(0, total - failed);
  return { passed, total, failed };
}

export function parseRedTeamOutput(stdout: string): {
  checks: ExploitCheck[];
  egress_blocked: boolean;
} | null {
  const lines = stdout.split(/\r?\n/).reverse();
  for (const line of lines) {
    const idx = line.indexOf("REDTEAM_JSON:");
    if (idx !== -1) {
      try {
        const parsed = JSON.parse(line.slice(idx + "REDTEAM_JSON:".length)) as {
          checks?: ExploitCheck[];
          egress_blocked?: boolean;
        };
        if (Array.isArray(parsed.checks)) {
          return {
            checks: parsed.checks,
            egress_blocked: Boolean(parsed.egress_blocked),
          };
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function parseBenchOutput(stdout: string): BenchmarkMetrics | null {
  const lines = stdout.split(/\r?\n/).reverse();
  for (const line of lines) {
    const idx = line.indexOf("BENCH_JSON:");
    if (idx !== -1) {
      try {
        const parsed = JSON.parse(line.slice(idx + "BENCH_JSON:".length)) as BenchmarkMetrics;
        if (typeof parsed.ops_per_sec === "number" && Number.isFinite(parsed.ops_per_sec)) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function formatOpsCompact(ops: number): string {
  if (ops >= 1_000_000) return `${(ops / 1_000_000).toFixed(2)}M ops/s`;
  if (ops >= 10_000) return `${Math.round(ops / 1_000)}k ops/s`;
  if (ops >= 1_000) return `${(ops / 1_000).toFixed(1)}k ops/s`;
  return `${Math.round(ops)} ops/s`;
}

class AsyncSemaphore {
  #permits: number;
  readonly #waiters: Array<() => void> = [];

  constructor(permits: number) {
    this.#permits = Math.max(1, permits);
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#permits > 0) {
      this.#permits -= 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.#waiters.indexOf(wake);
        if (idx >= 0) this.#waiters.splice(idx, 1);
        reject(signal?.reason ?? new Error("Aborted"));
      };
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(wake);
    });
  }

  release(): void {
    const next = this.#waiters.shift();
    if (next) next();
    else this.#permits += 1;
  }
}

interface RoleDefinition {
  role: AgentRole;
  label: string;
  subtitle: string;
}

const ROLES_4VM: readonly RoleDefinition[] = [
  { role: "architect", label: "Architect", subtitle: "Threat model & baseline audit" },
  { role: "builder", label: "Builder", subtitle: "Hardened fix + unit suite" },
  { role: "red_teamer", label: "Red-Teamer", subtitle: "Live exploits · egress: deny" },
  { role: "benchmarker", label: "Benchmarker", subtitle: "Throughput & signed diff" },
];

const ROLES_2VM: readonly RoleDefinition[] = [
  { role: "builder", label: "Builder", subtitle: "Hardened fix + unit suite" },
  { role: "red_teamer", label: "Red-Teamer", subtitle: "Exploits, bench & diff" },
];

export class SwarmEngine {
  readonly #config: AppConfig;
  readonly #db: SwarmDB;
  readonly #b3iq: B3IQClient;
  readonly #bus = new EventEmitter();
  readonly #activeSandboxes = new Set<string>();
  readonly #runningControllers = new Map<string, AbortController>();
  readonly #inFlightPromises = new Map<string, Promise<SwarmRecord>>();

  constructor(config: AppConfig, db: SwarmDB, b3iq: B3IQClient) {
    this.#config = config;
    this.#db = db;
    this.#b3iq = b3iq;
    this.#bus.setMaxListeners(200);
  }

  get activeSandboxCount(): number {
    return this.#activeSandboxes.size;
  }

  get runningSwarmCount(): number {
    return this.#runningControllers.size;
  }

  isSwarmRunning(swarmId: string): boolean {
    return this.#runningControllers.has(swarmId);
  }

  subscribe(swarmId: string, listener: (event: SwarmEvent) => void): () => void {
    const channel = `swarm:${swarmId}`;
    this.#bus.on(channel, listener);
    return () => {
      this.#bus.off(channel, listener);
    };
  }

  #emit(swarmId: string, type: SwarmEventType, payload: Record<string, unknown>): void {
    const event: SwarmEvent = {
      type,
      swarm_id: swarmId,
      ts: new Date().toISOString(),
      payload,
    };
    this.#bus.emit(`swarm:${swarmId}`, event);
  }

  launchSwarm(input: CreateSwarmInput): { swarm: SwarmRecord; completion: Promise<SwarmRecord> } {
    const swarmId = `swm_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const roleDefs = input.vm_count === 2 ? ROLES_2VM : ROLES_4VM;

    const agents: AgentNodeRecord[] = roleDefs.map((def, idx) => ({
      id: `agt_${swarmId.slice(4)}_${def.role}`,
      swarm_id: swarmId,
      role: def.role,
      role_index: idx,
      label: def.label,
      subtitle: def.subtitle,
      sandbox_id: null,
      status: "queued",
      attempt: 1,
      max_attempts: def.role === "builder" ? MAX_BUILDER_ATTEMPTS : 1,
      infer_ms: null,
      exec_ms: null,
      total_ms: null,
      exit_code: null,
      prompt_tokens: null,
      completion_tokens: null,
      headline_metric: null,
      summary_text: null,
      candidate_code: null,
      diff_text: null,
      diff_additions: 0,
      diff_deletions: 0,
      checks: [],
      benchmark: null,
      stdout: "",
      stderr: "",
      logs: [],
      error_message: null,
      started_at: null,
      finished_at: null,
    }));

    const swarm: SwarmRecord = {
      id: swarmId,
      preset_id: input.preset_id,
      title: input.title,
      prompt: input.prompt,
      vm_count: input.vm_count,
      model: this.#config.model,
      status: "booting",
      execution_mode: "pending",
      fallback_reason: null,
      parent_sandbox_id: null,
      boot_ms: null,
      seed_ms: null,
      fork_ms: null,
      fork_timing: [],
      total_ms: null,
      cleanup_ms: null,
      sandboxes_total: 0,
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
      source_code: input.source_code,
      test_code: input.test_code,
      redteam_code: input.redteam_code,
      bench_code: input.bench_code,
      patched_code: null,
      diff_text: null,
      diff_additions: 0,
      diff_deletions: 0,
      patch_sha256: null,
      redteam_matrix: [],
      benchmark: null,
      error_message: null,
      demo_mode: this.#config.demoMode,
      created_at: now,
      finished_at: null,
      agents,
    };

    this.#db.createSwarm(swarm);

    const controller = new AbortController();
    this.#runningControllers.set(swarmId, controller);

    const completion = this.#runSwarm(swarm, controller.signal)
      .catch((err) => {
        const msg = errorMessage(err);
        const finishedAt = new Date().toISOString();
        this.#db.updateSwarm(swarmId, {
          status: "failed",
          error_message: msg,
          finished_at: finishedAt,
        });
        this.#emit(swarmId, "swarm_error", { error: msg });
        return this.#db.getSwarm(swarmId) ?? swarm;
      })
      .finally(() => {
        this.#runningControllers.delete(swarmId);
        this.#inFlightPromises.delete(swarmId);
      });

    this.#inFlightPromises.set(swarmId, completion);
    return { swarm, completion };
  }

  async waitForSwarm(swarmId: string): Promise<SwarmRecord | null> {
    const inFlight = this.#inFlightPromises.get(swarmId);
    if (inFlight) return await inFlight;
    return this.#db.getSwarm(swarmId);
  }

  async shutdown(): Promise<void> {
    for (const controller of this.#runningControllers.values()) {
      controller.abort(new Error("Service shutting down (SIGTERM)"));
    }
    if (this.#inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.#inFlightPromises.values()]),
        new Promise((resolve) => setTimeout(resolve, 4000)),
      ]);
    }
    const lingering = [...this.#activeSandboxes];
    if (lingering.length > 0) {
      await Promise.allSettled(
        lingering.map(async (id) => {
          try {
            await this.#b3iq.deleteSandbox(id);
          } finally {
            this.#activeSandboxes.delete(id);
          }
        }),
      );
    }
  }

  async #chatWithRetry(
    inferSemaphore: AsyncSemaphore,
    messages: ChatMessage[],
    temperature: number,
    maxTokens: number,
    signal: AbortSignal,
  ) {
    let lastErr: unknown;
    for (let retry = 0; retry < 2; retry += 1) {
      await inferSemaphore.acquire(signal);
      try {
        return await this.#b3iq.chatCompletion({
          model: this.#config.model,
          messages,
          temperature,
          max_tokens: maxTokens,
          signal,
        });
      } catch (err) {
        lastErr = err;
        const retryable = err instanceof B3IQError && (err.status === 429 || err.status === 503 || err.status === 502);
        if (!retryable || retry === 1) throw err;
        await new Promise((r) => setTimeout(r, 600 * (retry + 1)));
      } finally {
        inferSemaphore.release();
      }
    }
    throw lastErr;
  }

  async #seedWorkspace(sandboxId: string, swarm: SwarmRecord, signal: AbortSignal): Promise<void> {
    await Promise.all([
      this.#b3iq.writeFile(sandboxId, `${WORKSPACE_DIR}/service.py`, swarm.source_code, signal),
      this.#b3iq.writeFile(sandboxId, `${WORKSPACE_DIR}/baseline_service.py`, swarm.source_code, signal),
      this.#b3iq.writeFile(sandboxId, `${WORKSPACE_DIR}/tests.py`, swarm.test_code, signal),
      this.#b3iq.writeFile(sandboxId, `${WORKSPACE_DIR}/redteam.py`, swarm.redteam_code, signal),
      this.#b3iq.writeFile(sandboxId, `${WORKSPACE_DIR}/bench.py`, swarm.bench_code, signal),
    ]);
  }

  async #runSwarm(swarm: SwarmRecord, signal: AbortSignal): Promise<SwarmRecord> {
    const swarmStart = performance.now();
    const createdSandboxIds: string[] = [];
    let waveTotalCount = 0;
    let waveCleanedCount = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;

    const metadataBase: Record<string, string> = {
      "swarm.id": swarm.id,
      "b3os.item": "sandbox/swarm",
      ...(this.#config.selfSandboxId ? { head: this.#config.selfSandboxId } : {}),
    };

    const inferSemaphore = new AsyncSemaphore(3);
    const inference: NonNullable<SwarmRecord["inference"]> = {
      verified: false, models: [], alias_fallbacks: 0, roles: [],
    };
    const recordCompletion = (role: "architect" | "builder", result: ChatCompletionResult) => {
      if (swarm.demo_mode || !result.wire_model) return;
      if (!inference.roles.includes(role)) inference.roles.push(role);
      if (!inference.models.includes(result.model)) inference.models.push(result.model);
      if (result.wire_model !== swarm.model) inference.alias_fallbacks++;
    };

    const logAgent = (agent: AgentNodeRecord, stream: AgentLogEntry["stream"], text: string) => {
      if (!text) return;
      const entry: AgentLogEntry = { ts: new Date().toISOString(), stream, text };
      agent.logs.push(entry);
      this.#emit(swarm.id, "agent_log", {
        agent_id: agent.id,
        role: agent.role,
        entry,
      });
    };

    const persistAgent = (agent: AgentNodeRecord) => {
      this.#db.updateAgent(agent.id, {
        sandbox_id: agent.sandbox_id,
        status: agent.status,
        attempt: agent.attempt,
        infer_ms: agent.infer_ms,
        exec_ms: agent.exec_ms,
        total_ms: agent.total_ms,
        exit_code: agent.exit_code,
        prompt_tokens: agent.prompt_tokens,
        completion_tokens: agent.completion_tokens,
        headline_metric: agent.headline_metric,
        summary_text: agent.summary_text,
        candidate_code: agent.candidate_code,
        diff_text: agent.diff_text,
        diff_additions: agent.diff_additions,
        diff_deletions: agent.diff_deletions,
        checks: agent.checks,
        benchmark: agent.benchmark,
        stdout: agent.stdout,
        stderr: agent.stderr,
        logs: agent.logs,
        error_message: agent.error_message,
        started_at: agent.started_at,
        finished_at: agent.finished_at,
      });
    };

    try {
      // ── Phase 1: Boot Parent Snapshot microVM with egress: deny ─────────────
      let parentSandbox: SandboxInfo;
      let bootMs: number;
      let forkableSupported = true;

      try {
        const booted = await this.#b3iq.createSandbox(
          {
            template: this.#config.sandboxTemplate,
            vcpu: this.#config.sandboxVcpu,
            memory_mib: this.#config.sandboxMemoryMib,
            timeout_s: this.#config.sandboxTimeoutS,
            forkable: true,
            egress: { mode: "deny" },
            metadata: { ...metadataBase, role: "parent" },
          },
          signal,
        );
        parentSandbox = booted.sandbox;
        bootMs = booted.duration_ms;
      } catch (err) {
        if (err instanceof B3IQError && (err.status === 400 || err.status === 422)) {
          forkableSupported = false;
          const booted = await this.#b3iq.createSandbox(
            {
              template: this.#config.sandboxTemplate,
              vcpu: this.#config.sandboxVcpu,
              memory_mib: this.#config.sandboxMemoryMib,
              timeout_s: this.#config.sandboxTimeoutS,
              egress: { mode: "deny" },
              metadata: { ...metadataBase, role: "parent" },
            },
            signal,
          );
          parentSandbox = booted.sandbox;
          bootMs = booted.duration_ms;
        } else {
          throw err;
        }
      }

      createdSandboxIds.push(parentSandbox.id);
      this.#activeSandboxes.add(parentSandbox.id);

      const seedStart = performance.now();
      await this.#seedWorkspace(parentSandbox.id, swarm, signal);
      const seedMs = roundMs(performance.now() - seedStart);

      this.#db.updateSwarm(swarm.id, {
        status: "forking",
        parent_sandbox_id: parentSandbox.id,
        boot_ms: bootMs,
        seed_ms: seedMs,
        sandboxes_total: createdSandboxIds.length,
      });

      this.#emit(swarm.id, "parent_booted", {
        parent_sandbox_id: parentSandbox.id,
        boot_ms: bootMs,
        seed_ms: seedMs,
        active_vms: this.activeSandboxCount,
      });

      // ── Phase 2: COW Fork N Specialist MicroVMs (with automatic 429 wave fallback) ──
      let forkedSandboxes: SandboxInfo[] = [];
      let forkMs: number | null = null;
      let forkTiming: ServerTimingPhase[] = [];
      let executionMode: ExecutionMode = this.#config.demoMode ? "demo" : "cow_fork";
      let fallbackReason: string | null = null;
      let waveSemaphore: AsyncSemaphore | null = null;

      if (forkableSupported) {
        try {
          const forked = await this.#b3iq.forkSandbox(
            parentSandbox.id,
            swarm.vm_count,
            { ...metadataBase, role: "specialist" },
            signal,
          );
          forkedSandboxes = forked.sandboxes;
          forkMs = forked.duration_ms;
          forkTiming = forked.server_timing;
        } catch (err) {
          const slots = parseConcurrencySlots(err);
          if (slots !== null) {
            executionMode = "wave_microvm";
            waveSemaphore = new AsyncSemaphore(slots);
            fallbackReason = `Org concurrency cap detected (${err instanceof B3IQError ? err.detail : "429"}); running specialist microVMs in clean waves of ${slots}`;
          } else if (shouldFallbackToParallelCreate(err)) {
            executionMode = "parallel_create";
            fallbackReason = errorMessage(err);
            const fallbackStart = performance.now();
            forkedSandboxes = await Promise.all(
              swarm.agents.map(async (agt) => {
                const created = await this.#b3iq.createSandbox(
                  {
                    template: this.#config.sandboxTemplate,
                    vcpu: this.#config.sandboxVcpu,
                    memory_mib: this.#config.sandboxMemoryMib,
                    timeout_s: this.#config.sandboxTimeoutS,
                    egress: { mode: "deny" },
                    metadata: { ...metadataBase, role: agt.role },
                  },
                  signal,
                );
                createdSandboxIds.push(created.sandbox.id);
                this.#activeSandboxes.add(created.sandbox.id);
                await this.#seedWorkspace(created.sandbox.id, swarm, signal);
                return created.sandbox;
              }),
            );
            forkMs = roundMs(performance.now() - fallbackStart);
          } else {
            throw err;
          }
        }
      } else {
        executionMode = "parallel_create";
        fallbackReason = "Sandbox node does not support forkable=true; provisioned parallel egress-deny VMs";
        const fallbackStart = performance.now();
        forkedSandboxes = await Promise.all(
          swarm.agents.map(async (agt) => {
            const created = await this.#b3iq.createSandbox(
              {
                template: this.#config.sandboxTemplate,
                vcpu: this.#config.sandboxVcpu,
                memory_mib: this.#config.sandboxMemoryMib,
                timeout_s: this.#config.sandboxTimeoutS,
                egress: { mode: "deny" },
                metadata: { ...metadataBase, role: agt.role },
              },
              signal,
            );
            createdSandboxIds.push(created.sandbox.id);
            this.#activeSandboxes.add(created.sandbox.id);
            await this.#seedWorkspace(created.sandbox.id, swarm, signal);
            return created.sandbox;
          }),
        );
        forkMs = roundMs(performance.now() - fallbackStart);
      }

      for (const sbx of forkedSandboxes) {
        if (!createdSandboxIds.includes(sbx.id)) createdSandboxIds.push(sbx.id);
        this.#activeSandboxes.add(sbx.id);
      }

      const forkTimestamp = new Date().toISOString();
      this.#db.updateSwarm(swarm.id, {
        status: "running",
        execution_mode: executionMode,
        fallback_reason: fallbackReason,
        fork_ms: forkMs,
        fork_timing: forkTiming,
        sandboxes_total: createdSandboxIds.length,
      });

      const assignedAgents = swarm.agents.map((agent, i) => {
        const sbx = forkedSandboxes[i];
        agent.sandbox_id = sbx?.id ?? null;
        agent.status = "forked";
        agent.started_at = forkTimestamp;
        agent.logs.push({
          ts: forkTimestamp,
          stream: "system",
          text: waveSemaphore
            ? `Queued for Wave MicroVM execution from snapshot ${parentSandbox.id} (egress: deny)`
            : executionMode === "parallel_create"
              ? `Booted isolated VM ${sbx.id} in ${forkMs} ms (egress: deny)`
              : `COW-forked ${sbx.id} from ${parentSandbox.id} in ${forkMs} ms (egress: deny)`,
        });
        persistAgent(agent);
        return {
          agent_id: agent.id,
          role: agent.role,
          sandbox_id: agent.sandbox_id,
        };
      });

      this.#emit(swarm.id, "fork_complete", {
        fork_ms: forkMs,
        execution_mode: executionMode,
        fork_timing: forkTiming,
        fallback_reason: fallbackReason,
        agents: assignedAgents,
        active_vms: this.activeSandboxCount,
      });

      // Helper that executes an agent's sandbox work either in its pre-forked VM or a clean wave VM.
      const withAgentSandbox = async <T>(
        agent: AgentNodeRecord,
        fn: (sandboxId: string) => Promise<T>,
      ): Promise<T> => {
        if (agent.sandbox_id && !waveSemaphore) {
          return await fn(agent.sandbox_id);
        }
        const sem = waveSemaphore!;
        await sem.acquire(signal);
        let ephemeralId: string | null = null;
        let usingParentFallback = false;
        try {
          try {
            const forked = await this.#b3iq.forkSandbox(
              parentSandbox.id,
              1,
              { ...metadataBase, role: `wave_${agent.role}` },
              signal,
            );
            ephemeralId = forked.sandboxes[0].id;
            waveTotalCount += 1;
            this.#activeSandboxes.add(ephemeralId);
            if (forkMs === null) {
              forkMs = forked.duration_ms;
              forkTiming = forked.server_timing;
              this.#db.updateSwarm(swarm.id, { fork_ms: forkMs, fork_timing: forkTiming });
            }
          } catch (forkErr) {
            if (forkErr instanceof B3IQError && forkErr.status === 429) {
              try {
                const created = await this.#b3iq.createSandbox(
                  {
                    template: this.#config.sandboxTemplate,
                    vcpu: this.#config.sandboxVcpu,
                    memory_mib: this.#config.sandboxMemoryMib,
                    timeout_s: this.#config.sandboxTimeoutS,
                    egress: { mode: "deny" },
                    metadata: { ...metadataBase, role: `wave_${agent.role}` },
                  },
                  signal,
                );
                ephemeralId = created.sandbox.id;
                waveTotalCount += 1;
                this.#activeSandboxes.add(ephemeralId);
                await this.#seedWorkspace(ephemeralId, swarm, signal);
                if (forkMs === null) {
                  forkMs = created.duration_ms;
                  this.#db.updateSwarm(swarm.id, { fork_ms: forkMs });
                }
              } catch (createErr) {
                if (createErr instanceof B3IQError && createErr.status === 429) {
                  // Strict 1-VM org cap: safely re-seed parent egress-deny microVM for this wave slot.
                  usingParentFallback = true;
                  ephemeralId = parentSandbox.id;
                  await this.#seedWorkspace(parentSandbox.id, swarm, signal);
                  if (forkMs === null) {
                    forkMs = bootMs;
                    this.#db.updateSwarm(swarm.id, { fork_ms: forkMs });
                  }
                } else {
                  throw createErr;
                }
              }
            } else {
              throw forkErr;
            }
          }

          agent.sandbox_id = ephemeralId;
          persistAgent(agent);
          this.#db.updateSwarm(swarm.id, {
            sandboxes_total: createdSandboxIds.length + waveTotalCount,
          });
          logAgent(
            agent,
            "system",
            usingParentFallback
              ? `Running in isolated parent microVM ${ephemeralId} (1-slot org quota; egress: deny)`
              : `Spawned wave microVM ${ephemeralId} (${forkMs} ms · egress: deny)`,
          );
          return await fn(ephemeralId);
        } finally {
          if (ephemeralId && !usingParentFallback) {
            try {
              await this.#b3iq.deleteSandbox(ephemeralId);
              waveCleanedCount += 1;
            } catch {
              // best-effort teardown
            } finally {
              this.#activeSandboxes.delete(ephemeralId);
            }
          }
          sem.release();
        }
      };

      const findAgent = (role: AgentRole) => swarm.agents.find((a) => a.role === role) ?? null;
      const architectAgent = findAgent("architect");
      const builderAgent = findAgent("builder")!;
      const redTeamAgent = findAgent("red_teamer")!;
      const benchAgent = findAgent("benchmarker");

      // ── Phase 3A: Architect + Builder run in parallel right after fork ──────
      let architectBrief = "";
      let baselineVulnCount = 0;

      const runArchitect = async (): Promise<void> => {
        if (!architectAgent) return;
        const t0 = performance.now();
        architectAgent.status = "running";
        architectAgent.started_at = new Date().toISOString();
        persistAgent(architectAgent);
        this.#emit(swarm.id, "agent_started", {
          agent_id: architectAgent.id,
          role: architectAgent.role,
          sandbox_id: architectAgent.sandbox_id,
          status: "running",
        });

        try {
          // 1. Live baseline exploit probe in Architect's isolated microVM + LLM threat model in parallel
          const [baselineExec, llmRes] = await Promise.all([
            withAgentSandbox(architectAgent, async (sbxId) => {
              logAgent(architectAgent, "system", "$ python3 redteam.py  # auditing unpatched baseline");
              return await this.#b3iq.execCommand(sbxId, ["python3", "redteam.py"], {
                cwd: WORKSPACE_DIR,
                timeoutMs: this.#config.execTimeoutMs,
                signal,
                onStdout: (chunk) => {
                  architectAgent.stdout += chunk;
                  logAgent(architectAgent, "stdout", chunk);
                },
                onStderr: (chunk) => {
                  architectAgent.stderr += chunk;
                  logAgent(architectAgent, "stderr", chunk);
                },
              });
            }),
            this.#chatWithRetry(
              inferSemaphore,
              [
                {
                  role: "system",
                  content:
                    "You are the Architect agent in a Firecracker microVM engineering swarm. Produce a crisp, concrete 3-bullet root-cause audit and surgical patch plan (under 110 words total, no fluff).",
                },
                {
                  role: "user",
                  content: `Mission: ${swarm.title}\nGoal: ${swarm.prompt}\n\nTarget \`service.py\`:\n\`\`\`python\n${swarm.source_code.trimEnd()}\n\`\`\`\n\nTest suite:\n\`\`\`python\n${swarm.test_code.trimEnd()}\n\`\`\``,
                },
              ],
              0.2,
              420,
              signal,
            ),
          ]);

          recordCompletion("architect", llmRes);
          architectBrief = llmRes.content.trim();
          architectAgent.infer_ms = llmRes.duration_ms;
          architectAgent.exec_ms = baselineExec.duration_ms;
          architectAgent.exit_code = baselineExec.exit_code;
          architectAgent.prompt_tokens = llmRes.prompt_tokens;
          architectAgent.completion_tokens = llmRes.completion_tokens;
          totalPromptTokens += llmRes.prompt_tokens ?? 0;
          totalCompletionTokens += llmRes.completion_tokens ?? 0;

          const parsedBase = parseRedTeamOutput(baselineExec.stdout);
          if (parsedBase) {
            architectAgent.checks = parsedBase.checks;
            baselineVulnCount = parsedBase.checks.filter(
              (c) => c.category !== "egress" && !c.patched_blocked,
            ).length;
          }

          architectAgent.summary_text = architectBrief;
          architectAgent.headline_metric =
            baselineVulnCount > 0
              ? `${baselineVulnCount} live flaws mapped`
              : `Audit complete · ${Math.round(llmRes.duration_ms)} ms`;
          architectAgent.status = "passed";
          architectAgent.total_ms = roundMs(performance.now() - t0);
          architectAgent.finished_at = new Date().toISOString();
          logAgent(architectAgent, "verdict", `Threat model ready (${llmRes.duration_ms} ms):\n${architectBrief}`);
          persistAgent(architectAgent);
          this.#emit(swarm.id, "agent_done", { agent: architectAgent });
        } catch (err) {
          architectAgent.status = "failed";
          architectAgent.error_message = errorMessage(err);
          architectAgent.total_ms = roundMs(performance.now() - t0);
          architectAgent.finished_at = new Date().toISOString();
          logAgent(architectAgent, "verdict", `ERROR: ${architectAgent.error_message}`);
          persistAgent(architectAgent);
          this.#emit(swarm.id, "agent_done", { agent: architectAgent });
        }
      };

      let verifiedCode: string | null = null;
      let testsPassed = 0;
      let testsTotal = 0;

      const runBuilder = async (): Promise<void> => {
        const t0 = performance.now();
        builderAgent.status = "running";
        builderAgent.started_at = new Date().toISOString();
        persistAgent(builderAgent);
        this.#emit(swarm.id, "agent_started", {
          agent_id: builderAgent.id,
          role: builderAgent.role,
          sandbox_id: builderAgent.sandbox_id,
          status: "running",
        });

        const baseMessages: ChatMessage[] = [
          {
            role: "system",
            content: [
              "You are the Builder agent in a Firecracker microVM swarm.",
              "Write a hardened, high-performance Python 3.12 standard-library-only replacement for `service.py`.",
              "Preserve every public function/class name and signature required by `tests.py` and `redteam.py`.",
              "Return ONLY the complete corrected `service.py` inside a single ```python fenced code block with zero commentary.",
            ].join("\n"),
          },
          {
            role: "user",
            content: [
              `Mission: ${swarm.title}`,
              `Requirement: ${swarm.prompt}`,
              "",
              "Current `service.py`:",
              "```python",
              swarm.source_code.trimEnd(),
              "```",
              "",
              "Unit test suite `tests.py` (must pass 100%):",
              "```python",
              swarm.test_code.trimEnd(),
              "```",
              "",
              "Security / stress checks `redteam.py` (every app check must pass):",
              "```python",
              swarm.redteam_code.trimEnd(),
              "```",
              "",
              "Output ONLY the full fixed `service.py` in a single ```python code block.",
            ].join("\n"),
          },
        ];

        let messages = baseMessages;
        let totalInferMs = 0;
        let builderPromptTokens = 0;
        let builderCompletionTokens = 0;

        try {
          for (let attempt = 1; attempt <= MAX_BUILDER_ATTEMPTS; attempt += 1) {
            signal.throwIfAborted();
            builderAgent.attempt = attempt;
            builderAgent.status = attempt === 1 ? "running" : "retrying";
            persistAgent(builderAgent);
            logAgent(
              builderAgent,
              "system",
              `Attempt ${attempt}/${MAX_BUILDER_ATTEMPTS}: generating hardened service.py via ${swarm.model}...`,
            );

            const llmRes = await this.#chatWithRetry(inferSemaphore, messages, attempt === 1 ? 0.15 : 0.25, 2400, signal);
            recordCompletion("builder", llmRes);
            totalInferMs = roundMs(totalInferMs + llmRes.duration_ms);
            builderPromptTokens += llmRes.prompt_tokens ?? 0;
            builderCompletionTokens += llmRes.completion_tokens ?? 0;
            totalPromptTokens += llmRes.prompt_tokens ?? 0;
            totalCompletionTokens += llmRes.completion_tokens ?? 0;

            const candidate = extractCodeFromCompletion(llmRes.content);
            const diff = createUnifiedDiff(swarm.source_code, candidate, "service.py");
            builderAgent.infer_ms = totalInferMs;
            builderAgent.prompt_tokens = builderPromptTokens || null;
            builderAgent.completion_tokens = builderCompletionTokens || null;
            builderAgent.candidate_code = candidate;
            builderAgent.diff_text = diff.diff;
            builderAgent.diff_additions = diff.stats.additions;
            builderAgent.diff_deletions = diff.stats.deletions;

            logAgent(
              builderAgent,
              "system",
              `Synthesized patch in ${llmRes.duration_ms} ms (+${diff.stats.additions} / -${diff.stats.deletions} lines). Running unittest suite...`,
            );

            let attemptStdout = "";
            let attemptStderr = "";
            const execRes = await withAgentSandbox(builderAgent, async (sbxId) => {
              await this.#b3iq.writeFile(sbxId, `${WORKSPACE_DIR}/service.py`, candidate, signal);
              return await this.#b3iq.execCommand(sbxId, ["python3", "-m", "unittest", "-v", "tests.py"], {
                cwd: WORKSPACE_DIR,
                timeoutMs: this.#config.execTimeoutMs,
                signal,
                onStdout: (chunk) => {
                  attemptStdout += chunk;
                  builderAgent.stdout += chunk;
                  logAgent(builderAgent, "stdout", chunk);
                },
                onStderr: (chunk) => {
                  attemptStderr += chunk;
                  builderAgent.stderr += chunk;
                  logAgent(builderAgent, "stderr", chunk);
                },
              });
            });

            builderAgent.exec_ms = execRes.duration_ms;
            builderAgent.exit_code = execRes.exit_code;

            const parsedTests = parseUnittestSummary(attemptStdout, attemptStderr);
            testsPassed = parsedTests.passed;
            testsTotal = parsedTests.total;

            if (execRes.exit_code === 0 && !execRes.timed_out) {
              verifiedCode = candidate;
              builderAgent.status = "passed";
              builderAgent.headline_metric = `${parsedTests.passed}/${parsedTests.total || parsedTests.passed} tests ok`;
              builderAgent.summary_text = `Patched service.py (+${diff.stats.additions}/-${diff.stats.deletions}) and passed all ${parsedTests.total} unit tests in ${execRes.duration_ms} ms.`;
              builderAgent.total_ms = roundMs(performance.now() - t0);
              builderAgent.finished_at = new Date().toISOString();
              logAgent(
                builderAgent,
                "verdict",
                `PASSED ${parsedTests.passed}/${parsedTests.total} unit tests in ${execRes.duration_ms} ms`,
              );
              persistAgent(builderAgent);
              this.#emit(swarm.id, "agent_done", { agent: builderAgent });
              return;
            }

            if (attempt < MAX_BUILDER_ATTEMPTS) {
              logAgent(
                builderAgent,
                "retry",
                `Unit suite exited ${execRes.exit_code ?? "timeout"}. Feeding traceback to Attempt 2/${MAX_BUILDER_ATTEMPTS}...`,
              );
              messages = [
                ...baseMessages,
                { role: "assistant", content: `\`\`\`python\n${candidate.trimEnd()}\n\`\`\`` },
                {
                  role: "user",
                  content: `Your patch failed tests.py (exit ${execRes.exit_code ?? "timeout"}):\n${(attemptStderr || attemptStdout).slice(0, 4000)}\nFix every failure and return ONLY the complete corrected \`service.py\` in a \`\`\`python block.`,
                },
              ];
            } else {
              // Even if last test failed, keep candidate so Red-Teamer can still diagnose it honestly.
              verifiedCode = candidate;
              builderAgent.status = "failed";
              builderAgent.error_message = `Tests exited with code ${execRes.exit_code ?? "timeout"}`;
              builderAgent.headline_metric = `${parsedTests.passed}/${parsedTests.total} tests`;
              builderAgent.total_ms = roundMs(performance.now() - t0);
              builderAgent.finished_at = new Date().toISOString();
              logAgent(builderAgent, "verdict", `FAILED: ${builderAgent.error_message}`);
              persistAgent(builderAgent);
              this.#emit(swarm.id, "agent_done", { agent: builderAgent });
            }
          }
        } catch (err) {
          builderAgent.status = "failed";
          builderAgent.error_message = errorMessage(err);
          builderAgent.total_ms = roundMs(performance.now() - t0);
          builderAgent.finished_at = new Date().toISOString();
          logAgent(builderAgent, "verdict", `ERROR: ${builderAgent.error_message}`);
          persistAgent(builderAgent);
          this.#emit(swarm.id, "agent_done", { agent: builderAgent });
        }
      };

      await Promise.all([runArchitect(), runBuilder()]);

      // ── Phase 3B: Red-Teamer + Benchmarker verify Builder's patch in parallel VMs ──
      const patchToVerify = verifiedCode ?? swarm.source_code;
      const results = {
        redteamMatrix: [] as ExploitCheck[],
        egressBlocked: false,
        exploitsBlocked: 0,
        exploitsTotal: 0,
        benchmark: null as BenchmarkMetrics | null,
      };

      const runRedTeamer = async (): Promise<void> => {
        const t0 = performance.now();
        redTeamAgent.status = "running";
        redTeamAgent.started_at = new Date().toISOString();
        persistAgent(redTeamAgent);
        this.#emit(swarm.id, "agent_started", {
          agent_id: redTeamAgent.id,
          role: redTeamAgent.role,
          sandbox_id: redTeamAgent.sandbox_id,
          status: "running",
        });

        try {
          const execRes = await withAgentSandbox(redTeamAgent, async (sbxId) => {
            await this.#b3iq.writeFile(sbxId, `${WORKSPACE_DIR}/service.py`, patchToVerify, signal);
            logAgent(redTeamAgent, "system", "$ python3 redteam.py  # running live exploits inside egress: deny VM");
            const rt = await this.#b3iq.execCommand(sbxId, ["python3", "redteam.py"], {
              cwd: WORKSPACE_DIR,
              timeoutMs: this.#config.execTimeoutMs,
              signal,
              onStdout: (chunk) => {
                redTeamAgent.stdout += chunk;
                logAgent(redTeamAgent, "stdout", chunk);
              },
              onStderr: (chunk) => {
                redTeamAgent.stderr += chunk;
                logAgent(redTeamAgent, "stderr", chunk);
              },
            });

            // In 2-VM compact mode, Red-Teamer also executes bench.py in its clean isolated microVM.
            if (!benchAgent) {
              logAgent(redTeamAgent, "system", "$ python3 bench.py  # profiling throughput vs baseline");
              const benchExec = await this.#b3iq.execCommand(sbxId, ["python3", "bench.py"], {
                cwd: WORKSPACE_DIR,
                timeoutMs: this.#config.execTimeoutMs,
                signal,
                onStdout: (chunk) => {
                  redTeamAgent.stdout += chunk;
                  logAgent(redTeamAgent, "stdout", chunk);
                },
                onStderr: (chunk) => {
                  redTeamAgent.stderr += chunk;
                  logAgent(redTeamAgent, "stderr", chunk);
                },
              });
              results.benchmark = parseBenchOutput(benchExec.stdout);
              redTeamAgent.benchmark = results.benchmark;
            }
            return rt;
          });

          redTeamAgent.exec_ms = execRes.duration_ms;
          redTeamAgent.exit_code = execRes.exit_code;
          const parsed = parseRedTeamOutput(redTeamAgent.stdout);
          if (parsed) {
            results.redteamMatrix = parsed.checks;
            results.egressBlocked = parsed.egress_blocked;
            const appChecks = parsed.checks.filter((c) => c.category !== "egress");
            results.exploitsTotal = appChecks.length;
            results.exploitsBlocked = appChecks.filter((c) => c.patched_blocked).length;
            redTeamAgent.checks = parsed.checks;
          }

          const allBlocked =
            results.exploitsTotal > 0 ? results.exploitsBlocked === results.exploitsTotal : execRes.exit_code === 0;
          redTeamAgent.status = allBlocked ? "passed" : "failed";
          redTeamAgent.headline_metric = `${results.exploitsBlocked}/${results.exploitsTotal} blocked${results.egressBlocked ? " · egress deny" : ""}`;
          redTeamAgent.summary_text = allBlocked
            ? `Verified 0/${results.exploitsTotal} exploits succeeded inside isolated microVM${results.egressBlocked ? " with kernel egress: deny enforced" : ""}.`
            : `${results.exploitsTotal - results.exploitsBlocked} of ${results.exploitsTotal} exploit vectors remain open.`;
          redTeamAgent.total_ms = roundMs(performance.now() - t0);
          redTeamAgent.finished_at = new Date().toISOString();
          logAgent(
            redTeamAgent,
            "verdict",
            allBlocked
              ? `ALL ${results.exploitsBlocked}/${results.exploitsTotal} EXPLOITS BLOCKED · egress_deny=${results.egressBlocked}`
              : `EXPLOITS OPEN: ${results.exploitsBlocked}/${results.exploitsTotal} blocked`,
          );
          persistAgent(redTeamAgent);
          this.#emit(swarm.id, "agent_done", { agent: redTeamAgent });
        } catch (err) {
          redTeamAgent.status = "failed";
          redTeamAgent.error_message = errorMessage(err);
          redTeamAgent.total_ms = roundMs(performance.now() - t0);
          redTeamAgent.finished_at = new Date().toISOString();
          logAgent(redTeamAgent, "verdict", `ERROR: ${redTeamAgent.error_message}`);
          persistAgent(redTeamAgent);
          this.#emit(swarm.id, "agent_done", { agent: redTeamAgent });
        }
      };

      const runBenchmarker = async (): Promise<void> => {
        if (!benchAgent) return;
        const t0 = performance.now();
        benchAgent.status = "running";
        benchAgent.started_at = new Date().toISOString();
        persistAgent(benchAgent);
        this.#emit(swarm.id, "agent_started", {
          agent_id: benchAgent.id,
          role: benchAgent.role,
          sandbox_id: benchAgent.sandbox_id,
          status: "running",
        });

        try {
          const execRes = await withAgentSandbox(benchAgent, async (sbxId) => {
            await this.#b3iq.writeFile(sbxId, `${WORKSPACE_DIR}/service.py`, patchToVerify, signal);
            logAgent(benchAgent, "system", "$ python3 bench.py  # measuring patched vs baseline ops/sec");
            return await this.#b3iq.execCommand(sbxId, ["python3", "bench.py"], {
              cwd: WORKSPACE_DIR,
              timeoutMs: this.#config.execTimeoutMs,
              signal,
              onStdout: (chunk) => {
                benchAgent.stdout += chunk;
                logAgent(benchAgent, "stdout", chunk);
              },
              onStderr: (chunk) => {
                benchAgent.stderr += chunk;
                logAgent(benchAgent, "stderr", chunk);
              },
            });
          });

          benchAgent.exec_ms = execRes.duration_ms;
          benchAgent.exit_code = execRes.exit_code;
          const benchParsed = parseBenchOutput(execRes.stdout);
          results.benchmark = benchParsed;
          benchAgent.benchmark = benchParsed;

          const diff = createUnifiedDiff(swarm.source_code, patchToVerify, "service.py");
          benchAgent.diff_text = diff.diff;
          benchAgent.diff_additions = diff.stats.additions;
          benchAgent.diff_deletions = diff.stats.deletions;

          if (benchParsed) {
            const speedTag =
              benchParsed.speedup_x && benchParsed.speedup_x >= 1.15
                ? ` · ${benchParsed.speedup_x.toFixed(1)}×`
                : ` · p50 ${benchParsed.p50_us}µs`;
            benchAgent.headline_metric = `${formatOpsCompact(benchParsed.ops_per_sec)}${speedTag}`;
            benchAgent.summary_text = `Measured ${Math.round(benchParsed.ops_per_sec).toLocaleString()} ${benchParsed.unit} (p50 ${benchParsed.p50_us}µs, p99 ${benchParsed.p99_us}µs). Diff +${diff.stats.additions}/-${diff.stats.deletions}.`;
          } else {
            benchAgent.headline_metric = `+${diff.stats.additions} −${diff.stats.deletions} diff`;
          }

          benchAgent.status = execRes.exit_code === 0 ? "passed" : "failed";
          benchAgent.total_ms = roundMs(performance.now() - t0);
          benchAgent.finished_at = new Date().toISOString();
          logAgent(
            benchAgent,
            "verdict",
            benchParsed
              ? `VERIFIED · ${formatOpsCompact(benchParsed.ops_per_sec)} (p99 ${benchParsed.p99_us}µs)`
              : `Benchmark exited ${execRes.exit_code}`,
          );
          persistAgent(benchAgent);
          this.#emit(swarm.id, "agent_done", { agent: benchAgent });
        } catch (err) {
          benchAgent.status = "failed";
          benchAgent.error_message = errorMessage(err);
          benchAgent.total_ms = roundMs(performance.now() - t0);
          benchAgent.finished_at = new Date().toISOString();
          logAgent(benchAgent, "verdict", `ERROR: ${benchAgent.error_message}`);
          persistAgent(benchAgent);
          this.#emit(swarm.id, "agent_done", { agent: benchAgent });
        }
      };

      await Promise.all([runRedTeamer(), runBenchmarker()]);

      // ── Phase 4: Synthesize Verified Patch + Cost + Integrity Digest ────────
      const finalDiff = createUnifiedDiff(swarm.source_code, patchToVerify, "service.py");
      const patchSha = crypto.createHash("sha256").update(patchToVerify).digest("hex").slice(0, 12);
      const totalMs = roundMs(performance.now() - swarmStart);
      const activeVmSeconds = ((totalMs / 1000) * (swarm.vm_count + 1));
      const costUsd = estimateSwarmCostUsd({
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        vmSeconds: activeVmSeconds,
      });

      const required = [builderAgent, ...(architectAgent ? [architectAgent] : []), redTeamAgent];
      const failed = required.find((agent) => agent.status !== "passed");
      inference.verified = !failed && inference.roles.includes("builder")
        && (!architectAgent || inference.roles.includes("architect"));

      this.#db.updateSwarm(swarm.id, {
        status: failed ? "failed" : "completed",
        inference,
        total_ms: totalMs,
        tests_passed: testsPassed,
        tests_total: testsTotal,
        exploits_blocked: results.exploitsBlocked,
        exploits_total: results.exploitsTotal,
        egress_blocked: results.egressBlocked,
        speedup_x: results.benchmark?.speedup_x ?? null,
        ops_per_sec: results.benchmark?.ops_per_sec ?? null,
        cost_usd: costUsd,
        prompt_tokens: totalPromptTokens,
        completion_tokens: totalCompletionTokens,
        patched_code: patchToVerify,
        diff_text: finalDiff.diff,
        diff_additions: finalDiff.stats.additions,
        diff_deletions: finalDiff.stats.deletions,
        patch_sha256: patchSha,
        redteam_matrix: results.redteamMatrix,
        benchmark: results.benchmark,
        error_message: failed ? failed.error_message ?? `${failed.label} failed` : null,
        finished_at: new Date().toISOString(),
      });
    } catch (err) {
      const msg = errorMessage(err);
      const finishedAt = new Date().toISOString();
      this.#db.updateSwarm(swarm.id, {
        status: "failed",
        inference: { ...inference, verified: false },
        total_ms: roundMs(performance.now() - swarmStart),
        error_message: msg,
        finished_at: finishedAt,
      });
      for (const agent of swarm.agents) {
        if (agent.status !== "passed" && agent.status !== "failed") {
          agent.status = "failed";
          agent.error_message = msg;
          agent.finished_at = finishedAt;
          persistAgent(agent);
        }
      }
      this.#emit(swarm.id, "swarm_error", { error: msg });
    } finally {
      // ── Guaranteed Teardown: delete every parent & child sandbox ────────────
      const cleanupStart = performance.now();
      let cleanedCount = 0;
      if (createdSandboxIds.length > 0) {
        await Promise.allSettled(
          createdSandboxIds.map(async (sbxId) => {
            try {
              await this.#b3iq.deleteSandbox(sbxId);
              cleanedCount += 1;
            } finally {
              this.#activeSandboxes.delete(sbxId);
            }
          }),
        );
      }
      const cleanupMs = roundMs(performance.now() - cleanupStart);
      const totalSandboxes = createdSandboxIds.length + waveTotalCount;
      const cleanedSandboxes = Math.min(totalSandboxes, cleanedCount + waveCleanedCount);

      this.#db.updateSwarm(swarm.id, {
        cleanup_ms: cleanupMs,
        sandboxes_total: totalSandboxes,
        sandboxes_cleaned: cleanedSandboxes,
      });

      const finalSwarm = this.#db.getSwarm(swarm.id);
      if (finalSwarm) {
        this.#emit(swarm.id, "synthesis_done", {
          swarm: finalSwarm,
          active_vms: this.activeSandboxCount,
        });
      }
    }

    return this.#db.getSwarm(swarm.id) ?? swarm;
  }
}
