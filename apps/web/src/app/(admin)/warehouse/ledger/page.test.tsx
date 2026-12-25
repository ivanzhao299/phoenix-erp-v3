/** @vitest-environment jsdom */
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {expect,it,vi} from 'vitest';
import {crudApi} from '@/lib/api-client';
import LedgerPage from './page';

vi.mock('@/lib/first-site',()=>({firstSite:true}));
vi.mock('@/lib/api-client',()=>({crudApi:{list:vi.fn()}}));
vi.mock('@/components/PageHeader',()=>({default:()=>null}));
vi.mock('@/contexts/LanguageContext',()=>({useLanguage:()=>({lang:'zh',t:(_:string,text:string)=>text})}));
it('044 filters batch and document together, resets the filters and distinguishes access denial from zero',async()=>{
  vi.stubGlobal('React',React);vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const list=vi.mocked(crudApi.list);
  try {
    list.mockResolvedValueOnce({code:200,total:51,data:[]}).mockResolvedValueOnce({code:200,total:0,data:[]})
      .mockRejectedValueOnce(new Error('403 无权访问'));
    await act(async()=>root.render(<LedgerPage/>));
    expect(host.querySelector('b')?.textContent).toBe('51');
    const form=host.querySelector('form')!;
    form.querySelector<HTMLInputElement>('[name=batch_no]')!.value=' EGG-01 ';
    form.querySelector<HTMLInputElement>('[name=ref_no]')!.value=' PIN-01 ';
    await act(async()=>form.requestSubmit());
    expect(list).toHaveBeenLastCalledWith('inv_ledger',{batch_no:'EGG-01',ref_no:'PIN-01',withTotal:true,limit:50,offset:0},expect.anything());
    expect(host.querySelector('b')?.textContent).toBe('0');
    await act(async()=>form.reset());
    expect(list).toHaveBeenLastCalledWith('inv_ledger',{withTotal:true,limit:50,offset:0},expect.anything());
    expect(host.querySelector('b')?.textContent).toBe('—');expect(host.textContent).toContain('403 无权访问');
  } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
