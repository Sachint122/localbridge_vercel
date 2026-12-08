import { authenticateUser, clearSessionCookie, createSessionCookie, isSameOriginRequest, json, logEvent, registerUser } from "../_lib";

export async function POST(request: Request) {
  const startedAt = Date.now();
  if (!isSameOriginRequest(request)) return json({ error: "Cross-origin requests are not allowed." }, 403);
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > 8192) return json({ error: "Request is too large." }, 413);
  const body = await request.json().catch(() => null) as { action?: string; email?: string; password?: string } | null;
  if (body?.action === "logout") {
    logEvent("info", "auth.logout");
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": clearSessionCookie() } });
  }
  if (!body || typeof body.email !== "string" || typeof body.password !== "string") return json({ error: "Email and password are required." }, 400);
  if (body.email.length > 254 || body.password.length > 128) return json({ error: "Email or password is too long." }, 400);
  try {
    const result = body.action === "register" ? await registerUser(body.email, body.password) : body.action === "login" ? await authenticateUser(body.email, body.password) : null;
    if (body.action !== "register" && body.action !== "login") return json({ error: "Unknown authentication action." }, 400);
    if (result && "error" in result) {
      logEvent("warn", result.error === "USER_NOT_FOUND" ? "auth.user_not_found" : "auth.invalid_password", { action: body.action, durationMs: Date.now() - startedAt });
      return result.error === "USER_NOT_FOUND"
        ? json({ error: "User does not exist. Please create an account first." }, 404)
        : json({ error: "Email or password is incorrect." }, 401);
    }
    const user = result;
    if (!user) return json({ error: "Authentication failed." }, 401);
    logEvent("info", body.action === "register" ? "auth.register.success" : "auth.login.success", { userId: user.id, durationMs: Date.now() - startedAt });
    return new Response(JSON.stringify({ ok: true, authenticated: true, user }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": await createSessionCookie(user.id) } });
  } catch (error) {
    logEvent("error", "auth.error", { action: body.action, error: error instanceof Error ? error.message : "Unknown error" });
    return json({ error: error instanceof Error ? error.message : "Authentication failed." }, 400);
  }
}
