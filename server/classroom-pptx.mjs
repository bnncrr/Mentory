import {Worker} from 'node:worker_threads';
import {classroomFailure} from './classroom-budget.mjs';

const invalid=message=>classroomFailure(message,'CLASSROOM_PPTX_IMPORT',422);

export async function importClassroomPptx(base64,signal){
  if(typeof base64!=='string' || !/^[A-Za-z0-9+/]+=*$/.test(base64) || base64.length>11*1024*1024)
    throw invalid('请选择 8 MiB 以内的 PPTX。');
  const bytes=Buffer.from(base64,'base64');
  if(bytes.length<4 || bytes.length>8*1024*1024 || bytes.readUInt32LE(0)!==0x04034b50)
    throw invalid('请选择有效的 PPTX 文件。');
  signal.throwIfAborted();
  const buffer=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length);
  const worker=new Worker(new URL('./classroom-pptx-worker.mjs',import.meta.url),{
    workerData:{buffer},transferList:[buffer],resourceLimits:{maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:24},
  });
  try{
    return await new Promise((resolve,reject)=>{
      const cancel=()=>reject(invalid('PPTX 读取已中断，请重试。'));
      const finish=()=>signal.removeEventListener('abort',cancel);
      signal.addEventListener('abort',cancel,{once:true});
      worker.once('error',()=>{finish();reject(invalid('PPTX 无法读取。'));});
      worker.once('exit',()=>{finish();reject(invalid('PPTX 解析器已退出。'));});
      worker.once('message',data=>{
        finish();
        if(data.error)reject(invalid(data.error));
        else if(Buffer.byteLength(JSON.stringify(data))>12*1024*1024)reject(invalid('PPTX 画布和媒体超过导入限制。'));
        else resolve(data);
      });
    });
  } finally{await worker.terminate();}
}
