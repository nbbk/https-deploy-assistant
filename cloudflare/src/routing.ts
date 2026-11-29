import type {Env} from './store.ts';
export function validateUpstream(value:string,site:any,env:Env,st:any) {
  let u:URL;try{u=new URL(value);}catch{throw Error('上游地址无效');}
  if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/'||!u.hostname.includes('.')||/^\d+[.]/.test(u.hostname)||u.hostname.includes(':')||/(^|\.)(localhost|local|internal|test|invalid)$/.test(u.hostname)||u.hostname===env.MANAGEMENT_HOST||site.domains.includes(u.hostname)||Object.values(st.applied||{}).some((v:any)=>v.domains.includes(u.hostname)))throw Error('Cloudflare版上游须为独立公网HTTPS域名；内网服务请配置Tunnel');
}
export function validateRoutes(site:any,env:Env,st:any,portable=false){
  if(site.routes===undefined)return;
  if(!Array.isArray(site.routes)||site.routes.length>20)throw Error('每个站点最多20条路径规则');
  const ids=new Set<string>();
  for(const route of site.routes){
    if(!route||typeof route.id!=='string'||!route.id||ids.has(route.id))throw Error('路径规则ID无效或重复');ids.add(route.id);
    if(typeof route.pathPrefix!=='string'||!/^\/(?:[A-Za-z0-9._~!$&'()+,;=:@/-]*)$/.test(route.pathPrefix)||route.pathPrefix.includes('//')||route.pathPrefix.split('/').some((p:string)=>p==='.'||p==='..')||(route.pathPrefix.length>1&&route.pathPrefix.endsWith('/')))throw Error('路径前缀须以/开头，不含查询、编码或末尾斜线');
    if(typeof route.enabled!=='boolean'||typeof route.stripPrefix!=='boolean')throw Error('路径启用和去除前缀须为布尔值');
    if(portable){let u=new URL(route.upstream);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('迁移路径上游无效');}
    else validateUpstream(route.upstream,site,env,st);
  }
}
export function routeTarget(site:any,pathname:string){
  let selected:any;
  for(const r of site.routes||[]){if(!r.enabled)continue;const p=r.pathPrefix;if((p==='/'||pathname===p||pathname.startsWith(p+'/'))&&(!selected||p.length>selected.pathPrefix.length))selected=r;}
  const path=selected?.stripPrefix&&selected.pathPrefix!=='/'?(pathname.slice(selected.pathPrefix.length)||'/'):pathname;
  return {upstream:selected?.upstream||site.upstream,pathname:path};
}