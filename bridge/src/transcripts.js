import fs from 'node:fs'
import path from 'node:path'

const SESSION_FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i
/** After this silence, an unfinished turn counts as stopped, for example when Conductor quit in the middle of it. */
const STALE_TURN_MS = 10 * 60 * 1000
const INTERRUPTED = '[Request interrupted by user'
const MAX_FOLDER_NAME = 200

/** Claude Code names the transcript folder after the working directory. */
export function transcriptFolder(claudeDir, cwd) {
  const projects = path.join(claudeDir, 'projects')
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const exact = path.join(projects, name)
  if (name.length <= MAX_FOLDER_NAME || fs.existsSync(exact)) return exact
  // Claude Code shortens a long name and adds a hash.
  const prefix = name.slice(0, MAX_FOLDER_NAME)
  const shortened = fs.existsSync(projects) ? fs.readdirSync(projects).find((entry) => entry.startsWith(prefix)) : null
  return shortened ? path.join(projects, shortened) : exact
}

export function listSessionFiles(claudeDir, cwd) {
  const folder = transcriptFolder(claudeDir, cwd)
  let names
  try {
    names = fs.readdirSync(folder)
  } catch {
    return []
  }
  return names.flatMap((name) => {
    const id = SESSION_FILE.exec(name)?.[1]
    if (!id) return []
    const file = path.join(folder, name)
    try {
      return [{ id, file, mtimeMs: fs.statSync(file).mtimeMs }]
    } catch {
      return []
    }
  })
}

const textOf = (blocks) => blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n')

/** Conductor puts its own instructions in front of a prompt. They are noise on a phone. */
const cleanPrompt = (text) => text.replace(/<(system_instruction|system-instruction|system-reminder)>[\s\S]*?<\/\1>/g, '').trim()

/** Pictures in tool results are base64 text of several megabytes, and the app shows only the text. */
function withoutPictures(blocks) {
  return blocks
    .filter((block) => block.type !== 'image')
    .map((block) => (Array.isArray(block.content) ? { ...block, content: withoutPictures(block.content) } : block))
}

/** One transcript file, read incrementally: a poll parses only the lines that are new. */
export class Transcript {
  constructor(sessionId, file, clientIdFor = () => null) {
    this.sessionId = sessionId
    this.file = file
    this.clientIdFor = clientIdFor
    this.reset()
  }

  reset() {
    this.offset = 0
    this.rest = Buffer.alloc(0)
    this.lineNumber = 0
    this.messages = []
    this.indexById = new Map()
    this.isTurnOpen = false
    this.lastError = null
    this.model = null
    this.title = null
    this.firstPrompt = null
    this.mtimeMs = 0
  }

  refresh() {
    let stat
    try {
      stat = fs.statSync(this.file)
    } catch {
      return this
    }
    if (stat.size < this.offset) this.reset()
    this.mtimeMs = stat.mtimeMs
    if (stat.size === this.offset) return this
    const chunk = Buffer.alloc(stat.size - this.offset)
    const descriptor = fs.openSync(this.file, 'r')
    let bytesRead
    try {
      bytesRead = fs.readSync(descriptor, chunk, 0, chunk.length, this.offset)
    } finally {
      fs.closeSync(descriptor)
    }
    this.offset += bytesRead
    const data = Buffer.concat([this.rest, chunk.subarray(0, bytesRead)])
    const end = data.lastIndexOf(0x0a) + 1
    this.rest = data.subarray(end)
    for (const line of data.subarray(0, end).toString('utf8').split('\n')) if (line) this.#addLine(line)
    return this
  }

  isWorking(now = Date.now()) {
    return this.isTurnOpen && now - this.mtimeMs < STALE_TURN_MS
  }

  get name() {
    return this.title ?? this.firstPrompt?.split('\n')[0].slice(0, 60) ?? null
  }

  /** The messages after [id], or null when the transcript has no such message. */
  after(id) {
    const index = this.indexById.get(id)
    return index === undefined ? null : this.messages.slice(index + 1)
  }

  #addLine(text) {
    this.lineNumber++
    let line
    try {
      line = JSON.parse(text)
    } catch {
      return
    }
    if (line.type === 'ai-title' && !this.hasCustomTitle) this.title = line.aiTitle ?? this.title
    if (line.type === 'custom-title') {
      this.title = line.customTitle ?? this.title
      this.hasCustomTitle = true
    }
    if (line.isSidechain) return
    if (line.type === 'assistant') this.#addAssistant(line)
    if (line.type === 'user') this.#addUser(line)
    if (line.type === 'system' && line.subtype === 'turn_duration') this.#addTurnEnd(line)
  }

  #addAssistant(line) {
    if (!line.message) return
    const blocks = Array.isArray(line.message.content) ? line.message.content : []
    if (line.isApiErrorMessage) {
      this.lastError = { message: textOf(blocks) || 'The agent stopped with an error.', at: line.timestamp }
      this.isTurnOpen = false
    } else {
      this.lastError = null
      this.model = line.message.model ?? this.model
      this.isTurnOpen = [null, undefined, 'tool_use', 'pause_turn'].includes(line.message.stop_reason)
    }
    this.#addAgentEvent(line, { type: 'assistant', message: { role: 'assistant', model: line.message.model, content: blocks } })
  }

  #addUser(line) {
    if (line.isMeta || line.isCompactSummary || !line.message) return
    const { content } = line.message
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? []
    if (blocks.some((block) => block.type === 'tool_result')) {
      this.isTurnOpen = true
      this.#addAgentEvent(line, { type: 'user', message: { role: 'user', content: withoutPictures(blocks) } })
      return
    }
    const raw = textOf(blocks)
    if (raw.startsWith(INTERRUPTED)) {
      this.isTurnOpen = false
      this.#addAgentEvent(line, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Stopped.' }] } })
      return
    }
    const prompt = cleanPrompt(raw)
    // Slash commands that run inside Claude Code leave tagged lines, which are not prompts.
    if (!prompt || /^<(command-|local-command-|bash-)/.test(prompt)) return
    this.isTurnOpen = true
    this.lastError = null
    this.firstPrompt ??= prompt
    this.#add(line, 'userMessage', { type: 'userMessage', id: this.clientIdFor(this.sessionId, raw, line.uuid) ?? line.uuid, message: prompt, state: 'sent' })
  }

  #addTurnEnd(line) {
    this.isTurnOpen = false
    this.#addAgentEvent(line, { type: 'result', is_error: false, duration_ms: line.durationMs })
  }

  #addAgentEvent(line, rawPayload) {
    this.#add(line, 'agent', { type: 'agent', rawPayload: { ...rawPayload, parent_tool_use_id: null } })
  }

  #add(line, type, content) {
    const id = line.uuid
    if (!id || this.indexById.has(id)) return
    this.indexById.set(id, this.messages.length)
    this.messages.push({ id, sessionId: this.sessionId, sessionIndex: this.lineNumber, type, content: { eventId: id, ...content }, receivedAt: line.timestamp ?? new Date(0).toISOString() })
  }
}
