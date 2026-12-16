import { describe, expect, it } from "vitest";
import { bailianBillableCharacters, bailianPriceLabel } from "./bailian-speech";

describe("Bailian Beijing TTS preview", () => {
  it("counts Han as two and spaces, punctuation, digits and other code points once", () => {
    expect(bailianBillableCharacters(" 中A文123 ")).toBe(8);
    expect(bailianBillableCharacters("你好，A 2！")).toBe(9);
    expect(bailianBillableCharacters("𠀀🎙")).toBe(3);
  });
  it("does not present a fractional cost as free or round individual lines before summing", () => {
    expect([0, 1, 71, 72, 1000, 10000].map(bailianPriceLabel)).toEqual(["¥0.00", "<¥0.01", "<¥0.01", "¥0.01", "¥0.14", "¥1.40"]);
  });
});
