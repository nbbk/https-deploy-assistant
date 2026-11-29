import type {Env} from './store.ts';
import {random,save} from './store.ts';
import {cf,bindings} from './gateway.ts';
export function coversHost(pattern:string,hostname:string){return pattern===hostname||(pattern.startsWith('*.')&&hostname.endsWith(pattern.slice(1))&&hostname.split('.').length===pattern.split('.').length);}
export function certificateView(siteId:string,domain:string,packs:any[],checkedAt:string){
 const relevant=packs.filter(p=>p.environment!=='staging'&&[...(p.hosts||[]),...(p.certificates||[]).flatMap((c:any)=>c.hosts||[])].some(h=>coversHost(h,domain)));
 const active=relevant.flatMap(p=>(p.certificates||[]).filter((c:any)=>c.status==='active'&&c.hosts?.some((h:string)=>coversHost(h,domain))));
 const dates=active.map((c:any)=>Date.parse(c.expires_on)).filter(Number.isFinite).sort((a:number,b:number)=>a-b);
 const expiresAt=dates.length?new Date(dates[0]).toISOString():null;
 const nowMs=Date.now();const daysRemaining=dates.length?Math.ceil((dates[0]-nowMs)/86400000):null;
 const retryable=relevant.some(p=>p.type==='advanced'&&p.status==='validation_timed_out');
 let status=active.length?'active':retryable?'failed':relevant.length?'pending':'unknown';if(dates.length&&dates[0]<=nowMs)status='expired';
 return {siteId,domain,status,expiresAt,daysRemaining,checkedAt,managed:true,autoRenew:true,manualRenewSupported:false,manualRenewReason:'Cloudflare托管证书由平台自动续期；未提供安全的通用提前续期API，不能用删除健康证书代替续期',dashboardUrl:'https://dash.cloudflare.com/',retryable,issuer:active[0]?.issuer||'',message:expiresAt?'到期时间来自Cloudflare证书API；自动续期由Cloudflare管理':relevant.length?'Cloudflare正在管理此证书，尚未返回可确认的有效期':'Cloudflare未返回匹配域名的证书，不能据此推断到期时间'};
}
// Shared per-request page budget leaves room for auth, bindings and D1 calls.
export async function certificatePacks(env:Env,zoneId:string,budget:{left:number}){
 const packs:any[]=[];let page=1;
 while(budget.left>0){
  budget.left--;
  const response=await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/ssl/certificate_packs?status=all&deploy=production&page=${page}&per_page=50`,{headers:{Authorization:'Bearer '+env.CF_API_TOKEN},redirect:'error',signal:AbortSignal.timeout(15000)});
  const body:any=await response.json();
  if(!response.ok||!body.success||!Array.isArray(body.result))throw Error('Cloudflare证书查询失败：'+(body.errors?.map((e:any)=>e.code).join(',')||response.status));
  packs.push(...body.result);
  const pages=Number(body.result_info?.total_pages),total=Number(body.result_info?.total_count);
  const complete=Number.isFinite(pages)&&pages>=0?page>=pages:Number.isFinite(total)&&total>=0?page*50>=total:body.result.length<50;
  if(complete)return {packs,complete:true};page++;
 }
 return {packs,complete:false};
}
export async function listCertificates(env:Env,st:any){
 const checkedAt=new Date().toISOString();let live:any[]=[];let bindingError='';
 try{if(Object.values(st.applied).some((s:any)=>s.enabled))live=await bindings(env);}catch(e){bindingError=e instanceof Error?e.message:'无法读取域名绑定';}
 const budget={left:35};const cache=new Map<string,{packs:any[],complete:boolean,error:string}>();const result:any[]=[];
 const ids=new Set([...Object.keys(st.applied),...Object.keys(st.sites)]);
 for(const id of ids){
  const applied=st.applied[id],draft=st.sites[id];
  const domains=new Set<string>([...(applied?.domains||[]),...(draft?.domains||[])]);
  for(const domain of domains){
   const inApplied=!!applied?.domains.includes(domain),inDraft=!!draft?.domains.includes(domain);
   const serving=inApplied&&!!applied.enabled;
   const source=inApplied?(inDraft?'both':'applied'):'draft';
   const meta={source,applied:serving,draft:inDraft};
   const binding=serving?live.find(x=>x.hostname===domain&&x.service===env.WORKER_NAME&&applied.bindings?.[domain]===x.id):null;
   if(!binding){
    result.push({...certificateView(id,domain,[],checkedAt),...meta,status:serving?'unknown':'inactive',message:serving?(bindingError||'没有找到当前工具已记录的域名绑定'):(inApplied?'线上站点已暂停':'草稿域名尚未应用，不代表当前线上证书状态')});continue;
   }
   if(!cache.has(binding.zone_id)){

    try{cache.set(binding.zone_id,{...await certificatePacks(env,binding.zone_id,budget),error:''});}
    catch(e){cache.set(binding.zone_id,{packs:[],complete:false,error:'无法读取证书元信息，请确认令牌包含本区域 SSL and Certificates Read；'+(e instanceof Error?e.message:'读取失败')});}
   }
   const data=cache.get(binding.zone_id)!,view={...certificateView(id,domain,data.packs,checkedAt),...meta};
   if(!data.complete)view.message+='；本次证书列表未完整读取，请到Cloudflare控制台核对其余证书';if(data.error)view.message=data.error;result.push({...view,incomplete:!data.complete});
  }
 }
 return result;
}
// Only the documented retry of an already failed advanced validation is used.
// No certificate ordering/deletion and no paid ACM activation happens here.
export async function retryCertificate(env:Env,st:any,id:string){
 const site=st.applied[id];if(!site?.enabled)throw Error('请先应用并启用站点');
 const live=await bindings(env),budget={left:35},cache=new Map<string,{packs:any[],complete:boolean}>();
 let count=0,incomplete=false;const retried=new Set<string>();
 for(const domain of site.domains){
  const binding=live.find(x=>x.id===site.bindings?.[domain]&&x.hostname===domain&&x.service===env.WORKER_NAME);if(!binding)continue;
  if(!cache.has(binding.zone_id))cache.set(binding.zone_id,await certificatePacks(env,binding.zone_id,budget));
  const data=cache.get(binding.zone_id)!;
  if(!data.complete){incomplete=true;continue;}
  for(const pack of data.packs){
   if(pack.type!=='advanced'||pack.status!=='validation_timed_out'||!pack.hosts?.some((h:string)=>coversHost(h,domain))||retried.has(pack.id))continue;
   if(budget.left<=0){incomplete=true;break;}budget.left--;
   await cf(env,`/zones/${binding.zone_id}/ssl/certificate_packs/${pack.id}`,'PATCH',{});retried.add(pack.id);count++;
  }
 }
 const message=incomplete?`本次证书列表或重试未完整处理；已请求重试${count}项，请到Cloudflare控制台核对剩余项`:count?'已请求重试超时的证书验证，请稍后刷新证书状态':'没有可通过API重试的超时验证；请在Cloudflare SSL/TLS控制台检查，不会重建健康证书';
 const job={id:random(),siteId:id,state:count&&!incomplete?'succeeded':'failed',stage:'certificate',message,incomplete,createdAt:new Date().toISOString(),finishedAt:new Date().toISOString()};
 st.jobs=[job,...st.jobs].slice(0,50);await save(env,st);return job;
}