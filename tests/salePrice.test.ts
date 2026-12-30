import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { forOption, optionPriceList, parseOptions } from "../shared/products";
import { computeTotals } from "../shared/pricing";
const mem = vi.hoisted(() => ({ saved: [] as Record<string, unknown>[] }));
vi.mock("../server/lib/auth", () => { const pass = (_q: unknown, _s: unknown, n: () => void) => n(); return { requireAdmin: pass, requireUser: pass, userFromReq: () => null, adminOf: () => ({ email: "a@b.c", user_metadata: {} }), userOf: () => ({ email: "a@b.c" }), needs: () => pass, roleOf: () => "owner" }; });
vi.mock("../server/lib/productStore", async (orig) => ({ ...(await orig<object>()), skuTaken: async () => false, upsertProduct: async (p: Record<string, unknown>) => { mem.saved.push(p); return "id1"; }, deleteProductImages: async () => undefined }));
let server: Server, base = "";
beforeAll(async () => { const { default: app } = await import("../server/app"); server = app.listen(0); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`; });
afterAll(() => { server?.close(); });
const save = async (price: string, originalPrice: string) => { const fd = new FormData(); for (const [k, v] of Object.entries({ name: "Cloudie Plush Doll", sku: "CT-1", category: "Plushies", price, originalPrice, stock: "3" })) fd.set(k, v); return (await (await fetch(`${base}/admin/products/save`, { method: "POST", body: fd })).json()) as { ok?: boolean; error?: string }; };
describe("sale price / original price on the admin product form", () => {
  it("stores the original as price and the sale as salePrice", async () => { expect((await save("28", "34")).ok).toBe(true); expect(mem.saved.at(-1)).toMatchObject({ price: 34, salePrice: 28 }); });
  it("no original price means not on sale", async () => { for (const o of ["", "28"]) { expect((await save("28", o)).ok).toBe(true); expect(mem.saved.at(-1)).toMatchObject({ price: 28 }); expect(mem.saved.at(-1)!.salePrice).toBeUndefined(); } });
  it("rejects an original price below the sale price", async () => { const n = mem.saved.length; expect((await save("28", "20")).error).toMatch(/Original price/); expect(mem.saved.length).toBe(n); });
});

describe("sale price on a product whose choices have prices", () => {
  const variants = JSON.stringify([{ name: "Character", values: ["Zayne", "Caleb"], prices: { Zayne: 20.5, Caleb: 20.5 } }]);
  const p = { price: 20.5, salePrice: 19.65 as number | undefined, stock: 5 };
  it("keeps the sale when a choice has the same price as the product", () => {
    expect(forOption(p, parseOptions(variants), "Character: Zayne")).toMatchObject({ price: 20.5, salePrice: 19.65 });
    expect(optionPriceList({ ...p, variants })).toEqual([]);
    const cart = computeTotals([{ productId: "a", qty: 1, option: "Character: Zayne" }], new Map([["a", { id: "a", name: "Doll", priceCents: 2050, saleCents: 1965, stock: 5, active: true, options: parseOptions(variants) }]]), 0);
    expect(JSON.stringify(cart)).toContain("1965");
  });
  it("a choice with a different price still uses its own", () => {
    const v = JSON.stringify([{ name: "Character", values: ["Zayne", "Caleb"], prices: { Caleb: 25 } }]);
    expect(forOption(p, parseOptions(v), "Character: Caleb")).toMatchObject({ price: 25, salePrice: undefined });
    expect(optionPriceList({ ...p, variants: v })).toEqual([19.65, 25]);
  });
});
