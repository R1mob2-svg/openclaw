// Gateway OpenAI-compatible chat completions endpoint.
// Translates OpenAI chat requests to OpenClaw agent runs and SSE/JSON responses.
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { createActivityEmitter } from "../../bin/neo-activity-emit.mjs";
import { isClientToolNameConflictError } from "../agents/agent-tool-definition-adapter.js";
import type { AgentStreamParams, ClientToolDefinition } from "../agents/command/shared-types.js";
import type { ImageContent } from "../agents/command/types.js";
import { STREAM_ERROR_FALLBACK_TEXT } from "../agents/stream-message-shared.js";
import {
  hasNonzeroUsage,
  normalizeUsage,
  toOpenAiChatCompletionsUsage,
  type NormalizedUsage,
  type OpenAiChatCompletionsUsage,
} from "../agents/usage.js";
import { createDefaultDeps } from "../cli/deps.js";
import { agentCommandFromIngress } from "../commands/agent.js";
import type { GatewayHttpChatCompletionsConfig } from "../config/types.gateway.js";
import { emitAgentEvent, onAgentEvent } from "../infra/agent-events.js";
import { logWarn } from "../logger.js";
import {
  DEFAULT_INPUT_IMAGE_MAX_BYTES,
  DEFAULT_INPUT_IMAGE_MIMES,
  DEFAULT_INPUT_MAX_REDIRECTS,
  DEFAULT_INPUT_TIMEOUT_MS,
  extractImageContentFromSource,
  normalizeMimeList,
  type InputImageLimits,
  type InputImageSource,
} from "../media/input-files.js";
import { readMediaBuffer } from "../media/store.js";
import { defaultRuntime } from "../runtime.js";
import { resolveAssistantStreamDeltaText } from "./agent-event-assistant-text.js";
import {
  buildAgentMessageFromConversationEntries,
  type ConversationEntry,
  IMAGE_ONLY_USER_MESSAGE,
} from "./agent-prompt.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { withGeminxTurnContext, type GeminxTurnContext } from "./geminx-turn-context.js";
import {
  sendJson,
  sendMissingScopeForbidden,
  setSseHeaders,
  watchClientDisconnect,
  writeDone,
} from "./http-common.js";
import { handleGatewayPostJsonEndpoint } from "./http-endpoint-helpers.js";
import { authorizeGatewayHttpRequestOrReply } from "./http-utils.js";
import {
  authorizeOpenAiCompatibleHttpModelOverride,
  isGatewaySessionKeyOverrideError,
  isUnknownGatewayAgentError,
  resolveGatewayRequestContext,
  resolveOpenAiCompatModelOverride,
  resolveOpenAiCompatibleHttpOperatorScopes,
} from "./http-utils.js";
import { normalizeInputHostnameAllowlist } from "./input-allowlist.js";
import { resolveOpenAiCompatError, validateOpenAiSamplingParams } from "./openai-compat-errors.js";
import {
  isToolChoiceConstraintSatisfied,
  resolveUnsatisfiedToolChoiceMessage,
  toolChoiceConstraintPrompt,
  type ToolChoiceConstraint,
} from "./openai-tool-choice.js";

type OpenAiHttpOptions = {
  auth: ResolvedGatewayAuth;
  config?: GatewayHttpChatCompletionsConfig;
  maxBodyBytes?: number;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
};

type OpenAiChatMessage = {
  role?: unknown;
  content?: unknown;
  name?: unknown;
  tool_call_id?: unknown;
  tool_calls?: unknown;
  stopReason?: unknown;
};

type OpenAiChatCompletionRequest = {
  model?: unknown;
  stream?: unknown;
  // Naming/style reference: src/agents/openai-transport-stream.ts:1262-1273
  stream_options?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  messages?: unknown;
  user?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  response_format?: unknown;
  frequency_penalty?: unknown;
  presence_penalty?: unknown;
  seed?: unknown;
  stop?: unknown;
};

const DEFAULT_OPENAI_CHAT_COMPLETIONS_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_OPENAI_MAX_IMAGE_PARTS = 8;
const DEFAULT_OPENAI_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_OPENAI_IMAGE_LIMITS: InputImageLimits = {
  allowUrl: false,
  allowedMimes: new Set(DEFAULT_INPUT_IMAGE_MIMES),
  maxBytes: DEFAULT_INPUT_IMAGE_MAX_BYTES,
  maxRedirects: DEFAULT_INPUT_MAX_REDIRECTS,
  timeoutMs: DEFAULT_INPUT_TIMEOUT_MS,
};

type ResolvedOpenAiChatCompletionsLimits = {
  maxBodyBytes: number;
  maxImageParts: number;
  maxTotalImageBytes: number;
  images: InputImageLimits;
};

function resolveOpenAiChatCompletionsLimits(
  config: GatewayHttpChatCompletionsConfig | undefined,
): ResolvedOpenAiChatCompletionsLimits {
  const imageConfig = config?.images;
  return {
    maxBodyBytes: config?.maxBodyBytes ?? DEFAULT_OPENAI_CHAT_COMPLETIONS_BODY_BYTES,
    maxImageParts: resolveIntegerOption(config?.maxImageParts, DEFAULT_OPENAI_MAX_IMAGE_PARTS, {
      min: 0,
    }),
    maxTotalImageBytes: resolveIntegerOption(
      config?.maxTotalImageBytes,
      DEFAULT_OPENAI_MAX_TOTAL_IMAGE_BYTES,
      { min: 1 },
    ),
    images: {
      allowUrl: imageConfig?.allowUrl ?? DEFAULT_OPENAI_IMAGE_LIMITS.allowUrl,
      urlAllowlist: normalizeInputHostnameAllowlist(imageConfig?.urlAllowlist),
      allowedMimes: normalizeMimeList(imageConfig?.allowedMimes, DEFAULT_INPUT_IMAGE_MIMES),
      maxBytes: imageConfig?.maxBytes ?? DEFAULT_INPUT_IMAGE_MAX_BYTES,
      maxRedirects: imageConfig?.maxRedirects ?? DEFAULT_INPUT_MAX_REDIRECTS,
      timeoutMs: imageConfig?.timeoutMs ?? DEFAULT_INPUT_TIMEOUT_MS,
    },
  };
}

function writeSse(res: ServerResponse, data: unknown) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function buildAgentCommandInput(params: {
  prompt: { message: string; extraSystemPrompt?: string; images?: ImageContent[] };
  clientTools?: ClientToolDefinition[];
  modelOverride?: string;
  sessionKey: string;
  runId: string;
  messageChannel: string;
  abortSignal?: AbortSignal;
  streamParams?: AgentStreamParams;
}) {
  return {
    message: params.prompt.message,
    extraSystemPrompt: params.prompt.extraSystemPrompt,
    images: params.prompt.images,
    clientTools: params.clientTools,
    model: params.modelOverride,
    sessionKey: params.sessionKey,
    runId: params.runId,
    deliver: false as const,
    messageChannel: params.messageChannel,
    bestEffortDeliver: false as const,
    allowModelOverride: params.modelOverride !== undefined,
    abortSignal: params.abortSignal,
    streamParams: params.streamParams,
  };
}

function extractClientToolsFromChatRequest(tools: unknown): ClientToolDefinition[] {
  if (tools == null) {
    return [];
  }
  if (!Array.isArray(tools)) {
    throw new Error("tools must be an array");
  }
  const clientTools: ClientToolDefinition[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      throw new Error("each tool must be an object");
    }
    if ((tool as { type?: unknown }).type !== "function") {
      throw new Error("only function tools are supported");
    }
    const functionValue = (tool as { function?: unknown }).function;
    if (!functionValue || typeof functionValue !== "object" || Array.isArray(functionValue)) {
      throw new Error("tool.function is required");
    }
    const rawName = (functionValue as { name?: unknown }).name;
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name) {
      throw new Error("tool.function.name is required");
    }
    const description = (functionValue as { description?: unknown }).description;
    const parameters = (functionValue as { parameters?: unknown }).parameters;
    const strict = (functionValue as { strict?: unknown }).strict;
    clientTools.push({
      type: "function",
      function: {
        name,
        ...(typeof description === "string" ? { description } : {}),
        ...(parameters && typeof parameters === "object" && !Array.isArray(parameters)
          ? { parameters: parameters as Record<string, unknown> }
          : {}),
        ...(typeof strict === "boolean" ? { strict } : {}),
      },
    });
  }
  return clientTools;
}

function applyChatToolChoice(params: { tools: ClientToolDefinition[]; toolChoice: unknown }): {
  tools: ClientToolDefinition[];
  extraSystemPrompt?: string;
  constraint?: ToolChoiceConstraint;
} {
  const { tools, toolChoice } = params;
  if (toolChoice == null || toolChoice === "auto") {
    return { tools };
  }
  if (toolChoice === "none") {
    return { tools: [] };
  }
  if (toolChoice === "required") {
    if (tools.length === 0) {
      throw new Error("tool_choice=required but no tools were provided");
    }
    const constraint: ToolChoiceConstraint = { type: "required" };
    return { tools, extraSystemPrompt: toolChoiceConstraintPrompt(constraint), constraint };
  }
  if (typeof toolChoice !== "object" || Array.isArray(toolChoice)) {
    throw new Error("tool_choice must be a string or object");
  }
  const choiceType = (toolChoice as { type?: unknown }).type;
  if (choiceType === "function") {
    const targetName = normalizeOptionalString(
      (toolChoice as { function?: { name?: unknown } }).function?.name,
    );
    if (!targetName) {
      throw new Error("tool_choice.function.name is required");
    }
    const matched = tools.filter((tool) => tool.function?.name === targetName);
    if (matched.length === 0) {
      throw new Error(`tool_choice requested unknown tool: ${targetName}`);
    }
    const constraint: ToolChoiceConstraint = { type: "function", name: targetName };
    return {
      tools: matched,
      extraSystemPrompt: toolChoiceConstraintPrompt(constraint),
      constraint,
    };
  }
  if (typeof choiceType !== "string") {
    throw new Error("unsupported tool_choice type");
  }
  throw new Error(`tool_choice ${choiceType} is not supported`);
}

function writeAssistantRoleChunk(res: ServerResponse, params: { runId: string; model: string }) {
  writeSse(res, {
    id: params.runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });
}

function writeAssistantContentChunk(
  res: ServerResponse,
  params: { runId: string; model: string; content: string; finishReason: "stop" | null },
) {
  writeSse(res, {
    id: params.runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    choices: [
      {
        index: 0,
        delta: { content: params.content },
        finish_reason: params.finishReason,
      },
    ],
  });
}

function writeAssistantFinishChunk(
  res: ServerResponse,
  params: { runId: string; model: string; finishReason: "stop" | "tool_calls" },
) {
  writeSse(res, {
    id: params.runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: params.finishReason,
      },
    ],
  });
}

function splitArgumentsForStreaming(argumentsValue: string): string[] {
  if (!argumentsValue) {
    return [""];
  }
  const chunkSize = 256;
  const chunks: string[] = [];
  for (let i = 0; i < argumentsValue.length; i += chunkSize) {
    chunks.push(argumentsValue.slice(i, i + chunkSize));
  }
  return chunks.length > 0 ? chunks : [""];
}

function writeAssistantToolCallsIncrementalChunks(
  res: ServerResponse,
  params: {
    runId: string;
    model: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
  },
) {
  for (const [index, call] of params.toolCalls.entries()) {
    writeSse(res, {
      id: params.runId,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: params.model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: "" },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });

    for (const argsDelta of splitArgumentsForStreaming(call.arguments)) {
      writeSse(res, {
        id: params.runId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: params.model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  function: { arguments: argsDelta },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    }
  }
}

function writeUsageChunk(
  res: ServerResponse,
  params: {
    runId: string;
    model: string;
    usage: OpenAiChatCompletionsUsage;
  },
) {
  writeSse(res, {
    id: params.runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    choices: [],
    usage: params.usage,
  });
}

function asMessages(val: unknown): OpenAiChatMessage[] {
  return Array.isArray(val) ? (val as OpenAiChatMessage[]) : [];
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== "object") {
          return "";
        }
        const type = (part as { type?: unknown }).type;
        const text = (part as { text?: unknown }).text;
        const inputText = (part as { input_text?: unknown }).input_text;
        if (type === "text" && typeof text === "string") {
          return text;
        }
        if (type === "input_text" && typeof text === "string") {
          return text;
        }
        if (typeof inputText === "string") {
          return inputText;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

type AssistantToolCall = {
  id: string;
  name: string;
  arguments: string;
};

function stringifyToolCallArguments(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value == null) {
    return "";
  }
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : "";
  } catch {
    return "";
  }
}

function extractAssistantToolCalls(value: unknown): AssistantToolCall[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const calls: AssistantToolCall[] = [];
  for (const rawCall of value) {
    if (!rawCall || typeof rawCall !== "object" || Array.isArray(rawCall)) {
      continue;
    }
    const id = normalizeOptionalString((rawCall as { id?: unknown }).id) ?? "";
    const functionValue = (rawCall as { function?: unknown }).function;
    if (!functionValue || typeof functionValue !== "object" || Array.isArray(functionValue)) {
      continue;
    }
    const name = normalizeOptionalString((functionValue as { name?: unknown }).name) ?? "";
    if (!id || !name) {
      continue;
    }
    const argumentsValue = stringifyToolCallArguments(
      (functionValue as { arguments?: unknown }).arguments,
    );
    calls.push({ id, name, arguments: argumentsValue });
  }
  return calls;
}

function renderAssistantToolCalls(calls: AssistantToolCall[]): string {
  return calls
    .map((call) => `tool_call id=${call.id} name=${call.name} arguments=${call.arguments}`)
    .join("\n");
}

function resolveImageUrlPart(part: unknown): string | undefined {
  if (!part || typeof part !== "object") {
    return undefined;
  }
  const imageUrl = (part as { image_url?: unknown }).image_url;
  if (typeof imageUrl === "string") {
    const trimmed = imageUrl.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!imageUrl || typeof imageUrl !== "object") {
    return undefined;
  }
  const rawUrl = (imageUrl as { url?: unknown }).url;
  if (typeof rawUrl !== "string") {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractImageUrls(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const urls: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") {
      continue;
    }
    if ((part as { type?: unknown }).type !== "image_url") {
      continue;
    }
    const url = resolveImageUrlPart(part);
    if (url) {
      urls.push(url);
    }
  }
  return urls;
}

type ActiveTurnContext = {
  activeTurnIndex: number;
  activeUserMessageIndex: number;
  urls: string[];
};

function parseImageUrlToSource(url: string): InputImageSource {
  const dataUriMatch = /^data:([^,]*?),(.*)$/is.exec(url);
  if (dataUriMatch) {
    const metadata = normalizeOptionalString(dataUriMatch[1]) ?? "";
    const data = dataUriMatch[2] ?? "";
    const metadataParts = metadata
      .split(";")
      .map((part) => normalizeOptionalString(part) ?? "")
      .filter(Boolean);
    const isBase64 = metadataParts.some(
      (part) => normalizeLowercaseStringOrEmpty(part) === "base64",
    );
    if (!isBase64) {
      throw new Error("image_url data URI must be base64 encoded");
    }
    if (!(normalizeOptionalString(data) ?? "")) {
      throw new Error("image_url data URI is missing payload data");
    }
    const mediaTypeRaw = metadataParts.find((part) => part.includes("/"));
    return {
      type: "base64",
      mediaType: mediaTypeRaw,
      data,
    };
  }
  return { type: "url", url };
}

function resolveActiveTurnContext(messagesUnknown: unknown): ActiveTurnContext {
  const messages = asMessages(messagesUnknown);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") {
      continue;
    }
    const role = normalizeOptionalString(msg.role) ?? "";
    const normalizedRole = role === "function" ? "tool" : role;
    if (normalizedRole !== "user" && normalizedRole !== "tool") {
      continue;
    }
    return {
      activeTurnIndex: i,
      activeUserMessageIndex: normalizedRole === "user" ? i : -1,
      urls: normalizedRole === "user" ? extractImageUrls(msg.content) : [],
    };
  }
  return { activeTurnIndex: -1, activeUserMessageIndex: -1, urls: [] };
}

async function resolveImagesForRequest(
  activeTurnContext: Pick<ActiveTurnContext, "urls">,
  limits: ResolvedOpenAiChatCompletionsLimits,
): Promise<ImageContent[]> {
  const urls = activeTurnContext.urls;
  if (urls.length === 0) {
    return [];
  }
  if (urls.length > limits.maxImageParts) {
    throw new Error(`Too many image_url parts (${urls.length}; limit ${limits.maxImageParts})`);
  }

  const images: ImageContent[] = [];
  let totalBytes = 0;
  for (const url of urls) {
    const source = parseImageUrlToSource(url);
    if (source.type === "base64") {
      const sourceBytes = estimateBase64DecodedBytes(source.data);
      if (totalBytes + sourceBytes > limits.maxTotalImageBytes) {
        throw new Error(
          `Total image payload too large (${totalBytes + sourceBytes}; limit ${limits.maxTotalImageBytes})`,
        );
      }
    }

    const image = await extractImageContentFromSource(source, limits.images);
    totalBytes += estimateBase64DecodedBytes(image.data);
    if (totalBytes > limits.maxTotalImageBytes) {
      throw new Error(
        `Total image payload too large (${totalBytes}; limit ${limits.maxTotalImageBytes})`,
      );
    }
    images.push(image);
  }
  return images;
}

type GeminXNeoReceiptContext = {
  objectiveId: string;
  taskId: string;
  attemptId: string;
  leaseFingerprint: string;
  requireImageArtifact: boolean;
};

type GeminXNeoReceiptEvent = {
  stream: string;
  data: Record<string, unknown>;
  ts: number;
};

/**
 * Live progress callback context supplied by GeminX HQ for a Founder job turn.
 * When present, each tool lifecycle event is mirrored to HQ's activity endpoint
 * so the Live Execution Trail updates mid-run instead of only at completion.
 */
type GeminXProgressContext = {
  callbackUrl: string;
  token: string;
  jobId: string;
  leaseEpoch: number;
};

function singleHeader(req: IncomingMessage, name: string): string {
  const raw = req.headers[name.toLowerCase()];
  return Array.isArray(raw) ? String(raw[0] ?? "").trim() : String(raw ?? "").trim();
}

function resolveGeminXProgressContext(req: IncomingMessage): GeminXProgressContext | null {
  if (singleHeader(req, "x-geminx-progress") !== "1") return null;
  const callbackUrl = singleHeader(req, "x-geminx-progress-url");
  const token = singleHeader(req, "x-geminx-progress-token");
  const jobId = singleHeader(req, "x-geminx-job-id");
  const leaseEpochRaw = singleHeader(req, "x-geminx-lease-epoch");
  // Progress is best-effort telemetry. A malformed context must never fail the
  // turn, so this returns null rather than throwing (unlike the receipt path).
  if (!callbackUrl || !token || !jobId) return null;
  if (!/^https:\/\//i.test(callbackUrl)) return null;
  if (!/^[A-Za-z0-9._:-]{1,180}$/.test(jobId)) return null;
  const leaseEpoch = Number(leaseEpochRaw);
  if (!Number.isInteger(leaseEpoch) || leaseEpoch < 0) return null;
  return { callbackUrl, token, jobId, leaseEpoch };
}

function resolveGeminXNeoReceiptContext(req: IncomingMessage): GeminXNeoReceiptContext | null {
  if (singleHeader(req, "x-geminx-neo-receipt") !== "1") return null;
  const context = {
    objectiveId: singleHeader(req, "x-geminx-objective-id"),
    taskId: singleHeader(req, "x-geminx-task-id"),
    attemptId: singleHeader(req, "x-geminx-attempt-id"),
    leaseFingerprint: singleHeader(req, "x-geminx-lease-fingerprint"),
    requireImageArtifact: singleHeader(req, "x-geminx-require-image-artifact") === "1",
  };
  const idPattern = /^[a-zA-Z0-9_.:-]{1,160}$/;
  if (
    !idPattern.test(context.objectiveId) ||
    !idPattern.test(context.taskId) ||
    !idPattern.test(context.attemptId) ||
    !/^[a-f0-9]{64}$/i.test(context.leaseFingerprint)
  ) {
    throw new Error("invalid GeminX NEO receipt context");
  }
  return context;
}

function identity(value: unknown, fallback: string): string {
  const raw = String(value ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_.:-]/g, "_")
    .slice(0, 160);
  return raw || fallback;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function buildGeminXNeoReceiptBundle(params: {
  context: GeminXNeoReceiptContext;
  runId: string;
  sessionKey: string;
  model: string;
  content: string;
  result: unknown;
  events: GeminXNeoReceiptEvent[];
  readMediaBufferFn?: typeof readMediaBuffer;
}): Promise<{
  worker_receipt: Record<string, unknown>;
  worker_artifacts_inline: Record<string, unknown>[];
} | null> {
  const secret = process.env.GEMINX_NEO_WORKER_RECEIPT_HMAC_SECRET ?? "";
  const sourceCommit = (
    process.env.RAILWAY_GIT_COMMIT_SHA ??
    process.env.OPENCLAW_SOURCE_COMMIT_SHA ??
    ""
  ).trim();
  const brainCommit = (process.env.OPENCLAW_NEO_BRAIN_SHA ?? "").trim();
  if (
    secret.length < 32 ||
    !/^[a-f0-9]{40}$/i.test(sourceCommit) ||
    !/^[a-f0-9]{40}$/i.test(brainCommit)
  ) {
    return null;
  }

  const toolReceipts: Array<{
    tool_call_id: string;
    tool: string;
    status: "succeeded";
    result_sha256: string;
  }> = [];

  // A completed chat turn is not a tool receipt. Require at least one
  // independently observed child tool/item execution from the actual NEO run.
  const seen = new Set<string>();
  for (const event of params.events) {
    const rawId = event.data.toolCallId ?? event.data.tool_call_id ?? event.data.itemId;
    const toolId = identity(rawId, "");
    if (!toolId || seen.has(toolId)) continue;
    const phase = String(event.data.phase ?? "").toLowerCase();
    const status = String(event.data.status ?? "").toLowerCase();
    if (phase && phase !== "end" && status !== "completed" && status !== "succeeded") continue;
    seen.add(toolId);
    toolReceipts.push({
      tool_call_id: toolId,
      tool: identity(event.data.name ?? event.data.title ?? event.stream, "openclaw_tool"),
      status: "succeeded",
      result_sha256: sha256(
        JSON.stringify({ stream: event.stream, data: event.data, ts: event.ts }),
      ),
    });
  }

  if (toolReceipts.length === 0) {
    return null;
  }

  const workerArtifacts: Array<{ sha256: string; size_bytes: number; content_type: string }> = [];
  const inlineArtifacts: Array<{ sha256: string; content_type: string; content_base64: string }> =
    [];
  const imageIds = new Set<string>();

  for (const event of params.events) {
    if (
      event.stream !== "tool" ||
      String(event.data.phase ?? "").toLowerCase() !== "result" ||
      String(event.data.name ?? "") !== "image_generate" ||
      event.data.isError === true
    ) {
      continue;
    }
    const resultRecord =
      event.data.result &&
      typeof event.data.result === "object" &&
      !Array.isArray(event.data.result)
        ? (event.data.result as Record<string, unknown>)
        : {};
    const details =
      resultRecord.details &&
      typeof resultRecord.details === "object" &&
      !Array.isArray(resultRecord.details)
        ? (resultRecord.details as Record<string, unknown>)
        : {};
    const rawAttachments = Array.isArray(details.attachments) ? details.attachments : [];
    for (const entry of rawAttachments) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const attachment = entry as Record<string, unknown>;
      if (String(attachment.type ?? "") !== "image") continue;
      const mediaId = String(attachment.name ?? "").trim();
      if (!mediaId || imageIds.has(mediaId)) continue;
      const mediaReader = params.readMediaBufferFn ?? readMediaBuffer;
      const stored = await mediaReader(mediaId, "tool-image-generation", 25_000_000);
      const contentType = String(attachment.mimeType ?? "image/png").trim() || "image/png";
      const digest = sha256(stored.buffer);
      imageIds.add(mediaId);
      workerArtifacts.push({
        sha256: digest,
        size_bytes: stored.buffer.length,
        content_type: contentType,
      });
      inlineArtifacts.push({
        sha256: digest,
        content_type: contentType,
        content_base64: stored.buffer.toString("base64"),
      });
    }
  }

  if (params.context.requireImageArtifact && imageIds.size !== 1) {
    return null;
  }

  const manifest = {
    schema_version: "entreprenuity.neo.execution-artifact.v1",
    run_id: params.runId,
    session_key: params.sessionKey,
    objective_id: params.context.objectiveId,
    task_id: params.context.taskId,
    attempt_id: params.context.attemptId,
    source_commit_sha: sourceCommit,
    brain_commit_sha: brainCommit,
    tool_receipts: toolReceipts,
    image_artifact_sha256:
      workerArtifacts.find((item) => item.content_type.startsWith("image/"))?.sha256 ?? null,
    final_text_sha256: sha256(params.content),
    completed_at: new Date().toISOString(),
  };
  const artifactBytes = Buffer.from(JSON.stringify(manifest), "utf8");
  const artifactSha = sha256(artifactBytes);
  workerArtifacts.push({
    sha256: artifactSha,
    size_bytes: artifactBytes.length,
    content_type: "application/json",
  });
  inlineArtifacts.push({
    sha256: artifactSha,
    content_type: "application/json",
    content_base64: artifactBytes.toString("base64"),
  });
  const completedAt = manifest.completed_at;
  const workerRuntimeId = identity(
    `openclaw-neo-${process.env.RAILWAY_SERVICE_ID ?? process.pid}`,
    "openclaw-neo-runtime",
  );
  const unsigned = {
    schema_version: "entreprenuity.neo.execution.v1",
    worker_runtime_id: workerRuntimeId,
    worker_id: "neo",
    company_scope: "entreprenuity",
    objective_id: params.context.objectiveId,
    task_id: params.context.taskId,
    lease_fingerprint: params.context.leaseFingerprint,
    attempt_id: params.context.attemptId,
    source_commit_sha: sourceCommit,
    brain_commit_sha: brainCommit,
    tool_receipts: toolReceipts,
    artifacts: workerArtifacts,
    completed_at: completedAt,
  };
  const signingPayload = JSON.stringify([
    unsigned.schema_version,
    unsigned.worker_runtime_id,
    unsigned.worker_id,
    unsigned.company_scope,
    unsigned.objective_id,
    unsigned.task_id,
    unsigned.lease_fingerprint,
    unsigned.attempt_id,
    unsigned.source_commit_sha,
    unsigned.brain_commit_sha,
    unsigned.tool_receipts,
    unsigned.artifacts,
    unsigned.completed_at,
  ]);
  const workerSignature = createHmac("sha256", secret).update(signingPayload).digest("hex");

  return {
    worker_receipt: { ...unsigned, worker_signature: workerSignature },
    worker_artifacts_inline: inlineArtifacts,
  };
}

type GeminXNeoReceiptFailureCode =
  | "NEO_IMAGE_PROVIDER_QUOTA_EXHAUSTED"
  | "NEO_IMAGE_ARTIFACT_NOT_VERIFIED"
  | "NEO_WORKER_EXECUTION_UNVERIFIED";

const GEMINX_NEO_IMAGE_QUOTA_RE =
  /(?:\b429\b|resource_exhausted|insufficient_quota|credit_balance_exhausted|no credits remaining|quota exhausted|current quota)/i;

function failedGeminxNeoImageEvents(events: GeminXNeoReceiptEvent[]): GeminXNeoReceiptEvent[] {
  const seen = new Set<string>();
  const failures: GeminXNeoReceiptEvent[] = [];
  for (const [index, event] of events.entries()) {
    if (
      event.stream !== "tool" ||
      String(event.data.name ?? "") !== "image_generate" ||
      event.data.isError !== true
    ) {
      continue;
    }
    const rawId =
      event.data.toolCallId ?? event.data.tool_call_id ?? event.data.itemId ?? `event-${index}`;
    const id = String(rawId);
    if (seen.has(id)) continue;
    seen.add(id);
    failures.push(event);
  }
  return failures;
}

function isGeminxNeoImageQuotaFailure(event: GeminXNeoReceiptEvent): boolean {
  return GEMINX_NEO_IMAGE_QUOTA_RE.test(
    JSON.stringify(event.data.result ?? event.data.error ?? event.data).slice(0, 12_000),
  );
}

/**
 * Live circuit breaker for signed Digital Ambush worker runs.
 *
 * The prompt already caps image rework at two attempts, but a model instruction is
 * not a spend control. Enforce the same ceiling in the server-owned event stream so
 * exhausted providers cannot trigger an unbounded model/tool loop or a surprise
 * third paid-provider fallback.
 */
export function terminalGeminXNeoImageFailure(
  events: GeminXNeoReceiptEvent[],
  requireImageArtifact: boolean,
  maxFailedAttempts = 2,
): Exclude<GeminXNeoReceiptFailureCode, "NEO_WORKER_EXECUTION_UNVERIFIED"> | null {
  if (!requireImageArtifact) return null;
  const failures = failedGeminxNeoImageEvents(events);
  if (failures.length < Math.max(1, maxFailedAttempts)) return null;
  return failures.some(isGeminxNeoImageQuotaFailure)
    ? "NEO_IMAGE_PROVIDER_QUOTA_EXHAUSTED"
    : "NEO_IMAGE_ARTIFACT_NOT_VERIFIED";
}

// A missing signed execution receipt MUST NOT be interpreted as completion.
// Expose only a server-computed failure code so the owning GeminX task can
// select a safe recovery strategy without reading LLM claims as tool evidence.
export function classifyGeminxNeoReceiptFailure(
  events: GeminXNeoReceiptEvent[],
  requireImageArtifact: boolean,
): GeminXNeoReceiptFailureCode {
  if (requireImageArtifact) {
    const imageFailures = failedGeminxNeoImageEvents(events);
    if (imageFailures.some(isGeminxNeoImageQuotaFailure)) {
      return "NEO_IMAGE_PROVIDER_QUOTA_EXHAUSTED";
    }
    return "NEO_IMAGE_ARTIFACT_NOT_VERIFIED";
  }
  return "NEO_WORKER_EXECUTION_UNVERIFIED";
}

export const testOnlyOpenAiHttp = {
  resolveImagesForRequest,
  resolveOpenAiChatCompletionsLimits,
  resolveChatCompletionUsage,
  buildGeminXNeoReceiptBundle,
  classifyGeminxNeoReceiptFailure,
  terminalGeminXNeoImageFailure,
};
export { testOnlyOpenAiHttp as __testOnlyOpenAiHttp };

function buildAgentPrompt(
  messagesUnknown: unknown,
  activeUserMessageIndex: number,
): {
  message: string;
  extraSystemPrompt?: string;
} {
  const messages = asMessages(messagesUnknown);

  const systemParts: string[] = [];
  const conversationEntries: ConversationEntry[] = [];

  for (const [i, msg] of messages.entries()) {
    if (!msg || typeof msg !== "object") {
      continue;
    }
    const role = normalizeOptionalString(msg.role) ?? "";
    const content = extractTextContent(msg.content).trim();
    const hasImage = extractImageUrls(msg.content).length > 0;
    if (!role) {
      continue;
    }
    if (role === "system" || role === "developer") {
      if (content) {
        systemParts.push(content);
      }
      continue;
    }

    const normalizedRole = role === "function" ? "tool" : role;
    if (normalizedRole !== "user" && normalizedRole !== "assistant" && normalizedRole !== "tool") {
      continue;
    }
    const assistantToolCalls =
      normalizedRole === "assistant" ? extractAssistantToolCalls(msg.tool_calls) : [];
    const assistantToolCallsSummary =
      assistantToolCalls.length > 0 ? renderAssistantToolCalls(assistantToolCalls) : "";

    // Keep the image-only placeholder scoped to the active user turn so we don't
    // mention historical image-only turns whose bytes are intentionally not replayed.
    const baseMessageContent =
      normalizedRole === "user" && !content && hasImage && i === activeUserMessageIndex
        ? IMAGE_ONLY_USER_MESSAGE
        : content;
    const messageContent = [baseMessageContent, assistantToolCallsSummary]
      .filter((part): part is string => Boolean(part))
      .join("\n");
    if (!messageContent) {
      continue;
    }

    const name = normalizeOptionalString(msg.name) ?? "";
    const toolCallId = normalizeOptionalString(msg.tool_call_id) ?? "";
    const sender =
      normalizedRole === "assistant"
        ? "Assistant"
        : normalizedRole === "user"
          ? "User"
          : toolCallId
            ? `Tool:${toolCallId}`
            : name
              ? `Tool:${name}`
              : "Tool";

    conversationEntries.push({
      role: normalizedRole,
      entry: { sender, body: messageContent },
      internalStreamError:
        normalizedRole === "assistant" &&
        normalizeOptionalString(msg.stopReason) === "error" &&
        messageContent.trim() === STREAM_ERROR_FALLBACK_TEXT,
    });
  }

  const message = buildAgentMessageFromConversationEntries(conversationEntries);

  return {
    message,
    extraSystemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
  };
}

function coerceRequest(val: unknown): OpenAiChatCompletionRequest {
  if (!val || typeof val !== "object") {
    return {};
  }
  return val as OpenAiChatCompletionRequest;
}

function resolveAgentResponseText(result: unknown): string {
  const payloads = (result as { payloads?: Array<{ text?: string }> } | null)?.payloads;
  if (!Array.isArray(payloads) || payloads.length === 0) {
    return "No response from OpenClaw.";
  }
  const content = payloads
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n\n");
  return content || "No response from OpenClaw.";
}

function resolveAgentResponseCommentary(result: unknown): string {
  const payloads = (result as { payloads?: Array<{ text?: string }> } | null)?.payloads;
  if (!Array.isArray(payloads) || payloads.length === 0) {
    return "";
  }
  return payloads
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

type AgentUsageMeta = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
};

type PendingToolCall = {
  id?: unknown;
  name?: unknown;
  arguments?: unknown;
};

function resolveAgentRunUsage(result: unknown): NormalizedUsage | undefined {
  const agentMeta = (
    result as {
      meta?: {
        agentMeta?: {
          usage?: AgentUsageMeta;
          lastCallUsage?: AgentUsageMeta;
        };
      };
    } | null
  )?.meta?.agentMeta;
  const primary = normalizeUsage(agentMeta?.usage);
  if (hasNonzeroUsage(primary)) {
    return primary;
  }
  const fallback = normalizeUsage(agentMeta?.lastCallUsage);
  if (hasNonzeroUsage(fallback)) {
    return fallback;
  }
  return primary ?? fallback;
}

function resolveStopReasonAndPendingToolCalls(meta: unknown): {
  stopReason: string | undefined;
  pendingToolCalls: Array<{ id: string; name: string; arguments: string }> | undefined;
} {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return { stopReason: undefined, pendingToolCalls: undefined };
  }
  const stopReasonRaw = (meta as { stopReason?: unknown }).stopReason;
  const stopReason = typeof stopReasonRaw === "string" ? stopReasonRaw : undefined;
  const pendingRaw = (meta as { pendingToolCalls?: unknown }).pendingToolCalls;
  if (!Array.isArray(pendingRaw)) {
    return { stopReason, pendingToolCalls: undefined };
  }
  const pendingToolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  for (const call of pendingRaw as PendingToolCall[]) {
    const id = typeof call?.id === "string" ? call.id.trim() : "";
    const name = typeof call?.name === "string" ? call.name.trim() : "";
    const argsValue = call?.arguments;
    const argumentsValue =
      typeof argsValue === "string"
        ? argsValue
        : argsValue == null
          ? ""
          : JSON.stringify(argsValue);
    if (!id || !name) {
      continue;
    }
    pendingToolCalls.push({ id, name, arguments: argumentsValue });
  }
  return { stopReason, pendingToolCalls };
}

function resolveChatCompletionUsage(result: unknown): OpenAiChatCompletionsUsage {
  return toOpenAiChatCompletionsUsage(resolveAgentRunUsage(result));
}

function resolveIncludeUsageForStreaming(payload: OpenAiChatCompletionRequest): boolean {
  // Keep parsing aligned with OpenAI wire-format field names.
  // Flow reference: src/agents/openai-transport-stream.ts:1262-1273
  const streamOptions = payload.stream_options;
  if (!streamOptions || typeof streamOptions !== "object" || Array.isArray(streamOptions)) {
    return false;
  }
  return (streamOptions as { include_usage?: unknown }).include_usage === true;
}

function resolveResponseFormat(value: unknown): Record<string, unknown> | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("response_format must be an object");
  }
  const obj = value as Record<string, unknown>;
  const type = obj.type;
  if (type !== "text" && type !== "json_object" && type !== "json_schema") {
    throw new Error("response_format.type must be text, json_object, or json_schema");
  }
  return obj;
}

function resolveStopSequences(value: unknown): string[] | undefined {
  if (value == null) {
    return undefined;
  }
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list)) {
    throw new Error("stop must be a string or array of strings");
  }
  // OpenAI Chat Completions accepts at most 4 stop sequences.
  if (list.length > 4) {
    throw new Error("stop supports at most 4 sequences");
  }
  const sequences: string[] = [];
  for (const item of list) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error("stop entries must be non-empty strings");
    }
    sequences.push(item);
  }
  return sequences.length > 0 ? sequences : undefined;
}

function resolveErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const message = err.message.trim();
    if (message) {
      return message;
    }
  }
  return String(err);
}

const GATEWAY_BOOT_ID = randomUUID();

interface OpenClawJobFlight {
  jobId: string;
  runId: string;
  status: "running" | "completed" | "failed";
  createdAt: string;
  updatedAt: string;
  bootId: string;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}

const OPENCLAW_JOB_FLIGHTS = new Map<string, OpenClawJobFlight>();

function recordJobFlight(entry: OpenClawJobFlight) {
  OPENCLAW_JOB_FLIGHTS.set(entry.jobId, entry);
  if (OPENCLAW_JOB_FLIGHTS.size > 500) {
    const oldest = OPENCLAW_JOB_FLIGHTS.keys().next().value;
    if (oldest) OPENCLAW_JOB_FLIGHTS.delete(oldest);
  }
}

function updateJobFlight(
  jobId: string | undefined,
  status: OpenClawJobFlight["status"],
  extra: { runId: string; result?: Record<string, unknown>; error?: Record<string, unknown> },
) {
  if (!jobId) return;
  recordJobFlight({
    jobId,
    runId: extra.runId,
    status,
    createdAt: OPENCLAW_JOB_FLIGHTS.get(jobId)?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    bootId: GATEWAY_BOOT_ID,
    ...(extra.result !== undefined ? { result: extra.result } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  });
}

export async function handleOpenAiHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: OpenAiHttpOptions,
): Promise<boolean> {
  const reqUrl = new URL(req.url ?? "/", "http://localhost");
  const jobMatch = reqUrl.pathname.match(/^\/(?:v1\/)?jobs\/([^/]+)$/);
  if (jobMatch && req.method === "GET") {
    const requestAuth = await authorizeGatewayHttpRequestOrReply({
      req,
      res,
      auth: opts.auth,
      trustedProxies: opts.trustedProxies,
      allowRealIpFallback: opts.allowRealIpFallback,
      rateLimiter: opts.rateLimiter,
    });
    if (!requestAuth) return true;
    const jobId = decodeURIComponent(jobMatch[1] ?? "").trim();
    const record = OPENCLAW_JOB_FLIGHTS.get(jobId);
    if (!record) {
      sendJson(res, 404, { error: "JOB_NOT_FOUND", job_id: jobId, boot_id: GATEWAY_BOOT_ID });
      return true;
    }
    sendJson(res, 200, { ...record });
    return true;
  }

  const limits = resolveOpenAiChatCompletionsLimits(opts.config);
  const handled = await handleGatewayPostJsonEndpoint(req, res, {
    pathname: "/v1/chat/completions",
    requiredOperatorMethod: "chat.send",
    // Compat HTTP uses a different scope model from generic HTTP helpers:
    // shared-secret bearer auth is treated as full operator access here.
    resolveOperatorScopes: resolveOpenAiCompatibleHttpOperatorScopes,
    auth: opts.auth,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
    maxBodyBytes: opts.maxBodyBytes ?? limits.maxBodyBytes,
  });
  if (handled === false) {
    return false;
  }
  if (!handled) {
    return true;
  }
  const modelOverrideAuth = authorizeOpenAiCompatibleHttpModelOverride(req, handled.requestAuth);
  if (!modelOverrideAuth.allowed) {
    sendMissingScopeForbidden(res, modelOverrideAuth.missingScope);
    return true;
  }
  const payload = coerceRequest(handled.body);
  const stream = Boolean(payload.stream);
  const streamIncludeUsage = stream && resolveIncludeUsageForStreaming(payload);
  const model = typeof payload.model === "string" ? payload.model : "openclaw";
  const user = typeof payload.user === "string" ? payload.user : undefined;
  const maxTokens =
    typeof payload.max_completion_tokens === "number"
      ? payload.max_completion_tokens
      : typeof payload.max_tokens === "number"
        ? payload.max_tokens
        : undefined;
  const temperature = typeof payload.temperature === "number" ? payload.temperature : undefined;
  const topP = typeof payload.top_p === "number" ? payload.top_p : undefined;
  const frequencyPenalty =
    typeof payload.frequency_penalty === "number" ? payload.frequency_penalty : undefined;
  const presencePenalty =
    typeof payload.presence_penalty === "number" ? payload.presence_penalty : undefined;
  const seed = typeof payload.seed === "number" ? payload.seed : undefined;
  let responseFormat: Record<string, unknown> | undefined;
  try {
    responseFormat = resolveResponseFormat(payload.response_format);
  } catch (err) {
    sendJson(res, 400, {
      error: {
        message: `Invalid response_format: ${resolveErrorMessage(err)}`,
        type: "invalid_request_error",
      },
    });
    return true;
  }
  let stop: string[] | undefined;
  try {
    stop = resolveStopSequences(payload.stop);
  } catch (err) {
    sendJson(res, 400, {
      error: {
        message: `Invalid stop: ${resolveErrorMessage(err)}`,
        type: "invalid_request_error",
      },
    });
    return true;
  }
  const samplingError = validateOpenAiSamplingParams({
    temperature: payload.temperature,
    topP: payload.top_p,
    frequencyPenalty: payload.frequency_penalty,
    presencePenalty: payload.presence_penalty,
    seed: payload.seed,
  });
  if (samplingError) {
    sendJson(res, 400, {
      error: { message: samplingError, type: "invalid_request_error" },
    });
    return true;
  }
  const streamParams =
    maxTokens !== undefined ||
    temperature !== undefined ||
    topP !== undefined ||
    responseFormat !== undefined ||
    frequencyPenalty !== undefined ||
    presencePenalty !== undefined ||
    seed !== undefined ||
    stop !== undefined
      ? {
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(topP !== undefined ? { topP } : {}),
          ...(responseFormat !== undefined ? { responseFormat } : {}),
          ...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
          ...(presencePenalty !== undefined ? { presencePenalty } : {}),
          ...(seed !== undefined ? { seed } : {}),
          ...(stop !== undefined ? { stop } : {}),
        }
      : undefined;

  let agentId: string;
  let sessionKey: string;
  let messageChannel: string;
  try {
    ({ agentId, sessionKey, messageChannel } = resolveGatewayRequestContext({
      req,
      model,
      user,
      sessionPrefix: "openai",
      defaultMessageChannel: "webchat",
      useMessageChannelHeader: true,
    }));
  } catch (err) {
    if (isUnknownGatewayAgentError(err) || isGatewaySessionKeyOverrideError(err)) {
      sendJson(res, 400, {
        error: { message: err.message, type: "invalid_request_error" },
      });
      return true;
    }
    throw err;
  }
  const { modelOverride, errorMessage: modelError } = await resolveOpenAiCompatModelOverride({
    req,
    agentId,
    model,
  });
  if (modelError) {
    sendJson(res, 400, {
      error: { message: modelError, type: "invalid_request_error" },
    });
    return true;
  }
  const activeTurnContext = resolveActiveTurnContext(payload.messages);
  const prompt = buildAgentPrompt(payload.messages, activeTurnContext.activeUserMessageIndex);
  let resolvedClientTools: ClientToolDefinition[];
  let toolChoicePrompt: string | undefined;
  let toolChoiceConstraint: ToolChoiceConstraint | undefined;
  try {
    const parsedClientTools = extractClientToolsFromChatRequest(payload.tools);
    const toolChoiceResult = applyChatToolChoice({
      tools: parsedClientTools,
      toolChoice: payload.tool_choice,
    });
    resolvedClientTools = toolChoiceResult.tools;
    toolChoicePrompt = toolChoiceResult.extraSystemPrompt;
    toolChoiceConstraint = toolChoiceResult.constraint;
  } catch (err) {
    sendJson(res, 400, {
      error: {
        message: `Invalid tools/tool_choice: ${resolveErrorMessage(err)}`,
        type: "invalid_request_error",
      },
    });
    return true;
  }
  let images: ImageContent[];
  try {
    images = await resolveImagesForRequest(activeTurnContext, limits);
  } catch (err) {
    logWarn(`openai-compat: invalid image_url content: ${String(err)}`);
    sendJson(res, 400, {
      error: {
        message: "Invalid image_url content in `messages`.",
        type: "invalid_request_error",
      },
    });
    return true;
  }

  if (!prompt.message && images.length === 0) {
    sendJson(res, 400, {
      error: {
        message: "Missing user message in `messages`.",
        type: "invalid_request_error",
      },
    });
    return true;
  }

  const runId = `chatcmpl_${randomUUID()}`;
  const headerJobId = singleHeader(req, "x-geminx-job-id") || singleHeader(req, "idempotency-key");
  // Shared gateway auth has already succeeded. The trusted GeminX ingress
  // assigns these values, rather than copying arbitrary JSON flags.
  const claimedTurnId = singleHeader(req, "x-geminx-turn-id");
  const claimedStart = Number(singleHeader(req, "x-geminx-turn-started-at"));
  const claimedUserInitiated = singleHeader(req, "x-geminx-user-initiated");
  const claimedRecovery = singleHeader(req, "x-geminx-recovery");
  const validStart =
    Number.isSafeInteger(claimedStart) && claimedStart > 0 && claimedStart <= Date.now() + 30000;
  const trustedTurn: GeminxTurnContext | undefined =
    claimedUserInitiated === "true" &&
    typeof claimedTurnId === "string" &&
    /^[A-Za-z0-9._:-]{1,180}$/.test(claimedTurnId) &&
    validStart
      ? { id: claimedTurnId, startedAtMs: claimedStart, userInitiated: true }
      : claimedUserInitiated === "false" &&
          claimedRecovery === "true" &&
          typeof claimedTurnId === "string" &&
          /^(?:neo-recovery-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|neo-bus-[A-Za-z0-9._-]{8,160})$/.test(
            claimedTurnId,
          ) &&
          validStart
        ? {
            id: claimedTurnId,
            startedAtMs: claimedStart,
            userInitiated: false,
            recovery: true,
            taskId: claimedTurnId,
          }
        : undefined;
  if (headerJobId) {
    const existing = OPENCLAW_JOB_FLIGHTS.get(headerJobId);
    if (existing) {
      if (existing.status === "completed" && existing.result) {
        if (stream) {
          setSseHeaders(res);
          const choices = Array.isArray(existing.result.choices)
            ? (existing.result.choices as Array<{ message?: { content?: string } }>)
            : [];
          const existingContent = String(choices[0]?.message?.content ?? "");
          writeSse(res, {
            id: existing.runId,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: existingContent },
                finish_reason: "stop",
              },
            ],
            ...(existing.result.worker_receipt
              ? { worker_receipt: existing.result.worker_receipt }
              : {}),
            ...(existing.result.worker_blocked_code
              ? { worker_blocked_code: existing.result.worker_blocked_code }
              : {}),
            ...(existing.result.usage ? { usage: existing.result.usage } : {}),
          });
          writeDone(res);
          res.end();
          return true;
        }
        sendJson(res, 200, existing.result);
        return true;
      }
      if (existing.status === "running") {
        sendJson(res, 409, {
          error: {
            message: "Duplicate request rejected: job is already running on OpenClaw.",
            type: "conflict_error",
            code: "JOB_ALREADY_RUNNING",
            job_id: headerJobId,
            run_id: existing.runId,
            boot_id: existing.bootId,
          },
        });
        return true;
      }
    }
    recordJobFlight({
      jobId: headerJobId,
      runId,
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      bootId: GATEWAY_BOOT_ID,
    });
  }
  let neoReceiptContext: GeminXNeoReceiptContext | null = null;
  try {
    neoReceiptContext = resolveGeminXNeoReceiptContext(req);
  } catch (err) {
    sendJson(res, 400, {
      error: { message: resolveErrorMessage(err), type: "invalid_request_error" },
    });
    return true;
  }
  const neoReceiptEvents: GeminXNeoReceiptEvent[] = [];
  const abortController = new AbortController();
  let neoReceiptTerminalBlock: Exclude<
    GeminXNeoReceiptFailureCode,
    "NEO_WORKER_EXECUTION_UNVERIFIED"
  > | null = null;
  const stopNeoReceiptCapture = neoReceiptContext
    ? onAgentEvent((evt) => {
        if (evt.runId !== runId) return;
        if (!["tool", "item", "command_output", "patch"].includes(String(evt.stream))) return;
        neoReceiptEvents.push({ stream: String(evt.stream), data: evt.data, ts: evt.ts });
        const terminalBlock = terminalGeminXNeoImageFailure(
          neoReceiptEvents,
          neoReceiptContext.requireImageArtifact,
          2,
        );
        if (terminalBlock && !neoReceiptTerminalBlock) {
          neoReceiptTerminalBlock = terminalBlock;
          // This is a server-owned spend/retry circuit, not a model decision.
          // Abort the active agent turn as soon as the bounded image-attempt
          // budget is exhausted so no third provider/model retry can occur.
          abortController.abort();
        }
      })
    : () => {};

  // Mirror tool lifecycle events to HQ's progress endpoint while the turn runs.
  // Fire-and-forget and fail-open: telemetry must never fail or delay the turn.
  const geminxProgressContext = resolveGeminXProgressContext(req);
  const progressEmitter = geminxProgressContext
    ? createActivityEmitter({
        progressContext: {
          callback_url: geminxProgressContext.callbackUrl,
          token: geminxProgressContext.token,
          job_id: geminxProgressContext.jobId,
          lease_epoch: geminxProgressContext.leaseEpoch,
        },
      })
    : null;
  const stopProgressCapture = progressEmitter
    ? onAgentEvent((evt) => {
        if (evt.runId !== runId) return;
        if (evt.stream !== "tool") return;
        const data = evt.data;
        const toolName = String(data?.name ?? data?.title ?? "").trim();
        if (!toolName) return;
        const phase = String(data?.phase ?? "").toLowerCase();
        if (phase === "start") {
          void progressEmitter.emitToolStart({ name: toolName, phase: "start", args: data?.args });
          return;
        }
        // Only mirror a genuine terminal result; "update"/progress frames would
        // spam the trail and inflate step_count.
        if (phase === "result" || phase === "end" || phase === "error") {
          const failed = data?.isError === true || phase === "error";
          void progressEmitter.emitToolResult({
            name: toolName,
            status: failed ? "failed" : "done",
            args: data?.args,
          });
        }
      })
    : () => {};
  const deps = createDefaultDeps();
  const mergedExtraSystemPrompt = [prompt.extraSystemPrompt, toolChoicePrompt]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  const commandInput = buildAgentCommandInput({
    prompt: {
      message: prompt.message,
      extraSystemPrompt: mergedExtraSystemPrompt || undefined,
      images: images.length > 0 ? images : undefined,
    },
    clientTools: resolvedClientTools.length > 0 ? resolvedClientTools : undefined,
    modelOverride,
    sessionKey,
    runId,
    messageChannel,
    abortSignal: abortController.signal,
    streamParams,
  });

  const sendNeoReceiptTerminalBlock = (
    code: Exclude<GeminXNeoReceiptFailureCode, "NEO_WORKER_EXECUTION_UNVERIFIED">,
    usage: OpenAiChatCompletionsUsage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    },
  ) => {
    sendJson(res, 200, {
      id: runId,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "" },
          finish_reason: "stop",
        },
      ],
      usage,
      worker_blocked_code: code,
    });
  };

  if (!stream) {
    let nonStreamClosed = false;
    const socketAbortController = headerJobId ? new AbortController() : abortController;
    const stopWatchingDisconnect = watchClientDisconnect(req, res, socketAbortController, () => {
      nonStreamClosed = true;
    });
    try {
      let result = await withGeminxTurnContext(trustedTurn, () =>
        agentCommandFromIngress(commandInput, defaultRuntime, deps),
      );

      if (abortController.signal.aborted) {
        updateJobFlight(headerJobId, "failed", {
          runId,
          error: { message: neoReceiptTerminalBlock ?? "aborted" },
        });
        if (!nonStreamClosed && !res.writableEnded && neoReceiptTerminalBlock) {
          sendNeoReceiptTerminalBlock(neoReceiptTerminalBlock, resolveChatCompletionUsage(result));
        }
        return true;
      }

      let usage = resolveChatCompletionUsage(result);
      let meta = (result as { meta?: unknown } | null)?.meta;
      let { stopReason, pendingToolCalls } = resolveStopReasonAndPendingToolCalls(meta);

      // If no tool calls are pending and the model returned an empty/fallback
      // payload ("No response from OpenClaw."), perform one bounded in-gateway
      // retry before failing so empty 4-token turns do not falsely complete.
      if (
        (!pendingToolCalls || pendingToolCalls.length === 0) &&
        resolveAgentResponseText(result) === "No response from OpenClaw." &&
        !abortController.signal.aborted
      ) {
        const retryRunId = `chatcmpl_${randomUUID()}`;
        const retryInput = { ...commandInput, runId: retryRunId };
        result = await withGeminxTurnContext(trustedTurn, () =>
          agentCommandFromIngress(retryInput, defaultRuntime, deps),
        );
        usage = resolveChatCompletionUsage(result);
        meta = (result as { meta?: unknown } | null)?.meta;
        ({ stopReason, pendingToolCalls } = resolveStopReasonAndPendingToolCalls(meta));
      }

      // `tool_choice` is an HTTP client-tool contract. The provider may still
      // ignore the prompt, so enforce after the run using structured pending
      // client tool calls instead of accepting prose that only says it called.
      if (
        toolChoiceConstraint &&
        !isToolChoiceConstraintSatisfied({
          constraint: toolChoiceConstraint,
          pendingToolCalls,
        })
      ) {
        sendJson(res, 502, {
          error: {
            message: resolveUnsatisfiedToolChoiceMessage(toolChoiceConstraint),
            type: "api_error",
          },
        });
        return true;
      }

      if (stopReason === "tool_calls" && pendingToolCalls && pendingToolCalls.length > 0) {
        const commentary = resolveAgentResponseCommentary(result);
        sendJson(res, 200, {
          id: runId,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: commentary,
                tool_calls: pendingToolCalls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                })),
              },
              finish_reason: "tool_calls",
            },
          ],
          usage,
        });
        return true;
      }
      const content = resolveAgentResponseText(result);
      if (!content || content === "No response from OpenClaw.") {
        sendJson(res, 502, {
          error: {
            message: "No response from OpenClaw.",
            type: "api_error",
            code: "OPENCLAW_EMPTY_RESPONSE",
          },
        });
        return true;
      }

      const neoReceiptBundle = neoReceiptContext
        ? await buildGeminXNeoReceiptBundle({
            context: neoReceiptContext,
            runId,
            sessionKey,
            model,
            content,
            result,
            events: neoReceiptEvents,
          })
        : null;

      const responsePayload: Record<string, unknown> = {
        id: runId,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage,
        ...(neoReceiptBundle ?? {}),
        ...(neoReceiptContext && !neoReceiptBundle
          ? {
              worker_blocked_code: classifyGeminxNeoReceiptFailure(
                neoReceiptEvents,
                neoReceiptContext.requireImageArtifact,
              ),
            }
          : {}),
      };
      updateJobFlight(headerJobId, "completed", { runId, result: responsePayload });
      if (!nonStreamClosed && !res.writableEnded) {
        sendJson(res, 200, responsePayload);
      }
    } catch (err) {
      updateJobFlight(headerJobId, "failed", {
        runId,
        error: { message: resolveErrorMessage(err) },
      });
      if (nonStreamClosed || res.writableEnded) {
        return true;
      }
      if (abortController.signal.aborted) {
        if (neoReceiptTerminalBlock) {
          sendNeoReceiptTerminalBlock(neoReceiptTerminalBlock);
        }
        return true;
      }
      logWarn(`openai-compat: chat completion failed: ${String(err)}`);
      if (isClientToolNameConflictError(err)) {
        sendJson(res, 400, {
          error: { message: "invalid tool configuration", type: "invalid_request_error" },
        });
        return true;
      }
      const mapped = resolveOpenAiCompatError(err);
      if (mapped) {
        sendJson(res, mapped.status, { error: mapped.error });
        return true;
      }
      sendJson(res, 500, {
        error: { message: "internal error", type: "api_error" },
      });
    } finally {
      stopWatchingDisconnect();
      stopNeoReceiptCapture();
      stopProgressCapture();
    }
    return true;
  }

  res.setHeader("x-openclaw-boot-id", GATEWAY_BOOT_ID);
  setSseHeaders(res);

  let wroteRole = false;
  let wroteStopChunk = false;
  let sawAssistantDelta = false;
  let bufferedAssistantContent = "";
  let finalUsage: OpenAiChatCompletionsUsage | undefined;
  let finalizeRequested = false;
  let finalizeFinishReason: "stop" | "tool_calls" = "stop";
  let resultResolved = false;
  let closed = false;
  let stopWatchingDisconnect = () => {};
  const keepaliveTimer = setInterval(() => {
    if (!closed && !res.writableEnded) {
      try {
        res.write(": keepalive\n\n");
      } catch {
        // Ignore broken pipe; disconnect handler cleans up
      }
    }
  }, 10_000);
  if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();

  const maybeFinalize = () => {
    if (closed || !finalizeRequested) {
      return;
    }
    if (!resultResolved) {
      return;
    }
    if (streamIncludeUsage && !finalUsage) {
      return;
    }
    closed = true;
    stopWatchingDisconnect();
    unsubscribe();
    if (!wroteStopChunk) {
      writeAssistantFinishChunk(res, { runId, model, finishReason: finalizeFinishReason });
      wroteStopChunk = true;
    }
    if (streamIncludeUsage && finalUsage) {
      writeUsageChunk(res, { runId, model, usage: finalUsage });
    }
    writeDone(res);
    res.end();
  };

  const requestFinalize = (finishReason: "stop" | "tool_calls" = "stop") => {
    finalizeFinishReason = finishReason;
    finalizeRequested = true;
    maybeFinalize();
  };

  const unsubscribeStream = onAgentEvent((evt) => {
    if (evt.runId !== runId) {
      return;
    }
    if (closed) {
      return;
    }

    if (evt.stream === "assistant") {
      const content = resolveAssistantStreamDeltaText(evt) ?? "";
      if (!content) {
        return;
      }

      // Hold prose until the run proves the requested client-tool call exists.
      // If the provider ignores `tool_choice`, no partial text should leak
      // before the stream fails with an OpenAI-compatible error payload.
      if (toolChoiceConstraint) {
        bufferedAssistantContent += content;
        return;
      }

      if (!wroteRole) {
        wroteRole = true;
        writeAssistantRoleChunk(res, { runId, model });
      }

      sawAssistantDelta = true;
      writeAssistantContentChunk(res, {
        runId,
        model,
        content,
        finishReason: null,
      });
      return;
    }

    if (evt.stream === "lifecycle") {
      const phase = evt.data?.phase;
      if (phase === "end" || phase === "error") {
        requestFinalize();
      }
    }
  });

  const unsubscribe = () => {
    clearInterval(keepaliveTimer);
    unsubscribeStream();
    stopNeoReceiptCapture();
    stopProgressCapture();
  };

  const streamSocketAbortController = headerJobId ? new AbortController() : abortController;
  stopWatchingDisconnect = watchClientDisconnect(req, res, streamSocketAbortController, () => {
    closed = true;
    unsubscribe();
  });

  wroteRole = true;
  writeAssistantRoleChunk(res, { runId, model });

  void (async () => {
    try {
      const result = await withGeminxTurnContext(trustedTurn, () =>
        agentCommandFromIngress(commandInput, defaultRuntime, deps),
      );
      resultResolved = true;

      if (abortController.signal.aborted && neoReceiptTerminalBlock) {
        updateJobFlight(headerJobId, "completed", {
          runId,
          result: {
            id: runId,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: bufferedAssistantContent },
                finish_reason: "stop",
              },
            ],
            usage: resolveChatCompletionUsage(result),
            worker_blocked_code: neoReceiptTerminalBlock,
          },
        });
        return;
      }

      finalUsage = resolveChatCompletionUsage(result);
      const meta = (result as { meta?: unknown } | null)?.meta;
      const { stopReason, pendingToolCalls } = resolveStopReasonAndPendingToolCalls(meta);

      // Streaming enforces the same post-run client-tool contract as the
      // non-streaming path; buffered assistant prose is only flushed when the
      // matching structured call is present.
      if (
        toolChoiceConstraint &&
        !isToolChoiceConstraintSatisfied({
          constraint: toolChoiceConstraint,
          pendingToolCalls,
        })
      ) {
        updateJobFlight(headerJobId, "failed", {
          runId,
          error: {
            message: resolveUnsatisfiedToolChoiceMessage(toolChoiceConstraint),
            type: "api_error",
          },
        });
        if (!closed) {
          closed = true;
          stopWatchingDisconnect();
          unsubscribe();
          writeSse(res, {
            error: {
              message: resolveUnsatisfiedToolChoiceMessage(toolChoiceConstraint),
              type: "api_error",
            },
          });
          writeDone(res);
          res.end();
        }
        return;
      }

      if (stopReason === "tool_calls" && pendingToolCalls && pendingToolCalls.length > 0) {
        const commentary = bufferedAssistantContent || resolveAgentResponseCommentary(result);
        updateJobFlight(headerJobId, "completed", {
          runId,
          result: {
            id: runId,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: commentary,
                  tool_calls: pendingToolCalls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: call.arguments },
                  })),
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: finalUsage,
          },
        });
        if (closed) {
          return;
        }
        if (!wroteRole) {
          wroteRole = true;
          writeAssistantRoleChunk(res, { runId, model });
        }
        if (!sawAssistantDelta && commentary) {
          sawAssistantDelta = true;
          writeAssistantContentChunk(res, {
            runId,
            model,
            content: commentary,
            finishReason: null,
          });
        }
        writeAssistantToolCallsIncrementalChunks(res, {
          runId,
          model,
          toolCalls: pendingToolCalls,
        });
        requestFinalize("tool_calls");
        return;
      }

      const resolvedContent = resolveAgentResponseText(result);
      const streamNeoReceiptBundle = neoReceiptContext
        ? await buildGeminXNeoReceiptBundle({
            context: neoReceiptContext,
            runId,
            sessionKey,
            model,
            content: resolvedContent || bufferedAssistantContent,
            result,
            events: neoReceiptEvents,
          })
        : null;
      const streamBlockedCode =
        neoReceiptContext && !streamNeoReceiptBundle
          ? classifyGeminxNeoReceiptFailure(
              neoReceiptEvents,
              neoReceiptContext.requireImageArtifact,
            )
          : undefined;
      updateJobFlight(headerJobId, "completed", {
        runId,
        result: {
          id: runId,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: resolvedContent || bufferedAssistantContent },
              finish_reason: "stop",
            },
          ],
          usage: finalUsage,
          ...(streamNeoReceiptBundle ?? {}),
          ...(streamBlockedCode ? { worker_blocked_code: streamBlockedCode } : {}),
        },
      });
      if (closed) {
        return;
      }
      if (!sawAssistantDelta) {
        if (!wroteRole) {
          wroteRole = true;
          writeAssistantRoleChunk(res, { runId, model });
        }

        sawAssistantDelta = true;
        writeAssistantContentChunk(res, {
          runId,
          model,
          content: resolvedContent,
          finishReason: null,
        });
      }
      if (streamNeoReceiptBundle || streamBlockedCode) {
        writeSse(res, {
          id: runId,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: null }],
          ...(streamNeoReceiptBundle ?? {}),
          ...(streamBlockedCode ? { worker_blocked_code: streamBlockedCode } : {}),
        });
      }
      requestFinalize();
    } catch (err) {
      resultResolved = true;
      updateJobFlight(headerJobId, "failed", {
        runId,
        error: { message: resolveErrorMessage(err) },
      });
      if (closed || abortController.signal.aborted) {
        return;
      }
      logWarn(`openai-compat: streaming chat completion failed: ${String(err)}`);
      if (isClientToolNameConflictError(err)) {
        closed = true;
        stopWatchingDisconnect();
        unsubscribe();
        writeSse(res, {
          error: { message: "invalid tool configuration", type: "invalid_request_error" },
        });
        writeDone(res);
        res.end();
        return;
      }
      const mapped = resolveOpenAiCompatError(err);
      if (mapped) {
        closed = true;
        stopWatchingDisconnect();
        unsubscribe();
        writeSse(res, { error: mapped.error });
        writeDone(res);
        res.end();
        return;
      }
      const content = "Error: internal error";
      writeAssistantContentChunk(res, {
        runId,
        model,
        content,
        finishReason: "stop",
      });
      wroteStopChunk = true;
      finalUsage = {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      };
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "error" },
      });
      requestFinalize();
    } finally {
      if (!closed) {
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: { phase: "end" },
        });
      }
    }
  })();

  return true;
}
