import fs from 'node:fs';
const run=Date.now().toString(36);
const base='http://127.0.0.1:18787';
const secret=fs.readFileSync('.dev.vars','utf8').match(/^ADMIN_KEY=(.*)$/m)[1];
let cookie='',csrf='',checks=[];
async function call(path,method='GET',body){let headers={Origin:base,Cookie:cookie,'X-CSRF-Token':csrf};if(body)headers['Content-Type']='application/json';let r=await fetch(base+'/api'+path,{method,headers,body:body&&JSON.stringify(body)});let v=await r.json();return {r,v};}
function check(v,n){if(!v)throw Error(n);checks.push(n);}
let x=await call('/status');check(x.r.status===401,'unauthenticated blocked');
x=await call('/login','POST',{username:'admin',password:secret});check(x.r.ok,'access key login');cookie=x.r.headers.get('set-cookie').split(';')[0];csrf=x.v.data.csrfToken;
x=await call('/backup/restore/apply');check(x.r.status===405,'GET cannot apply restore');x=await call('/backup/restore/resume');check(x.r.status===405,'GET cannot resume restore');x=await call('/provider-catalog');check(x.v.data.providers.length===10,'10 provider catalog');
x=await call('/storage');check(x.r.ok,'storage API authenticated');x=await call('/backup/plan');check(x.r.ok,'backup plan API authenticated');
x=await call('/providers','POST',{name:'test',type:'cloudflare',zone:'example.com',credentials:{apiToken:'fake-test'}});check(x.r.ok&&!JSON.stringify(x.v).includes('fake-test'),'provider encrypted and masked');let id=x.v.data.id;
x=await call('/sites','POST',{name:'test',domains:[run+'.example.com'],upstream:'https://origin.example.net',template:'yoga',providerId:id,enabled:true});check(x.r.ok,'site draft');
x=await call('/sites','POST',{name:'private',domains:['bad.example.com'],upstream:'https://127.0.0.1',template:'generic',enabled:true});check(!x.r.ok,'private upstream blocked');
x=await call('/providers/'+id,'DELETE');check(!x.r.ok,'referenced provider retained');
let r=await fetch(base+'/api/backup',{headers:{Cookie:cookie}});let backup=await r.text();check(JSON.parse(backup).format==='https-assistant-cloudflare-v1'&&Array.isArray(JSON.parse(backup).applied),'native applied snapshot present');check(r.ok&&backup.includes('fake-test')&&!backup.includes('APP_KEY'),'portable backup complete credentials');
let form=new FormData();form.append('file',new Blob([backup]),'backup.json');r=await fetch(base+'/api/backup/inspect',{method:'POST',headers:{Origin:base,Cookie:cookie,'X-CSRF-Token':csrf},body:form});let info=await r.json();check(r.ok&&info.data.providerCount>=1,'backup inspect');
form=new FormData();form.append('file',new Blob([backup]),'backup.json');r=await fetch(base+'/api/backup/restore',{method:'POST',headers:{Origin:base,Cookie:cookie,'X-CSRF-Token':csrf,'X-Backup-Checksum':info.data.checksum},body:form});check(r.ok,'transactional restore');x=await call('/status');check(x.r.status===401,'restore invalidates old session');
fs.mkdirSync('../.local/evidence',{recursive:true});fs.writeFileSync('../.local/evidence/worker-smoke.json',JSON.stringify({checks,passed:checks.length,failed:0,runtime:'real workerd and D1',cloudDeployment:false},null,2));console.log('passed '+checks.length);
