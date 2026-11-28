// Post-patch ESM bundle splitter for the web client renderer.
//
// The official Windows renderer ships 4 eager entry chunks (~2.57 MB gzipped) alongside 450+
// lazy chunks. Many secondary overlays, dialogs, panes, and lazy-chunk-only exports are
// compiled into `index.eager-*.js`. This module splits each `index.eager-*.js` into:
//   - `index.eager-*-core-<hash>.js`: symbols reachable from the entry module on first paint
//     (with guarded dynamic-import wrappers for deferred UI features), and
//   - the original `index.eager-*.js` filename: holds deferred/lazy-only implementations and
//     re-exports core symbols from `./<core>` so all 450+ lazy `chunk-*.js` files keep exact
//     singleton identity with zero edits to lazy chunks.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const sha8 = text => createHash('sha256').update(text).digest('hex').slice(0, 8);
const MIN_SPLIT_SAVINGS_BYTES = 8 * 1024;
const LOCAL_SHADOW_SINGLETONS = new Set('etnriaoscludfpmhgvybxwkjqz'.split(''));
const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null',
  'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'var', 'void', 'while', 'with', 'yield',
]);
const REGEX_BEFORE_CHAR = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '\n', '+', '-', '*', '%', '^', '~', '<', '>',
]);
const REGEX_BEFORE_WORD = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'yield', 'await', 'new', 'else', 'do',
]);

/**
 * Version-pinned deferred feature cuts inside `index.eager-app-*.js`.
 * - `lazy-component`: component whose callers already mount it conditionally (`open ? <C/> : null`).
 * - `gated-component`: component mounted unconditionally, wrapped with a 1-hook `hasOpened` latch.
 * - `async-fn`: async function called only on user action.
 * - `noop-preload`: post-boot idle preloader for a secondary chunk that would eagerly fetch deferred code.
 */
export const EAGER_SPLIT_CUTS = {
  '1.3.0': {
    reactId: 'X',
    jsxId: 'Z',
    cuts: [
      { name: 'rXr', kind: 'lazy-component', label: 'command-palette' },
      { name: 'R8', kind: 'lazy-component', label: 'page-stage' },
      { name: 'tgn', kind: 'lazy-component', label: 'media-lightbox' },
      { name: 'dVr', kind: 'lazy-component', label: 'team-bot-setup' },
      { name: 'fVr', kind: 'lazy-component', label: 'team-bot-manage' },
      { name: 'nKn', kind: 'lazy-component', label: 'feedback-dialog' },
      { name: 'cfi', kind: 'lazy-component', label: 'about-shortcuts-dialog' },
      { name: 'uLr', kind: 'lazy-component', label: 'send-policy-dialog' },
      { name: 'SUt', kind: 'lazy-component', label: 'phone-app-qr-sheet' },
      { name: 'C_r', kind: 'lazy-component', label: 'chat-modal-dialog' },
      { name: 'Lfr', kind: 'lazy-component', label: 'outline-panel' },
      { name: 'RKr', kind: 'lazy-component', label: 'async-tasks-panel' },
      { name: 'z3n', kind: 'lazy-component', label: 'flights-card' },
      { name: 'EXr', kind: 'lazy-component', label: 'access-blocked-screen' },
      { name: 'tqr', kind: 'lazy-component', label: 'client-paused-screen' },
      { name: 'nI', kind: 'lazy-component', label: 'bot-share-import' },
      { name: 'X4n', kind: 'lazy-component', label: 'voice-call-popover' },
      { name: 'RokCanvasStage', kind: 'lazy-component', label: 'rokbot-canvas-stage' },
      { name: 'RokBatchImageModal', kind: 'lazy-component', label: 'rokbot-batch-image-modal' },
      { name: 'iWr', kind: 'gated-component', gateExpr: 'Boolean(e?.pane?.isOpen)', label: 'conversation-info-pane' },
      { name: 'Ahi', kind: 'async-fn', label: 'voice-call-transport' },
      { name: 'tgr', kind: 'noop-preload', label: 'preload-file-markdown' },
      { name: 't_n', kind: 'noop-preload', label: 'preload-fullscreen-file-viewer' },
      { name: 'aWn', kind: 'noop-preload', label: 'preload-computer-viewer' },
      { name: 'Cmt', kind: 'noop-preload', label: 'preload-bot-template-dialogs' },
      { name: 'i9t', kind: 'noop-preload', label: 'preload-bot-library' },
      { name: 'CAr', kind: 'noop-preload', label: 'preload-bot-share-gate' },
      { name: 'hXr', kind: 'noop-preload', label: 'preload-network-debugger-dialog' },
      { name: 'z$n', kind: 'noop-preload', label: 'preload-launcher-panes' },
    ],
  },
};

// ---- JS Lexer & Top-Level Statement Parser ---------------------------------------------------

function skipString(src, i) {
  const quote = src[i++];
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i + 1;
    i++;
  }
  return i;
}

function skipTemplate(src, i) {
  i++;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return i + 1;
    if (c === '$' && src[i + 1] === '{') {
      i += 2;
      let depth = 1;
      let prev = '{';
      let lastWord = '';
      while (i < src.length && depth > 0) {
        const ch = src[i];
        if (ch === '"' || ch === "'") { i = skipString(src, i); prev = '"'; lastWord = ''; continue; }
        if (ch === '`') { i = skipTemplate(src, i); prev = '`'; lastWord = ''; continue; }
        if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (ch === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
        if (ch === '/' && (REGEX_BEFORE_CHAR.has(prev) || REGEX_BEFORE_WORD.has(lastWord))) {
          i = skipRegex(src, i); prev = '/'; lastWord = ''; continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { i++; break; } }
        if (/[A-Za-z0-9_$]/.test(ch)) {
          let j = i;
          while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
          lastWord = src.slice(i, j);
          prev = src[j - 1];
          i = j;
          continue;
        }
        if (!/\s/.test(ch)) { prev = ch; lastWord = ''; }
        i++;
      }
      continue;
    }
    i++;
  }
  return i;
}

function skipRegex(src, i) {
  i++;
  let inClass = false;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i])) i++;
      return i;
    }
    i++;
  }
  return i;
}

/** Split an ESM module string into top-level statement strings, preserving exact text. */
export function splitTopLevelStatements(src) {
  const stmts = [];
  let i = 0;
  let start = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBrack = 0;
  let prevChar = ';';
  let lastWord = '';
  const n = src.length;

  const skipLeading = () => {
    while (i < n) {
      if (/\s/.test(src[i])) { i++; continue; }
      if (src[i] === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (src[i] === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
      break;
    }
    start = i;
  };
  skipLeading();

  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'") { i = skipString(src, i); prevChar = '"'; lastWord = ''; continue; }
    if (c === '`') { i = skipTemplate(src, i); prevChar = '`'; lastWord = ''; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '/' && (REGEX_BEFORE_CHAR.has(prevChar) || REGEX_BEFORE_WORD.has(lastWord))) {
      i = skipRegex(src, i); prevChar = '/'; lastWord = ''; continue;
    }
    if (c === '(') depthParen++;
    else if (c === ')') depthParen--;
    else if (c === '[') depthBrack++;
    else if (c === ']') depthBrack--;
    else if (c === '{') depthBrace++;
    else if (c === '}') {
      depthBrace--;
      if (depthBrace === 0 && depthParen === 0 && depthBrack === 0) {
        const sl = src.slice(start, i + 1).trimStart();
        const isFnOrClass = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\b|class\b)/.test(sl);
        let isBlockEnd = isFnOrClass;
        if (!isBlockEnd && /^(?:try|for|while|if|with)\b/.test(sl)) {
          let k = i + 1;
          while (k < n) {
            if (/\s/.test(src[k])) { k++; continue; }
            if (src[k] === '/' && src[k + 1] === '/') { while (k < n && src[k] !== '\n') k++; continue; }
            if (src[k] === '/' && src[k + 1] === '*') { k += 2; while (k < n && !(src[k] === '*' && src[k + 1] === '/')) k++; k += 2; continue; }
            break;
          }
          if (!/^(?:catch|finally|else)\b/.test(src.slice(k, k + 12))) isBlockEnd = true;
        }
        if (isBlockEnd) {
          stmts.push(src.slice(start, i + 1));
          i++;
          skipLeading();
          prevChar = '}';
          lastWord = '';
          continue;
        }
      }
    } else if (c === ';' && depthBrace === 0 && depthParen === 0 && depthBrack === 0) {
      stmts.push(src.slice(start, i + 1));
      i++;
      skipLeading();
      prevChar = ';';
      lastWord = '';
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      lastWord = src.slice(i, j);
      prevChar = src[j - 1];
      i = j;
      continue;
    }
    if (!/\s/.test(c)) { prevChar = c; lastWord = ''; }
    i++;
  }
  if (start < n && src.slice(start).trim()) stmts.push(src.slice(start));
  return stmts;
}

function splitCommaTopLevel(text) {
  const parts = [];
  let i = 0;
  let cur = 0;
  let dp = 0;
  let db = 0;
  let dk = 0;
  let prev = ';';
  let lastWord = '';
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"' || c === "'") { i = skipString(text, i); prev = '"'; lastWord = ''; continue; }
    if (c === '`') { i = skipTemplate(text, i); prev = '`'; lastWord = ''; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') { i += 2; while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '/' && (REGEX_BEFORE_CHAR.has(prev) || REGEX_BEFORE_WORD.has(lastWord))) {
      i = skipRegex(text, i); prev = '/'; lastWord = ''; continue;
    }
    if (c === '(') dp++;
    else if (c === ')') dp--;
    else if (c === '{') db++;
    else if (c === '}') db--;
    else if (c === '[') dk++;
    else if (c === ']') dk--;
    else if (c === ',' && dp === 0 && db === 0 && dk === 0) {
      parts.push(text.slice(cur, i));
      cur = i + 1;
      prev = ',';
      lastWord = '';
      i++;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++;
      lastWord = text.slice(i, j);
      prev = text[j - 1];
      i = j;
      continue;
    }
    if (!/\s/.test(c)) { prev = c; lastWord = ''; }
    i++;
  }
  parts.push(text.slice(cur));
  return parts;
}

function extractBindingNames(lhs) {
  const names = [];
  const trimmed = lhs.trim();
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) return [trimmed];
  // Destructuring pattern: strip `prop:` keys and default `= expr` values conservatively.
  let i = 0;
  let dp = 0;
  let db = 0;
  let dk = 0;
  let inDefault = false;
  while (i < trimmed.length) {
    const c = trimmed[i];
    if (c === '"' || c === "'") { i = skipString(trimmed, i); continue; }
    if (c === '`') { i = skipTemplate(trimmed, i); continue; }
    if (c === '=' && !inDefault) { inDefault = true; i++; continue; }
    if (inDefault) {
      if (c === '(') dp++;
      else if (c === ')') dp--;
      else if (c === '{') db++;
      else if (c === '}') { if (db === 0) inDefault = false; else db--; }
      else if (c === '[') dk++;
      else if (c === ']') { if (dk === 0) inDefault = false; else dk--; }
      else if (c === ',' && dp === 0 && db === 0 && dk === 0) inDefault = false;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < trimmed.length && /[A-Za-z0-9_$]/.test(trimmed[j])) j++;
      const word = trimmed.slice(i, j);
      let k = j;
      while (k < trimmed.length && /\s/.test(trimmed[k])) k++;
      if (trimmed[k] !== ':' && !KEYWORDS.has(word)) names.push(word);
      i = j;
      continue;
    }
    i++;
  }
  return names;
}

function splitDeclarator(decl) {
  let i = 0;
  let dp = 0;
  let db = 0;
  let dk = 0;
  while (i < decl.length) {
    const c = decl[i];
    if (c === '"' || c === "'") { i = skipString(decl, i); continue; }
    if (c === '`') { i = skipTemplate(decl, i); continue; }
    if (c === '(') dp++;
    else if (c === ')') dp--;
    else if (c === '{') db++;
    else if (c === '}') db--;
    else if (c === '[') dk++;
    else if (c === ']') dk--;
    else if (c === '=' && dp === 0 && db === 0 && dk === 0) return decl.slice(0, i);
    i++;
  }
  return decl;
}

function parseImportStatement(stmt) {
  // Supports minified/unminified `import{a as b}from"./x.js";`, `import*as n from...`, `import def,{a}from...`, `import"./x.js";`
  const m = /^\s*import(?=\s|[{*])\s*([\s\S]+?)(?<=\s|\})\s*from\s*(['"`])([^'"`]+)\2\s*;?\s*$/.exec(stmt);
  if (!m) {
    const side = /^\s*import\s*(['"`])([^'"`]+)\1\s*;?\s*$/.exec(stmt);
    return side ? { source: side[2], specifiers: [], sideEffect: true } : null;
  }
  const clause = m[1].trim();
  const source = m[3];
  const specifiers = [];
  const braceStart = clause.indexOf('{');
  const braceEnd = clause.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    const prefix = clause.slice(0, braceStart).replace(/,\s*$/, '').trim();
    if (prefix) specifiers.push({ kind: 'default', imported: 'default', local: prefix });
    const inner = clause.slice(braceStart + 1, braceEnd);
    for (const part of inner.split(',')) {
      const p = part.trim();
      if (!p) continue;
      const asM = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(p);
      if (asM) specifiers.push({ kind: 'named', imported: asM[1], local: asM[2] });
      else specifiers.push({ kind: 'named', imported: p, local: p });
    }
  } else if (clause.startsWith('*')) {
    const nsM = /^\*\s*as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clause);
    if (nsM) specifiers.push({ kind: 'namespace', imported: '*', local: nsM[1] });
  } else {
    specifiers.push({ kind: 'default', imported: 'default', local: clause });
  }
  return { source, specifiers, sideEffect: false };
}

function parseExportStatement(stmt) {
  const m = /^\s*export\s*\{([\s\S]*)\}\s*;?\s*$/.exec(stmt);
  if (!m) return null;
  const specifiers = [];
  for (const part of m[1].split(',')) {
    const p = part.trim();
    if (!p) continue;
    const asM = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(p);
    if (asM) specifiers.push({ local: asM[1], exported: asM[2] });
    else specifiers.push({ local: p, exported: p });
  }
  return specifiers;
}

function parseFunctionParams(stmt) {
  const open = stmt.indexOf('(');
  if (open < 0) return new Set();
  let i = open + 1;
  let depth = 1;
  while (i < stmt.length && depth > 0) {
    const c = stmt[i];
    if (c === '"' || c === "'") { i = skipString(stmt, i); continue; }
    if (c === '`') { i = skipTemplate(stmt, i); continue; }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    i++;
  }
  const paramsRaw = stmt.slice(open + 1, i - 1);
  const params = new Set();
  for (const part of splitCommaTopLevel(paramsRaw)) {
    const cleaned = part.trim().replace(/^\.\.\./, '');
    for (const nm of extractBindingNames(splitDeclarator(cleaned))) params.add(nm);
  }
  return params;
}

function collectInnerLocals(code, kind, topNames) {
  const locals = kind === 'fn' ? parseFunctionParams(code) : new Set();
  const scanStart = kind === 'fn' ? Math.max(0, code.indexOf('{')) : 0;
  const body = code.slice(scanStart);
  let allClean = '';
  let nestedClean = '';
  let braceDepth = 0;
  let prev = ';';
  let lastWord = '';
  for (let i = 0; i < body.length; ) {
    const c = body[i];
    if (c === '"' || c === "'") {
      i = skipString(body, i);
      allClean += ' "" ';
      if (braceDepth > 0) nestedClean += ' "" ';
      prev = '"'; lastWord = ''; continue;
    }
    if (c === '`') {
      i = skipTemplate(body, i);
      allClean += ' `` ';
      if (braceDepth > 0) nestedClean += ' `` ';
      prev = '`'; lastWord = ''; continue;
    }
    if (c === '/' && body[i + 1] === '/') {
      while (i < body.length && body[i] !== '\n') i++;
      allClean += '\n';
      if (braceDepth > 0) nestedClean += '\n';
      continue;
    }
    if (c === '/' && body[i + 1] === '*') {
      i += 2; while (i < body.length && !(body[i] === '*' && body[i + 1] === '/')) i++; i += 2;
      allClean += ' ';
      if (braceDepth > 0) nestedClean += ' ';
      continue;
    }
    if (c === '/' && (REGEX_BEFORE_CHAR.has(prev) || REGEX_BEFORE_WORD.has(lastWord))) {
      i = skipRegex(body, i);
      allClean += ' /r/ ';
      if (braceDepth > 0) nestedClean += ' /r/ ';
      prev = '/'; lastWord = ''; continue;
    }
    if (c === '{') {
      allClean += '{';
      if (braceDepth > 0) nestedClean += '{';
      braceDepth++;
      prev = '{'; lastWord = ''; i++; continue;
    }
    if (c === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      allClean += '}';
      nestedClean += braceDepth > 0 ? '}' : ' ';
      prev = '}'; lastWord = ''; i++; continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i;
      while (j < body.length && /[A-Za-z0-9_$]/.test(body[j])) j++;
      lastWord = body.slice(i, j);
      prev = body[j - 1];
      allClean += lastWord;
      if (braceDepth > 0) nestedClean += lastWord;
      i = j;
      continue;
    }
    if (!/\s/.test(c)) { prev = c; lastWord = ''; }
    allClean += c;
    if (braceDepth > 0) nestedClean += c;
    i++;
  }
  for (const m of nestedClean.matchAll(/\b(?:let|const|var)(?=\s|[\[{])\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) locals.add(m[1]);
  for (const m of nestedClean.matchAll(/\b(?:let|const|var)\s*(\[[^\]]+\]|\{[^}]+\})/g)) {
    for (const nm of extractBindingNames(m[1])) locals.add(nm);
  }
  for (const m of nestedClean.matchAll(/(?<!\.)\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^()]{1,120})\)\s*\{/g)) {
    if (!['if', 'for', 'while', 'switch', 'catch', 'with'].includes(m[1])) {
      for (const part of splitCommaTopLevel(m[2])) {
        for (const nm of extractBindingNames(splitDeclarator(part.trim().replace(/^\.\.\./, '')))) locals.add(nm);
      }
    }
  }
  for (const m of allClean.matchAll(/(?<!\.)\bcatch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\{/g)) locals.add(m[1]);
  for (const m of allClean.matchAll(/\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) locals.add(m[1]);
  for (const m of allClean.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g)) locals.add(m[1]);
  for (const m of allClean.matchAll(/\(([^()]{1,120})\)\s*=>/g)) {
    for (const part of splitCommaTopLevel(m[1])) {
      for (const nm of extractBindingNames(splitDeclarator(part.trim().replace(/^\.\.\./, '')))) locals.add(nm);
    }
  }
  for (const nm of topNames) locals.delete(nm);
  return locals;
}

/**
 * Scan JS code outside strings/templates/comments and return identifier reads and writes.
 * Writes cover direct assignment (`=`, compound `+=`, etc.) and `++`/`--`.
 */
export function scanReferences(code, excludedLocals = null) {
  const refs = new Set();
  const writes = new Set();
  let i = 0;
  const n = code.length;
  let prev = '';
  let prevTwo = '';
  let lastWord = '';

  while (i < n) {
    const c = code[i];
    if (c === '"' || c === "'") { i = skipString(code, i); prev = '"'; prevTwo = '"'; lastWord = ''; continue; }
    if (c === '`') {
      // Skip template literal text while scanning `${...}` interpolations recursively.
      i++;
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === '`') { i++; break; }
        if (code[i] === '$' && code[i + 1] === '{') {
          i += 2;
          let d = 1;
          const exprStart = i;
          let ep = '{';
          let ew = '';
          while (i < n && d > 0) {
            const ch = code[i];
            if (ch === '"' || ch === "'") { i = skipString(code, i); ep = '"'; ew = ''; continue; }
            if (ch === '`') { i = skipTemplate(code, i); ep = '`'; ew = ''; continue; }
            if (ch === '/' && code[i + 1] === '/') { while (i < n && code[i] !== '\n') i++; continue; }
            if (ch === '/' && code[i + 1] === '*') { i += 2; while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++; i += 2; continue; }
            if (ch === '/' && (REGEX_BEFORE_CHAR.has(ep) || REGEX_BEFORE_WORD.has(ew))) {
              i = skipRegex(code, i); ep = '/'; ew = ''; continue;
            }
            if (ch === '{') d++;
            else if (ch === '}') { d--; if (d === 0) break; }
            if (/[A-Za-z0-9_$]/.test(ch)) {
              let j = i;
              while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j++;
              ew = code.slice(i, j);
              ep = code[j - 1];
              i = j;
              continue;
            }
            if (!/\s/.test(ch)) { ep = ch; ew = ''; }
            i++;
          }
          const sub = scanReferences(code.slice(exprStart, i), excludedLocals);
          for (const r of sub.refs) refs.add(r);
          for (const w of sub.writes) writes.add(w);
          i++;
          continue;
        }
        i++;
      }
      prev = '`';
      prevTwo = '`';
      lastWord = '';
      continue;
    }
    if (c === '/' && code[i + 1] === '/') { while (i < n && code[i] !== '\n') i++; continue; }
    if (c === '/' && code[i + 1] === '*') { i += 2; while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '/' && (REGEX_BEFORE_CHAR.has(prev) || REGEX_BEFORE_WORD.has(lastWord))) {
      i = skipRegex(code, i); prev = '/'; prevTwo = '/'; lastWord = ''; continue;
    }

    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j++;
      const word = code.slice(i, j);
      let k = j;
      while (k < n && /\s/.test(code[k])) k++;
      const next = code[k] ?? '';
      const isSpread = prev === '.' && i >= 3 && code.slice(i - 3, i) === '...';
      const isPropAccess = prev === '.' && !isSpread;
      const isObjKey = (prev === '{' || prev === ',') && next === ':';

      if (!isPropAccess && !isObjKey && !KEYWORDS.has(word) && !(excludedLocals?.has(word))) {
        refs.add(word);
        const tail2 = code.slice(k, k + 2);
        const tail3 = code.slice(k, k + 3);
        const isPostAssign =
          (next === '=' && tail2 !== '==' && tail2 !== '=>') ||
          tail2 === '++' || tail2 === '--' ||
          tail3 === '||=' || tail3 === '&&=' || tail3 === '??=' ||
          ['+=', '-=', '*=', '/=', '%=', '&=', '|=', '^='].includes(tail2) ||
          ['**=', '<<=', '>>='].includes(tail3);
        const isPreUpdate = (prevTwo === '++' || prevTwo === '--') && !isPropAccess;
        if (isPostAssign || isPreUpdate) writes.add(word);
      }
      lastWord = word;
      prev = 'I';
      prevTwo = 'I';
      i = j;
      continue;
    }
    if (!/\s/.test(c)) {
      prevTwo = prev + c;
      prev = c;
      lastWord = '';
    }
    i++;
  }
  return { refs, writes };
}

/** Parse an ESM file into structured imports, exports, declarations, and bare statements. */
export function parseEsmModule(src) {
  const rawStmts = splitTopLevelStatements(src);
  const imports = [];
  const exports = [];
  const nodes = [];
  let tailExportText = null;

  for (const raw of rawStmts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^import\b/.test(trimmed)) {
      const imp = parseImportStatement(trimmed);
      if (imp) imports.push(imp);
      else nodes.push({ kind: 'bare', text: trimmed, names: [], order: nodes.length });
      continue;
    }
    if (/^export\s*\{/.test(trimmed)) {
      const exps = parseExportStatement(trimmed);
      if (exps) {
        exports.push(...exps);
        tailExportText = trimmed;
        continue;
      }
    }
    const fnM = /^(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(trimmed);
    if (fnM) {
      nodes.push({ kind: 'fn', text: trimmed, names: [fnM[1]], order: nodes.length });
      continue;
    }
    const clM = /^class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(trimmed);
    if (clM) {
      nodes.push({ kind: 'class', text: trimmed, names: [clM[1]], order: nodes.length });
      continue;
    }
    const varM = /^(var|let|const)(?=\s|[\[{])\s*([\s\S]+?);?\s*$/.exec(trimmed);
    if (varM) {
      const kw = varM[1];
      const decls = splitCommaTopLevel(varM[2]);
      for (const decl of decls) {
        const cleanDecl = decl.trim();
        if (!cleanDecl) continue;
        const lhs = splitDeclarator(cleanDecl);
        const names = extractBindingNames(lhs);
        nodes.push({ kind: kw, text: `${kw} ${cleanDecl};`, names, order: nodes.length });
      }
      continue;
    }
    nodes.push({ kind: 'bare', text: trimmed, names: [], order: nodes.length });
  }

  return { imports, exports, nodes, tailExportText };
}

// ---- Core / Deferred Closure & Code Emission -------------------------------------------------

function formatCutWrapper(cut, deferredUrl, reactId, jsxId) {
  const lazySym = `__rok_${cut.name}`;
  if (cut.kind === 'lazy-component') {
    const holder = `__rokLazy_${cut.name}`;
    return `var ${holder}=(0,${reactId}.lazy)(()=>import(${JSON.stringify(deferredUrl)}).then(e=>({default:e.${lazySym}})));` +
      `function ${cut.name}(e){return(0,${jsxId}.jsx)(${reactId}.Suspense,{fallback:null,children:(0,${jsxId}.jsx)(${holder},{...e})})}`;
  }
  if (cut.kind === 'gated-component') {
    const holder = `__rokLazy_${cut.name}`;
    return `var ${holder}=(0,${reactId}.lazy)(()=>import(${JSON.stringify(deferredUrl)}).then(e=>({default:e.${lazySym}})));` +
      `function ${cut.name}(e){const[t,n]=(0,${reactId}.useState)(()=>${cut.gateExpr});` +
      `(0,${reactId}.useEffect)(()=>{${cut.gateExpr}&&!t&&n(!0)},[${cut.gateExpr},t]);` +
      `return t||${cut.gateExpr}?(0,${jsxId}.jsx)(${reactId}.Suspense,{fallback:null,children:(0,${jsxId}.jsx)(${holder},{...e})}):null}`;
  }
  if (cut.kind === 'async-fn') {
    return `async function ${cut.name}(...e){return(await import(${JSON.stringify(deferredUrl)})).${lazySym}(...e)}`;
  }
  if (cut.kind === 'noop-preload') {
    return `function ${cut.name}(){return Promise.resolve()}`;
  }
  throw new Error(`Unknown eager cut kind: ${cut.kind}`);
}

function isIgnorableBareStatement(text) {
  // Sentry debugId IIFE has no runtime effect on core module bindings; keep a copy in both or skip if pure.
  // Pure expression statements like `` `${ste}` `` or `[...WMe]` with no calls/assignments have no side effects.
  return /^!function\(t\)\{try\{var e=.*_sentryDebugIds/.test(text);
}

/**
 * Split one parsed eager module into core vs deferred statement sets, enforcing:
 * 1. Transitive reachability from `entryImportedNames` (stopping at cut wrappers).
 * 2. Bare side-effect statements that mutate or reference core bindings stay in core.
 * 3. ESM live-binding write safety: any deferred node writing to a core-defined binding is pulled into core.
 */
export function partitionEagerModule(parsed, { entryImportedNames, cutsSpec = null }) {
  const { nodes, imports, exports } = parsed;
  const defByName = new Map();
  const importedLocals = new Set();
  for (const imp of imports) for (const sp of imp.specifiers) importedLocals.add(sp.local);

  for (let i = 0; i < nodes.length; i++) {
    for (const nm of nodes[i].names) {
      if (!defByName.has(nm)) defByName.set(nm, []);
      defByName.get(nm).push(i);
    }
  }

  const topOneChar = new Set([...defByName.keys(), ...importedLocals].filter(nm => nm.length === 1));
  const nodeRefs = [];
  const nodeWrites = [];
  const writersOfName = new Map();

  for (let i = 0; i < nodes.length; i++) {
    const nd = nodes[i];
    const excluded = collectInnerLocals(nd.text, nd.kind, nd.names);
    for (const ch of LOCAL_SHADOW_SINGLETONS) {
      if (!topOneChar.has(ch) && !nd.names.includes(ch)) excluded.add(ch);
    }
    const { refs, writes } = scanReferences(nd.text, excluded);
    nodeRefs.push(refs);
    nodeWrites.push(writes);
    for (const w of writes) {
      if (!writersOfName.has(w)) writersOfName.set(w, []);
      writersOfName.get(w).push(i);
    }
  }

  // Validate and map cuts.
  const cutByName = new Map();
  const cutNodeIndices = new Set();
  if (cutsSpec) {
    for (const cut of cutsSpec.cuts) {
      const indices = defByName.get(cut.name);
      if (!indices || indices.length !== 1) {
        throw new Error(`Eager split cut symbol missing or ambiguous: ${cut.name}`);
      }
      cutByName.set(cut.name, cut);
      cutNodeIndices.add(indices[0]);
    }
    if (!importedLocals.has(cutsSpec.reactId) && !defByName.has(cutsSpec.reactId)) {
      throw new Error(`Eager split missing React binding: ${cutsSpec.reactId}`);
    }
    if (!importedLocals.has(cutsSpec.jsxId) && !defByName.has(cutsSpec.jsxId)) {
      throw new Error(`Eager split missing JSX runtime binding: ${cutsSpec.jsxId}`);
    }
  }

  const exportedToLocal = new Map();
  for (const exp of exports) exportedToLocal.set(exp.exported, exp.local);

  const core = new Uint8Array(nodes.length);
  const queue = [];
  const markCore = idx => {
    if (cutNodeIndices.has(idx) || core[idx]) return;
    core[idx] = 1;
    queue.push(idx);
  };

  const coreImportedReexports = new Set();
  for (const expName of entryImportedNames) {
    const local = exportedToLocal.get(expName);
    if (!local) continue;
    if (cutByName.has(local)) continue;
    if (importedLocals.has(local) && !defByName.has(local)) {
      coreImportedReexports.add(local);
      continue;
    }
    for (const idx of defByName.get(local) ?? []) markCore(idx);
  }
  if (cutsSpec) {
    for (const idx of defByName.get(cutsSpec.reactId) ?? []) markCore(idx);
    for (const idx of defByName.get(cutsSpec.jsxId) ?? []) markCore(idx);
  }

  // Fixed-point closure across reachability, bare side-effects, and ESM write-safety.
  let changed = true;
  while (changed) {
    changed = false;
    while (queue.length > 0) {
      const u = queue.pop();
      for (const ref of nodeRefs[u]) {
        if (cutByName.has(ref)) continue;
        for (const v of defByName.get(ref) ?? []) {
          if (!core[v] && !cutNodeIndices.has(v)) { markCore(v); changed = true; }
        }
      }
    }

    // Any binding defined in `core` cannot be mutated by `deferred` (ESM imports are read-only).
    const coreDefinedNames = new Set();
    for (let i = 0; i < nodes.length; i++) {
      if (!core[i]) continue;
      for (const nm of nodes[i].names) coreDefinedNames.add(nm);
    }

    for (const nm of coreDefinedNames) {
      for (const wIdx of writersOfName.get(nm) ?? []) {
        if (!core[wIdx] && !cutNodeIndices.has(wIdx)) { markCore(wIdx); changed = true; }
      }
    }

    // Pull bare top-level statements that touch core bindings (except pure debugId IIFEs).
    for (let i = 0; i < nodes.length; i++) {
      const nd = nodes[i];
      if (nd.kind !== 'bare' || core[i] || isIgnorableBareStatement(nd.text)) continue;
      for (const ref of nodeRefs[i]) {
        if (coreDefinedNames.has(ref)) { markCore(i); changed = true; break; }
      }
    }
  }

  // Verify post-closure invariant: zero deferred nodes write to any core binding.
  const coreDefinedNames = new Set();
  for (let i = 0; i < nodes.length; i++) {
    if (!core[i]) continue;
    for (const nm of nodes[i].names) coreDefinedNames.add(nm);
  }
  for (let i = 0; i < nodes.length; i++) {
    if (core[i]) continue;
    for (const w of nodeWrites[i]) {
      if (coreDefinedNames.has(w)) {
        throw new Error(`Split invariant violated: deferred node #${i} writes to core binding ${w}`);
      }
    }
  }

  return { core, cutByName, cutNodeIndices, defByName, nodeRefs, coreDefinedNames, coreImportedReexports };
}

function formatImportDecl(source, specifiers) {
  const defaults = specifiers.filter(s => s.kind === 'default');
  const namespaces = specifiers.filter(s => s.kind === 'namespace');
  const named = specifiers.filter(s => s.kind === 'named');
  const parts = [];
  if (defaults.length) parts.push(defaults[0].local);
  if (namespaces.length) parts.push(`* as ${namespaces[0].local}`);
  if (named.length) {
    const items = named.map(s => s.imported === s.local ? s.local : `${s.imported} as ${s.local}`);
    parts.push(`{${items.join(',')}}`);
  }
  if (!parts.length) return `import ${JSON.stringify(source)};`;
  return `import ${parts.join(',')} from ${JSON.stringify(source)};`;
}

function buildCoreAndDeferredCode({
  origFileName,
  parsed,
  partition,
  cutsSpec,
}) {
  const { imports, exports, nodes } = parsed;
  const { core, cutByName, nodeRefs, coreDefinedNames, coreImportedReexports } = partition;

  const coreRefs = new Set(coreImportedReexports);
  const deferredRefs = new Set();
  for (let i = 0; i < nodes.length; i++) {
    const target = core[i] ? coreRefs : deferredRefs;
    for (const r of nodeRefs[i]) target.add(r);
  }
  for (const exp of exports) {
    if (!coreDefinedNames.has(exp.local) && !cutByName.has(exp.local)) {
      deferredRefs.add(exp.local);
    }
  }
  if (cutsSpec) {
    coreRefs.add(cutsSpec.reactId);
    coreRefs.add(cutsSpec.jsxId);
  }

  // Core bindings needed by deferred statements.
  const coreSharedWithDeferred = [...coreDefinedNames].filter(nm => deferredRefs.has(nm)).sort();
  const usedExportNames = new Set(exports.map(e => e.exported));
  const coreBridgeAlias = new Map();
  for (const nm of coreSharedWithDeferred) {
    let alias = `__rokCore_${nm}`;
    while (usedExportNames.has(alias)) alias = `_${alias}`;
    usedExportNames.add(alias);
    coreBridgeAlias.set(nm, alias);
  }

  const coreImportLines = [];
  const deferredImportLines = [];
  for (const imp of imports) {
    if (imp.sideEffect) {
      coreImportLines.push(formatImportDecl(imp.source, []));
      deferredImportLines.push(formatImportDecl(imp.source, []));
      continue;
    }
    const coreSpecs = imp.specifiers.filter(s => coreRefs.has(s.local));
    if (coreSpecs.length > 0) {
      coreImportLines.push(formatImportDecl(imp.source, coreSpecs));
    }
    const defSpecs = imp.specifiers.filter(s => deferredRefs.has(s.local));
    if (defSpecs.length > 0) {
      deferredImportLines.push(formatImportDecl(imp.source, defSpecs));
    }
  }

  const coreBody = [];
  for (let i = 0; i < nodes.length; i++) {
    if (core[i]) coreBody.push(nodes[i].text);
  }
  const deferredUrl = `./${origFileName}`;
  if (cutsSpec) {
    for (const cut of cutsSpec.cuts) {
      coreBody.push(formatCutWrapper(cut, deferredUrl, cutsSpec.reactId, cutsSpec.jsxId));
    }
  }

  const coreExports = [];
  for (const exp of exports) {
    if (coreDefinedNames.has(exp.local) || coreImportedReexports.has(exp.local) || cutByName.has(exp.local)) {
      coreExports.push(exp.local === exp.exported ? exp.local : `${exp.local} as ${exp.exported}`);
    }
  }
  for (const [nm, alias] of coreBridgeAlias) {
    coreExports.push(`${nm} as ${alias}`);
  }

  const rawCoreCode = [
    ...coreImportLines,
    ...coreBody,
    coreExports.length ? `export{${coreExports.join(',')}};` : '',
  ].filter(Boolean).join('\n') + '\n';

  const deferredBody = [];
  for (let i = 0; i < nodes.length; i++) {
    if (!core[i]) deferredBody.push(nodes[i].text);
  }

  const reexportCoreSpecs = [];
  const localDeferredExports = [];
  for (const exp of exports) {
    if (cutByName.has(exp.local)) {
      localDeferredExports.push(exp.local === exp.exported ? exp.local : `${exp.local} as ${exp.exported}`);
    } else if (coreDefinedNames.has(exp.local) || coreImportedReexports.has(exp.local)) {
      reexportCoreSpecs.push(exp.exported);
    } else {
      localDeferredExports.push(exp.local === exp.exported ? exp.local : `${exp.local} as ${exp.exported}`);
    }
  }
  if (cutsSpec) {
    for (const cut of cutsSpec.cuts) {
      if (cut.kind !== 'noop-preload') localDeferredExports.push(`${cut.name} as __rok_${cut.name}`);
    }
  }

  const result = {
    origFileName,
    rawCoreCode,
    coreSharedWithDeferred,
    coreBridgeAlias,
    deferredImportLines,
    deferredBody,
    localDeferredExports,
    reexportCoreSpecs,
    finalize(upstreamCoreMap) {
      const coreCode = rewriteModuleImports(result.rawCoreCode, upstreamCoreMap);
      const coreBase = path.basename(origFileName, '.js');
      const finalCoreName = `${coreBase.replace(/-[^-]+$/, '')}-core-${sha8(coreCode)}.js`;
      const deferredPrefix = coreSharedWithDeferred.length
        ? [`import{${coreSharedWithDeferred.map(nm => `${coreBridgeAlias.get(nm)} as ${nm}`).join(',')}}from"./${finalCoreName}";`]
        : [];
      const deferredExportLines = [];
      if (localDeferredExports.length) deferredExportLines.push(`export{${localDeferredExports.join(',')}};`);
      if (reexportCoreSpecs.length) deferredExportLines.push(`export{${reexportCoreSpecs.join(',')}}from"./${finalCoreName}";`);
      const deferredCode = [
        ...deferredPrefix,
        ...deferredImportLines,
        ...deferredBody,
        ...deferredExportLines,
      ].filter(Boolean).join('\n') + '\n';
      return { coreFileName: finalCoreName, coreCode, deferredCode };
    },
  };
  return result;
}

// ---- Entry & HTML Rewriting + Full Static ESM Verification ----------------------------------

function rewriteModuleImports(code, coreMap) {
  return code.replace(
    /(\bfrom\s*["'])(\.\/(index\.eager-[^"']+))(["'])/g,
    (full, pre, rel, base, post) => coreMap.has(base) ? `${pre}./${coreMap.get(base)}${post}` : full,
  );
}

function rewriteViteMapDeps(code, coreMap, fallbackRuntime) {
  return code.replace(
    /(const __vite__mapDeps=[^\n]*?m\.f=\[)([^\]]+)(\])/,
    (full, pre, list, post) => {
      const updated = list.replace(/([`"'])(\.\/(index\.eager-[^`"']+))\1/g, (m, q, rel, base) => {
        if (coreMap.has(base)) return `${q}./${coreMap.get(base)}${q}`;
        if (fallbackRuntime) return `${q}./${fallbackRuntime}${q}`;
        return m;
      });
      return `${pre}${updated}${post}`;
    },
  );
}

export function rewriteHtmlPreloads(html, coreMap) {
  let updated = html;
  for (const [orig, core] of coreMap) {
    const escaped = orig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    updated = updated.replace(
      new RegExp(`(<link\\b[^>]*\\brel=["']modulepreload["'][^>]*\\bhref=["']\\./assets/)${escaped}(["'][^>]*>)`, 'g'),
      `$1${core}$2`,
    );
  }
  // Drop modulepreload for chunk-prompt-editor-*.js (it is already lazy-loaded via dynamic import on composer mount).
  updated = updated.replace(
    /[ \t]*<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']\.\/assets\/chunk-prompt-editor-[^"']+\.js["'][^>]*>\r?\n?/g,
    '',
  );
  return updated;
}

function collectEsmLinks(code) {
  const parsed = parseEsmModule(code);
  const imported = [];
  for (const imp of parsed.imports) {
    imported.push({ source: imp.source, names: imp.specifiers.filter(s => s.kind === 'named').map(s => s.imported) });
  }
  const exported = new Set(parsed.exports.map(e => e.exported));
  // Also parse `export { ... } from "./..."` re-exports and inline `export function/class/var/...`
  for (const stmt of splitTopLevelStatements(code)) {
    const inlineM = /^\s*export\s+(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(stmt);
    if (inlineM) { exported.add(inlineM[1]); continue; }
    const varM = /^\s*export\s+(?:var|let|const)\s+([\s\S]+?);?\s*$/.exec(stmt);
    if (varM) {
      for (const decl of splitCommaTopLevel(varM[1])) {
        for (const nm of extractBindingNames(splitDeclarator(decl))) exported.add(nm);
      }
      continue;
    }
    const m = /^\s*export\s*\{([\s\S]*)\}\s*from\s*(['"`])([^'"`]+)\2\s*;?\s*$/.exec(stmt);
    if (!m) continue;
    const reNames = [];
    for (const part of m[1].split(',')) {
      const p = part.trim();
      if (!p) continue;
      const asM = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(p);
      if (asM) { reNames.push(asM[1]); exported.add(asM[2]); }
      else { reNames.push(p); exported.add(p); }
    }
    imported.push({ source: m[3], names: reNames });
  }
  return { imported, exported };
}

/** Verify every static ESM import across all JS/MJS files in `assetsDir` resolves cleanly. */
export async function verifyRendererLinks(assetsDir, splitOrigSet = new Set()) {
  const entries = (await readdir(assetsDir)).filter(f => f.endsWith('.js') || f.endsWith('.mjs')).sort();
  const links = new Map();
  for (const file of entries) {
    const code = await readFile(path.join(assetsDir, file), 'utf8');
    links.set(file, collectEsmLinks(code));
  }
  let verifiedEdges = 0;
  for (const [file, { imported }] of links) {
    for (const { source, names } of imported) {
      if (!source.startsWith('./')) continue;
      verifiedEdges++;
      const target = source.slice(2);
      const targetInfo = links.get(target);
      if (!targetInfo) throw new Error(`Broken ESM import in ${file}: missing target ${target}`);
      for (const name of names) {
        if (!targetInfo.exported.has(name)) {
          throw new Error(`Broken ESM import in ${file}: ${target} does not export "${name}"`);
        }
      }
      // Verify core never statically imports a split deferred file
      if (file.includes('-core-') && splitOrigSet.has(target)) {
        throw new Error(`Circular dependency: ${file} statically imports deferred ${target}`);
      }
    }
  }
  if (links.size > 1 && verifiedEdges === 0) {
    throw new Error(`ESM link verification failed: found ${links.size} modules but 0 relative import edges`);
  }
  return entries.length;
}

/**
 * Split the staged `renderer/` directory in place, writing `-core-` bundles, rewriting the
 * deferred bundles under original names, updating the entry module + `index.html`, and verifying
 * all static ESM links across the directory.
 */
export async function splitWebRenderer(rendererDir, desktopVersion) {
  const assetsDir = path.join(rendererDir, 'assets');
  try {
    if (!(await stat(assetsDir)).isDirectory()) return { splitFiles: 0, savedBytes: 0, files: [] };
  } catch {
    return { splitFiles: 0, savedBytes: 0, files: [] };
  }

  const assetNames = (await readdir(assetsDir)).sort();
  const entryName = assetNames.find(n => /^index-[A-Za-z0-9_-]+\.js$/.test(n));
  if (!entryName) return { splitFiles: 0, savedBytes: 0, files: [] };

  const eagerOrder = [
    assetNames.find(n => /^index\.eager-app-[A-Za-z0-9_-]+\.js$/.test(n)),
    assetNames.find(n => /^index\.eager-platform-[A-Za-z0-9_-]+\.js$/.test(n)),
    assetNames.find(n => /^index\.eager-vendor-[A-Za-z0-9_-]+\.js$/.test(n)),
    assetNames.find(n => /^index\.eager-common-[A-Za-z0-9_-]+\.js$/.test(n)),
  ].filter(Boolean);
  if (!eagerOrder.length) return { splitFiles: 0, savedBytes: 0, files: [] };

  const entryPath = path.join(assetsDir, entryName);
  const entryCode = await readFile(entryPath, 'utf8');
  const runtimeName = assetNames.find(n => /^chunk-rolldown-runtime-[A-Za-z0-9_-]+\.js$/.test(n)) ?? null;
  const versionSpec = EAGER_SPLIT_CUTS[desktopVersion] ?? null;
  const bootChatFiles = (versionSpec?.bootChatChunks ?? []).filter(name => assetNames.includes(name));
  const bootChatCodes = new Map();
  for (const ch of bootChatFiles) bootChatCodes.set(ch, await readFile(path.join(assetsDir, ch), 'utf8'));

  const coreMap = new Map(); // origEagerName -> coreFileName
  const coreSources = [entryCode, ...bootChatCodes.values()];
  const stagedSplits = [];

  // Pass 1 (top-down): partition app -> platform -> vendor -> common so each downstream
  // core tells upstream chunks which exports are actually needed on first paint.
  for (const eagerName of eagerOrder) {
    const fullPath = path.join(assetsDir, eagerName);
    const origCode = await readFile(fullPath, 'utf8');
    const parsed = parseEsmModule(origCode);
    if (!parsed.exports.length) {
      coreSources.push(origCode);
      continue;
    }

    const neededExportNames = new Set();
    for (const src of coreSources) {
      const p = parseEsmModule(src);
      for (const imp of p.imports) {
        const target = imp.source.startsWith('./') ? imp.source.slice(2) : null;
        if (target === eagerName) {
          for (const sp of imp.specifiers) if (sp.kind === 'named') neededExportNames.add(sp.imported);
        }
      }
    }
    const isApp = eagerName.startsWith('index.eager-app-');
    const cutsSpec = isApp ? versionSpec : null;
    const partition = partitionEagerModule(parsed, { entryImportedNames: neededExportNames, cutsSpec });
    const built = buildCoreAndDeferredCode({ origFileName: eagerName, parsed, partition, cutsSpec });

    const savings = Buffer.byteLength(origCode) - Buffer.byteLength(built.rawCoreCode);
    if (savings < MIN_SPLIT_SAVINGS_BYTES) {
      coreSources.push(origCode);
      continue;
    }
    coreSources.push(built.rawCoreCode);
    stagedSplits.push({ eagerName, fullPath, origBytes: Buffer.byteLength(origCode), built });
  }

  // Pass 2 (bottom-up): rewrite upstream imports inside core files, compute content hashes, and write.
  const fileResults = [];
  for (let i = stagedSplits.length - 1; i >= 0; i--) {
    const { eagerName, fullPath, origBytes, built } = stagedSplits[i];
    if (eagerName.startsWith('index.eager-app-')) {
      built.rawCoreCode = rewriteViteMapDeps(built.rawCoreCode, coreMap, runtimeName);
    }
    const { coreFileName, coreCode, deferredCode } = built.finalize(coreMap);
    coreMap.set(eagerName, coreFileName);
    await writeFile(path.join(assetsDir, coreFileName), coreCode);
    await writeFile(fullPath, deferredCode);
    fileResults.unshift({
      original: eagerName,
      core: coreFileName,
      beforeBytes: origBytes,
      coreBytes: Buffer.byteLength(coreCode),
      deferredBytes: Buffer.byteLength(deferredCode),
    });
  }

  if (coreMap.size > 0) {
    await writeFile(entryPath, rewriteViteMapDeps(rewriteModuleImports(entryCode, coreMap), coreMap, runtimeName));
    for (const [ch, code] of bootChatCodes) {
      const rewritten = rewriteModuleImports(code, coreMap);
      if (rewritten !== code) await writeFile(path.join(assetsDir, ch), rewritten);
    }
  }
  const indexHtmlPath = path.join(rendererDir, 'index.html');
  const origHtml = await readFile(indexHtmlPath, 'utf8');
  const nextHtml = rewriteHtmlPreloads(origHtml, coreMap);
  if (nextHtml !== origHtml) await writeFile(indexHtmlPath, nextHtml);

  const verifiedModules = await verifyRendererLinks(assetsDir, new Set(coreMap.keys()));
  const savedBytes = fileResults.reduce((acc, item) => acc + (item.beforeBytes - item.coreBytes), 0);
  return {
    splitFiles: fileResults.length,
    savedBytes,
    verifiedModules,
    files: fileResults,
  };
}
