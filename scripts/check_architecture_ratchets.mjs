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

export const EXPECTED_ELAN_SHA256 =
  "42b94d4244e8353142c456ec0e4ca6528fd898a6c604d4059f494e706e431f63";

export const BANNED_LEAN_TOKENS = new Set([
  "sorry",
  "admit",
  "axiom",
  "opaque",
  "example",
  "native_decide",
  "sorryAx",
  "ofReduceBool",
  "trustCompiler",
]);

const SERVER_RAW_FETCH_ROOTS = [
  "middleware.ts",
  "app/api/",
  "lib/extraction/",
  "lib/llm/providers/",
  "lib/llm/client.ts",
  "lib/llm/streaming.ts",
  "lib/db/",
  "lib/crypto/",
  "lib/auth/",
  "lib/sync/push.ts",
  "lib/sync/pull.ts",
];

const GLOBAL_RECEIVER_NAMES = new Set(["globalThis", "window", "self", "global"]);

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

function unwrapExpression(expr) {
  let current = expr;
  while (current) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (ts.isAsExpression(current)) {
      current = current.expression;
    } else if (ts.isTypeAssertionExpression(current)) {
      current = current.expression;
    } else if (ts.isNonNullExpression(current)) {
      current = current.expression;
    } else if (ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else if (
      ts.isBinaryExpression(current) &&
      current.operatorToken.kind === ts.SyntaxKind.CommaToken
    ) {
      current = current.right;
    } else {
      break;
    }
  }
  return current;
}

function extractStaticStringKey(expr) {
  if (!expr) return null;
  const unwrapped = unwrapExpression(expr);
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return unwrapped.text;
  }
  return null;
}

function isGlobalReceiver(expr) {
  if (!expr) return false;
  const unwrapped = unwrapExpression(expr);
  return ts.isIdentifier(unwrapped) && GLOBAL_RECEIVER_NAMES.has(unwrapped.text);
}

function isInsideTypeNode(node) {
  let curr = node.parent;
  while (curr) {
    if (ts.isTypeNode(curr) || ts.isTypeParameterDeclaration(curr)) {
      return true;
    }
    if (
      ts.isInterfaceDeclaration(curr) ||
      ts.isTypeAliasDeclaration(curr) ||
      ts.isTypeLiteralNode(curr)
    ) {
      return true;
    }
    curr = curr.parent;
  }
  return false;
}

function isIdentifierInValuePosition(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (isInsideTypeNode(node)) return false;

  // Property access member name (`obj.name`) is handled by PropertyAccessExpression check
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  // Object property key (`{ key: val }`) is not a variable reference
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  // Declaration names / bindings / labels / imports / exports
  if (
    (ts.isVariableDeclaration(parent) && parent.name === node) ||
    (ts.isParameter(parent) && parent.name === node) ||
    (ts.isFunctionDeclaration(parent) && parent.name === node) ||
    (ts.isFunctionExpression(parent) && parent.name === node) ||
    (ts.isClassDeclaration(parent) && parent.name === node) ||
    (ts.isClassExpression(parent) && parent.name === node) ||
    (ts.isMethodDeclaration(parent) && parent.name === node) ||
    (ts.isPropertyDeclaration(parent) && parent.name === node) ||
    (ts.isGetAccessorDeclaration(parent) && parent.name === node) ||
    (ts.isSetAccessorDeclaration(parent) && parent.name === node) ||
    (ts.isEnumDeclaration(parent) && parent.name === node) ||
    (ts.isEnumMember(parent) && parent.name === node) ||
    (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isNamespaceExport(parent) ||
    (ts.isLabeledStatement(parent) && parent.label === node) ||
    (ts.isBreakStatement(parent) && parent.label === node) ||
    (ts.isContinueStatement(parent) && parent.label === node) ||
    (ts.isJsxAttribute(parent) && parent.name === node) ||
    (ts.isJsxOpeningElement(parent) && parent.tagName === node) ||
    (ts.isJsxClosingElement(parent) && parent.tagName === node) ||
    (ts.isJsxSelfClosingElement(parent) && parent.tagName === node)
  ) {
    return false;
  }

  return true;
}

function extractPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    return extractStaticStringKey(nameNode.expression);
  }
  return null;
}

/**
 * TypeScript Compiler API AST scanner:
 * - Zero explicit `any`
 * - Zero `eval(...)`, `new Function(...)`, `Function(...)`, aliases, or `.constructor(...)` dynamic execution
 * - Zero `dangerouslySetInnerHTML` (JSX attr, string/computed/shorthand object keys, property/element access)
 * - Zero `.innerHTML`/`.outerHTML` (property or bracket/template-literal access)
 * - Zero raw `fetch(...)` / global/aliased `fetch` in server directories outside Layer-0 `lib/primitives/http-safe.ts`
 */
export function scanTypeScriptSource(sourceText, relPath, options = {}) {
  const violations = [];
  const checkRawFetch =
    options.checkRawFetch ?? SERVER_RAW_FETCH_ROOTS.some((p) => relPath.startsWith(p));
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

    // 2. Standalone / aliased / parenthesized / comma-expression value references to eval, Function, or server fetch
    if (ts.isIdentifier(node) && isIdentifierInValuePosition(node)) {
      if (node.text === "eval") {
        addViolation("no-eval", node, "`eval` reference/invocation is forbidden");
      } else if (node.text === "Function") {
        addViolation("no-function-ctor", node, "`Function` constructor reference/invocation is forbidden");
      } else if (checkRawFetch && node.text === "fetch") {
        addViolation(
          "no-raw-server-fetch",
          node,
          "Raw `fetch` forbidden in server code; use Layer-0 `safeFetch` from lib/primitives/http-safe.ts"
        );
      }
    }

    // 3. Property access sinks (handles `(globalThis).fetch`, `global.fetch`, `*.eval`, `*.Function`, `*.innerHTML`, etc.)
    if (ts.isPropertyAccessExpression(node)) {
      const propName = node.name.text;
      if (propName === "eval") {
        addViolation("no-eval", node, "Indirect `.eval` access/invocation is forbidden");
      } else if (propName === "Function") {
        addViolation("no-function-ctor", node, "Indirect `.Function` access/invocation is forbidden");
      } else if (checkRawFetch && propName === "fetch" && isGlobalReceiver(node.expression)) {
        addViolation(
          "no-raw-server-fetch",
          node,
          "Raw global `.fetch` forbidden in server code; use Layer-0 `safeFetch`"
        );
      } else if (propName === "innerHTML" || propName === "outerHTML") {
        addViolation("no-inner-html", node, `\`${propName}\` sink is forbidden`);
      } else if (propName === "dangerouslySetInnerHTML") {
        addViolation("no-dangerous-html", node, "`dangerouslySetInnerHTML` sink is forbidden");
      }
    }

    // 4. Bracket / template-literal element access sinks (`globalThis[`fetch`]`, `window[`eval`]`, `el[`innerHTML`]`, etc.)
    if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      const key = extractStaticStringKey(node.argumentExpression);
      if (key === "eval") {
        addViolation("no-eval", node, "Bracket `['eval']` access/invocation is forbidden");
      } else if (key === "Function") {
        addViolation("no-function-ctor", node, "Bracket `['Function']` access/invocation is forbidden");
      } else if (checkRawFetch && key === "fetch" && isGlobalReceiver(node.expression)) {
        addViolation(
          "no-raw-server-fetch",
          node,
          "Bracket global `['fetch']` forbidden in server code; use Layer-0 `safeFetch`"
        );
      } else if (key === "innerHTML" || key === "outerHTML") {
        addViolation("no-inner-html", node, `Bracket \`${key}\` sink is forbidden`);
      } else if (key === "dangerouslySetInnerHTML") {
        addViolation("no-dangerous-html", node, "Bracket `dangerouslySetInnerHTML` sink is forbidden");
      }
    }

    // 5. Dynamic `.constructor(...)` / `['constructor'](...)` invocation (e.g. `(() => {}).constructor("return 1")()`)
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "constructor") {
        addViolation(
          "no-function-ctor",
          node,
          "Dynamic `.constructor()` invocation is forbidden"
        );
      } else if (
        ts.isElementAccessExpression(callee) &&
        extractStaticStringKey(callee.argumentExpression) === "constructor"
      ) {
        addViolation(
          "no-function-ctor",
          node,
          "Dynamic `['constructor']()` invocation is forbidden"
        );
      }
    }

    // 6. Object destructuring aliases from global receivers (`const { fetch: f, eval: e, Function: F } = globalThis`)
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isGlobalReceiver(node.initializer)
    ) {
      for (const el of node.name.elements) {
        const key = el.propertyName
          ? extractPropertyNameText(el.propertyName)
          : ts.isIdentifier(el.name)
            ? el.name.text
            : null;
        if (key === "eval") {
          addViolation("no-eval", el, "Destructuring `eval` from global object is forbidden");
        } else if (key === "Function") {
          addViolation("no-function-ctor", el, "Destructuring `Function` from global object is forbidden");
        } else if (checkRawFetch && key === "fetch") {
          addViolation(
            "no-raw-server-fetch",
            el,
            "Destructuring `fetch` from global object is forbidden in server code"
          );
        }
      }
    }

    // 7. Dangerous DOM HTML injection sinks (`dangerouslySetInnerHTML` via JSX, string key, computed key, or shorthand spread)
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === "dangerouslySetInnerHTML") {
      addViolation("no-dangerous-html", node, "`dangerouslySetInnerHTML` is forbidden");
    }
    if (ts.isPropertyAssignment(node)) {
      const propKey = extractPropertyNameText(node.name);
      if (propKey === "dangerouslySetInnerHTML") {
        addViolation("no-dangerous-html", node, "`dangerouslySetInnerHTML` property is forbidden");
      }
    }
    if (
      ts.isShorthandPropertyAssignment(node) &&
      node.name.text === "dangerouslySetInnerHTML"
    ) {
      addViolation(
        "no-dangerous-html",
        node,
        "Shorthand `dangerouslySetInnerHTML` property is forbidden"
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
 * Full character/code-point-level Lean 4 lexer handling:
 * - Line comments `-- ...\n`
 * - Nested block comments `/- ... /- ... -/ ... -/`
 * - Raw string literals `r#*"..."#*`
 * - Recursive interpolated string literals `[A-Za-z0-9_]*!<trivia>"...{expr}..."`
 *   skipping whitespace AND line/block comments between `!` and `"` WITHOUT blanking `{...}`
 * - Standard double-quoted strings with escapes (`\"`, `\\`, `\xNN`, `\uNNNN`)
 * - Character literals including non-BMP Unicode code points (`'😀'`, `'"'`, `'\''`, `'\x22'`, `'\u0022'`)
 *   without colliding with primed identifiers (`x'`)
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

  function advanceUnits(count = 1) {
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

  function advanceCodePoint() {
    if (i >= n) return;
    const cp = source.codePointAt(i);
    if (cp === 0x0a) {
      line++;
      col = 1;
      i += 1;
      return;
    }
    const units = cp !== undefined && cp > 0xffff ? 2 : 1;
    col++;
    i += units;
  }

  function skipLineComment() {
    while (i < n && source[i] !== "\n") {
      advanceCodePoint();
    }
  }

  function skipNestedBlockComment() {
    // Assumes positioned at `/-`
    advanceUnits(2);
    let depth = 1;
    while (i < n && depth > 0) {
      if (source[i] === "/" && source[i + 1] === "-") {
        depth++;
        advanceUnits(2);
      } else if (source[i] === "-" && source[i + 1] === "/") {
        depth--;
        advanceUnits(2);
      } else {
        advanceCodePoint();
      }
    }
  }

  function consumeEscapeSequence() {
    // Assumes positioned at `\`
    if (i >= n) return;
    advanceUnits(1); // consume `\`
    if (i >= n) return;
    const ch = source[i];
    if (ch === "x") {
      advanceUnits(1);
      for (let k = 0; k < 2 && i < n && /[0-9a-fA-F]/.test(source[i]); k++) {
        advanceUnits(1);
      }
    } else if (ch === "u") {
      advanceUnits(1);
      for (let k = 0; k < 4 && i < n && /[0-9a-fA-F]/.test(source[i]); k++) {
        advanceUnits(1);
      }
    } else {
      advanceCodePoint();
    }
  }

  function skipStandardString() {
    // Assumes positioned at `"`
    advanceUnits(1);
    while (i < n) {
      if (source[i] === "\\") {
        consumeEscapeSequence();
      } else if (source[i] === '"') {
        advanceUnits(1);
        return;
      } else {
        advanceCodePoint();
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
    advanceUnits(1 + hashes + 1);
    const closing = '"' + "#".repeat(hashes);
    while (i < n) {
      if (source.startsWith(closing, i)) {
        advanceUnits(closing.length);
        return true;
      }
      advanceCodePoint();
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
        const escCp = source.codePointAt(j);
        j += escCp !== undefined && escCp > 0xffff ? 2 : 1;
      }
      if (j < n && source[j] === "'") {
        advanceUnits(j - i + 1);
        return true;
      }
      return false;
    }

    // Handle full Unicode scalar values (including non-BMP surrogate pairs like '😀')
    const cp = source.codePointAt(i + 1);
    if (cp === undefined) return false;
    const charUnits = cp > 0xffff ? 2 : 1;
    if (
      i + 1 + charUnits < n &&
      cp !== 0x0a &&
      cp !== 0x27 &&
      source[i + 1 + charUnits] === "'"
    ) {
      advanceUnits(1 + charUnits + 1);
      return true;
    }
    return false;
  }

  function lexInterpolatedString() {
    // Assumes positioned at `"` immediately following `[A-Za-z0-9_]*!<trivia>`
    advanceUnits(1); // consume opening `"`
    while (i < n) {
      if (source[i] === "\\") {
        consumeEscapeSequence();
      } else if (source[i] === '"') {
        advanceUnits(1);
        return;
      } else if (source[i] === "{") {
        advanceUnits(1); // enter Lean interpolation expression
        lexCodeBlock(true);
      } else {
        advanceCodePoint();
      }
    }
  }

  function tryConsumeTriviaThenInterpolatedString() {
    const savedI = i;
    const savedLine = line;
    const savedCol = col;

    while (i < n) {
      if (/\s/.test(source[i])) {
        advanceCodePoint();
      } else if (source[i] === "-" && source[i + 1] === "-") {
        skipLineComment();
      } else if (source[i] === "/" && source[i + 1] === "-") {
        skipNestedBlockComment();
      } else {
        break;
      }
    }

    if (i < n && source[i] === '"') {
      lexInterpolatedString();
      return true;
    }

    i = savedI;
    line = savedLine;
    col = savedCol;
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
        advanceUnits(1);
        continue;
      }
      if (ch === "}") {
        advanceUnits(1);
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
        advanceUnits(1);
        const startIdent = i;
        while (i < n && source[i] !== "»") {
          advanceCodePoint();
        }
        const ident = source.slice(startIdent, i);
        if (i < n && source[i] === "»") advanceUnits(1);
        if (ident) {
          tokens.push({ text: ident, line: startLine, col: startCol });
        }
        continue;
      }

      // Character literal (e.g. `'😀'`, `'"'`, `'\x22'`, `'a'`)
      if (ch === "'") {
        const prev = i > 0 ? source[i - 1] : "";
        if (!isIdentContinue(prev) && trySkipCharLiteral()) {
          continue;
        }
        advanceUnits(1);
        continue;
      }

      // Raw string literal `r#*"..."#*`
      if (ch === "r" && trySkipRawString()) {
        continue;
      }

      // Prefix-less interpolated string `!"..."` or `! /- c -/ "..."`
      if (ch === "!") {
        advanceUnits(1); // consume `!`
        if (tryConsumeTriviaThenInterpolatedString()) {
          continue;
        }
        continue;
      }

      // Standard double-quoted string `"..."`
      if (ch === '"') {
        skipStandardString();
        continue;
      }

      // Digit-prefixed interpolated macro `[A-Za-z0-9_]+!<trivia>"..."` edge case
      if (ch >= "0" && ch <= "9") {
        const savedI = i;
        const savedLine = line;
        const savedCol = col;
        while (i < n && /[A-Za-z0-9_]/.test(source[i])) advanceUnits(1);
        if (i < n && source[i] === "!") {
          advanceUnits(1);
          if (tryConsumeTriviaThenInterpolatedString()) {
            continue;
          }
        }
        i = savedI;
        line = savedLine;
        col = savedCol;
        advanceUnits(1);
        continue;
      }

      // Identifier or interpolated string prefix `[A-Za-z0-9_]+!<trivia>"..."`
      if (isIdentStart(ch)) {
        const startIdx = i;
        const startLine = line;
        const startCol = col;
        while (i < n && isIdentContinue(source[i])) {
          advanceUnits(1);
        }
        const word = source.slice(startIdx, i);

        // If identifier ends with `!` followed by optional whitespace/comments and `"`,
        // this is `[A-Za-z0-9_]+!<trivia>"..."` — lex recursively WITHOUT blanking `{...}`!
        if (word.endsWith("!") && tryConsumeTriviaThenInterpolatedString()) {
          continue;
        }

        // Also handle identifier immediately followed by `!<trivia>"`
        if (i < n && source[i] === "!") {
          const savedI = i;
          const savedLine = line;
          const savedCol = col;
          advanceUnits(1);
          if (tryConsumeTriviaThenInterpolatedString()) {
            continue;
          }
          i = savedI;
          line = savedLine;
          col = savedCol;
        }

        tokens.push({ text: word, line: startLine, col: startCol });
        continue;
      }

      advanceCodePoint();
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

  // 1. TypeScript AST checks across root middleware.ts + app/, lib/, stores/, hooks/, contexts/, components/, types/
  const rootTsFiles = ["middleware.ts"];
  for (const rel of rootTsFiles) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) {
      tsFileCount++;
      const src = fs.readFileSync(abs, "utf8");
      const checkRawFetch = SERVER_RAW_FETCH_ROOTS.some((p) => rel.startsWith(p));
      violations.push(...scanTypeScriptSource(src, rel, { checkRawFetch }));
      violations.push(...scanHardcodedHomePaths(src, rel));
    }
  }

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
  const scanRoots = [
    "app",
    "lib",
    "stores",
    "hooks",
    "contexts",
    "components",
    "types",
    "scripts",
    "formal",
    ".github",
    "tests",
  ];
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

  // 4. Verify TLA+ v1.7.4 & elan v4.2.4 SHA256 pins in scripts/run_tla.py and CI workflow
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
    if (!ciSrc.includes("v4.2.4") || !ciSrc.includes(EXPECTED_ELAN_SHA256)) {
      violations.push({
        rule: "elan-pin",
        file: ".github/workflows/ci.yml",
        line: 1,
        col: 1,
        message: ".github/workflows/ci.yml must pin elan v4.2.4 tarball with verified SHA256",
      });
    }
  }

  // 5. Verify Lean state-table export has zero drift (`--check`)
  if (!options.skipSubprocesses) {
    try {
      execFileSync(
        process.execPath,
        [path.join(rootDir, "scripts", "export_state_tables.mjs"), "--check"],
        {
          cwd: rootDir,
          stdio: "pipe",
        }
      );
    } catch (err) {
      const stderr =
        err && typeof err === "object" && "stderr" in err ? String(err.stderr) : String(err);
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
