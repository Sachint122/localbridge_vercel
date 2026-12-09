import { Db, MongoClient } from "mongodb";
import { randomUUID } from "node:crypto";
import { lookup, resolve4, resolve6 } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { mkdir, appendFile } from "node:fs/promises";
import { join } from "node:path";

export type GatewayConfig = { endpoint: string; updatedAt: string };
type Kv = { get(key: string): Promise<string | null>; getMany(keys: string[]): Promise<Map<string, string>>; put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>; delete(key: string): Promise<void> };
type StoredValue = { _id: string; value: string; expiresAt?: Date };
type MongoStore = { client: MongoClient; db: Db };
type UserRecord = { _id: string; email: string; passwordSalt: string; passwordHash: string; createdAt: string };
type JwtPayload = { sub: string; typ: "session" | "mcp"; iat: number; exp: number; ver?: number };
const globalMongo = globalThis as typeof globalThis & { __localBridgeMongo?: Promise<MongoStore>; __localBridgeTtlIndex?: Promise<string>; __localBridgeUserIndex?: Promise<string> };
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const COOKIE_NAME = "localbridge_session";

// Structured server logs. Secrets and credential-like values are redacted before writing.
function redactLogValue(value: unknown): unknown {
  if (typeof value === "string") return value
    .replace(/(mongodb(?:\+srv)?:\/\/)[^\s]+/gi, "$1[REDACTED]")
    .replace(/(access_token|token|password|secret|authorization)=([^&\s]+)/gi, "$1=[REDACTED]")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [REDACTED]");
  if (Array.isArray(value)) return value.map(redactLogValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, /password|token|secret|cookie|authorization|uri/i.test(key) ? "[REDACTED]" : redactLogValue(item)]));
  return value;
}

export function logEvent(level: "info" | "warn" | "error", event: string, details: Record<string, unknown> = {}) {
  const entry = { timestamp: new Date().toISOString(), level, event, ...redactLogValue(details) as Record<string, unknown> };
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
  if (process.env.NODE_ENV === "development") {
    const write = async () => {
      const directory = join(process.cwd(), "logs");
      await mkdir(directory, { recursive: true });
      await appendFile(join(directory, "app.log"), line + "\n", "utf8");
      if (level === "error") await appendFile(join(directory, "error.log"), line + "\n", "utf8");
    };
    void write().catch(error => console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: "error", event: "logger.file_write_failed", message: error instanceof Error ? error.message : "Unknown log write error" })));
  }
}

async function mongoStore(): Promise<MongoStore> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MongoDB is not configured. Set MONGODB_URI.");
  if (!globalMongo.__localBridgeMongo) {
    const client = new MongoClient(uri, { maxPoolSize: 5, minPoolSize: 0, serverSelectionTimeoutMS: 10000, appName: "LocalBridge-MCP-Gateway" });
    client.on("serverHeartbeatFailed", event => logEvent("warn", "mongodb.heartbeat.failed", { durationMS: event.duration, failure: event.failure?.message || "Unknown heartbeat failure" }));
    client.on("connectionPoolCleared", event => logEvent("warn", "mongodb.pool.cleared", { address: event.address }));
    client.on("topologyClosed", () => logEvent("error", "mongodb.topology.closed"));
    globalMongo.__localBridgeMongo = client.connect().then(connected => ({ client: connected, db: connected.db() })).catch(error => { globalMongo.__localBridgeMongo = undefined; globalMongo.__localBridgeTtlIndex = undefined; globalMongo.__localBridgeUserIndex = undefined; logEvent("error", "mongodb.connect.failed", { error: error instanceof Error ? error.message : "Unknown MongoDB connection error" }); throw error; });
  }
  const store = await globalMongo.__localBridgeMongo;
  if (!globalMongo.__localBridgeTtlIndex) {
    globalMongo.__localBridgeTtlIndex = store.db.collection<StoredValue>("kv_store").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(error => { globalMongo.__localBridgeTtlIndex = undefined; throw error; });
  }
  await globalMongo.__localBridgeTtlIndex;
  if (!globalMongo.__localBridgeUserIndex) {
    globalMongo.__localBridgeUserIndex = store.db.collection<UserRecord>("users").createIndex({ email: 1 }, { unique: true }).catch(error => { globalMongo.__localBridgeUserIndex = undefined; throw error; });
  }
  await globalMongo.__localBridgeUserIndex;
  return store;
}

export function kv(): Kv {
  return {
    get: async key => {
      const { db } = await mongoStore();
      const doc = await db.collection<StoredValue>("kv_store").findOne({ _id: key, $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] });
      return doc?.value ?? null;
    },
    getMany: async keys => {
      if (!keys.length) return new Map();
      const { db } = await mongoStore();
      const docs = await db.collection<StoredValue>("kv_store").find({ _id: { $in: keys }, $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] }, { projection: { value: 1 } }).toArray();
      return new Map(docs.map(doc => [doc._id, doc.value]));
    },
    put: async (key, value, options) => {
      const { db } = await mongoStore();
      const update: { value: string; expiresAt?: Date } = { value };
      if (options?.expirationTtl && options.expirationTtl > 0) update.expiresAt = new Date(Date.now() + options.expirationTtl * 1000);
      await db.collection<StoredValue>("kv_store").updateOne({ _id: key }, { $set: update, ...(update.expiresAt ? {} : { $unset: { expiresAt: "" } }) }, { upsert: true });
    },
    delete: async key => { const { db } = await mongoStore(); await db.collection<StoredValue>("kv_store").deleteOne({ _id: key }); },
  };
}

function jwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error("JWT_SECRET is missing or too short. Use at least 32 random characters.");
  return secret;
}
function base64url(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function fromBase64url(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
async function sign(data: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(jwtSecret()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))));
}
async function createJwt(payload: JwtPayload) {
  const head = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(payload));
  const input = head + "." + body;
  return input + "." + await sign(input);
}
export async function verifyJwt(token: string, type: JwtPayload["typ"]): Promise<JwtPayload | null> {
  try {
    if (!token || token.length > 4096) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0]))) as { alg?: string; typ?: string };
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;
    const input = parts[0] + "." + parts[1];
    const expected = fromBase64url(await sign(input));
    const actual = fromBase64url(parts[2]);
    if (expected.length !== actual.length || !crypto.subtle) return null;
    let mismatch = 0; for (let i = 0; i < expected.length; i++) mismatch |= expected[i] ^ actual[i];
    if (mismatch) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1]))) as JwtPayload;
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.sub !== "string" || !payload.sub || payload.typ !== type || !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) || payload.exp <= now || payload.iat > now + 60 || payload.exp <= payload.iat || payload.exp - payload.iat > WEEK_SECONDS) return null;
    return payload;
  } catch { return null; }
}
async function passwordHash(password: string, salt: string) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations: 210000, hash: "SHA-256" }, material, 256);
  return Array.from(new Uint8Array(bits), b => b.toString(16).padStart(2, "0")).join("");
}
function randomSecret() { return base64url(crypto.getRandomValues(new Uint8Array(32))); }

export async function registerUser(emailInput: string, password: string) {
  jwtSecret();
  const email = emailInput.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error("Enter a valid email address.");
  if (password.length < 10 || password.length > 128) throw new Error("Password must be between 10 and 128 characters.");
  const { db } = await mongoStore();
  const salt = randomSecret();
  const user: UserRecord = { _id: randomUUID(), email, passwordSalt: salt, passwordHash: await passwordHash(password, salt), createdAt: new Date().toISOString() };
  try { await db.collection<UserRecord>("users").insertOne(user); }
  catch (error: any) { if (error?.code === 11000) throw new Error("An account with this email already exists."); throw error; }
  return { id: user._id, email: user.email };
}
export async function authenticateUser(emailInput: string, password: string): Promise<{ id: string; email: string } | { error: "USER_NOT_FOUND" | "INVALID_PASSWORD" }> {
  jwtSecret();
  const { db } = await mongoStore();
  const email = emailInput.trim().toLowerCase();
  const user = await db.collection<UserRecord>("users").findOne({ email });
  if (!user) return { error: "USER_NOT_FOUND" };
  if (!await passwordHash(password, user.passwordSalt).then(hash => hash === user.passwordHash)) return { error: "INVALID_PASSWORD" };
  return { id: user._id, email: user.email };
}
export async function createSessionCookie(userId: string) {
  const now = Math.floor(Date.now() / 1000);
  const token = await createJwt({ sub: userId, typ: "session", iat: now, exp: now + WEEK_SECONDS });
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${WEEK_SECONDS}`;
}
export async function currentUser(request: Request) {
  const cookie = request.headers.get("cookie") || "";
  const token = cookie.split(";").map(part => part.trim()).find(part => part.startsWith(COOKIE_NAME + "="))?.slice(COOKIE_NAME.length + 1);
  const payload = token ? await verifyJwt(token, "session") : null;
  if (!payload) return null;
  const { db } = await mongoStore();
  const user = await db.collection<UserRecord>("users").findOne({ _id: payload.sub }, { projection: { email: 1 } });
  return user ? { id: user._id, email: user.email } : null;
}
export function clearSessionCookie() { return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`; }

const userKey = (userId: string, key: string) => `user:${userId}:${key}`;
export async function createMcpAccessToken(userId: string) {
  const store = kv();
  const rawVersion = await store.get(userKey(userId, "mcp-token-version"));
  const version = Number(rawVersion || "0") + 1;
  await store.put(userKey(userId, "mcp-token-version"), String(version));
  await store.put(userKey(userId, "mcp-token-active"), "true", { expirationTtl: WEEK_SECONDS });
  const now = Math.floor(Date.now() / 1000);
  return createJwt({ sub: userId, typ: "mcp", iat: now, exp: now + WEEK_SECONDS, ver: version });
}
export async function verifyMcpAccessToken(token: string) {
  const payload = await verifyJwt(token, "mcp");
  if (!payload || !Number.isInteger(payload.ver)) return null;
  const store = kv();
  const [version, active] = await Promise.all([store.get(userKey(payload.sub, "mcp-token-version")), store.get(userKey(payload.sub, "mcp-token-active"))]);
  return active === "true" && Number(version) === payload.ver ? payload.sub : null;
}
export async function revokeMcpAccessToken(userId: string) {
  const store = kv();
  const raw = await store.get(userKey(userId, "mcp-token-version"));
  await Promise.all([store.put(userKey(userId, "mcp-token-version"), String(Number(raw || "0") + 1)), store.delete(userKey(userId, "mcp-token-active"))]);
}
export async function readConfig(userId: string): Promise<GatewayConfig | null> {
  const raw = await kv().get(userKey(userId, "remote-mcp-config"));
  if (!raw) return null;
  try { return JSON.parse(raw) as GatewayConfig; } catch { return null; }
}
export async function writeConfig(userId: string, config: GatewayConfig | null) {
  if (config) await kv().put(userKey(userId, "remote-mcp-config"), JSON.stringify(config));
  else await kv().delete(userKey(userId, "remote-mcp-config"));
}
export async function saveConnectionSnapshot(userId: string, tools: unknown[]) {
  await kv().put(userKey(userId, "connection-snapshot"), JSON.stringify({ connected: true, tools, checkedAt: new Date().toISOString() }));
}
export async function clearConnectionSnapshot(userId: string) {
  await kv().delete(userKey(userId, "connection-snapshot"));
}
export async function readConnectionSnapshot(userId: string): Promise<{ connected: boolean; tools: unknown[]; checkedAt?: string }> {
  const raw = await kv().get(userKey(userId, "connection-snapshot"));
  if (!raw) return { connected: false, tools: [] };
  try { return JSON.parse(raw) as { connected: boolean; tools: unknown[]; checkedAt?: string }; } catch { return { connected: false, tools: [] }; }
}
export function json(data: unknown, status = 200) { return Response.json(data, { status, headers: { "cache-control": "no-store" } }); }
export function isSameOriginRequest(request: Request) {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}
const blockedAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96],
  ["100::", 64], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7],
  ["fe80::", 10], ["ff00::", 8],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv6");

function isPublicAddress(address: string, family: number) {
  if (family === 4) return !blockedAddresses.check(address, "ipv4");
  if (family === 6) {
    // Treat IPv4-mapped IPv6 answers as IPv4. Some DNS providers/runtime
    // combinations return mapped addresses for otherwise ordinary A records.
    const mapped = address.toLowerCase().match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPublicAddress(mapped[1], 4);
    return !blockedAddresses.check(address, "ipv6");
  }
  return false;
}

export function validateEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash &&
      !["localhost", "localhost.localdomain"].includes(url.hostname.toLowerCase()) &&
      (!url.port || url.port === "443");
  } catch { return false; }
}

// Resolve every DNS answer and reject private, loopback, link-local, reserved and
// non-public destinations to reduce SSRF risk. Call again immediately before fetch.
export async function validatePublicEndpoint(value: unknown): Promise<boolean> {
  if (!validateEndpoint(value)) return false;
  try {
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "");
    const literalFamily = isIP(hostname);
    let addresses: Array<{ address: string; family: number }>;
    if (literalFamily) {
      addresses = [{ address: hostname, family: literalFamily }];
    } else {
      try {
        addresses = await lookup(hostname, { all: true, verbatim: true });
      } catch {
        // Some serverless DNS environments fail getaddrinfo while direct
        // A/AAAA queries still work. Fall back without weakening the policy:
        // every answer from every available record family must be public.
        const noRecords = (error: unknown) => {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === "ENODATA" || code === "ENOTFOUND") return [] as string[];
          throw error;
        };
        const [ipv4, ipv6] = await Promise.all([
          resolve4(hostname).catch(noRecords),
          resolve6(hostname).catch(noRecords),
        ]);
        addresses = [
          ...ipv4.map(address => ({ address, family: 4 })),
          ...ipv6.map(address => ({ address, family: 6 })),
        ];
      }
    }
    // Reject mixed public/private DNS answers too: every returned address must
    // be globally routable, not merely one of them.
    return addresses.length > 0 && addresses.every(item => isPublicAddress(item.address, item.family));
  } catch { return false; }
}
