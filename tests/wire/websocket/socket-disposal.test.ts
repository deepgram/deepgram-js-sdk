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
    let serverCloseCount = 0;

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
        serverCloseCount = 0;
        serverSawClose = new Promise<void>((resolve) => {
            wsServer.on("connection", (ws) =>
                ws.on("close", () => {
                    serverCloseCount++;
                    resolve();
                }),
            );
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

    // Every wrapped socket has its own copy of the disposal methods, so each one is exercised.
    const sockets = {
        "listen.v1": () => makeClient().listen.v1.createConnection({ model: "nova-3" }),
        "listen.v2": () => makeClient().listen.v2.createConnection({ model: "flux-general-en" }),
        "speak.v1": () => makeClient().speak.v1.createConnection({ model: "aura-2-thalia-en" }),
        "speak.v2": () => makeClient().speak.v2.createConnection({ model: "flux-alexis-en" }),
        "agent.v1": () => makeClient().agent.v1.createConnection(),
    };

    describe.each(Object.entries(sockets))("%s", (_name, create) => {
        const openConnection = async () => {
            const connection = await create();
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

        it("fires the close handler once when disposing a socket that never opened", async () => {
            const connection = await create();
            let closed = 0;
            connection.on("close", () => {
                closed++;
            });

            connection[Symbol.dispose]();
            await connection[Symbol.asyncDispose]();

            expect(closed).toBe(1);
            expect(connection.socket.readyState).toBe(connection.socket.CLOSED);
        });

        it("closes exactly once when disposed twice", async () => {
            const connection = await openConnection();

            await connection[Symbol.asyncDispose]();
            await expect(connection[Symbol.asyncDispose]()).resolves.toBeUndefined();
            expect(() => connection[Symbol.dispose]()).not.toThrow();

            await serverSawClose;
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(serverCloseCount).toBe(1);
        });
    });
});
