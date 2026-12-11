// Peak, uncached USD rates in nanodollars per token.
// https://api-docs.deepseek.com/quick_start/pricing/
const flash = {input:300, output:1200};
const rates = new Map([
  ['deepseek-flash', flash],
  ['deepseek-v4-flash', flash],
  ['deepseek-v4-flash-vision-exp', flash],
  ['deepseek-v4-pro', {input:1320, output:3960}],
]);

export const classroomFailure = (message, code, status = 409) =>
  Object.assign(new Error(message), {code, status});

export function classroomRate(model, baseUrl) {
  return ['https://api.deepseek.com','https://api.deepseek.com/v1'].includes(baseUrl) ? rates.get(model)??null : null;
}

function callCost(rate,input,output) {
  return input * rate.input + output * rate.output;
}

export function reserveClassroomJob(data, job) {
  const matching = other => other.classroomId===job.classroomId &&
    (other.inputDigest===job.inputDigest || job.workId && other.workId===job.workId);
  assertClassroomRetryBudget(Object.values(data.jobs).filter(matching));
  job.billing = {calls:{}};
}

export function assertClassroomRetryBudget(jobs) {
  if (jobs.some(job=>Object.values(job.billing?.calls ?? {}).some(call=>['held','reserved'].includes(call.state))))
    throw classroomFailure('先前的模型请求还在结束，请稍后重试。','CLASSROOM_BUDGET_PENDING');
}

export function reserveClassroomCall(job, phase) {
  if (!job.billing || Object.hasOwn(job.billing.calls,phase))
    throw classroomFailure('这条模型请求已登记或无法记录。','CLASSROOM_BUDGET_REQUEST_CONFLICT');
  job.billing.calls[phase] = {state:'held'};
}

export function markClassroomCallSending(job,phase,promptDigest) {
  const call=job.billing?.calls?.[phase];
  if (call?.state!=='held') throw classroomFailure('这条模型请求还没有登记，不能发送。','CLASSROOM_BUDGET_REQUEST_CONFLICT');
  call.state='reserved';
  if (promptDigest) call.promptDigest=promptDigest;
}

export function settleClassroomCall(job, phase, {sent, usage, received}) {
  const call = job?.billing?.calls?.[phase];
  if (!['held','reserved'].includes(call?.state)) return;
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  const valid = Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0;
  const rate=job.execution.rate;
  const actual = rate ? (valid ? callCost(rate,input,output) : null) : (received ? 0 : null);
  if (sent && (call.state!=='reserved' || actual === null)) {
    call.state = 'unknown';
    return call.state;
  }
  const amount = sent ? actual : 0;
  delete call.promptDigest;
  Object.assign(call,{state:sent?'settled':'unsent',amount});
  return call.state;
}
