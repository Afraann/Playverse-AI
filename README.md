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
| `POST /v1/voice/start` | the app, with the server token: starts a call, returns the room token |
| `POST /v1/voice/test` | the app, with the server token: checks a voice setup |
| `POST /v1/turn` | the app, with the server token: one text turn of the tool loop, streamed as server-sent events |
| `POST /v1/test` | the app, with the server token: checks a model provider |

Everything else answers 404; calls without credentials answer 401. Voice tool routes always answer HTTP 200 with a
sentence the voice can say.

## Tool protocol

The app implements a small HTTP tool server. Every request carries `Authorization: Bearer <call token>`.

- `GET <tools url>` returns `{ "tools": [ { name, description, input, risk, label } ] }`. `input` is a JSON Schema;
  `risk` is `read` or `confirm`; `label` is shown while the tool runs. Names match `[a-z_]{1,40}`.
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
| `ZESPAN_API_KEY`, `ZESPAN_BASE_URL`, `ZESPAN_CAPTURE_TEXT`, `ZESPAN_ENVIRONMENT` | optional tracing |

The probe script also reads `HEYKOALA_VOICE_API`. The port is fixed at 8787.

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
