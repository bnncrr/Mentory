import {Readable, Writable} from 'node:stream';

// Exercise the application handler when the runner cannot bind a TCP socket.
// The browser retains its own HTTP origin, CSP, request headers and Range behavior.
export const dispatchOrigin='http://127.0.0.1:32190';

export async function fulfillAppRequest(app,route) {
  const request=route.request();
  await route.fulfill(await dispatchAppRequest(app,request.url(),{
    method:request.method(),headers:await request.allHeaders(),body:request.postDataBuffer(),
  }));
}

export function dispatchAppRequest(app,target,{method='GET',headers={},body}={}) {
  const url=new URL(target,dispatchOrigin);
  const req=Object.assign(Readable.from(body?[Buffer.from(body)]:[],{emitClose:false}),{
    url:url.pathname+url.search,method,
    headers:{...headers,host:url.host},
  });
  const responseHeaders={};
  let status;
  const chunks=[];
  return new Promise((resolve,reject)=>{
    const res=Object.assign(new Writable({
      write(chunk,_encoding,done){
        chunks.push(chunk);
        done();
        // Forward the application's initial workspace event and close this
        // finite dispatch. This transport does not exercise persistent SSE.
        if(responseHeaders['content-type']==='text/event-stream')queueMicrotask(()=>res.end());
      },
    }),{
      setHeader(name,value){responseHeaders[name.toLowerCase()]=String(value);},
      writeHead(code,entries={}){
        status=code;
        this.headersSent=true;
        for(const [name,value] of Object.entries(entries))this.setHeader(name,value);
      },
    });
    res.once('error',reject);
    res.once('finish',()=>resolve({status,headers:responseHeaders,body:Buffer.concat(chunks)}));
    res.once('close',()=>req.emit('close'));
    app.handleRequest(req,res);
  });
}
