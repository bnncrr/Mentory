import {createHash} from 'node:crypto';

const ownerMarker = /^\[mindalong-teacher-id:([\p{L}\p{N}_-]+)\]$/u;

function markerOwners(bot) {
  return new Set(String(bot?.instructions ?? '').split(/\r?\n/)
    .flatMap(line => ownerMarker.exec(line)?.[1] ?? []));
}

export function nativeTeacherId(bot) {
  if (!bot) return undefined;
  const owners = markerOwners(bot);
  if (bot.mindalongTeacherId !== undefined) {
    const id = bot.mindalongTeacherId;
    return typeof id === 'string' && id && (!owners.size || owners.size === 1 && owners.has(id)) ? id : undefined;
  }
  if (owners.size === 1) return owners.values().next().value;
}

// A saved Mentory ID is a projection. Ownership comes from the native record,
// including the exact reserved marker used before native metadata was added.
export function teacherBinding(state, teacher) {
  const candidates = Object.values(state?.bots ?? {}).filter(bot =>
    bot?.mindalongTeacherId === teacher.id || markerOwners(bot).has(teacher.id));
  const candidate = candidates.length === 1 ? candidates[0] : undefined;
  const bot = candidate?.id && nativeTeacherId(candidate) === teacher.id ? candidate : undefined;
  return {bot, conflict:!bot && Boolean(candidates.length || teacher.runtimeBotId)};
}

export function nativeCourseRoomName(group) {
  return '课堂群-'+createHash('sha256').update(group.id).digest('hex').slice(0,24);
}

export function groupBinding(state, group) {
  const name = nativeCourseRoomName(group);
  const candidates = Object.values(state?.rooms ?? {}).filter(room => room?.name === name);
  const room = candidates.length === 1 && candidates[0].id ? candidates[0] : undefined;
  return {room, conflict:!room && Boolean(candidates.length || group.runtimeRoomId)};
}

export function groupForNativeRoom(state, groups, room) {
  const group = groups.find(candidate => nativeCourseRoomName(candidate) === room.name);
  if (group && groupBinding(state,group).room?.id === room.id) return group;
}
