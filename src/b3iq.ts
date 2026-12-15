import { B3IQ, B3IQError, type ClientOptions, parseServerTiming as parseTimingHeader, type ServerTiming } from "@b3iq/sdk";
import type { AppConfig } from "./config.ts";
import type { ServerTimingPhase } from "./types.ts";

export { B3IQError };

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface SandboxInfo {
  id: string;
  status: string;
  forkable?: boolean;
  metadata?: Record<string, string> | null;
}

export interface CreateSandboxParams {
  template: string;
  vcpu: number;
  memory_mib: number;
  timeout_s: number;
  forkable?: boolean;
  egress: { mode: "deny" | "public" | "allowlist"; allow?: string[] };
  metadata?: Record<string, string>;
}

export interface ForkSandboxResult {
  sandboxes: SandboxInfo[];
  server_timing: ServerTimingPhase[];
  duration_ms: number;
}

export interface ExecCommandOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecCommandResult {
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  duration_ms: number;
}

export interface ChatCompletionParams {
  model: string;
  messages: ChatMessage[];
  temperature: number;
  max_tokens?: number;
  signal?: AbortSignal;
}

export interface ChatCompletionResult {
  content: string;
  duration_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  model: string;
  wire_model?: string;
}

/** What the swarm needs from B3IQ. `DemoB3IQClient` implements it offline; `HttpB3IQClient` with `@b3iq/sdk`. */
export interface B3IQClient {
  createSandbox(params: CreateSandboxParams, signal?: AbortSignal): Promise<{ sandbox: SandboxInfo; duration_ms: number }>;
  writeFile(sandboxId: string, filePath: string, content: string, signal?: AbortSignal): Promise<void>;
  forkSandbox(
    sandboxId: string,
    count: number,
    metadata?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ForkSandboxResult>;
  execCommand(sandboxId: string, cmd: string[], options: ExecCommandOptions): Promise<ExecCommandResult>;
  deleteSandbox(sandboxId: string): Promise<void>;
  chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult>;
}

/** Server-Timing phases in header order, `total` included, as the fork telemetry shows them. */
export function parseServerTiming(header: string | null): ServerTimingPhase[] {
  return timingPhases(parseTimingHeader(header));
}

function timingPhases(timing: ServerTiming): ServerTimingPhase[] {
  return timing.entries
    .filter((entry) => entry.name === "total" || entry.name in timing.phases)
    .map((entry) => ({ name: entry.name, dur_ms: roundMs(entry.dur) }));
}

/**
 * Estimates real metered USD cost on B3IQ:
 * - Co-located inference (`b3iq/default`, Qwen 3.5 9B FP8): $0.10 / 1M input, $0.30 / 1M output
 * - Firecracker microVM compute (1 vCPU / 512 MiB): ~$0.000015 / active VM-second
 */
export function estimateSwarmCostUsd(params: {
  promptTokens: number;
  completionTokens: number;
  vmSeconds: number;
}): number {
  const inputCost = (Math.max(0, params.promptTokens) / 1_000_000) * 0.1;
  const outputCost = (Math.max(0, params.completionTokens) / 1_000_000) * 0.3;
  const computeCost = Math.max(0, params.vmSeconds) * 0.000015;
  return Math.round((inputCost + outputCost + computeCost) * 1_000_000) / 1_000_000;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * One time limit for a whole call, retries included, joined with the caller's signal. As `timeoutMs` it also
 * replaces the SDK's own limit on a single attempt, which is shorter for some calls.
 */
function within(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; timeoutMs: number } {
  const timeout = AbortSignal.timeout(timeoutMs);
  return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, timeoutMs };
}

export class HttpB3IQClient implements B3IQClient {
  readonly #b3iq: B3IQ;
  readonly #inferTimeoutMs: number;

  /**
   * With no options the SDK finds its own way: the node's in-sandbox API when this runs as a deployed service
   * (no key; the service's `uses:` grant decides what it may call), else https://api.b3iq.org with `B3IQ_API_KEY`.
   */
  constructor(config: Pick<AppConfig, "inferTimeoutMs">, options: ClientOptions = {}) {
    this.#b3iq = new B3IQ(options);
    this.#inferTimeoutMs = config.inferTimeoutMs;
  }

  async createSandbox(
    params: CreateSandboxParams,
    signal?: AbortSignal,
  ): Promise<{ sandbox: SandboxInfo; duration_ms: number }> {
    const started = performance.now();
    const sandbox = await this.#b3iq.sandboxes.createSandbox({ ...params, on_idle: "stop" }, within(60_000, signal));
    return { sandbox, duration_ms: roundMs(performance.now() - started) };
  }

  async writeFile(sandboxId: string, filePath: string, content: string, signal?: AbortSignal): Promise<void> {
    await this.#b3iq.sandboxes.writeFile(sandboxId, { path: filePath, mkdir: true }, content, within(30_000, signal));
  }

  async forkSandbox(
    sandboxId: string,
    count: number,
    metadata?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ForkSandboxResult> {
    const started = performance.now();
    const { data: forks, response } = await this.#b3iq.sandboxes
      // Asked once: past the org's sandbox limit a retry gets the same refusal, and the app switches to waves instead.
      .forkSandbox(sandboxId, { count, metadata }, { ...within(30_000, signal), maxRetries: 0 })
      .withResponse();
    if (forks.data.length !== count) {
      throw new B3IQError({
        status: 502,
        code: "invalid_fork_response",
        detail: `Expected ${count} forked sandboxes, received ${forks.data.length}`,
      });
    }
    return {
      sandboxes: forks.data,
      server_timing: timingPhases(response.timing),
      duration_ms: roundMs(performance.now() - started),
    };
  }

  /** Runs the command streamed, so `onStdout` and `onStderr` get its output while it runs. */
  async execCommand(sandboxId: string, cmd: string[], options: ExecCommandOptions): Promise<ExecCommandResult> {
    const started = performance.now();
    const limitMs = options.timeoutMs + 10_000;
    const events = this.#b3iq.sandboxes.exec(
      sandboxId,
      { cmd, cwd: options.cwd, timeout_ms: options.timeoutMs },
      { stream: true, ...within(limitMs, options.signal), idleTimeoutMs: limitMs },
    );
    const result: ExecCommandResult = {
      exit_code: null,
      signal: null,
      timed_out: false,
      stdout: "",
      stderr: "",
      duration_ms: 0,
    };
    let durationMs: number | undefined;
    for await (const event of events) {
      if (event.type === "exec.stdout" && event.data) {
        result.stdout += event.data;
        options.onStdout?.(event.data);
      } else if (event.type === "exec.stderr" && event.data) {
        result.stderr += event.data;
        options.onStderr?.(event.data);
      } else if (event.type === "exec.exit") {
        result.exit_code = event.exit_code ?? null;
        result.signal = event.signal ?? null;
        result.timed_out = Boolean(event.timed_out);
        durationMs = event.duration_ms;
      }
    }
    result.duration_ms = roundMs(durationMs ?? performance.now() - started);
    return result;
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    try {
      await this.#b3iq.sandboxes.deleteSandbox(sandboxId, within(15_000));
    } catch (err) {
      if (!(err instanceof B3IQError && err.status === 404)) throw err;
    }
  }

  async chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult> {
    const started = performance.now();
    const limit = within(this.#inferTimeoutMs, params.signal);
    const ask = (model: string) =>
      this.#b3iq.infer
        .createChatCompletion(
          { model, messages: params.messages, temperature: params.temperature, max_tokens: params.max_tokens ?? 2400 },
          limit,
        )
        .withResponse();

    let wireModel = params.model;
    let answer: Awaited<ReturnType<typeof ask>>;
    try {
      answer = await ask(wireModel);
    } catch (err) {
      // A node that predates b3-fun/b3iq#3483 knows the default model only by its old name.
      const oldNode = wireModel === "b3iq/default" && B3IQError.is(err, "model_not_available") && err.status === 404;
      if (!oldNode) throw err;
      limit.signal.throwIfAborted();
      wireModel = "b3os/default";
      answer = await ask(wireModel);
    }

    const { data, response } = answer;
    const content = data.choices[0]?.message.content ?? "";
    if (!content.trim()) {
      throw new B3IQError({
        status: 502,
        code: "empty_completion",
        detail: "Inference endpoint returned empty message content",
      });
    }
    return {
      content,
      duration_ms: roundMs(performance.now() - started),
      prompt_tokens: data.usage?.prompt_tokens ?? null,
      completion_tokens: data.usage?.completion_tokens ?? null,
      model: response.headers.get("x-b3os-model") || data.model || wireModel,
      wire_model: wireModel,
    };
  }
}
