/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")

const source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, "../src/app/api/v1/files/download/route.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
).outputText

const signed = []
const dependencies = {
  "next/server": {
    after: () => {},
    NextResponse: {
      json: (body, init) => Response.json(body, init),
      redirect: (url, status) => Response.redirect(url, status),
    },
  },
  "@/lib/project-api-auth": {
    authorizeProjectRequest: async () => ({
      auth: { project: { id: "project" }, apiKey: { id: "key" } },
    }),
    getActiveProjectBucketR2Config: async () => ({
      config: {}, bucketName: "media",
    }),
    projectBucketFromRequest: () => "media",
    projectIdFromUrl: () => "project",
  },
  "@/lib/project-operations-store": {
    getProjectObjectInventoryByFileId: async () => null,
    recordProjectApiEvent: async () => {},
  },
  "@/lib/r2-s3": {
    r2CreateSignedDownloadUrl: async (...args) => {
      signed.push(args)
      return "https://storage.example.test/signed"
    },
  },
  "@/lib/bucket-delivery-origin-guard": {
    rejectDisallowedBucketDeliveryOrigin: async () => null,
  },
}
const moduleUnderTest = { exports: {} }
new Function("require", "module", "exports", source)(
  name => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`)
    return dependencies[name]
  },
  moduleUnderTest,
  moduleUnderTest.exports
)

test("signed downloads declare known file types and preserve unknown metadata", async () => {
  for (const [key, expected] of [
    ["older-video.mp4", "video/mp4"],
    ["movie.MOV", "video/quicktime"],
    ["sound.mp3", "audio/mpeg"],
    ["photo.jpg", "image/jpeg"],
    ["report.pdf", "application/pdf"],
    ["archive.custom", undefined],
  ]) {
    const request = new Request(
      `https://drive.test/api/v1/files/download?key=${encodeURIComponent(key)}`
    )
    const response = await moduleUnderTest.exports.GET(request)
    assert.equal(response.status, 200)
    assert.equal(signed.at(-1)[3].contentType, expected)
  }
})

test("R2 signs the declared media type into the download URL", async () => {
  const r2Source = ts.transpileModule(
    fs.readFileSync(path.join(__dirname, "../src/lib/r2-s3.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText
  const r2Module = { exports: {} }
  new Function("require", "module", "exports", r2Source)(
    require,
    r2Module,
    r2Module.exports
  )
  const signedUrl = await r2Module.exports.r2CreateSignedDownloadUrl(
    {
      accountId: "test-account",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
    },
    "media",
    "older-video.mp4",
    {
      contentType: "video/mp4",
      signingDate: new Date("2026-12-03T06:30:00Z"),
      expiresInSeconds: 900,
    }
  )
  const url = new URL(signedUrl)
  assert.equal(url.searchParams.get("response-content-type"), "video/mp4")
  assert.equal(url.searchParams.get("X-Amz-Date"), "20261203T063000Z")
  assert.equal(url.searchParams.get("X-Amz-Expires"), "900")
  assert.ok(url.searchParams.get("X-Amz-Signature"))
})
