import test from 'node:test';
import assert from 'node:assert/strict';
import {restorePortable} from '../src/portable.ts';
import {digest} from '../src/store.ts';
const env:any={MANAGEMENT_HOST:'manage.example.com',APP_KEY:Buffer.alloc(32,1).toString('base64url'),DB:{prepare(){throw Error('must not commit conflict');}}};
test('restore rejects cross-ID domain collision with retained applied before commit',async()=>{let active={id:'a',name:'old',domains:['app.example.com'],template:'generic',upstream:'https://origin.example.net',enabled:true};let st={providers:{},sites:{a:active},applied:{a:active},epoch:0};let raw=JSON.stringify({format:'https-assistant-portable-v1',sourceMode:'cloudflare',providers:[],sites:[{...active,id:'b'}]});let hash=await digest(raw);await assert.rejects(()=>restorePortable(env,st,raw,hash),/域名已被其他站点使用/); });
