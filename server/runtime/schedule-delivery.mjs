import {groupForNativeRoom, nativeTeacherId, teacherBinding} from './native-ownership.mjs';

// DSH owns tasks, clocks, native target identities and delivery receipts.
// A classroom target acknowledges that delivery only after Mentory commits
// the durable message and run that its normal conversation flow will display.
export async function mountScheduleDelivery({ ctx, bots, store, schedulePlugin, enqueue, ensureTeacher, ensureRoom }) {
  const acknowledgments = new Map();
  const lookup = sessionId => {
    const room = bots.roomOf(sessionId);
    if (room) {
      const group = groupForNativeRoom(bots.state,store.getGroups(),room);
      if (group) return group.id;
    }
    const bot = bots.botOf(bots.chatOwners.get(sessionId));
    const teacherId = nativeTeacherId(bot);
    if (!teacherId) return undefined;
    try {
      const teacher = store.getTeacher(teacherId);
      if (teacherBinding(bots.state,teacher).bot?.id === bot.id) return teacherId;
    } catch (error) {
      if (error.code !== 'TEACHER_NOT_FOUND') throw error;
    }
  };
  const resolveDelivery = ctx.on('schedule/resolve-agent', async (sessionId, next) => {
    // Reusing an internal group-member Session would bypass group publication.
    const member = bots.groupOwners.get(sessionId);
    if (member && lookup(member.roomId)) {
      throw Error('课程群的定时交付应发给群会话。');
    }
    const teacherId = lookup(sessionId);
    if (!teacherId) return next();
    const agent = await bots.resolveAgent(sessionId);
    if (!agent) throw Error('定时任务的会话已无法恢复。');
    let completion;
    return new Proxy(agent, { get(target, name) {
      if (name === 'followup') return message => {
        if (message.source?.kind !== 'schedule') return target.followup(message);
        const persist = enqueue(teacherId, message);
        const pending = acknowledgments.get(target.session.id) ?? new Set();
        pending.add(persist);
        acknowledgments.set(target.session.id, pending);
        completion = persist.then(delivery => delivery.completion);
        // The native flush call below owns failures. A scheduler shutdown can
        // otherwise leave this observation temporarily without a waiter.
        completion.catch(() => {});
      };
      if (name === 'whenIdle' && completion) return () => completion;
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  });
  const flushDelivery = ctx.on('session/flush', async session => {
    const pending = acknowledgments.get(session.id);
    if (!pending?.size) return;
    const batch = [...pending];
    try { await Promise.all(batch); }
    finally {
      for (const commit of batch) pending.delete(commit);
      if (!pending.size) acknowledgments.delete(session.id);
    }
  });
  const limitDestinations = ctx.tools.guard(execution => {
    if (!['schedule_create', 'schedule_edit'].includes(execution.name) || !lookup(execution.agent?.id)) return;
    if (execution.arguments?.target && execution.arguments.target !== 'this_session') {
      return '请把定时任务放在当前私聊。也可以从 Mentory 选择一间课程群。';
    }
  });
  let service;
  try {
    const { default: ScheduleService } = await schedulePlugin();
    await ctx.plugin(ScheduleService, {});
    service = ctx.get('schedule');
    if (!service) throw Error('Mentory 未能启动原生定时任务服务。');
  } catch (error) {
    resolveDelivery();
    flushDelivery();
    limitDestinations();
    throw error;
  }

  const owner = async teacherId => {
    const teacher = store.getTeacher(teacherId);
    const course = teacher.courseId && store.getCourse(teacher.courseId);
    if (teacher.role === 'group') {
      const {room} = await ensureRoom(teacher, course);
      return room.id;
    }
    await bots.load();
    const {bot} = teacherBinding(bots.state,teacher);
    if (!bot) return (await ensureTeacher(teacher,course)).bot.id;
    return bot.id;
  };

  async function list(teacherId) {
    const native = await bots.scheduleEndpoint('schedules');
    return { available: native.available, tasks: native.tasks.flatMap(task => {
      const id = lookup(task.sessionId);
      if (!id || teacherId && id !== teacherId) return [];
      return [{ ...task, teacherId: id }];
    }) };
  }

  return {
    list,
    async create(teacherId, input) {
      const target = await owner(teacherId);
      await bots.scheduleEndpoint('schedule-create', { target, title: input.title, prompt: input.prompt, when: input.when });
      return list(teacherId);
    },
    async delete(teacherId, id) {
      const task = (await list(teacherId)).tasks.find(candidate => candidate.id === id);
      if (!task) throw Object.assign(Error('在当前会话找不到这项定时任务。'), { status: 404 });
      await bots.scheduleEndpoint('schedule-delete', { id, sessionId: task.sessionId });
      return list(teacherId);
    },
  };
}
