import { queryDb } from "./db"
import { resolveEffectiveMediaAllowedOrigins } from "./project-media-origins.cjs"
import { allowedStorageCorsOrigins } from "./storage-delivery.cjs"

type DeliverySnapshot = {
  accountId: string
  cloudflareAccountId: string | null
  r2AccessKeyId: string | null
  r2SecretAccessKey: string | null
  publicAccessEnabled: boolean
  manualOrigins: string[] | null
  inheritedPolicies: string[][]
}

type DeliveryContext = Omit<DeliverySnapshot, "manualOrigins" | "inheritedPolicies"> & {
  configuredOrigins: string
}

type CachedContext = { revision: string; context: DeliveryContext }

const deliveryContexts = new Map<string, CachedContext>()
const MAX_CACHED_BUCKETS = 256
const pendingDeliveryReads = new Map<string, {
  result: Promise<DeliveryContext | null>
  start: () => void
}>()
const DELIVERY_READ_BATCH_MS = 16

// One statement reads the active account and all inputs to the effective
// policy from the same snapshot. Only send the settings to Node on a miss.
const readDeliveryContext = `
  with active_account as (
    select id, cloudflare_account_id, r2_access_key_id, r2_secret_access_key
    from public.drive_accounts
    where status = 'active'
    order by created_at asc, id asc
    limit 1
  ),
  bucket_snapshot as (
    select jsonb_build_object(
      'accountId', account.id,
      'cloudflareAccountId', account.cloudflare_account_id,
      'r2AccessKeyId', account.r2_access_key_id,
      'r2SecretAccessKey', account.r2_secret_access_key,
      'publicAccessEnabled', coalesce(bucket.public_access_enabled, true),
      'manualOrigins', bucket.media_allowed_origins,
      'inheritedPolicies', coalesce((
        select jsonb_agg(policy.media_allowed_origins order by assignment.created_at, assignment.project_id)
        from drive_project_bucket_assignments assignment
        join drive_projects project on project.id = assignment.project_id and project.status = 'active'
        join drive_project_delivery_settings policy on policy.project_id = project.id
        where assignment.account_id = account.id and assignment.bucket_name = $1
          and policy.media_allowed_origins is not null
      ), '[]'::jsonb)
    ) as settings
    from active_account account
    left join drive_bucket_delivery_settings bucket
      on bucket.account_id = account.id and bucket.bucket_name = $1
  ),
  versioned as (
    select encode(sha256(convert_to(settings::text, 'UTF8')), 'hex') as revision, settings
    from bucket_snapshot
  )
  select revision, case when revision is distinct from $2::text then settings end as settings
  from versioned
`

export function getStorageDeliveryContext(
  bucketName: string,
  immediate = false,
): Promise<DeliveryContext | null> {
  const pending = pendingDeliveryReads.get(bucketName)
  if (pending) {
    if (immediate) pending.start()
    return pending.result
  }
  if (pendingDeliveryReads.size >= MAX_CACHED_BUCKETS) return loadStorageDeliveryContext(bucketName)

  // Let thumbnail requests that arrive within one frame share a snapshot.
  // Remove the batch before starting SQL so a later request cannot join a
  // read that may have captured permissions before that request arrived.
  let release!: () => void
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = new Promise<void>((resolve) => { release = resolve })
    .then(() => {
      pendingDeliveryReads.delete(bucketName)
      return loadStorageDeliveryContext(bucketName)
    })
  const start = () => {
    clearTimeout(timer)
    release()
  }
  pendingDeliveryReads.set(bucketName, { result, start })
  if (immediate) start()
  else timer = setTimeout(start, DELIVERY_READ_BATCH_MS)
  return result
}

async function loadStorageDeliveryContext(bucketName: string): Promise<DeliveryContext | null> {
  // Revalidate against Postgres for every batch. A permission update can
  // be made by any Drive instance or worker, and a failed read must not
  // allow delivery based on the old policy.
  const cached = deliveryContexts.get(bucketName)
  const { rows: [row] } = await queryDb<{ revision: string; settings: DeliverySnapshot | null }>(
    readDeliveryContext,
    [bucketName, cached?.revision ?? null],
    { retryReadOnDisconnect: true },
  )
  if (!row) {
    deliveryContexts.delete(bucketName)
    return null
  }
  // Match the cache entry captured before querying, even if a concurrent
  // request has replaced the entry in the meantime.
  if (cached?.revision === row.revision) return cached.context
  if (!row.settings) throw new Error("Missing storage delivery settings for current revision")

  const { inheritedPolicies, manualOrigins, ...accountAndAccess } = row.settings
  const configuredOrigins = resolveEffectiveMediaAllowedOrigins({
    inheritedPolicies,
    manual: manualOrigins,
    fallback: allowedStorageCorsOrigins(),
  }).join(",")
  const context = { ...accountAndAccess, configuredOrigins }
  if (!deliveryContexts.has(bucketName) && deliveryContexts.size >= MAX_CACHED_BUCKETS) {
    const oldest = deliveryContexts.keys().next().value
    if (oldest !== undefined) deliveryContexts.delete(oldest)
  }
  deliveryContexts.set(bucketName, { revision: row.revision, context })
  return context
}
