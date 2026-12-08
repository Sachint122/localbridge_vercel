import { createMcpAccessToken, currentUser, isSameOriginRequest, json, revokeMcpAccessToken, logEvent } from "../_lib";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) return json({ error: "Cross-origin requests are not allowed." }, 403);
  const user = await currentUser(request);
  if (!user) return json({ error: "Your session expired. Please sign in again." }, 401);
  const body = await request.json().catch(() => null) as { action?: string } | null;
  if (!body || !["generate", "regenerate", "revoke"].includes(body.action || "")) return json({ error: "Choose generate, regenerate, or revoke." }, 400);
  if (body.action === "revoke") {
    await revokeMcpAccessToken(user.id);
    logEvent("info", "token.revoked", { userId: user.id });
    return json({ configured: false, message: "Your MCP token has been revoked." });
  }
  const token = await createMcpAccessToken(user.id);
  logEvent("info", "token.generated", { userId: user.id, expiresInSeconds: 604800 });
  return json({ configured: true, token, expiresIn: 604800, message: "Your personal MCP JWT is ready. It expires in 7 days; copy the URL now." });
}
