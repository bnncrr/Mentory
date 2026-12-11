import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../.runtime/package.json',import.meta.url));

let kernel32;
function windowsLocks() {
 if(!kernel32){
   const lib=require('koffi').load('kernel32.dll');
   kernel32={
     create:lib.func('__stdcall','CreateFileW','intptr',['str16','uint32','uint32','void*','uint32','uint32','intptr']),
     close:lib.func('__stdcall','CloseHandle','int',['intptr']),
     semaphore:lib.func('__stdcall','CreateSemaphoreW','intptr',['void*','int','int','str16']),
     wait:lib.func('__stdcall','WaitForSingleObject','uint32',['intptr','uint32']),
     release:lib.func('__stdcall','ReleaseSemaphore','int',['intptr','int','void*']),
     error:lib.func('__stdcall','GetLastError','uint32',[]),
   };
 }
 return kernel32;
}

async function acquireWindowsLock(filename) {
 // A write handle that only shares reads excludes other writers, including
 // another handle in this process. Windows releases it on process exit.
 const api=windowsLocks();
 const readWrite=0xc0000000, shareRead=1, openAlways=4, openReparsePoint=0x00200000;
 const handle=api.create(path.toNamespacedPath(filename),readWrite,shareRead,null,openAlways,openReparsePoint,0);
 if(handle===-1 || handle===-1n){
   const code=api.error();
   throw Object.assign(Error('无法打开学习空间的文件锁。Windows 错误：'+code),{code:code===32?'EWOULDBLOCK':'EIO'});
 }
 const close=async()=>{if(!api.close(handle))throw Error('无法关闭学习空间的文件锁。');};
 try{
   const stat=await fs.lstat(filename);
   if(!stat.isFile()||stat.nlink!==1)throw Error('文件锁必须是独立的普通文件。');
   return {close};
 }catch(error){await close();throw error;}
}

// Use the same native, descriptor-owned flock primitive as DSH persistence.
// Kernel ownership disappears on process death; no PID/stale-file races.
export async function acquireFileLock(filename){
 if(process.platform==='win32')return acquireWindowsLock(filename);
 const handle=await fs.open(filename,
   constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
 try{
   const stat=await handle.stat();
   if(!stat.isFile()||stat.nlink!==1)throw Error('文件锁必须是独立的普通文件。');
   const {tryLockExclusive}=await import(pathToFileURL(require.resolve('@deepseek-ai/node-addon-system/flock')).href);
   await tryLockExclusive(handle.fd);
   return handle;
 }catch(error){await handle.close();throw error;}
}

export async function acquireNativeSessionLock(filename){
 if(process.platform!=='win32')return acquireFileLock(filename);
 // Match dsh-session-persistence-jsonl's pinned Windows lease. A separate
 // filesystem lock would not exclude the Harness writing to this session.
 const api=windowsLocks();
 const key=createHash('sha256').update(path.resolve(filename).toLowerCase()).digest('hex');
 const handle=api.semaphore(null,1,1,'Local\\dsh-session-lock-'+key);
 if(!handle)throw Error('无法取得原生会话的写入锁。');
 const result=api.wait(handle,0);
 if(result!==0){
   api.close(handle);
   throw Object.assign(Error('无法取得原生会话的写入锁。'),{code:result===258?'EWOULDBLOCK':'EIO'});
 }
 return {async close(){
   const released=api.release(handle,1,null);
   const closed=api.close(handle);
   if(!released||!closed)throw Error('无法关闭原生会话的写入锁。');
 }};
}

export async function acquireDataLock(dataDir){
 await fs.mkdir(dataDir,{recursive:true,mode:0o700});
 let handle;
 try{
   handle=await acquireFileLock(path.join(dataDir,'.mindalong.lock'));
   if(process.platform!=='win32'){
     await handle.truncate(0);
     await handle.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));
     await handle.sync();
   }
   return {close:()=>handle.close()};
 }catch(error){
   await handle?.close();
   if(['EAGAIN','EWOULDBLOCK'].includes(error.code))throw Object.assign(new Error('这个学习空间已由另一个 Mentory 服务打开。请使用现有页面；另开演示时设置独立的 MENTORY_DATA_DIR 和端口。'),{code:'DATA_DIR_IN_USE',status:409});
   throw error;
 }
}
