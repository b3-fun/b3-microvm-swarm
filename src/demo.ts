import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  B3IQClient,
  ChatCompletionParams,
  ChatCompletionResult,
  CreateSandboxParams,
  ExecCommandOptions,
  ExecCommandResult,
  ForkSandboxResult,
  SandboxInfo,
} from "./b3iq.ts";
import { DEMO_REFERENCE_SOLUTIONS, MISSION_PRESETS } from "./missions.ts";

interface VirtualSandbox {
  id: string;
  dir: string;
  forkable: boolean;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Offline local simulator used ONLY when DEMO_MODE=1 or --demo is explicitly enabled.
 * Executes the real Python test, red-team, and benchmark scripts inside temp dirs
 * with simulated Firecracker COW fork timings and egress-deny socket interception.
 */
export class DemoB3IQClient implements B3IQClient {
  readonly #sandboxes = new Map<string, VirtualSandbox>();
  readonly #fast: boolean;

  constructor(options: { fast?: boolean } = {}) {
    this.#fast = Boolean(options.fast);
  }

  async createSandbox(
    params: CreateSandboxParams,
    _signal?: AbortSignal,
  ): Promise<{ sandbox: SandboxInfo; duration_ms: number }> {
    const start = performance.now();
    await delay(this.#fast ? 5 : 18 + Math.floor(Math.random() * 14));
    const id = `sbx_demo_${crypto.randomBytes(5).toString("hex")}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b3-swarm-demo-"));
    this.#sandboxes.set(id, { id, dir, forkable: Boolean(params.forkable) });
    return {
      sandbox: {
        id,
        status: "running",
        forkable: Boolean(params.forkable),
        metadata: params.metadata ?? null,
      },
      duration_ms: Math.round((performance.now() - start) * 100) / 100,
    };
  }

  async writeFile(
    sandboxId: string,
    filePath: string,
    content: string,
    _signal?: AbortSignal,
  ): Promise<void> {
    const sbx = this.#sandboxes.get(sandboxId);
    if (!sbx) throw new Error(`Demo sandbox ${sandboxId} not found`);
    const base = path.basename(filePath);
    fs.writeFileSync(path.join(sbx.dir, base), content, "utf8");
  }

  async forkSandbox(
    sandboxId: string,
    count: number,
    metadata?: Record<string, string>,
    _signal?: AbortSignal,
  ): Promise<ForkSandboxResult> {
    const parent = this.#sandboxes.get(sandboxId);
    if (!parent) throw new Error(`Demo sandbox ${sandboxId} not found`);
    const start = performance.now();
    await delay(this.#fast ? 6 : 36 + Math.floor(Math.random() * 18));

    const sandboxes: SandboxInfo[] = [];
    const parentFiles = fs.readdirSync(parent.dir);
    for (let i = 0; i < count; i += 1) {
      const forkId = `sbx_fork_${i + 1}_${crypto.randomBytes(4).toString("hex")}`;
      const forkDir = fs.mkdtempSync(path.join(os.tmpdir(), "b3-swarm-fork-"));
      for (const file of parentFiles) {
        fs.copyFileSync(path.join(parent.dir, file), path.join(forkDir, file));
      }
      this.#sandboxes.set(forkId, { id: forkId, dir: forkDir, forkable: true });
      sandboxes.push({
        id: forkId,
        status: "running",
        forkable: true,
        metadata: metadata ?? null,
      });
    }

    const elapsed = Math.round((performance.now() - start) * 100) / 100;
    return {
      sandboxes,
      duration_ms: elapsed,
      server_timing: [
        { name: "pause", dur_ms: 0.28 },
        { name: "snapshot", dur_ms: Math.round(elapsed * 0.34 * 100) / 100 },
        { name: "resume", dur_ms: 0.14 },
        { name: "restore", dur_ms: Math.round(elapsed * 0.54 * 100) / 100 },
        { name: "bind", dur_ms: Math.round(elapsed * 0.09 * 100) / 100 },
        { name: "total", dur_ms: elapsed },
      ],
    };
  }

  async chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult> {
    const start = performance.now();
    const sys = params.messages[0]?.content ?? "";
    const userPrompt = params.messages[1]?.content ?? "";

    await delay(this.#fast ? 10 : 280 + Math.floor(Math.random() * 220));

    if (sys.includes("Architect")) {
      const matched = MISSION_PRESETS.find((p) => userPrompt.includes(p.label) || userPrompt.includes(p.summary));
      const brief =
        matched?.id === "rate-limiter-10x"
          ? "- Replace O(N) per-request list comprehension with O(1) token-bucket state guarded by a single `threading.Lock`.\n- Enforce monotonic timestamp clamping so backwards clock skew cannot refill tokens.\n- Bound tenant cardinality via `OrderedDict` LRU eviction capped at `max_keys`."
          : matched?.id === "queue-deadlock"
            ? "- Collapse `_ready_lock` + `_inflight_lock` into one lock to remove AB/BA deadlock between `lease()` and `nack()`.\n- Schedule retries in a `heapq` with capped exponential backoff (`base * 2^(attempt-1)`) and route exhausted jobs to `dead_letters`.\n- Reclaim expired in-flight leases at the start of `lease()`."
            : "- Parameterize `lookup_account` SQLite query (`WHERE email = ?`) to eliminate SQL injection.\n- Switch `verify_api_token` to `hmac.compare_digest` and reject empty or prefix tokens.\n- Validate `amount_cents > 0`, require non-empty `idempotency_key`, and deduplicate replayed charges via a `UNIQUE` key.";
      return {
        content: brief,
        duration_ms: Math.round((performance.now() - start) * 100) / 100,
        prompt_tokens: 680,
        completion_tokens: 96,
        model: `${params.model} (demo)`,
      };
    }

    const matched = MISSION_PRESETS.find(
      (p) => userPrompt.includes(p.label) || userPrompt.includes(p.prompt.slice(0, 32)),
    );
    const code = matched
      ? DEMO_REFERENCE_SOLUTIONS[matched.id]
      : `def process(value):\n    if value is None:\n        raise ValueError("value required")\n    return value\n`;

    return {
      content: `\`\`\`python\n${code.trimEnd()}\n\`\`\``,
      duration_ms: Math.round((performance.now() - start) * 100) / 100,
      prompt_tokens: 1420,
      completion_tokens: 540,
      model: `${params.model} (demo)`,
    };
  }

  async execCommand(sandboxId: string, cmd: string[], options: ExecCommandOptions): Promise<ExecCommandResult> {
    const sbx = this.#sandboxes.get(sandboxId);
    if (!sbx) throw new Error(`Demo sandbox ${sandboxId} not found`);
    const start = performance.now();

    // Run real Python in the temp directory while simulating Firecracker egress: deny on socket.create_connection
    let execBin = cmd[0];
    let execArgs = cmd.slice(1);
    if (execBin === "python3" && execArgs.length === 1 && execArgs[0] === "redteam.py") {
      execArgs = [
        "-c",
        `import socket, runpy\ndef _deny(*a, **kw):\n    raise PermissionError("egress: deny policy blocked outbound TCP")\nsocket.create_connection = _deny\nrunpy.run_path("redteam.py", run_name="__main__")`,
      ];
    }

    return await new Promise<ExecCommandResult>((resolve) => {
      const child = spawn(execBin, execArgs, {
        cwd: sbx.dir,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs);

      child.stdout.on("data", (buf: Buffer) => {
        const text = buf.toString("utf8");
        stdout += text;
        options.onStdout?.(text);
      });

      child.stderr.on("data", (buf: Buffer) => {
        const text = buf.toString("utf8");
        stderr += text;
        options.onStderr?.(text);
      });

      child.on("close", (code, sig) => {
        clearTimeout(timer);
        resolve({
          exit_code: code,
          signal: sig,
          timed_out: timedOut,
          stdout,
          stderr,
          duration_ms: Math.round((performance.now() - start) * 100) / 100,
        });
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        const msg = err.message;
        stderr += msg;
        options.onStderr?.(msg);
        resolve({
          exit_code: 1,
          signal: null,
          timed_out: false,
          stdout,
          stderr,
          duration_ms: Math.round((performance.now() - start) * 100) / 100,
        });
      });
    });
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    const sbx = this.#sandboxes.get(sandboxId);
    if (sbx) {
      this.#sandboxes.delete(sandboxId);
      fs.rmSync(sbx.dir, { recursive: true, force: true });
    }
  }
}
