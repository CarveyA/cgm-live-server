// cgm-v59-ops-worker (src/worker.js)
// Cocok dengan wrangler.jsonc:
// - name: "cgm-v59-ops-worker"
// - main: "src/worker.js"
// - kv_namespaces binding: env.CGM_KV
// - triggers.crons: ["*/1 * * * *", "0 17 * * *"]
//
// Rute HTTP:
// - GET  /api/v1/market/quotes -> status live Worker + rollover + FX
// - POST /api/v1/ledger/bucket -> upsert 1-minute bucket (maks 1440 / 24h)
// - GET  /api/v1/ledger/24h    -> ambil riwayat 24 jam terakhir dari KV
// - POST /api/v1/console/signoff -> catat audit sign-off harian

const STATE_KEY = "cgm_v59_live_state";
const ROLLOVER_KEY = "cgm_v59_last_rollover";
const LEDGER_KEY = "cgm_v59_ledger_24h_buckets";
const AUDIT_KEY = "cgm_v59_audit_signoffs";
const MAX_BUCKETS_24H = 1440;
const NUMERIC_FIELDS = ["grossRev", "upstreamCost", "opex", "net6d", "settled2d", "delta"];

function corsHeaders(request) {
  const origin = request?.headers?.get("Origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-CGM-Signature",
    "Content-Type": "application/json; charset=utf-8",
  };
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function getWibDateString(date = new Date()) {
  const wib = new Date(date.getTime() + 7 * 3600 * 1000);
  return wib.toISOString().slice(0, 10);
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function normalizeBucket(raw) {
  const b = raw?.bucket ?? raw;
  const bucketKey = typeof b?.bucketKey === "string" ? b.bucketKey.trim() : "";
  if (!bucketKey) return null;

  const out = { ...b, bucketKey };
  for (const k of NUMERIC_FIELDS) {
    if (typeof out[k] === "number" && Number.isFinite(out[k])) {
      out[k] = k === "delta" ? Math.round(out[k] * 1e5) / 1e5 : round2(out[k]);
    }
  }
  return out;
}

function isSameBucket(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function readLedgerBuckets(env) {
  if (!env?.CGM_KV) return [];
  const raw = await env.CGM_KV.get(LEDGER_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function upsertLedgerBucketSafe(env, rawBucket, headers) {
  const normalized = normalizeBucket(rawBucket);
  if (!normalized) {
    return jsonResponse({ ok: false, error: "MISSING_BUCKET_KEY" }, 400, headers);
  }
  if (!env?.CGM_KV) {
    return jsonResponse({ ok: false, error: "MISSING_KV_BINDING" }, 503, headers);
  }

  let list = await readLedgerBuckets(env);
  const idx = list.findIndex((item) => item?.bucketKey === normalized.bucketKey);

  if (idx !== -1 && isSameBucket(list[idx], normalized)) {
    return jsonResponse(
      { ok: true, bucketKey: normalized.bucketKey, skipped: true, reason: "UNCHANGED" },
      200,
      headers
    );
  }

  if (idx !== -1) list[idx] = normalized;
  else list.push(normalized);

  list.sort((a, b) => String(b?.bucketKey || "").localeCompare(String(a?.bucketKey || "")));
  if (list.length > MAX_BUCKETS_24H) list = list.slice(0, MAX_BUCKETS_24H);

  try {
    await env.CGM_KV.put(LEDGER_KEY, JSON.stringify(list));
    return jsonResponse(
      { ok: true, bucketKey: normalized.bucketKey, written: true, count: list.length },
      200,
      headers
    );
  } catch (err) {
    const msg = String(err?.message || err || "");
    const isQuota = /limit exceeded|too many requests|quota/i.test(msg);
    return jsonResponse(
      {
        ok: false,
        error: isQuota ? "KV_PUT_LIMIT_EXCEEDED" : "KV_WRITE_FAILED",
        detail: msg.slice(0, 200),
      },
      isQuota ? 429 : 502,
      headers
    );
  }
}

async function getDefaultState(todayWib, now) {
  return {
    ticks: 0,
    reconDelta: 0,
    gmvExecuted: 0,
    netPnlDaily: 0,
    activeUnits: ["UNIT_01", "UNIT_02", "UNIT_03"],
    lastWibDate: todayWib,
    ts: now.toISOString(),
  };
}

async function loadState(env, todayWib, now) {
  const fallback = await getDefaultState(todayWib, now);
  if (!env?.CGM_KV) return fallback;
  const raw = await env.CGM_KV.get(STATE_KEY);
  if (!raw) return fallback;
  try {
    return { ...fallback, ...JSON.parse(raw) };
  } catch {
    return fallback;
  }
}

export default {
  async fetch(request, env) {
    const headers = corsHeaders(request);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const now = new Date();
    const todayWib = getWibDateString(now);

    if (request.method === "GET" && path === "/api/v1/market/quotes") {
      const state = await loadState(env, todayWib, now);
      const rolloverRaw = env?.CGM_KV ? await env.CGM_KV.get(ROLLOVER_KEY) : null;
      const rollover = rolloverRaw ? JSON.parse(rolloverRaw) : null;
      return jsonResponse({ ok: true, state, rollover, ts: now.toISOString() }, 200, headers);
    }

    if (request.method === "GET" && path === "/api/v1/ledger/24h") {
      const rows = await readLedgerBuckets(env);
      return jsonResponse({ ok: true, count: rows.length, rows }, 200, headers);
    }

    if (request.method === "POST" && path === "/api/v1/ledger/bucket") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "INVALID_JSON" }, 400, headers);
      }
      return upsertLedgerBucketSafe(env, body, headers);
    }

    if (request.method === "POST" && path === "/api/v1/console/signoff") {
      if (!env?.CGM_KV) {
        return jsonResponse({ ok: false, error: "MISSING_KV_BINDING" }, 503, headers);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "INVALID_JSON" }, 400, headers);
      }
      const existingRaw = await env.CGM_KV.get(AUDIT_KEY);
      let signoffs = [];
      if (existingRaw) {
        try {
          const parsed = JSON.parse(existingRaw);
          if (Array.isArray(parsed)) signoffs = parsed;
        } catch {
          signoffs = [];
        }
      }
      const entry = { ...body, recordedAt: now.toISOString(), dateWib: todayWib };
      signoffs.unshift(entry);
      signoffs = signoffs.slice(0, 200);
      try {
        await env.CGM_KV.put(AUDIT_KEY, JSON.stringify(signoffs));
        return jsonResponse({ ok: true, entry, count: signoffs.length }, 200, headers);
      } catch (err) {
        const msg = String(err?.message || err || "");
        const isQuota = /limit exceeded|too many requests|quota/i.test(msg);
        return jsonResponse(
          { ok: false, error: isQuota ? "KV_PUT_LIMIT_EXCEEDED" : "KV_WRITE_FAILED" },
          isQuota ? 429 : 502,
          headers
        );
      }
    }

    return jsonResponse({ ok: false, error: "NOT_FOUND" }, 404, headers);
  },

  async scheduled(event, env) {
    const now = new Date();
    const todayWib = getWibDateString(now);
    const state = await loadState(env, todayWib, now);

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
      try {
        await env.CGM_KV.put(ROLLOVER_KEY, JSON.stringify(rollover));
        await env.CGM_KV.put(STATE_KEY, JSON.stringify(state));
      } catch (err) {
        console.warn("ROLLOVER_KV_SKIPPED", String(err?.message || err || "").slice(0, 120));
      }
      return;
    }

    // Cron per menit ("*/1 * * * *"): heartbeat timestamp (hemat KV put)
    try {
      const prevTs = state?.ts || "";
      const nextTs = now.toISOString();
      if (prevTs.slice(0, 16) !== nextTs.slice(0, 16)) {
        state.ts = nextTs;
        await env.CGM_KV.put(STATE_KEY, JSON.stringify(state));
      }
    } catch (err) {
      console.warn("HEARTBEAT_KV_SKIPPED", String(err?.message || err || "").slice(0, 120));
    }
  },
};
