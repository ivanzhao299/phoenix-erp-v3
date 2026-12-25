/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TrialDifferencePanel } from './ProductionInboundWorkbench';

vi.mock('@/components/design-system/forms/AttachmentUploader',()=>({
  AttachmentUploader:({onChange}:{onChange:(ids:string[])=>void})=><button onClick={()=>onChange(['proof'])}>附凭证</button>,
}));
let root:Root,host:HTMLDivElement;
beforeEach(()=>{
  vi.stubGlobal('React',React);vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  host=document.createElement('div');document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();});

const h={id:'h',state:'CONFIRMED',version:2,handover_ref:'ref',content_hash:'hash',created_by:'maker',confirmed_by:'receiver',
  replaces_id:null,payload:{warehouseCode:'WH-A',sources:[{id:'s',dailyLogId:1,gradeCode:'GRADE_1',quantity:50,evidenceFileId:'sheet',shift:'DAILY'}]}};
const source={dailyLogId:1,gradeCode:'GRADE_1',confirmedQty:1000,ordinaryNet:1000,rawUsedQty:0,remaining:0,shift:'DAILY'};
const item={handover_id:'h',delta:50,reason:'多到',reviewer:'supervisor',returned:null,closed_at:null,closed_by:null,evidence:null};
type Props=React.ComponentProps<typeof TrialDifferencePanel>;
function show(overrides:Partial<Props>={}){
  const props:Props={h,cases:[],handovers:[h],documents:[],bySource:new Map([['1:GRADE_1',source]]),
    signedQty:new Map([['1:GRADE_1',1050]]),actor:'supervisor',canPost:true,canReceive:false,ownership:undefined,
    disabled:false,preview:vi.fn(),submit:vi.fn(),...overrides};
  act(()=>root.render(<TrialDifferencePanel {...props}/>));return props;
}
const button=(text:string)=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent===text);
function reason(){
  const field=host.querySelector('input')!;
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set?.call(field,'当面核对');
    field.dispatchEvent(new Event('input',{bubbles:true}));
  });
}
it('requires a reason and binds an exact whole return to the original quantity',()=>{
  const p=show();expect(button('批准整笔退交')?.disabled).toBe(true);reason();
  act(()=>button('批准整笔退交')!.click());
  expect(p.submit).toHaveBeenCalledWith('open',50,'当面核对',[],expect.any(Function));
  show({signedQty:new Map([['1:GRADE_1',1020]])});expect(button('批准整笔退交')).toBeUndefined();
});
it('only the original receiver can execute the approved return with proof',()=>{
  const opts={cases:[item],canPost:false,canReceive:true};
  show({...opts,actor:'other'});expect(button('确认已退交')).toBeUndefined();
  const p=show({...opts,actor:'receiver'});reason();expect(button('确认已退交')?.disabled).toBe(true);
  act(()=>button('附凭证')!.click());act(()=>button('确认已退交')!.click());
  expect(p.submit).toHaveBeenCalledWith('return',50,'当面核对',['proof'],expect.any(Function));
  expect(button('复核结案')).toBeUndefined();
});
it('does not offer early closure or mutation after closure',()=>{
  show({cases:[item]});expect(button('复核结案')?.disabled).toBe(true);
  const done={...item,returned:'已退交'};
  const opts={signedQty:new Map([['1:GRADE_1',1000]])};
  const p=show({...opts,cases:[done]});act(()=>button('复核结案')!.click());
  expect(p.submit).toHaveBeenCalledWith('close',50,'',[],expect.any(Function));
  show({...opts,cases:[{...done,closed_at:'2026-12-17',closed_by:'supervisor'}]});
  expect(button('复核结案')).toBeUndefined();expect(host.textContent).toContain('已结案');
});
it('leaves 900 pending until supplementary delivery and posting are both complete',()=>{
  const bySource=new Map([['1:GRADE_1',{...source,remaining:900}]]);
  show({signedQty:new Map([['1:GRADE_1',100]]),bySource});reason();
  expect(button('登记待补交')?.disabled).toBe(false);
  const opts={cases:[{...item,delta:-900}],signedQty:new Map([['1:GRADE_1',1000]])};
  show({...opts,bySource});expect(button('复核结案')?.disabled).toBe(true);
  show(opts);expect(button('复核结案')?.disabled).toBe(false);
});

const large={...h,payload:{...h.payload,sources:[{...h.payload.sources[0],quantity:950}]}};
it('offers a partial return only in the custody rehearsal and only against the unposted source',()=>{
  show({h:large});expect(button('批准部分退交')).toBeUndefined();
  const p=show({dual:true,h:large});reason();act(()=>button('批准部分退交')!.click());
  expect(p.submit).toHaveBeenCalledWith('open',50,'当面核对',[],expect.any(Function));
  show({dual:true,h:large,signedQty:new Map([['1:GRADE_1',1951]])});
  expect(button('批准部分退交')).toBeUndefined();
});
it('keeps the receiver waiting until the original maker signs for the approved quantity',()=>{
  const opts={dual:true,h:large,cases:[item],canPost:false};
  show({...opts,actor:'receiver',canReceive:true});
  expect(button('确认已退交')).toBeUndefined();
  expect(button('本人已接回并签认')).toBeUndefined();
  const p=show({...opts,actor:'maker'});
  expect(button('本人已接回并签认')?.disabled).toBe(true);
  reason();act(()=>button('本人已接回并签认')!.click());
  expect(p.submit).toHaveBeenCalledWith('accept',50,'当面核对',[],expect.any(Function));
  show({...opts,actor:'receiver',canReceive:true,cases:[{...item,accepted_by:'maker'}]});
  expect(button('确认已退交')?.disabled).toBe(true);
});
it('prepares exactly one 900-egg successor and keeps the original decision visible',()=>{
  const opts={dual:true,h:{...large,state:'CANCELLED'},canPost:false,actor:'maker',prepare:vi.fn(),
    cases:[{...item,accepted_by:'maker',returned:'双方清点'}]};
  show(opts);act(()=>button('按原编号重签余量')!.click());
  expect(opts.prepare).toHaveBeenCalledWith(900);
  show({...opts,handovers:[h,{...h,id:'new',replaces_id:'h'}]});
  expect(button('按原编号重签余量')).toBeUndefined();
  expect(host.textContent).toContain('原签收 950 枚 · 退交 50 枚 · 保留 900 枚');
});
