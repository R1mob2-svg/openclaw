import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { classifyNeoBusReply } from "./neo-agent-bus-receipt-status.mjs";
import { createGeorgeIncidentReceiver } from "./neo-bghl-george-bridge.mjs";
import { pollFactoryQa } from "./neo-da-factory-qa-pickup.mjs";
import { monitorFactoryWake } from "./neo-da-factory-wake-monitor.mjs";

const API_VERSION = "2022-11-28";
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000; // Founder: no one-minute polling.
const DEFAULT_EXECUTION_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_NEO_DISPATCH_TIMEOUT_MS = 900_000;
const RECEIPT_RESERVE_MS = 30_000;
const MAX_DISPATCH_ATTEMPTS = 3;
const EXECUTABLE_NEO_COMMANDS = new Set(["GEMINX_AUTONOMOUS_TASK_V1"]);
const TITLE_PREFIX = "AGENT_MESSAGE_BUS:";
const SAFE_ID = /^[A-Za-z0-9._-]{1,160}$/;
const SAFE_AGENT = /^[A-Za-z0-9._-]{1,80}$/;
const DEFAULT_REPOS = ["R1mob2-svg/geminx-v2", "R1mob2-svg/global-agent-brain"];

function env(name) {
  return String(process.env[name] ?? "").trim();
}

function repos() {
  const configured = env("GEMINX_AGENT_BUS_REPOS");
  if (!configured) return DEFAULT_REPOS;
  const values = configured
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length ? [...new Set(values)] : DEFAULT_REPOS;
}

function intervalMs() {
  const raw = Number(env("GEMINX_AGENT_BUS_POLL_MS"));
  return Number.isFinite(raw) && raw >= DEFAULT_INTERVAL_MS ? Math.floor(raw) : DEFAULT_INTERVAL_MS;
}

function executionMaxAgeMs() {
  const raw = Number(env("GEMINX_AGENT_BUS_EXECUTION_MAX_AGE_MS"));
  if (!Number.isFinite(raw)) return DEFAULT_EXECUTION_MAX_AGE_MS;
  return Math.max(15 * 60 * 1000, Math.min(24 * 60 * 60 * 1000, Math.floor(raw)));
}

function neoDispatchTimeoutMs() {
  const configured = env("GEMINX_AGENT_BUS_NEO_DISPATCH_TIMEOUT_MS");
  const raw = configured ? Number(configured) : NaN;
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_NEO_DISPATCH_TIMEOUT_MS;
  return Math.max(120_000, Math.min(DEFAULT_NEO_DISPATCH_TIMEOUT_MS, Math.floor(raw)));
}

function runtimeRoot() {
  // Keep the issue poller on the exact same durable directory as CommsStore.
  // Railway provides a mounted volume even when GEMINX_RUNTIME_ROOT is unset.
  const explicit = env("GEMINX_RUNTIME_ROOT");
  if (explicit) return path.resolve(explicit);
  const volume = env("RAILWAY_VOLUME_MOUNT_PATH");
  if (volume) return path.join(path.resolve(volume), "geminx-runtime");
  return path.join(process.cwd(), "runtime");
}

function commsRoot() {
  const root = path.join(runtimeRoot(), "comms");
  mkdirSync(root, { recursive: true });
  return root;
}

function safeMessageId(messageId) {
  return messageId.replace(/[^A-Za-z0-9._-]/g, "_");
}

function messagePath(messageId) {
  return path.join(commsRoot(), `${safeMessageId(messageId)}.json`);
}

function dispatchStatePath(messageId) {
  const root = path.join(commsRoot(), "dispatch");
  mkdirSync(root, { recursive: true });
  return path.join(root, `${safeMessageId(messageId)}.json`);
}

function executionReceiptPath(messageId) {
  const root = path.join(commsRoot(), "receipts");
  mkdirSync(root, { recursive: true });
  return path.join(root, `${safeMessageId(messageId)}.json`);
}

function atomicWrite(filePath, value) {
  const temp = `${filePath}.${process.pid}.agent-bus.tmp`;
  const fd = openSync(temp, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2), "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, filePath);
  const parentFd = openSync(path.dirname(filePath), "r");
  try {
    fsyncSync(parentFd);
  } finally {
    closeSync(parentFd);
  }
}

function parseFields(body) {
  const fields = {};
  const lines = String(body ?? "")
    .replace(/\r/g, "")
    .split("\n");
  for (const line of lines) {
    const match = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    if (!(key in fields)) fields[key] = match[2].trim();
  }
  return fields;
}

function validEnvelope(issue) {
  if (!issue || typeof issue !== "object") return null;
  if (issue.pull_request) return null;
  const title = typeof issue.title === "string" ? issue.title : "";
  if (!title.startsWith(TITLE_PREFIX)) return null;

  const fields = parseFields(issue.body);
  const messageId = fields.message_id;
  const correlationId = fields.correlation_id || messageId;
  const sender = fields.sender;
  const recipient = fields.recipient;
  const status = String(fields.status ?? "SENT").toUpperCase();
  if (!messageId || !SAFE_ID.test(messageId)) return null;
  if (!correlationId || !SAFE_ID.test(correlationId)) return null;
  if (!sender || !SAFE_AGENT.test(sender)) return null;
  if (!recipient || !SAFE_AGENT.test(recipient)) return null;
  if (
    ![
      "SENT",
      "RECEIVED",
      "ACKNOWLEDGED",
      "STARTED",
      "RUNNING",
      "BLOCKED",
      "DONE",
      "COMPLETED",
    ].includes(status)
  )
    return null;

  let commandPayload = {};
  if (fields.payload_b64) {
    try {
      const decoded = Buffer.from(fields.payload_b64, "base64").toString("utf8");
      const parsed = JSON.parse(decoded);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      commandPayload = parsed;
    } catch {
      return null;
    }
  }

  if (
    typeof commandPayload.command === "string" &&
    fields.command &&
    commandPayload.command !== fields.command
  )
    return null;

  return {
    messageId,
    correlationId,
    sender,
    recipient,
    status,
    priority: fields.priority || "NORMAL",
    command: fields.command || "UNSPECIFIED",
    project: fields.project || null,
    replyTo: fields.reply_to || null,
    leaseUntil: fields.lease_until || null,
    commandPayload,
  };
}

function githubHeaders(token, etag) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": API_VERSION,
    "User-Agent": "GeminX-Agent-Message-Bus/1.0",
    ...(etag ? { "If-None-Match": etag } : {}),
  };
}

const etags = new Map();

async function fetchOpenIssues(repo, token) {
  const endpoint = new URL(`https://api.github.com/repos/${repo}/issues`);
  endpoint.searchParams.set("state", "open");
  endpoint.searchParams.set("sort", "updated");
  endpoint.searchParams.set("direction", "desc");
  endpoint.searchParams.set("per_page", "100");

  const response = await fetch(endpoint, {
    headers: githubHeaders(token, etags.get(repo)),
    signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(15_000) : undefined,
  });

  if (response.status === 304) return [];
  if (!response.ok) throw new Error(`issues_http_${response.status}`);
  const etag = response.headers.get("etag");
  if (etag) etags.set(repo, etag);
  const body = await response.json();
  return Array.isArray(body) ? body : [];
}

async function fetchIssueComments(repo, issueNumber, token) {
  const endpoint = new URL(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`);
  endpoint.searchParams.set("per_page", "100");
  const response = await fetch(endpoint, {
    headers: githubHeaders(token),
    signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(15_000) : undefined,
  });
  if (!response.ok) throw new Error(`issue_comments_http_${response.status}`);
  const body = await response.json();
  return Array.isArray(body) ? body : [];
}

async function envelopeForIssue(repo, issue, token) {
  const direct = validEnvelope(issue);
  if (direct) return direct;
  const title = typeof issue?.title === "string" ? issue.title : "";
  const issueNumber = Number(issue?.number);
  if (!title.startsWith(TITLE_PREFIX) || !Number.isSafeInteger(issueNumber)) return null;

  // Corrections are often posted as issue comments. Read newest-first and accept
  // the latest complete machine envelope instead of silently ignoring it.
  const comments = await fetchIssueComments(repo, issueNumber, token);
  for (const comment of [...comments].reverse()) {
    const candidate = validEnvelope({
      title,
      body: comment?.body ?? "",
    });
    if (candidate) return candidate;
  }
  return null;
}

function localStatus(remoteStatus) {
  if (remoteStatus === "BLOCKED") return "BLOCKED";
  if (remoteStatus === "DONE" || remoteStatus === "COMPLETED") return "COMPLETED";
  if (remoteStatus === "ACKNOWLEDGED") return "ACKNOWLEDGED";
  if (remoteStatus === "STARTED" || remoteStatus === "RUNNING") return "RUNNING";
  return "QUEUED";
}

function buildMessage(repo, issue, envelope) {
  if (!envelope) return null;
  const issueNumber = Number(issue.number);
  const issueUrl = typeof issue.html_url === "string" ? issue.html_url : null;
  const createdAt =
    typeof issue.created_at === "string" ? issue.created_at : new Date().toISOString();
  return {
    message_id: envelope.messageId,
    correlation_id: envelope.correlationId,
    sender: envelope.sender,
    recipient: envelope.recipient,
    created_at: createdAt,
    priority: envelope.priority,
    type: "github_issue_bus",
    payload: {
      command: envelope.command,
      project: envelope.project,
      issue_repo: repo,
      issue_number: Number.isSafeInteger(issueNumber) ? issueNumber : null,
      issue_url: issueUrl,
      reply_to: envelope.replyTo,
      lease_until: envelope.leaseUntil,
      ...envelope.commandPayload,
    },
    requires_reply: true,
    status: localStatus(envelope.status),
  };
}

function ingestIssue(repo, issue, envelope) {
  const message = buildMessage(repo, issue, envelope);
  if (!message) return { message: null, created: false };

  const filePath = messagePath(message.message_id);
  if (existsSync(filePath)) return { message, created: false };

  atomicWrite(filePath, message);
  const issueNumber = Number(issue.number);
  console.log(
    `[agent-message-bus] action=queued repo=${repo} issue=${Number.isSafeInteger(issueNumber) ? issueNumber : "unknown"} message_id=${message.message_id} sender=${message.sender} recipient=${message.recipient} command=${message.payload.command}`,
  );
  return { message, created: true };
}

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function shouldDispatchToNeo(message) {
  if (!message) return false;
  if (String(message.recipient ?? "").toLowerCase() !== "neo") return false;
  if (String(message.sender ?? "").toLowerCase() !== "newton") return false;
  if (!EXECUTABLE_NEO_COMMANDS.has(String(message.payload?.command ?? ""))) return false;
  if (!["QUEUED", "ACKNOWLEDGED"].includes(String(message.status ?? ""))) return false;
  const createdMs = Date.parse(String(message.created_at ?? ""));
  if (!Number.isFinite(createdMs)) return false;
  return Date.now() - createdMs >= 0 && Date.now() - createdMs <= executionMaxAgeMs();
}

function boundedReceiptText(value) {
  return String(value ?? "")
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b/gi, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{16,}/gi, "Bearer [REDACTED]")
    .slice(0, 4000);
}

function promptForNeoBusMessage(message) {
  const payload = JSON.stringify(message.payload ?? {}, null, 2);
  return [
    "AGENT_MESSAGE_BUS_OBJECTIVE_V1",
    `message_id=${message.message_id}`,
    `correlation_id=${message.correlation_id}`,
    `sender=${message.sender}`,
    `priority=${message.priority}`,
    "",
    "This is a founder-authorized NEO coordination objective delivered through the canonical GitHub agent bus.",
    "Own the objective end-to-end using native OpenClaw tools. Recover mechanically discoverable repo/service/runtime details yourself.",
    "Do not ask Rob to point you at a repo/service when current tools or the canonical Brain can resolve it.",
    "Do not claim PASS without mechanical evidence. After any repair, rerun the same failed probe.",
    "Return a concise terminal receipt with status, evidence, remaining blocker if any, and next action.",
    "End with FINAL STATUS: COMPLETED and receipt_id: <verifiable-id> only after actual objective verification. For unfinished or blocked work, use FINAL STATUS: BLOCKED or FINAL STATUS: FAILED.",
    "",
    "PAYLOAD:",
    payload,
  ].join("\n");
}

async function postIssueReceipt(repo, issueNumber, token, message, status, responseText) {
  if (!Number.isSafeInteger(issueNumber)) return;
  const receiptPayload = {
    schema_version: "openclaw.neo-agent-message-bus-receipt.v1",
    message_id: message.message_id,
    correlation_id: message.correlation_id,
    status,
    response: boundedReceiptText(responseText),
    observed_at: new Date().toISOString(),
  };
  const body = [
    `message_id: ${message.message_id}-receipt`,
    `correlation_id: ${message.correlation_id}`,
    "sender: neo",
    `recipient: ${message.sender}`,
    `status: ${status}`,
    `priority: ${message.priority}`,
    "command: AGENT_MESSAGE_BUS_RECEIPT_V1",
    `payload_b64: ${Buffer.from(JSON.stringify(receiptPayload), "utf8").toString("base64")}`,
  ].join("\n");
  const response = await fetch(
    `https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`,
    {
      method: "POST",
      headers: {
        ...githubHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ body }),
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(15_000) : undefined,
    },
  );
  if (!response.ok) throw new Error(`receipt_comment_http_${response.status}`);
}

// Zero-inference listener check. The bus starts before the foreground gateway
// in railway-neo-runtime-start.sh; do not burn a retry or send work until ready.
async function neoGatewayListening(fetchImpl = fetch) {
  try {
    const response = await fetchImpl("http://127.0.0.1:8080/startupz", {
      method: "GET",
      signal: AbortSignal.timeout(2500),
    });
    // A 404/401 still proves the local HTTP gateway is listening;
    // /startupz can vary between OpenClaw builds.
    return response.status >= 200 && response.status < 500;
  } catch {
    return false;
  }
}

// Reuse the existing dispatch/receipt stores. An uncertain execution is never
// re-issued blindly after a process restart or transport failure.
function persistNeoTerminal(stateFile, receiptFile, state, status, responseText) {
  const observedAt = new Date().toISOString();
  const receipt = {
    schema_version: "openclaw.neo-agent-message-bus-receipt.v1",
    message_id: state.message_id,
    correlation_id: state.correlation_id,
    status,
    attempts: state.attempts,
    response: boundedReceiptText(responseText),
    observed_at: observedAt,
  };
  atomicWrite(stateFile, { ...state, phase: "CHECKPOINTED", terminal_receipt: receipt });
  atomicWrite(receiptFile, receipt);
  atomicWrite(stateFile, { ...state, phase: status, terminal_receipt: receipt });
  return receipt;
}

function recoverNeoDispatchCheckpoints() {
  const dir = path.join(commsRoot(), "dispatch");
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) continue;
    const stateFile = path.join(dir, name);
    let state = readJsonFile(stateFile, null);
    if (!state) continue;
    const id = name.slice(0, -5);
    if (!SAFE_ID.test(id)) continue;
    // Legacy dispatch records contain attempts but no phase. Treat them as
    // uncertain executions, not permission to run a mutation a second time.
    if (!state.phase && Number(state.attempts) > 0) {
      const message = readJsonFile(messagePath(id), null);
      if (message?.message_id !== id || !message.correlation_id) continue;
      state = {
        ...state,
        message_id: id,
        correlation_id: message.correlation_id,
        phase: "EXECUTING",
      };
    }
    if (!["CLAIMED", "EXECUTING", "CHECKPOINTED"].includes(state.phase)) continue;
    if (state.message_id !== id) continue;
    const receiptFile = executionReceiptPath(id);
    if (existsSync(receiptFile)) {
      const receipt = readJsonFile(receiptFile, null);
      if (receipt?.message_id === id && typeof receipt.status === "string") {
        atomicWrite(stateFile, { ...state, phase: receipt.status, terminal_receipt: receipt });
      }
      continue;
    }
    if (state.phase === "CHECKPOINTED" && state.terminal_receipt?.message_id === state.message_id) {
      atomicWrite(receiptFile, state.terminal_receipt);
      atomicWrite(stateFile, { ...state, phase: state.terminal_receipt.status });
    } else {
      persistNeoTerminal(
        stateFile,
        receiptFile,
        state,
        "INTERRUPTED",
        "Runtime restarted before a terminal receipt. Reconcile the existing objective and any mutations before resuming.",
      );
    }
    console.log("[agent-message-bus] action=checkpoint_recovered message_id=" + state.message_id);
  }
}

async function dispatchNeoMessage(repo, issue, token, message) {
  if (!shouldDispatchToNeo(message)) return false;
  const receiptFile = executionReceiptPath(message.message_id);
  if (existsSync(receiptFile)) return false;

  const stateFile = dispatchStatePath(message.message_id);
  const state = readJsonFile(stateFile, { attempts: 0 });
  const attempts = Number(state?.attempts ?? 0);
  if (attempts >= MAX_DISPATCH_ATTEMPTS) return false;

  const gatewayToken = env("OPENCLAW_GATEWAY_TOKEN");
  if (!gatewayToken) {
    console.log(
      `[agent-message-bus] action=dispatch_blocked message_id=${message.message_id} reason=gateway_token_missing`,
    );
    return false;
  }

  if (!(await neoGatewayListening())) {
    console.log(
      `[agent-message-bus] action=dispatch_deferred message_id=${message.message_id} reason=local_gateway_not_listening attempts_unchanged=${attempts}`,
    );
    return false;
  }

  const nextAttempts = attempts + 1;
  const startedAt = Date.now();
  const executionDeadline = startedAt + neoDispatchTimeoutMs();
  const dispatchState = {
    message_id: message.message_id,
    correlation_id: message.correlation_id,
    attempts: nextAttempts,
    last_attempt_at: new Date(startedAt).toISOString(),
    execution_deadline_ms: executionDeadline,
    receipt_deadline_ms: executionDeadline + RECEIPT_RESERVE_MS,
    phase: "CLAIMED",
  };
  atomicWrite(stateFile, dispatchState);

  let terminalStatus = "BLOCKED";
  let terminalText = "";
  try {
    const safeBusSuffix = String(message.message_id || "unknown")
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 150)
      .padEnd(8, "0");
    const busTurnId = `neo-bus-${safeBusSuffix}`;
    atomicWrite(stateFile, { ...dispatchState, phase: "EXECUTING" });
    const response = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${gatewayToken}`,
        "Content-Type": "application/json",
        "X-OpenClaw-Message-Channel": "agent-message-bus",
        "x-geminx-recovery": "true",
        "x-geminx-user-initiated": "false",
        "x-geminx-turn-id": busTurnId,
        "x-geminx-turn-started-at": String(Date.now()),
      },
      body: JSON.stringify({
        model: "openclaw",
        stream: false,
        user: `agent-bus-${message.message_id}`,
        messages: [{ role: "user", content: promptForNeoBusMessage(message) }],
      }),
      signal:
        typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(Math.max(1, executionDeadline - Date.now()))
          : undefined,
    });

    if (!response.ok) {
      terminalText = `gateway_http_${response.status}`;
      throw new Error(terminalText);
    }
    const body = await response.json();
    terminalText = boundedReceiptText(body?.choices?.[0]?.message?.content ?? "");
    if (!terminalText) throw new Error("gateway_empty_response");
    terminalStatus = classifyNeoBusReply(terminalText);

    persistNeoTerminal(stateFile, receiptFile, dispatchState, terminalStatus, terminalText);
    console.log(
      `[agent-message-bus] action=executed message_id=${message.message_id} correlation_id=${message.correlation_id} status=${terminalStatus} attempts=${nextAttempts}`,
    );

    try {
      await postIssueReceipt(
        repo,
        Number(issue.number),
        token,
        message,
        terminalStatus,
        terminalText,
      );
      console.log(
        `[agent-message-bus] action=receipt_mirrored repo=${repo} issue=${Number(issue.number)} message_id=${message.message_id}`,
      );
    } catch (error) {
      const mirrorError = error instanceof Error ? error.message : String(error);
      console.log(
        `[agent-message-bus] action=receipt_mirror_failed message_id=${message.message_id} error=${mirrorError.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 160)}`,
      );
    }
    return true;
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    console.log(
      `[agent-message-bus] action=dispatch_failed message_id=${message.message_id} attempt=${nextAttempts}/${MAX_DISPATCH_ATTEMPTS} error=${failure.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 160)}`,
    );
    // Transport failure is ambiguous: the gateway may have executed a write.
    // Never replay such work based on an empty HTTP response.
    if (terminalStatus !== "SKIPPED_DETERMINISTIC") {
      terminalStatus =
        terminalText.startsWith("gateway_http_") && /^gateway_http_4\d\d$/.test(terminalText)
          ? "BLOCKED"
          : "INTERRUPTED";
    }
    if (!existsSync(receiptFile)) {
      persistNeoTerminal(stateFile, receiptFile, dispatchState, terminalStatus, failure);
      try {
        await postIssueReceipt(repo, Number(issue.number), token, message, terminalStatus, failure);
      } catch {}
    }
    return false;
  }
}

async function sweep() {
  const tokenCandidates = [
    ["GEMINX_REPO_ACCESS_TOKEN", env("GEMINX_REPO_ACCESS_TOKEN")],
    ["GH_TOKEN", env("GH_TOKEN")],
    ["GITHUB_TOKEN", env("GITHUB_TOKEN")],
    ["GITHUB_PAT", env("GITHUB_PAT")],
  ];
  const selected = tokenCandidates.find(([, value]) => Boolean(value));
  const token = selected?.[1] ?? "";
  const tokenSource = selected?.[0] ?? "none";
  if (!token) {
    console.log("[agent-message-bus] skipped=repo_access_missing");
    return;
  }
  console.log(`[agent-message-bus] auth_source=${tokenSource}`);

  // Run the zero-model wake detector BEFORE potentially long NEO dispatches.
  // Otherwise a 15-minute stuck QA can delay an entire missed-hour recovery.
  // Founder hourly reliability: same 30-minute bus, no extra polling timer.
  // This deterministic check only creates a recovery issue when the correct
  // START/END evidence is missing or stale for an eligible UTC hour.
  try {
    const watch = await monitorFactoryWake({ token });
    if (
      !["END_PRESENT", "START_PRESENT_END_PENDING", "BEFORE_MONITOR_START"].includes(watch.status)
    )
      console.log(
        "[digital-ambush-factory-watch] status=" +
          watch.status +
          " hour=" +
          String(watch.hour || "none") +
          " issue=" +
          String(watch.issueNumber || "none"),
      );
  } catch (error) {
    console.log(
      "[digital-ambush-factory-watch] status=ERROR code=" +
        String(error?.message || "UNKNOWN")
          .replace(/[^A-Za-z0-9_.:-]/g, "_")
          .slice(0, 120),
    );
  }

  // Reuse the same 60-second sweep for BGHL George's code-only incidents.
  // The first reader uses this same authenticated GitHub identity.
  try {
    const george = await georgeReceiver.sweep();
    if (george?.status === "ACTIVE" && (george.attempted || george.acked || george.failed))
      console.log(
        "[bghl-george-bridge] attempted=" +
          george.attempted +
          " acked=" +
          george.acked +
          " failed=" +
          george.failed,
      );
  } catch (error) {
    console.log(
      "[bghl-george-bridge] read_unavailable reason=" +
        String(error?.message || "UNKNOWN")
          .replace(/[^A-Za-z0-9_]/g, "_")
          .slice(0, 90),
    );
  }
  let discovered = 0;
  for (const repo of repos()) {
    try {
      const issues = await fetchOpenIssues(repo, token);
      for (const issue of issues) {
        const envelope = await envelopeForIssue(repo, issue, token);
        const ingested = ingestIssue(repo, issue, envelope);
        if (ingested.created) discovered += 1;
        if (ingested.message) {
          await dispatchNeoMessage(repo, issue, token, ingested.message);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(
        `[agent-message-bus] repo=${repo} error=${message.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 160)}`,
      );
    }
  }
  // Same existing 30-minute bus loop: pull pending source-bound QA directly from
  // current Brain checkpoint; invoke NEO ONLY when a genuinely new QA_REQUEST
  // exists. No extra timer, no paid idle inference, no second queue.
  try {
    const result = await pollFactoryQa({
      token,
      onPending: async (qa) => {
        const issue = {
          number: Number.NaN,
          html_url: "https://github.com/R1mob2-svg/global-agent-brain/blob/main/" + qa.requestPath,
          created_at: new Date().toISOString(),
        };
        const envelope = {
          messageId: qa.messageId,
          correlationId: qa.taskId,
          sender: "newton",
          recipient: "neo",
          status: "SENT",
          priority: "P0",
          command: "GEMINX_AUTONOMOUS_TASK_V1",
          project: "digital-ambush",
          replyTo: "R1mob2-svg/geminx-v2#1125",
          commandPayload: {
            command: "GEMINX_AUTONOMOUS_TASK_V1",
            task_id: qa.taskId,
            prospect_id: qa.prospectId,
            source_html_blob_sha: qa.sourceSha,
            qa_request_brain_path: qa.requestPath,
            qa_request_content: qa.requestText,
            objective:
              "Run FREE existing Railway NEO Chromium Playwright 12-width QA on this exact published source; require left-edge layout, 200, image decode, functional navigation and email screenshot parity. Save actual ACK and QA_RESULT in existing Brain, not prose PASS. NEVER send customer email.",
          },
        };
        // Idempotency: exhausted attempts and terminal receipts must not starve
        // later pending QA revisions. No model call occurs on a skipped item.
        const statePath = dispatchStatePath(qa.messageId);
        const state = readJsonFile(statePath, { attempts: 0 });
        const before = Number(state?.attempts ?? 0);
        if (
          existsSync(executionReceiptPath(qa.messageId)) ||
          before >= MAX_DISPATCH_ATTEMPTS ||
          !env("OPENCLAW_GATEWAY_TOKEN")
        )
          return false;
        const ingested = ingestIssue("R1mob2-svg/global-agent-brain", issue, envelope);
        if (!ingested.message) return false;
        const completed = await dispatchNeoMessage(
          "R1mob2-svg/global-agent-brain",
          issue,
          token,
          ingested.message,
        );
        // A timed-out attempt still counts as today's ONE real dispatch,
        // but an already-receipted/exhausted job does not.
        return (
          completed || Number(readJsonFile(statePath, { attempts: 0 })?.attempts ?? 0) > before
        );
      },
    });
    if (result.status !== "IDLE_NO_PENDING_QA")
      console.log(
        "[digital-ambush-qa] status=" +
          result.status +
          " pending=" +
          String(result.pending || 0) +
          " message_id=" +
          String(result.messageId || "none"),
      );
  } catch (error) {
    console.log(
      "[digital-ambush-qa] status=READ_OR_DISPATCH_BLOCKED code=" +
        String(error?.message || "UNKNOWN")
          .replace(/[^A-Za-z0-9_.:-]/g, "_")
          .slice(0, 120),
    );
  }
  if (discovered > 0) console.log(`[agent-message-bus] sweep_queued=${discovered}`);
}

const georgeReceiver = createGeorgeIncidentReceiver({
  root: () => path.join(commsRoot(), "bghl-george"),
});
let running = false;
async function guardedSweep() {
  if (running) return;
  running = true;
  try {
    await sweep();
  } finally {
    running = false;
  }
}

// The gateway is started after this poller by Railway's launch script. Wait
// a bounded period for its listener before the FIRST sweep. Subsequent sweeps
// are already gated individually before dispatch and preserve retry counts.
async function waitForGatewayOnBoot(maxWaitMs = 120_000) {
  const until = Date.now() + maxWaitMs;
  while (Date.now() < until) {
    if (await neoGatewayListening()) return true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return false;
}
console.log(`[agent-message-bus] started interval_ms=${intervalMs()} repos=${repos().join(",")}`);
recoverNeoDispatchCheckpoints();
const readyAtBoot = await waitForGatewayOnBoot();
console.log(`[agent-message-bus] gateway_ready_on_boot=${readyAtBoot}`);
if (readyAtBoot) await guardedSweep();
setInterval(() => void guardedSweep(), intervalMs());
