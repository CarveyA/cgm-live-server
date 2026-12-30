export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "PUT" && url.pathname === "/api/v1/ops/kv/cutoff-sync") {
      const rawBody = await request.text();
      const sig = request.headers.get("X-CGM-Signature-SHA256") || "";
      const valid = await verifyHmacSha256(env.CGM_HMAC_SECRET, rawBody, sig);
      if (!valid) {
        return new Response(JSON.stringify({ ok: false, error: "INVALID_SIGNATURE" }), {
          status: 401,
          headers: { "Content-Type": "application/json" }
        });
      }

      const payload = JSON.parse(rawBody || "{}");
      const entries = payload.kvEntries || {};
      for (const [key, val] of Object.entries(entries)) {
        await env.CGM_KV.put(key, JSON.stringify(val));
      }
      await env.CGM_KV.put("ops:last_sync_utc", new Date().toISOString());

      return new Response(JSON.stringify({ ok: true, syncedKeys: Object.keys(entries) }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/api/v1/ops/kv/status") {
      const latest = await env.CGM_KV.get("cutoff:state:latest");
      const rollover = await env.CGM_KV.get("capital:float:rollover");
      const lastCron = await env.CGM_KV.get("ops:last_cron_utc");
      return new Response(JSON.stringify({ ok: true, latest, rollover, lastCron }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    return new Response("CGM V59 Worker OK", { status: 200 });
  },

  async scheduled(event, env) {
    const nowMs = Date.now();
    const wibDate = new Date(nowMs + 7 * 3600 * 1000).toISOString().slice(0, 10);
    await env.CGM_KV.put("ops:last_cron_utc", new Date(nowMs).toISOString());
    await env.CGM_KV.put("ops:last_cron_wib_date", wibDate);
  }
};

async function verifyHmacSha256(secret, rawBody, providedHex) {
  if (!secret || !providedHex) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const computed = Array.from(new Uint8Array(sigBuf))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
  return timingSafeEqualHex(computed, providedHex.trim().toLowerCase());
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
