# Deepgram JavaScript SDK

![Built with Fern](https://img.shields.io/badge/%F0%9F%8C%BF-Built%20with%20Fern-brightgreen)
[![npm version](https://img.shields.io/npm/v/@deepgram/sdk)](https://www.npmjs.com/package/@deepgram/sdk)
[![Node.js 18+](https://img.shields.io/badge/node-18+-blue.svg)](https://nodejs.org/)
[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

The official JavaScript/TypeScript SDK for Deepgram's automated speech recognition, text-to-speech, and language understanding APIs. Power your applications with world-class speech and Language AI models.

## Documentation

Comprehensive API documentation and guides are available at [developers.deepgram.com](https://developers.deepgram.com).

- **[Flux TTS Controls](./docs/FluxTtsControls.md)** - SDK-specific batch and WebSocket guidance for speed, pauses, and pronunciation

### Migrating From Earlier Versions

- [v2 to v3](./docs/Migrating-v2-to-v3.md)
- [v3 to v4](./docs/Migrating-v3-to-v4.md)
- [v4 to v5](./docs/Migrating-v4-to-v5.md) (current)

## Installation

Install the Deepgram JavaScript SDK using npm:

```bash
npm install @deepgram/sdk
```

## Reference

- **[REST API Reference](./reference.md)** - Fern-generated methods and parameters for HTTP endpoints

### Streaming WebSocket API

Every streaming client exposes both `connect()` and `createConnection()`. They are aliases that return a start-closed socket: register handlers, call the socket's `connect()`, and then await `waitForOpen()` before sending data.

All sockets expose `on("open" | "message" | "close" | "error", callback)`, `off(event, callback)`, `connect()`, `waitForOpen()`, `close()`, `readyState`, and a lower-level `socket` property. Registering `on()` again for the same event replaces the prior callback. Prefer the typed send methods below instead of calling `socket.send()` directly.

Pass `shouldReconnect: (event) => boolean` when a connection needs a custom close policy. Native sockets reconnect after an unexpected close (for example a `1006` network drop), but treat these as terminal: a server idle-timeout close (the session received nothing within the server's idle window), a `4xx` handshake rejection such as `429` (Node only; `408` and `425` still retry), and on Flux Listen V2 the no-status (`1005`) close after `sendCloseStream()`. On a `429` the socket stays closed; call `connect()` again after a backoff to wait for a free concurrency slot. To restore reconnects after idle-timeout closes, pass `shouldReconnect: (event) => event.code !== 1000`; a caller-supplied `shouldReconnect` replaces the SDK's close policy. Custom transports disable wrapper retries by default; with `reconnect: true`, a `1005` close after `CloseStream` or TTS `Close` is terminal unless `shouldReconnect` overrides it.

To keep a session open through silence, use the keepalive the service accepts. `KeepAlive` is not a Flux message: Flux Listen V2 answers `UNPARSABLE_CLIENT_MESSAGE` and Flux TTS answers `MESSAGE-0000`, and both end the session.

| Service | Keep the session open through silence |
| --- | --- |
| Voice Agent v1 | `sendKeepAlive()` |
| Speech-to-Text v1 | `sendKeepAlive()` |
| Flux STT v2 | `ping()` (Node only), or keep streaming audio, including silence |
| Flux TTS v2 | `sendFlush()`, which the server answers with a `NO_ACTIVE_SPEECH` warning you can ignore |

Text-to-Speech v1 has no observed idle close. Otherwise, let the socket close and call `connect()` again when you resume.

| Service | Create a socket | Typed send methods |
| --- | --- | --- |
| [Voice Agent v1](https://github.com/deepgram/deepgram-js-sdk/blob/main/src/api/resources/agent/resources/v1/client/Socket.ts) | `client.agent.v1.connect()` or `.createConnection()` | `sendSettings`, `sendUpdateListen`, `sendUpdateThink`, `sendUpdateThinkLive`, `sendUpdateSpeak`, `sendInjectUserMessage`, `sendInjectAgentMessage`, `sendInjectDynamicAgentMessage`, `sendFunctionCallResponse`, `sendKeepAlive`, `sendUpdatePrompt`, `sendForceEndTurn`, `sendCustomToThinkProvider` (experimental; requires a custom `wss://` think endpoint), `sendMedia`. Think Live methods need `agent.think_live` in `sendSettings`; without it, the API returns an error. |
| [Speech-to-Text v1](https://github.com/deepgram/deepgram-js-sdk/blob/main/src/api/resources/listen/resources/v1/client/Socket.ts) | `client.listen.v1.connect(args)` or `.createConnection(args)` | `sendMedia`, `sendFinalize`, `sendCloseStream`, `sendKeepAlive`, `sendConfigure` |
| [Flux STT v2 (conversational)](https://github.com/deepgram/deepgram-js-sdk/blob/main/src/api/resources/listen/resources/v2/client/Socket.ts) | `client.listen.v2.connect(args)` or `.createConnection(args)` | `sendMedia`, `sendCloseStream`, `sendForceEndTurn`, `sendConfigure` |
| [Text-to-Speech v1](https://github.com/deepgram/deepgram-js-sdk/blob/main/src/api/resources/speak/resources/v1/client/Socket.ts) | `client.speak.v1.connect(args)` or `.createConnection(args)` | `sendText`, `sendFlush`, `sendClear`, `sendClose` |
| [Flux TTS v2](https://github.com/deepgram/deepgram-js-sdk/blob/main/src/api/resources/speak/resources/v2/client/Socket.ts) | `client.speak.v2.connect(args)` or `.createConnection(args)` | `sendSpeak`, `sendFlush`, `sendInterrupt`, `sendConfigure`, `sendClose` |

For Nova-3 multilingual Listen V1, set `language: "multi"` and optionally pass one or more `language_hint` values. Hints bias language detection toward the listed languages; they do not restrict the transcript to them, and they are ignored with any other `language`. Results include detected `languages` and normalized `languages_hinted` (an empty array when no hint was sent). A `sendConfigure(...)` update receives `ConfigureSuccess` or `ConfigureFailure`; retain legacy `Error` handling for older server frames.

The public connection argument types and Deepgram-specific wrapper behavior are defined in [`src/CustomClient.ts`](https://github.com/deepgram/deepgram-js-sdk/blob/main/src/CustomClient.ts). Use the linked socket classes for exact message and event types.

For Voice Agent function calls, do not send `FunctionCallResponse` for an ID listed in a `FunctionCallCancelled` event. Set `defer_until_eot: true` on an `agent.think.functions` entry when its action cannot be undone: the agent waits until the user's turn is confirmed, and discards the deferred call if that turn resumes.

## Usage

### Quick Start

The Deepgram SDK provides clients for all major use cases:

#### Real-time Speech Recognition (Listen v1)

Connect to our WebSocket and transcribe live streaming audio:

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient();

const connection = await client.listen.v1.connect({
  model: "nova-3",
  language: "en",
  punctuate: "true",
  interim_results: "true",
});

connection.on("open", () => console.log("Connection opened"));

connection.on("message", (data) => {
  if (data.type === "Results") {
    console.log(data);
  }
});

connection.connect();
await connection.waitForOpen();

// Send audio data
connection.sendMedia(audioData);
```

Pass an `abortSignal` to stop a connection attempt or active session and disable automatic reconnection. If you await `waitForOpen()`, make that wait abort-aware as shown in [Canceling a WebSocket Connection (AbortSignal)](#canceling-a-websocket-connection-abortsignal).

Every streaming connection is also an async iterable, so it can be consumed with `for await`
instead of a callback:

```typescript
const connection = await client.listen.v1.connect({ model: "nova-3", interim_results: "true" });

connection.connect();
await connection.waitForOpen();

for await (const message of connection) {
  if (message.type === "Results" && message.is_final) {
    console.log(message.channel.alternatives[0].transcript);
  }
}
```

Iteration ends when the connection closes, throws if it errors, and `break` closes the
connection. Messages that arrive while your loop body is still running are buffered rather
than dropped, and `on("message", ...)` keeps working alongside iteration if you want both.
Each connection supports one active iterator. Its queue is capped at 1,000 messages or 16 MiB;
an overflow throws and closes the connection rather than retaining unbounded audio in memory.
This works on `listen.v1`, `listen.v2`, `agent.v1`, `speak.v1` and `speak.v2`; on the sockets
that carry audio, binary frames are delivered as a `Blob`.

Streaming sockets also support `using` and `await using` (TypeScript 5.2+), which start closing
the connection when the scope exits, including when it throws:

```typescript
await using connection = await client.listen.v1.createConnection({ model: "nova-3" });

connection.connect();
await connection.waitForOpen();
// The connection starts closing when this scope exits.
```

Disposal calls the existing `close()`. It does not wait for the close handshake to finish,
and disposing a socket that never opened still fires your `close` handler once.

The socket types in the SDK's declarations now reference `Symbol.dispose` and `Symbol.asyncDispose`,
so your compiler needs those typings even if you never use `using`: `lib` of `esnext` or
`esnext.disposable`, or `@types/node` 18.19+. This only matters with `skipLibCheck: false`;
otherwise TypeScript reports `TS2550: Property 'dispose' does not exist on type 'SymbolConstructor'`.
If you build your own mock typed as the return value of `createConnection()`, it now needs both
disposal methods too.

#### File Transcription

Transcribe pre-recorded audio files ([API Reference](./reference.md)):

```typescript
import { createReadStream } from "fs";
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient();

const response = await client.listen.v1.media.transcribeFile(
  createReadStream("audio.wav"),
  { model: "nova-3" }
);
console.log(response.results.channels[0].alternatives[0].transcript);
```

#### Text-to-Speech

Generate natural-sounding speech from text ([API Reference](./reference.md)):

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient();

const response = await client.speak.v1.audio.generate({
  text: "Hello, this is a sample text to speech conversion.",
  model: "aura-2-thalia-en",
  encoding: "linear16",
  container: "wav",
});

// Save the audio file
const stream = response.stream();
```

#### Text Analysis

Analyze text for sentiment, topics, and intents ([API Reference](./reference.md)):

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient();

const response = await client.read.v1.text.analyze({
  body: { text: "Hello, world!" },
  language: "en",
  sentiment: true,
  topics: true,
  intents: true,
});
```

#### Voice Agent (Conversational AI)

Build interactive voice agents:

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient();

const connection = await client.agent.v1.connect();

connection.on("open", () => console.log("Connection opened"));

connection.on("message", (data) => {
  if (data.type === "ConversationText") {
    console.log(data);
  }
});

connection.connect();
await connection.waitForOpen();

connection.sendSettings({
  type: "Settings",
  audio: {
    input: { encoding: "linear16", sample_rate: 24000 },
    output: { encoding: "linear16", sample_rate: 16000, container: "wav" },
  },
  agent: {
    language: "en",
    listen: {
      provider: { type: "deepgram", version: "v1", model: "nova-3" },
    },
    think: {
      provider: { type: "open_ai", model: "gpt-4o-mini" },
      prompt: "You are a friendly AI assistant.",
    },
    speak: {
      provider: { type: "deepgram", model: "aura-2-thalia-en" },
    },
  },
});
```

## Authentication

The Deepgram SDK supports two authentication methods:

### API Key Authentication

Use your Deepgram API key for server-side applications:

```typescript
import { DeepgramClient } from "@deepgram/sdk";

// Explicit API key
const client = new DeepgramClient({ apiKey: "YOUR_API_KEY" });

// Or via environment variable DEEPGRAM_API_KEY
const client = new DeepgramClient();
```

### Access Token Authentication

Use access tokens for temporary or scoped access (recommended for client-side applications):

```typescript
import { DeepgramClient } from "@deepgram/sdk";

// Explicit access token
const client = new DeepgramClient({ accessToken: "YOUR_ACCESS_TOKEN" });

// Or via environment variable DEEPGRAM_ACCESS_TOKEN
const client = new DeepgramClient();

// Generate access tokens using your API key
const authClient = new DeepgramClient({ apiKey: "YOUR_API_KEY" });
const tokenResponse = await authClient.auth.v1.tokens.grant();
const tokenClient = new DeepgramClient({ accessToken: tokenResponse.access_token });
```

### Environment Variables

The SDK automatically discovers credentials from these environment variables:

- `DEEPGRAM_ACCESS_TOKEN` - Your access token (takes precedence)
- `DEEPGRAM_API_KEY` - Your Deepgram API key

**Precedence:** Explicit parameters > Environment variables

### Self-Hosted and Local Servers Without Authentication

A self-hosted or local [Deepgram server](https://developers.deepgram.com/docs/self-hosted-introduction) may not require request authentication. Point the client at it with `baseUrl` and pass `auth: false` so the SDK doesn't ask for an API key:

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient({
  baseUrl: "http://127.0.0.1:8000",
  auth: false,
});
```

`baseUrl` covers both REST and streaming requests; an `http://` URL is opened as `ws://` (and `https://` as `wss://`) for streaming. Without `auth: false` and without a key, requests and streaming connections fail with a "Please provide 'apiKey'" error. If your server does require a key, pass `apiKey` as usual.

### Getting an API Key

To access the Deepgram API you will need a [free Deepgram API Key](https://console.deepgram.com/signup?jump=keys).

## Browser Usage

The SDK works in modern browsers with some considerations:

### WebSocket Features (Full Support)

- **Live Transcription**: Direct connection to `wss://api.deepgram.com`
- **Voice Agent**: Direct connection to `wss://agent.deepgram.com`
- **Live Text-to-Speech**: Direct connection to `wss://api.deepgram.com`

### REST API Features (Proxy Required)

Due to CORS header restrictions in the Deepgram API, you must use a proxy server when making REST API calls from browsers. Pass `"proxy"` as your API key and point `baseUrl` to your proxy:

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient({
  apiKey: "proxy",
  baseUrl: "http://localhost:8080",
});
```

Your proxy must set the `Authorization: token DEEPGRAM_API_KEY` header and forward requests to Deepgram's API. See our example [Deepgram Node Proxy](https://github.com/deepgram-devs/deepgram-node-proxy).

### Setup Options

```html
<!-- CDN (UMD) -->
<script src="https://cdn.jsdelivr.net/npm/@deepgram/sdk"></script>
<script>
  const { DeepgramClient } = deepgram;
</script>

<!-- CDN (ESM) -->
<script type="module">
  import { DeepgramClient } from "https://cdn.jsdelivr.net/npm/@deepgram/sdk/+esm";
</script>
```

## Exception Handling

When the API returns a non-success status code (4xx or 5xx), a `DeepgramError` is thrown:

```typescript
import { DeepgramClient, DeepgramError } from "@deepgram/sdk";

const client = new DeepgramClient();

try {
  await client.listen.v1.media.transcribeFile(audioData, { model: "nova-3" });
} catch (err) {
  if (err instanceof DeepgramError) {
    console.log(err.statusCode);
    console.log(err.message);
    console.log(err.body);
  }
}
```

## Request And Response Types

The SDK exports all request and response types as TypeScript interfaces:

```typescript
// Direct import (recommended)
import { ListenV1Response, SpeakV1Response } from "@deepgram/sdk";

// Or via namespace
import { Deepgram } from "@deepgram/sdk";
type Response = Deepgram.ListenV1Response;
```

## Advanced Features

### Request Configuration

Configure timeouts, retries, and other request options:

```typescript
const response = await client.listen.v1.media.transcribeFile(audioData, {
  model: "nova-3",
  timeoutInSeconds: 60,
  maxRetries: 3,
});
```

### Canceling a WebSocket Connection (AbortSignal)

All real-time `connect()` methods — `listen.v1.connect()`, `listen.v2.connect()`,
`agent.v1.connect()`, `speak.v1.connect()`, and `speak.v2.connect()` — accept an
`abortSignal`. Use it when cancellation must be controlled outside the connection owner,
such as in apps that start and stop sessions rapidly.

When the signal aborts, the SDK stops the pending or active transport and disables automatic
reconnection. A registered `close` callback can run as part of cancellation. AbortSignal does
not clear callbacks registered with `connection.on()`, and `waitForOpen()` does not observe the
signal directly. If a connection can be canceled while opening, make the wait abort-aware:

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient();
const controller = new AbortController();

function waitForOpenOrAbort(
  connection: { waitForOpen(): Promise<unknown> },
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error("Connection aborted"));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
    connection.waitForOpen().then(
      () => {
        cleanup();
        resolve();
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

const connection = await client.listen.v1.connect({
  model: "nova-3",
  language: "en",
  abortSignal: controller.signal,
});

connection.on("open", () => console.log("Connection opened"));
connection.on("message", (data) => console.log(data));

connection.connect();
await waitForOpenOrAbort(connection, controller.signal);

// Cancel the session later. If this happens before open, the helper above rejects.
controller.abort();
```

An aborted signal is terminal for that connection. To start a new session, create a fresh
`AbortController` and connection. AbortSignal does not provide `removeAllListeners()`; manage
the lifecycle of callbacks registered on the old connection separately.

### Access Raw Response Data

```typescript
const { data, rawResponse } = await client.listen.v1.media
  .transcribeFile(audioData, { model: "nova-3" })
  .withRawResponse();

console.log(rawResponse.headers["X-My-Header"]);
```

### Custom Fetch Client

Use a custom fetch implementation for unsupported environments:

```typescript
import { DeepgramClient } from "@deepgram/sdk";

const client = new DeepgramClient({
  apiKey: "YOUR_API_KEY",
  fetcher: yourCustomFetchImplementation,
});
```

### WebSocket Proxy / Custom HTTP Agent

In Node.js you can route streaming WebSocket connections (`listen`, `speak`, `agent`)
through any compatible custom `http.Agent` implementation. For example, install a
Node 18-compatible version of `https-proxy-agent`:

```bash
npm install https-proxy-agent@8
```

Then create an `HttpsProxyAgent` to route traffic through a corporate HTTP/HTTPS
egress proxy. Set `agent` on the client to apply it to every connection, or pass it
per connection to override the client-level default:

```typescript
import { DeepgramClient } from "@deepgram/sdk";
import { HttpsProxyAgent } from "https-proxy-agent";

const agent = new HttpsProxyAgent(process.env.HTTPS_PROXY!);

// Applies to every streaming connection from this client.
const client = new DeepgramClient({ apiKey: "YOUR_API_KEY", agent });

// ...or per connection (overrides the client-level agent).
const socket = await client.listen.v1.createConnection({ model: "nova-3", agent });
```

The `agent` option is Node-only; it is ignored in browser and web-worker runtimes,
which use the native `WebSocket` and cannot accept a custom agent.

### Logging

```typescript
import { DeepgramClient, logging } from "@deepgram/sdk";

const client = new DeepgramClient({
  apiKey: "YOUR_API_KEY",
  logging: {
    level: logging.LogLevel.Debug,
    logger: new logging.ConsoleLogger(),
    silent: false,
  },
});
```

### Runtime Compatibility

The SDK works in the following runtimes:

- Node.js 18+
- Vercel
- Cloudflare Workers
- Deno v1.25+
- Bun 1.0+
- React Native

## Contributing

We welcome contributions to improve this SDK! However, please note that this library is primarily generated from our API specifications.

### Development Setup

1. **Install dependencies**:

   ```bash
   pnpm install
   ```

2. **Build**:

   ```bash
   make build
   ```

3. **Run tests**:

   ```bash
   make test
   ```

### Contribution Guidelines

See our [CONTRIBUTING](./CONTRIBUTING.md) guide.

## Backwards Compatibility

Older SDK versions will receive Priority 1 (P1) bug support only. Security issues, both in our code and dependencies, are promptly addressed. Significant bugs without clear workarounds are also given priority attention.

## Getting Help

We love to hear from you so if you have questions, comments or find a bug in the project, let us know!

- [Open an issue on GitHub](https://github.com/deepgram/deepgram-js-sdk/issues/new)
- [Join the Deepgram Discord Community](https://discord.gg/xWRaCDBtW4)
- [Join the Deepgram GitHub Discussions](https://github.com/orgs/deepgram/discussions)

## Community Code of Conduct

Please see our community [code of conduct](https://developers.deepgram.com/code-of-conduct) before contributing to this project.

## License

This project is licensed under the MIT License - see the [LICENSE](./LICENSE) file for details.
