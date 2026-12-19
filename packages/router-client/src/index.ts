import { randomUUID } from "node:crypto";
import {
  ProviderAttemptError,
  classifyProviderFailure,
  providerAttemptStatusClass,
  type JsonValue,
  type ModelApiType,
  type ReasoningLevel,
  type ProviderAttemptDecision,
  type ProviderAttemptErrorDetails,
  type ProviderAttemptReport,
  type ProviderAttemptRetryLayer,
  type ProviderAttemptTransport,
  type ProviderAuthType,
  type RemoteModel,
  type RouterAccount,
  type RouterAttribution,
} from "@berry/shared";

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Opaque provider continuation metadata that must round-trip with the tool call. */
  extraContent?: JsonValue;
}

export interface ChatMessage {
  role: ChatRole;
  content: ChatMessageContent;
  /** Provider reasoning that must be replayed with an assistant tool call. */
  reasoningContent?: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: ChatToolCall[];
}

export type ChatMessageContent = string | null | ChatContentPart[];

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: JsonValue;
  };
}

export type ChatToolChoice = "auto" | "none" | "required" | { type: "function"; function: { name: string } };

export interface ChatCompletionUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  /** False means the provider omitted its cache counter, rather than reporting a miss. */
  cacheReadReported?: boolean;
  cacheWriteTokens?: number;
  cacheCreationTokens1h?: number;
  cacheCreationTokens5m?: number;
}

export interface ChatCompletionResult {
  id: string;
  model: string;
  /** Sanitized provider/router request identifier from response headers. */
  requestId?: string;
  content: string;
  reasoning?: string;
  toolCalls?: ChatToolCall[];
  finishReason: string | null;
  usage?: ChatCompletionUsage;
  attribution?: RouterAttribution;
  raw: JsonValue;
}

export interface ChatToolCallDelta {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
  /** Opaque provider continuation metadata that must round-trip with the tool call. */
  extraContent?: JsonValue;
}

export interface ChatCompletionChunk {
  id: string;
  model: string;
  /** Sanitized provider/router request identifier from response headers. */
  requestId?: string;
  delta: string;
  reasoningDelta?: string;
  toolCalls?: ChatToolCallDelta[];
  finishReason: string | null;
  usage?: ChatCompletionUsage;
  attribution?: RouterAttribution;
  raw: JsonValue;
}

export const BERRY_ROUTER_METADATA_KEY = "_berryRouter";

export interface BerryRouterStreamMetadata {
  attribution?: RouterAttribution;
  usage?: ChatCompletionUsage;
  /** Sanitized provider/router request identifier from response headers. */
  requestId?: string;
}

export interface ResponsesCompactionResult {
  id?: string;
  object?: string;
  output: Array<Record<string, unknown>>;
  usage?: Record<string, unknown>;
  raw: JsonValue;
}

/**
 * The slice of a ModelProvider the transport clients need. `apiType`,
 * `endpointPath`, `modelsPath`, `authType`, and `headers` are optional so
 * legacy call sites (and tests) that pass the old four-field shape keep
 * working with bearer-auth Chat Completions defaults.
 */
export interface ProviderTransportInfo {
  /** Configured provider ID; provider attempts fall back to `kind` without it. */
  id?: string;
  baseUrl: string;
  defaultModel: string;
  /** Provider kind; kept as a plain string at the transport layer. */
  kind: string;
  name: string;
  apiType?: ModelApiType;
  endpointPath?: string | null;
  modelsPath?: string | null;
  authType?: ProviderAuthType;
  headers?: Record<string, string>;
}

export interface RouterClientOptions {
  provider: ProviderTransportInfo;
  /** Absent/empty for keyless providers (authType "none"). */
  apiKey?: string | undefined;
  appName?: string;
  referer?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Conventional client-supplied request ID header. OpenAI logs it for support
 * correlation; other providers ignore unknown headers. It is a header only,
 * never prompt content, so it cannot change a cached prompt prefix.
 */
export const PROVIDER_ATTEMPT_ID_HEADER = "X-Client-Request-Id";

export interface ChatCompletionsClientOptions extends RouterClientOptions {
  /**
   * Sends each physical request's attempt ID in this header so router and
   * provider logs can be joined to provider.attempt events (H-033). Unset
   * sends no header.
   */
  attemptIdHeader?: string;
}

export interface BerryRouterAccountClientOptions extends RouterClientOptions {
  accountPath?: string;
  tokenUrl?: string;
}

export interface BerryRouterOAuthExchange {
  clientId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

export interface ChatCompletionOptions {
  model?: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  toolChoice?: ChatToolChoice;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  metadata?: Record<string, string>;
  /** OpenAI-compatible prompt cache routing key; supplied only by a declared-capable adapter. */
  promptCacheKey?: string;
  /** Requested cache retention; "short" uses the provider default, "long" maps to 24h. */
  promptCacheRetention?: "short" | "long";
  /** Low-cardinality callback for one physical transport attempt. */
  onProviderAttempt?: (report: ProviderAttemptReport) => void;
  /** Fallback wrappers annotate the already-reported physical attempt. */
  onProviderAttemptDecision?: (physicalAttempt: number, decision: ProviderAttemptDecision) => void;
  providerAttemptOrdinal?: number;
  /** The retry or fallback layer issuing this request; defaults to `initial`. */
  providerAttemptLayer?: ProviderAttemptRetryLayer;
}

export interface ImageGenerationOptions {
  prompt: string;
  model?: string;
  size?: string;
  quality?: string;
  responseFormat?: "url" | "b64_json";
  outputFormat?: "png" | "jpeg" | "webp";
  background?: "auto" | "opaque" | "transparent";
  referenceImageUrls?: string[];
  n?: number;
  stream?: boolean;
  partialImages?: number;
  onPartial?: (partial: { index: number; b64_json: string }) => void;
  signal?: AbortSignal;
}

export interface ImageGenerationData {
  url?: string;
  b64_json?: string;
  revised_prompt?: string;
}

export interface ImageGenerationResult {
  model?: string;
  created?: number;
  data: ImageGenerationData[];
}

export interface RouterClientErrorDetails extends ProviderAttemptErrorDetails {
  /** Sanitized provider/router error code, suitable for retry classification and metrics. */
  code?: string;
  /** Sanitized provider/router request identifier, suitable for support correlation. */
  requestId?: string;
}

export class RouterClientError extends ProviderAttemptError {
  constructor(
    message: string,
    status?: number,
    readonly body?: string,
    details: RouterClientErrorDetails = {},
  ) {
    super(redactSecrets(message), {
      ...(status === undefined ? {} : { status }),
      ...(details.code ? { code: safeDiagnosticValue(details.code, 128) } : {}),
      ...(details.requestId ? { requestId: safeDiagnosticValue(details.requestId, 240) } : {}),
    });
    this.name = "RouterClientError";
  }
}

export type { RemoteModel };

const ANTHROPIC_VERSION = "2023-06-01";

/**
 * Builds the auth + content headers for a provider request. `authType`
 * decides the header shape; a missing key with a non-"none" auth type sends
 * no auth header at all (the provider will reject with a 401 the caller can
 * surface). Provider-level custom headers are applied first so the standard
 * headers cannot be silently overridden.
 */
export function buildHeaders(
  provider: ProviderTransportInfo,
  apiKey: string | undefined,
  extras: { appName?: string; referer?: string; metadata?: Record<string, string> } = {},
): Headers {
  const headers = new Headers({ ...(provider.headers ?? {}), ...(extras.metadata ?? {}) });
  headers.set("Content-Type", "application/json");
  if (extras.appName) headers.set("X-Title", extras.appName);
  if (extras.referer) headers.set("HTTP-Referer", extras.referer);
  const authType = provider.authType ?? "bearer";
  const key = apiKey?.trim();
  if (authType === "x-api-key") {
    if (key) headers.set("x-api-key", key);
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", ANTHROPIC_VERSION);
  } else if ((authType === "bearer" || authType === "optional-bearer") && key) {
    headers.set("Authorization", `Bearer ${key}`);
  }
  return headers;
}

function requestUrl(provider: ProviderTransportInfo, path: string): URL {
  return new URL(path.replace(/^\//, ""), ensureSlash(provider.baseUrl));
}

async function routerClientErrorFromResponse(message: string, response: Response): Promise<RouterClientError> {
  const body = await response.text();
  return new RouterClientError(message, response.status, body, providerErrorDetails(response, body));
}

function providerErrorDetails(response: Response, value?: unknown): RouterClientErrorDetails {
  let payload = value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      payload = JSON.parse(value) as unknown;
    } catch {
      payload = undefined;
    }
  }
  const record = isRecord(payload) ? payload : undefined;
  const providerError = isRecord(record?.error) ? record.error : undefined;
  const code = diagnosticField(providerError, "code")
    ?? diagnosticField(providerError, "type")
    ?? diagnosticField(record, "code");
  const requestId = diagnosticField(record, "request_id")
    ?? diagnosticField(record, "requestId")
    ?? diagnosticField(providerError, "request_id")
    ?? requestIdHeader(response.headers);
  return {
    ...(code ? { code } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

function requestIdHeader(headers: Headers): string | undefined {
  for (const name of ["x-request-id", "x-berry-request-id", "x-router-request-id", "request-id"]) {
    const value = headers.get(name)?.trim();
    const requestId = value ? safeDiagnosticValue(value, 240) : undefined;
    if (requestId) return requestId;
  }
  return undefined;
}

function diagnosticField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === "string" || typeof field === "number" ? String(field) : undefined;
}

/**
 * Fetches and normalizes a provider's model list. Works for OpenAI-style
 * `GET /models` (`data[]` of `{id, owned_by}`) and Anthropic's
 * `GET /models` (`data[]` of `{id, display_name}`). No auth header is sent
 * for keyless providers.
 */
export async function listProviderModels(options: RouterClientOptions): Promise<RemoteModel[]> {
  const provider = options.provider;
  const modelsPath = provider.modelsPath ?? "/models";
  const url = requestUrl(provider, modelsPath);
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: buildHeaders(provider, options.apiKey, { ...(options.appName ? { appName: options.appName } : {}) }),
  });
  if (!response.ok) {
    throw await routerClientErrorFromResponse(`Provider returned ${response.status} when listing models`, response);
  }
  const payload = (await response.json()) as { data?: ProviderModelEntry[] } | ProviderModelEntry[] | null;
  const entries = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  const models: RemoteModel[] = entries
    .map((entry) => {
      const model: RemoteModel = { id: "", raw: entry as unknown as JsonValue };
      if (typeof entry?.id === "string" && entry.id.length > 0) {
        model.id = entry.id;
        model.name = typeof entry.display_name === "string" ? entry.display_name : entry.id;
      }
      if (typeof entry?.owned_by === "string") model.ownedBy = entry.owned_by;
      const contextWindow = positiveNumber(entry?.max_input_tokens) ?? positiveNumber(entry?.context_length) ?? positiveNumber(entry?.context_window);
      const maxOutputTokens = positiveNumber(entry?.max_output_tokens) ?? positiveNumber(entry?.max_completion_tokens) ?? positiveNumber(entry?.max_tokens);
      if (contextWindow) model.contextWindow = contextWindow;
      if (maxOutputTokens) model.maxOutputTokens = maxOutputTokens;
      const capabilities = normalizeProviderModelCapabilities(entry, contextWindow, maxOutputTokens);
      if (capabilities) model.capabilities = capabilities;
      return model;
    })
    .filter((model) => model.id.length > 0);
  models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

/** Contract-only Berry Router account/OAuth client. The Router service itself remains out of this repository. */
export class BerryRouterAccountClient {
  readonly #provider: ProviderTransportInfo;
  readonly #apiKey: string | undefined;
  readonly #accountPath: string;
  readonly #tokenUrl: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: BerryRouterAccountClientOptions) {
    this.#provider = options.provider;
    this.#apiKey = options.apiKey;
    this.#accountPath = options.accountPath ?? "/account";
    this.#tokenUrl = options.tokenUrl;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async account(signal?: AbortSignal): Promise<RouterAccount> {
    const response = await this.#fetch(requestUrl(this.#provider, this.#accountPath), {
      method: "GET",
      headers: buildHeaders(this.#provider, this.#apiKey),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw await routerClientErrorFromResponse(`Berry Router account request failed with ${response.status}`, response);
    }
    return normalizeRouterAccount(await response.json());
  }

  async exchangeOAuthCode(input: BerryRouterOAuthExchange, signal?: AbortSignal): Promise<{ accessToken: string; tokenType: string; expiresAt: string | null }> {
    if (!this.#tokenUrl) throw new RouterClientError("Berry Router OAuth token endpoint is not configured");
    const response = await this.#fetch(this.#tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: input.clientId,
        code: input.code,
        code_verifier: input.codeVerifier,
        redirect_uri: input.redirectUri,
      }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw await routerClientErrorFromResponse(`Berry Router OAuth exchange failed with ${response.status}`, response);
    }
    const payload = await response.json() as Record<string, unknown>;
    const accessToken = stringField(payload, "access_token");
    if (!accessToken) {
      throw new RouterClientError(
        "Berry Router OAuth response did not include access_token",
        response.status,
        JSON.stringify(payload),
        providerErrorDetails(response, payload),
      );
    }
    const expiresIn = numberField(payload, "expires_in");
    return {
      accessToken,
      tokenType: stringField(payload, "token_type") ?? "Bearer",
      expiresAt: expiresIn === undefined ? null : new Date(Date.now() + expiresIn * 1000).toISOString(),
    };
  }
}

/** OpenAI-compatible Image API transport used by Berry Router and desktop. */
export class OpenAIImageGenerationClient {
  readonly #provider: ProviderTransportInfo;
  readonly #apiKey: string | undefined;
  readonly #appName: string;
  readonly #fetch: typeof fetch;

  constructor(options: RouterClientOptions) {
    this.#provider = options.provider;
    this.#apiKey = options.apiKey;
    this.#appName = options.appName ?? "Berry Desktop";
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async generate(options: ImageGenerationOptions): Promise<ImageGenerationResult> {
    const isEdit = Boolean(options.referenceImageUrls?.length);
    const url = requestUrl(this.#provider, isEdit ? "/images/edits" : "/images/generations");
    const model = options.model ?? this.#provider.defaultModel;
    const body = {
      model,
      prompt: options.prompt,
      ...(isEdit ? {
        images: options.referenceImageUrls!.map((imageUrl) => ({ image_url: imageUrl })),
        ...(!model.startsWith("gpt-image-2") ? { input_fidelity: "high" } : {}),
      } : {}),
      n: options.n ?? 1,
      size: options.size ?? "1024x1024",
      ...(!model.startsWith("gpt-image-") ? { response_format: options.responseFormat ?? "b64_json" } : {}),
      ...(options.outputFormat ? { output_format: options.outputFormat } : {}),
      ...(options.background ? { background: options.background } : {}),
      ...(options.quality ? { quality: options.quality } : {}),
      ...(options.stream ? { stream: true, partial_images: Math.max(0, Math.min(3, options.partialImages ?? 3)) } : {}),
    };
    const response = await this.#fetch(url, {
      method: "POST",
      headers: buildHeaders(this.#provider, this.#apiKey, { appName: this.#appName }),
      body: JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      if (options.stream && [400, 404, 415, 422].includes(response.status)) {
        const { stream: _stream, partialImages: _partialImages, onPartial: _onPartial, ...fallback } = options;
        return this.generate(fallback);
      }
      throw await routerClientErrorFromResponse(`Image provider request failed with ${response.status}`, response);
    }
    if (options.stream && response.headers.get("content-type")?.includes("text/event-stream")) {
      let finalImage: string | undefined;
      for await (const data of parseSse(response)) {
        if (data === "[DONE]") break;
        let event: unknown;
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        if (!isRecord(event) || typeof event.type !== "string" || typeof event.b64_json !== "string") continue;
        if (event.type === "image_generation.partial_image" || event.type === "image_edit.partial_image") {
          const index = typeof event.partial_image_index === "number" ? event.partial_image_index : 0;
          options.onPartial?.({ index, b64_json: event.b64_json });
        } else if (event.type === "image_generation.completed" || event.type === "image_edit.completed") {
          finalImage = event.b64_json;
        }
      }
      if (!finalImage) {
        throw new RouterClientError(
          "Image provider stream ended without a completed image",
          response.status,
          undefined,
          providerErrorDetails(response),
        );
      }
      return { model, data: [{ b64_json: finalImage }] };
    }
    const payload = await response.json() as unknown;
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new RouterClientError(
        "Image provider returned an invalid response",
        response.status,
        JSON.stringify(payload),
        providerErrorDetails(response, payload),
      );
    }
    const data = payload.data.filter((entry): entry is ImageGenerationData => {
      if (!isRecord(entry)) return false;
      return typeof entry.url === "string" || typeof entry.b64_json === "string";
    });
    if (data.length === 0) {
      throw new RouterClientError(
        "Image provider returned no image data",
        response.status,
        JSON.stringify(payload),
        providerErrorDetails(response, payload),
      );
    }
    return {
      ...(typeof payload.model === "string" ? { model: payload.model } : {}),
      ...(typeof payload.created === "number" ? { created: payload.created } : {}),
      data,
    };
  }
}

/**
 * OpenAI-compatible Chat Completions transport (OpenAI, OpenRouter, Fireworks,
 * llama.cpp/Ollama/LM Studio local servers, Berry Router).
 */
const THINK_OPEN_TAG = "<think>";
const THINK_CLOSE_TAG = "</think>";

function usesThinkTaggedReasoning(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized === "minimax-m3" || normalized.endsWith("/minimax-m3");
}

function markerPrefixSuffixLength(value: string, marker: string): number {
  const maxLength = Math.min(value.length, marker.length - 1);
  for (let length = maxLength; length > 0; length -= 1) {
    if (value.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

class ThinkTaggedContentParser {
  #channel: "text" | "reasoning" = "text";
  #pending = "";

  push(content: string, final = false): { text: string; reasoning: string } {
    this.#pending += content;
    let text = "";
    let reasoning = "";

    const append = (value: string) => {
      if (this.#channel === "reasoning") reasoning += value;
      else text += value;
    };

    while (this.#pending.length > 0) {
      const marker = this.#channel === "text" ? THINK_OPEN_TAG : THINK_CLOSE_TAG;
      const markerIndex = this.#pending.indexOf(marker);
      if (markerIndex >= 0) {
        append(this.#pending.slice(0, markerIndex));
        this.#pending = this.#pending.slice(markerIndex + marker.length);
        this.#channel = this.#channel === "text" ? "reasoning" : "text";
        continue;
      }

      if (final) {
        append(this.#pending);
        this.#pending = "";
        break;
      }

      const retainedLength = markerPrefixSuffixLength(this.#pending, marker);
      const readyLength = this.#pending.length - retainedLength;
      append(this.#pending.slice(0, readyLength));
      this.#pending = this.#pending.slice(readyLength);
      break;
    }

    return { text, reasoning };
  }

  finish(): { text: string; reasoning: string } {
    return this.push("", true);
  }
}

export class OpenAIChatCompletionsClient {
  readonly #provider: ProviderTransportInfo;
  readonly #apiKey: string | undefined;
  readonly #appName: string;
  readonly #referer: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #attemptIdHeader: string | undefined;

  constructor(options: ChatCompletionsClientOptions) {
    this.#provider = options.provider;
    this.#apiKey = options.apiKey;
    this.#appName = options.appName ?? "Berry Desktop";
    this.#referer = options.referer;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#attemptIdHeader = options.attemptIdHeader?.trim() || undefined;
  }

  async complete(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const attempt = this.#beginAttempt(options, "buffer");
    try {
      const response = await this.#post({ ...options, stream: false }, attempt.labels.attemptId);
      const payload = (await response.json()) as OpenAICompletionResponse;
      const choice = payload.choices[0];
      if (!choice) {
        throw new RouterClientError(
          "Provider returned no choices",
          response.status,
          JSON.stringify(payload),
          providerErrorDetails(response, payload),
        );
      }
      const model = payload.model ?? options.model ?? this.#provider.defaultModel;
      const rawContent = choice.message?.content ?? "";
      const taggedContent = usesThinkTaggedReasoning(model)
        ? new ThinkTaggedContentParser().push(rawContent, true)
        : { text: rawContent, reasoning: "" };
      const nativeToolCalls = normalizeToolCalls(choice.message?.tool_calls);
      const kimiToolCalls = nativeToolCalls ? undefined : parseKimiToolCalls(taggedContent.text);
      const requestId = requestIdHeader(response.headers);
      const result: ChatCompletionResult = {
        id: payload.id,
        model,
        ...(requestId ? { requestId } : {}),
        content: kimiToolCalls?.content ?? taggedContent.text,
        finishReason: kimiToolCalls ? "tool_calls" : choice.finish_reason ?? null,
        raw: payload as unknown as JsonValue,
      };
      const nativeReasoning = choice.message?.reasoning ?? choice.message?.reasoning_content;
      const reasoning = `${typeof nativeReasoning === "string" ? nativeReasoning : ""}${taggedContent.reasoning}`;
      if (reasoning.length > 0) result.reasoning = reasoning;
      const toolCalls = nativeToolCalls ?? kimiToolCalls?.toolCalls;
      if (toolCalls) result.toolCalls = toolCalls;
      const usage = normalizeUsage(payload.usage);
      const headerUsage = normalizeUsageHeaders(response.headers);
      const finalUsage = usage ?? headerUsage;
      if (finalUsage) result.usage = finalUsage;
      const attribution = routerAttribution(this.#provider, options.model ?? this.#provider.defaultModel, response.headers, payload as unknown as Record<string, unknown>);
      if (attribution) result.attribution = attribution;
      reportProviderAttempt(options, {
        ...attempt.labels,
        physicalAttempt: attempt.ordinal,
        model,
        status: response.status,
        statusClass: providerAttemptStatusClass(response.status),
        category: "success",
        retryDecision: "none",
        latencyMs: Math.max(0, Date.now() - attempt.startedAt),
        ...(finalUsage ? {
          inputTokens: finalUsage.inputTokens,
          outputTokens: finalUsage.outputTokens,
          cacheReadTokens: finalUsage.cacheReadTokens ?? 0,
          cacheWriteTokens: finalUsage.cacheWriteTokens ?? 0,
        } : {}),
        finishReason: result.finishReason,
      });
      return result;
    } catch (error) {
      reportProviderFailure(options, error, attempt);
      throw error;
    }
  }

  async *stream(options: ChatCompletionOptions): AsyncGenerator<ChatCompletionChunk> {
    const attempt = this.#beginAttempt(options, "stream");
    const requestedModel = options.model ?? this.#provider.defaultModel;
    let response: Response | undefined;
    let requestId: string | undefined;
    let headerUsage: ChatCompletionUsage | undefined;
    let lastUsage: ChatCompletionUsage | undefined;
    let lastFinishReason: string | null = null;
    let lastModel = requestedModel;
    let lastChunk: ChatCompletionChunk | undefined;
    let reported = false;
    try {
      response = await this.#post({ ...options, stream: true }, attempt.labels.attemptId);
      requestId = requestIdHeader(response.headers);
      headerUsage = normalizeUsageHeaders(response.headers);
      const taggedContentParser = usesThinkTaggedReasoning(requestedModel) ? new ThinkTaggedContentParser() : undefined;
      for await (const event of parseSse(response)) {
        if (event === "[DONE]") break;
        const rawPayload = JSON.parse(event) as unknown;
        throwForOpenAIStreamError(rawPayload, response, this.#provider.name);
        if (!isRecord(rawPayload)) {
          throw new RouterClientError(
            "Provider returned a non-object streaming event",
            undefined,
            event,
            { code: "invalid_stream_event", ...providerErrorDetails(response) },
          );
        }
        const payload = rawPayload as unknown as OpenAIStreamResponse;
        if (!Array.isArray(payload.choices)) {
          throw new RouterClientError(
            "Provider returned a streaming event without choices",
            undefined,
            event,
            { code: "invalid_stream_event", ...providerErrorDetails(response) },
          );
        }
        const choice = payload.choices[0];
        if (!choice && !payload.usage) continue;
        const rawContent = choice?.delta?.content ?? "";
        const taggedContent = taggedContentParser?.push(rawContent, Boolean(choice?.finish_reason)) ?? {
          text: rawContent,
          reasoning: "",
        };
        const chunk: ChatCompletionChunk = {
          id: payload.id,
          model: payload.model ?? options.model ?? this.#provider.defaultModel,
          ...(requestId ? { requestId } : {}),
          delta: taggedContent.text,
          finishReason: choice?.finish_reason ?? null,
          raw: payload as unknown as JsonValue,
        };
        lastModel = chunk.model;
        if (chunk.finishReason) lastFinishReason = chunk.finishReason;
        const nativeReasoningDelta = choice?.delta?.reasoning ?? choice?.delta?.reasoning_content;
        const reasoningDelta = `${typeof nativeReasoningDelta === "string" ? nativeReasoningDelta : ""}${taggedContent.reasoning}`;
        if (reasoningDelta.length > 0) {
          chunk.reasoningDelta = reasoningDelta;
        }
        const toolCalls = normalizeToolCallDeltas(choice?.delta?.tool_calls);
        if (toolCalls) chunk.toolCalls = toolCalls;
        const usage = normalizeUsage(payload.usage);
        const observedUsage = usage ?? (choice?.finish_reason ? headerUsage : undefined);
        // Some providers send totals in a later chunk without repeating cache
        // details. Preserve the measured counter; an explicit zero still wins.
        const finalUsage = observedUsage?.cacheReadReported === false && lastUsage?.cacheReadReported
          ? { ...observedUsage, cacheReadTokens: lastUsage.cacheReadTokens ?? 0, cacheReadReported: true }
          : observedUsage;
        if (finalUsage) {
          chunk.usage = finalUsage;
          lastUsage = finalUsage;
        }
        const attribution = routerAttribution(this.#provider, requestedModel, response.headers, rawPayload);
        if (attribution) chunk.attribution = attribution;
        lastChunk = chunk;
        yield chunk;
      }
      // The provider stream has ended; the trailing chunk below is local
      // parser state, so the request is complete even if nobody reads it.
      reported = true;
      reportProviderAttempt(options, {
        ...attempt.labels,
        physicalAttempt: attempt.ordinal,
        model: lastModel,
        status: response.status,
        statusClass: providerAttemptStatusClass(response.status),
        category: "success",
        retryDecision: "none",
        latencyMs: Math.max(0, Date.now() - attempt.startedAt),
        ...(lastUsage ? {
          inputTokens: lastUsage.inputTokens,
          outputTokens: lastUsage.outputTokens,
          cacheReadTokens: lastUsage.cacheReadTokens ?? 0,
          cacheWriteTokens: lastUsage.cacheWriteTokens ?? 0,
        } : {}),
        finishReason: lastFinishReason,
      });
      const trailingContent = taggedContentParser?.finish();
      if (lastChunk && trailingContent && (trailingContent.text.length > 0 || trailingContent.reasoning.length > 0)) {
        yield {
          id: lastChunk.id,
          model: lastChunk.model,
          ...(lastChunk.requestId ? { requestId: lastChunk.requestId } : {}),
          delta: trailingContent.text,
          ...(trailingContent.reasoning.length > 0 ? { reasoningDelta: trailingContent.reasoning } : {}),
          finishReason: null,
          raw: lastChunk.raw,
        };
      }
    } catch (error) {
      reported = true;
      const finalError = error instanceof RouterClientError || options.signal?.aborted
        ? error
        : new RouterClientError(
            `${this.#provider.name} stream failed before completion${requestId ? ` (request ${requestId})` : ""}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
            undefined,
            redactSecrets(error instanceof Error ? error.message : String(error)),
            {
              code: error instanceof Error && "code" in error && typeof error.code === "string"
                ? error.code
                : "stream_interrupted",
              ...(requestId ? { requestId } : {}),
            },
          );
      reportProviderFailure(options, finalError, attempt, response?.status);
      throw finalError;
    } finally {
      if (!reported) {
        // The consumer stopped reading before the provider stream ended, so
        // the request was abandoned rather than failed. Report it once so
        // its attempt ID is not lost (H-033).
        reportProviderAttempt(options, {
          ...attempt.labels,
          physicalAttempt: attempt.ordinal,
          model: lastModel,
          ...(response ? { status: response.status } : {}),
          statusClass: providerAttemptStatusClass(response?.status),
          category: "aborted",
          retryDecision: "cancelled",
          latencyMs: Math.max(0, Date.now() - attempt.startedAt),
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          finishReason: null,
        });
      }
    }
  }

  #beginAttempt(options: ChatCompletionOptions, transport: ProviderAttemptTransport): PhysicalAttempt {
    return {
      ordinal: Math.max(1, Math.floor(options.providerAttemptOrdinal ?? 1)),
      startedAt: Date.now(),
      labels: {
        attemptId: randomUUID(),
        retryLayer: options.providerAttemptLayer ?? "initial",
        transport,
        provider: boundedLabel(this.#provider.id, 128) ?? boundedLabel(this.#provider.kind, 128) ?? "unknown",
        // Berry's route label (as in prompt-cache planning): the configured
        // path without its query, or the API type for the default path.
        route: boundedLabel(this.#provider.endpointPath?.split("?")[0], 256) ?? "openai-chat-completions",
      },
    };
  }

  /** Fetches the provider's model list (`GET {baseUrl}{modelsPath ?? "/models"}`). */
  async listModels(): Promise<RemoteModel[]> {
    return listProviderModels({
      provider: this.#provider,
      apiKey: this.#apiKey,
      appName: this.#appName,
      fetchImpl: this.#fetch,
    });
  }

  async #post(options: ChatCompletionOptions & { stream: boolean }, attemptId: string): Promise<Response> {
    const url = requestUrl(this.#provider, this.#provider.endpointPath ?? "/chat/completions");
    const model = options.model ?? this.#provider.defaultModel;
    const usesKimiThinking = usesKimiThinkingShape(model);
    const body: Record<string, unknown> = {
      model,
      messages: options.messages.map(serializeMessage),
      ...(!usesKimiThinking && !rejectsTemperature(model) && options.temperature !== undefined
        ? { temperature: options.temperature }
        : {}),
      max_tokens: options.maxTokens,
      stream: options.stream,
      ...(options.stream && (this.#provider.kind === "openai" || this.#provider.kind === "berry-router")
        ? { stream_options: { include_usage: true } } : {}),
    };
    if (options.reasoningEffort) {
      if (usesKimiThinking) body.thinking = { type: "enabled" };
      else if (usesOpenRouterReasoningShape(this.#provider)) body.reasoning = { effort: options.reasoningEffort };
      else {
        const inferenceNet = this.#provider.id === "inference-net" || /^https:\/\/api\.inference\.net(?:\/|$)/i.test(this.#provider.baseUrl);
        body.reasoning_effort = inferenceNet && /^(?:inference-net\/)?(?:deepseek-v4\.1-flash(?:-|$)|glm-5\.3-flash$)/i.test(model)
          ? options.reasoningEffort === "minimal" ? "low" : options.reasoningEffort === "medium" ? "high"
            : options.reasoningEffort === "xhigh" ? "max" : options.reasoningEffort
          : options.reasoningEffort;
      }
    }
    if (options.promptCacheKey) body.prompt_cache_key = options.promptCacheKey;
    if (options.promptCacheRetention === "long") body.prompt_cache_retention = "24h";
    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools;
      if (options.toolChoice) body.tool_choice = options.toolChoice;
    }
    const headers = buildHeaders(this.#provider, this.#apiKey, {
      appName: this.#appName,
      ...(this.#referer ? { referer: this.#referer } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
    });
    if (this.#attemptIdHeader) headers.set(this.#attemptIdHeader, attemptId);
    const init: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    };
    if (options.signal) init.signal = options.signal;
    const response = await this.#fetch(url, init);
    if (!response.ok) {
      throw await routerClientErrorFromResponse(`Provider request failed with ${response.status}`, response);
    }
    return response;
  }
}

/** One physical HTTP request: its ordinal, start time, and per-request labels. */
interface PhysicalAttempt {
  ordinal: number;
  startedAt: number;
  labels: Required<Pick<ProviderAttemptReport, "attemptId" | "retryLayer" | "transport" | "provider" | "route">>;
}

function reportProviderAttempt(options: ChatCompletionOptions, report: ProviderAttemptReport): void {
  try {
    options.onProviderAttempt?.(report);
  } catch {
    // Observability callbacks are deliberately isolated from the provider
    // result. A telemetry consumer must never change request semantics.
  }
}

function reportProviderFailure(
  options: ChatCompletionOptions,
  error: unknown,
  attempt: PhysicalAttempt,
  responseStatus?: number,
): void {
  const classification = classifyProviderFailure(error);
  const status = classification.status ?? responseStatus;
  const category = options.signal?.aborted ? "aborted" : classification.category;
  reportProviderAttempt(options, {
    ...attempt.labels,
    physicalAttempt: attempt.ordinal,
    model: options.model ?? "unknown",
    ...(status === undefined ? {} : { status }),
    statusClass: providerAttemptStatusClass(status, error),
    category,
    retryDecision: category === "aborted"
      ? "cancelled"
      : classification.retryable ? "retry" : "terminal",
    latencyMs: Math.max(0, Date.now() - attempt.startedAt),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    finishReason: null,
  });
}

function boundedLabel(value: string | undefined, maximum: number): string | undefined {
  const normalized = value?.trim().slice(0, maximum);
  return normalized || undefined;
}

/** Native Ollama `/api/chat` transport used when its OpenAI-compatible stream is unavailable or malformed. */
export class OllamaNativeChatClient {
  readonly #provider: ProviderTransportInfo;
  readonly #apiKey: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: RouterClientOptions) {
    this.#provider = options.provider;
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async *stream(options: ChatCompletionOptions): AsyncGenerator<ChatCompletionChunk> {
    const nativeBase = new URL(this.#provider.baseUrl);
    nativeBase.pathname = nativeBase.pathname.replace(/\/?v1\/?$/, "/");
    const url = new URL("api/chat", nativeBase);
    const body: Record<string, unknown> = {
      model: options.model ?? this.#provider.defaultModel,
      messages: options.messages.map(serializeOllamaMessage),
      stream: true,
    };
    if (options.tools?.length) body.tools = options.tools;
    if (options.temperature !== undefined || options.maxTokens !== undefined) {
      body.options = {
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.maxTokens !== undefined ? { num_predict: options.maxTokens } : {}),
      };
    }
    if (options.reasoningEffort) body.think = options.reasoningEffort === "minimal" ? "low" : options.reasoningEffort;
    const response = await this.#fetch(url, {
      method: "POST",
      headers: buildHeaders(this.#provider, this.#apiKey),
      body: JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      throw await routerClientErrorFromResponse(`Ollama native chat failed with ${response.status}`, response);
    }
    const requestId = requestIdHeader(response.headers);
    let sequence = 0;
    for await (const value of parseNdjson(response)) {
      const payload = value as OllamaChatChunk;
      if (payload.error) throw new RouterClientError(`Ollama native chat failed: ${payload.error}`);
      const toolCalls = payload.message?.tool_calls?.map((call, index) => ({
        index,
        id: call.id ?? `ollama_call_${index}`,
        function: {
          name: call.function?.name ?? "",
          arguments:
            typeof call.function?.arguments === "string"
              ? call.function.arguments
              : JSON.stringify(call.function?.arguments ?? {}),
        },
      }));
      const promptTokens = typeof payload.prompt_eval_count === "number" ? payload.prompt_eval_count : 0;
      const outputTokens = typeof payload.eval_count === "number" ? payload.eval_count : 0;
      yield {
        id: `ollama_${sequence++}`,
        model: payload.model ?? options.model ?? this.#provider.defaultModel,
        ...(requestId ? { requestId } : {}),
        delta: payload.message?.content ?? "",
        ...(payload.message?.thinking ? { reasoningDelta: payload.message.thinking } : {}),
        ...(toolCalls?.length ? { toolCalls } : {}),
        finishReason: payload.done ? (toolCalls?.length ? "tool_calls" : payload.done_reason ?? "stop") : null,
        ...(payload.done
          ? { usage: { inputTokens: promptTokens, outputTokens, totalTokens: promptTokens + outputTokens } }
          : {}),
        raw: payload as unknown as JsonValue,
      };
    }
  }
}

/** Back-compat alias: the pre-transport-split client name. */
export const OpenRouterCompatibleClient = OpenAIChatCompletionsClient;
export type OpenRouterCompatibleClient = OpenAIChatCompletionsClient;

/**
 * Thin OpenAI Responses transport: POSTs a caller-built `/responses` body with
 * `stream: true` and yields the parsed SSE event objects. Request/stream
 * semantics (input items, function_call parsing) live in the local-agent
 * adapter, keeping this a pure wire client.
 */
export class OpenAIResponsesClient {
  readonly #provider: ProviderTransportInfo;
  readonly #apiKey: string | undefined;
  readonly #appName: string;
  readonly #fetch: typeof fetch;

  constructor(options: RouterClientOptions) {
    this.#provider = options.provider;
    this.#apiKey = options.apiKey;
    this.#appName = options.appName ?? "Berry Desktop";
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async *streamEvents(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    metadata?: Record<string, string>,
  ): AsyncGenerator<Record<string, unknown>> {
    const url = requestUrl(this.#provider, this.#provider.endpointPath ?? "/responses");
    const init: RequestInit = {
      method: "POST",
      headers: buildHeaders(this.#provider, this.#apiKey, {
        appName: this.#appName,
        ...(metadata ? { metadata } : {}),
      }),
      body: JSON.stringify({ ...body, model: body.model ?? this.#provider.defaultModel, stream: true }),
    };
    if (signal) init.signal = signal;
    const response = await this.#fetch(url, init);
    if (!response.ok) {
      throw await routerClientErrorFromResponse(`Provider request failed with ${response.status}`, response);
    }
    const requestedModel = typeof body.model === "string" ? body.model : this.#provider.defaultModel;
    const requestId = requestIdHeader(response.headers);
    const headerUsage = normalizeUsageHeaders(response.headers);
    for await (const event of parseSse(response)) {
      if (event === "[DONE]") break;
      const payload = JSON.parse(event) as Record<string, unknown>;
      const attribution = routerAttribution(this.#provider, requestedModel, response.headers, payload);
      if (attribution || headerUsage || requestId) {
        payload[BERRY_ROUTER_METADATA_KEY] = {
          ...(attribution ? { attribution } : {}),
          ...(headerUsage ? { usage: headerUsage } : {}),
          ...(requestId ? { requestId } : {}),
        } satisfies BerryRouterStreamMetadata;
      }
      yield payload;
    }
  }

  async compact(body: Record<string, unknown>, signal?: AbortSignal): Promise<ResponsesCompactionResult> {
    const url = requestUrl(this.#provider, responsesCompactPath(this.#provider.endpointPath ?? "/responses"));
    const init: RequestInit = {
      method: "POST",
      headers: buildHeaders(this.#provider, this.#apiKey, { appName: this.#appName }),
      body: JSON.stringify({ ...body, model: body.model ?? this.#provider.defaultModel }),
    };
    if (signal) init.signal = signal;
    const response = await this.#fetch(url, init);
    if (!response.ok) {
      throw await routerClientErrorFromResponse(`Provider compact request failed with ${response.status}`, response);
    }
    const payload = (await response.json()) as Record<string, unknown>;
    if (!Array.isArray(payload.output) || !payload.output.every(isRecord)) {
      throw new RouterClientError(
        "Provider compact response did not include an output item array",
        response.status,
        JSON.stringify(payload),
        providerErrorDetails(response, payload),
      );
    }
    const result: ResponsesCompactionResult = {
      output: payload.output,
      raw: payload as unknown as JsonValue,
    };
    if (typeof payload.id === "string") result.id = payload.id;
    if (typeof payload.object === "string") result.object = payload.object;
    if (isRecord(payload.usage)) result.usage = payload.usage;
    return result;
  }

  async listModels(): Promise<RemoteModel[]> {
    return listProviderModels({ provider: this.#provider, apiKey: this.#apiKey, appName: this.#appName, fetchImpl: this.#fetch });
  }
}

/**
 * Thin Anthropic Messages transport: POSTs a caller-built `/messages` body
 * with `stream: true` and yields parsed SSE event objects (`message_start`,
 * `content_block_delta`, ... plus `ping`/unknown events the adapter tolerates).
 */
export class AnthropicMessagesClient {
  readonly #provider: ProviderTransportInfo;
  readonly #apiKey: string | undefined;
  readonly #appName: string;
  readonly #fetch: typeof fetch;

  constructor(options: RouterClientOptions) {
    this.#provider = { authType: "x-api-key", ...options.provider };
    this.#apiKey = options.apiKey;
    this.#appName = options.appName ?? "Berry Desktop";
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async *streamEvents(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    metadata?: Record<string, string>,
  ): AsyncGenerator<Record<string, unknown>> {
    const url = requestUrl(this.#provider, this.#provider.endpointPath ?? "/messages");
    const init: RequestInit = {
      method: "POST",
      headers: buildHeaders(this.#provider, this.#apiKey, {
        appName: this.#appName,
        ...(metadata ? { metadata } : {}),
      }),
      body: JSON.stringify({ ...body, model: body.model ?? this.#provider.defaultModel, stream: true }),
    };
    if (signal) init.signal = signal;
    const response = await this.#fetch(url, init);
    if (!response.ok) {
      throw await routerClientErrorFromResponse(`Provider request failed with ${response.status}`, response);
    }
    const requestedModel = typeof body.model === "string" ? body.model : this.#provider.defaultModel;
    const requestId = requestIdHeader(response.headers);
    for await (const event of parseSse(response)) {
      if (event === "[DONE]") break;
      const payload = JSON.parse(event) as Record<string, unknown>;
      const attribution = routerAttribution(this.#provider, requestedModel, response.headers, payload);
      if (attribution || requestId) {
        payload[BERRY_ROUTER_METADATA_KEY] = {
          ...(attribution ? { attribution } : {}),
          ...(requestId ? { requestId } : {}),
        } satisfies BerryRouterStreamMetadata;
      }
      yield payload;
    }
  }

  async listModels(): Promise<RemoteModel[]> {
    return listProviderModels({ provider: this.#provider, apiKey: this.#apiKey, appName: this.#appName, fetchImpl: this.#fetch });
  }
}

export function serializeMessage(message: ChatMessage): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: message.role, content: message.content };
  if (message.role === "assistant" && message.reasoningContent) {
    wire.reasoning_content = message.reasoningContent;
  }
  if (message.name) wire.name = message.name;
  if (message.toolCallId) wire.tool_call_id = message.toolCallId;
  if (message.toolCalls && message.toolCalls.length > 0) {
    wire.tool_calls = message.toolCalls.map(({ extraContent, ...toolCall }) => ({
      ...toolCall,
      ...(extraContent !== undefined ? { extra_content: extraContent } : {}),
    }));
  }
  return wire;
}

function serializeOllamaMessage(message: ChatMessage): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: message.role };
  if (Array.isArray(message.content)) {
    wire.content = message.content
      .filter((part): part is Extract<ChatContentPart, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const images = message.content.flatMap((part) =>
      part.type === "image_url" ? [part.image_url.url.replace(/^data:[^,]+,/, "")] : [],
    );
    if (images.length) wire.images = images;
  } else {
    wire.content = message.content ?? "";
  }
  if (message.toolCalls?.length) {
    wire.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      function: {
        name: call.function.name,
        arguments: parseJsonObject(call.function.arguments),
      },
    }));
  }
  if (message.toolCallId) wire.tool_call_id = message.toolCallId;
  if (message.name) wire.tool_name = message.name;
  return wire;
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function* parseSse(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = parseSseDataBlock(block);
        if (data !== undefined) yield data;
        boundary = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    const data = parseSseDataBlock(buffer);
    if (data !== undefined) yield data;
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // The provider may have already closed the stream after an abort.
      }
    }
    reader.releaseLock();
  }
}

export async function* parseNdjson(response: Response): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line) as Record<string, unknown>;
      newline = buffer.indexOf("\n");
    }
    if (done) break;
  }
  if (buffer.trim()) yield JSON.parse(buffer) as Record<string, unknown>;
}

function parseSseDataBlock(block: string): string | undefined {
  const lines = block
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.startsWith("data:"));
  if (lines.length === 0) return undefined;
  return lines.map((line) => line.slice(5).trimStart()).join("\n");
}

function throwForOpenAIStreamError(payload: unknown, response: Response, providerName: string): void {
  if (!isRecord(payload) || !isRecord(payload.error)) return;
  const message = stringField(payload.error, "message") ?? "The provider stream failed";
  const details = providerErrorDetails(response, payload);
  const requestId = details.requestId;
  const status = numberField(payload.error, "status")
    ?? providerStatusFromCode(stringField(payload.error, "code"))
    ?? providerStatusFromCode(stringField(payload.error, "type"))
    ?? 502;
  throw new RouterClientError(
    `${providerName} stream failed${requestId ? ` (request ${requestId})` : ""}: ${message}`,
    status,
    JSON.stringify(payload),
    details,
  );
}

function providerStatusFromCode(code: string | undefined): number | undefined {
  const normalized = code?.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "invalid_request_error") return 400;
  if (normalized === "authentication_error") return 401;
  if (normalized === "permission_error") return 403;
  if (normalized === "not_found_error") return 404;
  if (normalized === "request_too_large") return 413;
  if (normalized === "rate_limit_error") return 429;
  if (normalized === "api_error" || normalized === "server_error") return 500;
  if (normalized === "overloaded_error") return 529;
  return undefined;
}

function ensureSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

function responsesCompactPath(endpointPath: string): string {
  const withSlash = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  const normalized = withSlash.replace(/\/+$/, "");
  if (normalized.endsWith("/compact")) return normalized;
  return `${normalized}/compact`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip anything key-shaped from provider error text before it can surface. */
export function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/x-api-key["':\s]+[\w-]+/gi, "x-api-key [redacted]")
    .replace(/([?&](?:key|apiKey|api_key|token|secret)=)[^&\s"']+/gi, "$1[redacted]");
}

function safeDiagnosticValue(value: string | undefined, maximum: number): string | undefined {
  const normalized = value?.trim().replace(/[^a-zA-Z0-9._:/-]/g, "_").slice(0, maximum);
  return normalized || undefined;
}

function usesOpenRouterReasoningShape(provider: ProviderTransportInfo): boolean {
  if (provider.kind === "berry-router") return true;
  return provider.baseUrl.toLowerCase().includes("openrouter.ai");
}

function usesKimiThinkingShape(model: string): boolean {
  const modelName = model.trim().toLowerCase().split("/").at(-1) ?? "";
  return modelName === "kimi-k2.6" || modelName.startsWith("kimi-k2.6-");
}

// Claude 5.5 models answer HTTP 400 when a request carries temperature.
export function rejectsTemperature(model: string): boolean {
  const modelName = model.trim().toLowerCase().split("/").at(-1) ?? "";
  return /^claude-(?:haiku|sonnet|opus)-5-5(?:-|$)/.test(modelName);
}

function normalizeUsage(usage: OpenAIUsage | undefined): ChatCompletionUsage | undefined {
  if (!usage) return undefined;
  const cacheReadTokens = usage.prompt_tokens_details?.cached_tokens
    ?? usage.input_tokens_details?.cached_tokens
    ?? usage.cache_read_input_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? usage.cached_tokens;
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? usage.prompt_tokens_details?.cache_write_tokens ?? 0;
  const inputTokens = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const explicitOutputTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens
    ?? usage.output_tokens_details?.reasoning_tokens
    ?? 0;
  const outputTokens = Math.max(explicitOutputTokens, reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: Math.max(usage.total_tokens ?? 0, inputTokens + outputTokens),
    cacheReadTokens: cacheReadTokens ?? 0,
    cacheReadReported: cacheReadTokens !== undefined,
    cacheWriteTokens,
    cacheCreationTokens1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    cacheCreationTokens5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? 0,
  };
}

function normalizeUsageHeaders(headers: Headers): ChatCompletionUsage | undefined {
  const inputTokens = numericHeader(headers, ["x-berry-usage-input-tokens", "x-router-usage-input-tokens", "x-usage-input-tokens"]);
  const outputTokens = numericHeader(headers, ["x-berry-usage-output-tokens", "x-router-usage-output-tokens", "x-usage-output-tokens"]);
  const totalTokens = numericHeader(headers, ["x-berry-usage-total-tokens", "x-router-usage-total-tokens", "x-usage-total-tokens"]);
  const cacheReadTokens = numericHeader(headers, ["x-berry-usage-cache-read-tokens", "x-router-usage-cache-read-tokens", "x-usage-cache-read-tokens"]);
  const cacheWriteTokens = numericHeader(headers, ["x-berry-usage-cache-write-tokens", "x-router-usage-cache-write-tokens", "x-usage-cache-write-tokens"]);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && cacheReadTokens === undefined && cacheWriteTokens === undefined) return undefined;
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: totalTokens ?? input + output,
    cacheReadTokens: cacheReadTokens ?? 0,
    cacheWriteTokens: cacheWriteTokens ?? 0,
    cacheReadReported: cacheReadTokens !== undefined,
    cacheCreationTokens1h: 0,
    cacheCreationTokens5m: 0,
  };
}

function routerAttribution(
  provider: ProviderTransportInfo,
  requestedModel: string,
  headers: Headers,
  payload?: Record<string, unknown>,
): RouterAttribution | undefined {
  if (provider.kind !== "berry-router") return undefined;
  const metadata = isRecord(payload?.metadata) ? payload.metadata : undefined;
  const routing = isRecord(payload?.routing) ? payload.routing : undefined;
  const servedProvider = firstString([
    headerValue(headers, ["x-berryrouter-provider", "x-berry-served-provider", "x-router-served-provider", "x-router-provider"]),
    stringField(payload, "served_provider"),
    stringField(metadata, "served_provider"),
    stringField(metadata, "provider"),
    stringField(routing, "provider"),
  ]);
  const responseModel = stringField(payload, "model");
  const servedModel = firstString([
    headerValue(headers, ["x-berryrouter-model", "x-berry-served-model", "x-router-served-model", "x-router-model"]),
    stringField(payload, "served_model"),
    stringField(metadata, "served_model"),
    stringField(routing, "model"),
    responseModel && responseModel !== requestedModel ? responseModel : undefined,
  ]);
  return { requestedModel, ...(servedProvider ? { servedProvider } : {}), ...(servedModel ? { servedModel } : {}) };
}

function normalizeRouterAccount(value: unknown): RouterAccount {
  if (!isRecord(value)) throw new RouterClientError("Berry Router account response was not an object");
  const account = isRecord(value.account) ? value.account : value;
  const quota = isRecord(value.quota) ? value.quota : isRecord(account.quota) ? account.quota : {};
  const usage = isRecord(value.usage) ? value.usage : isRecord(account.usage) ? account.usage : {};
  const id = stringField(account, "id") ?? stringField(account, "account_id");
  if (!id) throw new RouterClientError("Berry Router account response did not include an account id");
  const limit = numberField(quota, "limit") ?? numberField(quota, "limit_amount") ?? null;
  const used = numberField(quota, "used") ?? numberField(usage, "amount") ?? numberField(usage, "used") ?? 0;
  const remaining = numberField(quota, "remaining") ?? (limit === null ? null : Math.max(0, limit - used));
  const aliasesValue = value.aliases ?? account.aliases;
  const aliases = Array.isArray(aliasesValue)
    ? aliasesValue.flatMap((entry) => typeof entry === "string" ? [entry] : isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [])
    : [];
  return {
    id,
    email: stringField(account, "email") ?? null,
    displayName: stringField(account, "display_name") ?? stringField(account, "name") ?? null,
    plan: stringField(account, "plan") ?? stringField(account, "plan_name") ?? "unknown",
    quota: {
      limit,
      used,
      remaining,
      unit: stringField(quota, "unit") ?? stringField(usage, "unit") ?? "requests",
      resetsAt: stringField(quota, "resets_at") ?? stringField(quota, "reset_at") ?? null,
    },
    aliases,
  };
}

function headerValue(headers: Headers, names: string[]): string | undefined {
  for (const name of names) {
    const value = headers.get(name)?.trim();
    if (value) return value;
  }
  return undefined;
}

function numericHeader(headers: Headers, names: string[]): number | undefined {
  const value = headerValue(headers, names);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  return isRecord(value) && typeof value[key] === "string" && value[key].trim().length > 0 ? value[key].trim() : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value[key];
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 ? candidate : undefined;
}

function firstString(values: Array<string | undefined>): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

function normalizeProviderModelCapabilities(
  entry: ProviderModelEntry,
  contextWindow: number | undefined,
  maxOutputTokens: number | undefined,
): RemoteModel["capabilities"] | undefined {
  const value = entry.capabilities;
  const efforts: ReasoningLevel[] = [];
  for (const effort of entry.reasoning_efforts ?? []) {
    const normalized = effort === "none" ? "off" : effort === "max" ? "xhigh" : effort;
    if ((normalized === "off" || normalized === "low" || normalized === "medium"
      || normalized === "high" || normalized === "xhigh") && !efforts.includes(normalized)) efforts.push(normalized);
  }
  const vision = capabilitySupported(value?.image_input) ?? (entry.input_modalities ? entry.input_modalities.includes("image") : undefined);
  const reasoning = capabilitySupported(value?.thinking) ?? capabilitySupported(value?.effort) ?? (efforts.length > 0 ? true : undefined);
  const json = capabilitySupported(value?.structured_outputs);
  if (vision === undefined && reasoning === undefined && json === undefined && !contextWindow && !maxOutputTokens) return undefined;
  return {
    ...(vision !== undefined ? { vision } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
    ...(json !== undefined ? { json } : {}),
    ...((contextWindow || maxOutputTokens) ? {
      context: {
        ...(contextWindow ? { windowTokens: contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
      },
    } : {}),
  };
}

function capabilitySupported(value: unknown): boolean | undefined {
  return isRecord(value) && typeof value.supported === "boolean" ? value.supported : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function normalizeToolCalls(toolCalls: OpenAIToolCall[] | undefined): ChatToolCall[] | undefined {
  if (!toolCalls || toolCalls.length === 0) return undefined;
  return toolCalls.map((call, index) => ({
    id: call.id ?? `call_${index}`,
    type: "function" as const,
    function: {
      name: call.function?.name ?? "",
      arguments: call.function?.arguments ?? "",
    },
    ...(call.extra_content !== undefined
      ? { extraContent: call.extra_content as JsonValue }
      : {}),
  }));
}

/**
 * Some OpenAI-compatible Kimi hosts return the model's documented tool-call
 * control tokens as message text instead of translating them to `tool_calls`.
 * Normalize only complete, valid blocks so malformed model output remains
 * visible rather than being silently discarded.
 */
export function parseKimiToolCalls(content: string): { content: string; toolCalls: ChatToolCall[] } | undefined {
  const sectionStart = "<|tool_calls_section_begin|>";
  const sectionEnd = "<|tool_calls_section_end|>";
  const callStart = "<|tool_call_begin|>";
  const argumentStart = "<|tool_call_argument_begin|>";
  const callEnd = "<|tool_call_end|>";
  if (!content.includes(sectionStart)) return undefined;

  const toolCalls: ChatToolCall[] = [];
  let visible = "";
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf(sectionStart, cursor);
    if (start === -1) {
      visible += content.slice(cursor);
      break;
    }
    const end = content.indexOf(sectionEnd, start + sectionStart.length);
    if (end === -1) return undefined;
    visible += content.slice(cursor, start);
    const section = content.slice(start + sectionStart.length, end);
    let sectionCursor = 0;
    let sectionCalls = 0;
    while (sectionCursor < section.length) {
      const begin = section.indexOf(callStart, sectionCursor);
      if (begin === -1) {
        if (section.slice(sectionCursor).trim()) return undefined;
        break;
      }
      if (section.slice(sectionCursor, begin).trim()) return undefined;
      const argument = section.indexOf(argumentStart, begin + callStart.length);
      const finish = argument === -1 ? -1 : section.indexOf(callEnd, argument + argumentStart.length);
      if (argument === -1 || finish === -1) return undefined;
      const rawId = section.slice(begin + callStart.length, argument).trim();
      const rawArguments = section.slice(argument + argumentStart.length, finish).trim();
      const idMatch = /^functions\.([A-Za-z0-9_-]+)(?::\d+)?$/.exec(rawId);
      if (!idMatch) return undefined;
      try {
        const parsed = JSON.parse(rawArguments) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      } catch {
        return undefined;
      }
      toolCalls.push({
        id: rawId,
        type: "function",
        function: { name: idMatch[1] ?? "", arguments: rawArguments },
      });
      sectionCalls += 1;
      sectionCursor = finish + callEnd.length;
    }
    if (sectionCalls === 0) return undefined;
    cursor = end + sectionEnd.length;
  }
  return toolCalls.length > 0 ? { content: visible.trimEnd(), toolCalls } : undefined;
}

function normalizeToolCallDeltas(deltas: OpenAIToolCallDelta[] | undefined): ChatToolCallDelta[] | undefined {
  if (!deltas || deltas.length === 0) return undefined;
  return deltas.map((delta, position) => {
    const normalized: ChatToolCallDelta = { index: delta.index ?? position };
    if (typeof delta.id === "string" && delta.id.length > 0) normalized.id = delta.id;
    if (delta.function) {
      const fn: { name?: string; arguments?: string } = {};
      if (typeof delta.function.name === "string") fn.name = delta.function.name;
      if (typeof delta.function.arguments === "string") fn.arguments = delta.function.arguments;
      normalized.function = fn;
    }
    if (delta.extra_content !== undefined) {
      normalized.extraContent = delta.extra_content as JsonValue;
    }
    return normalized;
  });
}

interface ProviderModelEntry {
  id?: string;
  owned_by?: string;
  display_name?: string;
  context_length?: number;
  context_window?: number;
  max_completion_tokens?: number;
  reasoning_efforts?: string[];
  input_modalities?: string[];
  max_input_tokens?: number;
  max_tokens?: number;
  max_output_tokens?: number;
  capabilities?: {
    image_input?: { supported?: boolean };
    thinking?: { supported?: boolean };
    effort?: { supported?: boolean };
    structured_outputs?: { supported?: boolean };
  };
  object?: string;
  created?: number;
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  prompt_cache_hit_tokens?: number;
  cached_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_1h_input_tokens?: number;
    ephemeral_5m_input_tokens?: number;
  };
}

interface OllamaChatChunk {
  model?: string;
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: Array<{
      id?: string;
      function?: { name?: string; arguments?: string | Record<string, unknown> };
    }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: unknown;
}

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: unknown;
}

interface OpenAICompletionResponse {
  id: string;
  model?: string;
  choices: Array<{
    finish_reason?: string | null;
    message?: { content?: string; reasoning?: string; reasoning_content?: string; tool_calls?: OpenAIToolCall[] };
  }>;
  usage?: OpenAIUsage;
}

interface OpenAIStreamResponse {
  id: string;
  model?: string;
  choices: Array<{
    finish_reason?: string | null;
    delta?: { content?: string; reasoning?: string; reasoning_content?: string; tool_calls?: OpenAIToolCallDelta[] };
  }>;
  usage?: OpenAIUsage;
}
