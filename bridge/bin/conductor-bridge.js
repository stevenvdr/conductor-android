#!/usr/bin/env node
import path from 'node:path'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import qrcode from 'qrcode-terminal'
import { computerName, ensureStateDir, isTailscaleAddress, loadConfig, reachableHosts } from '../src/config.js'
import { Pairing, loadCertificate, qrPayload } from '../src/pairing.js'
import { Runner } from '../src/runner.js'
import { Bridge } from '../src/server.js'
import { install, uninstall } from '../src/service.js'
import { listSessionFiles } from '../src/transcripts.js'
import { Workspaces } from '../src/workspaces.js'

const HELP = `conductor-bridge: control the local Conductor workspaces on this Mac from the Android app

  start          Run the bridge in this terminal
  pair           Show a QR code to pair a phone (one phone, 10 minutes)
  devices        List the paired phones
  revoke <id>    Remove a phone
  install        Run the bridge at login, in the background
  uninstall      Remove the background service
  doctor         Check what the bridge finds on this Mac

Settings (environment variables):
  CONDUCTOR_BRIDGE_PERMISSION_MODE  What agents may do when the phone starts a turn (default: acceptEdits)
  CONDUCTOR_BRIDGE_TAILSCALE_ONLY   1 = listen on Tailscale only, not on the local network
  CONDUCTOR_BRIDGE_PORT             Default: 7421
  CONDUCTOR_WORKSPACES              Default: ~/conductor/workspaces
  CLAUDE_BIN                        Default: claude`

const config = loadConfig()
const pairing = new Pairing(config.stateDir)

async function start() {
  const hosts = reachableHosts(config)
  if (config.tailscaleOnly && hosts.length === 0) throw new Error('Tailscale has no address on this Mac. Start Tailscale first.')
  const runner = new Runner(config)
  const bridge = new Bridge({ config, name: computerName(), pairing, workspaces: new Workspaces(config), runner })
  await bridge.listen(loadCertificate(config.stateDir), config.port, config.tailscaleOnly ? hosts[0] : undefined)
  console.log(`Bridge runs on port ${config.port} (${hosts.join(', ') || 'no network'}).`)
  if (pairing.devices().length === 0) console.log('No phone is paired yet. Run "conductor-bridge pair" in another terminal.')
  const quit = () => {
    runner.stopAll()
    process.exit(0)
  }
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
}

const isListening = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 1_000 })
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => (socket.destroy(), resolve(false)))
  })

async function pair() {
  const hosts = reachableHosts(config)
  if (hosts.length === 0) throw new Error('This Mac has no network address.')
  const isRunning = await isListening(config.tailscaleOnly ? hosts[0] : '127.0.0.1', config.port)
  if (!isRunning) throw new Error('The bridge does not run. Start it with "conductor-bridge install" or "conductor-bridge start".')
  const { fingerprint } = loadCertificate(config.stateDir)
  const payload = qrPayload({ name: computerName(), hosts, port: config.port, fingerprint, code: pairing.createCode() })
  qrcode.generate(payload, { small: true }, (code) => console.log(code))
  console.log('In the Android app: Settings, "Pair a Mac", then scan this code. It works once, for 10 minutes.')
  console.log(`No camera? Paste this text in the app instead:\n${payload}`)
  if (!hosts.some(isTailscaleAddress)) console.log('\nTailscale is not running, so the phone reaches this Mac only on the same Wi-Fi.')
}

async function doctor() {
  const line = (isGood, text) => console.log(`${isGood ? 'ok  ' : 'FIX '} ${text}`)
  let version = null
  try {
    version = execFileSync(config.claudeBin, ['--version'], { encoding: 'utf8' }).trim()
  } catch {
    // Reported on the next line.
  }
  line(version, version ? `Claude Code: ${version}` : `Cannot run "${config.claudeBin}". Set CLAUDE_BIN to its full path.`)
  const workspaces = await new Workspaces(config).list()
  line(workspaces.length > 0, `${workspaces.length} workspaces in ${config.workspacesRoot}`)
  const withChats = workspaces.filter((workspace) => listSessionFiles(config.claudeDir, workspace.dir).length > 0)
  line(withChats.length > 0, `${withChats.length} of them have Claude Code chats in ${path.join(config.claudeDir, 'projects')}`)
  const hosts = reachableHosts(config)
  line(hosts.length > 0, `Addresses: ${hosts.join(', ') || 'none'}`)
  line(hosts.some(isTailscaleAddress), 'Tailscale address, for use away from home')
  line(true, `Permission mode for turns from the phone: ${config.permissionMode}`)
}

const commands = {
  start,
  pair,
  doctor,
  devices: () => {
    const devices = pairing.devices()
    console.log(devices.map((device) => `${device.id}  ${device.name}  paired ${device.pairedAt}`).join('\n') || 'No phone is paired.')
  },
  revoke: () => console.log(pairing.revoke(process.argv[3]) ? 'Removed.' : 'No phone has this id. See "conductor-bridge devices".'),
  install: () => {
    const log = path.join(config.stateDir, 'bridge.log')
    install(fileURLToPath(import.meta.url), log)
    console.log(`The bridge runs in the background and starts at login. Log: ${log}\nNow run "conductor-bridge pair".`)
  },
  uninstall: () => {
    uninstall()
    console.log('Removed the background service. Paired phones stay paired.')
  },
}

const command = commands[process.argv[2]]
if (!command) console.log(HELP)
else {
  try {
    ensureStateDir(config.stateDir)
    await command()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
