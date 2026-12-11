
// Student-facing error copy for failed turns.
// Keep the machine code for recovery and map it to the next student action.

export const STUDENT_ERROR = {
  AUTH_401: '模型服务没有接受当前的密钥。请打开连接设置检查。',
  AUTH_403: '当前连接无法使用这个模型。请在连接设置检查权限。',
  NETWORK: '暂时连不上模型服务。要从已保存的进度继续吗？',
  UPSTREAM_5XX: '模型服务这轮中断了。要从已保存的进度继续吗？',
  TURN_TIMEOUT: '这轮时间到了，已经保存的结果还在。要我接着处理没做完的部分吗？',
  CAPTURE_FAILED: '这次没有保存黑板画面。笔迹还在，可以再试一次。',
  CANCELLED_BY_USER: '已停止',
  SERVICE_SHUTDOWN: '应用关闭时这轮中断了。要从已保存的进度继续吗？',
  BOARD_VERSION_CONFLICT: '黑板已更新，请重试，我会从最新一版继续。',
  LESSON_RECORD_CHANGED: '学习记录已更新，请重试。',
  GROUP_MEMBERS_PENDING: '这次的消息和已收到的回复都已保留。',
  GROUP_ROSTER_CHANGED: '群名单有变化，请查看本群的老师，再重新点名发送。',
  GROUP_BUSY: '上一轮还在结束，请稍等再发。',
  UNKNOWN: '这轮还没完成。要从原问题继续吗？',
};

const KNOWN = new Set(Object.keys(STUDENT_ERROR));

export function classifyError(error, { cancelled = false, timedOut = false, closing = false } = {}) {
  if (error?.code && KNOWN.has(error.code)) return error.code;
  if (timedOut) return 'TURN_TIMEOUT';
  if (cancelled) return closing ? 'SERVICE_SHUTDOWN' : 'CANCELLED_BY_USER';
  if (['TRANSPORT','STREAM_CLOSED','TIMEOUT'].includes(error?.code))return 'NETWORK';
  const status = Number(error?.status ?? error?.statusCode);
  if (status === 401) return 'AUTH_401';
  if (status === 403) return 'AUTH_403';
  if (status >= 500) return 'UPSTREAM_5XX';
  const text = String(error?.message ?? error ?? '');
  if (/\b401\b/.test(text)) return 'AUTH_401';
  if (/\b403\b/.test(text)) return 'AUTH_403';
  if (/(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|连接失败|网络|无法连接|连接被拒绝)/i.test(text)) return 'NETWORK';
  if (/\b5\d\d\b/.test(text)) return 'UPSTREAM_5XX';
  return 'UNKNOWN';
}

export function studentError(code, fallback = '') {
  return STUDENT_ERROR[code] || fallback || STUDENT_ERROR.UNKNOWN;
}

export function studentRunError(run) {
  if(!run || !['error','interrupted','cancelled'].includes(run.status))return undefined;
  const code=run.errorCode || run.code;
  const message=code && KNOWN.has(code)?studentError(code)
    :run.status==='interrupted'?studentError('SERVICE_SHUTDOWN')
    :run.status==='cancelled'?studentError('CANCELLED_BY_USER')
    :studentError(classifyError(typeof run.error==='string'?{message:run.error}:run.error));
  return message;
}

export function studentRunView(run) {
  if(run==null)return run;
  const {classroomProposal,videoProposal,exerciseReply,...publicRun}=run;
  const view=structuredClone(publicRun);
  const error=studentRunError(run);
  if(error)view.error=view.studentError=error;
  return view;
}
