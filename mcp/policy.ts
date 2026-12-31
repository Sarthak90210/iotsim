import {randomUUID} from 'node:crypto';
import {z} from 'zod';

export const projectName=z.string().regex(/^[a-zA-Z0-9_-]{1,63}$/).refine(s=>!['__proto__','prototype','constructor'].includes(s),'Reserved identifier');
export const pageFields={limit:z.number().int().min(1).max(100).default(25),cursor:z.string().regex(/^\d{1,8}$/).optional()};
export const identity=z.strictObject({project:projectName,version:z.string().min(1).max(128)});
export type Identity=z.infer<typeof identity>;
export type Data=Record<string,unknown>;
export type Host={
  mode:'observer'|'assistant'|'autonomous'|'restricted';
  projects:string[];
  request:(data:Data)=>Promise<any>;
  approve:(detail:string)=>Promise<boolean>;
  capture:()=>Promise<string>;
};
export function safeError(error:unknown) {
  const msg=error instanceof Error?error.message:'';
  if (!msg || /([A-Za-z]:[\\/]|\/(?:home|tmp|Users|etc|var|opt|root)\/|\bat .*:\d+:\d+|TypeError|SyntaxError|ReferenceError|ENOENT|EACCES)/i.test(msg))
    return 'Operation failed. Verify the active project and check the simulator diagnostics.';
  return msg.split('\n')[0].slice(0,320);
}
// Shared by all clients so reconnecting cannot reset the limits or interleave mutations.
export function queue() {
  let tail=Promise.resolve(),count=0;
  const times:number[]=[];
  return async function run<T>(write:boolean,task:()=>Promise<T>) {
    const now=Date.now();
    while(times.length && times[0]<now-60000)times.shift();
    if(count>=12 || (write && times.length>=60)) throw Error('Too many requests. Retry in a minute.');
    if(write) times.push(now);
    count++;
    const next=tail.then(task);
    tail=next.then(()=>{},()=>{}); 
    try{return await next;} finally{count--;}
  };
}

export function session(host:Host) {
  const tokens=new Map<string,{deadline:number,key:string}>();
  function allowed(name:string) {
    if(host.mode==='restricted' && !host.projects.includes(name)) throw Error('Project is outside the allowed workspace. Select an allowed project in the app.');
  }
  async function active():Promise<Identity> {
    const data=identity.parse(await host.request({tool:'identity'}));
    allowed(data.project);
    return data;
  }
  function ticket(key:string) {
    for(const [id,v] of tokens) if(v.deadline<=Date.now()) tokens.delete(id);
    if(tokens.size>=32) tokens.delete(tokens.keys().next().value!);
    const id=randomUUID();
    tokens.set(id,{key,deadline:Date.now()+120000});
    return id;
  }
  function redeem(id:string,key:string) {
    const stamp=tokens.get(id);
    tokens.delete(id);
    if(!stamp||stamp.key!==key||stamp.deadline<=Date.now()) throw Error('Expired or mismatched preview. Preview the same arguments again before confirming.');
  }
  return {allowed,active,ticket,redeem};
}
