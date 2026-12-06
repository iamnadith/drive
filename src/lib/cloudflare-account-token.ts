type TokenDetails = {
  id?: string
  status?: string
  policies?: Array<{ resources?: Record<string, unknown> }>
}

type CloudflareResponse<T> = {
  success?: boolean
  errors?: Array<{ message?: string }>
  messages?: Array<{ message?: string }>
  result?: T
}

type TokenVerification =
  | { validToken: false; error: string }
  | { validToken: true; accountIds: string[]; tokenId: string | null; cloudflareAccountId?: string }

async function getCloudflareResponse<T>(apiToken: string, path: string, request: typeof fetch = fetch) {
  const response = await request(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { Authorization: `Bearer ${apiToken}` },
    cache: "no-store",
  })
  const data = await response.json().catch(() => null) as CloudflareResponse<T> | null
  return { response, data }
}

export async function resolveCloudflareStorageAccount(
  apiToken: string,
  options: { requireSingleAccount: boolean; request?: typeof fetch },
) {
  const accounts = await getCloudflareResponse<Array<{ id?: string; name?: string }>>(apiToken, "/accounts", options.request)
  if (!accounts.response.ok || !accounts.data?.success) {
    const reason = accounts.data?.errors?.[0]?.message
    return { error: reason ? `Cloudflare account lookup failed: ${reason}` : "Cloudflare account lookup failed." }
  }

  const matches = Array.isArray(accounts.data.result) ? accounts.data.result : []
  if (options.requireSingleAccount && matches.length !== 1) {
    return { error: "Cloudflare could not identify a single account for this token." }
  }
  const account = matches[0]
  if (!account?.id || !/^[a-f0-9]{32}$/i.test(account.id)) {
    return { error: "Cloudflare did not return a valid account ID for this token." }
  }
  return { account: { id: account.id, name: account.name } }
}

async function verifyAccountToken(apiToken: string): Promise<TokenVerification> {
  const resolved = await resolveCloudflareStorageAccount(apiToken, { requireSingleAccount: true })
  if (!resolved.account) return { validToken: false, error: resolved.error }
  const accountId = resolved.account.id
  const { response, data } = await getCloudflareResponse<TokenDetails>(apiToken, `/accounts/${accountId}/tokens/verify`)
  if (!response.ok || !data?.success || data.result?.status !== "active") {
    return { validToken: false, error: data?.errors?.[0]?.message || "The Cloudflare account token must be active." }
  }
  return { validToken: true, accountIds: [accountId], tokenId: data.result.id ?? null, cloudflareAccountId: accountId }
}

export async function verifyCloudflareStorageToken(apiToken: string): Promise<TokenVerification> {
  if (apiToken.startsWith("cfat_")) return verifyAccountToken(apiToken)

  const { response, data } = await getCloudflareResponse<TokenDetails>(apiToken, "/user/tokens/verify")
  if (!response.ok || !data?.success) {
    if (!apiToken.startsWith("cfut_") && [400, 401, 403].includes(response.status)) {
      return verifyAccountToken(apiToken)
    }
    const error = data?.errors?.[0]?.message || data?.messages?.[0]?.message || "Token is not valid for the Cloudflare API."
    return { validToken: false, error }
  }
  if (data.result?.status !== "active") {
    return { validToken: false, error: "The Cloudflare user token must be active." }
  }

  const accountIds = new Set<string>()
  const prefix = "com.cloudflare.api.account."
  for (const policy of data.result.policies ?? []) {
    for (const key of Object.keys(policy.resources ?? {})) {
      const id = key.slice(prefix.length)
      if (key.startsWith(prefix) && id && id !== "*") accountIds.add(id)
    }
  }
  return { validToken: true, accountIds: Array.from(accountIds), tokenId: data.result.id ?? null }
}
