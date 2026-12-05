const revisionPattern = /^[a-f0-9]{40}$/;

export const dynamic = 'force-dynamic';

export function HEAD(request: Request) {
  const currentRevision = process.env.NEXT_PUBLIC_BUILD_SHA ?? '';
  const clientRevision = request.headers.get('X-Phoenix-Web-Revision') ?? '';
  const outdated = revisionPattern.test(currentRevision) && revisionPattern.test(clientRevision)
    && currentRevision !== clientRevision;
  return new Response(null, {
    status: outdated ? 409 : 204,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
