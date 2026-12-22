import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash, randomUUID} from 'node:crypto';
import { agreementMarker, agreementSkeleton } from '../server/agreement-files.mjs';
import { createStore } from '../server/store.mjs';
import { registerCourseMaterials, uploadMaterial, scanMaterials, readMaterialText, routeMaterial } from '../server/materials.mjs';
import { teachingTools } from '../server/teaching-tools.mjs';
import {materialUploadRequests,jsonRequestBytes} from '../public/material-upload-wire.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mindalong-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createStore({ dataDir: path.join(root, 'data') });
  await store.init();
  return { root, store };
}

test('资料清单可超过旧项目数上限，按实际请求字节轮换批次',async t=>{
  const {store}=await fixture(t);
  const target={workspaceId:store.getWorkspace().id,courseId:null,teacherId:'advisor',attach:false};
  const sha256=createHash('sha256').update('字').digest('hex');
  const items=Array.from({length:1001},(_,index)=>({id:randomUUID(),name:`资料（${index}）.md`,size:3,sha256}));
  const [request,...rest]=[...materialUploadRequests(target,items,randomUUID)];
  assert.equal(rest.length,0);
  assert.ok(Buffer.byteLength(JSON.stringify(request))<jsonRequestBytes);
  const batch=await store.beginMaterialUpload(request);
  assert.equal(batch.items.length,1001);
  assert.equal(batch.items.at(0).id,items[0].id);
  assert.equal(batch.items.at(-1).id,items.at(-1).id);
  assert.equal((await store.beginMaterialUpload(request)).signature,batch.signature);
  await assert.rejects(store.beginMaterialUpload({...request,items:items.slice(0,-1)}),{code:'UPLOAD_BATCH_CHANGED'});
  const limit=Buffer.byteLength(JSON.stringify({...request,items:items.slice(0,2)}));
  const groups=[...materialUploadRequests(target,items.slice(0,5),randomUUID,limit)];
  assert.equal(groups.length,3);
  assert.deepEqual(groups.flatMap(group=>group.items),items.slice(0,5));
  assert.equal(new Set(groups.map(group=>group.id)).size,groups.length);
  assert.ok(groups.every(group=>Buffer.byteLength(JSON.stringify(group))<=limit));
});

test('upload batch persists one bounded receipt per matching item and stays in the original position', async t => {
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'第一位置'});
  const other=(await store.createCourse({name:'第二位置'})).course;
  const workspaceId=store.getWorkspace().id;
  const make=(name,body)=>{
    const bytes=Buffer.from(body);
    return {metadata:{id:randomUUID(),name,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')},
      data:bytes.toString('base64')};
  };
  const first=make('原件.md','独立抽取标记'), denied=make('AGENTS.md','不可归档'), duplicate=make('副本.md','独立抽取标记');
  const later=make('后续.txt','第二条资料'), waiting=make('待续.md','未发送');
  const items=[first,denied,later,duplicate,waiting].map(file=>file.metadata);
  const batchId=randomUUID();
  const target={id:batchId,workspaceId,courseId:course.id,teacherId:teacher.id,attach:true,contact:teacher.id,items};
  await assert.rejects(store.beginMaterialUpload({...target,workspaceId:randomUUID()}),{code:'WORKSPACE_CHANGED'});
  await store.beginMaterialUpload(target);
  await assert.rejects(store.beginMaterialUpload({...target,courseId:other.id,teacherId:other.teacherId}),{code:'UPLOAD_BATCH_CHANGED'});
  const upload=(current,file,extra={})=>current.uploadMaterial({batchId,itemId:file.metadata.id,name:file.metadata.name,data:file.data,...extra});
  const [one,replay]=await Promise.all([upload(store,first),upload(store,first)]);
  assert.deepEqual(replay,one);
  assert.equal(one.extraction,'searchable');
  assert.equal(one.duplicate,false);
  await assert.rejects(upload(store,denied),{code:'RESERVED_MATERIAL'});
  const second=await upload(store,later);
  const repeated=await upload(store,duplicate);
  assert.equal(repeated.id,one.id);
  assert.equal(repeated.duplicate,true);
  await assert.rejects(upload(store,waiting,{courseId:other.id}),{code:'UPLOAD_BATCH_CHANGED'});
  await assert.rejects(upload(store,waiting,{data:Buffer.from('错字节').toString('base64')}),{code:'UPLOAD_CONTENT_CHANGED'});
  assert.deepEqual(store.getMaterialUploadBatch(batchId).items.map(item=>item.status),
    ['stored','failed','stored','duplicate','waiting']);
  assert.equal(store.getCourse(other.id).materials.length,0);
  assert.deepEqual(store.getCourse(course.id).materials.map(file=>file.id),[one.id,second.id]);
  const archived=store.getCourse(course.id).materials[0];
  assert.equal(createHash('sha256').update(await fs.readFile(archived.path)).digest('hex'),first.metadata.sha256);
  assert.match(await fs.readFile(archived.textPath,'utf8'),/独立抽取标记/);
  assert.match(await fs.readFile(path.join(course.workDir,'INDEX.md'),'utf8'),/原件.md/);
  const restarted=await createStore({dataDir:store.dataDir}).init();
  assert.deepEqual(restarted.getMaterialUploadBatch(batchId).items[0].receipt,one);
  assert.equal(await fs.stat(archived.path).then(stat=>stat.isFile()),true);
  await restarted.mutate(draft=>{draft.courses.find(item=>item.id===course.id).archived=true;});
  await assert.rejects(upload(restarted,waiting),{code:'UPLOAD_TARGET_UNAVAILABLE'});
  assert.deepEqual(await upload(restarted,first),one);
  assert.equal(restarted.getMaterialUploadBatch(batchId).items.at(-1).status,'waiting');

  for (const folder of [undefined,'']) {
    const id=randomUUID(), file=make(folder===undefined?'班主任材料.md':'管理根目录.md','原始 '+String(folder));
    await restarted.beginMaterialUpload({id,workspaceId,courseId:null,teacherId:'advisor',attach:folder===undefined,
      contact:'advisor',folder,items:[file.metadata]});
    const result=await restarted.uploadMaterial({batchId:id,itemId:file.metadata.id,name:file.metadata.name,data:file.data});
    assert.equal(restarted.getMaterialUploadBatch(id).items[0].status,'stored');
    if(folder!==undefined)continue;
    const repeat=make('班主任副本.md','原始 undefined');
    const repeatId=randomUUID();
    await restarted.beginMaterialUpload({id:repeatId,workspaceId,courseId:null,teacherId:'advisor',attach:true,
      contact:'advisor',items:[repeat.metadata]});
    const repeatInput={batchId:repeatId,itemId:repeat.metadata.id,name:repeat.metadata.name,data:repeat.data};
    const repeatReceipt=await restarted.uploadMaterial(repeatInput);
    assert.equal(repeatReceipt.id,result.id);
    await routeMaterial(restarted,{materialId:result.id,courseId:other.id});
    const reread=await createStore({dataDir:restarted.dataDir}).init();
    const item=reread.getMaterialUploadBatch(id).items[0];
    assert.deepEqual([item.status,item.receipt],['stored',result]);
    const duplicateItem=reread.listMaterialUploadBatches().find(batch=>batch.id===repeatId).items[0];
    assert.deepEqual([duplicateItem.status,duplicateItem.receipt],['duplicate',repeatReceipt]);
    assert.deepEqual(await reread.uploadMaterial(repeatInput),repeatReceipt);
  }
  assert.equal(restarted.getAdvisorFiles().length,1);
  assert.equal(restarted.getAdvisorDirectory().materials.length,1);
});

test('同课同名老师拥有独立身份、原答与黑板，课程约定和已确认进度可以共用', async t => {
  const {store} = await fixture(t);
  const {course, teacher} = await store.createCourse({name:'统计'});
  const spec = {name:'课程老师', description:'陪我核对作业', operationId:'from-advisor'};
  const [second, retry] = await Promise.all([store.addCourseTeacher(course.id, spec), store.addCourseTeacher(course.id, spec)]);
  assert.equal(retry.id, second.id);
  assert.equal(second.name, teacher.name);
  assert.notEqual(second.id, teacher.id);
  assert.notEqual(second.avatar, teacher.avatar);
  await assert.rejects(store.addCourseTeacher(course.id, {...spec,name:'重试时改了称呼'}), {status:409});
  const elsewhere = await store.createCourse({name:'美术'});
  await assert.rejects(store.renameCourseTeacher(elsewhere.course.id, second.id, {name:'习题老师'}), {status:400});
  const material = {name:'题目.md',data:Buffer.from('独立证据').toString('base64')};
  await assert.rejects(store.uploadMaterial({...material,courseId:elsewhere.course.id,teacherId:second.id}), {code:'COURSE_MISMATCH'});
  const question = await store.uploadMaterial({...material,teacherId:second.id});
  assert.equal(store.getTeacherView(teacher.id).course.materials[0].id,question.id);
  await store.addMessage(second.id,{id:'study-from-source',role:'user',references:[{materialId:question.id,name:question.name}]});
  assert.equal(store.getTeacher(second.id).recentTopic,question.name);
  for (const [tutor, text] of [[teacher,'推导线性方程'],[second,'检查作业反例']]) {
    await store.addMessage(tutor.id, {id:'original',role:'user',text});
    const runId = 'run-' + tutor.id;
    await store.addMessage(tutor.id, {id:'answer',role:'assistant',runId,status:'complete',text:'继续讨论'});
    await store.saveRun({id:runId,teacherId:tutor.id,userMessageId:'original',assistantMessageId:'answer',status:'complete'});
  }
  assert.deepEqual(store.getCourseTeachers(course.id).map(tutor => tutor.recentTopic), ['推导线性方程','检查作业反例']);
  const board = store.getBoard(second.id);
  board.pages[0].title = '作业与反例';
  await store.saveBoard(second.id, board);
  assert.notEqual(store.getBoard(teacher.id).currentPageId, board.currentPageId);
  assert.equal(JSON.parse(await fs.readFile(path.join(course.workDir,'boards',second.id+'.json'))).pages[0].title, '作业与反例');
  await store.addLearningRecord(course.id, {teacherId:second.id,messageId:'original',summary:'会用反例检验逆命题'});
  assert.deepEqual(store.getRecentClassroomExchanges(course.id,second.id), []);
  assert.equal(store.getRecentClassroomExchanges(course.id,teacher.id)[0].student, '推导线性方程');
  const learning = await fs.readFile(path.join(course.workDir,'LEARNING.md'),'utf8');
  assert.match(learning,/会用反例检验逆命题/);
  assert.ok(learning.includes('来源课堂：'+second.avatar+' '+second.name));
  assert.doesNotMatch(learning,/推导线性方程|检查作业反例/);
  const result = await store.updatePreferences({scope:'course',courseId:course.id,markdown:'先读题'});
  assert.deepEqual(result.affectedTeacherIds,[teacher.id,second.id]);
  await store.renameCourseTeacher(course.id, second.id, {name:'作业老师'});
  const restored = createStore({dataDir:store.dataDir});
  await restored.init();
  assert.equal(restored.getCourse(course.id).teacherId,teacher.id);
  assert.deepEqual(restored.getCourseTeachers(course.id).map(member => [member.name,member.avatar]), [['课程老师',teacher.avatar],['作业老师',second.avatar]]);
  assert.equal(restored.getTeacherView(second.id).board.currentPageId, board.currentPageId);
  assert.equal(restored.getLearningRecords(course.id)[0].teacherId, second.id);
});

test('课程联系人、原答、黑板、续段和未完任务经过重启保留', async t => {
  const { store } = await fixture(t);
  const { course, teacher } = await store.createCourse({ name: '概率统计' });
  const duplicate = await store.createCourse({ name: '概率统计' });
  assert.equal(duplicate.teacher.id, teacher.id);
  assert.equal(store.getState().teachers[0].id, 'advisor');
  await store.addMessage(teacher.id, { id: 'answer-1', role: 'user', text: '我算出 k=1/8', submission: { url: '/files/answer.png' } });
  await store.addMessage(teacher.id, { id: 'answer-1', role: 'user', text: '不能重复保存' });
  const board = store.getBoard(teacher.id);
  board.pages[0].ink.push({ id: 'stroke', color: '#f00', width: 3, points: [[10, 20], [30, 40]] });
  await store.saveBoard(teacher.id, board, { expectedVersion: 0, operationId: 'one' });
  await store.setSession(teacher.id, { id: 'session-1', summary: '待解释积分上下限' });
  await store.setSession(teacher.id, { id: 'session-2', summary: '承接 session-1' });
  await store.addLearningRecord(course.id, { id: 'record-1', summary: '学生尝试归一化', attempt: 'k=1/8', unresolved: '上下限', nextStep: '比较区域边界', messageId: 'answer-1', boardVersion: 1 });
  await store.saveRun({ id: 'run-1', teacherId: teacher.id, status: 'running' });
  const restored = createStore({ dataDir: store.dataDir });
  await restored.init();
  assert.equal(restored.getTeacher(teacher.id).upstreamSessionId, 'session-2');
  assert.equal(restored.getSessions(teacher.id).length, 2);
  assert.equal(restored.getMessages(teacher.id).filter(m => m.id === 'answer-1').length, 1);
  assert.equal(restored.getBoard(teacher.id).pages[0].ink[0].color, '#f00');
  assert.equal(restored.getRun('run-1').status, 'interrupted');
  assert.match(await fs.readFile(path.join(course.workDir, 'LEARNING.md'), 'utf8'), /下次继续：比较区域边界/);
});

test('并行消息、run、黑板写入不会丢失，旧版本被拒绝且工具operation去重', async t => {
  const { store } = await fixture(t);
  const { teacher } = await store.createCourse({ name: '微观' });
  const board = store.getBoard(teacher.id);
  await Promise.all([
    ...Array.from({ length: 8 }, (_, i) => store.addMessage(teacher.id, { id: `m-${i}`, role: 'user', text: String(i) })),
    store.saveRun({ id: 'r', teacherId: teacher.id, status: 'running' }),
    store.saveBoard(teacher.id, board, { expectedVersion: 0, operationId: 'board-update' }),
  ]);
  assert.equal(store.getMessages(teacher.id).length, 9);
  assert.equal(store.getRun('r').status, 'running');
  assert.equal(store.getBoard(teacher.id).version, 1);
  await assert.rejects(store.saveBoard(teacher.id, board, { expectedVersion: 0 }), { code: 'BOARD_VERSION_CONFLICT' });
  assert.equal((await store.saveBoard(teacher.id, board, { expectedVersion: 0, operationId: 'board-update' })).version, 1);
  await store.updateRun('r', { status: 'complete' });
  assert.equal(JSON.parse(await fs.readFile(store.stateFile, 'utf8')).runs.r.status, 'complete');
});

test('全科和单科偏好同步至Markdown及版本，保留单科不同约定', async t => {
  const { store } = await fixture(t);
  const first = await store.createCourse({ name: '数学' });
  const second = await store.createCourse({ name: '会计' });
  await store.updatePreferences({ scope: 'course', courseId: first.course.id, markdown: '一次只问一个小问题' });
  const result = await store.updatePreferences({ scope: 'global', markdown: '放慢，先看原答' });
  assert.equal(result.affectedTeacherIds.length, 3);
  assert.match(await fs.readFile(path.join(first.course.workDir, 'AGENTS.md'), 'utf8'), /一次只问一个小问题/);
  assert.match(store.getAgreements(second.course.id), /放慢，先看原答/);
  assert.match(await fs.readFile(path.join(store.dataDir,'AGENTS.md'),'utf8'), /放慢，先看原答/);
  assert.equal(store.getTeacher(first.teacher.id).preferencesVersion, result.version);
  await store.updatePlan({items:[{title:'期末准备'},{title:'依据两科实际卡点'}]});
  assert.ok(store.getPlan().items.some(item=>item.title.includes('依据两科实际卡点')));
});

test('全科约定和单科约定独立保存，保留单科例外且可再调整', async t => {
  const { store } = await fixture(t);
  const math = await store.createCourse({ name: '数学' });
  const accounting = await store.createCourse({ name: '会计' });
  await store.updatePreferences({ scope: 'course', courseId: math.course.id, markdown: '学习节奏：紧凑，突出关键步骤\n作业题直接规范解答\n公式符号逐个解释' });
  await store.updatePreferences({ scope: 'course', courseId: accounting.course.id, markdown: '学习节奏：紧凑，突出关键步骤\n保留借贷分录的本课格式' });
  await store.updatePreferences({ scope: 'global', markdown: '学习节奏：慢一点，一次一小步' });
  const global = store.getState().agreement;
  assert.match(global, /学习节奏：慢一点，一次一小步/);
  for (const item of [math, accounting]) {
    const instructions = await fs.readFile(path.join(item.course.workDir, 'AGENTS.md'), 'utf8');
    assert.match(store.getAgreements(item.course.id), /学习节奏：慢一点，一次一小步/);
    assert.match(instructions, /学习节奏：紧凑，突出关键步骤/);
    assert.doesNotMatch(instructions, /学习节奏：慢一点，一次一小步/);
    assert.equal(store.getCourse(item.course.id).agreement, instructions);
  }
  assert.match(store.getCourse(math.course.id).agreement, /作业题直接规范解答/);
  assert.match(store.getCourse(math.course.id).agreement, /公式符号逐个解释/);
  assert.match(store.getCourse(accounting.course.id).agreement, /保留借贷分录的本课格式/);
  const previous = store.readAgreementFile('course',math.course.id);
  const next = previous.markdown.replace('紧凑，突出关键步骤','先读原答再决定速度');
  await store.saveAgreementFile({...previous,markdown:next,expectedHash:previous.hash});
  assert.equal(await fs.readFile(path.join(math.course.workDir, 'AGENTS.md'), 'utf8'), next);
  assert.match(store.getAgreements(accounting.course.id), /学习节奏：慢一点，一次一小步/);
  assert.equal(store.getState().agreement, global);
  const restarted = createStore({ dataDir: store.dataDir });
  await restarted.init();
  assert.equal(restarted.getCourse(math.course.id).agreement, next);
  assert.match(restarted.getCourse(accounting.course.id).agreement, /保留借贷分录的本课格式/);
});

test('上传、只读导入和目录扫描共用哈希索引，拒绝越权和凭据', async t => {
  const { root, store } = await fixture(t);
  const { course, teacher } = await store.createCourse({ name: '概率统计' });
  const text = '# 联合分布\n第一题：先确定样本空间。\n';
  const uploaded = await uploadMaterial(store, { teacherId: teacher.id, name: '../题目.md', data: Buffer.from(text).toString('base64') });
  assert.equal(uploaded.name, '题目.md');
  assert.ok(!Object.hasOwn(uploaded,'text'));
  assert.match(await fs.readFile(uploaded.textPath,'utf8'), /先确定样本空间/);
  await fs.mkdir(path.join(root, 'source'));
  const original = path.join(root, 'source', '原件.md');
  await fs.writeFile(original, text);
  const destination=path.join(teacher.workDir,'原件.md');
  await fs.copyFile(original,destination);
  const indexed=await registerCourseMaterials(store,teacher,{workPath:'原件.md'});
  assert.equal(indexed.registered,1);
  assert.equal(indexed.path,destination);
  assert.equal(await fs.readFile(original, 'utf8'), text);
  await fs.writeFile(path.join(course.workDir, 'originals', '第二题.txt'), '新的题目，边际分布');
  const scanned = await scanMaterials(store, { courseId: course.id });
  assert.equal(scanned.imported, 1);
  assert.equal(store.getCourse(course.id).materials.length, 3);
  const retrieved = await readMaterialText(store, { courseId: course.id, query: '边际' });
  assert.equal(retrieved.length, 1);
  await assert.rejects(registerCourseMaterials(store,teacher,{workPath:original}),{code:'MATERIAL_LINK'});
  await assert.rejects(uploadMaterial(store, { courseId: course.id, name: 'DeepSeek.txt', data: 'aGVsbG8=' }), { code: 'UNSUPPORTED_MATERIAL' });
  assert.match(await fs.readFile(path.join(course.workDir, 'INDEX.md'), 'utf8'), /资料 3 份/);
  const zipped = Buffer.from('504b0506' + '00'.repeat(18), 'hex');
  const bundle = await uploadMaterial(store, { courseId: course.id, name: '复习资料.zip', data: zipped.toString('base64') });
  assert.equal(bundle.mime, 'application/zip');
  assert.match(bundle.extractionStatus, /压缩包/);
  assert.equal(bundle.textPath,null);
  assert.ok(!Object.hasOwn(bundle,'text'));
  assert.deepEqual(await fs.readFile(bundle.path), zipped);
});

test('班主任上传多科文件，移动保留原件、标识和来源；重试与重启稳定', async t => {
  const { root, store } = await fixture(t);
  const probability = await store.createCourse({ name: '概率统计' });
  const economics = await store.createCourse({ name: '微观经济学' });
  const first = await store.uploadMaterial({ teacherId: 'advisor', name: '概率题.md', data: Buffer.from('联合分布：先确定支持域').toString('base64') });
  await fs.mkdir(path.join(root, 'source'));
  const original = path.join(root, 'source', '微观讲义.txt');
  await fs.writeFile(original, '生产技术与边际产量');
  const second=await store.uploadMaterial({teacherId:'advisor',name:path.basename(original),data:(await fs.readFile(original)).toString('base64')});
  assert.equal(first.courseId, null);
  assert.equal(store.getAdvisorFiles().length, 2);
  const routedFirst = await routeMaterial(store, { materialId: first.id, courseId: probability.course.id });
  const routedSecond = await store.routeMaterial({ materialId: second.id, courseId: economics.course.id });
  assert.equal(routedFirst.id, first.id);
  assert.equal(routedFirst.teacherId, probability.teacher.id);
  assert.equal(routedSecond.id, second.id);
  assert.notEqual(routedFirst.path, first.path);
  await assert.rejects(fs.stat(first.path),{code:'ENOENT'});
  assert.equal(await fs.readFile(routedFirst.path, 'utf8'), '联合分布：先确定支持域');
  assert.equal((await store.routeMaterial({ materialId: first.id, courseId: probability.course.id })).duplicate, true);
  assert.equal(store.getCourse(probability.course.id).materials.length, 1);
  assert.deepEqual(store.getAdvisorFiles(),[]);
  assert.equal(path.dirname(probability.course.workDir),store.dataDir);
  assert.equal(path.basename(probability.course.workDir),'概率统计');
  const restarted = createStore({ dataDir: store.dataDir });
  await restarted.init();
  assert.equal(restarted.getAdvisorFiles().length, 0);
  assert.equal(restarted.getCourse(economics.course.id).materials[0].id, second.id);
  await assert.rejects(store.routeMaterial({ materialId: 'missing', courseId: probability.course.id }), { code: 'MATERIAL_NOT_FOUND' });
});

test('真实教学工具重试不重复成功板书，后续讲解保留教具参数并记录原答', async t => {
  const { store } = await fixture(t);
  const { course, teacher } = await store.createCourse({ name: '微观经济学' });
  await store.addMessage(teacher.id, {id:'answer-original',role:'user',text:'弹性大的一方承担更少。'});
  const tools = teachingTools({ store, teacher, course, run: { id: 'run-tools', requestId: 'same-original-request', userMessageId: 'answer-original' } });
  const call = (name, args) => tools.find(tool => tool.name === name).execute(args);
  const args = { html: '<h2>先看当前条件</h2>', blockId: 'first-step' };
  await assert.rejects(call('board_write',{...args,pageId:'wrong-page'}),/找不到指定的板书页/);
  assert.equal(store.getBoard(teacher.id).pages[0].blocks.length,0);
  const first = await call('board_write', args);
  const repeated = await call('board_write', args);
  assert.equal(repeated.version, first.version);
  assert.equal((await call('board_read',{pageId:first.pageId,blockId:'first-step'})).block.html,args.html);
  assert.equal(store.getBoard(teacher.id).pages[0].blocks.length, 1);
  await call('board_widget', {kind:'html',title:'比较税负',blockId:'sim',html:'<label>需求斜率<input id="demand" type="number" value="1"></label>'});
  let board = store.getBoard(teacher.id);
  board.pages[0].blocks.find(b => b.id === 'sim').widget.state = { inputs: { demand: { value: '0.5', checked: false }, supply: { value: '2', checked: false } }, app: { demand: 0.5, supply: 2 } };
  await store.saveBoard(teacher.id, board, { expectedVersion: board.version });
  await call('board_write', { html: '<p>消费者承担80%</p>', blockId: 'explanation' });
  await call('board_widget', { kind: 'steps', title: '公式分步', blockId: 'steps', steps: ['写比例', '代入数值', '核对结果'] });
  board = store.getBoard(teacher.id);
  assert.equal(board.pages[0].blocks.find(b => b.id === 'sim').widget.state.app.demand, 0.5);
  assert.equal(board.pages[0].blocks.find(b => b.id === 'steps').widget.kind, 'steps');
  const moved=await call('board_write',{blockId:'explanation',beforeBlockId:'first-step'});
  assert.equal(moved.blockOrder[0],'explanation');
  const after=store.getBoard(teacher.id).pages[0];
  for(const original of board.pages[0].blocks)assert.deepEqual(after.blocks.find(b=>b.id===original.id),original);
  await assert.rejects(call('board_write',{blockId:'sim',beforeBlockId:'gone'}),/同页/);
  await call('board_write',{blockId:'first-step',html:'<h2>先看原题条件</h2>'});
  assert.equal((await call('board_read',{blockId:'first-step'})).block.html,'<h2>先看原题条件</h2>');
  await assert.rejects(call('board_write',{blockId:'first-step',html:''}),/提供板书内容/);
  await call('record_learning', { summary: '已比较弹性', attempt: '弹性大的一方承担更少', hints: ['固定另一个参数'], unresolved: '曲线斜率与弹性区别', nextStep: '继续局部小税额条件' });
  assert.match(await fs.readFile(path.join(course.workDir, 'LEARNING.md'), 'utf8'), /学生原答：弹性大的一方承担更少/);
  assert.equal(tools.some(tool=>tool.name==='update_preferences' || /^write_.*_agreement$/.test(tool.name)),false);
  await assert.rejects(call('read_agreement', {scope:'global'}), /只能读取本课/);
});

test('私教可从本间课堂的学生原话回读整份提交、圈画位置和当时的教具', async t => {
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'微观经济学'});
  const peer=await store.addCourseTeacher(course.id,{name:'作业老师'});
  const oldPage={id:'costs',title:'成本曲线',width:1000,height:1800,
    blocks:[{id:'figure',type:'widget',widget:{title:'成本曲线',state:{quantity:7,
      observation:{status:'captured',controls:{quantity:'7'},readouts:{总量:'28'}}}}}],
    notes:[{id:'n',x:300,y:660,text:'这里为什么相切？'}],
    ink:[{kind:'arrow',points:[[530,680],[310,654]]},{id:'circle',points:Array.from({length:5000},(_,i)=>[280+(i%41),620+(i%71)])},
      ...Array.from({length:48},(_,i)=>({id:'mark-'+i,points:[[5+i,10]]}))]};
  const original={board:{version:3,pages:[{id:'intro',blocks:[]},oldPage],currentPageId:'intro'},pageId:'costs',viewport:{scrollY:400},imageUrl:'/files/submissions/history.png'};
  const run={id:'turn',teacherId:teacher.id,userMessageId:'question',submission:{...original,board:{...original.board,version:7}}};
  const tool=teachingTools({store,teacher,course,run}).find(t=>t.name==='board_read');
  const read=args=>tool.execute(args);
  await store.addMessage(teacher.id,{id:'past',role:'user',text:'为什么会在这里相切？',submission:original});
  for(let i=0;i<10;i++)await store.addMessage(teacher.id,{id:'legacy-'+i,role:'user',submission:{imageUrl:'/files/submissions/old.png'}});
  await store.addMessage(peer.id,{id:'other-teacher',role:'user',submission:original});
  await store.addMessage(teacher.id,{id:'teacher-reply',role:'assistant',submission:original});
  await store.addMessage(teacher.id,{id:'delegation',role:'user',source:{kind:'delegation'},submission:original});
  await store.addMessage(teacher.id,{id:'question',role:'user',submission:run.submission});
  const draft=store.getBoard(teacher.id);
  draft.pages[0].ink=[{id:'today',points:[[4,7],[9,2]]}];
  const movedFigure=structuredClone(oldPage.blocks[0]);
  movedFigure.widget.state.observation={controls:{quantity:'8'},readouts:{总量:'32'}};
  draft.pages[0].blocks.push(movedFigure);
  const live=await store.saveBoard(teacher.id,draft,{expectedVersion:draft.version});
  assert.deepEqual(await read({}),live);
  assert.deepEqual(await read({pageId:live.currentPageId}),{pageId:live.currentPageId,page:live.pages[0]});
  assert.equal((await read({source:'submission'})).version,7);
  const index=await read({source:'history'});
  assert.equal(index.items[0].messageId,'question');
  assert.equal(index.items.length,10);
  assert.deepEqual((await read({source:'history',beforeMessageId:index.nextBeforeMessageId})).items.map(m=>m.messageId),['legacy-0','past']);
  const saved=await read({messageId:'past'});
  assert.deepEqual(saved.pages.map(p=>p.id),['intro','costs']);
  assert.deepEqual([saved.version,saved.currentPageId,saved.imageUrl],[3,'costs',original.imageUrl]);
  assert.deepEqual((await read({messageId:'past',blockId:'figure'})).block,oldPage.blocks[0]);
  const frozenState=await read({view:'state',blockId:'figure'});
  const pastState=await read({view:'state',blockId:'figure',messageId:'past'});
  const savedState=await read({view:'state',blockId:'figure',source:'live'});
  assert.deepEqual([frozenState.source,frozenState.messageId,frozenState.pageId,frozenState.version],['submission','question','costs',7]);
  assert.deepEqual([pastState.messageId,pastState.version,pastState.submittedAt],['past',3,store.getMessage(teacher.id,'past').createdAt]);
  assert.deepEqual([savedState.source,savedState.pageId,savedState.version,savedState.savedBoardUpdatedAt],['live',live.currentPageId,live.version,live.updatedAt]);
  assert.ok(Number.isFinite(Date.parse(frozenState.submittedAt)) && Number.isFinite(Date.parse(savedState.readAt)));
  assert.equal(frozenState.readAt,undefined);
  assert.equal(savedState.messageId,undefined);
  assert.equal(frozenState.widget.observation.readouts.总量,'28');
  assert.equal(savedState.widget.observation.readouts.总量,'32');
  assert.equal(savedState.widget.observation.status,'last-known');
  assert.equal((await read({view:'state',blockId:'figure',messageId:'legacy-0'})).availability,'image-only');
  for(const malformed of [{view:'state'},{view:'state',blockId:'figure',offset:0}])await assert.rejects(read(malformed),/读教具状态/);
  const {page}=await read({messageId:'past',pageId:'costs'});
  assert.deepEqual(page.notes,oldPage.notes);
  assert.deepEqual(page.ink[0].to,[310,654]);
  assert.deepEqual(page.ink[1].bounds,{left:280,top:620,right:320,bottom:690});
  assert.deepEqual(page.inkBounds,{left:5,top:10,right:530,bottom:690});
  assert.equal(page.inkCount,50);
  assert.ok(!JSON.stringify(page).includes('"points"'));
  const next=await read({messageId:'past',pageId:'costs',inkOffset:page.nextInkOffset});
  assert.deepEqual(next.page.ink.map(s=>s.id),['mark-46','mark-47']);
  assert.equal((await read({messageId:'legacy-0'})).availability,'image-only');
  for(const id of ['other-teacher','delegation','teacher-reply','missing'])await assert.rejects(read({messageId:id}),/本间课堂/);
  assert.deepEqual(store.getMessage(teacher.id,'past').submission,original);
  assert.deepEqual(store.getBoard(teacher.id),live);
  const later=structuredClone(live);
  later.pages[0].blocks[0].widget.state.observation={controls:{quantity:'9'},readouts:{总量:'36'}};
  await store.saveBoard(teacher.id,later,{expectedVersion:live.version});
  assert.equal(savedState.widget.observation.readouts.总量,'32');
  assert.equal((await read({view:'state',blockId:'figure',source:'live'})).widget.observation.readouts.总量,'36');
  assert.equal((await read({view:'state',blockId:'figure'})).widget.observation.readouts.总量,'28');
});

test('长板书按原提交翻页与读块，旧笔迹有可复用位置，教具长源码不会挤走实测值', async t=>{
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'长课'});
  const page={id:'page-24',title:'最后一题',height:4000,notes:[{text:'纸面底部',x:10,y:3200}],ink:[{points:[[3,2400],[9,2500]]}],blocks:[]};
  page.blocks.push({id:'huge-card',type:'widget',widget:{html:'x'.repeat(41000),state:{observation:{status:'captured',readouts:{实测值:'37.8'}}}}});
  page.blocks.push(...['before','passage','after'].map(id=>({id,type:'markdown',markdown:'原文段落 '+id})));
  page.notes[0].anchor={status:'matched',basis:'point',observedAt:'submission',targets:[{blockId:'passage',kind:'text',ordinal:2,excerpt:'原回答中的第二段'}]};
  const old={version:7,currentPageId:page.id,pages:[...Array.from({length:24},(_,i)=>({id:'page-'+i,title:'纸面 '+i,blocks:[],ink:[],notes:[]})),page]};
  const run={id:'test',teacherId:teacher.id,userMessageId:'question',submission:{board:old,pageId:page.id}};
  const read=teachingTools({store,teacher,course,run}).find(t=>t.name==='board_read').execute;
  const snapshot=args=>read({source:'submission',...args});
  const summary=await snapshot({});
  assert.ok(JSON.stringify(summary).length<10000);
  assert.ok(!JSON.stringify(summary).includes('x'.repeat(2000)));
  assert.deepEqual(summary.evidence.content.map(b=>[b.id,b.position]),[['before',2],['passage',3],['after',4]]);
  assert.equal(summary.evidence.notes[0].anchor.targets[0].ordinal,2);
  const directory=await snapshot({view:'pages'});
  const tail=await snapshot({view:'pages',offset:directory.nextOffset});
  assert.deepEqual([...directory.entries,...tail.entries].map(p=>p.id),old.pages.map(p=>p.id));
  assert.equal(tail.nextOffset,undefined);
  assert.deepEqual((await snapshot({pageId:page.id,view:'marks'})).entries.map(e=>e.id),['note:0','ink:0']);
  const [listed]= (await snapshot({view:'blocks',pageId:page.id})).entries;
  assert.equal(listed.observation.readouts.实测值,'37.8');
  let raw='',offset=0;
  do{
    const part=await snapshot({blockId:'huge-card',pageId:page.id,offset});
    raw+=part.content;offset=part.nextOffset;
  }while(offset!==undefined);
  assert.deepEqual(JSON.parse(raw),page.blocks[0]);
});

test('班主任与课程对话初始化分别持久，完成后重启与重复调用不重新开始', async t => {
  const { store } = await fixture(t);
  const { course, teacher } = await store.createCourse({ name: '微分方程' });
  assert.equal(store.getTeacher('advisor').onboarding,undefined);
  assert.equal(store.getTeacher(teacher.id).onboarding,undefined);
  const advisorInstructions = await fs.readFile(path.join(store.dataDir, 'headteacher', 'AGENTS.md'), 'utf8');
  const tutorInstructions = await fs.readFile(path.join(course.workDir, 'AGENTS.md'), 'utf8');
  assert.match(advisorInstructions, /回答、查阅、给建议可以直接做/);
  assert.match(advisorInstructions, /建课、正式修改安排、保存长期约定需要学生明确要求或同意/);
  assert.match(advisorInstructions, /缺少会改变建议或办理结果的信息时再简短追问/);
  assert.equal(tutorInstructions, agreementSkeleton('course',course.name));
  assert.equal(teacher.workDir, course.workDir);
  assert.equal(teacher.instructionDir, path.join(course.workDir, 'teachers', teacher.id));
  assert.equal(teacher.docsPending, false);
  const tutorOnboarding = await fs.readFile(path.join(course.workDir, 'skills', 'onboarding', 'SKILL.md'), 'utf8');
  assert.match(tutorOnboarding, /已有工作续接/);
  assert.doesNotMatch(tutorOnboarding, /complete_onboarding|in_progress|pending 时/);
  assert.equal(store.getSnapshot().teachers.find(item=>item.id===teacher.id).onboarding,undefined);
  const skill = await fs.readFile(path.join(course.workDir, 'skills', 'teaching', 'SKILL.md'), 'utf8');
  assert.ok(skill.startsWith('---\nname: mentory-tutor-teaching\n'));
  assert.match(skill, /只有实际运行才能写已测试/);
  for (const name of ['onboarding', 'teaching']) {
    const template = new URL('../server/templates/tutor/' + name + '.md', import.meta.url);
    assert.deepEqual(await fs.readFile(path.join(teacher.instructionDir, 'skills', name, 'SKILL.md')), await fs.readFile(template));
  }
  await store.addMessage('advisor', { id: 'onboarding-advisor-answer', role: 'user', text: '期末前补基础，每次一步。' });
  const completed={status:'complete',completedAt:'2026-11-18T01:02:03.000Z',answers:{goal:'期末前补基础'}};
  const old=store.getSnapshot();
  old.teachers.find(item=>item.id==='advisor').onboarding=completed;
  await fs.writeFile(store.stateFile,JSON.stringify(old));
  const restarted = createStore({dataDir:store.dataDir});
  await restarted.init();
  assert.deepEqual(restarted.getTeacher('advisor').onboarding,completed);
  assert.equal(restarted.getTeacher(teacher.id).onboarding,undefined);
  await restarted.addMessage('advisor',{role:'user',text:'从作业第三题继续。'});
  assert.deepEqual(restarted.getTeacher('advisor').onboarding,completed);
  assert.equal(await fs.readFile(path.join(course.workDir, 'AGENTS.md'), 'utf8'), tutorInstructions);
});

test('课程约定保留手写和未迁移文件，班主任角色保留区外人工约定', async t => {
  const { store } = await fixture(t);
  const { course, teacher } = await store.createCourse({ name: '概率统计' });
  const courseFile = path.join(course.workDir, 'AGENTS.md');
  const headteacherFile = path.join(store.dataDir, 'headteacher', 'AGENTS.md');
  const manualCourse = '\n用户手工约定：作业集直接规范解答，不改成逐步盘问。\n';
  const manualAdvisor = '\n用户手工约定：不增加每日打卡。\n';
  await fs.appendFile(courseFile, manualCourse);
  await fs.appendFile(headteacherFile, manualAdvisor);
  await store.updatePreferences({ scope: 'global', markdown: '先保留原答再说明原因' });
  assert.ok((await fs.readFile(courseFile, 'utf8')).includes(manualCourse));
  assert.ok((await fs.readFile(headteacherFile, 'utf8')).includes(manualAdvisor));
  assert.match(store.getAgreements(course.id), /先保留原答再说明原因/);
  assert.doesNotMatch(await fs.readFile(courseFile,'utf8'), /先保留原答再说明原因/);
  const legacy = '# 旧版私教约定\n\n请保留我手写的教材范围与教学顺序。\n';
  await fs.writeFile(courseFile, legacy);
  await store.ensureTeacherWorkspace(teacher.id);
  const migrated = await fs.readFile(courseFile, 'utf8');
  assert.equal(migrated, legacy);
  assert.equal(store.getCourse(course.id).agreement,legacy);
  const restarted = createStore({ dataDir: store.dataDir });
  await restarted.init();
  const persisted = await fs.readFile(courseFile, 'utf8');
  assert.equal(persisted, legacy);
  assert.equal(restarted.getCourse(course.id).agreement,legacy);
});

test('两类真实课程PDF只读导入、页码提取、重启检索与来源保留', { skip: (process.env.MENTORY_REAL_MATERIALS ?? process.env.MINDALONG_REAL_MATERIALS) !== '1' }, async t => {
  const { store } = await fixture(t);
  const cases = [
    { name: '概率统计', filename: path.join(os.homedir(), 'Documents', '2026_概率统计', '作业_3.pdf'), pages: 7, query: '联合分布' },
    { name: '微观经济学', filename: path.join(os.homedir(), 'Documents', '2026_微观经济学', 'L09_Technology_and_Profit_Maximization.pdf'), pages: 46, query: 'The Production Function' },
  ];
  for (const item of cases) {
    const before = await fs.readFile(item.filename);
    const { course } = await store.createCourse({ name: item.name });
    const teacher=store.getTeacher(course.teacherId);
    const destination=path.join(teacher.workDir,path.basename(item.filename));
    await fs.copyFile(item.filename,destination);
    const material=await registerCourseMaterials(store,teacher,{workPath:path.basename(destination)});
    assert.equal(material.pages, item.pages);
    const extracted=await fs.readFile(material.textPath,'utf8');
    assert.ok(extracted.includes('## PDF 第 1 页'));
    assert.ok(extracted.includes(item.query));
    const tool=teachingTools({store,teacher:store.getTeacher(course.teacherId),course,run:{}}).find(t=>t.name==='read_course_material');
    const {hits:[hit],total}=await tool.execute({query:item.query});
    assert.equal(total,1);
    assert.ok(hit.page>=1 && hit.page<=item.pages);
    const exact=await tool.execute({fileId:material.id,page:hit.page});
    assert.ok(exact.text.replace(/\s/g,'').includes(item.query.replace(/\s/g,'')));
    assert.deepEqual((await tool.execute({query:'xyz-unfindable-7842'})).hits,[]);
    assert.deepEqual(await fs.readFile(item.filename), before);
    assert.equal(material.sourcePath, destination);
    assert.ok((await readMaterialText(store, { courseId: course.id, query: item.query })).length === 1);
  }
  const restarted = createStore({ dataDir: store.dataDir });
  await restarted.init();
  assert.equal(restarted.getState().courses.length, 2);
  for (const course of restarted.getState().courses) assert.equal(course.materials.length, 1);
});

test('独立 Markdown 约定的草稿冲突保护与重启保留各科原文', async t => {
  const { store } = await fixture(t);
  const { course } = await store.createCourse({ name:'微观经济学' });
  const blank = store.getState().agreement;
  assert.equal(blank, agreementSkeleton('global'));
  await store.updatePreferences({scope:'course',courseId:course.id,markdown:'展开解释原因\n先核对教材符号'});
  const previous = store.getCourse(course.id).agreement;
  assert.match(previous, /展开解释原因/);
  assert.match(previous, /先核对教材符号/);
  const local = '## 板书\n\n保留推导中的 $p_x$ 和我的原答。';
  const localReceipt = await store.updatePreferences({scope:'course',courseId:course.id,markdown:local,expectedMarkdown:previous});
  const global = '期末前系统梳理基础。\n\n- 每周留一个晚上自由阅读。';
  const globalReceipt = await store.updatePreferences({markdown:global,expectedMarkdown:blank});
  assert.equal(store.getCourse(course.id).agreement,localReceipt.markdown);
  await assert.rejects(store.updatePreferences({scope:'course',courseId:course.id,markdown:'旧标签页修改',expectedMarkdown:previous}), {status:409});
  const restarted = createStore({dataDir:store.dataDir}); await restarted.init();
  assert.equal(restarted.getState().agreement,globalReceipt.markdown);
  assert.equal(restarted.getCourse(course.id).agreement,localReceipt.markdown);
  assert.ok((await fs.readFile(path.join(store.dataDir,'AGENTS.md'),'utf8')).includes(global));
  assert.ok((await fs.readFile(path.join(course.workDir,'AGENTS.md'),'utf8')).includes(local));
  await assert.rejects(restarted.updatePreferences({scope:'course',courseId:course.id,markdown:'',expectedMarkdown:localReceipt.markdown}), {status:400});
  assert.equal(restarted.getCourse(course.id).agreement,localReceipt.markdown);
  assert.equal(restarted.getState().agreement,globalReceipt.markdown);
});

test('首条交接使用建课前后已知信息，子任务继承科目，开聊后保留历史', async t => {
  const { store } = await fixture(t);
  await store.updatePlan({items:[{title:'周末复习，周三只有半小时'}]});
  const { course, teacher } = await store.createCourse({name:'微观经济学',description:'消费者选择',handoff:'先看预算线，再看原作业。'});
  const other = await store.createCourse({name:'会计'});
  const first = () => store.getMessages(teacher.id)[0];
  assert.equal(first().source.fromTeacherId, 'advisor');
  for (const fact of ['消费者选择','先看预算线','周三只有半小时']) assert.ok(first().text.includes(fact));
  await store.updatePlan({items:[
    {id:'m',courseId:course.id,title:'复习微观'}, {id:'x',parentId:'m',title:'做 2.1',dueDate:'2026-12-01'},
    {id:'a',courseId:other.course.id,title:'会计作业'}, {id:'y',parentId:'a',title:'编制分录'},
  ]});
  const briefing = first();
  assert.match(briefing.text, /复习微观\n  - 做 2\.1（截止 2026-12-01）/);
  assert.doesNotMatch(briefing.text, /编制分录/);
  await store.addMessage(teacher.id,{role:'user',text:'开始吧。'});
  await store.updatePlan({items:[...store.getPlan().items,{title:'周六上午有两小时'}]});
  assert.equal(first().text, briefing.text);
  assert.match(store.getHandoff(course.id), /周六上午有两小时/);
  assert.equal(store.getTeacher(teacher.id).onboarding,undefined);
});

test('私教只保存已约定的下次起点，草稿保护和跨课权限仍生效',async t=>{
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'数学'});
  const other=await store.createCourse({name:'会计'});
  const tools=teachingTools({store,teacher,course,run:{}});
  const progress=tools.find(tool=>tool.name==='course_progress');
  assert.ok(!Object.hasOwn(progress.parameters.properties,'track'));
  await progress.execute({markdown:'仍在第二章极限，下一步回到夹逼定理。'});
  await progress.execute({markdown:'第 4 题完成，接着回到夹逼定理。',courseId:other.course.id});
  await store.updateCourseProgress({courseId:course.id,markdown:'第 4 题，保留学生手动修改。',
    expectedMarkdown:'第 4 题完成，接着回到夹逼定理。'});
  await assert.rejects(progress.execute({markdown:'旧记录'}),{status:409});
  const saved=await progress.execute({});
  assert.match(saved.markdown,/第 4 题/);
  assert.equal(store.getCourse(other.course.id).progress,undefined);
  const reopened=createStore({dataDir:store.dataDir});await reopened.init();
  assert.deepEqual(reopened.getCourse(course.id).progress,saved);
  assert.match(await fs.readFile(path.join(course.workDir,'LEARNING.md'),'utf8'),/下次从这里继续[\s\S]+第 4 题/);
  assert.match(reopened.getCourseProgressSummaries()[0].continuation,/第 4 题/);
});

test('真实建课和计划分别保存，重启可从原消息打开课程并保留后续计划',async t=>{
  const {store}=await fixture(t);
  const source=await store.addMessage('advisor',{id:'start',role:'user',text:'我想通过校园观察和访谈练习观察，周六早上有空。'});
  const first=await store.createCourse({name:'校园观察',handoff:'先观察身边的一棵树'});
  const second=await store.createCourse({name:'访谈'});
  await store.updatePlan({items:[{id:'note',title:'练习观察'},{id:'time',title:'可用时间：周六早上'},
    {id:'first',title:'记录树的特征',courseId:first.course.id,dueDate:'2026-11-24'}]});
  await store.updatePlan({items:store.getPlan().items.map(row=>row.id==='time'?{...row,title:'可用时间：周日'}:row)});
  const reopened=createStore({dataDir:store.dataDir});
  await reopened.init();
  assert.equal(reopened.getTeacher('advisor').onboarding,undefined);
  assert.equal(reopened.getMessage('advisor',source.id).text,source.text);
  assert.deepEqual(reopened.getCourseDirectory().map(item=>item.id),[first.course.id,second.course.id]);
  assert.match(reopened.getHandoff(first.course.id),/记录树的特征/);
  assert.doesNotMatch(reopened.getHandoff(second.course.id),/记录树的特征/);
  assert.ok(reopened.getPlan().items.some(item=>item.title==='可用时间：周日'));
});

test('记录事实不会改下次起点',async t=>{
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'音乐与声学'});
  const progress={courseId:course.id,markdown:'第二章 振动',expectedMarkdown:''};
  await store.updateCourseProgress(progress);
  const tools=teachingTools({store,teacher,course,run:{requestId:'answer',userMessageId:'attempt'}});
  const record=tools.find(tool=>tool.name==='record_learning');
  const input={attempt:'将振幅误读为周期',summary:'从图中读出了振幅',nextStep:'重新读周期'};
  await store.addMessage(teacher.id,{id:'attempt',role:'user',text:'我的作答',references:[{materialId:'src',name:'读图.pdf',url:'/files/读图.pdf',page:2}]});
  await record.execute(input); await record.execute(input);
  assert.equal(store.getLearningRecords(course.id)[0].sources[0].page,2);
  assert.equal(store.getLearningRecords(course.id).length,1);
  assert.equal(store.getCourse(course.id).progress.markdown,progress.markdown);
  assert.match(store.getHandoff(course.id),/重新读周期/);
  assert.equal(Object.hasOwn(store.getSnapshot().courses[0],'progress'),false);
  await assert.rejects(fs.stat(path.join(course.workDir,'PROGRESS.md')),{code:'ENOENT'});

});

test('统一资料目录移动文件并保留索引文字、重复文件及稳定出处', async t => {
  const {root,store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'河岸口述史'});
  const second=await store.createCourse({name:'工业设计'});
  const dir=path.join(root,'source');
  for (const folder of ['河西/第一天','第二次回访']) {
    await fs.mkdir(path.join(dir,folder),{recursive:true});
    await fs.writeFile(path.join(dir,folder,'访谈摘记.md'),'第一位受访者回忆了旧渡口。');
  }
  await fs.writeFile(path.join(dir,'Assignment-notes.md'),'这是我们的采录说明。');
  const {archiveCollection,collectionManifest}=await import('../server/source-collections.mjs');
  const archive=await archiveCollection(store,{courseId:course.id,directory:dir});
  const manifest=await collectionManifest(store,course.id,archive.id);
  assert.ok(manifest.files.every(f=>!Object.hasOwn(f,'group')));
  const indexFor=target=>teachingTools({store:target,course,teacher,run:{id:'catalog'}}).find(t=>t.name==='course_material_index');
  const call=args=>indexFor(store).execute(args);
  const browse=(query)=>call({directory:{action:'browse',query}});
  const excerpts=(await browse('访谈摘记')).files;
  assert.equal(excerpts.length,2);
  assert.equal(new Set(excerpts.map(row=>row.id)).size,2);
  const archivedExcerpts=store.getCourse(course.id).materials.filter(file=>excerpts.some(row=>row.id===file.id));
  assert.equal(new Set(archivedExcerpts.map(row=>row.url)).size,2);
  const field=excerpts.find(row=>row.path.includes('/河西/')), returned=excerpts.find(row=>row.path.includes('/第二次回访/'));
  const guide=(await browse('Assignment-notes')).files[0];
  assert.ok(field.path.startsWith('source/'));
  assert.deepEqual(field.paths,['source/河西/第一天/访谈摘记.md']);
  assert.deepEqual(returned.paths,['source/第二次回访/访谈摘记.md']);
  assert.deepEqual((await browse('第二次回访/访谈摘记')).files.map(f=>f.id),[returned.id]);
  const note='先从两次访谈中找出对同一地名的不同说法。';
  const indexPath=path.join(course.workDir,'INDEX.md');
  await fs.writeFile(indexPath,note+'\n');
  await call({directory:{action:'mkdir',path:'待核对的地名'}});
  await call({directory:{action:'moveFile',id:field.id,to:'待核对的地名'}});
  await assert.rejects(call({directory:{action:'moveFile',id:'缺失',to:'待核对的地名'}}),{status:409});
  await call({directory:{action:'mkdir',path:'讨论课'}});
  await call({directory:{action:'moveFile',id:guide.id,to:'讨论课'}});
  assert.equal((await call({directory:{action:'browse',path:'讨论课'}})).files[0].id,guide.id);
  const restored=createStore({dataDir:store.dataDir});await restored.init();
  const {materialIndex}=await import('../server/material-index.mjs');
  const after=restored.getCourse(course.id);
  assert.ok(!Object.hasOwn(after,'indexNote'));
  assert.equal(materialIndex(after).sections[field.id],'待核对的地名');
  assert.deepEqual(materialIndex(restored.getCourse(second.course.id)).shelves,[]);
  assert.equal(after.materials.find(f=>f.id===field.id).locations.length,1);
  assert.deepEqual(materialIndex(after).shelves.find(shelf=>shelf.name==='source/第二次回访')?.files,[returned.id]);
  assert.equal(after.materials.find(f=>f.id===field.id).sha256,after.materials.find(f=>f.id===returned.id).sha256);
  assert.match(await fs.readFile(indexPath,'utf8'),new RegExp('^'+note));
  const text=await fs.readFile(indexPath,'utf8');
  assert.ok(text.includes('## 讨论课') && text.includes('## 待核对的地名') && text.includes('第二次回访/访谈摘记.md'));
});

test('私教修复三份课程文档，保留手写约定；投影失败不提交状态，恢复后可重试', async t => {
  const {store} = await fixture(t);
  const {course,teacher} = await store.createCourse({name:'修复验证'});
  const file = name => path.join(course.workDir,name);
  await fs.appendFile(file('AGENTS.md'),'人工约定：引用原题的字母。\n');
  await fs.unlink(file('INDEX.md'));
  await fs.writeFile(file('LEARNING.md'),'过时内容');
  assert.deepEqual((await store.ensureTeacherWorkspace(teacher.id)).repaired.sort(),['INDEX.md','LEARNING.md']);
  assert.deepEqual((await store.ensureTeacherWorkspace(teacher.id)).repaired,[]);
  const saved = await fs.readFile(store.stateFile,'utf8');
  const previous = await fs.readFile(file('AGENTS.md'),'utf8');
  await fs.unlink(file('INDEX.md'));
  await fs.mkdir(file('INDEX.md'));
  const edit = () => store.updatePreferences({scope:'course',courseId:course.id,markdown:previous+'\n以后保留题目的单位'});
  await assert.rejects(edit(),{code:'EISDIR'});
  assert.equal(await fs.readFile(store.stateFile,'utf8'),saved);
  assert.equal(await fs.readFile(file('AGENTS.md'),'utf8'),previous);
  assert.equal(store.getCourse(course.id).agreement,previous);
  const restarted = createStore({dataDir:store.dataDir});
  await assert.rejects(restarted.init(),{code:'EISDIR'});
  await fs.rmdir(file('INDEX.md'));
  await restarted.init();
  await edit();
  const current = await fs.readFile(file('AGENTS.md'),'utf8');
  assert.match(current,/引用原题的字母/);
  assert.equal(current.match(/以后保留题目的单位/g).length,1);
  // A partially removed marker cannot turn surrounding handwritten text into a managed section.
  const unmarked = current.replace(agreementMarker,'');
  await fs.writeFile(file('AGENTS.md'),unmarked);
  await store.ensureTeacherWorkspace(teacher.id);
  await store.ensureTeacherWorkspace(teacher.id);
  assert.equal(await fs.readFile(file('AGENTS.md'),'utf8'),unmarked);
});

test('漏记时从已完成的课堂原话续接；补录绑定原题画面，保留现在的教学位置',async t=>{
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'波形'});
  const other=await store.createCourse({name:'别的课'});
  const addPair=async (id,role,status,source) => {
    await store.addMessage(teacher.id,{id,role,text:'比较了两段波形 '+id,source,submission:{id:'board-'+id,board:{version:4},imageUrl:'/files/'+id+'.png'}});
    await store.addMessage(teacher.id,{id:'reply-'+id,role:'assistant',text:'请对照横轴。',status,runId:'run-'+id});
    await store.saveRun({id:'run-'+id,teacherId:teacher.id,status,userMessageId:id,assistantMessageId:'reply-'+id});
  };
  await addPair('example','user','complete',{kind:'showcase-student'});
  assert.equal(store.hasShowcase(teacher.id),true);
  const restored=createStore({dataDir:store.dataDir});await restored.init();
  assert.equal(restored.getTeacher(teacher.id).onboarding,undefined);
  await addPair('previous','user','complete');
  await addPair('consultation','system','complete',{kind:'delegation'});
  await addPair('unfinished','user','interrupted');
  await store.addMessage(other.teacher.id,{id:'another-student',role:'user',text:'别课的题'});
  await store.addMessage(teacher.id,{id:'current',role:'user',text:'这次接着学'});
  const recent=store.getRecentClassroomExchanges(course.id);
  assert.deepEqual(recent.map(item=>item.messageId),['example','previous']);
  assert.equal(recent[0].showcase,true);
  assert.deepEqual(store.getLearningRecords(course.id),[]);
  const markdown=await fs.readFile(path.join(course.workDir,'LEARNING.md'),'utf8');
  assert.doesNotMatch(markdown,/最近课堂原话|示范学生.*example|比较了两段波形 previous/);
  assert.doesNotMatch(markdown,/consultation|unfinished|已经掌握了/);
  await store.updateCourseProgress({courseId:course.id,markdown:'已经在下一题',expectedMarkdown:''});
  const record=teachingTools({store,teacher,course,run:{id:'new-turn',userMessageId:'current'}}).find(tool=>tool.name==='record_learning');
  for (const id of ['consultation','unfinished','another-student']) await assert.rejects(record.execute({messageId:id,attempt:'作答'}));
  assert.equal(store.getLearningRecords(course.id).length,0);
  const result=await record.execute({messageId:'previous',attempt:'比较了两段波形',unresolved:'周期的读法'});
  const retry=await record.execute({messageId:'previous',summary:'换一种摘要重试'});
  assert.equal(result.id,retry.id);
  assert.equal(result.submissionId,'board-previous');
  assert.equal(result.boardVersion,4);
  assert.equal(result.createdAt,store.getMessage(teacher.id,'previous').createdAt);
  assert.deepEqual(store.getRecentClassroomExchanges(course.id).map(item=>item.messageId),['example']);
  assert.equal(store.getCourse(course.id).progress.markdown,'已经在下一题');
  assert.equal(store.getLearningRecords(course.id).length,1);
  assert.equal(store.getLearningRecords(course.id)[0].messageId,'previous');
  const updated=await fs.readFile(path.join(course.workDir,'LEARNING.md'),'utf8');
  assert.match(updated,/学生原答：比较了两段波形/);
});

test('示范与真实记录保留出处，明确的新起点优先', async t => {
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'图与谱'});
  await store.addMessage(teacher.id,{id:'demo',role:'user',text:'先敲第二拍',source:{kind:'showcase-student'}});
  await store.addMessage(teacher.id,{id:'real',role:'user',text:'第一拍进入'});
  const file={id:'score',name:'谱面 [修订].pdf',relativePath:'originals/abc (1).pdf',url:'/files/courses/score/originals/abc%20(1).pdf'};
  await store.mutate(draft=>{draft.courses[0].materials.push(file);});
  const sources=[{materialId:'score',page:2},{materialId:'score'},'原来口述的节奏',
    {url:file.url+'#page=1',page:4},{name:'参考讲义',url:'/files/courses/score/originals/参考讲义.pdf',page:3}];
  await store.addLearningRecord(course.id,{id:'demo-record',summary:'完成示范第一拍',messageId:'demo',sources});
  assert.equal(store.getCourse(course.id).progress,undefined);
  assert.equal(store.getLearningRecords(course.id)[0].showcase,true);
  const doc=await fs.readFile(path.join(course.workDir,'LEARNING.md'),'utf8');
  assert.ok(doc.includes('[谱面 \\[修订\\].pdf · 第 2 页](originals/abc%20%281%29.pdf#page=2)'));
  assert.ok(doc.includes('[谱面 \\[修订\\].pdf](originals/abc%20%281%29.pdf)；原来口述的节奏'));
  assert.ok(doc.includes('](originals/abc%20%281%29.pdf#page=4)；参考讲义 · 第 3 页'));
  assert.ok(!doc.includes('参考讲义.pdf'));
  assert.doesNotMatch(doc,/"fileId"|"pageNumber"/);
  await store.addLearningRecord(course.id,{id:'real-record',summary:'明确现在第一拍进入',messageId:'real',sources:'口述节奏'});
  const prior='';
  assert.equal(store.getCourse(course.id).progress,undefined);
  await store.updateCourseProgress({courseId:course.id,markdown:'实际起点是第四小节',expectedMarkdown:prior});
  assert.equal(store.getCourseProgressSummaries()[0].continuation,'实际起点是第四小节');
  assert.equal(store.getSnapshot().learningRecords[course.id][0].summary,'完成示范第一拍');
});

test('第一次商量就能写下无日期的想法，与课程行动、两种时间及后续交接保持同一排列',async t=>{
  const {store}=await fixture(t);
  const source=await store.addMessage('advisor',{role:'user',text:'我想读懂年报。周四读报表，周五要交。寒假再找个案例。'});
  const {course:{id:courseId}}=await store.createCourse({name:'会计'});
  const first='first-'+courseId;
  await store.updatePlan({items:[{id:'annual',title:'读懂年报'},
    {id:'case',parentId:'annual',title:'找个案例',dateLabel:'寒假'},
    {id:first,parentId:'annual',courseId,title:'读报表',scheduledDate:'2026-11-19',dueDate:'2026-11-20'}]});
  assert.equal(store.getMessage('advisor',source.id).text,source.text);
  const [goal,child,action]=store.getPlan().items;
  assert.equal(goal.dueDate,'');assert.equal(child.dateLabel,'寒假');assert.equal(action.id,first);
  assert(!Object.hasOwn(store.getPlan(),'notes'));
  await store.updatePlanTask({action:'move',task:{id:first,beforeId:'case'}});
  const reopened=createStore({dataDir:store.dataDir});await reopened.init();
  const handoff=reopened.getHandoff(courseId);
  assert.match(handoff,/读懂年报\n  - 读报表（计划 2026-11-19 · 截止 2026-11-20）\n  - 找个案例（寒假）/);
  assert.deepEqual(reopened.getPlan().items.map(item=>item.id),['annual',first,'case']);
  await assert.rejects(fs.stat(path.join(store.dataDir,'PLAN.md')),{code:'ENOENT'});
  assert.equal(reopened.getPlan().items.length,3);
  await reopened.updatePlanTask({action:'toggle',task:{id:'annual',done:true}});
  assert.match(reopened.getHandoff(courseId),/读报表（计划 2026-11-19 · 截止 2026-11-20）/);
});

test('课程持久分配十种颜色，归档、补课、重启不改变已分配颜色', async t => {
  const { store } = await fixture(t);
  const names = Array.from({length:21},(_,i)=> '学期课程'+i);
  await store.addMessage('advisor',{id:'color-init',role:'user',text:'开设课程'});
  for(const name of names)await store.createCourse({name});
  const colors = instance => instance.getState().courses.map(c=>c.accent);
  const assigned = colors(store);
  assert.equal(new Set(assigned.slice(0,10)).size,10);
  assert.equal(new Set(assigned.slice(10,20)).size,10);
  assert.equal(assigned.some((color,i)=> i && color===assigned[i-1]),false);
  const snapshot = store.getSnapshot();
  const migrated = createStore({dataDir:store.dataDir});
  await migrated.init();
  const courseId=snapshot.courses[0].id;
  await migrated.setCourseArchived(courseId,true);
  await migrated.createCourse({name:'新学期'});
  await migrated.setCourseArchived(courseId,false);
  const reopened=createStore({dataDir:store.dataDir});
  await reopened.init();
  assert.deepEqual(colors(reopened).slice(0,21),assigned);
  assert.equal(colors(reopened)[21],colors(migrated)[21]);
});

test('学习记录随本轮完成后才进入共享进度，重试在原记录上订正', async t=>{
  const {store}=await fixture(t);
  const {course,teacher}=await store.createCourse({name:'细读'});
  const messageId='question';
  await store.addMessage(teacher.id,{id:messageId,role:'user',text:'请看折票和关门的先后。'});
  const run={id:'original',teacherId:teacher.id,userMessageId:messageId,status:'running'};
  await store.saveRun(run);
  const recorder=r=>teachingTools({store,course,teacher,run:r}).find(tool=>tool.name==='record_learning');
  const first=await recorder(run).execute({summary:'折票写在后面',attempt:'学生亲自推导了黑板公式'});
  assert.equal(first.attempt,'');
  assert.ok(first.attemptOmitted);
  assert.deepEqual(store.getLearningRecords(course.id),[]);
  assert.doesNotMatch(await fs.readFile(path.join(course.workDir,'LEARNING.md'),'utf8'),/折票写在后面/);
  await store.updateRun(run.id,{status:'error'});
  const retry={...run,id:'retry',assistantMessageId:'published-reply',retryOf:run.id};
  await store.saveRun(retry);
  const tool=recorder(retry);
  assert.equal((await tool.execute({})).revision,first.revision);
  const stale=recorder(retry);
  await stale.execute({});
  const revised={correct:true,summary:'原文先写折票，后写门闩'};
  const fixed=await tool.execute(revised);
  assert.notEqual(fixed.revision,first.revision);
  assert.equal((await tool.execute(revised)).revision,fixed.revision);
  assert.equal(first.createdAt,fixed.createdAt);
  await assert.rejects(stale.execute({...revised,summary:'过期改写'}),/已更新/);
  await assert.rejects(recorder({...run,id:'unrelated'}).execute(revised),/本轮同一条/);
  assert.deepEqual(store.getLearningRecords(course.id),[]);
  await store.updateRun(retry.id,{status:'complete'});
  assert.deepEqual(store.getLearningRecords(course.id),[]);
  await store.addMessage(teacher.id,{id:'published-reply',role:'assistant',runId:retry.id,status:'complete',text:'已核对原文。'});
  assert.equal(store.getLearningRecords(course.id).length,1);
  assert.equal(store.getCourse(course.id).progress,undefined);
  assert.ok(!Object.hasOwn(store.getSnapshot().learningRecords[course.id][0],'pendingPublication'));
  await assert.rejects(tool.execute({correct:true,summary:'试图覆盖已保存记录'}),/只能订正本轮/);
  assert.equal(store.getLearningRecords(course.id)[0].summary,revised.summary);
  const document=await fs.readFile(path.join(course.workDir,'LEARNING.md'),'utf8');
  assert.ok(document.includes(revised.summary));
  assert.ok(!document.includes('折票写在后面'));
});
