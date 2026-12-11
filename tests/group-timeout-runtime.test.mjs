import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {courseGroupRuntime} from '../server/runtime/course-groups.mjs';
import {nativeCourseRoomName} from '../server/runtime/native-ownership.mjs';

const timeout = ms => delay(ms).then(() => { throw new Error('the group run did not settle'); });
const abortAfter = (controller, ms) => setTimeout(() => controller.abort(Object.assign(new Error('group timeout'), {status:408, code:'TURN_TIMEOUT'})), ms);

function context() {
  return {systemPrompt:{context:() => () => {}},on:() => () => {}};
}
function baseStore() {
  const teacher = {id:'teacher-1', name:'课程老师', description:'负责本课',role:'tutor',courseId:'course-1'};
  return {
    teacher,
    getTeacher: id => id === teacher.id ? teacher : {id, name:'群成员', description:'负责本课'},
    getMessages: () => [],
    updateRun: async () => {},
    updateTeacher: async () => {},
    getHandoff: () => '',
    readAgreementFile: () => ({markdown:''}),
  };
}
function roomBots({existing=true,create=async()=>{},working = () => [], rounds = () => [], stop = () => {}}={}) {
  const room = {id:'room-1', admin:'bot-1', members:['bot-1'], seq:0,mentoryManaged:true};
  const host = {id:'host-1', status:'idle', ctx:{tools:{register:() => () => {}}}};
  const rooms=existing?{[room.id]:room}:{};
  const bot={id:'bot-1',name:'native-teacher',mindalongTeacherId:'teacher-1'};
  return {
    room,
    host,
    bot,
    bots:{
      load:async () => {},
      state:{rooms},
      roomOf:id=>rooms[id],
      botOf:id=>id===bot.id?bot:undefined,
      groupOwners:new Map([['speaker-1',{roomId:room.id, botId:'bot-1'}]]),
      resolveAgent:async () => host,
      sessionOfRoom:() => host.id,
      async createRoom({name}){
        await create();
        room.name=name;
        rooms[room.id]=room;
        return room;
      },
      save:async () => {},
      roomInbox:new Map(),
      mentoryGroupScopes:new Map(),
      roomProgress:new Map(),
      roomRounds:rounds,
      roomActive:() => false,
      workingInRoom:working,
      roomBatchPending:() => false,
      deliver:async () => {},
      stopRoomWork:async () => stop(),
      ledger:{records:() => [{seq:1, session:true}], lastSeq:() => 1, written:async () => {}},
      onRoomLine:() => () => {},
      lateRoomReply:async () => {},
      lateRoomFailure:async () => {},
    },
  };
}

test('a group whose room preparation never settles rejects on abort and evicts the cached preparation', async () => {
  const store=baseStore();
  let ensureCalls=0;
  const {bots}=roomBots({existing:false});
  const runtime=courseGroupRuntime({
    bots, ctx:context(), store, ensureTeacher:async () => {ensureCalls++; return new Promise(() => {});},
    roomModels:new Map(), lessonModel:() => ({route:{provider:'fixture',model:'fixture'}, supportsImages:false}),
    relay:{execute:async () => {}},
  });
  const group={id:'group-hang', teacherIds:[store.teacher.id]};
  const first=new AbortController();
  const firstRoom=runtime.ensureRoom(group,{id:'course-1'},first.signal);
  await delay(20);
  assert.equal(ensureCalls,1);
  first.abort(Object.assign(new Error('group timeout'), {status:408, code:'TURN_TIMEOUT'}));
  await assert.rejects(firstRoom,/group timeout/);
  // A stuck preparation must not poison the next attempt.
  const second=new AbortController();
  const secondRoom=runtime.ensureRoom(group,{id:'course-1'},second.signal);
  await delay(20);
  assert.equal(ensureCalls,2);
  second.abort(Object.assign(new Error('group timeout'), {status:408, code:'TURN_TIMEOUT'}));
  await assert.rejects(secondRoom,/group timeout/);
});

test('a group whose room round never settles rejects on abort and stops room work', async () => {
  const store=baseStore();
  let stopped=0;
  const round=Promise.withResolvers();
  const {bots,room,host,bot}=roomBots({rounds:() => [round.promise], stop:() => {stopped++;round.resolve();}});
  room.name=nativeCourseRoomName({id:'group-round-hang'});
  const runtime=courseGroupRuntime({
    bots, ctx:context(), store, ensureTeacher:async () => ({bot}),
    roomModels:new Map(), lessonModel:() => ({route:{provider:'fixture',model:'fixture'}, supportsImages:false}),
    relay:{execute:async () => {}},
  });
  const controller=new AbortController();
  const run=runtime({
    group:{id:'group-round-hang', runtimeRoomId:room.id, teacherIds:[store.teacher.id]},
    course:{id:'course-1'}, message:{id:'message-1', text:'请一起看这道题。'},
    run:{id:'run-1'}, tools:[], signal:controller.signal, onReply:async () => {},
  });
  abortAfter(controller,25);
  await assert.rejects(Promise.race([run,timeout(1000)]),/group timeout/);
  assert.ok(stopped>0,'aborting a group must stop room work');
  assert.equal(host.status,'idle');
});

test('an abandoned room preparation wakes a waiting caller and cannot bind after resuming', async () => {
  const store=baseStore();
  const teacherReady=Promise.withResolvers(), entered=Promise.withResolvers();
  let attempts=0,created=0;
  const {bots,room,bot}=roomBots({existing:false,create:async()=>{created++;}});
  const writes=[];
  store.updateTeacher=async (id,patch)=>writes.push({id,...patch});
  const runtime=courseGroupRuntime({bots,ctx:context(),store,roomModels:new Map(),relay:{},
    ensureTeacher:async()=>{
      if(++attempts===1){entered.resolve();await teacherReady.promise;}
      return {bot};
    }});
  const group={id:'group-retry',teacherIds:[store.teacher.id]};
  const course={id:store.teacher.courseId};
  const cancelled=new AbortController();
  const first=runtime.ensureRoom(group,course,cancelled.signal);
  await entered.promise;
  const joined=runtime.ensureRoom(group,course);
  cancelled.abort(new Error('cancel abandoned room setup'));
  await assert.rejects(first,/cancel abandoned room setup/);
  assert.equal((await joined).room.id,room.id);
  teacherReady.resolve();
  await new Promise(setImmediate);
  assert.equal(attempts,2);
  assert.equal(created,1);
  assert.deepEqual(writes,[{id:group.id,runtimeRoomId:room.id,teacherIds:group.teacherIds}]);
});

test('native room binding survives the initiating cancel and remains shared by other callers', async () => {
  const store=baseStore();
  const teacherReady=Promise.withResolvers(),createStarted=Promise.withResolvers(),persist=Promise.withResolvers();
  let created=0,updated=0;
  const {bots,room,bot}=roomBots({existing:false,create:async()=>{
    created++;
    createStarted.resolve();
    await persist.promise;
  }});
  store.updateTeacher=async()=>{updated++;};
  const runtime=courseGroupRuntime({bots,ctx:context(),store,roomModels:new Map(),relay:{},
    ensureTeacher:async()=>{await teacherReady.promise;return {bot};}});
  const group={id:'group-binding',teacherIds:[store.teacher.id]};
  const course={id:store.teacher.courseId};
  const initiating=new AbortController();
  const first=runtime.ensureRoom(group,course,initiating.signal);
  const beforeBinding=runtime.ensureRoom(group,course);
  teacherReady.resolve();
  await createStarted.promise;
  initiating.abort(new Error('cancel first caller'));
  await assert.rejects(first,/cancel first caller/);
  const following=new AbortController();
  const cancelled=runtime.ensureRoom(group,course,following.signal);
  const retry=runtime.ensureRoom(group,course);
  following.abort(new Error('cancel waiting caller'));
  await assert.rejects(cancelled,/cancel waiting caller/);
  persist.resolve();
  assert.deepEqual(await Promise.all([beforeBinding,retry]).then(results=>results.map(result=>result.room.id)),[room.id,room.id]);
  assert.equal(created,1);
  assert.equal(updated,1);
});

test('a retry binds the existing native room when the original store update failed', async () => {
  const store=baseStore();
  let created=0,updated=0;
  const {bots,room,bot}=roomBots({existing:false,create:async()=>{created++;}});
  store.updateTeacher=async()=>{if(++updated===1)throw Error('room link write failed');};
  const runtime=courseGroupRuntime({bots,ctx:context(),store,roomModels:new Map(),relay:{},
    ensureTeacher:async()=>({bot})});
  const group={id:'group-link-retry',teacherIds:[store.teacher.id]};
  const course={id:store.teacher.courseId};
  await assert.rejects(runtime.ensureRoom(group,course),/room link write failed/);
  assert.equal((await runtime.ensureRoom(group,course)).room.id,room.id);
  assert.equal(created,1);
  assert.equal(updated,2);
});
