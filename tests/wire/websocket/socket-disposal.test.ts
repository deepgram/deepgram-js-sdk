import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "ws";
import { DeepgramClient } from "../../../src";

/**
 * Wire tests for `Symbol.dispose` / `Symbol.asyncDispose` on the streaming sockets (issue #580).
 *
 * Disposal has to close a connection that is actually open, including when the scope that owns
 * it throws. These run against a real local server, because a socket that never opened already
 * reports CLOSED and would make the assertion pass even if disposal did nothing.
 *
 * `await using` is covered at compile time in tests/unit/async-iteration-types.test.ts; here the
 * disposal methods are called directly so the tests do not depend on the runtime's `using` support.
 */
describe("Socket disposal", () => {
    let wsServer: Server;
    let wsPort: number;
    let serverSawClose: Promise<void>;

    beforeEach(async () => {
        const { WebSocketServer } = await import("ws");
        wsServer = new WebSocketServer({ port: 0 });
        await new Promise<void>((resolve) => {
            wsServer.on("listening", () => {
                const address = wsServer.address();
                wsPort = typeof address === "object" ? address.port : 0;
                resolve();
            });
        });
        serverSawClose = new Promise<void>((resolve) => {
            wsServer.on("connection", (ws) => ws.on("close", () => resolve()));
        });
    });

    afterEach(() => {
        wsServer?.close();
    });

    const makeClient = () =>
        new DeepgramClient({
            maxRetries: 0,
            apiKey: "test",
            environment: {
                base: "https://example.com",
                production: `ws://localhost:${wsPort}`,
                agent: `ws://localhost:${wsPort}`,
            },
        });

    const openConnection = async () => {
        const connection = await makeClient().listen.v1.createConnection({ model: "nova-3" });
        connection.connect();
        await connection.waitForOpen();
        return connection;
    };

    it("asyncDispose closes an open connection", async () => {
        const connection = await openConnection();
        expect(connection.socket.readyState).toBe(connection.socket.OPEN);

        await connection[Symbol.asyncDispose]();

        await serverSawClose;
        expect(connection.socket.readyState).toBe(connection.socket.CLOSED);
    });

    it("dispose closes an open connection", async () => {
        const connection = await openConnection();

        connection[Symbol.dispose]();

        await serverSawClose;
        expect(connection.socket.readyState).toBe(connection.socket.CLOSED);
    });

    it("closes the connection when the owning scope throws", async () => {
        const connection = await openConnection();

        await expect(
            (async () => {
                try {
                    throw new Error("boom");
                } finally {
                    await connection[Symbol.asyncDispose]();
                }
            })(),
        ).rejects.toThrow("boom");

        await serverSawClose;
        expect(connection.socket.readyState).toBe(connection.socket.CLOSED);
    });

    it("is safe to dispose twice", async () => {
        const connection = await openConnection();

        await connection[Symbol.asyncDispose]();
        await expect(connection[Symbol.asyncDispose]()).resolves.toBeUndefined();
        expect(() => connection[Symbol.dispose]()).not.toThrow();
    });
});
