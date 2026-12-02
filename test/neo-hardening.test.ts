import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assertNeoDisposableBuildWorkdir } from "../src/agents/bash-tools.exec.js";
import type { CronJob } from "../src/cron/types.js";
import { neoCronLane } from "../src/cron/service/jobs.js";

describe("Railway NEO hardening boundaries", () => {
  it("keeps deterministic maintenance admissible when free inference is unavailable", () => {
    vi.stubEnv("OPENCLAW_NEO_PROXY_ONLY", "1");
    vi.stubEnv("OPENCLAW_NEO_FREE_QA_READY", "0");
    try {
      const volume = { id: "f4b7ff42-0000-4000-8000-000000000000", name: "neo-volume-selfcheck", payload: { kind: "agentTurn" } } as CronJob;
      const watchdog = { id: "1d1d223d-34cc-48a7-9d48-87e487c54f28", name: "bghl-supervisor-watchdog", sessionTarget:"isolated", delivery:{mode:"none"}, payload:{kind:"agentTurn",model:"geminx-deepseek/geminx-google-qa",fallbacks:[],thinking:"off"} } as CronJob;
      expect(neoCronLane(volume)).toBe("maintenance");
      expect(neoCronLane(watchdog)).toBe("maintenance");
      vi.stubEnv("OPENCLAW_NEO_FREE_QA_READY", "1");
      expect(neoCronLane(watchdog)).toBe("maintenance");
      expect(neoCronLane({...watchdog,name:"unexpected rename"})).toBe("blocked");
      expect(neoCronLane({...watchdog,id:"other-job"})).toBe("blocked");
      expect(neoCronLane({...volume,id:"other-job"})).toBe("blocked");
      expect(neoCronLane({...watchdog,payload:{kind:"systemEvent",text:"untrusted prompt"}} as CronJob)).toBe("maintenance");
    } finally { vi.unstubAllEnvs(); }
  });

  it("requires a real ephemeral worktree for common install/build commands and rejects path escapes", async () => {
    if (process.platform !== "linux") return;
    const root = await fs.mkdtemp("/tmp/neo-runtime.");
    const build = path.join(root, "build");
    const durable = path.join(root, "durable");
    await fs.mkdir(build);
    await fs.mkdir(durable);
    await fs.symlink(durable, path.join(build, "escape"));
    vi.stubEnv("OPENCLAW_NEO_PROXY_ONLY", "1");
    vi.stubEnv("NEO_EPHEMERAL_BUILD_ROOT", build);
    try {
      await expect(assertNeoDisposableBuildWorkdir("npm ci --no-audit", build)).resolves.toBeUndefined();
      await expect(assertNeoDisposableBuildWorkdir("npm ci", durable)).rejects.toThrow("NEO_EPHEMERAL_BUILD_REQUIRED");
      await expect(assertNeoDisposableBuildWorkdir("npm ci", path.join(build,"escape"))).rejects.toThrow("NEO_EPHEMERAL_BUILD_REQUIRED");
      await expect(assertNeoDisposableBuildWorkdir("cd ../durable && npm ci", build)).rejects.toThrow("NEO_EPHEMERAL_BUILD_REQUIRED");
      await expect(assertNeoDisposableBuildWorkdir("npm install --prefix ../durable", build)).rejects.toThrow("NEO_EPHEMERAL_BUILD_REQUIRED");
      await expect(assertNeoDisposableBuildWorkdir("git status", durable)).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
