import { AsyncLocalStorage } from "node:async_hooks";
export type GeminxTurnContext =
  | { id: string; startedAtMs: number; userInitiated: true }
  | { id: string; startedAtMs: number; userInitiated: false; recovery: true; taskId: string };
const context = new AsyncLocalStorage<GeminxTurnContext | undefined>();
export function withGeminxTurnContext<T>(turn: GeminxTurnContext | undefined, run: () => T): T {
  return context.run(turn, run);
}
/** Internal server provenance captured before deferred execution. */
export function captureGeminxTurnContext(): GeminxTurnContext | undefined {
  const turn = context.getStore();
  return turn ? { ...turn } : undefined;
}
export function geminxTurnHeaders(): Record<string, string> {
  const turn = context.getStore();
  return turn ? {
    "x-geminx-user-initiated": turn.userInitiated ? "true" : "false",
    ...(!turn.userInitiated ? { "x-geminx-recovery": "true" } : {}),
    "x-geminx-turn-id": turn.id,
    "x-geminx-turn-started-at": String(turn.startedAtMs)
  } : {};
}
