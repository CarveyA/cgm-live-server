// cgm-v59-ops-worker (src/worker.js)
// Cocok dengan wrangler.jsonc:
//   - name: "cgm-v59-ops-worker"
//   - main: "src/worker.js"
//   - kv_namespaces binding: env.CGM_KV (id: 778666604ed841eb98bc6dc825df6846)
//   - triggers.crons: ["*/1 * * * *", "0 17 * * *"]
//
// Rute HTTP:
//   GET  /api/v1/market/quotes    -> status live Worker + rollover + FX
//   POST /api/v1/ledger/bucket    -> upsert 1-minute bucket (maks 1440 / 24 jam)
//   GET  /api/v1/ledger/24h       -> ambil riwayat 24 jam terakhir dari CGM_KV
//   POST /api/v1/console/signoff  -> catat audit sign-off harian

const STATE_KEY = "cgm_v59_live_state";
const ROLLOVER_KEY = "cgm_v59_last_rollover";
const LEDGER_KEY = "cgm_v59_ledger_24h_buckets";
const AUDIT_KEY = "cgm_v59_audit_signoffs";
const MAX_BUCKETS_24H = 1440;

function corsHeaders(request) {
  return {
    "Access-Control-Allow-Origin": request ? (request.headers.get("Origin") || "*") : "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-CGM-Signature",
    "Content-Type": "application/json",
  };
}

function getWibDateString(date = new Date()) {
  const wib = new Date(date.getTime() + 7 * 3600 * 1000);
  return wib.toISOString().slice(0, 10);
}

function jsonResponse(payload, status, request) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: corsHeaders(request),
  });
}

async function readJsonKv(env, key, fallback) {
  if (!env.CGM_KV) return fallback;
  const raw = await env.CGM_KV.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (!env.CGM_KV) {
      return jsonResponse({ ok: false, error: "MISSING_CGM_KV_BINDING" }, 500, request);
    }

    // 1. Endpoint Live State & Quotes (untuk polling CGM Console)
    if (url.pathname === "/api/v1/market/quotes" && request.method === "GET") {
      const state = await readJsonKv(env, STATE_KEY, {
        mode: "LIVE",
        ccy: "IDR",
        gate02Ks: false,
        ticks: 0,
        reconDelta: 0,
        gmvExecuted: 0,
        netPnlDaily: 0,
        activeUnits: ["UNIT_01", "UNIT_02", "UNIT_03"],
        lastWibDate: getWibDateString(),
        ts: new Date().toISOString(),
      });
      const rollover = await readJsonKv(env, ROLLOVER_KEY, {
        ts: state.ts,
        reserveLocked: state.netPnlDaily || 0,
        reinvestAllocated: 0,
        marginFloorPct: 12,
        bundlingPaused: false,
      });

      return jsonResponse(
        {
          ok: true,
          source: "CLOUDFLARE_WORKER_KV",
          lastCron: state.ts || null,
          state,
          rollover,
        },
        200,
        request
      );
    }

    // 2. Endpoint Simpan / Upsert 1-Minute Bucket (24h Rolling Ledger)
    if (url.pathname === "/api/v1/ledger/bucket" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const bucket = body && body.bucket;
      if (!bucket || !bucket.bucketKey) {
        return jsonResponse({ ok: false, error: "INVALID_BUCKET" }, 400, request);
      }

      const list = await readJsonKv(env, LEDGER_KEY, []);
      const filtered = list.filter(
        (item) => !(item.bucketKey === bucket.bucketKey && item.mode === bucket.mode)
      );
      filtered.unshift({
        ...bucket,
        syncedAt: new Date().toISOString(),
      });
      if (filtered.length > MAX_BUCKETS_24H) filtered.length = MAX_BUCKETS_24H;

      await env.CGM_KV.put(LEDGER_KEY, JSON.stringify(filtered));
      return jsonResponse({ ok: true, count: filtered.length }, 200, request);
    }

    // 3. Endpoint Ambil Riwayat 24 Jam Penuh
    if (url.pathname === "/api/v1/ledger/24h" && request.method === "GET") {
      const rows = await readJsonKv(env, LEDGER_KEY, []);
      return jsonResponse({ ok: true, count: rows.length, rows }, 200, request);
    }

    // 4. Endpoint Sign-Off Audit Harian dari Console
    if (url.pathname === "/api/v1/console/signoff" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const list = await readJsonKv(env, AUDIT_KEY, []);
      const entry = {
        id: `AUD-${Date.now()}`,
        at: new Date().toISOString(),
        dateWib: getWibDateString(),
        actor: (body && body.actor) || "TABLET_CONSOLE",
        action: (body && body.action) || "DAILY_SIGNOFF",
        note: (body && body.note) || "",
      };
      list.unshift(entry);
      if (list.length > 90) list.length = 90;
      await env.CGM_KV.put(AUDIT_KEY, JSON.stringify(list));
      return jsonResponse({ ok: true, entry }, 200, request);
    }

    return jsonResponse({ ok: false, error: "NOT_FOUND", path: url.pathname }, 404, request);
  },

  async scheduled(event, env, ctx) {
    if (!env.CGM_KV) return;
    const now = new Date();
    const todayWib = getWibDateString(now);

    const state = await readJsonKv(env, STATE_KEY, {
      mode: "LIVE",
      ccy: "IDR",
      gate02Ks: false,
      ticks: 0,
      reconDelta: 0,
      gmvExecuted: 0,
      netPnlDaily: 0,
      activeUnits: ["UNIT_01", "UNIT_02", "UNIT_03"],
      lastWibDate: todayWib,
      ts: now.toISOString(),
    });

    // Cron 00:00 WIB ("0 17 * * *" UTC): Daily Rollover Lock
    if (event.cron === "0 17 * * *") {
      const rollover = {
        ts: now.toISOString(),
        dateWib: state.lastWibDate || todayWib,
        reserveLocked: Number(state.netPnlDaily || 0),
        reinvestAllocated: 0,
        marginFloorPct: 12,
        bundlingPaused: false,
      };
      state.netPnlDaily = 0;
      state.lastWibDate = todayWib;
      state.ts = now.toISOString();
      await env.CGM_KV.put(ROLLOVER_KEY, JSON.stringify(rollover));
      await env.CGM_KV.put(STATE_KEY, JSON.stringify(state));
      return;
    }

    // Cron per menit ("*/1 * * * *"): heartbeat timestamp
    state.ts = now.toISOString();
    await env.CGM_KV.put(STATE_KEY, JSON.stringify(state));
  },
};
