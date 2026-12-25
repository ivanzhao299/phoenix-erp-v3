'use client';
import { useMobilePermission } from '@/hooks/useMobilePermission';
import { usePermission } from '@/hooks/usePermission';
import ProductionReportForm from '@/components/breeding/ProductionReportForm';

export default function ProductionReports(){
  const mobile=useMobilePermission('production_reports');const {user}=usePermission('MENU_FARM_DAILY');
  return mobile.allowed?<ProductionReportForm key={String(user.userId??user.id??user.username??'')}/>:null;
}
