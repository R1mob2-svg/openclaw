import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { NeoTaskState } from "./neo-task-state.js";

const fixture = vi.hoisted(() => ({ database: undefined as unknown }));
vi.mock("../state/openclaw-state-db.js", () => ({
  openOpenClawStateDatabase: () => fixture.database,
}));

it("preserves physical ownership, queued objectives, and cancellation in the native recovery runtime", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "neo-runtime-proof-"));
  const dbPath = path.join(dir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL");
  fixture.database = { db, path: dbPath };
  vi.stubEnv("OPENCLAW_NEO_PROXY_ONLY", "1");
  vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", dir);
  const store = new NeoTaskState(db, "fixture");
  const runtime = await import("./neo-task-runtime.js");
  const classify = () => ({status:"COMPLETED" as const, receipt:{verified:true}});
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  let first: Promise<unknown> | undefined;
  let second: Promise<unknown> | undefined;
  try {
    // A previously started operation with a partial checkpoint is retained,
    // not replayed as a fresh model prompt.
    store.enqueue("old", {recovery:{agentId:"main",sessionId:"s",sessionKey:"k",message:"old"}}, 1);
    expect(store.claim("old", 2)).toBe("claimed");
    store.begin("old", 3);
    store.checkpoint("old", {completed:["verified-step"]}, 4);
    await runtime.recoverNeoTaskRuntime();
    expect(store.get("old")?.status).toBe("BLOCKED");
    expect(runtime.listNeoRecoveryTasks()).toEqual([]);
    runtime.persistNeoPending("no-run", {runId:"no-run",sessionKey:"other"});
    runtime.settleNeoDispatchWithoutNativeRun("no-run","NO_NATIVE_RUN");
    expect(store.get("no-run")?.status).toBe("BLOCKED");
    runtime.persistNeoPending("A", {runId:"A",sessionKey:"k"});
    runtime.persistNeoPending("B", {runId:"B",sessionKey:"k",queuedNative:true});
    runtime.settleNeoDispatchWithoutNativeRun("B","NO_NATIVE_RUN");
    expect(store.get("B")?.status).toBe("PENDING");
    first = runtime.withNeoTask("A", {runId:"A",sessionKey:"k"},undefined,async()=>{
      // The caller exits with a timeout while a physical operation winds down.
      void runtime.withNeoPhysicalExecution(async()=>{ started.push("A"); await gate; });
      throw new Error("fixture timeout");
    },classify);
    const failure = expect(first).rejects.toThrow("fixture timeout");
    await vi.waitFor(()=>expect(started).toEqual(["A"]));
    second = runtime.withNeoTask("B", {runId:"B",sessionKey:"k"},undefined,async()=>{started.push("B");},classify);
    const blocked = expect(second).rejects.toThrow(/NEO_TASK_(PREDECESSOR_BLOCKED|ALREADY_TERMINAL)/);
    await new Promise(resolve=>setTimeout(resolve,300));
    expect(store.get("A")?.status).toBe("IN_PROGRESS");
    expect(started).toEqual(["A"]);
    release();
    await failure;
    await blocked;
    expect(store.get("A")?.status).toBe("BLOCKED");
    expect(store.get("B")?.status).toBe("BLOCKED");
    const cancel = new AbortController();
    cancel.abort(new Error("cancelled"));
    await expect(runtime.withNeoTask("C",{runId:"C"},cancel.signal,async()=>{started.push("C");},classify)).rejects.toThrow("cancelled");
    expect(store.get("C")?.status).toBe("BLOCKED");
    await runtime.withNeoTask("D",{runId:"D"},undefined,async()=>{started.push("D");},classify);
    expect(started).toEqual(["A","D"]);
    expect(store.get("D")?.status).toBe("COMPLETED");
  } finally {
    release();
    await Promise.allSettled([first,second].filter(Boolean));
    db.close();
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true});
  }
});
