import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Link } from "react-router-dom";
import { useCart } from "@/components/CartProvider";
import { forOption } from "@shared/products";
import { money } from "@shared/products";
import type { CartProduct } from "@shared/cartTypes";
import type { Area, Method } from "@shared/delivery";
import { ADMIN_EMAIL } from "@shared/admin";
import { compressFormData } from "@/lib/compress";
import { useSettings, usePromotions } from "@/lib/store";
import { autoDiscounts, autoTotal, preorderSplit, bogoGifts, freeShippingRule, fullPriceCents } from "@shared/promotions";
import { memberBenefits, pointsOf } from "@shared/membership";
import { useProfile } from "@/lib/profile";
import { useMembership } from "@/lib/membership";
import { useAuth } from "@/lib/auth";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { PROVINCES } from "@shared/provinces";
import { methodOn, modeOf } from "@shared/payOptions";
import { MemberPill, MemberPanel, PointsBox, SecHead, Line, card, field, radioCard, bigBtn, cardTitle } from "@/components/cartUi";
export default function CheckoutForm({ fees, products, telegram = "", facebook = "" }: { fees: { pp: number; prov: number }; products: CartProduct[]; telegram?: string; facebook?: string }) {
  const { settings: site } = useSettings(); const { promotions } = usePromotions(); const { user } = useAuth(); const { t, lang } = useI18n(); const [province, setProvince] = useState("");
  const { lines, clear } = useCart(); const navigate = useNavigate(); const router = { push: (p: string) => navigate(p) };
  const dlg = useRef<HTMLDialogElement>(null); const [placed, setPlaced] = useState(""); const closing = useRef(false);
  const [file, setFile] = useState<File | null>(null); const [preview, setPreview] = useState("");
  const pickProof = (f: File | null) => { setErr(""); if (f && f.size > 25 * 1024 * 1024) { setFile(null); setPreview(""); setErr("Screenshot is too large (max 25 MB)."); return; } setFile(f); setPreview(f ? URL.createObjectURL(f) : ""); };
  const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const [code, setCode] = useState(() => { try { return sessionStorage.getItem("ct-event-code") ?? ""; } catch { return ""; } }); const [applied, setApplied] = useState<{ code: string; cents: number } | null>(null); const [codeMsg, setCodeMsg] = useState(""); const [checking, setChecking] = useState(false); // an event code picked on the Special Offer page is pre-filled in the code box (press Apply)
  const [area, setArea] = useState<Area>("PHNOM_PENH"); const [pick, setPick] = useState<Method | null>(null); const setMethod = (m: Method) => setPick(m);
  const [bakong, setBakong] = useState(false); const [payFull, setPayFull] = useState(false); // pre-order carts: 50% deposit (default) or the full price now
  const formRef = useRef<HTMLFormElement>(null); const { profile } = useProfile();
  useEffect(() => { // contact details come from the customer's own profile (Account > Profile); only empty boxes are filled, so nothing they typed is overwritten
    if (!profile || !formRef.current) return; const f = formRef.current;
    for (const [k, v] of Object.entries({ name: profile.name, phone: profile.phone, address: profile.address, facebook: profile.facebook, telegram: profile.telegram })) { const el = f.elements.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | null; if (el && !el.value && v) el.value = v; }
  }, [profile]);
  useEffect(() => { let live = true; fetch("/api/payment/bakong/enabled").then((r) => r.json()).then((j) => { if (live && j?.enabled) setBakong(true); }).catch(() => {}); return () => { live = false; }; }, []);
  const hasPre = lines.some((l) => products.find((p) => p.id === l.id)?.preorder);
  const avail: Record<Method, boolean> = { BAKONG: bakong && methodOn(site, "BAKONG"), QR_IMAGE: methodOn(site, "QR_IMAGE"), COD: methodOn(site, "COD") && area === "PHNOM_PENH" && !hasPre };
  const firstOn = (["BAKONG", "QR_IMAGE", "COD"] as Method[]).find((m) => avail[m]);
  const method: Method = pick && avail[pick] ? pick : firstOn ?? "QR_IMAGE"; // the customer's own choice wins while it is available; otherwise the first option that is on
  const items = lines.map((l) => ({ l, p: products.find((p) => p.id === l.id) })).map(({ l, p }) => ({ l, p: p && forOption(p, p.options ?? [], l.opt) })).filter((x) => x.p);
  const subtotal = items.reduce((s, x) => s + (x.p!.salePrice ?? x.p!.price) * x.l.qty, 0);
  const autos0 = autoDiscounts(items.map((x) => ({ category: x.p!.category ?? "", lineCents: Math.round((x.p!.salePrice ?? x.p!.price) * 100) * x.l.qty, productId: x.p!.id, qty: x.l.qty })), promotions.campaigns, promotions.festivals);
  const { tier: memTier, spendCents: memSpend, isMember: isMem } = useMembership(), noCode = !!memTier || isMem, subC = Math.round(subtotal * 100), memAll = memberBenefits(memTier, { subtotalCents: subC, leftCents: subC - autoTotal(autos0), preorderCents: items.reduce((n, x) => (x.p!.preorder ? n + Math.round((x.p!.salePrice ?? x.p!.price) * 100) * x.l.qty : n), 0), fullPriceCents: fullPriceCents(items.map((x) => ({ p: x.p!, lineCents: Math.round((x.p!.salePrice ?? x.p!.price) * 100) * x.l.qty })), promotions.campaigns, promotions.festivals) }), mem = memAll, autos = [...autos0, ...mem.discounts], autoOff = autoTotal(autos) / 100; // the customer's membership level specials
  const freeShip = freeShippingRule({ subtotalCents: Math.round(subtotal * 100), qty: items.reduce((n, x) => n + x.l.qty, 0), area }, promotions.campaigns);
  const gifts = bogoGifts(items.map((x) => ({ productId: x.p!.id, category: x.p!.category ?? "", qty: x.l.qty, lineCents: Math.round((x.p!.salePrice ?? x.p!.price) * 100) * x.l.qty })), promotions.campaigns).flatMap((g) => { const bp = products.find((p) => p.id === g.productId); return bp && (bp.stock ?? 0) > 0 ? [{ ...g, name: bp.name, qty: Math.min(g.qty, Math.max(0, (bp.stock ?? 0) - (items.find((x) => x.p!.id === bp.id)?.l.qty ?? 0))) }] : []; }).filter((g) => g.qty > 0);
  const ship = freeShip || mem.freeShipping ? 0 : (area === "PHNOM_PENH" ? fees.pp : fees.prov) / 100;
  if (!items.length) return <p className="rounded-3xl bg-white/90 p-8 text-center shadow-soft">{t("Your cart is empty, so there is nothing to check out yet.")} <Link to="/shop" className="underline">{t("Find a toy you'll love")}</Link></p>;
  async function applyCode() {
    if (noCode || !code.trim() || checking) return; setChecking(true); setCodeMsg(""); setApplied(null);
    const res = await api("/discount/validate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, lines: lines.map((l) => ({ productId: l.id, qty: l.qty, ...(l.opt ? { option: l.opt } : {}) })) }) });
    const d = await res.json().catch(() => ({})); setChecking(false);
    if (!res.ok) { setCodeMsg(t(d.error ?? "Oops, we couldn't check that code. Please try again.")); return; }
    setApplied({ code: d.code, cents: d.discountCents }); setCodeMsg("");
  }
  const discount = applied && !noCode ? applied.cents / 100 : 0;
  const totalC = Math.round((subtotal - autoOff - discount + ship) * 100), split = hasPre ? preorderSplit(totalC, promotions.preorder, payFull) : null, payNow = (split ? split.depositCents : totalC) / 100;
  const goodsC = Math.max(0, totalC - Math.round(ship * 100)); // goods only: delivery never counts toward points or levels
  function pickArea(a: Area) { setArea(a); }
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); if (busy || placed) return; setErr("");
    if (method === "QR_IMAGE" && !file) { setErr(t("Please upload your payment screenshot first.")); return; }
    setBusy(true);
    const f = new FormData(e.currentTarget); const v = (k: string) => String(f.get(k) ?? "");
    const res = await api("/checkout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      customer: { name: v("name"), email: v("email"), phone: v("phone"), address: v("address"), notes: v("notes") || undefined, facebook: v("facebook") || undefined, telegram: v("telegram") || undefined }, area, ...(area === "PROVINCE" ? { province } : {}), method,
      lines: lines.map((l) => ({ productId: l.id, qty: l.qty, ...(l.opt ? { option: l.opt } : {}) })), code: noCode ? undefined : code.trim() || undefined, ...(hasPre ? { preorderPay: payFull ? "full" : "deposit" } : {}) }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { setErr(t(data.error ?? "Oops, something went wrong. Please try again.")); setBusy(false); return; }
    if (method === "QR_IMAGE" && file) { // send the payment screenshot to the admin, then show the notification popup
      const fd = new FormData(); fd.set("orderNumber", data.orderNumber); fd.set("proof", file);
      const up = await fetch("/api/payment/proof", { method: "POST", body: await compressFormData(fd) }).catch(() => null);
      if (!up || !up.ok) { clear(); router.push(`/payment/${data.orderNumber}`); return; } // order is saved; the payment page lets the customer retry the upload
      setPlaced(data.orderNumber); setBusy(false); dlg.current?.showModal(); return;
    }
    clear(); navigate(`/payment/${data.orderNumber}`, { state: { placed: true } }); // pay-with-delivery shows a thank-you popup, then goes home
  }
  const onClosePopup = async () => { // popup closed: email the order to the admin, then go home
    if (!placed || closing.current) return; closing.current = true;
    const ok = await fetch("/api/payment/claim", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderNumber: placed }) }).then((r) => r.ok).catch(() => false);
    clear(); router.push(ok ? "/" : `/payment/${placed}`);
  };
  const link = "block rounded-full bg-sky px-4 py-2 text-center font-bold hover:bg-sky-hover";
  const cls = field, opt = radioCard;
  return (<div className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:gap-8 xl:grid-cols-[1fr_26rem]"><form id="checkout-form" ref={formRef} onSubmit={submit} className="space-y-4"><div className="flex flex-wrap items-end justify-between gap-3"><div><h1 className="font-display text-3xl font-extrabold text-[#2B1A8F] sm:text-4xl">{t("Checkout")}</h1><p className="text-mute">{t("Almost there! One more step to your happy delivery")} ♡</p></div><MemberPill /></div>
    <section className={`${card} space-y-3`}><div className="flex items-start justify-between gap-3"><div><h2 className={cardTitle}>{t("Contact & Delivery Information")}</h2><p className="text-sm text-mute">{t("We filled in your name and email from your account, so you don't have to.")}</p></div><span className="shrink-0 rounded-full border border-[#D6E6FB] bg-[#EEF4FF] px-3 py-1 text-xs font-extrabold text-[#5B3FC8]">{t("From your account")}</span></div>
    <label className="block">{t("Full name")}<input name="name" required minLength={2} autoComplete="name" placeholder={t("Example: Sok Dara")} className={cls} /></label>
    <label className="block">{t("Email")}<input name="email" type="email" autoComplete="email" defaultValue={user?.email ?? ""} readOnly={!!user?.email} title={user?.email ? t("From your account") : undefined} placeholder={t("Example: sokdara@gmail.com")} className={cls} /></label>
    <label className="block">{t("Phone")}<input name="phone" type="tel" required minLength={6} autoComplete="tel" placeholder={t("Example: 012 345 678")} className={cls} /></label>
    <div className="grid gap-3 sm:grid-cols-2"><label className="block">{t("Facebook name")}<input name="facebook" maxLength={100} placeholder={t("Example: Sok Dara")} className={cls} /></label>
      <label className="block">{t("Telegram username")}<input name="telegram" maxLength={100} placeholder={t("Example: @sokdara")} className={cls} /></label></div>
    <fieldset className="space-y-2"><legend className="mb-1 text-sm font-extrabold text-[#2B1A8F]">🚚 {t("Delivery area")}</legend>
      <label className={opt}><input type="radio" name="area" checked={area === "PHNOM_PENH"} onChange={() => pickArea("PHNOM_PENH")} />{t("Phnom Penh")} · {money(fees.pp / 100)}</label>
      <label className={opt}><input type="radio" name="area" checked={area === "PROVINCE"} onChange={() => pickArea("PROVINCE")} />{t("Province")} · {money(fees.prov / 100)}</label>
      {area === "PROVINCE" && <label className="block">{t("Choose province")}<select name="province" required value={province} onChange={(e) => setProvince(e.target.value)} className={cls}><option value="" disabled>{t("Select your province")}</option>{PROVINCES.map((p) => <option key={p.en} value={p.en}>{lang === "km" ? p.km : p.en}</option>)}</select></label>}</fieldset>
    <label className="block">{t("Delivery address")}<textarea name="address" required minLength={5} rows={3} placeholder={t("Example: House 12, Street 271, Sangkat Tuol Tumpung 1, Khan Chamkar Mon, Phnom Penh")} className={cls} /></label>
    <label className="block">{t("Anything we should know for delivery?")}<input name="notes" placeholder={t("Example: Call me before arriving")} className={cls} /></label>
    </section>
    {split && <section className={`${card} space-y-2`}><h2 className={cardTitle}>{t("Pre-order payment")}</h2><div className="space-y-2">
      <label className={opt}><input type="radio" name="prepay" checked={!payFull} onChange={() => setPayFull(false)} /><span>{t("Pay {n}% deposit now", { n: promotions.preorder.depositPercent })} <span className="text-mute">· {t("{amount} now, the rest when we dispatch", { amount: money(preorderSplit(totalC, promotions.preorder).depositCents / 100) })}</span></span></label>
      <label className={opt}><input type="radio" name="prepay" checked={payFull} onChange={() => setPayFull(true)} /><span>{t("Pay the full price now")} <span className="text-mute">· {t("{amount}, nothing more to pay later", { amount: money(totalC / 100) })}</span></span></label></div></section>}
    <section className={`${card} space-y-3`}><h2 className={cardTitle}>{t("Payment Method")}</h2><fieldset className="grid gap-2 sm:grid-cols-2"><legend className="sr-only">{t("Payment")}</legend>
      <label className={`${opt} ${avail.BAKONG ? "" : "opacity-50"}`}><input type="radio" name="pay" disabled={!avail.BAKONG} checked={method === "BAKONG"} onChange={() => { setMethod("BAKONG"); }} /><span>{t("Pay with Bakong KHQR")} <span className="text-mute">· {avail.BAKONG ? t("scan with any banking app, confirmed automatically") : modeOf(site, "BAKONG") === "soon" || !bakong ? t("coming soon") : t("temporarily unavailable")}</span></span></label>
      <label className={`${opt} ${avail.QR_IMAGE ? "" : "opacity-50"}`}><input type="radio" name="pay" disabled={!avail.QR_IMAGE} checked={method === "QR_IMAGE"} onChange={() => { setMethod("QR_IMAGE"); }} />{t("Scan the QR image and pay. We will confirm it with you on Telegram or Facebook.")}{!avail.QR_IMAGE && (modeOf(site, "QR_IMAGE") === "soon" ? ` · ${t("Coming soon")}` : ` (${t("temporarily unavailable")})`)}</label>
      <label className={`${opt} ${!avail.COD ? "opacity-50" : ""}`}><input type="radio" name="pay" disabled={!avail.COD} checked={method === "COD"} onChange={() => { setMethod("COD"); }} />{t("Pay with delivery (Phnom Penh only)")}{hasPre ? ` · ${t("not available for pre-order items")}` : ""}{!methodOn(site, "COD") && (modeOf(site, "COD") === "soon" ? ` · ${t("Coming soon")}` : ` (${t("temporarily unavailable")})`)}</label></fieldset>
    {method === "QR_IMAGE" && <div className="space-y-3 rounded-2xl border border-sky-border bg-[#F6FAFF] p-4 text-center">
      {site.qrUrl === "none" ? <p className="rounded-xl bg-sky-pale px-4 py-6 text-sm text-mute">{t("The payment QR is not available right now. Please message us on Telegram or Facebook to pay.")}</p> : <img src={site.qrUrl || "/img/qr-pay.png"} alt={t("ABA PAY QR code for Cloudy Toys (YIHOR THENG)")} className="mx-auto w-full max-w-sm rounded-xl2 border border-sky-border" />}
      <p>{t("Scan and pay exactly")} <b>{money(payNow)}</b>{split && (split.balanceCents > 0 ? <> ({t("your {n}% pre-order deposit", { n: split.percent })})</> : <> ({t("full pre-order price")})</>)}.</p>
      <div className="mx-auto max-w-sm space-y-2 text-left"><label className="block text-sm font-semibold">{t("Upload your payment screenshot (required)")}
        <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => pickProof(e.target.files?.[0] ?? null)} className="mt-1 w-full rounded-xl border border-sky-border bg-white px-3 py-2 text-sm font-normal" /></label>
        {preview && <img src={preview} alt={t("Your payment screenshot")} className="mx-auto max-h-48 rounded-lg border border-sky-border" />}</div></div>}
    </section>
    <section className={`${card} space-y-3`}>{memTier && (memAll.discounts.length > 0 || memAll.freeShipping) && <div className="rounded-2xl border border-[#D6E6FB] bg-[#EEF4FF] p-3.5 text-sm font-bold text-[#5B3FC8]"><span>{t("Your {name} member special is applied automatically", { name: memTier.name })}</span><span className="block text-xs font-normal text-mute">{[...memAll.discounts.map((d) => `${d.name}: −${money(d.cents / 100)}`), ...(memAll.freeShipping ? [t("Free delivery")] : [])].join(" · ")} {t("Each use counts toward your monthly limit.")}</span></div>}
    <div><label className="block">{t("Got a discount code?")}<span className="mt-1 flex gap-2"><input value={code} placeholder={t("Example: TOY10")} onChange={(e) => { setCode(e.target.value.toUpperCase()); setApplied(null); setCodeMsg(""); }} maxLength={40} autoComplete="off" disabled={noCode} className={`${cls} font-mono uppercase disabled:cursor-not-allowed disabled:opacity-50`} />
      <button type="button" onClick={applyCode} disabled={noCode || checking || !code.trim()} className="mt-1 rounded-full bg-[#E6EEFF] px-5 font-extrabold text-[#2B3FA8] hover:bg-[#D5E3FF] disabled:opacity-50">{checking ? "…" : t("Apply")}</button></span></label>
      <p className="mt-1 text-xs text-mute">{noCode ? t("Discount codes are for non-members. Your member specials are already applied for you!") : t("Get 10% to 50% off products that have no discount. Not for members or pre-order toys.")}</p>{applied && !noCode && <p role="status" className="mt-1 text-sm text-green-700">{t("Code {code} applied", { code: applied.code })}: −{money(discount)}</p>}{codeMsg && <p role="alert" className="mt-1 text-sm text-red-700">{codeMsg}</p>}</div></section>
    {err && <p role="alert" className="text-red-700">{err}</p>}
    {method === "QR_IMAGE" && !file && <p className="text-xs text-mute">{t("Upload your payment screenshot to enable the \"I have paid\" button.")}</p>}
</form>
    <aside className="h-fit space-y-4 rounded-3xl border border-white bg-white/90 p-5 shadow-soft lg:sticky lg:top-24"><h2 className={cardTitle}>{t("Order summary")}</h2>
      <MemberPanel billCents={goodsC} />
      <div className="border-t border-sky-border pt-3"><div className="flex items-center justify-between"><p className="font-display text-lg font-extrabold text-[#2B1A8F]">{t("Order Breakdown")}</p><span className="text-xs text-mute">{items.reduce((n, x) => n + x.l.qty, 0)} {t("items")}</span></div>
        <SecHead>1. {t("Subtotal")}</SecHead>
        {items.map(({ l, p }) => <Line key={`${l.id}|${l.opt ?? ""}`} label={`${p!.name}${l.opt ? ` (${l.opt})` : ""} × ${l.qty}`} value={money(Math.round((p!.salePrice ?? p!.price) * 100) * l.qty / 100)} />)}
        {gifts.map((g) => <Line key={g.campaignId} label={`🎁 ${g.name} × ${g.qty}`} value={t("FREE")} cls="text-green-700" />)}
        <Line label={t("Delivery") + (area === "PHNOM_PENH" ? ` (${t("Phnom Penh")})` : ` (${t("Province")})`)} value={freeShip || mem.freeShipping ? t("FREE") : money(ship)} cls={`text-mute ${freeShip || mem.freeShipping ? "text-green-700" : ""}`} />
        <SecHead>2. {t("Applied loyalty discounts")}</SecHead>
        {autos.length === 0 && !applied ? <Line label={t("No loyalty discounts applied")} value="$0.00" cls="text-mute" /> : <>{autos.map((a) => <Line key={a.id} label={a.name} value={`−${money(a.cents / 100)}`} cls="text-green-700" />)}{applied && <Line label={`${t("Discount")} (${applied.code})`} value={`−${money(discount)}`} cls="text-green-700" />}</>}
        {memTier && mem.freeShipping && !freeShip && <Line label={t("{name} member: Free delivery", { name: memTier.name })} value={t("FREE")} cls="text-green-700" />}
        <p className="mt-3 flex items-baseline justify-between border-t border-sky-border pt-3"><span className="font-extrabold text-[#2B1A8F]">{t("Total due")}</span><span className="text-2xl font-extrabold text-[#2B1A8F]">{money(totalC / 100)}</span></p>
        {split && <div className="mt-2 space-y-0.5"><Line label={split.balanceCents > 0 ? t("Deposit due now ({n}%)", { n: split.percent }) : t("Full price due now")} value={money(split.depositCents / 100)} cls="font-bold text-[#A97A0B]" />{split.balanceCents > 0 && <Line label={t("Balance at dispatch ({when})", { when: split.dispatch })} value={money(split.balanceCents / 100)} cls="text-mute" />}</div>}
        {user && promotions.membership.length > 0 && <PointsBox goodsCents={goodsC} />}</div>
      <button form="checkout-form" type="submit" disabled={busy || !!placed || !firstOn || (method === "QR_IMAGE" && !file)} className={`${bigBtn} disabled:opacity-60`}>{busy ? t("Sending…") : <>{method === "QR_IMAGE" ? t("I have paid") : method === "BAKONG" ? t("Continue to KHQR") : t("Checkout")} · {money(payNow)} <span aria-hidden="true">→</span></>}</button>
      <Link to="/cart" className="block text-center text-sm font-semibold text-mute hover:text-ink hover:underline">← {t("Back to cart")}</Link>
      <p className="text-center text-xs text-mute">{t("Your final total is confirmed when you place the order.")}</p></aside>
    <dialog ref={dlg} onClose={onClosePopup} className="max-w-sm rounded-3xl p-6 backdrop:bg-black/40"><h2 className="text-lg font-extrabold">{t("Let us confirm your payment together")}</h2>
      <p className="my-3 text-sm">{t("Thank you so much! We have sent your order and payment screenshot to our team. To confirm your payment faster, you can also message us with your order number")} <b>{placed}</b>.</p>
      <div className="space-y-2">{telegram && <a href={telegram} target="_blank" rel="noopener noreferrer" className={link}>Telegram</a>}{facebook && <a href={facebook} target="_blank" rel="noopener noreferrer" className={link}>{t("Facebook page")}</a>}{!telegram && !facebook && <a href={`mailto:${ADMIN_EMAIL}?subject=${encodeURIComponent(`Payment ${placed}`)}`} className={link}>{t("Email")} {ADMIN_EMAIL}</a>}</div>
      <form method="dialog" className="mt-4 text-center"><button className="rounded-full border border-sky-border px-6 py-2">{t("Close")}</button></form></dialog></div>);
}
