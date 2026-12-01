'use client';

import { useEffect, useState } from 'react';
import { farmProductionApi } from '@/lib/api-client';

export interface VetFlock {
  flock_no: string;
  house_code: string;
  farm_code: string;
  site_code: string;
  company_code: string;
  current_qty: number;
}

export function useVetFlocks() {
  const [flocks, setFlocks] = useState<VetFlock[]>([]);
  useEffect(() => {
    let active = true;
    farmProductionApi.listVetFlocks().then(({data}) => {
      if (active) setFlocks(data.map(row => ({
        flock_no: String(row.flock_no), house_code: String(row.house_code),
        farm_code: String(row.farm_code), site_code: String(row.site_code),
        company_code: String(row.company_code), current_qty: Number(row.current_qty),
      })));
    }).catch(() => { if (active) setFlocks([]); });
    return () => { active = false; };
  }, []);
  return flocks;
}

export function useVetChoices(flock: VetFlock | undefined, material: string, kind: 'VACCINE'|'MEDICATION',
  drawerKey: string, startDate?: string) {
  type Rows = Record<string,unknown>[];
  const [catalog,setCatalog] = useState<{key:string;rows:Rows;error?:string}>();
  const [stock,setStock] = useState<{key:string;rows:Rows;error?:string}>();
  const [revision, setRevision] = useState(0);
  const site = flock?.site_code, company = flock?.company_code;
  const catalogKey = JSON.stringify([site,company,kind,drawerKey,revision]);
  const lotKey = JSON.stringify([catalogKey,material,startDate]);
  useEffect(() => {
    if (!site || !company || !drawerKey) return;
    let active = true;
    const list = kind === 'VACCINE' ? farmProductionApi.listImmuneVaccines : farmProductionApi.listVetMedications;
    list({site_code:site,company_code:company})
      .then(({data})=>{if (active) setCatalog({key:catalogKey,rows:data});})
      .catch((e:Error & {status?:number})=>{if (active) setCatalog({key:catalogKey,rows:[],error:e.status===403 ? 'FORBIDDEN' : (e.message || 'FAILED')});});
    return () => {active=false;};
  }, [catalogKey,company,site,kind,drawerKey]);
  useEffect(() => {
    if (!site || !company || !material || !drawerKey) return;
    let active = true;
    const list = kind === 'VACCINE' ? farmProductionApi.listImmuneInventoryBatches : farmProductionApi.listMedicineLots;
    list({site_code:site,company_code:company,material_code:material,...(startDate ? {start_date:startDate} : {})})
      .then(({data})=>{if(active) setStock({key:lotKey,rows:data});})
      .catch((e:Error & {status?:number})=>{if(active) setStock({key:lotKey,rows:[],error:e.status===403 ? 'FORBIDDEN' : (e.message || 'FAILED')});});
    return () => {active=false;};
  },[lotKey,company,site,material,startDate,kind,drawerKey]);
  const currentCatalog = catalog?.key === catalogKey ? catalog : undefined;
  const currentStock = stock?.key === lotKey ? stock : undefined;
  return {
    materials: currentCatalog?.rows ?? [],
    lots: currentStock?.rows ?? [],
    catalogLoading: !!(site && company && drawerKey && !currentCatalog),
    lotLoading: !!(site && company && drawerKey && material && !currentStock),
    catalogError: currentCatalog?.error,
    lotError: currentStock?.error,
    error: currentCatalog?.error || currentStock?.error || '',
    refresh: () => setRevision(value => value + 1),
  };
}
