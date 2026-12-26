// Keep the calendar independent of the database, authentication and module registry.
// The catalogue supplies approved records and historical policy snapshots.
type CalendarRecord = {
  id: string;
  kind: string;
  company: string;
  version: number;
  state: string;
  data: Readonly<Record<string, string>>;
};

type CalendarSource = {
  items: readonly CalendarRecord[];
  policyHistory: readonly CalendarRecord[];
};

export function dates(timezone: string, cutoff: string, time: Date) {
  if (!timezone || !/^([01]\d|2[0-3]):[0-5]\d$/.test(cutoff) || !Number.isFinite(time.getTime())) {
    throw new RangeError('Invalid business calendar');
  }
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
  // Advancing the production label never advances the local stock date.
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

export function policyAt(
  source: CalendarSource,
  company: CalendarRecord,
  station: CalendarRecord | undefined,
  time: Date,
) {
  if (
    company.kind !== 'company' || company.state !== 'ACTIVE' ||
    (station && (station.kind !== 'station' || station.company !== company.id || station.state !== 'ACTIVE'))
  ) {
    throw new RangeError('Invalid calendar scope');
  }

  const instant = time.getTime();
  const options = [...source.items, ...source.policyHistory]
    .filter(
      (row) =>
        row.kind === 'policy' &&
        row.company === company.id &&
        row.state === 'ACTIVE' &&
        (!row.data.start || Date.parse(row.data.start) <= instant) &&
        (!row.data.end || instant < Date.parse(row.data.end)),
    )
    .sort((a, b) => b.version - a.version);
  const policy =
    (station && options.find((row) => row.data.station === station.id)) ||
    options.find((row) => !row.data.station) ||
    company;
  // A company policy supplies a default cutoff, not a replacement for the station's clock.
  const timezone = station ? station.data.timezone : company.data.timezone;
  const result = dates(timezone, policy.data.cutoff, time);
  if (timezone !== company.data.timezone) {
    result.period = dates(company.data.timezone, company.data.cutoff, time).period;
  }
  if (policy.kind === 'policy' && policy.data.station && policy.data.start) {
    // Only station overrides can move the cutoff. Their approved start is the prior cutoff.
    const first = dates(timezone, '00:00', new Date(policy.data.start)).production;
    if (result.production < first) result.production = first;
  }
  return {
    ...result,
    id: policy.id,
    version: policy.version,
    station: station?.id,
    siteVersion: station?.version,
  };
}
