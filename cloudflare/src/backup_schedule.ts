import {type Env,schema,state} from './store.ts';
import {createRemoteBackups,validatePlan} from './storage.ts';
export function dueSlot(plan:any,at=new Date()):string|null {
 if(!plan?.enabled)return null;const china=new Date(at.getTime()+8*3600000),date=china.toISOString().slice(0,10),clock=china.toISOString().slice(11,16);if(clock<plan.time||plan.frequency==='weekly'&&china.getUTCDay()!==plan.weekday)return null;return plan.lastSlot===date?null:date;
}
export async function scheduled(env:Env){await schema(env);let st=await state(env),slot=dueSlot(st.backupPlan);if(!slot)return;validatePlan(st.backupPlan,st.storageTargets||{});await createRemoteBackups(env,st,st.backupPlan.targetIds,slot,st.backupPlan.keep);}
