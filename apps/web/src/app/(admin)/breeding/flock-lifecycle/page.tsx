import { firstSite } from '@/lib/first-site';
import { redirect } from 'next/navigation';
import { lifecycleLegacyLocation, type LegacySearch } from '@/components/breeding/flock-lifecycle-workspace';

export default async function Page({ searchParams }: { searchParams: Promise<LegacySearch> }) {
  if (firstSite) return null; // The pilot layout renders the read-only occupancy register.
  redirect(lifecycleLegacyLocation(false, await searchParams));
}
