'use strict'

const mode = process.argv[2] === 'probe' ? 'probe' : 'token'
const sdkDir = String(process.env.TURING_SDK_DIR || '').trim()
const timeoutMs = Math.max(2000, Number.parseInt(process.env.TURING_TIMEOUT_MS || '', 10) || 15000)
const channelId = Number.parseInt(process.env.TURING_CHANNEL_ID || '109144', 10)
const productName = String(process.env.TURING_PRODUCT_NAME || 'WorkBuddy').trim() || 'WorkBuddy'
const productVersion = String(process.env.TURING_PRODUCT_VERSION || '5.13.2').trim() || '5.13.2'
const keychainStorageEnabled = /^(?:1|true)$/i.test(String(process.env.TURING_KEYCHAIN_STORAGE || '').trim())
const MAX_TOKEN_LEN = 131072

let settled = false
function finish(code, payload) {
  if (settled) return
  settled = true
  clearTimeout(watchdog)
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(code))
}

function isValidDeviceToken(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LEN) return false
  for (let index = 0; index < token.length; index++) {
    const charCode = token.charCodeAt(index)
    if (charCode < 0x21 || charCode > 0x7e) return false
  }
  return true
}

const watchdog = setTimeout(() => {
  finish(3, { ok: false, reason: 'timeout', message: `no answer within ${timeoutMs}ms` })
}, timeoutMs)
if (typeof watchdog.unref === 'function') watchdog.unref()

if (!sdkDir) {
  finish(1, { ok: false, reason: 'no-dir', message: 'TURING_SDK_DIR is not set' })
  return
}

let sdk
try {
  sdk = require(sdkDir)
} catch (error) {
  finish(1, { ok: false, reason: 'load-failed', message: String((error && error.message) || error) })
  return
}

let supported = true
try {
  if (typeof sdk.isSupported === 'function') supported = sdk.isSupported() === true
} catch {
  supported = false
}

if (!supported) {
  const loadError = typeof sdk.getLoadError === 'function' ? sdk.getLoadError() : ''
  finish(1, { ok: false, reason: 'unsupported', message: loadError || `unsupported platform ${process.platform}` })
  return
}

const startedAt = Date.now()
try {
  sdk.configure(channelId, productName, productVersion, keychainStorageEnabled)
} catch (error) {
  finish(2, { ok: false, reason: 'configure-failed', message: String((error && error.message) || error), ms: Date.now() - startedAt })
  return
}

Promise.resolve(
  sdk.fetchDeviceToken({
    usingCachedMessage: true,
    includesOutdatedMessage: true,
    includesDeviceInfo: true,
    timeoutMs: Math.max(1000, timeoutMs - 2000),
  }),
)
  .then((rawValue) => {
    const token = String(rawValue == null ? '' : rawValue).trim()
    if (!isValidDeviceToken(token)) {
      finish(2, { ok: false, reason: 'invalid-token', length: token.length, ms: Date.now() - startedAt })
      return
    }
    if (mode === 'probe') {
      finish(0, {
        ok: true,
        prefix: token.slice(0, 6),
        length: token.length,
        ms: Date.now() - startedAt,
        runtime: process.versions.electron
          ? `electron:${process.versions.electron}/node:${process.versions.node}`
          : `node:${process.versions.node}`,
      })
      return
    }
    finish(0, { ok: true, token, ms: Date.now() - startedAt })
  })
  .catch((error) => {
    finish(2, { ok: false, reason: 'fetch-failed', message: String((error && error.message) || error), ms: Date.now() - startedAt })
  })
