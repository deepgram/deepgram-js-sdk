import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CreateKeyV1Request, CreateKeyV1RequestOne } from "../../src";
import { Deepgram, DeepgramClient } from "../../src";
import { V1Socket as AgentV1Socket } from "../../src/api/resources/agent/resources/v1/client/Socket.js";
import { SDK_VERSION } from "../../src/version.js";

/**
 * Regression coverage for the 2026-12-01 regeneration (Fern CLI 5.216.0, generator 3.108.4):
 *   - the new `nvidia` Think provider (`Deepgram.Nvidia`, `ThinkSettingsV1Provider.Nvidia`)
 *   - the `UpdatePrompt` doc correction (append, not replace) leaves the wire shape unchanged
 *   - `CreateKeyV1Request` becoming a typed interface WITHOUT breaking the legacy
 *     `Deepgram.CreateKeyV1Request` / `CreateKeyV1RequestOne` / bodyless `keys.create` surface
 *   - `conversational_behavior` staying optional on `ConversationText`
 *   - Fern's version re-stamp never leaking into the SDK (release-please owns the version)
 *
 * Typed literals here are compile-time assertions gated by `make typecheck-tests`.
 */

const OPEN = 1;

/** Minimal stand-in for core.ReconnectingWebSocket that the generated socket drives. */
class FakeSocket {
    public readyState = OPEN;
    public sent: unknown[] = [];
    addEventListener(): void {}
    removeEventListener(): void {}
    hasEventListener(): boolean {
        return false;
    }
    send(data: unknown): void {
        this.sent.push(data);
    }
    close(): void {}
    reconnect(): void {}
}

function agentSocket(): { socket: AgentV1Socket; fake: FakeSocket } {
    const fake = new FakeSocket();
    // biome-ignore lint/suspicious/noExplicitAny: FakeSocket stands in for ReconnectingWebSocket
    return { socket: new AgentV1Socket({ socket: fake as any }), fake };
}

describe("2026-12-01 regen: nvidia think provider", () => {
    it("types a nvidia provider as a ThinkSettingsV1Provider member", () => {
        const provider: Deepgram.ThinkSettingsV1Provider = {
            type: "nvidia",
            version: "v1",
            model: "nvidia/nemotron-3.5-lightning-30b-a3b",
            temperature: 0.7,
            reasoning_mode: "low",
        };
        const standalone: Deepgram.Nvidia = { ...provider, type: "nvidia" };

        expect(JSON.parse(JSON.stringify(provider))).toEqual({
            type: "nvidia",
            version: "v1",
            model: "nvidia/nemotron-3.5-lightning-30b-a3b",
            temperature: 0.7,
            reasoning_mode: "low",
        });
        expect(standalone.model).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
    });

    it("exposes the reasoning mode constants and stays open to new values", () => {
        expect(Deepgram.Nvidia.ReasoningMode).toEqual({
            None: "none",
            Minimal: "minimal",
            Low: "low",
            Medium: "medium",
            High: "high",
        });
        const future: Deepgram.Nvidia.ReasoningMode = "ultra";
        expect(future).toBe("ultra");
    });

    it("keeps nvidia optional fields optional", () => {
        const minimal: Deepgram.Nvidia = { type: "nvidia", model: "custom-model" };
        expect(JSON.parse(JSON.stringify(minimal))).toEqual({ type: "nvidia", model: "custom-model" });
    });

    it("sends a Settings message with a nvidia think provider unchanged over the socket", () => {
        const { socket, fake } = agentSocket();
        const settings: Deepgram.agent.AgentV1Settings = {
            type: "Settings",
            audio: {},
            agent: {
                think: {
                    provider: { type: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" },
                    prompt: "You are helpful.",
                },
            },
        };

        socket.sendSettings(settings);

        expect(fake.sent).toHaveLength(1);
        expect(JSON.parse(String(fake.sent[0]))).toEqual(settings);
    });

    it("accepts a nvidia provider in UpdateThink without widening other providers", () => {
        const { socket, fake } = agentSocket();
        const update: Deepgram.agent.AgentV1UpdateThink = {
            type: "UpdateThink",
            think: { provider: { type: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" } },
        };

        socket.sendUpdateThink(update);

        expect(JSON.parse(String(fake.sent[0]))).toEqual(update);
    });

    it("keeps every previous provider arm assignable (union grew, nothing narrowed)", () => {
        const providers: Deepgram.ThinkSettingsV1Provider[] = [
            { type: "open_ai", model: "gpt-4o-mini" },
            {
                type: "aws_bedrock",
                model: "anthropic/claude-3-5-sonnet",
                credentials: { type: "iam", region: "us-east-1", access_key_id: "k", secret_access_key: "s" },
            },
            { type: "deepgram", model: "deepgram-think" },
            { type: "anthropic", model: "claude-3-5-haiku-latest" },
            { type: "google", model: "gemini-2.0-flash" },
            { type: "groq", model: "openai/gpt-oss-20b" },
            { type: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" },
        ];
        expect(providers.map((p) => p.type)).toEqual([
            "open_ai",
            "aws_bedrock",
            "deepgram",
            "anthropic",
            "google",
            "groq",
            "nvidia",
        ]);
    });
});

describe("2026-12-01 regen: UpdatePrompt", () => {
    it("serializes { type, prompt } exactly as before the doc correction", () => {
        const { socket, fake } = agentSocket();
        const message: Deepgram.agent.AgentV1UpdatePrompt = {
            type: "UpdatePrompt",
            prompt: "The caller is named Sam.",
        };

        socket.sendUpdatePrompt(message);

        expect(JSON.parse(String(fake.sent[0]))).toEqual({
            type: "UpdatePrompt",
            prompt: "The caller is named Sam.",
        });
    });
});

describe("2026-12-01 regen: keys.create stays source and wire compatible", () => {
    type Captured = { url: string; method: string; body: string | undefined };

    function capturingClient(): { client: DeepgramClient; calls: Captured[] } {
        const calls: Captured[] = [];
        const fetchImpl: typeof fetch = async (input, init) => {
            calls.push({
                url: String(input instanceof Request ? input.url : input),
                method: init?.method ?? "GET",
                body: typeof init?.body === "string" ? init.body : undefined,
            });
            return new Response(
                JSON.stringify({ api_key_id: "key-1", key: "secret", comment: "c", scopes: ["admin"] }),
                { status: 200, headers: { "content-type": "application/json" } },
            );
        };
        return { client: new DeepgramClient({ apiKey: "test", maxRetries: 0, fetch: fetchImpl }), calls };
    }

    it("posts the typed request body unchanged", async () => {
        const { client, calls } = capturingClient();
        const request: Deepgram.manage.v1.projects.CreateKeyV1Request = {
            comment: "ci key",
            scopes: ["member"],
            time_to_live_in_seconds: 60,
        };

        await client.manage.v1.projects.keys.create("proj-1", request);

        expect(calls).toHaveLength(1);
        expect(calls[0].method).toBe("POST");
        expect(calls[0].url).toContain("/v1/projects/proj-1/keys");
        expect(JSON.parse(calls[0].body ?? "null")).toEqual(request);
    });

    it("still compiles and sends when the request body is omitted", async () => {
        const { client, calls } = capturingClient();

        await client.manage.v1.projects.keys.create("proj-1");

        expect(calls).toHaveLength(1);
        expect(calls[0].method).toBe("POST");
        expect(calls[0].body).toBeUndefined();
    });

    it("keeps the legacy request type names and the new typed interface both usable", async () => {
        const { client, calls } = capturingClient();
        // The legacy name must stay as wide as 5.21.0 (`unknown`): narrowing it to the typed
        // interface would break callers passing any other shape. This line stops compiling if it narrows.
        const anyShape: CreateKeyV1Request = 42;
        expect(anyShape).toBe(42);
        const legacy: CreateKeyV1Request = { comment: "legacy", scopes: ["admin"] };
        const legacyOne: CreateKeyV1RequestOne = legacy;
        const viaNamespace: Deepgram.CreateKeyV1Request = legacyOne;
        const typed: Deepgram.manage.v1.projects.CreateKeyV1Request = { comment: "typed", scopes: ["admin"] };

        await client.manage.v1.projects.keys.create("proj-1", viaNamespace);
        await client.manage.v1.projects.keys.create("proj-1", typed);

        expect(calls.map((c) => JSON.parse(c.body ?? "null"))).toEqual([legacy, typed]);
    });
});

describe("2026-12-01 regen: ConversationText compatibility", () => {
    it("keeps conversational_behavior optional for callers that construct or mock the message", () => {
        const mocked: Deepgram.agent.AgentV1ConversationText = {
            type: "ConversationText",
            role: "assistant",
            content: "Hello",
        };
        const withBehavior: Deepgram.agent.AgentV1ConversationText = { ...mocked, conversational_behavior: "default" };

        expect(JSON.parse(JSON.stringify(mocked))).toEqual({
            type: "ConversationText",
            role: "assistant",
            content: "Hello",
        });
        expect(withBehavior.conversational_behavior).toBe("default");
    });
});

describe("2026-12-01 regen: version stays release-please owned", () => {
    it("keeps SDK_VERSION, package.json and .fern/metadata.json on the same version", () => {
        const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
        const meta = JSON.parse(readFileSync(".fern/metadata.json", "utf8")) as { sdkVersion: string };

        expect(SDK_VERSION).toBe(pkg.version);
        expect(meta.sdkVersion).toBe(pkg.version);
    });

    it("keeps the release-please marker on src/version.ts", () => {
        expect(readFileSync("src/version.ts", "utf8")).toContain("// x-release-please-version");
    });

    it("derives the User-Agent version from SDK_VERSION instead of a hardcoded string", () => {
        const base = readFileSync("src/BaseClient.ts", "utf8");

        expect(base).toContain("SDK_VERSION");
        expect(base).not.toMatch(/"@deepgram\/sdk\/\d/);
    });
});
