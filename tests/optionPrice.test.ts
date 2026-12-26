import { describe, it, expect } from "vitest";
import { parseOptions, serializeOptions, forOption, allSoldOut, optionPriceList } from "../shared/products";
import { computeTotals } from "../shared/pricing";
const variants = serializeOptions([{ name: "Design", values: ["Set", "Box", "One"], prices: { Set: "22", Box: 99 }, soldOut: ["Box"] }]);
const options = parseOptions(variants);
const catalog = new Map([["a", { id: "a", name: "Toy", priceCents: 1000, saleCents: 800, stock: 5, active: true, options }]]);
describe("price and sold out per choice", () => {
  it("charges the choice price, else the product price", () => {
    const t = computeTotals([{ productId: "a", qty: 1, option: "Design: Set" }, { productId: "a", qty: 1, option: "Design: One" }], catalog, 0);
    expect(t.items.map((i) => i.unitCents)).toEqual([2200, 800]);
  });
  it("refuses a sold-out choice", () => { expect(() => computeTotals([{ productId: "a", qty: 1, option: "Design: Box" }], catalog, 0)).toThrow("INSUFFICIENT_STOCK"); });
  it("helpers", () => {
    expect(forOption({ price: 10, salePrice: 8 as number | undefined, stock: 5 }, options, "Design: Box").stock).toBe(0);
    expect(optionPriceList({ price: 10, variants })).toEqual([10, 22]);
    expect(allSoldOut(options)).toBe(false);
  });
});
