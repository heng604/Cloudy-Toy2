import { describe, it, expect } from "vitest";
import { discountInfo } from "../shared/products";
describe("discountInfo", () => {
  it("works out % and savings", () => {
    expect(discountInfo(18, 14.4)).toEqual({ percent: 20, savings: 3.6 });
    expect(discountInfo(20.5, 19.65)).toEqual({ percent: 4, savings: 0.85 });
  });
  it("is null without a discount", () => {
    for (const [a, b] of [[undefined, 10], [10, 10], [8, 10], [10, 0]] as const) expect(discountInfo(a, b)).toBeNull();
  });
});
