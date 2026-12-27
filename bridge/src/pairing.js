import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { readJson, writeJson } from './config.js'

const CODE_LIFETIME_MS = 10 * 60 * 1000
const MAX_FAILED_ATTEMPTS = 10

const sha256 = (value) => crypto.createHash('sha256').update(value).digest()
const matches = (value, hash) => crypto.timingSafeEqual(sha256(value), Buffer.from(hash, 'hex'))

/** Creates the certificate once. The phone trusts exactly this certificate, by its fingerprint in the QR code. */
export function loadCertificate(stateDir) {
  const keyFile = path.join(stateDir, 'key.pem')
  const certFile = path.join(stateDir, 'cert.pem')
  if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=conductor-android-bridge', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' })
    fs.chmodSync(keyFile, 0o600)
  }
  const cert = fs.readFileSync(certFile)
  const fingerprint = sha256(new crypto.X509Certificate(cert).raw).toString('base64url')
  return { key: fs.readFileSync(keyFile), cert, fingerprint }
}

/** Pairing codes and paired devices. The disk holds only hashes, and the CLI and the server share the files. */
export class Pairing {
  constructor(stateDir, now = Date.now) {
    this.codeFile = path.join(stateDir, 'pairing.json')
    this.devicesFile = path.join(stateDir, 'devices.json')
    this.now = now
  }

  createCode() {
    const code = crypto.randomBytes(24).toString('base64url')
    writeJson(this.codeFile, { hash: sha256(code).toString('hex'), expiresAt: this.now() + CODE_LIFETIME_MS, failures: 0 })
    return code
  }

  /** Exchanges a code for a device token. A code works once. Returns null when the code is wrong or expired. */
  redeem(code, deviceName) {
    const pending = readJson(this.codeFile, null)
    if (!pending) return null
    if (pending.expiresAt < this.now()) {
      fs.rmSync(this.codeFile, { force: true })
      return null
    }
    if (typeof code !== 'string' || !matches(code, pending.hash)) {
      const failures = pending.failures + 1
      if (failures >= MAX_FAILED_ATTEMPTS) fs.rmSync(this.codeFile, { force: true })
      else writeJson(this.codeFile, { ...pending, failures })
      return null
    }
    fs.rmSync(this.codeFile, { force: true })
    const token = crypto.randomBytes(32).toString('base64url')
    const name = String(deviceName || 'Android phone').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80)
    writeJson(this.devicesFile, [...this.devices(), { id: crypto.randomUUID(), name, hash: sha256(token).toString('hex'), pairedAt: new Date(this.now()).toISOString() }])
    return token
  }

  devices() {
    return readJson(this.devicesFile, [])
  }

  authenticate(token) {
    return token ? this.devices().find((device) => matches(token, device.hash)) ?? null : null
  }

  revoke(id) {
    const devices = this.devices()
    const remaining = devices.filter((device) => device.id !== id)
    writeJson(this.devicesFile, remaining)
    return remaining.length < devices.length
  }
}

/** The text in the QR code. The Android app parses it in PairingCode.kt. */
export const qrPayload = ({ name, hosts, port, fingerprint, code }) => JSON.stringify({ v: 1, n: name, h: hosts, p: port, f: fingerprint, c: code })
