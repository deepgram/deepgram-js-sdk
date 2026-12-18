import { DeepgramClient } from "./Client.js";
import { ReconnectingWebSocket } from "./core/websocket/ws.js";
import { BadRequestError } from "./api/errors/index.js";
import { HeaderAuthProvider } from "./auth/HeaderAuthProvider.js";
import { DeepgramError } from "./errors/index.js";
import type { AgentClient } from "./api/resources/agent/client/Client.js";
import type { ListenClient } from "./api/resources/listen/client/Client.js";
import type { SpeakClient } from "./api/resources/speak/client/Client.js";
import { AgentClient as AgentClientImpl } from "./api/resources/agent/client/Client.js";
import { ListenClient as ListenClientImpl } from "./api/resources/listen/client/Client.js";
import { SpeakClient as SpeakClientImpl } from "./api/resources/speak/client/Client.js";
import { V1Client as AgentV1Client } from "./api/resources/agent/resources/v1/client/Client.js";
import { V1Client as ListenV1Client } from "./api/resources/listen/resources/v1/client/Client.js";
import { V2Client as ListenV2Client } from "./api/resources/listen/resources/v2/client/Client.js";
import { V1Client as SpeakV1Client } from "./api/resources/speak/resources/v1/client/Client.js";
import { V2Client as SpeakV2Client } from "./api/resources/speak/resources/v2/client/Client.js";
import { V1Socket as AgentV1Socket } from "./api/resources/agent/resources/v1/client/Socket.js";
import { V1Socket as ListenV1Socket } from "./api/resources/listen/resources/v1/client/Socket.js";
import { V2Socket as ListenV2Socket } from "./api/resources/listen/resources/v2/client/Socket.js";
import { V1Socket as SpeakV1Socket } from "./api/resources/speak/resources/v1/client/Socket.js";
import { V2Socket as SpeakV2Socket } from "./api/resources/speak/resources/v2/client/Socket.js";
import { mergeHeaders } from "./core/headers.js";
import { fromJson } from "./core/json.js";
import * as core from "./core/index.js";
import * as websocketEvents from "./core/websocket/events.js";
import * as environments from "./environments.js";
import { RUNTIME } from "./core/runtime/index.js";
import type {
    DeepgramTransport,
    DeepgramTransportFactory,
    DeepgramTransportMessage,
    DeepgramTransportRequest,
} from "./transport.js";

// Default WebSocket connection timeout in milliseconds
const DEFAULT_CONNECTION_TIMEOUT_MS = 10000;
// Keep custom transports aligned with ReconnectingWebSocket's default minUptime.
const DEFAULT_MIN_UPTIME_MS = 5000;

// Keys present in every ConnectArgs interface that control the WebSocket connection itself.
// Every other key in ConnectArgs is treated as an API query parameter.
const WEBSOCKET_OPTION_KEYS = new Set([
    "Authorization",
    "headers",
    "protocols",
    "debug",
    "reconnectAttempts",
    "connectionTimeoutInSeconds",
    "abortSignal",
    "shouldReconnect",
    "queryParams",
    "agent",
]);

// ws for Node.js - loaded lazily to support CJS, ESM, and browser builds.
// A static import of "module" (for createRequire) would break the browser bundle,
// so we detect the environment at runtime and use an opaque dynamic import in ESM
// Node so bundlers cannot statically analyse and reject it.
let NodeWebSocket: any;
let _wsInitialized = false;

async function loadNodeWebSocket(): Promise<void> {
    if (_wsInitialized) return;
    _wsInitialized = true;
    try {
        if (typeof require !== "undefined") {
            // CJS: require is injected as a module-scoped binding
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            let ws = require("ws");
            NodeWebSocket = ws.WebSocket || ws.default || ws;
        } else if (typeof process !== "undefined" && process.versions?.node) {
            // ESM Node: require is not defined. Wrap import() in new Function so
            // bundlers (esbuild, webpack) cannot statically resolve or reject "ws".
            // eslint-disable-next-line no-new-func
            const dynamicImport = new Function("specifier", "return import(specifier)");
            const ws = await dynamicImport("ws");
            NodeWebSocket = ws.WebSocket || ws.default || ws;
        }
        // Browser: process.versions?.node is undefined → NodeWebSocket stays undefined
    } catch {
        // ws not available or failed to load
        NodeWebSocket = undefined;
    }
}

// Helper function to generate UUID that works in both Node.js and browser
function generateUUID(): string {
    // Try global crypto.randomUUID first (works in both Node.js 14.18+ and modern browsers)
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }

    // Fallback for Node.js: use the crypto module
    if (RUNTIME.type === "node") {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const nodeCrypto = require("crypto");
            return nodeCrypto.randomUUID();
        } catch {
            // Fallback if crypto module is not available
        }
    }

    // Final fallback: manual UUID generation (RFC4122 version 4)
    // This should work everywhere but is less secure than crypto.randomUUID()
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === "x" ? r : (r & 0x3) | 0x8;
        return v.toString(16);
    });
}

/**
 * Appended to the generated "Please provide 'apiKey'" error when the client points at a server
 * other than Deepgram's hosted API. Self-hosted and local Deepgram servers can run without
 * request authentication, and nothing else tells the developer that `auth: false` is the fix.
 */
const SELF_HOSTED_NO_AUTH_HINT =
    "If you are connecting to a self-hosted or local Deepgram server that does not require authentication, " +
    "pass 'auth: false' when initializing the client.";

/**
 * Whether a configured REST base URL is Deepgram's hosted API. Only an unset URL counts as hosted,
 * because every request then goes to `DeepgramEnvironment.Production`. A URL that can't be parsed
 * (for example `127.0.0.1:8000`, with the scheme left off) can never be Deepgram's host.
 */
function isDeepgramHostedUrl(url: string | undefined): boolean {
    if (url == null) {
        return true;
    }
    try {
        const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
        return host === "deepgram.com" || host.endsWith(".deepgram.com");
    } catch {
        return false;
    }
}

/** The REST base URL the client will call: `baseUrl` first, then the environment's `base`. */
async function resolveConfiguredBaseUrl(options: DeepgramClient.Options): Promise<string | undefined> {
    const baseUrl = await core.Supplier.get(options.baseUrl);
    if (baseUrl != null) {
        return baseUrl;
    }
    const environment = await core.Supplier.get(options.environment);
    return environment?.base;
}

async function resolveWebSocketBaseUrl(
    options: DeepgramClient.Options,
    environmentKey: "agent" | "production",
): Promise<string> {
    const baseUrl = await core.Supplier.get(options.baseUrl);
    if (baseUrl != null) {
        return baseUrl;
    }
    const environment = await core.Supplier.get(options.environment);
    return (environment ?? environments.DeepgramEnvironment.Production)[environmentKey];
}

interface AuthRequestOptions {
    endpointMetadata?: core.EndpointMetadata;
    targetBaseUrl?: string;
}

/**
 * Wrapper auth provider that adds "Token " prefix to API keys.
 * The auto-generated HeaderAuthProvider doesn't add the prefix, so we wrap it here.
 * It also adds a self-hosted hint to the missing-key error (see SELF_HOSTED_NO_AUTH_HINT).
 */
class ApiKeyAuthProviderWrapper implements core.AuthProvider {
    private readonly originalProvider: core.AuthProvider;
    private readonly resolveBaseUrl: () => Promise<string | undefined>;

    constructor(originalProvider: core.AuthProvider, resolveBaseUrl: () => Promise<string | undefined>) {
        this.originalProvider = originalProvider;
        this.resolveBaseUrl = resolveBaseUrl;
    }

    public async getAuthRequest(arg?: AuthRequestOptions): Promise<core.AuthRequest> {
        let authRequest: core.AuthRequest;
        try {
            authRequest = await this.originalProvider.getAuthRequest(
                arg?.endpointMetadata == null ? undefined : { endpointMetadata: arg.endpointMetadata },
            );
        } catch (error) {
            throw await this.withSelfHostedHint(error, arg?.targetBaseUrl);
        }
        const authHeader = authRequest.headers?.Authorization || authRequest.headers?.authorization;

        // If the header doesn't already have a scheme prefix, add "Token " prefix for API keys
        if (authHeader && typeof authHeader === "string") {
            // Only add prefix if it doesn't already have Bearer or Token prefix
            if (
                !authHeader.startsWith("Bearer ") &&
                !authHeader.startsWith("Token ") &&
                !authHeader.startsWith("token ")
            ) {
                return {
                    headers: {
                        ...authRequest.headers,
                        Authorization: `Token ${authHeader}`,
                    },
                };
            }
        }

        return authRequest;
    }

    private async withSelfHostedHint(error: unknown, targetBaseUrl?: string): Promise<unknown> {
        const isMissingKeyError =
            error instanceof DeepgramError && error.message === HeaderAuthProvider.AUTH_CONFIG_ERROR_MESSAGE;
        if (!isMissingKeyError) {
            return error;
        }
        let baseUrl: string | undefined;
        try {
            baseUrl = targetBaseUrl ?? (await this.resolveBaseUrl());
        } catch {
            return error;
        }
        if (isDeepgramHostedUrl(baseUrl)) {
            return error;
        }
        return new DeepgramError({ message: `${error.message}. ${SELF_HOSTED_NO_AUTH_HINT}`, cause: error });
    }
}

/**
 * Wrapper auth provider that checks for accessToken first (Bearer scheme)
 * before falling back to the original auth provider (Token scheme for API keys).
 */
class AccessTokenAuthProviderWrapper implements core.AuthProvider {
    private readonly originalProvider: core.AuthProvider;
    private readonly accessToken?: core.Supplier<string | undefined>;
    private readonly allowEnvAccessToken: boolean;

    constructor(
        originalProvider: core.AuthProvider,
        accessToken?: core.Supplier<string | undefined>,
        allowEnvAccessToken = false,
    ) {
        this.originalProvider = originalProvider;
        this.accessToken = accessToken;
        this.allowEnvAccessToken = allowEnvAccessToken;
    }

    public async getAuthRequest(arg?: AuthRequestOptions): Promise<core.AuthRequest> {
        // Check for access token first (highest priority)
        // Access tokens use Bearer scheme, API keys use Token scheme
        const explicitAccessToken = await core.Supplier.get(this.accessToken);
        const accessToken =
            explicitAccessToken ??
            (this.allowEnvAccessToken && typeof process !== "undefined"
                ? process.env?.DEEPGRAM_ACCESS_TOKEN
                : undefined);
        if (accessToken != null) {
            return {
                headers: { Authorization: `Bearer ${accessToken}` },
            };
        }

        // Fall back to original provider (which handles API keys)
        return this.originalProvider.getAuthRequest(arg);
    }
}

type HttpAgent = import("node:http").Agent;

/** Optional Node.js HTTP agent for a streaming WebSocket connection. */
export type WebSocketAgentArg = { agent?: HttpAgent };

export type AgentV1ConnectionArgs = Omit<AgentV1Client.ConnectArgs, "Authorization"> & {
    Authorization?: string;
} & WebSocketAgentArg;
export type ListenV1ConnectionArgs = Omit<ListenV1Client.ConnectArgs, "Authorization"> & {
    Authorization?: string;
} & WebSocketAgentArg;
export type ListenV2ConnectionArgs = Omit<ListenV2Client.ConnectArgs, "Authorization" | "keyterm"> & {
    Authorization?: string;
    keyterm?: string | string[];
} & WebSocketAgentArg;
export type SpeakV1ConnectionArgs = Omit<SpeakV1Client.ConnectArgs, "Authorization"> & {
    Authorization?: string;
} & WebSocketAgentArg;
export type SpeakV2ConnectionArgs = Omit<SpeakV2Client.ConnectArgs, "Authorization"> & {
    Authorization?: string;
} & WebSocketAgentArg;

/**
 * Messages delivered by each streaming socket, both to `on("message", ...)` and to
 * `for await`. The agent and speak sockets also carry binary audio, which the wrapped
 * sockets normalize to a `Blob` before delivery on every runtime.
 */
export type AgentV1SocketMessage = AgentV1Socket.Response | Blob;
export type ListenV1SocketMessage = ListenV1Socket.Response;
export type ListenV2SocketMessage = ListenV2Socket.Response;
export type SpeakV1SocketMessage = SpeakV1Socket.Response | Blob;
export type SpeakV2SocketMessage = SpeakV2Socket.Response | Blob;

/**
 * Streaming sockets implement TC39 explicit resource management, so
 * `await using socket = await client.listen.v1.createConnection(...)` closes the connection when
 * the scope exits, including when it throws. Disposal calls the existing `close()`.
 */
export interface DisposableStreamingSocket {
    [Symbol.dispose](): void;
    [Symbol.asyncDispose](): Promise<void>;
}

/**
 * The streaming sockets, with async iteration. Consuming a connection with `for await`
 * is equivalent to `on("message", ...)`: iteration ends when the socket closes, throws
 * if it errors, and `break` closes the connection. Both styles can be used on the same
 * socket, and messages that arrive between iterations are buffered rather than dropped.
 */
export type AsyncIterableAgentV1Socket = AgentV1Socket &
    AsyncIterable<AgentV1SocketMessage> &
    DisposableStreamingSocket;
export type AsyncIterableListenV1Socket = ListenV1Socket &
    AsyncIterable<ListenV1SocketMessage> &
    DisposableStreamingSocket;
export type AsyncIterableListenV2Socket = ListenV2Socket &
    AsyncIterable<ListenV2SocketMessage> &
    DisposableStreamingSocket;
export type AsyncIterableSpeakV1Socket = SpeakV1Socket &
    AsyncIterable<SpeakV1SocketMessage> &
    DisposableStreamingSocket;
export type AsyncIterableSpeakV2Socket = SpeakV2Socket &
    AsyncIterable<SpeakV2SocketMessage> &
    DisposableStreamingSocket;

export interface AgentV1ClientWithWebSocket extends AgentV1Client {
    connect(args?: AgentV1ConnectionArgs): Promise<AsyncIterableAgentV1Socket>;
    createConnection(args?: AgentV1ConnectionArgs): Promise<AsyncIterableAgentV1Socket>;
}

export interface ListenV1ClientWithWebSocket extends ListenV1Client {
    connect(args: ListenV1ConnectionArgs): Promise<AsyncIterableListenV1Socket>;
    createConnection(args: ListenV1ConnectionArgs): Promise<AsyncIterableListenV1Socket>;
}

export interface ListenV2ClientWithWebSocket extends ListenV2Client {
    connect(args: ListenV2ConnectionArgs): Promise<AsyncIterableListenV2Socket>;
    createConnection(args: ListenV2ConnectionArgs): Promise<AsyncIterableListenV2Socket>;
}

export interface SpeakV1ClientWithWebSocket extends SpeakV1Client {
    connect(args: SpeakV1ConnectionArgs): Promise<AsyncIterableSpeakV1Socket>;
    createConnection(args: SpeakV1ConnectionArgs): Promise<AsyncIterableSpeakV1Socket>;
}

export interface SpeakV2ClientWithWebSocket extends SpeakV2Client {
    connect(args: SpeakV2ConnectionArgs): Promise<AsyncIterableSpeakV2Socket>;
    createConnection(args: SpeakV2ConnectionArgs): Promise<AsyncIterableSpeakV2Socket>;
}

export interface AgentClientWithWebSockets extends AgentClient {
    readonly v1: AgentV1ClientWithWebSocket;
}

export interface ListenClientWithWebSockets extends ListenClient {
    readonly v1: ListenV1ClientWithWebSocket;
    readonly v2: ListenV2ClientWithWebSocket;
}

export interface SpeakClientWithWebSockets extends SpeakClient {
    readonly v1: SpeakV1ClientWithWebSocket;
    readonly v2: SpeakV2ClientWithWebSocket;
}

/**
 * Custom wrapper around DeepgramClient that ensures the custom websocket implementation
 * from ws.ts is always used, even if the auto-generated code changes.
 */
export interface CustomDeepgramClientOptions extends DeepgramClient.Options {
    accessToken?: core.Supplier<string | undefined>;
    transportFactory?: DeepgramTransportFactory;
    /**
     * Node.js HTTP agent applied to streaming WebSocket connections. A
     * per-connection agent overrides this default. Ignored outside Node.js and
     * when transportFactory owns the connection.
     */
    agent?: HttpAgent;
    /**
     * Whether the SDK should retry streaming connections at the wrapper level
     * after a transport failure. Defaults to `true` for native websocket
     * connections. When a `transportFactory` is provided, this is auto-set to
     * `false` because custom transports own their own retry/reconnect lifecycle
     * — wrapping a self-retrying transport in another retry layer creates
     * double-retry storms under burst load. Pass `reconnect: true` together
     * with `transportFactory` to opt back into wrapper-level retries.
     */
    reconnect?: boolean;
}

export class CustomDeepgramClient extends DeepgramClient {
    private _customAgent: AgentClientWithWebSockets | undefined;
    private _customListen: ListenClientWithWebSockets | undefined;
    private _customSpeak: SpeakClientWithWebSockets | undefined;
    private readonly _sessionId: string;
    private readonly _reconnect: boolean;

    constructor(options: CustomDeepgramClientOptions = {}) {
        // Generate a UUID for the session ID
        const sessionId = generateUUID();

        // Add the session ID to headers so it's included in all REST requests
        // Auto-disable wrapper-level reconnect when a custom transportFactory
        // is in use: those transports own their retry lifecycle, and stacking
        // a second retry layer on top causes storm-on-storm under burst load.
        // Callers can still opt back in by explicitly passing reconnect: true.
        const reconnect = options.reconnect ?? options.transportFactory == null;
        const optionsWithSessionId: CustomDeepgramClientOptions = {
            ...options,
            reconnect,
            headers: {
                ...options.headers,
                "x-deepgram-session-id": sessionId,
            },
        };

        super(optionsWithSessionId);
        this._sessionId = sessionId;
        this._reconnect = reconnect;

        // Always wrap the auth provider to add "Token " prefix to API keys
        // The auto-generated HeaderAuthProvider doesn't add the prefix
        (this._options as any).authProvider = new ApiKeyAuthProviderWrapper(this._options.authProvider, () =>
            resolveConfiguredBaseUrl(this._options),
        );

        // Wrap again to handle accessToken if provided, or DEEPGRAM_ACCESS_TOKEN when
        // no explicit credential is passed. This ensures accessToken takes priority
        // over apiKey/env var, and DEEPGRAM_ACCESS_TOKEN over DEEPGRAM_API_KEY.
        const hasEnvAccessToken = typeof process !== "undefined" && process.env?.DEEPGRAM_ACCESS_TOKEN != null;
        const allowEnvAccessToken = options.apiKey == null && options.auth == null;
        if (options.accessToken != null || (options.apiKey == null && options.auth == null && hasEnvAccessToken)) {
            (this._options as any).authProvider = new AccessTokenAuthProviderWrapper(
                this._options.authProvider,
                options.accessToken,
                allowEnvAccessToken,
            );
        }
    }

    /**
     * Get the session ID that was generated for this client instance.
     */
    public get sessionId(): string {
        return this._sessionId;
    }

    /**
     * Whether the SDK will retry streaming connections at the wrapper level
     * after a transport-side failure. Returns `false` when a `transportFactory`
     * was supplied without an explicit `reconnect: true` override, signalling
     * that the custom transport is expected to manage its own reconnect
     * lifecycle.
     */
    public get reconnect(): boolean {
        return this._reconnect;
    }

    /**
     * Override the agent getter to return a wrapped client that ensures
     * the custom websocket implementation is used.
     */
    public get agent(): AgentClientWithWebSockets {
        if (!this._customAgent) {
            // Create a wrapper that ensures custom websocket is used
            this._customAgent = new WrappedAgentClient(this._options);
        }
        return this._customAgent;
    }

    /**
     * Override the listen getter to return a wrapped client that ensures
     * the custom websocket implementation is used.
     */
    public get listen(): ListenClientWithWebSockets {
        if (!this._customListen) {
            // Create a wrapper that ensures custom websocket is used
            this._customListen = new WrappedListenClient(this._options);
        }
        return this._customListen;
    }

    /**
     * Override the speak getter to return a wrapped client that ensures
     * the custom websocket implementation is used.
     */
    public get speak(): SpeakClientWithWebSockets {
        if (!this._customSpeak) {
            // Create a wrapper that ensures custom websocket is used
            this._customSpeak = new WrappedSpeakClient(this._options);
        }
        return this._customSpeak;
    }
}

/**
 * Wrapper for AgentClient that ensures custom websocket implementation is used.
 *
 * This wrapper exists to guarantee that our custom WebSocket implementation
 * (from ws.ts) continues to be used even after the SDK code is auto-generated
 * by Fern. Without this wrapper, Fern regeneration could overwrite the client
 * with a different WebSocket implementation.
 */
class WrappedAgentClient extends AgentClientImpl {
    public get v1() {
        return new WrappedAgentV1Client(this._options);
    }
}

/**
 * Wrapper for ListenClient that ensures custom websocket implementation is used.
 *
 * This wrapper exists to guarantee that our custom WebSocket implementation
 * (from ws.ts) continues to be used even after the SDK code is auto-generated
 * by Fern. Without this wrapper, Fern regeneration could overwrite the client
 * with a different WebSocket implementation.
 */
class WrappedListenClient extends ListenClientImpl {
    public get v1() {
        return new WrappedListenV1Client(this._options);
    }

    public get v2() {
        return new WrappedListenV2Client(this._options);
    }
}

/**
 * Wrapper for SpeakClient that ensures custom websocket implementation is used.
 *
 * This wrapper exists to guarantee that our custom WebSocket implementation
 * (from ws.ts) continues to be used even after the SDK code is auto-generated
 * by Fern. Without this wrapper, Fern regeneration could overwrite the client
 * with a different WebSocket implementation.
 */
class WrappedSpeakClient extends SpeakClientImpl {
    public get v1() {
        return new WrappedSpeakV1Client(this._options);
    }

    public get v2() {
        return new WrappedSpeakV2Client(this._options);
    }
}

/**
 * Helper function to resolve Suppliers in headers to their actual values.
 */
async function resolveHeaders(headers: Record<string, unknown>): Promise<Record<string, unknown>> {
    const resolved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(headers)) {
        if (value == null) {
            continue;
        }
        // Resolve Supplier if it's a Supplier, otherwise use the value directly
        const resolvedValue = await core.Supplier.get(value as any);
        if (resolvedValue != null) {
            resolved[key] = resolvedValue;
        }
    }
    return resolved;
}

/**
 * Builds API query parameters from a ConnectArgs object, excluding all WebSocket
 * infrastructure keys. This means any new typed parameter added to ConnectArgs by
 * the generator is automatically included without needing manual updates here.
 * An explicit `queryParams` override is merged in last.
 */
function buildQueryParams(args: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
        if (!WEBSOCKET_OPTION_KEYS.has(key) && value != null) {
            result[key] = value;
        }
    }
    if (args.queryParams != null && typeof args.queryParams === "object") {
        Object.assign(result, args.queryParams);
    }
    return result;
}

/**
 * Nova-3 uses `keyterm` prompting instead of the legacy `keywords` path. The API
 * rejects non-empty `keywords` before upgrading the WebSocket, but browsers do
 * not expose the response body from a rejected handshake. Rejecting before the
 * connection attempt gives every runtime the same actionable error.
 */
function hasUnsupportedNova3Keywords(model: unknown, keywords: unknown): boolean {
    const isNova3 = typeof model === "string" && (model === "nova-3" || model.startsWith("nova-3-"));
    if (!isNova3 || keywords == null) {
        return false;
    }
    if (typeof keywords === "string") {
        return keywords.trim().length > 0;
    }
    if (Array.isArray(keywords)) {
        return keywords.some((keyword) => typeof keyword !== "string" || keyword.trim().length > 0);
    }
    return true;
}

function normalizeProtocols(protocols?: string | string[]): string[] {
    if (protocols == null) {
        return [];
    }

    return Array.isArray(protocols) ? protocols : [protocols];
}

function stringifyHeaders(headers: Record<string, unknown>): Record<string, string> {
    const result: Record<string, string> = {};

    for (const [key, value] of Object.entries(headers)) {
        result[key] = String(value);
    }

    return result;
}

function buildWebSocketUrl(url: string, queryParams: Record<string, unknown>): string {
    const queryString = core.url.toQueryString(queryParams, { arrayFormat: "repeat" });
    return queryString ? `${url}?${queryString}` : url;
}

function toWebSocketUrl(url: string): string {
    try {
        const websocketUrl = new URL(url);
        if (websocketUrl.protocol === "http:") {
            websocketUrl.protocol = "ws:";
        } else if (websocketUrl.protocol === "https:") {
            websocketUrl.protocol = "wss:";
        }
        return websocketUrl.toString();
    } catch {
        return url;
    }
}

function getTransportFactory(options: DeepgramClient.Options): DeepgramTransportFactory | undefined {
    return (options as CustomDeepgramClientOptions).transportFactory;
}

function getReconnect(options: DeepgramClient.Options): boolean {
    return (options as CustomDeepgramClientOptions).reconnect !== false;
}

/**
 * Server error codes that end a session because the client sent nothing within the idle window.
 * Captured from the live API (2026-12-09):
 * - listen.v1: close 1011, reason "... See https://dpgr.am/net0001" (~12s idle)
 * - listen.v2: Error `INACTIVE_CLIENT`, then close 1005 with no reason (60s)
 * - speak.v2: Error `NET-0004`, then close 1011 "NET-0004" (60s)
 * - agent.v1: Error `CLIENT_MESSAGE_TIMEOUT`, then close 1005 with no reason (no Settings sent)
 */
const IDLE_TIMEOUT_ERROR_CODES = new Set(["INACTIVE_CLIENT", "CLIENT_MESSAGE_TIMEOUT", "NET-0004"]);
/** Close codes the server uses to end an idle session. Any other close is a drop and may reconnect. */
const IDLE_TIMEOUT_CLOSE_CODES = new Set([1005, 1011]);
const IDLE_TIMEOUT_CLOSE_REASON = /\bnet-?000[14]\b/i;
/** Marks an SDK-internal message listener that setupBinaryHandling must not remove. */
const RETAINED_MESSAGE_LISTENER = Symbol("deepgram.retainedMessageListener");

function isIdleTimeoutErrorMessage(data: unknown): boolean {
    if (typeof data !== "string" || !data.includes('"Error"')) {
        return false;
    }
    try {
        const message = JSON.parse(data) as { type?: unknown; code?: unknown };
        return (
            message.type === "Error" && typeof message.code === "string" && IDLE_TIMEOUT_ERROR_CODES.has(message.code)
        );
    } catch {
        return false;
    }
}

/**
 * Default reconnect policy for native sockets. Reconnecting after the server's idle timeout opens a
 * fresh session that idles out again, so an idle socket would loop forever (the retry count resets
 * after every successful open). Treat idle-timeout closes as terminal; every other close keeps the
 * generated default (reconnect unless the code is 1000).
 *
 * Some services announce the idle timeout in an Error message and then close with 1005 and no
 * reason, so the policy also watches inbound messages. The flag only makes a 1005 or 1011 close
 * terminal: a different close after an idle error (for example a 1006 network drop) still
 * reconnects. The flag resets on every open.
 */
function attachIdleTimeoutReconnectPolicy(socket: ReconnectingWebSocket, state: { idleTimedOut: boolean }): void {
    socket.addEventListener("open", () => {
        state.idleTimedOut = false;
    });
    const onMessage = (event: MessageEvent) => {
        if (isIdleTimeoutErrorMessage(event.data)) {
            state.idleTimedOut = true;
        }
    };
    // setupBinaryHandling clears the socket's message listeners; this one must survive it.
    (onMessage as unknown as Record<symbol, boolean>)[RETAINED_MESSAGE_LISTENER] = true;
    socket.addEventListener("message", onMessage);
}

function createIdleTimeoutShouldReconnect(
    state: { idleTimedOut: boolean },
    base?: (event: websocketEvents.CloseEvent) => boolean,
): (event: websocketEvents.CloseEvent) => boolean {
    return (event) => {
        if (event.code === 1000) {
            return false;
        }
        if (state.idleTimedOut && IDLE_TIMEOUT_CLOSE_CODES.has(event.code)) {
            return false;
        }
        if (event.code === 1011 && IDLE_TIMEOUT_CLOSE_REASON.test(event.reason ?? "")) {
            return false;
        }
        return base == null ? true : base(event);
    };
}

function getAgent(options: DeepgramClient.Options): HttpAgent | undefined {
    return (options as CustomDeepgramClientOptions).agent;
}

function createAgentInjectingWebSocket(Base: any, agent: HttpAgent): any {
    return class AgentInjectingWebSocket extends Base {
        constructor(url: string, protocols?: string | string[], wsOptions?: Record<string, unknown>) {
            super(url, protocols, { ...wsOptions, agent });
        }
    };
}

class TransportWebSocketAdapter implements Pick<ReconnectingWebSocket, keyof ReconnectingWebSocket> {
    private _listeners: ReconnectingWebSocket.ListenersMap = {
        error: [],
        message: [],
        open: [],
        close: [],
    };
    private _retryCount = -1;
    private _shouldReconnect = true;
    private _connectLock = false;
    private _binaryType: BinaryType = "blob";
    private _closeCalled = false;
    private _terminalMessageSent = false;
    private _messageQueue: DeepgramTransportMessage[] = [];
    private _openWaiters = new Set<() => void>();
    private _connectTimeout: ReturnType<typeof setTimeout> | undefined;
    private _uptimeTimeout: ReturnType<typeof setTimeout> | undefined;
    private _transport: DeepgramTransport | undefined;
    private _readyState: ReconnectingWebSocket.ReadyState;
    private _ws:
        | {
              OPEN: typeof ReconnectingWebSocket.OPEN;
              readyState: ReconnectingWebSocket.ReadyState;
              ping?: (data?: string | ArrayBuffer | Blob | ArrayBufferView) => void;
          }
        | undefined;

    private readonly _factory: DeepgramTransportFactory;
    private readonly _request: DeepgramTransportRequest;
    // Whether the wrapper should retry after a transport-side failure. False
    // signals that the underlying transport owns reconnect — the wrapper
    // attempts the connect once and surfaces any error without re-attempting.
    private readonly _reconnect: boolean;
    private readonly _shouldReconnectAfterClose?: (event: websocketEvents.CloseEvent) => boolean;

    constructor(args: {
        factory: DeepgramTransportFactory;
        request: DeepgramTransportRequest;
        startClosed?: boolean;
        reconnect?: boolean;
        shouldReconnect?: (event: websocketEvents.CloseEvent) => boolean;
    }) {
        this._factory = args.factory;
        this._request = args.request;
        this._reconnect = args.reconnect !== false;
        this._shouldReconnectAfterClose = args.shouldReconnect;
        this._readyState = args.startClosed
            ? ReconnectingWebSocket.ReadyState.CLOSED
            : ReconnectingWebSocket.ReadyState.CONNECTING;

        if (this._request.abortSignal) {
            this._request.abortSignal.addEventListener("abort", this._handleAbort, { once: true });
        }

        if (!args.startClosed) {
            void this._connect();
        }
    }

    public static readonly CONNECTING = ReconnectingWebSocket.CONNECTING;
    public static readonly OPEN = ReconnectingWebSocket.OPEN;
    public static readonly CLOSING = ReconnectingWebSocket.CLOSING;
    public static readonly CLOSED = ReconnectingWebSocket.CLOSED;

    public readonly CONNECTING: typeof ReconnectingWebSocket.CONNECTING = ReconnectingWebSocket.CONNECTING;
    public readonly OPEN: typeof ReconnectingWebSocket.OPEN = ReconnectingWebSocket.OPEN;
    public readonly CLOSING: typeof ReconnectingWebSocket.CLOSING = ReconnectingWebSocket.CLOSING;
    public readonly CLOSED: typeof ReconnectingWebSocket.CLOSED = ReconnectingWebSocket.CLOSED;

    public onclose: ((event: websocketEvents.CloseEvent) => void) | null = null;
    public onerror: ((event: websocketEvents.ErrorEvent) => void) | null = null;
    public onmessage: ((event: MessageEvent) => void) | null = null;
    public onopen: ((event: websocketEvents.Event) => void) | null = null;

    get binaryType(): BinaryType {
        return this._binaryType;
    }

    set binaryType(value: BinaryType) {
        this._binaryType = value;
    }

    get retryCount(): number {
        return Math.max(this._retryCount, 0);
    }

    get bufferedAmount(): number {
        return this._messageQueue.reduce((acc, message) => {
            if (typeof message === "string") {
                return acc + message.length;
            }
            if (message instanceof Blob) {
                return acc + message.size;
            }
            return acc + message.byteLength;
        }, 0);
    }

    get extensions(): string {
        return "";
    }

    get protocol(): string {
        return this._request.protocols[0] ?? "";
    }

    get readyState(): ReconnectingWebSocket.ReadyState {
        return this._readyState;
    }

    get url(): string {
        return this._request.url;
    }

    public close(code = 1000, reason?: string): void {
        this._closeCalled = true;
        this._shouldReconnect = false;
        this._clearConnectTimeout();
        this._clearUptimeTimeout();
        this._notifyOpenWaiters();
        this._readyState = ReconnectingWebSocket.ReadyState.CLOSING;

        const transport = this._transport;
        this._transport = undefined;
        this._setTransportHandle(undefined);

        if (!transport) {
            this._readyState = ReconnectingWebSocket.ReadyState.CLOSED;
            return;
        }

        void transport.close(code, reason);
        this._readyState = ReconnectingWebSocket.ReadyState.CLOSED;
    }

    public reconnect(code?: number, reason?: string): void {
        this._shouldReconnect = true;
        this._closeCalled = false;
        this._terminalMessageSent = false;
        this._retryCount = -1;
        this._clearUptimeTimeout();
        this._readyState = ReconnectingWebSocket.ReadyState.CONNECTING;

        const transport = this._transport;
        this._transport = undefined;
        this._setTransportHandle(undefined);

        if (transport) {
            void transport.close(code, reason);
        }

        void this._connect();
    }

    public send(data: DeepgramTransportMessage): void {
        const transport = this._transport;
        if (transport?.isOpen()) {
            this._send(transport, data);
            return;
        }

        this._messageQueue.push(data);
    }

    public addEventListener<T extends keyof websocketEvents.WebSocketEventListenerMap>(
        type: T,
        listener: websocketEvents.WebSocketEventListenerMap[T],
    ): void {
        if (this._listeners[type]) {
            (this._listeners[type] as Array<websocketEvents.WebSocketEventListenerMap[T]>).push(listener);
        }
    }

    public hasEventListener<T extends keyof websocketEvents.WebSocketEventListenerMap>(
        type: T,
        listener: websocketEvents.WebSocketEventListenerMap[T],
    ): boolean {
        return this._listeners[type]?.includes(listener as never) ?? false;
    }

    public dispatchEvent(event: websocketEvents.Event): boolean {
        const listeners = this._listeners[event.type as keyof websocketEvents.WebSocketEventListenerMap];

        if (listeners) {
            for (const listener of listeners) {
                this._callEventListener(event as never, listener as never);
            }
        }

        return true;
    }

    public removeEventListener<T extends keyof websocketEvents.WebSocketEventListenerMap>(
        type: T,
        listener: websocketEvents.WebSocketEventListenerMap[T],
    ): void {
        if (this._listeners[type]) {
            this._listeners[type] = this._listeners[type].filter((registered) => registered !== listener) as never;
        }
    }

    /** Mirrors `ReconnectingWebSocket.waitForOpen()`, which the generated sockets delegate to. */
    public waitForOpen(): Promise<void> {
        if (this._readyState === ReconnectingWebSocket.ReadyState.OPEN) {
            return Promise.resolve();
        }
        if (this._willNotOpen()) {
            return Promise.reject(new Error("WebSocket closed before the connection was opened"));
        }
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                this._openWaiters.delete(check);
                this.removeEventListener("open", onOpen);
                this.removeEventListener("error", onError);
                this.removeEventListener("close", check);
            };
            const onOpen = () => {
                cleanup();
                resolve();
            };
            const onError = (event: websocketEvents.ErrorEvent) => {
                cleanup();
                reject(event);
            };
            // Deferred so that a reconnect triggered by the same close is accounted for first.
            const check = () => {
                queueMicrotask(() => {
                    if (this._openWaiters.has(check) && this._willNotOpen()) {
                        cleanup();
                        reject(new Error("WebSocket closed before the connection was opened"));
                    }
                });
            };
            this._openWaiters.add(check);
            this.addEventListener("open", onOpen);
            this.addEventListener("error", onError);
            this.addEventListener("close", check);
        });
    }

    private _willNotOpen(): boolean {
        return (
            this._closeCalled ||
            this._request.abortSignal?.aborted === true ||
            this._readyState === ReconnectingWebSocket.ReadyState.CLOSED
        );
    }

    private _notifyOpenWaiters(): void {
        for (const waiter of [...this._openWaiters]) {
            waiter();
        }
    }

    private _debug(...args: unknown[]): void {
        if (this._request.debug) {
            // biome-ignore lint/suspicious/noConsole: transport debug logging mirrors websocket debug logging
            console.log.apply(console, ["DG-TRANSPORT>", ...args]);
        }
    }

    private _handleAbort = () => {
        if (this._closeCalled) {
            return;
        }

        this._debug("abort signal fired");
        this._closeCalled = true;
        this._shouldReconnect = false;
        this._clearConnectTimeout();
        this._clearUptimeTimeout();

        const transport = this._transport;
        this._transport = undefined;
        this._setTransportHandle(undefined);

        if (transport) {
            void transport.close(1000, "aborted");
        }

        this._readyState = ReconnectingWebSocket.ReadyState.CLOSED;
        this._emitClose(1000, "aborted");
    };

    private async _connect(): Promise<void> {
        if (this._connectLock || !this._shouldReconnect || this._request.abortSignal?.aborted) {
            return;
        }

        // When wrapper-level reconnect is disabled, allow only the initial
        // attempt (_retryCount starts at -1 and increments to 0 on first
        // _connect). Any subsequent re-entry from _handleError must short out
        // so the transport's own retry logic is the single source of truth.
        if (!this._reconnect && this._retryCount >= 0) {
            this._debug("reconnect disabled, skipping retry");
            return;
        }

        if (this._retryCount >= this._request.reconnectAttempts) {
            this._debug("max retries reached", this._retryCount, ">=", this._request.reconnectAttempts);
            return;
        }

        this._connectLock = true;
        this._retryCount++;
        this._readyState = ReconnectingWebSocket.ReadyState.CONNECTING;
        this._clearConnectTimeout();

        try {
            const transport = await this._factory(this._request.url, this._request.headers, this._request);

            if (this._closeCalled || this._request.abortSignal?.aborted) {
                this._connectLock = false;
                await transport.close(1000, "aborted");
                return;
            }

            this._transport = transport;
            this._setTransportHandle(transport);
            this._bindTransport(transport);
            this._armConnectTimeout();
            this._connectLock = false;

            if (transport.isOpen()) {
                this._handleOpen(transport);
            }
        } catch (error) {
            this._connectLock = false;
            this._handleError(error instanceof Error ? error : new Error(String(error)));
        }
    }

    private _bindTransport(transport: DeepgramTransport): void {
        transport.onOpen(() => {
            if (this._transport !== transport) {
                return;
            }

            this._handleOpen(transport);
        });

        transport.onMessage((message) => {
            if (this._transport !== transport) {
                return;
            }

            this._handleMessage(message);
        });

        transport.onError((error) => {
            if (this._transport !== transport) {
                return;
            }

            this._handleError(error);
        });

        transport.onClose((event) => {
            if (this._transport !== transport) {
                return;
            }

            this._handleClose(event.code ?? 1000, event.reason ?? "");
        });
    }

    private _armConnectTimeout(): void {
        const timeoutMs =
            this._request.connectionTimeoutInSeconds != null
                ? this._request.connectionTimeoutInSeconds * 1000
                : DEFAULT_CONNECTION_TIMEOUT_MS;

        this._connectTimeout = setTimeout(() => {
            this._handleError(new Error("TIMEOUT"));
        }, timeoutMs);
    }

    private _clearConnectTimeout(): void {
        if (this._connectTimeout != null) {
            clearTimeout(this._connectTimeout);
            this._connectTimeout = undefined;
        }
    }

    private _clearUptimeTimeout(): void {
        if (this._uptimeTimeout != null) {
            clearTimeout(this._uptimeTimeout);
            this._uptimeTimeout = undefined;
        }
    }

    private _handleOpen(transport: DeepgramTransport): void {
        if (this._transport !== transport || this._readyState === ReconnectingWebSocket.ReadyState.OPEN) {
            return;
        }

        this._debug("open event");
        this._clearConnectTimeout();
        this._readyState = ReconnectingWebSocket.ReadyState.OPEN;
        this._terminalMessageSent = false;
        this._clearUptimeTimeout();
        this._uptimeTimeout = setTimeout(() => {
            if (this._transport === transport && this._readyState === ReconnectingWebSocket.ReadyState.OPEN) {
                this._retryCount = 0;
            }
        }, DEFAULT_MIN_UPTIME_MS);

        const queued = [...this._messageQueue];
        this._messageQueue = [];
        for (const message of queued) {
            this._send(transport, message);
        }

        const event = new websocketEvents.Event("open", this);
        if (this.onopen) {
            this.onopen(event);
        }
        this._listeners.open.forEach((listener) => this._callEventListener(event, listener));
    }

    private _handleMessage(message: DeepgramTransportMessage): void {
        const event = { type: "message", data: message, target: this } as unknown as MessageEvent;

        if (this.onmessage) {
            this.onmessage(event);
        }
        this._listeners.message.forEach((listener) => this._callEventListener(event, listener));
    }

    private _send(transport: DeepgramTransport, data: DeepgramTransportMessage): void {
        const terminalMessage = isTerminalClientMessage(data);
        if (terminalMessage) {
            // A synchronous transport can close from send(), so record intent first.
            this._terminalMessageSent = true;
        }

        let result: void | Promise<void>;
        try {
            result = transport.send(data);
        } catch (error) {
            if (terminalMessage && this._transport === transport) {
                this._terminalMessageSent = false;
            }
            throw error;
        }

        if (!terminalMessage) {
            return;
        }

        if (result instanceof Promise) {
            void result.then(undefined, (error) => {
                if (this._transport === transport) {
                    this._terminalMessageSent = false;
                }
                this._debug("terminal message failed to send", error);
            });
        }
    }

    private _handleError(error: Error): void {
        this._debug("error event", error.message);
        this._clearConnectTimeout();
        this._clearUptimeTimeout();
        this._readyState = ReconnectingWebSocket.ReadyState.CLOSED;

        const event = new websocketEvents.ErrorEvent(error, this);
        if (this.onerror) {
            this.onerror(event);
        }
        this._listeners.error.forEach((listener) => this._callEventListener(event, listener));

        const transport = this._transport;
        this._transport = undefined;
        this._setTransportHandle(undefined);

        if (transport) {
            void transport.close(1011, error.message);
        }

        if (this._shouldReconnect && !this._closeCalled) {
            void this._connect();
        }
    }

    private _handleClose(code: number, reason: string): void {
        this._debug("close event", code, reason);
        this._clearConnectTimeout();
        this._clearUptimeTimeout();
        this._transport = undefined;
        this._readyState = ReconnectingWebSocket.ReadyState.CLOSED;
        this._setTransportHandle(undefined);

        let shouldReconnect = code !== 1000;
        if (this._shouldReconnectAfterClose) {
            try {
                shouldReconnect = this._shouldReconnectAfterClose(new websocketEvents.CloseEvent(code, reason, this));
            } catch (error) {
                this._debug("shouldReconnect threw, treating close as terminal", error);
                shouldReconnect = false;
            }
        }
        // A caller-provided policy takes precedence. The CloseStream behavior is
        // the default for custom transports because it is protocol-specific.
        if (
            !shouldReconnect ||
            (this._shouldReconnectAfterClose == null && this._terminalMessageSent && code === 1005)
        ) {
            this._shouldReconnect = false;
        }

        this._terminalMessageSent = false;
        this._emitClose(code, reason);

        if (this._shouldReconnect && !this._closeCalled) {
            void this._connect();
        }
    }

    private _emitClose(code: number, reason: string): void {
        const event = new websocketEvents.CloseEvent(code, reason, this);

        if (this.onclose) {
            this.onclose(event);
        }
        this._listeners.close.forEach((listener) => this._callEventListener(event, listener));
    }

    private _setTransportHandle(transport: DeepgramTransport | undefined): void {
        if (!transport) {
            this._ws = undefined;
            return;
        }

        this._ws = {
            OPEN: this.OPEN,
            get readyState() {
                return transport.isOpen()
                    ? ReconnectingWebSocket.ReadyState.OPEN
                    : ReconnectingWebSocket.ReadyState.CLOSED;
            },
            ping: transport.ping
                ? (data?: string | ArrayBuffer | Blob | ArrayBufferView) => {
                      void transport.ping?.(data);
                  }
                : undefined,
        };
    }

    private _callEventListener<T extends keyof websocketEvents.WebSocketEventListenerMap>(
        event: websocketEvents.WebSocketEventMap[T],
        listener: websocketEvents.WebSocketEventListenerMap[T],
    ): void {
        if (typeof listener === "object" && listener && "handleEvent" in listener) {
            (listener as { handleEvent: (event: websocketEvents.WebSocketEventMap[T]) => void }).handleEvent(event);
        } else {
            (listener as (event: websocketEvents.WebSocketEventMap[T]) => void)(event);
        }
    }
}

function isTerminalClientMessage(data: DeepgramTransportMessage): boolean {
    if (typeof data !== "string") {
        return false;
    }

    try {
        const type = (JSON.parse(data) as { type?: unknown }).type;
        return type === "CloseStream" || type === "Close";
    } catch {
        return false;
    }
}

/**
 * Helper function to get WebSocket class and handle headers/protocols based on runtime.
 * In Node.js, use the 'ws' library which supports headers.
 * In browser, use Sec-WebSocket-Protocol for authentication since headers aren't supported.
 */
function getWebSocketOptions(
    headers: Record<string, unknown>,
    requestedProtocols: string[],
    agent?: HttpAgent,
): {
    WebSocket?: any;
    headers?: Record<string, unknown>;
    protocols?: string[];
} {
    const options: { WebSocket?: any; headers?: Record<string, unknown>; protocols?: string[] } = {};

    // Check if we're in a browser environment (browser or web-worker)
    const isBrowser = RUNTIME.type === "browser" || RUNTIME.type === "web-worker";

    // Extract session ID header
    const sessionIdHeader = headers["x-deepgram-session-id"] || headers["X-Deepgram-Session-Id"];

    // In Node.js, ensure we use the 'ws' library which supports headers
    if (RUNTIME.type === "node" && NodeWebSocket) {
        options.WebSocket = agent ? createAgentInjectingWebSocket(NodeWebSocket, agent) : NodeWebSocket;
        options.headers = headers;
        if (requestedProtocols.length > 0) {
            options.protocols = requestedProtocols;
        }
    } else if (isBrowser) {
        // In browser, native WebSocket doesn't support custom headers
        // Extract Authorization header and use Sec-WebSocket-Protocol instead
        const authHeader = headers.Authorization || headers.authorization;
        const browserHeaders: Record<string, unknown> = { ...headers };

        // Remove Authorization and session ID from headers since they won't work in browser
        delete browserHeaders.Authorization;
        delete browserHeaders.authorization;
        delete browserHeaders["x-deepgram-session-id"];
        delete browserHeaders["X-Deepgram-Session-Id"];

        options.headers = browserHeaders;

        // Build protocols array for browser WebSocket
        const protocols = [...requestedProtocols];

        // If we have an Authorization header, extract the token and format as protocols
        // Deepgram expects:
        // - For API keys: Sec-WebSocket-Protocol: token,API_KEY_GOES_HERE
        // - For Bearer tokens: Sec-WebSocket-Protocol: bearer,TOKEN_GOES_HERE
        // The comma separates multiple protocols, so we pass them as an array
        if (authHeader && typeof authHeader === "string") {
            if (authHeader.startsWith("Token ")) {
                // API key: "Token API_KEY" -> ["token", "API_KEY"]
                const apiKey = authHeader.substring(6); // Remove "Token " prefix
                protocols.push("token", apiKey);
            } else if (authHeader.startsWith("Bearer ")) {
                // Access token: "Bearer TOKEN" -> ["bearer", "TOKEN"]
                const token = authHeader.substring(7); // Remove "Bearer " prefix
                protocols.push("bearer", token);
            } else {
                // Fallback: use the entire header value if it doesn't match expected format
                protocols.push(authHeader);
            }
        }

        // Add session ID as a protocol for browser WebSocket
        if (sessionIdHeader && typeof sessionIdHeader === "string") {
            protocols.push("x-deepgram-session-id", sessionIdHeader);
        }

        if (protocols.length > 0) {
            options.protocols = protocols;
        }
    } else {
        // Fallback for other environments
        options.headers = headers;
        if (requestedProtocols.length > 0) {
            options.protocols = requestedProtocols;
        }
    }

    return options;
}

/**
 * Helper function to setup binary-aware message handling for WebSocket sockets.
 * Handles both text (JSON) and binary messages correctly.
 */
function setupBinaryHandling(
    socket: ReconnectingWebSocket,
    eventHandlers: { message: Array<(data: unknown) => void> },
): (event: MessageEvent) => void {
    const dispatchMessage = (message: unknown): void => {
        for (const handler of [...eventHandlers.message]) {
            try {
                handler(message);
            } catch (error) {
                // Keep an application callback from starving async iteration.
                // biome-ignore lint/suspicious/noConsole: surface user callback failures without stopping other handlers
                console.error("Deepgram WebSocket message handler failed", error);
            }
        }
    };

    const binaryAwareHandler = (event: MessageEvent) => {
        // Handle both text (JSON) and binary messages
        if (typeof event.data === "string") {
            try {
                const data = fromJson(event.data);
                dispatchMessage(data);
            } catch {
                // If JSON parsing fails, pass the raw string
                dispatchMessage(event.data);
            }
        } else if (event.data instanceof Blob) {
            // Already a Blob - pass through as-is.
            dispatchMessage(event.data);
        } else {
            // Binary arrives as an ArrayBuffer (the socket uses binaryType "arraybuffer").
            // Wrap it in a Blob so consumers always receive a Blob, regardless of runtime.
            dispatchMessage(new Blob([event.data as BlobPart]));
        }
    };

    // Remove the original handler and add our binary-aware one
    const socketAny = socket as any;
    if (socketAny._listeners?.message) {
        // Remove all message listeners except SDK-internal ones that must survive (the idle-timeout
        // reconnect policy, attached in createWebSocketConnection before this runs).
        [...socketAny._listeners.message].forEach((listener: any) => {
            if (listener?.[RETAINED_MESSAGE_LISTENER] !== true) {
                socket.removeEventListener("message", listener);
            }
        });
    }

    // Add our binary-aware handler
    socket.addEventListener("message", binaryAwareHandler);

    return binaryAwareHandler;
}

/**
 * The parts of a generated socket this helper reaches into. The generated classes keep
 * `eventHandlers` protected, so it is described structurally rather than widened to `any`.
 */
interface SocketInternals {
    socket: ReconnectingWebSocket;
    eventHandlers: {
        message: Array<(message: unknown) => void>;
        close: Array<(event: unknown) => void>;
        error: Array<(error: Error) => void>;
    };
    on: (event: string, callback: unknown) => void;
    close: () => void;
    [Symbol.asyncIterator]?: () => AsyncIterableIterator<unknown>;
}

/**
 * Per-socket state backing `for await`.
 *
 * Messages are queued only once iteration has actually started. A caller who uses
 * `on("message", ...)` and never iterates would otherwise accumulate every message
 * for the life of the connection.
 */
interface AsyncIterationState {
    queue: Array<{ message: unknown; byteLength: number }>;
    queuedBytes: number;
    waiting: Array<{
        resolve: (result: IteratorResult<unknown>) => void;
        reject: (error: Error) => void;
    }>;
    started: boolean;
    activeIterator: boolean;
    ended: boolean;
    failure?: Error;
}

const MAX_ASYNC_ITERATOR_QUEUE_MESSAGES = 1000;
const MAX_ASYNC_ITERATOR_QUEUE_BYTES = 16 * 1024 * 1024;

function estimateMessageByteLength(message: unknown): number {
    if (typeof message === "string") {
        return new TextEncoder().encode(message).byteLength;
    }
    if (message instanceof Blob) {
        return message.size;
    }
    if (message instanceof ArrayBuffer || ArrayBuffer.isView(message)) {
        return message.byteLength;
    }
    return new TextEncoder().encode(String(JSON.stringify(message))).byteLength;
}

/**
 * Adds `for await` support to a generated socket, alongside the existing callback API.
 *
 * Public `on()` retains v5 replacement semantics. Iteration keeps its own handler in the
 * generated handler array so callbacks and iteration continue receiving every message.
 */
function installAsyncIteration(socket: object): void {
    const internals = socket as unknown as SocketInternals;
    const handlers = internals.eventHandlers;

    const state: AsyncIterationState = {
        queue: [],
        queuedBytes: 0,
        waiting: [],
        started: false,
        activeIterator: false,
        ended: false,
    };

    const handOff = (result: IteratorResult<unknown>): boolean => {
        const next = state.waiting.shift();
        if (!next) {
            return false;
        }
        next.resolve(result);
        return true;
    };

    const finish = (): void => {
        state.ended = true;
        state.activeIterator = false;
        while (state.waiting.length > 0) {
            state.waiting.shift()?.resolve({ value: undefined, done: true });
        }
    };

    const fail = (error: Error): void => {
        state.ended = true;
        state.activeIterator = false;
        state.queue = [];
        state.queuedBytes = 0;
        state.failure = error;
        while (state.waiting.length > 0) {
            state.waiting.shift()?.reject(error);
        }
    };

    const reconnectPending = (): boolean => {
        // Both supported WebSocket implementations set this lock before they
        // dispatch a recoverable close to generated socket handlers.
        const reconnectState = internals.socket as unknown as {
            _connectLock?: boolean;
            _shouldReconnect?: boolean;
            _retryCount?: number;
            _options?: { maxRetries?: number };
        };
        const maxRetries = reconnectState._options?.maxRetries ?? Infinity;
        return (
            reconnectState._connectLock === true &&
            reconnectState._shouldReconnect === true &&
            (reconnectState._retryCount ?? maxRetries) < maxRetries
        );
    };

    const iterationHandlers = {
        message: (message: unknown) => {
            if (state.started && !state.ended && !handOff({ value: message, done: false })) {
                const byteLength = estimateMessageByteLength(message);
                if (
                    state.queue.length >= MAX_ASYNC_ITERATOR_QUEUE_MESSAGES ||
                    state.queuedBytes + byteLength > MAX_ASYNC_ITERATOR_QUEUE_BYTES
                ) {
                    const error = new Error(
                        "Async iterator buffer overflow; consume messages faster or use callbacks.",
                    );
                    fail(error);
                    try {
                        internals.close();
                    } catch {
                        // Already closed.
                    }
                } else {
                    state.queue.push({ message, byteLength });
                    state.queuedBytes += byteLength;
                }
            }
        },
        close: () => {
            // The core socket emits a close before an associated error, and it
            // starts reconnecting before exposing a recoverable close to callers.
            queueMicrotask(() => {
                if (!state.ended && !reconnectPending()) {
                    finish();
                }
            });
        },
        error: (error: Error) => {
            if (!state.ended) {
                fail(error);
            }
        },
    };

    handlers.message.push(iterationHandlers.message);
    handlers.close.push(iterationHandlers.close);
    handlers.error.push(iterationHandlers.error);

    const originalOn = internals.on.bind(socket);
    internals.on = (event: string, callback: unknown): void => {
        if (event === "message" || event === "close" || event === "error") {
            const handler = iterationHandlers[event];
            const userHandlers = handlers[event];
            if (callback == null) {
                userHandlers.splice(0, userHandlers.length, handler as never);
            } else {
                userHandlers.splice(0, userHandlers.length, handler as never, callback as never);
            }
            return;
        }
        originalOn(event, callback);
    };

    internals[Symbol.asyncIterator] = (): AsyncIterableIterator<unknown> => {
        if (state.activeIterator) {
            throw new Error("Only one async iterator can consume a streaming socket at a time.");
        }
        state.started = true;
        state.activeIterator = !state.ended;
        const iterator: AsyncIterableIterator<unknown> = {
            [Symbol.asyncIterator]() {
                return this;
            },
            next(): Promise<IteratorResult<unknown>> {
                if (state.queue.length > 0) {
                    const message = state.queue.shift();
                    if (message) {
                        state.queuedBytes -= message.byteLength;
                        return Promise.resolve({ value: message.message, done: false });
                    }
                }
                if (state.failure !== undefined) {
                    const failure = state.failure;
                    state.failure = undefined;
                    return Promise.reject(failure);
                }
                if (state.ended) {
                    return Promise.resolve({ value: undefined, done: true });
                }
                return new Promise<IteratorResult<unknown>>((resolve, reject) => {
                    state.waiting.push({ resolve, reject });
                });
            },
            return(value?: unknown): Promise<IteratorResult<unknown>> {
                // Breaking out of a for-await tears the connection down, matching the Python SDK.
                finish();
                state.queue.length = 0;
                state.queuedBytes = 0;
                try {
                    internals.close();
                } catch {
                    // Already closed.
                }
                return Promise.resolve({ value, done: true } as IteratorResult<unknown>);
            },
        };
        return iterator;
    };
}

/**
 * Helper to prevent duplicate event listeners on WebSocket connections.
 * This removes all event listeners that were registered by the auto-generated
 * Socket class constructor, preventing duplicate event firing when connect() is called.
 */
function preventDuplicateEventListeners(
    socket: ReconnectingWebSocket,
    handlers: {
        handleOpen?: () => void;
        handleMessage?: (event: any) => void;
        handleClose?: (event: any) => void;
        handleError?: (event: any) => void;
    },
) {
    // Remove the handlers that were added by the auto-generated constructor
    if (handlers.handleOpen) {
        socket.removeEventListener("open", handlers.handleOpen);
    }
    if (handlers.handleMessage) {
        socket.removeEventListener("message", handlers.handleMessage);
    }
    if (handlers.handleClose) {
        socket.removeEventListener("close", handlers.handleClose);
    }
    if (handlers.handleError) {
        socket.removeEventListener("error", handlers.handleError);
    }
}

/**
 * Helper function to reset socket connection state before connecting.
 * Ensures _connectLock is reset if the socket is in CLOSED state.
 */
function resetSocketConnectionState(socket: ReconnectingWebSocket): void {
    if (socket.readyState === socket.CLOSED) {
        // Force a fresh reconnect to ensure _connectLock is reset
        (socket as any)._connectLock = false;
        (socket as any)._shouldReconnect = true;
    }
}

// Runs once when this module is imported, not per socket. Node 18.0 to 18.17 and older browsers
// lack the standard disposal symbols, so the `[Symbol.dispose]` methods below would otherwise be
// keyed on `undefined`.
// Same fallback TypeScript's and core-js's `using` helpers use.
const symbolCtor = Symbol as { dispose?: symbol; asyncDispose?: symbol };
if (typeof symbolCtor.dispose !== "symbol") {
    Object.defineProperty(Symbol, "dispose", {
        value: Symbol.for("Symbol.dispose"),
        configurable: true,
        writable: true,
    });
}
if (typeof symbolCtor.asyncDispose !== "symbol") {
    Object.defineProperty(Symbol, "asyncDispose", {
        value: Symbol.for("Symbol.asyncDispose"),
        configurable: true,
        writable: true,
    });
}

/**
 * Idempotency guard for the wrapped sockets' close().
 *
 * The generated `Socket.close()` synchronously re-fires the registered `close`
 * event handler (via `handleClose({ code: 1000 })`). A `close` handler that
 * calls `close()` again — an idiomatic cleanup pattern — would otherwise recurse
 * infinitely and throw `RangeError: Maximum call stack size exceeded`, which
 * surfaces as an unhandled promise rejection Node's own tracker cannot format
 * ("Exception in PromiseRejectCallback"). This affects every streaming socket.
 *
 * We fix it at the wrapper layer (rather than freezing all 5 generated
 * `Socket.ts` files): tracking closed instances in a WeakSet lets each
 * `Wrapped…Socket` share one guard with no per-class field. `closeOnce()`
 * no-ops on re-entry so the recursive cycle terminates after a single close
 * notification, and each wrapper's `connect()` calls `armCloseGuard()` so a
 * reconnected socket can be closed again.
 */
const closedSockets = new WeakSet<object>();
function closeOnce(self: object, doClose: () => void): void {
    if (closedSockets.has(self)) {
        return;
    }
    closedSockets.add(self);
    doClose();
}
function armCloseGuard(self: object): void {
    closedSockets.delete(self);
}

/**
 * Helper function to create a WebSocket connection with common setup logic.
 * Handles authentication, header merging, and WebSocket configuration.
 * This reduces duplication across all Wrapped*Client classes.
 */
async function createWebSocketConnection({
    options,
    urlPath,
    environmentKey,
    queryParams,
    protocols,
    service,
    headers,
    debug,
    reconnectAttempts,
    connectionTimeoutInSeconds,
    abortSignal,
    shouldReconnect,
    baseShouldReconnect,
    agent,
}: {
    options: DeepgramClient.Options;
    urlPath: string;
    environmentKey: "agent" | "production";
    queryParams: Record<string, unknown>;
    protocols?: string | string[];
    service: DeepgramTransportRequest["service"];
    headers?: Record<string, unknown>;
    debug?: boolean;
    reconnectAttempts?: number;
    connectionTimeoutInSeconds?: number;
    abortSignal?: AbortSignal;
    /** Caller-supplied policy. Replaces every SDK default, including the idle-timeout policy. */
    shouldReconnect?: (event: websocketEvents.CloseEvent) => boolean;
    /**
     * SDK wrapper default for native sockets, applied after the idle-timeout policy when the caller
     * supplied none. Ignored for custom transports.
     */
    baseShouldReconnect?: (event: websocketEvents.CloseEvent) => boolean;
    agent?: HttpAgent;
}): Promise<ReconnectingWebSocket> {
    // Ensure ws is loaded for Node.js environments (no-op after first call)
    await loadNodeWebSocket();

    // Get the appropriate base URL for the environment before resolving auth. A client-level
    // baseUrl overrides both REST and streaming endpoints; otherwise streams use their own
    // production or agent URL from the configured environment.
    const baseUrl = await resolveWebSocketBaseUrl(options, environmentKey);

    // Get Authorization from authProvider (cast to any to access internal property).
    // The target endpoint lets its missing-key guidance distinguish a self-hosted stream from
    // a hosted REST base URL (and vice versa).
    const authRequest = await (options as any).authProvider?.getAuthRequest({ targetBaseUrl: baseUrl });

    // Merge headers from options (which includes session ID), auth headers, and request headers
    const mergedHeaders = mergeHeaders(options.headers ?? {}, authRequest?.headers ?? {}, headers);

    // Resolve any Suppliers in headers to actual values
    const _headers = await resolveHeaders(mergedHeaders);
    const normalizedProtocols = normalizeProtocols(protocols);

    const url = toWebSocketUrl(core.url.join(baseUrl, urlPath));
    const fullUrl = buildWebSocketUrl(url, queryParams);
    const transportFactory = getTransportFactory(options);
    const reconnect = getReconnect(options);

    if (transportFactory) {
        const request: DeepgramTransportRequest = {
            url: fullUrl,
            headers: stringifyHeaders(_headers),
            protocols: normalizedProtocols,
            path: urlPath,
            service,
            queryParams,
            debug: debug ?? false,
            reconnectAttempts: reconnectAttempts ?? 30,
            connectionTimeoutInSeconds,
            abortSignal,
        };

        return new TransportWebSocketAdapter({
            factory: transportFactory,
            request,
            startClosed: true,
            reconnect,
            shouldReconnect,
        }) as unknown as ReconnectingWebSocket;
    }

    // A per-connection agent overrides the client default. Custom transports
    // return above because they own their networking configuration.
    const effectiveAgent = agent ?? getAgent(options);
    const wsOptions = getWebSocketOptions(_headers, normalizedProtocols, effectiveAgent);

    // A caller-supplied shouldReconnect owns the policy. Otherwise stop reconnecting after the
    // server's idle timeout. Native path only: custom transports already default reconnect to
    // false, and the transport adapter has its own close handling when no policy is supplied.
    const idleTimeoutState = { idleTimedOut: false };
    const effectiveShouldReconnect =
        shouldReconnect ?? createIdleTimeoutShouldReconnect(idleTimeoutState, baseShouldReconnect);

    // Create and return the ReconnectingWebSocket
    const socket = new ReconnectingWebSocket({
        url,
        protocols: wsOptions.protocols ?? [],
        queryParameters: queryParams,
        headers: wsOptions.headers,
        options: {
            WebSocket: wsOptions.WebSocket,
            debug: debug ?? false,
            maxRetries: reconnectAttempts ?? 30,
            startClosed: true,
            connectionTimeout:
                connectionTimeoutInSeconds != null ? connectionTimeoutInSeconds * 1000 : DEFAULT_CONNECTION_TIMEOUT_MS,
            shouldReconnect: effectiveShouldReconnect,
        },
        abortSignal,
    });
    if (shouldReconnect == null) {
        attachIdleTimeoutReconnectPolicy(socket, idleTimeoutState);
    }

    // Use the "arraybuffer" binaryType: some runtimes reject "blob" and throw when the socket
    // opens. Set here (not in the generated core socket) so it survives regeneration; the
    // socket is startClosed, so this applies before the underlying socket is created. Inbound
    // binary is wrapped back into a Blob in setupBinaryHandling to keep the payload type
    // consistent for consumers.
    socket.binaryType = "arraybuffer";
    return socket;
}

/**
 * Wrapper for Agent V1Client that overrides connect to use custom websocket.
 *
 * This wrapper ensures that the connect() method uses our custom ReconnectingWebSocket
 * implementation instead of any auto-generated WebSocket handling. This guarantees
 * consistent behavior across Fern regenerations and allows us to customize
 * connection setup, authentication, and header handling.
 */
class WrappedAgentV1Client extends AgentV1Client {
    public async connect(args: AgentV1ConnectionArgs = {}): Promise<AsyncIterableAgentV1Socket> {
        const {
            headers,
            protocols,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        } = args;

        const socket = await createWebSocketConnection({
            options: this._options,
            urlPath: "/v1/agent/converse",
            environmentKey: "agent",
            queryParams: buildQueryParams(args as Record<string, unknown>),
            protocols,
            service: "agent.v1",
            headers,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        });

        return new WrappedAgentV1Socket({ socket });
    }

    /**
     * Creates a WebSocket connection object without actually connecting.
     * This is an alias for connect() with clearer naming - the returned socket
     * is not connected until you call socket.connect().
     *
     * Usage:
     * ```typescript
     * const socket = await client.agent.v1.createConnection();
     * socket.on('open', () => console.log('Connected!'));
     * socket.on('message', (msg) => console.log('Message:', msg));
     * socket.connect(); // Actually initiates the connection
     * ```
     */
    public async createConnection(args: AgentV1ConnectionArgs = {}): Promise<AsyncIterableAgentV1Socket> {
        return this.connect(args);
    }
}

/**
 * Wrapper for Agent V1Socket that handles binary messages correctly.
 *
 * This wrapper ensures that both text (JSON) and binary WebSocket messages are
 * handled properly. The auto-generated socket class may not handle binary data
 * correctly, so we override the message handling to support both formats.
 * This is critical for audio and other binary data streaming.
 */
class WrappedAgentV1Socket extends AgentV1Socket {
    private binaryAwareHandler?: (event: MessageEvent) => void;

    // Installed on the instance by installAsyncIteration() in the constructor.
    public declare [Symbol.asyncIterator]: () => AsyncIterableIterator<AgentV1SocketMessage>;

    constructor(args: AgentV1Socket.Args) {
        super(args);
        this.setupBinaryHandling();
        installAsyncIteration(this);
    }

    private setupBinaryHandling() {
        this.binaryAwareHandler = setupBinaryHandling(this.socket, (this as any).eventHandlers);
    }

    public close(): void {
        // Guard against the generated close() re-entering through its synchronous
        // handleClose() → user `close` handler → close() cycle (stack overflow).
        closeOnce(this, () => super.close());
    }

    public [Symbol.dispose](): void {
        this.close();
    }

    public [Symbol.asyncDispose](): Promise<void> {
        this.close();
        return Promise.resolve();
    }

    public connect(): WrappedAgentV1Socket {
        // Arm the close() idempotency guard so a reconnected socket can close again.
        armCloseGuard(this);

        // Remove duplicate listeners before calling super.connect()
        const socketAny = this as any;
        preventDuplicateEventListeners(this.socket, {
            handleOpen: socketAny.handleOpen,
            handleMessage: socketAny.handleMessage,
            handleClose: socketAny.handleClose,
            handleError: socketAny.handleError,
        });

        resetSocketConnectionState(this.socket);
        super.connect();
        // Re-setup binary handling in case connect() re-registered handlers
        this.setupBinaryHandling();
        return this;
    }
}

/**
 * Wrapper for Listen V1Client that overrides connect to use custom websocket.
 *
 * This wrapper ensures that the connect() method uses our custom ReconnectingWebSocket
 * implementation instead of any auto-generated WebSocket handling. This guarantees
 * consistent behavior across Fern regenerations and allows us to customize
 * connection setup, authentication, and header handling.
 */
class WrappedListenV1Client extends ListenV1Client {
    public async connect(args: ListenV1ConnectionArgs): Promise<AsyncIterableListenV1Socket> {
        if (hasUnsupportedNova3Keywords(args.model, args.keywords)) {
            throw new BadRequestError({
                err_code: "INVALID_QUERY_PARAMETER",
                err_msg: "Keywords are not supported for Nova-3. Please use `keyterm` instead.",
            });
        }

        const {
            headers,
            protocols,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        } = args;
        const socket = await createWebSocketConnection({
            options: this._options,
            urlPath: "/v1/listen",
            environmentKey: "production",
            queryParams: buildQueryParams(args as Record<string, unknown>),
            protocols,
            service: "listen.v1",
            headers,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        });

        return new WrappedListenV1Socket({ socket });
    }

    /**
     * Creates a WebSocket connection object without actually connecting.
     * This is an alias for connect() with clearer naming - the returned socket
     * is not connected until you call socket.connect().
     *
     * Usage:
     * ```typescript
     * const socket = await client.listen.v1.createConnection({ model: 'nova-3' });
     * socket.on('open', () => console.log('Connected!'));
     * socket.on('message', (msg) => console.log('Transcript:', msg));
     * socket.connect(); // Actually initiates the connection
     * ```
     */
    public async createConnection(args: ListenV1ConnectionArgs): Promise<AsyncIterableListenV1Socket> {
        return this.connect(args);
    }
}

/**
 * Wrapper for Listen V1Socket that handles binary messages correctly.
 *
 * This wrapper ensures that both text (JSON) and binary WebSocket messages are
 * handled properly. The auto-generated socket class may not handle binary data
 * correctly, so we override the message handling to support both formats.
 * This is critical for audio and other binary data streaming.
 */
class WrappedListenV1Socket extends ListenV1Socket {
    private binaryAwareHandler?: (event: MessageEvent) => void;

    // Installed on the instance by installAsyncIteration() in the constructor.
    public declare [Symbol.asyncIterator]: () => AsyncIterableIterator<ListenV1SocketMessage>;

    constructor(args: ListenV1Socket.Args) {
        super(args);
        this.setupBinaryHandling();
        installAsyncIteration(this);
    }

    private setupBinaryHandling() {
        this.binaryAwareHandler = setupBinaryHandling(this.socket, (this as any).eventHandlers);
    }

    public close(): void {
        // Guard against the generated close() re-entering through its synchronous
        // handleClose() → user `close` handler → close() cycle (stack overflow).
        closeOnce(this, () => super.close());
    }

    public [Symbol.dispose](): void {
        this.close();
    }

    public [Symbol.asyncDispose](): Promise<void> {
        this.close();
        return Promise.resolve();
    }

    public connect(): WrappedListenV1Socket {
        // Arm the close() idempotency guard so a reconnected socket can close again.
        armCloseGuard(this);

        // Remove duplicate listeners before calling super.connect()
        const socketAny = this as any;
        preventDuplicateEventListeners(this.socket, {
            handleOpen: socketAny.handleOpen,
            handleMessage: socketAny.handleMessage,
            handleClose: socketAny.handleClose,
            handleError: socketAny.handleError,
        });

        resetSocketConnectionState(this.socket);
        super.connect();
        this.setupBinaryHandling();
        return this;
    }
}

/**
 * Wrapper for Listen V2Client that overrides connect to use custom websocket.
 *
 * This wrapper ensures that the connect() method uses our custom ReconnectingWebSocket
 * implementation instead of any auto-generated WebSocket handling. This guarantees
 * consistent behavior across Fern regenerations and allows us to customize
 * connection setup, authentication, and header handling.
 */
class WrappedListenV2Client extends ListenV2Client {
    public async connect(args: ListenV2ConnectionArgs): Promise<AsyncIterableListenV2Socket> {
        const {
            headers,
            protocols,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        } = args;
        let closeStreamSent = false;

        const socket = await createWebSocketConnection({
            options: this._options,
            urlPath: "/v2/listen",
            environmentKey: "production",
            queryParams: buildQueryParams(args as Record<string, unknown>),
            protocols,
            service: "listen.v2",
            headers,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            // A 1005 after CloseStream is the expected end of the stream, not a drop.
            baseShouldReconnect: (event) => !(closeStreamSent && event.code === 1005),
            agent,
        });

        return new WrappedListenV2Socket({
            socket,
            onCloseStreamSent: () => {
                closeStreamSent = true;
            },
            onConnect: () => {
                closeStreamSent = false;
            },
        });
    }

    /**
     * Creates a WebSocket connection object without actually connecting.
     * This is an alias for connect() with clearer naming - the returned socket
     * is not connected until you call socket.connect().
     *
     * Usage:
     * ```typescript
     * const socket = await client.listen.v2.createConnection({ model: 'flux-general-en' });
     * socket.on('open', () => console.log('Connected!'));
     * socket.on('message', (msg) => console.log('Transcript:', msg));
     * socket.connect(); // Actually initiates the connection
     * ```
     */
    public async createConnection(args: ListenV2ConnectionArgs): Promise<AsyncIterableListenV2Socket> {
        return this.connect(args);
    }
}

/**
 * Wrapper for Listen V2Socket that handles binary messages correctly and adds ping support.
 *
 * This wrapper ensures that both text (JSON) and binary WebSocket messages are
 * handled properly. The auto-generated socket class may not handle binary data
 * correctly, so we override the message handling to support both formats.
 * Additionally, this wrapper adds a ping() method for sending WebSocket ping
 * frames to keep connections alive (Node.js only).
 */
class WrappedListenV2Socket extends ListenV2Socket {
    private binaryAwareHandler?: (event: MessageEvent) => void;
    private readonly onCloseStreamSent: () => void;
    private readonly onConnect: () => void;

    // Installed on the instance by installAsyncIteration() in the constructor.
    public declare [Symbol.asyncIterator]: () => AsyncIterableIterator<ListenV2SocketMessage>;

    constructor(args: ListenV2Socket.Args & { onCloseStreamSent?: () => void; onConnect?: () => void }) {
        super(args);
        this.onCloseStreamSent = args.onCloseStreamSent ?? (() => {});
        this.onConnect = args.onConnect ?? (() => {});
        this.socket.addEventListener("open", this.onConnect);
        this.setupBinaryHandling();
        installAsyncIteration(this);
    }

    private setupBinaryHandling() {
        this.binaryAwareHandler = setupBinaryHandling(this.socket, (this as any).eventHandlers);
    }

    public close(): void {
        // Guard against the generated close() re-entering through its synchronous
        // handleClose() → user `close` handler → close() cycle (stack overflow).
        closeOnce(this, () => super.close());
    }

    public [Symbol.dispose](): void {
        this.close();
    }

    public [Symbol.asyncDispose](): Promise<void> {
        this.close();
        return Promise.resolve();
    }

    public sendCloseStream(message: Parameters<ListenV2Socket["sendCloseStream"]>[0]): void {
        super.sendCloseStream(message);
        this.onCloseStreamSent();
    }

    public connect(): WrappedListenV2Socket {
        this.onConnect();
        // Arm the close() idempotency guard so a reconnected socket can close again.
        armCloseGuard(this);

        // Remove duplicate listeners before calling super.connect()
        const socketAny = this as any;
        preventDuplicateEventListeners(this.socket, {
            handleOpen: socketAny.handleOpen,
            handleMessage: socketAny.handleMessage,
            handleClose: socketAny.handleClose,
            handleError: socketAny.handleError,
        });

        resetSocketConnectionState(this.socket);
        super.connect();
        this.setupBinaryHandling();
        return this;
    }

    /**
     * Send a WebSocket ping frame to keep the connection alive.
     *
     * In Node.js, this uses the native WebSocket ping() method from the 'ws' library.
     * In browsers, WebSocket ping/pong is handled automatically by the browser and
     * cannot be manually triggered, so this method will throw an error.
     *
     * @param data Optional data to send with the ping (Node.js only)
     * @throws Error if not in Node.js environment or WebSocket is not connected
     */
    public ping(data?: string | Buffer): void {
        const ws = (this.socket as any)._ws;

        if (!ws) {
            throw new Error("WebSocket is not connected. Call connect() and waitForOpen() first.");
        }

        if (ws.readyState !== ws.OPEN) {
            throw new Error("WebSocket is not in OPEN state.");
        }

        // Check if we're in Node.js and the WebSocket has a ping method (from 'ws' library)
        if (RUNTIME.type === "node" && typeof ws.ping === "function") {
            // Call the native ping method from the 'ws' library
            ws.ping(data);
        } else {
            // In browsers, WebSocket ping/pong is automatic and not exposed to JavaScript
            throw new Error(
                "WebSocket ping is not supported in browser environments. " +
                    "Browser WebSocket connections handle ping/pong automatically. " +
                    "If you need keepalive in the browser, consider sending periodic audio data or using a timer.",
            );
        }
    }
}

/**
 * Wrapper for Speak V1Client that overrides connect to use custom websocket.
 *
 * This wrapper ensures that the connect() method uses our custom ReconnectingWebSocket
 * implementation instead of any auto-generated WebSocket handling. This guarantees
 * consistent behavior across Fern regenerations and allows us to customize
 * connection setup, authentication, and header handling.
 */
class WrappedSpeakV1Client extends SpeakV1Client {
    public async connect(args: SpeakV1ConnectionArgs): Promise<AsyncIterableSpeakV1Socket> {
        const {
            headers,
            protocols,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        } = args;

        const socket = await createWebSocketConnection({
            options: this._options,
            urlPath: "/v1/speak",
            environmentKey: "production",
            queryParams: buildQueryParams(args as Record<string, unknown>),
            protocols,
            service: "speak.v1",
            headers,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        });

        return new WrappedSpeakV1Socket({ socket });
    }

    /**
     * Creates a WebSocket connection object without actually connecting.
     * This is an alias for connect() with clearer naming - the returned socket
     * is not connected until you call socket.connect().
     *
     * Usage:
     * ```typescript
     * const socket = await client.speak.v1.createConnection({ model: 'aura-asteria-en' });
     * socket.on('open', () => console.log('Connected!'));
     * socket.on('message', (audioData) => console.log('Audio received'));
     * socket.connect(); // Actually initiates the connection
     * ```
     */
    public async createConnection(args: SpeakV1ConnectionArgs): Promise<AsyncIterableSpeakV1Socket> {
        return this.connect(args);
    }
}

/**
 * Wrapper for Speak V1Socket that handles binary messages correctly.
 *
 * This wrapper ensures that both text (JSON) and binary WebSocket messages are
 * handled properly. The auto-generated socket class may not handle binary data
 * correctly, so we override the message handling to support both formats.
 * This is critical for audio and other binary data streaming.
 */
class WrappedSpeakV1Socket extends SpeakV1Socket {
    private binaryAwareHandler?: (event: MessageEvent) => void;

    // Installed on the instance by installAsyncIteration() in the constructor.
    public declare [Symbol.asyncIterator]: () => AsyncIterableIterator<SpeakV1SocketMessage>;

    constructor(args: SpeakV1Socket.Args) {
        super(args);
        // CRITICAL: Remove the autogenerated handleMessage that tries to parse EVERYTHING as JSON!
        // The autogenerated Socket class assumes all messages are text/JSON, but TTS sends binary audio.
        // We must remove that broken handler immediately after the parent constructor runs.
        const socketAny = this as any;
        if (socketAny.handleMessage) {
            this.socket.removeEventListener("message", socketAny.handleMessage);
        }
        this.setupBinaryHandling();
        installAsyncIteration(this);
    }

    private setupBinaryHandling() {
        this.binaryAwareHandler = setupBinaryHandling(this.socket, (this as any).eventHandlers);
    }

    public close(): void {
        // Guard against the generated close() re-entering through its synchronous
        // handleClose() → user `close` handler → close() cycle (stack overflow).
        closeOnce(this, () => super.close());
    }

    public [Symbol.dispose](): void {
        this.close();
    }

    public [Symbol.asyncDispose](): Promise<void> {
        this.close();
        return Promise.resolve();
    }

    public connect(): WrappedSpeakV1Socket {
        // Arm the close() idempotency guard so a reconnected socket can close again.
        armCloseGuard(this);

        // Remove duplicate listeners before calling super.connect()
        const socketAny = this as any;
        preventDuplicateEventListeners(this.socket, {
            handleOpen: socketAny.handleOpen,
            handleMessage: socketAny.handleMessage,
            handleClose: socketAny.handleClose,
            handleError: socketAny.handleError,
        });

        resetSocketConnectionState(this.socket);
        super.connect();
        this.setupBinaryHandling();
        return this;
    }
}

/**
 * Wrapper for Speak V2Client (Flux streaming TTS) that ensures the custom
 * websocket implementation is used.
 *
 * Mirrors WrappedSpeakV1Client: routes the connection through
 * createWebSocketConnection so the auth provider, session headers, custom
 * transports and wrapper-level reconnect all apply, instead of the raw
 * generated client's ReconnectingWebSocket.
 */
class WrappedSpeakV2Client extends SpeakV2Client {
    public async connect(args: SpeakV2ConnectionArgs): Promise<AsyncIterableSpeakV2Socket> {
        const {
            headers,
            protocols,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        } = args;

        const socket = await createWebSocketConnection({
            options: this._options,
            urlPath: "/v2/speak",
            environmentKey: "production",
            queryParams: buildQueryParams(args as Record<string, unknown>),
            protocols,
            service: "speak.v2",
            headers,
            debug,
            reconnectAttempts,
            connectionTimeoutInSeconds,
            abortSignal,
            shouldReconnect,
            agent,
        });

        return new WrappedSpeakV2Socket({ socket });
    }

    /**
     * Creates a WebSocket connection object without actually connecting.
     * This is an alias for connect() with clearer naming - the returned socket
     * is not connected until you call socket.connect().
     *
     * Usage:
     * ```typescript
     * const socket = await client.speak.v2.createConnection({ model: 'flux-alexis-en' });
     * socket.on('open', () => console.log('Connected!'));
     * socket.on('message', (audioData) => console.log('Audio received'));
     * socket.connect(); // Actually initiates the connection
     * ```
     */
    public async createConnection(args: SpeakV2ConnectionArgs): Promise<AsyncIterableSpeakV2Socket> {
        return this.connect(args);
    }
}

/**
 * Wrapper for Speak V2Socket that handles binary messages correctly.
 *
 * Like WrappedSpeakV1Socket, the autogenerated V2 socket parses every message as
 * JSON, but Flux TTS streams binary audio frames. We remove the broken JSON-only
 * handler and install a binary-aware one so both audio (binary) and control
 * messages (JSON) are delivered to `on("message")`.
 */
class WrappedSpeakV2Socket extends SpeakV2Socket {
    private binaryAwareHandler?: (event: MessageEvent) => void;

    // Installed on the instance by installAsyncIteration() in the constructor.
    public declare [Symbol.asyncIterator]: () => AsyncIterableIterator<SpeakV2SocketMessage>;

    constructor(args: SpeakV2Socket.Args) {
        super(args);
        // CRITICAL: Remove the autogenerated handleMessage that tries to parse EVERYTHING as JSON!
        // The autogenerated Socket class assumes all messages are text/JSON, but Flux TTS sends binary audio.
        // We must remove that broken handler immediately after the parent constructor runs.
        const socketAny = this as any;
        if (socketAny.handleMessage) {
            this.socket.removeEventListener("message", socketAny.handleMessage);
        }
        this.setupBinaryHandling();
        installAsyncIteration(this);
    }

    private setupBinaryHandling() {
        this.binaryAwareHandler = setupBinaryHandling(this.socket, (this as any).eventHandlers);
    }

    public close(): void {
        // Guard against the generated close() re-entering through its synchronous
        // handleClose() → user `close` handler → close() cycle (stack overflow).
        closeOnce(this, () => super.close());
    }

    public [Symbol.dispose](): void {
        this.close();
    }

    public [Symbol.asyncDispose](): Promise<void> {
        this.close();
        return Promise.resolve();
    }

    public connect(): WrappedSpeakV2Socket {
        // Arm the close() idempotency guard so a reconnected socket can close again.
        armCloseGuard(this);

        // Remove duplicate listeners before calling super.connect()
        const socketAny = this as any;
        preventDuplicateEventListeners(this.socket, {
            handleOpen: socketAny.handleOpen,
            handleMessage: socketAny.handleMessage,
            handleClose: socketAny.handleClose,
            handleError: socketAny.handleError,
        });

        resetSocketConnectionState(this.socket);
        super.connect();
        this.setupBinaryHandling();
        return this;
    }
}
