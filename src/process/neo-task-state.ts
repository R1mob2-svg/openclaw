// Durable Railway NEO ownership. The existing native queue remains the executor;
// this journal is the authority for admission, lease ownership and terminal state.
// SQLite transactions fence claims across lanes and process restarts.
import type { DatabaseSync } from "node:sqlite";

export type NeoTaskStatus = "PENDING" | "QUEUED" | "CLAIMED" | "IN_PROGRESS" | "COMPLETED" | "BLOCKED";
export type NeoTaskRow = {
  id: string; seq: number; status: NeoTaskStatus; descriptor: string;
  owner: string | null; lease_until: number | null; checkpoint: string | null;
  receipt: string | null; updated_at: number;
};
export class NeoTaskState {
  readonly db: DatabaseSync;
  readonly owner: string;
  readonly leaseMs: number;
  constructor(db: DatabaseSync, owner: string, leaseMs = 60_000) {
    this.db = db;
    this.owner = owner;
    this.leaseMs = leaseMs;
    db.exec(`
      CREATE TABLE IF NOT EXISTS neo_task_ownership (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('PENDING','QUEUED','CLAIMED','IN_PROGRESS','COMPLETED','BLOCKED')),
        descriptor TEXT NOT NULL,
        owner TEXT, lease_until INTEGER, checkpoint TEXT, receipt TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS neo_one_active_task
        ON neo_task_ownership ((1)) WHERE status IN ('CLAIMED','IN_PROGRESS');
      CREATE INDEX IF NOT EXISTS neo_task_wait_order ON neo_task_ownership(status,seq);
    `);
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* original failure wins */ }
      throw err;
    }
  }
  get(id: string): NeoTaskRow | undefined {
    return this.db.prepare("SELECT * FROM neo_task_ownership WHERE id=?").get(id) as NeoTaskRow | undefined;
  }
  listOpen(): NeoTaskRow[] {
    return this.db.prepare("SELECT * FROM neo_task_ownership WHERE status IN ('PENDING','QUEUED','CLAIMED','IN_PROGRESS') ORDER BY seq").all() as NeoTaskRow[];
  }
  enqueue(id: string, descriptor: object, now = Date.now(), pending = false): NeoTaskRow {
    if (!id || id.length > 256) throw new Error("NEO_TASK_ID_INVALID");
    return this.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO neo_task_ownership(id,status,descriptor,updated_at) VALUES(?,?,?,?)")
        .run(id, pending ? "PENDING" : "QUEUED", JSON.stringify(descriptor), now);
      const row = this.get(id)!;
      // A later physical callback attaches to its already-persisted pending
      // objective. Never overwrite the original objective or terminal receipt.
      if (!pending && row.status === "PENDING") {
        this.db.prepare("UPDATE neo_task_ownership SET status='QUEUED',updated_at=? WHERE id=? AND status='PENDING'").run(now,id);
      }
      return this.get(id)!;
    });
  }
  attachRecovery(id: string, descriptor: object, now = Date.now()): void {
    this.db.prepare("UPDATE neo_task_ownership SET descriptor=?,updated_at=? WHERE id=? AND status IN (\'PENDING\',\'QUEUED\')")
      .run(JSON.stringify(descriptor),now,id);
  }
  claim(id: string, now = Date.now()): "claimed" | "waiting" | "terminal" {
    return this.transaction(() => {
      const row = this.get(id);
      if (!row || row.status === "COMPLETED" || row.status === "BLOCKED") return "terminal";
      // Expiry alone NEVER authorizes stealing a physical execution. Startup
      // recovery requires exclusive gateway ownership and an expired old lease.
      const active = this.db.prepare("SELECT id FROM neo_task_ownership WHERE status IN ('CLAIMED','IN_PROGRESS')").get();
      if (active) return "waiting";
      // A queued successor is not eligible merely because its predecessor
      // is still PENDING (the dispatch has not yet attached its native runner).
      // Scan the FIFO in the same transaction, block missing/failed dependencies,
      // and let independent work progress without stealing an active lease.
      const candidates = this.db.prepare("SELECT * FROM neo_task_ownership WHERE status='QUEUED' ORDER BY seq").all() as NeoTaskRow[];
      let head: NeoTaskRow | undefined;
      for (const candidate of candidates) {
        let predecessor: unknown;
        try { predecessor = (JSON.parse(candidate.descriptor) as {predecessor?: unknown}).predecessor; }
        catch {
          this.blockPending(candidate.id, "TASK_DESCRIPTOR_CORRUPT", now);
          continue;
        }
        if (predecessor !== undefined) {
          const parent = typeof predecessor === "string" && predecessor !== candidate.id ? this.get(predecessor) : undefined;
          if (!parent || parent.status === "BLOCKED" || parent.seq >= candidate.seq) {
            this.blockPending(candidate.id, "PREDECESSOR_REQUIRES_RECONCILIATION", now);
            continue;
          }
          if (parent.status !== "COMPLETED") continue;
        }
        head = candidate;
        break;
      }
      if (this.get(id)?.status === "BLOCKED") return "terminal";
      if (head?.id !== id || row.status !== "QUEUED") return "waiting";
      const changed = this.db.prepare("UPDATE neo_task_ownership SET status='CLAIMED',owner=?,lease_until=?,updated_at=? WHERE id=? AND status='QUEUED'")
        .run(this.owner, now+this.leaseMs, now, id);
      return changed.changes === 1 ? "claimed" : "waiting";
    });
  }
  begin(id: string, now = Date.now()): void {
    const changed = this.db.prepare("UPDATE neo_task_ownership SET status='IN_PROGRESS',lease_until=?,updated_at=? WHERE id=? AND owner=? AND status='CLAIMED'")
      .run(now+this.leaseMs,now,id,this.owner);
    if (changed.changes !== 1) throw new Error("NEO_TASK_LEASE_LOST");
  }
  renew(id: string, now = Date.now()): boolean {
    return this.db.prepare("UPDATE neo_task_ownership SET lease_until=?,updated_at=? WHERE id=? AND owner=? AND status IN ('CLAIMED','IN_PROGRESS')")
      .run(now+this.leaseMs,now,id,this.owner).changes === 1;
  }
  // Only a caller which has independently verified a replay-safe boundary
  // may checkpoint here. A generic model/tool response is not such a boundary.
  checkpoint(id: string, verified: object, now = Date.now()): void {
    const changed = this.db.prepare("UPDATE neo_task_ownership SET status='CLAIMED',checkpoint=?,lease_until=?,updated_at=? WHERE id=? AND owner=? AND status='IN_PROGRESS'")
      .run(JSON.stringify(verified),now+this.leaseMs,now,id,this.owner);
    if (changed.changes !== 1) throw new Error("NEO_TASK_LEASE_LOST");
  }
  finish(id: string, status: "COMPLETED" | "BLOCKED", receipt: object, now = Date.now()): void {
    const changed = this.db.prepare("UPDATE neo_task_ownership SET status=?,receipt=?,owner=NULL,lease_until=NULL,updated_at=? WHERE id=? AND owner=? AND status IN ('CLAIMED','IN_PROGRESS')")
      .run(status,JSON.stringify(receipt),now,id,this.owner);
    if (changed.changes !== 1) throw new Error("NEO_TASK_TERMINAL_RECEIPT_NOT_PERSISTED");
  }
  blockPending(id: string, reason: string, now = Date.now()): void {
    this.db.prepare("UPDATE neo_task_ownership SET status='BLOCKED',receipt=?,updated_at=? WHERE id=? AND status IN ('PENDING','QUEUED')")
      .run(JSON.stringify({reason}),now,id);
  }
  // Called ONLY after acquiring the existing exclusive gateway process lock.
  // An expired, never-started/verified-safe checkpoint is replayable. A crash
  // during arbitrary tool execution is not: record the exact uncertainty.
  recoverExpired(now = Date.now()): { requeued: string[]; blocked: string[] } {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM neo_task_ownership WHERE owner<>? AND status IN ('CLAIMED','IN_PROGRESS') AND lease_until<=? ORDER BY seq").all(this.owner,now) as NeoTaskRow[];
      const result = { requeued: [] as string[], blocked: [] as string[] };
      for (const row of rows) {
        if (row.status === "CLAIMED") {
          this.db.prepare("UPDATE neo_task_ownership SET status='QUEUED',owner=NULL,lease_until=NULL,updated_at=? WHERE id=?")
            .run(now,row.id);
          result.requeued.push(row.id);
        } else {
          this.db.prepare("UPDATE neo_task_ownership SET status='BLOCKED',owner=NULL,lease_until=NULL,receipt=?,updated_at=? WHERE id=?")
            .run(JSON.stringify({reason:"PROCESS_INTERRUPTED_UNCERTAIN_EFFECTS",checkpoint:row.checkpoint,previousOwner:row.owner}),now,row.id);
          result.blocked.push(row.id);
        }
      }
      return result;
    });
  }
}
