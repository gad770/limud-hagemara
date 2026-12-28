import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {CHAPTERS} from '../content/catalog.mjs';

const texts = value => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(texts)
  : value && typeof value === 'object' ? Object.values(value).flatMap(texts) : [];

test('optional dispute and whoSaid fields follow the schema and carry no ASCII quotes', async () => {
  let disputes = 0, whoSaid = 0;
  for (const chapter of CHAPTERS) {
    const data = JSON.parse(await readFile(new URL(`../content/${chapter.id}.json`,import.meta.url),'utf8'));
    for (const [id,s] of Object.entries(data.sugyas)) {
      if (s.dispute !== undefined) {
        disputes++;
        const d = s.dispute, at = `${chapter.id}/${id}`;
        assert.ok(typeof d.topic === 'string' && d.topic.trim(),`${at} topic`);
        assert.ok(Array.isArray(d.sides) && d.sides.length >= 2,`${at} sides`);
        for (const side of d.sides) assert.ok(side.who && side.says,`${at} side`);
        assert.ok(typeof d.reason === 'string' && d.reason.trim(),`${at} reason`);
        if (d.step !== undefined) assert.ok(Number.isInteger(d.step) && d.step >= 0 && d.step < s.steps.length,`${at} step`);
        if (d.disputeWrong !== undefined) {
          assert.ok(Array.isArray(d.disputeWrong) && d.disputeWrong.length >= 2 && d.disputeWrong.length <= 3,`${at} disputeWrong`);
          assert.ok(!d.disputeWrong.includes(d.topic),`${at} disputeWrong repeats topic`);
        }
        for (const t of texts(d)) assert.ok(!t.includes('"'),`${at} ASCII quote: ${t}`);
      }
      if (s.whoSaid !== undefined) {
        whoSaid++;
        const at = `${chapter.id}/${id}`;
        assert.ok(Array.isArray(s.whoSaid) && s.whoSaid.length >= 2 && s.whoSaid.length <= 4,`${at} whoSaid size`);
        for (const x of s.whoSaid) {
          assert.ok(x.quote && x.quote.length <= 120,`${at} quote`);
          assert.ok(x.who,`${at} who`);
          assert.ok(Array.isArray(x.wrong) && x.wrong.length >= 2 && !x.wrong.includes(x.who),`${at} wrong`);
          if (x.why !== undefined) assert.equal(typeof x.why,'string',`${at} why`);
        }
        for (const t of texts(s.whoSaid)) assert.ok(!t.includes('"'),`${at} ASCII quote: ${t}`);
      }
    }
  }
  assert.ok(disputes >= 6 && whoSaid >= 6,'pilot data present');
});

test('new progress keys are synced like the other per-profile maps', async () => {
  const sync = await readFile(new URL('../cloud-sync.mjs',import.meta.url),'utf8');
  const app = await readFile(new URL('../app.mjs',import.meta.url),'utf8');
  for (const key of ['gemaraRoleSrsV1','gemaraMiniStarsV1']) {
    assert.ok(sync.includes(`'${key}'`),`${key} in cloud-sync`);
    assert.ok(app.includes(`${key}:function`),`${key} in BACKUP_KEYS`);
  }
});

test('every mishna has a summary and Rashi items in the expected shape', async () => {
  let n = 0;
  for (const chapter of CHAPTERS) {
    const data = JSON.parse(await readFile(new URL(`../content/${chapter.id}.json`,import.meta.url),'utf8'));
    for (const m of data.mishnas) {
      n++;
      const at = `${chapter.id}/${m.id}`;
      assert.ok(typeof m.summary === 'string' && m.summary.trim(),`${at} summary`);
      assert.ok(Array.isArray(m.rashi) && m.rashi.length <= 3,`${at} rashi list`);
      for (const r of m.rashi) {
        for (const f of ['dh','text','explain','source']) assert.ok(typeof r[f] === 'string' && r[f].trim(),`${at} rashi.${f}`);
        assert.ok(r.source.startsWith('רש״י'),`${at} rashi source label`);
      }
      for (const t of texts([m.summary,m.rashi])) assert.ok(!t.includes('"') && !/[<>&]/.test(t),`${at} bad character in: ${t.slice(0,40)}`);
    }
  }
  assert.equal(n,72);
});
