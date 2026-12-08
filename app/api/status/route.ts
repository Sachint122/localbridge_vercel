import { currentUser, json, kv, logEvent } from "../_lib";

type StoredConfig = { endpoint: string; updatedAt: string };
type StoredSnapshot = { connected: boolean; tools: unknown[]; checkedAt?: string };

export async function GET(request: Request) {
  const startedAt = Date.now();
  try {
    const user = await currentUser(request);
    if (!user) {
      logEvent("info", "status.unauthenticated", { durationMs: Date.now() - startedAt });
      return json({ authenticated: false, configured: false, connected: false, mcpTokenConfigured: false, toolCount: 0 });
    }

    // Fetch all per-user status records in one MongoDB round-trip instead of three.
    const prefix = `user:${user.id}:`;
    const records = await kv().getMany([
      `${prefix}remote-mcp-config`,
      `${prefix}connection-snapshot`,
      `${prefix}mcp-token-active`,
    ]);

    let config: StoredConfig | null = null;
    let snapshot: StoredSnapshot = { connected: false, tools: [] };
    try {
      const raw = records.get(`${prefix}remote-mcp-config`);
      if (raw) config = JSON.parse(raw) as StoredConfig;
    } catch { /* Ignore malformed stored config; report as unconfigured. */ }
    try {
      const raw = records.get(`${prefix}connection-snapshot`);
      if (raw) snapshot = JSON.parse(raw) as StoredSnapshot;
      if (!Array.isArray(snapshot.tools)) snapshot.tools = [];
    } catch { /* Ignore malformed snapshot and report disconnected. */ }

    let endpointHost: string | undefined;
    try { endpointHost = config ? new URL(config.endpoint).host : undefined; } catch { /* Ignore malformed stored URL. */ }
    const durationMs = Date.now() - startedAt;
    logEvent("info", "status.loaded", { userId: user.id, durationMs });
    return json({
      authenticated: true,
      email: user.email,
      configured: Boolean(config),
      connected: Boolean(config && snapshot.connected),
      mcpTokenConfigured: records.get(`${prefix}mcp-token-active`) === "true",
      endpointHost,
      toolCount: config && snapshot.connected ? snapshot.tools.length : 0,
      checkedAt: snapshot.checkedAt,
    });
  } catch (error) {
    logEvent("error", "status.failed", { durationMs: Date.now() - startedAt, error: error instanceof Error ? error.message : "Unknown error" });
    return json({ error: "Unable to load account status." }, 500);
  }
}
