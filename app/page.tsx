"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";

type Status = { authenticated?: boolean; email?: string; configured: boolean; connected?: boolean; mcpTokenConfigured?: boolean; endpoint?: string; endpointHost?: string; toolCount?: number; error?: string };
type CheckState = "checking" | "operational" | "issue" | "unavailable" | "offline";
type SystemCheck = { network: CheckState; app: CheckState; vercel: CheckState; detail?: string; checkedAt?: string };

export default function Home() {
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [mcpToken, setMcpToken] = useState("");
  const [tokenBusy, setTokenBusy] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [task, setTask] = useState("");
  const [messageKind, setMessageKind] = useState<"info" | "success" | "error" | "warning">("info");
  const [status, setStatus] = useState<Status>({ configured: false });
  const [systemCheck, setSystemCheck] = useState<SystemCheck>({ network: "checking", app: "checking", vercel: "checking" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Welcome to LocalBridge.");
  function notify(text: string, kind: "info" | "success" | "error" | "warning" = "info") { setMessage(text); setMessageKind(kind); }
  const inFlightRequests = useRef(new Map<string, Promise<unknown>>());

  async function checkSystemHealth() {
    const online = typeof navigator === "undefined" ? true : navigator.onLine;
    if (!online) {
      setSystemCheck({ network: "offline", app: "unavailable", vercel: "unavailable", detail: "This device reports no internet connection.", checkedAt: new Date().toISOString() });
      return;
    }
    setSystemCheck(current => ({ ...current, network: "operational", app: "checking", vercel: "checking", detail: undefined }));
    const timedFetch = async (url: string) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 8000);
      try { return await fetch(url, { cache: "no-store", signal: controller.signal, headers: { accept: "application/json" } }); }
      finally { window.clearTimeout(timer); }
    };
    const [appResult, vercelResult] = await Promise.allSettled([
      timedFetch("/api/health"),
      timedFetch("https://www.vercel-status.com/api/v2/status.json"),
    ]);
    let app: CheckState = "unavailable";
    let vercel: CheckState = "unavailable";
    let detail = "";
    if (appResult.status === "fulfilled" && appResult.value.ok) {
      try { const data = await appResult.value.json(); app = data?.ok === true ? "operational" : "issue"; }
      catch { app = "issue"; }
    } else if (appResult.status === "fulfilled") {
      app = "issue"; detail = `Website health API returned HTTP ${appResult.value.status}.`;
    } else {
      detail = "The website health API did not respond. Check your connection or deployment.";
    }
    if (vercelResult.status === "fulfilled" && vercelResult.value.ok) {
      try {
        const payload = await vercelResult.value.json();
        const indicator = payload?.status?.indicator;
        vercel = indicator === "none" ? "operational" : indicator ? "issue" : "unavailable";
        if (vercel === "issue") detail = [detail, `Vercel reports: ${payload?.status?.description || indicator}.`].filter(Boolean).join(" ");
      } catch { vercel = "unavailable"; }
    }
    setSystemCheck({ network: "operational", app, vercel, detail: detail || undefined, checkedAt: new Date().toISOString() });
  }

  useEffect(() => {
    void checkSystemHealth();
    const interval = window.setInterval(() => void checkSystemHealth(), 60_000);
    const onOnline = () => void checkSystemHealth();
    const onOffline = () => setSystemCheck({ network: "offline", app: "unavailable", vercel: "unavailable", detail: "This device reports no internet connection.", checkedAt: new Date().toISOString() });
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => { window.clearInterval(interval); window.removeEventListener("online", onOnline); window.removeEventListener("offline", onOffline); };
  }, []);

  // Dismiss transient feedback automatically after 10 seconds.
  useEffect(() => {
    if (!message) return;
    const timeoutId = window.setTimeout(() => setMessage(""), 10_000);
    return () => window.clearTimeout(timeoutId);
  }, [message, messageKind]);

  async function request<T = Status>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const method = body === undefined ? "GET" : "POST";
    const key = `${method}:${path}:${body === undefined ? "" : JSON.stringify(body)}`;
    const existing = inFlightRequests.current.get(key);
    if (existing) return existing as Promise<T>;

    const pending = (async () => {
      const response = await fetch(path, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      const data = await response.json() as T & { error?: string };
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
      return data;
    })();
    inFlightRequests.current.set(key, pending);
    try { return await pending as T; }
    finally { if (inFlightRequests.current.get(key) === pending) inFlightRequests.current.delete(key); }
  }

  const statusQuery = useQuery<Status>({
    queryKey: ["workspace", "status"],
    queryFn: ({ signal }) => request<Status>("/api/status", undefined, signal),
  });
  const loading = authBusy || busy || tokenBusy || statusQuery.isFetching;

  useEffect(() => {
    if (statusQuery.data) setStatus(statusQuery.data);
  }, [statusQuery.data]);

  useEffect(() => {
    if (statusQuery.error) notify(statusQuery.error instanceof Error ? statusQuery.error.message : "Unable to load account status.", "error");
  }, [statusQuery.error]);

  async function refresh(force = false) {
    setTask("Refreshing your workspace status…");
    if (force) inFlightRequests.current.delete("GET:/api/status:");
    try {
      const result = await statusQuery.refetch({ cancelRefetch: force });
      if (result.error) throw result.error;
      const data = result.data;
      if (!data) throw new Error("Status response was empty. Please try again.");
      setStatus(data);
      notify(data.connected ? `Connected successfully. ${data.toolCount ?? 0} tools are available.` : data.configured ? "Endpoint saved. Connect to check available tools." : "Your workspace is ready. Add a remote MCP endpoint to get started.", "success");
    } catch (error) { notify(error instanceof Error ? error.message : "Unable to load status. Please try again.", "error"); }
    finally { setTask(""); }
  }

  async function authenticate(action: "register" | "login") {
    setAuthBusy(true); setTask(action === "login" ? "Signing in securely…" : "Creating your account…");
    notify(action === "login" ? "Checking your login details…" : "Setting up your personal workspace…");
    try {
      await request<{ ok: true; authenticated: true; user: { id: string; email: string } }>("/api/auth", { action, email, password });
      setStatus(current => ({ ...current, authenticated: true }));
      setPassword("");
      notify(action === "login" ? "Signed in successfully." : "Your account was created successfully.", "success");
      await refresh(true);
    } catch (error) { notify(error instanceof Error ? error.message : "Authentication failed. Please try again.", "error"); }
    finally { setAuthBusy(false); setTask(""); }
  }

  async function logout() {
    setBusy(true); setTask("Signing out securely…");
    try {
      await request("/api/auth", { action: "logout" });
      setStatus({ configured: false, authenticated: false }); setMcpToken(""); setUrl(""); setToken("");
      inFlightRequests.current.delete("GET:/api/status:");
      await refresh(true);
      notify("You have been signed out safely.", "success");
    } catch (error) { notify(error instanceof Error ? error.message : "Could not sign out. Please try again.", "error"); }
    finally { setBusy(false); setTask(""); }
  }

  async function saveAndConnect() {
    setBusy(true); setTask("Saving endpoint and connecting to remote MCP…"); notify("Validating endpoint. The remote MCP server may take a few seconds to respond.");
    try {
      const saved = await request("/api/config", { endpoint: url.trim(), accessToken: token.trim() || undefined });
      setStatus(current => ({ ...current, ...saved, authenticated: true }));
      notify("Endpoint saved. Initializing remote MCP and discovering tools…");
      const connected = await request("/api/connect", {});
      setStatus(current => ({ ...current, ...connected, authenticated: true }));
      setToken("");
      notify(`Connected successfully. ${connected.toolCount ?? 0} tools available.`, "success");
    } catch (error) { notify(error instanceof Error ? error.message : "Connection failed. Check the endpoint and try again.", "error"); }
    finally { setBusy(false); setTask(""); }
  }

  async function disconnect() {
    setBusy(true); setTask("Removing remote MCP connection…");
    try { const data = await request("/api/config", { disconnect: true }); setStatus(current => ({ ...current, ...data, authenticated: true })); notify("Remote endpoint removed. Your personal access token remains unchanged.", "success"); }
    catch (error) { notify(error instanceof Error ? error.message : "Could not remove the connection.", "error"); }
    finally { setBusy(false); setTask(""); }
  }

  async function manageMcpToken(action: "generate" | "regenerate" | "revoke") {
    if (action === "regenerate" && !window.confirm("Regenerate the MCP token? The current token will stop working immediately.")) return;
    if (action === "revoke" && !window.confirm("Revoke the MCP token? MCP clients using it will lose access.")) return;
    setTokenBusy(true); setTask(action === "generate" ? "Generating your personal MCP token…" : action === "regenerate" ? "Replacing your MCP token…" : "Revoking your MCP token…");
    try {
      const data = await request<{ configured: boolean; token?: string; message?: string }>("/api/token", { action });
      setStatus(current => ({ ...current, mcpTokenConfigured: data.configured, authenticated: true }));
      setMcpToken(data.token || "");
      notify(action === "generate" ? "Personal MCP token generated. Copy and store it now; it is shown only once." : action === "regenerate" ? "New MCP token generated. The previous token is now invalid." : "MCP token revoked. Existing MCP URLs can no longer access your gateway.", "success");
    } catch (error) { notify(error instanceof Error ? error.message : "Unable to update your MCP token.", "error"); }
    finally { setTokenBusy(false); setTask(""); }
  }

  async function copyMcpToken() {
    if (!mcpToken) return;
    try { await navigator.clipboard.writeText(mcpToken); notify("Personal MCP access token copied to clipboard.", "success"); }
    catch { notify("Could not copy the MCP token. Allow clipboard access or copy it manually.", "error"); }
  }

  async function copyMcpUrl() {
    if (!mcpToken) return;
    const url = `${window.location.origin}/mcp?access_token=${encodeURIComponent(mcpToken)}`;
    try { await navigator.clipboard.writeText(url); notify("Personal MCP connection URL copied to clipboard.", "success"); }
    catch { notify("Could not copy the MCP connection URL. Allow clipboard access or copy it manually.", "error"); }
  }

  if (!status.authenticated) return <>{message && <div className={`toast toast-${messageKind}`} role="status" aria-live="polite"><span className="toast-icon">{messageKind === "success" ? "✓" : messageKind === "error" ? "!" : "i"}</span><span>{message}</span></div>}{loading && <div className="global-loading" role="status"><div className="loading-card"><span className="global-spinner"/><strong>{task || "Please wait…"}</strong><small>LocalBridge is processing your request</small></div></div>}<main className="auth-shell"><section className="auth-card"><div className="brand-mark">L</div><span className="eyebrow">LOCALBRIDGE / PERSONAL WORKSPACE</span><h1>{authMode === "login" ? "Welcome back" : "Create your account"}</h1><p>{authMode === "login" ? "Sign in to manage your personal MCP gateway." : "Register to get your own isolated MCP connection and JWT."}</p><form onSubmit={e => { e.preventDefault(); void authenticate(authMode === "login" ? "login" : "register"); }}><label>Email address</label><input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" required /><label>Password</label><input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="At least 10 characters" autoComplete={authMode === "login" ? "current-password" : "new-password"} minLength={authMode === "register" ? 10 : undefined} required /><button className="primary" type="submit" disabled={loading || !email.trim() || password.length < (authMode === "register" ? 10 : 1)}>{authBusy ? "Please wait…" : authMode === "login" ? "Sign in →" : "Create account →"}</button></form><p className="hint">{authMode === "login" ? "New to LocalBridge? " : "Already registered? "}<button type="button" className="text-button" onClick={() => setAuthMode(authMode === "login" ? "register" : "login")}>{authMode === "login" ? "Create an account" : "Sign in"}</button></p></section></main></>;

  return <>{message && <div className={`toast toast-${messageKind}`} role="status" aria-live="polite"><span className="toast-icon">{messageKind === "success" ? "✓" : messageKind === "error" ? "!" : messageKind === "warning" ? "⚠" : "i"}</span><span>{message}</span></div>}{loading && <div className="global-loading" role="status" aria-live="polite"><div className="loading-card"><span className="global-spinner"/><strong>{task || "Please wait…"}</strong><small>LocalBridge is processing your request</small></div></div>}<main className="shell">
    <section className="content">
      <header className="topbar"><div><span className="eyebrow">CONTROL PANEL / OVERVIEW</span><h1>MCP Gateway</h1><small>{status.email || ""}</small></div><div className="runtime"><span className="pulse"/> VERCEL SERVERLESS</div></header>
      <div className="intro"><div><h2>One gateway. Multiple MCP connections.</h2><p>Configure a remote MCP endpoint and manage its discovered tools from one dashboard.</p></div><div className="status-pill"><i className={status.connected ? "online" : "offline"}/>{status.connected ? "Connected" : status.configured ? "Configured" : "Not configured"}</div></div>
      <section className="panel system-health" aria-label="System health checks">
        <div className="panel-head"><div><span className="eyebrow">BEFORE YOU CONNECT</span><h3>System availability</h3></div><button className="secondary health-refresh" onClick={() => void checkSystemHealth()}>Recheck status</button></div>
        <div className="health-grid">
          {([ ["Your internet", systemCheck.network], ["LocalBridge website / API", systemCheck.app], ["Vercel platform", systemCheck.vercel] ] as [string, CheckState][]).map(([label, value]) => <div className="health-item" key={label}><span className={`health-dot ${value}`}/><div><strong>{label}</strong><small>{value === "checking" ? "Checking…" : value === "operational" ? "Operational" : value === "offline" ? "Device reports offline" : value === "issue" ? "Degraded / error detected" : "Could not verify"}</small></div></div>)}
        </div>
        {systemCheck.detail && <p className="health-detail" role="status">{systemCheck.detail}</p>}
        <p className="health-footnote">Checks run automatically every 60 seconds. Vercel status is read from its public status page; “Could not verify” means the status check itself was unreachable, not confirmed downtime.{systemCheck.checkedAt ? ` Last checked: ${new Date(systemCheck.checkedAt).toLocaleTimeString()}.` : ""}</p>
      </section>
      <div className="grid">
        <section className="panel connection-panel"><div className="panel-head"><div><span className="eyebrow">CONNECTION SETTINGS</span><h3>Remote MCP endpoint</h3></div><span className="step">01</span></div>
          <label>Streamable HTTP endpoint URL</label><input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://your-server.example.com/mcp" type="url" />
          <p className="hint">Paste the complete MCP endpoint URL. Include query parameters if your provider requires them.</p>
          <label>Access token <span className="optional">OPTIONAL</span></label><input value={token} onChange={e => setToken(e.target.value)} placeholder="Paste token only if separate from URL" type="password" autoComplete="off" />
          <div className="actions"><button className="primary" onClick={saveAndConnect} disabled={loading || !url.trim()}>{busy ? "Working…" : "Save & discover tools  →"}</button><button className="secondary" onClick={() => void refresh()} disabled={loading}>Refresh status</button></div>
          <div className="notice"><span>ⓘ</span><p>Your account is isolated from other users. Dashboard JWT expires after 7 days.</p></div>
        </section>
        <section className="panel summary-panel"><div className="panel-head"><div><span className="eyebrow">LIVE OVERVIEW</span><h3>Connection health</h3></div><span className="step">02</span></div>
          <div className="metric"><span>AVAILABLE TOOLS</span><strong>{status.toolCount ?? "—"}</strong><small>Total tools exposed by the remote MCP server</small></div>
          <div className="metric"><span>GATEWAY STATUS</span><strong className="metric-status">{status.connected ? "Online" : "Idle"}</strong><small>{status.connected ? "Remote MCP responded" : "Waiting for connection"}</small></div>
          <div className="endpoint"><span>ACTIVE ENDPOINT</span><code>{status.endpointHost || "No endpoint configured"}</code></div>
          <button className="danger" onClick={disconnect} disabled={busy || !status.configured}>Remove connection</button>
        </section>
      </div>
      <section className="panel token-panel">
        <div className="panel-head"><div><span className="eyebrow">SECURITY / MCP CLIENT ACCESS</span><h3>MCP access token</h3></div><span className="count">{status.mcpTokenConfigured ? "TOKEN ACTIVE" : "NO TOKEN"}</span></div>
        <p className="token-description">This is your personal MCP JWT. It is signed with the server JWT secret, expires after 7 days, and is isolated to your account.</p>
        {mcpToken ? <div className="token-result"><label>New MCP token · copy it now</label><input value={mcpToken} readOnly spellCheck={false} aria-label="Generated MCP access token"/><div className="actions"><button className="primary" onClick={copyMcpToken}>Copy token</button><button className="secondary" onClick={copyMcpUrl}>Copy MCP URL</button></div><p className="hint">After leaving or refreshing this page, the token cannot be displayed again. Generate a replacement if you lose it.</p></div> : <div className="token-state"><span className={status.mcpTokenConfigured ? "token-dot active" : "token-dot"}/><span>{status.mcpTokenConfigured ? "A personal MCP JWT has been issued for this account." : "No personal MCP JWT has been generated."}</span></div>}
        <div className="actions token-actions">
          {!status.mcpTokenConfigured ? <button className="primary" onClick={() => manageMcpToken("generate")} disabled={tokenBusy}>{tokenBusy ? "Working…" : "Generate token"}</button> : <><button className="secondary" onClick={() => manageMcpToken("regenerate")} disabled={tokenBusy}>{tokenBusy ? "Working…" : "Regenerate token"}</button><button className="danger" onClick={() => manageMcpToken("revoke")} disabled={tokenBusy}>Revoke token</button></>}
        </div>
        <p className="token-warning">Treat the MCP URL like a password: anyone who obtains it can use your gateway. Avoid sharing it in screenshots, public repositories, or logs.</p>
      </section>
      <footer className="site-footer"><span>© 2026 LocalBridge <span className="footer-separator">·</span> Author <strong>Devil</strong></span><button className="text-button" onClick={logout}>Sign out</button></footer>
    </section>
  </main></>;
}