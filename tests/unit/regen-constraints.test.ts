import { describe, it, expect } from "vitest";
import type { DeepgramListenProviderV2, ListenV2ProfanityFilter } from "../../src";
import { Deepgram } from "../../src";

/**
 * Regression coverage for the constraints and compat shims introduced by the
 * 2026-06-16 regeneration:
 *   - `ListenV2CloseStream.type` literal + the trimmed `Type` shim
 *   - `DeepgramListenProviderV2.language_hints` (with the deprecated
 *     `language_hint` field kept for back-compat)
 *   - the new `ListenV2ProfanityFilter` listen-v2 enum
 *   - `ListenV2TurnInfo` word `start`/`end` being OPTIONAL
 *
 * The `@ts-expect-error` lines and typed object literals here are compile-time
 * assertions; they are gated by `make typecheck-tests` (tsconfig.typecheck.json),
 * not by vitest (which strips types at runtime).
 */
describe("2026-06-16 regen constraints & compat shims", () => {
    describe("ListenV2CloseStream", () => {
        it('serializes `type` to the literal "CloseStream"', () => {
            const msg: Deepgram.listen.v2.ListenV2CloseStream = { type: "CloseStream" };
            expect(JSON.parse(JSON.stringify(msg))).toEqual({ type: "CloseStream" });
        });

        it('Type namespace exposes ONLY "CloseStream" (the only valid v2 value)', () => {
            expect(Deepgram.listen.v2.ListenV2CloseStream.Type.CloseStream).toBe("CloseStream");

            // Finalize/KeepAlive are v1 control messages and were never valid on v2. An
            // earlier shim wrongly copied them from v1; they must NOT be present here.
            expect(Object.keys(Deepgram.listen.v2.ListenV2CloseStream.Type)).toEqual(["CloseStream"]);
            expect((Deepgram.listen.v2.ListenV2CloseStream.Type as Record<string, string>).Finalize).toBeUndefined();
            expect((Deepgram.listen.v2.ListenV2CloseStream.Type as Record<string, string>).KeepAlive).toBeUndefined();
        });
    });

    describe("DeepgramListenProviderV2 language_hints", () => {
        it("language_hints (string[]) round-trips through JSON", () => {
            const provider: DeepgramListenProviderV2 = {
                type: "deepgram",
                model: "flux-general-multi",
                language_hints: ["en", "es"],
            };
            const roundTripped = JSON.parse(JSON.stringify(provider)) as DeepgramListenProviderV2;
            expect(roundTripped.language_hints).toEqual(["en", "es"]);
        });

        it("deprecated `language_hint` field still compiles for both string and string[]", () => {
            // The singular field was never honored by the API; it is retained only
            // so pre-rename call sites keep compiling. Prefer `language_hints`.
            const single: DeepgramListenProviderV2 = {
                type: "deepgram",
                model: "flux-general-multi",
                language_hint: "en",
            };
            const multi: DeepgramListenProviderV2 = {
                type: "deepgram",
                model: "flux-general-multi",
                language_hint: ["en", "es"],
            };
            expect(single.language_hint).toBe("en");
            expect(multi.language_hint).toEqual(["en", "es"]);
        });
    });

    describe("ListenV2ProfanityFilter (new listen v2 enum)", () => {
        it("exposes True/False members and stays open to arbitrary strings", () => {
            const on: ListenV2ProfanityFilter = Deepgram.ListenV2ProfanityFilter.True;
            const off: ListenV2ProfanityFilter = Deepgram.ListenV2ProfanityFilter.False;
            const open: ListenV2ProfanityFilter = "custom";
            expect(on).toBe("true");
            expect(off).toBe("false");
            expect(open).toBe("custom");
        });
    });

    describe("ListenV2TurnInfo word timings are OPTIONAL", () => {
        it("a word item is valid WITH start/end", () => {
            const item: Deepgram.listen.v2.ListenV2TurnInfo.Words.Item = {
                word: "hello",
                confidence: 0.99,
                start: 0.1,
                end: 0.5,
            };
            expect(item.start).toBe(0.1);
            expect(item.end).toBe(0.5);
        });

        it("a word item is valid WITHOUT start/end (both optional)", () => {
            const item: Deepgram.listen.v2.ListenV2TurnInfo.Words.Item = {
                word: "hello",
                confidence: 0.99,
            };
            expect(item.start).toBeUndefined();
            expect(item.end).toBeUndefined();

            // A server payload that omits the timings entirely must still parse.
            const parsed = JSON.parse(
                JSON.stringify({ word: "hi", confidence: 1 }),
            ) as Deepgram.listen.v2.ListenV2TurnInfo.Words.Item;
            expect(parsed.word).toBe("hi");
            expect(parsed.start).toBeUndefined();
        });
    });
});

/**
 * Coverage for the surface added by the 2026-07-09 regeneration:
 *   - Flux end-of-turn tuning fields on `DeepgramListenProviderV2`
 *     (`eot_threshold`, `eager_eot_threshold`, `eot_timeout_ms`)
 *   - the agent `UpdateListen` / `ListenUpdated` message types
 *   - the new Speak v2 (Flux streaming TTS) message + option types
 *
 * As above, the typed literals double as compile-time assertions under
 * `make typecheck-tests`.
 */
describe("2026-07-09 regen constraints", () => {
    describe("DeepgramListenProviderV2 end-of-turn fields", () => {
        it("accepts eot_threshold / eager_eot_threshold / eot_timeout_ms and round-trips", () => {
            const provider: DeepgramListenProviderV2 = {
                type: "deepgram",
                version: "v2",
                model: "flux-general-en",
                eot_threshold: 0.8,
                eager_eot_threshold: 0.5,
                eot_timeout_ms: 4000,
            };
            const roundTripped = JSON.parse(JSON.stringify(provider)) as DeepgramListenProviderV2;
            expect(roundTripped.eot_threshold).toBe(0.8);
            expect(roundTripped.eager_eot_threshold).toBe(0.5);
            expect(roundTripped.eot_timeout_ms).toBe(4000);
        });
    });

    describe("Agent UpdateListen / ListenUpdated", () => {
        it("UpdateListen carries a v2 listen provider and serializes", () => {
            const msg: Deepgram.agent.AgentV1UpdateListen = {
                type: "UpdateListen",
                listen: {
                    provider: {
                        type: "deepgram",
                        version: "v2",
                        model: "flux-general-en",
                        eot_threshold: 0.7,
                    },
                },
            };
            const parsed = JSON.parse(JSON.stringify(msg)) as Deepgram.agent.AgentV1UpdateListen;
            expect(parsed.type).toBe("UpdateListen");
            expect(parsed.listen.provider.model).toBe("flux-general-en");
        });

        it("ListenUpdated is a plain confirmation message", () => {
            const msg: Deepgram.agent.AgentV1ListenUpdated = { type: "ListenUpdated" };
            expect(msg.type).toBe("ListenUpdated");
        });
    });

    describe("Speak v2 (Flux streaming TTS) types", () => {
        it("client messages have the expected literal `type` fields", () => {
            const speak: Deepgram.speak.SpeakV2Speak = { type: "Speak", text: "hi" };
            const flush: Deepgram.speak.SpeakV2Flush = { type: "Flush" };
            const close: Deepgram.speak.SpeakV2Close = { type: "Close" };
            expect([speak.type, flush.type, close.type]).toEqual(["Speak", "Flush", "Close"]);
        });

        it("option enums expose members and stay open to arbitrary strings", () => {
            const encoding: Deepgram.SpeakV2Encoding = Deepgram.SpeakV2Encoding.Linear16;
            const sampleRate: Deepgram.SpeakV2SampleRate = Deepgram.SpeakV2SampleRate.TwentyFourThousand;
            // SpeakV2Model is an open string type
            const model: Deepgram.SpeakV2Model = "flux-alexis-en";
            expect(encoding).toBe("linear16");
            expect(sampleRate).toBe("24000");
            expect(model).toBe("flux-alexis-en");
        });

        it("pins the complete SpeakV2Encoding member set (guards a regen dropping a value)", () => {
            // linear16 is the only streaming-compatible member exposed as an enum;
            // mulaw/alaw round out the raw-audio set. Compressed encodings (mp3, etc.)
            // are batch-only and intentionally NOT in this enum.
            expect(Deepgram.SpeakV2Encoding).toEqual({
                Linear16: "linear16",
                Mulaw: "mulaw",
                Alaw: "alaw",
            });
            // Open union: an unknown string is still assignable.
            const custom: Deepgram.SpeakV2Encoding = "future-codec";
            expect(custom).toBe("future-codec");
        });

        it("pins the complete SpeakV2SampleRate member set (guards a regen dropping a value)", () => {
            expect(Deepgram.SpeakV2SampleRate).toEqual({
                EightThousand: "8000",
                SixteenThousand: "16000",
                TwentyFourThousand: "24000",
                ThirtyTwoThousand: "32000",
                FortyFourThousandOneHundred: "44100",
                FortyEightThousand: "48000",
            });
            // Open union: an arbitrary rate string is still assignable at the type level.
            const custom: Deepgram.SpeakV2SampleRate = "96000";
            expect(custom).toBe("96000");
        });

        it("SpeakV2Error.Code enum is open-ended", () => {
            const known: Deepgram.speak.SpeakV2Error.Code = Deepgram.speak.SpeakV2Error.Code.Net0000;
            const open: Deepgram.speak.SpeakV2Error.Code = "SOME-CUSTOM-CODE";
            expect(known).toBe("NET-0000");
            expect(open).toBe("SOME-CUSTOM-CODE");
        });
    });
    describe("2026-08-11 regen: Speak v2 barge-in + reconfigure", () => {
        it("Interrupt is a bare control message, optionally carrying a playback offset", () => {
            const bare: Deepgram.speak.SpeakV2Interrupt = { type: "Interrupt" };
            const withOffset: Deepgram.speak.SpeakV2Interrupt = {
                type: "Interrupt",
                playback_offset: { type: "time_ms", value: 1500 },
            };
            expect(bare.type).toBe("Interrupt");
            expect(withOffset.playback_offset).toEqual({ type: "time_ms", value: 1500 });
        });

        it("Configure carries the mid-stream speed change", () => {
            const configure: Deepgram.speak.SpeakV2Configure = { type: "Configure", speed: 1.1 };
            expect(JSON.parse(JSON.stringify(configure))).toEqual({ type: "Configure", speed: 1.1 });
        });

        it("ConfigureSuccess echoes what the server applied", () => {
            const ok: Deepgram.speak.SpeakV2ConfigureSuccess = {
                type: "ConfigureSuccess",
                applied: { speed: 1.1 },
            };
            expect(ok.applied.speed).toBe(1.1);
        });

        it("ConfigureFailure reports the rejected field, and its Code enum stays open", () => {
            const known: Deepgram.speak.SpeakV2ConfigureFailure.Code =
                Deepgram.speak.SpeakV2ConfigureFailure.Code.SpeedOutOfRange;
            const open: Deepgram.speak.SpeakV2ConfigureFailure.Code = "SOME-FUTURE-CODE";
            const fail: Deepgram.speak.SpeakV2ConfigureFailure = {
                type: "ConfigureFailure",
                code: known,
                field: "speed",
                value: 9,
                description: "speed must be between 0.85 and 1.15",
            };
            expect(known).toBe("SPEED_OUT_OF_RANGE");
            expect(open).toBe("SOME-FUTURE-CODE");
            expect(fail.field).toBe("speed");
        });

        it("SpeechInterrupted reports WebSocket controls with no applied pauses", () => {
            const interrupted: Deepgram.speak.SpeakV2SpeechInterrupted = {
                type: "SpeechInterrupted",
                audio_played_ms: 1200,
                text_spoken: "Hello there",
                text_remaining: "how are you?",
                metadata: {
                    speech_id: "dg_sp_abc",
                    audio_duration_ms: 4000,
                    input_character_count: 24,
                    billable_character_count: 24,
                    // breaks_applied is required but always zero on the WebSocket,
                    // where inline pause controls are not supported.
                    controls_applied: {
                        pronunciations_applied: 2,
                        breaks_applied: 0,
                        pronunciation_warnings: 0,
                    },
                },
            };
            expect(interrupted.audio_played_ms).toBe(1200);
            expect(interrupted.metadata.controls_applied.breaks_applied).toBe(0);
        });

        it("SpeechMetadata carries the same required breaks_applied counter", () => {
            // Twin of SpeechInterrupted.metadata. This counter is referenced only from
            // tests/wire (which the typecheck gate does not compile), so pin it here too
            // -- otherwise dropping breaks_applied from this twin passes make typecheck-tests.
            const meta: Deepgram.speak.SpeakV2SpeechMetadata = {
                type: "SpeechMetadata",
                speech_id: "dg_sp_abc",
                audio_duration_ms: 4000,
                input_character_count: 24,
                billable_character_count: 24,
                controls_applied: {
                    pronunciations_applied: 0,
                    breaks_applied: 0,
                    pronunciation_warnings: 0,
                },
            };
            expect(meta.controls_applied.breaks_applied).toBe(0);
        });

        it("speed/expressivity are numeric (spec enums are NOT enforced in codegen)", () => {
            // The spec constrains speed to 0.5..1.5 (0.05 steps) and expressivity to
            // -2..2, but these generate without runtime narrowing, so out-of-range values
            // type-check and are only rejected server-side. Pinned so a future generator
            // that DOES narrow these is noticed here.
            //
            // Keep the connect parameter numeric and intentionally open. Values outside the
            // documented range are rejected by the service rather than the TypeScript type.
            const speed: Deepgram.SpeakV2Speed = 3.7;
            const expressivity: Deepgram.SpeakV2Expressivity = 99;
            expect([speed, expressivity]).toEqual([3.7, 99]);
        });

        it("ListenV2Redact accepts the documented values and stays open", () => {
            const numbers: Deepgram.ListenV2Redact = "numbers";
            const aggressive: Deepgram.ListenV2Redact = "aggressive_numbers";
            expect([numbers, aggressive]).toEqual(["numbers", "aggressive_numbers"]);
        });
    });

    describe("Flux TTS generator constraints", () => {
        it("still accepts the documented numeric multipliers", () => {
            // The form callers actually wrote before the regen: a bare number.
            const nominal: Deepgram.SpeakV2Speed = 1.0;
            const slower: Deepgram.SpeakV2Speed = 0.85;
            expect([nominal, slower]).toEqual([1.0, 0.85]);
        });

        it("keeps the released named constants and string values", () => {
            const viaConstant: Deepgram.SpeakV2Speed = Deepgram.SpeakV2Speed.One;
            const viaString: Deepgram.SpeakV2Speed = "1.05";

            expect([viaConstant, viaString]).toEqual(["1.00", "1.05"]);
        });

        it("keeps the released Aura2PerseoIt constants", () => {
            // The spec no longer lists this model, but removing a named symbol from a patch
            // release breaks callers even while its string form remains assignable.
            const speakModel: Deepgram.SpeakV1Model = Deepgram.SpeakV1Model.Aura2PerseoIt;
            const audioModel: Deepgram.speak.v1.AudioGenerateRequestModel =
                Deepgram.speak.v1.AudioGenerateRequestModel.Aura2PerseoIt;

            expect([speakModel, audioModel]).toEqual(["aura-2-perseo-it", "aura-2-perseo-it"]);
        });

        it("keeps the seven Voice Agent input encodings the 2026-12-08 regen dropped", () => {
            // The generator narrowed Audio.Input.Encoding to four values (the server rejects the
            // rest). Named members are a compile break for existing callers, so Settings.ts keeps
            // them as @deprecated through v5.
            const enc = Deepgram.agent.AgentV1Settings.Audio.Input.Encoding;
            expect([enc.Flac, enc.AmrNb, enc.AmrWb, enc.Opus, enc.OggOpus, enc.Speex, enc.G729]).toEqual([
                "flac",
                "amr-nb",
                "amr-wb",
                "opus",
                "ogg-opus",
                "speex",
                "g729",
            ]);
            expect([enc.Linear16, enc.Linear32, enc.Alaw, enc.Mulaw]).toEqual([
                "linear16",
                "linear32",
                "alaw",
                "mulaw",
            ]);
        });

        it("keeps AgentThinkModelsV1Response on the 5.22.0 five-provider shape and exposes the seven-provider union opt-in", () => {
            // The 2026-12-08 regen widened the response to seven providers. That breaks 5.22.0 callers that handle
            // providers exhaustively, so the response and the nested `Models.Item` stay on the five providers shipped
            // through 5.22.0. The seven-provider union is `Deepgram.AgentThinkModelsV1ResponseModelsItem` (opt-in).
            // Everything below is a compile-time assertion gated by `make typecheck-tests`.

            // Verbatim 5.22.0 shape (origin/main before this regen). Do not edit to match the source.
            type Legacy522Item =
                | {
                      id:
                          | "gpt-5"
                          | "gpt-5-mini"
                          | "gpt-5-nano"
                          | "gpt-4.1"
                          | "gpt-4.1-mini"
                          | "gpt-4.1-nano"
                          | "gpt-4o"
                          | "gpt-4o-mini"
                          | string;
                      name: string;
                      provider: "open_ai";
                  }
                | {
                      id: "claude-3-5-haiku-latest" | "claude-sonnet-4-20250514" | string;
                      name: string;
                      provider: "anthropic";
                  }
                | {
                      id: "gemini-2.5-flash" | "gemini-2.0-flash" | "gemini-2.0-flash-lite" | string;
                      name: string;
                      provider: "google";
                  }
                | { id: "openai/gpt-oss-20b"; name: string; provider: "groq" }
                | { id: string; name: string; provider: "aws_bedrock" };
            type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
            type Item = Deepgram.AgentThinkModelsV1Response.Models.Item;
            type ResponseItem = Deepgram.AgentThinkModelsV1Response["models"][number];

            // 1. Both the nested alias and the response field equal the 5.22.0 shape, field for field.
            const nestedMatches: Mutual<Item, Legacy522Item> = true;
            const responseMatches: Mutual<ResponseItem, Legacy522Item> = true;

            // 2. The four patterns the regen would have broken still compile.
            const describeProvider = (m: ResponseItem): string => {
                switch (m.provider) {
                    case "open_ai":
                    case "anthropic":
                    case "google":
                    case "groq":
                    case "aws_bedrock":
                        return m.provider;
                    default: {
                        const unreachable: never = m; // TS2322 if a sixth provider joins the default type
                        return unreachable;
                    }
                }
            };
            const labels: Record<ResponseItem["provider"], string> = {
                open_ai: "OpenAI",
                anthropic: "Anthropic",
                google: "Google",
                groq: "Groq",
                aws_bedrock: "Bedrock",
            }; // TS2739 if a sixth provider joins the default type
            type MyProviders = "open_ai" | "anthropic" | "google" | "groq" | "aws_bedrock";
            const sample: Deepgram.AgentThinkModelsV1Response = {
                models: [
                    { provider: "open_ai", id: "gpt-5", name: "GPT-5" },
                    { provider: "anthropic", id: "claude-3-5-haiku-latest", name: "Haiku" },
                    { provider: "google", id: "gemini-2.5-flash", name: "Gemini" },
                    { provider: "groq", id: "openai/gpt-oss-20b", name: "Groq" },
                    { provider: "aws_bedrock", id: "custom", name: "Bedrock" },
                ],
            };
            const mine: MyProviders = sample.models[0].provider; // assigning `.provider` to a five-member union
            const mineList: Legacy522Item[] = sample.models; // assigning `models` to your own five-provider type

            // 3. Opt-in: the seven-provider union accepts the new arms, and the default list widens into it.
            const widened: Deepgram.AgentThinkModelsV1ResponseModelsItem[] = [
                ...sample.models,
                { provider: "nvidia", id: "nvidia-model", name: "Nvidia" },
                { provider: "deepgram", id: "think-fast", name: "Deepgram" },
            ];
            // @ts-expect-error the five-provider default must not list nvidia (that is what keeps this non-breaking)
            const notDefault: Item = { provider: "nvidia", id: "nvidia-model", name: "Nvidia" };

            // 4. Index-signature assignability: 5.22.0 shipped inline object types, which are implicitly indexable.
            // Named interfaces are not, so these fail with TS2322/TS2345 if `Models.Item` is rebuilt from them.
            const asRecord: Record<string, unknown> = sample.models[0];
            const asIndexed: { [k: string]: unknown } = sample.models[0];
            const asStringRecord: Record<string, string> = sample.models[0];
            const asRecordList: Record<string, unknown>[] = sample.models;
            const takesRecord = (x: Record<string, unknown>): number => Object.keys(x).length;

            expect(nestedMatches).toBe(true);
            expect(responseMatches).toBe(true);
            expect(asRecord.provider).toBe("open_ai");
            expect(asIndexed.provider).toBe("open_ai");
            expect(asStringRecord.provider).toBe("open_ai");
            expect(asRecordList).toHaveLength(5);
            expect(takesRecord(sample.models[0])).toBe(3);
            expect(sample.models.map(describeProvider)).toEqual(Object.keys(labels));
            expect(mine).toBe("open_ai");
            expect(mineList).toHaveLength(5);
            expect(widened.map((m) => m.provider)).toEqual([
                "open_ai",
                "anthropic",
                "google",
                "groq",
                "aws_bedrock",
                "nvidia",
                "deepgram",
            ]);
            expect(notDefault.provider).toBe("nvidia");
        });

        it("keeps the flux-renee-en voice constant", () => {
            // The GA catalog cutover (deepgram-docs #1096) dropped this voice from the spec
            // while the service kept serving it, so it was patched back in. deepgram-docs
            // #1414 relisted it, and the generator now emits it itself. Pinned so a future
            // regen cannot silently drop it again: losing a named member is a compile break.
            const renee: Deepgram.Deepgram.Model = Deepgram.Deepgram.Model.FluxReneeEn;
            expect(renee).toBe("flux-renee-en");
        });

        it("keeps representative English and multilingual GA voice constants", () => {
            // The other half of the patch: re-adding Renee must not cost us the ~24 new
            // GA voices. Spot-check English and newly added language catalogs so a botched
            // merge that reverts to the EA roster fails here.
            const model = Deepgram.Deepgram.Model;
            expect([
                model.FluxKitEn,
                model.FluxPriyaEn,
                model.FluxRufusEn,
                model.FluxWesEn,
                model.FluxAnoukNl,
                model.FluxArnaudFr,
                model.FluxAjayHi,
                model.FluxAyumiJa,
                model.FluxHoaVi,
            ]).toEqual([
                "flux-kit-en",
                "flux-priya-en",
                "flux-rufus-en",
                "flux-wes-en",
                "flux-anouk-nl",
                "flux-arnaud-fr",
                "flux-ajay-hi",
                "flux-ayumi-ja",
                "flux-hoa-vi",
            ]);
        });

        it("SpeakV2Configure.speed remains numeric", () => {
            // The regen repointed Configure at the numeric SpeakV2SpeedValue while making
            // the connect param a string enum. Pinned so the split is noticed if it moves.
            const configure: Deepgram.speak.SpeakV2Configure = { type: "Configure", speed: 1.1 };
            expect(configure.speed).toBe(1.1);
        });
    });

    describe("Listen V2 usage redaction", () => {
        it("keeps Configure and ConfigureSuccess usage-redaction fields typed", () => {
            const configure: Deepgram.listen.ListenV2Configure = { type: "Configure", redact_usage: true };
            const success: Deepgram.listen.ListenV2ConfigureSuccess = {
                type: "ConfigureSuccess",
                request_id: "configure-1",
                thresholds: {},
                keyterms: [],
                redact_usage: true,
                sequence_id: 1,
            };
            const configuredRedactUsage: boolean | undefined = success.redact_usage;

            expect([configure.redact_usage, configuredRedactUsage]).toEqual([true, true]);
        });
    });

    describe("2026-08-11 regen: AgentV1UpdateListen provider back-compat", () => {
        // This shim was silently lost once (the file was missing from .fernignore, so a
        // regen overwrote it). These are the three ways the raw generated union broke
        // existing callers -- pinned so it cannot regress unnoticed.
        it("accepts the legacy provider shape with no version discriminant", () => {
            const legacy: Deepgram.agent.AgentV1UpdateListen = {
                type: "UpdateListen",
                listen: { provider: { type: "deepgram", model: "flux-general-en" } },
            };
            expect(legacy.listen.provider.model).toBe("flux-general-en");
        });

        it("keeps provider.model as string (not string | undefined)", () => {
            const msg: Deepgram.agent.AgentV1UpdateListen = {
                type: "UpdateListen",
                listen: { provider: { type: "deepgram", model: "flux-general-en" } },
            };
            const model: string = msg.listen.provider.model;
            expect(model).toBe("flux-general-en");
        });

        it("keeps the V2-only fields readable", () => {
            const msg: Deepgram.agent.AgentV1UpdateListen = {
                type: "UpdateListen",
                listen: {
                    provider: {
                        type: "deepgram",
                        version: "v2",
                        model: "flux-general-en",
                        eot_threshold: 0.7,
                        eot_timeout_ms: 4000,
                        language_hints: ["en"],
                    },
                },
            };
            const eot: number | undefined = msg.listen.provider.eot_threshold;
            const hints = msg.listen.provider.language_hints;
            expect(eot).toBe(0.7);
            expect(hints).toEqual(["en"]);
        });
    });
});

describe("2026-09-16 agent surfaces", () => {
    it("FunctionCallCancelled retains every cancelled function id and name", () => {
        const message: Deepgram.agent.AgentV1FunctionCallCancelled = {
            type: "FunctionCallCancelled",
            functions: [{ id: "call-123", name: "book_flight" }],
        };

        expect(JSON.parse(JSON.stringify(message))).toEqual(message);
    });

    it("Think functions accept defer_until_eot", () => {
        const think: Deepgram.ThinkSettingsV1 = {
            provider: { type: "open_ai", model: "gpt-4o-mini" },
            functions: [{ name: "book_flight", defer_until_eot: true }],
        };

        expect(think.functions?.[0]?.defer_until_eot).toBe(true);
    });

    it("custom think-provider messages retain their literals and arbitrary content", () => {
        interface Order {
            id: string;
            qty: number;
        }

        const order: Order = { id: "order-123", qty: 2 };
        const outgoing: Deepgram.agent.AgentV1CustomToThinkProvider = {
            type: "__customToThinkProvider",
            content: order,
        };
        const incoming: Deepgram.agent.AgentV1CustomFromThinkProvider = {
            type: "__customFromThinkProvider",
            content: ["received", 42],
        };

        expect(JSON.parse(JSON.stringify(outgoing))).toEqual(outgoing);
        expect(JSON.parse(JSON.stringify(incoming))).toEqual(incoming);
    });

    it("custom think-provider messages require content", () => {
        // @ts-expect-error The protocol requires a JSON payload in both directions.
        const missingOutgoing: Deepgram.agent.AgentV1CustomToThinkProvider = {
            type: "__customToThinkProvider",
        };
        // @ts-expect-error The provider response always carries its body.
        const missingIncoming: Deepgram.agent.AgentV1CustomFromThinkProvider = {
            type: "__customFromThinkProvider",
        };

        expect([missingOutgoing, missingIncoming]).toHaveLength(2);
    });
});

describe("2026-10-23 Think Live agent surfaces", () => {
    it("exports the Deepgram Think provider and its named values", () => {
        const provider: Deepgram.DeepgramThinkProvider = {
            type: "deepgram",
            model: Deepgram.DeepgramThinkProvider.Model.ThinkFast,
            reasoning_mode: Deepgram.DeepgramThinkProvider.ReasoningMode.Minimal,
        };
        const think: Deepgram.ThinkSettingsV1 = { provider };

        expect(think.provider).toEqual(provider);
    });

    it("preserves Deepgram Think provider settings", () => {
        const think: Deepgram.ThinkSettingsV1 = {
            provider: {
                type: "deepgram",
                version: "v1",
                model: "think-fast",
                temperature: 0.7,
                reasoning_mode: "minimal",
                voice_prompt_opt_out: true,
            },
        };

        expect(JSON.parse(JSON.stringify(think))).toEqual(think);
    });

    it("accepts forward-compatible Deepgram Think values", () => {
        const think: Deepgram.ThinkSettingsV1 = {
            provider: {
                type: "deepgram",
                model: "future-deepgram-think-model",
                reasoning_mode: "future-reasoning-mode",
            },
        };

        if (think.provider.type === "deepgram") {
            expect(think.provider.model).toBe("future-deepgram-think-model");
        }
    });

    it("configures Think Live through Agent settings", () => {
        const thinkLive: Deepgram.ThinkLiveSettingsV1 = {
            provider: {
                type: "deepgram",
                version: "v1",
                agent_backchannel_sensitivity: 0.4,
                presence_check_max_count: 2,
                presence_check_interval_ms: 5000,
                frustration_max_count: 3,
                restricted_terms: ["account number"],
            },
        };
        const settings: Deepgram.agent.AgentV1Settings = {
            type: "Settings",
            audio: {},
            agent: { think_live: thinkLive },
        };

        expect(settings.agent.think_live?.provider.restricted_terms).toEqual(["account number"]);
    });

    it("types Think Live controls and server events", () => {
        const update: Deepgram.agent.AgentV1UpdateThinkLive = {
            type: "UpdateThink_Live",
            think_live: { provider: { type: "deepgram", version: "v1" } },
        };
        const dynamic: Deepgram.agent.AgentV1InjectDynamicAgentMessage = {
            type: "InjectAgentMessage",
            is_dynamic: true,
            behavior: Deepgram.agent.AgentV1InjectDynamicAgentMessage.Behavior.Queue,
        };
        const updated: Deepgram.agent.AgentV1ThinkLiveUpdated = { type: "ThinkLiveUpdated" };
        const frustrated: Deepgram.agent.AgentV1FrustrationDetected = {
            type: "FrustrationDetected",
            count: 2,
            escalated: false,
        };
        const conversation: Deepgram.agent.AgentV1ConversationText = {
            type: "ConversationText",
            role: "assistant",
            content: "One moment while I check that.",
            conversational_behavior: Deepgram.agent.AgentV1ConversationText.ConversationalBehavior.Filler,
        };

        expect(JSON.parse(JSON.stringify([update, dynamic, updated, frustrated, conversation]))).toEqual([
            update,
            dynamic,
            updated,
            frustrated,
            conversation,
        ]);
    });

    it("keeps ConversationText behavior optional for v5 source compatibility", () => {
        const legacy: Deepgram.agent.AgentV1ConversationText = {
            type: "ConversationText",
            role: "assistant",
            content: "Hello.",
        };

        expect(legacy.conversational_behavior).toBeUndefined();
    });

    it("types Think Live function filler controls", () => {
        const functionSettings: Deepgram.ThinkSettingsV1.Functions.Item = {
            name: "lookup_order",
            initial_agent_filler: true,
            agent_filler_max_count: 2,
            agent_filler_interval_ms: 3000,
        };

        expect(functionSettings.agent_filler_interval_ms).toBe(3000);
    });
});

describe("2026-10-07 listen v1 Configure controls", () => {
    it("Configure accepts keyterm replacement and formatting features", () => {
        const configure: Deepgram.listen.ListenV1Configure = {
            type: "Configure",
            keyterms: ["Deepgram", "voice AI"],
            features: { numerals: true, punctuate: false },
        };

        expect(JSON.parse(JSON.stringify(configure))).toEqual(configure);
    });

    it("Configure uses an empty keyterms array to clear existing terms", () => {
        const configure: Deepgram.listen.ListenV1Configure = { type: "Configure", keyterms: [] };

        expect(configure.keyterms).toEqual([]);
    });

    it("Configure accepts null keyterms to retain the current terms", () => {
        const configure: Deepgram.listen.ListenV1Configure = { type: "Configure", keyterms: null };

        expect(configure.keyterms).toBeNull();
    });

    it("Error preserves Configure rejection details", () => {
        const error: Deepgram.listen.ListenV1Error = {
            type: "Error",
            variant: "InvalidConfigureMessage",
            code: "KeytermsNotSupported",
            description: "keyterms are only supported for Nova-3",
            message: '{"type":"Configure","keyterms":["Deepgram"]}',
        };

        expect(JSON.parse(JSON.stringify(error))).toEqual(error);
    });

    it("keeps the typed Configure success and failure frames", () => {
        const success: Deepgram.listen.ListenV1ConfigureSuccess = {
            type: "ConfigureSuccess",
            request_id: "configure-1",
            keyterms: ["Deepgram"],
        };
        const failure: Deepgram.listen.ListenV1ConfigureFailure = {
            type: "ConfigureFailure",
            request_id: "configure-2",
            code: Deepgram.listen.ListenV1ConfigureFailure.Code.ConfigureKeytermLimitExceeded,
            description: "The keyterms exceed the limit.",
        };

        expect(JSON.parse(JSON.stringify([success, failure]))).toEqual([success, failure]);
    });
});

describe("2026-10-23 Nova-3 multilingual Listen V1", () => {
    it("keeps singular and repeated language hints typed", () => {
        const single: Deepgram.ListenV1LanguageHint = "en";
        const multiple: Deepgram.ListenV1LanguageHint = ["en", "es"];

        expect([single, multiple]).toEqual(["en", ["en", "es"]]);
    });
});
