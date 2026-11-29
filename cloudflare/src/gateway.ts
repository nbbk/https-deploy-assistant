import {routeTarget} from './routing.ts';
import type {Env} from './store.ts';
export async function cf(env:Env,path:string,method='GET',body?:any){let r=await fetch('https://api.cloudflare.com/client/v4'+path,{method,headers:{Authorization:'Bearer '+env.CF_API_TOKEN,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)});let v:any=await r.json();if(!r.ok||!v.success)throw Error('Cloudflare操作失败：'+(v.errors?.map((e:any)=>e.code).join(',')||r.status));return v.result;}
export async function bindings(env:Env){return cf(env,`/accounts/${env.CF_ACCOUNT_ID}/workers/domains`);}
export async function prepareAttach(env:Env,hostname:string){let list=await bindings(env);if(list.some((x:any)=>x.hostname===hostname))throw Error('域名已有Worker绑定，不自动接管');let labels=hostname.split('.'),zone:any;for(let i=0;i<labels.length-1;i++){let z=await cf(env,'/zones?name='+encodeURIComponent(labels.slice(i).join('.'))+'&account.id='+encodeURIComponent(env.CF_ACCOUNT_ID));if(z.length){zone=z[0];break;}}if(!zone||zone.status!=='active')throw Error('Cloudflare版业务域名必须在本账户有效托管区域');let records=await cf(env,`/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`);if(records.length)throw Error('域名已有DNS记录，请选择未占用子域名');return zone.id;}
export async function attach(env:Env,hostname:string,zoneID:string){let list=await bindings(env);let existing=list.find((x:any)=>x.hostname===hostname);if(existing){if(existing.service===env.WORKER_NAME&&existing.zone_id===zoneID)return existing.id;throw Error('域名归属已改变，未接管');}return (await cf(env,`/accounts/${env.CF_ACCOUNT_ID}/workers/domains`,'PUT',{hostname,zone_id:zoneID,service:env.WORKER_NAME,environment:'production'})).id;}
export async function detach(env:Env,hostname:string,id:string){let v=(await bindings(env)).find((x:any)=>x.id===id);if(!v)return;if(v.hostname!==hostname||v.service!==env.WORKER_NAME)throw Error('绑定归属已改变，未删除');await cf(env,`/accounts/${env.CF_ACCOUNT_ID}/workers/domains/${id}`,'DELETE');}
function yogaPathAllowed(pathname:string){
 let path:string;try{path=decodeURIComponent(pathname);}catch{return false;}
 return !/(^|\/)\.|^\/(backups|storage|fpm-status|fpm-ping)(\/|$)|^\/uploads\/\.deleted-studio-assets/.test(path);
}
export async function proxy(request:Request,site:any,env:Env){
 const url=new URL(request.url),target=routeTarget(site,url.pathname);
 if(site.template==='yoga'){
  // Both the public URI and the rewritten origin URI must respect Yoga's private paths.
  if(!yogaPathAllowed(url.pathname)||!yogaPathAllowed(target.pathname))return new Response('Not found',{status:404});
  if(target.pathname==='/admin'){url.pathname+='/';return Response.redirect(url.toString(),308);}
  if(Number(request.headers.get('content-length')||0)>24*1024*1024)return new Response('请求体超过24MiB',{status:413});
 }
 const origin=new URL(target.upstream);origin.pathname=target.pathname;origin.search=url.search;
 const headers=new Headers(request.headers);headers.delete('cookie');
 const cookie=request.headers.get('cookie');if(cookie)headers.set('cookie',cookie.split(';').filter(x=>!x.trim().startsWith('ha_session=')).join(';'));
 headers.delete('x-forwarded-for');headers.set('X-Forwarded-Proto','https');headers.set('X-Forwarded-Host',url.hostname);headers.set('X-Forwarded-For',request.headers.get('CF-Connecting-IP')||'');
 return fetch(new Request(origin.toString(),{method:request.method,headers,body:['GET','HEAD'].includes(request.method)?undefined:request.body,redirect:'manual'}));
}