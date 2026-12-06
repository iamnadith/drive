import { NextResponse } from "next/server"
import {
  CloudflareAccount,
  createAccount,
  listDashboardAccountSummaries,
  toDashboardAccountSummary,
} from "@/lib/accounts-store"
import { getRequestActivityContext, recordActivity } from "@/lib/activity-store"
import { getCloudflareTokenAccountId, verifyCloudflareAccountToken } from "@/lib/cloudflare-account-token"
import { requireAdmin } from "@/lib/server-auth"

function errorMessage(error: unknown, fallback: string) {
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message?: unknown }).message ?? fallback)
    : fallback
}

export async function GET() {
  try {
    const auth = await requireAdmin()
    if (!auth.ok) return auth.response

    const accounts = await listDashboardAccountSummaries()

    return NextResponse.json({ accounts }, { headers: { "Cache-Control": "no-store" } })
  } catch (error: unknown) {
    const message = errorMessage(error, "Unable to load accounts")
    return NextResponse.json({ error: message }, { status: 400 })
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin()
    if (!auth.ok) return auth.response

    const body = await request.json()
    const actorUserId = auth.user.id
    const beforeAccounts = await listDashboardAccountSummaries()
    const {
      label,
      email,
      password,
      twoFactorSecret,
      apiToken: rawApiToken,
      cloudflareAccountId: rawAccountId,
      r2AccessKeyId,
      r2SecretAccessKey,
      makeActive,
    } = body as {
      label?: string
      email?: string
      password?: string
      twoFactorSecret?: string
      apiToken?: unknown
      cloudflareAccountId?: unknown
      r2AccessKeyId?: string
      r2SecretAccessKey?: string
      makeActive?: boolean
    }
    const apiToken = typeof rawApiToken === "string" ? rawApiToken.trim() : ""
    const cloudflareAccountId = getCloudflareTokenAccountId(apiToken, rawAccountId)

    if (
      !label ||
      !email ||
      !password ||
      !twoFactorSecret ||
      !apiToken ||
      !r2AccessKeyId ||
      !r2SecretAccessKey
    ) {
      return NextResponse.json(
        {
          error:
            "Label, email, password, 2FA secret, API token and R2 access keys are required",
        },
        { status: 400 }
      )
    }

    if (cloudflareAccountId !== undefined) {
      const verified = await verifyCloudflareAccountToken(apiToken, cloudflareAccountId)
      if (verified.error) {
        return NextResponse.json({ error: verified.error }, { status: 400 })
      }
    }

    const account: CloudflareAccount = await createAccount({
      label,
      email,
      password,
      twoFactorSecret,
      apiToken,
      cloudflareAccountId,
      r2AccessKeyId: r2AccessKeyId!,
      r2SecretAccessKey: r2SecretAccessKey!,
      makeActive,
    })
    const afterAccounts = await listDashboardAccountSummaries()
    const changedActiveAccount = beforeAccounts.some((before) => {
      const after = afterAccounts.find((candidate) => candidate.id === before.id)
      return after && before.status !== after.status
    }) || account.status === "active"

    await recordActivity({
      actorUserId,
      action: "account.created",
      entityType: "account",
      entityId: account.id,
      entityLabel: account.label,
      summary: `Created account ${account.label}`,
      detail: account.status === "active" ? "The new account became active." : "The new account was added as available.",
      before: {
        accounts: beforeAccounts.map((item) => ({
          id: item.id,
          label: item.label,
          status: item.status,
        })),
      },
      after: {
        account: toDashboardAccountSummary(account),
        accounts: afterAccounts.map((item) => ({ id: item.id, label: item.label, status: item.status })),
      },
      undoable: false,
      undoReason: changedActiveAccount
        ? "Account activation changes are permanent. Disabled accounts cannot be restored."
        : beforeAccounts.length === 0
          ? "Initial account creation cannot be undone automatically."
          : null,
      ...getRequestActivityContext(request),
    })

    return NextResponse.json({ account: toDashboardAccountSummary(account) })
  } catch (error: unknown) {
    const message = errorMessage(error, "Unable to create account")
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
