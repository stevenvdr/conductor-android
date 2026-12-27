import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const LABEL = 'conductor-android-bridge'
const plistFile = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const domain = () => `gui/${process.getuid()}`
const escape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const KEPT_VARIABLES = ['PATH', 'CLAUDE_BIN', 'CLAUDE_CONFIG_DIR', 'CONDUCTOR_WORKSPACES', 'CONDUCTOR_BRIDGE_HOME', 'CONDUCTOR_BRIDGE_WORKSPACES', 'CONDUCTOR_BRIDGE_PERMISSION_MODE', 'CONDUCTOR_BRIDGE_PORT', 'CONDUCTOR_BRIDGE_TAILSCALE_ONLY']

export function plist(script, logFile, env = process.env) {
  const variables = KEPT_VARIABLES.filter((name) => env[name]).map((name) => `    <key>${name}</key><string>${escape(env[name])}</string>`)
  const args = [process.execPath, script, 'start'].map((arg) => `    <string>${escape(arg)}</string>`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>
${args.join('\n')}
  </array>
  <key>EnvironmentVariables</key><dict>
${variables.join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${escape(logFile)}</string>
  <key>StandardErrorPath</key><string>${escape(logFile)}</string>
</dict></plist>
`
}

const stop = () => {
  try {
    execFileSync('launchctl', ['bootout', `${domain()}/${LABEL}`], { stdio: 'ignore' })
  } catch {
    // The service was not running.
  }
}

export function install(script, logFile) {
  if (process.platform !== 'darwin') throw new Error('The login service works on macOS only. Use "conductor-bridge start".')
  fs.mkdirSync(path.dirname(plistFile()), { recursive: true })
  fs.writeFileSync(plistFile(), plist(script, logFile))
  stop()
  execFileSync('launchctl', ['bootstrap', domain(), plistFile()], { stdio: 'inherit' })
}

export function uninstall() {
  stop()
  fs.rmSync(plistFile(), { force: true })
}
