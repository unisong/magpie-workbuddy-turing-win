import { createTuringTokenProvider } from "../turing-token.mjs"

const provider = createTuringTokenProvider({}, {
  log: (level, message) => console.error(`[${level}] ${message}`),
})

const before = provider.getStatus()
const token = await provider.getToken()
const after = provider.getStatus()

console.log(
  JSON.stringify(
    {
      ok: Boolean(token),
      prefix: token ? token.slice(0, 6) : "",
      length: token.length,
      sdkDir: before.sdkDir,
      runtime: before.runtime,
      ms: after.lastMs,
      lastError: after.lastError,
    },
    null,
    2,
  ),
)

if (!token) process.exit(1)
