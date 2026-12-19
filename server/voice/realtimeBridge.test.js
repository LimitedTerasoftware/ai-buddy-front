import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { WebSocket } from 'ws'
import { VoiceCore } from './core.js'
import { VoiceStore } from './store.js'
import { createVoiceService } from './service.js'
import { tokenHash } from './protocol.js'
import { resamplePcm16kTo24k } from './realtimeBridge.js'

const device = { device_id: 'device-1', tenant_id: 'tenant-1', profile_ids: ['profile-1'], character_ids: ['buddy'], token_sha256: tokenHash('device-secret') }
const metadata = { device_id: device.device_id, profile_id: 'profile-1', character_id: 'buddy', mode: 'realtime' }

function createMockUpstream() {
  const sent = []
  const upstream = new EventEmitter()
  upstream.readyState = WebSocket.OPEN
  upstream.send = data => sent.push(JSON.parse(data))
  upstream.close = () => { upstream.readyState = WebSocket.CLOSED; upstream.emit('close') }
  return { upstream, sent }
}

test('resamplePcm16kTo24k converts 16kHz PCM16 to 24kHz PCM16 preserving continuity', () => {
  const pcm16k = Buffer.alloc(1600 * 2)
  for (let i = 0; i < 1600; i++) pcm16k.writeInt16LE(Math.round(Math.sin(i / 10) * 10000), i * 2)
  const state = {}
  const first = resamplePcm16kTo24k(pcm16k.subarray(0, 1600), state)
  const second = resamplePcm16kTo24k(pcm16k.subarray(1600), state)
  assert.equal(first.length, 2400)
  assert.equal(second.length, 2400)
  assert.ok(state.prevSample !== undefined)
})

test('full-duplex realtime mode streams audio continuously, supports barge-in, and forwards output chunks', async t => {
  const { upstream, sent } = createMockUpstream()
  const store = new VoiceStore()
  const provider = { id: 'mock', models: {} }
  const core = new VoiceCore({ store, provider, devices: [device], log: () => {} })
  const server = createVoiceService({
    core, devices: [device], websocketUrl: 'ws://127.0.0.1/v1/voice/stream',
    env: { OPENAI_API_KEY: 'test-key' }, connectUpstream: () => upstream
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })

  const base = `http://127.0.0.1:${server.address().port}`
  const res = await fetch(`${base}/api/voice/websocket`, {
    method: 'POST',
    headers: { Authorization: 'Bearer device-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify(metadata)
  })
  const session = await res.json()
  assert.equal(res.status, 200)
  assert.equal(session.duplex, true)
  assert.equal(session.live_api, true)

  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/v1/voice/stream`, session.websocket_subprotocols)
  t.after(() => ws.terminate())
  const events = [], waiters = []
  ws.on('message', data => {
    const event = JSON.parse(data.toString()); events.push(event)
    for (const entry of [...waiters]) {
      if (entry.match(event)) { clearTimeout(entry.timer); waiters.splice(waiters.indexOf(entry), 1); entry.resolve(event) }
    }
  })
  const next = match => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for realtime event')), 3000)
    waiters.push({ match, resolve, timer })
  })

  await once(ws, 'open')
  const ready = next(e => e.type === 'session.ready')
  ws.send(JSON.stringify({
    type: 'session.start', protocol_version: '1', device_id: 'device-1', profile_id: 'profile-1',
    character_id: 'buddy', session_id: session.session_id, language: 'en',
    input_audio: session.input_audio, output_audio: session.output_audio
  }))
  const readyEvent = await ready
  assert.equal(readyEvent.duplex, true)
  assert.equal(sent[0].type, 'session.update')
  assert.equal(sent[0].session.audio.input.format.rate, 24000)

  // Stream initial mic chunk (16kHz) and verify it is immediately resampled and sent upstream.
  ws.send(JSON.stringify({ type: 'audio.input', sequence: 0, data: Buffer.alloc(1600, 1).toString('base64') }))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(sent.some(msg => msg.type === 'input_audio_buffer.append'))

  // Simulate upstream response starting and streaming 24kHz PCM delta.
  const started = next(e => e.type === 'response.started')
  const audioOut = next(e => e.type === 'audio.output.chunk')
  upstream.emit('message', JSON.stringify({ type: 'response.created', response: { id: 'resp-1' } }))
  upstream.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(4800, 3).toString('base64') }))
  await started
  const chunkEvent = await audioOut
  assert.equal(chunkEvent.sample_rate_hz, 24000)

  // Full duplex: sending mic audio WHILE response is active must succeed (no session_busy) and trigger barge-in on speech_started.
  const interrupted = next(e => e.type === 'response.interrupted')
  ws.send(JSON.stringify({ type: 'audio.input', sequence: 1, data: Buffer.alloc(1600, 2).toString('base64') }))
  upstream.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_started' }))
  await interrupted

  // Simulate completion of turn.
  const completed = next(e => e.type === 'response.completed')
  upstream.emit('message', JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: 'Hi friend!' }))
  upstream.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'resp-1', status: 'completed' } }))
  const doneEvent = await completed
  assert.equal(doneEvent.mode, 'realtime')
  assert.equal(doneEvent.response_text, 'Hi friend!')
  assert.equal(events.some(e => e.type === 'error'), false)
})
