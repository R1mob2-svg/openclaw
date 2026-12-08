import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compactNeoBrain, NEO_SLIM_BRAIN_MAX_CHARS } from "../agents/neo-slim-boot.js";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { NeoTaskState } from "./neo-task-state.js";

const fixture = vi.hoisted(() => ({ database: undefined as unknown }));
vi.mock("../state/openclaw-state-db.js", () => ({
  openOpenClawStateDatabase: () => fixture.database,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("openclaw audit fixes", () => {
  it("classifies tool-using replayInvalid runs with recovered nonTerminalToolErrorWarning and stopReason=stop as COMPLETED", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "neo-audit-1-"));
    const dbPath = path.join(dir, "state.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL");
    fixture.database = { db, path: dbPath };
    vi.stubEnv("OPENCLAW_NEO_PROXY_ONLY", "1");
    vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", dir);
    try {
      const store = new NeoTaskState(db, "test-owner");
      const runtime = await import("./neo-task-runtime.js");
      await runtime.recoverNeoTaskRuntime();

      const warningPayload: Record<string, unknown> = {
        text: "⚠️ exec failed: Bad substitution",
        isError: true,
      };
      setReplyPayloadMetadata(warningPayload, { nonTerminalToolErrorWarning: true });
      const finalPayload = { text: "All checks verified." };

      await runtime.withNeoTask(
        "tool-run-1",
        { runId: "r-tool-1", sessionId: "s-1", sessionKey: "agent:main:main" },
        undefined,
        async () => ({
          result: {
            payloads: [finalPayload, warningPayload],
            meta: { stopReason: "stop", replayInvalid: true },
          },
        }),
        runtime.classifyNeoExecution,
      );

      expect(store.get("tool-run-1")?.status).toBe("COMPLETED");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still classifies aborted, timedOut, pendingToolCalls, and fatal error payloads as BLOCKED", async () => {
    const runtime = await import("./neo-task-runtime.js");
    expect(
      runtime.classifyNeoExecution({
        result: { payloads: [{ text: "x" }], meta: { aborted: true, stopReason: "aborted" } },
      }).status,
    ).toBe("BLOCKED");
    expect(
      runtime.classifyNeoExecution({
        result: { payloads: [{ text: "x" }], meta: { timedOut: true, stopReason: "stop" } },
      }).status,
    ).toBe("BLOCKED");
    expect(
      runtime.classifyNeoExecution({
        result: { payloads: [{ text: "x" }], meta: { pendingToolCalls: [{ id: "1" }] } },
      }).status,
    ).toBe("BLOCKED");
    expect(
      runtime.classifyNeoExecution({
        result: { payloads: [{ text: "503 error", isError: true }], meta: { stopReason: "error" } },
      }).status,
    ).toBe("BLOCKED");
  });

  it("keeps transient 503 retry inside the active withNeoTask lease without NEO_TASK_ALREADY_TERMINAL", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "neo-audit-retry-"));
    const dbPath = path.join(dir, "state.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL");
    fixture.database = { db, path: dbPath };
    vi.stubEnv("OPENCLAW_NEO_PROXY_ONLY", "1");
    vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", dir);
    try {
      const store = new NeoTaskState(db, "test-owner");
      const runtime = await import("./neo-task-runtime.js");
      await runtime.recoverNeoTaskRuntime();

      let attempts = 0;
      const runWithOuterRetry = () =>
        runtime.withNeoTask(
          "retry-run-1",
          { runId: "r-retry-1", sessionId: "s-1" },
          undefined,
          async () => {
            for (;;) {
              attempts += 1;
              try {
                if (attempts === 1) throw new Error("503 GOOGLE_FREE_FALLBACK_UNAVAILABLE");
                return {
                  kind: "success",
                  runResult: {
                    payloads: [{ text: "recovered" }],
                    meta: { stopReason: "stop", replayInvalid: true },
                  },
                };
              } catch (err) {
                if (attempts < 2) continue;
                throw err;
              }
            }
          },
          runtime.classifyNeoExecution,
        );

      const res = await runWithOuterRetry();
      expect(attempts).toBe(2);
      expect(res.kind).toBe("success");
      expect(store.get("retry-run-1")?.status).toBe("COMPLETED");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires neo-bus-* recovery headers in poll-agent-message-bus.mjs and gateway openai-http.ts without model override", () => {
    const bus = readFileSync("scripts/poll-agent-message-bus.mjs", "utf8");
    expect(bus).not.toContain("if (message?.userInitiated !== true)");
    expect(bus).toContain('"x-geminx-recovery": "true"');
    expect(bus).toContain('"x-geminx-user-initiated": "false"');
    expect(bus).toContain('"x-geminx-turn-id": busTurnId');
    expect(bus).toContain("`neo-bus-${safeBusSuffix}`");
    expect(bus).not.toContain("x-geminx-model-override");

    const httpGw = readFileSync("src/gateway/openai-http.ts", "utf8");
    expect(httpGw).toContain("neo-bus-[A-Za-z0-9._-]{8,160}");
    expect(httpGw).toContain("userInitiated: false, recovery: true, taskId: claimedTurnId");
  });

  it("does not log ERROR on normal stopReason=stop in agent-command.ts", () => {
    const src = readFileSync("src/agents/agent-command.ts", "utf8");
    expect(src).toContain('if (stopReason && stopReason !== "end_turn" && stopReason !== "stop")');
  });

  it("parses a 22KB+ Brain Bridge payload containing both OPERATING_RULES.md and ACTIVE_STATE.md", () => {
    const bigRules = "RULE: never fabricate.\n".repeat(700);
    const bigState = "STATE: active=true\n".repeat(400);
    const payload = [
      "CURRENT GEMINX EXECUTION TRUTH\ntruth_status=CURRENT",
      `SOURCE FILE: Agents/NEO/OPERATING_RULES.md\nhttps://github.com/R1mob2-svg/global-agent-brain/blob/main/Agents/NEO/OPERATING_RULES.md\n${bigRules}`,
      `SOURCE FILE: Agents/NEO/ACTIVE_STATE.md\nhttps://github.com/R1mob2-svg/global-agent-brain/blob/main/Agents/NEO/ACTIVE_STATE.md\n${bigState}`,
    ].join("\n\n---\n\n");

    expect(payload.length).toBeGreaterThan(22_000);
    const capsule = compactNeoBrain({
      context: payload,
      sourcePaths: ["Agents/NEO/OPERATING_RULES.md", "Agents/NEO/ACTIVE_STATE.md"],
      status: "ATTACHED",
      revision: "1af8f06a0c0a8ffbb2878d4652dce29dcdf5b82a",
      cacheAgeMs: 0,
    });
    expect(capsule.length).toBeLessThanOrEqual(NEO_SLIM_BRAIN_MAX_CHARS);
    expect(capsule).toContain("RULE: never fabricate.");
    expect(capsule).toContain("STATE: active=true");
  });
});
