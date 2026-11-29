import {cf,bindings,detach} from './gateway.ts';
import {seal,open,digest,save,random} from './store.ts';
import type {Env} from './store.ts';
const now=()=>new Date().toISOString();
export function recordBody(record:any){const out:any={};for(const k of ['type','name','content','ttl','proxied','priority','comment','tags','settings'])if(record[k]!==undefined)out[k]=record[k];return out;}
const stable=(v:any):string=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
const sameRecord=(a:any,b:any)=>stable(recordBody(a))===stable(recordBody(b));
const siteStamp=(site:any)=>stable({id:site.id,domains:site.domains,upstream:site.upstream,routes:site.routes||[],template:site.template,enabled:site.enabled});
export async function findZone(env:Env,hostname:string){
 const labels=hostname.split('.');for(let i=0;i<labels.length-1;i++){const z=await cf(env,'/zones?name='+encodeURIComponent(labels.slice(i).join('.'))+'&account.id='+encodeURIComponent(env.CF_ACCOUNT_ID));if(z.length){if(z[0].status!=='active')throw Error('Cloudflare区域尚未生效');return z[0];}}
 throw Error('域名未在当前Cloudflare账户有效托管');
}
export async function dnsRecords(env:Env,zoneID:string,hostname:string){const all=await cf(env,`/zones/${zoneID}/dns_records?name=${encodeURIComponent(hostname)}&per_page=100`);return all.filter((x:any)=>x.name===hostname);}
export async function previewMigration(env:Env,st:any,id:string){
 const site=st.sites[id];if(!site)throw Error('请先保存站点草稿');
 if(st.applied[id]?.enabled)throw Error('站点已生效，无需迁入');
 const live=await bindings(env),domains:any={};let records:any[]=[];
 for(const hostname of site.domains){if(live.some((x:any)=>x.hostname===hostname))return {canMigrate:false,records:[],message:'域名已有Worker绑定，不自动接管',token:''};const zone=await findZone(env,hostname),items=await dnsRecords(env,zone.id,hostname);domains[hostname]={zoneId:zone.id,records:items};records.push(...items.map((x:any)=>({id:x.id,...recordBody(x)})));}
 const allowed=records.length>0&&records.length<=5&&records.every(x=>['A','AAAA','CNAME'].includes(x.type));
 if(!allowed)return {canMigrate:false,records,token:'',message:records.length?'仅支持合计最多5条普通A、AAAA或CNAME记录；其他记录请在DNS控制台调整':'域名没有旧DNS记录，直接应用即可'};
 return {canMigrate:true,records,token:await seal(env,{siteId:id,stamp:siteStamp(site),expiresAt:Date.now()+900000,domains}),message:'确认后将替换以上记录并应用站点；已保存的原记录可在迁入后撤回'};
}
export async function beginMigration(env:Env,st:any,id:string,token:string){
 const preview=await open(env,token);
 if(preview.siteId!==id||preview.expiresAt<Date.now()||preview.stamp!==siteStamp(st.sites[id]))throw Error('站点或预览已变化，请重新预览迁入');
 const live=await bindings(env);
 for(const [hostname,value] of Object.entries(preview.domains) as any){if(live.some((x:any)=>x.hostname===hostname))throw Error('域名已有Worker绑定，未接管');const records=await dnsRecords(env,value.zoneId,hostname);if(stable(records.map((x:any)=>({id:x.id,...recordBody(x)})).sort((a:any,b:any)=>a.id.localeCompare(b.id)))!==stable(value.records.map((x:any)=>({id:x.id,...recordBody(x)})).sort((a:any,b:any)=>a.id.localeCompare(b.id))))throw Error('DNS记录已变化，请重新预览确认');}
 st.sites[id].enabled=true;preview.stamp=siteStamp(st.sites[id]);st.migrations=st.migrations||{};
 st.migrations[id]={siteId:id,sourceAccount:env.CF_ACCOUNT_ID,stamp:preview.stamp,domains:preview.domains,state:'prepared',createdAt:now(),restoredIDs:{}};
 await save(env,st);
}
// The complete old records are durable before any DELETE. Every retry compares
// remaining records by ID+value; a lost DELETE response is reconciled by absence.
export async function prepareMigrationAttach(env:Env,st:any,id:string,hostname:string){
 const history=st.migrations?.[id],entry=history?.domains?.[hostname];
 if(!entry||!['prepared','applying'].includes(history.state))return null;
 if(history.stamp!==siteStamp(st.pending.site))throw Error('迁入站点已改变，请完成原任务后编辑');
 const owned=(await bindings(env)).find((x:any)=>x.hostname===hostname);
 if(owned){if(owned.service===env.WORKER_NAME&&owned.zone_id===entry.zoneId&&st.pending.intents?.[hostname])return entry.zoneId;throw Error('域名绑定归属已改变');}
 const current=await dnsRecords(env,entry.zoneId,hostname);
 if(current.some((x:any)=>!entry.records.some((old:any)=>old.id===x.id&&sameRecord(old,x))))throw Error('迁入期间DNS被修改，请恢复原记录或处理冲突后重试');
 history.state='applying';st.pending.intents[hostname]=entry.zoneId;await save(env,st);
 for(const record of current){await cf(env,`/zones/${entry.zoneId}/dns_records/${record.id}`,'DELETE');}
 return entry.zoneId;
}
export async function undoMigration(env:Env,st:any,id:string){
 if(!st.sites[id])throw Error('站点不存在');const h=st.migrations?.[id];if(!h||!['applied','undoing'].includes(h.state))throw Error('没有可撤回的迁入记录');if(h.sourceAccount!==env.CF_ACCOUNT_ID)throw Error('此历史来自其他账户，只供查看，不可撤回来源DNS');
 if(st.pending&&(st.pending.kind!=='migrationUndo'||st.pending.siteId!==id))throw Error('请先完成当前域名任务');
 if(st.pending?.lease>Date.now())throw Error('撤回正在执行');
 st.pending={kind:'migrationUndo',siteId:id,token:random(),lease:Date.now()+90000};h.state='undoing';await save(env,st);
 try{
  for(const [hostname,value] of Object.entries(h.domains) as any){
   if((await findZone(env,hostname)).id!==value.zoneId)throw Error('区域归属已变化，未修改DNS');const binding=(await bindings(env)).find((x:any)=>x.hostname===hostname);
   const recorded=st.applied[id]?.bindings?.[hostname];
   if(binding){if(binding.id!==recorded||binding.service!==env.WORKER_NAME)throw Error('域名已被其他绑定使用，未撤回');await detach(env,hostname,recorded);}
   const current=await dnsRecords(env,value.zoneId,hostname);
   if(current.some((x:any)=>!value.records.some((old:any)=>sameRecord(old,x))))throw Error('发现后来修改的DNS记录，未覆盖；请核对后重试撤回');
   for(const old of value.records){const found=current.find((x:any)=>sameRecord(old,x));if(found)continue;const created=await cf(env,`/zones/${value.zoneId}/dns_records`,'POST',recordBody(old));current.push(created);h.restoredIDs[old.id]=created.id;await save(env,st);}
  }
  // The previous website now owns DNS again; the assistant keeps an editable draft.
  delete st.applied[id];st.sites[id]={...st.sites[id],enabled:false,status:'draft',tlsStatus:'unchecked'};
  h.state='undone';h.finishedAt=now();st.pending=null;await save(env,st);
  return {ok:true,message:'已撤回本工具绑定并恢复迁入前DNS记录'};
 }catch(e){st.pending.lease=0;h.message=e instanceof Error?e.message:'撤回未完成';await save(env,st);throw e;}
}
export function validateMigrationHistory(history:any){
 if(!history||typeof history!=='object'||Array.isArray(history))throw Error('迁入历史格式无效');
 for(const [id,h] of Object.entries(history) as any){
  if(h.siteId!==id||typeof h.sourceAccount!=='string'||!h.domains||!['prepared','applying','applied','undoing','undone'].includes(h.state))throw Error('迁入历史无效');
  let count=0;
  for(const [hostname,entry] of Object.entries(h.domains) as any){
   if(!/^[a-z0-9.-]+$/.test(hostname)||!Array.isArray(entry.records)||!/^[-a-zA-Z0-9_]+$/.test(entry.zoneId))throw Error('迁入历史区域无效');
   for(const record of entry.records){count++;if(record.name!==hostname||!['A','AAAA','CNAME'].includes(record.type)||!/^[-a-zA-Z0-9_]+$/.test(record.id)||typeof record.content!=='string')throw Error('迁入历史DNS记录无效');}
  }
  if(count>5)throw Error('迁入历史记录过多');
 }
 return history;
}