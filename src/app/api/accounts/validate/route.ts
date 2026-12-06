import { NextResponse } from "next/server"
import { verifyCloudflareStorageToken } from "@/lib/cloudflare-account-token"
import { requireAdmin } from "@/lib/server-auth"

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin()
    if (!auth.ok) return auth.response

    const body = (await request.json()) as { apiToken?: unknown }
    const apiToken = typeof body.apiToken === "string" ? body.apiToken.trim() : ""
    if (!apiToken) {
      return NextResponse.json({ error: "API token is required" }, { status: 400 })
    }

    return NextResponse.json(await verifyCloudflareStorageToken(apiToken))
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to validate token"
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
