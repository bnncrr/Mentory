import http from 'node:http';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {createApp} from './app.mjs';
import {appIdentity, configuration, safeError} from './config.mjs';
import {checkForUpdate, updateCheckEnabled} from './update-check.mjs';

export async function runMentory(config=configuration(), {onReady}={}) {
  let app, dispatch, updateCheck;
  const httpServer=http.createServer((req,res)=>{
    if(dispatch)return dispatch(req,res);
    res.writeHead(503,{'Content-Type':'text/plain; charset=utf-8','Connection':'close'}).end('学习空间正在启动。');
  });
  const controller=new AbortController();
  const {signal}=controller;
  let notifyStop;
  const stopping=new Promise(resolve=>{notifyStop=resolve;});
  const stop=()=>{
    controller.abort();
    if(!dispatch && httpServer.listening)httpServer.close();
    notifyStop();
  };
  process.on('SIGINT',stop);
  process.on('SIGTERM',stop);
  try {
    // Reserve the eventual application listener before the workspace is written.
    await new Promise((resolve,reject)=>{
      httpServer.once('error',reject);
      httpServer.listen(config.port,config.host,()=>{httpServer.off('error',reject);resolve();});
    });
    if(signal.aborted)return;
    app=await createApp({...config,httpServer});
    if(signal.aborted)return;
    const url=await app.listen();
    if(signal.aborted)return;
    dispatch=app.handleRequest;
    console.log('Mentory 正在运行 · Mentory is running');
    console.log(`${appIdentity.name} · ${url}${app.config.mock?' · 演示模式 / Demo mode':''}`);
    console.log('请保持此窗口开启。按 Ctrl+C 安全退出。 / Keep this window open. Press Ctrl+C to stop safely.');
    if(updateCheckEnabled(app.config, app.store.getWorkspace()) && !app.store.hasShowcasePlan()){
      updateCheck=nextTurn(undefined,{signal,ref:false})
        .then(()=>checkForUpdate({dataDir:app.config.dataDir,currentVersion:appIdentity.version,signal}))
        .catch(()=>{});
    }
    await onReady?.(url,{signal});
    await stopping;
  } catch(error) {
    if(signal.aborted)return;
    if(error.code==='EADDRINUSE')throw Object.assign(
      new Error(`端口 ${config.port} 已在使用。请核对本机服务或更改 MENTORY_PORT。`,{cause:error}),{code:error.code});
    throw error;
  } finally {
    try {
      controller.abort();
      await updateCheck;
      if(app)await app.close();
      else if(httpServer.listening)await new Promise(resolve=>httpServer.close(resolve));
    } finally {
      process.off('SIGINT',stop);
      process.off('SIGTERM',stop);
    }
  }
}

if(import.meta.main) {
  try {await runMentory();}
  catch(error){console.error(`${appIdentity.name} 未启动：${safeError(error)}`);process.exitCode=1;}
}
