import { admissionDays } from './preflight';
import { plus } from './operations-store';

function fixture() {
  const start = '2026-12-30';
  const run = (offset: number) => ({
    warehouse: 'W',
    mode: 'TIMER',
    day: plus(start, offset),
    digest: String(offset).repeat(64),
    at_time: new Date(plus(start, offset + 1) + 'T05:01:59.999+07:00'),
  });
  const runs = [0, 1, 2, 3].map(run);
  const docs = runs.map((r) => ({
    kind: 'close',
    stage: 'SEALED',
    anchor: 'W',
    author: 'maker',
    data: { day: r.day, reviewer: 'checker', digest: r.digest },
  }));
  docs.push({ ...docs[0], kind: 'opening', stage: 'POSTED', data: { ...docs[0].data, digest: '' } });
  // 05:00 at UTC+7 is 22:00 UTC on the preceding calendar date.
  const inventory = (t: Date) => new Date(t.getTime() + 7200000).toISOString().slice(0, 10);
  const people = new Map([
    ['maker', 'person-a'],
    ['alias', 'person-a'],
    ['checker', 'person-b'],
  ]);
  const count = (n = 4) => admissionDays('W', plus(start, n), docs, runs, inventory, people);
  return { docs, runs, count };
}
test('admission excludes opening day and uses the policy boundary through a year change', () => {
  const { runs, count } = fixture();
  expect([1, 2, 3, 4].map((n) => count(n))).toEqual([0, 1, 2, 3]);
  runs[2].at_time = new Date('2027-01-02T05:02:00+07:00');
  expect(count()).toBe(2);
  runs[2].at_time = new Date('2027-01-02T05:00:00+07:00');
  expect(count()).toBe(3);
  runs[2].at_time = new Date('2027-01-02T04:59:59+07:00');
  expect(count()).toBe(2);
});
test('missing, duplicate, catch-up, self-reviewed and unrelated evidence cannot qualify a warehouse', () => {
  type Input = ReturnType<typeof fixture>;
  const failures: ((input: Input) => void)[] = [
    ({ runs }) => runs.push(runs[1]),
    ({ docs }) => docs.push(docs[1]),
    ({ runs }) => {
      runs[1].mode = 'CATCHUP';
    },
    ({ runs }) => {
      runs[1].mode = 'SIMULATION';
    },
    ({ docs }) => {
      docs[1].anchor = 'B';
    },
    ({ runs }) => {
      runs[1].warehouse = 'B';
    },
    ({ docs }) => {
      docs[1].stage = 'PENDING';
    },
    ({ docs }) => {
      docs[1].data.digest = 'a'.repeat(64);
    },
    ({ docs }) => {
      docs[1].data.reviewer = docs[1].author;
    },
    ({ docs }) => {
      docs[1].data.reviewer = '';
    },
    ({ docs }) => {
      docs[1].data.reviewer = 'alias';
    },
    ({ docs }) => {
      docs[1].data.reviewer = 'unknown';
    },
    ({ runs }) => {
      runs[1].at_time = new Date(NaN);
    },
  ];
  for (const change of failures) {
    const f = fixture();
    change(f);
    expect(f.count()).toBe(2);
  }
  const f = fixture();
  f.docs[4].data.reviewer = f.docs[4].author;
  expect(f.count()).toBe(0);
  f.docs[4].data.reviewer = 'alias';
  expect(f.count()).toBe(0);
  f.docs.pop();
  expect(f.count()).toBe(0);
});
