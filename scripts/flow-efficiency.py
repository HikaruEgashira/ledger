#!/usr/bin/env python3
"""Flow efficiency of ledger PRs: worker touch time / lead time (added_at -> done).

done = merge-ready (merges are the author's call, so a merge-ready PR counts as merged for us):
the earliest of mergeable_at (recorded live), approval.verified_at (the gate only passes a
MERGEABLE, non-draft, CI-green PR), and delivery.merge.merged_at. Rows with none of these are not done.

Touch time = sum of QUEUE_STARTED -> QUEUE_DONE|QUEUE_FAILED intervals (serve log) inside the lead window.
Rows missing any timestamp are counted as missing, never imputed.
Usage: flow-efficiency.py [--db PATH] [--since ISO] [--until ISO]
"""
import argparse, json, sqlite3, statistics as st
from datetime import datetime

def t(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None

ap = argparse.ArgumentParser()
ap.add_argument("--db", default="review-factory.db")
ap.add_argument("--since", default="")
ap.add_argument("--until", default="9999")
a = ap.parse_args()
db = sqlite3.connect(f"file:{a.db}?mode=ro", uri=True)

runs = {}
for msg, in db.execute("select msg from logs where source='serve' and msg like '{\"event\":\"QUEUE_%'"):
    e = json.loads(msg); runs.setdefault(e["url"], []).append((t(e["at"]), e["event"]))
for v in runs.values(): v.sort()

def touch(url, lo, hi):
    tot, start = 0.0, None
    for at, ev in runs.get(url, []):
        if ev == "QUEUE_STARTED": start = at
        elif start and ev in ("QUEUE_DONE", "QUEUE_FAILED"):
            s, e = max(start, lo), min(at, hi)
            if e > s: tot += (e - s).total_seconds()
            start = None
    return tot

rows, missing, src = [], {"added_at": 0}, {}
seg = {k: [] for k in ("intake_to_first_run", "first_run_to_done")}
for data, in db.execute("select data from records where file='pull_requests.jsonl'"):
    d = json.loads(data); dl = d.get("delivery") or {}; ap_ = d.get("approval") or {}
    cands = [(t(v), k) for k, v in (("mergeable_at", d.get("mergeable_at")), ("verified_at", ap_.get("verified_at")),
                                      ("merged_at", (dl.get("merge") or {}).get("merged_at"))) if v]
    if not cands: continue
    done, how = min(cands)
    added = t(d.get("added_at"))
    if not added: missing["added_at"] += 1; continue
    iso = done.isoformat().replace("+00:00", "Z")
    if not (a.since <= iso < a.until): continue
    lead = (done - added).total_seconds()
    if lead <= 0: continue
    src[how] = src.get(how, 0) + 1
    rows.append((lead, touch(d["url"], added, done)))
    first = next((at for at, ev in runs.get(d["url"], []) if ev == "QUEUE_STARTED" and at >= added), None)
    if first and first <= done:
        seg["intake_to_first_run"].append((first - added).total_seconds()); seg["first_run_to_done"].append((done - first).total_seconds())

L, T = sum(r[0] for r in rows), sum(r[1] for r in rows)
print(f"window: [{a.since or '-'}, {a.until}) n={len(rows)} missing={missing} done_source={src}")
print(f"aggregate flow efficiency = touch/lead = {T/3600:.2f}h / {L/3600:.2f}h = {T/L*100 if L else float('nan'):.2f}%")
if rows:
    print(f"median per-PR efficiency = {st.median(r[1]/r[0] for r in rows)*100:.2f}%  median lead = {st.median(r[0] for r in rows)/60:.1f}min  median touch = {st.median(r[1] for r in rows)/60:.1f}min")
for k, v in seg.items():
    print(f"  {k:24s} n={len(v):4d} median={st.median(v)/60 if v else float('nan'):8.1f}min  total={sum(v)/3600:8.1f}h")
