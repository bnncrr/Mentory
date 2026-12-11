import assert from 'node:assert/strict';
import test from 'node:test';
import {reserveClassroomJob} from '../server/classroom-budget.mjs';

test('未知用量保留回执且可继续重试，同次发送未完成时防止重复提交',()=>{
  const job={classroomId:'classroom',inputDigest:'same',workId:'current-work',
    execution:{rate:{input:300,output:1200}}};
  const ledger={held:0,calls:{outline:{state:'unknown',amount:9_500_000}}};
  const prior={...job,workId:'previous-work',billing:structuredClone(ledger)};
  const data={jobs:{prior}};
  for(let i=0;i<6;i++){
    reserveClassroomJob(data,job);
    assert.deepEqual(job.billing,{calls:{}});
    data.jobs[i]={...job,billing:structuredClone(ledger)};
  }
  assert.deepEqual(prior.billing,ledger);
  data.jobs[5].billing.calls.outline.state='reserved';
  assert.throws(()=>reserveClassroomJob(data,job),{code:'CLASSROOM_BUDGET_PENDING'});
  assert.throws(()=>reserveClassroomJob(data,{...job,inputDigest:'updated'}),{code:'CLASSROOM_BUDGET_PENDING'});
  assert.throws(()=>reserveClassroomJob(data,{...job,workId:'another-work'}),{code:'CLASSROOM_BUDGET_PENDING'});
  assert.doesNotThrow(()=>reserveClassroomJob(data,{...job,inputDigest:'updated',workId:'another-work'}));
  assert.doesNotThrow(()=>reserveClassroomJob(data,{...job,classroomId:'another-room'}));
});
