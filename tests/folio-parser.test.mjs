import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// foliosInSource lives inside app.mjs's IIFE, so pull its source out and run it in isolation.
async function loadParser() {
  const app = await readFile(new URL('../app.mjs', import.meta.url), 'utf8');
  const start = app.indexOf('function foliosInSource(');
  assert.ok(start > 0, 'foliosInSource found');
  let depth = 0, i = app.indexOf('{', start);
  const from = i;
  for (; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}' && --depth === 0) break;
  }
  const body = app.slice(start, i + 1);
  const stripNikud = (s) => s.replace(/[\u0591-\u05C7]/g, '');
  return new Function('stripNikud', `${body}; return foliosInSource;`)(stripNikud);
}

test('folio parser reads daf citations (regression: the word "דף" was read as a number)', async () => {
  const f = await loadParser();
  assert.deepEqual(f('בבא מציעא, דף ע״א ע״א'), [142]);          // 71a, not 4a
  assert.deepEqual(f('בבא מציעא, דף ל״ז ע״ב'), [75]);           // 37b
  assert.deepEqual(f('בבא מציעא, דף לז ע״א – לז ע״ב'), [74, 75]);
  assert.deepEqual(f('בבא מציעא, דף ב׳ ע״א'), [4]);
  assert.deepEqual(f(''), []);
});
