import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

test('DSH finds approved instructions and skills, reads and searches materials, and keeps private roots out', {timeout:30000}, async t => {
  const dir=await mkdtemp(path.join(os.tmpdir(),'mentory-reserved-wire-'));
  const keyFile=path.join(dir,'key');
  await writeFile(keyFile,'fixture-key',{mode:0o600});
  const requests=[];
  let teacherId,courseDir;
  const dataDir=path.join(dir,'space');
  const globalFile=path.join(dataDir,'AGENTS.md');
  const model=http.createServer(async (req,res)=>{
    if(!req.url.endsWith('/messages')){
      res.writeHead(200,{'content-type':'application/json'});
      return res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));
    }
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    if(!body.tools?.some(tool=>['read','grep','bash','write'].includes(tool.name)))return respond(res,{text:'课堂'});
    requests.push(body);
    const step=requests.length;
    if(step===1)return respond(res,{tool:'read',input:{file_path:'AGENTS.md'}});
    if(step===2)return respond(res,{tool:'read',input:{file_path:'notes.md'}});
    if(step===3)return respond(res,{tool:'grep',input:{pattern:'约定',path:courseDir}});
    if(step===4)return respond(res,{tool:'bash',input:{description:'读取约定',command:'cat AGENTS.md'}});
    if(step===5)return respond(res,{tool:'write',input:{file_path:'AGENTS.md',content:'被覆盖'}});
    if(step===6){
      await writeFile(globalFile,'[UPDATED-GLOBAL-AGREEMENT]');
      return respond(res,{tool:'grep',input:{path:'originals',pattern:'NATIVE-MATERIAL'}});
    }
    if(step===7)return respond(res,{tool:'glob',input:{path:path.join(courseDir,'originals'),pattern:'*.txt'}});
    if(step===8)return respond(res,{tool:'skill',input:{name:'local-reading-routine'}});
    if(step===9)return respond(res,{tool:'skill',input:{name:'forbidden-skill'}});
    if(step===10)return respond(res,{tool:'grep',input:{path:'originals/escape',pattern:'NATIVE-FOREIGN'}});
    if(step===11)return respond(res,{tool:'skill',input:{name:'course-reading-routine'}});
    if(step===12)return respond(res,{tool:'read',input:{file_path:'originals/AGENTS.md'}});
    if(step===13)return respond(res,{tool:'write',input:{file_path:'originals/AGENTS.md',content:'普通同名文件可写'}});
    if(step===14)return respond(res,{tool:'bash',input:{description:'尝试改写宿主约定',command:"export LC_ALL=C; printf '不能生效' > AGENTS.md"}});
    if(step===15)return respond(res,{tool:'write',input:{file_path:'课堂笔记/AGENTS.md',content:'普通同名工作文件可写'}});
    return respond(res,{text:'工具检查完成。'});
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  let app;
  t.after(async()=>{await app?.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));await rm(dir,{recursive:true,force:true});});
  app=await createApp({port:0,dataDir,keyFile,mock:false,lessonReview:false,
    model:'deepseek-flash',baseUrl:'http://127.0.0.1:'+model.address().port,timeoutMs:10000});
  await app.store.updateConfig({agentAccess:'workspace-write'});
  const base=await app.listen();
  const {course,teacher}=await app.store.createCourse({name:'生成课程 · 保留路径'});
  teacherId=teacher.id;courseDir=course.workDir;
  const other=await app.store.createCourse({name:'另一课'});
  await mkdir(path.join(courseDir,'课堂笔记'));
  await writeFile(path.join(courseDir,'notes.md'),'普通笔记可以读。\n');
  await writeFile(path.join(courseDir,'originals','material.txt'),'NATIVE-MATERIAL 本课原始记录。\n');
  await writeFile(path.join(courseDir,'originals','AGENTS.md'),'NATIVE-ATTACHMENT-INSTRUCTIONS\n');
  await writeFile(path.join(other.course.workDir,'originals','private.txt'),'NATIVE-FOREIGN\n');
  await symlink(path.join(other.course.workDir,'originals'),path.join(courseDir,'originals','escape'));
  const skillDir=path.join(teacher.instructionDir,'skills','local-reading-routine');
  const foreignSkillDir=path.join(other.teacher.instructionDir,'skills','forbidden-skill');
  const courseSkillDir=path.join(courseDir,'skills','course-reading-routine');
  const harnessSkillDir=path.join(dataDir,'harness','skills','harness-reading-routine');
  await mkdir(skillDir,{recursive:true});
  await mkdir(foreignSkillDir,{recursive:true});
  await mkdir(courseSkillDir,{recursive:true});
  await mkdir(harnessSkillDir,{recursive:true});
  await writeFile(path.join(skillDir,'SKILL.md'),'---\nname: local-reading-routine\ndescription: A locally scoped reading skill\n---\nNATIVE-SKILL-BODY\n');
  await writeFile(path.join(foreignSkillDir,'SKILL.md'),'---\nname: forbidden-skill\ndescription: NATIVE-FOREIGN-DESCRIPTION\n---\nNATIVE-FOREIGN-SKILL\n');
  await writeFile(path.join(courseSkillDir,'SKILL.md'),'---\nname: course-reading-routine\ndescription: A course reading skill\n---\nNATIVE-COURSE-SKILL-BODY\n');
  await writeFile(path.join(harnessSkillDir,'SKILL.md'),'---\nname: harness-reading-routine\ndescription: NATIVE-HOST-SKILL\n---\nNATIVE-HOST-SKILL\n');
  await symlink(foreignSkillDir,path.join(teacher.instructionDir,'skills','forbidden-skill'));
  await mkdir(path.join(dataDir,'harness'),{recursive:true});
  await writeFile(path.join(dataDir,'harness','AGENTS.md'),'NATIVE-HOST-INSTRUCTIONS\n');
  await writeFile(globalFile,'[INITIAL-GLOBAL-AGREEMENT]');
  const before=await readFile(path.join(courseDir,'AGENTS.md'),'utf8');
  const response=await fetch(base+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({teacherId,text:'请用原生工具检查这些文件。',requestId:'reserved-wire-1'})});
  assert.equal(response.status,200);
  const {runId}=await response.json();
  let run;
  for(let i=0;i<300;i++){
    run=app.store.getRun(runId);
    if(['complete','error','cancelled'].includes(run.status))break;
    await delay(20);
  }
  assert.equal(run.status,'complete',run.error);
  assert.ok(requests.length>=16);
  const tools=requests[0].tools.map(tool=>tool.name);
  for(const name of ['read','grep','glob','skill','bash','board_write','read_course_material'])assert.ok(tools.includes(name),name);
  for(const name of ['check_math','request_connector','subagent','subagent_fork','goal'])assert.ok(!tools.includes(name),name);
  const wire=JSON.stringify(requests);
  assert.match(wire,/Instructions from:/);
  assert.match(wire,/A locally scoped reading skill/);
  assert.doesNotMatch(wire,/NATIVE-HOST-(?:INSTRUCTIONS|SKILL)|NATIVE-FOREIGN-(?:DESCRIPTION|SKILL)/);
  assert.doesNotMatch(JSON.stringify(requests.slice(0,12)),/NATIVE-ATTACHMENT-INSTRUCTIONS/);
  for(const [index,body] of requests.entries()){
    const serialized=JSON.stringify(body);
    const initial=index<6;
    assert.equal(serialized.split('[INITIAL-GLOBAL-AGREEMENT]').length-1,initial?1:0);
    assert.equal(serialized.split('[UPDATED-GLOBAL-AGREEMENT]').length-1,initial?0:1);
  }
  assert.equal(app.store.getAgentAccess(),'workspace-write');
  const results=[...new Map(requests.flatMap(body=>body.messages.flatMap(message=>Array.isArray(message.content)?message.content:[]))
    .filter(block=>block.type==='tool_result').map(block=>[block.tool_use_id,block])).values()];
  assert.equal(results.length,15,JSON.stringify(results));
  assert.equal(results[0].is_error,false);
  assert.match(JSON.stringify(results[0]),/课程约定/);
  assert.match(JSON.stringify(results[1]),/普通笔记可以读/);
  assert.equal(results[2].is_error,true);
  assert.equal(results[3].is_error,false);
  assert.match(JSON.stringify(results[3]),/课程约定/);
  assert.equal(results[4].is_error,true);
  assert.match(JSON.stringify(results[4]),/由 Mentory 管理/);
  assert.match(JSON.stringify(results[5]),/NATIVE-MATERIAL/);
  assert.match(JSON.stringify(results[6]),/material\.txt/);
  assert.match(JSON.stringify(results[7]),/NATIVE-SKILL-BODY/);
  assert.equal(results[8].is_error,true);
  assert.equal(results[9].is_error,true);
  assert.match(JSON.stringify(results[10]),/NATIVE-COURSE-SKILL-BODY/);
  assert.match(JSON.stringify(results[11]),/NATIVE-ATTACHMENT-INSTRUCTIONS/);
  assert.equal(results[12].is_error,true);
  assert.match(JSON.stringify(results[12]),/由 Mentory 管理/);
  assert.match(JSON.stringify(results[13]),/Read-only file system|Permission denied/);
  assert.equal(results[14].is_error,false);
  assert.equal(await readFile(path.join(courseDir,'originals','AGENTS.md'),'utf8'),'NATIVE-ATTACHMENT-INSTRUCTIONS\n');
  assert.equal(await readFile(path.join(courseDir,'课堂笔记','AGENTS.md'),'utf8'),'普通同名工作文件可写');
  assert.equal(await readFile(path.join(courseDir,'AGENTS.md'),'utf8'),before);
});
