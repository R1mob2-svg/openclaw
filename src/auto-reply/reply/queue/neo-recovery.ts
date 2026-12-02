// Restore admitted, never-started owner followups into the existing queue.
// No new scheduler; no external delivery route is recreated.
import { randomUUID } from "node:crypto";
import { listAgentIds, resolveAgentDir, resolveAgentWorkspaceDir } from "../../../agents/agent-scope.js";
import { resolveSessionFilePath, resolveStorePath } from "../../../config/sessions.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { withGeminxTurnContext } from "../../../gateway/geminx-turn-context.js";
import { blockNeoPending, listNeoRecoveryTasks, neoRecoveryPredecessorStatus } from "../../../process/neo-task-runtime.js";
import { resolveSendPolicy } from "../../../sessions/send-policy.js";
import { createFollowupRunner } from "../followup-runner.js";
import { createTypingController } from "../typing.js";
import { scheduleFollowupDrain } from "./drain.js";
import { enqueueFollowupRun } from "./enqueue.js";
import type { FollowupRun } from "./types.js";

export function restoreNeoNativeFollowups(cfg: OpenClawConfig): void {
  const tasks = listNeoRecoveryTasks();
  const callbacks = new Map<string, (item: FollowupRun) => Promise<void>>();
  for (const {id,input,predecessor} of tasks) {
    try {
      if (neoRecoveryPredecessorStatus(predecessor) === "BLOCKED") {
        blockNeoPending(id,"PREDECESSOR_REQUIRES_RECONCILIATION");
        continue;
      }
      if (!listAgentIds(cfg).includes(input.agentId)) throw new Error("RECOVERY_AGENT_REMOVED");
      const storePath = resolveStorePath(cfg.session?.store,{agentId:input.agentId});
      const entry = loadSessionEntry({sessionKey:input.sessionKey,agentId:input.agentId,storePath});
      if (!entry || entry.sessionId !== input.sessionId) throw new Error("RECOVERY_SESSION_CHANGED");
      if (resolveSendPolicy({cfg,entry,sessionKey:input.sessionKey,channel:"webchat"}) !== "allow") {
        throw new Error("RECOVERY_SESSION_POLICY_DENIED");
      }
      const key = input.sessionKey;
      const runner = callbacks.get(key) ?? createFollowupRunner({
        typing:createTypingController({}),typingMode:"never",sessionEntry:entry,
        sessionKey:key,storePath,defaultModel:"geminx-deepseek/deepseek-flash",
      });
      const item: FollowupRun = {
        prompt:input.message,transcriptPrompt:input.message,messageId:id,enqueuedAt:Date.now(),
        run:{
          agentId:input.agentId,agentDir:resolveAgentDir(cfg,input.agentId),
          sessionId:input.sessionId,sessionKey:key,
          sessionFile:resolveSessionFilePath(input.sessionId,entry,{agentId:input.agentId}),
          workspaceDir:resolveAgentWorkspaceDir(cfg,input.agentId),config:cfg,
          provider:"geminx-deepseek",model:"deepseek-flash",thinkLevel:"off",
          timeoutMs:900_000,blockReplyBreak:"message_end",messageProvider:"webchat",senderIsOwner:true,
        },
      };
      const accepted = withGeminxTurnContext({
        id:"neo-recovery-"+randomUUID(),taskId:id,startedAtMs:Date.now(),userInitiated:false,recovery:true,
      }, () => enqueueFollowupRun(key,item,{mode:"followup",debounceMs:0,cap:Math.max(20,tasks.length),dropPolicy:"new"},"message-id",runner,false));
      if (!accepted) throw new Error("RECOVERY_NATIVE_QUEUE_REJECTED");
      callbacks.set(key,runner);
    } catch (error) {
      blockNeoPending(id,error instanceof Error ? error.message : "RECOVERY_NATIVE_RESTORE_FAILED");
    }
  }
  for (const [key,runner] of callbacks) scheduleFollowupDrain(key,runner);
}
