# LocalBridge MCP Gateway

A multi-user Next.js MCP gateway deployed on Vercel. Every account owns its upstream MCP endpoint, personal MCP JWT, discovered tool count, and transport sessions.

## Production deployment

- **Live production URL:** https://localbridgevercel.vercel.app
- **Latest deployment URL:** https://localbridgevercel-am0f8mgxp-sachin-tiwaris-projects-48ac4128.vercel.app
- **Vercel project:** `localbridge_vercel`
- **Latest deployment status:** Ready (Production)
- **Deployment ID:** `dpl_FRSdvQ8AvuStnY7sdYUxeeoT4mnV`

Use the stable production URL for normal access and MCP client configuration. The deployment-specific URL identifies this exact release; Vercel also assigns the stable project alias to the latest production deployment.

### Vercel environment setup

In **Vercel Dashboard → localbridge_vercel → Settings → Environment Variables**, add:

- `MONGODB_URI` — MongoDB Atlas connection string.
- `JWT_SECRET` — random signing secret of at least 32 characters.

Set both for the **Production** environment (and Preview/Development too if those environments will be used), then redeploy after changing environment variables. Do not put secrets in README, source control, or screenshots.


## Environment variables

Only two variables are required:

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | Yes | MongoDB Atlas connection string |
| `JWT_SECRET` | Yes | Random signing secret, minimum 32 characters |

No `ADMIN_KEY`, `MONGODB_DB`, Redis, or shared administrator password is required. The database name is taken from the Atlas URI.

Generate a JWT secret locally:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Never commit `.env` or share its values.

## MongoDB Atlas

1. Create an Atlas cluster and a database user with read/write access.
2. Put the Node.js connection string in `MONGODB_URI`.
3. Configure Atlas Network Access for your deployment.
4. Add `JWT_SECRET` as a separate random value of at least 32 characters.
5. The app creates the `users` collection with a unique email index and `kv_store` with a TTL index.

## User accounts and security

- Users register with an email address and password (10–128 characters).
- Passwords are salted and PBKDF2-SHA-256 hashed; plaintext passwords are never stored.
- Login issues an HttpOnly, Secure, SameSite cookie containing a signed HS256 JWT.
- Dashboard JWTs expire after 7 days.
- Each user configures their own upstream MCP endpoint and receives a separate MCP JWT, also expiring after 7 days.
- Regenerating or revoking an MCP JWT invalidates the previous token for that user.
- MCP configuration, discovered tools, token version, and transport sessions are namespaced by user ID.
- The MCP relay verifies the token subject before loading that user's endpoint.

## How LocalBridge works

LocalBridge acts as a secured gateway between an MCP client (for example, ChatGPT or another MCP-compatible client) and the remote MCP server you configure.

1. **Account isolation:** Register or sign in. The app creates a private workspace for your account; user data is stored under that user's ID.
2. **Configure upstream:** Paste the remote server's public HTTPS Streamable HTTP MCP endpoint and its optional access token, then select **Save & discover tools**.
3. **Connection and discovery:** The backend validates the endpoint, performs the MCP `initialize` handshake, sends `notifications/initialized`, and calls `tools/list`. The dashboard displays only the total number of available tools; individual tool names and descriptions are not shown in the UI or status response.
4. **Create your client credential:** Generate a personal MCP JWT. It is scoped to your account and expires after 7 days.
5. **Connect your MCP client:** Copy the personal MCP URL below into the client's remote MCP server configuration.
6. **Relay requests:** When the client calls the gateway's `/mcp` endpoint, LocalBridge validates the JWT, loads that user's saved upstream endpoint, and forwards the MCP request. Session data is isolated per user.
7. **Manage access:** Regenerate or revoke the personal token from the dashboard. Regeneration/revocation invalidates the previous token.

### MCP connection

1. Open https://localbridgevercel.vercel.app and register or sign in.
2. Configure your public HTTPS Streamable HTTP MCP endpoint and connect.
3. Generate your personal MCP JWT and copy the URL:

```text
https://localbridgevercel.vercel.app/mcp?access_token=<PERSONAL_JWT>
```

Replace `<PERSONAL_JWT>` with the token generated in your dashboard. Treat this URL like a password: anyone who has it can access your gateway within the token's validity. Do not commit it, paste it into public issues, or share it in screenshots.

The personal MCP JWT expires in 7 days. Generate a new one after expiry and update the MCP client URL. You can revoke or regenerate it from the dashboard at any time.

## Local development

Create `.env` from `.env.example`, set both variables, then run:

```bash
npm install
npm run dev
```

## Frontend request caching

- The dashboard uses TanStack React Query for status-query caching and in-flight GET deduplication.
- Status data remains fresh for 30 seconds and is garbage-collected after 5 minutes.
- Window-focus refetching is disabled; explicit refresh, login, and logout still force a status refresh.
- Identical in-flight requests from the dashboard are shared so rapid repeated clicks do not submit the same POST twice.
- Mutations are not assumed to be deduplicated by TanStack Query itself; the request helper guards identical in-flight actions.

## MongoDB connectivity

- The MongoDB client is cached per server runtime and uses bounded connection, server-selection, socket, and pool-wait timeouts.
- Status reads fetch the three per-user status records in one database round-trip.
- MongoDB heartbeat failures and pool-cleared events are written to structured development logs.
- If logs report monitor connections closing, verify the Atlas Network Access allowlist and the machine/deployment outbound network path. The application cannot override an Atlas network block.

## Validation

```bash
npx tsc --noEmit
npm run build
npm audit
```

A successful build does not prove a particular upstream MCP server is compatible; test using a real MCP client and the intended upstream endpoint.
