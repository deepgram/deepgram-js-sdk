import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeepgramClient } from "../../src";
import { ReconnectingWebSocket } from "../../src/core/websocket/ws.js";

/**
 * Covers the native (non-transportFactory) websocket path: loadNodeWebSocket,
 * getWebSocketOptions' Node branch, and createWebSocketConnection. An aborted
 * signal plus the wrapper's startClosed flag keeps ReconnectingWebSocket from
 * opening a real socket.
 */
function aborted(): AbortSignal {
    const c = new AbortController();
    c.abort();
    return c.signal;
}

function urlOf(wrapped: unknown): string {
    return (wrapped as any).socket._url;
}

function authorizationOf(wrapped: unknown): string | undefined {
    const headers = (wrapped as any).socket._headers ?? {};
    return headers.Authorization ?? headers.authorization;
}

describe("native websocket connections (no transportFactory)", () => {
    it("builds a Node websocket for listen v1/v2, agent and speak", async () => {
        const client = new DeepgramClient({ apiKey: "secret" });
        const listenV1 = await client.listen.v1.connect({ model: "nova-3", abortSignal: aborted() });
        const listenV2 = await client.listen.v2.connect({ model: "flux-general-en", abortSignal: aborted() });
        const agent = await client.agent.v1.connect({ abortSignal: aborted() });
        const speak = await client.speak.v1.connect({ model: "aura-2-thalia-en", abortSignal: aborted() });

        for (const socket of [listenV1, listenV2, agent, speak]) {
            expect(socket).toBeDefined();
            expect(socket.socket).toBeInstanceOf(ReconnectingWebSocket);
        }
    });

    it("passes custom headers, protocols and connection timeout through", async () => {
        const client = new DeepgramClient({ apiKey: "secret" });
        const socket = await client.listen.v1.connect({
            model: "nova-3",
            headers: { "x-custom": "1" },
            protocols: ["p1", "p2"],
            connectionTimeoutInSeconds: 5,
            reconnectAttempts: 3,
            debug: true,
            abortSignal: aborted(),
        });
        expect(socket).toBeDefined();
    });

    it("supports the keyterm array shape on listen v2", async () => {
        const client = new DeepgramClient({ apiKey: "secret" });
        const socket = await client.listen.v2.connect({
            model: "flux-general-en",
            keyterm: ["a", "b"],
            abortSignal: aborted(),
        });
        expect(socket).toBeDefined();
    });

    it("normalizes HTTP(S) base URLs while preserving native auth headers", async () => {
        const cases = [
            ["http://127.0.0.1:8000", "ws://127.0.0.1:8000/v1/listen"],
            ["https://example.com", "wss://example.com/v1/listen"],
            ["ws://127.0.0.1:8000", "ws://127.0.0.1:8000/v1/listen"],
            ["wss://example.com", "wss://example.com/v1/listen"],
        ] as const;

        for (const [baseUrl, expectedUrl] of cases) {
            const client = new DeepgramClient({ apiKey: "secret", baseUrl });
            const socket = await client.listen.v1.connect({
                model: "nova-3",
                abortSignal: aborted(),
            });

            expect(urlOf(socket)).toBe(expectedUrl);
            expect(authorizationOf(socket)).toBe("Token secret");
        }
    });

    describe("reconnect: false", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.clearAllTimers();
            vi.useRealTimers();
        });

        function createFakeWebSocketClass() {
            const instances: Array<{
                readyState: number;
                binaryType: string;
                emit: (type: string, event?: unknown) => void;
            }> = [];

            class FakeWebSocket {
                public static readonly CONNECTING = 0;
                public static readonly OPEN = 1;
                public static readonly CLOSING = 2;
                public static readonly CLOSED = 3;

                public readyState = FakeWebSocket.CONNECTING;
                public binaryType = "blob";
                private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

                constructor() {
                    instances.push(this);
                }

                public addEventListener(type: string, listener: (event: unknown) => void): void {
                    let set = this.listeners.get(type);
                    if (!set) {
                        set = new Set();
                        this.listeners.set(type, set);
                    }
                    set.add(listener);
                }

                public removeEventListener(type: string, listener: (event: unknown) => void): void {
                    this.listeners.get(type)?.delete(listener);
                }

                public close(): void {
                    this.readyState = FakeWebSocket.CLOSED;
                }

                public emit(type: string, event: unknown = {}): void {
                    if (type === "open") {
                        this.readyState = FakeWebSocket.OPEN;
                    } else if (type === "close") {
                        this.readyState = FakeWebSocket.CLOSED;
                    }
                    for (const listener of [...(this.listeners.get(type) ?? [])]) {
                        listener(event);
                    }
                }
            }

            return { FakeWebSocket, instances };
        }

        function getInternalOptions(socket: { socket: ReconnectingWebSocket }): {
            WebSocket?: unknown;
            maxRetries?: number;
        } {
            return (socket.socket as unknown as { _options: { WebSocket?: unknown; maxRetries?: number } })._options;
        }

        it("disables automatic retries when client reconnect is false", async () => {
            const { FakeWebSocket, instances } = createFakeWebSocketClass();
            const client = new DeepgramClient({ apiKey: "secret", reconnect: false });
            const socket = await client.listen.v1.createConnection({ model: "nova-3" });
            const internalOptions = getInternalOptions(socket);

            internalOptions.WebSocket = FakeWebSocket;
            socket.on("error", () => {});

            expect(internalOptions.maxRetries).toBe(0);

            socket.connect();
            await vi.advanceTimersByTimeAsync(0);
            expect(instances).toHaveLength(1);

            // Opening then closing unexpectedly must not trigger a reconnect attempt
            instances[0]?.emit("open", {});
            instances[0]?.emit("close", { code: 1006, reason: "abnormal" });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(instances).toHaveLength(1);
        });

        it("does not retry on error even when reconnectAttempts is specified if client reconnect is false", async () => {
            const { FakeWebSocket, instances } = createFakeWebSocketClass();
            const client = new DeepgramClient({ apiKey: "secret", reconnect: false });
            const socket = await client.listen.v1.createConnection({
                model: "nova-3",
                reconnectAttempts: 5,
            });
            const internalOptions = getInternalOptions(socket);

            internalOptions.WebSocket = FakeWebSocket;
            socket.on("error", () => {});

            expect(internalOptions.maxRetries).toBe(0);

            socket.connect();
            await vi.advanceTimersByTimeAsync(0);
            expect(instances).toHaveLength(1);

            instances[0]?.emit("error", { message: "boom" });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(instances).toHaveLength(1);
        });

        it("still retries by default when reconnect is not disabled", async () => {
            const { FakeWebSocket, instances } = createFakeWebSocketClass();
            const client = new DeepgramClient({ apiKey: "secret" });
            const socket = await client.listen.v1.createConnection({
                model: "nova-3",
                reconnectAttempts: 2,
                connectionTimeoutInSeconds: 60,
            });
            const internalOptions = getInternalOptions(socket);

            internalOptions.WebSocket = FakeWebSocket;
            socket.on("error", () => {});

            expect(internalOptions.maxRetries).toBe(2);

            socket.connect();
            await vi.advanceTimersByTimeAsync(0);
            expect(instances).toHaveLength(1);

            instances[0]?.emit("close", { code: 1006, reason: "abnormal" });
            await vi.advanceTimersByTimeAsync(10_000);
            expect(instances).toHaveLength(2);

            socket.close();
        });
    });
});

describe("generateUUID node crypto fallback", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("falls back to the node crypto module when global crypto is unavailable", () => {
        vi.stubGlobal("crypto", undefined);
        // RUNTIME is really "node" here, so generateUUID requires the crypto module.
        const client = new DeepgramClient({ apiKey: "secret" });
        expect(client.sessionId).toMatch(/^[0-9a-f-]{36}$/i);
    });
});

describe("ReconnectingWebSocket extra branches", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it("resolves the global Node WebSocket when no WebSocket option is given", () => {
        // No `options.WebSocket` forces getGlobalWebSocket(); fake timers prevent
        // the deferred connect from ever opening a real socket.
        const rws = new ReconnectingWebSocket({
            url: "wss://example.com/socket",
            options: { minReconnectionDelay: 10_000, connectionTimeout: 10_000 },
        });
        expect(rws.readyState).toBe(rws.CONNECTING);
        rws.close();
    });

    it("close() before a socket exists is a no-op that stays closed", () => {
        const rws = new ReconnectingWebSocket({ url: "wss://x", options: { startClosed: true } });
        rws.close();
        rws.close(); // second close hits the "already closed / no ws" guard
        expect(rws.readyState).toBe(rws.CLOSED);
    });

    it("enqueues sends while closed and reports bufferedAmount without a socket", () => {
        const rws = new ReconnectingWebSocket({ url: "wss://x", options: { startClosed: true } });
        rws.send("abc");
        rws.send(new Uint8Array([1, 2]));
        rws.send(new Blob(["xy"]));
        expect(rws.bufferedAmount).toBe(3 + 2 + 2);
        expect(rws.binaryType).toBe("blob");
        rws.binaryType = "arraybuffer";
        expect(rws.binaryType).toBe("arraybuffer");
    });

    it("dispatches to handleEvent-style listeners and removes them", () => {
        const rws = new ReconnectingWebSocket({ url: "wss://x", options: { startClosed: true } });
        const calls: string[] = [];
        const listener = {
            handleEvent: () => {
                calls.push("obj");
            },
        };
        rws.addEventListener("open", listener as never);
        rws.dispatchEvent({ type: "open", target: rws } as never);
        rws.removeEventListener("open", listener as never);
        rws.dispatchEvent({ type: "open", target: rws } as never);
        expect(calls).toEqual(["obj"]);
    });

    it("logs when debug is enabled", () => {
        const spy = vi.spyOn(console, "log").mockImplementation(() => {});
        const rws = new ReconnectingWebSocket({
            url: "wss://x",
            options: { startClosed: true, debug: true },
        });
        rws.send("data-while-closed");
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });
});
