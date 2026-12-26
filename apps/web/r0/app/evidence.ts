import { request } from './client';
import { reserveRequest, releaseRequest } from './intent-store';

export async function uploadProof(file: File, owner: string, op: string, company: unknown, anchor: unknown) {
  if (file.size > 2097152) throw Error('附件不得超过 2 MB');
  const content = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(Error('无法读取附件'));
    r.readAsDataURL(file);
  });
  const upload = {
    company: company,
    anchor: anchor,
    content,
  };
  // Only the digest and a separate opaque request ID survive a lost upload response.
  // A different user, scope, action or file cannot consume the pending upload.
  const bytes = new TextEncoder().encode(JSON.stringify([owner, op, upload]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const slot = 'pilot-upload-' + Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('');
  const uploadId = await reserveRequest(slot, crypto.randomUUID());

  const fileId = (await request('upload', { ...upload, key: uploadId })).id;
  await releaseRequest(slot, uploadId);
  return fileId;
}
