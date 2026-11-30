import {EntityManager} from 'typeorm';

/** Freeze only time in explicitly owned PG fixtures; every business statement/transaction still runs on PostgreSQL. */
export function freezeOwnedFlockClock(url:string,keepAuthWallClock=false,businessDay='2026-11-17'):()=>void {
 const u=new URL(url);
 if(u.hostname!=='127.0.0.1'||!['/phoenix_flock_review','/phoenix_flock_lifecycle','/phoenix_flock_http','/phoenix_flock_downstream','/issue381_fixture','/installments_fixture','/phoenix_temp_reversal_fixture'].includes(u.pathname))throw Error('Owned flock fixture required before freezing business time');
 const fixed=new Date(businessDay+'T04:00:00.000Z');
 if(!/^\d{4}-\d{2}-\d{2}$/.test(businessDay)||!Number.isFinite(fixed.valueOf())||fixed.toISOString().slice(0,10)!==businessDay)throw Error('Valid fixture business date required');
 if(!keepAuthWallClock)jest.useFakeTimers({now:fixed,doNotFake:['hrtime','nextTick','performance','queueMicrotask','setImmediate','clearImmediate','setTimeout','clearTimeout','setInterval','clearInterval']});
 const original=EntityManager.prototype.query;
 const query=jest.spyOn(EntityManager.prototype,'query').mockImplementation(function(this:EntityManager,sql:string,args?:any[]){
  const dated=sql.replace(/CURRENT_TIMESTAMP\s+AT\s+TIME\s+ZONE\s+'Asia\/Singapore'/gi,`TIMESTAMP '${businessDay} 12:00:00'`).replace(/\bCURRENT_DATE\b/gi,`DATE '${businessDay}'`);
  return original.call(this,dated,args);
 });
 return ()=>{query.mockRestore();if(!keepAuthWallClock)jest.useRealTimers();};
}
