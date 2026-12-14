// Swarm OS — Live Firecracker Agent Swarm Client (ESM, zero dependencies)

const $ = (id) => document.getElementById(id);

const ROLE_ICONS = {
  architect: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><path d="M10.5 5.5 8.8 8.8 5.5 10.5l1.7-3.3 3.3-1.7Z"/></svg>`,
  builder: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9.2 3 6.8 13"/></svg>`,
  red_teamer: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.25 13 4.2v3.7c0 3-2.1 5.15-5 5.95-2.9-.8-5-2.95-5-5.95V4.2L8 2.25Z"/><path d="m6.1 8 1.35 1.35L10.2 6.6"/></svg>`,
  benchmarker: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11.5A5.5 5.5 0 1 1 13 11.5"/><path d="M8 9.25 10.75 6"/><circle cx="8" cy="9.5" r="1"/></svg>`,
};

const STANDBY_AGENTS_4 = [
  { id: "standby_architect", role: "architect", label: "Architect", subtitle: "Threat model & baseline audit" },
  { id: "standby_builder", role: "builder", label: "Builder", subtitle: "Hardened fix + unit suite" },
  { id: "standby_red_teamer", role: "red_teamer", label: "Red-Teamer", subtitle: "Live exploits · egress: deny" },
  { id: "standby_benchmarker", role: "benchmarker", label: "Benchmarker", subtitle: "Throughput & signed diff" },
];

const STANDBY_AGENTS_2 = [
  { id: "standby_builder", role: "builder", label: "Builder", subtitle: "Hardened fix + unit suite" },
  { id: "standby_red_teamer", role: "red_teamer", label: "Red-Teamer", subtitle: "Exploits, bench & diff" },
];

const state = {
  presets: [],
  comparison: null,
  selectedPresetId: "payments-zero-day",
  vmCount: 4,
  activeSwarm: null,
  swarmsHistory: [],
  stats: null,
  selectedNodeId: "red_teamer",
  activeTab: "terminal",
  running: false,
  eventSource: null,
  elapsedTimer: null,
  runStartedAt: 0,
  codeEdited: false,
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return "--";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

function fmtCost(usd) {
  if (!usd || !Number.isFinite(usd)) return "$0.000";
  if (usd < 0.001) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

function fmtOps(ops) {
  if (!ops || !Number.isFinite(ops)) return "--";
  if (ops >= 1_000_000) return `${(ops / 1_000_000).toFixed(2)}M ops/s`;
  if (ops >= 10_000) return `${Math.round(ops / 1_000)}k ops/s`;
  if (ops >= 1_000) return `${(ops / 1_000).toFixed(1)}k ops/s`;
  return `${Math.round(ops)} ops/s`;
}

function shortVmId(id) {
  if (!id) return "";
  return id.length > 16 ? `${id.slice(0, 14)}…` : id;
}

function modeLabel(mode) {
  switch (mode) {
    case "cow_fork":
      return "COW Fork";
    case "wave_microvm":
      return "Wave MicroVM";
    case "parallel_create":
      return "Parallel VM";
    case "demo":
      return "Demo Sim";
    default:
      return "COW Fork";
  }
}

function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

function setRuntimeStatus(label, tone = "live") {
  const wrap = $("runtime-status");
  const text = $("runtime-label");
  if (wrap) wrap.dataset.tone = tone;
  if (text) text.textContent = label;
}

function updateLineCounters() {
  const src = $("input-source").value;
  const tst = $("input-tests").value;
  $("source-lines-label").textContent = `${src ? src.split("\n").length : 0} lines`;
  $("test-lines-label").textContent = `${tst ? tst.split("\n").length : 0} lines`;
}

// ── Theme Toggle ─────────────────────────────────────────────────────────────
function toggleTheme() {
  const current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const next = current === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.content = next;
  try {
    localStorage.setItem("color-scheme", next);
  } catch {
    // ignore storage restrictions
  }
}

// ── Preset & Form Binding ────────────────────────────────────────────────────
function renderPresetBar() {
  const bar = $("preset-bar");
  bar.innerHTML = state.presets
    .map((p) => {
      const active = state.selectedPresetId === p.id;
      return `<button type="button" class="preset-pill" role="tab" data-preset-id="${esc(p.id)}" aria-selected="${active}">${esc(p.short_label)}</button>`;
    })
    .join("");
}

function selectPreset(presetId) {
  const preset = state.presets.find((p) => p.id === presetId);
  if (!preset) return;
  state.selectedPresetId = preset.id;
  state.codeEdited = false;
  $("input-custom-prompt").value = "";
  $("input-source").value = preset.source_code;
  $("input-tests").value = preset.test_code;
  updateLineCounters();
  renderPresetBar();

  if (!state.activeSwarm) {
    $("topo-mission-label").textContent = preset.label;
    renderAll();
  }
}

function setVmCount(count) {
  state.vmCount = count === 2 ? 2 : 4;
  document.querySelectorAll("#vm-count-seg button").forEach((btn) => {
    const active = Number(btn.dataset.vmCount) === state.vmCount;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if (!state.activeSwarm) {
    renderAll();
  }
}

// ── SVG Topology Curves & Graph Rendering ────────────────────────────────────
function buildBezierEdges(vmCount, agentStates, direction) {
  const is2 = vmCount === 2;
  const height = is2 ? 160 : 254;
  const width = direction === "left" ? 124 : 112;
  const midY = height / 2;
  const ys = is2 ? [36, 124] : [28, 94, 160, 226];

  const paths = [];
  ys.forEach((y, idx) => {
    const st = agentStates[idx] || "idle";
    const d =
      direction === "left"
        ? `M 0 ${midY} C ${width * 0.48} ${midY}, ${width * 0.52} ${y}, ${width} ${y}`
        : `M 0 ${y} C ${width * 0.48} ${y}, ${width * 0.52} ${midY}, ${width} ${midY}`;
    paths.push(`<path class="dag-path-base" d="${d}" />`);
    paths.push(`<path class="dag-path-flow" data-state="${esc(st)}" d="${d}" />`);
  });
  return { viewBox: `0 0 ${width} ${height}`, markup: paths.join("") };
}

function renderTopology() {
  const swarm = state.activeSwarm;
  const vmCount = swarm ? swarm.vm_count : state.vmCount;
  const stage = $("topology-stage");
  stage.dataset.vmCount = String(vmCount);

  const preset = state.presets.find((p) => p.id === state.selectedPresetId);
  $("topo-mission-label").textContent = swarm ? swarm.title : (preset?.label ?? "Custom Mission");

  const modeChip = $("topo-mode-chip");
  if (swarm) {
    const mLabel = modeLabel(swarm.execution_mode);
    modeChip.textContent = `${mLabel} · egress: deny`;
    modeChip.dataset.tone =
      swarm.execution_mode === "cow_fork" || swarm.execution_mode === "demo"
        ? "brand"
        : swarm.execution_mode === "wave_microvm"
          ? "warning"
          : "quiet";
  } else {
    modeChip.textContent = "COW Fork · egress: deny";
    modeChip.dataset.tone = "quiet";
  }

  const fbBanner = $("fallback-banner");
  const notes = [swarm?.fallback_reason];
  if (swarm?.demo_mode) notes.push("Offline demo · simulated results");
  else if (swarm?.inference?.alias_fallbacks) notes.push("Inference used the legacy model name.");
  else if (swarm?.status === "completed" && !swarm.inference?.verified) notes.push("Live inference unverified.");
  fbBanner.textContent = notes.filter(Boolean).join(" ");
  fbBanner.hidden = !fbBanner.textContent;

  const errBanner = $("swarm-error-banner");
  if (swarm?.status === "failed" && swarm.error_message) {
    errBanner.textContent = swarm.error_message;
    errBanner.hidden = false;
  } else {
    errBanner.hidden = true;
  }

  // Elapsed + Teardown readouts
  if (swarm && !state.running) {
    $("topo-elapsed").textContent = swarm.total_ms != null ? fmtMs(swarm.total_ms) : "--";
  } else if (!swarm) {
    $("topo-elapsed").textContent = "--";
  }
  if (swarm) {
    if (swarm.status === "completed" || swarm.status === "failed") {
      $("topo-teardown").textContent = `Cleaned ${swarm.sandboxes_cleaned}/${swarm.sandboxes_total} VMs`;
    } else {
      $("topo-teardown").textContent = `${Math.max(1, swarm.sandboxes_total)} VMs active`;
    }
  } else {
    $("topo-teardown").textContent = "0 active VMs";
  }

  // Export menu buttons
  $("btn-export-diff").disabled = !swarm?.diff_text;
  $("btn-export-json").disabled = !swarm;
  $("btn-open-timing").disabled = !swarm;

  // Parent node
  const parentNode = $("node-parent");
  const parentState = !swarm
    ? "idle"
    : swarm.status === "booting"
      ? "running"
      : swarm.parent_sandbox_id
        ? "passed"
        : swarm.status === "failed"
          ? "failed"
          : "idle";
  parentNode.dataset.state = parentState;
  parentNode.setAttribute("aria-pressed", String(state.selectedNodeId === "parent"));
  $("dot-parent").dataset.state = parentState;
  $("parent-foot").textContent = swarm
    ? `Boot ${swarm.boot_ms != null ? `${Math.round(swarm.boot_ms)} ms` : "--"} · Seed ${swarm.seed_ms != null ? `${Math.round(swarm.seed_ms)} ms` : "--"}`
    : "Boot -- ms · Seed -- ms";

  // Specialist agent cards
  const agents = swarm
    ? swarm.agents
    : (vmCount === 2 ? STANDBY_AGENTS_2 : STANDBY_AGENTS_4).map((a) => ({
        ...a,
        status: "queued",
        sandbox_id: null,
        headline_metric: "Ready",
        total_ms: null,
      }));

  const stackEl = $("agent-stack");
  stackEl.innerHTML = agents
    .map((agent) => {
      const st = swarm ? agent.status : "idle";
      const selected = state.selectedNodeId === agent.role || state.selectedNodeId === agent.id;
      const metric = agent.headline_metric || (st === "running" ? "Running..." : st === "retrying" ? "Retrying..." : st === "forked" ? "Forked" : "Standby");
      const dur = agent.total_ms != null ? fmtMs(agent.total_ms) : st === "running" ? "live" : "--";
      const icon = ROLE_ICONS[agent.role] || ROLE_ICONS.builder;
      const vmShort = agent.sandbox_id ? shortVmId(agent.sandbox_id) : "";
      return `
        <button type="button" class="agent-card" role="listitem" data-node-id="${esc(agent.role)}" data-state="${esc(st)}" aria-pressed="${selected}">
          <span class="port-dot port-left" aria-hidden="true"></span>
          <div class="agent-left">
            <span class="agent-icon" aria-hidden="true">${icon}</span>
            <div class="agent-meta">
              <div class="agent-title-row">
                <span class="agent-name">${esc(agent.label)}</span>
                ${vmShort ? `<span class="agent-vm-id">${esc(vmShort)}</span>` : ""}
              </div>
              <div class="agent-sub">${esc(agent.subtitle)}</div>
            </div>
          </div>
          <div class="agent-right">
            <span class="node-dot" data-state="${esc(st)}"></span>
            <span class="agent-metric tabular-nums">${esc(metric)}</span>
            <span class="agent-dur tabular-nums">${esc(dur)}</span>
          </div>
          <span class="port-dot port-right" aria-hidden="true"></span>
        </button>
      `;
    })
    .join("");

  // Left & Right SVG Bezier Edges
  const leftStates = agents.map((a) => {
    if (!swarm) return "idle";
    if (swarm.status === "forking") return "running";
    if (a.status === "passed") return "passed";
    if (a.status === "failed") return "failed";
    if (a.status === "running" || a.status === "retrying" || a.status === "forked") return "running";
    return "idle";
  });
  const rightStates = agents.map((a) => {
    if (!swarm) return "idle";
    if (a.status === "passed") return "passed";
    if (a.status === "failed") return "failed";
    if (a.status === "running" || a.status === "retrying") return "running";
    return "idle";
  });

  const leftSvg = buildBezierEdges(vmCount, leftStates, "left");
  const rightSvg = buildBezierEdges(vmCount, rightStates, "right");
  const svgLeftEl = $("svg-edges-left");
  svgLeftEl.setAttribute("viewBox", leftSvg.viewBox);
  svgLeftEl.innerHTML = leftSvg.markup;

  const svgRightEl = $("svg-edges-right");
  svgRightEl.setAttribute("viewBox", rightSvg.viewBox);
  svgRightEl.innerHTML = rightSvg.markup;

  // Floating hub pills
  const forkPillBtn = $("fork-pill-btn");
  const forkPillLabel = $("fork-pill-label");
  if (swarm?.fork_ms != null) {
    const prefix = swarm.execution_mode === "wave_microvm" ? "Wave" : "COW fork";
    forkPillLabel.textContent = `${prefix} · ${Math.round(swarm.fork_ms)} ms`;
    forkPillBtn.dataset.tone = "brand";
  } else if (swarm && (swarm.status === "booting" || swarm.status === "forking")) {
    forkPillLabel.textContent = "Forking...";
    forkPillBtn.dataset.tone = "brand";
  } else {
    forkPillLabel.textContent = "COW fork";
    forkPillBtn.dataset.tone = "";
  }

  const verifyPill = $("verify-pill");
  if (swarm?.status === "completed") {
    verifyPill.textContent = `${swarm.exploits_blocked}/${swarm.exploits_total} blocked`;
    verifyPill.dataset.tone = "success";
  } else if (swarm && swarm.status !== "failed") {
    verifyPill.textContent = "Verifying...";
    verifyPill.dataset.tone = "brand";
  } else {
    verifyPill.textContent = "Verify";
    verifyPill.dataset.tone = "";
  }

  // Synthesis / Verified Patch node
  const synthNode = $("node-synthesis");
  const synthState = !swarm
    ? "idle"
    : swarm.status === "completed"
      ? "passed"
      : swarm.status === "failed"
        ? "failed"
        : "running";
  synthNode.dataset.state = synthState;
  synthNode.setAttribute("aria-pressed", String(state.selectedNodeId === "synthesis"));
  $("dot-synthesis").dataset.state = synthState;
  $("synth-badge").textContent = swarm?.status === "completed" ? "VERIFIED" : "PATCH";
  $("synth-sha").textContent = swarm?.patch_sha256 ? `#${swarm.patch_sha256.slice(0, 8)}` : "unsigned";
  $("synth-title").textContent = swarm?.status === "completed" ? "Merged & Signed" : "Verified Patch";

  if (swarm?.diff_text) {
    $("synth-diff-stat").innerHTML = `service.py · <span class="stat-add">+${swarm.diff_additions}</span> <span class="stat-del">−${swarm.diff_deletions}</span>`;
  } else {
    $("synth-diff-stat").textContent = "service.py · waiting";
  }

  if (swarm?.status === "completed") {
    const totalChecks = swarm.tests_total + swarm.exploits_total;
    const passedChecks = swarm.tests_passed + swarm.exploits_blocked;
    $("synth-foot").textContent = `${passedChecks}/${totalChecks} checks · 0 exploits`;
  } else if (swarm?.status === "failed") {
    $("synth-foot").textContent = "Verification failed";
  } else {
    $("synth-foot").textContent = "0 exploits · 0 regressions";
  }
}

// ── KPI Strip Rendering ──────────────────────────────────────────────────────
function renderKpis() {
  const swarm = state.activeSwarm;

  // KPI 1: MicroVM Fork
  if (swarm?.fork_ms != null) {
    $("kpi-fork").innerHTML = `${Math.round(swarm.fork_ms)}<span class="kpi-unit"> ms</span>`;
    $("kpi-fork-sub").textContent = `${swarm.vm_count} isolated VMs · ${modeLabel(swarm.execution_mode)} · egress: deny`;
  } else if (swarm) {
    $("kpi-fork").innerHTML = `...<span class="kpi-unit"> ms</span>`;
    $("kpi-fork-sub").textContent = `Booting ${swarm.vm_count} Firecracker VMs · egress: deny`;
  } else {
    $("kpi-fork").innerHTML = `--<span class="kpi-unit"> ms</span>`;
    $("kpi-fork-sub").textContent = `${state.vmCount} isolated VMs · egress: deny`;
  }

  // KPI 2: Verification
  if (swarm && (swarm.tests_total > 0 || swarm.exploits_total > 0)) {
    const passed = swarm.tests_passed + swarm.exploits_blocked;
    const total = swarm.tests_total + swarm.exploits_total;
    $("kpi-verify").textContent = `${passed} / ${total} passed`;
    const openExploits = Math.max(0, swarm.exploits_total - swarm.exploits_blocked);
    const speedPart =
      swarm.speedup_x && swarm.speedup_x >= 1.2
        ? `${swarm.speedup_x.toFixed(1)}× speedup`
        : swarm.ops_per_sec
          ? fmtOps(swarm.ops_per_sec)
          : "0 regressions";
    $("kpi-verify-sub").textContent = `${openExploits} exploits · ${speedPart}`;
  } else if (swarm && state.running) {
    $("kpi-verify").textContent = "Running";
    $("kpi-verify-sub").textContent = "Executing tests & live exploits";
  } else {
    $("kpi-verify").textContent = "Standby";
    $("kpi-verify-sub").textContent = "0 exploits · 0 regressions";
  }

  // KPI 3: Run Cost
  if (swarm && swarm.cost_usd > 0) {
    $("kpi-cost").textContent = fmtCost(swarm.cost_usd);
    const toks = swarm.prompt_tokens + swarm.completion_tokens;
    $("kpi-cost-sub").textContent = `${toks.toLocaleString()} tok · ${swarm.demo_mode ? "demo" : swarm.inference?.models.join(", ") || "model unverified"}`;
  } else {
    $("kpi-cost").textContent = "$0.000";
    $("kpi-cost-sub").textContent = "0 external API keys";
  }

  // KPI 4: Stack Advantage
  $("kpi-stack").textContent = "1 vendor";
  $("kpi-stack-sub").textContent = "vs 3 stitched · $9 vs $175/mo";
}

// ── Inspector Tabs & Views ───────────────────────────────────────────────────
function selectTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll("#inspector-tabs button").forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  ["terminal", "diff", "redteam", "why"].forEach((name) => {
    const pane = $(`panel-${name}`);
    if (pane) pane.hidden = name !== tab;
  });
}

function selectNode(nodeId, autoSwitchTab = false) {
  state.selectedNodeId = nodeId;
  if (autoSwitchTab) {
    if (nodeId === "synthesis") selectTab("diff");
    else if (nodeId === "red_teamer" && state.activeSwarm?.redteam_matrix?.length) selectTab("redteam");
    else selectTab("terminal");
  }
  renderTopology();
  renderInspector();
}

function renderInspector() {
  const swarm = state.activeSwarm;
  const agents = swarm?.agents ?? [];

  // Ensure selected node exists in current VM topology
  const validIds = new Set(["parent", "synthesis", ...agents.map((a) => a.role)]);
  if (swarm && !validIds.has(state.selectedNodeId)) {
    state.selectedNodeId = agents[0]?.role ?? "parent";
  }

  // Node quick-selector strip inside Terminal tab
  const stripItems = [
    { id: "parent", label: "Parent" },
    ...(swarm
      ? agents.map((a) => ({ id: a.role, label: a.label }))
      : (state.vmCount === 2 ? STANDBY_AGENTS_2 : STANDBY_AGENTS_4).map((a) => ({ id: a.role, label: a.label }))),
    { id: "synthesis", label: "Synthesis" },
  ];
  $("terminal-node-strip").innerHTML = stripItems
    .map(
      (item) =>
        `<button type="button" class="node-chip" data-node-id="${esc(item.id)}" aria-selected="${state.selectedNodeId === item.id}">${esc(item.label)}</button>`,
    )
    .join("");

  // Selected node metadata + terminal log lines
  const selLabel = $("inspector-selected-label");
  const vmMeta = $("terminal-vm-meta");
  const termOut = $("terminal-output");

  if (!swarm) {
    selLabel.textContent = "Standby · launch a swarm to stream live Firecracker stdout";
    vmMeta.textContent = "egress: deny · 512 MiB";
    termOut.innerHTML = `<div class="term-line"><span class="term-ts">--:--:--</span><span class="term-text is-system">Ready. Select a preset or type a custom Python challenge, then click Launch Swarm to fork isolated Firecracker microVMs.</span></div>`;
  } else if (state.selectedNodeId === "parent") {
    selLabel.textContent = `Parent Snapshot · ${swarm.parent_sandbox_id ?? "booting"}`;
    vmMeta.textContent = `boot ${fmtMs(swarm.boot_ms)} · seed ${fmtMs(swarm.seed_ms)} · egress: deny`;
    const lines = [
      { ts: swarm.created_at, stream: "system", text: `Provisioned Firecracker snapshot microVM (${swarm.parent_sandbox_id ?? "pending"}) with template=code-interpreter, 1 vCPU, 512 MiB, egress=deny` },
      swarm.boot_ms != null && { ts: swarm.created_at, stream: "stdout", text: `Warm pool claim completed in ${swarm.boot_ms} ms; seeded service.py, baseline_service.py, tests.py, redteam.py, bench.py in ${swarm.seed_ms ?? 0} ms` },
      swarm.fork_ms != null && {
        ts: swarm.created_at,
        stream: "verdict",
        text: `${modeLabel(swarm.execution_mode)} dispatched ${swarm.vm_count} specialist microVMs in ${swarm.fork_ms} ms${swarm.fork_timing.length ? ` (${swarm.fork_timing.map((p) => `${p.name}=${p.dur_ms}ms`).join(", ")})` : ""}`,
      },
      swarm.cleanup_ms != null && {
        ts: swarm.finished_at ?? swarm.created_at,
        stream: "system",
        text: `Guaranteed finally teardown: destroyed ${swarm.sandboxes_cleaned}/${swarm.sandboxes_total} microVMs in ${swarm.cleanup_ms} ms (0 leaked)`,
      },
    ].filter(Boolean);
    termOut.innerHTML = renderTerminalLines(lines);
  } else if (state.selectedNodeId === "synthesis") {
    selLabel.textContent = `Verified Patch · ${swarm.patch_sha256 ? `#${swarm.patch_sha256}` : swarm.status}`;
    vmMeta.textContent = `total ${fmtMs(swarm.total_ms)} · cost ${fmtCost(swarm.cost_usd)}`;
    const lines = [
      { ts: swarm.created_at, stream: "system", text: `Mission: ${swarm.title} (${swarm.vm_count} specialist VMs · ${modeLabel(swarm.execution_mode)})` },
      { ts: swarm.finished_at ?? swarm.created_at, stream: "stdout", text: `Unit suite: ${swarm.tests_passed}/${swarm.tests_total} passed | Red-team: ${swarm.exploits_blocked}/${swarm.exploits_total} exploits blocked | egress: deny=${swarm.egress_blocked}` },
      swarm.benchmark && {
        ts: swarm.finished_at ?? swarm.created_at,
        stream: "stdout",
        text: `Benchmark: ${fmtOps(swarm.benchmark.ops_per_sec)} (p50 ${swarm.benchmark.p50_us}µs, p99 ${swarm.benchmark.p99_us}µs${swarm.benchmark.speedup_x ? `, ${swarm.benchmark.speedup_x}x vs baseline` : ""})`,
      },
      {
        ts: swarm.finished_at ?? swarm.created_at,
        stream: swarm.status === "completed" ? "verdict" : "stderr",
        text:
          swarm.status === "completed"
            ? `VERIFIED & SIGNED (#${swarm.patch_sha256}) · +${swarm.diff_additions} -${swarm.diff_deletions} lines · ${fmtCost(swarm.cost_usd)}`
            : `SWARM ${swarm.status.toUpperCase()}: ${swarm.error_message ?? "in progress"}`,
      },
    ].filter(Boolean);
    termOut.innerHTML = renderTerminalLines(lines);
  } else {
    const agent = agents.find((a) => a.role === state.selectedNodeId) || agents[0];
    if (agent) {
      selLabel.textContent = `${agent.label} · ${agent.sandbox_id ?? "queued"}`;
      const metricText = agent.headline_metric ?? agent.status;
      const suffix = metricText.toLowerCase().includes("egress") ? "512 MiB" : "egress: deny";
      vmMeta.textContent = `${metricText} · ${fmtMs(agent.total_ms)} · ${suffix}`;
      const logs = agent.logs?.length
        ? agent.logs
        : [{ ts: swarm.created_at, stream: "system", text: `${agent.label} waiting for upstream stage...` }];
      termOut.innerHTML = renderTerminalLines(logs);
      termOut.scrollTop = termOut.scrollHeight;
    }
  }

  renderDiffTab(swarm);
  renderRedTeamTab(swarm);
}

function renderTerminalLines(entries) {
  return entries
    .flatMap((entry) => {
      const ts = entry.ts ? entry.ts.slice(11, 19) : "--:--:--";
      const lines = String(entry.text ?? "").replace(/\r\n/g, "\n").split("\n");
      return lines
        .filter((line, idx) => line.length > 0 || idx === 0)
        .filter((line) => !line.startsWith("REDTEAM_JSON:") && !line.startsWith("BENCH_JSON:"))
        .map(
          (line) =>
            `<div class="term-line"><span class="term-ts">${esc(ts)}</span><span class="term-text is-${esc(entry.stream)}">${esc(line)}</span></div>`,
        );
    })
    .join("");
}

function renderDiffTab(swarm) {
  const diffMeta = $("diff-meta");
  const diffView = $("diff-view");
  const copyBtn = $("btn-copy-diff");

  if (!swarm?.diff_text) {
    diffMeta.textContent = "No verified diff yet. Launch a swarm to synthesize and verify service.py.";
    diffView.innerHTML = `<div class="diff-line is-meta">Waiting for Builder &amp; Benchmarker output...</div>`;
    copyBtn.disabled = true;
    return;
  }

  diffMeta.innerHTML = `service.py · <span class="stat-add">+${swarm.diff_additions}</span> <span class="stat-del">−${swarm.diff_deletions}</span>${swarm.patch_sha256 ? ` · sha256 #${esc(swarm.patch_sha256)}` : ""}`;
  copyBtn.disabled = false;

  const rows = swarm.diff_text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l, i, arr) => i < arr.length - 1 || l !== "")
    .map((line) => {
      let cls = "diff-line";
      if (line.startsWith("@@")) cls += " is-hunk";
      else if (line.startsWith("+++") || line.startsWith("---")) cls += " is-meta";
      else if (line.startsWith("+")) cls += " is-add";
      else if (line.startsWith("-")) cls += " is-del";
      return `<div class="${cls}">${esc(line)}</div>`;
    })
    .join("");
  diffView.innerHTML = rows;
}

function renderRedTeamTab(swarm) {
  const tbody = $("redteam-tbody");
  const pill = $("redteam-summary-pill");
  const benchPill = $("bench-speedup-pill");
  const benchEl = $("bench-content");

  const matrix = swarm?.redteam_matrix ?? [];
  if (!matrix.length) {
    pill.textContent = swarm && state.running ? "Running exploits..." : "Standby";
    pill.dataset.tone = swarm && state.running ? "brand" : "quiet";
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">Run a swarm to execute live exploits inside an egress: deny Firecracker microVM.</td></tr>`;
  } else {
    const appChecks = matrix.filter((c) => c.category !== "egress");
    const blocked = appChecks.filter((c) => c.patched_blocked).length;
    pill.textContent = `${blocked}/${appChecks.length} blocked${swarm.egress_blocked ? " · egress: deny" : ""}`;
    pill.dataset.tone = blocked === appChecks.length ? "success" : "error";

    tbody.innerHTML = matrix
      .map((chk) => {
        const basePill =
          chk.category === "egress"
            ? `<span class="b3-pill" data-tone="brand">Kernel deny</span>`
            : chk.baseline_vulnerable
              ? `<span class="b3-pill" data-tone="error">Vulnerable</span>`
              : `<span class="b3-pill" data-tone="quiet">Hardened</span>`;
        const patchPill = chk.patched_blocked
          ? `<span class="b3-pill" data-tone="success">Blocked</span>`
          : `<span class="b3-pill" data-tone="error">Open</span>`;
        return `
          <tr>
            <td><strong>${esc(chk.name)}</strong><div class="mono-subtle">${esc(chk.vector)}</div></td>
            <td>${basePill}</td>
            <td>${patchPill}</td>
            <td class="mono-subtle">${esc(chk.detail)}</td>
          </tr>
        `;
      })
      .join("");
  }

  const bench = swarm?.benchmark;
  if (!bench) {
    benchPill.textContent = "--";
    benchPill.dataset.tone = "quiet";
    benchEl.innerHTML = `<p class="empty-inline">Benchmark compares patched service.py against baseline_service.py inside a clean Firecracker microVM.</p>`;
  } else {
    const speedup = bench.speedup_x ?? 1;
    benchPill.textContent = speedup >= 1.15 ? `${speedup.toFixed(1)}× faster` : `${speedup.toFixed(2)}× ratio`;
    benchPill.dataset.tone = speedup >= 0.9 ? "success" : "warning";

    const maxOps = Math.max(bench.ops_per_sec, bench.baseline_ops_per_sec ?? 0, 1);
    const patchedPct = Math.max(6, Math.round((bench.ops_per_sec / maxOps) * 100));
    const basePct = bench.baseline_ops_per_sec
      ? Math.max(4, Math.round((bench.baseline_ops_per_sec / maxOps) * 100))
      : 0;

    benchEl.innerHTML = `
      <div class="bench-big tabular-nums">
        <span class="bench-val">${esc(fmtOps(bench.ops_per_sec))}</span>
        <span class="mono-subtle">${bench.samples.toLocaleString()} samples</span>
      </div>
      <div class="bench-bar-group tabular-nums">
        <div class="bench-bar-row">
          <div class="bench-bar-head"><span>Patched microVM</span><strong>${Math.round(bench.ops_per_sec).toLocaleString()} ${esc(bench.unit)}</strong></div>
          <div class="bar-track"><div class="bar-fill is-live" style="width:${patchedPct}%"></div></div>
        </div>
        ${
          bench.baseline_ops_per_sec
            ? `<div class="bench-bar-row">
                <div class="bench-bar-head"><span>Unpatched baseline</span><span>${Math.round(bench.baseline_ops_per_sec).toLocaleString()} ${esc(bench.unit)}</span></div>
                <div class="bar-track"><div class="bar-fill is-muted" style="width:${basePct}%"></div></div>
              </div>`
            : ""
        }
      </div>
      <div class="bench-kv tabular-nums">
        <div class="bench-kv-item"><span class="bench-kv-label">p50 latency</span><span class="bench-kv-val">${bench.p50_us} µs</span></div>
        <div class="bench-kv-item"><span class="bench-kv-label">p99 latency</span><span class="bench-kv-val">${bench.p99_us} µs</span></div>
        <div class="bench-kv-item"><span class="bench-kv-label">Speedup</span><span class="bench-kv-val">${speedup.toFixed(2)}×</span></div>
      </div>
    `;
  }
}

function renderWhyB3IQ() {
  const cmp = state.comparison;
  if (!cmp) return;
  $("why-scale-label").textContent = cmp.scale_label;
  $("why-methodology").textContent = cmp.methodology;
  $("why-caveat").textContent = cmp.caveat;

  const maxMonthly = Math.max(...cmp.stacks.map((s) => s.monthly_usd), 1);
  $("why-grid").innerHTML = cmp.stacks
    .map((s) => {
      const pct = Math.max(5, Math.round((s.monthly_usd / maxMonthly) * 100));
      const ratio = s.highlight ? "Baseline" : `${(s.monthly_usd / cmp.stacks[0].monthly_usd).toFixed(1)}× more`;
      return `
        <article class="stack-card ${s.highlight ? "is-highlight" : ""}">
          <div class="stack-card-head">
            <span class="stack-name">${esc(s.name)}</span>
            <span class="b3-pill" data-tone="${s.highlight ? "brand" : "quiet"}">${esc(s.badge)}</span>
          </div>
          <div class="stack-price-row tabular-nums">
            <span class="stack-price">$${s.monthly_usd.toFixed(2)}</span>
            <span class="stack-per">/mo · ${esc(ratio)}</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill ${s.highlight ? "" : "is-muted"}" style="width:${pct}%"></div>
          </div>
          <ul class="stack-specs tabular-nums">
            <li><strong>12-turn loop:</strong> ${s.p50_loop_s} s p50 / ${s.p99_loop_s} s p99</li>
            <li><strong>Forking:</strong> ${esc(s.fork_capability)}</li>
            <li><strong>Isolation:</strong> ${esc(s.isolation)}</li>
            <li><strong>Persistence:</strong> ${esc(s.persistence)}</li>
            <li><strong>Breakdown:</strong> ${esc(s.cost_breakdown)}</li>
          </ul>
        </article>
      `;
    })
    .join("");
}

function renderHistory() {
  const swarms = state.swarmsHistory;
  $("history-count").textContent = String(swarms.length);
  if (state.stats && state.stats.total_swarms > 0) {
    $("history-stats-sub").textContent = `${state.stats.total_swarms} runs · ${state.stats.total_exploits_blocked} exploits blocked · avg fork ${fmtMs(state.stats.avg_fork_ms)}`;
  } else {
    $("history-stats-sub").textContent = "Persisted in /data/swarm.db";
  }

  const tbody = $("history-tbody");
  if (!swarms.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">No swarms recorded yet. Launch a swarm above to populate SQLite replay history.</td></tr>`;
    return;
  }

  tbody.innerHTML = swarms
    .map((s) => {
      const passed = s.tests_passed + s.exploits_blocked;
      const total = s.tests_total + s.exploits_total;
      const tone = s.status === "completed" ? "success" : s.status === "failed" ? "error" : "brand";
      const opsText =
        s.speedup_x && s.speedup_x >= 1.2
          ? `${fmtOps(s.ops_per_sec)} (${s.speedup_x.toFixed(1)}×)`
          : fmtOps(s.ops_per_sec);
      return `
        <tr>
          <td><strong>${esc(s.title)}</strong> <span class="mono-subtle">${s.vm_count} VMs</span></td>
          <td><span class="b3-pill" data-tone="${s.execution_mode === "cow_fork" ? "brand" : "quiet"}">${esc(modeLabel(s.execution_mode))}</span></td>
          <td class="tabular-nums">${fmtMs(s.fork_ms)}</td>
          <td><span class="b3-pill tabular-nums" data-tone="${tone}">${total > 0 ? `${passed}/${total} ok` : esc(s.status)}</span></td>
          <td class="tabular-nums">${esc(opsText)}</td>
          <td class="tabular-nums">${fmtCost(s.cost_usd)}</td>
          <td>
            <button type="button" class="b3-btn b3-btn-raised" data-size="xs" data-inspect-id="${esc(s.id)}">Inspect</button>
            <button type="button" class="b3-btn b3-btn-ghost" data-size="xs" data-delete-id="${esc(s.id)}">Delete</button>
          </td>
        </tr>
      `;
    })
    .join("");
}

function renderAll() {
  renderKpis();
  renderTopology();
  renderInspector();
  renderHistory();
}

// ── Server-Timing Dialog ─────────────────────────────────────────────────────
function openTimingDialog() {
  const swarm = state.activeSwarm;
  if (!swarm) return;
  const body = $("timing-dialog-body");
  const phases = swarm.fork_timing || [];
  if (!phases.length) {
    body.innerHTML = `
      <p class="b3-label">Execution mode: <strong>${esc(modeLabel(swarm.execution_mode))}</strong></p>
      <p class="mono-subtle">Parent boot: ${fmtMs(swarm.boot_ms)} · Seed: ${fmtMs(swarm.seed_ms)} · Fork/Wave: ${fmtMs(swarm.fork_ms)} · Cleanup: ${fmtMs(swarm.cleanup_ms)}</p>
      ${swarm.fallback_reason ? `<p class="mono-subtle">${esc(swarm.fallback_reason)}</p>` : ""}
    `;
  } else {
    const maxDur = Math.max(...phases.map((p) => p.dur_ms), 1);
    body.innerHTML =
      `<div class="mono-subtle">Parent boot ${fmtMs(swarm.boot_ms)} · ${swarm.vm_count}× ${modeLabel(swarm.execution_mode)} (${fmtMs(swarm.fork_ms)}) · Teardown ${fmtMs(swarm.cleanup_ms)}</div>` +
      phases
        .map((p) => {
          const pct = Math.max(4, Math.round((p.dur_ms / maxDur) * 100));
          return `
            <div class="timing-row tabular-nums">
              <span class="mono-filename">${esc(p.name)}</span>
              <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
              <span style="text-align:right">${p.dur_ms.toFixed(2)} ms</span>
            </div>
          `;
        })
        .join("");
  }
  $("timing-dialog").showModal();
}

// ── Live Swarm Execution & SSE Stream ────────────────────────────────────────
function stopElapsedTimer() {
  if (state.elapsedTimer) {
    clearInterval(state.elapsedTimer);
    state.elapsedTimer = null;
  }
}

function startElapsedTimer() {
  stopElapsedTimer();
  state.runStartedAt = performance.now();
  state.elapsedTimer = setInterval(() => {
    const ms = performance.now() - state.runStartedAt;
    $("topo-elapsed").textContent = `${(ms / 1000).toFixed(2)} s`;
  }, 80);
}

function closeEventSource() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function setRunningUI(isRunning) {
  state.running = isRunning;
  const btn = $("btn-launch");
  btn.disabled = isRunning;
  $("btn-launch-label").textContent = isRunning ? "Swarm Running..." : "Launch Swarm";
  if (isRunning) {
    setRuntimeStatus(`Running ${state.vmCount} VMs`, "brand");
    startElapsedTimer();
  } else {
    stopElapsedTimer();
    setRuntimeStatus("Ready", "live");
  }
}

async function launchSwarm(e) {
  e?.preventDefault();
  if (state.running) return;
  $("form-error").hidden = true;

  const customPrompt = $("input-custom-prompt").value.trim();
  const useCustom = customPrompt.length > 0;
  const payload = {
    preset_id: useCustom ? "custom" : state.selectedPresetId,
    prompt: useCustom ? customPrompt : undefined,
    vm_count: state.vmCount,
  };
  if (state.codeEdited) {
    payload.source_code = $("input-source").value;
    payload.test_code = $("input-tests").value;
  }

  setRunningUI(true);
  closeEventSource();

  try {
    const res = await fetch("./api/swarms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || data.error || `HTTP ${res.status}`);
    }

    state.activeSwarm = data.swarm;
    state.selectedNodeId = data.swarm.agents[0]?.role ?? "builder";
    selectTab("terminal");
    renderAll();
    attachStream(data.swarm.id);
  } catch (err) {
    setRunningUI(false);
    $("form-error").textContent = err.message || String(err);
    $("form-error").hidden = false;
  }
}

function attachStream(swarmId) {
  closeEventSource();
  const es = new EventSource(`./api/swarms/${encodeURIComponent(swarmId)}/events`);
  state.eventSource = es;

  const parse = (ev) => {
    try {
      return JSON.parse(ev.data);
    } catch {
      return null;
    }
  };

  es.addEventListener("snapshot", (ev) => {
    const msg = parse(ev);
    if (msg?.payload?.swarm) {
      state.activeSwarm = msg.payload.swarm;
      renderAll();
    }
  });

  es.addEventListener("parent_booted", (ev) => {
    const msg = parse(ev);
    if (!msg || !state.activeSwarm) return;
    state.activeSwarm.status = "forking";
    state.activeSwarm.parent_sandbox_id = msg.payload.parent_sandbox_id;
    state.activeSwarm.boot_ms = msg.payload.boot_ms;
    state.activeSwarm.seed_ms = msg.payload.seed_ms;
    state.activeSwarm.sandboxes_total = Math.max(1, state.activeSwarm.sandboxes_total);
    renderAll();
  });

  es.addEventListener("fork_complete", (ev) => {
    const msg = parse(ev);
    if (!msg || !state.activeSwarm) return;
    state.activeSwarm.status = "running";
    state.activeSwarm.fork_ms = msg.payload.fork_ms;
    state.activeSwarm.execution_mode = msg.payload.execution_mode;
    state.activeSwarm.fork_timing = msg.payload.fork_timing || [];
    state.activeSwarm.fallback_reason = msg.payload.fallback_reason || null;
    const assigned = msg.payload.agents || [];
    for (const item of assigned) {
      const ag = state.activeSwarm.agents.find((a) => a.id === item.agent_id);
      if (ag) {
        ag.sandbox_id = item.sandbox_id;
        ag.status = "forked";
      }
    }
    renderAll();
  });

  es.addEventListener("agent_started", (ev) => {
    const msg = parse(ev);
    if (!msg || !state.activeSwarm) return;
    const ag = state.activeSwarm.agents.find((a) => a.id === msg.payload.agent_id);
    if (ag) {
      ag.status = msg.payload.status || "running";
      if (msg.payload.sandbox_id) ag.sandbox_id = msg.payload.sandbox_id;
      renderTopology();
      renderInspector();
    }
  });

  es.addEventListener("agent_log", (ev) => {
    const msg = parse(ev);
    if (!msg || !state.activeSwarm) return;
    const ag = state.activeSwarm.agents.find((a) => a.id === msg.payload.agent_id);
    if (ag && msg.payload.entry) {
      ag.logs.push(msg.payload.entry);
      if (state.selectedNodeId === ag.role && state.activeTab === "terminal") {
        renderInspector();
      }
    }
  });

  es.addEventListener("agent_done", (ev) => {
    const msg = parse(ev);
    if (!msg?.payload?.agent || !state.activeSwarm) return;
    const updated = msg.payload.agent;
    const idx = state.activeSwarm.agents.findIndex((a) => a.id === updated.id);
    if (idx >= 0) state.activeSwarm.agents[idx] = updated;
    if (updated.role === "red_teamer" && updated.checks?.length) {
      state.activeSwarm.redteam_matrix = updated.checks;
    }
    if (updated.benchmark) {
      state.activeSwarm.benchmark = updated.benchmark;
    }
    renderAll();
  });

  es.addEventListener("synthesis_done", (ev) => {
    const msg = parse(ev);
    if (msg?.payload?.swarm) {
      state.activeSwarm = msg.payload.swarm;
    }
    closeEventSource();
    setRunningUI(false);
    if (state.activeSwarm?.status === "completed") {
      state.selectedNodeId = "red_teamer";
      showToast(`Swarm verified · ${state.activeSwarm.exploits_blocked}/${state.activeSwarm.exploits_total} exploits blocked`);
    }
    renderAll();
    void loadHistory();
  });

  es.addEventListener("swarm_error", (ev) => {
    const msg = parse(ev);
    closeEventSource();
    setRunningUI(false);
    if (state.activeSwarm && msg?.payload?.error) {
      state.activeSwarm.status = "failed";
      state.activeSwarm.error_message = msg.payload.error;
    }
    renderAll();
    void loadHistory();
  });

  es.onerror = () => {
    if (!state.running) return;
    closeEventSource();
    setTimeout(async () => {
      try {
        const res = await fetch(`./api/swarms/${encodeURIComponent(swarmId)}`);
        if (res.ok) {
          const data = await res.json();
          state.activeSwarm = data.swarm;
          if (data.swarm.status === "completed" || data.swarm.status === "failed") {
            setRunningUI(false);
            renderAll();
            void loadHistory();
          } else {
            attachStream(swarmId);
          }
        }
      } catch {
        setRunningUI(false);
      }
    }, 1000);
  };
}

// ── Data Loading & Actions ───────────────────────────────────────────────────
async function loadHistory(autoSelectLatest = false) {
  try {
    const res = await fetch("./api/swarms?limit=25");
    if (!res.ok) return;
    const data = await res.json();
    state.swarmsHistory = data.swarms || [];
    state.stats = data.stats || null;
    renderHistory();

    if (autoSelectLatest && !state.activeSwarm && state.swarmsHistory.length > 0) {
      await inspectSwarm(state.swarmsHistory[0].id, false);
    }
  } catch {
    // ignore transient network errors
  }
}

async function inspectSwarm(id, scroll = true) {
  const res = await fetch(`./api/swarms/${encodeURIComponent(id)}`);
  if (!res.ok) return;
  const data = await res.json();
  state.activeSwarm = data.swarm;
  state.vmCount = data.swarm.vm_count;
  setVmCount(data.swarm.vm_count);
  if (data.swarm.preset_id && state.presets.some((p) => p.id === data.swarm.preset_id)) {
    state.selectedPresetId = data.swarm.preset_id;
    renderPresetBar();
  }
  state.selectedNodeId = data.swarm.agents.find((a) => a.role === "red_teamer")?.role ?? data.swarm.agents[0]?.role ?? "parent";
  renderAll();
  if (scroll) {
    $("topology-section").scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

async function deleteSwarm(id) {
  const res = await fetch(`./api/swarms/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) {
    showToast("Cannot delete active swarm");
    return;
  }
  if (state.activeSwarm?.id === id) {
    state.activeSwarm = null;
  }
  showToast("Deleted swarm run");
  await loadHistory(false);
  renderAll();
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ── Bootstrap & Event Wiring ─────────────────────────────────────────────────
async function init() {
  $("btn-theme-toggle").addEventListener("click", toggleTheme);
  $("swarm-form").addEventListener("submit", launchSwarm);

  $("btn-history-jump").addEventListener("click", () => {
    $("history-section").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  $("btn-compare-jump").addEventListener("click", () => {
    selectTab("why");
    $("inspector-section").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  $("btn-code-drawer").addEventListener("click", () => {
    const drawer = $("code-drawer");
    const open = drawer.hidden;
    drawer.hidden = !open;
    $("btn-code-drawer").setAttribute("aria-expanded", String(open));
  });

  $("input-source").addEventListener("input", () => {
    state.codeEdited = true;
    updateLineCounters();
  });
  $("input-tests").addEventListener("input", () => {
    state.codeEdited = true;
    updateLineCounters();
  });

  $("preset-bar").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-preset-id]");
    if (btn) {
      state.activeSwarm = state.running ? state.activeSwarm : null;
      selectPreset(btn.dataset.presetId);
    }
  });

  $("vm-count-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-vm-count]");
    if (btn && !state.running) setVmCount(Number(btn.dataset.vmCount));
  });

  $("dag-grid").addEventListener("click", (e) => {
    const node = e.target.closest("[data-node-id]");
    if (node) {
      selectNode(node.dataset.nodeId, true);
    }
  });

  $("fork-pill-btn").addEventListener("click", () => {
    if (state.activeSwarm) openTimingDialog();
  });

  $("inspector-tabs").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-tab]");
    if (tab) selectTab(tab.dataset.tab);
  });

  $("terminal-node-strip").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-node-id]");
    if (chip) selectNode(chip.dataset.nodeId, false);
  });

  $("btn-copy-diff").addEventListener("click", async () => {
    if (!state.activeSwarm?.diff_text) return;
    try {
      await navigator.clipboard.writeText(state.activeSwarm.diff_text);
      showToast("Unified diff copied");
    } catch {
      showToast("Clipboard unavailable");
    }
  });

  $("btn-export-diff").addEventListener("click", () => {
    $("export-menu").open = false;
    if (!state.activeSwarm?.diff_text) return;
    downloadFile(`${state.activeSwarm.id}.diff`, state.activeSwarm.diff_text, "text/plain");
  });

  $("btn-export-json").addEventListener("click", () => {
    $("export-menu").open = false;
    if (!state.activeSwarm) return;
    downloadFile(`${state.activeSwarm.id}.json`, JSON.stringify(state.activeSwarm, null, 2), "application/json");
  });

  $("btn-open-timing").addEventListener("click", () => {
    $("export-menu").open = false;
    openTimingDialog();
  });

  $("btn-refresh-history").addEventListener("click", () => void loadHistory(false));

  $("history-tbody").addEventListener("click", (e) => {
    const inspectBtn = e.target.closest("[data-inspect-id]");
    if (inspectBtn) {
      void inspectSwarm(inspectBtn.dataset.inspectId, true);
      return;
    }
    const delBtn = e.target.closest("[data-delete-id]");
    if (delBtn) {
      void deleteSwarm(delBtn.dataset.deleteId);
    }
  });

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void launchSwarm();
    }
  });

  // Load presets + comparison + persisted SQLite runs + health check
  try {
    const [presetRes, healthRes] = await Promise.all([fetch("./api/presets"), fetch("./healthz")]);
    if (presetRes.ok) {
      const data = await presetRes.json();
      state.presets = data.presets || [];
      state.comparison = data.comparison || null;
      renderWhyB3IQ();
      if (state.presets.length > 0) selectPreset(state.presets[0].id);
    }
    if (healthRes.ok) {
      const health = await healthRes.json();
      setRuntimeStatus(health.demo_mode ? "Demo Ready" : "Ready", "live");
    }
  } catch {
    setRuntimeStatus("Offline", "error");
  }

  await loadHistory(true);
  renderAll();
}

void init();
