import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcileCloudKeys} from '../cloud-sync.mjs';

const progress = 'gemaraProgressV1';
const srs = 'gemaraSrsV1';
const meta = 'gemaraMetaV1';
const recap = 'gemaraLastRecap';
const raw = JSON.stringify;
const mastered = (stars, completedOn = '2026-01-01') => ({mastered:true, stars, completedOn, bestScore:stars/3});

test('disjoint local and remote unit completions survive a concurrent sync', () => {
  const baseline = raw({sugya1:mastered(2)});
  const remote = {updatedAt:200,keys:{[progress]:raw({sugya1:mastered(2),sugya2:mastered(3)}),[meta]:raw({coins:25})}};
  const local = {[progress]:raw({sugya1:mastered(2),em_sugya1:mastered(1)}),[meta]:raw({coins:0})};
  const result = reconcileCloudKeys(remote,local,{[progress]:{before:baseline,at:150}},199);
  assert.deepEqual(Object.keys(JSON.parse(result.keys[progress])).sort(), ['em_sugya1','sugya1','sugya2']);
  assert.equal(result.keys[meta],remote.keys[meta]);
  assert.equal(result.updatedAt,201);
});

test('a skipped unit cannot erase a remote completion in a conflict', () => {
  const remote = {updatedAt:200,keys:{[progress]:raw({sugya1:mastered(3,'2026-01-02')})}};
  const local = {[progress]:raw({sugya1:{mastered:true,stars:1,skipped:true}})};
  const result = reconcileCloudKeys(remote,local,{[progress]:{before:null,at:300}},300);
  assert.deepEqual(JSON.parse(result.keys[progress]).sugya1,{...mastered(3,'2026-01-02'),skipped:false});
});

test('missing remote keys are added while unchanged keys are not pushed back', () => {
  const result = reconcileCloudKeys({updatedAt:90,keys:{[meta]:raw({coins:3})}},
    {[meta]:raw({coins:0}),[recap]:raw({title:'test'})},{[recap]:{before:null,at:100}},110);
  assert.equal(result.keys[meta],raw({coins:3}));
  assert.equal(result.keys[recap],raw({title:'test'}));
  assert.equal(result.keyUpdatedAt[recap],110);
});

test('setting conflicts use the per-key revision and SRS keeps disjoint entries', () => {
  const base = raw({word:{box:0,dueDate:'2026-01-01'}});
  const remote = {updatedAt:300,keyUpdatedAt:{[meta]:100,[srs]:250},keys:{
    [meta]:raw({coins:2}),
    [srs]:raw({word:{box:4,dueDate:'2026-01-20'},remote:{box:1,dueDate:'2026-01-02'}})
  }};
  const result = reconcileCloudKeys(remote,{
    [meta]:raw({coins:5}),
    [srs]:raw({word:{box:2,dueDate:'2026-01-03',misses:2},local:{box:1,dueDate:'2026-01-03'}})
  },{[meta]:{before:raw({coins:1}),at:150},[srs]:{before:base,at:150}},350);
  assert.equal(result.keys[meta],raw({coins:5}));
  assert.equal(JSON.parse(result.keys[srs]).word.box,4);
  assert.equal(JSON.parse(result.keys[srs]).word.misses,2);
  assert.deepEqual(Object.keys(JSON.parse(result.keys[srs])).sort(),['local','remote','word']);
});

test('explicit restore replaces the entire cloud snapshot', () => {
  const result = reconcileCloudKeys({updatedAt:20,keys:{[progress]:'{}',[meta]:'{}'}},{[recap]:'{"title":"restored"}'},{},15,true);
  assert.deepEqual(result,{keys:{[recap]:'{"title":"restored"}'},keyUpdatedAt:{[recap]:21},updatedAt:21});
});
