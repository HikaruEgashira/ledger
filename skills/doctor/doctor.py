#!/usr/bin/env python3
"""Find work that owes a move but is not moving, whatever the reason, and revive jobs.

usage: python3 -I skills/doctor/doctor.py scan [--grace-hours N]
       python3 -I skills/doctor/doctor.py revive [--execute] URL ...

scan compares what should be moving (GitHub review requests, open ledger rows,
authored PRs and tasks on our side) with what the queue is doing. It reports facts
for each stalled item; the cause is for the agent to find.
"""
import json, os, sqlite3, subprocess, sys, time
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DB = os.path.join(ROOT, "review-factory.db")
SERVE = "com.c-fo.reviewctl-serve"
SERVICES = [SERVE, "com.c-fo.review-team-poller", "com.c-fo.review-request-sync", "com.c-fo.review-direct-sync", "com.c-fo.review-task-sync", "com.c-fo.review-mention-sync", "com.c-fo.review-decide-gh"]
# Ledger states where the next move is ours; everything else waits on someone else or is terminal.
OWED_LEDGER = {"queued", "error", "recovering", "approval_pending_verification"}
OWED_AUTHORED = {"mine_changes_requested", "mine_ready_to_merge"}
OWED_TASK = {"triage"}
# Only the company's own work counts; other orgs are personal side work.
ORG_PREFIX = "https://github.com/C-FO/"


def now():
    return datetime.now(timezone.utc)


def ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")) if s else None
    except ValueError:
        return None


def body(name):
    row = sqlite3.connect(DB, timeout=30).execute("select body from files where name = ?", (name,)).fetchone()
    return row[0] if row else None


def jsonl(name):
    return [json.loads(l) for l in (body(name) or "").splitlines() if l.strip()]


def launchd(label):
    out = subprocess.run(["launchctl", "print", f"gui/{os.getuid()}/{label}"], capture_output=True, text=True).stdout
    return next((l.split("=", 1)[1].strip() for l in out.splitlines() if l.startswith("\tstate =")), "missing")


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def requested_prs():
    """Open PRs that directly request this user's review, straight from GitHub."""
    r = subprocess.run(["gh", "search", "prs", "user-review-requested:@me", "--state=open", "--json", "url,updatedAt,isDraft", "--limit", "200"], capture_output=True, text=True)
    if r.returncode or not r.stdout.strip():
        return None
    return [p for p in json.loads(r.stdout) if not p.get("isDraft")]


def owed():
    """Every item whose next move belongs to review-factory, with the time it became owed."""
    items = {}
    ledger = {r["url"]: r for r in jsonl("pull_requests.jsonl")}
    for u, r in ledger.items():
        live = r.get("live") or {}
        if r.get("status") in OWED_LEDGER and live.get("state", "OPEN") == "OPEN" and not live.get("isDraft"):
            items[u] = {"source": "ledger", "status": r["status"], "since": live.get("updatedAt") or r.get("added_at"), "last_error": r.get("last_error")}
    gh = requested_prs()
    if gh is None:
        items["github:review-requested"] = {"source": "github", "status": "gh search failed", "since": None}
    for p in gh or []:
        r = ledger.get(p["url"])
        if p["url"] not in items:
            items[p["url"]] = {"source": "github", "status": f"requested; ledger={r.get('status') if r else 'absent'}", "since": p["updatedAt"]}
    for r in jsonl("authored_prs.jsonl"):
        if r.get("status") in OWED_AUTHORED:
            items[r["url"]] = {"source": "authored", "status": r["status"], "since": r.get("updated_at")}
    for r in jsonl("tasks.jsonl"):
        if r.get("ball") in OWED_TASK:
            items[r.get("url") or r.get("id")] = {"source": "task", "status": r["ball"], "since": r.get("synced_at") or r.get("intake_at")}
    return items


def holds():
    """Intentional holds from the app's own predicates (app/src/doctor-holds.ts)."""
    r = subprocess.run(["bun", "app/src/doctor-holds.ts"], cwd=ROOT, capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f"doctor-holds failed: {r.stderr.strip()[-500:]}")
    return json.loads(r.stdout.strip().splitlines()[-1])


def scan(grace):
    t = now()
    out = []
    held = holds()
    for label in SERVICES:
        state = launchd(label)
        if state not in ("running", "not running"):  # periodic jobs sit at "not running" between runs
            out.append({"kind": "service", "label": label, "state": state})
    health = json.loads(body("logs/worker-health.json") or "{}") if body("logs/worker-health.json") else {}
    if health.get("failing_since"):
        out.append({"kind": "worker_failing", "since": health["failing_since"], "reason": health.get("reason")})
    q = json.loads(body("logs/queue.json") or "{}")
    for key, it in owed().items():
        if key.startswith("https://github.com/") and not key.startswith(ORG_PREFIX):
            continue
        if key in held:
            continue
        job = q.get(key)
        since = ts(it.get("since"))
        if job and job.get("state") == "running" and pid_alive(job.get("pid") or 0):
            continue
        if job and job.get("state") == "waiting" and (ts(job.get("next_at")) or t) > t - timedelta(hours=grace):
            continue
        # A finished job counts as progress only when it ran after the item last changed.
        finished = ts(job.get("finished_at")) if job else None
        if job and job.get("state") == "done" and finished and since and finished >= since:
            continue
        if since and t - since < timedelta(hours=grace):
            continue
        out.append({"kind": "stalled", "item": key, **it,
                    "job": {k: job.get(k) for k in ("state", "attempts", "revivals", "peer_ok", "exit_code", "started_at", "finished_at", "next_at", "session_id", "pid")} if job else None})
    for f in out:
        print(json.dumps(f, ensure_ascii=False))
    if not out:
        print(json.dumps({"kind": "healthy", "owed_checked": True}))


def revive(urls, execute):
    print(json.dumps({"action": "revive" if execute else "would_revive", "urls": urls}))
    if not execute or not urls:
        return
    dom = f"gui/{os.getuid()}"
    plist = os.path.expanduser(f"~/Library/LaunchAgents/{SERVE}.plist")
    # The server holds the queue in memory and rewrites it each tick: stop it before editing the stored copy.
    subprocess.run(["launchctl", "bootout", f"{dom}/{SERVE}"], capture_output=True)
    for _ in range(30):
        if subprocess.run(["launchctl", "print", f"{dom}/{SERVE}"], capture_output=True).returncode:
            break
        time.sleep(1)
    try:
        db = sqlite3.connect(DB, timeout=30)
        db.execute("BEGIN IMMEDIATE")
        q = json.loads(db.execute("select body from files where name = 'logs/queue.json'").fetchone()[0])
        for u in urls:
            j = q.get(u)
            if not j:
                print(json.dumps({"skip": u, "reason": "no queue job; the gap is upstream (intake, ledger status, targets)"}))
                continue
            j.update(state="waiting", attempts=0)
            for k in ("peer_ok", "next_at", "pid", "exit_code"):
                j.pop(k, None)
        db.execute("update files set body=? where name = 'logs/queue.json'", (json.dumps(q, indent=2),))
        db.commit()
    finally:
        r = subprocess.run(["launchctl", "bootstrap", dom, plist], capture_output=True, text=True)
        print(json.dumps({"server": launchd(SERVE), "bootstrap_error": r.stderr.strip() or None}))


if __name__ == "__main__":
    a = sys.argv[1:]
    if a[:1] == ["scan"]:
        scan(float(a[a.index("--grace-hours") + 1]) if "--grace-hours" in a else 1.0)
    elif a[:1] == ["revive"]:
        revive([x for x in a[1:] if not x.startswith("--")], "--execute" in a)
    else:
        sys.exit(__doc__)
