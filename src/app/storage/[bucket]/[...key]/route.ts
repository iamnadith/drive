import { NextResponse } from "next/server"
import { getStorageDeliveryContext } from "@/lib/storage-delivery-context"
import { authorizeProjectRequest, projectIdFromUrl } from "@/lib/project-api-auth"
import { listProjectsUsingBucket } from "@/lib/projects-store"
import { r2CreateSignedDownloadUrl, r2CreateSignedHeadUrl } from "@/lib/r2-s3"
import {
  createStorageDeliveryHeaders,
  createStorageDeliveryOptionsResponse,
  createStorageDeliveryRedirect,
  isStorageDeliveryOriginAllowed,
  isSystemDerivativeKey,
  STORAGE_DERIVATIVE_OBJECT_CACHE_CONTROL,
  STORAGE_DERIVATIVE_REDIRECT_CACHE_CONTROL,
} from "@/lib/storage-delivery.cjs"

export const dynamic = "force-dynamic"
export const revalidate = 0

const SIGNED_URL_TTL_SECONDS = 900
// Keep the existing 840-second private redirect cache and its 30-second
// stale window inside the URL lifetime even at the end of a signing window.
const DERIVATIVE_SIGNING_WINDOW_MS = 20_000
const POSTER_READ_TIMEOUT_MS = 900
const POSTER_READ_BACKOFF_MS = 15_000
const POSTER_FAILURES_BEFORE_BACKOFF = 2
const MAX_INLINE_POSTER_BYTES = 512 * 1024
// Keep a typical visible burst on the Drive connection. At full capacity
// the in-flight responses account for at most 6 MiB of poster bodies.
const MAX_CONCURRENT_POSTER_READS = 12
const MAX_CACHED_POSTERS = 24
const POSTER_CACHE_TTL_MS = 60_000
const MAX_TRACKED_POSTER_ENDPOINTS = 64
type InlinePosterRead = { body?: ArrayBuffer; signedUrl?: string }
const pendingPosterReads = new Map<string, Promise<InlinePosterRead>>()
const cachedPosters = new Map<string, { body: ArrayBuffer; expiresAt: number }>()
const posterReadFailures = new Map<string, { count: number; expiresAt: number }>()
const isPlaybackPlaylist = (key: string) => /\.m3u8$/i.test(key)

async function fetchInlinePoster(signedUrl: string, endpoint: string, cacheKey: string) {
  try {
    const upstream = await fetch(signedUrl, {
      cache: "no-store",
      redirect: "manual",
      headers: { "Accept-Encoding": "identity" },
      signal: AbortSignal.timeout(POSTER_READ_TIMEOUT_MS),
    })
    // A complete response, even one that should use the redirect path,
    // confirms that the storage service is reachable.
    const size = Number(upstream.headers.get("content-length"))
    if (upstream.status !== 200 || upstream.headers.get("content-type") !== "image/jpeg" ||
        upstream.headers.has("content-encoding") || !Number.isInteger(size) ||
        size < 1 || size > MAX_INLINE_POSTER_BYTES) {
      await upstream.body?.cancel()
      if (upstream.status < 500 && upstream.status !== 429) posterReadFailures.delete(endpoint)
      return
    }
    // Read the small object before committing a 200, so a slow or interrupted
    // transfer can still fall back to the original signed redirect.
    const body = await upstream.arrayBuffer()
    posterReadFailures.delete(endpoint)
    if (body.byteLength !== size) return
    cachedPosters.set(cacheKey, { body, expiresAt: Date.now() + POSTER_CACHE_TTL_MS })
    if (cachedPosters.size > MAX_CACHED_POSTERS) {
      const oldest = cachedPosters.keys().next()
      if (!oldest.done) cachedPosters.delete(oldest.value)
    }
    return body
  } catch {
    const now = Date.now()
    const recent = posterReadFailures.get(endpoint)
    const count = recent && recent.expiresAt > now ? recent.count + 1 : 1
    posterReadFailures.delete(endpoint)
    posterReadFailures.set(endpoint, { count, expiresAt: now + POSTER_READ_BACKOFF_MS })
    if (posterReadFailures.size > MAX_TRACKED_POSTER_ENDPOINTS) {
      const oldest = posterReadFailures.keys().next()
      if (!oldest.done) posterReadFailures.delete(oldest.value)
    }
  }
}

function findCachedPoster(cacheKey: string) {
  const cached = cachedPosters.get(cacheKey)
  if (cached) cachedPosters.delete(cacheKey)
  if (cached && cached.expiresAt > Date.now()) {
    cachedPosters.set(cacheKey, cached)
    return cached.body
  }
}

function createInlinePosterResponse(body: ArrayBuffer, headers: Headers) {
  headers.set("Content-Type", "image/jpeg")
  headers.set("Content-Length", String(body.byteLength))
  headers.set("X-Content-Type-Options", "nosniff")
  return new Response(body, { headers })
}

async function readInlinePoster(request: Request, cacheKey: string, getSignedUrl: () => Promise<string>):
  Promise<InlinePosterRead | undefined> {
  if (request.signal.aborted) return
  const cached = findCachedPoster(cacheKey)
  if (cached) return { body: cached }
  let pending = pendingPosterReads.get(cacheKey)
  if (!pending) {
    if (pendingPosterReads.size >= MAX_CONCURRENT_POSTER_READS) return
    // Reserve the slot before signing so overlapping requests share both the
    // signature and the download after passing their own policy checks.
    pending = getSignedUrl().then(async signedUrl => {
      const endpoint = new URL(signedUrl).origin
      const failures = posterReadFailures.get(endpoint)
      if (failures && failures.count >= POSTER_FAILURES_BEFORE_BACKOFF &&
        failures.expiresAt > Date.now()) return { signedUrl }
      const body = await fetchInlinePoster(signedUrl, endpoint, cacheKey)
      return { signedUrl, body }
    }).finally(() => pendingPosterReads.delete(cacheKey))
    pendingPosterReads.set(cacheKey, pending)
  }
  const result = await pending
  return request.signal.aborted ? { signedUrl: result.signedUrl } : result
}

async function deliverStorageObject(
  request: Request,
  context: { params: Promise<{ bucket: string; key: string[] }> },
  method: "GET" | "HEAD"
) {
  const { bucket, key } = await context.params
  const objectKey = key.join("/")

  if (!bucket || !objectKey) {
    return NextResponse.json({ error: "Missing storage object path" }, { status: 400 })
  }

  const policyStartedAt = performance.now()
  // A player needs its playlist before it can request any segments.
  const delivery = await getStorageDeliveryContext(bucket, isPlaybackPlaylist(objectKey))
  const policyMs = performance.now() - policyStartedAt
  if (!delivery?.cloudflareAccountId || !delivery.r2AccessKeyId || !delivery.r2SecretAccessKey) {
    return NextResponse.json({ error: "Active Cloudflare account is missing R2 credentials" }, { status: 400 })
  }
  const { configuredOrigins } = delivery
  const origin = request.headers.get("origin")
  if (!isStorageDeliveryOriginAllowed(origin, configuredOrigins)) {
    const response = NextResponse.json(
      { error: "Request origin is not allowed for this bucket" },
      { status: 403 }
    )
    createStorageDeliveryHeaders(origin, configuredOrigins).forEach((value, name) => {
      response.headers.set(name, value)
    })
    return response
  }
  if (!delivery.publicAccessEnabled) {
    const assignedProjects = await listProjectsUsingBucket(delivery.accountId, bucket)
    if (assignedProjects.length === 0) {
      const response = NextResponse.json(
        { error: "Private bucket delivery requires an assigned project" },
        { status: 403 }
      )
      createStorageDeliveryHeaders(request.headers.get("origin"), configuredOrigins).forEach(
        (value, name) => response.headers.set(name, value)
      )
      return response
    }
    const requestedProjectId = projectIdFromUrl(request)
    const requestedProject = requestedProjectId
      ? assignedProjects.find((project) => project.id === requestedProjectId || project.projectId === requestedProjectId)
      : null
    if (requestedProjectId && !requestedProject) {
      const response = NextResponse.json({ error: "Requested project is not assigned to this bucket" }, { status: 403 })
      createStorageDeliveryHeaders(request.headers.get("origin"), configuredOrigins).forEach(
        (value, name) => response.headers.set(name, value)
      )
      return response
    }
    const candidates = requestedProject ? [requestedProject] : assignedProjects
    let authResponse: NextResponse | undefined
    let authorized = false
    for (const candidate of candidates) {
      const result = await authorizeProjectRequest(request, candidate.projectId, "read")
      if (!("response" in result)) {
        authorized = true
        break
      }
      authResponse = result.response
    }
    if (!authorized) {
      const response = authResponse ?? NextResponse.json({ error: "Project authorization failed" }, { status: 401 })
      createStorageDeliveryHeaders(request.headers.get("origin"), configuredOrigins).forEach(
        (value, name) => response.headers.set(name, value)
      )
      return response
    }
  }
  const url = new URL(request.url)
  const download = url.searchParams.get("download") === "1"
  const cacheDerivative = !download && isSystemDerivativeKey(objectKey)
  // Stable public derivatives requested together get the same R2 URL.
  // Explicit retry, download, and private requests retain fresh signatures.
  const signingDate = cacheDerivative && delivery.publicAccessEnabled && !url.search
    ? new Date(Math.floor(Date.now() / DERIVATIVE_SIGNING_WINDOW_MS) * DERIVATIVE_SIGNING_WINDOW_MS)
    : undefined
  const config = {
    accountId: delivery.cloudflareAccountId,
    accessKeyId: delivery.r2AccessKeyId,
    secretAccessKey: delivery.r2SecretAccessKey,
  }
  const stablePoster = Boolean(signingDate && /-poster\.jpe?g$/i.test(objectKey))
  const inlinePosterKey = stablePoster && method === "GET" &&
    request.headers.get("Sec-Fetch-Dest") === "image" && !request.headers.has("Range")
    ? JSON.stringify([config.accountId, config.accessKeyId, bucket, objectKey])
    : undefined
  let signingMs = 0
  const reportDeliveryTiming = () =>
    `drive-policy;dur=${policyMs.toFixed(1)}, drive-sign;dur=${signingMs.toFixed(1)}`
  let signing: Promise<string> | undefined
  const getSignedUrl = () => signing ??= (async () => {
    const signingStartedAt = performance.now()
    const signedUrl = method === "HEAD"
      ? await r2CreateSignedHeadUrl(config, bucket, objectKey, { expiresInSeconds: SIGNED_URL_TTL_SECONDS })
      : await r2CreateSignedDownloadUrl(config, bucket, objectKey, {
          expiresInSeconds: SIGNED_URL_TTL_SECONDS,
          ...(download ? { filename: objectKey.split("/").pop() ?? objectKey } : {}),
          ...(cacheDerivative ? {
            cacheControl: STORAGE_DERIVATIVE_OBJECT_CACHE_CONTROL,
          } : {}),
          signingDate,
        })
    signingMs = performance.now() - signingStartedAt
    return signedUrl
  })()

  let posterTiming: string | undefined
  let poster: InlinePosterRead | undefined
  if (inlinePosterKey) {
    const posterStartedAt = performance.now()
    poster = await readInlinePoster(request, inlinePosterKey, getSignedUrl)
    posterTiming = `drive-poster;dur=${Math.max(0, performance.now() - posterStartedAt - signingMs).toFixed(1)}`
    if (poster?.body) {
      const headers = createStorageDeliveryHeaders(origin, configuredOrigins, STORAGE_DERIVATIVE_REDIRECT_CACHE_CONTROL)
      headers.append("Vary", "Sec-Fetch-Dest, Range")
      headers.set("Server-Timing", `${reportDeliveryTiming()}, ${posterTiming}`)
      return createInlinePosterResponse(poster.body, headers)
    }
  }

  // If the inline transfer failed, its waiters can use the same signed redirect.
  const signedUrl = poster?.signedUrl ?? await getSignedUrl()
  const redirect = createStorageDeliveryRedirect(
    signedUrl,
    request.headers.get("origin"),
    configuredOrigins,
    cacheDerivative ? STORAGE_DERIVATIVE_REDIRECT_CACHE_CONTROL : undefined
  )
  if (cacheDerivative && delivery.publicAccessEnabled) {
    redirect.headers.set(
      "Server-Timing",
      reportDeliveryTiming(),
    )
  }
  if (stablePoster) {
    redirect.headers.append("Vary", "Sec-Fetch-Dest, Range")
    if (posterTiming) redirect.headers.append("Server-Timing", posterTiming)
  }
  return redirect
}

export async function GET(
  request: Request,
  context: { params: Promise<{ bucket: string; key: string[] }> }
) {
  return deliverStorageObject(request, context, "GET")
}

export async function HEAD(
  request: Request,
  context: { params: Promise<{ bucket: string; key: string[] }> }
) {
  return deliverStorageObject(request, context, "HEAD")
}

export async function OPTIONS(
  request: Request,
  context: { params: Promise<{ bucket: string; key: string[] }> }
) {
  const { bucket, key } = await context.params
  const origin = request.headers.get("origin")
  const configuredOrigins = origin
    ? (await getStorageDeliveryContext(bucket, isPlaybackPlaylist(key.at(-1) ?? "")))?.configuredOrigins
    : undefined
  if (!isStorageDeliveryOriginAllowed(origin, configuredOrigins)) {
    return NextResponse.json({ error: "Request origin is not allowed for this bucket" }, { status: 403 })
  }
  return createStorageDeliveryOptionsResponse(origin, configuredOrigins)
}
