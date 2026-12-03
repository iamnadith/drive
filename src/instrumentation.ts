import { PHASE_PRODUCTION_BUILD } from "next/constants"

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" ||
      process.env.NODE_ENV !== "production" ||
      process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD) return

  const { getDbPool, isPostgresConfigured } = await import("./lib/db")
  if (!isPostgresConfigured()) return

  // Warm the same bounded pool that serves delivery requests. An unavailable
  // database should leave the server free to start and reconnect on demand.
  void getDbPool().connect().then(client => client.release()).catch(() => undefined)
}
