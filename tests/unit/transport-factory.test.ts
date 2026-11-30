import { Agent } from "node:http";

import { describe, expect, it, vi } from "vitest";

import { DeepgramClient, type DeepgramTransport, type DeepgramTransportFactory } from "../../src";

type ListenerMap = {
    open?: () => void;
    message?: (message: string | ArrayBuffer | Blob | ArrayBufferView) => void;
    error?: (error: Error) => void;
    close?: (event: { code?: number; reason?: string }) => void;
};

class FakeTransport implements DeepgramTransport {
    public readonly listeners: ListenerMap = {};
    public readonly sent: Array<string | ArrayBuffer | Blob | ArrayBufferView> = [];
    public closed = false;
    public pingPayloads: Array<string | ArrayBuffer | Blob | ArrayBufferView | undefined> = [];
    private open = false;

    public send(data: string | ArrayBuffer | Blob | ArrayBufferView): void {
        this.sent.push(data);
    }

    public onOpen(listener: () => void): void {
        this.listeners.open = listener;
    }

    public onMessage(listener: (message: string | ArrayBuffer | Blob | ArrayBufferView) => void): void {
        this.listeners.message = listener;
    }

    public onError(listener: (error: Error) => void): void {
        this.listeners.error = listener;
    }

    public onClose(listener: (event: { code?: number; reason?: string }) => void): void {
        this.listeners.close = listener;
    }

    public isOpen(): boolean {
        return this.open;
    }

    public close(code?: number, reason?: string): void {
        this.closed = true;
        this.open = false;
        this.listeners.close?.({ code, reason });
    }

    public ping(data?: string | ArrayBuffer | Blob | ArrayBufferView): void {
        this.pingPayloads.push(data);
    }

    public emitOpen(): void {
        this.open = true;
        this.listeners.open?.();
    }

    public emitMessage(message: string | ArrayBuffer | Blob | ArrayBufferView): void {
        this.listeners.message?.(message);
    }
}

describe("transportFactory", () => {
    it("routes listen websocket connections through the custom transport instead of an HTTP agent", async () => {
        const created: Array<{ url: string; headers: Record<string, string>; request: { service: string } }> = [];
        const transport = new FakeTransport();
        const agent = new Agent();
        const createConnection = vi.spyOn(agent, "createConnection");

        const transportFactory: DeepgramTransportFactory = (url, headers, request) => {
            created.push({ url, headers, request: { service: request.service } });
            return transport;
        };

        const client = new DeepgramClient({
            apiKey: "test-api-key",
            agent,
            transportFactory,
        });

        const socket = await client.listen.v1.createConnection({ model: "nova-3" });
        let opened = false;
        let receivedType: string | undefined;

        socket.on("open", () => {
            opened = true;
        });
        socket.on("message", (message: any) => {
            receivedType = message.type;
        });

        socket.connect();
        await Promise.resolve();

        expect(created).toHaveLength(1);
        expect(created[0]?.url).toContain("wss://api.deepgram.com/v1/listen");
        expect(created[0]?.url).toContain("model=nova-3");
        expect(created[0]?.headers.Authorization ?? created[0]?.headers.authorization).toBe("Token test-api-key");
        expect(created[0]?.headers["x-deepgram-session-id"]).toBeTruthy();
        expect(created[0]?.request.service).toBe("listen.v1");
        expect(createConnection).not.toHaveBeenCalled();

        transport.emitOpen();
        expect(opened).toBe(true);

        socket.sendMedia(new Uint8Array([1, 2, 3]));
        expect(transport.sent).toHaveLength(1);
        expect(transport.sent[0]).toBeInstanceOf(Uint8Array);

        transport.emitMessage('{"type":"Results"}');
        expect(receivedType).toBe("Results");

        socket.close();
        expect(transport.closed).toBe(true);
    });

    it("exposes transport ping through listen.v2 sockets when available", async () => {
        const transport = new FakeTransport();
        const client = new DeepgramClient({
            apiKey: "test-api-key",
            transportFactory: () => transport,
        });

        const socket = await client.listen.v2.createConnection({ model: "flux-general-en" });
        socket.connect();
        await Promise.resolve();
        transport.emitOpen();

        socket.ping("keepalive");
        expect(transport.pingPayloads).toEqual(["keepalive"]);
    });

    it("normalizes HTTP(S) base URLs before passing them to a custom transport", async () => {
        const cases = [
            ["http://127.0.0.1:8000", "ws://127.0.0.1:8000/v1/listen?model=nova-3"],
            ["https://example.com", "wss://example.com/v1/listen?model=nova-3"],
            ["ws://127.0.0.1:8000", "ws://127.0.0.1:8000/v1/listen?model=nova-3"],
            ["wss://example.com", "wss://example.com/v1/listen?model=nova-3"],
        ] as const;

        for (const [baseUrl, expectedUrl] of cases) {
            const urls: string[] = [];
            const client = new DeepgramClient({
                apiKey: "test-api-key",
                baseUrl,
                transportFactory: (url) => {
                    urls.push(url);
                    return new FakeTransport();
                },
            });
            const socket = await client.listen.v1.createConnection({ model: "nova-3" });

            socket.connect();
            await Promise.resolve();

            expect(urls).toEqual([expectedUrl]);
        }
    });

    it('routes Agent ForceEndTurn through the custom transport as {"type":"ForceEndTurn"}', async () => {
        const transport = new FakeTransport();
        const created: Array<{ url: string; request: { service: string } }> = [];
        const client = new DeepgramClient({
            apiKey: "test-api-key",
            transportFactory: (url, _headers, request) => {
                created.push({ url, request: { service: request.service } });
                return transport;
            },
        });

        const socket = await client.agent.v1.createConnection();
        socket.connect();
        await Promise.resolve();
        transport.emitOpen();

        socket.sendForceEndTurn({ type: "ForceEndTurn" });

        expect(created).toEqual([
            {
                url: expect.stringContaining("wss://agent.deepgram.com/v1/agent/converse"),
                request: { service: "agent.v1" },
            },
        ]);
        expect(transport.sent).toEqual(['{"type":"ForceEndTurn"}']);
    });
});

describe("waitForOpen with a custom transport", () => {
    const connectors = {
        "agent.v1": (client: DeepgramClient) => client.agent.v1.createConnection(),
        "listen.v1": (client: DeepgramClient) => client.listen.v1.createConnection({ model: "nova-3" }),
        "listen.v2": (client: DeepgramClient) => client.listen.v2.createConnection({ model: "flux-general-en" }),
        "speak.v1": (client: DeepgramClient) => client.speak.v1.createConnection({ model: "aura-2-thalia-en" }),
        "speak.v2": (client: DeepgramClient) => client.speak.v2.createConnection({ model: "flux-alexis-en" }),
    };

    function clientFor(transportFactory: DeepgramTransportFactory, reconnect?: boolean): DeepgramClient {
        return new DeepgramClient({ apiKey: "test-api-key", transportFactory, reconnect });
    }

    it.each(Object.entries(connectors))("%s resolves once the transport opens", async (_service, createConnection) => {
        const transport = new FakeTransport();
        const socket = await createConnection(clientFor(() => transport));

        socket.connect();
        const opened = socket.waitForOpen();
        await Promise.resolve();
        transport.emitOpen();

        await opened;
        expect(socket.readyState).toBe(1);
    });

    it("resolves when the transport is already open", async () => {
        const transport = new FakeTransport();
        transport.emitOpen();
        const socket = await connectors["listen.v1"](clientFor(() => transport));

        socket.connect();
        await Promise.resolve();

        await socket.waitForOpen();
        expect(socket.readyState).toBe(1);
    });

    it("rejects before connect() is called", async () => {
        const socket = await connectors["listen.v1"](clientFor(() => new FakeTransport()));

        await expect(socket.waitForOpen()).rejects.toThrow("closed before the connection was opened");
    });

    it("rejects with the error event when the transport factory fails", async () => {
        const socket = await connectors["listen.v1"](clientFor(() => Promise.reject(new Error("no transport"))));

        socket.connect();

        await expect(socket.waitForOpen()).rejects.toMatchObject({ type: "error", message: "no transport" });
    });

    it("rejects when the transport closes before it opens", async () => {
        const transport = new FakeTransport();
        const socket = await connectors["listen.v1"](clientFor(() => transport));

        socket.connect();
        const opened = socket.waitForOpen();
        await Promise.resolve();
        transport.listeners.close?.({ code: 1011, reason: "upstream failure" });

        await expect(opened).rejects.toThrow("closed before the connection was opened");
    });

    it("rejects when close() is called before the transport opens", async () => {
        const socket = await connectors["listen.v1"](clientFor(() => new FakeTransport()));

        socket.connect();
        const opened = socket.waitForOpen();
        await Promise.resolve();
        socket.close();

        await expect(opened).rejects.toThrow("closed before the connection was opened");
    });

    it("rejects when the abort signal fires before the transport opens", async () => {
        const controller = new AbortController();
        const client = clientFor(() => new FakeTransport());
        const socket = await client.listen.v1.createConnection({ model: "nova-3", abortSignal: controller.signal });

        socket.connect();
        const opened = socket.waitForOpen();
        await Promise.resolve();
        controller.abort();

        await expect(opened).rejects.toThrow("closed before the connection was opened");
    });

    it("keeps waiting while the wrapper retries a transport that closed", async () => {
        const transports: FakeTransport[] = [];
        const client = clientFor(() => {
            const transport = new FakeTransport();
            transports.push(transport);
            return transport;
        }, true);
        const socket = await client.listen.v1.createConnection({ model: "nova-3", reconnectAttempts: 3 });

        socket.connect();
        const opened = socket.waitForOpen();
        await Promise.resolve();
        transports[0]?.listeners.close?.({ code: 1011, reason: "upstream failure" });
        await Promise.resolve();
        transports[1]?.emitOpen();

        await opened;
        expect(socket.readyState).toBe(1);
    });
});

describe("reconnect flag", () => {
    it("defaults to true for native websocket clients", () => {
        const client = new DeepgramClient({ apiKey: "test-api-key" });
        expect(client.reconnect).toBe(true);
    });

    it("honors explicit reconnect: false", () => {
        const client = new DeepgramClient({ apiKey: "test-api-key", reconnect: false });
        expect(client.reconnect).toBe(false);
    });

    it("auto-disables reconnect when a transportFactory is supplied", () => {
        const transport = new FakeTransport();
        const client = new DeepgramClient({
            apiKey: "test-api-key",
            transportFactory: () => transport,
        });
        expect(client.reconnect).toBe(false);
    });

    it("respects an explicit reconnect: true override even with transportFactory", () => {
        const transport = new FakeTransport();
        const client = new DeepgramClient({
            apiKey: "test-api-key",
            transportFactory: () => transport,
            reconnect: true,
        });
        expect(client.reconnect).toBe(true);
    });

    it("does not retry the factory after a transport error when reconnect is disabled", async () => {
        let callCount = 0;
        const transport = new FakeTransport();

        const transportFactory: DeepgramTransportFactory = () => {
            callCount += 1;
            return transport;
        };

        const client = new DeepgramClient({
            apiKey: "test-api-key",
            transportFactory,
            // explicit for clarity; auto-disabled either way
            reconnect: false,
        });

        const socket = await client.listen.v1.createConnection({ model: "nova-3" });
        socket.on("error", () => {
            // listener kept so the error event doesn't bubble out of the test
        });
        socket.connect();
        await Promise.resolve();

        expect(callCount).toBe(1);

        // Simulate a transport-side failure mid-stream
        transport.listeners.error?.(new Error("simulated failure"));
        await Promise.resolve();
        await Promise.resolve();

        // The wrapper must not have re-invoked the factory.
        expect(callCount).toBe(1);
    });

    it("retries the factory after a transport error when reconnect is enabled", async () => {
        let callCount = 0;
        const transports: FakeTransport[] = [];

        const transportFactory: DeepgramTransportFactory = () => {
            callCount += 1;
            const t = new FakeTransport();
            transports.push(t);
            return t;
        };

        const client = new DeepgramClient({
            apiKey: "test-api-key",
            transportFactory,
            // opt back in to wrapper retries
            reconnect: true,
        });

        const socket = await client.listen.v1.createConnection({
            model: "nova-3",
            reconnectAttempts: 3,
        });
        socket.on("error", () => {
            // swallow errors so the test runner doesn't fail on them
        });
        socket.connect();
        await Promise.resolve();

        expect(callCount).toBe(1);

        transports[0]!.listeners.error?.(new Error("simulated failure"));
        await Promise.resolve();
        await Promise.resolve();

        expect(callCount).toBe(2);
    });
});
