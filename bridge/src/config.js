import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const home = os.homedir()

export function loadConfig(env = process.env) {
  return {
    stateDir: env.CONDUCTOR_BRIDGE_HOME || path.join(home, 'Library', 'Application Support', 'conductor-android-bridge'),
    /** Where Conductor keeps the worktrees of local workspaces: <root>/<repo>/<workspace>. */
    workspacesRoot: env.CONDUCTOR_WORKSPACES || path.join(home, 'conductor', 'workspaces'),
    /** Worktrees that the phone creates. Conductor does not know them, so they stay out of its folder. */
    ownWorkspacesRoot: env.CONDUCTOR_BRIDGE_WORKSPACES || path.join(home, 'conductor-bridge', 'workspaces'),
    claudeDir: env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
    claudeBin: env.CLAUDE_BIN || 'claude',
    permissionMode: env.CONDUCTOR_BRIDGE_PERMISSION_MODE || 'acceptEdits',
    port: Number(env.CONDUCTOR_BRIDGE_PORT || 7421),
    tailscaleOnly: env.CONDUCTOR_BRIDGE_TAILSCALE_ONLY === '1',
  }
}

export function ensureStateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw new Error(`Cannot read ${file}: ${error.message}`)
  }
}

/** Writes through a temporary file, so a crash never leaves half a file. */
export function writeJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 })
  fs.renameSync(temporary, file)
}

function scutil(key) {
  try {
    return execFileSync('scutil', ['--get', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export const computerName = () => scutil('ComputerName') || os.hostname()

export function isTailscaleAddress(address) {
  const [a, b] = address.split('.').map(Number)
  return a === 100 && b >= 64 && b <= 127
}

/** The addresses that the phone tries, in order. The Tailscale address also works away from home. */
export function reachableHosts({ tailscaleOnly }, interfaces = os.networkInterfaces(), localName = scutil('LocalHostName')) {
  const addresses = Object.entries(interfaces)
    .flatMap(([name, list]) => list.map((entry) => ({ ...entry, name })))
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
  const tailscale = addresses.filter((entry) => isTailscaleAddress(entry.address)).map((entry) => entry.address)
  if (tailscaleOnly) return tailscale
  const lan = addresses.filter((entry) => /^(en|eth)/.test(entry.name) && !isTailscaleAddress(entry.address)).map((entry) => entry.address)
  return [...lan, ...tailscale, ...(localName ? [`${localName}.local`] : [])]
}
