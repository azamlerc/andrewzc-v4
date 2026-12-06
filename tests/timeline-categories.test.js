import test from 'node:test';
import assert from 'node:assert/strict';
import { TOP_LEVEL_CATEGORIES, topLevelCategory } from '../timeline/categories.js';

test('exactly one of four categories covers every episode, with primary business purpose',()=>{
  const cases=[
    [{kind:'stay',activity:'home',purpose:'mixed'},'home'],
    [{kind:'stay',activity:'visit'},'trips'],
    [{kind:'trip',purpose:'business'},'business'],
    [{kind:'trip',purpose:'mixed',modes:['flight']},'business'],
    [{kind:'trip',purpose:'unknown',modes:['flight']},'trips'],
    [{kind:'transit',modes:['flight']},'flights'],
    [{kind:'transit',modes:['car']},'trips'],
    [{kind:'trip',activity:'travel',modes:['flight']},'flights'],
    [{},'trips'],
  ];
  for(const [span,expected] of cases){const category=topLevelCategory(span);assert.equal(category,expected);assert.ok(TOP_LEVEL_CATEGORIES.includes(category));}
});
