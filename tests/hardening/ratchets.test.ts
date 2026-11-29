import { describe, it, expect } from "vitest";
import path from "node:path";
import {
  scanTypeScriptSource,
  scanLeanSource,
  scanHardcodedHomePaths,
  lexLeanIdentifiers,
  runAllRatchets,
} from "@/scripts/check_architecture_ratchets.mjs";

describe("Architecture Ratchets: TypeScript AST Scanner", () => {
  it("catches explicit any while ignoring comments and strings mentioning any", () => {
    const bad = `
      export function f(x: any): Promise<any> {
        return (x as any);
      }
    `;
    const badViolations = scanTypeScriptSource(bad, "lib/sample.ts");
    expect(badViolations.filter((v) => v.rule === "no-explicit-any")).toHaveLength(3);

    const good = `
      // never use any here
      export const note = "any value as any";
      export function ok(x: unknown): string { return String(x); }
    `;
    expect(scanTypeScriptSource(good, "lib/sample.ts")).toHaveLength(0);
  });

  it("catches eval, Function constructor, dangerouslySetInnerHTML, innerHTML, and server raw fetch", () => {
    const badTsx = `
      export function Comp({ html }: { html: string }) {
        eval("1+1");
        globalThis["eval"]("2+2");
        const fn = new Function("return 1");
        const fn2 = new globalThis["Function"]("return 2");
        const el = {} as HTMLElement;
        el.innerHTML = html;
        el["outerHTML"] = html;
        return <div dangerouslySetInnerHTML={{ __html: html }} />;
      }
    `;
    const rules = new Set(scanTypeScriptSource(badTsx, "components/bad.tsx").map((v) => v.rule));
    expect(rules.has("no-eval")).toBe(true);
    expect(rules.has("no-function-ctor")).toBe(true);
    expect(rules.has("no-inner-html")).toBe(true);
    expect(rules.has("no-dangerous-html")).toBe(true);

    const rawFetchServer = `
      export async function GET() {
        await globalThis["fetch"]("https://example.com");
        return fetch("https://example.com");
      }
    `;
    expect(
      scanTypeScriptSource(rawFetchServer, "app/api/test/route.ts").filter(
        (v) => v.rule === "no-raw-server-fetch"
      )
    ).toHaveLength(2);

    // Client hooks calling internal relative fetch are permitted when checkRawFetch is false
    expect(scanTypeScriptSource(rawFetchServer, "hooks/use-foo.ts")).toHaveLength(0);
  });
});

describe("Architecture Ratchets: Full Lean 4 Lexer", () => {
  it("ignores banned tokens inside line comments, nested block comments, raw strings, standard strings, and char literals", () => {
    const safeLean = [
      "-- sorry admit axiom example native_decide sorryAx ofReduceBool trustCompiler",
      "/- outer comment /- nested sorry admit axiom example -/ still in outer comment native_decide -/",
      'def msg1 := "sorry admit axiom example native_decide \\"still string\\" sorryAx"',
      'def raw1 := r"sorry admit axiom \\ native_decide"',
      'def raw2 := r#"has " and \\" quote and sorry and admit and axiom"#',
      'def raw3 := r##"has "# inside and sorryAx and example "##',
      `def ch1 := '"' -- quote char literal MUST NOT open a string!`,
      `def ch2 := '\\x22'`,
      `def ch3 := '\\''`,
      `def s1 := s!"plain sorry admit example text without interpolation"`,
      `def s2 := s! "plain sorry text with space after bang"`,
      `def x' := 42`,
      `theorem ok : True := trivial`,
    ].join("\n");

    expect(scanLeanSource(safeLean, "formal/lean/Test.lean")).toHaveLength(0);
  });

  it("correctly terminates 0-hash raw strings on literal quotes (even after backslash)", () => {
    // In Lean 4, backslashes do NOT escape quotes in raw strings r"..."
    const rawUnescapedBreak = 'def r := r"ends at backslash-quote \\" ++ sorry';
    const v = scanLeanSource(rawUnescapedBreak, "formal/lean/RawBreak.lean");
    expect(v.length).toBeGreaterThanOrEqual(1);
    expect(v[0].message).toContain("sorry");
  });

  it("catches banned tokens inside recursive interpolated strings [A-Za-z0-9_]+!\\s*\"...\" without blanking {...}", () => {
    const interpBad = `def sneaky := s!"outer {s!"inner {sorry}"}"`;
    const v1 = scanLeanSource(interpBad, "formal/lean/Sneaky.lean");
    expect(v1.length).toBeGreaterThanOrEqual(1);
    expect(v1[0].message).toContain("sorry");

    const customInterpBad = `def sneaky2 := m!"value = {Lean.ofReduceBool}"`;
    const v2 = scanLeanSource(customInterpBad, "formal/lean/Sneaky2.lean");
    expect(v2.length).toBeGreaterThanOrEqual(1);
    expect(v2[0].message).toContain("ofReduceBool");

    const spacedInterpBad = `def sneaky3 := my_fmt2!   "outer {m!  "inner {admit}"}"`;
    const v3 = scanLeanSource(spacedInterpBad, "formal/lean/Sneaky3.lean");
    expect(v3.length).toBeGreaterThanOrEqual(1);
    expect(v3[0].message).toContain("admit");

    const escapedQuoteBeforeRealCode = `def sneaky4 := s!"hello \\\\" ++ sorry`;
    const v4 = scanLeanSource(escapedQuoteBeforeRealCode, "formal/lean/Sneaky4.lean");
    expect(v4.length).toBeGreaterThanOrEqual(1);
    expect(v4[0].message).toContain("sorry");
  });

  it("handles quote char literal '\"' followed by real sorry code (does not swallow sorry as string!)", () => {
    const afterQuoteChar = `
      def q := '"'
      theorem broken : False := by sorry
    `;
    const v = scanLeanSource(afterQuoteChar, "formal/lean/QuoteChar.lean");
    expect(v.length).toBeGreaterThanOrEqual(1);
    expect(v[0].message).toContain("sorry");

    const afterHexEscapeChar = `
      def q2 := '\\x22'
      axiom bogus : False
    `;
    const v2 = scanLeanSource(afterHexEscapeChar, "formal/lean/HexChar.lean");
    expect(v2.length).toBeGreaterThanOrEqual(1);
    expect(v2[0].message).toContain("axiom");
  });

  it("catches admit, native_decide, trustCompiler, sorryAx, and anonymous example", () => {
    const badSamples = [
      "theorem t1 : 1 = 1 := by native_decide",
      "theorem t2 : False := by admit",
      "example : True := trivial",
      "example : False := by sorry",
      "def bad := Lean.trustCompiler",
      "def bad2 := sorryAx",
      "def bad3 := «sorry»",
      "def bad4 := «admit»",
    ];
    for (const sample of badSamples) {
      expect(scanLeanSource(sample, "formal/lean/Bad.lean").length, sample).toBeGreaterThanOrEqual(1);
    }

    // Verify lexLeanIdentifiers distinguishes primed identifiers from char literals
    const toks = lexLeanIdentifiers("def x' := 1\ndef y' := x'").map((t) => t.text);
    expect(toks).toContain("x'");
    expect(toks).toContain("y'");
  });
});

describe("Architecture Ratchets: Hardcoded Paths & Full Repository Check", () => {
  it("flags hardcoded /home/<user> paths and passes cleanly on repository", () => {
    const samplePath = ["const p = '", "/", "home", "/alice/secret';"].join("");
    expect(scanHardcodedHomePaths(samplePath, "scripts/bad.mjs")).toHaveLength(1);
    expect(scanHardcodedHomePaths("const p = '/usr/local/bin';", "scripts/ok.mjs")).toHaveLength(0);

    const repoRoot = path.resolve(process.cwd());
    const report = runAllRatchets(repoRoot);
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.tsFileCount).toBeGreaterThan(50);
    expect(report.leanFileCount).toBeGreaterThanOrEqual(4);
  });
});
