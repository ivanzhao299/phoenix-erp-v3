/** @vitest-environment jsdom */
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach, expect, it,vi} from 'vitest';
import Backward from '@/app/(admin)/quality/backward/page';
import request from '@/lib/api-client';

vi.mock('@/lib/api-client',()=>({default:vi.fn()}));
vi.mock('@/components/PageHeader',()=>({default:()=>null}));
vi.mock('@/components/design-system',()=>({EmptyState:()=>null,fieldInputStyle:{}}));
vi.mock('@/contexts/LanguageContext',()=>({useLanguage:()=>({lang:'zh',t:(_:string,value:string)=>value})}));
vi.mock('@/hooks/useMasterNames',()=>({useMasterNames:()=>({})}));
afterEach(()=>{vi.unstubAllGlobals();vi.resetAllMocks();});
it('preserves the backward endpoint and keeps sale and batch parameters separate on the old route',async()=>{
  vi.stubGlobal('React',React);vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const host=document.createElement('div'),root=createRoot(host);
  vi.mocked(request).mockRejectedValue(new Error('scope denied'));
  try{
    await act(async()=>root.render(<Backward/>));
    const input=host.querySelector('input')!,select=host.querySelector('select')!;
    for(const mode of ['batch_no','sale_no']){
      act(()=>{select.value=mode;select.dispatchEvent(new Event('change',{bubbles:true}));});
      act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,' A&B+1 ');
        input.dispatchEvent(new Event('input',{bubbles:true}));});
      await act(async()=>{host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
      expect(request).toHaveBeenLastCalledWith('/quality/trace/backward?'+mode+'=A%26B%2B1');
      expect(host.querySelector('[role=alert]')?.textContent).toContain('scope denied');
    }
  } finally{await act(async()=>root.unmount());}
});
