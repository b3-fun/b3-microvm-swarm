export type AgentRole = "architect" | "builder" | "red_teamer" | "benchmarker";

export type ExecutionMode = "pending" | "cow_fork" | "wave_microvm" | "parallel_create" | "demo";

export type SwarmStatus = "booting" | "forking" | "running" | "synthesizing" | "completed" | "failed";

export type AgentStatus = "queued" | "forked" | "running" | "retrying" | "passed" | "failed";

export interface ServerTimingPhase {
  name: string;
  dur_ms: number;
}

export interface AgentLogEntry {
  ts: string;
  stream: "system" | "stdout" | "stderr" | "verdict" | "retry";
  text: string;
}

export interface ExploitCheck {
  id: string;
  name: string;
  vector: string;
  category: "security" | "egress" | "concurrency" | "edge";
  baseline_vulnerable: boolean;
  patched_blocked: boolean;
  detail: string;
}

export interface BenchmarkMetrics {
  ops_per_sec: number;
  baseline_ops_per_sec: number | null;
  speedup_x: number | null;
  p50_us: number;
  p99_us: number;
  samples: number;
  unit: string;
}

export interface DiffStats {
  additions: number;
  deletions: number;
  hunks: number;
}

export interface MissionPreset {
  id: string;
  slug: string;
  label: string;
  short_label: string;
  category: string;
  summary: string;
  prompt: string;
  filename: string;
  source_code: string;
  test_code: string;
  redteam_code: string;
  bench_code: string;
}

export interface AgentNodeRecord {
  id: string;
  swarm_id: string;
  role: AgentRole;
  role_index: number;
  label: string;
  subtitle: string;
  sandbox_id: string | null;
  status: AgentStatus;
  attempt: number;
  max_attempts: number;
  infer_ms: number | null;
  exec_ms: number | null;
  total_ms: number | null;
  exit_code: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  headline_metric: string | null;
  summary_text: string | null;
  candidate_code: string | null;
  diff_text: string | null;
  diff_additions: number;
  diff_deletions: number;
  checks: ExploitCheck[];
  benchmark: BenchmarkMetrics | null;
  stdout: string;
  stderr: string;
  logs: AgentLogEntry[];
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface SwarmRecord {
  id: string;
  preset_id: string | null;
  title: string;
  prompt: string;
  vm_count: 2 | 4;
  model: string;
  inference?: {
    verified: boolean;
    models: string[];
    alias_fallbacks: number;
    roles: Array<"architect" | "builder">;
  } | null;
  status: SwarmStatus;
  execution_mode: ExecutionMode;
  fallback_reason: string | null;
  parent_sandbox_id: string | null;
  boot_ms: number | null;
  seed_ms: number | null;
  fork_ms: number | null;
  fork_timing: ServerTimingPhase[];
  total_ms: number | null;
  cleanup_ms: number | null;
  sandboxes_total: number;
  sandboxes_cleaned: number;
  tests_passed: number;
  tests_total: number;
  exploits_blocked: number;
  exploits_total: number;
  egress_blocked: boolean;
  speedup_x: number | null;
  ops_per_sec: number | null;
  cost_usd: number;
  prompt_tokens: number;
  completion_tokens: number;
  source_code: string;
  test_code: string;
  redteam_code: string;
  bench_code: string;
  patched_code: string | null;
  diff_text: string | null;
  diff_additions: number;
  diff_deletions: number;
  patch_sha256: string | null;
  redteam_matrix: ExploitCheck[];
  benchmark: BenchmarkMetrics | null;
  error_message: string | null;
  demo_mode: boolean;
  created_at: string;
  finished_at: string | null;
  agents: AgentNodeRecord[];
}

export interface SwarmSummary {
  id: string;
  preset_id: string | null;
  title: string;
  vm_count: 2 | 4;
  status: SwarmStatus;
  execution_mode: ExecutionMode;
  boot_ms: number | null;
  fork_ms: number | null;
  total_ms: number | null;
  tests_passed: number;
  tests_total: number;
  exploits_blocked: number;
  exploits_total: number;
  egress_blocked: boolean;
  speedup_x: number | null;
  ops_per_sec: number | null;
  cost_usd: number;
  diff_additions: number;
  diff_deletions: number;
  demo_mode: boolean;
  created_at: string;
  finished_at: string | null;
}

export interface SwarmStats {
  total_swarms: number;
  completed_swarms: number;
  avg_boot_ms: number | null;
  avg_fork_ms: number | null;
  fastest_fork_ms: number | null;
  total_exploits_blocked: number;
  avg_cost_usd: number | null;
}

export interface CreateSwarmInput {
  preset_id: string | null;
  title: string;
  prompt: string;
  vm_count: 2 | 4;
  source_code: string;
  test_code: string;
  redteam_code: string;
  bench_code: string;
}

export type SwarmEventType =
  | "snapshot"
  | "parent_booted"
  | "fork_complete"
  | "agent_started"
  | "agent_log"
  | "agent_done"
  | "synthesis_done"
  | "swarm_error";

export interface SwarmEvent {
  type: SwarmEventType;
  swarm_id: string;
  ts: string;
  payload: Record<string, unknown>;
}
