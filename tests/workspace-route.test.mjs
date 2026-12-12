import test from 'node:test';
import assert from 'node:assert/strict';
import {parseAddress,addressOf,createJournal} from '../public/workspace-route.js';

test('workspace hash round trips opaque IDs independently of query encoding',()=>{
  const id='章 /?#+%😀', query={doc:'A?x=1 & B+/',page:'17'};
  for(const [kind,...ids] of [['chat',id],['chat',id,id],['files',id],['files','advisor','study-plan'],
    ['board',id,id,id],['board-submission',id,id,'2'],['course'],['course',id,'videos'],
    ['plan'],['video',id,id],['records',id],['records',id,id],['settings','connection']]){
    const hash=addressOf(kind,ids,query);
    const route=parseAddress(hash);
    assert.deepEqual(route,{kind,ids,query:new URLSearchParams(query),invalid:false});
    assert.equal(addressOf(route.kind,route.ids,route.query),hash);
  }
  for(const bad of ['#course/%ZZ','#video/a/%','#chat/a?doc=2&doc=3','#files/a?page=0','#board-submission/a/b/0','#chat//c','#other']){
    assert.ok(parseAddress(bad).invalid,bad);
  }
});

test('journal verifies space, tab, address and immediate source across reload and history branches',()=>{
  const map=new Map(), storage={getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v)};
  const journal=createJournal('a',storage);
  const chat=journal.create('#chat/a'), settings=journal.create('#settings',chat);
  assert.equal(createJournal('a',storage).source(settings),chat.address);
  assert.equal(createJournal('b',storage).source(settings),undefined);
  assert.equal(createJournal('a',null).source(settings),undefined);
  assert.equal(journal.read(settings,'#plan'),undefined);
  journal.create('#plan',chat);
  assert.equal(journal.source(settings),undefined);
});
