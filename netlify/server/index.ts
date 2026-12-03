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
const maxVideoBytes = 25 * 1024 * 1024;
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
  if (!session) return fail(401, 'Sign in to upload photos or videos.');
  if (!context.site.url) return fail(503, 'Owner sign-in is temporarily unavailable.');

  const identity = new URL('/.netlify/identity/user', context.site.url);
  identity.protocol = 'https:';
  const response = await fetch(identity, {
    headers: { Authorization: `Bearer ${session}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 401 || response.status === 403) return fail(401, 'Sign in again to upload photos or videos.');
  if (!response.ok) return fail(503, 'Owner sign-in is temporarily unavailable.');
  const user = await response.json();
  if (user.email?.trim().toLowerCase() !== ownerEmail || !user.confirmed_at || !(user.confirmation_sent_at || user.invited_at)) {
    return fail(403, 'Only the verified gallery owner can publish photos or videos.');
  }
  return null;
}

function mediaType(header: Buffer) {
  if (header.length < 12) return '';
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) return 'image/jpeg';
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6))) return 'image/gif';
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (header.toString('latin1', 4, 8) === 'ftyp') {
    const end = Math.min(header.readUInt32BE(0), header.length);
    const isMp4Brand = (offset: number) => /^(isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|hvc1|hev1)$/.test(header.toString('latin1', offset, offset + 4));
    if (end >= 16 && isMp4Brand(8)) return 'video/mp4';
    for (let offset = 16; offset + 4 <= end; offset += 4) if (isMp4Brand(offset)) return 'video/mp4';
  }
  if (header.readUInt32BE(0) === 0x1a45dfa3 && header.includes(Buffer.from('4282847765626d', 'hex'))) return 'video/webm';
  return '';
}

async function upload(request: Request) {
  const contentType = request.headers.get('content-type') ?? '';
  if (!request.body || !contentType.startsWith('multipart/form-data;')) return fail(400, 'Select a photo or video first.');
  const maxRequestBytes = maxVideoBytes + maxThumbBytes + 16 * 1024;
  if (Number(request.headers.get('content-length')) > maxRequestBytes) return fail(413, 'Videos can be up to 25 MB and photos up to 10 MB.');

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
    return received > maxRequestBytes ? fail(413, 'Videos can be up to 25 MB and photos up to 10 MB.') : fail(400, 'This upload could not be read.');
  }

  const album = form.get('album');
  const file = form.get('media') ?? form.get('photo');
  const thumb = form.get('thumb');
  const w = Number(form.get('w'));
  const h = Number(form.get('h'));
  if (typeof album !== 'string' || !album.trim() || album.trim().length > 80 || album.includes('\0')) {
    return fail(400, 'Enter an album name of up to 80 characters.');
  }
  if (!(file instanceof File) || !(thumb instanceof File) || !file.size || !thumb.size) return fail(400, 'Select a readable photo or video.');
  const type = mediaType(Buffer.from(await file.slice(0, 256).arrayBuffer()));
  if (!type || mediaType(Buffer.from(await thumb.slice(0, 12).arrayBuffer())) !== 'image/jpeg') {
    return fail(415, 'Use JPG, PNG, WebP or GIF photos, or MP4 or WebM videos.');
  }
  const isVideo = type.startsWith('video/');
  if (file.size > (isVideo ? maxVideoBytes : maxPhotoBytes)) return fail(413, isVideo ? 'Videos can be up to 25 MB.' : 'Photos can be up to 10 MB.');
  if (thumb.size > maxThumbBytes) return fail(413, 'The preview is too large.');
  if (![w, h].every((size) => Number.isSafeInteger(size) && size > 0 && size <= 20000)) return fail(400, 'This file has unsupported dimensions.');

  const id = randomUUID();
  const store = photos();
  try {
    const stored = await Promise.allSettled([store.set(`${id}/photo`, file), store.set(`${id}/thumb`, thumb)]);
    if (stored.some((result) => result.status === 'rejected')) throw new Error('Media could not be stored');
    await database().insert(galleryPhotos).values({ id, album: album.trim(), name: file.name.replace(/\0/g, '').slice(0, 120), type, w, h, bytes: file.size });
  } catch (error) {
    await Promise.allSettled([store.delete(`${id}/photo`), store.delete(`${id}/thumb`)]);
    throw error;
  }
  return Response.json({ id }, { status: 201, headers: noStore });
}

function videoRange(header: string | null, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header ?? '');
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start > end ? false : { start, end };
}

function streamRange(stream: ReadableStream<Uint8Array>, start: number, end: number) {
  let offset = 0;
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const nextOffset = offset + chunk.byteLength;
      if (nextOffset > start && offset <= end) {
        controller.enqueue(chunk.subarray(Math.max(0, start - offset), end + 1 - offset));
      }
      offset = nextOffset;
      if (offset > end) controller.terminate();
    },
  }));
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
    if (media && (request.method === 'GET' || request.method === 'HEAD')) {
      const [, id, variant] = media;
      const [row] = await database().select({ type: galleryPhotos.type, bytes: galleryPhotos.bytes }).from(galleryPhotos).where(eq(galleryPhotos.id, id)).limit(1);
      if (!row) return fail(404, 'Media not found.');
      const headers = new Headers({
        'Content-Type': variant === 'thumb' ? 'image/jpeg' : row.type,
        'Cache-Control': 'public, max-age=300',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
      });
      const size = variant === 'photo' ? row.bytes : null;
      const seekable = !!size && row.type.startsWith('video/');
      if (size) headers.set('Content-Length', String(size));
      if (seekable) headers.set('Accept-Ranges', 'bytes');
      if (request.method === 'HEAD') return new Response(null, { headers });
      const range = seekable ? videoRange(request.headers.get('range'), size) : null;
      if (range === false) return new Response(null, {
        status: 416,
        headers: { ...noStore, 'Content-Range': `bytes */${size}` },
      });
      const stream = await photos().get(`${id}/${variant}`, { type: 'stream' });
      if (!stream) return fail(404, 'Media not found.');
      if (range) {
        headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
        headers.set('Content-Length', String(range.end - range.start + 1));
        return new Response(streamRange(stream, range.start, range.end), { status: 206, headers });
      }
      return new Response(stream, { headers });
    }
    return fail(404, 'Gallery endpoint not found.');
  } catch {
    console.error('Gallery request failed', { method: request.method, requestId: context.requestId });
    return fail(503, 'The gallery is temporarily unavailable. Please try again.');
  }
}
