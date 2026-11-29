import { NextResponse } from "next/server";

// Shared cron/server-to-server auth. Single source of truth for what were six
// slightly divergent isAuthorized() copies.
//
// FAIL-CLOSED: if CRON_SECRET is not set, access is DENIED (the old copies
// returned true here, so one missing env silently opened every cron route).
// The secret arrives either as `Authorization: Bearer <secret>` (Vercel cron,
// server-to-server) or `?secret=<secret>` (cron-job.org external scheduler).

export function cronAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false; // fail closed
  const auth = req.headers.get("authorization");
  if (auth === `Bearer ${secret}`) return true;
  const url = new URL(req.url);
  return url.searchParams.get("secret") === secret;
}

// Guard helper: returns a 401 Response to short-circuit with, or null to proceed.
//   const deny = requireCron(req); if (deny) return deny;
export function requireCron(req: Request): NextResponse | null {
  if (cronAuthorized(req)) return null;
  const reason = process.env.CRON_SECRET ? "Unauthorized" : "CRON_SECRET not configured";
  return NextResponse.json({ error: reason }, { status: 401 });
}

// Same convention as generate-media and arcs: the app UI may call without a
// secret when the request carries a real browser Origin from the app itself
// (APP_URL, *.vercel.app, or localhost). Server-to-server calls still need
// CRON_SECRET (Bearer or ?secret=).
//
// Fail-closed extras vs. the inlined copies:
//   - an empty Origin must not match an unset APP_URL ("" === "" would open the route)
//   - Origin is parsed as a URL so "https://evilvercel.app" cannot pass the vercel.app check
export function isAppBrowserOrigin(origin: string): boolean {
  if (!origin) return false;
  const appUrl = process.env.APP_URL ?? "";
  if (appUrl && origin === appUrl) return true;
  try {
    const { hostname } = new URL(origin);
    if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
    if (hostname === "127.0.0.1" || hostname === "[::1]") return true;
    if (hostname === "vercel.app" || hostname.endsWith(".vercel.app")) return true;
  } catch {
    return false;
  }
  return false;
}

export function appOrCronAuthorized(req: Request): boolean {
  const origin = req.headers.get("origin") ?? "";
  return isAppBrowserOrigin(origin) || cronAuthorized(req);
}

export function requireAppOrCron(req: Request): NextResponse | null {
  if (appOrCronAuthorized(req)) return null;
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
