import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,symlink,unlink,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import test from 'node:test';
import {createRuntime} from '../server/runtime/index.mjs';
import {createStore} from '../server/store.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('private turns and delegation load only the applicable Mentory layers once', {timeout:60000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'mentory-runtime-agent-layers-'));
  const dataDir = join(root,'data');
  const home = join(root,'home');
  const originalHome=process.env.HOME;
  process.env.HOME=home;
  const wire = [];
  const server = http.createServer(async (req,res) => {
    if (!req.url.endsWith('/messages')) return res.end('{}');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    wire.push(JSON.parse(raw));
    respond(res,{text:'收到。'});
  });
  await new Promise(done => server.listen(0,'127.0.0.1',done));
  let runtime;
  t.after(async () => {
    try { await runtime?.close(); }
    finally {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      if(originalHome===undefined)delete process.env.HOME;
      else process.env.HOME=originalHome;
      await rm(root,{recursive:true,force:true});
    }
  });
  const store = createStore({dataDir});
  await store.init();
  const keyFile = join(root,'test-key');
  await writeFile(keyFile,'offline-layers-fixture',{mode:0o600});
  const global = '[GA:workspace]';
  await writeFile(join(dataDir,'AGENTS.md'),global);
  const courses = [];
  const allPrivate = [];
  const markers = new Map();
  const skillNames=new Map();
  const advisor = store.getTeacher('advisor');

  async function seedTeacher(teacher) {
    const id = teacher.id;
    const layers = [`[ID:${id}]`,`[TA:${id}]`,`[SKILL:${id}]`];
    const [identity,agents,skill] = layers;
    await writeFile(join(teacher.instructionDir,'identity.md'),identity);
    await writeFile(join(teacher.instructionDir,'AGENTS.md'),agents);
    const skillName='role-fixture-'+skillNames.size;
    skillNames.set(id,skillName);
    await writeFile(join(teacher.instructionDir,'skills','teaching','SKILL.md'),
      '---\nname: '+skillName+'\ndescription: Verify the correctly scoped role skill.\n---\n'+skill);
    markers.set(id,layers);
    allPrivate.push(...layers);
  }

  for (const [name,count] of [['折纸与空间 ✨',1],['Field Notes 雨林',3],['声音、节奏与留白',7]]) {
    const handoff = `[HANDOFF:${count}]`;
    const {course,teacher} = await store.createCourse({name,handoff});
    const members = [teacher];
    while (members.length < count) {
      members.push(await store.addCourseTeacher(course.id,{name:'访谈导师 '+members.length}));
    }
    assert.equal(store.getCourseTeachers(course.id).length,count);
    const agreement = `[CA:${course.id}]`;
    await writeFile(join(course.workDir,'AGENTS.md'),agreement);
    for (const member of members) await seedTeacher(member);
    const record = `[RECORD:${course.id}]`;
    await store.addLearningRecord(course.id,{summary:record});
    courses.push({course,members,agreement,handoff,record});
  }

  await seedTeacher(advisor);
  const originalEnsure = store.ensureTeacherWorkspace;
  const restored = courses[0].members[0];
  await unlink(join(restored.instructionDir,'identity.md'));
  store.ensureTeacherWorkspace = async id => {
    const result = await originalEnsure(id);
    if (id === restored.id) {
      assert.ok(await readFile(join(restored.instructionDir,'identity.md'),'utf8'));
      await writeFile(join(restored.instructionDir,'identity.md'),markers.get(id)[0]);
    }
    return result;
  };

  const decoys = ['[DSH_DECOY]','[HOME_DECOY]','[PARENT_PROJECT_DECOY]'];
  await mkdir(join(dataDir,'harness'),{recursive:true});
  await mkdir(join(home,'.agents'),{recursive:true});
  await writeFile(join(dataDir,'harness','AGENTS.md'),decoys[0]);
  await writeFile(join(home,'.agents','AGENTS.md'),decoys[1]);
  await mkdir(join(root,'.git'));
  await writeFile(join(root,'AGENTS.md'),decoys[2]);
  const config={dataDir,keyFile,baseUrl:'http://127.0.0.1:'+server.address().port,model:'deepseek-flash',lessonReview:false};
  runtime = await createRuntime({store,config});

  async function capture(teacher, course, delegation, message = {}) {
    const start = wire.length;
    const events = [];
    await runtime.runTurn({teacher,course,delegation,messages:[{id:'probe-'+start,role:'user',text:'继续上课',...message}],
      onEvent:event => events.push(event)});
    assert.ok(wire.length > start);
    const body=wire[start];
    const prompt=JSON.stringify(body);
    const reminders=body.messages.flatMap(message=>message.content).filter(block=>
      block.type==='text' && block.text.startsWith('<system-reminder>') && block.text.includes('Instructions from:'));
    assert.equal(reminders.length,1);
    assert.doesNotMatch(prompt,/coding agent/i);
    for (const decoy of decoys) assert.ok(!prompt.includes(decoy),decoy);
    assert.ok(!prompt.includes('check_math'));
    assert.equal(events.find(event=>event.status==='instructions_loaded')?.source,'agent-instructions');
    return {prompt,modelInput:JSON.stringify({system:body.system,messages:body.messages}),events,instructions:reminders[0].text};
  }

  function check({prompt,modelInput,instructions}, teacher, target, otherLayers = []) {
    const [identity,agents] = markers.get(teacher.id);
    const applicableAgreements=teacher.id==='advisor'?[global,agents,target?.agreement]:[global,target?.agreement,agents];
    const expected = [identity, '一次选择只对当下生效', ...applicableAgreements,
      ...otherLayers, target?.handoff, target?.record].filter(Boolean);
    let position = -1;
    for (const marker of applicableAgreements.filter(Boolean)) {
      const next = instructions.indexOf(marker);
      assert.ok(next > position,'out of order: '+marker);
      position = next;
    }
    for (const marker of expected) {
      const input=applicableAgreements.includes(marker) ? prompt : modelInput;
      assert.equal(input.split(marker).length-1,1,marker);
    }
    for (const marker of [...allPrivate,...courses.flatMap(item => [item.agreement,item.handoff,item.record])]) {
      if (!expected.includes(marker)) assert.ok(!prompt.includes(marker),'unexpected layer: '+marker);
    }
  }

  const [,middle,last] = courses;
  const [first,second] = middle.members;
  const guidance = '[GUIDANCE:second]';
  await store.setTeacherGuidance(middle.course.id,second.id,{teachingGuidance:guidance,expected:""});
  for (const [target,teacher] of [[courses[0],restored],[middle,first],[middle,second],[last,last.members.at(-1)]]) {
    const captured = await capture(teacher,target.course);
    check(captured,teacher,target,teacher.id === second.id ? [guidance] : []);
    const {events}=captured;
    const loaded = events.find(event => event.status === 'instructions_loaded');
    assert.equal(join(dataDir,loaded.instructionDir),teacher.instructionDir);
    assert.equal(loaded.files.length,4);
    assert.match(captured.prompt,new RegExp(skillNames.get(teacher.id)));
    assert.doesNotMatch(captured.prompt,/teaching_skill|openmaic_skill/);
    assert.equal(store.getTeacher(teacher.id).workDir,target.course.workDir);
  }
  const consult = await capture(middle.members[2],last.course,{fromTeacherId:advisor.id,requestId:'consult'});
  check(consult,middle.members[2],middle);
  const advisorCases = [
    ['course_agreement',last],
    ['plan',null],
    ['global_agreement',null],
  ];
  for (const [purpose,target] of advisorCases) {
    const captured = await capture(advisor,middle.course,{kind:'advisor-request',purpose,
      fromTeacherId:first.id,requestId:'request-'+purpose,courseId:last.course.id},
    {courseReference:{id:middle.course.id}});
    check(captured,advisor,target);
  }
  const planning = await capture(advisor,null,undefined,{courseReference:{id:middle.course.id}});
  check(planning,advisor,middle);
  for(const target of [last,null]){
    const captured=await capture(advisor,null,undefined,target ? {courseReference:{id:target.course.id}} : {});
    for(const item of courses)assert.equal(captured.prompt.split(item.agreement).length-1,item===target?1:0,item.agreement);
    assert.equal(captured.prompt.split(global).length-1,1);
    assert.equal(captured.prompt.split(markers.get(advisor.id)[1]).length-1,1);
  }

  const linked=join(last.members[1].instructionDir,'AGENTS.md');
  await unlink(linked);
  await symlink(join(first.instructionDir,'AGENTS.md'),linked);
  const linkedTurn=await capture(last.members[1],last.course);
  assert.ok(!linkedTurn.prompt.includes(markers.get(first.id)[1]));
  assert.ok(!linkedTurn.events.find(event=>event.status==='instructions_loaded').files.includes(relative(dataDir,linked)));

  const savedAdvisor=store.getTeacher(advisor.id);
  await runtime.close();
  runtime=await createRuntime({store,config});
  const resumed=await capture(advisor,null,undefined,{courseReference:{id:last.course.id}});
  assert.equal(resumed.prompt.split(global).length-1,1);
  assert.equal(resumed.prompt.split(last.agreement).length-1,1);
  assert.equal(store.getTeacher(advisor.id).upstreamSessionId,savedAdvisor.upstreamSessionId);

  const failed = last.members[0];
  store.ensureTeacherWorkspace = async () => { throw new Error('fixture unavailable'); };
  const fallback = await capture(failed,last.course);
  assert.ok(JSON.stringify(wire.at(-1).system).includes(failed.name));
  for (const marker of markers.get(failed.id)) assert.ok(!fallback.prompt.includes(marker));

  const roster = JSON.parse(await readFile(join(dataDir,'harness','bot','state.json'),'utf8'));
  for (const [teacher,workDir] of [[first,middle.course.workDir],[second,middle.course.workDir],[advisor,advisor.workDir]]) {
    const bot = roster.bots[store.getTeacher(teacher.id).runtimeBotId];
    assert.equal(bot.workDir,workDir);
    assert.equal(bot.instructions,teacher.name+'\n[mindalong-teacher-id:'+teacher.id+']');
  }
});
