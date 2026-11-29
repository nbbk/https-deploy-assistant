import {type Env,open,seal,save,state,random,digest,assertRestoreWritable} from './store.ts';
import {exportNativeBackup,inspectPortable,restorePortable} from './portable.ts';
export const MAX_BACKUP=1024*1024;
const enc=new TextEncoder();
const hex=(a:ArrayBuffer)=>Array.from(new Uint8Array(a),b=>b.toString(16).padStart(2,'0')).join('');
async function sha(s:string){return hex(await crypto.subtle.digest('SHA-256',enc.encode(s)));}
async function hmac(k:Uint8Array,s:string){return new Uint8Array(await crypto.subtle.sign('HMAC',await crypto.subtle.importKey('raw',k,{name:'HMAC',hash:'SHA-256'},false,['sign']),enc.encode(s)));}
const esc=(s:string)=>encodeURIComponent(s).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
export function validateTarget(t:any){
 if(!t||!['local','kodo','r2','s3'].includes(t.type)||typeof t.name!=='string'||!t.name.trim())throw Error('请选择存储类型并填写名称');
 if(t.type==='local')return;
 let u=new URL(t.endpoint);if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/')throw Error('Endpoint应为HTTPS服务地址，不含空间名称或路径');
 if(!/^[a-zA-Z0-9._-]{1,100}$/.test(t.bucket||''))throw Error('存储桶名称无效');
 if(!/^[a-zA-Z0-9._-]{1,64}$/.test(t.region||''))throw Error('请填写区域，R2填写auto');
 if(!/^[a-zA-Z0-9/_-]{0,150}$/.test(t.prefix||''))throw Error('前缀只能使用字母、数字、下划线、横线和斜线');
}
export function targetPrefix(t:any){if(!/^[a-zA-Z0-9_-]{1,64}$/.test(t.id))throw Error('存储ID无效');return (t.prefix||'backups').replace(/^\/+|\/+$/g,'')+'/https-assistant/'+t.id+'/';}
export function publicTarget(t:any){let {encrypted,credentials,...v}=t;return {...v,hasCredentials:!!encrypted};}
export function validatePlan(p:any,targets:any){if(!['daily','weekly'].includes(p.frequency)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(p.time)||!Number.isInteger(p.weekday)||p.weekday<0||p.weekday>6||!Number.isInteger(p.keep)||p.keep<1||p.keep>100||!Array.isArray(p.targetIds)||p.targetIds.length>5)throw Error('计划需每天/每周、有效时间、保留1至100份及最多5个位置');p.targetIds=[...new Set(p.targetIds)];if(p.enabled&&!p.targetIds.length)throw Error('请选择备份位置');for(let id of p.targetIds)if(!targets[id]||targets[id].type==='local')throw Error('Cloudflare定时备份请选择远程存储，本机仅提供下载');}
export class S3Storage {
 target:any; private credentials:any; private transport:typeof fetch; private clock:()=>Date;
 constructor(target:any,credentials:any,transport:typeof fetch=fetch,clock:()=>Date=()=>new Date()) {this.target=target;this.credentials=credentials;this.transport=transport;this.clock=clock;validateTarget(target);if(!credentials.accessKeyId||!credentials.secretAccessKey)throw Error('Access Key和Secret Key必填');}
 async request(method:string,key:string,body='',query:Record<string,string>={}){
  const t=this.target,u=new URL(t.endpoint);u.pathname='/'+esc(t.bucket)+(key?'/'+key.split('/').map(esc).join('/'):'');
  const qs=Object.keys(query).sort().map(k=>esc(k)+'='+esc(query[k])).join('&');u.search=qs;
  const date=this.clock().toISOString().replace(/[:-]|\.\d{3}/g,''),day=date.slice(0,8),payload=await sha(body);
  const headers:Record<string,string>={'x-amz-content-sha256':payload,'x-amz-date':date};if(this.credentials.sessionToken)headers['x-amz-security-token']=this.credentials.sessionToken;
  const names=['host',...Object.keys(headers)].sort(),canonicalHeaders=names.map(k=>k+':'+(k==='host'?u.host:headers[k]).trim()+'\n').join(''),signed=names.join(';');
  const canonical=[method,u.pathname,qs,canonicalHeaders,signed,payload].join('\n'),scope=day+'/'+t.region+'/s3/aws4_request';
  let k=await hmac(enc.encode('AWS4'+this.credentials.secretAccessKey),day);k=await hmac(k,t.region);k=await hmac(k,'s3');k=await hmac(k,'aws4_request');
  headers.Authorization='AWS4-HMAC-SHA256 Credential='+this.credentials.accessKeyId+'/'+scope+', SignedHeaders='+signed+', Signature='+hex((await hmac(k,'AWS4-HMAC-SHA256\n'+date+'\n'+scope+'\n'+await sha(canonical))).buffer as ArrayBuffer);
  const res=await this.transport(u.toString(),{method,headers,body:method==='PUT'?body:undefined,redirect:'manual',signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error('存储请求失败（HTTP '+res.status+'），请检查地址、区域和读写删除权限');return res;
 }
 async put(key:string,body:string){await this.request('PUT',key,body);}
 async get(key:string){let r=await this.request('GET',key);if(Number(r.headers.get('Content-Length')||0)>MAX_BACKUP)throw Error('备份超过1MiB');let reader=r.body?.getReader(),chunks:Uint8Array[]=[],size=0;if(!reader)throw Error('备份内容为空');while(true){let v=await reader.read();if(v.done)break;size+=v.value.length;if(size>MAX_BACKUP){await reader.cancel();throw Error('备份超过1MiB');}chunks.push(v.value);}let all=new Uint8Array(size),offset=0;for(let c of chunks){all.set(c,offset);offset+=c.length;}return new TextDecoder().decode(all);}
 async remove(key:string){await this.request('DELETE',key);}
 async list(){let prefix=targetPrefix(this.target),token='',out:any[]=[];for(let page=0;page<1;page++){let q:any={'list-type':'2',prefix,'max-keys':'1000'};if(token)q['continuation-token']=token;let r=await this.request('GET','', '',q),xml=await r.text();if(xml.length>2*1024*1024)throw Error('存储列表过大');for(let m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)){let key=unxml(tag(m[1],'Key'));if(key.startsWith(prefix)&&/^backup-[a-zA-Z0-9-]+\.json$/.test(key.slice(prefix.length)))out.push({key,size:Number(tag(m[1],'Size')),createdAt:tag(m[1],'LastModified')});}if(tag(xml,'IsTruncated')!=='true')return out;token=unxml(tag(xml,'NextContinuationToken'));if(!token)throw Error('存储分页响应不完整');}throw Error('此位置超过1000份备份，请在存储控制台清理后重试');}
}
function tag(s:string,k:string){return s.match(new RegExp('<'+k+'>([\\s\\S]*?)</'+k+'>'))?.[1]||'';}
function unxml(s:string){return s.replace(/&(?:amp|lt|gt|quot|apos);/g,x=>({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"}[x]!));}
async function client(env:Env,t:any){return new S3Storage(t,await open(env,t.encrypted));}
const json=(data:any)=>new Response(JSON.stringify({data}),{headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
function ensureMutable(st:any){assertRestoreWritable(st);if(st.pending)throw Error('请先完成当前站点任务');if(st.backupLease?.until>Date.now())throw Error('备份正在执行，请稍后再试');}
export async function createRemoteBackups(env:Env,st:any,ids:string[],slot='manual',keep=30){
 ensureMutable(st);if(!ids.length||ids.length>5)throw Error('请选择1至5个远程位置');for(let id of ids)if(!st.storageTargets?.[id]||st.storageTargets[id].type==='local')throw Error('请选择有效远程存储');
 let token=random();st.backupLease={token,until:Date.now()+300000};if(slot!=='manual')st.backupPlan.lastSlot=slot;await save(env,st);
 let results:any[]=[];try{const content=JSON.stringify(await exportNativeBackup(env,st));if(enc.encode(content).length>MAX_BACKUP)throw Error('配置备份超过1MiB');for(let id of ids){let t=st.storageTargets[id];try{let c=await client(env,t),key=targetPrefix(t)+'backup-'+new Date().toISOString().replace(/[^0-9TZ]/g,'')+'-'+token.slice(0,8)+'.json';await c.put(key,content);if(await digest(await c.get(key))!==await digest(content))throw Error('备份写入后读取不一致');let files=(await c.list()).sort((a,b)=>b.key.localeCompare(a.key));for(let old of files.slice(keep,keep+5))await c.remove(old.key);results.push({targetId:id,state:'succeeded',key});}catch(e){results.push({targetId:id,state:'failed',message:e instanceof Error?e.message:'存储失败'});}}return results;}finally{let latest=await state(env);if(latest.backupLease?.token===token){latest.backupLease=null;latest.backupLastRun={at:new Date().toISOString(),slot,results};await save(env,latest);}}
}
export async function handleStorage(r:Request,env:Env,st:any,_session:any):Promise<Response|null>{
 const u=new URL(r.url),path=u.pathname,method=r.method;st.storageTargets??={};st.backupPlan??={enabled:false,frequency:'daily',time:'04:00',weekday:0,targetIds:[],keep:30};
 let m=path.match(/^\/api\/storage(?:\/([a-zA-Z0-9_-]+))?(?:\/(test))?$/);
 if(m){let id=m[1],old=st.storageTargets[id];if(method==='GET')return json(Object.values(st.storageTargets).map(publicTarget));ensureMutable(st);
 if(m[2]&&method==='POST'){if(!old)throw Error('存储不存在');if(old.type==='local')return json({ok:true,message:'本机下载可用；Cloudflare没有持久本机磁盘'});let c=await client(env,old),key=targetPrefix(old)+'probe-'+random()+'.txt',value=random();try{await c.put(key,value);if(await c.get(key)!==value)throw Error('读取测试内容不一致');}finally{await c.remove(key);}return json({ok:true,message:'写入、读取及清理测试通过'});}
 if(method==='DELETE'){if(!old)throw Error('存储不存在');if(st.backupPlan.targetIds?.includes(id))throw Error('请先从定时计划移除此位置');delete st.storageTargets[id];await save(env,st);return json({ok:true});}
 if(method!=='POST'&&method!=='PUT')throw Error('请求方法不支持');let b:any=await r.json();let t={id:id||random(),name:b.name,type:b.type,endpoint:b.endpoint||'',region:b.region||(b.type==='r2'?'auto':''),bucket:b.bucket||'',prefix:b.prefix||'backups',encrypted:old?.encrypted||''};validateTarget(t);if(t.type!=='local'){if(b.credentials){if(!b.credentials.accessKeyId||!b.credentials.secretAccessKey)throw Error('Access Key和Secret Key必填');t.encrypted=await seal(env,b.credentials);}if(!t.encrypted)throw Error('存储凭据必填');}else t.encrypted='';st.storageTargets[t.id]=t;await save(env,st);return json(publicTarget(t));}
 if(path==='/api/backup/plan'){if(method==='GET')return json({...st.backupPlan,timeZone:'Asia/Shanghai',lastRun:st.backupLastRun||null});if(method!=='PUT')throw Error('请求方法不支持');ensureMutable(st);let b:any=await r.json(),p={enabled:!!b.enabled,frequency:b.frequency,time:b.time,weekday:b.weekday??0,targetIds:b.targetIds,keep:b.keep};validatePlan(p,st.storageTargets);st.backupPlan={...p,lastSlot:st.backupPlan.lastSlot||''};await save(env,st);return json(st.backupPlan);}
 if(path==='/api/backups'){if(method==='POST'){let b:any=await r.json();return json(await createRemoteBackups(env,st,b.targetIds||[], 'manual',st.backupPlan.keep||30));}if(method==='GET'){let t=st.storageTargets[u.searchParams.get('targetId')||''];if(!t||t.type==='local')return json([]);return json((await (await client(env,t)).list()).map(f=>({...f,targetId:t.id,id:btoa(t.id+'\n'+f.key).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')})));}}
 m=path.match(/^\/api\/backups\/([a-zA-Z0-9_-]+)\/(download|inspect|restore)$/);if(m){let raw=atob(m[1].replaceAll('-','+').replaceAll('_','/')),parts=raw.split('\n'),t=st.storageTargets[parts[0]],key=parts[1];if(!t||parts.length!==2||!key.startsWith(targetPrefix(t))||!/^backup-[a-zA-Z0-9-]+\.json$/.test(key.slice(targetPrefix(t).length)))throw Error('备份位置无效');let text=await (await client(env,t)).get(key);if(m[2]==='download'&&method==='GET')return new Response(text,{headers:{'Content-Type':'application/json','Content-Disposition':'attachment; filename="https-assistant-backup.json"','Cache-Control':'no-store'}});if(method!=='POST')throw Error('请求方法不支持');if(m[2]==='inspect'){let x=await inspectPortable(env,text);return json({format:x.v.format,sourceMode:x.v.sourceMode,createdAt:x.v.createdAt,siteCount:x.v.sites.length,providerCount:x.v.providers.length,containsSecrets:true,checksum:x.hash,restoreMode:x.v.format==='https-assistant-cloudflare-v1'?'restore':'draft',message:'完整恢复还原线上与草稿并移除备份后新增的本工具站点；迁移格式导入草稿后应用'});}ensureMutable(st);return json(await restorePortable(env,st,text,r.headers.get('X-Backup-Checksum')||''));}
 return null;
}
