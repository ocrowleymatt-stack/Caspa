import { describe, expect, it } from "vitest";
import { scanProse } from "./caspa-editorial-quality";
describe("CASPA editorial signals", () => {
  it("detects exact repeated sentences with source offsets", () => {
    const text = "The station clock stopped at midnight. The station clock stopped at midnight.";
    const flags = scanProse(text).filter(f => f.kind === "repeated-sentence");
    expect(flags).toHaveLength(1);
    expect(text.slice(flags[0].start, flags[0].end)).toBe(flags[0].excerpt);
  });
  it("detects stock phrasing without rewriting prose", () => {
    const text = "Little did she know the train had already left.";
    expect(scanProse(text).some(f => f.kind === "stock-phrase")).toBe(true);
    expect(text).toBe("Little did she know the train had already left.");
  });
  it("does not flag unique short prose", () => {
    expect(scanProse("The door opened. Nobody entered.")).toEqual([]);
  });
});
