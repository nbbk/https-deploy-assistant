import {handleFeatures,checkSite} from './features.ts';
import {prepareMigrationAttach} from './migration.ts';
import type {Env} from './store.ts';
import {schema,state,save,seal,open,random,digest,publicProvider,normalizeSite,validateSite,assertRestoreWritable,restoreBlocksWrites,RestoreConflictError} from './store.ts';
import {attach,detach,proxy,prepareAttach} from './gateway.ts';
import {makeDNSClient} from './dns.ts';
import {exportPortable,exportNativeBackup,inspectPortable,restorePortable} from './portable.ts';
import {handleStorage} from './storage.ts';
import {scheduled} from './backup_schedule.ts';
import catalog from '../../providers/catalog.json' with {type:'json'};
const now=()=>new Date().toISOString();
const json=(data:any,status=200,headers:any={})=>new Response(JSON.stringify({data}),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store',...headers}});
const fail=(message:string,status=400)=>new Response(JSON.stringify({error:{code:'request_failed',message}}),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
const cookie=(id:string)=>`ha_session=${id}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800`;
async function body(r:Request){let t=await r.text();if(t.length>65536)throw Error('请求过大');return JSON.parse(t);}
async function epoch(env:Env,s:any){return digest(env.ADMIN_KEY+':'+s.epoch);}
async function session(r:Request,env:Env,s:any){let id=r.headers.get('cookie')?.match(/(?:^|;\s*)ha_session=([^;]+)/)?.[1];if(!id)return null;let row:any=await env.DB.prepare('SELECT * FROM sessions WHERE id=? AND expires>?').bind(await digest(id),Date.now()).first();return row&&row.epoch===await epoch(env,s)?{...row,id}:null;}
function safeSite(v:any){let {bindings,...s}=v;return s;}
function mutable(s:any){assertRestoreWritable(s);if(s.backupLease?.until>Date.now())throw Error('备份正在执行，请稍后重试');if(s.pending)throw Error('有未完成域名任务，请先重试该站点应用以协调结果');}
function referenced(s:any,id:string){return [...Object.values(s.sites),...Object.values(s.applied)].some((x:any)=>x.providerId===id);}
export async function runApply(env:Env,st:any,id:string,remove=false,override?:any,restoreToken?:string){
 assertRestoreWritable(st,restoreToken);
 if(st.backupLease?.until>Date.now())throw Error('备份正在执行');
 if(st.pending?.kind==='migrationUndo')throw Error('迁入撤回未完成，请先重试撤回');
 const site=override||(st.pending?.siteId===id?st.pending.site:null)||st.sites[id];
 if(!site)throw Error('站点不存在');if(!remove)validateSite(site,env,st);
 if(st.pending&&st.pending.siteId!==id)throw Error('已有站点任务未完成');
 if(st.pending?.lease>Date.now())throw Error('站点任务正在执行');
 const migrating=!!st.migrations?.[id]&&['prepared','applying'].includes(st.migrations[id].state);
 if(!st.pending)st.pending={siteId:id,remove,site:structuredClone(site),bindingIds:{},intents:{},lease:0,token:'',kind:migrating?'migrationApply':'apply',jobId:random(),createdAt:now()};
 st.pending.lease=Date.now()+90000;st.pending.token=random();st.pending.autoContinue=false;
 await save(env,st);
 const p=st.pending;
 const job={id:p.jobId||random(),siteId:id,state:'running',stage:'domain',message:'域名绑定处理中',createdAt:p.createdAt||now(),finishedAt:''};
 let mutationStarted=false,deferred=false;
 try{
  let processed=0;
  if(!p.remove&&p.site.enabled){
   for(const domain of p.site.domains){
    const existing=st.applied[id]?.bindings?.[domain]||p.bindingIds[domain];
    if(existing){p.bindingIds[domain]=existing;continue;}
    if(p.kind==='migrationApply'&&processed>=1){deferred=true;break;}
    p.intents=p.intents||{};
    if(migrating&&st.migrations[id].domains?.[domain]){
     mutationStarted=true;p.intents[domain]=await prepareMigrationAttach(env,st,id,domain);await save(env,st);
    }else if(!p.intents[domain]){p.intents[domain]=await prepareAttach(env,domain);await save(env,st);}
    mutationStarted=true;p.bindingIds[domain]=await attach(env,domain,p.intents[domain]);await save(env,st);processed++;
   }
  }
  if(deferred){
   p.autoContinue=true;p.lease=0;job.message='当前域名已迁入，下一批继续处理其余域名';
  }else{
   const prior=st.applied[id];
   if(prior)for(const [domain,binding] of Object.entries(prior.bindings||{})){
    if(p.remove||!p.site.enabled||!p.site.domains.includes(domain)){mutationStarted=true;await detach(env,domain,binding as string);}
   }
   if(p.remove){delete st.applied[id];delete st.sites[id];}
   else{st.applied[id]={...p.site,bindings:p.bindingIds};st.sites[id]={...st.sites[id],status:'applied',lastError:'',tlsStatus:'pending'};}
   if(st.migrations?.[id]?.state==='applying')st.migrations[id].state='applied';
   st.pending=null;job.state='succeeded';job.message='配置已应用，公开证书请点击检查确认';
  }
 }catch(e){
  job.state='failed';job.message=(e instanceof Error?e.message:'域名操作未完成')+'；已有成功操作已记录，请重试应用';
  if(!mutationStarted&&!Object.keys(p.bindingIds).length&&!Object.keys(p.intents||{}).length)st.pending=null;
  else{st.pending.lease=0;st.pending.autoContinue=false;}
  if(st.sites[id])st.sites[id].lastError=job.message;
 }
 if(!deferred)job.finishedAt=now();
 st.jobs=[job,...st.jobs.filter((x:any)=>x.id!==job.id)].slice(0,50);await save(env,st);return job;
}
async function backupText(r:Request){let form=await r.formData();let file=form.get('file');if(!file||typeof file==='string'||file.size>1024*1024)throw Error('请选择1MiB以内配置备份');return file.text();}
function completeRestore(st:any,task:any) {
  if(task.drafts){st.sites=task.drafts;st.providers=task.desiredProviders;}
  task.state='completed';task.message='恢复应用完成';task.lease=0;
}
export async function resumeRestore(env:Env) {
  let st=await state(env),task=st.restoreTask;
  if(!task||['completed','cancelled'].includes(task.state)||task.lease>Date.now()) return;
  if(task.sourceMode!=='cloudflare'&&task.state!=='pending') return;
  const taskID=task.id,token=random();
  task.lease=Date.now()+300000;task.token=token;
  try{await save(env,st);}catch{return;}
  try{
    st=await state(env);task=st.restoreTask;
    if(task?.id!==taskID||task.token!==token) return;
    const remove=!!task.detachRemaining?.length;
    const queue=remove?task.detachRemaining:task.remaining;
    if(!queue.length){completeRestore(st,task);await save(env,st);return;}
    if(st.pending?.lease>Date.now()) return;
    const id=queue[0];
    // A removal is durable before its task cursor. If the request stopped in
    // that gap, there is no owned route left to delete and the step is done.
    const removed=remove&&!st.applied[id]&&!st.pending&&task.removeIDs?.includes(id);
    const job=removed?{state:'succeeded',message:''}:await runApply(env,st,id,remove,remove?st.applied[id]:task.snapshots?.[id],token);
    st=await state(env);task=st.restoreTask;
    if(task?.id!==taskID||task.token!==token) return;
    const currentQueue=remove?task.detachRemaining:task.remaining;
    if(currentQueue?.[0]!==id) return;
    if(job.state!=='succeeded'){
      task.state='failed';task.message=job.message;task.lease=0;await save(env,st);return;
    }
    if(task.drafts?.[id]) st.sites[id]=task.drafts[id];
    currentQueue.shift();
    if(!task.detachRemaining?.length&&!task.remaining.length) completeRestore(st,task);
    else{task.state='pending';task.message=task.detachRemaining?.length?'正在移除待替换的域名绑定':'继续恢复线上快照';}
    await save(env,st);
  }catch{
    st=await state(env);task=st.restoreTask;
    if(task?.id===taskID&&task.token===token){task.state='failed';task.message='站点恢复失败，请查看任务后重试';await save(env,st);}
  }finally{
    st=await state(env);task=st.restoreTask;
    if(task?.id===taskID&&task.token===token){task.lease=0;await save(env,st);}
  }
}
export async function cancelRestore(env:Env,st:any) {
  const task=st.restoreTask;
  if(!task) throw Error('没有待恢复任务');
  if(task.lease>Date.now()||st.pending) throw new RestoreConflictError('请等待当前域名操作完成或重试协调后停止恢复');
  if(['completed','cancelled'].includes(task.state)) return task;
  // Keep completed progress visible and editable. No external binding is
  // changed by cancellation and the encrypted pre-restore copy is retained.
  const visibleSites:any=Object.fromEntries(Object.entries(st.applied).map(([id,site])=>[id,{...(site as any),status:'applied',lastError:''}]));
  for(const [id,site] of Object.entries(st.sites)){
    // An interrupted domain swap can leave target drafts conflicting with the
    // still-live sites. Keep live sites first; the full target remains in task.drafts.
    try{validateSite(task.sourceMode==='cloudflare'?site:{...(site as any),upstream:'https://migration-placeholder.example.net'},env,{...st,sites:visibleSites});}
    catch{continue;}
    visibleSites[id]=site;
  }
  st.sites=visibleSites;
  task.state='cancelled';task.message='已停止恢复，保留当前已应用进度';task.lease=0;task.token='';
  await save(env,st);return task;
}
export default {async scheduled(_controller:any,env:Env){await schema(env);await env.DB.batch([env.DB.prepare('DELETE FROM sessions WHERE expires<?').bind(Date.now()),env.DB.prepare('DELETE FROM attempts WHERE expires<?').bind(Date.now())]);const current=await state(env);if(restoreBlocksWrites(current)){await resumeRestore(env);return;}if(current.pending?.kind==='migrationApply'&&current.pending.autoContinue&&current.pending.lease<=Date.now()){await runApply(env,current,current.pending.siteId);return;}await scheduled(env);},async fetch(r:Request,env:Env):Promise<Response>{try{let u=new URL(r.url);if(!env.MANAGEMENT_HOST||!env.APP_KEY||!env.ADMIN_KEY||env.ADMIN_KEY.length<43)return fail('部署配置尚未完成：请设置管理域名及高熵访问密钥、加密密钥Secrets',503);if(u.hostname!==env.MANAGEMENT_HOST){let st;try{st=await state(env);}catch{return new Response('Not found',{status:404});}let site:any=Object.values(st.applied).find((x:any)=>x.enabled&&x.domains.includes(u.hostname));if(!site&&st.pending?.kind==='migrationApply'&&st.pending.bindingIds?.[u.hostname])site=st.pending.site;return site?await proxy(r,site,env):new Response('Not found',{status:404});}await schema(env);let st=await state(env);if(!u.pathname.startsWith('/api/'))return env.ASSETS.fetch(r);let route=u.pathname.slice(4),method=r.method;let sess=await session(r,env,st);if(route==='/session')return json({initialized:true,authenticated:!!sess,csrfToken:sess?.csrf||'',username:'admin',version:'0.3.1',executionMode:'cloudflare',authMode:'access-key'});if(method!=='GET'&&r.headers.get('Origin')!==u.origin)return fail('请求来源不匹配',403);if(route==='/login'&&method==='POST'){let b=await body(r);let ip=await digest(r.headers.get('CF-Connecting-IP')||'local');let key='login:'+ip;await env.DB.prepare('INSERT INTO attempts(id,count,expires) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=CASE WHEN expires<? THEN 1 ELSE count+1 END,expires=CASE WHEN expires<? THEN excluded.expires ELSE expires END').bind(key,Date.now()+600000,Date.now(),Date.now()).run();let attempt:any=await env.DB.prepare('SELECT count FROM attempts WHERE id=?').bind(key).first();if(attempt.count>10)return fail('尝试次数过多，请10分钟后再试',429);await env.DB.batch([env.DB.prepare('DELETE FROM sessions WHERE expires<?').bind(Date.now()),env.DB.prepare('DELETE FROM attempts WHERE expires<?').bind(Date.now())]);let expected=st.adminHash||await digest(env.ADMIN_KEY);if(b.username!=='admin'||await digest(String(b.password||''))!==expected)return fail('管理员访问密钥不正确',401);let id=random(),csrf=random();await env.DB.prepare('INSERT INTO sessions VALUES(?,?,?,?)').bind(await digest(id),csrf,await epoch(env,st),Date.now()+28800000).run();return json({authenticated:true,csrfToken:csrf,username:'admin',executionMode:'cloudflare'},200,{'Set-Cookie':cookie(id)});}if(!sess)return fail('请先登录',401);if(method!=='GET'&&r.headers.get('X-CSRF-Token')!==sess.csrf)return fail('会话校验失败',403);
const featureResponse=await handleFeatures(r,env,st,{body,mutable,runApply,resumeRestore});if(featureResponse)return featureResponse;
const storageResponse=await handleStorage(r,env,st,sess);if(storageResponse)return storageResponse;
if(route==='/logout'){await env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(await digest(sess.id)).run();return json({ok:true},200,{'Set-Cookie':cookie('')+'; Max-Age=0'});}if(route==='/password'){mutable(st);let b=await body(r);if(await digest(String(b.currentPassword||''))!==(st.adminHash||await digest(env.ADMIN_KEY)))throw Error('当前访问密钥不正确');if(!/^[A-Za-z0-9_-]{43,}$/.test(b.newPassword||''))throw Error('请输入至少32随机字节生成的访问密钥（43位base64url），不支持短密码');st.adminHash=await digest(b.newPassword);st.epoch++;await save(env,st);return json({ok:true});}
if(route==='/provider-catalog')return json(catalog);if(route==='/status')return json({version:'0.3.1',executionMode:'cloudflare',managementDomain:env.MANAGEMENT_HOST,caddy:{available:true,state:'cloudflare',message:'Cloudflare边缘网关，证书由平台托管'},siteCount:Object.keys(st.sites).length,appliedCount:Object.keys(st.applied).length,dnsProviderCount:Object.keys(st.providers).length,capabilities:{cloudflare:true,portableBackup:true,webRestore:true},pending:st.pending?{siteId:st.pending.siteId,lease:st.pending.lease}:null,restoreTask:st.restoreTask||null});if(route==='/diagnostics')return json({checks:[{name:'运行方式',status:'ok',message:'Cloudflare Workers + D1；受免费账户额度约束'},{name:'域名绑定凭据',status:env.CF_API_TOKEN&&env.CF_ACCOUNT_ID?'ok':'warning',message:env.CF_API_TOKEN?'已配置（未测试写权限）':'请设置CF_API_TOKEN及CF_ACCOUNT_ID'},{name:'未完成任务',status:st.pending?'warning':'ok',message:st.pending?'请重试对应站点应用协调域名绑定':'无'}]});
let match=route.match(/^\/providers(?:\/([^/]+))?(?:\/(test))?$/);if(match){let id=match[1];if(method==='GET')return json(Object.values(st.providers).map(publicProvider));if(match[2]){let p=st.providers[id];if(!p)throw Error('连接不存在');return json(await makeDNSClient({...p,credentials:await open(env,p.encrypted)}).test());}mutable(st);if(method==='DELETE'){if(referenced(st,id))throw Error('连接仍被站点引用');delete st.providers[id];await save(env,st);return json({ok:true});}let b=await body(r),old=st.providers[id];let cat=catalog.providers.find(x=>x.id===b.type);if(!cat||!b.name||!b.zone)throw Error('服务商、名称和区域必填');if(old&&referenced(st,id)&&(b.type!==old.type||b.zone!==old.zone||b.zoneId!==old.zoneId))throw Error('连接仍被站点引用，不能改变区域');if(!old&&!b.credentials)throw Error('凭据必填');if(b.credentials)for(let f of cat.fields)if(f.required&&!b.credentials[f.key])throw Error(f.label+'必填');id=id||random();st.providers[id]={id,name:b.name,type:b.type,zone:b.zone,zoneId:b.zoneId||'',encrypted:b.credentials?await seal(env,b.credentials):old.encrypted,updatedAt:now()};await save(env,st);return json(publicProvider(st.providers[id]));}
match=route.match(/^\/sites(?:\/([^/]+))?(?:\/(apply|check))?$/);if(match){let id=match[1];if(method==='GET')return json(Object.values(st.sites).map((site:any)=>({...safeSite(site),migrationUndoAvailable:st.migrations?.[site.id]?.state==='applied'&&st.migrations?.[site.id]?.sourceAccount===env.CF_ACCOUNT_ID})));if(match[2]==='apply'||method==='DELETE')return json(await runApply(env,st,id,method==='DELETE'),202);if(match[2]==='check'){if(method!=='POST')return fail('仅支持POST',405);return json(await checkSite(env,st,id));}mutable(st);let b=await body(r);id=id||random();let s=normalizeSite({...b,id,status:'draft',tlsStatus:'unchecked',lastError:'',updatedAt:now()});validateSite(s,env,st);st.sites[id]=s;await save(env,st);return json(safeSite(s));}
if(route==='/logging'){if(method!=='GET')return fail('仅支持GET',405);return json({mode:'cloudflare',systemLogMaxBytes:0,systemLogRetentionDays:0,taskLimit:50,taskCount:st.jobs.length,detailedPlatformLogs:false});}if(route==='/jobs/clear'){if(method!=='POST')return fail('仅支持POST',405);mutable(st);st.jobs=st.jobs.filter((job:any)=>!['succeeded','failed','cancelled'].includes(job.state));await save(env,st);return json({ok:true});}if(route==='/jobs')return json(st.jobs);if(route.startsWith('/jobs/'))return json(st.jobs.find((j:any)=>j.id===route.slice(6))||null);
if(route==='/backup'&&method==='GET'){return new Response(JSON.stringify(await (u.searchParams.get("portable")==="1"?exportPortable:exportNativeBackup)(env,st),null,2),{headers:{'Content-Type':'application/json','Content-Disposition':'attachment; filename="'+(u.searchParams.get('portable')==='1'?'https-assistant-portable':'https-assistant-cloudflare')+'.json"','Cache-Control':'no-store'}});}if(route==='/backup/restore/resume'||route==='/backup/restore/apply'||route==='/backup/restore/cancel'){if(method!=='POST')return fail('仅支持POST',405);if(!st.restoreTask)throw Error('没有待恢复任务');if(route.endsWith('/cancel'))return json(await cancelRestore(env,st));if(st.restoreTask.lease>Date.now())return fail('恢复正在执行',409);if((route.endsWith('/apply')||st.restoreTask.sourceMode==='portable'&&st.restoreTask.state==='failed')&&st.restoreTask.state!=='cancelled'&&st.restoreTask.state!=='completed'){st.restoreTask.state='pending';await save(env,st);}await resumeRestore(env);return json((await state(env)).restoreTask);}if(route==='/backup/inspect'){let text=await backupText(r);let {v,hash}=await inspectPortable(env,text);return json({format:v.format,createdAt:v.createdAt,sourceMode:v.sourceMode,siteCount:v.sites.length,providerCount:v.providers.length,containsSecrets:true,checksum:hash,restoreMode:v.format==='https-assistant-cloudflare-v1'?'restore':'draft',message:'同模式恢复备份中的线上快照并保留草稿；迁移格式导入草稿。完整恢复会移除备份后新增的本工具站点；迁移导入保留现状，自动计划暂停。'});}if(route==='/backup/restore'){mutable(st);await restorePortable(env,st,await backupText(r),r.headers.get('X-Backup-Checksum')||'');await resumeRestore(env);return json((await state(env)).restoreTask);}return fail('接口不存在',404);
}catch(e){return fail(e instanceof Error?e.message:'操作失败',e instanceof RestoreConflictError?409:400);}}};
