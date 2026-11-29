#!/usr/bin/env node
// Architecture & Formal-Verification Ratchets (AST + Full Lean 4 Lexer).
// Zero regex shortcuts for TypeScript or Lean syntax.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".lake",
  "__pycache__",
  "states",
  "coverage",
  "out",
  "build",
]);

export const EXPECTED_TLA_SHA256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

export const BANNED_LEAN_TOKENS = new Set([
  "sorry",
  "admit",
  "axiom",
  "example",
  "native_decide",
  "sorryAx",
  "ofReduceBool",
  "trustCompiler",
]);

const SERVER_RAW_FETCH_ROOTS = [
  "app/api/",
  "lib/extraction/",
  "lib/llm/providers/",
  "lib/db/",
  "lib/crypto/",
  "lib/auth/",
  "lib/sync/push.ts",
  "lib/sync/pull.ts",
];

const HARDCODED_HOME_RE = new RegExp(["/", "home", "/[A-Za-z0-9._-]+"].join(""));

function walkFiles(rootDir, predicate, relPrefix = "") {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const abs = path.join(rootDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkFiles(abs, predicate, rel));
    } else if (entry.isFile() && predicate(rel)) {
      results.push({ abs, rel });
    }
  }
  return results;
}

/**
 * TypeScript Compiler API AST scanner:
 * - Zero explicit `any`
 * - Zero `eval(...)`, `new Function(...)`, `Function(...)`, `dangerouslySetInnerHTML`, `.innerHTML`/`.outerHTML`
 * - Zero raw `fetch(...)` in server directories outside Layer-0 `lib/primitives/http-safe.ts`
 */
export function scanTypeScriptSource(sourceText, relPath, options = {}) {
  const violations = [];
  const checkRawFetch = options.checkRawFetch ?? SERVER_RAW_FETCH_ROOTS.some((p) => relPath.startsWith(p));
  const scriptKind = relPath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : relPath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : relPath.endsWith(".js") || relPath.endsWith(".mjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );

  function addViolation(rule, node, message) {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({
      rule,
      file: relPath,
      line: line + 1,
      col: character + 1,
      message,
    });
  }

  function visit(node) {
    // 1. Explicit `any`
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      addViolation("no-explicit-any", node, "Explicit `any` type is forbidden");
    }

    // 2. Dangerous dynamic execution: eval(...) / Function(...) / new Function(...)
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        if (expr.text === "eval") {
          addViolation("no-eval", node, "`eval()` is forbidden");
        } else if (expr.text === "Function") {
          addViolation("no-function-ctor", node, "`Function()` constructor is forbidden");
        } else if (checkRawFetch && expr.text === "fetch") {
          addViolation(
            "no-raw-server-fetch",
            node,
            "Raw `fetch()` forbidden in server code; use Layer-0 `safeFetch` from lib/primitives/http-safe.ts"
          );
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        if (expr.name.text === "eval") {
          addViolation("no-eval", node, "Indirect `.eval()` is forbidden");
        } else if (expr.name.text === "Function") {
          addViolation("no-function-ctor", node, "Indirect `.Function()` constructor is forbidden");
        } else if (checkRawFetch && expr.name.text === "fetch") {
          const base = expr.expression.getText(sf);
          if (base === "globalThis" || base === "window" || base === "self") {
            addViolation(
              "no-raw-server-fetch",
              node,
              "Raw `globalThis.fetch()` forbidden in server code; use Layer-0 `safeFetch`"
            );
          }
        }
      } else if (
        ts.isElementAccessExpression(expr) &&
        expr.argumentExpression &&
        ts.isStringLiteral(expr.argumentExpression)
      ) {
        const key = expr.argumentExpression.text;
        if (key === "eval") {
          addViolation("no-eval", node, "Bracket `['eval']()` is forbidden");
        } else if (key === "Function") {
          addViolation("no-function-ctor", node, "Bracket `['Function']()` is forbidden");
        } else if (checkRawFetch && key === "fetch") {
          const base = expr.expression.getText(sf);
          if (base === "globalThis" || base === "window" || base === "self") {
            addViolation(
              "no-raw-server-fetch",
              node,
              "Bracket `globalThis['fetch']()` forbidden in server code; use Layer-0 `safeFetch`"
            );
          }
        }
      }
    }

    if (ts.isNewExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr) && expr.text === "Function") {
        addViolation("no-function-ctor", node, "`new Function()` is forbidden");
      } else if (ts.isPropertyAccessExpression(expr) && expr.name.text === "Function") {
        addViolation("no-function-ctor", node, "`new *.Function()` is forbidden");
      } else if (
        ts.isElementAccessExpression(expr) &&
        expr.argumentExpression &&
        ts.isStringLiteral(expr.argumentExpression) &&
        expr.argumentExpression.text === "Function"
      ) {
        addViolation("no-function-ctor", node, "`new *['Function']()` is forbidden");
      }
    }

    // 3. Dangerous DOM HTML injection sinks
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === "dangerouslySetInnerHTML") {
      addViolation("no-dangerous-html", node, "`dangerouslySetInnerHTML` is forbidden");
    }
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "dangerouslySetInnerHTML"
    ) {
      addViolation("no-dangerous-html", node, "`dangerouslySetInnerHTML` is forbidden");
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      (node.name.text === "innerHTML" || node.name.text === "outerHTML")
    ) {
      addViolation("no-inner-html", node, `\`${node.name.text}\` sink is forbidden`);
    }
    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      ts.isStringLiteral(node.argumentExpression) &&
      (node.argumentExpression.text === "innerHTML" ||
        node.argumentExpression.text === "outerHTML")
    ) {
      addViolation(
        "no-inner-html",
        node,
        `Bracket \`${node.argumentExpression.text}\` sink is forbidden`
      );
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function isIdentStart(ch) {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    ch === "_"
  );
}

function isIdentContinue(ch) {
  return (
    isIdentStart(ch) ||
    (ch >= "0" && ch <= "9") ||
    ch === "'" ||
    ch === "?" ||
    ch === "!"
  );
}

/**
 * Full character-level Lean 4 lexer handling:
 * - Line comments `-- ...\n`
 * - Nested block comments `/- ... /- ... -/ ... -/`
 * - Raw string literals `r#*"..."#*`
 * - Recursive interpolated string literals `[A-Za-z0-9_]*!"...{expr}..."` WITHOUT blanking `{...}`
 * - Standard double-quoted strings with escapes (`\"`, `\\`, `\xNN`, `\uNNNN`)
 * - Character literals (`'a'`, `'"'`, `'\''`, `'\x22'`, `'\u0022'`) without colliding with primed identifiers (`x'`)
 * - Escaped identifiers `«...»`
 *
 * Returns array of `{ text, line, col }` code identifier tokens outside comments and string text.
 */
export function lexLeanIdentifiers(source) {
  const n = source.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;

  function advance(count = 1) {
    for (let k = 0; k < count && i < n; k++) {
      if (source[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  }

  function skipLineComment() {
    while (i < n && source[i] !== "\n") {
      advance(1);
    }
  }

  function skipNestedBlockComment() {
    // Assumes positioned at `/-`
    advance(2);
    let depth = 1;
    while (i < n && depth > 0) {
      if (source[i] === "/" && source[i + 1] === "-") {
        depth++;
        advance(2);
      } else if (source[i] === "-" && source[i + 1] === "/") {
        depth--;
        advance(2);
      } else {
        advance(1);
      }
    }
  }

  function consumeEscapeSequence() {
    // Assumes positioned at `\`
    if (i >= n) return;
    advance(1); // consume `\`
    if (i >= n) return;
    const ch = source[i];
    if (ch === "x") {
      advance(1);
      for (let k = 0; k < 2 && i < n && /[0-9a-fA-F]/.test(source[i]); k++) {
        advance(1);
      }
    } else if (ch === "u") {
      advance(1);
      for (let k = 0; k < 4 && i < n && /[0-9a-fA-F]/.test(source[i]); k++) {
        advance(1);
      }
    } else {
      advance(1);
    }
  }

  function skipStandardString() {
    // Assumes positioned at `"`
    advance(1);
    while (i < n) {
      if (source[i] === "\\") {
        consumeEscapeSequence();
      } else if (source[i] === '"') {
        advance(1);
        return;
      } else {
        advance(1);
      }
    }
  }

  function trySkipRawString() {
    // Match `r#*"..."#*` where `r` is NOT part of a larger identifier
    if (source[i] !== "r") return false;
    let j = i + 1;
    let hashes = 0;
    while (j < n && source[j] === "#") {
      hashes++;
      j++;
    }
    if (j >= n || source[j] !== '"') return false;

    // Advance past `r#*"`
    advance(1 + hashes + 1);
    const closing = '"' + "#".repeat(hashes);
    while (i < n) {
      if (source.startsWith(closing, i)) {
        advance(closing.length);
        return true;
      }
      advance(1);
    }
    return true;
  }

  function trySkipCharLiteral() {
    // Assumes positioned at `'` and NOT immediately after an identifier char
    if (source[i] !== "'") return false;
    if (i + 1 >= n) return false;

    if (source[i + 1] === "\\") {
      let j = i + 2;
      if (j >= n) return false;
      if (source[j] === "x") {
        j += 1;
        let hex = 0;
        while (j < n && hex < 2 && /[0-9a-fA-F]/.test(source[j])) {
          j++;
          hex++;
        }
      } else if (source[j] === "u") {
        j += 1;
        let hex = 0;
        while (j < n && hex < 4 && /[0-9a-fA-F]/.test(source[j])) {
          j++;
          hex++;
        }
      } else {
        j += 1;
      }
      if (j < n && source[j] === "'") {
        advance(j - i + 1);
        return true;
      }
      return false;
    }

    if (i + 2 < n && source[i + 1] !== "\n" && source[i + 1] !== "'" && source[i + 2] === "'") {
      advance(3);
      return true;
    }
    return false;
  }

  function lexInterpolatedString() {
    // Assumes positioned at `"` immediately following `[A-Za-z0-9_]*!`
    advance(1); // consume opening `"`
    while (i < n) {
      if (source[i] === "\\") {
        consumeEscapeSequence();
      } else if (source[i] === '"') {
        advance(1);
        return;
      } else if (source[i] === "{") {
        advance(1); // enter Lean interpolation expression
        lexCodeBlock(true);
      } else {
        advance(1);
      }
    }
  }

  function tryConsumeWhitespaceThenInterpolatedString() {
    let j = i;
    while (j < n && /\s/.test(source[j])) {
      j++;
    }
    if (j < n && source[j] === '"') {
      advance(j - i);
      lexInterpolatedString();
      return true;
    }
    return false;
  }

  function lexCodeBlock(stopOnClosingBrace) {
    let braceDepth = 0;

    while (i < n) {
      const ch = source[i];
      const next = source[i + 1];

      // Line comment
      if (ch === "-" && next === "-") {
        skipLineComment();
        continue;
      }

      // Nested block comment
      if (ch === "/" && next === "-") {
        skipNestedBlockComment();
        continue;
      }

      // Track nested braces inside an interpolation `{ ... }`
      if (ch === "{") {
        if (stopOnClosingBrace) braceDepth++;
        advance(1);
        continue;
      }
      if (ch === "}") {
        advance(1);
        if (stopOnClosingBrace) {
          if (braceDepth === 0) return;
          braceDepth--;
        }
        continue;
      }

      // Escaped identifier `«...»`
      if (ch === "«") {
        const startLine = line;
        const startCol = col;
        advance(1);
        let ident = "";
        while (i < n && source[i] !== "»") {
          ident += source[i];
          advance(1);
        }
        if (i < n && source[i] === "»") advance(1);
        if (ident) {
          tokens.push({ text: ident, line: startLine, col: startCol });
        }
        continue;
      }

      // Character literal (e.g. `'"'`, `'\x22'`, `'a'`)
      if (ch === "'") {
        const prev = i > 0 ? source[i - 1] : "";
        if (!isIdentContinue(prev) && trySkipCharLiteral()) {
          continue;
        }
        advance(1);
        continue;
      }

      // Raw string literal `r#*"..."#*`
      if (ch === "r" && trySkipRawString()) {
        continue;
      }

      // Prefix-less interpolated string `!"..."` or `! "..."`
      if (ch === "!") {
        advance(1); // consume `!`
        if (tryConsumeWhitespaceThenInterpolatedString()) {
          continue;
        }
        continue;
      }

      // Standard double-quoted string `"..."`
      if (ch === '"') {
        skipStandardString();
        continue;
      }

      // Digit-prefixed interpolated macro `[A-Za-z0-9_]+!\s*"..."` edge case
      if (ch >= "0" && ch <= "9") {
        let j = i;
        while (j < n && /[A-Za-z0-9_]/.test(source[j])) j++;
        if (j < n && source[j] === "!") {
          let k = j + 1;
          while (k < n && /\s/.test(source[k])) k++;
          if (k < n && source[k] === '"') {
            advance(k - i);
            lexInterpolatedString();
            continue;
          }
        }
        advance(1);
        continue;
      }

      // Identifier or interpolated string prefix `[A-Za-z0-9_]+!\s*"..."`
      if (isIdentStart(ch)) {
        const startIdx = i;
        const startLine = line;
        const startCol = col;
        while (i < n && isIdentContinue(source[i])) {
          advance(1);
        }
        const word = source.slice(startIdx, i);

        // If identifier ends with `!` followed by optional whitespace and `"`,
        // this is `[A-Za-z0-9_]+!\s*"..."` — lex recursively WITHOUT blanking `{...}`!
        if (word.endsWith("!") && tryConsumeWhitespaceThenInterpolatedString()) {
          continue;
        }

        // Also handle identifier immediately followed by `!\s*"`
        if (i < n && source[i] === "!") {
          const savedI = i;
          const savedLine = line;
          const savedCol = col;
          advance(1);
          if (tryConsumeWhitespaceThenInterpolatedString()) {
            continue;
          }
          i = savedI;
          line = savedLine;
          col = savedCol;
        }

        tokens.push({ text: word, line: startLine, col: startCol });
        continue;
      }

      advance(1);
    }
  }

  lexCodeBlock(false);
  return tokens;
}

export function scanLeanSource(source, relPath) {
  const violations = [];
  const tokens = lexLeanIdentifiers(source);

  for (const tok of tokens) {
    // Split qualified names on '.' and check each segment as well as full token
    const parts = tok.text.split(".");
    for (const part of parts) {
      if (BANNED_LEAN_TOKENS.has(part)) {
        violations.push({
          rule: "no-banned-lean-token",
          file: relPath,
          line: tok.line,
          col: tok.col,
          message: `Forbidden Lean token \`${part}\` found in ${relPath}`,
        });
      }
    }
  }

  return violations;
}

export function scanHardcodedHomePaths(source, relPath) {
  const violations = [];
  const lines = source.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    if (HARDCODED_HOME_RE.test(lines[idx])) {
      violations.push({
        rule: "no-hardcoded-home-path",
        file: relPath,
        line: idx + 1,
        col: 1,
        message: `Hardcoded user home directory path found in ${relPath}:${idx + 1}`,
      });
    }
  }
  return violations;
}

export function runAllRatchets(rootDir = REPO_ROOT, options = {}) {
  const violations = [];
  let tsFileCount = 0;
  let leanFileCount = 0;

  // 1. TypeScript AST checks across app/, lib/, stores/, hooks/, contexts/, components/, types/
  const tsDirs = ["app", "lib", "stores", "hooks", "contexts", "components", "types"];
  for (const dir of tsDirs) {
    const files = walkFiles(
      path.join(rootDir, dir),
      (rel) => /\.(?:ts|tsx|mts|cts)$/.test(rel),
      dir
    );
    for (const file of files) {
      tsFileCount++;
      const src = fs.readFileSync(file.abs, "utf8");
      const checkRawFetch =
        SERVER_RAW_FETCH_ROOTS.some((p) => file.rel.startsWith(p)) &&
        file.rel !== "lib/primitives/http-safe.ts";
      violations.push(...scanTypeScriptSource(src, file.rel, { checkRawFetch }));
    }
  }

  // 2. Full Lean 4 lexical scan across formal/lean/**/*.lean
  const leanFiles = walkFiles(
    path.join(rootDir, "formal", "lean"),
    (rel) => rel.endsWith(".lean"),
    "formal/lean"
  );
  for (const file of leanFiles) {
    leanFileCount++;
    const src = fs.readFileSync(file.abs, "utf8");
    violations.push(...scanLeanSource(src, file.rel));
  }
  if (leanFileCount === 0) {
    violations.push({
      rule: "lean-proofs-present",
      file: "formal/lean",
      line: 1,
      col: 1,
      message: "No .lean files found under formal/lean",
    });
  }

  // 3. Zero hardcoded user home paths across tracked source/config/workflow/formal files
  const scanRoots = ["app", "lib", "stores", "hooks", "contexts", "components", "types", "scripts", "formal", ".github", "tests"];
  for (const dir of scanRoots) {
    const files = walkFiles(
      path.join(rootDir, dir),
      (rel) => /\.(?:ts|tsx|js|mjs|cjs|py|lean|tla|cfg|yml|yaml|json|sh)$/.test(rel),
      dir
    );
    for (const file of files) {
      const src = fs.readFileSync(file.abs, "utf8");
      violations.push(...scanHardcodedHomePaths(src, file.rel));
    }
  }

  // 4. Verify TLA+ v1.7.4 SHA256 pin in scripts/run_tla.py and CI workflow
  const runTlaPath = path.join(rootDir, "scripts", "run_tla.py");
  if (!fs.existsSync(runTlaPath)) {
    violations.push({
      rule: "tla-pin",
      file: "scripts/run_tla.py",
      line: 1,
      col: 1,
      message: "Missing scripts/run_tla.py",
    });
  } else {
    const runTlaSrc = fs.readFileSync(runTlaPath, "utf8");
    if (!runTlaSrc.includes("tla2tools-v1.7.4.jar") || !runTlaSrc.includes(EXPECTED_TLA_SHA256)) {
      violations.push({
        rule: "tla-pin",
        file: "scripts/run_tla.py",
        line: 1,
        col: 1,
        message: "scripts/run_tla.py must pin tla2tools-v1.7.4.jar with verified SHA256",
      });
    }
  }

  const ciPath = path.join(rootDir, ".github", "workflows", "ci.yml");
  if (!fs.existsSync(ciPath)) {
    violations.push({
      rule: "ci-workflow",
      file: ".github/workflows/ci.yml",
      line: 1,
      col: 1,
      message: "Missing .github/workflows/ci.yml",
    });
  } else {
    const ciSrc = fs.readFileSync(ciPath, "utf8");
    if (!/permissions:\s*\n\s*contents:\s*read/.test(ciSrc)) {
      violations.push({
        rule: "ci-permissions",
        file: ".github/workflows/ci.yml",
        line: 1,
        col: 1,
        message: ".github/workflows/ci.yml must set `permissions: contents: read`",
      });
    }
    if (!ciSrc.includes("v1.7.4") || !ciSrc.includes(EXPECTED_TLA_SHA256)) {
      violations.push({
        rule: "tla-pin",
        file: ".github/workflows/ci.yml",
        line: 1,
        col: 1,
        message: ".github/workflows/ci.yml must pin TLA+ v1.7.4 and its verified SHA256",
      });
    }
  }

  // 5. Verify Lean state-table export has zero drift (`--check`)
  if (!options.skipSubprocesses) {
    try {
      execFileSync(process.execPath, [path.join(rootDir, "scripts", "export_state_tables.mjs"), "--check"], {
        cwd: rootDir,
        stdio: "pipe",
      });
    } catch (err) {
      const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr) : String(err);
      violations.push({
        rule: "lean-export-drift",
        file: "formal/lean/IdeaforgeTables/Generated.lean",
        line: 1,
        col: 1,
        message: `Lean table export drift check failed: ${stderr.trim()}`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    tsFileCount,
    leanFileCount,
    violations,
  };
}

// Execute CLI only when invoked directly
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const report = runAllRatchets(REPO_ROOT);
  if (!report.ok) {
    console.error(`Architecture ratchets FAILED with ${report.violations.length} violation(s):`);
    for (const v of report.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line}:${v.col} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    `Architecture ratchets PASSED (${report.tsFileCount} TS/TSX files AST-audited, ${report.leanFileCount} Lean files lex-audited, 0 violations).`
  );
}
