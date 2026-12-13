'use strict';
const express = require('express');
const multer = require('multer');

const STORE = process.env.SHOPIFY_STORE || '';
const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN || '';
const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || '';
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || '';
const CONFIGURED = Boolean(STORE && (TOKEN || (CLIENT_ID && CLIENT_SECRET)));
const API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-01';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const TYPE = 'buyer_review';
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_DIRECT_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_DIRECT_VIDEO_BYTES = 1024 * 1024 * 1024;
const STAGED_HOST = /^shopify-[a-z0-9-]+\.storage\.googleapis\.com$/;
const MAX_VIDEO_BYTES = 60 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'];

const app = express();
app.set('trust proxy', 1);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use(express.json({ limit: '50kb' }));

// lets the store owner confirm the key works, without showing it
app.get('/check', async (req, res) => {
  try {
    const d = await gql('{ shop { name } }');
    res.json({ ok: true, shop: d.shop.name });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message.slice(0, 260) });
  }
});

app.get('/', (req, res) => res.json({ ok: true, service: 'dco-reviews', configured: CONFIGURED }));

// at most 5 reviews per hour from one address
const hits = new Map();
function limited(ip, bucket, max) {
  const key = (bucket || 'r') + ':' + ip;
  const cap = max || 5;
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < 3600000);
  if (list.length >= cap) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_BYTES, files: MAX_IMAGES + 1, fields: 20, fieldSize: 20000 },
});

// the store's app gives short-lived keys: ask for one and keep it until shortly before it ends
let cached = { token: '', until: 0 };
async function accessToken() {
  if (TOKEN) return TOKEN;
  if (cached.token && Date.now() < cached.until) return cached.token;
  const r = await fetch(`https://${STORE}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
  });
  const raw = await r.text();
  let j = null;
  try { j = JSON.parse(raw); } catch (e) { j = null; }
  if (!r.ok || !j || !j.access_token) {
    const why = j ? [j.error, j.error_description].filter(Boolean).join(' - ') : raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    throw new Error('Could not get a store key: ' + r.status + ' ' + String(why).slice(0, 160) + ' (secret length ' + CLIENT_SECRET.length + ')');
  }
  cached = { token: j.access_token, until: Date.now() + Math.max(60, (j.expires_in || 3600) - 300) * 1000 };
  return cached.token;
}

async function gql(query, variables) {
  const token = await accessToken();
  const r = await fetch(`https://${STORE}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  if (r.status === 401) cached = { token: '', until: 0 };
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.errors) throw new Error('Shopify request failed: ' + r.status + ' ' + JSON.stringify(j && j.errors).slice(0, 300));
  return j.data;
}

async function saveFile(file, kind) {
  const d = await gql(
    `mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { field message } } }`,
    { input: [{ filename: file.originalname.replace(/[^\w.\-]+/g, '_').slice(-80) || 'upload', mimeType: file.mimetype, resource: kind, httpMethod: 'POST', fileSize: String(file.size) }] }
  );
  const errs = d.stagedUploadsCreate.userErrors;
  if (errs.length) throw new Error('Upload refused: ' + errs[0].message);
  const target = d.stagedUploadsCreate.stagedTargets[0];
  const form = new FormData();
  target.parameters.forEach((p) => form.append(p.name, p.value));
  form.append('file', new Blob([file.buffer], { type: file.mimetype }), file.originalname);
  const up = await fetch(target.url, { method: 'POST', body: form });
  if (!up.ok) throw new Error('Upload failed: ' + up.status);
  const c = await gql(
    `mutation($files: [FileCreateInput!]!) { fileCreate(files: $files) { files { id } userErrors { field message } } }`,
    { files: [{ originalSource: target.resourceUrl, contentType: kind, alt: 'Customer review ' + (kind === 'VIDEO' ? 'video' : 'photo') }] }
  );
  if (c.fileCreate.userErrors.length) throw new Error('File not saved: ' + c.fileCreate.userErrors[0].message);
  return c.fileCreate.files[0].id;
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, '').trim().slice(0, max);
}

function validate(body, files) {
  const rating = parseInt(body.rating, 10);
  const productId = String(body.product_id || '').trim();
  const out = {
    rating,
    productId,
    author: clean(body.name, 60),
    email: clean(body.email, 120),
    title: clean(body.title, 120),
    text: clean(body.body, 3000),
    images: [],
    video: null,
  };
  if (body.website) return { spam: true };
  if (!(rating >= 1 && rating <= 5)) return { error: 'Please choose a star rating.' };
  if (!/^\d{5,20}$/.test(productId)) return { error: 'Missing product.' };
  if (!out.author) return { error: 'Please enter your name.' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.email)) return { error: 'Please enter a valid email.' };
  if (!out.text && !out.title) return { error: 'Please write a few words.' };
  for (const f of files || []) {
    if (IMAGE_TYPES.includes(f.mimetype)) {
      if (f.size > MAX_IMAGE_BYTES) return { error: 'Each photo must be under 8 MB.' };
      if (out.images.length >= MAX_IMAGES) return { error: 'You can add up to 5 photos.' };
      out.images.push(f);
    } else if (VIDEO_TYPES.includes(f.mimetype)) {
      if (out.video) return { error: 'You can add one video.' };
      out.video = f;
    } else {
      return { error: 'Only JPG, PNG or WebP photos and MP4, MOV or WebM video are accepted.' };
    }
  }
  return { ok: out };
}

function stagedOk(u) {
  try { const x = new URL(String(u)); return x.protocol === 'https:' && STAGED_HOST.test(x.hostname); } catch (e) { return false; }
}

async function fileFromStaged(resourceUrl, kind) {
  const c = await gql(
    `mutation($files: [FileCreateInput!]!) { fileCreate(files: $files) { files { id } userErrors { field message } } }`,
    { files: [{ originalSource: resourceUrl, contentType: kind, alt: 'Customer review ' + (kind === 'VIDEO' ? 'video' : 'photo') }] }
  );
  if (c.fileCreate.userErrors.length) throw new Error('File not saved: ' + c.fileCreate.userErrors[0].message);
  return c.fileCreate.files[0].id;
}

async function saveReview(r, imageIds, videoId) {
  const productGid = 'gid://shopify/Product/' + r.productId;
  const p = await gql(`query($id: ID!) { product(id: $id) { id metafield(namespace: "custom", key: "reviews") { value } } }`, { id: productGid });
  if (!p.product) return false;
  const fields = [
    { key: 'author', value: r.author },
    { key: 'rating', value: String(r.rating) },
    { key: 'date', value: new Date().toISOString().slice(0, 10) },
    { key: 'verified', value: 'false' },
    { key: 'product', value: productGid },
  ];
  if (r.title) fields.push({ key: 'title', value: r.title });
  if (r.text) fields.push({ key: 'body', value: r.text });
  if (imageIds.length) fields.push({ key: 'photo', value: imageIds[0] });
  if (imageIds.length > 1) fields.push({ key: 'photos', value: JSON.stringify(imageIds.slice(1)) });
  if (videoId) fields.push({ key: 'video', value: videoId });
  const m = await gql(
    `mutation($m: MetaobjectCreateInput!) { metaobjectCreate(metaobject: $m) { metaobject { id } userErrors { field message } } }`,
    { m: { type: TYPE, capabilities: { publishable: { status: 'DRAFT' } }, fields } }
  );
  if (m.metaobjectCreate.userErrors.length) throw new Error('Review not saved: ' + m.metaobjectCreate.userErrors[0].message);
  const reviewId = m.metaobjectCreate.metaobject.id;
  let list = [];
  try { list = JSON.parse((p.product.metafield && p.product.metafield.value) || '[]'); } catch (e) { list = []; }
  list.push(reviewId);
  const s = await gql(
    `mutation($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { userErrors { field message } } }`,
    { mf: [{ ownerId: productGid, namespace: 'custom', key: 'reviews', type: 'list.metaobject_reference', value: JSON.stringify(list) }] }
  );
  if (s.metafieldsSet.userErrors.length) throw new Error('Review not linked: ' + s.metafieldsSet.userErrors[0].message);
  console.log('review saved as draft', reviewId, 'product', r.productId, 'photos', imageIds.length, 'video', Boolean(videoId), 'from', r.email);
  return true;
}

function checkFiles(list) {
  const out = [];
  let images = 0;
  let videos = 0;
  for (const f of Array.isArray(list) ? list : []) {
    const type = String((f && f.type) || '');
    const size = Number(f && f.size);
    const name = String((f && f.name) || 'upload').replace(/[^\w.\-]+/g, '_').slice(-80) || 'upload';
    if (!(size > 0)) return { error: 'One of the files is empty.' };
    if (IMAGE_TYPES.includes(type)) {
      images += 1;
      if (images > MAX_IMAGES) return { error: 'You can add up to 5 photos.' };
      if (size > MAX_DIRECT_IMAGE_BYTES) return { error: 'Each photo must be under 20 MB.' };
      out.push({ name, type, size, kind: 'IMAGE' });
    } else if (VIDEO_TYPES.includes(type)) {
      videos += 1;
      if (videos > 1) return { error: 'You can add one video.' };
      if (size > MAX_DIRECT_VIDEO_BYTES) return { error: 'The video must be under 1 GB.' };
      out.push({ name, type, size, kind: 'VIDEO' });
    } else {
      return { error: 'Only JPG, PNG or WebP photos and MP4, MOV or WebM video are accepted.' };
    }
  }
  return { ok: out };
}

// step 1 of a review with files: the shopper's browser asks where to send each file, then sends it straight to Shopify
app.post('/uploads', async (req, res) => {
  try {
    if (!CONFIGURED) return res.status(503).json({ ok: false, error: 'Reviews are not set up yet.' });
    const body = req.body || {};
    if (body.website) return res.json({ ok: true, targets: [] });
    const c = checkFiles(body.files);
    if (c.error) return res.status(400).json({ ok: false, error: c.error });
    if (!c.ok.length) return res.json({ ok: true, targets: [] });
    if (limited(req.ip, 'u', 10)) return res.status(429).json({ ok: false, error: 'Too many uploads from this connection. Please try later.' });
    const d = await gql(
      `mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { field message } } }`,
      { input: c.ok.map((f) => ({ filename: f.name, mimeType: f.type, resource: f.kind, httpMethod: 'POST', fileSize: String(f.size) })) }
    );
    const errs = d.stagedUploadsCreate.userErrors;
    if (errs.length) throw new Error('Upload refused: ' + errs[0].message);
    res.json({ ok: true, targets: d.stagedUploadsCreate.stagedTargets.map((t, i) => ({ url: t.url, resourceUrl: t.resourceUrl, parameters: t.parameters, kind: c.ok[i].kind })) });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ ok: false, error: 'The upload could not be started. Please try again.' });
  }
});

// step 2: the review itself, with the addresses of the files already sent
app.post('/reviews', async (req, res, next) => {
  if (!req.is('application/json')) return next();
  try {
    if (!CONFIGURED) return res.status(503).json({ ok: false, error: 'Reviews are not set up yet.' });
    const body = req.body || {};
    const v = validate(body, []);
    if (v.spam) return res.json({ ok: true });
    if (v.error) return res.status(400).json({ ok: false, error: v.error });
    const photos = Array.isArray(body.photos) ? body.photos.slice(0, MAX_IMAGES) : [];
    const video = body.video ? String(body.video) : '';
    if (photos.some((u) => !stagedOk(u)) || (video && !stagedOk(video))) return res.status(400).json({ ok: false, error: 'The files could not be read.' });
    if (limited(req.ip)) return res.status(429).json({ ok: false, error: 'Too many reviews from this connection. Please try later.' });
    const imageIds = [];
    for (const u of photos) imageIds.push(await fileFromStaged(String(u), 'IMAGE'));
    const videoId = video ? await fileFromStaged(video, 'VIDEO') : null;
    const saved = await saveReview(v.ok, imageIds, videoId);
    if (!saved) return res.status(400).json({ ok: false, error: 'Product not found.' });
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ ok: false, error: 'Your review could not be saved. Please try again.' });
  }
});

app.post('/reviews', (req, res) => {
  upload.any()(req, res, async (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'The video must be under 60 MB.' : 'The files could not be read.';
      return res.status(400).json({ ok: false, error: msg });
    }
    try {
      if (!CONFIGURED) return res.status(503).json({ ok: false, error: 'Reviews are not set up yet.' });
      const v = validate(req.body || {}, req.files);
      if (v.spam) return res.json({ ok: true });
      if (v.error) return res.status(400).json({ ok: false, error: v.error });
      if (limited(req.ip)) return res.status(429).json({ ok: false, error: 'Too many reviews from this connection. Please try later.' });
      const r = v.ok;
      const imageIds = [];
      for (const f of r.images) imageIds.push(await saveFile(f, 'IMAGE'));
      const videoId = r.video ? await saveFile(r.video, 'VIDEO') : null;
      const saved = await saveReview(r, imageIds, videoId);
      if (!saved) return res.status(400).json({ ok: false, error: 'Product not found.' });
      res.json({ ok: true });
    } catch (e) {
      console.error(e.message);
      res.status(500).json({ ok: false, error: 'Your review could not be saved. Please try again.' });
    }
  });
});

module.exports = { app, validate, clean, checkFiles, stagedOk };
if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log('dco-reviews listening on ' + port));
}
