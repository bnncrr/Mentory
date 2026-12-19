import { createHash, randomUUID } from 'node:crypto';

export const scheduledOrigin = 'native-schedule';
export const scheduledPending = 'scheduled-pending';

const occurrenceKey = ({ id, at }) => 'scheduled:' + createHash('sha256').update(JSON.stringify([id, at])).digest('hex');

export function nativeOccurrences(message) {
  if (message.source?.kind !== 'schedule') throw Error('定时交付来源无效。');
  const [heading, attribution, ...data] = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').split('\n');
  if (attribution !== 'This is a scheduled message from the user') throw Error('定时交付格式无效。');
  let input;
  if (heading === '[SCHEDULE REMINDER BATCH]' && data.length === 1 && data[0].startsWith('reminders_json: ')) {
    input = JSON.parse(data[0].slice('reminders_json: '.length));
  } else if (heading === '[SCHEDULE REMINDER]' && data.length === 3 && data[0].startsWith('schedule_id_json: ') &&
      data[1].startsWith('occurrence_at: ') && data[2].startsWith('reminder_prompt_json: ')) {
    input = [{ schedule_id: JSON.parse(data[0].slice('schedule_id_json: '.length)), occurrence_at: data[1].slice('occurrence_at: '.length),
      reminder_prompt: JSON.parse(data[2].slice('reminder_prompt_json: '.length)) }];
  }
  if (!Array.isArray(input) || !input.length) throw Error('定时交付内容无效。');
  const entries = new Map();
  for (const { schedule_id: id, occurrence_at: at, reminder_prompt: prompt } of input) {
    if (typeof id !== 'string' || !id.startsWith('schedule-') || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
        typeof prompt !== 'string' || !prompt.trim()) throw Error('定时交付缺少任务、执行时间或内容。');
    const item = { id, at: new Date(at).toISOString(), prompt };
    entries.set(occurrenceKey(item), item);
  }
  return entries;
}

// The Host's task table owns clocks and recurrence. Mentory owns the handoff
// after native delivery, using the same run store as ordinary messages.
export function createScheduledTurns({ store, launch, claim, turnTarget, onQueued, onError, enabled = () => true, eligible = () => true }) {
  const completions = new Map();
  const retries = new Map();
  function failed(run, error) {
    if (store.getRun(run.id)?.status === scheduledPending) {
      const delay = Math.min(60000, (retries.get(run.id)?.delay ?? 500) * 2);
      retries.set(run.id, { delay, until: Date.now() + delay });
    }
    onError(error);
  }
  let timer, draining, closed = false;

  function wake() {
    if (closed || timer || draining || !enabled() || !store.getScheduledRuns().some(run=>{
      try { return eligible(run.teacherId); } catch { return true; }
    })) return;
    timer = setTimeout(() => {
      timer = undefined;
      draining = drain().catch(onError).finally(() => { draining = undefined; wake(); });
    }, 100);
    timer.unref();
  }

  function waitFor(runId) {
    // An accepted enqueue can finish persisting after close drained the waiters.
    if (closed) return Promise.resolve();
    if (completions.has(runId)) return completions.get(runId).promise;
    if (store.getRun(runId)?.status !== scheduledPending) return Promise.resolve();
    const completion = Promise.withResolvers();
    completions.set(runId, completion);
    return completion.promise;
  }

  async function enqueue(teacherId, message) {
    if (closed) throw Error('Mentory 正在结束定时任务交付，待下次启动继续。');
    const entries = nativeOccurrences(message);
    const record = await store.mutate(draft => {
      const pending = [];
      const runIds = new Set();
      for (const [key, occurrence] of entries) {
        const known = draft.operations[key];
        if (known) {
          if (known.teacherId !== teacherId) throw Error('定时任务交付对象与已保存的会话不符。');
          runIds.add(known.runId);
        } else pending.push([key, occurrence]);
      }
      const messages = draft.messages[teacherId];
      if (!Array.isArray(messages)) throw Error('定时任务的会话已不存在。');
      let run;
      if (pending.length) {
        const createdAt = new Date().toISOString();
        const id = randomUUID();
        run = { id, teacherId, requestId: id, origin: scheduledOrigin, status: scheduledPending,
          userMessageId: randomUUID(), assistantMessageId: randomUUID(), createdAt };
        const occurrences = pending.map(([, { id, at }]) => ({ id, at }));
        const text = pending.map(([, item]) => '定时任务：' + item.prompt).join('\n\n');
        messages.push({ id: run.userMessageId, role: 'system', text, runId: id, createdAt, status: 'complete',
          source: { kind: scheduledOrigin, nativeMessageId: message.id, occurrences } });
        draft.runs[id] = run;
        for (const [key] of pending) draft.operations[key] = { teacherId, runId: id };
        runIds.add(id);
      }
      return { run, runIds: [...runIds] };
    });
    if (record.run) onQueued(record.run);
    const completion = Promise.all(record.runIds.map(waitFor));
    wake();
    return { completion };
  }

  async function drain() {
    for (const run of store.getScheduledRuns()) {
      if (closed) return;
      if (retries.get(run.id)?.until > Date.now()) continue;
      let release;
      // A queued reminder can survive a settings change. Bind the actual
      // conversation/model selection at launch, just like a new student turn.
      try {
        if (!eligible(run.teacherId)) continue;
        release = claim(run.teacherId);
        if (!release) continue;
        const target = await turnTarget(run.teacherId);
        if (closed || !eligible(run.teacherId) || store.getRun(run.id)?.status !== scheduledPending) { release(); continue; }
        const current = await store.updateRun(run.id, target);
        if (closed || !eligible(run.teacherId) || current.status !== scheduledPending) { release(); continue; }
        const job = launch(current);
        const settle = () => {
          release();
          retries.delete(run.id);
          completions.get(run.id)?.resolve();
          completions.delete(run.id);
          wake();
        };
        void job.then(settle, error => {
          if (store.getRun(run.id)?.status === scheduledPending) {
            release();
            failed(run, error);
            wake();
          } else { settle(); onError(error); }
        });
      } catch (error) {
        release?.();
        failed(run, error);
      }
    }
  }

  return { enqueue, wake, async cancel(runId) {
    const cancelled = await store.mutate(draft => {
      const run = draft.runs[runId];
      if (run?.status !== scheduledPending) return false;
      Object.assign(run, { status: 'cancelled', finishedAt: new Date().toISOString() });
      return true;
    });
    if (cancelled) {
      retries.delete(runId);
      completions.get(runId)?.resolve();
      completions.delete(runId);
    }
    return cancelled;
  }, async close() {
    closed = true;
    clearTimeout(timer);
    await draining;
    for (const completion of completions.values()) completion.resolve();
    completions.clear();
  } };
}
