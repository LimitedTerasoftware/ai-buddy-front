import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { buildSystemPrompt } from './core.js'
import { OUTPUT_AUDIO, VoiceError, errorBody } from './protocol.js'

const REALTIME_WS_BASE = 'wss://api.openai.com/v1/realtime'

export function resamplePcm16kTo24k(pcm16k, state = {}) {
  const count = Math.floor(pcm16k.length / 2)
  if (!count) return Buffer.alloc(0)
  const outCount = Math.floor(count * 1.5)
  const out = Buffer.allocUnsafe(outCount * 2)
  const prev = state.prevSample ?? pcm16k.readInt16LE(0)
  const sampleAt = index => (index < 0 ? prev : pcm16k.readInt16LE(Math.min(index, count - 1) * 2))
  for (let i = 0; i < outCount; i++) {
    const pos = i / 1.5
    const idx = Math.floor(pos)
    const frac = pos - idx
    const value = Math.round(sampleAt(idx) + (sampleAt(idx + 1) - sampleAt(idx)) * frac)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2)
  }
  state.prevSample = pcm16k.readInt16LE((count - 1) * 2)
  return out
}

export function createRealtimeBridge({ ticket, character, memories = [], env = process.env, emit, connectUpstream }) {
  if (!env.OPENAI_API_KEY && !connectUpstream) {
    throw new VoiceError('generation_failed', 'Configure OPENAI_API_KEY for realtime mode.', 503)
  }
  const model = env.OPENAI_REALTIME_MODEL || 'gpt-realtime'
  const url = `${REALTIME_WS_BASE}?model=${encodeURIComponent(model)}`
  const headers = { Authorization: `Bearer ${env.OPENAI_API_KEY || ''}` }
  const upstream = connectUpstream ? connectUpstream(url, headers) : new WebSocket(url, { headers })
  const queue = []
  const resampleState = {}
  let open = upstream.readyState === WebSocket.OPEN
  let closed = false
  let activeRequestId = null
  let pendingRequestId = null
  let outputSequence = 0
  let responseText = ''
  let lastTranscript = ''
  let audioPending = Buffer.alloc(0)
  let hasUncommittedAudio = false

  const sendUpstream = payload => {
    if (closed) return
    const raw = JSON.stringify(payload)
    if (open && upstream.readyState === WebSocket.OPEN) upstream.send(raw)
    else queue.push(raw)
  }

  const flushAudio = async (force = false) => {
    while (audioPending.length >= 4800 || (force && audioPending.length > 0)) {
      const size = Math.min(4800, audioPending.length)
      const chunk = audioPending.subarray(0, size)
      audioPending = audioPending.subarray(size)
      await emit({
        type: 'audio.output.chunk',
        request_id: activeRequestId,
        sequence: outputSequence++,
        data: chunk.toString('base64'),
        transfer_encoding: 'base64',
        ...OUTPUT_AUDIO
      })
    }
  }

  const initSession = () => {
    open = true
    const { system } = buildSystemPrompt({ character, language: ticket.body.language, memories })
    sendUpstream({
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: system,
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: {
              model: env.OPENAI_TRANSCRIPTION_MODEL || 'gpt-4o-mini-transcribe',
              ...(ticket.body.language ? { language: ticket.body.language } : {})
            },
            turn_detection: {
              type: 'semantic_vad',
              eagerness: 'high',
              create_response: true,
              interrupt_response: true
            }
          },
          output: {
            format: { type: 'audio/pcm', rate: 24000 },
            voice: character.voice || env.OPENAI_REALTIME_VOICE || 'marin',
            speed: ticket.body.speed ?? 0.85
          }
        }
      }
    })
    while (queue.length && upstream.readyState === WebSocket.OPEN) upstream.send(queue.shift())
  }

  if (open) initSession()
  else upstream.on('open', initSession)

  upstream.on('message', async raw => {
    if (closed) return
    let event
    try { event = JSON.parse(raw.toString()) } catch { return }
    try {
      if (event.type === 'input_audio_buffer.committed') {
        hasUncommittedAudio = false
      } else if (event.type === 'input_audio_buffer.speech_started' && activeRequestId) {
        audioPending = Buffer.alloc(0)
        await emit({ type: 'response.interrupted', request_id: activeRequestId })
      } else if (event.type === 'conversation.item.input_audio_transcription.completed') {
        lastTranscript = (event.transcript || '').trim()
        await emit({ type: 'input.transcript.final', request_id: activeRequestId || pendingRequestId, transcript_text: lastTranscript })
      } else if (event.type === 'response.created') {
        activeRequestId = pendingRequestId || event.response?.id || randomUUID()
        pendingRequestId = null
        outputSequence = 0
        responseText = ''
        audioPending = Buffer.alloc(0)
        await emit({ type: 'response.started', request_id: activeRequestId })
      } else if (event.type === 'response.output_audio.delta' || event.type === 'response.audio.delta') {
        if (!activeRequestId) activeRequestId = pendingRequestId || randomUUID()
        if (event.delta) {
          audioPending = Buffer.concat([audioPending, Buffer.from(event.delta, 'base64')])
          await flushAudio(false)
        }
      } else if (event.type === 'response.output_audio_transcript.done' || event.type === 'response.audio_transcript.done') {
        responseText = (event.transcript || '').trim()
        await emit({ type: 'response.text.final', request_id: activeRequestId, response_text: responseText })
      } else if (event.type === 'response.done') {
        await flushAudio(true)
        const requestId = activeRequestId || pendingRequestId || event.response?.id
        const status = event.response?.status
        activeRequestId = null
        if (status === 'failed') {
          await emit({ type: 'error', ...errorBody(new VoiceError('generation_failed', event.response?.status_details?.error?.message || 'Realtime response failed.', 502, true), requestId) })
          return
        }
        await emit({
          type: 'response.completed',
          request_id: requestId,
          session_id: ticket.body.session_id,
          status: status === 'cancelled' ? 'cancelled' : 'completed',
          transcript_text: lastTranscript,
          response_text: responseText,
          ...OUTPUT_AUDIO,
          language: ticket.body.language,
          character_id: character.character_id,
          configuration_version: character.version,
          mode: 'realtime'
        })
      } else if (event.type === 'error') {
        await emit({ type: 'error', ...errorBody(new VoiceError('generation_failed', event.error?.message || 'Realtime provider error.', 502, true), activeRequestId || pendingRequestId) })
      }
    } catch {
      // Ignore emit failures when client socket has already closed.
    }
  })

  upstream.on('error', async () => {
    if (closed) return
    await emit({ type: 'error', ...errorBody(new VoiceError('generation_failed', 'Realtime voice connection failed.', 502, true), activeRequestId || pendingRequestId) }).catch(() => {})
  })

  upstream.on('close', () => { closed = true })

  return {
    sendAudio(pcm16k) {
      const pcm24k = resamplePcm16kTo24k(pcm16k, resampleState)
      if (pcm24k.length) {
        hasUncommittedAudio = true
        sendUpstream({ type: 'input_audio_buffer.append', audio: pcm24k.toString('base64') })
      }
    },
    commitTurn(requestId) {
      pendingRequestId = requestId
      if (hasUncommittedAudio) {
        hasUncommittedAudio = false
        sendUpstream({ type: 'input_audio_buffer.commit' })
        if (!activeRequestId) sendUpstream({ type: 'response.create' })
      }
    },
    cancel() {
      audioPending = Buffer.alloc(0)
      if (activeRequestId) sendUpstream({ type: 'response.cancel' })
      activeRequestId = null
    },
    close() {
      closed = true
      queue.length = 0
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close()
    }
  }
}
