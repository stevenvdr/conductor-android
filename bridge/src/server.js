import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { readJson, writeJson } from './config.js'
import { ApiError } from './errors.js'
import { Transcript, listSessionFiles, transcriptFolder } from './transcripts.js'
import { stableId } from './workspaces.js'

const MAX_BODY_BYTES = 1_000_000
const MAX_PAGE = 100
const DEFAULT_PAGE = 5
const MAX_SENT_PROMPTS = 200
/** The transcript file can get its last lines just after the process ends. */
const SETTLE_MS = 2_000

const EMPTY_STATE = { workspaceNames: {}, archivedWorkspaces: {}, archivedSessions: {}, sessions: {}, sentPrompts: [] }

/** Serves the part of the Conductor `/v0` API that the Android app uses, from the worktrees and transcripts on this Mac. */
export class Bridge {
  constructor({ config, name, pairing, workspaces, runner, now = Date.now }) {
    Object.assign(this, { config, name, pairing, workspaces, runner, now })
    this.stateFile = path.join(config.stateDir, 'state.json')
    this.state = { ...structuredClone(EMPTY_STATE), ...readJson(this.stateFile, {}) }
    this.transcripts = new Map()
    this.routes = this.#routes()
  }

  listen(credentials, port, host) {
    const server = https.createServer({ key: credentials.key, cert: credentials.cert, minVersion: 'TLSv1.2' }, (request, response) => this.handle(request, response))
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve(server))
    })
  }

  async handle(request, response) {
    const url = new URL(request.url, 'https://bridge')
    try {
      const body = await this.#dispatch(request, url)
      send(response, body?.httpStatus ?? 200, body?.httpStatus ? body.body : body)
    } catch (error) {
      if (!(error instanceof ApiError)) console.error(`${request.method} ${url.pathname} failed:`, error)
      const known = error instanceof ApiError ? error : new ApiError(500, 'INTERNAL', 'The bridge on your Mac failed. See its log.')
      send(response, known.status, { userMessage: known.message, code: known.code })
    }
  }

  async #dispatch(request, url) {
    if (request.method === 'POST' && url.pathname === '/pair') return this.#pair(await readBody(request))
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
    if (!this.pairing.authenticate(token)) throw new ApiError(401, 'UNAUTHORIZED', 'This phone is not paired with the Mac. Scan a new QR code.')
    for (const [method, pattern, handler] of this.routes) {
      const match = method === request.method && pattern.exec(url.pathname)
      if (match) return handler(match[1], method === 'POST' ? await readBody(request) : null, url.searchParams)
    }
    throw new ApiError(404, 'NOT_FOUND', 'Your Mac does not support this action.')
  }

  #pair({ code, deviceName }) {
    const token = this.pairing.redeem(code, deviceName)
    if (!token) throw new ApiError(403, 'PAIRING_REJECTED', 'This QR code is used or expired. Run "conductor-bridge pair" for a new one.')
    console.log(`Paired with ${deviceName || 'a phone'}.`)
    return { token, name: this.name }
  }

  #routes() {
    const id = '([0-9a-f-]{36})'
    const route = (method, template, handler) => [method, new RegExp(`^${template.replace(':id', id)}$`), handler]
    return [
      route('GET', '/me', () => ({ userId: stableId('mac', this.name), name: this.name, authMethod: 'api-key' })),
      route('GET', '/v0/projects', async (_, __, query) => page((await this.workspaces.listProjects()).map(projectBody), query)),
      route('GET', '/v0/favorite-models', () => ({ favoriteModels: [] })),
      route('GET', '/v0/sections', async (_, __, query) => page(await this.#sections(), query)),
      route('GET', '/v0/workspaces', async (_, __, query) => page(await this.#workspaceList(query), query)),
      route('POST', '/v0/workspaces', (_, body) => this.#createWorkspace(body)),
      route('GET', '/v0/workspaces/:id', async (id) => this.#workspaceBody(await this.#workspace(id))),
      route('GET', '/v0/workspaces/:id/status', async (id) => {
        const workspace = this.#workspaceBody(await this.#workspace(id))
        return { workspaceId: id, status: workspace.state, updatedAt: workspace.lastActivityAt }
      }),
      route('POST', '/v0/workspaces/:id/rename', async (id, body) => {
        const workspace = await this.#workspace(id)
        this.state.workspaceNames[id] = requireText(body.name, 'name').slice(0, 100)
        this.#save()
        return this.#workspaceBody(workspace)
      }),
      route('POST', '/v0/workspaces/:id/archive', async (id) => {
        const workspace = await this.#workspace(id)
        for (const session of this.#sessions(workspace)) this.runner.cancel(session.id)
        this.state.archivedWorkspaces[id] = this.now()
        this.#save()
        return { workspaceId: id, status: 'archived' }
      }),
      route('GET', '/v0/workspaces/:id/sessions', async (id, _, query) => {
        const includeArchived = query.get('includeArchived') === 'true'
        const sessions = this.#sessions(await this.#workspace(id)).filter((session) => includeArchived || !this.state.archivedSessions[session.id])
        return page(sessions.map((session) => this.#sessionBody(session)), query)
      }),
      route('POST', '/v0/sessions', (_, body) => this.#createSession(body)),
      route('GET', '/v0/sessions/:id', async (id) => this.#sessionBody(await this.#session(id))),
      route('GET', '/v0/sessions/:id/status', async (id) => this.#statusBody(await this.#session(id))),
      route('GET', '/v0/sessions/:id/messages', async (id, _, query) => this.#messages(await this.#session(id), query)),
      route('POST', '/v0/sessions/:id/messages', async (id, body) => created(this.#send(await this.#session(id), body))),
      route('POST', '/v0/sessions/:id/cancel', async (id) => this.#cancel(await this.#session(id))),
      route('POST', '/v0/sessions/:id/archive', async (id) => {
        const session = await this.#session(id)
        const dropped = this.runner.cancel(id) ?? 0
        this.state.archivedSessions[id] = new Date(this.now()).toISOString()
        this.#save()
        return { workspaceId: session.workspace.id, sessionId: id, status: 'archived', canceledQueuedMessages: dropped }
      }),
      route('POST', '/v0/sessions/:id/unarchive', async (id) => {
        const session = await this.#session(id)
        delete this.state.archivedSessions[id]
        this.#save()
        return { workspaceId: session.workspace.id, sessionId: id, status: 'active' }
      }),
    ]
  }

  // Workspaces

  async #workspace(id) {
    const workspace = (await this.workspaces.list()).find((candidate) => candidate.id === id)
    if (!workspace) throw new ApiError(404, 'NOT_FOUND', 'This workspace is no longer on the Mac.')
    return workspace
  }

  #workspaceBody(workspace) {
    const activity = Math.max(Date.parse(workspace.createdAt), ...this.#sessionFiles(workspace).map((session) => session.mtimeMs))
    const archivedAt = this.state.archivedWorkspaces[workspace.id]
    return {
      id: workspace.id,
      projectId: workspace.project.id,
      name: this.state.workspaceNames[workspace.id] ?? workspace.name,
      // Archive on the phone only hides a workspace. New work in it brings it back.
      state: archivedAt && activity <= archivedAt + SETTLE_MS ? 'archived' : 'ready',
      repoUrl: workspace.project.gitRemote,
      createdAt: workspace.createdAt,
      lastActivityAt: new Date(activity).toISOString(),
      deepLink: 'conductor://',
    }
  }

  async #workspaceList(query) {
    const repo = query.get('repo')
    const workspaces = (await this.workspaces.list()).map((workspace) => this.#workspaceBody(workspace))
    return workspaces
      .filter((workspace) => (!repo || workspace.projectId === repo) && (workspace.state !== 'archived' || query.get('includeArchived') === 'true'))
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
  }

  /** One section for each repository, because the sections of the Conductor app are not in the worktrees. */
  async #sections() {
    const workspaces = await this.workspaces.list()
    return (await this.workspaces.listProjects()).map((project) => ({
      id: stableId('section', project.id),
      name: project.name,
      workspaceIds: workspaces.filter((workspace) => workspace.project.id === project.id).map((workspace) => workspace.id),
    }))
  }

  async #createWorkspace(body) {
    requireClaude(body.agent)
    const workspace = await this.workspaces.create(body)
    const session = this.#registerSession(workspace, body)
    const initialMessage = body.message ? this.#send(session, { message: body.message }) : undefined
    return created({ workspaceId: workspace.id, sessionId: session.id, deepLink: 'conductor://', initialMessage })
  }

  // Sessions

  #sessionFiles(workspace) {
    return listSessionFiles(this.config.claudeDir, workspace.dir)
  }

  #sessions(workspace) {
    const onDisk = this.#sessionFiles(workspace).map(({ id, file }) => ({ id, workspace, transcript: this.#transcript(id, file) }))
    const known = new Set(onDisk.map((session) => session.id))
    const started = Object.entries(this.state.sessions)
      .filter(([id, session]) => session.dir === workspace.dir && !known.has(id))
      .map(([id]) => ({ id, workspace, transcript: this.#transcript(id, path.join(transcriptFolder(this.config.claudeDir, workspace.dir), `${id}.jsonl`)) }))
    return [...onDisk.filter((session) => session.transcript.messages.length > 0 || this.state.sessions[session.id]), ...started].sort((a, b) => startOf(a, this.state) - startOf(b, this.state))
  }

  async #session(id) {
    for (const workspace of await this.workspaces.list()) {
      const file = path.join(transcriptFolder(this.config.claudeDir, workspace.dir), `${id}.jsonl`)
      if (this.state.sessions[id]?.dir === workspace.dir || fs.existsSync(file)) return { id, workspace, transcript: this.#transcript(id, file) }
    }
    throw new ApiError(404, 'NOT_FOUND', 'This chat is no longer on the Mac.')
  }

  #transcript(id, file) {
    if (!this.transcripts.has(id)) this.transcripts.set(id, new Transcript(id, file, (...args) => this.#clientIdFor(...args)))
    return this.transcripts.get(id).refresh()
  }

  #registerSession(workspace, { name, model, effort }) {
    const id = crypto.randomUUID()
    this.state.sessions[id] = { dir: workspace.dir, name, model, effort, createdAt: this.now() }
    this.#save()
    return { id, workspace, transcript: this.#transcript(id, path.join(transcriptFolder(this.config.claudeDir, workspace.dir), `${id}.jsonl`)) }
  }

  async #createSession(body) {
    requireClaude(body.agent)
    const session = this.#registerSession(await this.#workspace(body.workspaceId), body)
    const initialMessage = body.message ? this.#send(session, body) : undefined
    return created({ ...this.#sessionBody(session), initialMessage })
  }

  #sessionBody({ id, transcript }) {
    const registered = this.state.sessions[id]
    return {
      id,
      deepLink: 'conductor://',
      name: registered?.name || transcript.name || undefined,
      model: registered?.model ?? transcript.model ?? undefined,
      resolvedModel: transcript.model ?? undefined,
      effort: registered?.effort ?? undefined,
      archivedAt: this.state.archivedSessions[id],
    }
  }

  /** True while Conductor, or a terminal, runs a turn in this session. */
  #isBusyElsewhere({ id, transcript }) {
    const outcome = this.runner.outcome(id)
    const isOwnTurn = outcome && transcript.mtimeMs <= outcome.at + SETTLE_MS
    return !this.runner.isRunning(id) && !isOwnTurn && transcript.isWorking(this.now())
  }

  #statusBody(session) {
    const { id, workspace, transcript } = session
    const outcome = this.runner.outcome(id)
    const isWorking = this.runner.isRunning(id) || this.#isBusyElsewhere(session)
    const error = isWorking ? null : outcome?.error ?? transcript.lastError?.message
    const updatedAt = Math.max(transcript.mtimeMs, outcome?.at ?? 0, this.state.sessions[id]?.createdAt ?? 0)
    return {
      workspaceId: workspace.id,
      sessionId: id,
      status: isWorking ? 'working' : error ? 'error' : 'idle',
      updatedAt: new Date(updatedAt).toISOString(),
      errorMessage: error ?? undefined,
    }
  }

  #messages({ transcript }, query) {
    const after = query.get('after')
    if (after && query.get('offset')) throw new ApiError(400, 'INVALID_REQUEST', 'Cannot combine `after` with `offset`; use one or the other.')
    if (!after) return page(transcript.messages, query)
    const messages = transcript.after(after)
    if (!messages) throw new ApiError(404, 'NOT_FOUND', 'The chat changed on the Mac. Open it again.')
    return page(messages, query)
  }

  #send(session, body) {
    const message = requireText(body.message, 'message')
    const messageId = body.messageId ?? crypto.randomUUID()
    const answer = (state) => ({ messageId, state, deepLink: 'conductor://' })
    // A retry of a request that did arrive must not start a second turn.
    if (this.state.sentPrompts.some((prompt) => prompt.messageId === messageId)) return answer('sent')
    // Two processes that continue one session would each write their own version of the chat.
    if (this.#isBusyElsewhere(session)) throw new ApiError(409, 'SESSION_BUSY', 'This chat is working in Conductor on your Mac. Wait until it finishes, or open a new chat.')
    this.state.sentPrompts = [...this.state.sentPrompts, { messageId, sessionId: session.id, text: message.trim() }].slice(-MAX_SENT_PROMPTS)
    this.#save()
    const registered = this.state.sessions[session.id]
    const { file } = session.transcript
    const state = this.runner.send({ sessionId: session.id, cwd: session.workspace.dir, message, model: registered?.model, effort: registered?.effort, hasTranscript: () => fs.existsSync(file) })
    return answer(state)
  }

  /** The id that the phone gave to a prompt. With it, the app replaces its own "Sending" bubble. */
  #clientIdFor(sessionId, text, lineId) {
    const prompt = this.state.sentPrompts.find((sent) => sent.sessionId === sessionId && sent.text === text.trim() && (!sent.lineId || sent.lineId === lineId))
    if (!prompt) return null
    if (!prompt.lineId) {
      prompt.lineId = lineId
      this.#save()
    }
    return prompt.messageId
  }

  #cancel(session) {
    const dropped = this.runner.cancel(session.id)
    if (dropped === null && this.#isBusyElsewhere(session)) throw new ApiError(409, 'NOT_OWNED', 'Conductor on your Mac runs this turn. Stop it there.')
    return { workspaceId: session.workspace.id, sessionId: session.id, status: 'idle', canceledQueuedMessages: dropped ?? 0 }
  }

  #save() {
    writeJson(this.stateFile, this.state)
  }
}

const startOf = (session, state) => Date.parse(session.transcript.messages[0]?.receivedAt) || state.sessions[session.id]?.createdAt || 0
const projectBody = ({ id, name, gitRemote }) => ({ id, name, gitRemote })
const created = (body) => ({ httpStatus: 201, body })

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'INVALID_REQUEST', `The ${field} is empty.`)
  return value
}

function requireClaude(agent) {
  if (agent && agent !== 'claude') throw new ApiError(400, 'INVALID_REQUEST', 'On your Mac, the phone can start only Claude Code. Choose Claude Code as the agent.')
}

function page(items, query) {
  const offset = Math.max(0, Number(query.get('offset')) || 0)
  const limit = Math.min(MAX_PAGE, Math.max(1, Number(query.get('limit')) || DEFAULT_PAGE))
  return { data: items.slice(offset, offset + limit), offset, hasMore: offset + limit < items.length }
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'TOO_LARGE', 'The message is too long.')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body && typeof body === 'object') return body
  } catch {
    // The error below covers this case.
  }
  throw new ApiError(400, 'INVALID_REQUEST', 'The request is not valid JSON.')
}

function send(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' })
  response.end(text)
}
