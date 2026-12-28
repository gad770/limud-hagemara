import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {CHAPTERS} from '../content/catalog.mjs';

async function content(name) {
  return JSON.parse(await readFile(new URL(`../content/${name}.json`,import.meta.url),'utf8'));
}

test('all ten chapter bundles keep their original lesson count and valid links', async () => {
  const counts = {shnayim_ochazin:131,eilu_metzios:73,hamafkid:81,hazahav:113,eizehu_neshech:110,sochrim_poalim:32,hasocher_hapoalim:19,hashoel:19,hamekabel:18,habayit:13};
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

test('audited flags: per-sugya "audited" marker is a clean boolean and ids are consistent', async () => {
  // Update EXPECTED_AUDITED (and AGENTS.md) whenever a round marks more sugyot as audited.
  const EXPECTED_AUDITED = 609;
  // The 17 sugyot added to the project after the old audit rounds; audited in round P2.
  const NEW_IDS = ['sp_sugya31','sp_sugya32','po_sugya15','po_sugya16','po_sugya17','po_sugya18','po_sugya19',
    'sho_sugya13','sho_sugya14','sho_sugya15','sho_sugya16','sho_sugya17','sho_sugya18','sho_sugya19','mek_sugya16','mek_sugya17','mek_sugya18'];
  const flaggedIds = [];
  const allIds = new Set();
  let total = 0;
  for (const chapter of CHAPTERS) {
    const data = await content(chapter.id);
    for (const [id,sugya] of Object.entries(data.sugyas)) {
      total++;
      assert.ok(!allIds.has(id),`${id}: duplicate sugya id across chapters`);
      allIds.add(id);
      assert.ok(sugya.audited === undefined || sugya.audited === true,`${id}: audited must be true or absent`);
      assert.equal(sugya.id,id,`${id}: id field must match its key`);
      if (sugya.audited === true) flaggedIds.push(id);
    }
  }
  assert.equal(total,609);
  for (const id of flaggedIds) assert.ok(allIds.has(id),`${id}: flagged id does not exist`);
  for (const id of NEW_IDS) assert.ok(allIds.has(id),`${id}: missing`);
  for (const id of NEW_IDS) assert.ok(flaggedIds.includes(id),`${id}: audited in round P2 but not flagged`);
  assert.equal(flaggedIds.length,EXPECTED_AUDITED);
});

test('court-case verdict polarity: marked-correct choice never starts with the opposite polarity word of the verdict', async () => {
  // Round P3 found 5 wrong answer keys this way. Flags only when the verdict starts with a polarity
  // word (אסור/מותר, חייב/פטור) and the marked choice starts with the opposite one.
  const strip = t => (t || '').replace(/[֑-ׇ]/g,'').replace(/^\s*פסק הדין[:\s]*/,'').replace(/^["״\s]+/,'');
  const PAIRS = [[['אסור','אסורה','אסורים'],['מותר','מותרת','מותרים']],[['חייב','חייבת','חייבים'],['פטור','פטורה','פטורים']]];
  const side = t => {
    const w = strip(t).split(/[\s,—\-:.]+/)[0];
    const w2 = w.replace(/^[ול]/,'');
    for (let p = 0; p < PAIRS.length; p++) for (let s = 0; s < 2; s++) if (PAIRS[p][s].includes(w) || PAIRS[p][s].includes(w2)) return `${p}${s}`;
    return null;
  };
  const ALLOW = new Set([
    // verdict and answer both state the full split ruling (מותר ערב / אסור ריבית) in a different order
    'eizehu_neshech:en_sugya75[3]:main'
  ]); // "<chapter>:<location>:<kind>" for legitimate exceptions, with a comment each
  const bad = [];
  for (const chapter of CHAPTERS) {
    const data = await content(chapter.id);
    const cases = [];
    for (const [id,arr] of Object.entries(data.cases || {})) arr.forEach((c,i) => cases.push([`${id}[${i}]`,c]));
    (data.pool || []).forEach((c,i) => cases.push([`pool[${i}]`,c]));
    for (const [loc,c] of cases) {
      const check = (choices,key,text,kind) => {
        if (!Array.isArray(choices) || typeof key !== 'number' || !text) return;
        const v = side(text);
        const picked = choices[key];
        const m = side(typeof picked === 'string' ? picked : picked && picked.label);
        if (v && m && v !== m && v[0] === m[0]) {
          const tag = `${chapter.id}:${loc}:${kind}`;
          if (!ALLOW.has(tag)) bad.push(tag);
        }
      };
      check(c.choices,c.correct,c.verdict,'main');
      check(c.idChoices,c.idCorrect,c.idExplain,'id');
    }
  }
  assert.deepEqual(bad,[],`verdict/answer-key polarity mismatch: ${bad.join(', ')}`);
});
