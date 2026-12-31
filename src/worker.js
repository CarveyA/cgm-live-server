const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-CGM-Signature-SHA256",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

async function runSimulationTick(env) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const wibDate = new Date(nowMs + 7 * 3600 * 1000).toISOString().slice(0, 10);

  const rawState = await env.CGM_KV.get("cutoff:state:latest");
  const rawRollover = await env.CGM_KV.get("capital:float:rollover");

  const prev = rawState
    ? JSON.parse(rawState)
    : {
        ts: nowIso,
        mode: "LIVE",
        ccy: "IDR",
        gate02Ks: false,
        ticks: 1258,
        reconDelta: -60,
        gmvExecuted: 836752577,
        netPnlDaily: 27907150,
        activeUnits: ["UNIT_01", "UNIT_02", "UNIT_03"],
      };

  const prevRollover = rawRollover
    ? JSON.parse(rawRollover)
    : {
        ts: nowIso,
        reserveLocked: 27907150,
        reinvestAllocated: 0,
        marginFloorPct: 12,
        bundlingPaused: false,
      };

  // Hitung 1 tick simulasi deterministik ringan
  const nextTicks = (prev.ticks || 0) + 1;
  const gmvStep = 150000 + (nextTicks % 7) * 25000;
  const pnlStep = Math.round(gmvStep * 0.0334); // ~3.34% net margin

  const nextState = {
    ...prev,
    ts: nowIso,
    ticks: nextTicks,
    gmvExecuted: (prev.gmvExecuted || 0) + gmvStep,
    netPnlDaily: (prev.netPnlDaily || 0) + pnlStep,
    lastWibDate: wibDate,
  };

  const nextRollover = {
    ...prevRollover,
    ts: nowIso,
    reserveLocked: (prevRollover.reserveLocked || 0) + pnlStep,
  };

  await env.CGM_KV.put("cutoff:state:latest", JSON.stringify(nextState));
  await env.CGM_KV.put("capital:float:rollover", JSON.stringify(nextRollover));
  await env.CGM_KV.put("ops:last_cron_utc", nowIso);
  await env.CGM_KV.put("ops:last_cron_wib_date", wibDate);

  return { nextState, nextRollover, nowIso };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // 1. Endpoint baca untuk console-cgm.html di tablet
    if (request.method === "GET" && url.pathname === "/api/v1/market/quotes") {
      const latest = await env.CGM_KV.get("cutoff:state:latest");
      const rollover = await env.CGM_KV.get("capital:float:rollover");
      const lastCron = await env.CGM_KV.get("ops:last_cron_utc");

      return jsonResponse({
        ok: true,
        source: "CLOUDFLARE_WORKER_KV",
        lastCron,
        state: latest ? JSON.parse(latest) : null,
        rollover: rollover ? JSON.parse(rollover) : null,
      });
    }

    // 2. Endpoint status KV
    if (url.pathname === "/api/v1/ops/kv/status") {
      const latest = await env.CGM_KV.get("cutoff:state:latest");
      const rollover = await env.CGM_KV.get("capital:float:rollover");
      const lastCron = await env.CGM_KV.get("ops:last_cron_utc");
      return jsonResponse({ ok: true, latest, rollover, lastCron });
    }

    // 3. Endpoint sinkronisasi manual / eksternal dengan HMAC-SHA256
    if (request.method === "PUT" && url.pathname === "/api/v1/ops/kv/cutoff-sync") {
      const rawBody = await request.text();
      const sig = request.headers.get("X-CGM-Signature-SHA256") || "";
      const valid = await verifyHmacSha256(env.CGM_HMAC_SECRET, rawBody, sig);
      if (!valid) {
        return jsonResponse({ ok: false, error: "INVALID_SIGNATURE" }, 401);
      }

      const payload = JSON.parse(rawBody || "{}");
      const entries = payload.kvEntries || {};
      for (const [key, val] of Object.entries(entries)) {
        await env.CGM_KV.put(key, JSON.stringify(val));
      }
      await env.CGM_KV.put("ops:last_sync_utc", new Date().toISOString());

      return jsonResponse({ ok: true, syncedKeys: Object.keys(entries) });
    }

    return new Response("CGM V59 Worker OK", {
      status: 200,
      headers: CORS_HEADERS,
    });
  },

  // Berjalan otomatis di latar belakang sesuai jadwal Cron Trigger Cloudflare
  async scheduled(event, env) {
    await runSimulationTick(env);
  },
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
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return timingSafeEqualHex(computed, providedHex.trim().toLowerCase());
}

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
