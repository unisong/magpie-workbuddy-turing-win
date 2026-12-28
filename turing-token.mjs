import { spawn } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const WORKER_PATH = fileURLToPath(new URL("./turing-worker.cjs", import.meta.url))
const MAX_STDOUT_BYTES = 192 * 1024
const MAX_TOKEN_LEN = 131072
const FAIL_BACKOFF_MS = 60 * 1000
const STRUCTURAL_BACKOFF_MS = 10 * 60 * 1000
const HARD_MAX_AGE_MS = 5 * 60 * 1000

function compareVersionStrings(left, right) {
  const leftParts = String(left).split(/[^0-9]+/).filter(Boolean).map(Number)
  const rightParts = String(right).split(/[^0-9]+/).filter(Boolean).map(Number)
  const maxLen = Math.max(leftParts.length, rightParts.length)
  for (let index = 0; index < maxLen; index++) {
    const diff = (rightParts[index] || 0) - (leftParts[index] || 0)
    if (diff !== 0) return diff
  }
  return String(right).localeCompare(String(left))
}

export function isValidToken(token) {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LEN) return false
  for (let index = 0; index < token.length; index++) {
    const charCode = token.charCodeAt(index)
    if (charCode < 0x21 || charCode > 0x7e) return false
  }
  return true
}

export function readSdkVariant(sdkDir) {
  const variantPath = join(sdkDir, "build", "Release", "turing-sdk-variant.json")
  if (!existsSync(variantPath)) return ""
  try {
    const parsed = JSON.parse(readFileSync(variantPath, "utf8"))
    return typeof parsed?.variant === "string" ? parsed.variant.trim().toLowerCase() : ""
  } catch {
    return "invalid"
  }
}

export function isDomesticSdk(sdkDir) {
  if (!sdkDir || !existsSync(join(sdkDir, "build", "Release", "turing_sdk.node"))) return false
  const variant = readSdkVariant(sdkDir)
  return variant === "" || variant === "domestic"
}

function defaultAppRoots() {
  const roots = []
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) roots.push(join(localAppData, "Programs", "WorkBuddy"))
  const programFiles = process.env.ProgramFiles
  if (programFiles) roots.push(join(programFiles, "WorkBuddy"))
  for (const drive of ["C:", "D:", "E:", "F:"]) {
    roots.push(join(`${drive}\\`, "Program Files", "WorkBuddy"))
  }
  return [...new Set(roots.map((item) => resolve(item)))]
}

function expandCandidateAppDirs(rootDir) {
  const dirs = []
  const versionsDir = join(rootDir, "versions")
  if (existsSync(versionsDir)) {
    try {
      const entries = readdirSync(versionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareVersionStrings)
      for (const versionName of entries) {
        dirs.push(join(versionsDir, versionName))
      }
    } catch {}
  }
  dirs.push(rootDir)
  return dirs
}

export function resolveSdkTarget(options = {}) {
  const explicitSdk = String(options.sdkDir || process.env.WORKBUDDY_TURING_SDK_DIR || "").trim()
  if (explicitSdk) {
    const resolvedSdk = resolve(explicitSdk)
    if (!isDomesticSdk(resolvedSdk)) return null
    const appDir = resolve(resolvedSdk, "..", "..", "..", "..")
    return { sdkDir: resolvedSdk, appDir }
  }

  const explicitApp = String(options.appPath || process.env.WORKBUDDY_APP_PATH || "").trim()
  const roots = explicitApp ? [resolve(explicitApp)] : defaultAppRoots()
  for (const rootDir of roots) {
    if (!existsSync(rootDir)) continue
    for (const appDir of expandCandidateAppDirs(rootDir)) {
      const sdkDir = join(appDir, "resources", "app.asar.unpacked", "native", "turing-sdk")
      if (isDomesticSdk(sdkDir)) {
        return { sdkDir, appDir }
      }
    }
  }
  return null
}

export function resolveRuntime(appDir, options = {}) {
  const explicitRuntime = String(options.runtimePath || process.env.WORKBUDDY_TURING_RUNTIME || "").trim()
  if (explicitRuntime) {
    const lower = explicitRuntime.toLowerCase()
    return {
      executable: explicitRuntime,
      isElectron: !lower.endsWith("node.exe") && lower !== "node",
    }
  }
  if (appDir) {
    for (const candidateName of ["WorkBuddy-app.exe", "WorkBuddy.exe"]) {
      const candidatePath = join(appDir, candidateName)
      if (existsSync(candidatePath)) {
        return { executable: candidatePath, isElectron: true }
      }
    }
    const parentApp = dirname(appDir)
    for (const candidateName of ["WorkBuddy-app.exe", "WorkBuddy.exe"]) {
      const candidatePath = join(parentApp, candidateName)
      if (existsSync(candidatePath)) {
        return { executable: candidatePath, isElectron: true }
      }
    }
  }
  return { executable: "node", isElectron: false }
}

export function createTuringTokenProvider(initialOptions = {}, hooks = {}) {
  let currentOptions = { ...initialOptions }
  let cache = null
  let inFlight = null
  let nextRetryAt = 0
  let lastError = null
  let loggedFirstMint = false
  const nowFn = typeof hooks.now === "function" ? hooks.now : () => Date.now()
  const spawnFn = typeof hooks.spawn === "function" ? hooks.spawn : spawn
  const logFn = typeof hooks.log === "function" ? hooks.log : () => {}

  function updateOptions(nextOptions = {}) {
    currentOptions = { ...currentOptions, ...nextOptions }
  }

  function isDisabled() {
    if (currentOptions.enabled === false) return true
    const envValue = String(process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN || "").trim().toLowerCase()
    return envValue === "0" || envValue === "false" || envValue === "off" || envValue === "no"
  }

  function refreshIntervalMs() {
    const minutes = Number(currentOptions.refreshMinutes)
    const clampedMinutes = Number.isFinite(minutes) && minutes > 0 ? Math.min(4.5, Math.max(1, minutes)) : 4
    return Math.round(clampedMinutes * 60 * 1000)
  }

  function fetchTimeoutMs() {
    const ms = Number(currentOptions.timeoutMs)
    return Number.isFinite(ms) && ms >= 3000 ? Math.min(30000, Math.round(ms)) : 15000
  }

  function mintOnce() {
    const target = resolveSdkTarget(currentOptions)
    if (!target) {
      lastError = "domestic-sdk-not-found"
      nextRetryAt = nowFn() + STRUCTURAL_BACKOFF_MS
      logFn("warn", "WorkBuddy CN domestic turing-sdk not found; X-Device-Token skipped")
      return Promise.resolve("")
    }

    const runtime = resolveRuntime(target.appDir, currentOptions)
    const timeoutMs = fetchTimeoutMs()
    const env = {
      ...process.env,
      TURING_SDK_DIR: target.sdkDir,
      TURING_TIMEOUT_MS: String(timeoutMs),
      TURING_CHANNEL_ID: String(currentOptions.channelId || 109144),
      TURING_PRODUCT_NAME: "WorkBuddy",
      TURING_PRODUCT_VERSION: String(currentOptions.productVersion || "5.13.2"),
      TURING_KEYCHAIN_STORAGE: "0",
    }
    if (runtime.isElectron) {
      env.ELECTRON_RUN_AS_NODE = "1"
    } else {
      delete env.ELECTRON_RUN_AS_NODE
    }

    return new Promise((resolveToken) => {
      let settled = false
      let stdout = ""
      let stderr = ""
      let child

      const finish = (tokenValue) => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolveToken(tokenValue)
      }

      try {
        child = spawnFn(runtime.executable, [WORKER_PATH, "token"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env,
        })
      } catch (error) {
        lastError = `spawn-failed:${error?.code || error?.message || error}`
        nextRetryAt = nowFn() + STRUCTURAL_BACKOFF_MS
        logFn("warn", `Failed to spawn WorkBuddy turing worker (${lastError})`)
        finish("")
        return
      }

      const killTimer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
        lastError = "parent-timeout"
        nextRetryAt = nowFn() + FAIL_BACKOFF_MS
        logFn("warn", `WorkBuddy turing worker timed out after ${timeoutMs + 3000}ms`)
        finish("")
      }, timeoutMs + 3000)
      if (typeof killTimer.unref === "function") killTimer.unref()

      child.stdout?.on("data", (chunk) => {
        if (stdout.length < MAX_STDOUT_BYTES) stdout += String(chunk)
      })
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < 2048) stderr += String(chunk)
      })
      child.on("error", (error) => {
        lastError = `child-error:${error?.code || error?.message || error}`
        nextRetryAt = nowFn() + STRUCTURAL_BACKOFF_MS
        logFn("warn", `WorkBuddy turing worker error (${lastError})`)
        finish("")
      })
      child.on("close", (code) => {
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean)
        const lastLine = lines.length > 0 ? lines[lines.length - 1] : ""
        try {
          const parsed = JSON.parse(lastLine)
          if (code === 0 && parsed?.ok && isValidToken(parsed.token)) {
            const token = parsed.token.trim()
            const fetchedAt = nowFn()
            cache = { token, fetchedAt, ms: Number(parsed.ms) || 0, length: token.length }
            lastError = null
            nextRetryAt = 0
            if (!loggedFirstMint) {
              loggedFirstMint = true
              logFn("info", `Minted WorkBuddy CN X-Device-Token (len=${token.length}, ${cache.ms}ms, runtime=${runtime.isElectron ? "electron" : "node"})`)
            }
            finish(token)
            return
          }
          lastError = String(parsed?.reason || `exit-${code}`)
        } catch {
          lastError = `bad-json-exit-${code}`
        }
        nextRetryAt = nowFn() + (code === 1 ? STRUCTURAL_BACKOFF_MS : FAIL_BACKOFF_MS)
        logFn("warn", `WorkBuddy turing worker returned no token (${lastError})`)
        finish("")
      })
    })
  }

  async function getToken() {
    if (isDisabled()) return ""
    const now = nowFn()
    if (cache && now - cache.fetchedAt < refreshIntervalMs()) {
      return cache.token
    }
    if (now < nextRetryAt) {
      return cache && now - cache.fetchedAt < HARD_MAX_AGE_MS ? cache.token : ""
    }
    if (!inFlight) {
      inFlight = mintOnce().finally(() => {
        inFlight = null
      })
    }
    const freshToken = await inFlight
    if (freshToken) return freshToken
    return cache && nowFn() - cache.fetchedAt < HARD_MAX_AGE_MS ? cache.token : ""
  }

  function getStatus() {
    const target = resolveSdkTarget(currentOptions)
    const runtime = target ? resolveRuntime(target.appDir, currentOptions) : null
    return {
      disabled: isDisabled(),
      sdkDir: target?.sdkDir || null,
      runtime: runtime?.executable || null,
      cached: Boolean(cache),
      length: cache?.length || 0,
      ageMs: cache ? nowFn() - cache.fetchedAt : null,
      lastMs: cache?.ms ?? null,
      lastError,
    }
  }

  return { getToken, getStatus, updateOptions }
}
