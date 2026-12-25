/** @vitest-environment jsdom */
import React, {act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import request from '@/lib/api-client';
import ProductionCustodyPanel from './ProductionCustodyPanel';

vi.mock('@/lib/api-client',()=>({default:vi.fn()}));
vi.mock('@/components/shared-selectors/MasterDataSelectors',()=>({LocationSelector:()=>null}));
vi.mock('@/components/design-system/forms/AttachmentUploader',()=>({AttachmentUploader:()=>null}));
let host:HTMLDivElement,root:Root;
beforeEach(()=>{
  vi.stubGlobal('React',React);vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  host=document.createElement('div');document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();vi.resetAllMocks();});
function show(actor:string,prepare=vi.fn(),suspended=false){
  const h={id:'h',state:'CONFIRMED',version:2,content_hash:'digest',created_by:'1',confirmed_by:'3',payload:{warehouseCode:'W'}};
  act(()=>root.render(<ProductionCustodyPanel h={h} actor={actor} canEdit canCreate canApprove canStart={!suspended} prepare={suspended?undefined:prepare} disabled={false}
    preview={vi.fn()} refresh={vi.fn()} ownership={{companyCode:'C',moduleCode:'PRODUCTION_INBOUND',ownerId:'H',ownerType:'HOUSE'}}/>));
}
const button=(name:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent===name);
async function read(stage:string){
  vi.mocked(request).mockResolvedValueOnce({events:[{id:'return-id',actor:'3',stage,quantity:50,location_code:'W1',
    occurred_at:'2026-12-22T13:00:00Z',detail:{}}]});
  await act(async()=>button('查询待核与退交记录')!.click());
}
it('requires a fresh count from the original maker and does not prefill the expected number',async()=>{
  show('1');await read('STARTED');const input=host.querySelector('input')!;
  expect(input.value).toBe('');expect(button('接管待核品')?.disabled).toBe(true);
  for(const value of ['49','50']){
    act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
      input.dispatchEvent(new Event('input',{bubbles:true}));});
    expect(button('接管待核品')?.disabled).toBe(value==='49');
  }
  show('3');expect(button('接管待核品')).toBeUndefined();
});
it('only an independent reviewer may close the displayed return, and loss of a response requires recovery',async()=>{
  show('1');await read('RETURNED');const name='复核退交并关闭原交接';
  expect(button(name)).toBeUndefined();show('3');expect(button(name)).toBeUndefined();show('2');
  vi.mocked(request).mockRejectedValueOnce(new Error('连接中断'));
  await act(async()=>button(name)!.click());
  expect(request).toHaveBeenLastCalledWith(expect.stringContaining('/h/custody/close'),{
    method:'POST',retry:false,body:JSON.stringify({version:2,contentHash:'digest',returnEventId:'return-id'}),
  });
  expect(button(name)).toBeUndefined();expect(host.querySelector('[role=alert]')?.textContent).toContain('查回');
  await read('CLOSED');expect(host.textContent).toContain('整笔退交已结案');expect(button(name)).toBeUndefined();
});
it('keeps a reviewed partial return visible until the original source is reissued, including a pause',async()=>{
  const prepare=vi.fn(),part={dailyLogId:8,gradeCode:'GRADE_1',returnQty:50,retainedQty:900};
  show('1',prepare,true);
  vi.mocked(request).mockResolvedValueOnce({events:[{id:'closed',actor:'2',stage:'CLOSED',quantity:50,location_code:'HOLD',
    occurred_at:'2026-12-22T13:00:00Z',detail:{parts:[part]}}]});
  await act(async()=>button('查询待核与退交记录')!.click());
  expect(host.textContent).toContain('留存量待重签');
  expect(host.textContent).toContain('退交 50 枚 · 留存 900 枚');
  expect(button('按原班次和档位登记留存量')).toBeUndefined();
  show('1',prepare);act(()=>button('按原班次和档位登记留存量')!.click());
  expect(prepare).toHaveBeenCalledWith([part]);
});
