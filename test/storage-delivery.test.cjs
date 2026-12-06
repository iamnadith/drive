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
  let signingWindow = "first"
  let clockOffset = 0
  const clock = class extends Date {
    static now() { return Date.now() + clockOffset }
  }
  let policyReads = 0
  const immediatePolicyReads = []
  let upstreamReads = 0
  let upstream = () => new Response(Uint8Array.of(0xff, 0xd8, 0xff), {
    headers: { "Content-Type": "image/jpeg", "Content-Length": "3" },
  })
  const dependencies = {
    "next/server": { NextResponse: Response },
    "@/lib/storage-delivery-context": {
      getStorageDeliveryContext: async (bucket, immediate) => {
        policyReads++
        if (immediate) immediatePolicyReads.push(bucket)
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
      r2CreateSignedDownloadUrl: async (_config, _bucket, key, options) => {
        signed.push(options)
        const host = key.startsWith("other-endpoint-") ? "other.example.test" : "storage.example.test"
        return `https://${host}/signed/${signingWindow}/${key}`
      },
    },
    "@/lib/storage-delivery.cjs": require("../src/lib/storage-delivery.cjs"),
  }
  const route = { exports: {} }
  new Function("require", "module", "exports", "fetch", "Date", source)(
    (name) => dependencies[name], route, route.exports, async (url, options) => {
      assert.match(url, /^https:\/\/(storage|other)\.example\.test\/signed\//)
      assert.equal(options.redirect, "manual")
      upstreamReads++
      return upstream(url)
    }, clock
  )
  for (const [file, query, isPublic, reuseDate, reportsTiming] of [
    ["cover-poster.jpg", "", true, true, true],
    ["clip-preview.mp4", "", true, true, true],
    ["clip-hls.m3u8", "", true, true, true],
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
  assert.equal(policyReads, 7)
  assert.deepEqual(immediatePolicyReads, ["media"])
  const playlistPreflight = await route.exports.OPTIONS(
    new Request("https://drive.test/storage/media/clip-hls.m3u8", {
      method: "OPTIONS", headers: { Origin: "https://panel.example.com" },
    }),
    { params: Promise.resolve({ bucket: "media", key: ["clip-hls.m3u8"] }) },
  )
  assert.equal(playlistPreflight.status, 204)
  assert.deepEqual(immediatePolicyReads, ["media", "media"])
  assert.equal(upstreamReads, 0)

  const requestPoster = (headers = {}, query = "", file = "cover-poster.jpg") => route.exports.GET(
    new Request(`https://drive.test/storage/media/${file}${query}`, {
      headers: { "Sec-Fetch-Dest": "image", ...headers },
    }),
    { params: Promise.resolve({ bucket: "media", key: [file] }) }
  )
  const coldSigningCalls = signed.length
  const coldPolicyReads = policyReads
  const [inline, concurrent] = await Promise.all([
    requestPoster({ Origin: "https://panel.example.com" }),
    requestPoster(),
  ])
  assert.equal(inline.status, 200)
  assert.equal(inline.headers.get("Location"), null)
  assert.equal(inline.headers.get("Content-Type"), "image/jpeg")
  assert.equal(inline.headers.get("CDN-Cache-Control"), "no-store")
  assert.equal(inline.headers.get("Cache-Control"), STORAGE_DERIVATIVE_REDIRECT_CACHE_CONTROL)
  assert.equal(inline.headers.get("Vary"), "Origin, Sec-Fetch-Dest, Range")
  assert.equal(inline.headers.get("Access-Control-Allow-Origin"), "*")
  assert.match(inline.headers.get("Server-Timing"), /drive-poster;dur=\d+\.\d/)
  assert.deepEqual(new Uint8Array(await inline.arrayBuffer()), Uint8Array.of(0xff, 0xd8, 0xff))
  assert.deepEqual(new Uint8Array(await concurrent.arrayBuffer()), Uint8Array.of(0xff, 0xd8, 0xff))
  assert.equal(concurrent.headers.get("Access-Control-Allow-Origin"), null)
  assert.equal(signed.length, coldSigningCalls + 1)
  assert.equal(policyReads, coldPolicyReads + 2)
  const warmSigningCalls = signed.length
  const warmPolicyReads = policyReads
  const warm = await requestPoster({ Origin: "https://panel.example.com" })
  assert.equal(warm.status, 200)
  assert.equal(warm.headers.get("Location"), null)
  assert.equal(warm.headers.get("Access-Control-Allow-Origin"), "*")
  assert.equal(warm.headers.get("Vary"), "Origin, Sec-Fetch-Dest, Range")
  assert.match(warm.headers.get("Server-Timing"), /drive-sign;dur=0\.0/)
  await warm.body.cancel()
  assert.equal(signed.length, warmSigningCalls)
  assert.equal(policyReads, warmPolicyReads + 1)
  assert.equal(upstreamReads, 1)

  assert.equal((await requestPoster({ Range: "bytes=0-0" })).status, 302)
  assert.equal((await requestPoster({}, "?posterRetry=1")).status, 302)
  publicAccessEnabled = false
  assert.equal((await requestPoster()).status, 302)
  assert.equal(upstreamReads, 1)

  publicAccessEnabled = true
  signingWindow = "second"
  clockOffset = 21_000
  const signingCallsBeforeRotation = signed.length
  const afterRotation = await requestPoster()
  assert.equal(afterRotation.status, 200)
  await afterRotation.body.cancel()
  assert.equal(upstreamReads, 1)
  assert.equal(signed.length, signingCallsBeforeRotation)

  clockOffset = 61_000
  const renewed = await requestPoster()
  assert.equal(renewed.status, 200)
  await renewed.body.cancel()
  assert.equal(upstreamReads, 2)

  upstream = () => new Response("<html>", {
    headers: { "Content-Type": "text/html", "Content-Length": "6" },
  })
  const signingCallsBeforeFallback = signed.length
  const [fallback, concurrentFallback] = await Promise.all([
    requestPoster({}, "", "fallback-poster.jpg"),
    requestPoster({ Origin: "https://panel.example.com" }, "", "fallback-poster.jpg"),
  ])
  assert.equal(fallback.status, 302)
  assert.equal(fallback.headers.get("Location"), "https://storage.example.test/signed/second/fallback-poster.jpg")
  assert.equal(concurrentFallback.status, 302)
  assert.equal(concurrentFallback.headers.get("Location"), fallback.headers.get("Location"))
  assert.equal(concurrentFallback.headers.get("Access-Control-Allow-Origin"), "*")
  assert.equal(signed.length, signingCallsBeforeFallback + 1)
  assert.equal(upstreamReads, 3)

  upstream = () => { throw new Error("upstream unavailable") }
  assert.equal((await requestPoster({}, "", "fallback-poster.jpg")).status, 302)
  upstream = () => new Response(Uint8Array.of(0xff, 0xd8, 0xff), {
    headers: { "Content-Type": "image/jpeg", "Content-Length": "3" },
  })
  const nextPoster = await requestPoster({}, "", "next-poster.jpg")
  assert.equal(nextPoster.status, 200)
  await nextPoster.body.cancel()
  assert.equal(upstreamReads, 5)

  let releaseBurst
  const burstGate = new Promise((resolve) => { releaseBurst = resolve })
  upstream = async () => {
    await burstGate
    return new Response(Uint8Array.of(0xff, 0xd8, 0xff), {
      headers: { "Content-Type": "image/jpeg", "Content-Length": "3" },
    })
  }
  const burst = Array.from({ length: 12 }, (_, index) =>
    requestPoster({}, "", `burst-${index}-poster.jpg`)
  )
  try {
    const overflow = await requestPoster({}, "", "overflow-poster.jpg")
    assert.equal(overflow.status, 302)
    assert.equal(upstreamReads, 17)
  } finally {
    releaseBurst()
  }
  for (const response of await Promise.all(burst)) {
    assert.equal(response.status, 200)
    await response.body.cancel()
  }

  const successfulPoster = () => new Response(Uint8Array.of(0xff, 0xd8, 0xff), {
    headers: { "Content-Type": "image/jpeg", "Content-Length": "3" },
  })
  let releaseRecovery
  const recoveryGate = new Promise((resolve) => { releaseRecovery = resolve })
  upstream = async (url) => {
    if (url.endsWith("/recovering-poster.jpg")) await recoveryGate
    else if (url.includes("failing-poster.jpg")) throw new Error("upstream unavailable")
    return successfulPoster()
  }
  const recovering = requestPoster({}, "", "recovering-poster.jpg")
  try {
    assert.equal((await requestPoster({}, "", "first-failing-poster.jpg")).status, 302)
    assert.equal((await requestPoster({}, "", "second-failing-poster.jpg")).status, 302)
    assert.equal((await requestPoster({}, "", "during-backoff-poster.jpg")).status, 302)
    assert.equal(upstreamReads, 20)

    const otherEndpoint = await requestPoster({}, "", "other-endpoint-poster.jpg")
    assert.equal(otherEndpoint.status, 200)
    await otherEndpoint.body.cancel()
    assert.equal(upstreamReads, 21)
  } finally {
    releaseRecovery()
  }
  const completed = await recovering
  assert.equal(completed.status, 200)
  await completed.body.cancel()
  const afterRecovery = await requestPoster({}, "", "after-recovery-poster.jpg")
  assert.equal(afterRecovery.status, 200)
  await afterRecovery.body.cancel()
  assert.equal(upstreamReads, 22)
})
