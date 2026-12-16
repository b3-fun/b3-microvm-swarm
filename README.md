<p align="center">
  <img src="./assets/hero-banner.png" alt="Swarm OS on B3IQ" width="880" />
</p>

<p align="center">
  <a href="https://b3iq.org/deploy?repo=https://github.com/b3-fun/b3-microvm-swarm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./assets/deploy-on-b3iq-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="./assets/deploy-on-b3iq-light.svg">
      <img alt="Deploy on B3IQ" src="./assets/deploy-on-b3iq-dark.svg" height="38">
    </picture>
  </a>&nbsp;&nbsp;
  <a href="https://microvm-swarm.b3iq.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./assets/try-live-demo-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="./assets/try-live-demo-light.svg">
      <img alt="Try Live Demo" src="./assets/try-live-demo-dark.svg" height="38">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://microvm-swarm.b3iq.app"><b>Live App</b></a> &middot;
  <a href="#live-walkthrough">Demo</a> &middot;
  <a href="#architecture">Architecture</a> &middot;
  <a href="#b3iq-vs-diy-stack">B3IQ vs. DIY</a> &middot;
  <a href="#quickstart">Quickstart</a> &middot;
  <a href="https://b3iq.org/platform/templates">All Templates</a>
</p>

Boots one warm Firecracker snapshot (`egress: deny`) and copy-on-write forks it into four specialist agents: Architect, Builder, Red-Teamer, and Benchmarker. Live exploits, outbound egress blocks, and throughput benchmarks execute inside isolated kernels with zero external API keys.

<p align="center">
  <img src="./assets/preview.png" alt="Swarm OS on B3IQ — 4-agent Firecracker COW fork topology and red-team exploit matrix" width="880" />
</p>

## Live Walkthrough

<p align="center">
  <img src="./assets/demo.gif" alt="Swarm OS animated walkthrough on microvm-swarm.b3iq.app" width="880" />
</p>

<p align="center"><em>Forking four specialist Firecracker microVMs to patch, exploit-test, and benchmark on microvm-swarm.b3iq.app.</em></p>

## Architecture

<p align="center">
  <img src="./assets/architecture.png" alt="Swarm OS B3IQ architecture" width="880" />
</p>

<p align="center"><em>One warm snapshot forks four ways in ~63 ms server p50 (15.7 ms/VM) with guaranteed cleanup in finally.</em></p>

## B3IQ vs. DIY Stack

<p align="center">
  <img src="./assets/stack-comparison.png" alt="B3IQ vs. DIY Stack — Swarm OS" width="880" />
</p>

<p align="center"><em>Right-sized 512 MiB B3IQ service with Qwen 3.5 9B FP8 token parity (Dec 2026 list prices; solo hobby free tiers differ). Methodology and raw JSON in <a href="https://github.com/b3-fun/b3-platform-benchmarks">b3-fun/b3-platform-benchmarks</a>.</em></p>

<details>
<summary><strong>View full 3-tier cost breakdown (Solo / Team / Scale)</strong></summary>

<br/>

| Stack | Vendors | External Keys | Solo (100/mo) | Team (1,000/mo · 4 devs) | Scale (10,000/mo · 5 devs) |
| :--- | :---: | :---: | ---: | ---: | ---: |
| **B3IQ Platform** (`512 MiB` · `b3iq.yaml`) | **1** | **0** | `$5.91` | **`$9.00`** | `$39.93` |
| **Vercel + Turso + OpenRouter** | 3 | 2 | `$0.25` | `$111.50` | `$154.00` |
| **Railway + E2B + OpenRouter** | 3 | 2 | `$5.25` | `$174.35` | `$213.50` |

</details>

## Quickstart

```bash
# Deploy directly from GitHub on B3IQ (zero secrets required)
npx b3iq deploy https://github.com/b3-fun/b3-microvm-swarm

# Local tests & offline demo
npm install && npx tsc --noEmit && npm test
DEMO_MODE=1 npm start   # http://localhost:8000
```

<details>
<summary><strong>Missions, API & CI evals</strong></summary>

<br/>

- **Built-in missions:** `payments-zero-day` (SQLi, timing auth, negative credit theft + an outbound TLS handshake with `1.1.1.1` that must get no answer), `rate-limiter-10x` (O(1) 24-thread token bucket), `queue-deadlock` (AB/BA lock fix + 16-thread chaos), plus custom Python prompts.
- **Endpoints:** `GET /healthz`, `GET /api/presets`, `POST /api/swarms`, `GET /api/swarms/:id/events` (SSE), `GET/DELETE /api/swarms/:id`, `POST /api/eval`.
- **Resilience:** Automatically falls back to Wave MicroVM mode if an org concurrency cap returns `429`, destroying every VM in `finally`.
- **CI evals:** `b3iq.yaml` wires `POST /api/eval` to `evals/cases.jsonl`.

</details>

### Check live inference

`/healthz` checks service readiness. After a new run, check its saved result. This command exits nonzero on a simulation, incomplete run, or missing evidence from the builder or the four-VM run’s architect.

```sh
curl -fsS "$BASE_URL/api/swarms/$SWARM_ID" | jq -e '
  .swarm | .status == "completed" and .demo_mode == false and .inference.verified == true'
```

`inference.models` lists completion model IDs. `inference.roles` lists roles with live responses. `fallback_reason` describes VM scheduling only. Older runs have no inference record.

If an older node returns HTTP 404 with code `model_not_available` for `b3iq/default`, the client tries `b3os/default` once within the original timeout. No other error or model triggers this alias change. To verify direct support, also require `.inference.alias_fallbacks == 0`. This count tracks successful compatibility responses.

CLI 0.3.4 checks the model grant against the node’s advertised ID. Keep `b3os/default` in `infer.models` and `uses` when deploying with that version. `B3IQ_MODEL` selects the name the app requests.

---

Apache-2.0 · Built on [B3IQ](https://b3iq.org) · [Browse all templates](https://b3iq.org/platform/templates)
