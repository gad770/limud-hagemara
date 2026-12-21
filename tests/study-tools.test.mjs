import assert from 'node:assert/strict';
import test from 'node:test';
import {aramaicReading, plainSpeech, speechChunks, speechRates, speechText, studyTarget} from '../study-tools.mjs';

test('speech retains source vowel points even when removing cantillation and separating maqaf', () => {
  const text = speechText('מַ֥אי־קָא שְׁמַע?');
  assert.equal(text, 'מַאי קָא שְׁמַע?'.normalize('NFC'));
  assert.equal(plainSpeech(text), 'מאי קא שמע?');
  assert.ok(speechRates.slow < speechRates.normal && speechRates.normal < speechRates.fast);
});

test('unpointed dictionary terms use curated approximate Aramaic readings', () => {
  assert.deepEqual(aramaicReading('תָּא שְׁמַע!'), ['תָּא שְׁמַע','ta shma']);
  assert.equal(speechText('תא שמע',true),'תָּא שְׁמַע'.normalize('NFC'));
  assert.equal(speechText('תא שמע',false),'תא שמע');
  assert.equal(speechText('תְּנַן',true),'תְּנַן'.normalize('NFC'));
  assert.equal(aramaicReading('מילה שאינה ברשימה'),null);
});

test('long passages are split on word boundaries without dropping words', () => {
  const text = Array(80).fill('גְּמָרָא').join(' ');
  const chunks = speechChunks(text);
  assert.ok(chunks.length > 1 && chunks.every(chunk => chunk.length <= 125));
  assert.equal(chunks.join(' '),text);
});

const units = [{id:'intro'},{id:'sugya1',title:'A'},{id:'sugya2',title:'B'},{id:'future',locked:true}];

test('resume prioritizes a reachable bookmark, including a review of a completed unit', () => {
  const saved = {id:'sugya1',stage:'sugya',step:3};
  const progress = {intro:{mastered:true},sugya1:{mastered:true}};
  assert.deepEqual(studyTarget(units,progress,saved),{unit:units[1],saved});
});

test('resume ignores unknown and locked bookmarks and advances to first unfinished unlocked unit', () => {
  assert.deepEqual(studyTarget(units,{intro:{mastered:true}},{id:'sugya2'}),{unit:units[1],saved:null});
  assert.deepEqual(studyTarget(units,{}, {id:'other'}),{unit:units[0],saved:null});
  assert.equal(studyTarget(units,{intro:{mastered:true},sugya1:{mastered:true},sugya2:{mastered:true}},{id:'future'}),null);
});
