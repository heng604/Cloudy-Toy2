import { ownPrice, optionPrice, optionSoldOut, type OptionGroup } from "./products";
export type PricedProduct = { options?: OptionGroup[]; id: string; name: string; priceCents: number; saleCents?: number | null; stock: number; active: boolean; backorder?: boolean };
export type Line = { productId: string; qty: number; option?: string };
/** Server-side totals in integer cents. Client-sent prices are never an input. */
export function computeTotals(lines: Line[], catalog: Map<string, PricedProduct>, shippingCents: number, discountCents = 0) {
  if (!lines.length) throw new Error("EMPTY_CART");
  let subtotal = 0;
  const items = lines.map((l) => {
    const p = catalog.get(l.productId);
    if (!p || !p.active) throw new Error("PRODUCT_UNAVAILABLE");
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > 99) throw new Error("INVALID_QTY");
    if (l.qty > p.stock && !p.backorder) throw new Error("INSUFFICIENT_STOCK");
    if (optionSoldOut(p.options ?? [], l.option)) throw new Error("INSUFFICIENT_STOCK");
    const chosen = ownPrice(optionPrice(p.options ?? [], l.option), p.priceCents / 100, p.saleCents != null ? p.saleCents / 100 : null);
    const unit = chosen ? Math.round(chosen * 100) : p.saleCents != null && p.saleCents < p.priceCents ? p.saleCents : p.priceCents;
    subtotal += unit * l.qty;
    return { productId: p.id, name: p.name, qty: l.qty, unitCents: unit, lineCents: unit * l.qty };
  });
  const discount = Math.min(Math.max(discountCents, 0), subtotal);
  return { items, subtotalCents: subtotal, discountCents: discount, shippingCents, totalCents: subtotal - discount + shippingCents };
}
