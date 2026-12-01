/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const test = require("node:test")
const ts = require("typescript")

const path = join(__dirname, "../src/lib/storage-delivery-context.ts")
const source = ts.transpileModule(readFileSync(path, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function loadContext(queryDb) {
  const compiled = { exports: {} }
  const load = (name) => name === "./db"
    ? { queryDb }
    : require(join(__dirname, "../src/lib", name))
  new Function("require", "module", "exports", source)(load, compiled, compiled.exports)
  return compiled.exports.getStorageDeliveryContext
}

test("cached delivery settings follow the database revision on every instance", async () => {
  const original = {
    accountId: "active",
    cloudflareAccountId: "r2",
    r2AccessKeyId: "test",
    r2SecretAccessKey: "test",
    publicAccessEnabled: true,
    manualOrigins: null,
    inheritedPolicies: [["https://xhub.example.test"]],
  }
  let current = { revision: "public", settings: original }
  const readContext = async (_sql, [bucket, revision]) => {
    assert.equal(bucket, "media")
    return { rows: current
      ? [{ revision: current.revision, settings: revision === current.revision ? null : current.settings }]
      : [] }
  }
  const firstInstance = loadContext(readContext)
  const secondInstance = loadContext(readContext)
  const cached = await firstInstance("media")
  assert.equal(cached.configuredOrigins, "https://xhub.example.test")
  assert.strictEqual(await firstInstance("media"), cached)
  await secondInstance("media")

  current = {
    revision: "private",
    settings: { ...original, publicAccessEnabled: false, inheritedPolicies: [[]] },
  }
  for (const instance of [firstInstance, secondInstance]) {
    const context = await instance("media")
    assert.equal(context.publicAccessEnabled, false)
    assert.equal(context.configuredOrigins, "")
  }
  current = null
  assert.equal(await firstInstance("media"), null)
})

test("a read failure cannot authorize a request from a previously cached policy", async () => {
  let online = true
  const failure = new Error("settings database is unavailable")
  const getContext = loadContext(async () => {
    if (!online) throw failure
    return { rows: [{ revision: "public", settings: {
      publicAccessEnabled: true,
      manualOrigins: ["*"],
      inheritedPolicies: [],
    } }] }
  })
  assert.equal((await getContext("media")).publicAccessEnabled, true)
  online = false
  await assert.rejects(() => getContext("media"), failure)
})
