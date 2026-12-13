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
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  if (list.length >= 5) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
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
      const productGid = 'gid://shopify/Product/' + r.productId;

      const p = await gql(`query($id: ID!) { product(id: $id) { id metafield(namespace: "custom", key: "reviews") { value } } }`, { id: productGid });
      if (!p.product) return res.status(400).json({ ok: false, error: 'Product not found.' });

      const imageIds = [];
      for (const f of r.images) imageIds.push(await saveFile(f, 'IMAGE'));
      const videoId = r.video ? await saveFile(r.video, 'VIDEO') : null;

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
      res.json({ ok: true });
    } catch (e) {
      console.error(e.message);
      res.status(500).json({ ok: false, error: 'Your review could not be saved. Please try again.' });
    }
  });
});

module.exports = { app, validate, clean };
if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log('dco-reviews listening on ' + port));
}
