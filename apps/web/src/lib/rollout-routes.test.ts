import {afterEach, expect, it, vi} from 'vitest';
import type {PermissionChecker} from '@/components/layout/Sidebar';

const targets=[
  ['/breeding/flock-lifecycle','MENU_FARM_DATA',true],
  ['/packaging/daily-report','MENU_PKG_OP',false],
  ['/quality/backward','MENU_QA_MGR',false],
  ['/sales2/inventory','MENU_INV_BATCH',false],
  ['/warehouse/warehouses','MENU_WMS_MASTER',true],
] as const;
afterEach(()=>{vi.unstubAllEnvs();vi.resetModules();});
const grant=(permission:string):PermissionChecker=>(code,action='V')=>code===permission&&action==='V';

it.each([true,false])('keeps all five original links and permission boundaries (first site %s)',async pilot=>{
  vi.stubEnv('NEXT_PUBLIC_FIRST_SITE',pilot?'1':'0');
  const {findMenuItemByPath,canAccessPath,getVisibleMenu,MENU}=await import('@/components/layout/Sidebar');
  for(const [path,permission,inScope] of targets){
    expect(findMenuItemByPath(path)?.perm,path).toBe(permission);
    expect(canAccessPath(path,grant(permission)),path).toBe(!pilot||inScope);
    expect(canAccessPath(path,grant('UNRELATED')),path).toBe(false);
  }
  expect(canAccessPath('/packaging/daily-report',grant('MENU_PKG_MGR'))).toBe(!pilot);
  expect(canAccessPath('/warehouse/warehouses',grant('MENU_MD_WAREHOUSE'))).toBe(false);
  expect(canAccessPath('/sales2/inventory',grant('MENU_WMS_VIEW'))).toBe(false);
  const route='/sales2/inventory';
  const matching=(items:typeof MENU)=>items.flatMap(i=>[i,...(i.children??[])]).filter(i=>i.path===route);
  expect(matching(MENU).map(i=>[i.id,i.perm])).toEqual([['inv-batch','MENU_INV_BATCH']]);
  for(const grants of [[],['MENU_INV_BATCH'],['MENU_SALES2_INVENTORY'],['MENU_WMS_VIEW'],['MENU_INV_BATCH','MENU_SALES2_INVENTORY']]){
    const check:PermissionChecker=(code,action='V')=>!!code&&grants.includes(code)&&action==='V';
    const visible=!pilot&&grants.includes('MENU_INV_BATCH');
    expect(matching(getVisibleMenu(check))).toHaveLength(visible?1:0);
    expect(canAccessPath(route,check)).toBe(visible);
    expect(canAccessPath(route+'/',check)).toBe(visible);
  }
  expect(canAccessPath('/sales2/inventory',grant('MENU_SALES2_INVENTORY'))).toBe(false);
});
