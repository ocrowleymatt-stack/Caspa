import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scanProse } from "../src/lib/caspa-editorial-quality";
describe("CASPA editorial signals", () => {
  it("detects exact repeated sentences with source offsets", () => {
    const text = "The station clock stopped at midnight. The station clock stopped at midnight.";
    const flags = scanProse(text).filter(f => f.kind === "repeated-sentence");
    assert.equal(flags.length, 1);
    assert.equal(text.slice(flags[0].start, flags[0].end), flags[0].excerpt);
  });
  it("detects stock phrasing without rewriting prose", () => {
    const text = "Little did she know the train had already left.";
    assert.ok(scanProse(text).some(f => f.kind === "stock-phrase"));
  });
  it("does not flag unique short prose", () => {
    assert.deepEqual(scanProse("The door opened. Nobody entered."), []);
  });
});
