import { getStore } from '@netlify/blobs';
import { getDatabase } from '@netlify/database';
import { verifyRequestOrigin } from '@netlify/identity';
import type { Config, Context } from '@netlify/server';
import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/netlify-db';
import { galleryPhotos } from '../../db/schema.ts';

const createDb = () => drizzle({ client: getDatabase() });
let db: ReturnType<typeof createDb> | undefined;
const database = () => db ??= createDb();
const maxPhotoBytes = 10 * 1024 * 1024;
const maxThumbBytes = 512 * 1024;
const base = '/api/gallery';
const mediaPath = /^\/api\/gallery\/media\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/(photo|thumb)$/;
const noStore = { 'Cache-Control': 'no-store' };
const fail = (status: number, error: string) => Response.json({ error }, { status, headers: noStore });
const photos = () => getStore({ name: 'gallery-photos', consistency: 'strong' });

export const config: Config = { path: ['/api/gallery', '/api/gallery/*'] };

async function checkOwner(context: Context) {
  const ownerEmail = process.env.GALLERY_OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail) return Response.json({ code: 'preview_only', error: 'Publishing is not configured yet.' }, { status: 503, headers: noStore });
  const session = context.cookies.get('nf_jwt');
  if (!session) return fail(401, 'Sign in to upload photos.');
  if (!context.site.url) return fail(503, 'Owner sign-in is temporarily unavailable.');

  const identity = new URL('/.netlify/identity/user', context.site.url);
  identity.protocol = 'https:';
  const response = await fetch(identity, {
    headers: { Authorization: `Bearer ${session}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 401 || response.status === 403) return fail(401, 'Sign in again to upload photos.');
  if (!response.ok) return fail(503, 'Owner sign-in is temporarily unavailable.');
  const user = await response.json();
  if (user.email?.trim().toLowerCase() !== ownerEmail || !user.confirmed_at || !(user.confirmation_sent_at || user.invited_at)) {
    return fail(403, 'Only the verified gallery owner can publish photos.');
  }
  return null;
}

function photoType(bytes: Uint8Array) {
  const header = Buffer.from(bytes);
  if (header.length < 12) return '';
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) return 'image/jpeg';
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6))) return 'image/gif';
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

async function upload(request: Request) {
  const contentType = request.headers.get('content-type') ?? '';
  if (!request.body || !contentType.startsWith('multipart/form-data;')) return fail(400, 'Select a photo first.');
  const maxRequestBytes = maxPhotoBytes + maxThumbBytes + 16 * 1024;
  if (Number(request.headers.get('content-length')) > maxRequestBytes) return fail(413, 'Each photo must be under 10 MB.');

  let received = 0;
  const bounded = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > maxRequestBytes) controller.error(new Error('Upload too large'));
      else controller.enqueue(chunk);
    },
  }));
  let form: FormData;
  try {
    form = await new Response(bounded, { headers: { 'Content-Type': contentType } }).formData();
  } catch {
    return received > maxRequestBytes ? fail(413, 'Each photo must be under 10 MB.') : fail(400, 'This upload could not be read.');
  }

  const album = form.get('album');
  const photo = form.get('photo');
  const thumb = form.get('thumb');
  const w = Number(form.get('w'));
  const h = Number(form.get('h'));
  if (typeof album !== 'string' || !album.trim() || album.trim().length > 80 || album.includes('\0')) {
    return fail(400, 'Enter an album name of up to 80 characters.');
  }
  if (!(photo instanceof File) || !(thumb instanceof File) || !photo.size || !thumb.size) return fail(400, 'Select a readable photo.');
  if (photo.size > maxPhotoBytes || thumb.size > maxThumbBytes) return fail(413, 'This photo or its preview is too large.');
  if (![w, h].every((size) => Number.isSafeInteger(size) && size > 0 && size <= 20000)) return fail(400, 'This photo has unsupported dimensions.');
  const type = photoType(new Uint8Array(await photo.slice(0, 12).arrayBuffer()));
  if (!type || photoType(new Uint8Array(await thumb.slice(0, 12).arrayBuffer())) !== 'image/jpeg') {
    return fail(415, 'Use JPG, PNG, WebP or GIF photos.');
  }

  const id = randomUUID();
  const store = photos();
  try {
    const stored = await Promise.allSettled([store.set(`${id}/photo`, photo), store.set(`${id}/thumb`, thumb)]);
    if (stored.some((result) => result.status === 'rejected')) throw new Error('Images could not be stored');
    await database().insert(galleryPhotos).values({ id, album: album.trim(), name: photo.name.replace(/\0/g, '').slice(0, 120), type, w, h });
  } catch (error) {
    await Promise.allSettled([store.delete(`${id}/photo`), store.delete(`${id}/thumb`)]);
    throw error;
  }
  return Response.json({ id }, { status: 201, headers: noStore });
}

export default async function handler(request: Request, context: Context) {
  const path = new URL(request.url).pathname.replace(/\/$/, '');
  try {
    if (path === `${base}/owner` && request.method === 'GET') {
      return await checkOwner(context) ?? Response.json({ owner: true }, { headers: noStore });
    }
    if (path === base && request.method === 'POST') {
      try { verifyRequestOrigin(request, { allowedOrigins: [context.url.origin] }); }
      catch { return fail(403, 'Open the gallery directly before uploading.'); }
      const denied = await checkOwner(context);
      return denied ?? await upload(request);
    }
    if (path === base && request.method === 'GET') {
      const rows = await database().select({
        id: galleryPhotos.id, album: galleryPhotos.album, name: galleryPhotos.name,
        type: galleryPhotos.type, w: galleryPhotos.w, h: galleryPhotos.h,
      }).from(galleryPhotos).orderBy(desc(galleryPhotos.createdAt), desc(galleryPhotos.id));
      return Response.json({ photos: rows }, { headers: noStore });
    }
    const media = path.match(mediaPath);
    if (media && request.method === 'GET') {
      const [, id, variant] = media;
      const [row] = await database().select({ type: galleryPhotos.type }).from(galleryPhotos).where(eq(galleryPhotos.id, id)).limit(1);
      if (!row) return fail(404, 'Photo not found.');
      const stream = await photos().get(`${id}/${variant}`, { type: 'stream' });
      if (!stream) return fail(404, 'Photo not found.');
      return new Response(stream, { headers: {
        'Content-Type': variant === 'thumb' ? 'image/jpeg' : row.type,
        'Cache-Control': 'public, max-age=300',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
      } });
    }
    return fail(404, 'Gallery endpoint not found.');
  } catch {
    console.error('Gallery request failed', { method: request.method, requestId: context.requestId });
    return fail(503, 'The gallery is temporarily unavailable. Please try again.');
  }
}
