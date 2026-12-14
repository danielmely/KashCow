// Stripe subscriptions ($4.99/month) for testing outside the App Store. Money goes to the bank account on your Stripe account.
// No SDK: Stripe's REST API + webhook signature check done by hand.
import crypto from "crypto";
const API = () => process.env.STRIPE_API_BASE || "https://api.stripe.com/v1";
export const enabled = () => !!process.env.STRIPE_SECRET_KEY;
const form = (o, pre = "", out = []) => { for (const [k, v] of Object.entries(o)) { const key = pre ? `${pre}[${k}]` : k; if (v && typeof v === "object") form(v, key, out); else if (v != null) out.push(encodeURIComponent(key) + "=" + encodeURIComponent(v)); } return out; };
async function call(path, body) {
  const r = await fetch(API() + path, { method: "POST", headers: { Authorization: "Bearer " + process.env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded" }, body: form(body).join("&") });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || "Stripe error " + r.status);
  return j;
}
export async function checkoutUrl({ uid, email, origin }) {
  const j = await call("/checkout/sessions", {
    ui_mode: "hosted_page", mode: "subscription", client_reference_id: uid, customer_email: email,
    billing_address_collection: "auto", phone_number_collection: { enabled: false }, allow_promotion_codes: false, payment_method_collection: "always", submit_type: "auto", integration_identifier: "hosted_web_0002", origin_context: "web",
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 499, recurring: { interval: "month" }, product_data: { name: "KashCow Live (monthly)", tax_code: "txcd_10103000" } } }],
    subscription_data: { metadata: { uid } },
    success_url: origin + "/?paid=1", cancel_url: origin + "/",
  });
  return j.url;
}
export async function portalUrl({ customerId, origin }) { return (await call("/billing_portal/sessions", { customer: customerId, return_url: origin + "/" })).url; }
// Verify the Stripe-Signature header against the RAW body.
export function verifyWebhook(raw, header, secret = process.env.STRIPE_WEBHOOK_SECRET, now = Date.now()) {
  if (!secret || !header) throw new Error("no secret");
  const parts = Object.fromEntries(String(header).split(",").map((p) => p.split("=")));
  const sigs = String(header).split(",").filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  const t = Number(parts.t); if (!t || Math.abs(now / 1000 - t) > 300) throw new Error("stale");
  const want = crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest();
  if (!sigs.some((s) => { const b = Buffer.from(s, "hex"); return b.length === want.length && crypto.timingSafeEqual(b, want); })) throw new Error("bad signature");
  return JSON.parse(raw);
}
// subscription object -> our record (or null if it is not ours)
export function subFromStripe(s) {
  const uid = s && s.metadata && s.metadata.uid; if (!uid) return null;
  const end = s.current_period_end || (s.items && s.items.data && s.items.data[0] && s.items.data[0].current_period_end) || 0;
  const live = ["active", "trialing"].includes(s.status);
  return { uid, sub: { productId: "stripe", source: "stripe", originalTransactionId: s.id, customerId: s.customer, expires: end * 1000, revoked: !live, environment: s.livemode ? "Production" : "Test" } };
}
