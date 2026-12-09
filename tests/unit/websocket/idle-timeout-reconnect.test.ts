import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeepgramClient } from "../../../src";
import type { ReconnectingWebSocket } from "../../../src/core/websocket/ws.js";

/**
 * Regression coverage for the idle-timeout reconnect loop: the server closes an idle stream, the
 * SDK reconnected, the fresh session idled out again, and the retry count reset on every open, so
 * idle sockets reconnected forever. Close frames below are the ones the live API sent on
 * 2026-12-09.
 */

const LISTEN_V1_IDLE_REASON =
    "Deepgram did not receive audio data or a text message within the timeout window. See https://dpgr.am/net0001";

type FakeSocket = { emit: (type: string, event?: unknown) => void };

function createFakeWebSocketClass() {
    const instances: FakeSocket[] = [];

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

        public send(): void {}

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

type Connection = {
    socket: ReconnectingWebSocket;
    connect: () => unknown;
    on: (event: string, cb: () => void) => void;
};

async function openConnection(connection: Connection) {
    const { FakeWebSocket, instances } = createFakeWebSocketClass();
    (connection.socket as unknown as { _options: { WebSocket?: unknown } })._options.WebSocket = FakeWebSocket;
    connection.on("error", () => {});
    connection.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(1);
    instances[0]?.emit("open", {});
    return instances;
}

function serverError(code: string): { data: string } {
    return { data: JSON.stringify({ type: "Error", code, description: "idle" }) };
}

describe("idle-timeout closes are terminal on native sockets", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    const client = () => new DeepgramClient({ apiKey: "secret" });

    it("listen.v1: does not reconnect after 1011 NET-0001", async () => {
        const connection = (await client().listen.v1.connect({ model: "nova-3" })) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("close", { code: 1011, reason: LISTEN_V1_IDLE_REASON });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances).toHaveLength(1);
    });

    it("listen.v2: does not reconnect after an INACTIVE_CLIENT error and a 1005 close", async () => {
        const connection = (await client().listen.v2.connect({ model: "flux-general-en" })) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("message", serverError("INACTIVE_CLIENT"));
        instances[0]?.emit("close", { code: 1005, reason: "" });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances).toHaveLength(1);
    });

    it("speak.v2: does not reconnect after a NET-0004 error and a 1011 close", async () => {
        const connection = (await client().speak.v2.connect({
            model: "flux-alexis-en",
        } as never)) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("message", serverError("NET-0004"));
        instances[0]?.emit("close", { code: 1011, reason: "NET-0004" });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances).toHaveLength(1);
    });

    it("agent.v1: does not reconnect after a CLIENT_MESSAGE_TIMEOUT error and a 1005 close", async () => {
        const connection = (await client().agent.v1.connect()) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("message", serverError("CLIENT_MESSAGE_TIMEOUT"));
        instances[0]?.emit("close", { code: 1005, reason: "" });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances).toHaveLength(1);
    });

    it("still reconnects after a 1011 close that is not an idle timeout", async () => {
        const connection = (await client().listen.v1.connect({ model: "nova-3" })) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("close", { code: 1011, reason: "internal server error" });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances.length).toBeGreaterThan(1);
    });

    it("still reconnects after a 1005 close with no idle-timeout error", async () => {
        const connection = (await client().listen.v2.connect({ model: "flux-general-en" })) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("message", serverError("SOME_OTHER_ERROR"));
        instances[0]?.emit("close", { code: 1005, reason: "" });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances.length).toBeGreaterThan(1);
    });

    it("still reconnects after an idle error followed by a network drop (1006)", async () => {
        const connection = (await client().agent.v1.connect()) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("message", serverError("CLIENT_MESSAGE_TIMEOUT"));
        instances[0]?.emit("close", { code: 1006, reason: "" });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances.length).toBeGreaterThan(1);
    });

    it("clears the idle flag when a new session opens", async () => {
        const connection = (await client().listen.v2.connect({ model: "flux-general-en" })) as unknown as Connection;
        const instances = await openConnection(connection);

        // The first session idles out: terminal.
        instances[0]?.emit("message", serverError("INACTIVE_CLIENT"));
        instances[0]?.emit("close", { code: 1005, reason: "" });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(instances).toHaveLength(1);

        // A fresh connect() opens a new session. A 1005 there with no idle error is a drop, so the
        // flag from the first session must not make it terminal.
        connection.connect();
        await vi.advanceTimersByTimeAsync(0);
        instances[1]?.emit("open", {});
        instances[1]?.emit("close", { code: 1005, reason: "" });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(instances.length).toBeGreaterThan(2);
    });

    it("listen.v2: keeps a 1005 close after CloseStream terminal", async () => {
        const connection = (await client().listen.v2.connect({ model: "flux-general-en" })) as unknown as Connection & {
            sendCloseStream: (message: { type: "CloseStream" }) => void;
        };
        const instances = await openConnection(connection);

        connection.sendCloseStream({ type: "CloseStream" });
        instances[0]?.emit("close", { code: 1005, reason: "" });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances).toHaveLength(1);
    });

    it("lets a caller-supplied shouldReconnect override the idle policy", async () => {
        const connection = (await client().listen.v1.connect({
            model: "nova-3",
            shouldReconnect: () => true,
        })) as unknown as Connection;
        const instances = await openConnection(connection);

        instances[0]?.emit("close", { code: 1011, reason: LISTEN_V1_IDLE_REASON });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(instances.length).toBeGreaterThan(1);
    });
});
