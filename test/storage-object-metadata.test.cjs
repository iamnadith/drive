/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const test = require("node:test")
const ts = require("typescript")
const { createStorageObjectMetadataHeaders } = require("../src/lib/storage-object-metadata.cjs")

const routeSource = fs.readFileSync(
  path.join(__dirname, "../src/app/api/v1/storage/object/[...key]/route.ts"),
  "utf8"
)

test("HEAD preserves authoritative object size outside normalized Content-Length", () => {
  assert.match(routeSource, /createStorageObjectMetadataHeaders\(head\.ContentLength\)/)
})

test("HEAD distinguishes a missing object from a temporary R2 or credential failure", async () => {
  const compiled = { exports: {} }
  const { outputText } = ts.transpileModule(routeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  let upstreamFailure
  const load = (name) => {
    if (name === "@/lib/project-api-auth") {
      return {
        authorizeProjectRequest: async () => ({ auth: { project: {} } }),
        getActiveProjectBucketR2Config: async () => ({ config: {}, bucketName: "test" }),
        projectBucketFromRequest: () => "test",
        projectIdFromUrl: () => "test",
      }
    }
    if (name === "@/lib/bucket-delivery-origin-guard") {
      return { rejectDisallowedBucketDeliveryOrigin: async () => null }
    }
    if (name === "@/lib/r2-s3") {
      return { r2HeadObject: async () => { throw upstreamFailure } }
    }
    return {}
  }
  new Function("require", "module", "exports", outputText)(load, compiled, compiled.exports)
  const request = new Request("https://drive.test/api/v1/storage/object/test-stream.mp4", { method: "HEAD" })
  const context = { params: Promise.resolve({ key: ["test-stream.mp4"] }) }
  for (const [failure, status] of [
    [{ name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }, 404],
    [{ name: "Unknown", $metadata: { httpStatusCode: 404 } }, 404],
    [{ name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } }, 502],
    [{ name: "AccessDenied", $metadata: { httpStatusCode: 403 } }, 502],
    [{ name: "InternalError", $metadata: { httpStatusCode: 500 } }, 502],
    [new Error("Upstream connection reset"), 502],
  ]) {
    upstreamFailure = failure
    const response = await compiled.exports.HEAD(request, context)
    assert.equal(response.status, status)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
  }
})

test("ten thousand object sizes survive the HEAD metadata contract exactly", () => {
  let state = 0x5eed1234
  for (let scenario = 0; scenario < 10_000; scenario += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const size = state * 1_048_576 + scenario
    const headers = createStorageObjectMetadataHeaders(size)
    assert.equal(headers["Content-Length"], String(size))
    assert.equal(headers["X-Drive-Object-Size"], String(size))
  }
})

test("invalid object sizes are never emitted as authoritative metadata", () => {
  for (const size of [undefined, null, NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(createStorageObjectMetadataHeaders(size), {})
  }
})
