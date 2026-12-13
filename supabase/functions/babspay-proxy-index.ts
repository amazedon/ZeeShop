// supabase/functions/babspay-proxy/index.ts
//
// Every provider call (airtime, data, cable, electricity, betting) goes through here — never from app.html.
//   1. Security: the BabsPay API key is ONE shared secret for the whole platform. It lives only in this
//      function's environment (BABSPAY_API_KEY), which the browser never sees.
//   2. Correctness: every business has its own Bill Wallet balance, stored in Postgres. Debiting it has to
//      happen server-side with the service role key.
//
// IMPORTANT — how this function treats an unclear result:
//   BabsPay has no "check this order" endpoint and no webhook. So a purchase is only ever marked
//   FAILED (and the customer's money returned) when BabsPay clearly says it failed. Anything unclear
//   (timeout, no answer, odd reply) is kept as PENDING with the money held, and shows up in Super Admin
//   for a person to check against BabsPay's own history. Nothing is refunded or delivered on a guess.
//
// Optional secrets (all have safe defaults):
//   BABSPAY_USE_CODES=1        send the plan "code" instead of the numeric plan id
//   BABSPAY_PROVIDER_SLUGS=1   send provider slugs ("dstv") instead of numeric provider ids
//   BABSPAY_PLAN_TYPES         which BabsPay plan groups to show per network, e.g.
//                              "MTN:*;GLO:*;AIRTEL:*;9MOBILE:*"
//
// Also requires the platform_settings / vtu_service_fees tables (your platform markup) — a missing table
// just means no markup, so this degrades safely.
// Database column names such as bigisub_tranx_id and bigisub_response are kept as they are so your old
// transaction history keeps working; they now simply hold the provider's reference and reply.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const BABSPAY_BASE = "https://babspay.com.ng";
const BABSPAY_KEY = Deno.env.get("BABSPAY_API_KEY") || "";
const USE_CODES = Deno.env.get("BABSPAY_USE_CODES") === "1";
const PROVIDER_SLUGS = Deno.env.get("BABSPAY_PROVIDER_SLUGS") === "1";
// ---- Wallet funding ----------------------------------------------------
// Two ways for a business to fund its Bill Wallet (each is its own card on
// the Add Money screen):
//  1. A permanent account for every business, no BVN/NIN (Flutterwave
//     "payout subaccount"). Secret: FLW_SECRET_KEY (the same one your
//     Flutterwave functions already use). Credited by flutterwave-webhook.
//  2. Pay now by card / bank / USSD / transfer through Squad checkout. This
//     lives in its own function: squad-initiate (start + verify) and
//     squad-webhook (credit). Nothing about Squad is handled in this file.
const FLW_SECRET_KEY = Deno.env.get("FLW_SECRET_KEY") || "";
// Only used by the sync fallback below, whose Flutterwave endpoint doesn't
// report fees; the webhook uses Flutterwave's own fee figure.
const FLW_ESTIMATED_FEE_PERCENT = Number(Deno.env.get("FLW_ESTIMATED_FEE_PERCENT")) || 2.0;

// The account name shown to people who send money = the business name, cleaned so Flutterwave never rejects it
// (odd characters / emoji), max 60 characters.
function cleanPsaName(name: unknown): string {
  return String(name || "").normalize("NFKD").replace(/[^\p{L}\p{N} &.'-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "ZeeShop Business";
}

// ---- Flutterwave account fee: admin-editable (Super Admin -> Platform Pricing), never hard-coded ----
type FlwFeeRule = { type: string; value: number; cap: number };
async function loadFlwFeeRule(admin: any): Promise<FlwFeeRule | null> {
  try {
    const { data, error } = await admin.from("platform_settings").select("flw_fee_type, flw_fee_value, flw_fee_cap").eq("id", 1).maybeSingle();
    if (error || !data || !data.flw_fee_type) return null;      // not configured yet -> caller falls back to the old estimate
    return { type: String(data.flw_fee_type), value: Number(data.flw_fee_value || 0), cap: Number(data.flw_fee_cap || 0) };
  } catch (_e) { return null; }
}
function computeFlwFee(gross: number, rule: FlwFeeRule): number {
  let fee = 0;
  if (rule.type === "percentage") { fee = (gross * rule.value) / 100; if (rule.cap > 0) fee = Math.min(fee, rule.cap); }
  else if (rule.type === "flat") fee = rule.value;
  fee = Math.round(fee * 100) / 100;
  return Math.min(Math.max(fee, 0), gross);
}


// ---- Email receipts ------------------------------------------------------
// Sent through the notify-email function. Fire-and-forget: a failed or slow
// email can NEVER block, delay or roll back a purchase or a wallet credit.
function fireEmail(payload: Record<string, unknown>) {
  try {
    const p = fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
      body: JSON.stringify(payload),
    }).catch((e) => console.warn("notify-email call failed:", e instanceof Error ? e.message : e));
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime;
    if (rt && typeof rt.waitUntil === "function") rt.waitUntil(p);
  } catch (e) { console.warn("fireEmail error:", e instanceof Error ? e.message : e); }
}
const NETWORK_NAMES: Record<string, string> = { "1": "MTN", "2": "GLO", "3": "AIRTEL", "4": "9MOBILE" };
const RECIPIENT_LABEL: Record<string, string> = {
  cable: "Smartcard / IUC number", betting: "Betting account ID",
};
// A human plan name for the receipt ("2GB - 30 days"), never "0GB".
function describePlan(item: any): string {
  if (!item || typeof item !== "object") return "";
  const sizeRe = /(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB)(?![A-Za-z])/i;
  const validity = String(item.validity ?? item.plan_validity ?? item.duration ?? "").trim();
  const withValidity = (s: string) => (validity && !s.toLowerCase().includes(validity.toLowerCase()) ? `${s} - ${validity}` : s);
  for (const k of ["plan_name", "name", "product_name", "title", "plan", "size", "plan_size", "data_size", "label", "description"]) {
    const v = item[k];
    if (typeof v === "string" && v.trim()) {
      const m = v.match(sizeRe);
      if (m && parseFloat(m[1].replace(",", ".")) > 0) return withValidity(v.trim().length <= 70 ? v.trim() : `${m[1]}${m[2].toUpperCase()}`);
    }
  }
  const vol = Number(item.plan_volume ?? item.volume ?? item.data_volume);
  const unit = String(item.unit ?? item.data_unit ?? item.size_unit ?? "").toUpperCase();
  if (Number.isFinite(vol) && vol > 0 && /^(KB|MB|GB|TB)$/.test(unit)) return withValidity(`${vol}${unit}`);
  for (const k of ["plan_name", "name", "product_name", "title", "label", "description"]) {
    const v = item[k];
    if (typeof v === "string" && v.trim() && !/^\d+$/.test(v.trim())) return withValidity(v.trim().slice(0, 70));
  }
  return "";
}
function deepFindAny(obj: any, keys: string[], depth = 0): string {
  if (!obj || typeof obj !== "object" || depth > 6) return "";
  const byNorm: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) byNorm[k.toLowerCase().replace(/[^a-z0-9]/g, "")] = obj[k];
  for (const want of keys) {
    const v = byNorm[want.toLowerCase().replace(/[^a-z0-9]/g, "")];
    if ((typeof v === "string" && v.trim()) || (typeof v === "number" && Number.isFinite(v))) return String(v).trim();
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") { const f = deepFindAny(v, keys, depth + 1); if (f) return f; }
  }
  return "";
}
function pinsToText(pins: any): string {
  if (!pins) return "";
  const arr = Array.isArray(pins) ? pins : [pins];
  return arr.map((p) => (typeof p === "string" || typeof p === "number" ? String(p) : Object.values(p || {}).join(" / "))).join("; ");
}
type ReceiptCtx = {
  to?: string | null; name?: string; serviceLabel: string; recipient: string; amount: number; reference: string; newBalance: number;
  provider?: string; planName?: string; token?: string; units?: string; meterType?: string; customerName?: string; customerPhone?: string; customerAddress?: string; txId?: string; createdAt?: string; extra?: { label: string; value: string; mono?: boolean }[];
};
function receiptPayload(service: string, c: ReceiptCtx): Record<string, unknown> {
  const base = { to: c.to, name: c.name };
  if (service === "electricity") {
    return { type: "electricity_token", ...base, data: {
      provider: c.provider, meter_number: c.recipient, meter_type: c.meterType, customer_name: c.customerName,
      customer_phone: c.customerPhone, customer_address: c.customerAddress, tx_id: c.txId, created_at: c.createdAt,
      token: c.token, units: c.units, amount: c.amount, reference: c.reference, new_balance: c.newBalance } };
  }
  if (service === "airtime" || service === "data") {
    return { type: "vtu_purchase", ...base, data: {
      service: c.serviceLabel, phone: c.recipient, network: c.provider, plan: c.planName,
      amount: c.amount, reference: c.reference, new_balance: c.newBalance } };
  }
  return { type: "bill_payment", ...base, data: {
    service: c.serviceLabel, provider: c.provider, recipient: c.recipient, recipient_label: RECIPIENT_LABEL[service],
    plan: c.planName, extra: c.extra, amount: c.amount, reference: c.reference, new_balance: c.newBalance } };
}

const EP = {
  BALANCE: "/api/balance",
  AIRTIME: "/api/v1/airtime",
  DATA_PLANS: "/api/data_plans",
  DATA_PURCHASE: "/api/v1/data",
  CABLE_PROVIDERS: "/api/cable_providers",
  CABLE_PLANS: "/api/cable_plans",
  CABLE_VERIFY: "/api/validate_iuc",
  CABLE_PURCHASE: "/api/cable",
  METER_PROVIDERS: "/api/meter_providers",
  METER_VERIFY: "/api/validate_meter",
  ELECTRICITY_PAY: "/api/electricity",
  BETTING_PLATFORMS: "/api/betting_platforms",
  BETTING_VALIDATE: "/api/validate_betting_id",
  BETTING_FUND: "/api/fund_betting",
};

// ---- talking to BabsPay ------------------------------------------------------------------------------------------
// BabsPay answers HTTP 200 even for refusals, with { status: "fail", code: 400, message }. Success looks like
// { status: "success", msg, trans_id, balance }.
type Outcome = "success" | "failed" | "pending";
type CallResult = { outcome: Outcome; data: any; message: string };

async function babsRaw(method: "GET" | "POST", path: string, body?: Record<string, unknown>, timeoutMs = 25000): Promise<{ http: number; data: any }> {
  if (!BABSPAY_KEY) throw new Error("BabsPay isn't set up yet (BABSPAY_API_KEY is missing).");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${BABSPAY_BASE}${path}`, {
      method,
      headers: { "Authorization": `Token ${BABSPAY_KEY}`, "Content-Type": "application/json", "Accept": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    let data: any = null;
    try { data = JSON.parse(await res.text()); } catch (_e) { /* not JSON */ }
    return { http: res.status, data };
  } finally { clearTimeout(timer); }
}

function upstreamText(data: any): string {
  if (!data || typeof data !== "object") return "";
  for (const k of ["message", "msg", "error", "detail"]) { const v = data[k]; if (typeof v === "string" && v.trim()) return v.trim(); }
  return "";
}

// Decides what a reply means. Only an explicit success counts as success, only an explicit refusal counts as failed.
function outcomeOf(http: number, data: any): Outcome {
  if (!data || typeof data !== "object") return "pending";
  const st = String(data.status ?? data.Status ?? "").toLowerCase().trim();
  const code = Number(data.code ?? http);
  if (["success", "successful", "completed"].includes(st)) return "success";
  if (["fail", "failed", "error"].includes(st)) return code >= 500 ? "pending" : "failed";
  return "pending";
}

// Reads (lists, lookups). Anything other than a clean success is an error with a readable message.
async function babs(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<any> {
  let r: { http: number; data: any };
  try { r = await babsRaw(method, path, body, 20000); }
  catch (e) { throw new Error(e instanceof Error && e.name === "AbortError" ? "The provider took too long to answer. Please try again." : (e instanceof Error ? e.message : "Could not reach the provider.")); }
  if (outcomeOf(r.http, r.data) !== "success") throw new Error(upstreamText(r.data) || `The provider could not complete that request (${r.http}).`);
  return r.data;
}

// Purchases. NEVER throws: a timeout or an odd reply is "pending", not "failed".
async function babsPurchase(path: string, body: Record<string, unknown>): Promise<CallResult> {
  try {
    // BabsPay's "legacy compatible" v1 endpoints accept the key in the header OR as api_key in the body — we send both.
    const withKey = { ...body, api_key: BABSPAY_KEY };
    let r = await babsRaw("POST", path, withKey, 25000);
    // A clear "session / authorization" refusal means nothing was bought, so trying the same order on the
    // standard (non-v1) address is safe.
    if (path.startsWith("/api/v1/") && r.data && String(r.data.status).toLowerCase() === "fail" && /session|unauthori|expired|token|api.?key/i.test(upstreamText(r.data))) {
      r = await babsRaw("POST", path.replace("/api/v1/", "/api/"), withKey, 25000);
    }
    const outcome = outcomeOf(r.http, r.data);
    if (outcome === "success") return { outcome, data: r.data, message: upstreamText(r.data) };
    if (outcome === "failed") return { outcome, data: r.data, message: upstreamText(r.data) || "The purchase didn't go through." };
    return { outcome: "pending", data: r.data && typeof r.data === "object" ? r.data : { raw: String(r.data ?? "").slice(0, 300), http: r.http }, message: upstreamText(r.data) || "No clear answer from the provider yet." };
  } catch (e) {
    return { outcome: "pending", data: { error: e instanceof Error ? e.message : String(e) }, message: "The provider did not answer in time." };
  }
}

// The reply is { status, msg, ... } or { status, data: {...} }; these read the real fields from whichever it is.
function inner(body: any): any {
  return body && typeof body.data === "object" && body.data !== null && !Array.isArray(body.data) ? body.data : (body || {});
}
function extractCost(_body: any, fallback: number): number { return fallback; }    // BabsPay doesn't report the cost; the verified list price is used
function extractTranxId(body: any): string | null {
  const d = inner(body);
  return d.trans_id || d.ref || d.reference || body?.trans_id || body?.ref || null;
}
function extractStatus(body: any): string { return outcomeOf(200, body); }

// ---- Reference lists from BabsPay -------------------------------------------------------------------------------
const NET_NAME_BY_ID: Record<string, string> = { "1": "MTN", "2": "GLO", "3": "AIRTEL", "4": "9MOBILE" };

function normPhone(raw: unknown): string | null {
  let d = String(raw ?? "").replace(/[^0-9]/g, "");
  if (d.startsWith("234") && d.length === 13) d = "0" + d.slice(3);
  return /^0\d{10}$/.test(d) ? d : null;
}

// "7 Days", "7Days", "1Day", "30 Day", "1 Days", "2 Months" -> { text: "7 days", days: 7 }
function cleanValidity(v: unknown): { text: string; days: number } {
  const s = String(v ?? "").toLowerCase().trim();
  const m = s.match(/(\d+)\s*(night|day|week|month|year)s?/);
  if (!m) return { text: s || "—", days: 9999 };
  const n = Number(m[1]); const unit = m[2];
  const mult = unit === "week" ? 7 : unit === "month" ? 30 : unit === "year" ? 365 : 1;
  return { text: `${n} ${unit}${n === 1 ? "" : "s"}`, days: n * mult };
}
function validityBucket(days: number): string {
  if (days <= 3) return "1-3 DAYS";
  if (days <= 8) return "WEEKLY";
  if (days <= 16) return "2 WEEKS";
  if (days <= 31) return "MONTHLY";
  return "LONG TERM";
}
// A plan is shown only when its name holds exactly ONE data size (so "500MB + 1GB YouTube" is never shown as "500MB").
function singleSize(name: unknown): string | null {
  const found = [...String(name ?? "").matchAll(/(\d+(?:\.\d+)?)\s*(tb|gb|mb)(?![a-z])/gi)];
  if (found.length !== 1) return null;
  return `${found[0][1]}${found[0][2].toUpperCase()}`;
}

const DEFAULT_PLAN_TYPES = "MTN:*;GLO:*;AIRTEL:*;9MOBILE:*";
function allowedPlanTypes(): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  for (const part of (Deno.env.get("BABSPAY_PLAN_TYPES") || DEFAULT_PLAN_TYPES).split(";")) {
    const [net, types] = part.split(":"); if (!net || !types) continue;
    out[net.trim().toUpperCase()] = new Set(types.split(",").map((t: string) => t.trim().toLowerCase()).filter(Boolean));
  }
  return out;
}

// The names BabsPay itself shows for each group (MTN confirmed from their site: SME Weekly / Gifting / SME monthly).
const TYPE_LABELS: Record<string, string> = { "MTN|plan1": "SME WEEKLY", "MTN|plan2": "GIFTING", "MTN|plan3": "SME MONTHLY" };

type DataPlan = { id: string; code: string; network: number; network_name: string; size: string; validity: string; days: number; cost: number; plantype: string; name: string };
// The clean, curated data list: active plans only, from the chosen groups, one size and one validity each, cheapest of any duplicates.
async function loadDataPlans(): Promise<DataPlan[]> {
  const raw = await babs("GET", EP.DATA_PLANS);
  const allowed = allowedPlanTypes();
  const best = new Map<string, DataPlan>();
  for (const p of (Array.isArray(raw?.data) ? raw.data : [])) {
    const netId = Number(p.network_id); const netName = NET_NAME_BY_ID[String(netId)];
    if (!netName) continue;
    if (String(p.status).toLowerCase() !== "active" || String(p.data_status).toLowerCase() !== "active") continue;
    const okTypes = allowed[netName]; if (!okTypes || !(okTypes.has("*") || okTypes.has(String(p.type).toLowerCase()))) continue;
    const fullName = String(p.name || "").replace(/\s+/g, " ").trim(); const size = singleSize(p.name) || fullName; const price = Number(p.price);
    if (!size || !Number.isFinite(price) || price <= 0) continue;
    const v = cleanValidity(p.validity);
    const plan: DataPlan = { id: String(p.plan_id), code: String(p.plan_code ?? ""), network: netId, network_name: netName, size, validity: v.text, days: v.days, cost: price, plantype: TYPE_LABELS[`${netName}|${String(p.type).toLowerCase()}`] || (netName === "MTN" ? "GIFTING" : validityBucket(v.days)), name: fullName };
    const key = `id|${plan.id}`;   // every plan BabsPay lists is kept, nothing is merged or hidden
    const prev = best.get(key);
    if (!prev || plan.cost < prev.cost) best.set(key, plan);
  }
  return [...best.values()];
}
async function findDataPlan(planId: unknown, networkId: number): Promise<DataPlan | null> {
  const plan = (await loadDataPlans()).find((p) => p.id === String(planId));
  return plan && plan.network === networkId ? plan : null;
}

type CablePlan = { id: string; code: string; provider: string; name: string; cost: number; duration: string };
async function loadCablePlans(): Promise<CablePlan[]> {
  const raw = await babs("GET", EP.CABLE_PLANS);
  const out: CablePlan[] = [];
  for (const p of (Array.isArray(raw?.data) ? raw.data : [])) {
    if (Number(p.status) !== 1) continue;
    const cost = Number(p.price) + (Number(p.charge) || 0);
    if (!Number.isFinite(cost) || cost <= 0) continue;
    // the price and length are shown separately, so remove "- 700 Naira" style text that could disagree with them
    const name = String(p.name || "").replace(/\s*-\s*[\d,.]+\s*naira\b/gi, "").replace(/\s+/g, " ").trim();
    out.push({ id: String(p.cId), code: String(p.plancode ?? ""), provider: String(p.provider || "").toLowerCase(), name, cost, duration: String(p.duration || "") });
  }
  return out;
}
async function loadCableProviders(): Promise<{ id: string; slug: string; name: string }[]> {
  const raw = await babs("GET", EP.CABLE_PROVIDERS);
  return (Array.isArray(raw?.data) ? raw.data : []).filter((p: any) => Number(p.status) === 1).map((p: any) => ({ id: String(p.cId), slug: String(p.slug || "").toLowerCase(), name: String(p.name || "") }));
}
async function cableProviderValue(slug: unknown): Promise<string> {
  const s = String(slug || "").toLowerCase();
  const hit = (await loadCableProviders()).find((p) => p.slug === s || p.id === s);
  if (!hit) throw new Error("That TV provider isn't available right now.");
  return hit.slug;   // confirmed by a free test: BabsPay accepts the slug (e.g. "gotv")
}
type Disco = { id: string; slug: string; name: string; min: number };
async function loadDiscos(): Promise<Disco[]> {
  const raw = await babs("GET", EP.METER_PROVIDERS);
  return (Array.isArray(raw?.data) ? raw.data : []).filter((p: any) => Number(p.status) === 1)
    .map((p: any) => ({ id: String(p.id), slug: String(p.slug || "").toLowerCase(), name: String(p.name || ""), min: Number(p.minAmount) || 0 }));
}
async function findDisco(code: unknown): Promise<Disco> {
  const c = String(code || "").toLowerCase();
  const hit = (await loadDiscos()).find((d) => d.slug === c || d.id === c);
  if (!hit) throw new Error("That electricity company isn't available right now.");
  return hit;
}
const discoValue = (d: Disco) => (Deno.env.get("BABSPAY_DISCO_IDS") === "1" ? d.id : d.slug);
type BetPlatform = { code: string; name: string; min: number; max: number };
async function loadBetPlatforms(): Promise<BetPlatform[]> {
  const raw = await babs("GET", EP.BETTING_PLATFORMS);
  return (Array.isArray(raw?.data) ? raw.data : []).map((p: any) => ({ code: String(p.service_id || ""), name: String(p.name || ""), min: Number(p.min_amount) || 1, max: Number(p.max_amount) || 0 })).filter((p: BetPlatform) => p.code);
}

// Bigisub's verify responses aren't consistent about key casing or
// nesting (e.g. {customer_name} vs {data:{Customer_Name}} vs {details:{name}}),
// and the old flat-only lookup returned "" for anything nested — which the
// app then reported as a failed verification even though Bigisub had
// verified fine. This searches case/punctuation-insensitively at any depth.
const NAME_KEYS = ["customer_name", "customername", "customer", "account_name", "accountname", "subscriber_name", "subscriber", "card_holder", "cardholder", "owner", "full_name", "fullname", "client_name", "name"];
function normKey(k: string): string { return k.toLowerCase().replace(/[^a-z0-9]/g, ""); }
function deepFindString(obj: any, keys: string[], depth = 0): string {
  if (!obj || typeof obj !== "object" || depth > 6) return "";
  const byNorm: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) byNorm[normKey(k)] = obj[k];
  for (const want of keys) {
    const v = byNorm[normKey(want)];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") {
      const found = deepFindString(v, keys, depth + 1);
      if (found) return found;
    }
  }
  return "";
}
function extractCustomerName(data: any): string {
  return deepFindString(data, NAME_KEYS);
}
function extractUpstreamMessage(data: any): string {
  return deepFindString(data, ["message", "msg", "error", "detail", "description"]);
}

// SHA-256 hash for the shared Bill Payments PIN — no plaintext PIN is ever
// stored, and it's verified server-side (not just checked in the browser)
// since a client-side-only check would do nothing to stop someone with
// basic dev tools access from bypassing it — the whole point of this PIN
// is to stop casual misuse of an unlocked, already-logged-in device.
// Bigisub's list endpoints were assumed to always return a flat array —
// they don't always. Some come back grouped into an object (e.g. keyed by
// network or provider name) rather than one flat list, and calling
// .map() on that from the client crashed with "list.map is not a
// function" instead of ever showing a plan. This guarantees a flat array
// either way: passes a real array straight through, flattens a grouped
// object's array values into one list, and only falls back to empty if
// neither shape is found — never crashes the caller either way.
// Bigisub's plan lists can arrive as a plain array, as { plans: [...] }, grouped
// into several arrays ({ "Data": [...], "Voice": [...] }) or nested a level deeper.
// Collect EVERY plan from all of them — nothing is dropped.
function collectArrays(node: any, depth = 0): any[] {
  if (Array.isArray(node)) return node;
  if (!node || typeof node !== "object" || depth > 3) return [];
  const out: any[] = [];
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) out.push(...v);
    else if (v && typeof v === "object") out.push(...collectArrays(v, depth + 1));
  }
  return out;
}
function normalizeList(data: any, key: string): any[] {
  const candidate = data?.[key] ?? data?.data?.[key] ?? data?.data ?? data;
  if (Array.isArray(candidate)) return candidate;
  return collectArrays(candidate).filter((x) => x && typeof x === "object");
}
async function hashPin(pin: string): Promise<string> {
  const data = new TextEncoder().encode(pin);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- Bill Payments PIN protection ----------------------------------------------------------------------------------
// A 4-digit PIN has only 10,000 possibilities, so two things protect it:
//  1) Stored with a per-business salt AND a server-side secret ("v2:" hash). A plain SHA-256 of a 4-digit number can be
//     reversed in an instant by anyone who ever sees the database; this cannot be without the server secret.
//     Older plain hashes still work and are upgraded to v2 the first time the right PIN is entered.
//  2) Lockout: 5 wrong tries lock bill payments for 15 minutes (needs bill-pin-lockout.sql).
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MINUTES = 15;

async function hashPinStrong(pin: string, businessId: string): Promise<string> {
  const secret = (Deno.env.get("BILL_PIN_PEPPER") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "zeeshop") + "|" + businessId;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(pin));
  return "v2:" + Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function verifyBillPin(admin: any, businessId: string, stored: string, pin: string): Promise<boolean> {
  if (!pin || !stored) return false;
  if (stored.startsWith("v2:")) return safeEq(await hashPinStrong(pin, businessId), stored);
  if (!safeEq(await hashPin(pin), stored)) return false;                       // old plain SHA-256 hash
  await admin.from("businesses").update({ bill_payments_pin_hash: await hashPinStrong(pin, businessId) }).eq("id", businessId);   // upgrade in place
  return true;
}
type PinLock = { attempts: number; lockedUntil: number } | null;
async function getPinLock(admin: any, businessId: string): Promise<PinLock> {
  try {
    const { data, error } = await admin.from("businesses").select("bill_pin_failed_attempts, bill_pin_locked_until").eq("id", businessId).maybeSingle();
    if (error || !data) return null;                    // columns not added yet: lockout stays off
    return { attempts: Number(data.bill_pin_failed_attempts || 0), lockedUntil: data.bill_pin_locked_until ? Date.parse(data.bill_pin_locked_until) : 0 };
  } catch (_e) { return null; }
}
function pinLockedResponse(lock: PinLock): Response | null {
  if (lock && lock.lockedUntil > Date.now()) {
    const mins = Math.ceil((lock.lockedUntil - Date.now()) / 60000);
    return json({ error: `Too many wrong PIN attempts. Bill payments are locked for ${mins} more minute${mins === 1 ? "" : "s"}. The owner can reset the PIN with the emailed code.` }, 429);
  }
  return null;
}
// Count one wrong try; returns how many tries are left (0 = now locked).
async function registerPinFailure(admin: any, businessId: string, lock: PinLock): Promise<number> {
  if (!lock) return PIN_MAX_ATTEMPTS;                     // lockout not available: behave as before
  const attempts = lock.attempts + 1;
  if (attempts >= PIN_MAX_ATTEMPTS) {
    await admin.from("businesses").update({ bill_pin_failed_attempts: 0, bill_pin_locked_until: new Date(Date.now() + PIN_LOCK_MINUTES * 60000).toISOString() }).eq("id", businessId);
    return 0;
  }
  await admin.from("businesses").update({ bill_pin_failed_attempts: attempts }).eq("id", businessId);
  return PIN_MAX_ATTEMPTS - attempts;
}
async function clearPinFailures(admin: any, businessId: string, lock: PinLock) {
  if (lock && (lock.attempts > 0 || lock.lockedUntil)) {
    await admin.from("businesses").update({ bill_pin_failed_attempts: 0, bill_pin_locked_until: null }).eq("id", businessId);
  }
}
// The emailed 6-digit code that proves the owner is really them (used to set a new PIN and to remove the PIN).
async function consumeResetOtp(admin: any, businessId: string, otp: string): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  if (!/^\d{6}$/.test(otp)) return { ok: false, status: 400, message: "Enter the 6-digit code sent to your email." };
  const otpHash = await hashPin(otp);
  const { data: otpRow, error: otpErr } = await admin.from("bill_pin_reset_otp_codes")
    .select("id, expires_at, consumed_at").eq("business_id", businessId).eq("code_hash", otpHash)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (otpErr) return { ok: false, status: 500, message: otpErr.message };
  if (!otpRow || otpRow.consumed_at || new Date(otpRow.expires_at).getTime() < Date.now()) {
    return { ok: false, status: 403, message: "That code is invalid or has expired. Request a new one." };
  }
  await admin.from("bill_pin_reset_otp_codes").update({ consumed_at: new Date().toISOString() }).eq("id", otpRow.id);
  return { ok: true };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(supabaseUrl, serviceKey);

    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Not authenticated." }, 401);

    const { data: callerData, error: callerErr } = await admin.auth.getUser(token);
    if (callerErr || !callerData?.user) return json({ error: "Not authenticated." }, 401);

    // Every regular ZeeShop user (owner or staff) has an app_users row
    // keyed by auth_user_id — same lookup pattern as super-admin/index.ts.
    const { data: caller, error: callerRowErr } = await admin
      .from("app_users")
      .select("id, business_id, role, is_active, can_bill_payments, phone, email, first_name, last_name")
      .eq("auth_user_id", callerData.user.id)
      .maybeSingle();
    if (callerRowErr) return json({ error: callerRowErr.message }, 500);
    if (!caller) return json({ error: `Account not found. No app_users row has auth_user_id = ${callerData.user.id}. If this is a staff device-PIN login, that row's auth_user_id may never have been set — check that column for this user in Supabase.` }, 403);
    if (caller.is_active === false) return json({ error: "This account has been deactivated." }, 403);

    const isMaster = caller.role === "master";
    const canTransact = isMaster || (caller.role === "staff" && !!caller.can_bill_payments);
    if (!canTransact) return json({ error: "You don't have permission for bill payments." }, 403);

    const businessId = caller.business_id;
    if (!businessId) return json({ error: `Your account (app_users.id = ${caller.id}) has no business_id set — it isn't linked to a business on the server yet. This can happen if this account was created/updated locally and hasn't finished syncing. Try again once the device shows fully synced (check the sync status dot), or check that row's business_id directly in Supabase.` }, 404);
    const { data: biz, error: bizErr } = await admin
      .from("businesses")
      .select("id, name, currency, country, bill_wallet_balance, bill_payments_pin_hash, psa_account_reference, psa_account_number, psa_bank_name, psa_account_name, psa_status, psa_last_synced_at")
      .eq("id", businessId)
      .maybeSingle();
    if (bizErr) return json({ error: bizErr.message }, 500);
    if (!biz) return json({ error: `No business found with id = ${businessId} (from your app_users.business_id). That id doesn't match any row in businesses — check for a mismatch (e.g. a locally-generated id that never got the server-assigned one back) directly in Supabase.` }, 404);

    const { action, ...params } = await req.json();
    const currency = biz.currency || "NGN";

    // ---------- read-only reference/lookups ----------
    if (action === "my_wallet_summary") {
      // Older accounts were created before we saved the account name: ask Flutterwave for it ONCE, then keep it.
      let psaName: string | null = (biz as any).psa_account_name || null;
      if (!psaName && biz.psa_account_reference && FLW_SECRET_KEY) {
        try {
          const nr = await fetch(`https://api.flutterwave.com/v3/payout-subaccounts/${biz.psa_account_reference}`, { headers: { Authorization: `Bearer ${FLW_SECRET_KEY}` } });
          const nd = await nr.json().catch(() => null);
          const nm = nd?.data?.account_name ? String(nd.data.account_name) : "";
          if (nr.ok && nm) { psaName = nm; await admin.from("businesses").update({ psa_account_name: nm }).eq("id", businessId); }
        } catch (_e) { /* show no name rather than fail the screen */ }
      }
      // The shop name IS the account name. If the owner renamed the business, update the name on the Flutterwave account too.
      // (Flutterwave's update call needs the account's email and mobile number as well, so read them first and send them back.)
      const wantName = cleanPsaName(biz.name);
      if (biz.psa_account_reference && FLW_SECRET_KEY && psaName && psaName.trim().toLowerCase() !== wantName.toLowerCase()) {
        try {
          const ref = String(biz.psa_account_reference);
          const gr = await fetch(`https://api.flutterwave.com/v3/payout-subaccounts/${ref}`, { headers: { Authorization: `Bearer ${FLW_SECRET_KEY}` } });
          const gd = await gr.json().catch(() => null);
          const cur = gd?.data;
          if (gr.ok && cur?.email) {
            const body: Record<string, unknown> = { account_name: wantName, email: cur.email, country: "NG" };
            if (cur.mobilenumber) body.mobilenumber = cur.mobilenumber;
            const pr = await fetch(`https://api.flutterwave.com/v3/payout-subaccounts/${ref}`, {
              method: "PUT", headers: { Authorization: `Bearer ${FLW_SECRET_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
            });
            const pd = await pr.json().catch(() => null);
            if (pr.ok) {
              psaName = wantName;
              await admin.from("businesses").update({ psa_account_name: wantName }).eq("id", businessId);
              console.log("my_wallet_summary: account name updated to match the shop name:", wantName);
            } else {
              console.error("my_wallet_summary: Flutterwave refused the name update:", pr.status, JSON.stringify(pd)?.slice(0, 300));
            }
          } else {
            console.error("my_wallet_summary: could not read the account before renaming:", gr.status, JSON.stringify(gd)?.slice(0, 300));
          }
        } catch (e) { console.error("my_wallet_summary: account rename error:", (e as Error).message); }
      }
      return json({
        wallet_balance: Number(biz.bill_wallet_balance || 0), currency,
        psa_account_number: biz.psa_account_number || null, psa_bank_name: biz.psa_bank_name || null, psa_status: biz.psa_status || null,
        psa_account_name: psaName,
        // Added to electricity amounts so the screen can show ONE final total (never labelled as a fee).
        bill_fees: (await loadPricing(admin)).fees,
        bill_pin_set: !!biz.bill_payments_pin_hash,
      }, 200);
    }
    // ---------- read-only reference lists (live from BabsPay) ----------
    const listFail = (e: unknown) => json({ error: e instanceof Error ? e.message : "Could not reach the provider." }, 502);
    if (action === "data_plans") {
      try {
        const plans = await loadDataPlans();
        const list = plans.sort((a, b) => a.network - b.network || a.days - b.days || a.cost - b.cost).map((p) => ({
          id: p.id, network: p.network, network_name: p.network_name, plan_name: p.name, size: p.size,
          validity: p.validity, amount: p.cost, plantype: p.plantype, days: p.days,
        }));
        return json({ plans: withDisplayPrice(list, "data", await loadPricing(admin)) }, 200);
      } catch (e) { return listFail(e); }
    }
    if (action === "cable_plans") {
      try {
        const plans = await loadCablePlans();
        const list = plans.map((p) => ({ id: p.id, provider: p.provider, plan_name: p.name, name: p.name, amount: p.cost }));
        return json({ plans: withDisplayPrice(list, "cable", await loadPricing(admin)) }, 200);
      } catch (e) { return listFail(e); }
    }
    if (action === "electricity_providers") {
      try {
        const list = (await loadDiscos()).map((d) => ({ code: d.slug, name: d.name, min_amount: Math.max(d.min, MIN_AMOUNT.electricity), service_charge: 0, service_charge_type: "fixed" }));
        return json({ providers: list }, 200);
      } catch (e) { return listFail(e); }
    }
    // Exam PINs: BabsPay's documentation gives no price list for them, so this stays switched off until it does.
    if (action === "result_checker_prices") return json({ prices: [] }, 200);
    if (action === "betting_billers") {
      try {
        const list = await loadBetPlatforms();
        // Logos uploaded in Super Admin are used for each platform.
        const { data: logoRows } = await admin.from("betting_logos").select("biller_code, image_url");
        const managed: Record<string, string> = {};
        for (const r of (logoRows || []) as any[]) managed[String(r.biller_code).toLowerCase()] = r.image_url;
        return json({ billers: list.map((b) => ({ code: b.code, name: b.name, min_amount: b.min, max_amount: b.max || null, logo_url: managed[b.code.toLowerCase()] || null })) }, 200);
      } catch (e) { return listFail(e); }
    }

    // ---------- verify-before-charge steps (free lookups; no money moves) ----------
    if (action === "cable_verify") {
      const { cable_name, card_no } = params as { cable_name: string; card_no: string };
      if (!cable_name || !card_no) return json({ error: "Missing cable_name or card_no." }, 400);
      try {
        const data = await babs("POST", EP.CABLE_VERIFY, { provider: await cableProviderValue(cable_name), iuc: String(card_no).trim() });
        return json({ customer_name: String(data?.name || "") || extractCustomerName(data), upstream_message: extractUpstreamMessage(data), raw: data }, 200);
      } catch (e) { return json({ error: e instanceof Error ? e.message : "Could not verify this card." }, 502); }
    }
    if (action === "electricity_verify") {
      const { company, meter_no, meter_type } = params as { company: string; meter_no: string; meter_type: string };
      if (!company || !meter_no || !meter_type) return json({ error: "Missing company, meter_no, or meter_type." }, 400);
      try {
        const disco = await findDisco(company);
        const data = await babs("POST", EP.METER_VERIFY, { provider: discoValue(disco), meter_number: String(meter_no).trim(), meter_type });
        return json({
          customer_name: extractCustomerName(data), upstream_message: extractUpstreamMessage(data), raw: data,
          customer_address: deepFindString(data, ["address", "customer_address", "customeraddress", "meter_address", "service_address"]) || null,
        }, 200);
      } catch (e) { return json({ error: e instanceof Error ? e.message : "Could not verify this meter." }, 502); }
    }
    if (action === "betting_validate") {
      const { biller_code, customer_id } = params as { biller_code: string; customer_id: string };
      if (!biller_code || !customer_id) return json({ error: "Missing biller_code or customer_id." }, 400);
      try {
        const platform = (await loadBetPlatforms()).find((p) => p.code === String(biller_code));
        if (!platform) return json({ error: "That betting platform isn't available right now." }, 404);
        const data = await babs("POST", EP.BETTING_VALIDATE, { platform: platform.code, customer_id: String(customer_id).trim() });
        const name = extractCustomerName(data);
        // BabsPay gives no validation reference; the app expects one, so a plain timestamp stands in for it.
        return json({ customer_name: name || "Verified account", validation_reference: `bp-${Date.now()}`, min_amount: platform.min, max_amount: platform.max || null, raw: data }, 200);
      } catch (e) { return json({ error: e instanceof Error ? e.message : "Couldn't validate this customer ID. Check it and try again." }, 502); }
    }

    if (action === "identity_services") {
      if (!isMaster) return json({ error: "Only the business owner can run identity checks." }, 403);
      const pricing = await loadPricing(admin);
      const live = await identityFees();
      return json({ services: IDENTITY_SERVICES.map((sv) => {
        const cost = identityCost(sv, live);
        return { code: sv.code, group: sv.group, label: sv.label, hint: sv.hint, input_label: sv.input, input_len: sv.len, input_kind: sv.kind, available: cost !== null, price: cost === null ? null : computeSalePrice("identity", cost, pricing) };
      }) }, 200);
    }

    // ---- Saved numbers / codes (beneficiaries): kept per business on the server so they survive logout and follow the person to any phone.
    if (action === "ben_list") {
      const { data, error } = await admin.from("bill_beneficiaries").select("type, value, label, last_used")
        .eq("business_id", businessId).order("last_used", { ascending: false }).limit(300);
      if (error) return json({ error: error.message }, 500);
      return json({ items: data || [] }, 200);
    }
    if (action === "ben_save" || action === "ben_remove") {
      const type = String(params.type || "").trim();
      const value = String(params.value || "").trim();
      if (!["phone", "card", "meter", "bet"].includes(type) || !value || value.length > 64) {
        return json({ error: "Invalid saved number." }, 400);
      }
      if (action === "ben_remove") {
        const { error } = await admin.from("bill_beneficiaries").delete().eq("business_id", businessId).eq("type", type).eq("value", value);
        if (error) return json({ error: error.message }, 500);
        return json({ ok: true }, 200);
      }
      const label = String(params.label || "").trim().slice(0, 120);
      const { error } = await admin.from("bill_beneficiaries").upsert(
        { business_id: businessId, type, value, label, last_used: new Date().toISOString() },
        { onConflict: "business_id,type,value" },
      );
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true }, 200);
    }

    if (action === "list_transactions") {
      const { data: txs, error } = await admin
        .from("bill_transactions")
        .select("*")
        .eq("business_id", businessId)
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) return json({ error: error.message }, 500);
      // Wallet funding credits, so "History" shows money coming in as well as going out. If this lookup fails for
      // any reason the purchases still load — it never breaks the list.
      let topups: unknown[] = [];
      const topSelect = (cols: string) => admin.from("wallet_topups").select(cols)
        .eq("business_id", businessId).order("created_at", { ascending: false }).limit(50);
      let { data: tops, error: topErr } = await topSelect("id, amount, gross_amount, fee, provider_reference, status, created_at, sender_name, sender_bank, sender_account, narration");
      if (topErr) {   // sender columns not added yet — fall back so funding rows never disappear from History
        ({ data: tops, error: topErr } = await topSelect("id, amount, gross_amount, fee, provider_reference, status, created_at"));
      }
      if (!topErr) topups = tops || [];
      else console.warn("list_transactions: wallet_topups lookup skipped:", topErr.message);
      return json({ transactions: txs || [], topups }, 200);
    }

    // BabsPay has no way to re-check an order, so this only reports what we hold. A person settles unclear orders
    // from Super Admin after looking at BabsPay's own history (see the resolve action in super-admin).
    if (action === "requery" || action === "betting_requery") {
      const txId = params.transaction_id;
      if (!txId) return json({ error: "Missing transaction_id" }, 400);
      const { data: txRow } = await admin.from("bill_transactions").select("id, status, bigisub_tranx_id, bigisub_response").eq("id", txId).eq("business_id", businessId).maybeSingle();
      if (!txRow) return json({ error: "Transaction not found." }, 404);
      return json({
        status: txRow.status, raw: txRow.bigisub_response || {},
        message: txRow.status === "pending" ? "This order is still being checked. You will see its final result here once it is confirmed." : undefined,
      }, 200);
    }
    // This app doesn't support per-business reseller pricing (markup, flat
    // fees, or per-plan price overrides) — every business is charged
    // exactly what Bigisub costs, plus the platform's own invisible cut
    // (see the per-service PlatformPricing type / computeSalePrice below). The
    // set_markup / set_flat_fee / list_price_overrides / set_price_override
    // / delete_price_override actions that used to live here have been
    // removed along with the "Your markup" and "Manage Prices" screens on
    // the client — this app is built for end users, not resellers.

    // One shared PIN, set by the owner, required before every purchase
    // once set. Never stored as plaintext — only its SHA-256 hash, which
    // is all that's needed to verify a later attempt without being able
    // to recover the original PIN from the database.
    if (action === "set_bill_pin") {
      if (!isMaster) return json({ error: "Only the business owner can set the Bill Payments PIN." }, 403);
      const pin = String(params.pin || "");
      if (!/^\d{4}$/.test(pin)) return json({ error: "PIN must be exactly 4 digits." }, 400);
      // A PIN already exists — require the emailed code before overwriting it (also what makes a forgotten PIN recoverable).
      // Wrong codes count toward the same lockout as wrong PINs, so the 6-digit code cannot be guessed either.
      const lock = await getPinLock(admin, businessId);
      if (biz.bill_payments_pin_hash) {
        const locked = pinLockedResponse(lock); if (locked) return locked;
        const check = await consumeResetOtp(admin, businessId, String(params.otp || ""));
        if (!check.ok) {
          if (check.status === 403) await registerPinFailure(admin, businessId, lock);
          return json({ error: check.message }, check.status);
        }
      }
      const hash = await hashPinStrong(pin, businessId);
      const { error } = await admin.from("businesses").update({ bill_payments_pin_hash: hash }).eq("id", businessId);
      if (error) return json({ error: error.message }, 500);
      await clearPinFailures(admin, businessId, lock);
      return json({ ok: true }, 200);
    }
    if (action === "clear_bill_pin") {
      if (!isMaster) return json({ error: "Only the business owner can remove the Bill Payments PIN." }, 403);
      // Removing the PIN is as sensitive as changing it, so it needs the same emailed code.
      if (biz.bill_payments_pin_hash) {
        const lock = await getPinLock(admin, businessId);
        const locked = pinLockedResponse(lock); if (locked) return locked;
        const check = await consumeResetOtp(admin, businessId, String(params.otp || ""));
        if (!check.ok) {
          if (check.status === 403) await registerPinFailure(admin, businessId, lock);
          return json({ error: check.message }, check.status);
        }
      }
      const { error } = await admin.from("businesses").update({ bill_payments_pin_hash: null }).eq("id", businessId);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true }, 200);
    }

    const PURCHASE_ACTIONS = [
      "airtime_purchase", "data_purchase", "cable_purchase", "electricity_pay",
      "betting_fund", "identity_run",
    ];
    if (PURCHASE_ACTIONS.includes(action)) {
      // Enforced once here, centrally, rather than duplicated inside each
      // of the 8 branches in handlePurchase — every purchase goes through
      // this one gate. If no PIN has ever been set for this business,
      // purchases proceed exactly as before (this is opt-in, not forced
      // on existing installs); once a PIN exists, it's required every time.
      if (biz.bill_payments_pin_hash) {
        const lock = await getPinLock(admin, businessId);
        const locked = pinLockedResponse(lock); if (locked) return locked;
        const suppliedPin = String(params.bill_pin || "");
        if (!(await verifyBillPin(admin, businessId, biz.bill_payments_pin_hash, suppliedPin))) {
          const left = await registerPinFailure(admin, businessId, lock);
          return json({ error: left === 0 && lock
            ? `Too many wrong PIN attempts. Bill payments are locked for ${PIN_LOCK_MINUTES} minutes.`
            : (lock ? `Incorrect Bill Payments PIN. ${left} attempt${left === 1 ? "" : "s"} left.` : "Incorrect Bill Payments PIN.") }, left === 0 && lock ? 429 : 403);
        }
        await clearPinFailures(admin, businessId, lock);
      }
      const pricing = await loadPricing(admin);
      if (action === "identity_run") {
        // Identity lookups return personal data, so only the business OWNER may run them.
        if (!isMaster) return json({ error: "Only the business owner can run identity checks." }, 403);
        return await handleIdentity(admin, params, businessId, biz, pricing, caller.id);
      }
      return await handlePurchase(admin, action, params, businessId, biz, pricing, caller.id, { email: caller.email || callerData.user.email || null, name: caller.first_name || "" });
    }

    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Unexpected error" }, 500);
  }
});

// Platform pricing — the ONLY margin the platform earns. Each VTU service has
// its own switch, managed from Super Admin → Platform Pricing (table
// vtu_service_fees): fee ON/OFF, a flat ₦ amount or a percentage, and the value.
// The person only ever sees ONE final price — never a fee line.
type FeeRule = { enabled: boolean; fee_type: "flat" | "percent"; fee_value: number };
type PlatformPricing = { fees: Record<string, FeeRule> };
const VTU_SERVICES = ["airtime", "data", "cable", "electricity", "betting", "identity"];

async function loadPricing(admin: ReturnType<typeof createClient>): Promise<PlatformPricing> {
  const fees: Record<string, FeeRule> = {};
  const { data: rows, error } = await admin.from("vtu_service_fees").select("service, enabled, fee_type, fee_value");
  if (!error && Array.isArray(rows) && rows.length > 0) {
    for (const r of rows as any[]) fees[r.service] = { enabled: !!r.enabled, fee_type: r.fee_type === "percent" ? "percent" : "flat", fee_value: Number(r.fee_value) || 0 };
  } else {
    // Table not created yet: fall back to the earlier two settings so nothing breaks.
    const { data } = await admin.from("platform_settings").select("data_markup_percent, utility_flat_fee").eq("id", 1).maybeSingle();
    const flat = data?.utility_flat_fee === undefined || data?.utility_flat_fee === null ? 50 : Number(data.utility_flat_fee);
    const pct = Number(data?.data_markup_percent || 0);
    fees.data = { enabled: pct > 0, fee_type: "percent", fee_value: pct };
    for (const sv of ["cable", "electricity"]) fees[sv] = { enabled: flat > 0, fee_type: "flat", fee_value: flat };
  }
  return { fees };
}

// Every price the person sees or pays is a WHOLE naira, rounded UP (never
// ₦26.75). The same function builds the shown price and the charged price,
// so they can never differ.
const wholeNaira = (n: number) => Math.ceil(Math.round(n * 100) / 100);
// `quantity` matters for Result Checker and Spectranet, where a flat amount is
// per unit (so the per-unit display_price × quantity always equals the real charge).
function computeSalePrice(pricingService: string, costPrice: number, pricing: PlatformPricing, quantity = 1): number {
  const f = pricing.fees[pricingService];
  if (!f || !f.enabled || !(f.fee_value > 0)) return wholeNaira(costPrice);
  if (f.fee_type === "percent") return wholeNaira(costPrice * (1 + f.fee_value / 100));
  const units = 1;
  return wholeNaira(costPrice + f.fee_value * units);
}

// Adds `display_price` (the single final total the person pays) to each item
// of a plan list, so the app never shows Bigisub's raw cost while the wallet
// is charged more. Spectranet's own `charges` are part of its cost.
function withDisplayPrice(items: any[], pricingService: string, pricing: PlatformPricing): any[] {
  return items.map((it) => {
    const base = Number(it?.amount ?? it?.price ?? it?.plan_price ?? it?.plan_amount);
    if (!Number.isFinite(base)) return it;
    const charges = 0;
    return { ...it, display_price: computeSalePrice(pricingService, base + charges, pricing) };
  });
}

// Smallest amount each service accepts.
const MIN_AMOUNT: Record<string, number> = { airtime: 50, electricity: 500, betting: 1 };

async function handlePurchase(
  admin: ReturnType<typeof createClient>,
  action: string,
  params: Record<string, unknown>,
  businessId: string,
  biz: { bill_wallet_balance: number | null },
  pricing: PlatformPricing,
  userId: string,
  buyer: { email: string | null; name: string } = { email: null, name: "" },
) {
  let planName = "";       // for the email receipt only
  let providerName = "";   // network / cable provider / disco / betting platform — receipt only
  let meterType = "";
  let customerNameForReceipt = "";
  let customerPhoneForReceipt = "";
  let customerAddressForReceipt = "";
  let serviceLabel = "";
  let recipient = "";
  let estimatedCost = 0;   // always a verified amount from BabsPay's own list (or the amount typed for airtime/electricity/betting)
  let pricingService = ""; // which pricing engine applies — see computeSalePrice
  const quantity = 1;
  let providerCall: (ref: string) => Promise<CallResult>;

  const bad = (msg: string, status = 400) => json({ error: msg }, status);

  try {
    if (action === "airtime_purchase") {
      const { network, phone_number, amount } = params as { network: number; phone_number: string; amount: number };
      const phone = normPhone(phone_number);
      if (!network || !phone_number || !amount) return bad("Missing network, phone_number, or amount.");
      if (!phone) return bad("Enter a valid 11-digit phone number.");
      if (!NETWORK_NAMES[String(network)]) return bad("Choose a network.");
      if (!Number.isFinite(Number(amount)) || Number(amount) < MIN_AMOUNT.airtime) return bad(`The minimum airtime purchase is ₦${MIN_AMOUNT.airtime}.`);
      serviceLabel = ((NETWORK_NAMES[String(network)] || "") + " Airtime").trim(); recipient = phone; estimatedCost = Math.round(Number(amount)); pricingService = "airtime";
      providerName = NETWORK_NAMES[String(network)] || ""; planName = `₦${estimatedCost.toLocaleString()} airtime`;
      providerCall = (ref) => babsPurchase(EP.AIRTIME, { network: Number(network), amount: estimatedCost, phone, ref });

    } else if (action === "data_purchase") {
      const { network, phone_number, plan } = params as { network: number; phone_number: string; plan: number | string };
      const phone = normPhone(phone_number);
      if (!network || !phone_number || !plan) return bad("Missing network, phone_number, or plan.");
      if (!phone) return bad("Enter a valid 11-digit phone number.");
      // Only a plan id comes from the app. Its real price is read from BabsPay's own list right now — never trusted from the app.
      const found = await findDataPlan(plan, Number(network));
      if (!found) return bad("That plan is no longer available. Please reload the plans and choose again.", 409);
      serviceLabel = ((NETWORK_NAMES[String(network)] || "") + " Data").trim(); recipient = phone; pricingService = "data";
      estimatedCost = found.cost; providerName = found.network_name; planName = `${found.size} · ${found.validity}`;
      providerCall = (ref) => babsPurchase(EP.DATA_PURCHASE, { network: Number(network), plan_id: USE_CODES ? found.code : found.id, phone, ref });

    } else if (action === "cable_purchase") {
      const { cable_type, card_no, phone_number, customer_name, plan_id } = params as { cable_type: string; card_no: string; phone_number: string; customer_name: string; plan_id?: string | number };
      const phone = normPhone(phone_number);
      if (!cable_type || !card_no || !phone_number || !customer_name || plan_id == null) return bad("Missing cable_type, card_no, phone_number, plan, or customer_name (verify the card first).");
      if (!phone) return bad("Enter a valid 11-digit phone number.");
      const plans = await loadCablePlans();
      const cat = plans.find((p) => p.id === String(plan_id) && p.provider === String(cable_type).toLowerCase());
      if (!cat) return bad("That package is no longer available. Please reload the packages and choose again.", 409);
      const prov = await cableProviderValue(cable_type);
      serviceLabel = "Cable TV"; recipient = String(card_no).trim(); estimatedCost = cat.cost; pricingService = "cable";
      providerName = String(cable_type).toUpperCase(); customerNameForReceipt = String(customer_name); planName = cat.name;
      providerCall = (ref) => babsPurchase(EP.CABLE_PURCHASE, { provider: prov, iuc: recipient, plan_id: cat.code || cat.id, phone, ref });

    } else if (action === "electricity_pay") {
      const { company, meter_no, meter_type, phone_number, amount, customer_name, customer_address } = params as { company: string; meter_no: string; meter_type: string; phone_number: string; amount: number; customer_name: string; customer_address?: string };
      const phone = normPhone(phone_number);
      if (!company || !meter_no || !meter_type || !phone_number || !amount || !customer_name) return bad("Missing company, meter_no, meter_type, phone_number, amount, or customer_name (verify the meter first).");
      if (!phone) return bad("Enter a valid 11-digit phone number.");
      if (!["prepaid", "postpaid"].includes(String(meter_type))) return bad("Choose prepaid or postpaid.");
      const disco = await findDisco(company);
      const minAmt = Math.max(MIN_AMOUNT.electricity, disco.min);
      if (!Number.isFinite(Number(amount)) || Number(amount) < minAmt) return bad(`The minimum for ${disco.name} is ₦${minAmt.toLocaleString()}.`);
      serviceLabel = "Electricity"; recipient = String(meter_no).trim(); estimatedCost = Math.round(Number(amount)); pricingService = "electricity";
      providerName = disco.name; meterType = String(meter_type); customerNameForReceipt = String(customer_name);
      customerPhoneForReceipt = phone; customerAddressForReceipt = String(customer_address || "").slice(0, 200);
      providerCall = (ref) => babsPurchase(EP.ELECTRICITY_PAY, { provider: discoValue(disco), meter_number: recipient, meter_type: meterType, amount: estimatedCost, phone, ref });

    } else if (action === "betting_fund") {
      const { biller_code, customer_id, customer_name, amount } = params as { biller_code: string; customer_id: string; customer_name: string; amount: number };
      if (!biller_code || !customer_id || !customer_name || !amount) return bad("Missing biller_code, customer_id, customer_name, or amount (validate the account first).");
      const platform = (await loadBetPlatforms()).find((p) => p.code === String(biller_code));
      if (!platform) return bad("That betting platform isn't available right now.", 409);
      const amt = Math.round(Number(amount));
      if (!Number.isFinite(amt) || amt < Math.max(MIN_AMOUNT.betting, platform.min)) return bad(`The minimum for ${platform.name} is ₦${Math.max(MIN_AMOUNT.betting, platform.min).toLocaleString()}.`);
      if (platform.max && amt > platform.max) return bad(`The maximum for ${platform.name} is ₦${platform.max.toLocaleString()}.`);
      serviceLabel = "Betting Wallet"; recipient = String(customer_id).trim(); estimatedCost = amt; pricingService = "betting";
      providerName = platform.name; customerNameForReceipt = String(customer_name);
      providerCall = (ref) => babsPurchase(EP.BETTING_FUND, { platform: platform.code, customer_id: recipient, amount: amt, reference: ref });

    } else {
      return bad("This service isn't available.");
    }
  } catch (e) {
    // The price/provider lookup failed BEFORE any money moved, so nothing is held and nothing is lost.
    return json({ error: e instanceof Error ? e.message : "Could not check this purchase right now. Please try again in a moment." }, 502);
  }

  const preCheckBalance = Number(biz.bill_wallet_balance || 0);
  const estimatedSale = computeSalePrice(pricingService, estimatedCost, pricing, quantity);
  if (preCheckBalance < estimatedSale) return json({ error: "Insufficient Bill Wallet balance. Please top up." }, 400);

  // ---- Idempotency: reserve a row BEFORE calling the provider, keyed on the app's per-attempt reference, so a retry
  // after a timeout — or an accidental double-tap — can't result in two real purchases. A unique index on
  // (business_id, client_ref) is what enforces this: if two requests race, only one wins the insert; the other is
  // sent to read the first one's result instead of buying again.
  const clientRef = (params.client_ref as string | undefined) || null;
  const serviceKey = action.replace("_purchase", "").replace("_pay", "").replace("_fund", "").replace("_topup", "");
  let txId = crypto.randomUUID();

  if (clientRef) {
    const { error: reserveErr } = await admin.from("bill_transactions").insert({
      id: txId, business_id: businessId, user_id: userId, service: serviceKey,
      service_label: serviceLabel, recipient, cost_price: estimatedCost, sale_price: 0,
      status: "pending", client_ref: clientRef,
    });
    if (reserveErr) {
      const { data: existing } = await admin.from("bill_transactions").select("*").eq("business_id", businessId).eq("client_ref", clientRef).maybeSingle();
      if (existing) {
        const { data: freshBiz } = await admin.from("businesses").select("bill_wallet_balance").eq("id", businessId).maybeSingle();
        return json({
          ok: existing.status !== "failed", wallet_balance: Number(freshBiz?.bill_wallet_balance || preCheckBalance),
          status: existing.status, token: existing.bigisub_response?.token || null,
          pins: existing.bigisub_response?.pins || null, bigisub_response: existing.bigisub_response, replayed: true,
        }, 200);
      }
      txId = crypto.randomUUID();
    }
  }
  const providerRef = "ZS" + txId.replace(/-/g, "").slice(0, 24);   // our unique reference, also visible in BabsPay's history

  // ---- TAKE THE MONEY FIRST (atomic). The database removes the amount in one step and refuses if the balance is not
  // enough, so two purchases fired at the same instant can't both pass. If the purchase clearly fails, we give it back.
  const { data: reservedBal, error: reserveBalErr } = await admin.rpc("reserve_bill_wallet", { p_business_id: String(businessId), p_amount: estimatedSale });
  if (reserveBalErr && /SPEND_LIMIT/.test(reserveBalErr.message || "")) {
    const msg = String(reserveBalErr.message).replace(/^.*SPEND_LIMIT:\s*/s, "") + " Please try again tomorrow, or contact support to raise your limit.";
    const f = { status: "failed", cost_price: 0, sale_price: 0, bigisub_response: { error: msg } };
    if (clientRef) await admin.from("bill_transactions").update(f).eq("id", txId);
    return json({ error: msg }, 400);
  }
  if (reserveBalErr) {
    const f = { status: "failed", cost_price: 0, sale_price: 0, bigisub_response: { error: "Could not check the wallet." } };
    if (clientRef) await admin.from("bill_transactions").update(f).eq("id", txId);
    return json({ error: "Could not check your Bill Wallet right now. Please try again in a moment." }, 503);
  }
  if (reservedBal === null || reservedBal === undefined) {
    const f = { status: "failed", cost_price: 0, sale_price: 0, bigisub_response: { error: "Insufficient Bill Wallet balance" } };
    if (clientRef) await admin.from("bill_transactions").update(f).eq("id", txId);
    return json({ error: "Insufficient Bill Wallet balance. Please top up." }, 400);
  }
  let walletHeld = true;
  const giveBack = async () => {
    if (!walletHeld) return; walletHeld = false;
    const { error: gbErr } = await admin.rpc("increment_bill_wallet", { p_business_id: String(businessId), p_amount: estimatedSale });
    await admin.rpc("release_wallet_spend", { p_business_id: String(businessId), p_amount: estimatedSale });
    if (gbErr) console.error("WALLET GIVE-BACK FAILED for business", businessId, "amount", estimatedSale, gbErr.message);
  };

  const res = await providerCall(providerRef);     // never throws: an unclear answer comes back as "pending"
  const status = res.outcome;                      // "success" | "failed" | "pending"
  const providerBody = res.data;
  const payload = inner(providerBody);
  const providerTxId = extractTranxId(providerBody) || providerRef;
  // Keep our own reference inside the stored reply so a person can always find the order in BabsPay's history.
  const storedReply = { ...(providerBody && typeof providerBody === "object" ? providerBody : {}), our_reference: providerRef };

  // CLEAR refusal from BabsPay: nothing was bought, so the customer's money goes back.
  if (status === "failed") {
    await giveBack();
    const failFields = { cost_price: 0, sale_price: 0, status: "failed", bigisub_tranx_id: providerRef, bigisub_response: storedReply };
    if (clientRef) await admin.from("bill_transactions").update(failFields).eq("id", txId);
    else await admin.from("bill_transactions").insert({ id: txId, business_id: businessId, user_id: userId, service: serviceKey, service_label: serviceLabel, recipient, ...failFields });
    return json({ error: `${res.message || "The purchase didn't go through."} You were not charged.`, status: "failed" }, 502);
  }

  // Success OR unclear: the money stays taken. An unclear order is recorded as "pending" and a person checks it.
  const costPrice = extractCost(providerBody, estimatedCost);
  const salePrice = estimatedSale;
  let newBalance = Number(reservedBal);
  { const { data: fb } = await admin.from("businesses").select("bill_wallet_balance").eq("id", businessId).maybeSingle();
    if (fb && fb.bill_wallet_balance !== null && fb.bill_wallet_balance !== undefined) newBalance = Number(fb.bill_wallet_balance); }

  const finalFields = { cost_price: costPrice, sale_price: salePrice, status, bigisub_tranx_id: status === "success" ? providerTxId : providerRef, bigisub_response: storedReply };
  if (clientRef) await admin.from("bill_transactions").update(finalFields).eq("id", txId);
  else await admin.from("bill_transactions").insert({ id: txId, business_id: businessId, user_id: userId, service: serviceKey, service_label: serviceLabel, recipient, ...finalFields });

  // Receipt email — only for a purchase that actually succeeded. Never blocks the response.
  // No receipt email for airtime and data: the phone network already sends its own SMS, and the sale is in History.
  if (status === "success" && serviceKey !== "airtime" && serviceKey !== "data") {
    fireEmail(receiptPayload(serviceKey, {
      to: buyer.email, name: buyer.name, serviceLabel, recipient, amount: salePrice, reference: String(providerTxId || txId), newBalance,
      provider: providerName, planName, meterType, customerName: customerNameForReceipt,
      customerPhone: customerPhoneForReceipt, customerAddress: customerAddressForReceipt, txId: String(txId),
      token: payload?.token || "", units: deepFindAny(providerBody, ["units", "unit", "kwh", "token_units", "total_units"]),
    }));
  }

  return json({
    ok: true, wallet_balance: newBalance, status, charged: salePrice, token: payload?.token || null,
    pins: payload?.pins || null, bigisub_response: storedReply,
    message: status === "pending" ? "Your order is being confirmed. Your money is held safely, and the final result will show in your history." : undefined,
  }, 200);
}

// ---------------------------------------------------------------------------
// Identity checks (NIN / BVN / slips / TIN / phone search). Results contain personal data, so: owner only, Bill PIN,
// the person must confirm consent, and the RESULT IS NEVER STORED — it is shown once. Only a masked record is kept.
// ---------------------------------------------------------------------------
type IdSvc = { code: string; group: string; label: string; hint: string; input: string; len: number; kind: "digits" | "text"; path: string; field: string; extra?: Record<string, unknown>; fixed?: number };
const IDENTITY_SERVICES: IdSvc[] = [
  { code: "nin_lookup", group: "NIN", label: "NIN lookup", hint: "Name, date of birth, phone and address from a NIN", input: "11-digit NIN", len: 11, kind: "digits", path: "/api/verify_nin", field: "nin", fixed: 150 },
  { code: "nin_phone", group: "NIN", label: "NIN from phone number", hint: "Find the NIN record linked to a phone number", input: "11-digit phone number", len: 11, kind: "digits", path: "/api/identity_verify", field: "query_value", extra: { service_code: "nin_phone" } },
  { code: "bvn_lookup", group: "BVN", label: "BVN lookup", hint: "Name, date of birth and phone from a BVN", input: "11-digit BVN", len: 11, kind: "digits", path: "/api/verify_bvn", field: "bvn", fixed: 150 },
  { code: "bvn_phone", group: "BVN", label: "BVN from phone number", hint: "Find the BVN record linked to a phone number", input: "11-digit phone number", len: 11, kind: "digits", path: "/api/identity_verify", field: "query_value", extra: { service_code: "bvn_phone" } },
  { code: "slip_info", group: "NIN slip", label: "NIN information slip", hint: "Basic NIN data only", input: "11-digit NIN", len: 11, kind: "digits", path: "/api/nin_slip", field: "nin", extra: { slip_type: "info" }, fixed: 150 },
  { code: "slip_regular", group: "NIN slip", label: "NIN regular slip", hint: "Standard printable slip", input: "11-digit NIN", len: 11, kind: "digits", path: "/api/nin_slip", field: "nin", extra: { slip_type: "regular" }, fixed: 500 },
  { code: "slip_standard", group: "NIN slip", label: "NIN standard slip", hint: "Enhanced slip with more details", input: "11-digit NIN", len: 11, kind: "digits", path: "/api/nin_slip", field: "nin", extra: { slip_type: "standard" }, fixed: 1500 },
  { code: "slip_premium", group: "NIN slip", label: "NIN premium slip", hint: "Full official slip", input: "11-digit NIN", len: 11, kind: "digits", path: "/api/nin_slip", field: "nin", extra: { slip_type: "premium" }, fixed: 3000 },
  { code: "phone_tin", group: "Tax ID (TIN)", label: "TIN from phone number", hint: "Find a tax ID with a phone number", input: "11-digit phone number", len: 11, kind: "digits", path: "/api/identity_verify", field: "query_value", extra: { service_code: "phone_tin" } },
  { code: "nin_tin", group: "Tax ID (TIN)", label: "TIN from NIN", hint: "Find a tax ID with a NIN", input: "11-digit NIN", len: 11, kind: "digits", path: "/api/identity_verify", field: "query_value", extra: { service_code: "nin_tin" } },
  { code: "cac_tin", group: "Tax ID (TIN)", label: "TIN from CAC number", hint: "Find a company's tax ID (e.g. RC123456)", input: "CAC number, e.g. RC123456", len: 0, kind: "text", path: "/api/identity_verify", field: "query_value", extra: { service_code: "cac_tin" } },
  { code: "phone_search", group: "Phone", label: "Phone number search", hint: "Network and owner details for a phone number", input: "11-digit phone number", len: 11, kind: "digits", path: "/api/identity_verify", field: "query_value", extra: { service_code: "phone_search" } },
];
// BabsPay's live price list for the identity_verify services; we never guess a price that isn't published.
async function identityFees(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  try {
    const raw = await babs("GET", "/api/identity_services");
    // The list may be an array, or { services: [...] }, or an object keyed by service code.
    const d = raw?.data;
    const entries: [string, any][] = [];
    const arr = Array.isArray(d) ? d : (Array.isArray(d?.services) ? d.services : (Array.isArray(raw?.services) ? raw.services : null));
    if (arr) for (const it of arr) entries.push([String(it?.service_code ?? it?.code ?? it?.slug ?? it?.key ?? it?.id ?? ""), it]);
    else if (d && typeof d === "object") for (const [k, v] of Object.entries(d)) entries.push([k, v]);
    for (const [k, it] of entries) {
      const code = String(k).toLowerCase().trim();
      const fee = Number(typeof it === "number" ? it : (it?.fee ?? it?.price ?? it?.amount ?? it?.cost ?? it?.charge ?? it?.service_fee ?? it?.user_price));
      if (code && Number.isFinite(fee) && fee > 0) out[code] = fee;
    }
  } catch (_e) { /* leave empty: those services show as unavailable */ }
  return out;
}
function identityCost(sv: IdSvc, live: Record<string, number>): number | null {
  if (sv.fixed) return sv.fixed;
  const code = String((sv.extra as any)?.service_code || "");
  return live[code] ?? null;
}
const maskTail = (v: string) => (v.length <= 4 ? "****" : "*".repeat(Math.max(0, v.length - 4)) + v.slice(-4));

async function handleIdentity(
  admin: ReturnType<typeof createClient>, params: Record<string, unknown>, businessId: string,
  biz: { bill_wallet_balance: number | null }, pricing: PlatformPricing, userId: string,
) {
  const sv = IDENTITY_SERVICES.find((x) => x.code === String(params.service || ""));
  if (!sv) return json({ error: "Choose a service." }, 400);
  if (params.consent !== true) return json({ error: "You must confirm that the person gave you permission to check their details." }, 400);
  const value = String(params.query_value || "").trim();
  if (sv.kind === "digits" ? !new RegExp(`^\\d{${sv.len}}$`).test(value) : !/^[A-Za-z]{2}\s?\d{3,12}$/.test(value)) return json({ error: `Enter a valid ${sv.input}.` }, 400);
  const cost = identityCost(sv, await identityFees());
  if (cost === null) return json({ error: "This service's price isn't available right now. Please try again later." }, 503);
  const sale = computeSalePrice("identity", cost, pricing);
  if (Number(biz.bill_wallet_balance || 0) < sale) return json({ error: "Insufficient Bill Wallet balance. Please top up." }, 400);

  const clientRef = (params.client_ref as string | undefined) || null;
  const txId = crypto.randomUUID();
  const label = sv.label; const recipient = maskTail(value);
  if (clientRef) {
    const { error: dup } = await admin.from("bill_transactions").insert({ id: txId, business_id: businessId, user_id: userId, service: "identity", service_label: label, recipient, cost_price: cost, sale_price: 0, status: "pending", client_ref: clientRef });
    if (dup) return json({ error: "This check was already submitted. Look in your history, or start a new check." }, 409);
  }
  const { data: reserved, error: rErr } = await admin.rpc("reserve_bill_wallet", { p_business_id: String(businessId), p_amount: sale });
  const fail = async (msg: string, code: number) => { if (clientRef) await admin.from("bill_transactions").update({ status: "failed", cost_price: 0, sale_price: 0, bigisub_response: { error: msg } }).eq("id", txId); return json({ error: msg }, code); };
  if (rErr && /SPEND_LIMIT/.test(rErr.message || "")) return await fail(String(rErr.message).replace(/^.*SPEND_LIMIT:\s*/s, "") + " Please try again tomorrow, or contact support to raise your limit.", 400);
  if (rErr) return await fail("Could not check your Bill Wallet right now. Please try again in a moment.", 503);
  if (reserved === null || reserved === undefined) return await fail("Insufficient Bill Wallet balance. Please top up.", 400);
  const giveBack = async () => {
    const { error: gb } = await admin.rpc("increment_bill_wallet", { p_business_id: String(businessId), p_amount: sale });
    await admin.rpc("release_wallet_spend", { p_business_id: String(businessId), p_amount: sale });
    if (gb) console.error("WALLET GIVE-BACK FAILED", businessId, sale, gb.message);
  };

  const ref = "ZI" + txId.replace(/-/g, "").slice(0, 24);
  const body: Record<string, unknown> = { ...(sv.extra || {}), [sv.field]: value };
  if (sv.path === "/api/identity_verify") body.consent = true;
  const res = await babsPurchase(sv.path, body);
  // Only reference numbers are stored — never the personal details that came back.
  const keep = { our_reference: ref, ref: String(inner(res.data)?.ref ?? res.data?.data?.ref ?? "") };
  if (res.outcome === "failed") {
    await giveBack();
    if (clientRef) await admin.from("bill_transactions").update({ status: "failed", cost_price: 0, sale_price: 0, bigisub_tranx_id: ref, bigisub_response: keep }).eq("id", txId);
    else await admin.from("bill_transactions").insert({ id: txId, business_id: businessId, user_id: userId, service: "identity", service_label: label, recipient, status: "failed", cost_price: 0, sale_price: 0, bigisub_tranx_id: ref, bigisub_response: keep });
    return json({ error: `${res.message || "The check didn't go through."} You were not charged.`, status: "failed" }, 502);
  }
  const fields = { cost_price: cost, sale_price: sale, status: res.outcome, bigisub_tranx_id: ref, bigisub_response: keep };
  if (clientRef) await admin.from("bill_transactions").update(fields).eq("id", txId);
  else await admin.from("bill_transactions").insert({ id: txId, business_id: businessId, user_id: userId, service: "identity", service_label: label, recipient, ...fields });
  const { data: fb } = await admin.from("businesses").select("bill_wallet_balance").eq("id", businessId).maybeSingle();
  const newBalance = fb && fb.bill_wallet_balance != null ? Number(fb.bill_wallet_balance) : Number(reserved);
  if (res.outcome === "pending") return json({ ok: true, status: "pending", charged: sale, wallet_balance: newBalance, message: "Your check is being confirmed. Your money is held safely, and the result will be in your history once confirmed." }, 200);
  return json({ ok: true, status: "success", charged: sale, wallet_balance: newBalance, result: inner(res.data)?.data ?? inner(res.data) ?? {}, slip_url: inner(res.data)?.slip_url ?? null }, 200);
}

function json(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
