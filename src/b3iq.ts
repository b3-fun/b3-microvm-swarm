import type { AppConfig } from "./config.ts";
import type { ServerTimingPhase } from "./types.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export class B3IQError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string;

  constructor(status: number, code: string, detail: string) {
    super(`${code} (HTTP ${status}): ${detail}`);
    this.name = "B3IQError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export interface SandboxInfo {
  id: string;
  status: string;
  forkable?: boolean;
  metadata?: Record<string, string> | null;
  timing?: Record<string, number>;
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

export function parseServerTiming(header: string | null): ServerTimingPhase[] {
  if (!header) return [];
  const phases: ServerTimingPhase[] = [];
  for (const rawPart of header.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const segments = part.split(";").map((s) => s.trim());
    const name = segments[0];
    if (!name) continue;
    let dur: number | null = null;
    for (const seg of segments.slice(1)) {
      const match = /^dur\s*=\s*([0-9]+(?:\.[0-9]+)?)$/i.exec(seg);
      if (match) {
        dur = Number.parseFloat(match[1]);
        break;
      }
    }
    if (dur !== null && Number.isFinite(dur)) {
      phases.push({ name, dur_ms: roundMs(dur) });
    }
  }
  return phases;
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

export class HttpB3IQClient implements B3IQClient {
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly inferTimeoutMs: number;

  constructor(config: Pick<AppConfig, "b3iqApiUrl" | "b3iqApiKey" | "inferTimeoutMs">) {
    this.baseUrl = config.b3iqApiUrl.replace(/\/+$/, "");
    this.apiKey = config.b3iqApiKey;
    this.inferTimeoutMs = config.inferTimeoutMs;
  }

  #headers(extra: Record<string, string> = {}, includeInSandboxBearer = false): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    } else if (includeInSandboxBearer) {
      headers.authorization = "Bearer in-sandbox";
    }
    return headers;
  }

  #combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async #parseError(res: Response, requireCode = false): Promise<B3IQError> {
    const text = await res.text().catch(() => "");
    let code = `http_${res.status}`;
    let detail = res.statusText || "request failed";
    try {
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      const errObj =
        parsed.error && typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      if (typeof errObj.code === "string" && errObj.code) code = errObj.code;
      else if (typeof parsed.code === "string" && parsed.code) code = parsed.code;
      else if (!requireCode && typeof errObj.type === "string" && errObj.type) code = errObj.type;
      if (typeof errObj.detail === "string" && errObj.detail) detail = errObj.detail;
      else if (typeof errObj.message === "string" && errObj.message) detail = errObj.message;
    } catch {
      if (text.trim()) detail = text.trim().slice(0, 300);
    }
    return new B3IQError(res.status, code, detail);
  }

  async createSandbox(
    params: CreateSandboxParams,
    signal?: AbortSignal,
  ): Promise<{ sandbox: SandboxInfo; duration_ms: number }> {
    const started = performance.now();
    const res = await fetch(`${this.baseUrl}/v1/sandboxes`, {
      method: "POST",
      headers: this.#headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        template: params.template,
        vcpu: params.vcpu,
        memory_mib: params.memory_mib,
        timeout_s: params.timeout_s,
        on_idle: "stop",
        egress: params.egress,
        ...(params.forkable !== undefined ? { forkable: params.forkable } : {}),
        ...(params.metadata ? { metadata: params.metadata } : {}),
      }),
      signal: this.#combineSignals(60_000, signal),
    });

    if (!res.ok) {
      throw await this.#parseError(res);
    }
    const sandbox = (await res.json()) as SandboxInfo;
    return { sandbox, duration_ms: roundMs(performance.now() - started) };
  }

  async writeFile(sandboxId: string, filePath: string, content: string, signal?: AbortSignal): Promise<void> {
    const qs = new URLSearchParams({ path: filePath, mkdir: "1" });
    const res = await fetch(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(sandboxId)}/files?${qs}`, {
      method: "PUT",
      headers: this.#headers({ "content-type": "application/octet-stream" }),
      body: content,
      signal: this.#combineSignals(30_000, signal),
    });

    if (!res.ok) {
      throw await this.#parseError(res);
    }
    await res.text().catch(() => "");
  }

  async forkSandbox(
    sandboxId: string,
    count: number,
    metadata?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ForkSandboxResult> {
    const started = performance.now();
    const res = await fetch(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(sandboxId)}/fork`, {
      method: "POST",
      headers: this.#headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        count,
        ...(metadata ? { metadata } : {}),
      }),
      signal: this.#combineSignals(30_000, signal),
    });

    if (!res.ok) {
      throw await this.#parseError(res);
    }

    const serverTiming = parseServerTiming(res.headers.get("server-timing"));
    const body = (await res.json()) as
      | { data?: SandboxInfo[]; sandboxes?: SandboxInfo[] }
      | SandboxInfo[];
    const duration_ms = roundMs(performance.now() - started);

    const sandboxes = Array.isArray(body)
      ? body
      : Array.isArray(body.data)
        ? body.data
        : Array.isArray(body.sandboxes)
          ? body.sandboxes
          : [];

    if (sandboxes.length !== count) {
      throw new B3IQError(
        502,
        "invalid_fork_response",
        `Expected ${count} forked sandboxes, received ${sandboxes.length}`,
      );
    }

    return {
      sandboxes,
      server_timing: serverTiming,
      duration_ms,
    };
  }

  async execCommand(sandboxId: string, cmd: string[], options: ExecCommandOptions): Promise<ExecCommandResult> {
    const started = performance.now();
    const res = await fetch(
      `${this.baseUrl}/v1/sandboxes/${encodeURIComponent(sandboxId)}/exec?stream=true`,
      {
        method: "POST",
        headers: this.#headers({
          "content-type": "application/json",
          accept: "text/event-stream, application/json",
        }),
        body: JSON.stringify({
          cmd,
          cwd: options.cwd,
          timeout_ms: options.timeoutMs,
        }),
        signal: this.#combineSignals(options.timeoutMs + 10_000, options.signal),
      },
    );

    if (!res.ok) {
      throw await this.#parseError(res);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && res.body) {
      return await this.#consumeExecStream(res.body, started, options);
    }

    const payload = (await res.json()) as Partial<ExecCommandResult>;
    const stdout = payload.stdout ?? "";
    const stderr = payload.stderr ?? "";
    if (stdout) options.onStdout?.(stdout);
    if (stderr) options.onStderr?.(stderr);
    return {
      exit_code: payload.exit_code ?? null,
      signal: payload.signal ?? null,
      timed_out: Boolean(payload.timed_out),
      stdout,
      stderr,
      duration_ms:
        typeof payload.duration_ms === "number"
          ? roundMs(payload.duration_ms)
          : roundMs(performance.now() - started),
    };
  }

  async #consumeExecStream(
    body: ReadableStream<Uint8Array>,
    started: number,
    options: ExecCommandOptions,
  ): Promise<ExecCommandResult> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let timedOut = false;
    let durationMs: number | null = null;

    const handleBlock = (rawBlock: string): void => {
      const lines = rawBlock.split(/\r?\n/);
      let eventType = "";
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
      } catch {
        return;
      }
      const kind = typeof parsed.type === "string" ? parsed.type : eventType;
      if (kind === "exec.stdout") {
        const chunk = typeof parsed.data === "string" ? parsed.data : "";
        if (chunk) {
          stdout += chunk;
          options.onStdout?.(chunk);
        }
      } else if (kind === "exec.stderr") {
        const chunk = typeof parsed.data === "string" ? parsed.data : "";
        if (chunk) {
          stderr += chunk;
          options.onStderr?.(chunk);
        }
      } else if (kind === "exec.exit") {
        if (typeof parsed.exit_code === "number" || parsed.exit_code === null) {
          exitCode = parsed.exit_code as number | null;
        }
        if (typeof parsed.signal === "string" || parsed.signal === null) {
          exitSignal = parsed.signal as string | null;
        }
        timedOut = Boolean(parsed.timed_out);
        if (typeof parsed.duration_ms === "number") {
          durationMs = roundMs(parsed.duration_ms);
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          handleBlock(block);
          boundary = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleBlock(buffer);
    } finally {
      reader.releaseLock();
    }

    return {
      exit_code: exitCode,
      signal: exitSignal,
      timed_out: timedOut,
      stdout,
      stderr,
      duration_ms: durationMs ?? roundMs(performance.now() - started),
    };
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(sandboxId)}`, {
      method: "DELETE",
      headers: this.#headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status !== 404) {
      throw await this.#parseError(res);
    }
    await res.text().catch(() => "");
  }

  async chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult> {
    const started = performance.now();
    const signal = this.#combineSignals(this.inferTimeoutMs, params.signal);
    const request = (model: string) => fetch(`${this.baseUrl}/v1/infer/chat/completions`, {
      method: "POST",
      headers: this.#headers({ "content-type": "application/json" }, true),
      body: JSON.stringify({
        model,
        messages: params.messages,
        temperature: params.temperature,
        max_tokens: params.max_tokens ?? 2400,
      }),
      signal,
    });

    let wireModel = params.model;
    let res = await request(wireModel);
    // Older nodes know only the old spelling. Neither a generic 404 nor an
    // error type alone proves this is an unrecognized model.
    if (wireModel === "b3iq/default" && res.status === 404) {
      const error = await this.#parseError(res, true);
      if (error.code !== "model_not_available") throw error;
      signal.throwIfAborted();
      wireModel = "b3os/default";
      res = await request(wireModel);
    }
    if (!res.ok) throw await this.#parseError(res);

    const data = (await res.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const duration_ms = roundMs(performance.now() - started);

    const rawContent = data.choices?.[0]?.message?.content;
    let content = "";
    if (typeof rawContent === "string") {
      content = rawContent;
    } else if (Array.isArray(rawContent)) {
      content = rawContent
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("");
    }

    if (!content.trim()) {
      throw new B3IQError(502, "empty_completion", "Inference endpoint returned empty message content");
    }

    return {
      content,
      duration_ms,
      prompt_tokens: typeof data.usage?.prompt_tokens === "number" ? data.usage.prompt_tokens : null,
      completion_tokens: typeof data.usage?.completion_tokens === "number" ? data.usage.completion_tokens : null,
      model: res.headers.get("x-b3os-model") || data.model || wireModel,
      wire_model: wireModel,
    };
  }
}
