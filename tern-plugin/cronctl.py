#!/usr/bin/env python3
"""pi-cron Tern plugin backend: read-only status/logs/history as JSON.

One-shot, no side effects: parses jobs.yaml minimally (descriptions,
schedules, enabled), joins SQLite jobs/runs for fails/last status, and
greps run logs. Never imports pi-cron's TS; independent of the daemon.
Usage: cronctl.py list|logs <job> [--limit N]|history <job> [--limit N]
"""
import json
import os
import re
import sqlite3
import sys

DATA = os.path.expanduser("~/.local/share/pi-cron")
JOBS_YAML = os.path.join(DATA, "config", "jobs.yaml")
STATE_DB = os.path.join(DATA, "state", "state.db")
RUNS = os.path.join(DATA, "runs")
MAX_LOG = 200_000  # cap per log file read


def parse_jobs():
    """Minimal YAML parse: top-level '- id:' blocks -> id, description, schedule, enabled."""
    jobs = []
    cur = None
    try:
        text = open(JOBS_YAML, encoding="utf-8").read()
    except OSError as e:
        return None, f"cannot read jobs.yaml: {e}"
    for line in text.splitlines():
        m = re.match(r"\s+-\s+id:\s*(\S+)", line)
        if m:
            cur = {"id": m.group(1), "description": "", "schedule": "",
                   "enabled_yaml": True}
            jobs.append(cur)
            continue
        if cur is None:
            continue
        m = re.match(r"\s+(description|schedule|enabled):\s*(.*)$", line)
        if m:
            k, v = m.group(1), m.group(2).strip().strip("'\"")
            if k == "enabled":
                cur["enabled_yaml"] = v.lower() not in ("false", "no", "0")
            else:
                cur[k] = v
        elif re.match(r"\S", line):
            cur = None  # back to top level
    return jobs, ""


def job_states():
    try:
        db = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True)
    except sqlite3.Error as e:
        return None, f"cannot open state.db: {e}"
    try:
        rows = db.execute(
            "SELECT id, enabled, fails, last_run_at, last_status FROM jobs"
        ).fetchall()
    except sqlite3.Error as e:
        return None, f"jobs query failed: {e}"
    finally:
        db.close()
    return {r[0]: {"enabled": bool(r[1]), "fails": r[2],
                   "last_run_at": r[3], "last_status": r[4]} for r in rows}, ""


def cmd_list():
    jobs, err = parse_jobs()
    if jobs is None:
        return {"ok": False, "error": err}
    states, err = job_states()
    if states is None:
        return {"ok": False, "error": err}
    out = []
    for j in jobs:
        st = states.get(j["id"], {"enabled": j["enabled_yaml"], "fails": 0,
                                  "last_run_at": None, "last_status": None})
        out.append({**j, **st, "drift": j["enabled_yaml"] != st["enabled"]})
    return {"ok": True, "jobs": out}


def latest_run_dir(job_id):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", job_id):
        return None, "bad job id"
    try:
        names = sorted(n for n in os.listdir(RUNS) if n.startswith(job_id + "-"))
    except OSError as e:
        return None, f"cannot list runs: {e}"
    if not names:
        return None, f"no runs for {job_id}"
    return os.path.join(RUNS, names[-1]), ""


def cmd_logs(job_id, limit):
    rundir, err = latest_run_dir(job_id)
    if rundir is None:
        return {"ok": False, "error": err}
    files = sorted(f for f in os.listdir(rundir)
                   if f.endswith((".log", ".jsonl")) and os.path.isfile(os.path.join(rundir, f)))
    logs = []
    for f in files:
        p = os.path.join(rundir, f)
        try:
            size = os.path.getsize(p)
            with open(p, "rb") as fh:
                if size > MAX_LOG:
                    fh.seek(size - MAX_LOG)
                logs.append({"file": f, "truncated": size > MAX_LOG,
                             "text": fh.read().decode("utf-8", "replace")})
        except OSError as e:
            logs.append({"file": f, "truncated": False,
                         "text": f"<unreadable: {e}>"})
    return {"ok": True, "job": job_id, "dir": os.path.basename(rundir),
            "logs": logs[-limit:] if limit else logs}


def cmd_history(job_id, limit):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", job_id):
        return {"ok": False, "error": "bad job id"}
    try:
        db = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True)
        rows = db.execute(
            "SELECT id, started_at, trigger, status, dir FROM runs "
            "WHERE job_id=? ORDER BY id DESC LIMIT ?",
            (job_id, max(1, min(limit, 50)))).fetchall()
        db.close()
    except sqlite3.Error as e:
        return {"ok": False, "error": f"history query failed: {e}"}
    runs = [{"id": r[0], "started_at": r[1], "trigger": r[2], "status": r[3],
             "dir": os.path.basename(r[4])} for r in rows]
    return {"ok": True, "job": job_id, "runs": runs}


def main(argv):
    if len(argv) < 2 or argv[1] not in ("list", "logs", "history"):
        print(json.dumps({"ok": False, "error": "usage: list|logs <job>|history <job>"}))
        return 2
    if argv[1] == "list":
        res = cmd_list()
    else:
        if len(argv) < 3:
            res = {"ok": False, "error": "usage: logs|history <job-id>"}
        else:
            limit = 10
            if "--limit" in argv:
                try:
                    limit = int(argv[argv.index("--limit") + 1])
                except (ValueError, IndexError):
                    limit = 10
            res = (cmd_logs if argv[1] == "logs" else cmd_history)(argv[2], limit)
    print(json.dumps(res))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
