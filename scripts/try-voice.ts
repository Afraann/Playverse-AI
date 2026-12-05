// K0 probe: one throwaway HeyKoala web call, to settle what its worker really sends and does.
//
//   deno run --env-file=.env.local --allow-net --allow-env scripts/try-voice.ts <public-url> \
//     [--slow|--fail] [--llm '<json>'] [--tts '<json>'] [--port N]
//
// Routes: GET / (page), GET /token, POST /config, POST /tool/get_time, POST /events.
// The key (HEYKOALA_VOICE_API) is read from the environment and never printed.

const WORKER = 'https://worker.heykoala.ai'
// The organisers' 6-page guide, option 1 of each (the known-good baseline).
const DEFAULT_LLM = '{"provider":"bedrock","config":{"model":"global.anthropic.claude-haiku-4-5-20251001-v1:0","temperature":0.4}}'
const DEFAULT_STT = '{"provider":"sarvam","config":{"model":"saaras:v3","language":"en-IN"}}'
const DEFAULT_TTS =
  '{"provider":"inference","config":{"model":"cartesia/sonic-3","voice":"95d51f79-c397-46f9-b49a-23763d3eaa2d","language":"en"}}'

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function parseJson(label: string, raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    console.error(label + ' is not valid JSON')
    Deno.exit(2)
  }
}

const args = Deno.args
const publicUrl = (args.find((a) => /^https?:\/\//.test(a)) ?? '').replace(/\/+$/, '')
if (!publicUrl) {
  console.error('usage: try-voice.ts <public-url> [--slow|--fail] [--llm <json>] [--tts <json>] [--port N]')
  Deno.exit(2)
}
const slow = args.includes('--slow')
const fail = args.includes('--fail')
const port = Number(flagValue(args, '--port') ?? '8787')
const older = args.includes('--older')
const refuse = args.includes('--refuse')
const llmRaw = flagValue(args, '--llm')
const sttRaw = flagValue(args, '--stt')
const ttsRaw = flagValue(args, '--tts')
const vadRaw = flagValue(args, '--vad')
const llmConfig = llmRaw === 'none' ? undefined : parseJson('--llm', llmRaw ?? DEFAULT_LLM)
const sttConfig = sttRaw === 'none' ? undefined : parseJson('--stt', sttRaw ?? DEFAULT_STT)
const ttsConfig = ttsRaw === 'none' ? undefined : parseJson('--tts', ttsRaw ?? DEFAULT_TTS)
const vadConfig = vadRaw ? parseJson('--vad', vadRaw) : undefined

const stamp = () => new Date().toISOString().slice(11, 23)
const log = (...parts: unknown[]) => console.log(stamp(), ...parts)
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const headerNames = (req: Request) => [...req.headers.keys()].sort().join(', ')

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>K0 voice probe</title>
<style>body{font:14px system-ui;margin:2rem;max-width:50rem}pre{background:#111;color:#ddd;padding:1rem;height:24rem;overflow:auto}input{width:28rem}</style>
<h1>K0 voice probe</h1>
<p><button id="start">Start</button> <button id="end">End</button></p>
<p>Or paste a token: <input id="tok" placeholder="token"> <button id="join">Join with token</button></p>
<pre id="log"></pre>
<script type="module">
import { HeyKoalaCall } from 'https://esm.sh/@heykoalaai/client@0.2.0'
const out = document.getElementById('log')
const say = (kind, data) => {
  out.textContent += new Date().toISOString().slice(11, 23) + ' ' + kind + ' ' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\\n'
  out.scrollTop = out.scrollHeight
}
const call = new HeyKoalaCall()
call.on('status', (s) => say('status', s))
call.on('transcript', (t) => say('transcript', t))
call.on('error', (e) => say('error', { code: e && e.code, message: e && e.message }))
document.getElementById('start').onclick = () =>
  call.start({ getToken: async () => (await (await fetch('/token')).json()).token })
document.getElementById('join').onclick = () => {
  const token = document.getElementById('tok').value.trim()
  if (token) call.start({ token })
}
document.getElementById('end').onclick = () => call.end()
</script>
`

async function handle(req: Request): Promise<Response> {
  const { pathname } = new URL(req.url)

  if (req.method === 'GET' && pathname === '/') {
    return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })
  }

  if (req.method === 'GET' && pathname === '/token') {
    const key = Deno.env.get('HEYKOALA_VOICE_API')
    if (!key) return json({ error: 'HEYKOALA_VOICE_API is not set' }, 500)
    const res = await fetch(WORKER + '/webCall', {
      method: 'POST',
      headers: { 'X-API-Key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        participant_name: 'K0 probe',
        participant_identity: 'k0-probe-' + crypto.randomUUID().slice(0, 8),
        webhook_url: publicUrl + '/config',
        metadata: { probe: 'k0' },
        noise_cancellation: true,
        noise_cancellation_provider: 'krisp_viva',
        noise_cancellation_level: 75,
      }),
    })
    const body = await res.json().catch(() => ({})) as { token?: string; room_name?: string }
    log('/token ->', res.status, 'room_name:', body.room_name ?? '(none)')
    if (!res.ok || !body.token) return json({ error: 'webCall failed', status: res.status }, 502)
    return json({ token: body.token })
  }

  if (req.method === 'POST' && pathname === '/config') {
    const raw = await req.text()
    log('/config headers:', headerNames(req))
    log('/config body:', raw)
    if (refuse) return json({ allow: false })
    const config: Record<string, unknown> = {
      system_prompt:
        'You are a test assistant. Answer in one sentence. Use your tool for any question about time.',
      model_type: 'standard',
      first_message: 'Hello, this is a test.',
      call_event_webhook: {
        webhook_url: publicUrl + '/events',
        call_events: ['room_started', 'room_finished', 'participant_joined', 'participant_left'],
      },
      tools: [{
        name: 'get_time',
        description: 'Get the current time in a city. Use for any question about the time.',
        method: 'POST',
        url: publicUrl + '/tool/get_time',
        headers: { Authorization: 'Bearer probe' },
        parameters: [
          { name: 'city', type: 'string', description: 'City name, e.g. Mumbai', required: true, location: 'body' },
          { name: 'hours_ahead', type: 'number', description: 'Hours from now', required: false, location: 'body' },
          { name: 'exact', type: 'boolean', description: 'Whether to give the exact minute', required: false, location: 'body' },
        ],
      }],
    }
    if (llmConfig) config.llm_config = llmConfig
    if (sttConfig) config.stt_config = sttConfig
    if (ttsConfig) config.tts_config = ttsConfig
    if (vadConfig) config.vad_config = vadConfig
    if (older) Object.assign(config, { thinking_sound: true, background_sound: false, max_call_duration: 120 })
    log('/config answer: llm', JSON.stringify(llmConfig ?? null), '| stt', JSON.stringify(sttConfig ?? null), '| tts', JSON.stringify(ttsConfig ?? null))
    return json(config)
  }

  if (req.method === 'POST' && pathname === '/tool/get_time') {
    const t0 = performance.now()
    const raw = await req.text()
    log('/tool/get_time headers:', headerNames(req))
    log('/tool/get_time body:', raw)
    if (slow) await new Promise((r) => setTimeout(r, 9000))
    const ms = Math.round(performance.now() - t0)
    if (fail) {
      log('/tool/get_time answered 500 after', ms, 'ms')
      return json({ ok: false }, 500)
    }
    log('/tool/get_time answered 200 after', ms, 'ms')
    return json({ ok: true, data: { time: '6:40 pm' } })
  }

  if (req.method === 'POST' && pathname === '/events') {
    log('/events body:', await req.text())
    return json({ ok: true })
  }

  return json({ error: 'not found' }, 404)
}

log('try-voice on port', port, '| public url', publicUrl, '| mode', fail ? 'fail' : slow ? 'slow' : 'normal')
Deno.serve({ port, hostname: '127.0.0.1' }, async (req) => {
  try {
    return await handle(req)
  } catch (e) {
    log('handler error:', e instanceof Error ? e.name : 'unknown')
    return json({ error: 'internal' }, 500)
  }
})
