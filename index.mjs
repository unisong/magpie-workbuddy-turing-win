import { installFetchSidecar } from "./core.mjs"
import { createTuringTokenProvider } from "./turing-token.mjs"

export async function WorkBuddyTuringWinPlugin(input = {}, options = {}) {
  const logLine = (level, message) => {
    try {
      const result = input?.client?.app?.log?.({
        body: {
          service: "workbuddy-turing-win",
          level,
          message,
        },
      })
      if (result && typeof result.catch === "function") {
        result.catch(() => {})
      }
    } catch {}
  }

  const readLiveOptions = () => {
    try {
      const dynamicOptions = typeof input?.magpie?.options === "function" ? input.magpie.options() : null
      if (dynamicOptions && typeof dynamicOptions === "object") {
        return { ...options, ...dynamicOptions }
      }
    } catch {}
    return options || {}
  }

  const tokenProvider = createTuringTokenProvider(readLiveOptions(), {
    log: logLine,
  })

  let loggedFirstInjection = false
  installFetchSidecar({
    getToken: async () => {
      tokenProvider.updateOptions(readLiveOptions())
      return tokenProvider.getToken()
    },
    getOptions: readLiveOptions,
    onInjected: (pathname, tokenLength) => {
      if (!loggedFirstInjection) {
        loggedFirstInjection = true
        logLine("info", `Injected X-Device-Token into WorkBuddy CN request ${pathname} (len=${tokenLength})`)
      }
    },
  })

  const status = tokenProvider.getStatus()
  logLine(
    status.sdkDir ? "info" : "warn",
    status.sdkDir
      ? `Active (zero-fork sidecar): sdk=${status.sdkDir}, runtime=${status.runtime}`
      : "Loaded, but no domestic WorkBuddy turing-sdk was detected yet",
  )

  return {}
}
