import { Catalog } from './catalog';
import { Item } from './core';

export function policyAt(c: Catalog, company: Item, station: Item | undefined, time: Date) {
  const options = [...c.items.filter((x) => x.kind === 'policy'), ...c.policyHistory]
    .filter(
      (x) =>
        x.company === company.id &&
        x.state === 'ACTIVE' &&
        (!x.data.start || Date.parse(x.data.start) <= time.getTime()) &&
        (!x.data.end || Date.parse(x.data.end) > time.getTime()),
    )
    .sort((x, y) => y.version - x.version);
  const p =
    (station && options.find((x) => x.data.station === station.id)) ||
    options.find((x) => !x.data.station) ||
    company;
  const timezone = p.kind === 'company' && station ? station.data.timezone : p.data.timezone;
  const result = dates(timezone, p.data.cutoff, time);
  // The old cut closes the previous production day. A later new cut may not reopen it.
  if (p.kind === 'policy' && p.data.start) {
    const first = dates(timezone, '00:00', new Date(p.data.start)).production;
    if (result.production < first) result.production = first;
  }
  return { ...result, id: p.id, version: p.version, station: station?.id, siteVersion: station?.version };
}
export function dates(timezone: string, cutoff: string, time: Date) {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  });
  const part = Object.fromEntries(fmt.formatToParts(time).map((x) => [x.type, x.value]));
  const inventory = [part.year, part.month, part.day].join('-');
  const day = new Date(inventory + 'T00:00:00Z');
  if (part.hour + ':' + part.minute >= cutoff) day.setUTCDate(day.getUTCDate() + 1);
  return {
    production: day.toISOString().slice(0, 10),
    inventory,
    period: inventory.slice(0, 7),
    timezone,
    cutoff,
  };
}
