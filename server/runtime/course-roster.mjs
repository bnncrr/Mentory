import path from 'node:path';
import {createHash} from 'node:crypto';
import {groupBinding,teacherBinding} from './native-ownership.mjs';

const authority=Symbol.for('mentory.course-roster');
const safeId=id=>typeof id==='string'&&/^[a-z0-9_-]{1,180}$/i.test(id);
const segments=parts=>(parts??[]).map(part=>part.sessionId);
const conflict=()=>Object.assign(Error('无法确认原生会话的归属，请从课程目录重新打开后再试。'),{status:409});

export function courseRoster({bots,ctx,store,ensureTeacher}) {
  return {
    async update(scope){
      await bots.load();
      const {room,conflict:ambiguous}=groupBinding(bots.state,scope.group);
      if(ambiguous)throw conflict();
      if(!room)return [];
      const members=[];
      for(const id of scope.teacherIds){
        const teacher=store.getTeacher(id);
        const {bot}=await ensureTeacher(teacher,scope.course);
        members.push(bot.id);
      }
      const departed=room.members.filter(id=>!members.includes(id))
        .flatMap(id=>[room.sessions?.[id],...segments(room.segments?.[id])]).filter(Boolean);
      if(departed.some(id=>!safeId(id)))throw conflict();
      await bots.updateRoom(room.id,{members,admin:members.includes(room.admin)?room.admin:members[0],[authority]:true});
      return departed;
    },
    async removal(scope,dataDir){
      await bots.load();
      const removedBots=new Set(),rooms=new Set(),ids=new Set();
      const append=(...values)=>values.filter(Boolean).forEach(id=>{
        if(!safeId(id))throw conflict();
        ids.add(id);
      });
      for(const teacher of scope.teachers){
        const {bot,conflict:ambiguous}=teacherBinding(bots.state,teacher);
        if(ambiguous)throw conflict();
        if(!bot)continue;
        if(!safeId(bot.id))throw conflict();
        removedBots.add(bot.id);
        append(bot.id,bots.chatOf(bot.id),...segments(bot.segments));
        for(const part of bot.openParts??[])append(part.sessionId,...segments(part.segments));
      }
      for(const group of scope.groups){
        const {room,conflict:ambiguous}=groupBinding(bots.state,group);
        if(ambiguous)throw conflict();
        if(!room)continue;
        if(!safeId(room.id))throw conflict();
        rooms.add(room.id);
        append(room.id,bots.sessionOfRoom(room),...segments(room.parts),...(group.nativeFormerSessions??[]));
      }
      for(const room of Object.values(bots.state.rooms??{})){
        const members=rooms.has(room.id)?new Set([...Object.keys(room.sessions??{}),...Object.keys(room.segments??{})]):removedBots;
        for(const bot of members)append(room.sessions?.[bot],...segments(room.segments?.[bot]));
      }
      const sessions=[];
      for(const id of ids){
        const info=await ctx.sessionPersistence.stat(id);
        if(!info?.location)continue;
        const file=info.location.path, root=path.join(dataDir,'harness','sessions');
        if(typeof file!=='string'||!file.startsWith(root+path.sep))throw conflict();
        const dir=path.relative(dataDir,path.dirname(file));
        if(path.relative(root,path.dirname(file)).split(path.sep).length!==2)throw conflict();
        sessions.push({dir,id});
      }
      const pairs=new Set();
      for(const bot of removedBots)for(const peer of Object.keys(bots.state.bots)){
        if(bot===peer)continue;
        const title='pair-'+[bot,peer].sort().join('-');
        pairs.add((/^[\w-]{1,160}$/.test(title)?title:createHash('sha256').update(title).digest('hex').slice(0,32))+'.jsonl');
      }
      return {bots:[...removedBots],rooms:[...rooms],ids:[...ids],sessions,pairs:[...pairs]};
    },
    async detach(plan){
      await bots.load();
      const ids=new Set(plan.ids);
      const schedules=await bots.scheduleEndpoint('schedules');
      for(const task of schedules.tasks.filter(task=>ids.has(task.sessionId)))
        await bots.scheduleEndpoint('schedule-delete',{id:task.id,sessionId:task.sessionId});
      for(const id of plan.rooms)if(bots.roomOf(id))await bots.deleteRoom(id);
      for(const id of plan.bots)if(bots.botOf(id)){
        for(const room of Object.values(bots.state.rooms??{})){
          if(!room.members.includes(id)||room.admin!==id)continue;
          const members=room.members.filter(member=>member!==id);
          if(members.length>=2)await bots.updateRoom(room.id,{members,admin:members[0],[authority]:true});
        }
        await bots.deleteBot(id);
      }
      if(bots.state.privateArchives){
        bots.state.privateArchives=bots.state.privateArchives.filter(entry=>!plan.bots.includes(entry.id));
        await bots.save({required:true});
      }
      const schedule=ctx.get('schedule');
      for(const id of plan.ids){
        await schedule?.stopSessionTasks(id);
        await ctx.workspaceRegistry.archiveSession(id,{stopActivity:true}).catch(error=>{
          if(!/not found|unknown/i.test(error.message))throw error;
        });
        await ctx.workspaceRegistry.unarchiveSession(id);
        await ctx.workspaceRegistry.unpinSession(id);
        const spaces=await ctx.workspaceRegistry.list();
        for(const space of spaces){
          const item=typeof space==='string'?ctx.workspaceRegistry.get(space):space;
          await item?.detachSession?.(id);
        }
      }
    },
  };
}
