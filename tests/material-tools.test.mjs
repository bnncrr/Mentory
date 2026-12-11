import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {teachingTools} from '../server/teaching-tools.mjs';

test('资料工具可读取缓存之后的完整文本，并把真实资料来源带入学习记录', async t => {
  const parent=path.resolve('test-results/material-tools');
  await mkdir(parent,{recursive:true});
  const dir=await mkdtemp(path.join(parent,'complete-text-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const text='A'.repeat(300000)+'\n## PDF 第 999 页\n目标段落：保留后半册的原文。';
  const textPath=path.join(dir,'full-text.md');
  await writeFile(textPath,text);
  const material={id:'material-book',name:'长篇课程讲义.pdf',url:'/files/book.pdf',pages:999,text:text.slice(0,300000),textTruncated:true,textPath};
  const course={id:'course-test',materials:[material]};
  const store={getCourse:()=>course,turnOrigin:id=>id,getTurnRecords:()=>[],getLearningRecords:()=>[],getMessage:()=>({id:'message-test',role:'user',text:'学生原答'}),getBoard:()=>({version:7}),addLearningRecord:async (courseId,record)=>({courseId,...record})};
  const tools=teachingTools({store,course,teacher:{id:'tutor-test'},run:{id:'run-test',requestId:'request-test',userMessageId:'message-test',submissionId:'submission-test',submission:{imageUrl:'/files/submission.png'}}});
  const read=await tools.find(tool=>tool.name==='read_course_material').execute({fileId:material.id,offset:300000,limit:1000});
  assert.equal(read.total,text.length);
  assert.equal(read.offset,300000);
  assert.match(read.text,/PDF 第 999 页/);
  assert.match(read.text,/目标段落/);
  const record=await tools.find(tool=>tool.name==='record_learning').execute({summary:'核对后半册的目标段落。',attempt:'学生原答'});
  assert.deepEqual(record.sources,[{materialId:material.id,name:material.name,url:material.url}]);
  assert.equal(record.messageId,'message-test');
  assert.equal(record.boardVersion,7);
  assert.equal(record.submissionId,'submission-test');
});
