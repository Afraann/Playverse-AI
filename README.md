# Playverse AI

A model-agnostic voice gateway and bounded tool loop. HeyKoala carries the voice (speech in, speech out), any
Bedrock model does the thinking (for example through OpenRouter pinned to the `amazon-bedrock` provider), and the
calling app's own functions do the acting, through a tool server the app implements. The model decides what to ask
for; the app validates and acts.

The server is written in TypeScript for Deno. It keeps call sessions in memory only, so a restart drops live calls.

## The three brains

Each call picks a brain. The voice model (HeyKoala's) always speaks; the brain decides who thinks.

| Brain | Voice model is given | Deep model |
|---|---|---|
| `direct` | every tool the app lists, plus `confirm_action` if the app has action tools | none |
| `delegate` | only the app's action tools, `confirm_action` and `ask_pixel` | answers `ask_pixel` questions using the app's read tools |
| `hybrid` | the read tools named in `directTools`, all action tools, `confirm_action` and `ask_pixel` | as `delegate`, for questions the direct reads cannot answer |

Two tools are fixed and belong to the gateway, not the app:

- `confirm_action`: called after the proposed action has been read back; `yes` or `no` for the open proposal.
- `ask_pixel`: hands a harder question (comparisons, several days, "why") to the deep model.

## Routes

| Route | Who may call it |
|---|---|
| `GET /health` | anyone |
| `POST /v1/voice/config` | HeyKoala's webhook; accepted only for a known call id, once |
| `POST /v1/voice/tool/<name>` | HeyKoala's tool calls; bearer is the call's tool secret |
| `POST /v1/voice/events/<secret>` | HeyKoala's call events; the secret is in the path |
| `POST /v1/voice/line/<secret>[/<lineKey>]` | the phone line's webhook; the optional `lineKey` (32 lowercase hex) is passed on to the app, anything else is a 404 |
| `POST /v1/voice/inbound` | the app, with the server token: connects or removes a phone number; `connect.lineKey` (optional) goes into the registered address |
| `POST /v1/voice/line-url` | the app, with the server token: the line's address, with `{ "lineKey" }` in the body when given |
| `POST /v1/voice/start` | the app, with the server token: starts a call, returns the room token |
| `POST /v1/voice/test` | the app, with the server token: checks a voice setup |
| `POST /v1/turn` | the app, with the server token: one text turn of the tool loop, streamed as server-sent events |
| `POST /v1/test` | the app, with the server token: checks a model provider |

Everything else answers 404; calls without credentials answer 401. Voice tool routes always answer HTTP 200 with a
sentence the voice can say.

## Typed chat

A typed chat is the second way in, beside a voice call: the app sends each turn to `POST /v1/turn` and passes the
stream on to the person's browser. The server keeps nothing between turns; the app stores the conversation and sends
its recent `history` with each turn. The `input` is `{ "kind": "say", "text" }` for a typed message, or
`{ "kind": "confirmed", "toolCallId", "ok", "message" }` after the person tapped Yes or No on a proposal.

The answer is a stream of server-sent events, each a JSON object with a `type`:

| Event | Meaning |
|---|---|
| `thinking` | the model is working |
| `tool_start`, `tool_end` | a tool runs (`name`, and the tool's `label` to show), then ends (`ok`) |
| `text` | the answer's words |
| `text_delta` | with `"stream": true`, a piece of the answer's words as it is written; the whole answer still follows as `text` |
| `blocked` | the guard stopped the message (`reason`: `off_topic`, `abuse` or `override`); a `text` with the reply and a `done` follow |
| `confirm` | an action tool returned a proposal: show it and ask for Yes or No |
| `done` | the turn ended: the new `history`, the `outcome` (`answered`, `confirm`, `limit` or `blocked`), `usage` (`input`, `output`, `cost`), `model`, `guard` and `redacted` |
| `error` | the turn failed, with a `code` |

Two optional headers tie a turn to a conversation in the traces: `X-Session-Id` (the conversation's id) and
`X-User-Id` (the person's id), each up to 64 letters, digits or `._:-`. Anything else is ignored.

## Guard and answer check

A turn may carry `guard: { model, replies: { off_topic, abuse, override, pressure? }, context? }`. For a typed message the server
first asks `model` (the same provider, one small call of at most 10 tokens, 3 seconds at most) to sort the message as
`ok`, `off_topic`, `abuse`, `override` or `pressure` (insisting, or demanding something false, after the assistant answered; it also sees the assistant's last reply, and a missing `pressure` reply falls back to `override`'s). A message that is not `ok` ends the turn with `blocked`, the matching
reply as `text`, and `done` with outcome `blocked`; the answering model is never called. A guard that errors, is
late or answers anything else is `failed`, and the turn goes on. `context` (0 to 10, default 3) is how many earlier
messages from the person the guard sees.

When the request has a `guard`, every answer is also checked on its way out: runs of 10 or more digits become
"[number hidden]", key-shaped strings become "[hidden]", and the tool names become "the app". `done.redacted` counts
what was hidden. With `"stream": true`, `text_delta` pieces are held until a sentence end, a newline or 120
characters first, so a number split across pieces is still hidden.

`done` always carries `usage.cost` (the sum of the provider's reported cost over the turn's model calls, in
dollars, or `null`) and `guard: { verdict, usage, ms }` (`verdict` is `off` when no guard was asked for).

## Retrieval tools

A tool that searches a knowledge store is an ordinary read tool with `"kind": "retrieval"` in its listing. The server
does not search anything itself: bring your own knowledge store (a vector index, a keyword index, both) behind your
tool server, and return its results in this shape:

```
{ "ok": true, "data": {
    "covered": true,
    "results": [ { "id": "doc.md#3@v2", "source": "...", "heading": "...", "text": "...", "score": 0.71 } ],
    "store": "guide", "model": "...", "timing": { "embedMs": 120, "searchMs": 8 } } }
```

`covered` says whether anything found is close enough to answer from; the system prompt decides what the model does
when it is not. For such a result the trace gets a retrieval span under the tool's span: the store, how many results
were asked for and returned, and each result's id and score (up to 50). The results' text is never put in the span.

## Tool protocol

The app implements a small HTTP tool server. Every request carries `Authorization: Bearer <call token>`.

- `GET <tools url>` returns `{ "tools": [ { name, description, input, risk, label, kind? } ] }`. `input` is a JSON
  Schema; `risk` is `read` or `confirm`; `label` is shown while the tool runs; `kind` is optional, `retrieval` for a
  tool that searches a knowledge store (see Retrieval tools). Names match `[a-z_]{1,40}`.
- `POST <tools url>/<name>` with `{ "input": { ... } }` returns a result:
  - `{ "ok": true, "data": ... }`
  - `{ "ok": true, "needsConfirmation": { id, action, args, summary, spokenYes } }`: an action tool never acts; it
    returns a proposal.
  - `{ "ok": false, "code", "message", "retryable"?, "candidates"? }`
- `POST <tools url>/_confirm` with `{ "proposalId", "ok" }` runs (or declines) exactly the stored proposal and
  returns a result. `spokenYes: false` means the person must tap to confirm instead of saying yes.

That is the two-step: propose, then confirm by the proposal's id. See `server/types.ts` for the full types and
`server/toolClient.ts` for the client. Tool calls time out after 6 seconds and redirects are refused.

## Security model

- The server needs `AGENT_SERVER_TOKEN` to start. App-facing routes require it; comparison is constant time.
- Tool servers are reached only at origins listed in `ALLOWED_TOOL_ORIGINS`; the token is never sent elsewhere.
- Each call has its own tool secret and event secret, random, held in memory, expiring (20 minutes). HeyKoala holds
  only the per-call secret, never the app's call token.
- A call's config is served once per call id.
- Actions only create proposals; only `_confirm` with the proposal's id acts. A new proposal replaces the old one.
- The deep model sees read tools only. Anything else is refused.
- Limits: a turn is bounded (6 model calls, 8 tool calls, 25 s, 1500 output tokens by default); the deep model is
  tighter; a call is capped at 40 tool calls by default; the app sets call length and silence limits.
- Keys and tokens are held in memory for the call and not logged. Tracing records figures, and text only when
  `ZESPAN_CAPTURE_TEXT=on`.

## Environment variables

Names only; set them in `.env.local` (not committed).

| Name | Purpose |
|---|---|
| `AGENT_SERVER_TOKEN` | required; the token the app presents |
| `ALLOWED_TOOL_ORIGINS` | comma-separated tool server origins |
| `PUBLIC_URL` | the public URL HeyKoala reaches (your tunnel); without it `/v1/voice/start` answers `not_set_up` |
| `VOICE_OUTBOUND_URL` | the app's queue of calls to place: every 15 s the server asks it for due calls (agent token), places each (one message to one person) and reports the result; after a call it also fetches the finished call's transcript and hands it to the app, never logging it; unset, nothing is polled |
| `AGENT_HOST` | bind address, default `127.0.0.1` |
| `AGENT_PORT` | port, default 8787; lets a second server run beside the first |
| `ZESPAN_API_KEY`, `ZESPAN_BASE_URL`, `ZESPAN_CAPTURE_TEXT`, `ZESPAN_ENVIRONMENT` | optional tracing |

The probe script also reads `HEYKOALA_VOICE_API`.

## Run it

```
deno task dev          # the server on 127.0.0.1:8787, with --env-file=.env.local and --watch
deno task fake-tools   # a fake tool server on :8788 (PORT to change); accepts any bearer token
deno task test         # tests
deno task check        # type check and lint
```

To try it, set `ALLOWED_TOOL_ORIGINS=http://127.0.0.1:8788`, run both tasks, and POST a `TurnRequest` to `/v1/turn`.

HeyKoala must reach `/v1/voice/*` from the internet. With a cloudflared quick tunnel:

```
cloudflared tunnel --url http://127.0.0.1:8787
```

Put the printed URL in `PUBLIC_URL` and restart. Only the server is exposed; its app-facing routes still need the token.

## Probe

`scripts/try-voice.ts` is a throwaway probe that runs one HeyKoala web call, to see what its worker sends and does:

```
deno run --env-file=.env.local --allow-net --allow-env scripts/try-voice.ts <public-url> [--slow|--fail] [--llm '<json>'] [--tts '<json>'] [--port N]
```

It serves a page, a token route, the config, a test tool and an events route. The key is read from the environment
and never printed.

## Licence

MIT, see `LICENSE`.
