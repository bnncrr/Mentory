import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createApp} from '../../server/app.mjs';
import {prepareClassroomArtifact,saveClassroomArtifact} from '../../server/classroom-artifact.mjs';
import {archiveClassroomPlayback} from '../../server/classroom-model.mjs';
import {productClassroom} from './classroom-product.mjs';
import {nativeFixture} from './classroom-native.mjs';

export function portableRequest(app,route,input) {
  return new Promise(resolve=>{
    const req=Object.assign(Readable.from(input===undefined?[]:[Buffer.from(JSON.stringify(input))]),{
      url:route,method:input===undefined?'GET':'POST',headers:{host:'127.0.0.1','content-type':'application/json',
        'x-mentory-workspace':app.store.getWorkspace().id},
    });
    const headers=new Headers();
    let status;
    app.server.emit('request',req,Object.assign(new EventEmitter(),{
      setHeader(name,value){headers.set(name,value);},
      writeHead(code,fields){
        status=code;
        for(const [name,value] of Object.entries(fields ?? {}))headers.set(name,value);
      },
      end(body) {
        const bytes=Buffer.from(body ?? '');
        const value=headers.get('content-type')?.startsWith('application/json') && bytes.length ? JSON.parse(bytes) : undefined;
        resolve({status,headers,bytes,value});
      },
    }));
  });
}

export const videoEndpoint=(courseId,videoId)=>'/api/courses/'+encodeURIComponent(courseId)+'/videos/'+videoId;

export function seedVideo(store,course,prepared,{id=randomUUID(),cover}={}) {
  return store.mutate(async state=>{
    const rooms=state.videoClassrooms.rooms;
    const room=rooms[id]??{id,kind:'video',courseId:course.id,courseDirectoryName:course.directoryName,teacherId:course.teacherId,
      title:prepared.manifest.title,createdAt:new Date().toISOString(),status:'ready',versions:[],playback:null};
    const metadata=await saveClassroomArtifact(store.dataDir,room,prepared,id,{cover});
    if(room.artifact && room.artifact.artifactId!==metadata.artifactId){
      archiveClassroomPlayback(room);
      room.versions.push(room.artifact);
    }
    room.title=metadata.title;
    room.artifact=metadata;
    rooms[id]=room;
    return metadata;
  });
}

export async function portableFixture(t) {
  const directory=await mkdtemp(path.join(tmpdir(),'mentory-classroom-portable-'));
  const app=await createApp({dataDir:path.join(directory,'workspace'),port:0,mock:true});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const {store}=app;
  const {course}=await store.createCourse({name:'合成导出课堂'});
  async function createRoom({sample=false,edit}={}) {
    const id=randomUUID(), url=videoEndpoint(course.id,id);
    const scope={courseId:course.id,classroomId:id,strict:true};
    const source=await (sample?productClassroom(scope):nativeFixture(scope,edit));
    let prepared;
    try {prepared=await prepareClassroomArtifact(source.artifactFile,scope);}
    finally {await source.cleanup();}
    const seed=(next=prepared,options)=>seedVideo(store,course,next,{id,...options});
    const metadata=await seed();
    const owner=()=>store.videoClassrooms.getOwner(course.id,id);
    const view=()=>{
      const detail=store.videoClassrooms.detail(course.id,id);
      return {...detail.room,artifact:detail.classroom};
    };
    return {room:{id},scope,prepared,metadata,view,owner,url,seed};
  }
  return {app,store,directory,course,createRoom,request:(url,input)=>portableRequest(app,url,input)};
}
