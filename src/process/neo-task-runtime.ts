// Bind persistent task ownership to the existing native execution path.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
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
  return (
    process.env.OPENCLAW_NEO_PROXY_ONLY === "1" &&
    Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim())
  );
}
function state(): NeoTaskState {
  if (!runtime.store?.db.isOpen) {
    const database = openOpenClawStateDatabase();
    const mount = process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim();
    if (!mount || !path.isAbsolute(mount)) throw new Error("NEO_DURABLE_VOLUME_NOT_CONFIGURED");
    const rel = path.relative(path.resolve(mount), database.path);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw new Error("NEO_TASK_DATABASE_OUTSIDE_PERSISTENT_VOLUME");
    }
    // Shared state is WAL-backed; force durable commits for the task journal
    // before acknowledging an accepted owner objective.
    database.db.exec("PRAGMA synchronous=FULL");
    runtime.store = new NeoTaskState(database.db, runtime.owner);
  }
  return runtime.store;
}
export function neoTaskId(runId: string, sessionId?: string): string {
  const turn = captureGeminxTurnContext();
  return (
    (turn && !turn.userInitiated ? turn.taskId : turn?.id) ??
    "neo-run-" +
      createHash("sha256")
        .update(JSON.stringify([sessionId, runId]))
        .digest("hex")
  );
}
export function neoTaskScopeActive(): boolean {
  return runtime.scope.getStore() !== undefined;
}
export type NeoNativeRecovery = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  message: string;
};
type TaskDescriptor = {
  runId: string;
  sessionId?: string;
  sessionKey?: string;
  objective?: string;
  recovery?: NeoNativeRecovery;
  predecessor?: string;
  queuedNative?: boolean;
};
export function neoNativeRecovery(input: NeoNativeRecovery): NeoNativeRecovery | undefined {
  // No credential-bearing, slash-command, attachment or routed payload may
  // be synthesized by recovery. The caller establishes original owner admission.
  return input.message.trim() &&
    !input.message.trimStart().startsWith("/") &&
    redactSecrets(input.message) === input.message &&
    input.message.length <= 128_000
    ? input
    : undefined;
}
function safeDescriptor(input: TaskDescriptor): TaskDescriptor {
  return {
    ...input,
    ...(input.objective === undefined ? {} : { objective: redactSecrets(input.objective) }),
  };
}
export function persistNeoPending(id: string, descriptor: TaskDescriptor): void {
  if (!neoDurableTasksEnabled()) return;
  const store = state();
  const original = store.get(id);
  const predecessor =
    !original && descriptor.sessionKey
      ? store
          .listOpen()
          .filter((row) => {
            try {
              return JSON.parse(row.descriptor).sessionKey === descriptor.sessionKey;
            } catch {
              return false;
            }
          })
          .at(-1)?.id
      : undefined;
  const row = store.enqueue(id, safeDescriptor({ ...descriptor, predecessor }), Date.now(), true);
  if (
    (descriptor.recovery || descriptor.queuedNative) &&
    (row.status === "PENDING" || row.status === "QUEUED")
  ) {
    const prior = JSON.parse(row.descriptor) as TaskDescriptor;
    store.attachRecovery(id, {
      ...prior,
      ...(descriptor.queuedNative ? { queuedNative: true } : {}),
      ...(!prior.recovery && descriptor.recovery ? { recovery: descriptor.recovery } : {}),
    });
  }
  if (row.status === "COMPLETED" || row.status === "BLOCKED")
    throw new Error("NEO_TASK_ALREADY_TERMINAL: " + id);
}
export function classifyNeoExecution(result: unknown): {
  status: "COMPLETED" | "BLOCKED";
  receipt: object;
} {
  const asRecord = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const outer = asRecord(result);
  if (outer?.kind === "final") {
    return {
      status: "BLOCKED",
      receipt: { reason: "EXECUTION_TERMINATED_WITHOUT_SUCCESS", objectiveVerified: false },
    };
  }
  const actual = asRecord(outer?.runResult) ?? asRecord(outer?.result) ?? outer;
  const meta = asRecord(actual?.meta);
  const payloads = Array.isArray(actual?.payloads) ? actual.payloads : [];
  const stopReason = typeof meta?.stopReason === "string" ? meta.stopReason : undefined;
  const invalidStopReason =
    stopReason !== undefined && stopReason !== "stop" && stopReason !== "end_turn";
  const hasFatalErrorPayload = payloads.some((payload) => {
    const rec = asRecord(payload);
    if (!rec?.isError) return false;
    return getReplyPayloadMetadata(rec)?.nonTerminalToolErrorWarning !== true;
  });
  // Replay safety (`meta.replayInvalid`) only prevents auto-replaying side effects
  // on crash/restart; it must never mark a completed tool-using run as BLOCKED.
  if (
    outer?.outcome === "exhausted" ||
    outer?.fallbackExhausted === true ||
    meta?.error ||
    meta?.aborted ||
    meta?.timedOut === true ||
    meta?.failureSignal ||
    meta?.yielded ||
    invalidStopReason ||
    (Array.isArray(meta?.pendingToolCalls) && meta.pendingToolCalls.length > 0) ||
    hasFatalErrorPayload
  ) {
    return {
      status: "BLOCKED",
      receipt: { reason: "EXECUTION_TERMINATED_WITHOUT_SUCCESS", objectiveVerified: false },
    };
  }
  const hasNonErrorPayload = payloads.some((payload) => {
    const rec = asRecord(payload);
    if (!rec) return false;
    if (rec.isError && getReplyPayloadMetadata(rec)?.nonTerminalToolErrorWarning === true)
      return false;
    return true;
  });
  if (!actual || (!hasNonErrorPayload && meta?.terminalReplyKind !== "silent-empty")) {
    return {
      status: "BLOCKED",
      receipt: { reason: "NO_OBSERVED_TERMINAL_OUTPUT", objectiveVerified: false },
    };
  }
  return {
    status: "COMPLETED",
    receipt: {
      kind: "observed_native_execution_output",
      outputSha256: createHash("sha256").update(JSON.stringify(payloads)).digest("hex"),
      payloadCount: payloads.length,
      objectiveVerified: false,
    },
  };
}
export function invalidateNeoRecovery(id: string): void {
  if (!neoDurableTasksEnabled()) return;
  const store = state();
  const row = store.get(id);
  if (!row || row.status !== "PENDING") return;
  const descriptor = JSON.parse(row.descriptor) as TaskDescriptor;
  delete descriptor.recovery;
  store.attachRecovery(id, descriptor);
}
/** A dispatch which returned without a native run or enqueued callback must
 * not leave an unattached pending predecessor fencing later objectives. */
export function settleNeoDispatchWithoutNativeRun(id: string, reason: string): void {
  if (!neoDurableTasksEnabled()) return;
  const store = state();
  const row = store.get(id);
  if (row?.status !== "PENDING") return;
  const descriptor = JSON.parse(row.descriptor) as TaskDescriptor;
  if (!descriptor.queuedNative) store.blockPending(id, reason);
}
export function blockNeoPending(id: string, reason: string): void {
  if (neoDurableTasksEnabled()) state().blockPending(id, reason);
}
/** Called after the existing gateway process lock has been acquired, before
 * opening the gateway listener. A fresh process has no live callback closures.
 * Restore never-started work; explicitly block uncertain writes. */
export async function recoverNeoTaskRuntime(): Promise<void> {
  if (!neoDurableTasksEnabled() || runtime.recovered) return;
  const store = state();
  // The existing exclusive gateway lock has been acquired. Wait for a
  // previous process's remaining lease before recovering its records.
  const deadline = Date.now() + 65_000;
  for (;;) {
    store.recoverExpired();
    const old = store.listOpen().find((row) => row.owner !== null && row.owner !== runtime.owner);
    if (!old) break;
    if (Date.now() >= deadline) throw new Error("NEO_PREVIOUS_GATEWAY_LEASE_STILL_ACTIVE");
    await delay(Math.min(500, Math.max(1, (old.lease_until ?? Date.now()) - Date.now())));
  }
  for (const row of store.listOpen()) {
    if (row.status !== "PENDING" && row.status !== "QUEUED") continue;
    let descriptor: TaskDescriptor;
    try {
      descriptor = JSON.parse(row.descriptor) as TaskDescriptor;
    } catch {
      store.blockPending(row.id, "RECOVERY_DESCRIPTOR_CORRUPT");
      continue;
    }
    if (row.checkpoint !== null) {
      // The native prompt runner is not a verified step-replay adapter.
      // A durable checkpoint is retained for reconciliation, never an excuse
      // to replay the original prompt and repeat completed external effects.
      store.blockPending(row.id, "CHECKPOINT_RECONCILIATION_REQUIRED");
    } else if (!descriptor.recovery) {
      store.blockPending(
        row.id,
        "GATEWAY_RESTART_REATTACH_REQUIRED: original objective retained; no safe replay descriptor",
      );
    } else if (descriptor.predecessor && store.get(descriptor.predecessor)?.status === "BLOCKED") {
      store.blockPending(row.id, "PREDECESSOR_REQUIRES_RECONCILIATION: " + descriptor.predecessor);
    }
  }
  runtime.recovered = true;
}
export function listNeoRecoveryTasks(): Array<{
  id: string;
  input: NeoNativeRecovery;
  predecessor?: string;
}> {
  if (!neoDurableTasksEnabled()) return [];
  return state()
    .listOpen()
    .flatMap((row) => {
      if (row.status !== "PENDING" && row.status !== "QUEUED") return [];
      try {
        const descriptor = JSON.parse(row.descriptor) as TaskDescriptor;
        return descriptor.recovery
          ? [{ id: row.id, input: descriptor.recovery, predecessor: descriptor.predecessor }]
          : [];
      } catch {
        return [];
      }
    });
}
export function neoRecoveryPredecessorStatus(id?: string): string | undefined {
  return id ? state().get(id)?.status : undefined;
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The actual embedded task owns a physical promise even if its caller times out.
 * Register that promise with the root lease before invoking the task. */
export async function withNeoPhysicalExecution<T>(task: () => Promise<T>): Promise<T> {
  const scope = runtime.scope.getStore();
  if (!scope) return task();
  if (scope.closed) throw new Error("NEO_TASK_SCOPE_CLOSED");
  const execution = Promise.resolve().then(task);
  scope.physical.add(execution);
  try {
    return await execution;
  } finally {
    scope.physical.delete(execution);
  }
}
export async function withNeoTask<T>(
  id: string,
  descriptor: TaskDescriptor,
  abortSignal: AbortSignal | undefined,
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
    const row = store.get(id);
    const predecessor = row && (JSON.parse(row.descriptor) as TaskDescriptor).predecessor;
    if (predecessor && store.get(predecessor)?.status === "BLOCKED") {
      store.blockPending(id, "PREDECESSOR_REQUIRES_RECONCILIATION: " + predecessor);
      throw new Error("NEO_TASK_PREDECESSOR_BLOCKED");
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
    status: "BLOCKED",
    receipt: { reason: "EXECUTION_DID_NOT_SETTLE" },
  };
  try {
    store.begin(id);
    const result = await runtime.scope.run(scope, task);
    outcome = classify(result);
    return result;
  } catch (err) {
    outcome = {
      status: "BLOCKED",
      receipt: { reason: redactSecrets(err instanceof Error ? err.message : String(err)) },
    };
    throw err;
  } finally {
    // Prevent late queued callbacks from starting. Keep the durable lease
    // until every physical tool/model execution already admitted has settled.
    scope.closed = true;
    while (scope.physical.size) await Promise.allSettled([...scope.physical]);
    try {
      store.finish(id, outcome.status, outcome.receipt);
    } finally {
      clearInterval(renew);
    }
  }
}
