# Swarm OS (`b3-microvm-swarm`)

Live Firecracker microVM agent swarm on B3IQ. Boots one warm snapshot VM (`egress: deny`), forks it via copy-on-write into 4 specialist agents (Architect, Builder, Red-Teamer, Benchmarker), executes live exploits and throughput benchmarks inside isolated kernels, and records every trace to SQLite from one `b3iq.yaml`.

<a href="https://b3iq.org/deploy?repo=https://github.com/b3-fun/b3-microvm-swarm">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/deploy-on-b3iq-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/deploy-on-b3iq-light.svg">
    <img alt="Deploy on B3IQ" src="./assets/deploy-on-b3iq-dark.svg" height="38">
  </picture>
</a>

<br/>

![Swarm OS Mission Control on B3IQ — live Firecracker COW fork topology, egress-deny red-team matrix, and verified patch diff](./assets/preview.png)

### Live Demo

![Swarm OS live run — launching a 4-VM Firecracker agent swarm](./assets/demo.gif)

---

## What the swarm runs

1. **Zero-Day Patch (`payments-zero-day`):** Fixes SQL injection, timing-unsafe prefix auth, negative charge credit theft, and missing idempotency deduplication in a SQLite payments ledger. The Red-Teamer VM fires 4 live exploit vectors plus an outbound TCP probe (`1.1.1.1:443`) to confirm kernel `egress: deny` enforcement.
2. **10× Rate Limiter (`rate-limiter-10x`):** Replaces an O(N) list-scanning limiter with an O(1) thread-safe token bucket, tests 24 concurrent threads and backwards clock skew, and benchmarks patched vs. baseline ops/sec.
3. **Queue Deadlock (`queue-deadlock`):** Resolves an AB/BA lock-ordering deadlock between `lease()` and `nack()`, adds capped exponential backoff and dead-letter routing, and runs a 16-thread chaos test.
4. **Custom Mission:** Accepts any Python engineering prompt (plus optional custom `service.py` and `tests.py`) and runs the same isolated fork, test, red-team, and benchmark pipeline.

Every run tears down parent and child VMs inside a `finally` block. If an org concurrency cap returns `HTTP 429 concurrency_limited` on bulk fork, the orchestrator switches automatically to `Wave MicroVM` execution using single-slot forks with per-VM cleanup and reports the exact mode in the UI.

---

## B3IQ vs. DIY Stack

![B3IQ vs. DIY Stack — Swarm OS](./assets/stack-comparison.svg)

Active team baseline: 1,000 swarm runs/month (1 parent + 4 specialist microVMs per run), 4 developers, identical `Qwen 3.5 9B FP8` token rates (`$0.10/1M` input, `$0.30/1M` output). Source data: [`b3-platform-benchmarks`](https://github.com/b3-fun/b3-platform-benchmarks).

| Dimension | B3IQ Unified (`1 b3iq.yaml`) | Vercel + Turso + OpenRouter | Railway + E2B + OpenRouter |
| :--- | :--- | :--- | :--- |
| **Monthly cost (team)** | **$9.00 / mo** | $111.50 / mo (12.4×) | $174.35 / mo (19.4×) |
| **Monthly cost (scale, 10k)** | **$39.93 / mo** | $154.00 / mo (3.9×) | $213.50 / mo (5.3×) |
| **Vendors / external keys** | **1 vendor · 0 keys** | 3 vendors · 2 keys | 3 vendors · 2 keys |
| **MicroVM forking** | Native RAM COW fork | Cold recreate / disk snapshot | WAN container spawn |
| **Network isolation** | `egress: deny` default | App-level rules | Separate E2B config |
| **12-turn agent loop** | **4.05 s p50 / 4.25 s p99** | Cross-vendor tail hops | 34.02 s p50 / 229.91 s p99 |

Solo hobby workloads under 100 runs/month can cost less on Vercel Hobby (`$0` plan) or Railway Hobby (`$5` plan) than B3IQ's 512 MiB always-on RAM (`$5.48/mo`), at the tradeoff of wiring three vendor accounts and managing external keys.

---

## Quickstart

```bash
# Deploy directly on B3IQ (zero external API keys)
npx b3iq deploy https://github.com/b3-fun/b3-microvm-swarm

# Local verification (Node >= 22.18, Python 3)
npm install
npx tsc --noEmit
npm test

# Offline local preview with simulated COW fork timings and real Python harnesses
DEMO_MODE=1 npm start   # http://localhost:8000
```

## API & Evals

- `GET /healthz`: readiness probe, DB status, active microVM count.
- `GET /api/presets`: built-in missions and stack comparison data.
- `POST /api/swarms`: launch a 2-VM or 4-VM Firecracker swarm (`preset_id`, `prompt`, `vm_count`).
- `GET /api/swarms/:id/events`: live SSE stream (`parent_booted`, `fork_complete`, `agent_started`, `agent_log`, `agent_done`, `synthesis_done`).
- `GET /api/swarms` and `DELETE /api/swarms/:id`: persisted SQLite replay history (`/data/swarm.db`).
- `POST /api/eval`: CI eval endpoint wired to `evals/cases.jsonl` in `b3iq.yaml`.

Apache-2.0 · Built with [B3IQ](https://b3iq.org)
