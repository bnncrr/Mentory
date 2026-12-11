export function classroomPlayback(room,artifact=room?.artifact) {
  if (!room || !artifact) return null;
  const stop=matchesPlayback(room.playback,artifact,room.id) ? room.playback : room.playbackHistory?.[artifact.version];
  return matchesPlayback(stop,artifact,room.id) ? stop : null;
}

function matchesPlayback(stop,artifact,roomId) {
  return Boolean(stop && artifact && stop.roomId===roomId &&
    stop.artifactId===artifact.artifactId && stop.version===artifact.version);
}

export function archiveClassroomPlayback(room) {
  const stop=classroomPlayback(room);
  if (stop) (room.playbackHistory ??= {})[stop.version]=stop;
  room.playback=null;
}
