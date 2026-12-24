import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {CHAPTERS} from '../content/catalog.mjs';

async function content(name) {
  return JSON.parse(await readFile(new URL(`../content/${name}.json`,import.meta.url),'utf8'));
}

test('all ten chapter bundles keep their original lesson count and valid links', async () => {
  const counts = {shnayim_ochazin:131,hamafkid:81,eilu_metzios:73,sochrim_poalim:32,hasocher_hapoalim:19,hashoel:19,hamekabel:18,habayit:13,hazahav:113,eizehu_neshech:110};
  assert.deepEqual(Object.keys(counts),CHAPTERS.map(ch => ch.id));
  for (const chapter of CHAPTERS) {
    const data = await content(chapter.id);
    assert.deepEqual(data.units.map(unit=>unit.id),chapter.units.map(unit=>unit.id),chapter.id);
    assert.equal(Object.keys(data.sugyas).length,counts[chapter.id],chapter.id);
    assert.deepEqual(Object.keys(data.sugyas),chapter.sugyaIds,chapter.id);
    assert.deepEqual(new Set(chapter.textUnits),new Set([...chapter.sugyaIds,...data.mishnas.map(m=>m.id)]));
    const words = new Map();
    for (const word of data.dictionary) {
      assert.ok(data.sugyas[word.sugya],`${chapter.id}: ${word.sugya}`);
      if (!words.has(word.sugya)) words.set(word.sugya,new Set());
      words.get(word.sugya).add(word.term);
    }
    assert.deepEqual(chapter.terms,Object.fromEntries(Array.from(words,([id,terms])=>[id,[...terms]])),chapter.id);
    for (const [id,sugya] of Object.entries(data.sugyas)) {
      assert.equal(sugya.id,id);
      assert.ok(sugya.steps.length > 0,id);
      for (const step of sugya.steps) assert.ok(step.text && step.choices[step.correct],id);
    }
    for (const u of data.units.filter(u=>!u.locked)) {
      assert.ok(data.sugyas[u.id] || chapter.textUnits.includes(u.id) || Object.hasOwn(data.beitDin,u.id) ||
        Object.hasOwn(data.extras,u.id) || ['vocab','vocab2'].includes(u.id),`${chapter.id}: ${u.id} has no route`);
    }
    for (const [unit,sugya] of Object.entries(data.beitDin)) {
      assert.ok(data.pool.length >= 6,unit);
      if (sugya) assert.ok(data.sugyas[sugya],unit);
    }
    for (const [unit,extra] of Object.entries(data.extras)) {
      for (const id of extra.ids || []) assert.ok(data.sugyas[id],`${unit}: ${id}`);
    }
    for (const kind of ['summary','modern','chassidic']) {
      for (const id of Object.keys(data[kind])) assert.ok(data.sugyas[id],`${chapter.id} ${kind}: ${id}`);
    }
    for (const [id,s] of Object.entries(data.summary)) {
      assert.ok(s.title && s.text.includes('{correct}') && s.text.includes('{total}'),`${chapter.id} summary: ${id}`);
    }
    for (const [id,c] of Object.entries(data.chassidic)) {
      for (const field of ['c','s','h','f','g']) assert.ok(c[field],`${chapter.id} chassidic ${id}.${field}`);
    }
  }
});

test('every short chapter has a summary and a modern connection for each sugya', async () => {
  for (const id of ['sochrim_poalim','hasocher_hapoalim','hashoel','hamekabel','habayit']) {
    const data = await content(id);
    for (const sid of Object.keys(data.sugyas)) {
      assert.ok(data.summary[sid],`${id}: summary ${sid}`);
      assert.ok(data.modern[sid],`${id}: modern ${sid}`);
    }
  }
});

test('every sugya in every chapter has a chassidic insight', async () => {
  for (const chapter of CHAPTERS) {
    const data = await content(chapter.id);
    for (const sid of Object.keys(data.sugyas)) assert.ok(data.chassidic[sid],`${chapter.id}: chassidic ${sid}`);
  }
});

test('the standalone Aramaic bundle includes the frequency dictionary and enrichment', async () => {
  const data = await content('aramaic');
  assert.equal(data.stats.entries,453);
  assert.ok(data.words.length > data.stats.entries);
  assert.ok(data.phrases.length > 0);
  assert.ok(data.sages.length > 0);
});
