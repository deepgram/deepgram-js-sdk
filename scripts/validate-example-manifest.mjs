#!/usr/bin/env node
/**
 * Validate the numbered examples/ manifest.
 *
 * Root cause: examples are numbered (01-authentication-api-key.ts ...), and
 * docs/migration guides link to them by filename. Renaming, deleting or
 * duplicating a number silently breaks those links and makes "start with
 * example 07" style onboarding wrong. The existing
 * scripts/validate-esm-build.mjs checks the build output; nothing checks this.
 *
 *   node scripts/validate-example-manifest.mjs
 *   node scripts/validate-example-manifest.mjs --json
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const EX = join(REPO, 'examples');
const DOC_DIRS = ['docs', '.'];
const NAME_RE = /^(\d{2})-([a-z0-9-]+)\.(ts|js|mjs)$/;
const PLACEHOLDER = /\b(TODO|TBD|FIXME|placeholder)\b/i;

let files;
try { files = readdirSync(EX).sort(); } catch { files = []; }
const errors = [];
const seenNumbers = new Map();
const entries = [];

for (const f of files) {
  const m = NAME_RE.exec(f);
  if (!m) { errors.push(`unrecognised example filename: ${f}`); continue; }
  const num = Number(m[1]);
  if (seenNumbers.has(num)) errors.push(`duplicate example number ${m[1]}: ${f} vs ${seenNumbers.get(num)}`);
  seenNumbers.set(num, f);
  const src = readFileSync(join(EX, f), 'utf8');
  const head = src.slice(0, 600);
  if (!/^\s*(\/\*|\/\/)/.test(head)) errors.push(`${f}: missing leading comment explaining the example`);
  if (PLACEHOLDER.test(head)) errors.push(`${f}: placeholder text in header`);
  entries.push({ number: num, file: f, lines: src.split('\n').length });
}

// Report gaps in the numbered sequence (a deleted example breaks doc links).
const nums = [...seenNumbers.keys()].sort((a, b) => a - b);
const gaps = [];
for (let n = 1; n < (nums.at(-1) ?? 0); n += 1) if (!seenNumbers.has(n)) gaps.push(String(n).padStart(2, '0'));
if (gaps.length) errors.push(`gaps in numbered sequence: ${gaps.join(', ')}`);

// Any doc referencing examples/NN-* must point at a file that exists.
const docFiles = [];
for (const d of DOC_DIRS) {
  let list;
  try { list = readdirSync(join(REPO, d), { withFileTypes: true }); } catch { continue; }
  for (const e of list) if (e.isFile() && /\.(md|mdx)$/i.test(e.name)) docFiles.push(join(REPO, d, e.name));
}
const brokenLinks = [];
for (const d of docFiles) {
  const body = readFileSync(d, 'utf8');
  for (const m of body.matchAll(/examples\/(\d{2})-[a-z0-9-]+\.(?:ts|js|mjs)/g)) {
    if (!seenNumbers.has(Number(m[1]))) brokenLinks.push(`${relative(REPO, d)} -> ${m[0]}`);
    if (!files.some((f) => m[0].endsWith(f))) brokenLinks.push(`${relative(REPO, d)} -> ${m[0]} (filename changed)`);
  }
}
for (const b of [...new Set(brokenLinks)]) errors.push(`stale doc link: ${b}`);

const report = { examples: entries.length, maxNumber: nums.at(-1) ?? 0, gaps, errors };
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`Examples: ${entries.length} numbered files, highest ${report.maxNumber}, ${docFiles.length} docs checked`);
  if (errors.length) { for (const e of errors) console.error(`  - ${e}`); console.error(`\n${errors.length} problem(s).`); }
  else console.log('OK: sequence continuous, headers present, doc links resolve.');
}
process.exitCode = errors.length ? 1 : entries.length === 0 ? 2 : 0;
