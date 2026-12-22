/// <reference lib="es2024.promise" />
/** Client only. No permission to claim or settle a Steward execution. */
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
type Result = {ok:boolean;note:string};
const root = (dir:string)=>path.resolve(dir,'..','steward');

function rpc<T>(dir:string,action:object,read=false):Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const socket=createConnection(path.join(root(dir),read?'read.sock':'operator.sock'));
    let buf='';
    socket.setTimeout(8000,()=>socket.destroy(new Error('Steward RPC timeout')));
    socket.setEncoding('utf8');
    socket.on('error',reject);
    socket.on('end',()=>{if(!buf.includes('\n'))reject(new Error('No Steward acknowledgement'));});
    socket.on('data',(chunk:string)=>{
      buf+=chunk;
      if(buf.length>1048576) return socket.destroy(new Error('Oversized response'));
      if(!buf.includes('\n'))return;
      socket.destroy();
      try {
        const r=JSON.parse(buf);
        if(!r.ok)throw new Error(r.error||'Steward unavailable');
        resolve(r.data as T);
      }catch(e){reject(e);}
    });
    socket.write(JSON.stringify({v:1,id:randomUUID(),action})+'\n');
    return promise;
}

/** Manual OMP, Tern, CLI, remediation and phone paths use the same authority.
 * No local fallback. A disconnected submitter never cancels or retries work. */
export async function submit(dir:string,name:string):Promise<Result> {
  const key=randomUUID();
  const {case:id}=await rpc<{case:number}>(dir,{op:'run',name,key});
  const until=Date.now()+3*3600000;
  while (Date.now()<until) {
    await sleep(750);
    const r=await rpc<{state:string}>(dir,{op:'why',case:id},true);
    if(['held','complete','cancelled','expired'].includes(r.state))return {ok:r.state==='complete',note:`Steward case ${id}: ${r.state}`};
  }
  throw new Error(`Check Steward case ${id}; do not resubmit`);
}
