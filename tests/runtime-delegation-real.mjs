// Opt-in bounded live delegation test; consumes DeepSeek API tokens.
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {createStore} from '../server/store.mjs';
import {createRuntime} from '../server/runtime/index.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';
await mkdir('test-results',{recursive:true});const root=await mkdtemp(resolve('test-results/runtime-delegation-real-'));
const store=createStore({dataDir:join(root,'data')});await store.init();
const {course,teacher}=await store.createCourse({name:'委派验收·微积分'});
await store.updatePreferences({scope:'global',markdown:'每次一步，保留我的原答'});
const source='# 学生自己的微积分练习\n题目：f(x)=x^2，求f\'(3)。\n学生原答：我猜f\'(x)=3x，所以f\'(3)=9。\n希望老师先保留原答，再核对依据并只解释当前差异，不把听过讲解当作掌握。\n';
const file=await store.uploadMaterial({courseId:course.id,name:'原答练习.md',data:Buffer.from(source).toString('base64')});
const run={id:'delegation-real-child',requestId:'delegation-real-request',teacherId:teacher.id,userMessageId:'delegation-real-question',assistantMessageId:'delegation-real-answer',status:'running'};await store.saveRun(run);
await store.addMessage(teacher.id,{id:run.userMessageId,role:'system',text:'班主任委派：请读取原答练习，核对f\'(3)，把正确结果和原答差异写到黑板并记录待练习问题。',runId:run.id});
const controller=new AbortController();const timer=setTimeout(()=>controller.abort(new Error('真实委派验收超时')),90000);const events=[];const runtime=await createRuntime({store,config:{dataDir:store.dataDir,keyFile:resolve('../DeepSeek.txt'),baseUrl:'https://api.deepseek.com',model:'deepseek-flash',timeoutMs:60000,maxTokens:1800}});
try{
  const tools=teachingTools({store,teacher:store.getTeacher(teacher.id),course:store.getCourse(course.id),run,signal:controller.signal,emit:event=>events.push(event)});
  const result=await runtime.runTurn({teacher:store.getTeacher(teacher.id),course:store.getCourse(course.id),messages:store.getMessages(teacher.id),board:store.getBoard(teacher.id),tools,runId:run.id,delegation:{fromTeacherId:'advisor',requestId:run.id},signal:controller.signal,onEvent:event=>{if(event.type!=='delta')events.push(event);}});
  await store.addMessage(teacher.id,{id:run.assistantMessageId,role:'assistant',text:result.text,runId:run.id,status:'complete'});await store.updateRun(run.id,{status:'complete',usage:result.usage,evidence:events});
  const names=events.filter(event=>event.type==='tool').map(event=>event.name).filter(Boolean);
  assert.ok(names.includes('read_course_material'),'必须实际读取上传原答');assert.ok(!names.includes('check_math'),'不再提供旧工具');assert.ok(names.includes('board_write'),'必须实际写板书');assert.ok(names.includes('record_learning'),'必须实际记录学习结果');
  assert.match(result.text,/6/);assert.ok(store.getLearningRecords(course.id).length>0);
  const evidence={passed:true,root,material:{id:file.id,name:file.name},teacher:store.getTeacher(teacher.id),result,events,board:store.getBoard(teacher.id),records:store.getLearningRecords(course.id)};await writeFile(join(root,'evidence.json'),JSON.stringify(evidence,null,2));await writeFile(resolve('test-results/runtime-delegation-real-latest.json'),JSON.stringify(evidence,null,2));
  console.log(JSON.stringify({passed:true,evidence:join(root,'evidence.json'),result,tools:[...new Set(names)]},null,2));
}finally{clearTimeout(timer);await runtime.close();await store.flush();}
