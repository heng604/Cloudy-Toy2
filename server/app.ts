import crypto from "node:crypto";
import { PROVINCE_NAMES } from "../shared/provinces";
import "./env";
import express, { type Request, type Response } from "express";
import compression from "compression";
import multer from "multer";
import sharp from "sharp";
import path from "path";
import fs from "fs";
import { z } from "zod";
import { ProfileInput } from "../shared/profile";
import { checkGift } from "../shared/gifts";
import { sendGiftAdminEmail, sendGiftCustomerEmail } from "./lib/giftEmail";
import { listGifts, saveGift, deleteGift, listRedemptions, redeemedPoints, redeemGift, setRedemption } from "./lib/giftStore";
import { getProfile, saveProfile, setAvatar, profilesByEmail } from "./lib/profileStore";
import { requireAdmin, requireUser, userFromReq, adminOf, userOf, needs, roleOf } from "./lib/auth";
import { roleFor, listStaff, addStaff, updateStaff, deleteStaff } from "./lib/staff";
import { getPromotions, savePromotions } from "./lib/promotionsStore";
import { tooMany, clientKey } from "./lib/rateLimit";
import { listProducts, listProductsByIds, firstImagesById, categoryCounts, listAllProducts, renameCategory, setLabels, getProductById, upsertProduct, skuTaken, deleteProduct, setStock, decrementStock, restoreStock, uploadProductImage, deleteProductImages } from "./lib/productStore";
import { resolveDiscount, listStoreDiscounts, createStoreDiscount, updateStoreDiscount, deleteStoreDiscount } from "./lib/discountStore";
import { saveOrder, getOrder, updateOrder, markPaidOnce, listAllOrders, listOrdersByEmail, deleteAllOrders, listAdminOrders, listPendingBakong, markUnpaidOnce, listPendingBakongAll, updatePendingOrder, listProofPaths } from "./lib/store";
import { getSettings, saveSettings, DEFAULT_SETTINGS, beatWatcher, watcherSeenAt } from "./lib/settings";
import type { Settings } from "../shared/types";
import { getAllPages, savePage, readStore, createCustomPage, removeCustomPage } from "./lib/pages";
import { sendAdminEmail, sendPaidOrderEmail, sendCustomerEmail, sendCustomerItemsEmail, sendBakongPaidEmail } from "./lib/email";
import { methodOn } from "../shared/payOptions";
import { bakongEnabled, makeKhqr, checkPaid, bakongName, bakongDiagnose, matchPaid, watcherSecret, QR_MAX, QR_GRACE_MS } from "./lib/bakong";
import { uploadProof, deleteProofs, proofUrls } from "./lib/proofStore";
import { ordersDataset, transactionsDataset, deliveryDataset, productsDataset, stockDataset, membersDataset, promotionRows, promotionsDataset, staffDataset } from "./lib/exports";
import { toCsv } from "../shared/csv";
import { buildPdf } from "./lib/pdf";
import { buildXlsx } from "./lib/xlsx";
import { buildSheetHtml } from "./lib/sheetHtml";
import { INVOICE_LOGO } from "../shared/invoice";
import { makeMeta } from "./lib/report";
import { filterOrders, sortOrders } from "../shared/stats";
import { computeTotals, type PricedProduct } from "../shared/pricing";
import { methodAllowed, shippingFor } from "../shared/delivery";
import { normalizeCode, CODE_RE, percentOk } from "../shared/discount";
import { validateImage, safeFileName } from "../shared/images";
import { r2Enabled, r2Get } from "./lib/r2";
import { canPay, payNowCents } from "../shared/orders";
import { can } from "../shared/roles";
import { tierByOrders, levelAfter, memberBenefits, memberSpendOf, monthUsage, checkTier, layoutTiers, isPointCents, pointsOf, MAX_TIERS, type Tier } from "../shared/membership";
import { getOverrides, setOverride } from "./lib/memberStore";
import { autoDiscounts, autoTotal, preorderSplit, checkPreorder, checkCampaign, checkFestival, MAX_CAMPAIGNS, MAX_FESTIVALS, bogoGifts, freeShippingRule, fullPriceCents, codeEligibleCents } from "../shared/promotions";
import { isSlug, isBuiltin, MAX_CONTENT, MAX_TITLE, MAX_CUSTOM_PAGES, SLUG_RE, RESERVED_SLUGS, PAGE_DEFS, allDefs } from "../shared/pages";
import { isPreorder, LABEL_IDS, checkPreorderDates, preorderPhase, dayShort, OPTION_LIMITS, isValidOption, forOption, parseOptions, serializeOptions, pruneOptionImages } from "../shared/products";

import type { StoredOrder } from "../shared/types";
import { publicOrder } from "./lib/publicOrder";
/** "Meet your toys" e-mail with a photo of every product in the order. Never throws: the order must not fail because of an e-mail. */
async function sendItemsMail(order: StoredOrder) {
  try { const images = await firstImagesById(order.items.map((i) => i.productId)); // one small query instead of loading the whole catalogue
    const r = await sendCustomerItemsEmail(order, images); if (r.status === "FAILED") console.error("[items email]", order.orderNumber, r.detail); return r; }
  catch (e) { console.error("[items email]", order.orderNumber, e); return { status: "FAILED" as const, detail: "Could not send" }; }
}
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
/** Security headers on every response (clickjacking, MIME sniffing, XSS, HTTPS downgrade, leaky referrers). */
const R2_ORIGIN = (() => { try { return process.env.R2_PUBLIC_URL ? new URL(process.env.R2_PUBLIC_URL).origin : ""; } catch { return ""; } })(); // Cloudflare R2 image address (only if configured)
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src 'self' https://fonts.gstatic.com data:",
  `img-src 'self' data: blob: https://*.supabase.co https://*.r2.dev ${R2_ORIGIN}`.trim(), "connect-src 'self' https://*.supabase.co wss://*.supabase.co", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'"].join("; ");
app.use((_req, res, next) => {
  res.set({ "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()", "Strict-Transport-Security": "max-age=31536000; includeSubDomains", "Cross-Origin-Opener-Policy": "same-origin", "X-Permitted-Cross-Domain-Policies": "none", "X-DNS-Prefetch-Control": "off" });
  next();
});
app.use(compression());
app.use(express.json({ limit: "1mb" }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 12, fields: 60, parts: 80, fieldSize: 64 * 1024, headerPairs: 100 } }); // hard caps on every multipart upload (memory / DoS protection)
const api = express.Router();
/** Public product/logo/banner images stored in Cloudflare R2, served from our own address.
 *  Registered BEFORE the per-visitor request limiter: a page with many product photos fires dozens of image requests at once, and counting them
 *  against the 300/min API limit made later photos fail (broken images) as soon as a product had several pictures. Files are immutable (random name), so browsers/CDN cache them for a year. */
api.get("/img/:name", async (req, res) => {
  const name = String(req.params.name);
  if (!r2Enabled() || !/^[a-z0-9-]+\.(jpg|png|webp)$/.test(name)) return res.status(404).end();
  const etag = `"${name}"`;
  if (req.headers["if-none-match"] === etag) return res.status(304).set({ ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" }).end();
  try { const { bytes, mime } = await r2Get(name); res.set({ "Content-Type": mime, ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" }).end(Buffer.from(bytes)); }
  catch { res.status(404).set("Cache-Control", "no-store").end(); }
});
api.use((_req, res, next) => { res.set("Cache-Control", "private, no-cache"); next(); }); // API answers are per-user: browsers may keep them but must revalidate (ETag -> cheap 304), shared caches must not store them
api.use((req, res, next) => { // overall brake per visitor: stops scripted flooding / scanning of the API
  if (tooMany(`all:${clientKey(req)}`, 300)) return res.status(429).json({ error: "Too many requests. Please wait a minute." });
  next(); });
api.get("/health", (_req, res) => res.json({ ok: true, db: !!(process.env.SUPABASE_SERVICE_ROLE_KEY && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL)) }));
/** Plain-language hint for the most common setup problems (shown to the admin only). */
const hint = (m: string) => /relation .* does not exist|could not find the table|schema cache|column .* does not exist|function .* does not exist|Could not find the function/i.test(m) ? "Database tables are missing or out of date. Open Supabase > SQL Editor, paste supabase/setup_all.sql and click Run (it is safe to run again), then reload."
  : /not configured|SUPABASE_SERVICE_ROLE_KEY/i.test(m) ? "SUPABASE_SERVICE_ROLE_KEY (or the Supabase URL) is missing in .env.local. Add it and restart npm run dev."
  : /invalid api key|jwt|apikey/i.test(m) ? "The Supabase key is wrong. Copy the service_role / secret key from Supabase > Project Settings > API into SUPABASE_SERVICE_ROLE_KEY."
  : /fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(m) ? "The server cannot reach Supabase. Check VITE_SUPABASE_URL and your internet connection."
  : "";
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => { fn(req, res).catch((e) => {
  console.error("[api]", req.path, e); const msg = e instanceof Error ? e.message : String(e);
  // Only admin routes explain the cause; public routes stay generic.
  const body = req.path.startsWith("/admin") ? { error: "Server error", detail: msg, hint: hint(msg) } : { error: "Server error" };
  if (!res.headersSent) res.status(500).json(body); }); };
const files = (req: Request, name: string) => ((req.files as Express.Multer.File[] | undefined) ?? []).filter((f) => f.fieldname === name && f.size > 0);
const fld = (req: Request, k: string) => String((req.body as Record<string, unknown>)?.[k] ?? "");
const all = (req: Request, k: string): string[] => { const v = (req.body as Record<string, unknown>)?.[k]; return v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]; };
const catalogOf = (products: Awaited<ReturnType<typeof listProducts>>) => new Map<string, PricedProduct>(products.map((p) => [p.id, { id: p.id, name: p.name, priceCents: Math.round(p.price * 100), saleCents: p.salePrice ? Math.round(p.salePrice * 100) : null, stock: p.stock, active: true, options: parseOptions(p.variants) }]));

/** The customer's level, worked out from what they have paid so far (always read fresh from the orders, so it is automatic). */
const memberOf = async (email: string | undefined, tiers: Tier[]) => {
  const none = { spendCents: 0, isMember: false, bonus: 0, tier: null as Tier | null, used: {} as Record<string, number> };
  if (!email || tiers.length === 0) return none;
  const orders = await listOrdersByEmail(email); const spendCents = memberSpendOf(orders); const ov = (await getOverrides())[email.toLowerCase()];
  const forced = ov?.tierId ? tiers.find((t) => t.id === ov.tierId && t.active) ?? null : null; // the admin can fix a member's level
  const tier = ov?.blocked || ov?.removed ? null : forced ?? tierByOrders(orders, tiers); // blocked = no level specials at all
  return { spendCents, tier, isMember: !ov?.removed && (!!ov?.tierId || !!tierByOrders(orders, tiers)), bonus: ov?.bonus ?? 0, used: monthUsage(orders) }; // isMember stays true even when the admin switched the member's specials off
};
const noMember = { spendCents: 0, isMember: false, bonus: 0, tier: null as Tier | null, used: {} as Record<string, number> };
/* ---------------- public: checkout ---------------- */
const Body = z.object({
  customer: z.object({ name: z.string().trim().min(2).max(100), email: z.union([z.literal(""), z.string().trim().email().max(200)]).optional().transform((v) => v ?? ""), phone: z.string().trim().min(6).max(30), address: z.string().trim().min(5).max(400), notes: z.string().trim().max(300).optional(), facebook: z.string().trim().max(100).optional(), telegram: z.string().trim().max(100).optional() }),
  lines: z.array(z.object({ productId: z.string(), qty: z.number().int().min(1).max(99), option: z.string().trim().max(OPTION_LIMITS.selected).optional() })).min(1).max(50),
  area: z.enum(["PHNOM_PENH", "PROVINCE"]), province: z.enum(PROVINCE_NAMES).optional(), method: z.enum(["COD", "QR_IMAGE", "BAKONG"]), code: z.string().trim().max(40).optional(), preorderPay: z.enum(["deposit", "full"]).optional(), useMember: z.boolean().optional(),
});
/** A pre-order product's own open date and deadline, copied onto its order line (empty for normal products or when no dates are set). */
const itemDates = (p?: { labels?: readonly string[]; preorderStart?: string; preorderEnd?: string }) => (p && isPreorder(p) && p.preorderStart && p.preorderEnd ? { opens: p.preorderStart, closes: p.preorderEnd } : {});
const LABELS: Record<string, string> = { name: "Full name (at least 2 characters)", email: "Email (a valid address)", phone: "Phone (at least 6 digits)", address: "Delivery address (5 to 400 characters)", notes: "Delivery instructions (max 300 characters)", area: "Delivery area", method: "Payment method" };
api.post("/checkout", requireUser, wrap(async (req, res) => {
  const raw = req.body; const parsed = Body.safeParse(raw);
  if (!parsed.success) {
    const bad = [...new Set(parsed.error.issues.map((i) => { const k = String(i.path[0] === "customer" ? i.path[1] : i.path[0]); const v = raw?.customer?.[k]; return (LABELS[k] ?? "Cart items") + (i.path[0] === "customer" ? `, ${typeof v === "string" ? `you entered ${v.trim().length}` : "nothing received"}` : ""); }))];
    return res.status(400).json({ error: `Please check: ${bad.join("; ")}.` });
  }
  const { customer, lines, area, method } = parsed.data; const codeIn = normalizeCode(parsed.data.code ?? "");
  if (codeIn && tooMany(`c:${clientKey(req)}`)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  if (codeIn && !CODE_RE.test(codeIn)) return res.status(400).json({ error: "That discount code is not valid." });
  if (area === "PROVINCE" && !parsed.data.province) return res.status(400).json({ error: "Please choose your province." });
  if (method === "BAKONG" && !bakongEnabled()) return res.status(400).json({ error: "Bakong payment is not available right now. Please choose another payment method." });
  if (!methodAllowed(method, area)) return res.status(400).json({ error: "Pay with delivery is only available in Phnom Penh." });
  const acct = userOf(req); const ids = lines.map((l) => l.productId); // only the products in this cart are read (a cart has a few items, the catalogue has hundreds)
  // abandoned Bakong orders give their stock back BEFORE the stock check (swept at most every 5 s); settings load at the same time
  const promos = await getPromotions(); const memberAll = await memberOf(acct?.email, promos.membership).catch(() => noMember); const member = memberAll; /* the member specials apply automatically and a typed discount code stacks on top (the code takes its % off what is left after campaigns and member specials) */ const bonusIds = promos.campaigns.filter((c) => (c.kind === "bogo" || c.kind === "spend_gift") && c.bonusProductId).map((c) => c.bonusProductId!); // free gifts are read with the cart items
  const [settings, products] = await Promise.all([getSettings(), expireStaleBakong(5_000).then(() => listProductsByIds([...new Set([...ids, ...bonusIds])]))]);
  if (!methodOn(settings, method)) return res.status(400).json({ error: "This payment option is not available right now. Please choose another one." });
  for (const l of lines) { // the option the customer clicked must be a real choice of that product (and every product that has options needs one)
    const p = products.find((x) => x.id === l.productId); if (!p) continue;
    if (!isValidOption(parseOptions(p.variants), l.option)) return res.status(400).json({ error: `Please choose an option for "${p.name}" in your cart (the choices may have changed).` });
  }
  const catalog = catalogOf(products.filter((p) => ids.includes(p.id))); let usedCode: string | undefined;
  try {
    const t00 = computeTotals(lines, catalog, 0); const preOf = (its: { productId: string; lineCents: number }[]) => its.reduce((n, i) => { const p = products.find((x) => x.id === i.productId); return p && isPreorder(p) ? n + i.lineCents : n; }, 0); // pre-order lines: no member discount, no member free delivery, no code
    const freeShip = freeShippingRule({ subtotalCents: t00.subtotalCents, qty: t00.items.reduce((n, i) => n + i.qty, 0), area }, promos.campaigns);
    const memShip = memberBenefits(member.tier, { subtotalCents: t00.subtotalCents, leftCents: 0, preorderCents: preOf(t00.items) }, member.used); const memFree = memShip.freeShipping; // a member special can waive delivery too
    const ship = freeShip || memFree ? 0 : shippingFor(area, settings); // a live "Free Shipping" rule waives the delivery fee
    const t0 = computeTotals(lines, catalog, ship); const byId = new Map(products.map((p) => [p.id, p]));
    // automatic campaigns first (stack, never more than the subtotal), then the typed code takes its % off what is left
    const auto = autoDiscounts(t0.items.map((i) => ({ category: byId.get(i.productId)?.category ?? "", lineCents: i.lineCents, productId: i.productId, qty: i.qty })), promos.campaigns, promos.festivals);
    const mb = memberBenefits(member.tier, { subtotalCents: t0.subtotalCents, leftCents: t0.subtotalCents - autoTotal(auto), preorderCents: preOf(t0.items), fullPriceCents: fullPriceCents(t0.items.flatMap((i) => { const p = byId.get(i.productId); return p ? [{ p: forOption(p, parseOptions(p.variants), lines[t0.items.indexOf(i)]?.option), lineCents: i.lineCents }] : []; }), promos.campaigns, promos.festivals) }, member.used); auto.push(...mb.discounts); const memberPerks = [...mb.perks, ...(memFree && !freeShip ? memShip.shipPerks : [])]; // the member's level specials stack after the shop's campaigns
    let discount = autoTotal(auto);
    if (codeIn) { // admin-created codes only (% off the subtotal); checked on the server, never trusted from the browser
      if (member.isMember) return res.status(400).json({ error: "Discount codes are for customers without a membership. Members get their level specials instead." });
      const codeBase = Math.min(codeEligibleCents(t0.items.flatMap((i) => { const p = byId.get(i.productId); return p ? [{ p: forOption(p, parseOptions(p.variants), lines[t0.items.indexOf(i)]?.option), lineCents: i.lineCents }] : []; }), promos.campaigns, promos.festivals), t0.subtotalCents - discount);
      if (codeBase <= 0) return res.status(400).json({ error: "This code only works on products without a discount. Pre-order products and products that already have a sale or promotion are not included." });
      const ev = await resolveDiscount(codeIn, [{ lineCents: codeBase }], true, acct?.email ?? undefined);
      if (!ev.ok) return res.status(400).json({ error: ev.error });
      usedCode = codeIn; discount += ev.discountCents;
    }
    const t = computeTotals(lines, catalog, ship, discount);
    const hasPre = t.items.some((i) => { const p = byId.get(i.productId); return !!p && isPreorder(p); });
    for (const i of t.items) { // every pre-order item has its own dates: it cannot be ordered before it opens or after its own deadline
      const p = byId.get(i.productId); if (!p || !isPreorder(p)) continue; const ph = preorderPhase(p);
      if (ph === "upcoming") return res.status(400).json({ error: `Pre-order for "${p.name}" opens on ${dayShort(p.preorderStart!)}. Please remove it from your cart for now.` });
      if (ph === "closed") return res.status(400).json({ error: `Pre-order for "${p.name}" closed on ${dayShort(p.preorderEnd!)}. Please remove it from your cart.` });
    }
    if (hasPre && method === "COD") return res.status(400).json({ error: "Pre-order items are paid with a deposit online. Please choose Bakong or QR payment." });
    const orderNumber = `CT-${new Date().toISOString().slice(2, 10).replace(/-/g, "")}-${crypto.randomUUID().slice(0, 5).toUpperCase()}`;
    const order: StoredOrder = { orderNumber, createdAt: new Date().toISOString(), area, ...(area === "PROVINCE" ? { province: parsed.data.province } : {}), method, customer,
      items: t.items.map((i, n) => { const option = lines[n]?.option?.trim() || undefined; return { productId: i.productId, sku: byId.get(i.productId)!.sku, name: option ? `${i.name} (${option})` : i.name, ...(option ? { option } : {}), qty: i.qty, unitCents: i.unitCents, lineCents: i.lineCents, ...itemDates(byId.get(i.productId)) }; }),
      subtotalCents: t.subtotalCents, discountCents: t.discountCents, shippingCents: t.shippingCents, totalCents: t.totalCents, currency: "USD" as const, ...(usedCode ? { discountCode: usedCode } : {}), ...(auto.length ? { autoDiscounts: auto } : {}), ...(member.tier ? { memberTier: member.tier.name } : {}), ...(memberPerks.length ? { memberPerks } : {}), ...(hasPre ? { preorder: preorderSplit(t.totalCents, promos.preorder, parsed.data.preorderPay === "full") } : {}), ...(acct?.email ? { accountEmail: acct.email.toLowerCase() } : {}),
      paymentStatus: "PENDING" as const, paymentReference: `PAY-${orderNumber}`, email: { status: "NONE" as const, attempts: 0 } };
    // Buy X Get Y: the free bonus items are added to the order at $0 and taken from stock (only as many as are in stock)
    const taken = new Map<string, number>(); for (const i of t.items) taken.set(i.productId, (taken.get(i.productId) ?? 0) + i.qty); const giftItems: typeof order.items = [];
    for (const g of bogoGifts(t.items.map((i) => ({ productId: i.productId, category: byId.get(i.productId)?.category ?? "", qty: i.qty, lineCents: i.lineCents })), promos.campaigns)) {
      const bp = byId.get(g.productId); if (!bp || bp.active === false || isPreorder(bp)) continue; const room = Math.max(0, bp.stock - (taken.get(bp.id) ?? 0)); const qty = Math.min(g.qty, room); if (qty < 1) continue;
      taken.set(bp.id, (taken.get(bp.id) ?? 0) + qty); giftItems.push({ productId: bp.id, sku: bp.sku, name: `${bp.name} (free gift)`, qty, unitCents: 0, lineCents: 0 });
    }
    if (giftItems.length) order.items = [...order.items, ...giftItems];
    const lines2 = [...taken].map(([productId, qty]) => ({ productId, qty }));
    await decrementStock(lines2); // atomic in the database; throws INSUFFICIENT_STOCK without changing anything
    try { await saveOrder(order); } catch (e) { await restoreStock(lines2); throw e; }
    if (method === "BAKONG") return res.json({ orderNumber }); // Bakong: the admin is emailed once the bank confirms the payment (see /payment/bakong/status)
    // The three e-mails are independent, so they are sent AT THE SAME TIME (was one after another) and their results are saved with ONE order update (was two read+write rounds).
    // EVERY new order (pay with delivery AND QR) is emailed to the admin right away; QR orders get a second email when the customer presses "I have paid".
    // The order is already saved and stock reduced: an e-mail problem is logged and recorded, and never turns into "could not place the order".
    const [adminMail, customerMail] = await Promise.allSettled([sendAdminEmail(order), sendCustomerEmail(order, "placed"), sendItemsMail(order)]); // 3rd = "meet your toys" photo e-mail (never throws)
    if (adminMail.status === "rejected") console.error("[checkout email]", orderNumber, adminMail.reason);
    if (customerMail.status === "rejected") console.error("[customer email]", orderNumber, customerMail.reason);
    if (adminMail.status === "fulfilled" || customerMail.status === "fulfilled") {
      try { await updateOrder(orderNumber, (x) => { // status is recorded so the admin can press "Resend email"
        if (adminMail.status === "fulfilled") x.email = { status: adminMail.value.status, detail: adminMail.value.detail, attempts: 1 };
        if (customerMail.status === "fulfilled") x.customerEmail = { ...customerMail.value, kind: "placed" };
      }); } catch (e) { console.error("[checkout email status]", orderNumber, e); }
    }
    return res.json({ orderNumber });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";
    return res.status(409).json({ error: msg === "INSUFFICIENT_STOCK" ? "An item is out of stock or exceeds available stock." : "Oops, we couldn't place your order. Please try again." });
  }
}));

/** Preview only: tells the customer how much a code takes off. Does NOT use up the code. */
api.post("/discount/validate", wrap(async (req, res) => {
  if (tooMany(`v:${clientKey(req)}`)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  const b = z.object({ code: z.string().max(40), lines: z.array(z.object({ productId: z.string(), qty: z.number().int().min(1).max(99), option: z.string().max(OPTION_LIMITS.selected).optional() })).min(1).max(50), useMember: z.boolean().optional() }).safeParse(req.body);
  if (!b.success) return res.status(400).json({ error: "Bad request" });
  const code = normalizeCode(b.data.code);
  if (!CODE_RE.test(code)) return res.status(400).json({ error: "That discount code is not valid." });
  try {
    const [products, promos, who] = await Promise.all([listProductsByIds(b.data.lines.map((l) => l.productId)), getPromotions(), userFromReq(req)]); const t = computeTotals(b.data.lines, catalogOf(products), 0);
    const auto = autoDiscounts(t.items.map((i) => ({ category: products.find((p) => p.id === i.productId)?.category ?? "", lineCents: i.lineCents, productId: i.productId, qty: i.qty })), promos.campaigns, promos.festivals);
    /* codes are for non-members only, and only on products with no discount (same as checkout) */
    const mem = await memberOf(who?.email ?? undefined, promos.membership).catch(() => noMember); const byId = new Map(products.map((p) => [p.id, p]));
    if (mem.isMember) return res.status(400).json({ error: "Discount codes are for customers without a membership. Members get their level specials instead." });
    const codeBase = Math.min(codeEligibleCents(t.items.flatMap((i) => { const p = byId.get(i.productId); return p ? [{ p: forOption(p, parseOptions(p.variants), b.data.lines[t.items.indexOf(i)]?.option), lineCents: i.lineCents }] : []; }), promos.campaigns, promos.festivals), t.subtotalCents - autoTotal(auto));
    if (codeBase <= 0) return res.status(400).json({ error: "This code only works on products without a discount. Pre-order products and products that already have a sale or promotion are not included." });
    const ev = await resolveDiscount(code, [{ lineCents: codeBase }], false, who?.email ?? undefined);
    return ev.ok ? res.json({ code, discountCents: ev.discountCents }) : res.status(400).json({ error: ev.error });
  } catch { return res.status(400).json({ error: "Could not check the code right now." }); }
}));

/** Payment page data (same exposure as before: whoever has the order number can see it). */
api.get("/orders/:n", wrap(async (req, res) => {
  if (!/^CT-[0-9]{6}-[A-Z0-9]{5}$/.test(String(req.params.n))) return res.status(404).json({ error: "Not found" }); // wrong format: never hits the database
  if (tooMany(`o:${clientKey(req)}`, 30)) return res.status(429).json({ error: "Too many tries. Please wait a minute." }); // blocks order-number guessing
  const o = await getOrder(String(req.params.n)); return o ? res.json({ order: publicOrder(o) }) : res.status(404).json({ error: "Not found" }); })); // no personal data for anonymous callers

/* ---------------- Bakong KHQR ---------------- */
const ORDER_RE = /^CT-[0-9]{6}-[A-Z0-9]{5}$/;
api.get("/payment/bakong/enabled", wrap(async (_req, res) => res.json({ enabled: bakongEnabled() && methodOn(await getSettings(), "BAKONG") })));
/** Creates (or renews) the KHQR for this order's exact total. */
api.post("/payment/bakong/qr", wrap(async (req, res) => {
  const n = typeof req.body?.orderNumber === "string" ? req.body.orderNumber.trim() : "";
  if (!ORDER_RE.test(n)) return res.status(400).json({ error: "Invalid order" });
  if (tooMany(`bkqr:${clientKey(req)}`, 30)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  if (!bakongEnabled()) return res.status(503).json({ error: "Bakong payment is not set up yet." });
  const o = await getOrder(n);
  if (!o || o.method !== "BAKONG") return res.status(404).json({ error: "Order not found" });
  if (o.paymentStatus === "PAID") return res.json({ paid: true });
  if (o.paymentStatus !== "PENDING") return res.json({ closed: true, status: o.paymentStatus });
  const now = Date.now(), used = o.bakongMd5s?.length ?? 0, live = !!o.bakongQrExpiresAt && o.bakongQrExpiresAt > now + 3000;
  if (!live && used >= QR_MAX) { // all QR codes used and the last one expired: cancel and give the stock back
    await releaseBakongOrder(n, "EXPIRED"); const again = await getOrder(n);
    return res.json(again?.paymentStatus === "PAID" ? { paid: true } : { closed: true, status: again?.paymentStatus ?? "EXPIRED" });
  }
  const k = await makeKhqr(n, payNowCents(o), live ? o.bakongQrExpiresAt : undefined);
  const qrNumber = live && (o.bakongMd5s ?? []).includes(k.md5) ? used : used + 1;
  await updatePendingOrder(n, (x) => { if (!(x.bakongMd5s ?? []).includes(k.md5)) x.bakongMd5s = [...(x.bakongMd5s ?? []), k.md5].slice(-10); x.bakongQrExpiresAt = k.expiresAt; }); // older QR codes stay valid for checking
  res.json({ paid: false, image: k.image, expiresAt: k.expiresAt, amountCents: payNowCents(o), merchant: bakongName(), qrNumber, qrMax: QR_MAX });
}));
/** Customer pressed "Cancel order": the order is cancelled and its stock goes back to the shop (once). */
api.post("/payment/bakong/cancel", wrap(async (req, res) => {
  const n = typeof req.body?.orderNumber === "string" ? req.body.orderNumber.trim() : "";
  if (!ORDER_RE.test(n)) return res.status(400).json({ error: "Invalid order" });
  if (tooMany(`bkc:${clientKey(req)}`, 10)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  const o = await getOrder(n);
  if (!o || o.method !== "BAKONG") return res.status(404).json({ error: "Order not found" });
  if (o.paymentStatus === "PAID") return res.json({ paid: true });
  await releaseBakongOrder(n, "FAILED"); const now = await getOrder(n);
  res.json(now?.paymentStatus === "PAID" ? { paid: true } : { ok: true, status: now?.paymentStatus ?? "FAILED" });
}));
/** Gives the stock of an unpaid Bakong order back to the shop, exactly once (cancelled, or its QR codes ran out). A paid order is never touched. */
async function releaseBakongOrder(n: string, status: "FAILED" | "EXPIRED", known?: StoredOrder) {
  const o = await markUnpaidOnce(n, status, known); if (!o) return false;
  try { await restoreStock(o.items.map((i) => ({ productId: i.productId, qty: i.qty }))); } catch (e) { console.error("[restock failed]", n, e); }
  return true;
}
let lastSweep = 0;
/** Cancels Bakong orders nobody is paying any more (no new QR within a few minutes after the last one expired) so their stock is sellable again. */
async function expireStaleBakong(minGapMs = 20_000) { // runs at most once per minGapMs per server instance
  if (Date.now() - lastSweep < minGapMs) return; lastSweep = Date.now();
  try {
    const stale = (await listPendingBakongAll()).filter((o) => Date.now() > (o.bakongQrExpiresAt ?? Date.parse(o.createdAt) + 15 * 60_000) + QR_GRACE_MS);
    // the orders are already loaded, so each release is ONE write (was a re-read + write per order), and all of them run together
    await Promise.all(stale.map((o) => releaseBakongOrder(o.orderNumber, "EXPIRED", o).catch((e) => console.error("[expire sweep]", o.orderNumber, e))));
  } catch (e) { console.error("[expire sweep]", e); }
}
/** Moves the order to PAID once and sends the emails (only the caller that flips PENDING -> PAID sends them, side by side so the popup is not kept waiting). */
async function finalizeBakongPaid(n: string, hash: string) {
  const won = await markPaidOnce(n, (x) => { x.paidAt = new Date().toISOString(); x.paidManuallyBy = undefined; x.bakongHash = hash; });
  if (!won) return;
  await Promise.allSettled([
    (async () => { const r = await sendBakongPaidEmail(won); await updateOrder(n, (x) => { x.claimEmail = r; x.email = { status: r.status, detail: r.detail, attempts: x.email.attempts + 1 }; }); if (r.status !== "SENT") console.error("[bakong paid email]", n, r.status, r.detail); })().catch((e) => console.error("[bakong paid email]", n, e)),
    (async () => { const r = await sendCustomerEmail(won, "paid"); await updateOrder(n, (x) => { x.customerEmail = { ...r, kind: "paid" }; }); })().catch((e) => console.error("[bakong receipt]", n, e)),
    sendItemsMail(won).catch((e) => console.error("[bakong items mail]", n, e)),
  ]);
}
/** The customer's page polls this. Watcher mode: only reads our database (the shop-PC watcher does the Bakong check). Otherwise this server asks Bakong itself. */
api.get("/payment/bakong/status/:n", wrap(async (req, res) => {
  const n = String(req.params.n);
  if (!ORDER_RE.test(n)) return res.status(404).json({ error: "Not found" });
  if (tooMany(`bks:${clientKey(req)}`, 90)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  const o = await getOrder(n);
  if (!o || o.method !== "BAKONG") return res.status(404).json({ error: "Not found" });
  if (o.paymentStatus === "PAID") return res.json({ paid: true });
  if (o.paymentStatus !== "PENDING") return res.json({ paid: false, closed: true, status: o.paymentStatus });
  await expireStaleBakong();
  // Hybrid: this server asks Bakong directly first. If Bakong refuses it (blocked outside Cambodia), the watcher program running in Cambodia confirms instead.
  const watcherOn = !!watcherSecret(); const skipDirect = watcherOn && Date.now() - directDownAt < 60_000; // direct path known to be down: do not make every poll wait for it
  const md5s = [...(o.bakongMd5s ?? [])].reverse(); let hash: string | undefined; let problem = false; let directErr = false;
  const results = skipDirect ? [] : await Promise.all(md5s.map((md5) => checkPaid(md5, payNowCents(o)).then((r) => ({ md5, r })))); // all QR codes of this order at once = fastest answer
  for (const { md5, r } of results) { if (r.ok) { hash = hash ?? r.hash ?? md5; } else if (r.reason === "ERROR") { problem = true; directErr = true; } else if (r.reason === "MISMATCH") { problem = true; console.error("[bakong check]", n, r.reason, r.detail); } }
  if (directErr && !hash) { directDownAt = Date.now(); if (!watcherOn) console.error("[bakong check]", n, "ERROR", results.map(({ r }) => (r.ok ? "" : r.detail)).find(Boolean)); }
  if (hash) { await finalizeBakongPaid(n, hash); return res.json({ paid: true }); }
  if (watcherOn) { // tell the page whether anything can confirm the payment right now
    const seen = await watcherSeenAt(), online = !!seen && Date.now() - seen < 40_000, directDown = skipDirect || directErr;
    return res.json({ paid: false, problem: false, watcher: online || !directDown ? "online" : "offline", ...(false ? { debug: [directDown ? "direct check from the website: BLOCKED (normal outside Cambodia)" : "direct check from the website: working", online ? "watcher: online" : `watcher: OFFLINE (last seen ${seen ? Math.round((Date.now() - (seen ?? 0)) / 1000) + " s ago" : "never"}); start start-bakong-watcher.bat on a computer in Cambodia, check BAKONG_WATCHER_SECRET is identical in Vercel and .env.local`, ...results.map(({ r }) => (r.ok ? "ok" : `${r.reason}${r.detail ? `: ${r.detail}` : ""}`))] } : {}) });
  }
  res.json({ paid: false, problem, ...(false ? { debug: results.map(({ r }) => (r.ok ? "ok" : `${r.reason}${r.detail ? `: ${r.detail}` : ""}`)) } : {}) }); // ?debug=1 on the payment page shows what Bakong answered
}));
let directDownAt = 0;
/** Shop-PC watcher (runs in Cambodia, where Bakong answers). Protected by BAKONG_WATCHER_SECRET. */
const watcherOk = (req: Request) => { const s = watcherSecret(), got = String(req.headers["x-relay-secret"] ?? ""); return s.length >= 12 && got.length === s.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(s)); };
api.get("/relay/pending", wrap(async (req, res) => {
  if (tooMany(`rp:${clientKey(req)}`, 600)) return res.status(429).json({ error: "slow down" });
  if (!watcherOk(req)) return res.status(401).json({ error: "bad secret" });
  await expireStaleBakong();
  const list = await listPendingBakong(); await beatWatcher(list.length > 0);
  res.json({ orders: list.map((o) => ({ orderNumber: o.orderNumber, md5s: o.bakongMd5s ?? [] })) });
}));
api.post("/relay/confirm", wrap(async (req, res) => {
  if (tooMany(`rc:${clientKey(req)}`, 120)) return res.status(429).json({ error: "slow down" });
  if (!watcherOk(req)) return res.status(401).json({ error: "bad secret" });
  const b = z.object({ orderNumber: z.string(), md5: z.string().regex(/^[a-f0-9]{32}$/i), data: z.object({ hash: z.string().optional(), amount: z.union([z.number(), z.string()]), currency: z.string(), toAccountId: z.string().optional() }) }).safeParse(req.body);
  if (!b.success || !ORDER_RE.test(b.data.orderNumber)) return res.status(400).json({ error: "Bad request" });
  const o = await getOrder(b.data.orderNumber);
  if (!o || o.method !== "BAKONG" || !(o.bakongMd5s ?? []).includes(b.data.md5.toLowerCase())) return res.status(404).json({ error: "Unknown order or QR" });
  if (o.paymentStatus === "PAID") return res.json({ ok: true, already: true });
  const m = matchPaid(b.data.data, payNowCents(o)); // the server still checks amount, currency and account itself
  if (!m.ok) { console.error("[bakong confirm]", o.orderNumber, m.reason, m.detail); return res.status(422).json({ error: "Payment does not match the order", detail: m.detail }); }
  await finalizeBakongPaid(o.orderNumber, m.hash ?? b.data.md5);
  res.json({ ok: true });
}));

/** Customer pressed "I have paid": email the full order to the admin (once). */
api.post("/payment/claim", wrap(async (req, res) => {
  const n = typeof req.body?.orderNumber === "string" ? req.body.orderNumber.trim() : "";
  if (!/^CT-[0-9]{6}-[A-Z0-9]{5}$/.test(n)) return res.status(400).json({ error: "Invalid order" });
  if (tooMany(`claim:${clientKey(req)}`, 10)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  const o = await getOrder(n);
  if (!o || o.method !== "QR_IMAGE") return res.status(404).json({ error: "Order not found" });
  if (o.paymentStatus === "PENDING" && !o.paymentProof) return res.status(400).json({ error: "Please upload your payment screenshot first." });
  if (o.paymentStatus === "PAID" || o.claimEmail?.status === "SENT") return res.json({ ok: true, already: true, status: "SENT" }); // never email twice
  const r = await sendPaidOrderEmail(o);
  await updateOrder(n, (x) => { x.claimedPaidAt = x.claimedPaidAt ?? new Date().toISOString(); x.claimEmail = r; x.email = r.status !== "SENT" && x.email.status === "SENT" ? { ...x.email, attempts: x.email.attempts + 1 } : { status: r.status, detail: r.detail, attempts: x.email.attempts + 1 }; });
  if (r.status !== "SENT") console.error("[claim email]", n, r.status, r.detail);
  return res.json({ ok: r.status === "SENT", status: r.status, detail: r.detail });
}));
api.post("/payment/proof", upload.any(), wrap(async (req, res) => {
  const n = fld(req, "orderNumber").trim(); const f = files(req, "proof")[0];
  if (!/^CT-[0-9]{6}-[A-Z0-9]{5}$/.test(n) || !f) return res.status(400).json({ error: "Choose your payment screenshot first." });
  if (tooMany(`proof:${clientKey(req)}`, 10)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  const o = await getOrder(n);
  if (!o || o.method !== "QR_IMAGE" || o.paymentStatus !== "PENDING") return res.status(404).json({ error: "Order not found." });
  const bytes = new Uint8Array(f.buffer); const v = validateImage(bytes, f.mimetype);
  if (!v.ok) return res.status(400).json({ error: v.error });
  try {
    const small = new Uint8Array(await sharp(bytes).rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true }).webp({ quality: 85 }).toBuffer());
    const p = await uploadProof(n, small); const oldPath = o.paymentProof;
    await updateOrder(n, (x) => { x.paymentProof = p; x.proofAt = new Date().toISOString(); });
    if (oldPath) await deleteProofs([oldPath]);
    return res.json({ ok: true });
  } catch (e) { console.error("[payment proof]", n, e); return res.status(500).json({ error: "Could not upload the screenshot. Please try again." }); }
}));

/* ---------------- signed-in customer ---------------- */
api.get("/account/orders", requireUser, wrap(async (req, res) => { const u = userOf(req); res.json({ orders: u.email ? (await listOrdersByEmail(u.email)).filter((o) => o.paymentStatus === "PAID" || o.method === "COD") : [] }); })); // order history shows only paid orders (Bakong or any method) and pay-with-delivery orders; unpaid ones are hidden

/** The signed-in customer's membership: what they have paid so far, their level and the next one. Levels come from the admin's Membership page. */
api.get("/membership/me", requireUser, wrap(async (req, res) => {
  const u = userOf(req); const promos = await getPromotions(); const m = await memberOf(u.email ?? undefined, promos.membership);
  const reds = u.email ? await listRedemptions(u.email).catch(() => []) : []; const auto = m.isMember ? pointsOf(m.spendCents, promos.membership, promos.memberPointCents) : 0, earned = auto + (m.isMember ? m.bonus : 0), spent = [...redeemedPoints(reds).values()][0] ?? 0;
  res.json({ spendCents: m.spendCents, used: m.used, tierId: m.tier?.id ?? null, isMember: m.isMember, nextId: levelAfter(m.tier, promos.membership)?.id ?? null, points: Math.max(0, earned - spent), earned, bonus: m.isMember ? m.bonus : 0, spent, redemptions: reds.slice(0, 30) });
}));

/** Gifts members can exchange for points (only the active ones). */
api.get("/gifts", wrap(async (_req, res) => { res.json({ gifts: await listGifts(true).catch(() => []) }); }));
/** Exchange points for a gift. The server works out the points itself from the customer's paid orders; the browser never sends a points number. */
api.post("/membership/redeem", requireUser, wrap(async (req, res) => {
  const u = userOf(req); if (!u.email) return res.json({ error: "Please sign in with an email first" });
  if (tooMany(`redeem:${u.id}`, 10)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  const promos = await getPromotions(); const m = await memberOf(u.email, promos.membership); if (!m.isMember) return res.json({ error: "Only members can exchange points. Keep shopping to become a member!" });
  const earned = pointsOf(m.spendCents, promos.membership, promos.memberPointCents) + m.bonus; const prof = await getProfile(u.id).catch(() => null);
  const r = await redeemGift(u.email, prof?.name || ((u.user_metadata ?? {}) as { full_name?: string }).full_name || u.email, String(req.body?.giftId ?? ""), earned);
  if ("error" in r) return res.json({ error: r.error });
  // receipts: one e-mail to the admin and one to the customer. They never block or break the exchange (the gift is already saved).
  try {
    const all = await listRedemptions(u.email).catch(() => [r.ok]); const left = Math.max(0, earned - (redeemedPoints(all).get(u.email.toLowerCase()) ?? 0));
    const info = { redemption: r.ok, email: u.email, name: prof?.name || r.ok.customerName || u.email, phone: prof?.phone ?? "", address: prof?.address ?? "", facebook: prof?.facebook ?? "", telegram: prof?.telegram ?? "", balanceAfter: left, tierName: m.tier?.name };
    const [a, c] = await Promise.allSettled([sendGiftAdminEmail(info), sendGiftCustomerEmail(info)]);
    if (a.status === "rejected" || (a.status === "fulfilled" && a.value.status !== "SENT")) console.error("[gift admin email]", r.ok.id, a.status === "rejected" ? a.reason : a.value.detail);
    if (c.status === "rejected" || (c.status === "fulfilled" && c.value.status === "FAILED")) console.error("[gift customer email]", r.ok.id, c.status === "rejected" ? c.reason : c.value.detail);
  } catch (e) { console.error("[gift receipt]", r.ok.id, e); }
  res.json({ ok: true, redemption: r.ok });
}));
/** The signed-in customer's own profile: name, phone, address, Facebook, Telegram and photo. Only these fields can be changed; role, totals and level never are. */
api.get("/account/profile", requireUser, wrap(async (req, res) => { const u = userOf(req); const m = (u.user_metadata ?? {}) as { full_name?: string; name?: string };
  res.json({ profile: await getProfile(u.id, m.full_name || m.name || ""), email: u.email ?? "" }); }));
api.post("/account/profile", requireUser, wrap(async (req, res) => {
  const u = userOf(req); if (tooMany(`profile:${u.id}`, 30)) return res.status(429).json({ error: "Too many tries. Please wait a minute." });
  const p = ProfileInput.safeParse(req.body ?? {}); if (!p.success) return res.json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  try { await saveProfile(u.id, u.email ?? undefined, p.data); } catch (e) { console.error("[profile save]", e); return res.json({ error: "Could not save. Check that the database migration 0018 has been applied." }); }
  res.json({ ok: true });
}));
/** Profile photo: re-encoded to a small square, stored like every other picture. Field "remove" = delete the photo. */
api.post("/account/profile/avatar", requireUser, upload.any(), wrap(async (req, res) => {
  const u = userOf(req); if (tooMany(`avatar:${u.id}`, 10)) return res.json({ error: "Too many tries. Please wait a minute." });
  const f = files(req, "image")[0]; if (!f && fld(req, "remove") !== "1") return res.json({ error: "Choose a picture first" });
  let url = ""; if (f) { const r = await savePicture(f, "avatar", 400, 400, "cover"); if ("error" in r) return res.json({ error: r.error }); url = r.url; }
  let old = ""; try { old = await setAvatar(u.id, u.email ?? undefined, url); } catch (e) { console.error("[avatar save]", e); await dropImage(url); return res.json({ error: "Could not save. Check that the database migration 0018 has been applied." }); }
  if (old && old !== url) await dropImage(old);
  res.json({ ok: true, url });
}));

/** Which admin role (owner / admin / editor) this signed-in account has, or null. The browser uses it to show the admin area. */
api.get("/staff/me", requireUser, wrap(async (req, res) => { const u = userOf(req); res.json({ role: await roleFor(u.email, !!u.email_confirmed_at) }); }));

/* ---------------- admin ---------------- */
const admin = express.Router(); admin.use(requireAdmin); api.use("/admin", admin);
admin.get("/me", (req, res) => { const u = adminOf(req); const m = (u.user_metadata ?? {}) as { full_name?: string; name?: string }; res.json({ email: u.email, role: roleOf(req), name: m.full_name || m.name || "" }); });
// each area is limited by role (owner: all, admin: all but staff, editor: products + pages)
admin.use(["/orders", "/transactions"], needs("orders")); admin.use("/pages", needs("pages")); admin.use(["/discounts", "/promotions", "/members"], needs("promotions")); admin.use(["/settings", "/bakong"], needs("settings")); admin.use("/staff", needs("staff"));
admin.use(["/products", "/product-form-meta", "/categories"], needs("products"));
admin.get("/dashboard", wrap(async (req, res) => { const [orders, products] = await Promise.all([can(roleOf(req), "orders") ? listAdminOrders() : Promise.resolve([] as Awaited<ReturnType<typeof listAllOrders>>), listAllProducts()]); res.json({ orders, products }); }));
admin.get("/orders", wrap(async (req, res) => { const orders = await listAdminOrders(); res.json({ orders, proofs: req.query.proofs ? await proofUrls(orders.map((o) => o.paymentProof ?? "")) : {} }); }));
admin.post("/orders/:n/mark-paid", wrap(async (req, res) => {
  const o = await getOrder(String(req.params.n));
  if (!o || !canPay(o.paymentStatus, "PAID")) return res.json({ ok: false });
  await updateOrder(o.orderNumber, (x) => { x.paymentStatus = "PAID"; x.paidAt = new Date().toISOString(); x.paidManuallyBy = adminOf(req).email ?? "admin"; });
  try { const paid = await getOrder(o.orderNumber); if (paid) { const r = await sendCustomerEmail(paid, "paid"); await updateOrder(o.orderNumber, (x) => { x.customerEmail = { ...r, kind: "paid" }; }); } } // "payment received" receipt
  catch (e) { console.error("[paid receipt email]", o.orderNumber, e); }
  res.json({ ok: true });
}));
admin.post("/orders/:n/mark-failed", wrap(async (req, res) => { // payment did not arrive: the invoice then shows the FAILED PAYMENT stamp (stock is not changed here)
  const o = await getOrder(String(req.params.n));
  if (!o || !canPay(o.paymentStatus, "FAILED")) return res.json({ ok: false });
  await updateOrder(o.orderNumber, (x) => { x.paymentStatus = "FAILED"; });
  res.json({ ok: true });
}));
admin.post("/orders/:n/resend-email", wrap(async (req, res) => {
  const o = await getOrder(String(req.params.n)); if (!o) return res.status(404).json({ ok: false });
  const r = o.claimedPaidAt ? await sendPaidOrderEmail(o) : await sendAdminEmail(o);
  await updateOrder(o.orderNumber, (x) => { x.email = { status: r.status, detail: r.detail, attempts: x.email.attempts + 1 }; });
  res.json({ ok: r.status === "SENT", status: r.status, detail: r.detail });
}));
admin.post("/orders/:n/resend-items", wrap(async (req, res) => {
  const o = await getOrder(String(req.params.n)); if (!o) return res.status(404).json({ ok: false });
  const r = await sendItemsMail(o); res.json({ ok: r.status === "SENT", status: r.status, detail: r.detail });
}));
admin.post("/orders/:n/resend-invoice", wrap(async (req, res) => {
  const o = await getOrder(String(req.params.n)); if (!o) return res.status(404).json({ ok: false });
  const kind = o.paymentStatus === "PAID" ? "paid" : "placed"; const r = await sendCustomerEmail(o, kind); // a FAILED order gets the "payment not completed" version
  await updateOrder(o.orderNumber, (x) => { x.customerEmail = { ...r, kind }; });
  res.json({ ok: r.status === "SENT", status: r.status, detail: r.detail });
}));
admin.post("/transactions/clear", wrap(async (_req, res) => {
  try { const proofs = await listProofPaths(); await deleteAllOrders(); await deleteProofs(proofs); res.json({ ok: true }); }
  catch { res.status(500).json({ error: "Could not clear the transactions. Please try again." }); }
}));
admin.get("/export", wrap(async (req, res) => {
  const u = req.query as Record<string, string | undefined>;
  const type = u.type ?? "orders", format = u.format === "pdf" ? "pdf" : u.format === "xlsx" ? "xlsx" : u.format === "sheet" ? "sheet" : "csv";
  if ((type === "orders" || type === "transactions" || type === "delivery") && !can(roleOf(req), "orders")) return res.status(403).send("Your role cannot export orders");
  if (type === "membership" && !can(roleOf(req), "promotions")) return res.status(403).send("Your role cannot export membership");
  if (type === "promotions" && !can(roleOf(req), "promotions")) return res.status(403).send("Your role cannot export promotions");
  if (type === "admin-permissions" && !can(roleOf(req), "staff")) return res.status(403).send("Only an owner can export admin permissions");
  const f = { status: u.status, from: u.from, to: u.to, q: u.q };
  let ds;
  if (type === "orders") ds = ordersDataset(sortOrders(filterOrders(await listAdminOrders(), f), u.sort ?? "new"));
  else if (type === "transactions") ds = transactionsDataset(sortOrders(filterOrders(await listAdminOrders(), f), u.sort ?? "high"));
  else if (type === "delivery") ds = deliveryDataset(sortOrders(filterOrders(await listAdminOrders(), f), u.sort ?? "new"));
  else if (type === "products") ds = productsDataset(await listAllProducts());
  else if (type === "stock") ds = stockDataset([...(await listAllProducts())].sort((a, b) => a.stock - b.stock));
  else if (type === "membership") ds = membersDataset(await membersList(), (await getPromotions()).membership);
  else if (type === "promotions") { const [promos, codes, prods] = await Promise.all([getPromotions(), listStoreDiscounts(), listAllProducts()]); const names = new Map(prods.map((p) => [p.id, p.name])); ds = promotionsDataset(promotionRows(promos, codes, (id) => names.get(id) ?? "the free gift")); }
  else if (type === "admin-permissions") ds = staffDataset((await listStaff()).staff);
  else return res.status(400).send("Unknown export type");
  const date = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  if (format === "sheet") return res.set({ "Cache-Control": "no-store" }).json(buildSheetHtml({ title: ds.title, cols: ds.pdf, rows: ds.rows.map(ds.pdfRow), logoUrl: /^https:\/\/[\w.-]+(:\d+)?$/.test(u.origin ?? "") && !/^https:\/\/(localhost|127\.)/.test(u.origin ?? "") ? `${u.origin}${INVOICE_LOGO}` : undefined, meta: makeMeta(await getSettings(), date, { intro: ds.intro, summary: ds.summary }) }));
  res.set({ "Content-Disposition": `attachment; filename="cloudy-toy-${ds.name}-${date}.${format}"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  if (format === "csv") return res.type("text/csv; charset=utf-8").send(toCsv(ds.rows, ds.csv));
  const meta = makeMeta(await getSettings(), date, { intro: ds.intro, summary: ds.summary });
  if (format === "xlsx") return res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").send(buildXlsx({ title: ds.title, sheet: ds.title, cols: ds.pdf.map((c) => ({ header: c.header })), rows: ds.rows.map(ds.pdfRow), meta }));
  res.type("application/pdf").send(buildPdf({ title: ds.title, cols: ds.pdf, rows: ds.rows.map(ds.pdfRow), meta }));
}));

// products
const MAX_IMAGES = 10; // photos per product
const Schema = z.object({
  name: z.string().trim().min(2, "Name needs at least 2 characters").max(120),
  sku: z.string().trim().min(2, "SKU needs at least 2 characters").max(40).regex(/^[A-Za-z0-9_#*-]+$/, "SKU: letters, numbers and the symbols # * _ - only (no spaces)"),
  category: z.string().trim().min(1, "Category is required").max(40),
  nameKm: z.string().trim().max(120), brand: z.string().trim().max(60), country: z.string().trim().max(60), uom: z.string().trim().max(20), variants: z.string().trim().max(OPTION_LIMITS.stored),
  description: z.string().trim().max(2000), price: z.coerce.number().min(0).max(100000), originalPrice: z.coerce.number().min(0).max(100000), stock: z.coerce.number().int("Stock must be a whole number").min(0).max(100000),
});
/** Every category with its product count: categories that products use, plus empty ones the admin added in Manage Categories. */
const categoryList = async () => {
  const [used, settings] = await Promise.all([categoryCounts(), getSettings()]); const counts = new Map<string, number>();
  for (const c of settings.categories ?? []) counts.set(c, 0);
  for (const [c, n] of used) counts.set(c, n);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
};
/** Pictures the admin uploads for category icons and offer cards: re-encoded small, stored like banners, never trusted from the browser. */
const ownImage = (s?: string) => !!s && (s.startsWith("/api/img/") || s.includes(".supabase.co"));
const dropImage = async (s?: string) => { if (ownImage(s)) await deleteProductImages([s!]); };
async function savePicture(f: Express.Multer.File, prefix: string, w: number, h: number, fit: "cover" | "inside"): Promise<{ url: string } | { error: string }> {
  const bytes = new Uint8Array(f.buffer); const v = validateImage(bytes, f.mimetype); if (!v.ok) return { error: `${f.originalname}: ${v.error}` };
  const small = new Uint8Array(await sharp(bytes).rotate().resize({ width: w, height: h, fit, withoutEnlargement: fit === "inside" }).webp({ quality: 85 }).toBuffer());
  return { url: await uploadProductImage(`${prefix}-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}.webp`, small, "image/webp") };
}
const catName = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
admin.get("/categories", wrap(async (_req, res) => res.json({ categories: await categoryList() })));
admin.post("/categories/add", wrap(async (req, res) => {
  const name = catName(req.body?.name); if (!name) return res.json({ error: "Type a category name" });
  const list = await categoryList(); if (list.some((c) => c.name.toLowerCase() === name.toLowerCase())) return res.json({ error: "That category already exists" });
  const extra = (await getSettings()).categories ?? []; await saveSettings({ categories: [...extra, name] }); res.json({ ok: true });
}));
/** Renaming to a name that already exists merges the two categories. */
admin.post("/categories/rename", wrap(async (req, res) => {
  const from = catName(req.body?.from), to = catName(req.body?.to); if (!from || !to) return res.json({ error: "Type the new category name" });
  const list = await categoryList(); if (!list.some((c) => c.name === from)) return res.json({ error: "Category not found" });
  const same = list.find((c) => c.name.toLowerCase() === to.toLowerCase() && c.name !== from); const target = same?.name ?? to;
  await renameCategory(from, target);
  const extra = ((await getSettings()).categories ?? []).filter((c) => c !== from); if (!extra.includes(target) && (list.find((c) => c.name === from)?.count ?? 0) === 0) extra.push(target);
  const imgs = { ...((await getSettings()).categoryImages ?? {}) }; if (from !== target && imgs[from]) { if (!imgs[target]) imgs[target] = imgs[from]; else await dropImage(imgs[from]); delete imgs[from]; } // the icon follows the rename (or is dropped when merging into a category that has its own)
  await saveSettings({ categories: extra, categoryImages: imgs }); res.json({ ok: true });
}));
admin.post("/categories/delete", wrap(async (req, res) => {
  const name = catName(req.body?.name); const c = (await categoryList()).find((x) => x.name === name); if (!c) return res.json({ error: "Category not found" });
  if (c.count > 0) return res.json({ error: `${c.count} product${c.count === 1 ? " uses" : "s use"} this category. Rename it to merge it into another one, or move those products first.` });
  const s = await getSettings(); const imgs = { ...(s.categoryImages ?? {}) }; const old = imgs[name]; delete imgs[name];
  await saveSettings({ categories: (s.categories ?? []).filter((x) => x !== name), categoryImages: imgs }); await dropImage(old); res.json({ ok: true });
}));
/** Home page category icon: a picture for one category, or for the "All Products" (__all) / "New Arrival" (__new) circles. Send remove=on to go back to the default icon. */
admin.post("/categories/image", upload.any(), wrap(async (req, res) => {
  const raw = fld(req, "name").trim(); const special = raw === "__all" || raw === "__new"; const key = special ? raw : catName(raw);
  if (!special && !(await categoryList()).some((c) => c.name === key)) return res.json({ error: "Category not found" });
  const cur = (await getSettings()).categoryImages ?? {}; const old = cur[key]; const next = { ...cur }; let uploaded = ""; const f = files(req, "image")[0];
  if (f) { const r = await savePicture(f, "cat", 320, 320, "cover"); if ("error" in r) return res.json({ error: r.error }); uploaded = r.url; next[key] = uploaded; }
  else if (fld(req, "remove") === "on") delete next[key]; else return res.json({ error: "Choose a picture first" });
  try { await saveSettings({ categoryImages: next }); } catch { await dropImage(uploaded); return res.json({ error: "Could not save the icon. Please try again." }); }
  if (old && old !== next[key]) await dropImage(old);
  res.json({ ok: true, url: next[key] ?? "" });
}));
admin.get("/products", wrap(async (_req, res) => res.json({ products: await listAllProducts() })));
admin.get("/products/:id", wrap(async (req, res) => {
  const [p, cats] = await Promise.all([getProductById(String(req.params.id)), categoryList()]); if (!p) return res.status(404).json({ error: "Not found" });
  res.json({ product: p, categories: cats.map((c) => c.name) });
}));
admin.get("/product-form-meta", wrap(async (_req, res) => res.json({ categories: (await categoryList()).map((c) => c.name) })));
admin.post("/products/save", upload.any(), wrap(async (req, res) => {
  const fail = (error: string) => res.json({ error });
  const id = fld(req, "id");
  const p = Schema.safeParse(Object.fromEntries(["name", "nameKm", "brand", "country", "uom", "variants", "sku", "category", "description", "price", "originalPrice", "stock"].map((k) => [k, fld(req, k)])));
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Invalid input");
  const d = p.data; const labels = all(req, "labels").filter((l, i, a) => LABEL_IDS.includes(l) && a.indexOf(l) === i) as NonNullable<Parameters<typeof upsertProduct>[0]["labels"]>;
  if (labels.includes("preorder")) { const cap = (await getPromotions()).preorder.capSlots; if (d.stock > cap) return fail(`A pre-order item can have at most ${cap} slots (Promotions > Pre-Order Global Rules). For pre-order items, Stock Qty is the number of slots.`); }
  const dates = labels.includes("preorder") ? checkPreorderDates(fld(req, "preorderStart"), fld(req, "preorderEnd")) : { ok: true as const, start: "", end: "" }; // dates only belong to pre-order items
  if (!dates.ok) return fail(dates.error);
  // the form's "Sale price" is what the customer pays; "Original price" (optional) is the crossed-out one. In the database: price = original, sale_price = sale.
  if (d.originalPrice && d.originalPrice < d.price) return fail("Original price must be higher than the sale price (or leave it empty)");
  const onSale = d.originalPrice > d.price;
  const [taken, old] = await Promise.all([skuTaken(d.sku, id || undefined), id ? getProductById(id) : Promise.resolve(null)]); // two independent lookups, run together
  if (taken) return res.status(409).json({ error: "That product code is already used by another product" });
  const keep = new Set(all(req, "keep"));
  const images = (old?.images ?? []).filter((i) => keep.has(i.src)); const removed = (old?.images ?? []).filter((i) => !keep.has(i.src)).map((i) => i.src);
  const fl = files(req, "images");
  if (images.length + fl.length > MAX_IMAGES) return fail(`At most ${MAX_IMAGES} images per product`);
  const uploaded: string[] = [];
  for (const f of fl) {
    const bytes = new Uint8Array(f.buffer); const v = validateImage(bytes, f.mimetype);
    if (!v.ok) { await deleteProductImages(uploaded); return fail(`${f.originalname}: ${v.error}`); }
    // shrink to max 1200px WebP so pages load fast
    const small = new Uint8Array(await sharp(bytes).rotate().resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toBuffer());
    const src = await uploadProductImage(safeFileName(d.sku, "webp"), small, "image/webp"); uploaded.push(src); images.push({ src, alt: d.name });
  }
  let savedId = id; try { savedId = await upsertProduct({ id: id || undefined, name: d.name, nameKm: d.nameKm, brand: d.brand, country: d.country, uom: d.uom, variants: serializeOptions(pruneOptionImages(parseOptions(d.variants), images.map((i) => i.src))), labels, sku: d.sku, category: d.category, description: d.description, price: onSale ? d.originalPrice : d.price, salePrice: onSale ? d.price : undefined, stock: d.stock, images, ...(dates.start ? { preorderStart: dates.start, preorderEnd: dates.end } : {}), active: fld(req, "active") === "on" }); }
  catch (e) { await deleteProductImages(uploaded); return fail(e instanceof Error && e.message === "NO_COUNTRY_COLUMN" ? "To save Country of Origin, first run supabase/migrations/0020_country_of_origin.sql in the Supabase SQL Editor." : hint(e instanceof Error ? e.message : "") || "Could not save to the database. Nothing was lost; please try again."); }
  await deleteProductImages(removed); // only after the product row is safely saved
  if (fld(req, "festivalsSent") === "1" && savedId) { // the "Special offer / festival" ticks in the product window (only when the form sent them)
    try { const want = new Set(all(req, "festival")); const cur = await getPromotions();
      const next = cur.festivals.map((f) => { const has = f.productIds.includes(savedId), should = want.has(f.id); return has === should ? f : { ...f, productIds: should ? [...f.productIds, savedId] : f.productIds.filter((x) => x !== savedId) }; });
      if (next.some((f, i) => f !== cur.festivals[i])) await savePromotions({ ...cur, festivals: next });
    } catch { return res.json({ error: "The product was saved, but its special offers could not be updated. Please open it again and re-tick them." }); }
  }
  res.json({ ok: true });
}));
/** Quick remove from the admin table: only takes labels OFF (adding a label is done in the Edit window). Nothing else ever removes a label. */
admin.post("/products/:id/labels", wrap(async (req, res) => {
  const p = await getProductById(String(req.params.id)); if (!p) return res.status(404).json({ error: "Not found" });
  const next = (Array.isArray(req.body?.labels) ? req.body.labels : []).map(String).filter((l: string, i: number, a: string[]) => LABEL_IDS.includes(l) && a.indexOf(l) === i);
  if (next.some((l: string) => !(p.labels ?? []).includes(l as NonNullable<typeof p.labels>[number]))) return res.json({ error: "Labels can only be removed here. Use Edit to add a label." });
  await setLabels(p.id, next); res.json({ ok: true });
}));
admin.delete("/products/:id", wrap(async (req, res) => { const pid = String(req.params.id); await deleteProduct(pid);
  try { const cur = await getPromotions(); if (cur.festivals.some((f) => f.productIds.includes(pid))) await savePromotions({ ...cur, festivals: cur.festivals.map((f) => ({ ...f, productIds: f.productIds.filter((x) => x !== pid) })) }); } catch { /* the product is gone; a leftover id in an offer is ignored by the shop */ }
  res.json({ ok: true }); }));
admin.post("/products/:id/stock", wrap(async (req, res) => { const n = Number(req.body?.stock); if (Number.isInteger(n) && n >= 0 && n <= 100000) await setStock(String(req.params.id), n); res.json({ ok: true }); }));

// pages
admin.get("/pages", wrap(async (_req, res) => res.json({ pages: await getAllPages() })));
admin.post("/pages/save", wrap(async (req, res) => {
  const slug = String(req.body?.slug ?? ""); if (!isSlug(slug, await readStore())) return res.json({ error: "Unknown page" });
  const content = String(req.body?.content ?? "").replace(/\r\n/g, "\n").trim();
  if (content.length > MAX_CONTENT) return res.json({ error: `Too long (max ${MAX_CONTENT} characters)` });
  const patch: { content: string; deleted: boolean; title?: string } = { content, deleted: false };
  if (!isBuiltin(slug) && req.body?.title !== undefined) { const title = String(req.body.title).trim().slice(0, MAX_TITLE); if (!title) return res.json({ error: "Page title is required" }); patch.title = title; }
  await savePage(slug, patch); res.json({ ok: true });
}));
/** New custom page: the admin picks a title and a web address (lowercase, digits, dashes). It appears in the shop footer right away. */
admin.post("/pages/create", wrap(async (req, res) => {
  const title = String(req.body?.title ?? "").trim().slice(0, MAX_TITLE); if (!title) return res.json({ error: "Page title is required" });
  const slug = String(req.body?.slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(slug) || slug.length > 40) return res.json({ error: "Web address: use lowercase letters, numbers and dashes only (e.g. gift-guide)" });
  if (RESERVED_SLUGS.includes(slug) || isBuiltin(slug)) return res.json({ error: "That web address is already used by the shop. Pick another." });
  const content = String(req.body?.content ?? "").replace(/\r\n/g, "\n").trim(); if (content.length > MAX_CONTENT) return res.json({ error: `Too long (max ${MAX_CONTENT} characters)` });
  if (allDefs(await readStore()).filter((d) => d.custom).length >= MAX_CUSTOM_PAGES) return res.json({ error: `You can have up to ${MAX_CUSTOM_PAGES} custom pages` });
  if (!(await createCustomPage(slug, title, content))) return res.json({ error: "That web address is already used. Pick another." });
  res.json({ ok: true, slug });
}));
/** "Delete" hides a built-in page and its footer link (text kept, Restore brings it back). A custom page is deleted for good. */
admin.post("/pages/:slug/delete", wrap(async (req, res) => {
  const slug = String(req.params.slug);
  if (!isBuiltin(slug)) { return res.json((await removeCustomPage(slug)) ? { ok: true } : { error: "Unknown page" }); }
  const d = PAGE_DEFS.find((p) => p.slug === slug); if (!d || !d.deletable) return res.json({ error: "This page cannot be deleted" });
  await savePage(d.slug, { deleted: true }); res.json({ ok: true });
}));
admin.post("/pages/:slug/restore", wrap(async (req, res) => { const slug = String(req.params.slug); if (!isSlug(slug, await readStore())) return res.json({ error: "Unknown page" }); await savePage(slug, { deleted: false }); res.json({ ok: true }); }));

// discounts: the admin creates codes worth 10-50% off the cart subtotal (customers type them at checkout)
admin.get("/discounts", wrap(async (_req, res) => res.json({ codes: await listStoreDiscounts() })));
const limitOf = (v: unknown): number | null | "bad" => { if (v === undefined || v === null || v === "" || Number(v) === 0) return null; const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 1_000_000 ? n : "bad"; };
admin.post("/discounts/create", wrap(async (req, res) => {
  const code = normalizeCode(String(req.body?.code ?? "")), pct = Number(req.body?.percent), maxUses = limitOf(req.body?.maxUses), perCustomer = limitOf(req.body?.perCustomer);
  if (!CODE_RE.test(code)) return res.json({ error: "Code: 3-30 letters, numbers, - or _ (e.g. SAVE10)" });
  if (!percentOk(pct)) return res.json({ error: "Discount % must be a whole number from 10 to 50" });
  if (maxUses === "bad" || perCustomer === "bad") return res.json({ error: "A use limit must be a whole number of 1 or more (leave it empty for no limit)" });
  if (!(await createStoreDiscount(code, pct, maxUses, perCustomer))) return res.json({ error: "That code already exists" });
  res.json({ ok: true });
}));
admin.post("/discounts/update", wrap(async (req, res) => {
  const code = normalizeCode(String(req.body?.code ?? "")); const b = (req.body ?? {}) as Record<string, unknown>;
  if (!CODE_RE.test(code)) return res.json({ error: "Unknown code" });
  const patch: { percent?: number; maxUses?: number | null; perCustomer?: number | null } = {};
  if (b.percent !== undefined) { const pct = Number(b.percent); if (!percentOk(pct)) return res.json({ error: "Discount % must be a whole number from 10 to 50" }); patch.percent = pct; }
  if ("maxUses" in b) { const v = limitOf(b.maxUses); if (v === "bad") return res.json({ error: "A use limit must be a whole number of 1 or more (leave it empty for no limit)" }); patch.maxUses = v; }
  if ("perCustomer" in b) { const v = limitOf(b.perCustomer); if (v === "bad") return res.json({ error: "A use limit must be a whole number of 1 or more (leave it empty for no limit)" }); patch.perCustomer = v; }
  if (!(await updateStoreDiscount(code, patch))) return res.json({ error: "Unknown code" });
  res.json({ ok: true });
}));
// gift exchange: the catalog and what members redeemed
admin.get("/gifts", wrap(async (_req, res) => { const [gifts, redemptions] = await Promise.all([listGifts(false), listRedemptions()]); res.json({ gifts, redemptions }); }));
admin.post("/gifts/save", wrap(async (req, res) => {
  const c = checkGift(req.body ?? {}); if (!c.ok) return res.json({ error: c.error }); const id = String(req.body?.id ?? "") || undefined;
  const old = id ? (await listGifts(false)).find((g) => g.id === id) : undefined; if (id && !old) return res.json({ error: "Gift not found" });
  await saveGift(id, c.value); if (old?.image && old.image !== c.value.image) await dropImage(old.image); res.json({ ok: true });
}));
admin.post("/gifts/delete", wrap(async (req, res) => { const id = String(req.body?.id ?? ""); const old = (await listGifts(false)).find((g) => g.id === id); await deleteGift(id); await dropImage(old?.image); res.json({ ok: true }); }));
admin.post("/gifts/redemption", wrap(async (req, res) => { const st = req.body?.status === "CANCELLED" ? "CANCELLED" : "CLAIMED"; const ok = await setRedemption(String(req.body?.id ?? ""), st); res.json(ok ? { ok: true } : { error: "This redemption was already handled" }); }));
// members: every customer with an account or order, their level, spend and this month's use of each special. The admin can fix a member's level or switch their specials off.
const membersList = async () => {
  const [orders, promos, ov, profiles] = await Promise.all([listAllOrders(), getPromotions(), getOverrides(), profilesByEmail()]); const by = new Map<string, typeof orders>();
  for (const o of orders) { const e = (o.accountEmail || o.customer.email || "").toLowerCase(); if (!e) continue; (by.get(e) ?? by.set(e, []).get(e)!).push(o); }
  const members = [...by.entries()].map(([email, os]) => {
    const spendCents = memberSpendOf(os), auto = tierByOrders(os, promos.membership), o = ov[email], forced = o?.tierId ? promos.membership.find((t) => t.id === o.tierId) ?? null : null;
    const last = os.reduce((a, x) => ((x.createdAt ?? "") > (a.createdAt ?? "") ? x : a), os[0]);
    const pr = profiles.get(email); // what the customer wrote on their own profile wins over what was typed on the last order
    return { email, name: pr?.name || last.customer.name, phone: pr?.phone || last.customer.phone, avatar: pr?.avatar ?? "", address: pr?.address || last.customer.address || "", facebook: pr?.facebook || last.customer.facebook || "", telegram: pr?.telegram || last.customer.telegram || "", spendCents, orders: os.length, lastOrderAt: last.createdAt ?? "", autoTierId: auto?.id ?? null, tierId: o?.blocked || o?.removed ? null : (forced ?? auto)?.id ?? null, forcedTierId: o?.tierId ?? null, blocked: !!o?.blocked, removed: !!o?.removed, used: monthUsage(os) };
  });
  for (const [email, o] of Object.entries(ov)) { // members the admin added by hand who have no order yet
    if (by.has(email) || !o.added) continue;
    const pr = profiles.get(email); members.push({ email, name: pr?.name || o.name || email, phone: pr?.phone || o.phone || "", avatar: pr?.avatar ?? "", address: pr?.address ?? "", facebook: pr?.facebook ?? "", telegram: pr?.telegram ?? "", spendCents: 0, orders: 0, lastOrderAt: "", autoTierId: null, tierId: o.blocked || o.removed ? null : o.tierId ?? null, forcedTierId: o.tierId ?? null, blocked: !!o.blocked, removed: !!o.removed, used: {} });
  }
  const spent = redeemedPoints(await listRedemptions().catch(() => [])); // points each member has already spent on gifts
  const withPoints = members.map((m) => { const bonus = ov[m.email]?.bonus ?? 0, auto = pointsOf(m.spendCents, promos.membership, promos.memberPointCents); return { ...m, points: Math.max(0, auto + bonus - (spent.get(m.email) ?? 0)), pointsAuto: auto, pointsBonus: bonus, pointLog: (ov[m.email]?.log ?? []).slice(-10).reverse(), pointsSpent: spent.get(m.email) ?? 0 }; });
  withPoints.sort((a, b) => b.spendCents - a.spendCents); withPoints.length = Math.min(withPoints.length, 2000);
  return withPoints;
};
admin.get("/members", wrap(async (_req, res) => res.json({ members: await membersList() })));
admin.post("/members/set", wrap(async (req, res) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase(); const tierId = String(req.body?.tierId ?? ""); const promos = await getPromotions();
  if (!email || email.length > 200) return res.json({ error: "Member not found" });
  if (tierId && !promos.membership.some((t) => t.id === tierId)) return res.json({ error: "Level not found" });
  const prev = (await getOverrides())[email];
  await setOverride(email, { tierId: tierId || undefined, blocked: req.body?.blocked === true, removed: req.body?.removed === true, added: prev?.added, name: prev?.name, phone: prev?.phone }); res.json({ ok: true });
}));
// the admin adds points to a member (or takes some off) on top of the points earned automatically from paid orders
admin.post("/members/points", wrap(async (req, res) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase(); const delta = Number(req.body?.points); const note = String(req.body?.note ?? "").trim().slice(0, 80);
  if (!email || email.length > 200) return res.json({ error: "Member not found" });
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100_000) return res.json({ error: "Enter a whole number of points (not 0). Use a minus sign to take points off." });
  const promos = await getPromotions(); const orders = await listOrdersByEmail(email); const o = (await getOverrides())[email];
  if (!orders.length && !o) return res.json({ error: "Member not found" });
  const auto = pointsOf(memberSpendOf(orders), promos.membership, promos.memberPointCents); const spent = redeemedPoints(await listRedemptions().catch(() => [])).get(email) ?? 0; const bonus = o?.bonus ?? 0;
  if (auto + bonus + delta - spent < 0) return res.json({ error: `This member only has ${Math.max(0, auto + bonus - spent)} points. You cannot take off more than that.` });
  await setOverride(email, { tierId: o?.tierId, blocked: o?.blocked, removed: o?.removed, added: o?.added, name: o?.name, phone: o?.phone, bonus: bonus + delta, log: [...(o?.log ?? []), { at: new Date().toISOString(), delta, note }] });
  res.json({ ok: true });
}));
// add a person to membership by hand (they may have no account or order yet): email + level, name and phone optional
admin.post("/members/add", wrap(async (req, res) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase(); const name = String(req.body?.name ?? "").trim().slice(0, 80); const phone = String(req.body?.phone ?? "").trim().slice(0, 30); const tierId = String(req.body?.tierId ?? ""); const promos = await getPromotions();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return res.json({ error: "Enter a valid email address" });
  if (!tierId || !promos.membership.some((t) => t.id === tierId)) return res.json({ error: "Choose a membership level" });
  const prev = (await getOverrides())[email];
  await setOverride(email, { tierId, blocked: false, removed: false, added: prev?.added ?? true, name: name || prev?.name, phone: phone || prev?.phone }); res.json({ ok: true });
}));
admin.post("/discounts/delete", wrap(async (req, res) => { const code = normalizeCode(String(req.body?.code ?? "")); if (!CODE_RE.test(code)) return res.json({ error: "Unknown code" }); await deleteStoreDiscount(code); res.json({ ok: true }); }));

// promotions: pre-order rules + automatic discount campaigns (the typed-code discounts above keep working too)
admin.get("/promotions", wrap(async (_req, res) => res.json({ promotions: await getPromotions(), categories: (await categoryList()).map((c) => c.name), products: (await listAllProducts()).map((p) => ({ id: p.id, name: p.name, nameKm: p.nameKm, sku: p.sku, category: p.category, price: p.price, image: p.images[0]?.src ?? "", active: p.active !== false })) })));
admin.post("/promotions/preorder", wrap(async (req, res) => {
  const c = checkPreorder({ depositPercent: req.body?.depositPercent, dispatchText: req.body?.dispatchText, capSlots: req.body?.capSlots }); if (!c.ok) return res.json({ error: c.error });
  await savePromotions({ ...(await getPromotions()), preorder: c.value }); res.json({ ok: true });
}));
const campaignFields = (b: Record<string, unknown>) => checkCampaign({ name: b?.name, kind: b?.kind, minSpend: b?.minSpend, amount: b?.amount, percent: b?.percent, category: b?.category, startDate: b?.startDate, endDate: b?.endDate, productIds: b?.productIds, image: b?.image, buyQty: b?.buyQty, buyType: b?.buyType, buyTarget: b?.buyTarget, getQty: b?.getQty, bonusProductId: b?.bonusProductId, minQty: b?.minQty, area: b?.area });
admin.post("/promotions/campaigns/add", wrap(async (req, res) => {
  const c = campaignFields(req.body); if (!c.ok) return res.json({ error: c.error });
  const cur = await getPromotions(); if (cur.campaigns.length >= MAX_CAMPAIGNS) return res.json({ error: `At most ${MAX_CAMPAIGNS} campaigns. Delete one first.` });
  await savePromotions({ ...cur, campaigns: [...cur.campaigns, { ...c.value, id: crypto.randomUUID().slice(0, 8), active: req.body?.active !== false, createdAt: new Date().toISOString() }] }); res.json({ ok: true });
}));
admin.post("/promotions/campaigns/update", wrap(async (req, res) => {
  const c = campaignFields(req.body); if (!c.ok) return res.json({ error: c.error });
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); const prev = cur.campaigns.find((x) => x.id === id); if (!prev) return res.json({ error: "Campaign not found" });
  await savePromotions({ ...cur, campaigns: cur.campaigns.map((x) => (x.id === id ? { ...x, ...c.value, ...(typeof req.body?.active === "boolean" ? { active: req.body.active } : {}) } : x)) }); if (prev.image && prev.image !== c.value.image) await dropImage(prev.image); res.json({ ok: true });
}));
admin.post("/promotions/campaigns/toggle", wrap(async (req, res) => {
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); if (!cur.campaigns.some((x) => x.id === id)) return res.json({ error: "Campaign not found" });
  await savePromotions({ ...cur, campaigns: cur.campaigns.map((x) => (x.id === id ? { ...x, active: req.body?.active === true } : x)) }); res.json({ ok: true });
}));
admin.post("/promotions/campaigns/delete", wrap(async (req, res) => { const cur = await getPromotions(); const id = String(req.body?.id ?? ""); const gone = cur.campaigns.find((x) => x.id === id); await savePromotions({ ...cur, campaigns: cur.campaigns.filter((x) => x.id !== id) }); await dropImage(gone?.image); res.json({ ok: true }); }));
/** Picture for a special offer card (rule or festival): uploaded first, then its address is saved with the offer. */
// membership levels: add / edit (including their specials) / delete / reorder. The FIRST level starts at its own "spend" amount (e.g. $30). Every later level needs
// "singleOrderCents": the customer must pay that much in ONE order (after holding the level before it).
const tierFields = (b: Record<string, unknown>) => checkTier({ id: b?.id, name: b?.name, emoji: b?.emoji, image: b?.image, minSpend: b?.minSpend, singleOrder: b?.singleOrder, specialName: b?.specialName, description: b?.description, perks: b?.perks, active: b?.active });
admin.post("/promotions/membership/save", wrap(async (req, res) => {
  const c = tierFields(req.body); if (!c.ok) return res.json({ error: c.error });
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); const at = cur.membership.findIndex((t) => t.id === id); const exists = at >= 0;
  if (!exists && cur.membership.length >= MAX_TIERS) return res.json({ error: `At most ${MAX_TIERS} levels. Delete one first.` });
  const index = exists ? at : cur.membership.length; // a new level goes on top of the ladder (use Move down / up to change)
  if (index === 0 && c.value.minSpendCents < 1) return res.json({ error: "Enter how much a customer pays to join this first level (more than $0)" });
  if (index > 0 && c.value.singleOrderCents < 1) return res.json({ error: "Enter how much a customer pays in ONE order to upgrade to this level (more than $0)" });
  const prev = exists ? cur.membership[at] : undefined;
  const value: Tier = exists ? { ...c.value, id, minSpendCents: index === 0 ? c.value.minSpendCents : prev!.minSpendCents } : { ...c.value, id: crypto.randomUUID().slice(0, 8) };
  const list = exists ? cur.membership.map((t, i) => (i === at ? value : t)) : [...cur.membership, value];
  await savePromotions({ ...cur, membership: layoutTiers(list, cur.memberPointCents) }); if (prev?.image && prev.image !== value.image) await dropImage(prev.image);
  const keep = new Set(value.perks.map((p) => p.image).filter(Boolean)); for (const p of prev?.perks ?? []) if (p.image && !keep.has(p.image)) await dropImage(p.image); // pictures of specials that were deleted or replaced
  res.json({ ok: true });
}));
/** Dollars paid for 1 point (default $10). Every level's spend is worked out again from its points. */
admin.post("/promotions/membership/points", wrap(async (req, res) => {
  const pointCents = Math.round(Number(req.body?.pointDollars) * 100); if (!isPointCents(pointCents)) return res.json({ error: "Dollars per point must be between $1 and $100,000" });
  const cur = await getPromotions(); await savePromotions({ ...cur, memberPointCents: pointCents, membership: layoutTiers(cur.membership, pointCents) }); res.json({ ok: true });
}));
/** Move a level one step down (toward the first) or up the ladder. The level that ends up first keeps the first level's join spend. */
admin.post("/promotions/membership/move", wrap(async (req, res) => {
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); const i = cur.membership.findIndex((t) => t.id === id); if (i < 0) return res.json({ error: "Level not found" });
  const j = req.body?.dir === "down" ? i - 1 : i + 1; if (j < 0 || j >= cur.membership.length) return res.json({ ok: true });
  const list = cur.membership.map((t) => ({ ...t })); const base = list[0].minSpendCents; [list[i], list[j]] = [list[j], list[i]]; list[0].minSpendCents = base;
  await savePromotions({ ...cur, membership: layoutTiers(list, cur.memberPointCents) }); res.json({ ok: true });
}));
admin.post("/promotions/membership/toggle", wrap(async (req, res) => {
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); if (!cur.membership.some((t) => t.id === id)) return res.json({ error: "Level not found" });
  await savePromotions({ ...cur, membership: cur.membership.map((t) => (t.id === id ? { ...t, active: req.body?.active === true } : t)) }); res.json({ ok: true });
}));
admin.post("/promotions/membership/delete", wrap(async (req, res) => {
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); if (!cur.membership.some((t) => t.id === id)) return res.json({ error: "Level not found" });
  const gone = cur.membership.find((t) => t.id === id);
  await savePromotions({ ...cur, membership: layoutTiers(cur.membership.filter((t) => t.id !== id), cur.memberPointCents) }); await dropImage(gone?.image); for (const p of gone?.perks ?? []) await dropImage(p.image); res.json({ ok: true });
}));
admin.post("/promotions/image", upload.any(), wrap(async (req, res) => {
  const f = files(req, "image")[0]; if (!f) return res.json({ error: "Choose a picture first" });
  const r = await savePicture(f, "offer", 900, 900, "inside"); if ("error" in r) return res.json({ error: r.error }); res.json({ ok: true, url: r.url });
}));
// festival / event special offers: the admin writes the promotion text, picks the products (and an optional % off); the shop's "Special Offer" button shows them
const festivalFields = (b: Record<string, unknown>) => checkFestival({ name: b?.name, code: b?.code, nameKm: b?.nameKm, text: b?.text, textKm: b?.textKm, startDate: b?.startDate, endDate: b?.endDate, percent: b?.percent, productIds: b?.productIds, image: b?.image });
admin.post("/promotions/festivals/add", wrap(async (req, res) => {
  const f = festivalFields(req.body); if (!f.ok) return res.json({ error: f.error });
  const cur = await getPromotions(); if (cur.festivals.length >= MAX_FESTIVALS) return res.json({ error: `At most ${MAX_FESTIVALS} special offers. Delete one first.` });
  await savePromotions({ ...cur, festivals: [...cur.festivals, { ...f.value, id: crypto.randomUUID().slice(0, 8), active: true, createdAt: new Date().toISOString() }] }); res.json({ ok: true });
}));
admin.post("/promotions/festivals/update", wrap(async (req, res) => {
  const f = festivalFields(req.body); if (!f.ok) return res.json({ error: f.error });
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); const prev = cur.festivals.find((x) => x.id === id); if (!prev) return res.json({ error: "Special offer not found" });
  await savePromotions({ ...cur, festivals: cur.festivals.map((x) => (x.id === id ? { ...x, ...f.value } : x)) }); if (prev.image && prev.image !== f.value.image) await dropImage(prev.image); res.json({ ok: true });
}));
admin.post("/promotions/festivals/toggle", wrap(async (req, res) => {
  const cur = await getPromotions(); const id = String(req.body?.id ?? ""); if (!cur.festivals.some((x) => x.id === id)) return res.json({ error: "Special offer not found" });
  await savePromotions({ ...cur, festivals: cur.festivals.map((x) => (x.id === id ? { ...x, active: req.body?.active === true } : x)) }); res.json({ ok: true });
}));
admin.post("/promotions/festivals/delete", wrap(async (req, res) => { const cur = await getPromotions(); const id = String(req.body?.id ?? ""); const gone = cur.festivals.find((x) => x.id === id); await savePromotions({ ...cur, festivals: cur.festivals.filter((x) => x.id !== id) }); await dropImage(gone?.image); res.json({ ok: true }); }));

// staff (Admin Permissions page, owners only)
admin.get("/staff", wrap(async (req, res) => res.json({ ...(await listStaff()), me: (adminOf(req).email ?? "").toLowerCase() })));
admin.post("/staff/add", wrap(async (req, res) => { const e = await addStaff(req.body ?? {}); res.json(e ? { error: e } : { ok: true }); }));
admin.post("/staff/update", wrap(async (req, res) => { const body = req.body ?? {}; const self = String(body.email ?? "").trim().toLowerCase() === (adminOf(req).email ?? "").toLowerCase(); if (self && (body.role !== undefined && body.role !== "owner" || body.active === false)) return res.json({ error: "You cannot lower or deactivate your own access. Ask another owner." }); const e = await updateStaff(body); res.json(e ? { error: e } : { ok: true }); }));
admin.post("/staff/delete", wrap(async (req, res) => { if (String(req.body?.email ?? "").trim().toLowerCase() === (adminOf(req).email ?? "").toLowerCase()) return res.json({ error: "You cannot remove yourself." }); const e = await deleteStaff(String(req.body?.email ?? "")); res.json(e ? { error: e } : { ok: true }); }));

// settings
const Url = z.string().trim().max(300).refine((v) => v === "" || /^https:\/\/[^\s]+$/.test(v), "Links must start with https://");
const Fee = z.coerce.number().min(0).max(100);
admin.post("/settings", wrap(async (req, res) => {
  const p = z.object({ pp: Fee, prov: Fee, tg: Url, fb: Url, ig: Url }).safeParse({ pp: req.body?.pp, prov: req.body?.prov, tg: req.body?.tg ?? "", fb: req.body?.fb ?? "", ig: req.body?.ig ?? "" });
  if (!p.success) return res.json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  await saveSettings({ shipPhnomPenhCents: Math.round(p.data.pp * 100), shipProvinceCents: Math.round(p.data.prov * 100), telegramUrl: p.data.tg, facebookUrl: p.data.fb, instagramUrl: p.data.ig }); res.json({ ok: true });
}));
/** Admin: checks Bakong settings + connection so the owner can see why automatic payment confirmation fails. */
admin.get("/bakong/diagnose", wrap(async (_req, res) => {
  const d = await bakongDiagnose(); const directOk = d.ok;
  if (watcherSecret()) {
    for (const x of d.steps) if (x.label === "Reach Bakong API") x.label = "Direct check from the website";
    const seen = await watcherSeenAt(), ago = seen ? Math.round((Date.now() - seen) / 1000) : null, on = ago !== null && ago < 120;
    d.steps.push({ label: "Shop-PC watcher (optional)", ok: on || directOk, detail: on ? `running (last contact ${ago} s ago)` : `NOT running${ago === null ? " (never contacted this site)" : ` (last contact ${Math.round(ago / 60)} min ago)`}. ${directOk ? "Not needed while the direct check works." : "Needed because Bakong blocks the website: run start-bakong-watcher.bat on a computer in Cambodia that stays on 24/7."}` });
    d.ok = directOk || on;
  }
  res.json(d);
}));
/** Admin sets each payment option to on / paused / coming soon (at least one must stay on). */
admin.post("/settings/payments", wrap(async (req, res) => {
  const p = z.object({ payBakong: z.enum(["on", "paused", "soon"]), payQr: z.enum(["on", "paused", "soon"]), payCod: z.enum(["on", "paused", "soon"]) }).safeParse(req.body);
  if (!p.success) return res.json({ error: "Invalid input" });
  if (![p.data.payBakong, p.data.payQr, p.data.payCod].includes("on")) return res.json({ error: "Keep at least one payment option on (working), or customers cannot check out." });
  await saveSettings(p.data); res.json({ ok: true });
}));
/** Admin uploads a new logo (or resets to the built-in one). */
admin.post("/settings/logo", upload.any(), wrap(async (req, res) => {
  const old = (await getSettings()).logoUrl; let next = DEFAULT_SETTINGS.logoUrl, uploaded: string | null = null;
  if (fld(req, "reset") !== "on") {
    const f = files(req, "logo")[0]; if (!f) return res.json({ error: "Choose an image file first" });
    const bytes = new Uint8Array(f.buffer); const v = validateImage(bytes, f.mimetype); if (!v.ok) return res.json({ error: v.error });
    const small = new Uint8Array(await sharp(bytes).rotate().resize({ width: 600, height: 300, fit: "inside", withoutEnlargement: true }).webp({ quality: 90 }).toBuffer());
    uploaded = await uploadProductImage(`logo-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}.webp`, small, "image/webp"); next = uploaded;
  }
  try { await saveSettings({ logoUrl: next }); } catch { if (uploaded) await deleteProductImages([uploaded]); return res.json({ error: "Could not save the logo. Please try again." }); }
  if (old && old !== next && old.includes("/logo-")) await deleteProductImages([old]);
  res.json({ ok: true });
}));
const MAX_BANNERS = 10;
admin.post("/settings/banners", upload.any(), wrap(async (req, res) => {
  const old = (await getSettings()).banners ?? []; const k = all(req, "keep"); const keep = old.filter((b) => k.includes(b)); const fl = files(req, "banners");
  if (keep.length + fl.length > MAX_BANNERS) return res.json({ error: `At most ${MAX_BANNERS} banner images` });
  const uploaded: string[] = [];
  try {
    for (const f of fl) {
      const bytes = new Uint8Array(f.buffer); const v = validateImage(bytes, f.mimetype);
      if (!v.ok) { await deleteProductImages(uploaded); return res.json({ error: `${f.originalname}: ${v.error}` }); }
      const small = new Uint8Array(await sharp(bytes).rotate().resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer());
      uploaded.push(await uploadProductImage(`banner-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}.webp`, small, "image/webp"));
    }
    await saveSettings({ banners: [...keep, ...uploaded] });
  } catch { await deleteProductImages(uploaded); return res.json({ error: "Could not save the banners. Please try again." }); }
  await deleteProductImages(old.filter((b) => !keep.includes(b)));
  res.json({ ok: true });
}));

/** Delete one banner image. */
admin.post("/settings/banners/delete", wrap(async (req, res) => {
  const url = String(req.body?.url ?? ""); const old = (await getSettings()).banners ?? [];
  if (!old.includes(url)) return res.json({ error: "Banner not found" });
  try { await saveSettings({ banners: old.filter((b) => b !== url) }); } catch { return res.json({ error: "Could not delete the banner. Please try again." }); }
  await deleteProductImages([url]); res.json({ ok: true });
}));
/** Special Offer page pictures: top banner background, mascot, bottom banner background; plus whether the title text shows on the top banner. The countdown and "UP TO %" badge are drawn by the page on top of whatever is uploaded. */
const OFFER_SLOTS = { hero: { key: "offerHeroImage", prefix: "offer-hero", w: 2400, h: 1200 }, mascot: { key: "offerMascotImage", prefix: "offer-mascot", w: 900, h: 900 }, footer: { key: "offerFooterImage", prefix: "offer-footer", w: 2400, h: 600 }, detail: { key: "offerDetailImage", prefix: "offer-detail", w: 2400, h: 1000 }, full: { key: "offerFullImage", prefix: "offer-full", w: 2400, h: 1000 }, products: { key: "productsBannerImage", prefix: "offer-products", w: 2400, h: 900 }, membership: { key: "membershipBannerImage", prefix: "banner-membership", w: 2400, h: 900 }, giftbg: { key: "giftBackgroundImage", prefix: "banner-giftbg", w: 2400, h: 1600 }, newarrival: { key: "newArrivalBannerImage", prefix: "banner-newarrival", w: 2400, h: 900 }, preorder: { key: "preorderBannerImage", prefix: "banner-preorder", w: 2400, h: 900 } } as const;
admin.post("/settings/offer-page", upload.any(), wrap(async (req, res) => {
  const slot = fld(req, "slot");
  if (slot === "text") { try { await saveSettings({ offerHeroText: fld(req, "value") === "on" }); } catch { return res.json({ error: "Could not save. Please try again." }); } return res.json({ ok: true }); }
  if (slot === "footerbtn") { try { await saveSettings({ offerFooterButton: fld(req, "value") === "on" }); } catch { return res.json({ error: "Could not save. Please try again." }); } return res.json({ ok: true }); }
  if (slot === "size") { // size slider of any banner / logo / mascot: stored as a percent per picture id
    const id = fld(req, "key"), n = Math.round(Number(fld(req, "value"))); if (!/^[a-z][a-z-]{0,30}$/.test(id) || !Number.isFinite(n)) return res.json({ error: "Invalid size" });
    const cur = (await getSettings()).imageSizes ?? {}; try { await saveSettings({ imageSizes: { ...cur, [id]: Math.min(250, Math.max(50, n)) } }); } catch { return res.json({ error: "Could not save. Please try again." }); } return res.json({ ok: true });
  }
  if (slot === "giftcolor") { // background colour of the Exchange gift section ("" = back to the default soft purple-blue)
    const c = fld(req, "value").trim(); if (c && !/^#[0-9a-fA-F]{6}$/.test(c)) return res.json({ error: "Choose a colour" });
    try { await saveSettings({ giftBackgroundColor: c.toLowerCase() }); } catch { return res.json({ error: "Could not save. Please try again." }); } return res.json({ ok: true });
  }
  if (slot === "mascotsize") { const n = Math.round(Number(fld(req, "value"))); if (!Number.isFinite(n)) return res.json({ error: "Invalid size" }); try { await saveSettings({ offerMascotScale: Math.min(250, Math.max(50, n)) }); } catch { return res.json({ error: "Could not save. Please try again." }); } return res.json({ ok: true }); }
  if (!(slot in OFFER_SLOTS)) return res.json({ error: "Unknown picture" });
  const sl = OFFER_SLOTS[slot as keyof typeof OFFER_SLOTS]; const old = (await getSettings())[sl.key]; let uploaded = ""; const f = files(req, "image")[0];
  if (f) { const r = await savePicture(f, sl.prefix, sl.w, sl.h, "inside"); if ("error" in r) return res.json({ error: r.error }); uploaded = r.url; }
  else if (fld(req, "remove") !== "on") return res.json({ error: "Choose a picture first" });
  try { await saveSettings({ [sl.key]: uploaded } as Partial<Settings>); } catch { await dropImage(uploaded); return res.json({ error: "Could not save the picture. Please try again." }); }
  if (old && old !== uploaded) await dropImage(old);
  res.json({ ok: true, url: uploaded });
}));
/** Payment QR: upload a new image, or delete it (no QR is shown until a new one is uploaded). */
admin.post("/settings/qr", upload.any(), wrap(async (req, res) => {
  const old = (await getSettings()).qrUrl || DEFAULT_SETTINGS.qrUrl; let next = "none", uploaded: string | null = null; // "none" = the admin deleted the QR: customers see no QR image until a new one is uploaded
  if (fld(req, "reset") !== "on") {
    const f = files(req, "qr")[0]; if (!f) return res.json({ error: "Choose an image file first" });
    const bytes = new Uint8Array(f.buffer); const v = validateImage(bytes, f.mimetype); if (!v.ok) return res.json({ error: v.error });
    const small = new Uint8Array(await sharp(bytes).rotate().resize({ width: 1200, height: 1600, fit: "inside", withoutEnlargement: true }).webp({ quality: 92 }).toBuffer());
    uploaded = await uploadProductImage(`payqr-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}.webp`, small, "image/webp"); next = uploaded;
  }
  try { await saveSettings({ qrUrl: next }); } catch { if (uploaded) await deleteProductImages([uploaded]); return res.json({ error: "Could not save the QR. Please try again." }); }
  if (old !== next && old.includes("/payqr-")) await deleteProductImages([old]);
  res.json({ ok: true });
}));

app.use("/api", api);
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));
/** Last line of defence: bad JSON, oversized uploads and unexpected errors get a short JSON answer, never a stack trace. */
app.use((err: unknown, _req: Request, res: Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const e = err as { type?: string; code?: string; status?: number };
  if (e?.type === "entity.too.large" || e?.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "The file or request is too large." });
  if (e?.type === "entity.parse.failed" || e?.code?.startsWith?.("LIMIT_")) return res.status(400).json({ error: "Bad request" });
  console.error("[unhandled]", err); res.status(500).json({ error: "Server error" });
});

/* ---------------- production: serve the built React app ---------------- */
const dist = path.resolve(process.cwd(), "dist");
if (fs.existsSync(dist)) {
  app.use("/assets", express.static(path.join(dist, "assets"), { immutable: true, maxAge: "1y" }));
  app.use(express.static(dist, { maxAge: "1h", index: false }));
  app.get("*", (_req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(dist, "index.html")); });
}
export default app;
