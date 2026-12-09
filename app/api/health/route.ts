// Lightweight deployment health check. Deliberately does not depend on MongoDB
// or authentication so it can distinguish an application response from a DB outage.
export async function GET() {
  return Response.json(
    { ok: true, service: "localbridge", timestamp: new Date().toISOString() },
    { headers: { "cache-control": "no-store, max-age=0" } },
  );
}