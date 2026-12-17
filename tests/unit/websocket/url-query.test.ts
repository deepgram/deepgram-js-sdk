import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReconnectingWebSocket } from "../../../src/core/websocket/ws";
import { DeepgramClient, type DeepgramTransport, type DeepgramTransportFactory } from "../../../src/index";

class RecordingWebSocket {
    public static readonly CONNECTING = 0;
    public static readonly OPEN = 1;
    public static readonly CLOSING = 2;
    public static readonly CLOSED = 3;

    public static urls: string[] = [];

    public readyState = RecordingWebSocket.CONNECTING;
    public binaryType: BinaryType = "blob";

    constructor(url: string) {
        RecordingWebSocket.urls.push(url);
    }

    public addEventListener(): void {}
    public removeEventListener(): void {}
    public on(): void {}
    public removeListener(): void {}
    public send(): void {}
    public close(): void {
        this.readyState = RecordingWebSocket.CLOSED;
    }
}

class NoopTransport implements DeepgramTransport {
    public send(): void {}
    public onOpen(): void {}
    public onMessage(): void {}
    public onError(): void {}
    public onClose(): void {}
    public isOpen(): boolean {
        return false;
    }
    public close(): void {}
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe("WebSocket streaming URL query separator", () => {
    let socket: ReconnectingWebSocket | undefined;

    beforeEach(() => {
        RecordingWebSocket.urls = [];
    });

    afterEach(() => {
        socket?.close();
        socket = undefined;
    });

    describe("ReconnectingWebSocket", () => {
        it("appends query parameters with '&' when the base URL already has a query string", async () => {
            socket = new ReconnectingWebSocket({
                url: "wss://proxy.example.com/dg/v1/listen?tenant=a",
                queryParameters: { model: "nova-3", encoding: "linear16" },
                options: {
                    WebSocket: RecordingWebSocket,
                    maxRetries: 0,
                },
            });

            await flush();

            expect(RecordingWebSocket.urls).toEqual([
                "wss://proxy.example.com/dg/v1/listen?tenant=a&model=nova-3&encoding=linear16",
            ]);
        });

        it("inserts query parameters before a URL fragment", async () => {
            socket = new ReconnectingWebSocket({
                url: "wss://proxy.example.com/dg/v1/listen?tenant=a#frag",
                queryParameters: { model: "nova-3" },
                options: {
                    WebSocket: RecordingWebSocket,
                    maxRetries: 0,
                },
            });

            await flush();

            expect(RecordingWebSocket.urls).toEqual([
                "wss://proxy.example.com/dg/v1/listen?tenant=a&model=nova-3#frag",
            ]);
        });

        it("inserts query parameters with '?' before a fragment when no query exists yet", async () => {
            socket = new ReconnectingWebSocket({
                url: "wss://proxy.example.com/dg/v1/listen#frag?not-a-query",
                queryParameters: { model: "nova-3" },
                options: {
                    WebSocket: RecordingWebSocket,
                    maxRetries: 0,
                },
            });

            await flush();

            expect(RecordingWebSocket.urls).toEqual([
                "wss://proxy.example.com/dg/v1/listen?model=nova-3#frag?not-a-query",
            ]);
        });

        it("does not duplicate '&' when the URL already ends with '&'", async () => {
            socket = new ReconnectingWebSocket({
                url: "wss://proxy.example.com/dg/v1/listen?tenant=a&",
                queryParameters: { model: "nova-3" },
                options: {
                    WebSocket: RecordingWebSocket,
                    maxRetries: 0,
                },
            });

            await flush();

            expect(RecordingWebSocket.urls).toEqual(["wss://proxy.example.com/dg/v1/listen?tenant=a&model=nova-3"]);
        });

        it("uses '?' when the URL has no existing query string", async () => {
            socket = new ReconnectingWebSocket({
                url: "wss://api.deepgram.com/v1/listen",
                queryParameters: { model: "nova-3" },
                options: {
                    WebSocket: RecordingWebSocket,
                    maxRetries: 0,
                },
            });

            await flush();

            expect(RecordingWebSocket.urls).toEqual(["wss://api.deepgram.com/v1/listen?model=nova-3"]);
        });
    });

    describe("DeepgramClient custom transport WebSocket URL", () => {
        it("appends stream query parameters with '&' when baseUrl already has a query string", async () => {
            const seenUrls: string[] = [];
            const transportFactory: DeepgramTransportFactory = (url) => {
                seenUrls.push(url);
                return new NoopTransport();
            };

            const client = new DeepgramClient({
                apiKey: "test-api-key",
                baseUrl: "https://proxy.example.com/dg?tenant=a",
                transportFactory,
            });

            const conn = await client.listen.v1.connect({
                Authorization: "Token test-api-key",
                model: "nova-3",
                encoding: "linear16",
            });
            conn.connect();
            conn.close();

            expect(seenUrls).toEqual(["wss://proxy.example.com/dg/v1/listen?tenant=a&model=nova-3&encoding=linear16"]);
        });

        it("keeps a fragment after appended query parameters when baseUrl has query and fragment", async () => {
            const seenUrls: string[] = [];
            const transportFactory: DeepgramTransportFactory = (url) => {
                seenUrls.push(url);
                return new NoopTransport();
            };

            const client = new DeepgramClient({
                apiKey: "test-api-key",
                baseUrl: "https://proxy.example.com/dg?tenant=a#frag",
                transportFactory,
            });

            const conn = await client.listen.v1.connect({
                Authorization: "Token test-api-key",
                model: "nova-3",
            });
            conn.connect();
            conn.close();

            expect(seenUrls).toEqual(["wss://proxy.example.com/dg/v1/listen?tenant=a&model=nova-3#frag"]);
        });

        it("does not duplicate '&' when baseUrl ends with '&'", async () => {
            const seenUrls: string[] = [];
            const transportFactory: DeepgramTransportFactory = (url) => {
                seenUrls.push(url);
                return new NoopTransport();
            };

            const client = new DeepgramClient({
                apiKey: "test-api-key",
                baseUrl: "https://proxy.example.com/dg?tenant=a&",
                transportFactory,
            });

            const conn = await client.listen.v1.connect({
                Authorization: "Token test-api-key",
                model: "nova-3",
            });
            conn.connect();
            conn.close();

            expect(seenUrls).toEqual(["wss://proxy.example.com/dg/v1/listen?tenant=a&model=nova-3"]);
        });
    });
});
