import { describe, expect, it } from "vitest";
import { parseTsc } from "../src/server/core/parsers/tsc.js";

describe("parseTsc", () => {
  it("mengurai baris error tsc --pretty false", () => {
    const out = [
      "src/index.ts(7,14): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/index.ts(10,24): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.",
      "baris ini bukan diagnostic",
    ].join("\n");
    const d = parseTsc(out);
    expect(d).toHaveLength(2);
    expect(d[0]).toEqual({ file: "src/index.ts", line: 7, col: 14, severity: "error", code: "TS2322", message: "Type 'string' is not assignable to type 'number'." });
    expect(d[1]!.code).toBe("TS2345");
  });

  it("menghasilkan array kosong untuk output bersih", () => {
    expect(parseTsc("")).toEqual([]);
  });
});
