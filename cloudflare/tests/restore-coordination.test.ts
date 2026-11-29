import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {resumeRestore, runApply} from '../src/index.ts';
import {exportNativeBackup, restorePortable, inspectPortable} from '../src/portable.ts';
import {digest,save,state} from '../src/store.ts';
import {handleStorage} from '../src/storage.ts';

function database(initial:any) {
  let value=structuredClone(initial), revision=0, sessionEpoch='';
  const executed:string[]=[];
  return {
    snapshot:()=>structuredClone(value),executed,
    setSessionEpoch(v:string){sessionEpoch=v;},
    prepare(sql:string) {
      let args:any[]=[];
      return {
        bind(...a:any[]){args=a;return this;},
        async first(){
          await Promise.resolve();
          if(sql.startsWith('SELECT * FROM sessions')) return {csrf:'csrf',epoch:sessionEpoch,expires:Date.now()+60000};
          return {revision,value:JSON.stringify(value)};
        },
        async run(){
          await Promise.resolve();
          executed.push(sql);
          if(sql.startsWith('UPDATE config')) {
            if(args[1]!==revision) return {meta:{changes:0}};
            value=JSON.parse(args[0]); revision++; return {meta:{changes:1}};
          }
          if(sql.startsWith('CREATE TABLE')||sql.startsWith('INSERT OR IGNORE')||sql.startsWith('DELETE FROM sessions')||sql.startsWith('DELETE FROM attempts')) return {meta:{changes:0}};
          throw Error(sql);
        }
      };
    },
    async batch(statements:any[]){return Promise.all(statements.map(s=>s.run()));}
  };
}
const site=(id:string,domain=id+'.example.com')=>({id,name:id,domains:[domain],upstream:'https://origin.example.net',template:'generic',enabled:false,providerId:''});
const baseEnv:any={MANAGEMENT_HOST:'manage.example.com',ADMIN_KEY:Buffer.alloc(32,7).toString('base64url'),APP_KEY:Buffer.alloc(32,1).toString('base64url'),WORKER_NAME:'assistant',CF_ACCOUNT_ID:'test',CF_API_TOKEN:'test'};
function initial(sites:any={},applied:any={}){return {sites,applied,providers:{},storageTargets:{},backupPlan:{enabled:false},epoch:0,jobs:[],pending:null};}
async function begin(source:any,target=initial()) {
  const raw=JSON.stringify(await exportNativeBackup(baseEnv,source));
  const db=database(target),env={...baseEnv,DB:db},st:any=db.snapshot();st.revision=0;
  await restorePortable(env,st,raw,await digest(raw));
  await db.setSessionEpoch(await digest(env.ADMIN_KEY+':'+db.snapshot().epoch));
  return {db,env};
}
function request(path:string,method='GET',body?:any) {
 return new Request('https://manage.example.com/api'+path,{method,headers:{Cookie:'ha_session=test-session',Origin:'https://manage.example.com','X-CSRF-Token':'csrf','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
}
async function drain(env:any,db:any,limit=20) {
 for(let i=0;i<limit&&db.snapshot().restoreTask.state!=='completed';i++) await resumeRestore(env);
 assert.equal(db.snapshot().restoreTask.state,'completed');
}

test('native restore blocks mutations and backup between batches, and failed recovery remains protected',async()=>{
 const a=site('a'),b=site('b'),{db,env}=await begin(initial({a,b},{a,b}));
 await resumeRestore(env);
 assert.equal(db.snapshot().restoreTask.state,'pending');
 assert.equal(db.snapshot().restoreTask.lease,0);
 const response=await worker.fetch(request('/sites','POST',site('new')),env);
 assert.equal(response.status,409,'a confirmed multi-batch restore must not accept writes it will later overwrite');
 assert.equal((await worker.fetch(request('/backup'),env)).status,409);
 assert.equal((await worker.fetch(request('/storage','POST',{name:'local',type:'local'}),env)).status,409);
 await assert.rejects(()=>runApply(env,db.snapshot(),'a'),/恢复/);
 await assert.rejects(()=>runApply(env,db.snapshot(),'a',true),/恢复/);
 const failed={...db.snapshot(),restoreTask:{...db.snapshot().restoreTask,state:'failed',lease:0}};
 await assert.rejects(()=>handleStorage(request('/backup/plan','PUT',{}),env,failed,{}),/恢复/);
 await drain(env,db);
 assert.deepEqual(Object.keys(db.snapshot().sites).sort(),['a','b']);
 assert.equal((await worker.fetch(request('/sites','POST',site('new')),env)).status,200);
});

test('remove saved before cursor advancement is idempotent after interruption',async()=>{
 const extra=site('extra'),{db,env}=await begin(initial(),initial({extra},{extra}));
 let st:any=db.snapshot();st.revision=st.revision||1;
 st.restoreTask.token='interrupted';st.restoreTask.lease=Date.now()+60000;
 // Persist the task claim, then execute only the already committed removal checkpoint.
 const {save}=await import('../src/store.ts'); await save(env,st);
 await runApply(env,st,'extra',true,st.applied.extra,'interrupted');
 let checkpoint:any=db.snapshot();assert.equal(checkpoint.applied.extra,undefined);
 checkpoint.restoreTask.lease=0;await save(env,checkpoint);
 await resumeRestore(env);
 assert.equal(db.snapshot().restoreTask.state,'completed');
 assert.deepEqual(db.snapshot().applied,{});
});

test('native restore detaches changed owned domains before applying swapped target domains',async()=>{
 const oldA={...site('a','a.example.com'),enabled:true},oldB={...site('b','b.example.com'),enabled:true};
 const liveA={...oldA,domains:['b.example.com'],bindings:{'b.example.com':'bound-b'}};
 const liveB={...oldB,domains:['a.example.com'],bindings:{'a.example.com':'bound-a'}};
 const {db,env}=await begin(initial({a:oldA,b:oldB},{a:oldA,b:oldB}),initial({a:liveA,b:liveB},{a:liveA,b:liveB}));
 const previous=globalThis.fetch,records:any[]=[{id:'bound-b',hostname:'b.example.com',service:'assistant',zone_id:'zone'},{id:'bound-a',hostname:'a.example.com',service:'assistant',zone_id:'zone'}],events:string[]=[];
 try{
  globalThis.fetch=async(input:any,options:any={})=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/workers/domains')&&options.method==='PUT'){
      const body=JSON.parse(options.body);assert.ok(!records.some(r=>r.hostname===body.hostname));events.push('attach:'+body.hostname);
      const record={...body,id:'new-'+body.hostname};records.push(record);return Response.json({success:true,result:record});
    }
    if(options.method==='DELETE'){
      const id=url.pathname.split('/').pop();const index=records.findIndex(r=>r.id===id);assert.notEqual(index,-1);events.push('detach:'+records[index].hostname);records.splice(index,1);return Response.json({success:true,result:{}});
    }
    if(url.pathname.endsWith('/workers/domains'))return Response.json({success:true,result:records});
    if(url.pathname==='/client/v4/zones')return Response.json({success:true,result:[{id:'zone',status:'active'}]});
    if(url.pathname.endsWith('/dns_records'))return Response.json({success:true,result:[]});
    throw Error('Unexpected request '+url.pathname);
  };
  await drain(env,db);
  assert.equal(db.snapshot().applied.a.domains[0],'a.example.com');
  assert.equal(db.snapshot().applied.b.domains[0],'b.example.com');
  assert.equal(events.slice(0,2).every(x=>x.startsWith('detach:')),true);
  assert.equal(events.length,4);
 }finally{globalThis.fetch=previous;}
});


test('cancel requires an authenticated POST without an active operation and keeps completed progress',async()=>{
 const a=site('a'),b=site('b'),{db,env}=await begin(initial({a,b},{a,b}));
 await resumeRestore(env);
 const before=db.snapshot(),recoveryCopy=before.recoveryBefore;
 assert.deepEqual(Object.keys(before.applied),['a']);
 assert.equal((await worker.fetch(new Request('https://manage.example.com/api/backup/restore/cancel',{method:'POST',headers:{Origin:'https://manage.example.com'}}),env)).status,401);
 assert.equal((await worker.fetch(request('/backup/restore/cancel'),env)).status,405);
 const foreign=request('/backup/restore/cancel','POST',{});foreign.headers.set('Origin','https://other.example.com');
 assert.equal((await worker.fetch(foreign,env)).status,403);
 const badCSRF=request('/backup/restore/cancel','POST',{});badCSRF.headers.set('X-CSRF-Token','wrong');
 assert.equal((await worker.fetch(badCSRF,env)).status,403);
 let st=await state(env);st.restoreTask.lease=Date.now()+60000;await save(env,st);
 assert.equal((await worker.fetch(request('/backup/restore/cancel','POST',{}),env)).status,409);
 st=await state(env);st.restoreTask.lease=0;st.pending={siteId:'b',lease:0};await save(env,st);
 assert.equal((await worker.fetch(request('/backup/restore/cancel','POST',{}),env)).status,409);
 st=await state(env);st.pending=null;st.restoreTask.state='failed';await save(env,st);
 const response=await worker.fetch(request('/backup/restore/cancel','POST',{}),env);
 assert.equal(response.status,200);assert.equal((await response.json()).data.state,'cancelled');
 assert.deepEqual(db.snapshot().applied,before.applied);
 assert.equal(db.snapshot().recoveryBefore,recoveryCopy);
 await resumeRestore(env);assert.deepEqual(db.snapshot().applied,before.applied);
 assert.equal((await worker.fetch(request('/sites','POST',site('new')),env)).status,200);
 assert.equal((await worker.fetch(request('/backup'),env)).status,200);
});

test('portable HTTP drafts remain editable and failed apply can be repaired then explicitly resumed',async()=>{
 const a={...site('a'),upstream:'http://127.0.0.1:8080'},b=site('b');
 const raw=JSON.stringify({format:'https-assistant-portable-v1',sourceMode:'selfhost',providers:[],sites:[a,b]});
 const db=database(initial()),env={...baseEnv,DB:db};
 await restorePortable(env,{...db.snapshot(),revision:0},raw,await digest(raw));
 db.setSessionEpoch(await digest(env.ADMIN_KEY+':'+db.snapshot().epoch));
 assert.equal(db.snapshot().restoreTask.state,'needs_edit');
 await resumeRestore(env);assert.equal(db.snapshot().restoreTask.state,'needs_edit');
 let response=await worker.fetch(request('/backup/restore/apply','POST',{}),env);
 assert.equal(response.status,200);assert.equal(db.snapshot().restoreTask.state,'failed');assert.equal(db.snapshot().pending,null);
 assert.equal((await worker.fetch(request('/sites/b','PUT',{...b,name:'edited draft'}),env)).status,200);
 assert.equal((await worker.fetch(request('/sites/a','PUT',{...a,upstream:'https://new-origin.example.net'}),env)).status,200);
 await worker.scheduled({},env);
 assert.equal(db.snapshot().restoreTask.state,'failed','Cron must not publish a failed migration while the user edits its drafts');
 response=await worker.fetch(request('/backup/restore/resume','POST',{}),env);
 assert.equal(response.status,200);assert.equal(db.snapshot().restoreTask.state,'pending');
 assert.equal(db.snapshot().applied.a.upstream,'https://new-origin.example.net');
 assert.equal((await worker.fetch(request('/sites/b','PUT',b),env)).status,409);
 await resumeRestore(env);assert.equal(db.snapshot().restoreTask.state,'completed');
 assert.equal(db.snapshot().sites.b.name,'edited draft');
 assert.equal((await worker.fetch(request('/sites/b','PUT',b),env)).status,200);
});

test('logging policy and bounded task clearing use the normal authentication and mutation rules',async()=>{
 const db=database({...initial(),jobs:[{id:'1',state:'succeeded'},{id:'2',state:'failed'},{id:'3',state:'running'},{id:'4',state:'queued'},{id:'5',state:'unknown'},{id:'6',state:'cancelled'}]}),env={...baseEnv,DB:db};
 db.setSessionEpoch(await digest(env.ADMIN_KEY+':0'));
 assert.equal((await worker.fetch(new Request('https://manage.example.com/api/logging'),env)).status,401);
 const policy=await (await worker.fetch(request('/logging'),env)).json();
 assert.deepEqual(policy.data,{mode:'cloudflare',systemLogMaxBytes:0,systemLogRetentionDays:0,taskLimit:50,taskCount:6,detailedPlatformLogs:false});
 assert.equal((await worker.fetch(request('/jobs/clear'),env)).status,405);
 const bad=request('/jobs/clear','POST',{});bad.headers.set('X-CSRF-Token','wrong');
 assert.equal((await worker.fetch(bad,env)).status,403);
 let st=await state(env);st.restoreTask={state:'pending',sourceMode:'cloudflare',lease:0};await save(env,st);
 assert.equal((await worker.fetch(request('/jobs/clear','POST',{}),env)).status,409);
 st=await state(env);st.restoreTask.state='completed';await save(env,st);
 assert.equal((await worker.fetch(request('/jobs/clear','POST',{}),env)).status,200);
 assert.deepEqual(db.snapshot().jobs.map((j:any)=>j.id),['3','4','5']);
 await worker.scheduled({},env);
 assert.ok(db.executed.includes('DELETE FROM sessions WHERE expires<?'));
 assert.ok(db.executed.includes('DELETE FROM attempts WHERE expires<?'));
});


test('a preflight conflict without external effects permits cancelling failed restore',async()=>{
 const a={...site('a'),enabled:true},{db,env}=await begin(initial({a},{a}));
 const previous=globalThis.fetch,calls:string[]=[];
 try{
  globalThis.fetch=async(input:any,options:any={})=>{
    const url=new URL(String(input));calls.push(options.method||'GET');
    assert.ok(!options.method||options.method==='GET','preflight must not modify unrelated resources');
    if(url.pathname.endsWith('/workers/domains'))return Response.json({success:true,result:[{id:'other-binding',hostname:a.domains[0],service:'another-worker'}]});
    throw Error('Unexpected preflight request '+url.pathname);
  };
  await resumeRestore(env);
  assert.equal(db.snapshot().restoreTask.state,'failed');
  assert.equal(db.snapshot().pending,null,'a rejected preflight has no external work left to coordinate');
  assert.ok(calls.length>0);
  assert.equal((await worker.fetch(request('/backup/restore/cancel','POST',{}),env)).status,200);
  assert.equal(db.snapshot().restoreTask.state,'cancelled');
  assert.equal((await worker.fetch(request('/sites/a','PUT',{...a,domains:['available.example.com']}),env)).status,200);
 }finally{globalThis.fetch=previous;}
});


test('cancel before or during a domain swap leaves native backups round-trippable',async()=>{
 for(const batches of [0,1]){
  const a=site('a','a.example.com'),b=site('b','b.example.com');
  const liveA={...a,domains:['b.example.com']},liveB={...b,domains:['a.example.com']};
  const {db,env}=await begin(initial({a,b},{a,b}),initial({a:liveA,b:liveB},{a:liveA,b:liveB}));
  for(let i=0;i<batches;i++)await resumeRestore(env);
  const before=structuredClone(db.snapshot().applied),recoveryCopy=db.snapshot().recoveryBefore;
  const response=await worker.fetch(request('/backup/restore/cancel','POST',{}),env);
  assert.equal(response.status,200);assert.deepEqual(db.snapshot().applied,before);
  assert.equal(db.snapshot().recoveryBefore,recoveryCopy);
  assert.deepEqual(db.snapshot().restoreTask.drafts.a.domains,['a.example.com']);
  const raw=JSON.stringify(await exportNativeBackup(env,db.snapshot()));
  const inspected=await inspectPortable(env,raw);
  assert.deepEqual(Object.keys(inspected.next.applied).sort(),Object.keys(before).sort());
  for(const [id,current] of Object.entries(before))assert.deepEqual(inspected.next.applied[id].domains,(current as any).domains);
 }
});
