import { describe, expect, it } from "vitest";
import {
    Deepgram,
    DeepgramClient,
    type DeepgramTransport,
    type DeepgramTransportFactory,
    type DeepgramTransportRequest,
} from "../../src";

/**
 * Pins the versioned Flux STT model names and the `Connected.model_info` field added in
 * the 2026-12-11 regen (deepgram-docs#1415).
 *
 * - `ListenV2Model` gained four versioned names alongside the bare ones. The type must stay
 *   open (`| string`) so names published after this SDK release still compile.
 * - `ListenV2Connected.model_info` is optional. Making it required would break callers that
 *   construct or mock `Connected` objects (the same constraint as
 *   `AgentV1ConversationText.conversational_behavior`). The type assertions below fail
 *   `make typecheck-tests` if a regen flips it to required.
 */

type Connected = Deepgram.listen.v2.ListenV2Connected;

class FakeTransport implements DeepgramTransport {
    private openListener?: () => void;
    private messageListener?: (message: string | ArrayBuffer | Blob | ArrayBufferView) => void;
    private open = false;

    public send(): void {}
    public onOpen(listener: () => void): void {
        this.openListener = listener;
    }
    public onMessage(listener: (message: string | ArrayBuffer | Blob | ArrayBufferView) => void): void {
        this.messageListener = listener;
    }
    public onError(): void {}
    public onClose(): void {}
    public isOpen(): boolean {
        return this.open;
    }
    public close(): void {
        this.open = false;
    }
    public ping(): void {}
    public emitOpen(): void {
        this.open = true;
        this.openListener?.();
    }
    public emitMessage(message: string): void {
        this.messageListener?.(message);
    }
}

const openSocket = async (model: Deepgram.ListenV2Model) => {
    const transport = new FakeTransport();
    let request: DeepgramTransportRequest | undefined;
    const transportFactory: DeepgramTransportFactory = (_url, _headers, req) => {
        request = req;
        return transport;
    };
    const client = new DeepgramClient({ apiKey: "test-api-key", transportFactory });
    const socket = await client.listen.v2.createConnection({ model });
    socket.connect();
    await Promise.resolve();
    transport.emitOpen();
    return { socket, transport, request: () => request };
};

describe("listen v2 versioned Flux models", () => {
    it("exposes exactly the bare and versioned model names", () => {
        expect(Deepgram.ListenV2Model).toEqual({
            FluxGeneralEn: "flux-general-en",
            FluxGeneralEnV10: "flux-general-en-v1.0",
            FluxGeneralEnV15: "flux-general-en-v1.5",
            FluxGeneralMulti: "flux-general-multi",
            FluxGeneralMultiV10: "flux-general-multi-v1.0",
            FluxGeneralMultiV15: "flux-general-multi-v1.5",
        });
    });

    it("keeps ListenV2Model open to unlisted model strings", () => {
        const future: Deepgram.ListenV2Model = "flux-general-en-v2.0";
        expect(future).toBe("flux-general-en-v2.0");
    });

    it.each([
        Deepgram.ListenV2Model.FluxGeneralEnV10,
        Deepgram.ListenV2Model.FluxGeneralEnV15,
        Deepgram.ListenV2Model.FluxGeneralMultiV10,
        Deepgram.ListenV2Model.FluxGeneralMultiV15,
    ])("sends %s unchanged in the model query parameter", async (model) => {
        const { request } = await openSocket(model);

        expect(request()?.queryParams.model).toBe(model);
        expect(new URL(request()?.url ?? "").searchParams.get("model")).toBe(model);
    });

    it("surfaces model_info from the Connected message", async () => {
        const { socket, transport } = await openSocket(Deepgram.ListenV2Model.FluxGeneralEn);
        let connected: Connected | undefined;
        socket.on("message", (message) => {
            if (message.type === "Connected") {
                connected = message;
            }
        });

        transport.emitMessage(
            JSON.stringify({
                type: "Connected",
                request_id: "req-1",
                sequence_id: 0,
                model_info: [{ uuid: "2d1ec400-5b2c-427b-a6aa-4ac988c5fc3e", name: "flux-general-en-v1.5" }],
            }),
        );

        expect(connected?.model_info).toEqual([
            { uuid: "2d1ec400-5b2c-427b-a6aa-4ac988c5fc3e", name: "flux-general-en-v1.5" },
        ]);
    });

    it("keeps model_info optional and its items fully typed", () => {
        // Compiles only while model_info is optional: v5 callers build Connected without it.
        const withoutInfo: Connected = { type: "Connected", request_id: "req-1", sequence_id: 0 };
        const item: Deepgram.listen.v2.ListenV2Connected.ModelInfo.Item = {
            uuid: "2d1ec400-5b2c-427b-a6aa-4ac988c5fc3e",
            name: "flux-general-en-v1.5",
        };
        const withInfo: Connected = { ...withoutInfo, model_info: [item] };

        expect(withoutInfo.model_info).toBeUndefined();
        expect(withInfo.model_info?.[0]?.name).toBe("flux-general-en-v1.5");
    });
});
