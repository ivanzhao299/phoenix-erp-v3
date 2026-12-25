'use client';

import { useCallback, useEffect, useState } from 'react';
import request from '@/lib/api-client';
import s from './ProductionInboundWorkbench.module.css';

interface Receipt {
  id: string;
  handoverId: string;
  handoverRef: string;
  quantity: number;
  location: string;
  state: 'PENDING_ACCEPTANCE' | 'ACCEPTED';
  outgoingActor: string;
  outgoingAt: string;
  acceptedActor: string | null;
  acceptedAt: string | null;
  sourceContentHash: string;
}
interface Snapshot { eligible: boolean; quantity: number; handoverRef: string; custody: Receipt | null }
interface Props { handoverId: string; handoverRef: string; actor: string; maker: string; canStart: boolean; canAccept: boolean; disabled: boolean }
const base='/v2/inventory/production-inbound-documents/hold-custody';
const localTime=(value:string|null|undefined)=>value?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Singapore',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(value))+'（UTC+8）':'—';

export default function TrialHoldCustodyPanel({handoverId,handoverRef,actor,maker,canStart,canAccept,disabled}:Props) {
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [location,setLocation]=useState('');
  const [confirmedQuantity,setConfirmedQuantity]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const load=useCallback(async()=>{
    const {data:value}=await request<{data:Snapshot}>(`${base}/${encodeURIComponent(handoverId)}`,{retry:false});
    setSnapshot(value);
    setConfirmedQuantity(String(value.custody?.quantity??value.quantity??''));
  },[handoverId]);
  useEffect(()=>{let active=true;void request<{data:Snapshot}>(`${base}/${encodeURIComponent(handoverId)}`,{retry:false}).then(({data:value})=>{if(active){setSnapshot(value);setConfirmedQuantity(String(value.custody?.quantity??value.quantity??''));}}).catch(reason=>{if(active)setError(reason instanceof Error?reason.message:'待核保管信息读取失败');});return()=>{active=false;};},[handoverId]);
  const run=async(action:()=>Promise<unknown>)=>{setBusy(true);setError('');try{await action();await load();}catch(reason){setError(reason instanceof Error?reason.message:'操作未完成，请刷新核对回执');try{await load();}catch{/* retain the original action error */}}finally{setBusy(false);}};
  const custody=snapshot?.custody;
  if(snapshot&&!snapshot.eligible&&!custody&&!error)return null;
  const start=()=>run(()=>request(`${base}/${encodeURIComponent(handoverId)}/start`,{method:'POST',retry:false,body:JSON.stringify({location:location.trim()})}));
  const accept=()=>run(()=>request(`${base}/${encodeURIComponent(handoverId)}/accept`,{method:'POST',retry:false,body:JSON.stringify({confirmedQuantity:Number(confirmedQuantity)})}));
  return <section className={s.trialDecision} aria-label="待核保管移交">
    <strong>待核保管 · {snapshot ? <span data-i18n-skip="true">{snapshot.quantity}</span> : '读取中'} 枚（未入账）</strong>
    <p>原交接号：{snapshot?.handoverRef||handoverRef}</p>
    {!snapshot&&<p role="status">正在读取待核保管状态…</p>}
    {snapshot&&!snapshot.eligible&&!custody&&<p role="status">当前交接不符合待核保管移交条件。</p>}
    {!custody&&snapshot?.eligible&&canStart&&actor!==maker&&<>
      <label className={s.field}>待核保管位置<input aria-label="待核保管位置" value={location} maxLength={120} onChange={event=>setLocation(event.target.value)} /></label>
      <button type="button" disabled={disabled||busy||!location.trim()} onClick={start}>提交待核保管移交</button>
    </>}
    {custody&&<>
      <p className={s.wide}>系统回执：<code>{custody.id}</code></p>
      <p>保管位置：{custody.location} · 数量：{custody.quantity} 枚（未入账）</p>
      <p>移交确认：{custody.outgoingActor} · {localTime(custody.outgoingAt)}</p>
      <p>接管确认：{custody.acceptedActor??'待确认'} · {localTime(custody.acceptedAt)} · {custody.state==='ACCEPTED'?'已接管':'待独立接管'}</p>
      {custody.state==='PENDING_ACCEPTANCE'&&canAccept&&actor===maker&&custody.outgoingActor!==actor&&<>
        <label className={s.field}>确认接管数量<input aria-label="确认接管数量" inputMode="numeric" value={confirmedQuantity} onChange={event=>setConfirmedQuantity(event.target.value)} /></label>
        <button type="button" disabled={disabled||busy||!/^\d+$/.test(confirmedQuantity)||Number(confirmedQuantity)!==custody.quantity} onClick={accept}>确认接管</button>
      </>}
      {custody.state==='ACCEPTED'&&<p role="status">双方已确认；待核数量仍单列，未形成入库单、批次或流水。</p>}
    </>}
    {error&&<p role="alert" className={s.error}>{error}</p>}
  </section>;
}
