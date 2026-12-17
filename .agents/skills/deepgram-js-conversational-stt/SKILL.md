---
name: deepgram-js-conversational-stt
description: Use when writing or reviewing JavaScript/TypeScript in this repo that calls Deepgram Conversational STT v2 / Flux (`/v2/listen`) for turn-aware streaming transcription. Covers `client.listen.v2.createConnection()` / `connect()`, Flux models, and turn events like `TurnInfo`. Use `deepgram-js-speech-to-text` for standard v1 ASR and `deepgram-js-voice-agent` for full-duplex assistants. Triggers include "flux", "v2 listen", "conversational STT", "turn detection", "end of turn", "EOT", and "listen.v2".
---

# Using Deepgram Conversational STT / Flux (JavaScript / TypeScript SDK)

Turn-aware streaming STT via `/v2/listen` for conversational audio and explicit turn events.

## When to use this product

- You need **turn-aware** transcription, not just a word stream.
- You want Flux-style events like `TurnInfo` and `Connected`.
- You are building a conversational interface but do **not** want the full Voice Agent runtime.

**Use a different skill when:**
- You want general v1 transcription or prerecorded REST → `deepgram-js-speech-to-text`.
- You want a hosted assistant with think + speak built in → `deepgram-js-voice-agent`.
- You want analytics overlays like sentiment and summaries → `deepgram-js-audio-intelligence`.

## Authentication

```js
require("dotenv").config();

const { DeepgramClient } = require("@deepgram/sdk");

const deepgramClient = new DeepgramClient({
  apiKey: process.env.DEEPGRAM_API_KEY,
});
```

## Quick start

From `examples/26-transcription-live-websocket-v2.ts`:

```js
const deepgramConnection = await deepgramClient.listen.v2.createConnection({
  model: "flux-general-en",
});

deepgramConnection.on("message", (data) => {
  if (data.type === "Connected") {
    console.log("Connected:", data);
  } else if (data.type === "TurnInfo") {
    console.log("Turn Info:", data);
  } else if (data.type === "FatalError") {
    deepgramConnection.close();
  }
});

deepgramConnection.connect();
await deepgramConnection.waitForOpen();

// Swap this for a live mic capture in real apps; the repo example uses
// `createReadStream` over a sample file.
const { createReadStream } = require("node:fs");
const audioStream = createReadStream("samples/spacewalk.wav");

audioStream.on("data", (chunk) => {
  deepgramConnection.sendMedia(chunk);
});

audioStream.on("end", () => {
  deepgramConnection.sendCloseStream({ type: "CloseStream" });
});
```

## Key parameters / API surface

- Connect args from `src/api/resources/listen/resources/v2/client/Client.ts`: `model`, `encoding`, `sample_rate`, `language_hint`, `eager_eot_threshold`, `eot_threshold`, `eot_timeout_ms`, `keyterm`, `profanity_filter`, `numerals`, `redact`, `redact_usage`, `tag`, `mip_opt_out`.
- Socket methods from `src/api/resources/listen/resources/v2/client/Socket.ts`: `on(...)`, `off(...)`, `connect()`, `waitForOpen()`, `sendMedia(...)`, `sendCloseStream(...)`, `sendConfigure(...)`, `sendForceEndTurn(...)` (requires server-side enablement; deployments without it return `UNPARSABLE_CLIENT_MESSAGE` and close the socket), `close()`.
- Custom wrapper additions from `src/CustomClient.ts`: `createConnection(...)` alias and Node-only `ping(...)` helper.

## Limitations

- `ListenV2Model` exposes the bare names `flux-general-en` and `flux-general-multi`, plus versioned names that pin an exact model: `flux-general-en-v1.0`, `flux-general-en-v1.5`, `flux-general-multi-v1.0`, `flux-general-multi-v1.5`. The type stays open (`| string`).
- Pass a bare name such as `flux-general-en` and Deepgram resolves it to a specific version, which is not necessarily the newest. Pass a versioned name such as `flux-general-en-v1.5` to pin one. Read `model_info` on the `Connected` message to see which version served the stream.
- Flux STT Multilingual v1.5 (`flux-general-multi-v1.5`) supports far more languages than v1.0 (`flux-general-multi-v1.0`, 10 languages) and adds `language` to each word in `TurnInfo.words`. The field is optional: v1.0 and English models never send it, so check for `undefined`. Supported `language_hint` codes depend on the version. See https://developers.deepgram.com/docs/flux/language-prompting for the current language list.
- Only the bare names and those exact versions are accepted. Shorter forms such as `flux-general-en-v1` are rejected with a `400`.
- Versioned names return a `400` (`Requested model ... is not available`) until versioned Flux models are live on your deployment. On that `400`, retry with the bare name. Once versioned models are live, a bare-name connection reports a versioned name in `model_info[].name`; until then it reports the bare name. Use that to tell whether your deployment has them.

## API reference (layered)

1. **In-repo reference**: `reference.md` does not currently document `listen.v2`; use `src/CustomClient.ts` and `src/api/resources/listen/resources/v2/client/{Client,Socket}.ts` as the in-repo source of truth.
2. **Canonical OpenAPI (REST)**: https://developers.deepgram.com/openapi.yaml
3. **Canonical AsyncAPI (WSS)**: https://developers.deepgram.com/asyncapi.yaml
4. **Context7**: library ID `/llmstxt/developers_deepgram_llms_txt`
5. **Product docs**:
   - https://developers.deepgram.com/reference/speech-to-text/listen-flux
   - https://developers.deepgram.com/docs/flux/quickstart
   - https://developers.deepgram.com/docs/flux/language-prompting

## Gotchas

1. **There is no REST path here.** This skill is `/v2/listen` WebSocket only.
2. **Pin a version only when you need reproducibility.** Bare names (`flux-general-en`, `flux-general-multi`) resolve to whichever version Deepgram assigns, which can change over time and is not necessarily the newest. Versioned names (`flux-general-en-v1.5`) pin one. For multilingual audio use `flux-general-multi` with `language_hint` at connect time, or `language_hints` in `sendConfigure(...)`.
3. **Close with `sendCloseStream`, not `sendFinalize`.** Finalize is the v1 pattern.
4. **`ping()` is Node-only.** `src/CustomClient.ts` throws in browsers because browser WS ping frames are not user-exposed.
5. **`createConnection()` is lazy.** Call `connect()` after registering handlers.
6. **A 400 has three common causes, none of them your socket code.**
   - Account or endpoint not enabled for Flux.
   - A versioned name before versioned Flux models are live on your deployment. `err_code` is the literal string `Bad Request`; `err_msg` is `Bad Request: Requested model 'flux-general-en-v1.0' is not available. You could try the 'flux-general-en' model.` Retry with the bare name.
   - A malformed version such as `flux-general-en-v1`. `err_code` is `INVALID_QUERY_PARAMETER`; `err_msg` is `Failed to deserialize query parameters: Invalid version 'v1'. Expected a version such as "v1.5"`. Use a full version (`-v1.0`, `-v1.5`) or the bare name.
7. **Omit `encoding` for containerized audio.** Keep it for raw PCM/Opus streams.

## Example files in this repo

- `examples/26-transcription-live-websocket-v2.ts`
- `examples/27-deepgram-session-header.ts`

## Central product skills

For cross-language Deepgram product knowledge — the consolidated API reference, documentation finder, focused runnable recipes, third-party integration examples, and MCP setup — install the central skills:

```bash
npx skills add deepgram/skills
```

This SDK ships language-idiomatic code skills; `deepgram/skills` ships cross-language product knowledge (see `api`, `docs`, `recipes`, `examples`, `starters`, `setup-mcp`).
