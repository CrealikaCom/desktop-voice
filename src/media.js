// Sending a file to the Crealika media library of the signed-in user, with an access token
// issued for the media library (public address, three steps: start, parts, complete).
import { createHash } from 'node:crypto';

// The media library of each Crealika ID; CREALIKA_MEDIA_URL replaces it for development.
const KNOWN = { 'https://crealika.com/auth': 'https://media.crealika.com' };

export class MediaError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// The media library address for this session, or null when the user has not allowed access.
export function mediaUrl(session, env = process.env) {
  if (session?.mode !== 'signed-in') return null;
  const url = env.CREALIKA_MEDIA_URL || KNOWN[session.issuer];
  return url && (session.resources ?? []).includes(url) ? url : null;
}

// token(): { access_token } for the media library, or null. Returns the created asset.
export async function uploadFile({ base, token, bytes, filename, title, metadata }) {
  const t = await token();
  if (!t) throw new MediaError(401, 'sign_in', 'Sign in again in Crealika Desktop to use the media library');
  const auth = { authorization: `Bearer ${t.access_token}` };
  const call = async (pathname, init) => {
    const res = await fetch(new URL(pathname, base), { ...init, headers: { ...auth, ...init.headers }, signal: AbortSignal.timeout(120000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new MediaError(502, 'media', `media library: ${body.error ?? `HTTP ${res.status}`}`);
    return body;
  };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const upload = await call('/api/v1/uploads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ size: bytes.length, sha256, filename }),
  });
  for (let i = 0; i < upload.chunks; i++) {
    const part = bytes.subarray(i * upload.chunkSize, (i + 1) * upload.chunkSize);
    const res = await fetch(new URL(upload.chunkPath.replace('{index}', String(i)), base), {
      method: 'PUT',
      headers: { ...auth, 'content-length': String(part.length), 'content-type': 'application/octet-stream' },
      body: part,
      signal: AbortSignal.timeout(120000),
    });
    await res.body?.cancel();
    if (!res.ok) throw new MediaError(502, 'media', `media library: part ${i}: HTTP ${res.status}`);
  }
  return call(`/api/v1/uploads/${encodeURIComponent(upload.uploadId)}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, metadata }),
  });
}
