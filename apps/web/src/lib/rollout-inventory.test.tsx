/** @vitest-environment jsdom */
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach, expect, it, vi} from 'vitest';
import InventoryPage from '@/app/(admin)/sales2/inventory/page';

const permissions=vi.hoisted(()=>new Set<string>());
const mode=vi.hoisted(()=>({firstSite:false}));
vi.mock('@/lib/first-site',()=>mode);
vi.mock('@/hooks/usePermission',()=>({usePermission:(code:string)=>({
  canView:permissions.has(code+':V'),canCreate:permissions.has(code+':C'),
})}));
vi.mock('@/hooks/useProductGrades',()=>({useProductGrades:()=>({grades:[]})}));
vi.mock('@/hooks/useMasterNames',()=>({useMasterNames:()=>({})}));
vi.mock('@/components/PageHeader',()=>({default:()=>null}));
vi.mock('@/contexts/LanguageContext',()=>({useLanguage:()=>({lang:'zh',t:(_:string,value:string)=>value})}));
vi.mock('@/components/design-system',()=>({LoadingSkeleton:()=>null}));
afterEach(()=>{vi.unstubAllGlobals();permissions.clear();mode.firstSite=false;});

it.each([
  [true,true,true,false,false],
  [false,false,true,false,false],
  [false,true,false,true,false],
  [false,true,true,true,true],
])('inventory page rejects out-of-scope data and separates read/create (%s %s %s)',async(pilot,read,create,loads,writes)=>{
  mode.firstSite=pilot;
  permissions.add('MENU_SALES2_INVENTORY:V');
  if(read)permissions.add('MENU_INV_BATCH:V');
  if(create)permissions.add('MENU_SALES2_INVENTORY:C');
  const fetcher=vi.fn(async(url:string)=>({ok:true,json:async()=>url.endsWith('/stats')?null:[]}));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('fetch',fetcher);
  const host=document.createElement('div'),root=createRoot(host);
  try{
    await act(async()=>root.render(<InventoryPage/>));
    expect(fetcher.mock.calls.some(([url])=>url.includes('/inventory/batches?'))).toBe(loads);
    if(!loads)expect(fetcher).not.toHaveBeenCalled();
    expect(host.textContent?.includes('创建批次')).toBe(writes);
  }finally{await act(async()=>root.unmount());}
});
