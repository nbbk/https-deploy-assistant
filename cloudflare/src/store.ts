export interface Env { DB:D1Database; ASSETS:Fetcher; ADMIN_KEY:string; APP_KEY:string; CF_API_TOKEN:string; CF_ACCOUNT_ID:string; WORKER_NAME:string; MANAGEMENT_HOST:string }
export const utf8=new TextEncoder();
export const b64=(b:Uint8Array)=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
export const unb64=(s:string)=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),x=>x.charCodeAt(0));
export const random=()=>b64(crypto.getRandomValues(new Uint8Array(32)));
export async function digest(s:string){return b64(new Uint8Array(await crypto.subtle.digest('SHA-256',utf8.encode(s))));}
export async function key(env:Env){let bytes=unb64(env.APP_KEY||'');if(bytes.length!==32)throw Error('请配置32字节APP_KEY Secret');return crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);}
export async function seal(env:Env,v:any){let iv=crypto.getRandomValues(new Uint8Array(12));return b64(iv)+'.'+b64(new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},await key(env),utf8.encode(JSON.stringify(v)))));}
export async function open(env:Env,s:string){let [iv,data]=s.split('.');return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(iv)},await key(env),unb64(data))));}
export function initial(){return {revision:0,providers:{},sites:{},applied:{},jobs:[],pending:null,adminHash:'',epoch:0,storageTargets:{},backupPlan:{enabled:false},backups:[]};}
async function createSchema(env:Env){await env.DB.batch([env.DB.prepare('CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, value TEXT NOT NULL)'),env.DB.prepare('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, csrf TEXT NOT NULL, epoch TEXT NOT NULL, expires INTEGER NOT NULL)'),env.DB.prepare('CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL)')]);await env.DB.prepare('INSERT OR IGNORE INTO config(id,revision,value) VALUES(1,0,?)').bind(JSON.stringify(initial())).run();}
export async function state(env:Env){let row:any=await env.DB.prepare('SELECT revision,value FROM config WHERE id=1').first();if(!row)throw Error('请先访问管理入口初始化数据库');let v=JSON.parse(row.value);v.revision=row.revision;return v;}
export async function save(env:Env,s:any){const previous=s.revision;let r=await env.DB.prepare('UPDATE config SET revision=revision+1,value=? WHERE id=1 AND revision=?').bind(JSON.stringify({...s,revision:previous+1}),previous).run();if(!r.meta.changes)throw Error('配置已被其他操作更新，请刷新后重试');s.revision++;}
export const publicProvider=(p:any)=>{let{encrypted,...v}=p;return {...v,hasCredentials:!!encrypted};};
export function validateSite(s:any,env:Env,st:any){if(!s.name||s.name.length>100||!Array.isArray(s.domains)||s.domains.length<1||s.domains.length>5)throw Error('站点名称及1至5个域名必填');for(let d of s.domains){if(!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(d)||d===env.MANAGEMENT_HOST)throw Error('域名无效或占用管理入口');for(let other of Object.values({...Object.fromEntries(Object.entries(st.applied).map(([k,v])=>['applied-'+k,v])),...st.sites}) as any[])if(other.id!==s.id&&other.domains.includes(d))throw Error('域名已被其他站点使用');}let u=new URL(s.upstream);if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/'||!u.hostname.includes('.')||/^\d+[.]/.test(u.hostname)||u.hostname.includes(':')||/(^|\.)(localhost|local|internal|test|invalid)$/.test(u.hostname)||u.hostname===env.MANAGEMENT_HOST||s.domains.includes(u.hostname)||Object.values(st.applied).some((v:any)=>v.domains.includes(u.hostname)))throw Error('Cloudflare版上游须为独立公网HTTPS域名；内网服务请配置Tunnel');if(!['generic','yoga'].includes(s.template))throw Error('模板无效');if(s.providerId&& !st.providers[s.providerId])throw Error('DNS连接不存在');}

const schemas=new WeakMap<object,Promise<void>>();
export async function schema(env:Env){let promise=schemas.get(env.DB);if(!promise){promise=createSchema(env).catch(e=>{schemas.delete(env.DB);throw e;});schemas.set(env.DB,promise);}return promise;}

export class RestoreConflictError extends Error {
  status = 409;
}
export function restoreBlocksWrites(st:any):boolean {
  const task=st.restoreTask;
  if(!task||task.state==='completed'||task.state==='cancelled') return false;
  return task.lease>Date.now()||task.state==='pending'||(task.state==='failed'&&task.sourceMode==='cloudflare');
}
export function assertRestoreWritable(st:any,token?:string) {
  const task=st.restoreTask;
  const owned=!!token&&task?.token===token&&task.lease>Date.now();
  if(restoreBlocksWrites(st)&&!owned) throw new RestoreConflictError('恢复正在执行或等待继续，请先完成或停止恢复');
}
