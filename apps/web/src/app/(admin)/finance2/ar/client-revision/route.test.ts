import { afterEach, expect, test, vi } from 'vitest';
import { HEAD } from './route';

const currentRevision = '1'.repeat(40);
const olderRevision = '2'.repeat(40);

function probe(revision: string) {
  return HEAD(new Request('https://example.invalid/finance2/ar/client-revision', {
    method: 'HEAD',
    headers: { 'X-Phoenix-Web-Revision': revision },
  }));
}

afterEach(() => vi.unstubAllEnvs());

test('compares Web build revisions on each request without storing the result', () => {
  vi.stubEnv('NEXT_PUBLIC_BUILD_SHA', currentRevision);
  expect(probe(currentRevision).status).toBe(204);
  const outdated = probe(olderRevision);
  expect(outdated.status).toBe(409);
  expect(outdated.headers.get('Cache-Control')).toBe('private, no-store');
  expect(outdated.body).toBeNull();
});

test('allows verification to continue when development has no known build revision', () => {
  vi.stubEnv('NEXT_PUBLIC_BUILD_SHA', 'unknown');
  expect(probe(olderRevision).status).toBe(204);
  vi.stubEnv('NEXT_PUBLIC_BUILD_SHA', currentRevision);
  expect(probe('').status).toBe(204);
});
