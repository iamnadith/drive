/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const test = require("node:test")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const ts = require("typescript")

const {
  STORAGE_REDIRECT_CACHE_CONTROL,
  STORAGE_DERIVATIVE_REDIRECT_CACHE_CONTROL,
  allowedStorageCorsOrigins,
  createStorageDeliveryOptionsResponse,
  createStorageDeliveryRedirect,
  isStorageDeliveryOriginAllowed,
  createStorageDeliveryHeaders,
  isSystemDerivativeKey,
} = require("../src/lib/storage-delivery.cjs")

test("configured origins gate delivery even when another credential is valid", () => {
  assert.equal(isStorageDeliveryOriginAllowed("https://panel.example.com", "https://panel.example.com"), true)
  assert.equal(isStorageDeliveryOriginAllowed("https://evil.example.com", "https://panel.example.com"), false)
  assert.equal(isStorageDeliveryOriginAllowed("https://anything.example.com", "*"), true)
  assert.equal(isStorageDeliveryOriginAllowed(null, "https://panel.example.com"), true)
  assert.equal(isStorageDeliveryOriginAllowed("null", "https://panel.example.com"), false)
})

test("only canonical processor derivatives bypass original-object locks", () => {
  for (const key of [
    "movie-hls.m3u8",
    "movie-hls-high.m3u8",
    "movie-hls-high-init.mp4",
    "movie-hls-high-00001.m4s",
    "movie-hls-720p.m3u8",
    "movie-hls-720p-init.mp4",
    "movie-hls-720p-00001.m4s",
  ]) assert.equal(isSystemDerivativeKey(key), true, key)
  assert.equal(isSystemDerivativeKey("movie-hls-untrusted-init.mp4"), false)
  assert.equal(isSystemDerivativeKey("movie-hls-high.mp4"), false)
  assert.equal(isSystemDerivativeKey("folder/movie.mp4"), false)
})

test("normalizes and de-duplicates configured media origins", () => {
  assert.deepEqual(
    allowedStorageCorsOrigins(" https://panel.example.com/, invalid,https://panel.example.com,https://admin.example.com/path "),
    ["https://panel.example.com", "https://admin.example.com"]
  )
})

test("wildcard configuration allows any origin without changing authorization", () => {
  assert.deepEqual(allowedStorageCorsOrigins("https://panel.example.com, *"), ["*"])
  const headers = createStorageDeliveryHeaders("https://random.example", "*")
  assert.equal(headers.get("Access-Control-Allow-Origin"), "*")
  assert.match(headers.get("Access-Control-Allow-Headers") ?? "", /Authorization/)
})

test("delivery redirects are never cacheable", () => {
  const headers = createStorageDeliveryHeaders(undefined, "https://panel.example.com")
  assert.equal(headers.get("Cache-Control"), STORAGE_REDIRECT_CACHE_CONTROL)
  assert.equal(headers.get("CDN-Cache-Control"), "no-store")
  assert.equal(headers.get("Surrogate-Control"), "no-store")
  assert.equal(headers.get("Cross-Origin-Resource-Policy"), "cross-origin")
})

test("CORS is granted only to configured media origins with range response headers exposed", () => {
  const headers = createStorageDeliveryHeaders(
    "https://panel.example.com",
    "https://panel.example.com,https://staging.panel.example.com"
  )
  assert.equal(headers.get("Access-Control-Allow-Origin"), "https://panel.example.com")
  assert.equal(headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS")
  assert.match(headers.get("Access-Control-Allow-Headers") ?? "", /Range/)
  assert.match(headers.get("Access-Control-Expose-Headers") ?? "", /Content-Range/)
})

test("unconfigured origins do not gain browser read access", () => {
  const headers = createStorageDeliveryHeaders(
    "https://untrusted.example.com",
    "https://panel.example.com"
  )
  assert.equal(headers.get("Access-Control-Allow-Origin"), null)
})

test("OPTIONS returns an empty CORS preflight response only for configured origins", async () => {
  const allowed = createStorageDeliveryOptionsResponse(
    "https://panel.example.com",
    "https://panel.example.com"
  )
  assert.equal(allowed.status, 204)
  assert.equal(await allowed.text(), "")
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), "https://panel.example.com")

  const missing = createStorageDeliveryOptionsResponse(undefined, "https://panel.example.com")
  assert.equal(missing.status, 204)
  assert.equal(missing.headers.get("Access-Control-Allow-Origin"), null)
})

test("GET and HEAD use the same non-cacheable redirect envelope", () => {
  const redirect = createStorageDeliveryRedirect(
    "https://example.r2.cloudflarestorage.com/media/video.m4s?X-Amz-Signature=redacted",
    "https://panel.example.com",
    "https://panel.example.com"
  )
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get("Location")?.startsWith("https://example.r2.cloudflarestorage.com/"), true)
  assert.equal(redirect.headers.get("Cache-Control"), STORAGE_REDIRECT_CACHE_CONTROL)
})

test("canonical derivatives can use a private redirect cache within signed URL lifetime", () => {
  const redirect = createStorageDeliveryRedirect(
    "https://example.r2.cloudflarestorage.com/media/video-poster.jpg?X-Amz-Signature=redacted",
    "https://panel.example.com",
    "https://panel.example.com",
    STORAGE_DERIVATIVE_REDIRECT_CACHE_CONTROL
  )
  assert.equal(
    redirect.headers.get("Cache-Control"),
    "private, max-age=840, stale-while-revalidate=30"
  )
  assert.equal(redirect.headers.get("CDN-Cache-Control"), "no-store")
})

test("only ordinary public derivative requests share a signing window", async () => {
  const source = ts.transpileModule(
    readFileSync(join(__dirname, "../src/app/storage/[bucket]/[...key]/route.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText
  const signed = []
  let publicAccessEnabled = true
  let policyReads = 0
  const dependencies = {
    "next/server": { NextResponse: Response },
    "@/lib/storage-delivery-context": {
      getStorageDeliveryContext: async () => {
        policyReads++
        return {
          accountId: "account",
          cloudflareAccountId: "r2",
          r2AccessKeyId: "key",
          r2SecretAccessKey: "secret",
          publicAccessEnabled,
          configuredOrigins: "*",
        }
      },
    },
    "@/lib/project-api-auth": {
      authorizeProjectRequest: async () => ({ auth: {} }),
      projectIdFromUrl: () => "",
    },
    "@/lib/projects-store": {
      listProjectsUsingBucket: async () => [{ projectId: "project" }],
    },
    "@/lib/r2-s3": {
      r2CreateSignedDownloadUrl: async (_config, _bucket, _key, options) => {
        signed.push(options)
        return "https://storage.example.test/signed"
      },
    },
    "@/lib/storage-delivery.cjs": require("../src/lib/storage-delivery.cjs"),
  }
  const route = { exports: {} }
  new Function("require", "module", "exports", source)(
    (name) => dependencies[name], route, route.exports
  )
  for (const [file, query, isPublic, reuseDate, reportsTiming] of [
    ["cover-poster.jpg", "", true, true, true],
    ["clip-preview.mp4", "", true, true, true],
    ["cover-poster.jpg", "?previewRetry=1", true, false, true],
    ["cover-poster.jpg", "?download=1", true, false, false],
    ["cover-poster.jpg", "", false, false, false],
    ["clip.mp4", "", true, false, false],
  ]) {
    publicAccessEnabled = isPublic
    const response = await route.exports.GET(
      new Request(`https://drive.test/storage/media/${file}${query}`),
      { params: Promise.resolve({ bucket: "media", key: [file] }) }
    )
    assert.equal(response.status, 302)
    assert.equal(Boolean(signed.at(-1).signingDate), reuseDate)
    const serverTiming = response.headers.get("Server-Timing")
    if (reportsTiming) {
      assert.match(serverTiming, /^drive-policy;dur=\d+\.\d, drive-sign;dur=\d+\.\d$/)
    } else {
      assert.equal(serverTiming, null)
    }
    if (reuseDate) {
      const remainingMs = signed.at(-1).expiresInSeconds * 1000 -
        (Date.now() - signed.at(-1).signingDate.getTime())
      assert.ok(remainingMs > 870_000)
    }
  }
  assert.equal(policyReads, 6)
})
