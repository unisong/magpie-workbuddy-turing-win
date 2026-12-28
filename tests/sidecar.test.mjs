import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  installFetchSidecar,
  shouldInjectDeviceToken,
} from "../core.mjs"
import { createTuringTokenProvider } from "../turing-token.mjs"

test("shouldInjectDeviceToken matches WorkBuddy CN OAuth routes and excludes Intl/API-key/excluded paths", () => {
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/chat/completions", { headers: { Authorization: "Bearer eyJhbGci..." } }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/billing/meter/get-user-resource-summary", { headers: { Authorization: "Bearer eyJ..." } }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/billing/meter/daily-checkin", { headers: { Authorization: "Bearer eyJ..." } }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v3/config", { headers: { Authorization: "Bearer eyJ..." } }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/agenttool/v1/tts", { headers: { Authorization: "Bearer eyJ..." } }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/agenttool/v1/asr", { headers: { Authorization: "Bearer eyJ..." } }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/plugin/auth/state?platform=workbuddy", { method: "POST" }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/plugin/auth/token?state=abc", { method: "GET" }), true)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/plugin/auth/token/refresh", { method: "POST" }), true)
  assert.equal(shouldInjectDeviceToken("https://acme.sso.codebuddy.cn/v2/chat/completions", { headers: { Authorization: "Bearer eyJ..." } }), true)

  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/plugin/login/account?state=abc", {}), false)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/report", {}), false)
  assert.equal(shouldInjectDeviceToken("https://www.workbuddy.ai/v2/chat/completions", { headers: { Authorization: "Bearer eyJ..." } }), false)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/chat/completions", { headers: { "X-Domain": "www.workbuddy.ai" } }), false)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/chat/completions", { headers: { "X-API-Key": "ck_123", Authorization: "Bearer ck_123" } }), false)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/chat/completions", { headers: { Authorization: "Bearer pt_secret" } }), false)
  assert.equal(shouldInjectDeviceToken("https://copilot.tencent.com/v2/chat/completions", { headers: { "X-Device-Token": "v3:already-present" } }), false)
  assert.equal(shouldInjectDeviceToken("https://api.openai.com/v1/chat/completions", {}), false)
})

test("installFetchSidecar injects X-Device-Token, strips conflicting machine/session headers, supports Request input, and is idempotent", async () => {
  const captured = []
  const fakeGlobal = {
    fetch: async (input, init) => {
      captured.push({ input, headers: new Headers(init?.headers) })
      return new Response("ok", { status: 200 })
    },
  }

  const state1 = installFetchSidecar({
    targetGlobal: fakeGlobal,
    getToken: async () => "v3:TEST_TOKEN_123",
    getOptions: () => ({ enabled: true }),
  })
  const state2 = installFetchSidecar({
    targetGlobal: fakeGlobal,
    getToken: async () => "v3:TEST_TOKEN_456",
    getOptions: () => ({ enabled: true }),
  })
  assert.equal(state1, state2)

  await fakeGlobal.fetch("https://copilot.tencent.com/v2/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer eyJabc",
      "X-Machine-ID": "old-machine",
      "X-Session-ID": "old-session",
    },
  })

  const req = new Request("https://copilot.tencent.com/v3/config", {
    headers: {
      Authorization: "Bearer eyJabc",
      "x-machine-id": "req-machine",
    },
  })
  await fakeGlobal.fetch(req)

  await fakeGlobal.fetch("https://www.workbuddy.ai/v2/chat/completions", {
    headers: { Authorization: "Bearer eyJabc", "X-Machine-ID": "keep-intl" },
  })

  assert.equal(captured.length, 3)
  assert.equal(captured[0].headers.get("x-device-token"), "v3:TEST_TOKEN_456")
  assert.equal(captured[0].headers.get("x-machine-id"), null)
  assert.equal(captured[0].headers.get("x-session-id"), null)
  assert.equal(captured[1].headers.get("x-device-token"), "v3:TEST_TOKEN_456")
  assert.equal(captured[1].headers.get("x-machine-id"), null)
  assert.equal(captured[2].headers.get("x-device-token"), null)
  assert.equal(captured[2].headers.get("x-machine-id"), "keep-intl")

  state1.uninstall()
})

test("createTuringTokenProvider deduplicates concurrent mints and caches for refreshMinutes", async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "wb-turing-test-"))
  const fakeSdkDir = join(tempRoot, "turing-sdk")
  const releaseDir = join(fakeSdkDir, "build", "Release")
  mkdirSync(releaseDir, { recursive: true })
  writeFileSync(join(releaseDir, "turing_sdk.node"), "stub")
  writeFileSync(join(releaseDir, "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
  t.after(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  let now = 1_000_000
  let spawns = 0

  const fakeSpawn = () => {
    spawns += 1
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setTimeout(() => {
      child.stdout.emit("data", JSON.stringify({ ok: true, token: `v3:TOKEN_${spawns}`, ms: 42 }) + "\n")
      child.emit("close", 0)
    }, 10)
    return child
  }

  const provider = createTuringTokenProvider(
    { sdkDir: fakeSdkDir, refreshMinutes: 4 },
    { now: () => now, spawn: fakeSpawn },
  )

  const [first, second] = await Promise.all([provider.getToken(), provider.getToken()])
  assert.equal(first, "v3:TOKEN_1")
  assert.equal(second, "v3:TOKEN_1")
  assert.equal(spawns, 1)

  now += 3 * 60 * 1000
  assert.equal(await provider.getToken(), "v3:TOKEN_1")
  assert.equal(spawns, 1)

  now += 2 * 60 * 1000
  assert.equal(await provider.getToken(), "v3:TOKEN_2")
  assert.equal(spawns, 2)
})
