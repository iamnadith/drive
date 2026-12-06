export function getCloudflareTokenAccountId(apiToken: string, accountId: unknown): string | undefined {
  if (apiToken.startsWith("cfut_")) return undefined
  const normalizedId = typeof accountId === "string" ? accountId.trim().toLowerCase() : ""
  return normalizedId || (apiToken.startsWith("cfat_") ? "" : undefined)
}

export async function verifyCloudflareAccountToken(apiToken: string, accountId: string) {
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    return { error: "Enter the 32-character Cloudflare Account ID for this token." }
  }

  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens/verify`,
    { headers: { Authorization: `Bearer ${apiToken}` } },
  )
  const data = await response.json().catch(() => null)
  if (!response.ok || !data?.success) {
    return { error: data?.errors?.[0]?.message || "Unable to verify the token for this Cloudflare account." }
  }
  if (data.result?.status !== "active") {
    return { error: "The Cloudflare account token must be active." }
  }
  return { tokenId: data.result.id ?? null }
}
