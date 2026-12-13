import path from "node:path";

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  b3iqApiUrl: string;
  b3iqApiKey: string | null;
  model: string;
  sandboxTemplate: string;
  sandboxVcpu: number;
  sandboxMemoryMib: number;
  sandboxTimeoutS: number;
  execTimeoutMs: number;
  inferTimeoutMs: number;
  demoMode: boolean;
  selfSandboxId: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): AppConfig {
  const port = parsePositiveInt(env.PORT, 8000);
  const host = env.HOST?.trim() || "0.0.0.0";
  const dataDir = path.resolve(env.DATA_DIR?.trim() || "./data");
  const dbPath = path.join(dataDir, "swarm.db");

  const rawUrl = env.B3IQ_API_URL?.trim() || env.B3OS_API_URL?.trim() || "http://127.0.0.1:7700";
  const b3iqApiUrl = rawUrl.replace(/\/+$/, "");

  const rawKey = env.B3IQ_API_KEY?.trim() || env.B3OS_API_KEY?.trim() || "";
  const isPlaceholder =
    rawKey === "" ||
    rawKey === "in-sandbox" ||
    rawKey.startsWith("replace-with-") ||
    rawKey === "changeme";
  const b3iqApiKey = isPlaceholder ? null : rawKey;

  const model = env.B3IQ_MODEL?.trim() || env.B3OS_MODEL?.trim() || "b3iq/default";
  const demoFlag = argv.includes("--demo") || env.DEMO_MODE === "1" || env.DEMO_MODE === "true";

  return {
    port,
    host,
    dataDir,
    dbPath,
    b3iqApiUrl,
    b3iqApiKey,
    model,
    sandboxTemplate: env.SANDBOX_TEMPLATE?.trim() || "code-interpreter",
    sandboxVcpu: parsePositiveInt(env.SANDBOX_VCPU, 1),
    sandboxMemoryMib: parsePositiveInt(env.SANDBOX_MEMORY_MIB, 512),
    sandboxTimeoutS: parsePositiveInt(env.SANDBOX_TIMEOUT_S, 240),
    execTimeoutMs: parsePositiveInt(env.EXEC_TIMEOUT_MS, 25_000),
    inferTimeoutMs: parsePositiveInt(env.INFER_TIMEOUT_MS, 90_000),
    demoMode: demoFlag,
    selfSandboxId: env.B3IQ_SANDBOX_ID?.trim() || env.B3OS_SANDBOX_ID?.trim() || null,
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
