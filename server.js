const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DATA_FILE = path.join(DATA_DIR, 'stores.json');
const MUSE_API_KEY = process.env.MUSE_API_KEY || '';
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || '';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Connected SSE clients for live push updates when Muse posts new stores
const sseClients = new Set();

function ensureDataStore() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, '[]', 'utf-8');
  }
}

function readStores() {
  ensureDataStore();
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[IG-Place] Failed to read stores.json:', err.message);
    return [];
  }
}

function writeStores(stores) {
  ensureDataStore();
  fs.writeFileSync(DATA_FILE, JSON.stringify(stores, null, 2), 'utf-8');
}

function broadcastEvent(eventName, payload) {
  const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  }
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Muse-Token');
}

function sendJson(res, statusCode, body) {
  setCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2));
}

function checkAuth(req) {
  if (!MUSE_API_KEY) return true;
  const authHeader = req.headers['authorization'] || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const apiKey = req.headers['x-api-key'] || req.headers['x-muse-token'] || bearer;
  return apiKey === MUSE_API_KEY;
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    const MAX_BYTES = 2 * 1024 * 1024;
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BYTES) {
        reject(new Error('Payload too large (max 2MB)'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

async function geocodeAddress(address) {
  if (!address || typeof address !== 'string') return null;

  // 1. Prefer Google Geocoding API if configured
  if (GOOGLE_MAPS_API_KEY) {
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&language=zh-TW&key=${encodeURIComponent(GOOGLE_MAPS_API_KEY)}`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (resp.ok) {
        const data = await resp.json();
        if (data.status === 'OK' && data.results && data.results[0]?.geometry?.location) {
          const { lat, lng } = data.results[0].geometry.location;
          return { lat: Number(lat), lng: Number(lng), provider: 'google' };
        }
      }
    } catch (err) {
      console.warn('[Geocode] Google failed, falling back to Nominatim:', err.message);
    }
  }

  // 2. Fallback to OpenStreetMap Nominatim (no key required)
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(address)}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'IG-Place-Muse-Map/1.0 (https://github.com/lolaqwerdfb53-bot/IG-place)',
        'Accept-Language': 'zh-TW,zh,en',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (resp.ok) {
      const results = await resp.json();
      if (Array.isArray(results) && results[0]) {
        return {
          lat: Number(results[0].lat),
          lng: Number(results[0].lon),
          provider: 'nominatim',
        };
      }
    }
  } catch (err) {
    console.warn('[Geocode] Nominatim failed:', err.message);
  }

  return null;
}

/**
 * Normalizes incoming store data from Muse (supports English & Chinese field names).
 */
async function normalizeStorePayload(raw, existingStore = null) {
  const pick = (...keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') {
        return raw[k];
      }
    }
    return undefined;
  };

  const name = String(pick('name', 'storeName', 'store_name', 'title', '店名', '店家名稱', '名称') || existingStore?.name || '').trim();
  const address = String(pick('address', 'location', '地址', '店家地址') || existingStore?.address || '').trim();

  if (!name) throw new Error('Missing required field: name (店名)');
  if (!address) throw new Error('Missing required field: address (地址)');

  const igUrl = String(pick('igUrl', 'ig_url', 'postUrl', 'post_url', 'sourceUrl', 'source_url', 'igLink', '貼文來源', '貼文連結', '贴文来源', 'url') || existingStore?.igUrl || '').trim();
  const igAuthorRaw = String(pick('igAuthor', 'ig_author', 'author', 'username', 'handle', '帳號', 'IG帳號', '作者') || existingStore?.igAuthor || '').trim();
  const igAuthor = igAuthorRaw ? (igAuthorRaw.startsWith('@') ? igAuthorRaw : `@${igAuthorRaw}`) : '@instagram';

  const ratingRaw = pick('googleRating', 'google_rating', 'rating', 'score', 'google評分', 'Google評分', '評分', '评分');
  const googleRating = ratingRaw !== undefined ? Math.min(5, Math.max(0, Number(ratingRaw))) : (existingStore?.googleRating ?? null);

  const reviewRaw = pick('googleReviewCount', 'google_review_count', 'reviewCount', 'reviews', '評論數', '评论数');
  const googleReviewCount = reviewRaw !== undefined ? Math.max(0, parseInt(reviewRaw, 10) || 0) : (existingStore?.googleReviewCount ?? null);

  const description = String(
    pick('description', 'intro', 'summary', '店家介紹', '介紹', '店家介绍', '簡介', 'caption') || existingStore?.description || ''
  ).trim();

  const category = String(pick('category', 'type', 'cuisine', '分類', '類別', '分类') || existingStore?.category || '人氣精選').trim();
  const imageUrl = String(pick('imageUrl', 'image_url', 'image', 'photo', 'cover', '圖片', '封面') || existingStore?.imageUrl || '').trim();
  const igLikes = String(pick('igLikes', 'ig_likes', 'likes', '愛心數', '讚數') || existingStore?.igLikes || '').trim();
  const igCaptionHighlight = String(pick('igCaptionHighlight', 'ig_caption_highlight', 'highlight', '貼文摘要', '亮點') || existingStore?.igCaptionHighlight || '').trim();
  const source = String(pick('source', '資料來源', '來源') || existingStore?.source || 'Muse API').trim();

  let tags = pick('tags', 'hashtags', '標籤', '标签');
  if (typeof tags === 'string') {
    tags = tags.split(/[,，#\s]+/).map((t) => t.trim()).filter(Boolean);
  } else if (!Array.isArray(tags)) {
    tags = existingStore?.tags || [];
  }

  // Coordinates: accept explicit lat/lng or auto-geocode from address
  let lat = pick('lat', 'latitude', '緯度');
  let lng = pick('lng', 'lon', 'longitude', '經度');
  lat = lat !== undefined ? Number(lat) : existingStore?.lat ?? null;
  lng = lng !== undefined ? Number(lng) : existingStore?.lng ?? null;

  let geocodeProvider = existingStore?.geocodeProvider || null;
  if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && address) {
    const geo = await geocodeAddress(address);
    if (geo) {
      lat = geo.lat;
      lng = geo.lng;
      geocodeProvider = geo.provider;
    } else {
      lat = null;
      lng = null;
    }
  }

  const googleMapsUrl =
    String(pick('googleMapsUrl', 'google_maps_url', 'mapsUrl', '地圖連結') || '').trim() ||
    `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name} ${address}`)}`;

  const now = new Date().toISOString();

  return {
    id: existingStore?.id || String(pick('id') || `store-${crypto.randomBytes(4).toString('hex')}`),
    name,
    category,
    address,
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    geocodeProvider,
    googleRating: Number.isFinite(googleRating) ? Number(googleRating.toFixed(1)) : null,
    googleReviewCount,
    googleMapsUrl,
    igUrl,
    igAuthor,
    igLikes,
    igCaptionHighlight,
    description: description || '由 Muse 自動收錄的 IG 爆紅人氣店家。',
    tags: tags.slice(0, 8),
    imageUrl,
    source,
    createdAt: existingStore?.createdAt || now,
    updatedAt: now,
  };
}

function getOpenApiSpec(baseUrl) {
  return {
    openapi: '3.0.3',
    info: {
      title: 'IG 爆紅店家地圖 · Muse API',
      version: '1.0.0',
      description: '提供 Mate 的 Muse 推送與管理 IG 爆紅店家資訊（含貼文來源、地址、Google 評分、店家介紹與自動地址座標定位）。',
    },
    servers: [{ url: baseUrl }],
    paths: {
      '/api/muse/webhook': {
        post: {
          summary: '接收 Muse 推送的 IG 店家資料（單筆或批次）',
          description: '接受單一店家物件、陣列，或 { "stores": [...] } 格式；若未附 lat/lng 會自動依地址解析座標並即時同步至網頁地圖。',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', example: '森日茶室 Mori Cafe' },
                    address: { type: 'string', example: '台北市大安區永康街31巷12號' },
                    igUrl: { type: 'string', example: 'https://www.instagram.com/p/CxExample/' },
                    igAuthor: { type: 'string', example: '@taipei.cafe.radar' },
                    googleRating: { type: 'number', example: 4.8 },
                    googleReviewCount: { type: 'integer', example: 1248 },
                    description: { type: 'string', example: '主打京都宇治手刷抹茶與開心果千層酥。' },
                    category: { type: 'string', example: '咖啡甜點' },
                    tags: { type: 'array', items: { type: 'string' }, example: ['開心果千層', '抹茶'] },
                    lat: { type: 'number', example: 25.0315 },
                    lng: { type: 'number', example: 121.5299 },
                    imageUrl: { type: 'string', example: 'https://example.com/photo.jpg' },
                  },
                  required: ['name', 'address'],
                },
              },
            },
          },
          responses: {
            201: { description: '已成功建立或更新店家資料並即時推送至地圖' },
          },
        },
      },
      '/api/stores': {
        get: {
          summary: '取得所有 IG 店家清單',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' }, description: '關鍵字搜尋（店名、地址、介紹、IG 帳號）' },
            { name: 'category', in: 'query', schema: { type: 'string' }, description: '依分類篩選' },
            { name: 'minRating', in: 'query', schema: { type: 'number' }, description: '最低 Google 評分' },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: ['newest', 'rating', 'reviews'] } },
          ],
          responses: { 200: { description: '店家清單 JSON' } },
        },
        post: {
          summary: '新增單筆或批次店家資料',
          responses: { 201: { description: '新增成功' } },
        },
      },
      '/api/stores/{id}': {
        get: { summary: '取得單一店家資料', responses: { 200: { description: '單筆店家' } } },
        patch: { summary: '局部更新店家資料', responses: { 200: { description: '更新成功' } } },
        delete: { summary: '刪除指定店家', responses: { 200: { description: '刪除成功' } } },
      },
    },
  };
}

async function handleUpsertStores(req, res) {
  if (!checkAuth(req)) {
    return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid API key' });
  }

  let body;
  try {
    body = await parseJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: err.message });
  }

  const rawItems = Array.isArray(body)
    ? body
    : Array.isArray(body.stores)
      ? body.stores
      : Array.isArray(body.items)
        ? body.items
        : Array.isArray(body.data)
          ? body.data
          : [body];

  if (rawItems.length === 0) {
    return sendJson(res, 400, { ok: false, error: 'Empty payload' });
  }

  const stores = readStores();
  const created = [];
  const updated = [];
  const errors = [];

  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    try {
      const candidateName = String(raw.name || raw.storeName || raw.store_name || raw['店名'] || raw['店家名稱'] || '').trim().toLowerCase();
      const candidateAddr = String(raw.address || raw['地址'] || '').trim().toLowerCase();
      const candidateIg = String(raw.igUrl || raw.ig_url || raw['貼文來源'] || '').trim().toLowerCase();

      const existingIdx = stores.findIndex((s) => {
        if (raw.id && s.id === raw.id) return true;
        if (candidateIg && s.igUrl && s.igUrl.toLowerCase() === candidateIg) return true;
        if (candidateName && candidateAddr && s.name.toLowerCase() === candidateName && s.address.toLowerCase() === candidateAddr) return true;
        return false;
      });

      const existing = existingIdx >= 0 ? stores[existingIdx] : null;
      const normalized = await normalizeStorePayload(raw, existing);

      if (existingIdx >= 0) {
        stores[existingIdx] = normalized;
        updated.push(normalized);
      } else {
        stores.unshift(normalized);
        created.push(normalized);
      }
    } catch (err) {
      errors.push({ index: i, error: err.message });
    }
  }

  if (created.length === 0 && updated.length === 0) {
    return sendJson(res, 400, { ok: false, error: 'No valid store records', errors });
  }

  writeStores(stores);

  broadcastEvent('stores_changed', {
    action: created.length ? 'created' : 'updated',
    created,
    updated,
    total: stores.length,
    timestamp: new Date().toISOString(),
  });

  return sendJson(res, 201, {
    ok: true,
    createdCount: created.length,
    updatedCount: updated.length,
    errorCount: errors.length,
    created,
    updated,
    errors: errors.length ? errors : undefined,
    total: stores.length,
  });
}

function serveStaticFile(reqPath, res) {
  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(ROOT_DIR, safePath);

  if (!fullPath.startsWith(ROOT_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  // Prevent exposing server.js or data/ directly unless requested via API
  if (safePath === '/server.js' || safePath.startsWith('/data/')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const hostHeader = req.headers.host || `localhost:${PORT}`;
  const urlObj = new URL(req.url, `http://${hostHeader}`);
  const pathname = urlObj.pathname;

  // --- SSE Real-time Sync Stream ---
  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, time: new Date().toISOString() })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  // --- Health & Public Config ---
  if (req.method === 'GET' && pathname === '/api/health') {
    const stores = readStores();
    return sendJson(res, 200, {
      ok: true,
      service: 'IG-Place Muse API',
      storesCount: stores.length,
      authRequired: Boolean(MUSE_API_KEY),
      googleMapsConfigured: Boolean(GOOGLE_MAPS_API_KEY),
      timestamp: new Date().toISOString(),
    });
  }

  if (req.method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
      googleMapsApiKey: GOOGLE_MAPS_API_KEY,
      authRequired: Boolean(MUSE_API_KEY),
    });
  }

  if (req.method === 'GET' && pathname === '/api/openapi.json') {
    return sendJson(res, 200, getOpenApiSpec(`http://${hostHeader}`));
  }

  // --- Geocode Proxy Helper ---
  if (req.method === 'POST' && pathname === '/api/geocode') {
    try {
      const body = await parseJsonBody(req);
      if (!body.address) return sendJson(res, 400, { ok: false, error: 'Missing address' });
      const result = await geocodeAddress(body.address);
      if (!result) return sendJson(res, 404, { ok: false, error: 'Address could not be geocoded' });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // --- Muse Webhook & Batch Ingest ---
  if (req.method === 'POST' && (pathname === '/api/muse/webhook' || pathname === '/api/stores' || pathname === '/api/stores/batch')) {
    return handleUpsertStores(req, res);
  }

  // --- List Stores ---
  if (req.method === 'GET' && pathname === '/api/stores') {
    let stores = readStores();
    const q = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
    const category = (urlObj.searchParams.get('category') || '').trim();
    const minRating = parseFloat(urlObj.searchParams.get('minRating') || '');
    const sort = urlObj.searchParams.get('sort') || 'newest';

    if (q) {
      stores = stores.filter((s) =>
        [s.name, s.address, s.description, s.igAuthor, s.category, ...(s.tags || [])]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(q))
      );
    }
    if (category && category !== '全部') {
      stores = stores.filter((s) => s.category === category);
    }
    if (Number.isFinite(minRating)) {
      stores = stores.filter((s) => Number(s.googleRating || 0) >= minRating);
    }

    if (sort === 'rating') {
      stores.sort((a, b) => (b.googleRating || 0) - (a.googleRating || 0));
    } else if (sort === 'reviews') {
      stores.sort((a, b) => (b.googleReviewCount || 0) - (a.googleReviewCount || 0));
    } else {
      stores.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    }

    return sendJson(res, 200, { ok: true, count: stores.length, stores });
  }

  // --- Single Store CRUD (/api/stores/:id) ---
  const storeMatch = pathname.match(/^\/api\/stores\/([^/]+)$/);
  if (storeMatch) {
    const storeId = decodeURIComponent(storeMatch[1]);
    const stores = readStores();
    const idx = stores.findIndex((s) => s.id === storeId);

    if (req.method === 'GET') {
      if (idx < 0) return sendJson(res, 404, { ok: false, error: 'Store not found' });
      return sendJson(res, 200, { ok: true, store: stores[idx] });
    }

    if (req.method === 'PATCH' || req.method === 'PUT') {
      if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      if (idx < 0) return sendJson(res, 404, { ok: false, error: 'Store not found' });
      try {
        const body = await parseJsonBody(req);
        const updated = await normalizeStorePayload({ ...stores[idx], ...body, id: storeId }, stores[idx]);
        stores[idx] = updated;
        writeStores(stores);
        broadcastEvent('stores_changed', { action: 'updated', updated: [updated], total: stores.length });
        return sendJson(res, 200, { ok: true, store: updated });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'DELETE') {
      if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      if (idx < 0) return sendJson(res, 404, { ok: false, error: 'Store not found' });
      const [removed] = stores.splice(idx, 1);
      writeStores(stores);
      broadcastEvent('stores_changed', { action: 'deleted', deletedId: storeId, total: stores.length });
      return sendJson(res, 200, { ok: true, deleted: removed });
    }
  }

  // --- Static Frontend Files ---
  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStaticFile(pathname, res);
  }

  return sendJson(res, 404, { ok: false, error: 'Endpoint not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`\n  IG-Place · Muse Map Server running at http://localhost:${PORT}`);
  console.log(`  Muse Webhook Endpoint : POST http://localhost:${PORT}/api/muse/webhook`);
  console.log(`  Stores REST API       : GET/POST http://localhost:${PORT}/api/stores`);
  console.log(`  OpenAPI Schema        : GET http://localhost:${PORT}/api/openapi.json\n`);
});
