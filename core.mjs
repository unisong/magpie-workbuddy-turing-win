const GLOBAL_STATE_SYMBOL = Symbol.for("magpie.workbuddy.turing.win.v1")

const CN_EXACT_HOSTS = new Set([
  "copilot.tencent.com",
  "www.workbuddy.cn",
  "www.codebuddy.cn",
  "wb.tencentbuddy.com",
])

const CN_ENTERPRISE_HOST_PATTERNS = [
  /^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/i,
  /^[a-z0-9-]+\.sso\.codebuddy\.cn$/i,
  /^[a-z0-9-]+\.copilot\.qq\.com$/i,
]

const TARGET_PATH_PREFIXES = [
  "/v2/chat/",
  "/v1/messages",
  "/v1/responses",
  "/billing/",
  "/v2/billing/",
  "/v3/config",
  "/agenttool/v1/tts",
  "/agenttool/v1/asr",
  "/v2/plugin/auth/state",
  "/v2/plugin/auth/token",
]

const EXCLUDED_PATH_PREFIXES = [
  "/v2/plugin/login/account",
  "/v2/report",
]

export function isDomesticWorkBuddyHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase()
  if (!host) return false
  if (host === "www.workbuddy.ai" || host.endsWith(".workbuddy.ai")) return false
  if (CN_EXACT_HOSTS.has(host)) return true
  return CN_ENTERPRISE_HOST_PATTERNS.some((pattern) => pattern.test(host))
}

export function isTargetWorkBuddyPath(pathname) {
  const path = String(pathname || "")
  if (!path) return false
  if (EXCLUDED_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix))) {
    return false
  }
  return TARGET_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix))
}

export function parseFetchUrl(input) {
  try {
    if (typeof input === "string") return new URL(input)
    if (input instanceof URL) return input
    if (typeof Request !== "undefined" && input instanceof Request) return new URL(input.url)
    if (input && typeof input === "object" && typeof input.url === "string") return new URL(input.url)
  } catch {}
  return null
}

export function mergeRequestHeaders(input, init) {
  const isRequest = typeof Request !== "undefined" && input instanceof Request
  if (init?.headers !== undefined) {
    return new Headers(init.headers)
  }
  if (isRequest) {
    return new Headers(input.headers)
  }
  return new Headers()
}

export function shouldInjectDeviceToken(input, init) {
  const url = parseFetchUrl(input)
  if (!url) return false
  if (url.protocol !== "https:" && url.protocol !== "http:") return false
  if (!isDomesticWorkBuddyHost(url.hostname)) return false
  if (!isTargetWorkBuddyPath(url.pathname)) return false

  const headers = mergeRequestHeaders(input, init)
  if (headers.has("x-device-token")) return false
  if (headers.has("x-api-key")) return false

  const xDomain = String(headers.get("x-domain") || "").trim().toLowerCase()
  if (xDomain.includes("workbuddy.ai")) return false

  const authorization = String(headers.get("authorization") || "").trim()
  if (/^bearer\s+(?:ck_|pt_)/i.test(authorization)) return false

  return true
}

export function applyDeviceTokenToInit(input, init, token) {
  const headers = mergeRequestHeaders(input, init)
  headers.set("X-Device-Token", token)
  headers.delete("X-Machine-ID")
  headers.delete("X-Session-ID")
  return { ...(init || {}), headers }
}

export function installFetchSidecar({
  targetGlobal = globalThis,
  getToken,
  getOptions,
  onInjected,
} = {}) {
  const existing = targetGlobal[GLOBAL_STATE_SYMBOL]
  if (existing) {
    existing.getToken = getToken
    existing.getOptions = getOptions
    existing.onInjected = onInjected
    return existing
  }

  const originalFetch = targetGlobal.fetch
  if (typeof originalFetch !== "function") {
    throw new Error("globalThis.fetch is unavailable")
  }

  const state = {
    originalFetch,
    getToken,
    getOptions,
    onInjected,
    injectedCount: 0,
    uninstall() {
      if (targetGlobal.fetch === wrappedFetch) {
        targetGlobal.fetch = originalFetch
      }
      delete targetGlobal[GLOBAL_STATE_SYMBOL]
    },
  }

  const wrappedFetch = Object.assign(async function fetch(input, init) {
    const opts = typeof state.getOptions === "function" ? state.getOptions() : null
    if (opts?.enabled !== false && shouldInjectDeviceToken(input, init)) {
      try {
        const token = await state.getToken()
        if (token) {
          state.injectedCount += 1
          if (typeof state.onInjected === "function") {
            state.onInjected(parseFetchUrl(input)?.pathname || "", token.length, state.injectedCount)
          }
          const nextInit = applyDeviceTokenToInit(input, init, token)
          return state.originalFetch.call(this, input, nextInit)
        }
      } catch {}
    }
    return state.originalFetch.call(this, input, init)
  }, originalFetch)

  targetGlobal.fetch = wrappedFetch
  targetGlobal[GLOBAL_STATE_SYMBOL] = state
  return state
}
