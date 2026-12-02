#!/bin/sh
set -eu

# Railway NEO may only use the existing guarded provider bridge.
unset DEEPSEEK_API_KEY
export OPENCLAW_NEO_PROXY_ONLY=1
export OPENCLAW_NEO_FREE_QA_READY=0
echo '[neo-provider-lock] direct_deepseek_key_present=false proxy_only=true'

# Strip Windows GOOGLE_APPLICATION_CREDENTIALS paths on Linux container startup
case "${GOOGLE_APPLICATION_CREDENTIALS:-}" in
  [A-Za-z]:\\*|[A-Za-z]:/*)
    unset GOOGLE_APPLICATION_CREDENTIALS
    ;;
esac

# Founder-authorised ADDED-14, 2026-11-20: automatically prune only proven,
# expired disposable files. Explicit emergency disable remains possible.
# This changes no session, message, queue, ledger, receipt or uncommitted source.
neo_volume_root="${OPENCLAW_STATE_DIR:-/home/node/.openclaw}"
# P0 Digital Ambush QA: canonical installed Chromium only. Prevent additional
# workspace-local Playwright and Puppeteer cache downloads on every QA run.
# This is inherited by the EXISTING gateway, agent bus and browser workers.
# All new disposable dependency and browser caches are outside the volume.
# A private directory per container boot avoids following pre-existing symlinks.
neo_ephemeral_root="$(mktemp -d /tmp/neo-runtime.XXXXXXXX)"
export NEO_EPHEMERAL_BUILD_ROOT="$neo_ephemeral_root/build"
export XDG_CACHE_HOME="$neo_ephemeral_root/cache"
export npm_config_cache="$neo_ephemeral_root/npm-cache"
export npm_config_store_dir="$neo_ephemeral_root/pnpm-store"
export YARN_CACHE_FOLDER="$neo_ephemeral_root/yarn-cache"
export PUPPETEER_CACHE_DIR="$neo_ephemeral_root/puppeteer"
export PLAYWRIGHT_BROWSERS_PATH="$neo_ephemeral_root/ms-playwright"
export TMPDIR="$neo_ephemeral_root/tmp"
mkdir -p "$NEO_EPHEMERAL_BUILD_ROOT" "$XDG_CACHE_HOME" "$npm_config_cache" "$npm_config_store_dir" "$YARN_CACHE_FOLDER" "$PUPPETEER_CACHE_DIR" "$PLAYWRIGHT_BROWSERS_PATH" "$TMPDIR"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
export PUPPETEER_SKIP_DOWNLOAD=1
# The image supplies the exact pinned Playwright browser. Keep the old mounted
# browser as recovery evidence until a verified live migration; never touch profiles.
if [ -d /opt/neo-browser-seed ]; then
  cp -R /opt/neo-browser-seed/. "$PLAYWRIGHT_BROWSERS_PATH/"
else
  echo "[neo-browser-cache] image_seed_missing; preserving old browser for investigation" >&2
fi
for legacy_dir in "$neo_volume_root"/ms-playwright/chromium_headless_shell-* "$neo_volume_root"/ms-playwright/chromium-*; do
  [ -d "$legacy_dir" ] || continue
  for candidate in "$legacy_dir/chrome-headless-shell-linux64/chrome-headless-shell" "$legacy_dir/chrome-linux64/chrome" "$legacy_dir/chrome-linux/chrome"; do
    if [ -x "$candidate" ]; then export NEO_LEGACY_CHROMIUM_PATH="$candidate"; break 2; fi
  done
done
echo "[neo-storage] disposable_root=ephemeral dependency_worktree_required=true persistent_history_preserved=true"
canonical_chromium=""
for browser_dir in "$PLAYWRIGHT_BROWSERS_PATH"/chromium_headless_shell-* "$PLAYWRIGHT_BROWSERS_PATH"/chromium-*; do
  [ -d "$browser_dir" ] || continue
  for candidate in "$browser_dir/chrome-headless-shell-linux64/chrome-headless-shell" "$browser_dir/chrome-linux64/chrome" "$browser_dir/chrome-linux/chrome"; do
    if [ -x "$candidate" ]; then canonical_chromium="$candidate"; break 2; fi
  done
done
if [ -n "$canonical_chromium" ]; then
  export CHROMIUM_PATH="$canonical_chromium"
  export PUPPETEER_EXECUTABLE_PATH="$canonical_chromium"
  echo "[neo-browser-cache] canonical_reuse=true duplicate_downloads_disabled=true browser_found=true"
else
  echo "[neo-browser-cache] browser_found=false; QA blocked, no auto-download into persistent workspace" >&2
fi
if [ "${NEO_SAFE_RETENTION_DISABLE:-0}" = "1" ]; then
  export NEO_SAFE_RETENTION_APPLY=0
  echo "[volume-guard] RETENTION_EMERGENCY_DISABLED=true"
else
  export NEO_SAFE_RETENTION_APPLY=1
  if [ -d "$neo_volume_root" ]; then
    # Run once BEFORE boot writes. No blanket rm and no recursive deletion.
    if node scripts/neo-volume-guardian.mjs --root "$neo_volume_root" --apply; then
      echo "[volume-guard] startup_allowlisted_prune=completed"
    else
      echo "[volume-guard] startup_allowlisted_prune=FAILED; disk headroom not proven" >&2
    fi
  else
    echo "[volume-guard] mounted_state_directory_missing; no cleanup was performed" >&2
  fi
fi

workspace="${OPENCLAW_WORKSPACE_DIR:-/home/node/.openclaw/workspace}"
mkdir -p "$workspace" "$workspace/memory"

profile_dir="/app/runtime/neo"
soul="$workspace/SOUL.md"
agents="$workspace/AGENTS.md"
soul_backup="$workspace/memory/SOUL.before-neo-profile-2026-09-25.md"
agents_backup="$workspace/memory/AGENTS.before-neo-operator-2026-09-25.md"

# Preserve the pre-cutover runtime profile once, then make the repository profile
# canonical on every boot. This prevents an old persistent Railway volume from
# silently resurrecting stale personality/operator instructions.
if [ -s "$soul" ] && [ ! -e "$soul_backup" ]; then
  cp "$soul" "$soul_backup"
fi
if [ -s "$agents" ] && [ ! -e "$agents_backup" ]; then
  cp "$agents" "$agents_backup"
fi
install -m 0644 "$profile_dir/SOUL.md" "$soul"
install -m 0644 "$profile_dir/AGENTS.md" "$agents"

# Repository-managed NEO skills are canonical on every Railway boot. This keeps
# the persistent volume from drifting away from the reviewed GitHub skill set.
managed_skills="$profile_dir/skills"
workspace_skills="$workspace/skills"
mkdir -p "$workspace_skills"
if [ -d "$managed_skills" ]; then
  for skill_dir in "$managed_skills"/*; do
    [ -d "$skill_dir" ] || continue
    skill_name="$(basename "$skill_dir")"
    rm -rf "$workspace_skills/$skill_name"
    cp -R "$skill_dir" "$workspace_skills/$skill_name"
  done
fi

identity="$workspace/IDENTITY.md"
if [ ! -s "$identity" ]; then
  cat > "$identity" <<'EOF'
# NEO

Original NEO lineage.
GeminX is the canonical execution platform.
The private GitHub Agent Brain is the canonical continuity authority.
EOF
fi

memory="$workspace/MEMORY.md"
touch "$memory"
# Full memory is archived (not deleted) before reducing the oversized 49KB
# bootstrap to a compact pointer. Fail closed rather than injecting a silent
# 20KB truncation into every Neo turn.
node scripts/neo-memory-boot-bound.mjs
if ! grep -q "NEO_CANONICAL_CONTINUITY_POINTER_V1" "$memory"; then
  cat >> "$memory" <<'EOF'

## NEO canonical continuity pointer
NEO_CANONICAL_CONTINUITY_POINTER_V1

- NEO is the durable founder-facing agent identity.
- GeminX is the canonical execution platform/runtime.
- OpenClaw is a runtime home for the same NEO lineage, never a separate clone.
- The private GitHub Agent Brain is the continuity authority.
- OpenClaw's native bootstrap-files hook must attach the current Brain snapshot before the first model invocation in a fresh default session.
- Receipt-driven runtime truth outranks stale summaries.
EOF
fi

# Record the pinned canonical Brain commit only after validating the factory
# rules actually present at that exact GitHub revision. This is boot-reference
# evidence; the later worker tool events prove execution separately.
# If private Brain cannot be verified, keep NEO online but FAIL CLOSED on
# server-signed Digital Ambush completion receipts. Never invent a SHA.
unset OPENCLAW_NEO_BRAIN_SHA
# Resolve private-source access using existing Railway secrets, without printing
# or persisting token values. The bus can use GH_TOKEN while a stale GITHUB_PAT
# breaks NEO's shell tools; both must share the validated identity.
neo_github_source="$(node scripts/neo-github-auth-preflight.mjs 2>/dev/null)" || neo_github_source=""
case "$neo_github_source" in
  GH_TOKEN) export GITHUB_PAT="$GH_TOKEN" ;;
  GEMINX_REPO_ACCESS_TOKEN)
    export GH_TOKEN="$GEMINX_REPO_ACCESS_TOKEN"
    export GITHUB_PAT="$GH_TOKEN"
    ;;
  GITHUB_TOKEN)
    export GH_TOKEN="$GITHUB_TOKEN"
    export GITHUB_PAT="$GH_TOKEN"
    ;;
  GITHUB_PAT) export GH_TOKEN="$GITHUB_PAT" ;;
  GEMINX_AGENT_BRAIN_TOKEN)
    export GH_TOKEN="$GEMINX_AGENT_BRAIN_TOKEN"
    export GITHUB_PAT="$GH_TOKEN"
    ;;
esac
if [ -n "$neo_github_source" ]; then
  export GIT_ASKPASS="/app/scripts/neo-git-askpass.sh"
  export GIT_TERMINAL_PROMPT=0
  echo "[neo-github] code_access=verified source=$neo_github_source"
else
  echo "[neo-github] code_access=unavailable: no configured token could read geminx-v2"
fi

verified_neo_brain_sha="$(node scripts/neo-verified-brain-ref.mjs 2>/dev/null)" || verified_neo_brain_sha=""
if [ -n "$verified_neo_brain_sha" ]; then
  export OPENCLAW_NEO_BRAIN_SHA="$verified_neo_brain_sha"
  echo "[neo-brain] receipt_reference_verified sha_prefix=$(printf "%.12s" "$verified_neo_brain_sha")"
else
  echo "[neo-brain] receipt_reference_unavailable: fail-closed for signed worker receipts"
fi

# Ensure persisted openclaw.json on Railway is migrated cleanly on startup before gateway boot
node scripts/provision-neo-agent-parity.mjs

# Avoid restarting the entire OpenClaw config parser for unchanged values.
# This is read-only; the native CLI still performs every real write and validates.
neo_config_set() {
  if node --input-type=module - "$@" <<'NEO_CONFIG_MATCH'
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSON5 from "json5";
try {
  const key = process.argv[2];
  const raw = process.argv[3];
  const strict = process.argv.slice(4).includes("--strict-json");
  if (!key || raw === undefined) process.exit(1);
  const state = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  const filename = process.env.OPENCLAW_CONFIG_PATH || path.join(state, "openclaw.json");
  const stored = JSON5.parse(fs.readFileSync(filename, "utf8"));
  const actual = key.split(".").reduce((v, k) =>
    v && typeof v === "object" ? v[k] : undefined, stored);
  let desired = raw;
  if (strict) desired = JSON5.parse(raw);
  else if (raw === "true") desired = true;
  else if (raw === "false") desired = false;
  else if (/^-?\d+(?:\.\d+)?$/.test(raw)) desired = Number(raw);
  const normalized = (v) => {
    if (Array.isArray(v)) return v.map(normalized);
    if (v && typeof v === "object") return Object.fromEntries(
      Object.keys(v).sort().map(k => [k, normalized(v[k])]));
    return v;
  };
  process.exit(JSON.stringify(normalized(actual)) ===
    JSON.stringify(normalized(desired)) ? 0 : 1);
} catch {
  process.exit(1);
}
NEO_CONFIG_MATCH
  then
    return 0
  fi
  node openclaw.mjs config set "$@"
}

neo_config_set agents.defaults.workspace "$workspace"
# Railway volume retention: native OpenClaw rotating logs, not log files in
# arbitrary workspace/session directories. stdout remains Railway-managed.
neo_volume_root="${OPENCLAW_STATE_DIR:-/home/node/.openclaw}"
if mkdir -p "$neo_volume_root/logs"; then
  neo_config_set logging.file "$neo_volume_root/logs/neo-runtime.log"
  neo_config_set logging.maxFileBytes "8388608" --strict-json
  neo_config_set logging.level "info"
  echo "[volume-guard] native_log_rotation=8MiB backups=5 active_sessions=UNTOUCHED"
else
  echo "[volume-guard] LOG_DIRECTORY_UNWRITABLE: retaining existing logging; inspect disk" >&2
fi
# Retain standard completed cron session/run-history bounds. Do NOT enforce
# session pruning: valuable recovery transcripts, checkpoints and receipts
# must never be removed automatically to create disk headroom.
neo_config_set cron.sessionRetention "24h"
neo_config_set cron.runLog.maxBytes "2000000" --strict-json
neo_config_set cron.runLog.keepLines "2000" --strict-json
neo_config_set session.maintenance.mode "warn"

# Founder-approved hourly self-check. Persist through deployments in the canonical startup script.
# No separate scheduler or external send channel; existing gateway and budgets still apply.
neo_config_set cron.enabled "true" --strict-json
neo_config_set agents.defaults.heartbeat.every "0m"
# NEO 2026-11-18 (Railway Neil): persist the agent turn ceiling across redeploys.
# Without this, every Railway deploy reset it to the 240s default and long tool
# turns were killed mid-flight ("Command lane \"main\" task timed out after
# 270000ms"). The main-lane ceiling is DERIVED, not separately configured:
# resolveEmbeddedRunLaneTimeoutMs() = timeoutMs + EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS
# (30_000), so 900s here yields the intended 930000ms lane ceiling. Do not set a
# lane timeout by hand - it would be overwritten by that derivation.
neo_config_set agents.defaults.timeoutSeconds "900"
neo_config_set agents.defaults.model.primary "geminx-deepseek/deepseek-flash"
# Preserve the Founder-approved lanes across fresh Railway builds. Provider budgets
# and failover fencing are still enforced by the existing model proxy.
# Keep automatic fallbacks on matching 1M-context models only. geminx-auto
# advertises 128k and causes sudden mid-turn precheck/compaction when selected.
neo_config_set agents.defaults.model.fallbacks '[]' --strict-json
# Founder 2026-11-10: DeepSeek Flash owns all BUILD, tool-use and continuation
# turns. geminx-google-qa is a separate EXPLICIT no-paid-fallback verification
# lane; it refuses to run unless the backend independently confirms Google's
# API project is actually eligible for the free tier and has remaining quota.
# No automatic model swap in the middle of a mutating job.
# Pro remains a separately authorised reasoning escalation.
# Explicit /think overrides remain higher priority.
neo_config_set agents.defaults.thinkingDefault "off"
neo_config_set agents.defaults.models "{\"geminx-deepseek/geminx-auto\":{},\"geminx-deepseek/deepseek-flash\":{},\"geminx-deepseek/deepseek-v4-pro\":{},\"geminx-deepseek/geminx-google-qa\":{}}" --strict-json --replace
# The Railway NEO runtime intentionally carries no OpenAI embedding credential.
# Keep memory_search useful without noisy startup/auth failures by selecting
# OpenClaw's deliberate lexical FTS-only mode instead of the default OpenAI provider.
neo_config_set agents.defaults.memorySearch.provider "none"
# Digital Ambush final-image ownership stays inside the real NEO tool loop.
# Reuse OpenClaw's native Google image_generate provider; no second image factory.
neo_config_set agents.defaults.imageGenerationModel.primary "google/gemini-3.1-flash-image"
neo_config_set agents.defaults.imageGenerationModel.fallbacks "[]" --strict-json
# OpenClaw is a full NEO execution runtime with its own native tool loop.
# GeminX provides authenticated free-first/budgeted model transport, while the canonical Brain
# provides identity/continuity. Do not route the default OpenClaw agent through
# the GeminX-native NEO completion path, because that bypasses OpenClaw exec/files/process/browser tools.
neo_config_set gateway.http.endpoints.chatCompletions.enabled true
# Railway can retain an older literal gateway.auth.token on the persistent volume.
# Make the runtime environment variable the canonical auth source on every boot
# without persisting the secret value itself in openclaw.json.
neo_config_set gateway.auth.mode "token"
neo_config_set gateway.auth.token '{"source":"env","provider":"default","id":"OPENCLAW_GATEWAY_TOKEN"}' --strict-json --replace
neo_config_set agents.defaults.models "{\"geminx-deepseek/geminx-auto\":{},\"geminx-deepseek/deepseek-flash\":{},\"geminx-deepseek/deepseek-v4-pro\":{},\"geminx-deepseek/geminx-google-qa\":{}}" --strict-json --replace

# Founder's 1M DeepSeek V4.1 context is the canonical model ceiling.
# Live cost/time safety remains in the GeminX proxy's per-turn budget,
# continuation-depth, wall-clock, and output-token guards.
# Compact only when necessary; keep durable Brain and tool receipts on disk.
# Slim native model bootstrap. Full signed Brain remains on the existing
# /home/node/.openclaw volume for targeted on-demand reads.
neo_config_set agents.defaults.contextInjection "continuation-skip"
neo_config_set agents.defaults.bootstrapMaxChars "6500" --strict-json
neo_config_set agents.defaults.bootstrapTotalMaxChars "10000" --strict-json
neo_config_set skills.limits.maxSkillsPromptChars "3000" --strict-json
neo_config_set gateway.trustedProxies '["127.0.0.1","10.0.0.0/8","100.64.0.0/10"]' --strict-json
neo_config_set agents.defaults.contextTokens "1000000" --strict-json
neo_config_set agents.defaults.compaction.reserveTokens "32000" --strict-json
neo_config_set agents.defaults.compaction.keepRecentTokens "24000" --strict-json
neo_config_set agents.defaults.compaction.maxActiveTranscriptBytes "0" --strict-json
neo_config_set agents.defaults.compaction.truncateAfterCompaction "true" --strict-json
neo_config_set agents.defaults.compaction.midTurnPrecheck.enabled "false" --strict-json
neo_config_set agents.defaults.compaction.notifyUser "false" --strict-json
# Remove aged tool outputs after their cache TTL; do not pretend 1M tokens
# requires keeping every stale tool result in active session history.
neo_config_set agents.defaults.contextPruning.mode "cache-ttl"
neo_config_set agents.defaults.contextPruning.ttl "1h"
# Memory flush is OpenClaw housekeeping, not Founder conversation. Keep it on the raw provider lane.
neo_config_set agents.defaults.compaction.memoryFlush.enabled "false" --strict-json
neo_config_set agents.defaults.compaction.memoryFlush.forceFlushTranscriptBytes "0" --strict-json

if [ -z "${OPENCLAW_MODEL_PROXY_BASE_URL:-}" ]; then
  echo "OPENCLAW_MODEL_PROXY_BASE_URL is required for the Railway DeepSeek provider bridge" >&2
  exit 1
fi

# Refuse to turn on the new model alias until the SAME existing backend exposes
# its authenticated zero-inference model-core status. No credits are consumed.
neo_proxy_report="$(node - <<'NODE'
(async () => {
  const base = process.env.OPENCLAW_MODEL_PROXY_BASE_URL?.trim().replace(/\/+$/, "");
  const token = process.env.OPENCLAW_GATEWAY_TOKEN?.trim();
  if (!base || !token) throw new Error("MODEL_CORE_PROXY_CREDENTIALS_MISSING");
  const statusUrl = base.replace(/\/v1$/, "") + "/status";
  let response;
  try {
    response = await fetch(statusUrl, {
      headers: { authorization: "Bearer " + token },
      signal: AbortSignal.timeout(12000)
    });
  } catch (error) {
    // When the backend is deploying or its edge times out, starting OpenClaw
    // still must be possible. Every real model call is separately authenticated
    // by the existing proxy; this never authorizes an inference bypass.
    console.warn("[model-core] backend_status_transport_degraded=true gateway_start_allowed=true inference_unverified=true");
    return;
  }
  // The backend may return HTTP 429 from its edge/rate controls even when
  // authenticated. Do not restart the entire gateway forever on a transient
  // status probe. No LLM inference is used here, and all actual model calls
  // remain authenticated and independently subject to backend spending gates.
  if (response.status === 429) {
    console.warn("[model-core] backend_status_degraded=429 gateway_start_allowed=true inference_unverified=true");
    return;
  }
  // A Railway 502/503/504 during a sibling backend rollout is a temporary
  // dependency outage, not a reason to kill and restart the entire Neo Gateway.
  // No model request is authorized here: the proxy still authenticates and
  // budget-checks every eventual inference call independently.
  if ([502, 503, 504].includes(response.status)) {
    console.warn("[model-core] backend_status_degraded=" + response.status +
      " gateway_start_allowed=true inference_unverified=true");
    return;
  }
  if (!response.ok) throw new Error("MODEL_CORE_BACKEND_STATUS_" + response.status);
  const report = await response.json();
  if (report.schema_version !== "geminx.one-model-core.status.v1" || report.provider_route !== "geminx-auto") {
    throw new Error("MODEL_CORE_BACKEND_ALIAS_UNVERIFIED");
  }
  console.log("[model-core] backend_status_verified=true free_admission=" +
    String(report.google_free_admission) + " deepseek_fallback=" +
    Boolean(report.deepseek_fallback_configured));
  console.log('[neo-free-qa-admission] ready=' + (report.google_free_admission === 'ready' && Number.isFinite(report.google_free_requests_remaining) && report.google_free_requests_remaining > 0));
})().catch((error) => {
  console.error("[model-core] fail_closed_on_unverified_backend=" + String(error.message || error));
  process.exit(1);
});
NODE
)"
printf '%s\n' "$neo_proxy_report"
if printf '%s\n' "$neo_proxy_report" | grep -Fxq '[neo-free-qa-admission] ready=true'; then
  export OPENCLAW_NEO_FREE_QA_READY=1
fi

deepseek_provider_json="$(
  node - <<'NODE'
const baseUrl = process.env.OPENCLAW_MODEL_PROXY_BASE_URL?.trim().replace(/\/+$/, "");
if (!baseUrl) process.exit(2);
const common = {
  reasoning: true,
  input: ["text"],
  // Legacy/Google-first aliases keep the conservative context limit.
  // DeepSeek V4 Flash/Pro explicitly override this to the native 1M.
  contextWindow: 128000,
  maxTokens: 8192,
  cost: { input: 0.30, output: 1.20, cacheRead: 0.006, cacheWrite: 0 },
  compat: {
    supportsUsageInStreaming: true,
    supportsReasoningEffort: true,
    maxTokensField: "max_tokens"
  }
};
process.stdout.write(JSON.stringify({
  baseUrl,
  apiKey: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_TOKEN" },
  // Normal interactive turns can let the OpenAI-compatible client derive auth
  // from apiKey, but compaction resolves request credentials separately through
  // ModelRegistry. Make the shared GeminX proxy bearer explicit for both paths.
  authHeader: true,
  api: "openai-completions",
  models: [
    { id: "geminx-auto", name: "Legacy Google-first/DeepSeek core", ...common, reasoning: false },
    { id: "geminx-google-qa", name: "Read-only VERIFIED FREE Google QA / NO paid fallback", ...common, reasoning: false,
      contextWindow: 32768, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { id: "deepseek-flash", name: "DeepSeek V4.1 Flash", ...common, contextWindow: 1000000 },
    {
      id: "deepseek-v4-pro",
      name: "DeepSeek V4 Pro",
      ...common,
      contextWindow: 1000000,
      cost: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 }
    }
  ]
}));
NODE
)"
# Use a dedicated provider namespace for the GeminX-authenticated DeepSeek proxy.
# The generic "deepseek" provider may have a persisted direct DeepSeek credential
# in AuthStorage; AuthStorage outranks models.json apiKey resolution and would send
# that provider key to the GeminX proxy instead of the shared proxy bearer.
neo_config_set models.providers.geminx-deepseek "$deepseek_provider_json" --strict-json --replace

if [ -n "${RAILWAY_PUBLIC_DOMAIN:-}" ]; then
  neo_config_set gateway.controlUi.allowedOrigins "[\"https://${RAILWAY_PUBLIC_DOMAIN}\"]" --strict-json --replace
fi

# Keep OpenClaw's authenticated agent-first HTTP bridge for direct NEO execution and diagnostics.
# GeminX may delegate bounded work here, but GeminX HQ does not depend on this gateway for its own availability.
neo_config_set gateway.http.endpoints.chatCompletions.enabled "true" --strict-json

# Enable OpenClaw's bundled authenticated admin HTTP RPC for trusted GeminX/Cloud AG
# health checks and bounded gateway restart requests. This reuses the existing
# gateway bearer auth and does not expose an unauthenticated repair surface.
node openclaw.mjs plugins enable admin-http-rpc

# Restore and persist Brian's native agent workspace, full tool profile and
# screenshot vision on EVERY Railway container boot (not merely in Git branches).
# Brian chooses company facts/media from the live Brain and its tool research.
neo_config_set agents.defaults.imageModel.primary "google/gemini-2.5-flash"
neo_config_set agents.defaults.imageModel.fallbacks '["google/gemini-3-flash-preview"]' --strict-json
node scripts/provision-neo-agent-parity.mjs
node openclaw.mjs config validate
# Fail startup if a persisted volume, bootstrap migration or future repo change
# silently regresses the validated DeepSeek V4 context below 1M.
node - <<'NEO_CONTEXT_LOCK'
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const JSON5 = require("json5");
const root = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
const file = process.env.OPENCLAW_CONFIG_PATH || path.join(root, "openclaw.json");
const cfg = JSON5.parse(fs.readFileSync(file, "utf8"));
const deepseek = cfg.models?.providers?.["geminx-deepseek"]?.models ?? [];
for (const id of ["deepseek-flash", "deepseek-v4-pro"]) {
  const model = deepseek.find(item => item.id === id);
  if (model?.contextWindow !== 1000000) {
    throw new Error("[neo-context-lock] " + id + " contextWindow must equal 1000000");
  }
}
if (cfg.agents?.defaults?.contextTokens !== 1000000 ||
    cfg.agents?.defaults?.contextPruning?.mode !== "cache-ttl") {
  throw new Error("[neo-context-lock] effective context/pruning configuration regressed");
}
// This must be true on EVERY fresh container boot. A correct config on a
// persistent volume is not proof that the next Railway deploy will keep it.
const agentTimeoutSeconds = cfg.agents?.defaults?.timeoutSeconds;
if (agentTimeoutSeconds !== 900) {
  throw new Error("[neo-timeout-lock] expected agents.defaults.timeoutSeconds=900; found=" + String(agentTimeoutSeconds));
}
// OpenClaw run.ts adds a 30s lane grace to the embedded 900s deadline.
const laneCeilingMs = agentTimeoutSeconds * 1000 + 30_000;
if (laneCeilingMs < 930_000) {
  throw new Error("[neo-timeout-lock] command main lane below 930000ms");
}
console.log("[neo-timeout-lock] verified=true agent_timeout_seconds=" + agentTimeoutSeconds + " expected_main_lane_timeout_ms=" + laneCeilingMs);
console.log("[neo-context-lock] verified=true model=deepseek-flash contextWindow=1000000 contextTokens=1000000 pruning=cache-ttl");
NEO_CONTEXT_LOCK

# sessions.list prefers persisted contextTokens. Upgrade only old DeepSeek V4
# session rows, preserving every other provider, transcript and user setting.
# This runs after validation and before gateway start, on EVERY Railway boot.
node scripts/repair-neo-context-meter.mjs

# Railway runtime parity proof. The build verifies system libraries, but
# Chromium binaries live on the persistent volume and may be older or missing.
# This is a bounded, read-only probe: no model calls, no remote browser session,
# no operator tokens, and no restart loop if the optional local browser fails.
node - <<'NEO_RAILWAY_PARITY'
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const result = {
  schema: "neo.railway.runtime-parity.v1",
  uid: typeof process.getuid === "function" ? process.getuid() : null,
  bash: "FAIL",
  browser_cache: "NOT_FOUND",
  binary: null,
  loader: "NOT_TESTED",
  headless: "NOT_TESTED",
  failure: null
};
try {
  const shell = spawnSync("/bin/bash", ["-lc", "printf BASH_OK"], {
    timeout: 2000, encoding: "utf8"
  });
  result.bash = shell.status === 0 && shell.stdout === "BASH_OK" ? "PASS" : "FAIL";

  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ||
    path.join(process.env.OPENCLAW_STATE_DIR || "/home/node/.openclaw", "ms-playwright");
  const directories = fs.existsSync(cache) ? fs.readdirSync(cache).sort().reverse() : [];
  const candidates = [];
  for (const name of directories) {
    if (!/^chromium_headless_shell-\d+$|^chromium-\d+$/.test(name)) continue;
    const folder = path.join(cache, name);
    const choices = name.startsWith("chromium_headless_shell-")
      ? ["chrome-linux/headless_shell", "chrome-linux64/headless_shell",
          "chrome-headless-shell-linux64/chrome-headless-shell", "headless_shell"]
      : ["chrome-linux/chrome", "chrome-linux64/chrome"];
    for (const rel of choices) {
      const p = path.join(folder, rel);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) candidates.push(p);
    }
  }
  if (candidates.length) {
    const browser = candidates[0];
    result.browser_cache = "FOUND";
    result.binary = path.basename(path.dirname(browser)) + "/" + path.basename(browser);
    const linked = spawnSync("ldd", [browser], { timeout: 3000, encoding: "utf8", maxBuffer: 1024 * 128 });
    const missing = (linked.stdout || "").match(/^\s*\S+\s+=>\s+not found\s*$/gm) || [];
    result.loader = linked.status === 0 && missing.length === 0 ? "PASS" : "FAIL";
    if (result.loader === "PASS") {
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), "neo-parity-"));
      try {
        const smoke = spawnSync(browser, [
          "--headless", "--no-sandbox", "--disable-gpu",
          "--disable-dev-shm-usage", "--no-first-run",
          "--no-default-browser-check", "--user-data-dir=" + profile,
          "--dump-dom", "about:blank"
        ], { timeout: 12000, encoding: "utf8", maxBuffer: 1024 * 128 });
        result.headless = smoke.status === 0 && /<html[\s>]/i.test(smoke.stdout || "")
          ? "PASS" : "FAIL";
        if (result.headless !== "PASS") result.failure =
          smoke.error?.code === "ETIMEDOUT" ? "HEADLESS_TIMEOUT" : "HEADLESS_RENDER_FAILED";
      } finally {
        fs.rmSync(profile, { recursive: true, force: true });
      }
    } else result.failure = "CHROMIUM_SHARED_LIBRARY_UNRESOLVED";
  } else result.failure = "MOUNTED_PLAYWRIGHT_BROWSER_NOT_FOUND";
  if (result.bash !== "PASS") result.failure = "BASH_UNAVAILABLE";
} catch (error) {
  result.failure = "PARITY_PROBE_" + (error?.code || "UNEXPECTED");
}
console.log("[neo-runtime-parity] " + JSON.stringify(result));
NEO_RAILWAY_PARITY

# Canonical cron service startup migrates and reads back the existing QA job
# from the native SQLite store even when billing admission keeps scheduling off.

# GitHub issue bus is a durable coordination ingress for NEO. Run it as a
# sidecar in the same container so AGENT_MESSAGE_BUS envelopes are actually
# materialized into the persistent OpenClaw runtime instead of sitting unread.
# Exactly one in-process volume watcher. Founder-approved scoped retention
# applies on startup and every 15 minutes unless emergency-disabled. Never
# touch sessions, queues, ledgers, code or receipts.
neo_guard_apply=""
if [ "${NEO_SAFE_RETENTION_APPLY:-0}" = "1" ]; then
  neo_guard_apply="--apply"
fi
node scripts/neo-volume-guardian.mjs --root "$neo_volume_root" --watch $neo_guard_apply &
neo_guard_pid=$!

node scripts/poll-agent-message-bus.mjs &
agent_bus_pid=$!
trap 'kill "$agent_bus_pid" "$neo_guard_pid" 2>/dev/null || true' EXIT INT TERM

node openclaw.mjs gateway --allow-unconfigured --bind lan --port 8080
