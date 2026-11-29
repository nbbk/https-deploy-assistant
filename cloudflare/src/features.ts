import type {Env} from './store.ts';
import {validateSite,normalizeSite,save,random,open,digest,state,restoreBlocksWrites} from './store.ts';
import {previewMigration,beginMigration,undoMigration} from './migration.ts';
import {listCertificates,retryCertificate} from './certificates.ts';
import {inspectPortable,restorePortable} from './portable.ts';
const json=(data:any,status=200)=>new Response(JSON.stringify({data}),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
export async function testUpstream(url:string){try{const r=await fetch(url,{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(8000)});await r.body?.cancel();return {url,ok:r.status<500,message:'上游响应HTTP '+r.status};}catch{return {url,ok:false,message:'上游连接失败或超时，请检查HTTPS地址与源站'};}}
export async function checkSite(env:Env,st:any,id:string){
 const site=st.applied[id];if(!site?.enabled)throw Error('站点未启用应用');
 const results=[];for(const d of site.domains)results.push(await testUpstream('https://'+d+'/'));
 const ok=results.every(x=>x.ok);
 return {dns:{ok,message:'公开域名HTTPS连通检查，不代表全部DNS记录已验证'},tls:{ok,message:ok?'HTTPS公开入口响应可用，具体有效期请查看证书页面':'HTTPS入口未正常响应，检查证书及源站'},upstream:{ok,message:results.map(x=>x.message).join('；')},warnings:[],results};
}
export async function previewSite(env:Env,st:any,site:any){
 try{validateSite(normalizeSite({...site,id:site.id||'preview'}),env,st);}catch(e){return {valid:false,upstreams:[],warnings:[e instanceof Error?e.message:'站点配置无效']};}
 const urls=Array.from(new Set<string>([site.upstream,...(site.routes||[]).filter((x:any)=>x.enabled).map((x:any)=>x.upstream)]));
 const upstreams=[];for(const url of urls)upstreams.push(await testUpstream(url));
 return {valid:true,upstreams,warnings:upstreams.some(x=>!x.ok)?['配置有效，但上游检查有失败项；确认源站可以正常访问后再应用']:[]};
}
function cleanCopy(source:any,id:string,name:string,domains:string[]){return {id,name,domains,template:source.template,upstream:source.upstream,routes:structuredClone(source.routes||[]),providerId:source.providerId||'',ipv4:source.ipv4||'',ipv6:source.ipv6||'',streaming:!!source.streaming,enabled:false,status:'draft',tlsStatus:'unchecked',lastError:'',updatedAt:new Date().toISOString()};}
export async function recoveryText(env:Env,st:any){if(!st.recoveryBefore)throw Error('还没有恢复前副本');return JSON.stringify(await open(env,st.recoveryBefore),null,2);}
export async function handleFeatures(r:Request,env:Env,st:any,ops:any):Promise<Response|null>{
 const route=new URL(r.url).pathname.slice(4),method=r.method;
 if(route==='/sites/preview'){if(method!=='POST')throw Error('仅支持POST');return json(await previewSite(env,st,(await ops.body(r)).site));}
 if(route==='/sites/save-apply'){
  if(method!=='POST')throw Error('仅支持POST');ops.mutable(st);let site=(await ops.body(r)).site;site=normalizeSite({...site,id:site.id||random(),status:'draft',lastError:'',tlsStatus:'unchecked',updatedAt:new Date().toISOString()});validateSite(site,env,st);st.sites[site.id]=site;await save(env,st);return json(await ops.runApply(env,st,site.id),202);
 }
 if(route==='/sites/batch-check'){
  if(method!=='POST')throw Error('仅支持POST');ops.mutable(st);const b=await ops.body(r);if(!Array.isArray(b.ids)||b.ids.length<1||b.ids.length>5)throw Error('每批请选择1至5个站点');
  const results=[];for(const id of [...new Set<string>(b.ids)]){try{const checks=await checkSite(env,st,id);results.push({siteId:id,ok:checks.tls.ok,checks});}catch(e){results.push({siteId:id,ok:false,message:e instanceof Error?e.message:'检查失败'});}}
  const stamp=new Date().toISOString();const job={id:random(),state:results.every(x=>x.ok)?'succeeded':'failed',stage:'batch-check',message:'批量检查完成',createdAt:stamp,finishedAt:stamp,results};st.jobs=[job,...st.jobs].slice(0,50);await save(env,st);return json({results,job});
 }
 let m=route.match(/^\/sites\/([^/]+)\/migration\/(preview|confirm|undo)$/);
 if(m){
  if(method!=='POST')throw Error('仅支持POST');const id=m[1];
  if(m[2]==='preview')return json(await previewMigration(env,st,id));
  if(m[2]==='undo'){
   if(restoreBlocksWrites(st)||st.backupLease?.until>Date.now())throw Error('恢复或备份正在执行');
   const b=await ops.body(r);if(b.confirm!==true)throw Error('请确认撤回迁入');return json(await undoMigration(env,st,id));
  }
  ops.mutable(st);const b=await ops.body(r);if(b.confirm!==true||!b.token)throw Error('请先预览并确认迁入');await beginMigration(env,st,id,b.token);
  const job=await ops.runApply(env,st,id);return json({ok:job.state!=='failed',message:job.message,job});
 }
 m=route.match(/^\/sites\/([^/]+)\/(pause|resume|copy|upstream)$/);
 if(m){
  if(method!=='POST')throw Error('仅支持POST');ops.mutable(st);const id=m[1],action=m[2],site=st.sites[id];if(!site)throw Error('站点不存在');
  if(action==='copy'){const b=await ops.body(r),copy=cleanCopy(site,random(),b.name,b.domains);validateSite(copy,env,st);st.sites[copy.id]=copy;await save(env,st);return json(copy);}
  const next={...site,enabled:action==='pause'?false:action==='resume'?true:site.enabled,updatedAt:new Date().toISOString()};
  if(action==='upstream')next.upstream=(await ops.body(r)).upstream;
  validateSite(next,env,st);st.sites[id]=next;await save(env,st);return json(await ops.runApply(env,st,id),202);
 }
 if(route==='/certificates'){if(method!=='GET')throw Error('仅支持GET');return json(await listCertificates(env,st));}
 m=route.match(/^\/certificates\/([^/]+)\/retry$/);
 if(m){if(method!=='POST')throw Error('仅支持POST');ops.mutable(st);return json(await retryCertificate(env,st,m[1]),202);}
 if(route.startsWith('/backup/recovery-before')){
  const suffix=route.slice('/backup/recovery-before'.length);
  if(!suffix){if(method!=='GET')throw Error('仅支持GET');if(!st.recoveryBefore)return json({available:false});const text=await recoveryText(env,st),v=JSON.parse(text);return json({available:true,createdAt:v.createdAt,size:new TextEncoder().encode(text).length,includesSecrets:true});}
  if(suffix==='/download'){if(method!=='GET')throw Error('仅支持GET');return new Response(await recoveryText(env,st),{headers:{'Content-Type':'application/json','Cache-Control':'no-store','Content-Disposition':'attachment; filename="https-assistant-before-restore.json"'}});}
  if(suffix==='/inspect'){if(method!=='POST')throw Error('仅支持POST');const {v,hash}=await inspectPortable(env,await recoveryText(env,st));return json({format:v.format,createdAt:v.createdAt,sourceMode:v.sourceMode,siteCount:v.sites.length,providerCount:v.providers.length,containsSecrets:true,checksum:hash,restoreMode:'restore',message:'回退将恢复此副本中的线上站点和草稿，并生成本次回退前的副本'});}
  if(suffix==='/restore'){if(method!=='POST')throw Error('仅支持POST');ops.mutable(st);const b=await ops.body(r),text=await recoveryText(env,st);if(b.confirm!==true)throw Error('请确认回退');await restorePortable(env,st,text,b.checksum||'');await ops.resumeRestore(env);return json((await state(env)).restoreTask);}
 }
 return null;
}