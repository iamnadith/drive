/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { readFileSync } = require("node:fs")
const path = require("node:path")
const test = require("node:test")
const vm = require("node:vm")
const ts = require("typescript")

const source = ts.transpileModule(readFileSync(path.join(__dirname, "../src/lib/db.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const disconnected = () => Object.assign(new Error("socket closed"), { code: "ECONNRESET" })

function client(query) {
  return Object.assign(new EventEmitter(), {
    query,
    released: [],
    release(discard) { this.released.push(discard) },
  })
}

function harness(connect, env = {}) {
  const pools = []
  class TestPool extends EventEmitter {
    waitingCount = 0
    ended = false

    constructor(options) {
      super()
      this.options = options
      pools.push(this)
    }

    connect() { return Promise.resolve().then(connect) }
    async end() { this.ended = true }
  }
  const exports = {}
  const logs = []
  vm.runInNewContext(source, {
    exports,
    require: name => name === "pg" ? { Pool: TestPool } : require(name),
    process: { env: { NODE_ENV: "production", POSTGRES_URL: "postgres://fixture.invalid/db", ...env } },
    global: {},
    performance,
    console: { error: (...args) => logs.push(args), warn() {} },
  })
  return { ...exports, pools, logs }
}

test("a queued checkout timeout leaves the pool and healthy requests alone", async () => {
  const healthy = client(async () => "ok")
  let acquisitions = 0
  const db = harness(() => {
    acquisitions++
    if (acquisitions === 1) throw new Error("timeout exceeded when trying to connect")
    return healthy
  })
  await assert.rejects(db.queryDb("select 1", [], { retryReadOnDisconnect: true }), /timeout exceeded/)
  assert.equal(acquisitions, 1)
  assert.equal(await db.queryDb("select 1"), "ok")
  assert.equal(db.pools.length, 1)
  assert.equal(db.pools[0].ended, false)
})

test("a disconnect during a write is never replayed, and the failed client is discarded", async () => {
  let dispatches = 0
  const broken = client(async () => {
    dispatches++
    throw disconnected()
  })
  const db = harness(() => broken)
  await assert.rejects(db.queryDb("insert into uploads values (1)"), { code: "ECONNRESET" })
  assert.equal(dispatches, 1)
  assert.deepEqual(broken.released, [true])
  assert.equal(db.pools[0].ended, false)
})

test("an explicitly retryable read recovers once on the same pool", async () => {
  const broken = client(async () => { throw disconnected() })
  const healthy = client(async () => "ok")
  const clients = [broken, healthy]
  const db = harness(() => clients.shift())
  assert.equal(await db.queryDb("select 1", [], { retryReadOnDisconnect: true }), "ok")
  assert.deepEqual(broken.released, [true])
  assert.deepEqual(healthy.released, [false])
  assert.equal(db.pools.length, 1)
})

test("a failed rollback discards the client and preserves the original error", async () => {
  const failure = new Error("write failed")
  const statements = []
  const broken = client(async (text) => {
    statements.push(text)
    if (text === "rollback") throw disconnected()
  })
  const db = harness(() => broken)
  await assert.rejects(db.withDbTransaction(async () => { throw failure }), failure)
  assert.deepEqual(statements, ["begin", "rollback"])
  assert.deepEqual(broken.released, [true])
})

test("production allows a second web connection only when explicitly configured", () => {
  const defaultDb = harness(() => {}, { POSTGRES_POOL_MAX: "20" })
  const optedInDb = harness(() => {}, { POSTGRES_WEB_POOL_MAX: "2" })
  const oversizedDb = harness(() => {}, { POSTGRES_WEB_POOL_MAX: "20" })
  assert.equal(defaultDb.getDbPool().options.max, 1)
  assert.equal(optedInDb.getDbPool().options.max, 2)
  assert.equal(oversizedDb.getDbPool().options.max, 1)
})

test("an idle connection error keeps the pool and avoids logging client credentials", () => {
  const db = harness(() => {})
  const pool = db.getDbPool()
  pool.emit("error", Object.assign(disconnected(), { client: { password: "fixture-secret" } }))
  assert.strictEqual(db.getDbPool(), pool)
  assert.equal(pool.ended, false)
  assert.doesNotMatch(JSON.stringify(db.logs), /fixture-secret/)
})
