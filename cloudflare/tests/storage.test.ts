import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {S3Storage,validateTarget,targetPrefix,validatePlan} from '../src/storage.ts';
import {dueSlot} from '../src/backup_schedule.ts';
const t={id:'test-storage',name:'Backup',type:'s3',endpoint:'https://objects.example.com',region:'us-east-1',bucket:'bucket',prefix:'owned'};
const creds={accessKeyId:'EXAMPLEKEY',secretAccessKey:'EXAMPLESECRET'};
test('SigV4 exact canonical request is independently recomputed; redirects disabled',async()=>{
 let seen:any;const c=new S3Storage(t,creds,async(url:any,init:any)=>{seen={url,init};return new Response('ok');},()=>new Date('2026-11-29T12:00:00Z'));
 await c.put('owned/file name.json','test');assert.equal(seen.init.redirect,'manual');assert.equal(seen.url,'https://objects.example.com/bucket/owned/file%20name.json');
 const hash=(s:string)=>createHash('sha256').update(s).digest('hex'),hm=(k:any,s:string)=>createHmac('sha256',k).update(s).digest();
 const payload=hash('test'),canonical=['PUT','/bucket/owned/file%20name.json','','host:objects.example.com\nx-amz-content-sha256:'+payload+'\nx-amz-date:20261129T120000Z\n','host;x-amz-content-sha256;x-amz-date',payload].join('\n');
 const key=hm(hm(hm(hm('AWS4EXAMPLESECRET','20261129'),'us-east-1'),'s3'),'aws4_request');
 assert.ok(seen.init.headers.Authorization.endsWith(hm(key,'AWS4-HMAC-SHA256\n20261129T120000Z\n20261129/us-east-1/s3/aws4_request\n'+hash(canonical)).toString('hex')));
});
test('Kodo and R2 use actual S3 compatible URL and region',async()=>{for(const type of ['kodo','r2']){let tt={...t,type,region:type==='r2'?'auto':'cn-east-1'};let calls:any[]=[];let c=new S3Storage(tt,creds,async(u:any,o:any)=>{calls.push([u,o]);return new Response(o.method==='GET'?'value':'');});await c.put('probe','value');assert.equal(await c.get('probe'),'value');await c.remove('probe');assert.deepEqual(calls.map(x=>x[1].method),['PUT','GET','DELETE']);assert.ok(calls.every(x=>x[1].headers.Authorization.includes('/'+tt.region+'/s3/')));}});
test('list filters foreign files and only backup names below owned namespace',async()=>{let p=targetPrefix(t);let c=new S3Storage(t,creds,async()=>new Response('<ListBucketResult><Contents><Key>'+p+'backup-abc.json</Key><Size>23</Size></Contents><Contents><Key>foreign/backup-x.json</Key></Contents><Contents><Key>'+p+'probe-x.txt</Key></Contents></ListBucketResult>'));let f=await c.list();assert.equal(f.length,1);assert.equal(f[0].key,p+'backup-abc.json');});
test('remote HTTP errors do not return upstream secret body or redirect credentials',async()=>{let c=new S3Storage(t,creds,async()=>new Response('secret details',{status:302,headers:{Location:'https://other.example.com'}}));await assert.rejects(()=>c.get('x'),e=>String(e).includes('302')&&!String(e).includes('secret details'));});
test('size limited while streaming, not only content length',async()=>{let c=new S3Storage(t,creds,async()=>new Response('x'.repeat(1024*1024+1)));await assert.rejects(()=>c.get('x'),/1MiB/);});
test('config checks endpoint and schedules local mode accurately',()=>{assert.throws(()=>validateTarget({...t,endpoint:'http://example.com'}));assert.throws(()=>validateTarget({...t,prefix:'../unsafe'}));assert.throws(()=>validatePlan({enabled:true,frequency:'daily',time:'04:00',weekday:0,targetIds:['a'],keep:30},{a:{type:'local'}}));validatePlan({enabled:true,frequency:'daily',time:'04:00',weekday:0,targetIds:['a'],keep:30},{a:t});});
test('Shanghai daily weekly boundary and persistent slot prevent duplicate ticks',()=>{let p={enabled:true,frequency:'daily',time:'04:00'};assert.equal(dueSlot(p,new Date('2026-11-28T19:59:00Z')),null);assert.equal(dueSlot(p,new Date('2026-11-28T20:00:00Z')),'2026-11-29');assert.equal(dueSlot({...p,lastSlot:'2026-11-29'},new Date('2026-11-29T12:00:00Z')),null);assert.equal(dueSlot({...p,frequency:'weekly',weekday:1},new Date('2026-11-28T20:00:00Z')),null);assert.equal(dueSlot({...p,frequency:'weekly',weekday:0},new Date('2026-11-28T20:00:00Z')),'2026-11-29');});

test('backup CAS lease prevents overlapping duplicate upload and readback failure is recorded',async()=>{
 const {createRemoteBackups}=await import('../src/storage.ts');const {seal}=await import('../src/store.ts');
 let dbState:any={revision:0,providers:{},sites:{},applied:{},storageTargets:{},backupPlan:{},jobs:[]};
 const env:any={APP_KEY:Buffer.alloc(32,7).toString('base64url'),DB:{prepare(){let vals:any[]=[];return {bind(...v:any[]){vals=v;return this;},async first(){return {revision:dbState.revision,value:JSON.stringify(dbState)};},async run(){if(vals[1]!==dbState.revision)return {meta:{changes:0}};dbState=JSON.parse(vals[0]);return {meta:{changes:1}};}};}}};
 dbState.storageTargets[t.id]={...t,encrypted:await seal(env,creds)};
 let uploads=0;const original=globalThis.fetch;globalThis.fetch=async(_u:any,o:any)=>{if(o.method==='PUT'){uploads++;return new Response('');}if(o.method==='GET')return new Response('wrong-backup');return new Response('');};
 try{let results=await Promise.allSettled([createRemoteBackups(env,structuredClone(dbState),[t.id],'2026-11-29'),createRemoteBackups(env,structuredClone(dbState),[t.id],'2026-11-29')]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(uploads,1);assert.equal(dbState.backupLease,null);assert.equal(dbState.backupPlan.lastSlot,'2026-11-29');assert.equal(dbState.backupLastRun.results[0].state,'failed');assert.match(dbState.backupLastRun.results[0].message,/不一致/);}finally{globalThis.fetch=original;}
});
