import { spawn } from 'node:child_process'

const KILL_DELAY_MS = 5_000

/** `opus-5-6-1m` in the Conductor API is `claude-opus-5-6[1m]` in Claude Code. */
export const claudeModel = (model) => (model.startsWith('claude-') ? model : `claude-${model}`).replace(/-1m$/, '[1m]')

/** Runs one Claude Code turn at a time for each session, and queues the prompts that arrive in the meantime. */
export class Runner {
  constructor({ claudeBin, permissionMode }, spawnProcess = spawn) {
    this.claudeBin = claudeBin
    this.permissionMode = permissionMode
    this.spawnProcess = spawnProcess
    this.runs = new Map()
    this.outcomes = new Map()
  }

  isRunning(sessionId) {
    return this.runs.has(sessionId)
  }

  outcome(sessionId) {
    return this.outcomes.get(sessionId) ?? null
  }

  /** Returns `sent` when the turn starts now, or `queued` behind the current turn. */
  send(turn) {
    const current = this.runs.get(turn.sessionId)
    if (current) {
      current.queue.push(turn)
      return 'queued'
    }
    this.#start(turn, [])
    return 'sent'
  }

  cancel(sessionId) {
    const current = this.runs.get(sessionId)
    if (!current) return null
    const dropped = current.queue.length
    current.queue = []
    current.isCancelled = true
    current.child.kill('SIGINT')
    setTimeout(() => current.child.exitCode === null && current.child.kill('SIGTERM'), KILL_DELAY_MS).unref()
    return dropped
  }

  stopAll() {
    for (const sessionId of [...this.runs.keys()]) this.cancel(sessionId)
  }

  #start(turn, queue) {
    const args = ['--print', '--output-format', 'json', '--permission-mode', this.permissionMode]
    args.push(turn.hasTranscript() ? '--resume' : '--session-id', turn.sessionId)
    if (turn.model) args.push('--model', claudeModel(turn.model))
    if (turn.effort) args.push('--effort', turn.effort)
    const child = this.spawnProcess(this.claudeBin, args, { cwd: turn.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    const current = { child, queue, isCancelled: false }
    this.runs.set(turn.sessionId, current)
    this.outcomes.delete(turn.sessionId)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => (stdout += data))
    child.stderr.on('data', (data) => (stderr = (stderr + data).slice(-4_000)))
    child.stdin.on('error', () => {})
    // The prompt goes through stdin, so it never shows in the process list.
    child.stdin.end(turn.message)
    if (process.platform === 'darwin' && child.pid) this.spawnProcess('caffeinate', ['-i', '-w', String(child.pid)], { stdio: 'ignore' }).on('error', () => {})
    let isSettled = false
    const settle = (error) => {
      if (isSettled) return
      isSettled = true
      this.runs.delete(turn.sessionId)
      this.outcomes.set(turn.sessionId, { at: Date.now(), error: current.isCancelled ? null : error })
      const next = current.queue.shift()
      if (next) this.#start(next, current.queue)
    }
    child.on('error', (error) => settle(error.code === 'ENOENT' ? 'The Mac cannot find the claude command. Set CLAUDE_BIN.' : error.message))
    child.on('close', (code) => settle(failureOf(code, stdout, stderr)))
  }
}

function failureOf(code, stdout, stderr) {
  let result = null
  try {
    result = JSON.parse(stdout)
  } catch {
    // Claude Code prints no JSON when it stops early.
  }
  if (result?.is_error) return result.result || result.subtype || 'The agent stopped with an error.'
  return code === 0 ? null : stderr.trim().split('\n').pop() || `Claude Code stopped with code ${code}.`
}
