import {currentRoomTools} from './tool-access.mjs';
import {groupBinding, groupForNativeRoom, nativeTeacherId, teacherBinding} from './native-ownership.mjs';

const wrongGroup = '当前对话只能处理本群的任务、待办、目标和群消息。其他群请从所属对话打开。';
const wrongRoster = '请使用当前群的名称或编号查询本群成员。';
const matchesRoom = (target, room, group) => !target || [room.id, room.name, group.id, group.name].includes(target);

export function groupWorkRuntime(bots, store) {
  function current(agent) {
    const owner = bots.groupOwners.get(agent?.id);
    const room = bots.roomOf(owner?.roomId);
    if (!room) return undefined;
    const group = groupForNativeRoom(bots.state,store.getGroups?.() ?? [],room);
    if (!group) return undefined;
    const members = boundMembers(room,group);
    if (members.has(owner.botId)) return {room, group, members};
  }

  function boundMembers(room, group) {
    const people = new Map(store.getCourseTeachers(group.courseId).map(teacher=>[teacher.id,teacher]));
    const members = new Map();
    for (const id of room.members) {
      const teacher = people.get(nativeTeacherId(bots.botOf(id)));
      if (teacher && teacherBinding(bots.state,teacher).bot?.id === id) members.set(id,teacher);
    }
    return members;
  }

  function listMembers(input, agent) {
    const context = current(agent);
    if (!context || !matchesRoom(input.group?.trim(),context.room,context.group)) return wrongRoster;
    const entries = [...context.members].map(([id,teacher])=>({
      teacherId:teacher.id, name:teacher.name, mention:'@'+bots.botOf(id).name,
      description:Array.from(teacher.description || '').slice(0,180).join(''),
    }));
    const target = input.bot?.trim();
    if (!target) return JSON.stringify(entries);
    const exact = entries.find(entry=>[entry.teacherId,entry.mention,entry.mention.slice(1)].includes(target));
    return JSON.stringify(exact ? [exact] : entries.filter(entry=>entry.name===target));
  }

  function guard(execution) {
    if (!currentRoomTools.has(execution.name)) return undefined;
    const context = current(execution.agent);
    if (!context) return bots.groupOwners.has(execution.agent?.id) ? wrongGroup : undefined;
    const target = String(execution.arguments?.group ?? '').trim();
    const {room, group} = context;
    if (!matchesRoom(target,room,group)) return wrongGroup;
  }

  for (const tool of bots.teamTools.filter(item => currentRoomTools.has(item.name))) {
    const group = tool.parameters.properties?.group;
    if (group) {
      group.description = '群聊内可省略，或使用当前群显示的名称或编号。';
      tool.parameters.required = tool.parameters.required.filter(field => field !== 'group');
    }
    const original = tool.execute.bind(tool);
    tool.execute = async (input, execution) => {
      if (!bots.groupOwners.has(execution.agent?.id)) return original(input, execution);
      const context = current(execution.agent);
      if (!context || !matchesRoom(input.group?.trim(),context.room,context.group)) return wrongGroup;
      const result = await original(group ? {...input, group: context.room.name} : input, execution);
      return typeof result === 'string'
        ? result.replaceAll(context.room.name, () => context.group.name) : result;
    };
  }

  async function read(group) {
    await bots.load();
    const {room} = groupBinding(bots.state,group);
    if (!room) return undefined;
    // Only expose the native room's public work state.
    const members = boundMembers(room,group);
    const name = id => members.get(id)?.name ?? '原群成员';
    const task = item => ({
      id: item.id, owner: name(item.botId), title: item.goal, status: item.status,
      progress: item.progress || undefined, result: item.result || undefined,
    });
    const stage = (item, index) => ({
      id: item.id, title: item.title, acceptance: item.acceptance,
      current: room.goal.current === index, status: item.status,
      tasks: item.tasks.map(entry => ({id: entry.id, owner: name(entry.botId), title: entry.task, status: entry.status})),
    });
    return {
      goalAdminTeacherId: room.members.includes(room.admin) ? members.get(room.admin)?.id ?? null : null,
      tasks: Object.values(room.tasks ?? {}).sort((first, second) => first.startedAt - second.startedAt).map(task),
      todos: (room.todos ?? []).map(({id, text, done}) => ({id, text, done: done === true})),
      goal: room.goal ? {title: room.goal.title, objective: room.goal.objective || room.goal.brief,
        acceptance: room.goal.acceptance || undefined, status: room.goal.status,
        stages: (room.goal.stages ?? []).map(stage)} : undefined,
    };
  }

  return {guard, listMembers, read};
}
