import { describe, it, expect } from "vitest";
import { decodeVlq, decodeMappings, parseDataUriSourceMap, matchSourceIndex, findGeneratedLocation, getSourceContent } from "../../src/debugger/sourcemap.js";

describe("VLQ", () => {
  it("decodes single-byte non-negative", () => {
    // 'A' = 0 → 0, 'C' = 2 → 1, 'E' = 4 → 2
    expect(decodeVlq("A", 0).value).toBe(0);
    expect(decodeVlq("C", 0).value).toBe(1);
    expect(decodeVlq("E", 0).value).toBe(2);
  });
  it("decodes single-byte negative", () => {
    // 'D' = 3, low bit 1 → negative, value = 3>>>1 = 1, so -1
    expect(decodeVlq("D", 0).value).toBe(-1);
  });
  it("decodes multi-byte continuation", () => {
    // 'qB' encodes 16: q = 42 (40 cont bit + 10 data), B = 1 → data 0 (cont bit not set), so value = 10 + (0<<5) = 10? not 16.
    // Use a value we can derive: 'a' = 26 in base64 → cont=0 (bit5=0? 26 = 011010, bit5 = 0), data = 26 → 26>>>1 = 13 (negative? bit0 = 0 → positive) → 13
    expect(decodeVlq("a", 0).value).toBe(13);
  });
  it("advances next pointer past consumed chars", () => {
    const r = decodeVlq("AC", 0);
    expect(r.next).toBe(1);
    const r2 = decodeVlq("AC", 1);
    expect(r2.next).toBe(2);
    expect(r2.value).toBe(1);
  });
});

describe("decodeMappings", () => {
  it("decodes a one-segment, one-line mapping", () => {
    // "AAAA" = [0,0,0,0] = genCol 0, sourceIdx 0, sourceLine 0, sourceCol 0
    const m = decodeMappings("AAAA");
    expect(m).toEqual([{ genLine: 0, genCol: 0, sourceIdx: 0, sourceLine: 0, sourceCol: 0 }]);
  });
  it("decodes multiple lines (semicolons reset genCol)", () => {
    // line0: AAAA  → (0,0,0,0)
    // line1: ACAA  → genCol delta 0, sourceIdx delta +1, sourceLine delta 0, sourceCol delta 0
    //         → (genCol=0, sourceIdx=1, sourceLine=0, sourceCol=0)
    const m = decodeMappings("AAAA;ACAA");
    expect(m[0]).toEqual({ genLine: 0, genCol: 0, sourceIdx: 0, sourceLine: 0, sourceCol: 0 });
    expect(m[1]).toEqual({ genLine: 1, genCol: 0, sourceIdx: 1, sourceLine: 0, sourceCol: 0 });
  });
  it("decodes single-field segments (genCol-only)", () => {
    const m = decodeMappings("A;A;A");
    expect(m).toEqual([
      { genLine: 0, genCol: 0 },
      { genLine: 1, genCol: 0 },
      { genLine: 2, genCol: 0 },
    ]);
  });
});

describe("parseDataUriSourceMap", () => {
  it("parses base64 data URI", () => {
    const payload = { version: 3, sources: ["a.ts"], mappings: "" };
    const b64 = Buffer.from(JSON.stringify(payload)).toString("base64");
    const sm = parseDataUriSourceMap(`data:application/json;charset=utf-8;base64,${b64}`);
    expect(sm).toEqual(payload);
  });
  it("returns null for non-data URIs", () => {
    expect(parseDataUriSourceMap("http://x/y.map")).toBeNull();
  });
});

describe("matchSourceIndex", () => {
  it("returns exact match before suffix", () => {
    expect(matchSourceIndex(["src/a.ts", "a.ts"], "a.ts")).toBe(1);
  });
  it("falls back to suffix match", () => {
    expect(matchSourceIndex(["src/app/app.component.ts"], "app.component.ts")).toBe(0);
  });
  it("returns -1 when nothing matches", () => {
    expect(matchSourceIndex(["src/foo.ts"], "bar.ts")).toBe(-1);
  });
});

describe("findGeneratedLocation + getSourceContent", () => {
  const map = {
    version: 3,
    sources: ["src/a.ts", "src/b.ts"],
    sourcesContent: ["a content", "b content"],
    // 3 generated lines:
    //   line0: maps gen(0,0) → b.ts (idx 1), source line 5
    //   line1: maps gen(1,0) → a.ts (idx 0), source line 10
    //   line2: maps gen(2,4) → a.ts (idx 0), source line 10  (alternate gen loc for same source line)
    // Build mappings manually.
    // For idx 1, sourceLine 5, sourceCol 0: VLQ encode [0, 1, 5, 0] = "ACKA"
    //   0 → 'A', 1 → 'C', 5 → 'K' (5*2=10 → K), 0 → 'A'
    // For idx 0 (delta -1), sourceLine 10 (delta +5), sourceCol 0: VLQ encode [0, -1, 5, 0] = "ADKA"
    //   -1 encoded: (1<<1)|1 = 3 → 'D'
    //   5 encoded: 10 → 'K'
    // For idx 0 (delta 0), sourceLine 10 (delta 0), sourceCol 0 (delta 0): VLQ encode [4, 0, 0, 0] = "IAAA"
    //   4 encoded: (4<<1)|0 = 8 → 'I'
    mappings: "ACKA;ADKA;IAAA",
  };

  it("finds the generated location for a source line", () => {
    const r = findGeneratedLocation(map, "src/a.ts", 10);
    // Two segments map a.ts line 10: gen(1,0) and gen(2,4) — prefer the smallest.
    expect(r).toEqual({ genLine: 1, genCol: 0, sourceIdx: 0 });
  });

  it("matches by suffix", () => {
    const r = findGeneratedLocation(map, "a.ts", 10);
    expect(r?.genLine).toBe(1);
  });

  it("returns null when no mapping exists for that line", () => {
    expect(findGeneratedLocation(map, "src/a.ts", 999)).toBeNull();
  });

  it("getSourceContent returns the source body", () => {
    expect(getSourceContent(map, "src/a.ts")).toBe("a content");
    expect(getSourceContent(map, "src/missing.ts")).toBeNull();
  });
});
