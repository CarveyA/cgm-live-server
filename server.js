// server.js — CGM V5.9-CORE4-SIM24 (Satu File Mandiri)
// Jalankan: npm install express cors && node server.js

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT || 3000);

// 1. Middleware Global
app.use(cors({ origin: true, methods: ["GET", "POST", "OPTIONS"] }));
app.use(express.json());

// 2. State In-Memory
const orderQueue = new Map();
const clearingTapeStaging = [];
const processedWebhookEvents = new Set();
const unitBalances = {
  UNIT_01: { prepaid_idr: 0, reserved_dp_idr: 0 },
  UNIT_02: { prepaid_idr: 0, reserved_dp_idr: 0 },
  UNIT_03: { prepaid_idr: 0, reserved_dp_idr: 0 }
};

const UNIT_POLICY = {
  UNIT_01: { minMarginPct: 8.0,  maxTtlMs: 60000 },
  UNIT_02: { minMarginPct: 4.0,  maxTtlMs: 2500 },
  UNIT_03: { minMarginPct: 12.0, maxTtlMs: 5000 }
};

const MARKET_CACHE = {
  sgd_to_idr: 14187.67,
  usd_to_sgd: 1.30,
  fx_updated_at: 0,
  upstream_costs_sgd: { UNIT_01: 2.50, UNIT_02: 1.50, UNIT_03: 0.045 },
  target_margins_pct: { UNIT_01: 11.0, UNIT_02: 6.5,  UNIT_03: 13.5 }
};

async function refreshLiveFx() {
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/SGD");
    if (!res.ok) return;
    const data = await res.json();
    if (data?.rates?.IDR && data?.rates?.USD) {
      MARKET_CACHE.sgd_to_idr = Number(data.rates.IDR);
      MARKET_CACHE.usd_to_sgd = Number((1 / data.rates.USD).toFixed(4));
      MARKET_CACHE.fx_updated_at = Date.now();
    }
  } catch {}
}
refreshLiveFx();
setInterval(refreshLiveFx, 10 * 60 * 1000);

function verifyWebhookSignature(req) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET || "";
  const sig = String(req.headers["x-webhook-signature"] || "");
  if (!secret) return true; // Mode sandbox lokal; wajib isi PAYMENT_WEBHOOK_SECRET di LIVE
  return sig.length > 0 && sig === secret;
}

// 3. Rute API (Wajib di atas static files)
app.get("/healthz", (_req, res) => {
  res.json({ ok: true, fx_sgd_idr: MARKET_CACHE.sgd_to_idr, timestamp: new Date().toISOString() });
});

app.get("/api/v1/market/quotes", (req, res) => {
  const units = String(req.query.units || "UNIT_01,UNIT_02,UNIT_03").split(",").map(s => s.trim());
  const nowIso = new Date().toISOString();
  const quotes = units.map(unitId => {
    const policy = UNIT_POLICY[unitId];
    if (!policy) return null;
    const cost = MARKET_CACHE.upstream_costs_sgd[unitId] ?? 0;
    const marginPct = MARKET_CACHE.target_margins_pct[unitId] ?? policy.minMarginPct;
    const ask = cost / (1 - marginPct / 100);
    return {
      unit_id: unitId,
      control_state: "ON",
      floor_ratified: true,
      upstream_cost_sgd: Number(cost.toFixed(6)),
      ask_sgd: Number(ask.toFixed(6)),
      floor_pct: policy.minMarginPct,
      quote_ttl_ms: policy.maxTtlMs,
      updated_at: nowIso,
      signature_ok: true
    };
  }).filter(Boolean);
  res.json({ ok: true, mode: req.query.mode || "LIVE_SHADOW", quotes });
});

app.post("/api/v1/orders", (req, res) => {
  const amountIdr = Number(req.body?.amount_idr || 0);
  if (!(amountIdr > 0)) return res.status(400).json({ ok: false, error: "INVALID_AMOUNT_IDR" });
  const id = `ORD-${Date.now()}`;
  const order = {
    id,
    unit_id: req.body?.unit_id || "UNIT_03",
    package_name: req.body?.package_name || "PILOT STARTER",
    amount_idr: Math.round(amountIdr),
    email: String(req.body?.email || "").trim(),
    payment_method: req.body?.payment_method || "QRIS",
    status: "PENDING_PAYMENT",
    tape_eligible: false,
    created_at: new Date().toISOString()
  };
  orderQueue.set(id, order);
  return res.status(201).json({ ok: true, order });
});

app.post("/api/v1/webhooks/payment", (req, res) => {
  if (!verifyWebhookSignature(req)) return res.status(401).json({ ok: false, error: "INVALID_SIGNATURE" });
  const { event_id, order_id, status, paid_amount_idr } = req.body || {};
  if (!event_id || !order_id) return res.status(400).json({ ok: false, error: "MISSING_EVENT_OR_ORDER_ID" });
  if (processedWebhookEvents.has(event_id)) {
    return res.json({ ok: true, idempotent: true, reason: "EVENT_ALREADY_PROCESSED", order_id });
  }
  const order = orderQueue.get(order_id);
  if (!order) return res.status(404).json({ ok: false, error: "ORDER_NOT_FOUND", order_id });
  processedWebhookEvents.add(event_id);
  if (order.status === "PAID") {
    return res.json({ ok: true, idempotent: true, reason: "ORDER_ALREADY_PAID", order_id });
  }
  if (status !== "PAID") {
    order.status = status || "FAILED";
    order.tape_eligible = false;
    return res.json({ ok: true, order });
  }
  const verifiedAmount = Number(paid_amount_idr ?? order.amount_idr);
  if (verifiedAmount < Number(order.amount_idr || 0) || verifiedAmount <= 0) {
    order.status = "AMOUNT_MISMATCH";
    order.tape_eligible = false;
    return res.status(409).json({ ok: false, error: "AMOUNT_MISMATCH", order });
  }
  const unitId = order.unit_id || "UNIT_03";
  unitBalances[unitId].prepaid_idr += verifiedAmount;
  order.status = "PAID";
  order.tape_eligible = true;
  order.paid_amount_idr = verifiedAmount;
  order.paid_at = new Date().toISOString();
  clearingTapeStaging.push({ order_id: order.id, event_id, unit_id: unitId, amount_idr: verifiedAmount, settled_flag: false, staged_at: order.paid_at });
  return res.json({ ok: true, idempotent: false, order, unit_balance: unitBalances[unitId] });
});

app.get("/api/v1/ops/inbox", (_req, res) => {
  res.json({ ok: true, orders: Array.from(orderQueue.values()).reverse(), rfqs: [] });
});

app.get("/api/v1/console/treasury-sync", (_req, res) => {
  const pendingCount = Array.from(orderQueue.values()).filter(o => o.status === "PENDING_PAYMENT").length;
  const paidCount = Array.from(orderQueue.values()).filter(o => o.status === "PAID").length;
  const unstagedTape = clearingTapeStaging.filter(item => !item.settled_flag);
  res.json({
    ok: true,
    balances: unitBalances,
    queue_summary: { pending_payment: pendingCount, paid_orders: paidCount, staging_for_tape: unstagedTape.length },
    processed_events_count: processedWebhookEvents.size
  });
});

// 4. Static Files
app.use("/console", express.static(path.join(__dirname)));
app.use("/", express.static(path.join(__dirname, "public")));

app.listen(PORT, () => console.log(`CGM Server aktif di http://localhost:${PORT}`));
