#!/usr/bin/env python3
"""Scan the review queue for work that is stuck but should run, and revive it.

usage: python3 -I skills/doctor/doctor.py scan
       python3 -I skills/doctor/doctor.py revive [--execute] [URL ...]
"""
import json, os, sqlite3, subprocess, sys, time
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DB = os.path.join(ROOT, "review-factory.db")
WORKER_LOG = os.path.join(ROOT, "logs/review-poller/worker.log")
SERVE = "com.c-fo.reviewctl-serve"
SERVICES = [SERVE, "com.c-fo.review-team-poller", "com.c-fo.review-request-sync", "com.c-fo.review-direct-sync", "com.c-fo.review-task-sync", "com.c-fo.review-decide-dm"]
STALE_WAIT = timedelta(hours=1)


def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


def read_file(name):
    row = sqlite3.connect(DB, timeout=30).execute("select body from files where name like ?", (f"%{name}",)).fetchone()
    return json.loads(row[0]) if row else None


def outage_sessions(ids):
    """Sessions whose last result made no API call (synthetic reply: login expired, host outage)."""
    want, hit = set(ids), set()
    if not want or not os.path.exists(WORKER_LOG):
        return hit
    with open(WORKER_LOG, errors="replace") as f:
        for line in f:
            if '"duration_api_ms":0' in line and '"total_cost_usd":0,' in line:
                for s in want:
                    if s in line:
                        hit.add(s)
    return hit


def launchd(label):
    out = subprocess.run(["launchctl", "print", f"gui/{os.getuid()}/{label}"], capture_output=True, text=True).stdout
    return next((l.split("=", 1)[1].strip() for l in out.splitlines() if l.startswith("\tstate =")), "missing")


def scan():
    now = datetime.now(timezone.utc)
    findings = []
    for label in SERVICES:
        state = launchd(label)
        if state not in ("running", "not running"):  # periodic jobs sit at "not running" between runs
            findings.append({"kind": "service", "label": label, "state": state, "fix": "launchctl kickstart -k"})
    auth = read_file("logs/auth-watch.json") or {}
    if auth.get("expired_since"):
        findings.append({"kind": "auth_expired", "since": auth["expired_since"], "fix": "user must run claude /login; do not revive until fixed"})
    q = read_file("logs/queue.json") or {}
    exhausted = {u: j for u, j in q.items() if j.get("state") == "exhausted"}
    outage = outage_sessions([j.get("session_id") for j in exhausted.values() if j.get("session_id")])
    for u, j in exhausted.items():
        cause = "outage" if j.get("session_id") in outage else "own_failure"
        findings.append({"kind": "exhausted", "url": u, "cause": cause, "peer_ok": j.get("peer_ok"), "revivals": j.get("revivals", 0),
                         "finished_at": j.get("finished_at"), "fix": "revive" if cause == "outage" else "read worker.log for session " + str(j.get("session_id"))})
    for u, j in q.items():
        if j.get("state") == "running" and j.get("pid"):
            try:
                os.kill(j["pid"], 0)
            except ProcessLookupError:
                findings.append({"kind": "dead_running", "url": u, "pid": j["pid"], "fix": "revive"})
            except PermissionError:
                pass
        if j.get("state") == "waiting":
            due = ts(j.get("next_at")) or ts(j.get("enqueued_at"))
            if due and now - due > STALE_WAIT:
                findings.append({"kind": "stale_waiting", "url": u, "due": due.isoformat(), "fix": "check queue pause / concurrency in server log"})
    for f in findings:
        print(json.dumps(f, ensure_ascii=False))
    if not findings:
        print(json.dumps({"kind": "healthy"}))


def revive(urls, execute):
    q = read_file("logs/queue.json") or {}
    if not urls:
        exhausted = {u: j for u, j in q.items() if j.get("state") == "exhausted"}
        outage = outage_sessions([j.get("session_id") for j in exhausted.values() if j.get("session_id")])
        urls = [u for u, j in exhausted.items() if j.get("session_id") in outage]
        urls += [u for u, j in q.items() if j.get("state") == "running" and j.get("pid") and not pid_alive(j["pid"])]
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
        q = json.loads(db.execute("select body from files where name like '%logs/queue.json'").fetchone()[0])
        for u in urls:
            j = q.get(u)
            if not j:
                continue
            j.update(state="waiting", attempts=0)
            for k in ("peer_ok", "next_at", "pid", "exit_code"):
                j.pop(k, None)
        db.execute("update files set body=? where name like '%logs/queue.json'", (json.dumps(q, indent=2),))
        db.commit()
    finally:
        r = subprocess.run(["launchctl", "bootstrap", dom, plist], capture_output=True, text=True)
        print(json.dumps({"server": launchd(SERVE), "bootstrap_error": r.stderr.strip() or None}))


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


if __name__ == "__main__":
    a = sys.argv[1:]
    if a[:1] == ["scan"]:
        scan()
    elif a[:1] == ["revive"]:
        revive([x for x in a[1:] if not x.startswith("--")], "--execute" in a)
    else:
        sys.exit(__doc__)
