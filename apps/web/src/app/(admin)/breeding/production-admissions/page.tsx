import ProductionCutoverWorkbench from '@/components/breeding/ProductionCutoverWorkbench';
import { firstSite } from '@/lib/first-site';
import { notFound } from 'next/navigation';

export default function ProductionAdmissions() {
  if (!firstSite) notFound();
  return <ProductionCutoverWorkbench />;
}
