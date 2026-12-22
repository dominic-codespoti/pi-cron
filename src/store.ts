/** SQLite state via node:sqlite (built-in, zero deps). Job state + run history + scheduler lock. */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JobState, Trigger } from "./types.js";
export class Store {
  private db: DatabaseSync;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        fails INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT, last_status TEXT, last_fire_minute TEXT, updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS runs(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL, week TEXT, trigger TEXT NOT NULL,
        status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
        dir TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runs_job ON runs(job_id, id DESC);
      CREATE TABLE IF NOT EXISTS run_progress(
        run_id INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        pid INTEGER NOT NULL, phase TEXT NOT NULL, deadline INTEGER NOT NULL,
        reason TEXT
      );
      CREATE TRIGGER IF NOT EXISTS runs_clean_progress AFTER DELETE ON runs
        BEGIN DELETE FROM run_progress WHERE run_id=OLD.id; END;
      CREATE TABLE IF NOT EXISTS locks(
        name TEXT PRIMARY KEY, owner TEXT NOT NULL, heartbeat_at TEXT NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  managed(): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='steward_control'").get();
  }

  /** Jobs Steward actually runs, or undefined on an unmanaged host. */
  roster(): Set<string> | undefined {
    if (!this.managed()) return undefined;
    return new Set((this.db.prepare("SELECT job FROM steward_roster").all() as { job: string }[]).map((r) => r.job));
  }

  /** ensure row exists; returns current state merged with config default */
  state(id: string, enabledDefault: boolean): JobState {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as any;
    if (!row) {
      this.db.prepare("INSERT INTO jobs(id, enabled) VALUES(?,?)").run(id, enabledDefault ? 1 : 0);
      return { enabled: enabledDefault, fails: 0 };
    }
    return {
      enabled: row.enabled === 1,
      fails: row.fails,
      lastRunAt: row.last_run_at ?? undefined,
      lastStatus: row.last_status ?? undefined,
      lastFireMinute: row.last_fire_minute ?? undefined,
    };
  }

  patch(id: string, p: Partial<{ enabled: boolean; fails: number; lastRunAt: string; lastStatus: string; lastFireMinute: string }>) {
    this.state(id, true);
    const sets: string[] = ["updated_at=datetime('now')"];
    const vals: any[] = [];
    if (p.enabled !== undefined) {
      sets.push("enabled=?");
      vals.push(p.enabled ? 1 : 0);
    }
    if (p.fails !== undefined) {
      sets.push("fails=?");
      vals.push(p.fails);
    }
    if (p.lastRunAt !== undefined) {
      sets.push("last_run_at=?");
      vals.push(p.lastRunAt);
    }
    if (p.lastStatus !== undefined) {
      sets.push("last_status=?");
      vals.push(p.lastStatus);
    }
    if (p.lastFireMinute !== undefined) {
      sets.push("last_fire_minute=?");
      vals.push(p.lastFireMinute);
    }
    vals.push(id);
    this.db.prepare(`UPDATE jobs SET ${sets.join(",")} WHERE id=?`).run(...vals);
  }

  recordRun(jobId: string, week: string, trigger: Trigger, dir: string, exclusive = false): number {
    if (this.managed()) throw new Error("Steward owns run admission");
    // A new manual/parallel run is NOT evidence that its predecessor died.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Atomic across the daemon, CLI and interactive extension. Never infer
      // that a started mutation is safe to replay just because it is old.
      if (exclusive && this.db.prepare("SELECT 1 FROM runs WHERE job_id=? AND status='running' LIMIT 1").get(jobId)) {
        throw new Error(`Job already running: ${jobId}`);
      }
      const r = this.db
        .prepare("INSERT INTO runs(job_id, week, trigger, status, started_at, dir) VALUES(?,?,?,?,datetime('now'),?)")
        .run(jobId, week, trigger, "running", dir);
      const id = Number(r.lastInsertRowid);
      this.db.prepare("INSERT INTO run_progress(run_id,pid,phase,deadline) VALUES(?,?,'starting',unixepoch()+60)")
        .run(id, process.pid);
      this.db.exec("COMMIT");
      return id;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  progress(id: number, phase: string, budgetMs: number) {
    this.db.prepare("UPDATE run_progress SET phase=?, deadline=unixepoch()+? WHERE run_id=?")
      .run(phase, Math.ceil(budgetMs / 1000), id);
  }

  interrupt(id: number, reason: "owner-exited" | "runner-exception") {
    const result = this.db.prepare("UPDATE runs SET status='orphaned', ended_at=datetime('now') WHERE id=? AND status='running'").run(id);
    if (result.changes) this.db.prepare("UPDATE run_progress SET reason=? WHERE run_id=?").run(reason, id);
  }

  detectExitedOwners() {
    // Only a confirmed missing local owner qualifies. A slow/queued job is not dead.
    if (process.platform !== "linux" || !fs.existsSync("/proc/self/stat")) return;
    const rows = this.db.prepare(`SELECT run_id,pid FROM run_progress
      JOIN runs ON id=run_id WHERE status='running' AND pid<>?`).all(process.pid);
    for (const {run_id, pid} of rows) {
      try {
        fs.statSync(`/proc/${Number(pid)}/stat`);
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "ENOENT") {
          this.interrupt(Number(run_id), "owner-exited");
        }
      }
    }
  }

  claimSlot(jobId: string, key: string) {
    return !!this.db.prepare(`UPDATE jobs SET last_fire_minute=?, updated_at=datetime('now')
      WHERE id=? AND enabled=1 AND last_fire_minute IS NOT ?`).run(key, jobId, key).changes;
  }

  finishRun(runId: number, status: "success" | "failed" | "auth-error" | "dependency-fail") {
    const result = this.db.prepare("UPDATE runs SET status=?, ended_at=datetime('now') WHERE id=? AND status='running'").run(status, runId);
    if (!result.changes) throw new Error("run could not be finalised");
  }

  history(jobId: string, limit = 10): Array<Record<string, unknown>> {
    return this.db.prepare("SELECT * FROM runs WHERE job_id=? ORDER BY id DESC LIMIT ?").all(jobId, limit) as Array<
      Record<string, unknown>
    >;
  }

  /** single-flight across processes. stale owner (>90s heartbeat) is taken over. */
  acquireLock(name: string, owner: string, ttlSec = 90): boolean {
    const row = this.db.prepare("SELECT * FROM locks WHERE name=?").get(name) as any;
    const now = Date.now();
    if (row) {
      const age = (now - Date.parse(row.heartbeat_at)) / 1000;
      if (age < ttlSec && row.owner !== owner) return false;
    }
    this.db
      .prepare("INSERT INTO locks(name, owner, heartbeat_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, heartbeat_at=excluded.heartbeat_at")
      .run(name, owner, new Date(now).toISOString());
    return true;
  }

  heartbeat(name: string, owner: string) {
    this.db.prepare("UPDATE locks SET heartbeat_at=? WHERE name=? AND owner=?").run(new Date().toISOString(), name, owner);
  }

  releaseLock(name: string, owner: string) {
    this.db.prepare("DELETE FROM locks WHERE name=? AND owner=?").run(name, owner);
  }

  pruneRuns(olderThanDays: number): number {
    const r = this.db
      .prepare("DELETE FROM runs WHERE started_at < datetime('now', ?)")
      .run(`-${Math.max(1, Math.floor(olderThanDays))} days`);
    return Number(r.changes);
  }
}
