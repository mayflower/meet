import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildVideoTileCopy, normalizeVideoTileLocale, VIDEO_TILE_LOCALES} from '../runtime/video-tile-copy';
import {
  buildAsrLanguageOptions,
  isRtlLang,
  normalizeUiLang,
  UI_LANGUAGES,
  type UiLang,
} from '../src/ui/i18n';

const workerRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const uiRoot = join(workerRoot, 'src', 'ui');
const uiLocalesDir = join(uiRoot, 'locales');

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

function extractPlaceholders(text: string): string[] {
  const matches = new Set<string>();
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    matches.add(m[1]);
  }
  return [...matches].sort();
}

function collectUiFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (name === 'locales') continue;
      out.push(...collectUiFiles(full));
    } else if (name.endsWith('.ts') || name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function parseJsStringLiteral(src: string, start: number): {value: string; end: number} | null {
  const quote = src[start];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  let i = start + 1;
  let value = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      const nxt = src[i + 1];
      if (nxt === 'n') value += '\n';
      else if (nxt === 't') value += '\t';
      else if (nxt === 'r') value += '\r';
      else if (nxt === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        value += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
        i += 4;
      } else {
        value += nxt ?? '';
      }
      i += 2;
      continue;
    }
    if (ch === quote) {
      return {value, end: i + 1};
    }
    value += ch;
    i += 1;
  }
  return null;
}

function parseStringExpr(src: string, start: number): {value: string; end: number} | null {
  let i = start;
  let out = '';
  let seen = false;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i += 1;
    const lit = parseJsStringLiteral(src, i);
    if (!lit) return null;
    out += lit.value;
    seen = true;
    i = lit.end;
    let j = i;
    while (j < src.length && /\s/.test(src[j])) j += 1;
    if (src[j] === '+') {
      i = j + 1;
      continue;
    }
    break;
  }
  return seen ? {value: out, end: i} : null;
}

function extractUiEnglishKeys(): Set<string> {
  const keys = new Set<string>();
  const callRe = /\b(?:tr|translateStatic)\s*\(/g;
  for (const file of collectUiFiles(uiRoot)) {
    const src = readFileSync(file, 'utf-8');
    let match: RegExpExecArray | null;
    while ((match = callRe.exec(src)) !== null) {
      let pos = match.index + match[0].length;
      const deArg = parseStringExpr(src, pos);
      if (!deArg) continue;
      pos = deArg.end;
      while (pos < src.length && /\s/.test(src[pos])) pos += 1;
      if (src[pos] !== ',') continue;
      pos += 1;
      const enArg = parseStringExpr(src, pos);
      if (!enArg) continue;
      keys.add(enArg.value);
    }
  }
  return keys;
}

test('UI_LANGUAGES, VIDEO_TILE_LOCALES, and backend languages.py share the exact 30 Qwen3-ASR codes', () => {
  const uiCodes = UI_LANGUAGES.map((l) => l.code);
  assert.equal(uiCodes.length, 30);
  assert.equal(new Set(uiCodes).size, 30);
  assert.deepEqual([...VIDEO_TILE_LOCALES].sort(), [...uiCodes].sort());

  const backendPy = readFileSync(
    join(repoRoot, 'services', 'meeting', 'src', 'wortlaut', 'languages.py'),
    'utf-8',
  );
  const blockMatch = backendPy.match(/UI_LOCALES:\s*tuple\[UiLocale,\s*\.\.\.\]\s*=\s*\(([\s\S]*?)\)/);
  assert.ok(blockMatch, 'Expected UI_LOCALES tuple in languages.py');
  const backendCodes = [...blockMatch[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...backendCodes].sort(), [...uiCodes].sort());
});

test('all 28 Web-UI lazy locale catalogs cover 100% of extracted UI keys and exact placeholders', () => {
  const extracted = extractUiEnglishKeys();
  assert.ok(extracted.size >= 550, `Expected >=550 extracted UI keys, got ${extracted.size}`);

  const extraCodes = UI_LANGUAGES.map((l) => l.code).filter((c) => c !== 'de' && c !== 'en');
  assert.equal(extraCodes.length, 28);

  const referenceKeys = Object.keys(
    JSON.parse(readFileSync(join(uiLocalesDir, 'fr.json'), 'utf-8')) as Record<string, string>,
  ).sort();
  assert.ok(referenceKeys.length >= 650, `Expected >=650 catalog keys, got ${referenceKeys.length}`);

  for (const code of extraCodes) {
    const path = join(uiLocalesDir, `${code}.json`);
    const catalog = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, string>;
    assert.deepEqual(Object.keys(catalog).sort(), referenceKeys, `Catalog key set mismatch in ${code}.json`);
    for (const key of extracted) {
      assert.ok(key in catalog, `Missing key in ${code}.json: ${JSON.stringify(key)}`);
    }
    for (const [key, val] of Object.entries(catalog)) {
      assert.equal(typeof val, 'string', `Non-string value in ${code}.json for ${key}`);
      assert.ok(val.trim().length > 0, `Empty translation in ${code}.json for ${key}`);
      assert.deepEqual(
        extractPlaceholders(val),
        extractPlaceholders(key),
        `Placeholder mismatch in ${code}.json for ${JSON.stringify(key)} -> ${JSON.stringify(val)}`,
      );
    }
  }
});

test('normalizeUiLang, isRtlLang, and buildAsrLanguageOptions handle all 30 locales & aliases', () => {
  assert.equal(normalizeUiLang('ja-JP'), 'ja');
  assert.equal(normalizeUiLang('zh-HK'), 'yue');
  assert.equal(normalizeUiLang('zh-CN'), 'zh');
  assert.equal(normalizeUiLang('tl-PH'), 'fil');
  assert.equal(normalizeUiLang('ar_SA'), 'ar');
  assert.equal(normalizeUiLang('fa-IR'), 'fa');
  assert.equal(normalizeUiLang('invalid-xx', 'en'), 'en');

  for (const meta of UI_LANGUAGES) {
    const code: UiLang = meta.code;
    assert.equal(isRtlLang(code), code === 'ar' || code === 'fa');
    const opts = buildAsrLanguageOptions(code);
    assert.ok(opts.length >= 32, `Expected auto + bilingual + 30 ASR options for ${code}`);
    assert.equal(opts[0].value, 'auto');
  }
});

test('buildVideoTileCopy provides complete localized copy and correct RTL direction for all 30 locales', () => {
  assert.equal(normalizeVideoTileLocale('zh-HK'), 'yue');
  assert.equal(normalizeVideoTileLocale('tl'), 'fil');
  assert.equal(normalizeVideoTileLocale('ar-EG'), 'ar');
  assert.equal(normalizeVideoTileLocale('unknown'), 'de');

  for (const code of VIDEO_TILE_LOCALES) {
    const copy = buildVideoTileCopy(code);
    assert.equal(copy.locale, code);
    assert.equal(copy.dir, code === 'ar' || code === 'fa' ? 'rtl' : 'ltr');
    assert.equal(copy.isEn, code === 'en');
    for (const [k, v] of Object.entries(copy)) {
      if (k === 'cmdResumeAlt' || k === 'isEn') continue;
      assert.equal(typeof v, 'string');
      assert.ok((v as string).trim().length > 0, `Empty video tile field ${code}.${k}`);
    }
  }
});
