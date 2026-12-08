# LocalBridge MCP Gateway

A multi-user Next.js MCP gateway for Vercel. Every account owns its upstream MCP endpoint, personal MCP JWT, discovered tools, and transport sessions.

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

## MCP connection

1. Register or sign in.
2. Configure your public HTTPS Streamable HTTP MCP endpoint.
3. Select **Save & discover tools**.
4. Generate your personal MCP JWT and copy the URL:

```text
https://YOUR-VERCEL-DOMAIN/mcp?access_token=<PERSONAL_JWT>
```

The personal MCP JWT expires in 7 days. Generate a new one after expiry and update the MCP client URL.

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
