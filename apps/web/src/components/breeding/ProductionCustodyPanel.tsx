'use client';

import { useState } from 'react';
import { LocationSelector } from '@/components/shared-selectors/MasterDataSelectors';
import { AttachmentUploader, type AttachmentUploaderProps } from '@/components/design-system/forms/AttachmentUploader';
import request from '@/lib/api-client';
import s from './ProductionInboundWorkbench.module.css';

const base='/v2/inventory/production-inbound-documents';
const labels={STARTED:'待接管',ACCEPTED:'已接管，未入账',RETURNED:'已退交，待复核',CLOSED:'整笔退交已结案'};
interface Part {dailyLogId:number;gradeCode:string;returnQty:number;retainedQty:number}
interface EventRow {
  id:string; stage:keyof typeof labels; actor:string; quantity:number; location_code:string; occurred_at:string;
  detail:{parts?:Part[];reason?:string;evidence?:{evidenceFileId:string}};
}
interface Props {
  h:{id:string;state:string;version:number;content_hash:string;created_by:string;confirmed_by:string|null;payload:{warehouseCode:string}};
  actor:string; canEdit:boolean; canCreate:boolean; canApprove:boolean; disabled:boolean; canStart:boolean;
  ownership:NonNullable<AttachmentUploaderProps['ownership']>;
  prepare?:(parts:Part[])=>void;
  preview:(file:string)=>void; refresh:()=>Promise<void>;
}

export default function ProductionCustodyPanel({h,actor,canEdit,canCreate,canApprove,disabled,canStart,ownership,preview,refresh,prepare}:Props){
  const [events,setEvents]=useState<EventRow[]|null>(null);
  const [parts,setParts]=useState<Part[]>([]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [location,setLocation]=useState('');
  const [count,setCount]=useState('');
  const [reason,setReason]=useState('');
  const [files,setFiles]=useState<string[]>([]);
  const [uploading,setUploading]=useState(false);
  const url=base+'/handovers/'+encodeURIComponent(h.id)+'/custody';
  const load=async(action?:'start'|'accept'|'return'|'close',detail:Record<string,unknown>={})=>{
    setBusy(true);setError('');
    try {
      const result=await request<{events:EventRow[];parts?:Part[]}>(action?url+'/'+action:url,action?{
        method:'POST',retry:false,body:JSON.stringify({version:h.version,contentHash:h.content_hash,...detail}),
      }:{retry:false});
      setEvents(result.events);
      setParts(result.events[0]?.detail.parts??result.parts??[]);
      if(action==='close') await refresh();
    } catch(cause) {
      setEvents(null);setParts([]);
      setError((cause instanceof Error?cause.message:'未取得回执')+'。请先查回最新状态。');
    } finally {setBusy(false);}
  };
  const last=events?.at(-1);
  const receiver=actor===h.confirmed_by&&canEdit;
  const locked=busy||disabled||uploading;
  const retained=parts.filter(row=>row.retainedQty>0);
  const label=(stage:keyof typeof labels)=>stage==='CLOSED'&&retained.length?(h.state==='CONFIRMED'?'退交已复核，留存量待重签':'部分退交已结案'):labels[stage];
  return <section className={s.trialDecision} aria-label="超收保管">
    <button type="button" disabled={busy} onClick={()=>load()}>查询待核与退交记录</button>
    {error&&<p role="alert">{error}</p>}
    {events&&<p role="status">{last?label(last.stage):'暂无待核记录'}</p>}
    {events?.map(e=><p key={e.id}>{label(e.stage)} · {e.quantity} 枚 · {e.location_code} · 经办 {e.actor} · {new Intl.DateTimeFormat('zh-CN',{
      timeZone:'Asia/Singapore',dateStyle:'short',timeStyle:'medium',
    }).format(new Date(e.occurred_at))}（UTC+8） {e.detail.reason}
      {e.detail.evidence&&<button type="button" onClick={()=>preview(e.detail.evidence!.evidenceFileId)}>查看退交凭证</button>}
    </p>)}
    {parts.map(row=><p key={row.dailyLogId+':'+row.gradeCode}>日报 #{row.dailyLogId} · {row.gradeCode} · 退交 {row.returnQty} 枚 · 留存 {row.retainedQty} 枚</p>)}
    {last?.stage==='CLOSED'&&!!retained.length&&prepare&&canCreate&&
      <button type="button" disabled={locked} onClick={()=>prepare(retained)}>按原班次和档位登记留存量</button>}
    {events&&h.state==='CONFIRMED'&&<fieldset disabled={locked}>
      {!last&&receiver&&canStart&&parts.length>0&&<>
        <p>只移交核定的超收量。复核前原交接不可入账，留存量须重新登记。</p>
        <LocationSelector ariaLabel="待核库位" value={location} warehouseCode={h.payload.warehouseCode}
          lookupEndpoint={base+'/locations?'+new URLSearchParams({companyCode:ownership.companyCode,houseCode:ownership.ownerId,warehouseCode:h.payload.warehouseCode})}
          disabled={locked} onChange={setLocation}/>
        <button type="button" disabled={!location} onClick={()=>load('start',{locationCode:location})}>移交待核品</button>
      </>}
      {last?.stage==='STARTED'&&actor===h.created_by&&canCreate&&<>
        <label>实际复点枚数<input inputMode="numeric" value={count} onChange={e=>setCount(e.target.value)}/></label>
        <button type="button" disabled={!/^[1-9]\d*$/.test(count)||Number(count)!==last.quantity}
          onClick={()=>load('accept',{quantity:Number(count)})}>接管待核品</button>
      </>}
      {last?.stage==='ACCEPTED'&&receiver&&<>
        <label>退交依据<textarea value={reason} maxLength={1000} onChange={e=>setReason(e.target.value)}/></label>
        <AttachmentUploader label="独立退交凭证" ownership={ownership} value={files} onChange={setFiles}
          onUploadingChange={setUploading} readOnly={disabled||busy}/>
        <button type="button" disabled={!reason.trim()||files.length!==1} onClick={()=>load('return',{reason:reason.trim(),evidenceFileId:files[0]})}>{retained.length?'退交超收部分':'整笔退交'}</button>
      </>}
      {last?.stage==='RETURNED'&&actor!==h.created_by&&actor!==h.confirmed_by&&canApprove&&
        <button type="button" onClick={()=>load('close',{returnEventId:last.id})}>{retained.length?'复核退交并保留原交接':'复核退交并关闭原交接'}</button>}
    </fieldset>}
  </section>;
}
