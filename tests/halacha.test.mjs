import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {CHAPTERS} from '../content/catalog.mjs';

const BAD = /["']|&[a-z]+;|<[^>]+>/;
test('optional "למעשה" line (sugya.halacha) is well formed and always sourced', async () => {
  let withLine = 0;
  for (const chapter of CHAPTERS) {
    const data = JSON.parse(await readFile(new URL(`../content/${chapter.id}.json`, import.meta.url), 'utf8'));
    for (const [id, s] of Object.entries(data.sugyas)) {
      if (!s.halacha) continue;
      assert.ok(typeof s.halacha.text === 'string' && s.halacha.text.length > 10 && !BAD.test(s.halacha.text), `${id} halacha text`);
      assert.ok(typeof s.halacha.source === 'string' && s.halacha.source.length > 3 && !BAD.test(s.halacha.source), `${id} halacha source required`);
      withLine++;
    }
  }
  assert.ok(withLine >= 0);
});

test('rabbiApproved, when present, is a boolean', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  for (const f of (await readdir(new URL('../content/', import.meta.url))).filter((n) => n.endsWith('.json'))) {
    const data = JSON.parse(await readFile(new URL(`../content/${f}`, import.meta.url), 'utf8'));
    for (const [id, s] of Object.entries(data.sugyas || {})) {
      if ('rabbiApproved' in s) assert.equal(typeof s.rabbiApproved, 'boolean', `${id}.rabbiApproved`);
    }
  }
});
