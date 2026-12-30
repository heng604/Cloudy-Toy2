import { describe, it, expect } from "vitest";
import { discountInfo, toProduct } from "../shared/products";
describe("discountInfo", () => {
  it("works out % and savings", () => {
    expect(discountInfo(18, 14.4)).toEqual({ percent: 20, savings: 3.6 });
    expect(discountInfo(20.5, 19.65)).toEqual({ percent: 4, savings: 0.85 });
  });
  it("is null without a discount", () => {
    for (const [a, b] of [[undefined, 10], [10, 10], [8, 10], [10, 0]] as const) expect(discountInfo(a, b)).toBeNull();
  });
});

describe("reading a saved product back", () => {
  const row = { id: "1", slug: "doll", name: "Doll", sku: "D-1", price: "20.50", sale_price: "19.65", stock: 5, created_at: "", category: null, description: null, images: null, active: true };
  it("keeps the sale price from the database", () => {
    expect(toProduct(row)).toMatchObject({ price: 20.5, salePrice: 19.65 });
    expect(toProduct({ ...row, sale_price: null }).salePrice).toBeUndefined();
  });
});
