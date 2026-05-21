import http from 'node:http'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const configPath = resolve(dirname(fileURLToPath(import.meta.url)), 'config.ini')
const config = parseIni(existsSync(configPath) ? readFileSync(configPath, 'utf8') : '')
const get = (section, key) => config[`${section}.${key}`] ?? config[key]

const port = Number(process.env.FAIA_PROXY_PORT || get('faia', 'proxy_port') || 3456)
const upstream = (
  process.env.FAIA_UPSTREAM_BASE_URL ||
  get('faia', 'base_url') ||
  ''
).replace(/\/+$/, '')
const apiKey =
  get('faia', 'api_key') ||
  process.env.FAIA_API_KEY ||
  process.env.ANTHROPIC_API_KEY
const logPath = resolve(dirname(fileURLToPath(import.meta.url)), 'faia-proxy.log')
let upstreamQueue = Promise.resolve()
let nextRequestId = 1
let queuedRequests = 0
let activeRequests = 0
const upstreamTimeoutMs = Number(get('faia', 'upstream_timeout_ms') || 180000)
const streamIdleTimeoutMs = Number(get('faia', 'stream_idle_timeout_ms') || 90000)

function log(message) {
  appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`)
}

function msSince(startedAt) {
  return `${Date.now() - startedAt}ms`
}

function summarizePayload(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const inputChars = messages.reduce(
    (sum, message) => sum + String(message.content || '').length,
    0,
  )
  return `messages=${messages.length} chars=${inputChars} tools=${
    payload.tools?.length || 0
  } max_tokens=${payload.max_tokens ?? ''}`
}

function parseIni(text) {
  const values = Object.create(null)
  let section = ''

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/)
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase()
      continue
    }
    const equals = trimmed.indexOf('=')
    if (equals < 0) continue
    const key = trimmed.slice(0, equals).trim().toLowerCase()
    let value = trimmed.slice(equals + 1).trim()
    if (
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) &&
      value.length >= 2
    ) {
      value = value.slice(1, -1)
    }
    values[section ? `${section}.${key}` : key] = value
  }

  return values
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => {
      body += chunk
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  return content
    .map(part => {
      if (part?.type === 'text') return part.text || ''
      if (part?.type === 'tool_result') {
        if (typeof part.content === 'string') return part.content
        return textFromContent(part.content)
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function convertMessages(messages = [], system) {
  const converted = []
  if (system) {
    converted.push({
      role: 'system',
      content: Array.isArray(system) ? textFromContent(system) : String(system),
    })
  }

  for (const message of messages) {
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = textFromContent(message.content)
    if (content) converted.push({ role, content })
  }

  return converted.length ? converted : [{ role: 'user', content: '' }]
}

function convertTools(tools = []) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.input_schema || { type: 'object', properties: {} },
    },
  }))
}

function sse(res, event, data) {
  res.write(`event: ${event}\n`)
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

function safeJsonParse(text, fallback = {}) {
  try {
    return JSON.parse(text || '{}')
  } catch {
    return fallback
  }
}

function toAnthropicContent(choice) {
  const message = choice?.message || {}
  if (message.tool_calls?.length) {
    return message.tool_calls.map(call => ({
      type: 'tool_use',
      id: call.id || `toolu_${Date.now()}`,
      name: call.function?.name || '',
      input: safeJsonParse(call.function?.arguments, {}),
    }))
  }
  return [{ type: 'text', text: message.content || '' }]
}

function toAnthropicStopReason(reason) {
  if (reason === 'tool_calls') return 'tool_use'
  if (reason === 'length') return 'max_tokens'
  return 'end_turn'
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function runUpstreamExclusive(task) {
  const previous = upstreamQueue.catch(() => {})
  let release
  upstreamQueue = new Promise(resolve => {
    release = resolve
  })

  await previous
  try {
    return await task()
  } finally {
    release()
  }
}

async function postUpstream(id, payload) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const startedAt = Date.now()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), upstreamTimeoutMs)
    let upstreamRes

    try {
      log(
        `#${id} upstream_start attempt=${attempt} timeout=${upstreamTimeoutMs}ms`,
      )
      upstreamRes = await fetch(`${upstream}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
    } catch (error) {
      clearTimeout(timeout)
      const message = error instanceof Error ? error.message : String(error)
      log(`#${id} upstream_fetch_error attempt=${attempt} elapsed=${msSince(startedAt)} error=${message}`)
      return {
        error: {
          status: 504,
          statusText: 'Upstream request failed',
          detail: message,
        },
      }
    } finally {
      clearTimeout(timeout)
    }

    if (upstreamRes.ok) {
      log(
        `#${id} upstream_headers status=${upstreamRes.status} attempt=${attempt} elapsed=${msSince(startedAt)}`,
      )
      return { upstreamRes }
    }

    const detail = await upstreamRes.text()
    const canRetry =
      upstreamRes.status === 429 &&
      detail.includes('session_concurrency_limit') &&
      attempt < 4

    log(
      `#${id} upstream_status=${upstreamRes.status} attempt=${attempt} elapsed=${msSince(startedAt)} detail=${detail.slice(
        0,
        200,
      )}`,
    )

    if (!canRetry) {
      return {
        error: {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          detail,
        },
      }
    }

    await sleep(1200 * attempt)
  }
}

async function handleMessages(req, res) {
  const id = nextRequestId++
  const startedAt = Date.now()
  let responseFinished = false
  res.on('finish', () => {
    responseFinished = true
    log(`#${id} response_finish elapsed=${msSince(startedAt)} status=${res.statusCode}`)
  })
  res.on('close', () => {
    log(
      `#${id} response_close elapsed=${msSince(startedAt)} finished=${responseFinished} writableEnded=${res.writableEnded}`,
    )
  })
  req.on('aborted', () => {
    log(`#${id} request_aborted elapsed=${msSince(startedAt)}`)
  })
  req.on('close', () => {
    log(`#${id} request_close elapsed=${msSince(startedAt)}`)
  })

  log(`#${id} ${req.method} ${req.url}`)
  if (!upstream || !apiKey) {
    log(`#${id} configuration_error upstream=${!!upstream} api_key=${!!apiKey}`)
    sendJson(res, 500, {
      type: 'error',
      error: { type: 'configuration_error', message: 'FAIA proxy is not configured' },
    })
    return
  }

  const raw = await readBody(req)
  const body = JSON.parse(raw || '{}')
  const stream = body.stream !== false
  const payload = {
    model: body.model,
    messages: convertMessages(body.messages, body.system),
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    stream,
    tools: convertTools(body.tools),
  }

  Object.keys(payload).forEach(key => payload[key] === undefined && delete payload[key])

  // Non-streaming requests (model info, token count, title gen) are fast —
  // run them concurrently to avoid head-of-line blocking behind a long stream.
  if (!stream) {
    activeRequests += 1
    log(
      `#${id} request_ready model=${body.model || ''} stream=false active=${activeRequests} ${summarizePayload(payload)}`,
    )
    try {
      await forwardMessages(id, body, payload, stream, res, startedAt)
    } finally {
      activeRequests -= 1
      log(`#${id} direct_done active=${activeRequests} total=${msSince(startedAt)}`)
    }
    return
  }

  // Streaming requests use the exclusive queue to stay under upstream concurrency limits.
  queuedRequests += 1
  log(
    `#${id} request_ready model=${body.model || ''} stream=true queue_waiting=${queuedRequests - 1} active=${activeRequests} ${summarizePayload(payload)}`,
  )

  await runUpstreamExclusive(async () => {
    queuedRequests -= 1
    activeRequests += 1
    log(`#${id} queue_enter active=${activeRequests} waited=${msSince(startedAt)}`)
    try {
      await forwardMessages(id, body, payload, stream, res, startedAt)
    } finally {
      activeRequests -= 1
      log(`#${id} queue_leave active=${activeRequests} total=${msSince(startedAt)}`)
    }
  })
}

async function forwardMessages(id, body, payload, stream, res, startedAt) {
  const result = await postUpstream(id, payload)

  if (result?.error) {
    log(`#${id} send_error status=${result.error.status} total=${msSince(startedAt)}`)
    sendJson(res, result.error.status, {
      type: 'error',
      error: {
        type: 'api_error',
        message: result.error.detail || result.error.statusText,
      },
    })
    return
  }

  const upstreamRes = result.upstreamRes

  if (!stream) {
    const data = await upstreamRes.json()
    log(
      `#${id} upstream_status=200 non_stream stop=${data.choices?.[0]?.finish_reason || ''} total=${msSince(startedAt)}`,
    )
    sendJson(res, 200, {
      id: data.id || `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: toAnthropicContent(data.choices?.[0]),
      stop_reason: toAnthropicStopReason(data.choices?.[0]?.finish_reason),
      stop_sequence: null,
      usage: {
        input_tokens: data.usage?.prompt_tokens || 0,
        output_tokens: data.usage?.completion_tokens || 0,
      },
    })
    return
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })

  log(`#${id} sse_start total=${msSince(startedAt)}`)
  const messageId = `msg_${Date.now()}`
  sse(res, 'message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  })

  const reader = upstreamRes.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let chunkCount = 0
  let deltaCount = 0
  let textChars = 0
  let contentIndex = 0
  let textBlockOpen = false
  let finishReason = 'end_turn'
  const toolCallStates = new Map()

  while (true) {
    const idle = setTimeout(() => reader.cancel(), streamIdleTimeoutMs)
    const { value, done } = await reader.read()
    clearTimeout(idle)
    if (done) break
    chunkCount += 1
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split(/\r?\n\r?\n/)
    buffer = parts.pop() || ''

    for (const part of parts) {
      const line = part.split(/\r?\n/).find(item => item.startsWith('data:'))
      if (!line) continue
      const json = line.slice(5).trim()
      if (!json || json === '[DONE]') continue
      const chunk = JSON.parse(json)
      const choice = chunk.choices?.[0]
      if (choice?.finish_reason) {
        finishReason = toAnthropicStopReason(choice.finish_reason)
      }

      const text = choice?.delta?.content
      if (text) {
        // Close any open tool_use blocks before switching back to text
        for (const [, tcState] of toolCallStates) {
          if (tcState.started && tcState.blockIndex >= 0) {
            sse(res, 'content_block_stop', {
              type: 'content_block_stop',
              index: tcState.blockIndex,
            })
            tcState.started = false
          }
        }

        if (!textBlockOpen) {
          sse(res, 'content_block_start', {
            type: 'content_block_start',
            index: contentIndex,
            content_block: { type: 'text', text: '' },
          })
          textBlockOpen = true
        }
        deltaCount += 1
        textChars += text.length
        sse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: contentIndex,
          delta: { type: 'text_delta', text },
        })
      }

      for (const toolDelta of choice?.delta?.tool_calls || []) {
        const index = toolDelta.index ?? toolCallStates.size

        // Close any open text block before starting tool_use blocks
        if (textBlockOpen) {
          sse(res, 'content_block_stop', {
            type: 'content_block_stop',
            index: contentIndex,
          })
          contentIndex += 1
          textBlockOpen = false
        }

        let tcState = toolCallStates.get(index)
        if (!tcState) {
          tcState = {
            id: toolDelta.id || '',
            name: '',
            arguments: '',
            started: false,
            blockIndex: -1,
          }
          toolCallStates.set(index, tcState)
        }

        if (toolDelta.id) tcState.id = toolDelta.id
        if (toolDelta.function?.name) tcState.name += toolDelta.function.name
        if (toolDelta.function?.arguments) {
          tcState.arguments += toolDelta.function.arguments
        }

        // Start the tool_use block once we have an id
        if (!tcState.started && tcState.id) {
          tcState.blockIndex = contentIndex++
          sse(res, 'content_block_start', {
            type: 'content_block_start',
            index: tcState.blockIndex,
            content_block: {
              type: 'tool_use',
              id: tcState.id,
              name: tcState.name,
              input: {},
            },
          })
          tcState.started = true
        }

        // Stream arguments progressively
        if (tcState.started && toolDelta.function?.arguments) {
          sse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: tcState.blockIndex,
            delta: {
              type: 'input_json_delta',
              partial_json: toolDelta.function.arguments,
            },
          })
        }
      }
    }
  }

  // Close any still-open text block
  if (textBlockOpen) {
    sse(res, 'content_block_stop', {
      type: 'content_block_stop',
      index: contentIndex,
    })
    textBlockOpen = false
  }

  // Close started tool_use blocks
  for (const [, tcState] of [...toolCallStates.entries()].sort((a, b) => a[0] - b[0])) {
    if (tcState.started) {
      sse(res, 'content_block_stop', {
        type: 'content_block_stop',
        index: tcState.blockIndex,
      })
    }
  }

  // Fallback: tool calls that never got started (no id in stream)
  for (const [index, tcState] of [...toolCallStates.entries()].sort((a, b) => a[0] - b[0])) {
    if (!tcState.started) {
      const fallbackId = tcState.id || `toolu_${Date.now()}_${index}`
      const blockIndex = contentIndex++
      sse(res, 'content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: {
          type: 'tool_use',
          id: fallbackId,
          name: tcState.name,
          input: {},
        },
      })
      if (tcState.arguments) {
        sse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: {
            type: 'input_json_delta',
            partial_json: tcState.arguments,
          },
        })
      }
      sse(res, 'content_block_stop', {
        type: 'content_block_stop',
        index: blockIndex,
      })
    }
  }

  if (toolCallStates.size > 0) finishReason = 'tool_use'

  log(
    `#${id} upstream_status=200 stream_done chunks=${chunkCount} text_deltas=${deltaCount} chars=${textChars} tool_calls=${toolCallStates.size} stop=${finishReason} total=${msSince(startedAt)}`,
  )
  sse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: finishReason, stop_sequence: null },
    usage: { output_tokens: 0 },
  })
  sse(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

const server = http.createServer((req, res) => {
  void (async () => {
    try {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && (pathname === '/v1/messages' || pathname === '/messages')) {
        await handleMessages(req, res)
        return
      }
      log(`not_found ${req.method} ${req.url}`)
      sendJson(res, 404, { error: 'faia_proxy_not_found', path: req.url })
    } catch (error) {
      sendJson(res, 500, {
        type: 'error',
        error: {
          type: 'proxy_error',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  })()
})

server.listen(port, '127.0.0.1')
server.on('error', error => {
  if (error.code === 'EADDRINUSE') process.exit(0)
  throw error
})
