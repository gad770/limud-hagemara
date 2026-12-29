import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {CHAPTERS} from '../content/catalog.mjs';

test('every sugya names the mishna it explains and links to the previous sugya in plain Hebrew', async () => {
  let total = 0;
  for (const chapter of CHAPTERS) {
    const data = JSON.parse(await readFile(new URL(`../content/${chapter.id}.json`,import.meta.url),'utf8'));
    for (const [id,sugya] of Object.entries(data.sugyas)) {
      const ctx = sugya.mishnaCtx;
      assert.ok(ctx && Number.isInteger(ctx.halacha) && ctx.halacha >= 1,`${id} halacha`);
      assert.ok(ctx.quote && ctx.quote.length > 4,`${id} quote`);
      assert.ok(ctx.note && ctx.note.length > 10,`${id} note`);
      for (const text of [ctx.quote,ctx.note,sugya.prevLink || '']) assert.ok(!/["']|&[a-z]+;|<[^>]+>/.test(text),`${id} ascii quote/html`);
      if ('prevLink' in sugya) assert.ok(typeof sugya.prevLink === 'string' && sugya.prevLink.length > 10,`${id} prevLink`);
      total++;
    }
  }
  assert.equal(total,609);
});
