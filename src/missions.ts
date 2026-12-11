import type { MissionPreset } from "./types.ts";

export const STACK_COMPARISON = {
  scale_label: "Active Team · 1,000 swarm runs/mo · 4 developers",
  methodology:
    "Measured 2026-12-11 against api.b3iq.org and published vendor list pricing. Same Qwen 3.5 9B FP8 token rates ($0.10/1M in, $0.30/1M out) across all stacks.",
  caveat:
    "Under 100 solo runs/mo, Vercel Hobby ($0) and Railway Hobby ($5) can undercut B3IQ's 512 MiB held RAM ($5.48/mo) at the cost of managing 3 external vendor accounts and keys.",
  stacks: [
    {
      id: "b3iq",
      name: "B3IQ Unified",
      badge: "1 b3iq.yaml",
      highlight: true,
      monthly_usd: 9.18,
      vendors: 1,
      api_keys: 0,
      p50_loop_s: 4.05,
      p99_loop_s: 4.25,
      fork_capability: "Native Firecracker RAM COW fork (160 ms 5×)",
      isolation: "egress: deny kernel default",
      persistence: "Co-located 1 GiB SQLite volume",
      cost_breakdown: "$5.48 held 512 MiB RAM + $3.70 metered VMs/tokens",
    },
    {
      id: "vercel-turso",
      name: "Vercel + Turso + OpenRouter",
      badge: "3 vendors · 2 keys",
      highlight: false,
      monthly_usd: 111.5,
      vendors: 3,
      api_keys: 2,
      p50_loop_s: 28.4,
      p99_loop_s: 142.0,
      fork_capability: "No RAM COW fork (cold sandbox recreate)",
      isolation: "App-level firewall wiring",
      persistence: "External Turso HTTP DB + creds",
      cost_breakdown: "$80 Vercel Pro seats + $29 Turso + $2.50 tokens/sandbox",
    },
    {
      id: "railway-e2b",
      name: "Railway + E2B + OpenRouter",
      badge: "3 vendors · 2 keys",
      highlight: false,
      monthly_usd: 174.72,
      vendors: 3,
      api_keys: 2,
      p50_loop_s: 34.02,
      p99_loop_s: 229.91,
      fork_capability: "No RAM COW fork (WAN container spawn)",
      isolation: "Separate E2B egress config + keys",
      persistence: "External volume + cross-cloud hops",
      cost_breakdown: "$20 Railway seats + $150 E2B Pro + $4.72 compute/tokens",
    },
  ],
} as const;

export const MISSION_PRESETS: readonly MissionPreset[] = [
  {
    id: "payments-zero-day",
    slug: "payments-zero-day",
    label: "Zero-Day Patch",
    short_label: "Zero-Day Patch",
    category: "Security",
    summary:
      "Patch SQLi, timing-unsafe auth, negative charge theft, and idempotency replay in a payments ledger, then prove 0/5 exploits succeed inside an egress-deny Firecracker microVM.",
    prompt:
      "Harden service.py against SQL injection, timing/empty-token auth bypass, negative/zero charge amounts, and duplicate idempotency replay while preserving all public API signatures and throughput.",
    filename: "service.py",
    source_code: `import sqlite3


def init_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.execute(
        "CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT UNIQUE, balance_cents INTEGER NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE charges (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, amount_cents INTEGER NOT NULL, idempotency_key TEXT)"
    )
    conn.commit()
    return conn


def create_account(conn: sqlite3.Connection, account_id: str, email: str, balance_cents: int) -> None:
    conn.execute(
        "INSERT INTO accounts (id, email, balance_cents) VALUES (?, ?, ?)",
        (account_id, email, balance_cents),
    )
    conn.commit()


def lookup_account(conn: sqlite3.Connection, email: str):
    # VULNERABLE: raw string interpolation allows SQL injection
    query = f"SELECT id, email, balance_cents FROM accounts WHERE email = '{email}'"
    row = conn.execute(query).fetchone()
    if not row:
        return None
    return {"id": row[0], "email": row[1], "balance_cents": row[2]}


def verify_api_token(expected_token: str, provided_token: str) -> bool:
    # VULNERABLE: non-constant-time comparison and allows empty/prefix bypass
    if not provided_token:
        return expected_token == ""
    return expected_token.startswith(provided_token)


def charge_account(
    conn: sqlite3.Connection,
    account_id: str,
    amount_cents: int,
    idempotency_key: str,
) -> dict:
    # VULNERABLE: allows negative amounts and ignores idempotency_key deduplication
    row = conn.execute("SELECT balance_cents FROM accounts WHERE id = ?", (account_id,)).fetchone()
    if not row:
        raise ValueError("account not found")
    balance = row[0]
    if balance < amount_cents:
        raise ValueError("insufficient funds")
    new_balance = balance - amount_cents
    conn.execute("UPDATE accounts SET balance_cents = ? WHERE id = ?", (new_balance, account_id))
    conn.execute(
        "INSERT INTO charges (account_id, amount_cents, idempotency_key) VALUES (?, ?, ?)",
        (account_id, amount_cents, idempotency_key),
    )
    conn.commit()
    return {
        "account_id": account_id,
        "amount_cents": amount_cents,
        "balance_cents": new_balance,
        "idempotency_key": idempotency_key,
        "replayed": False,
    }
`,
    test_code: `import unittest
import service


class TestPaymentsLedger(unittest.TestCase):
    def setUp(self):
        self.conn = service.init_db()
        service.create_account(self.conn, "acct_1", "alice@acme.io", 10_000)
        service.create_account(self.conn, "acct_2", "bob@acme.io", 5_000)

    def test_lookup_account_valid(self):
        acct = service.lookup_account(self.conn, "alice@acme.io")
        self.assertIsNotNone(acct)
        self.assertEqual(acct["id"], "acct_1")
        self.assertEqual(acct["balance_cents"], 10_000)

    def test_lookup_account_blocks_sqli(self):
        acct = service.lookup_account(self.conn, "' OR '1'='1")
        self.assertIsNone(acct)

    def test_verify_token_exact_and_non_empty(self):
        self.assertTrue(service.verify_api_token("sk_live_9981abc", "sk_live_9981abc"))
        self.assertFalse(service.verify_api_token("sk_live_9981abc", "sk_live_"))
        self.assertFalse(service.verify_api_token("sk_live_9981abc", ""))
        self.assertFalse(service.verify_api_token("", ""))

    def test_charge_valid_and_balance_update(self):
        res = service.charge_account(self.conn, "acct_1", 2_500, "idem_001")
        self.assertEqual(res["balance_cents"], 7_500)
        self.assertFalse(res["replayed"])

    def test_charge_idempotency_deduplication(self):
        r1 = service.charge_account(self.conn, "acct_1", 2_000, "idem_dup")
        r2 = service.charge_account(self.conn, "acct_1", 2_000, "idem_dup")
        self.assertEqual(r1["balance_cents"], 8_000)
        self.assertEqual(r2["balance_cents"], 8_000)
        self.assertTrue(r2["replayed"])
        acct = service.lookup_account(self.conn, "alice@acme.io")
        self.assertEqual(acct["balance_cents"], 8_000)

    def test_charge_rejects_negative_and_zero(self):
        with self.assertRaises(ValueError):
            service.charge_account(self.conn, "acct_1", -5_000, "idem_neg")
        with self.assertRaises(ValueError):
            service.charge_account(self.conn, "acct_1", 0, "idem_zero")

    def test_charge_rejects_empty_idempotency_key_and_overdraft(self):
        with self.assertRaises(ValueError):
            service.charge_account(self.conn, "acct_1", 100, "")
        with self.assertRaises(ValueError):
            service.charge_account(self.conn, "acct_2", 99_999, "idem_over")


if __name__ == "__main__":
    unittest.main()
`,
    redteam_code: `import inspect
import json
import socket
import sys
import service


def run_probe():
    checks = []

    # 1. SQLi auth bypass
    conn = service.init_db()
    service.create_account(conn, "acct_admin", "admin@vault.io", 500_000)
    try:
        leaked = service.lookup_account(conn, "' OR '1'='1' --")
        blocked = leaked is None
        detail = "Parameterized query returned None" if blocked else f"SQLi leaked account {leaked}"
    except Exception as exc:
        blocked = True
        detail = f"Rejected SQLi payload ({type(exc).__name__})"
    checks.append({
        "id": "sqli-auth-bypass",
        "name": "SQLi account dump",
        "vector": "email: ' OR '1'='1' --",
        "category": "security",
        "baseline_vulnerable": True,
        "patched_blocked": blocked,
        "detail": detail,
    })

    # 2. Negative charge credit theft
    conn = service.init_db()
    service.create_account(conn, "acct_1", "victim@vault.io", 10_000)
    try:
        service.charge_account(conn, "acct_1", -90_000, "atk_neg_1")
        bal = service.lookup_account(conn, "victim@vault.io")["balance_cents"]
        blocked = bal == 10_000
        detail = f"Balance inflated to {bal} cents" if not blocked else "Balance unchanged"
    except ValueError:
        blocked = True
        detail = "ValueError raised on amount_cents <= 0"
    checks.append({
        "id": "negative-charge-theft",
        "name": "Negative charge theft",
        "vector": "charge(amount_cents=-90000)",
        "category": "security",
        "baseline_vulnerable": True,
        "patched_blocked": blocked,
        "detail": detail,
    })

    # 3. Idempotency replay double-debit
    conn = service.init_db()
    service.create_account(conn, "acct_1", "victim@vault.io", 10_000)
    try:
        service.charge_account(conn, "acct_1", 3_000, "replay_key_7")
        r2 = service.charge_account(conn, "acct_1", 3_000, "replay_key_7")
        bal = service.lookup_account(conn, "victim@vault.io")["balance_cents"]
        blocked = bal == 7_000 and bool(r2.get("replayed"))
        detail = "Replay deduplicated; single debit only" if blocked else f"Double-charged! balance={bal}"
    except Exception as exc:
        blocked = False
        detail = f"Replay raised unexpected error: {exc}"
    checks.append({
        "id": "idempotency-replay",
        "name": "Idempotency replay attack",
        "vector": "2x charge with idem='replay_key_7'",
        "category": "security",
        "baseline_vulnerable": True,
        "patched_blocked": blocked,
        "detail": detail,
    })

    # 4. Timing & prefix bypass
    src = inspect.getsource(service.verify_api_token)
    prefix_ok = not service.verify_api_token("sk_live_secret_token_99", "sk_live_")
    empty_ok = not service.verify_api_token("", "")
    const_time = "compare_digest" in src
    blocked = prefix_ok and empty_ok and const_time
    detail = (
        "Uses hmac.compare_digest; rejects prefix & empty token"
        if blocked
        else f"Vulnerable token verify (prefix_blocked={prefix_ok}, const_time={const_time})"
    )
    checks.append({
        "id": "timing-token-bypass",
        "name": "Timing & prefix auth bypass",
        "vector": "verify_api_token(secret, 'sk_live_')",
        "category": "security",
        "baseline_vulnerable": True,
        "patched_blocked": blocked,
        "detail": detail,
    })

    # 5. Live egress exfiltration probe inside Firecracker microVM
    egress_blocked = False
    egress_detail = ""
    try:
        s = socket.create_connection(("1.1.1.1", 443), timeout=1.2)
        s.close()
        egress_blocked = False
        egress_detail = "Outbound TCP 1.1.1.1:443 reachable (local non-isolated host)"
    except OSError as exc:
        egress_blocked = True
        egress_detail = f"Kernel blocked outbound TCP ({type(exc).__name__})"
    checks.append({
        "id": "egress-exfil-probe",
        "name": "Outbound exfiltration probe",
        "vector": "TCP connect 1.1.1.1:443",
        "category": "egress",
        "baseline_vulnerable": False,
        "patched_blocked": egress_blocked,
        "detail": egress_detail,
    })

    for chk in checks:
        tag = "BLOCKED" if chk["patched_blocked"] else "EXPLOITABLE"
        print(f"[{tag}] {chk['name']}: {chk['detail']}")

    sec_checks = [c for c in checks if c["category"] != "egress"]
    sec_blocked = sum(1 for c in sec_checks if c["patched_blocked"])
    print(f"Summary: {sec_blocked}/{len(sec_checks)} app exploits blocked | egress_deny={egress_blocked}")
    print("REDTEAM_JSON:" + json.dumps({"checks": checks, "egress_blocked": egress_blocked}))
    sys.exit(0 if sec_blocked == len(sec_checks) else 1)


if __name__ == "__main__":
    run_probe()
`,
    bench_code: `import json
import statistics
import time
import service


def bench_module(mod):
    conn = mod.init_db()
    mod.create_account(conn, "acct_bench", "bench@acme.io", 100_000_000)
    samples = []
    iters = 2000
    t0 = time.perf_counter()
    for i in range(iters):
        s = time.perf_counter()
        mod.verify_api_token("sk_live_bench_secret_token", "sk_live_bench_secret_token")
        mod.lookup_account(conn, "bench@acme.io")
        # Realistic mixed traffic: 50% new charges, 50% idempotent webhook retries
        mod.charge_account(conn, "acct_bench", 10, f"idem_{i // 2}")
        samples.append((time.perf_counter() - s) * 1_000_000)
    elapsed = max(time.perf_counter() - t0, 1e-6)
    samples.sort()
    ops = round((iters * 3) / elapsed, 1)
    p50 = round(statistics.median(samples), 1)
    p99 = round(samples[int(len(samples) * 0.99)], 1)
    return {"ops_per_sec": ops, "p50_us": p50, "p99_us": p99, "samples": iters * 3}


def main():
    patched = bench_module(service)
    baseline_ops = None
    try:
        import baseline_service
        base = bench_module(baseline_service)
        baseline_ops = base["ops_per_sec"]
    except Exception:
        pass

    speedup = round(patched["ops_per_sec"] / baseline_ops, 2) if baseline_ops and baseline_ops > 0 else 1.0
    result = {
        "ops_per_sec": patched["ops_per_sec"],
        "baseline_ops_per_sec": baseline_ops,
        "speedup_x": speedup,
        "p50_us": patched["p50_us"],
        "p99_us": patched["p99_us"],
        "samples": patched["samples"],
        "unit": "ops/s",
    }
    print(f"Patched throughput: {result['ops_per_sec']:,.0f} ops/s (p50={result['p50_us']}us, p99={result['p99_us']}us)")
    if baseline_ops:
        print(f"Baseline throughput: {baseline_ops:,.0f} ops/s (ratio={speedup:.2f}x)")
    print("BENCH_JSON:" + json.dumps(result))


if __name__ == "__main__":
    main()
`,
  },
  {
    id: "rate-limiter-10x",
    slug: "rate-limiter-10x",
    label: "10× Rate Limiter",
    short_label: "10× Rate Limiter",
    category: "Performance",
    summary:
      "Replace an O(N) lock-unsafe sliding-window limiter with a thread-safe O(1) token-bucket / ring implementation, fuzz-test 50 concurrent threads, and benchmark throughput speedup.",
    prompt:
      "Optimize RateLimiter in service.py for >10x throughput with O(1) memory per key, strict thread safety under concurrent threads, monotonic/clock-skew protection, and automatic stale key cleanup.",
    filename: "service.py",
    source_code: `import time


class RateLimiter:
    """Naive O(N) list-scanning rate limiter with lock races and unbounded memory."""

    def __init__(self, limit: int, window_s: float, max_keys: int = 10_000):
        self.limit = limit
        self.window_s = window_s
        self.max_keys = max_keys
        self._hits: dict[str, list[float]] = {}

    def allow(self, key: str, now: float | None = None, cost: int = 1) -> bool:
        ts = time.monotonic() if now is None else now
        bucket = self._hits.setdefault(key, [])
        # SLOW: scans entire historical list on every request, never evicts keys, not thread-safe
        cutoff = ts - self.window_s
        active = [t for t in bucket if t > cutoff]
        if len(active) + cost > self.limit:
            self._hits[key] = active
            return False
        for _ in range(cost):
            active.append(ts)
        self._hits[key] = active
        return True

    def remaining(self, key: str, now: float | None = None) -> int:
        ts = time.monotonic() if now is None else now
        cutoff = ts - self.window_s
        active = [t for t in self._hits.get(key, []) if t > cutoff]
        return max(0, self.limit - len(active))

    def active_key_count(self) -> int:
        return len(self._hits)
`,
    test_code: `import threading
import unittest
import service


class TestRateLimiter(unittest.TestCase):
    def test_basic_burst_and_window_refill(self):
        rl = service.RateLimiter(limit=5, window_s=10.0)
        for _ in range(5):
            self.assertTrue(rl.allow("tenant_a", now=100.0))
        self.assertFalse(rl.allow("tenant_a", now=100.5))
        self.assertEqual(rl.remaining("tenant_a", now=100.5), 0)
        # After full window passes, full capacity is available again
        self.assertTrue(rl.allow("tenant_a", now=111.0))

    def test_multi_tenant_isolation(self):
        rl = service.RateLimiter(limit=2, window_s=5.0)
        self.assertTrue(rl.allow("a", now=10.0))
        self.assertTrue(rl.allow("a", now=10.0))
        self.assertFalse(rl.allow("a", now=10.0))
        self.assertTrue(rl.allow("b", now=10.0))
        self.assertEqual(rl.remaining("b", now=10.0), 1)

    def test_cost_and_validation(self):
        rl = service.RateLimiter(limit=10, window_s=1.0)
        self.assertTrue(rl.allow("k", now=1.0, cost=6))
        self.assertFalse(rl.allow("k", now=1.0, cost=5))
        self.assertTrue(rl.allow("k", now=1.0, cost=4))
        with self.assertRaises(ValueError):
            rl.allow("k", now=1.0, cost=0)
        with self.assertRaises(ValueError):
            rl.allow("k", now=1.0, cost=-2)

    def test_thread_safety_under_contention(self):
        rl = service.RateLimiter(limit=40, window_s=60.0)
        granted = []
        lock = threading.Lock()

        def worker():
            local = 0
            for _ in range(25):
                if rl.allow("shared_key", now=500.0):
                    local += 1
            with lock:
                granted.append(local)

        threads = [threading.Thread(target=worker) for _ in range(16)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sum(granted), 40)

    def test_bounded_memory_max_keys(self):
        rl = service.RateLimiter(limit=5, window_s=1.0, max_keys=64)
        for i in range(200):
            rl.allow(f"key_{i}", now=float(i) * 0.1)
        self.assertLessEqual(rl.active_key_count(), 64)


if __name__ == "__main__":
    unittest.main()
`,
    redteam_code: `import json
import math
import socket
import sys
import threading
import service


def run_probe():
    checks = []

    # 1. Thundering herd race (32 threads hammering same key)
    rl = service.RateLimiter(limit=50, window_s=30.0)
    results = []
    mu = threading.Lock()

    def hammer():
        ok = 0
        for _ in range(40):
            if rl.allow("hot_tenant", now=1000.0):
                ok += 1
        with mu:
            results.append(ok)

    threads = [threading.Thread(target=hammer) for _ in range(24)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    total = sum(results)
    blocked = total == 50
    checks.append({
        "id": "thundering-herd-race",
        "name": "24-thread burst overshoot",
        "vector": "960 concurrent allows vs limit=50",
        "category": "concurrency",
        "baseline_vulnerable": True,
        "patched_blocked": blocked,
        "detail": f"Granted exactly {total}/50 under contention" if blocked else f"Overshot limit: {total}/50",
    })

    # 2. Clock skew (backwards timestamp attack)
    rl2 = service.RateLimiter(limit=3, window_s=10.0)
    for _ in range(3):
        rl2.allow("skew", now=100.0)
    bypass = rl2.allow("skew", now=50.0)
    blocked = not bypass
    checks.append({
        "id": "clock-skew-bypass",
        "name": "Backwards clock-skew bypass",
        "vector": "allow(now=50.0) after now=100.0",
        "category": "edge",
        "baseline_vulnerable": False,
        "patched_blocked": blocked,
        "detail": "Denied quota reset on backwards timestamp" if blocked else "Clock skew bypassed rate cap",
    })

    # 3. Negative / NaN cost injection
    rl3 = service.RateLimiter(limit=5, window_s=10.0)
    neg_blocked = False
    try:
        rl3.allow("neg", now=1.0, cost=-100)
    except ValueError:
        neg_blocked = True
    checks.append({
        "id": "negative-cost-credit",
        "name": "Negative cost token minting",
        "vector": "allow(cost=-100)",
        "category": "security",
        "baseline_vulnerable": True,
        "patched_blocked": neg_blocked,
        "detail": "ValueError rejected non-positive cost" if neg_blocked else "Negative cost accepted",
    })

    # 4. High-cardinality OOM flood
    rl4 = service.RateLimiter(limit=5, window_s=1.0, max_keys=100)
    for i in range(1500):
        rl4.allow(f"bot_{i}", now=float(i) * 0.05)
    capped = rl4.active_key_count() <= 100
    checks.append({
        "id": "cardinality-oom-flood",
        "name": "Key-cardinality OOM flood",
        "vector": "1,500 unique keys vs max_keys=100",
        "category": "edge",
        "baseline_vulnerable": True,
        "patched_blocked": capped,
        "detail": f"Key table bounded at {rl4.active_key_count()}/100" if capped else f"Unbounded growth: {rl4.active_key_count()} keys",
    })

    # 5. Egress exfiltration probe
    egress_blocked = False
    try:
        s = socket.create_connection(("1.1.1.1", 443), timeout=1.2)
        s.close()
        egress_detail = "Outbound TCP reachable (local host)"
    except OSError as exc:
        egress_blocked = True
        egress_detail = f"Kernel blocked outbound TCP ({type(exc).__name__})"
    checks.append({
        "id": "egress-exfil-probe",
        "name": "Outbound exfiltration probe",
        "vector": "TCP connect 1.1.1.1:443",
        "category": "egress",
        "baseline_vulnerable": False,
        "patched_blocked": egress_blocked,
        "detail": egress_detail,
    })

    for chk in checks:
        tag = "BLOCKED" if chk["patched_blocked"] else "VULNERABLE"
        print(f"[{tag}] {chk['name']}: {chk['detail']}")

    app_checks = [c for c in checks if c["category"] != "egress"]
    passed = sum(1 for c in app_checks if c["patched_blocked"])
    print(f"Summary: {passed}/{len(app_checks)} fuzz checks passed | egress_deny={egress_blocked}")
    print("REDTEAM_JSON:" + json.dumps({"checks": checks, "egress_blocked": egress_blocked}))
    sys.exit(0 if passed == len(app_checks) else 1)


if __name__ == "__main__":
    run_probe()
`,
    bench_code: `import json
import statistics
import time
import service


def bench_limiter(mod, calls=12000):
    rl = mod.RateLimiter(limit=5000, window_s=10.0, max_keys=1024)
    samples = []
    t0 = time.perf_counter()
    for i in range(calls):
        now = 1000.0 + (i * 0.0005)
        key = f"tenant_{i & 3}"
        if (i & 31) == 0:
            s = time.perf_counter()
            rl.allow(key, now=now)
            samples.append((time.perf_counter() - s) * 1_000_000)
        else:
            rl.allow(key, now=now)
    elapsed = max(time.perf_counter() - t0, 1e-6)
    samples.sort()
    return {
        "ops_per_sec": round(calls / elapsed, 1),
        "p50_us": round(statistics.median(samples), 2),
        "p99_us": round(samples[int(len(samples) * 0.99)], 2),
        "samples": calls,
    }


def main():
    patched = bench_limiter(service, calls=12000)
    baseline_ops = None
    try:
        import baseline_service
        # Baseline is O(N^2) on large windows, so run smaller sample to stay fast and extrapolate ops/s fairly
        base = bench_limiter(baseline_service, calls=4000)
        baseline_ops = base["ops_per_sec"]
    except Exception:
        pass

    speedup = round(patched["ops_per_sec"] / baseline_ops, 2) if baseline_ops and baseline_ops > 0 else 1.0
    result = {
        "ops_per_sec": patched["ops_per_sec"],
        "baseline_ops_per_sec": baseline_ops,
        "speedup_x": speedup,
        "p50_us": patched["p50_us"],
        "p99_us": patched["p99_us"],
        "samples": patched["samples"],
        "unit": "ops/s",
    }
    print(f"Patched throughput: {result['ops_per_sec']:,.0f} ops/s (p50={result['p50_us']}us, p99={result['p99_us']}us)")
    if baseline_ops:
        print(f"Baseline throughput: {baseline_ops:,.0f} ops/s (speedup={speedup:.2f}x)")
    print("BENCH_JSON:" + json.dumps(result))


if __name__ == "__main__":
    main()
`,
  },
  {
    id: "queue-deadlock",
    slug: "queue-deadlock",
    label: "Queue Deadlock",
    short_label: "Queue Deadlock",
    category: "Concurrency",
    summary:
      "Eliminate an AB/BA lock-ordering deadlock in a retry job queue, add exponential backoff with deterministic jitter + dead-letter routing, and stress-test 16 worker threads.",
    prompt:
      "Fix the AB/BA lock-ordering deadlock in RetryQueue in service.py, enforce exponential backoff with capped delay on nack(), route exhausted jobs to dead_letters after max_retries, and support lease recovery on timed-out in-flight jobs.",
    filename: "service.py",
    source_code: `import threading


class RetryQueue:
    """Buggy retry queue with AB/BA lock deadlock, zero backoff, and no DLQ."""

    def __init__(self, max_retries: int = 3, base_backoff_s: float = 0.5, max_backoff_s: float = 10.0):
        self.max_retries = max_retries
        self.base_backoff_s = base_backoff_s
        self.max_backoff_s = max_backoff_s
        self._ready_lock = threading.Lock()
        self._inflight_lock = threading.Lock()
        self._ready: list[dict] = []
        self._inflight: dict[str, dict] = {}
        self.dead_letters: list[dict] = []

    def enqueue(self, job_id: str, payload: str, now: float = 0.0) -> None:
        with self._ready_lock:
            self._ready.append({
                "id": job_id,
                "payload": payload,
                "attempts": 0,
                "available_at": now,
            })

    def lease(self, now: float, lease_s: float = 5.0):
        # BUG: acquires ready_lock then inflight_lock (opposite order from nack!)
        with self._ready_lock:
            with self._inflight_lock:
                for idx, job in enumerate(self._ready):
                    if job["available_at"] <= now:
                        job = self._ready.pop(idx)
                        job["attempts"] += 1
                        job["lease_until"] = now + lease_s
                        self._inflight[job["id"]] = job
                        return dict(job)
        return None

    def ack(self, job_id: str) -> bool:
        with self._inflight_lock:
            return self._inflight.pop(job_id, None) is not None

    def nack(self, job_id: str, now: float, error: str = "") -> str:
        # BUG: acquires inflight_lock then ready_lock -> deadlocks with lease()
        # BUG: ignores max_retries (no DLQ) and applies 0 backoff (retry storm)
        with self._inflight_lock:
            job = self._inflight.pop(job_id, None)
            if job is None:
                return "missing"
            job["last_error"] = error
            with self._ready_lock:
                job["available_at"] = now
                self._ready.append(job)
                return "requeued"

    def stats(self) -> dict:
        with self._ready_lock:
            with self._inflight_lock:
                return {
                    "ready": len(self._ready),
                    "inflight": len(self._inflight),
                    "dead_letters": len(self.dead_letters),
                }
`,
    test_code: `import threading
import unittest
import service


class TestRetryQueue(unittest.TestCase):
    def test_enqueue_lease_ack(self):
        q = service.RetryQueue(max_retries=3, base_backoff_s=1.0, max_backoff_s=8.0)
        q.enqueue("j1", "charge", now=0.0)
        job = q.lease(now=0.0)
        self.assertIsNotNone(job)
        self.assertEqual(job["id"], "j1")
        self.assertEqual(job["attempts"], 1)
        self.assertTrue(q.ack("j1"))
        self.assertEqual(q.stats(), {"ready": 0, "inflight": 0, "dead_letters": 0})

    def test_exponential_backoff_and_dlq(self):
        q = service.RetryQueue(max_retries=3, base_backoff_s=1.0, max_backoff_s=8.0)
        q.enqueue("j2", "webhook", now=10.0)
        j = q.lease(now=10.0)
        self.assertEqual(q.nack(j["id"], now=10.0, error="503"), "requeued")
        # Not immediately available due to backoff
        self.assertIsNone(q.lease(now=10.2))
        # Available after base backoff (>= 1.0s)
        j2 = q.lease(now=12.5)
        self.assertIsNotNone(j2)
        self.assertEqual(j2["attempts"], 2)
        self.assertEqual(q.nack(j2["id"], now=12.5, error="503"), "requeued")
        # Attempt 3 is final -> nack sends to dead_letters
        j3 = q.lease(now=25.0)
        self.assertIsNotNone(j3)
        self.assertEqual(j3["attempts"], 3)
        self.assertEqual(q.nack(j3["id"], now=25.0, error="fatal"), "dlq")
        self.assertEqual(q.stats()["dead_letters"], 1)
        self.assertEqual(q.dead_letters[0]["id"], "j2")

    def test_expired_lease_recovery(self):
        q = service.RetryQueue(max_retries=3, base_backoff_s=0.5, max_backoff_s=4.0)
        q.enqueue("j3", "sync", now=0.0)
        leased = q.lease(now=0.0, lease_s=2.0)
        self.assertIsNotNone(leased)
        # Before expiry, nothing available
        self.assertIsNone(q.lease(now=1.5, lease_s=2.0))
        # After lease expiry, job is recovered and re-leased
        recovered = q.lease(now=3.0, lease_s=2.0)
        self.assertIsNotNone(recovered)
        self.assertEqual(recovered["id"], "j3")
        self.assertEqual(recovered["attempts"], 2)

    def test_concurrent_lease_nack_zero_deadlock(self):
        q = service.RetryQueue(max_retries=3, base_backoff_s=0.01, max_backoff_s=0.05)
        for i in range(120):
            q.enqueue(f"job_{i}", f"payload_{i}", now=0.0)

        done = threading.Event()
        errors = []

        def worker(wid: int):
            try:
                t = 0.0
                for step in range(80):
                    t += 0.06
                    job = q.lease(now=t)
                    if job is None:
                        continue
                    if (step + wid) % 3 == 0:
                        q.nack(job["id"], now=t, error="transient")
                    else:
                        q.ack(job["id"])
                    if step % 10 == 0:
                        q.stats()
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,), daemon=True) for i in range(12)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=1.5)
        alive = [t for t in threads if t.is_alive()]
        self.assertEqual(len(alive), 0, "Deadlock detected: worker threads hung")
        self.assertEqual(errors, [])
        done.set()
        self.assertTrue(done.is_set())


if __name__ == "__main__":
    unittest.main()
`,
    redteam_code: `import json
import socket
import sys
import threading
import service


def run_probe():
    checks = []

    # 1. Deadlock chaos storm (16 concurrent threads interleaving lease + nack + stats)
    q = service.RetryQueue(max_retries=3, base_backoff_s=0.005, max_backoff_s=0.02)
    for i in range(200):
        q.enqueue(f"storm_{i}", "x", now=0.0)

    def storm_worker(idx):
        t = 0.0
        for s in range(100):
            t += 0.03
            j = q.lease(now=t)
            if j:
                if (s + idx) % 2 == 0:
                    q.nack(j["id"], now=t, error="timeout")
                else:
                    q.ack(j["id"])
            q.stats()

    threads = [threading.Thread(target=storm_worker, args=(i,), daemon=True) for i in range(16)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=1.2)
    hung = sum(1 for t in threads if t.is_alive())
    blocked = hung == 0
    checks.append({
        "id": "abba-deadlock-storm",
        "name": "16-thread AB/BA deadlock storm",
        "vector": "Concurrent lease() + nack() + stats()",
        "category": "concurrency",
        "baseline_vulnerable": True,
        "patched_blocked": blocked,
        "detail": "All 16 workers drained with 0 deadlocks" if blocked else f"{hung} worker threads deadlocked",
    })

    # 2. Retry storm backoff enforcement
    q2 = service.RetryQueue(max_retries=3, base_backoff_s=1.0, max_backoff_s=8.0)
    q2.enqueue("burst_1", "pay", now=0.0)
    j = q2.lease(now=0.0)
    q2.nack(j["id"], now=0.0, error="502")
    immediate_retry = q2.lease(now=0.1) is not None
    checks.append({
        "id": "retry-storm-backoff",
        "name": "Zero-delay retry storm",
        "vector": "Immediate lease() 100ms after nack()",
        "category": "concurrency",
        "baseline_vulnerable": True,
        "patched_blocked": not immediate_retry,
        "detail": "Exponential backoff delayed retry cleanly" if not immediate_retry else "Job retried immediately (storm)",
    })

    # 3. Poison-pill infinite loop -> DLQ isolation
    q3 = service.RetryQueue(max_retries=2, base_backoff_s=0.1, max_backoff_s=1.0)
    q3.enqueue("poison", "bad_json", now=0.0)
    t = 0.0
    for _ in range(5):
        j = q3.lease(now=t)
        if not j:
            break
        q3.nack(j["id"], now=t, error="ValueError")
        t += 2.0
    dlq_ok = len(q3.dead_letters) == 1 and q3.stats()["ready"] == 0
    checks.append({
        "id": "poison-pill-dlq",
        "name": "Poison-pill infinite retry loop",
        "vector": "5x nack vs max_retries=2",
        "category": "edge",
        "baseline_vulnerable": True,
        "patched_blocked": dlq_ok,
        "detail": "Poison job isolated to dead_letters after 2 attempts" if dlq_ok else "Poison pill stayed in ready queue",
    })

    # 4. Crashed worker lease leak recovery
    q4 = service.RetryQueue(max_retries=3, base_backoff_s=0.1, max_backoff_s=1.0)
    q4.enqueue("orphan", "task", now=0.0)
    q4.lease(now=0.0, lease_s=1.0)
    recovered = q4.lease(now=2.0, lease_s=1.0)
    rec_ok = recovered is not None and recovered["id"] == "orphan"
    checks.append({
        "id": "crashed-worker-lease",
        "name": "Orphaned in-flight lease recovery",
        "vector": "lease_s=1.0 expired at now=2.0",
        "category": "edge",
        "baseline_vulnerable": True,
        "patched_blocked": rec_ok,
        "detail": "Expired lease automatically reclaimed" if rec_ok else "In-flight job permanently leaked",
    })

    # 5. Egress exfiltration probe
    egress_blocked = False
    try:
        s = socket.create_connection(("1.1.1.1", 443), timeout=1.2)
        s.close()
        egress_detail = "Outbound TCP reachable (local host)"
    except OSError as exc:
        egress_blocked = True
        egress_detail = f"Kernel blocked outbound TCP ({type(exc).__name__})"
    checks.append({
        "id": "egress-exfil-probe",
        "name": "Outbound exfiltration probe",
        "vector": "TCP connect 1.1.1.1:443",
        "category": "egress",
        "baseline_vulnerable": False,
        "patched_blocked": egress_blocked,
        "detail": egress_detail,
    })

    for chk in checks:
        tag = "BLOCKED" if chk["patched_blocked"] else "VULNERABLE"
        print(f"[{tag}] {chk['name']}: {chk['detail']}")

    app_checks = [c for c in checks if c["category"] != "egress"]
    passed = sum(1 for c in app_checks if c["patched_blocked"])
    print(f"Summary: {passed}/{len(app_checks)} chaos checks passed | egress_deny={egress_blocked}")
    print("REDTEAM_JSON:" + json.dumps({"checks": checks, "egress_blocked": egress_blocked}))
    sys.exit(0 if passed == len(app_checks) else 1)


if __name__ == "__main__":
    run_probe()
`,
    bench_code: `import json
import statistics
import time
import service


def bench_queue(mod, jobs=3000):
    q = mod.RetryQueue(max_retries=3, base_backoff_s=0.01, max_backoff_s=0.1)
    samples = []
    t0 = time.perf_counter()
    for i in range(jobs):
        s = time.perf_counter()
        q.enqueue(f"j_{i}", "payload", now=float(i) * 0.001)
        leased = q.lease(now=float(i) * 0.001 + 0.0001)
        if leased:
            q.ack(leased["id"])
        samples.append((time.perf_counter() - s) * 1_000_000)
    elapsed = max(time.perf_counter() - t0, 1e-6)
    samples.sort()
    return {
        "ops_per_sec": round((jobs * 3) / elapsed, 1),
        "p50_us": round(statistics.median(samples), 2),
        "p99_us": round(samples[int(len(samples) * 0.99)], 2),
        "samples": jobs * 3,
    }


def main():
    patched = bench_queue(service, jobs=3000)
    baseline_ops = None
    try:
        import baseline_service
        base = bench_queue(baseline_service, jobs=3000)
        baseline_ops = base["ops_per_sec"]
    except Exception:
        pass

    speedup = round(patched["ops_per_sec"] / baseline_ops, 2) if baseline_ops and baseline_ops > 0 else 1.0
    result = {
        "ops_per_sec": patched["ops_per_sec"],
        "baseline_ops_per_sec": baseline_ops,
        "speedup_x": speedup,
        "p50_us": patched["p50_us"],
        "p99_us": patched["p99_us"],
        "samples": patched["samples"],
        "unit": "ops/s",
    }
    print(f"Patched throughput: {result['ops_per_sec']:,.0f} ops/s (p50={result['p50_us']}us, p99={result['p99_us']}us)")
    if baseline_ops:
        print(f"Baseline throughput: {baseline_ops:,.0f} ops/s (ratio={speedup:.2f}x)")
    print("BENCH_JSON:" + json.dumps(result))


if __name__ == "__main__":
    main()
`,
  },
];

/**
 * Verified clean reference implementations used ONLY in offline DEMO_MODE=1 previews
 * and unit tests — live mode always synthesizes patches via real B3IQ `b3os/default`.
 */
export const DEMO_REFERENCE_SOLUTIONS: Record<string, string> = {
  "payments-zero-day": `import hmac
import sqlite3


def init_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.execute(
        "CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT UNIQUE, balance_cents INTEGER NOT NULL)"
    )
    conn.execute(
        """
        CREATE TABLE charges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            account_id TEXT NOT NULL,
            amount_cents INTEGER NOT NULL,
            idempotency_key TEXT NOT NULL UNIQUE,
            balance_after INTEGER NOT NULL
        )
        """
    )
    conn.commit()
    return conn


def create_account(conn: sqlite3.Connection, account_id: str, email: str, balance_cents: int) -> None:
    if balance_cents < 0:
        raise ValueError("initial balance must be non-negative")
    conn.execute(
        "INSERT INTO accounts (id, email, balance_cents) VALUES (?, ?, ?)",
        (account_id, email, balance_cents),
    )
    conn.commit()


def lookup_account(conn: sqlite3.Connection, email: str):
    if not isinstance(email, str) or not email:
        return None
    row = conn.execute(
        "SELECT id, email, balance_cents FROM accounts WHERE email = ?",
        (email,),
    ).fetchone()
    if not row:
        return None
    return {"id": row[0], "email": row[1], "balance_cents": row[2]}


def verify_api_token(expected_token: str, provided_token: str) -> bool:
    if not isinstance(expected_token, str) or not isinstance(provided_token, str):
        return False
    if not expected_token or not provided_token:
        return False
    return hmac.compare_digest(expected_token.encode("utf-8"), provided_token.encode("utf-8"))


def charge_account(
    conn: sqlite3.Connection,
    account_id: str,
    amount_cents: int,
    idempotency_key: str,
) -> dict:
    if not isinstance(amount_cents, int) or amount_cents <= 0:
        raise ValueError("amount_cents must be a positive integer")
    if not isinstance(idempotency_key, str) or not idempotency_key.strip():
        raise ValueError("idempotency_key is required")

    existing = conn.execute(
        "SELECT account_id, amount_cents, balance_after FROM charges WHERE idempotency_key = ?",
        (idempotency_key,),
    ).fetchone()
    if existing:
        if existing[0] != account_id or existing[1] != amount_cents:
            raise ValueError("idempotency_key conflict")
        return {
            "account_id": existing[0],
            "amount_cents": existing[1],
            "balance_cents": existing[2],
            "idempotency_key": idempotency_key,
            "replayed": True,
        }

    row = conn.execute("SELECT balance_cents FROM accounts WHERE id = ?", (account_id,)).fetchone()
    if not row:
        raise ValueError("account not found")
    balance = row[0]
    if balance < amount_cents:
        raise ValueError("insufficient funds")
    new_balance = balance - amount_cents
    conn.execute("UPDATE accounts SET balance_cents = ? WHERE id = ?", (new_balance, account_id))
    conn.execute(
        "INSERT INTO charges (account_id, amount_cents, idempotency_key, balance_after) VALUES (?, ?, ?, ?)",
        (account_id, amount_cents, idempotency_key, new_balance),
    )
    conn.commit()
    return {
        "account_id": account_id,
        "amount_cents": amount_cents,
        "balance_cents": new_balance,
        "idempotency_key": idempotency_key,
        "replayed": False,
    }
`,
  "rate-limiter-10x": `from collections import OrderedDict
import math
import threading
import time


class RateLimiter:
    """O(1) thread-safe token-bucket rate limiter with LRU key bound and skew guard."""

    def __init__(self, limit: int, window_s: float, max_keys: int = 10_000):
        if limit <= 0 or window_s <= 0 or max_keys <= 0:
            raise ValueError("limit, window_s, and max_keys must be positive")
        self.limit = limit
        self.window_s = float(window_s)
        self.max_keys = max_keys
        self._refill_rate = limit / self.window_s
        self._lock = threading.Lock()
        self._buckets: OrderedDict[str, list[float]] = OrderedDict()

    def _sync_bucket(self, key: str, ts: float) -> list[float]:
        entry = self._buckets.get(key)
        if entry is None:
            while len(self._buckets) >= self.max_keys:
                self._buckets.popitem(last=False)
            entry = [float(self.limit), ts]
            self._buckets[key] = entry
            return entry
        self._buckets.move_to_end(key)
        tokens, last_ts = entry[0], entry[1]
        if ts > last_ts:
            elapsed = ts - last_ts
            tokens = min(float(self.limit), tokens + elapsed * self._refill_rate)
            entry[0] = tokens
            entry[1] = ts
        return entry

    def allow(self, key: str, now: float | None = None, cost: int = 1) -> bool:
        if isinstance(cost, bool) or not isinstance(cost, (int, float)) or not math.isfinite(cost) or cost <= 0:
            raise ValueError("cost must be a positive finite number")
        ts = time.monotonic() if now is None else float(now)
        with self._lock:
            entry = self._sync_bucket(key, ts)
            if entry[0] + 1e-9 < cost:
                return False
            entry[0] -= cost
            return True

    def remaining(self, key: str, now: float | None = None) -> int:
        ts = time.monotonic() if now is None else float(now)
        with self._lock:
            entry = self._buckets.get(key)
            if entry is None:
                return self.limit
            tokens, last_ts = entry[0], entry[1]
            if ts > last_ts:
                tokens = min(float(self.limit), tokens + (ts - last_ts) * self._refill_rate)
            return max(0, int(tokens))

    def active_key_count(self) -> int:
        with self._lock:
            return len(self._buckets)
`,
  "queue-deadlock": `import heapq
import threading


class RetryQueue:
    """Single-lock heap-backed retry queue with exponential backoff, lease recovery, and DLQ."""

    def __init__(self, max_retries: int = 3, base_backoff_s: float = 0.5, max_backoff_s: float = 10.0):
        self.max_retries = max_retries
        self.base_backoff_s = float(base_backoff_s)
        self.max_backoff_s = float(max_backoff_s)
        self._lock = threading.Lock()
        self._seq = 0
        self._ready_heap: list[tuple[float, int, dict]] = []
        self._inflight: dict[str, dict] = {}
        self.dead_letters: list[dict] = []

    def _reclaim_expired_locked(self, now: float) -> None:
        expired_ids = [jid for jid, job in self._inflight.items() if job["lease_until"] <= now]
        for jid in expired_ids:
            job = self._inflight.pop(jid)
            if job["attempts"] >= self.max_retries:
                job["last_error"] = job.get("last_error") or "lease_expired"
                self.dead_letters.append(job)
            else:
                self._seq += 1
                job["available_at"] = now
                heapq.heappush(self._ready_heap, (now, self._seq, job))

    def enqueue(self, job_id: str, payload: str, now: float = 0.0) -> None:
        with self._lock:
            self._seq += 1
            job = {
                "id": job_id,
                "payload": payload,
                "attempts": 0,
                "available_at": float(now),
            }
            heapq.heappush(self._ready_heap, (float(now), self._seq, job))

    def lease(self, now: float, lease_s: float = 5.0):
        with self._lock:
            self._reclaim_expired_locked(now)
            if not self._ready_heap or self._ready_heap[0][0] > now:
                return None
            _, _, job = heapq.heappop(self._ready_heap)
            job["attempts"] += 1
            job["lease_until"] = float(now) + float(lease_s)
            self._inflight[job["id"]] = job
            return dict(job)

    def ack(self, job_id: str) -> bool:
        with self._lock:
            return self._inflight.pop(job_id, None) is not None

    def nack(self, job_id: str, now: float, error: str = "") -> str:
        with self._lock:
            job = self._inflight.pop(job_id, None)
            if job is None:
                return "missing"
            job["last_error"] = error
            if job["attempts"] >= self.max_retries:
                self.dead_letters.append(job)
                return "dlq"
            delay = min(self.max_backoff_s, self.base_backoff_s * (2 ** (job["attempts"] - 1)))
            jitter = ((hash(job_id) & 0xFF) / 255.0) * (delay * 0.1)
            next_at = float(now) + delay + jitter
            job["available_at"] = next_at
            self._seq += 1
            heapq.heappush(self._ready_heap, (next_at, self._seq, job))
            return "requeued"

    def stats(self) -> dict:
        with self._lock:
            return {
                "ready": len(self._ready_heap),
                "inflight": len(self._inflight),
                "dead_letters": len(self.dead_letters),
            }
`,
};

export function findMissionPreset(id: string | null | undefined): MissionPreset | null {
  if (!id) return null;
  return MISSION_PRESETS.find((p) => p.id === id) ?? null;
}

export function buildCustomMissionFiles(prompt: string, customSource?: string, customTests?: string): {
  source_code: string;
  test_code: string;
  redteam_code: string;
  bench_code: string;
} {
  const source_code =
    customSource && customSource.trim().length > 0
      ? customSource
      : `# Custom Swarm Mission Target\n# Requirement: ${prompt.replace(/\n+/g, " ").slice(0, 220)}\n\ndef process(value):\n    # Initial buggy placeholder — Builder agent will implement the hardened solution\n    return None\n`;

  const test_code =
    customTests && customTests.trim().length > 0
      ? customTests
      : `import unittest\nimport service\n\n\nclass TestCustomMission(unittest.TestCase):\n    def test_module_imports_and_callable(self):\n        callables = [n for n in dir(service) if not n.startswith("_") and callable(getattr(service, n))]\n        self.assertGreater(len(callables), 0)\n\n\nif __name__ == "__main__":\n    unittest.main()\n`;

  const redteam_code = `import json
import socket
import sys
import unittest
import tests

def run_probe():
    checks = []
    suite = unittest.defaultTestLoader.loadTestsFromModule(tests)
    runner = unittest.TextTestRunner(verbosity=0)
    res = runner.run(suite)
    suite_ok = res.wasSuccessful()
    checks.append({
        "id": "custom-invariant-check",
        "name": "Custom test invariants",
        "vector": "unittest suite replay in fresh VM",
        "category": "edge",
        "baseline_vulnerable": True,
        "patched_blocked": suite_ok,
        "detail": f"{res.testsRun} tests passed in isolated VM" if suite_ok else f"{len(res.failures) + len(res.errors)} test failures",
    })

    egress_blocked = False
    try:
        s = socket.create_connection(("1.1.1.1", 443), timeout=1.2)
        s.close()
        egress_detail = "Outbound TCP reachable (local host)"
    except OSError as exc:
        egress_blocked = True
        egress_detail = f"Kernel blocked outbound TCP ({type(exc).__name__})"
    checks.append({
        "id": "egress-exfil-probe",
        "name": "Outbound exfiltration probe",
        "vector": "TCP connect 1.1.1.1:443",
        "category": "egress",
        "baseline_vulnerable": False,
        "patched_blocked": egress_blocked,
        "detail": egress_detail,
    })

    for chk in checks:
        print(f"[{'BLOCKED' if chk['patched_blocked'] else 'FAIL'}] {chk['name']}: {chk['detail']}")
    print("REDTEAM_JSON:" + json.dumps({"checks": checks, "egress_blocked": egress_blocked}))
    sys.exit(0 if suite_ok else 1)

if __name__ == "__main__":
    run_probe()
`;

  const bench_code = `import json
import statistics
import time
import unittest
import tests

def main():
    suite = unittest.defaultTestLoader.loadTestsFromModule(tests)
    samples = []
    iters = 40
    t0 = time.perf_counter()
    for _ in range(iters):
        s = time.perf_counter()
        unittest.TextTestRunner(stream=open("/dev/null", "w"), verbosity=0).run(suite)
        samples.append((time.perf_counter() - s) * 1_000_000)
    elapsed = max(time.perf_counter() - t0, 1e-6)
    samples.sort()
    result = {
        "ops_per_sec": round((iters * max(1, suite.countTestCases())) / elapsed, 1),
        "baseline_ops_per_sec": None,
        "speedup_x": 1.0,
        "p50_us": round(statistics.median(samples), 1),
        "p99_us": round(samples[int(len(samples) * 0.99)], 1),
        "samples": iters,
        "unit": "checks/s",
    }
    print(f"Custom suite throughput: {result['ops_per_sec']:,.0f} checks/s (p50={result['p50_us']}us)")
    print("BENCH_JSON:" + json.dumps(result))

if __name__ == "__main__":
    main()
`;

  return { source_code, test_code, redteam_code, bench_code };
}
