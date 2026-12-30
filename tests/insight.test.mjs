import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {CHAPTERS} from '../content/catalog.mjs';

const BAD = /["']|&[a-z]+;|<[^>]+>/;
function checkChoices(id, o, label){
  assert.ok(typeof o.correct === 'string' && o.correct.length > 2, `${id} ${label} correct`);
  assert.equal(o.wrong.length, 3, `${id} ${label} wrong count`);
  assert.equal(new Set([o.correct, ...o.wrong]).size, 4, `${id} ${label} duplicates`);
  for (const t of [o.correct, ...o.wrong]) assert.ok(typeof t === 'string' && t.length > 2 && !BAD.test(t), `${id} ${label} text`);
}
test('every sugya has an insight block (topic, optional diff, 3-sentence retell)', async () => {
  let total = 0;
  for (const chapter of CHAPTERS) {
    const data = JSON.parse(await readFile(new URL(`../content/${chapter.id}.json`, import.meta.url), 'utf8'));
    for (const [id, s] of Object.entries(data.sugyas)) {
      const ins = s.insight;
      assert.ok(ins, `${id} insight`);
      checkChoices(id, ins.topic, 'topic');
      if (ins.diff) { assert.ok(ins.diff.q.length > 5 && !BAD.test(ins.diff.q), `${id} diff q`); checkChoices(id, ins.diff, 'diff'); }
      assert.equal(ins.retell.length, 3, `${id} retell`);
      for (const t of ins.retell) assert.ok(t.length > 5 && !BAD.test(t), `${id} retell text`);
      total++;
    }
  }
  assert.equal(total, 609);
});
