import fs from 'node:fs';
import assert from 'node:assert/strict';
const base=process.env.SMOKE_URL||'http://127.0.0.1:18787';
const root=new URL('../../',import.meta.url);
const secret=fs.readFileSync(new URL('.dev.vars',root),'utf8').match(/^ADMIN_KEY=(.*)$/m)[1].trim();
let cookie='',csrf='',checks=[];
function check(v,name){assert.ok(v,name);checks.push(name);}
async function call(path,method='GET',body){const r=await fetch(base+'/api'+path,{method,headers:{Origin:base,Cookie:cookie,'X-CSRF-Token':csrf,...(body?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const v=await r.json();return {r,v,d:v.data};}
async function login(){const x=await call('/login','POST',{username:'admin',password:secret});assert.ok(x.r.ok);cookie=x.r.headers.get('set-cookie').split(';')[0];csrf=x.d.csrfToken;}
async function drain(){for(let n=0;n<8;n++){const s=await call('/status');if(s.d.restoreTask?.state==='completed')return;const r=await call('/backup/restore/resume','POST',{});assert.ok(r.r.ok,JSON.stringify(r.v));}throw Error('restore not completed');}
let x=await call('/backup/recovery-before/download');check(x.r.status===401,'recovery-before unauthenticated download blocked');
await login();check(!!cookie&&!!csrf,'real access-key session');
x=await call('/session');check(x.d.version==='0.3.2','API reports v0.3.2');
const suffix=Date.now().toString(36),s={name:'v3 smoke',domains:['smoke-'+suffix+'.example.com'],upstream:'https://example.com',template:'yoga',enabled:false,routes:[{id:'',pathPrefix:'/api',upstream:'https://api.example.net',enabled:true,stripPrefix:false}]};
x=await call('/sites','POST',s);check(x.r.ok&&x.d.routes[0].id,'saved route generates stable ID');const id=x.d.id;
x=await call('/sites/'+id+'/apply','POST',{});check(x.r.ok&&x.d.state==='succeeded','disabled draft applies without external DNS writes');
x=await call('/sites/'+id+'/copy','POST',{name:'copy',domains:['copy-'+suffix+'.example.com']});check(x.r.ok&&x.d.enabled===false&&x.d.status==='draft'&&!x.d.bindings,'copy creates only disabled draft');const copyID=x.d.id;
x=await call('/sites/'+id+'/upstream','POST',{upstream:'https://changed.example.net'});check(x.r.ok&&x.d.state==='succeeded','upstream shortcut applies preserved disabled state');
x=await call('/sites/preview','POST',{site:{...s,domains:['preview-'+suffix+'.example.com'],upstream:'https://127.0.0.1'}});check(x.r.ok&&x.d.valid===false,'preview rejects invalid private upstream without saving');
x=await call('/sites/batch-check','POST',{ids:[id,copyID]});check(x.r.ok&&x.d.results.length===2&&x.d.results.every(r=>!r.ok)&&x.d.job.state==='failed','batch records actual disabled-site failures');
x=await call('/sites/batch-check','POST',{ids:Array(6).fill(id)});check(x.r.status===400,'batch bound to five sites');
x=await call('/certificates');check(x.r.ok&&x.d.some(c=>c.siteId===id&&c.expiresAt===null&&c.manualRenewSupported===false&&c.autoRenew===true),'certificate unknown has no invented date or early-renew capability');
const backupResponse=await fetch(base+'/api/backup',{headers:{Cookie:cookie}}),backup=await backupResponse.text(),native=JSON.parse(backup);check(native.format==='https-assistant-cloudflare-v1'&&native.applied.some(a=>a.id===id&&a.routes.length===1),'native snapshot preserves applied routes');
const portableResponse=await fetch(base+'/api/backup?portable=1',{headers:{Cookie:cookie}}),portable=await portableResponse.json();check(portable.sites.some(a=>a.id===id&&a.routes.length===1),'portable snapshot preserves routes');
async function uploaded(path,checksum){const form=new FormData();form.append('file',new Blob([backup]),'v3.json');const r=await fetch(base+'/api'+path,{method:'POST',headers:{Origin:base,Cookie:cookie,'X-CSRF-Token':csrf,...(checksum?{'X-Backup-Checksum':checksum}:{})},body:form});return {r,v:await r.json()};}
let inspected=await uploaded('/backup/inspect');check(inspected.r.ok,'native inspection');let restored=await uploaded('/backup/restore',inspected.v.data.checksum);check(restored.r.ok,'native restore submitted');x=await call('/status');check(x.r.status===401,'restore invalidates old session');await login();await drain();check(true,'real D1 staged native restoration completes');
x=await call('/backup/recovery-before');check(x.r.ok&&x.d.available&&x.d.includesSecrets&&x.d.size>0,'pre-restore copy metadata visible');
const beforeResponse=await fetch(base+'/api/backup/recovery-before/download',{headers:{Cookie:cookie}}),before=await beforeResponse.text();check(beforeResponse.ok&&JSON.parse(before).format==='https-assistant-cloudflare-v1'&&beforeResponse.headers.get('cache-control')==='no-store','authenticated pre-restore native attachment');
x=await call('/backup/recovery-before/inspect','POST',{});check(x.r.ok&&x.d.restoreMode==='restore','pre-restore copy inspection');
x=await call('/backup/recovery-before/restore','POST',{confirm:true,checksum:x.d.checksum});check(x.r.ok,'rollback uses native restore');x=await call('/status');check(x.r.status===401,'rollback invalidates old session');await login();await drain();check(true,'real D1 rollback completes');
x=await call('/sites');check(x.d.some(a=>a.id===id&&a.routes[0].pathPrefix==='/api'),'routes remain after rollback');
const receipt={passed:checks.length,failed:0,checks,runtime:'real local workerd+D1',publicCloudDeployment:false,externalDNSMutations:false,createdAt:new Date().toISOString()};
fs.mkdirSync(new URL('.local/evidence/',root),{recursive:true});fs.writeFileSync(new URL('.local/evidence/cf-v3-smoke.json',root),JSON.stringify(receipt,null,2));console.log('passed '+checks.length);