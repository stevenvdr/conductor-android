import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { after, before, test } from 'node:test'
import { loadConfig, reachableHosts } from '../src/config.js'
import { Pairing, loadCertificate } from '../src/pairing.js'
import { Runner, claudeModel } from '../src/runner.js'
import { Bridge } from '../src/server.js'
import { transcriptFolder } from '../src/transcripts.js'
import { Workspaces, webUrl } from '../src/workspaces.js'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-')))
const config = loadConfig({
  CONDUCTOR_BRIDGE_HOME: path.join(root, 'state'),
  CONDUCTOR_WORKSPACES: path.join(root, 'conductor', 'workspaces'),
  CONDUCTOR_BRIDGE_WORKSPACES: path.join(root, 'own'),
  CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  CLAUDE_BIN: path.join(root, 'fake-claude.mjs'),
})
const repo = path.join(root, 'repos', 'shop')
const worktree = path.join(config.workspacesRoot, 'shop', 'lisbon')
const localSession = '11111111-1111-4111-8111-111111111111'
let server, credentials, pairing, token, transcriptFile

/** Writes the same kind of lines as Claude Code, so the tests cover the way from prompt to transcript. */
const FAKE_CLAUDE = `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
const args = process.argv.slice(2)
const value = (name) => args[args.indexOf(name) + 1]
const id = args.includes('--resume') ? value('--resume') : value('--session-id')
const folder = path.join(process.env.FAKE_CLAUDE_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'))
fs.mkdirSync(folder, { recursive: true })
const write = (line) => fs.appendFileSync(path.join(folder, id + '.jsonl'), JSON.stringify({ uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), sessionId: id, ...line }) + '\\n')
let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
write({ type: 'user', message: { role: 'user', content: prompt } })
fs.writeFileSync(process.env.FAKE_CLAUDE_DIR + '/last-args.json', JSON.stringify(args))
if (prompt === 'fail') { console.log(JSON.stringify({ is_error: true, result: 'Usage limit reached' })); process.exit(1) }
await new Promise((resolve) => setTimeout(resolve, prompt === 'slow' ? 60000 : 300))
write({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done: ' + prompt }] } })
console.log(JSON.stringify({ is_error: false, result: 'ok' }))
`

const line = (fields) => `${JSON.stringify({ uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), ...fields })}\n`

before(async () => {
  process.env.FAKE_CLAUDE_DIR = config.claudeDir
  fs.mkdirSync(config.stateDir, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync(config.claudeBin, FAKE_CLAUDE, { mode: 0o755 })
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
  git('init', '-b', 'main')
  git('commit', '--allow-empty', '-m', 'first')
  git('remote', 'add', 'origin', 'https://secret-token@github.example/acme/shop.git')
  git('worktree', 'add', '-b', 'steven/fix-login', worktree)

  const folder = transcriptFolder(config.claudeDir, worktree)
  fs.mkdirSync(folder, { recursive: true })
  transcriptFile = path.join(folder, `${localSession}.jsonl`)
  fs.writeFileSync(
    transcriptFile,
    line({ type: 'user', isMeta: true, message: { role: 'user', content: 'hidden' } }) +
      line({ type: 'user', message: { role: 'user', content: '<system_instruction>noise</system_instruction>\n\nFix the login' } }) +
      line({ type: 'assistant', message: { model: 'claude-opus-5-6', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }] } }) +
      line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { data: 'x'.repeat(5000) } }, { type: 'text', text: 'file' }] }] } }) +
      line({ type: 'assistant', isSidechain: true, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'subagent' }] } }) +
      line({ type: 'assistant', message: { model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fixed.' }] } }),
  )

  credentials = loadCertificate(config.stateDir)
  pairing = new Pairing(config.stateDir)
  const bridge = new Bridge({ config, name: 'Test Mac', pairing, workspaces: new Workspaces(config), runner: new Runner(config) })
  server = await bridge.listen(credentials, 0, '127.0.0.1')
  token = (await call('POST', '/pair', { code: pairing.createCode(), deviceName: 'Pixel' })).body.token
})

after(() => {
  server.closeAllConnections()
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

function call(method, url, body, bearer = token) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      { host: '127.0.0.1', port: server.address().port, method, path: url, ca: credentials.cert, checkServerIdentity: () => undefined, agent: false, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} },
      (response) => {
        let text = ''
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }))
      },
    )
    request.on('error', reject)
    request.end(body ? JSON.stringify(body) : undefined)
  })
}

const get = async (url) => (await call('GET', url)).body
const texts = (messages) => messages.map((message) => message.content.message ?? message.content.rawPayload.message?.content.map((block) => block.text ?? block.name ?? block.type).join())
const workspace = async () => (await get('/v0/workspaces?limit=100')).data.find((item) => item.name === 'fix-login')

async function settled(sessionId) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const status = await get(`/v0/sessions/${sessionId}/status`)
    if (status.status !== 'working') return status
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('The session did not settle')
}

test('a request without a paired token gets 401', async () => {
  assert.equal((await call('GET', '/v0/workspaces', null, null)).status, 401)
  assert.equal((await call('GET', '/v0/workspaces', null, 'wrong')).status, 401)
})

test('a pairing code works once, expires, and dies after ten wrong attempts', () => {
  const code = pairing.createCode()
  assert.ok(pairing.redeem(code, 'a'))
  assert.equal(pairing.redeem(code, 'b'), null)

  let now = Date.now()
  const timed = new Pairing(config.stateDir, () => now)
  const late = timed.createCode()
  now += 11 * 60 * 1000
  assert.equal(timed.redeem(late, 'c'), null)

  const guessed = pairing.createCode()
  for (let attempt = 0; attempt < 10; attempt++) assert.equal(pairing.redeem('guess', 'd'), null)
  assert.equal(pairing.redeem(guessed, 'd'), null)
})

test('a revoked phone loses access', async () => {
  const other = pairing.redeem(pairing.createCode(), 'Old phone')
  assert.equal((await call('GET', '/me', null, other)).status, 200)
  pairing.revoke(pairing.devices().find((device) => device.name === 'Old phone').id)
  assert.equal((await call('GET', '/me', null, other)).status, 401)
})

test('no secret is stored in plain text', () => {
  assert.ok(!fs.readFileSync(path.join(config.stateDir, 'devices.json'), 'utf8').includes(token))
})

test('a Conductor worktree shows as a workspace, named after its branch and without the token of the remote', async () => {
  const found = await workspace()
  assert.equal(found.repoUrl, 'https://github.example/acme/shop')
  assert.equal(found.state, 'ready')
  const sections = await get('/v0/sections?limit=100')
  assert.deepEqual(sections.data.map((section) => section.name), ['shop'])
  assert.ok(sections.data[0].workspaceIds.includes(found.id))
})

test('a local chat shows prompts, tools and replies, and hides housekeeping', async () => {
  const sessions = await get(`/v0/workspaces/${(await workspace()).id}/sessions?limit=100`)
  assert.equal(sessions.data[0].name, 'Fix the login')
  const messages = (await get(`/v0/sessions/${localSession}/messages?limit=100`)).data
  assert.deepEqual(texts(messages), ['Fix the login', 'Read', 'tool_result', 'Fixed.'])
  assert.ok(!JSON.stringify(messages).includes('xxxx'))
  const newer = await get(`/v0/sessions/${localSession}/messages?limit=100&after=${messages[2].id}`)
  assert.deepEqual(texts(newer.data), ['Fixed.'])
})

test('a prompt continues the chat, keeps its id, and a retry does not run twice', async () => {
  const messageId = crypto.randomUUID()
  const sent = await call('POST', `/v0/sessions/${localSession}/messages`, { message: 'Add a test', messageId })
  assert.equal(sent.status, 201)
  assert.equal(sent.body.state, 'sent')
  assert.equal((await get(`/v0/sessions/${localSession}/status`)).status, 'working')
  await call('POST', `/v0/sessions/${localSession}/messages`, { message: 'Add a test', messageId })
  assert.equal((await settled(localSession)).status, 'idle')
  const messages = (await get(`/v0/sessions/${localSession}/messages?limit=100`)).data
  assert.deepEqual(texts(messages).slice(-2), ['Add a test', 'Done: Add a test'])
  assert.equal(messages.at(-2).content.id, messageId)
  const args = JSON.parse(fs.readFileSync(path.join(config.claudeDir, 'last-args.json'), 'utf8'))
  assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 4), ['--permission-mode', 'acceptEdits', '--resume', localSession])
})

test('a chat that works in Conductor refuses prompts and Stop', async () => {
  const later = new Date(Date.now() + 60_000)
  fs.appendFileSync(transcriptFile, line({ type: 'user', message: { role: 'user', content: 'From the Mac' } }))
  fs.utimesSync(transcriptFile, later, later)
  assert.equal((await get(`/v0/sessions/${localSession}/status`)).status, 'working')
  assert.equal((await call('POST', `/v0/sessions/${localSession}/messages`, { message: 'Hi' })).status, 409)
  assert.equal((await call('POST', `/v0/sessions/${localSession}/cancel`)).status, 409)
  fs.appendFileSync(transcriptFile, line({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Ok' }] } }))
  assert.equal((await get(`/v0/sessions/${localSession}/status`)).status, 'idle')
})

test('a new workspace gets its own worktree and runs the first prompt with the chosen model', async () => {
  const project = (await get('/v0/projects?limit=100')).data[0]
  const { status, body } = await call('POST', '/v0/workspaces', { projectId: project.id, name: 'Dark mode!', agent: 'claude', model: 'opus-5-6-1m', effort: 'high', message: 'Build it' })
  assert.equal(status, 201)
  assert.ok(fs.existsSync(path.join(config.ownWorkspacesRoot, 'shop', 'dark-mode', '.git')))
  assert.equal((await settled(body.sessionId)).status, 'idle')
  assert.deepEqual(texts((await get(`/v0/sessions/${body.sessionId}/messages?limit=100`)).data), ['Build it', 'Done: Build it'])
  const args = JSON.parse(fs.readFileSync(path.join(config.claudeDir, 'last-args.json'), 'utf8'))
  assert.ok(args.includes('--session-id') && args.includes('claude-opus-5-6[1m]') && args.includes('high'))
  assert.equal((await call('POST', '/v0/workspaces', { projectId: project.id, agent: 'codex' })).status, 400)
  assert.equal((await call('POST', '/v0/workspaces', { projectId: project.id, branch: '--upload-pack=x' })).status, 400)
})

test('Stop ends the turn and drops the queue, and a failed turn shows its error', async () => {
  const session = (await call('POST', '/v0/sessions', { workspaceId: (await workspace()).id, agent: 'claude', message: 'slow' })).body
  assert.equal((await call('POST', `/v0/sessions/${session.id}/messages`, { message: 'next' })).body.state, 'queued')
  const cancelled = await call('POST', `/v0/sessions/${session.id}/cancel`)
  assert.equal(cancelled.body.canceledQueuedMessages, 1)
  assert.equal((await settled(session.id)).status, 'idle')
  await call('POST', `/v0/sessions/${session.id}/messages`, { message: 'fail' })
  const failed = await settled(session.id)
  assert.equal(failed.status, 'error')
  assert.equal(failed.errorMessage, 'Usage limit reached')
})

test('archive hides a workspace but keeps its files', async () => {
  const { id } = await workspace()
  // An earlier test moves the file time forward.
  fs.utimesSync(transcriptFile, new Date(), new Date())
  assert.equal((await call('POST', `/v0/workspaces/${id}/archive`)).body.status, 'archived')
  assert.equal(await workspace(), undefined)
  assert.ok(fs.existsSync(worktree))
  assert.ok((await get('/v0/workspaces?limit=100&includeArchived=true')).data.some((item) => item.id === id))
})

test('addresses, remotes and model names', () => {
  const interfaces = {
    lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    en0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
    utun3: [{ family: 'IPv4', internal: false, address: '100.101.1.2' }],
    bridge100: [{ family: 'IPv4', internal: false, address: '192.168.64.1' }],
  }
  assert.deepEqual(reachableHosts({}, interfaces, 'mac'), ['192.168.1.20', '100.101.1.2', 'mac.local'])
  assert.deepEqual(reachableHosts({ tailscaleOnly: true }, interfaces, 'mac'), ['100.101.1.2'])
  assert.equal(webUrl('git@github.com:acme/shop.git'), 'https://github.com/acme/shop')
  assert.equal(webUrl('ssh://git@github.com/acme/shop.git'), 'https://github.com/acme/shop')
  assert.equal(claudeModel('haiku-4-5'), 'claude-haiku-4-5')
})
