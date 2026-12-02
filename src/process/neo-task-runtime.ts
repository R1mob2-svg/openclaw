// Bind persistent task ownership to the existing native execution path.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { captureGeminxTurnContext } from "../gateway/geminx-turn-context.js";
import { redactSecrets } from "../logging/redact.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { NeoTaskState } from "./neo-task-state.js";

type TaskScope = { id: string; closed: boolean; physical: Set<Promise<unknown>> };
const runtime = resolveGlobalSingleton(Symbol.for("openclaw.neoDurableTaskRuntime"), () => ({
  owner: randomUUID(),
  scope: new AsyncLocalStorage<TaskScope>(),
  store: undefined as NeoTaskState | undefined,
  recovered: false,
}));
export function neoDurableTasksEnabled(): boolean {
  return process.env.OPENCLAW_NEO_PROXY_ONLY === "1" && Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim());
}
function state(): NeoTaskState {
  if (!runtime.store?.db.isOpen) {
    runtime.store = new NeoTaskState(openOpenClawStateDatabase().db, runtime.owner);
  }
  return runtime.store;
}
export function neoTaskId(runId: string, sessionId?: string): string {
  return captureGeminxTurnContext()?.id ??
    "neo-run-" + createHash("sha256").update(JSON.stringify([sessionId,runId])).digest("hex");
}
export function neoTaskScopeActive(): boolean {
  return runtime.scope.getStore() !== undefined;
}
type TaskDescriptor = { runId: string; sessionId?: string; sessionKey?: string; objective?: string };
function safeDescriptor(input: TaskDescriptor): TaskDescriptor {
  return { ...input, ...(input.objective === undefined ? {} : { objective: redactSecrets(input.objective) }) };
}
export function persistNeoPending(id: string, descriptor: TaskDescriptor): void {
  if (!neoDurableTasksEnabled()) return;
  const row = state().enqueue(id, safeDescriptor(descriptor), Date.now(), true);
  if (row.status === "COMPLETED" || row.status === "BLOCKED") throw new Error("NEO_TASK_ALREADY_TERMINAL: " + id);
}
export function classifyNeoExecution(result: unknown): { status: "COMPLETED" | "BLOCKED"; receipt: object } {
  const asRecord = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  const outer = asRecord(result);
  const actual = asRecord(outer?.result) ?? outer;
  const meta = asRecord(actual?.meta);
  const payloads = Array.isArray(actual?.payloads) ? actual.payloads : [];
  if (outer?.outcome === "exhausted" || meta?.error || meta?.aborted || meta?.failureSignal ||
      meta?.yielded || meta?.replayInvalid || (Array.isArray(meta?.pendingToolCalls) && meta.pendingToolCalls.length > 0) ||
      payloads.some(payload => asRecord(payload)?.isError)) {
    return { status: "BLOCKED", receipt: { reason:"EXECUTION_TERMINATED_WITHOUT_SUCCESS", objectiveVerified:false } };
  }
  if (!actual || (!payloads.length && meta?.terminalReplyKind !== "silent-empty")) {
    return { status:"BLOCKED", receipt:{ reason:"NO_OBSERVED_TERMINAL_OUTPUT",objectiveVerified:false } };
  }
  return { status:"COMPLETED",receipt:{
    kind:"observed_native_execution_output",
    outputSha256:createHash("sha256").update(JSON.stringify(payloads)).digest("hex"),
    payloadCount:payloads.length, objectiveVerified:false,
  }};
}
export function blockNeoPending(id: string, reason: string): void {
  if (neoDurableTasksEnabled()) state().blockPending(id, reason);
}
/** Called after the existing gateway process lock has been acquired, before
 * opening the gateway listener. A fresh process has no live callback closures.
 * Preserve orphan input and explicitly block it rather than replaying writes. */
export function recoverNeoTaskRuntime(): void {
  if (!neoDurableTasksEnabled() || runtime.recovered) return;
  const store = state();
  store.recoverExpired();
  for (const row of store.listOpen()) {
    if (row.status === "PENDING" || row.status === "QUEUED") {
      store.blockPending(row.id, "GATEWAY_RESTART_REATTACH_REQUIRED: persisted objective retained; no automatic replay of unavailable native callback");
    }
  }
  runtime.recovered = true;
}
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve,ms));

/** The actual embedded task owns a physical promise even if its caller times out.
 * Register that promise with the root lease before invoking the task. */
export async function withNeoPhysicalExecution<T>(task: () => Promise<T>): Promise<T> {
  const scope = runtime.scope.getStore();
  if (!scope) return task();
  if (scope.closed) throw new Error("NEO_TASK_SCOPE_CLOSED");
  const execution = Promise.resolve().then(task);
  scope.physical.add(execution);
  try { return await execution; }
  finally { scope.physical.delete(execution); }
}
export async function withNeoTask<T>(
  id: string, descriptor: TaskDescriptor, abortSignal: AbortSignal | undefined,
  task: () => Promise<T>,
  classify: (result: T) => { status: "COMPLETED" | "BLOCKED"; receipt: object },
): Promise<T> {
  if (!neoDurableTasksEnabled()) return task();
  const parent = runtime.scope.getStore();
  if (parent) {
    if (parent.closed) throw new Error("NEO_TASK_SCOPE_CLOSED");
    return task();
  }
  if (!runtime.recovered) throw new Error("NEO_TASK_STARTUP_RECOVERY_NOT_READY");
  const store = state();
  store.enqueue(id, safeDescriptor(descriptor));
  for (;;) {
    if (abortSignal?.aborted) {
      store.blockPending(id, "CANCELLED_BEFORE_EXECUTION");
      throw abortSignal.reason ?? new Error("NEO_TASK_CANCELLED");
    }
    // The persistent gateway process lock fences old processes. A still-live
    // local lease is never stolen even if the clock passes lease_until.
    const recovered = store.recoverExpired();
    for (const previous of recovered.requeued) {
      if (previous !== id) store.blockPending(previous, "GATEWAY_RESTART_REATTACH_REQUIRED");
    }
    const claim = store.claim(id);
    if (claim === "terminal") throw new Error("NEO_TASK_ALREADY_TERMINAL: " + id);
    if (claim === "claimed") break;
    await delay(250);
  }
  const scope: TaskScope = { id, closed: false, physical: new Set() };
  const renew = setInterval(() => {
    try {
      if (!store.renew(id)) scope.closed = true;
    } catch {
      // Stop admitting further physical runs; keep the existing active row.
      scope.closed = true;
    }
  }, 15_000);
  renew.unref();
  let outcome: { status: "COMPLETED" | "BLOCKED"; receipt: object } = {
    status: "BLOCKED", receipt: { reason: "EXECUTION_DID_NOT_SETTLE" },
  };
  try {
    store.begin(id);
    const result = await runtime.scope.run(scope,task);
    outcome = classify(result);
    return result;
  } catch (err) {
    outcome = { status:"BLOCKED", receipt:{ reason:redactSecrets(err instanceof Error ? err.message : String(err)) } };
    throw err;
  } finally {
    // Prevent late queued callbacks from starting. Keep the durable lease
    // until every physical tool/model execution already admitted has settled.
    scope.closed = true;
    while (scope.physical.size) await Promise.allSettled([...scope.physical]);
    try { store.finish(id,outcome.status,outcome.receipt); }
    finally { clearInterval(renew); }
  }
}
