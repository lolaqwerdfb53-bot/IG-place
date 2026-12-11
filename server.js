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
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const sseClients = new Set();

function ensureDataStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '[]', 'utf-8');
}

function readStores() {
  ensureDataStore();
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[IG-Place] Failed to read stores.json:', err.message);
    return [];
  }
}

function writeStores(stores) {
  ensureDataStore();
  const lines = stores.map((s) => JSON.stringify(s));
  fs.writeFileSync(DATA_FILE, `[\n${lines.join(',\n')}\n]\n`, 'utf-8');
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

function readRawBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

async function parseJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON payload');
  }
}

/**
 * RFC-4180 CSV parser supporting quoted fields, commas, and newlines.
 */
function parseCsvText(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  const records = [];
  for (let r = 1; r < rows.length; r++) {
    const vals = rows[r];
    if (vals.every((v) => !v.trim())) continue;
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = (vals[idx] ?? '').trim();
    });
    records.push(obj);
  }
  return records;
}

async function geocodeAddress(query) {
  if (!query || typeof query !== 'string') return null;

  if (GOOGLE_MAPS_API_KEY) {
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(query)}&language=zh-TW&region=tw&key=${encodeURIComponent(GOOGLE_MAPS_API_KEY)}`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (resp.ok) {
        const data = await resp.json();
        if (data.status === 'OK' && data.results && data.results[0]?.geometry?.location) {
          const { lat, lng } = data.results[0].geometry.location;
          return { lat: Number(lat), lng: Number(lng), provider: 'google' };
        }
      }
    } catch (err) {
      console.warn('[Geocode] Google failed:', err.message);
    }
  }

  return null;
}

function parseLikesApprox(rawApprox, rawDisplay) {
  if (rawApprox !== undefined && rawApprox !== '' && Number.isFinite(Number(rawApprox))) {
    return parseInt(rawApprox, 10);
  }
  const s = String(rawDisplay || '').trim().toUpperCase();
  if (!s) return 0;
  const num = parseFloat(s);
  if (!Number.isFinite(num)) return 0;
  if (s.includes('萬') || s.includes('W')) return Math.round(num * 10000);
  if (s.includes('K')) return Math.round(num * 1000);
  if (s.includes('M')) return Math.round(num * 1000000);
  return Math.round(num);
}

/**
 * Normalizes incoming store data from Muse (JSON webhook or mate_muse_shops.csv schema).
 */
async function normalizeStorePayload(raw, existingStore = null, { skipGeocode = false } = {}) {
  const pick = (...keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') return raw[k];
    }
    return undefined;
  };

  const name = String(pick('name', 'storeName', 'store_name', 'title', '店名', '店家名稱', '名称') || existingStore?.name || '').trim();
  const city = String(pick('city', '縣市', '城市') || existingStore?.city || '').trim();
  const region = String(pick('region', '地區', '區域') || existingStore?.region || '').trim();
  const address = String(pick('address', 'location', '地址', '店家地址') || existingStore?.address || '').trim();

  if (!name) throw new Error('Missing required field: name (店名)');
  if (!address && !city) throw new Error('Missing required field: address or city (地址或縣市)');

  const igUrl = String(pick('igUrl', 'ig_post_url', 'ig_url', 'postUrl', 'post_url', 'sourceUrl', '貼文來源', '貼文連結', '贴文来源') || existingStore?.igUrl || '').trim();
  const igAccountRaw = String(pick('igAccount', 'ig_account', '店家IG') || existingStore?.igAccount || '').trim();
  const igAccount = igAccountRaw ? (igAccountRaw.startsWith('@') ? igAccountRaw : `@${igAccountRaw}`) : '';

  const igAuthorRaw = String(pick('igAuthor', 'ig_source_author', 'ig_author', 'author', 'username', 'IG帳號', '帳號') || existingStore?.igAuthor || '').trim();
  const igAuthor = igAuthorRaw ? (igAuthorRaw.startsWith('@') ? igAuthorRaw : `@${igAuthorRaw}`) : '@instagram';

  const ratingRaw = pick('googleRating', 'google_rating', 'rating', 'score', 'google評分', 'Google評分', '評分');
  const googleRating = ratingRaw !== undefined ? Math.min(5, Math.max(0, Number(ratingRaw))) : (existingStore?.googleRating ?? null);

  const reviewRaw = pick('googleReviewCount', 'google_review_count', 'reviewCount', 'reviews', '評論數');
  const googleReviewCount = reviewRaw !== undefined ? Math.max(0, parseInt(reviewRaw, 10) || 0) : (existingStore?.googleReviewCount ?? null);

  const category = String(pick('category', 'type', '分類', '類別') || existingStore?.category || '美食小吃').trim();
  const categoryOriginal = String(pick('categoryOriginal', 'category_original') || existingStore?.categoryOriginal || '').trim();
  const categoryGroup = String(pick('categoryGroup', 'category_group') || existingStore?.categoryGroup || '').trim();

  const igLikes = String(pick('igLikes', 'likes_display', 'ig_likes', 'likes', '讚數') || existingStore?.igLikes || '').trim();
  const likesApprox = parseLikesApprox(pick('likesApprox', 'likes_approx'), igLikes) || existingStore?.likesApprox || 0;
  const isCompRaw = pick('isCompilationSource', 'is_compilation_source');
  const isCompilationSource = isCompRaw !== undefined
    ? String(isCompRaw).toLowerCase() === 'true'
    : Boolean(existingStore?.isCompilationSource);

  const phone = String(pick('phone', '電話') || existingStore?.phone || '').trim();
  const website = String(pick('website', '網站', '官網') || existingStore?.website || '').trim();
  const description = String(pick('description', 'intro', 'summary', '店家介紹', '介紹', '店家介绍') || existingStore?.description || '').trim();
  const imageUrl = String(pick('imageUrl', 'image_url', 'image', 'photo', '封面') || existingStore?.imageUrl || '').trim();
  const igCaptionHighlight = String(pick('igCaptionHighlight', 'ig_caption_highlight', 'highlight', '貼文摘要') || existingStore?.igCaptionHighlight || '').trim();
  const source = String(pick('source', '資料來源', '來源') || existingStore?.source || 'Muse API').trim();

  let tags = pick('tags', 'hashtags', '標籤');
  if (typeof tags === 'string') {
    tags = tags.split(/[,，#\s]+/).map((t) => t.trim()).filter(Boolean);
  } else if (!Array.isArray(tags)) {
    tags = existingStore?.tags || [city, categoryOriginal, categoryGroup].filter((t, idx, arr) => t && t !== category && arr.indexOf(t) === idx);
  }

  let lat = pick('lat', 'latitude', '緯度');
  let lng = pick('lng', 'lon', 'longitude', '經度');
  lat = lat !== undefined && Number.isFinite(Number(lat)) ? Number(lat) : (existingStore?.lat ?? null);
  lng = lng !== undefined && Number.isFinite(Number(lng)) ? Number(lng) : (existingStore?.lng ?? null);

  if (!skipGeocode && (!Number.isFinite(lat) || !Number.isFinite(lng)) && GOOGLE_MAPS_API_KEY) {
    const geo = await geocodeAddress(address || `${name} ${city}`);
    if (geo) {
      lat = geo.lat;
      lng = geo.lng;
    }
  }

  const mapQuery = address ? `${name} ${address}` : (city ? `${name} ${city}` : name);
  const googleMapsUrl =
    String(pick('googleMapsUrl', 'google_maps_url', 'mapsUrl') || '').trim() ||
    `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQuery)}`;

  const now = new Date().toISOString();

  return {
    id: existingStore?.id || String(pick('id') || `store-${crypto.randomBytes(4).toString('hex')}`),
    name,
    category,
    categoryOriginal,
    categoryGroup,
    city,
    region,
    address,
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    googleRating: Number.isFinite(googleRating) ? Number(googleRating.toFixed(1)) : null,
    googleReviewCount,
    googleMapsUrl,
    igUrl,
    igAccount,
    igAuthor,
    igLikes,
    likesApprox,
    isCompilationSource,
    igCaptionHighlight,
    phone,
    website,
    description: description || `位於${city || '台灣'}的 IG 爆紅${category}店家。`,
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
      title: 'IG 爆紅店家 Google 地圖 · Mate Muse API',
      version: '2.0.0',
      description: '提供 Mate 的 Muse 推送 JSON 或匯入 mate_muse_shops.csv，整理全台 IG 爆紅店家並整合 Google 地圖定位。',
    },
    servers: [{ url: baseUrl }],
    paths: {
      '/api/muse/webhook': {
        post: {
          summary: '接收 Muse 推送的 IG 店家 JSON（單筆或批次，完整相容 mate_muse_shops.csv 欄位）',
          responses: { 201: { description: '成功新增或更新並即時同步至網頁' } },
        },
      },
      '/api/muse/import-csv': {
        post: {
          summary: '批次匯入 mate_muse_shops.csv 檔案內容（text/csv 或 {"csv": "..."}）',
          responses: { 201: { description: '批次匯入完成' } },
        },
      },
      '/api/stores': {
        get: {
          summary: '查詢店家清單（支援 q, region, city, category, sort）',
          responses: { 200: { description: '店家清單 JSON' } },
        },
        post: {
          summary: '新增或更新店家資料',
          responses: { 201: { description: '寫入成功' } },
        },
      },
      '/api/stores/{id}': {
        get: { summary: '取得單一店家', responses: { 200: { description: '單筆店家' } } },
        patch: { summary: '更新單一店家', responses: { 200: { description: '更新成功' } } },
        delete: { summary: '刪除單一店家', responses: { 200: { description: '刪除成功' } } },
      },
    },
  };
}

async function upsertList(rawItems, { skipGeocode = false } = {}) {
  const stores = readStores();
  const created = [];
  const updated = [];
  const errors = [];

  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    try {
      const candidateId = String(raw.id || '').trim();
      const candidateName = String(raw.name || raw.storeName || raw['店名'] || '').trim().toLowerCase();
      const candidateCity = String(raw.city || raw['縣市'] || '').trim().toLowerCase();

      const existingIdx = stores.findIndex((s) => {
        if (candidateId && s.id === candidateId) return true;
        if (candidateName && s.name.toLowerCase() === candidateName && (!candidateCity || (s.city || '').toLowerCase() === candidateCity)) return true;
        return false;
      });

      const existing = existingIdx >= 0 ? stores[existingIdx] : null;
      const normalized = await normalizeStorePayload(raw, existing, { skipGeocode });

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

  if (created.length > 0 || updated.length > 0) {
    writeStores(stores);
    broadcastEvent('stores_changed', {
      action: created.length ? 'created' : 'updated',
      created: created.slice(0, 5),
      createdCount: created.length,
      updatedCount: updated.length,
      total: stores.length,
      timestamp: new Date().toISOString(),
    });
  }

  return { created, updated, errors, total: stores.length };
}

function serveStaticFile(reqPath, res) {
  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(ROOT_DIR, safePath);

  if (!fullPath.startsWith(ROOT_DIR) || safePath === '/server.js') {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || ext === '.json' ? 'no-cache' : 'public, max-age=3600',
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

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(keepAlive); }
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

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

  if (req.method === 'POST' && pathname === '/api/geocode') {
    try {
      const body = await parseJsonBody(req);
      if (!body.address) return sendJson(res, 400, { ok: false, error: 'Missing address' });
      const result = await geocodeAddress(body.address);
      if (!result) return sendJson(res, 404, { ok: false, error: 'Google Geocoding unavailable or not found' });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/muse/import-csv') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    try {
      const raw = await readRawBody(req, 10 * 1024 * 1024);
      const ct = (req.headers['content-type'] || '').toLowerCase();
      let csvText = raw;
      if (ct.includes('application/json')) {
        const parsed = JSON.parse(raw);
        csvText = parsed.csv || '';
      }
      const records = parseCsvText(csvText);
      if (records.length === 0) return sendJson(res, 400, { ok: false, error: 'Empty or invalid CSV' });
      const result = await upsertList(records, { skipGeocode: true });
      return sendJson(res, 201, {
        ok: true,
        importedCount: result.created.length + result.updated.length,
        createdCount: result.created.length,
        updatedCount: result.updated.length,
        errorCount: result.errors.length,
        total: result.total,
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && (pathname === '/api/muse/webhook' || pathname === '/api/stores' || pathname === '/api/stores/batch')) {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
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
    if (rawItems.length === 0) return sendJson(res, 400, { ok: false, error: 'Empty payload' });
    const result = await upsertList(rawItems, { skipGeocode: rawItems.length > 20 });
    if (result.created.length === 0 && result.updated.length === 0) {
      return sendJson(res, 400, { ok: false, error: 'No valid store records', errors: result.errors });
    }
    return sendJson(res, 201, {
      ok: true,
      createdCount: result.created.length,
      updatedCount: result.updated.length,
      errorCount: result.errors.length,
      created: result.created,
      updated: result.updated,
      total: result.total,
    });
  }

  if (req.method === 'GET' && pathname === '/api/stores') {
    let stores = readStores();
    const q = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
    const region = (urlObj.searchParams.get('region') || '').trim();
    const city = (urlObj.searchParams.get('city') || '').trim();
    const category = (urlObj.searchParams.get('category') || '').trim();
    const sort = urlObj.searchParams.get('sort') || 'likes';

    if (region && region !== '全部') stores = stores.filter((s) => s.region === region);
    if (city && city !== '全部') stores = stores.filter((s) => s.city === city);
    if (category && category !== '全部') stores = stores.filter((s) => s.category === category);
    if (q) {
      stores = stores.filter((s) =>
        [s.name, s.city, s.region, s.address, s.description, s.igAuthor, s.igAccount, s.category, s.categoryOriginal, ...(s.tags || [])]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q))
      );
    }

    if (sort === 'rating') {
      stores.sort((a, b) => (b.googleRating || 0) - (a.googleRating || 0) || (b.likesApprox || 0) - (a.likesApprox || 0));
    } else if (sort === 'address') {
      stores.sort((a, b) => Number(Boolean(b.address)) - Number(Boolean(a.address)) || (b.likesApprox || 0) - (a.likesApprox || 0));
    } else if (sort === 'newest') {
      stores.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    } else {
      stores.sort((a, b) => (b.likesApprox || 0) - (a.likesApprox || 0));
    }

    return sendJson(res, 200, { ok: true, count: stores.length, stores });
  }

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

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStaticFile(pathname, res);
  }

  return sendJson(res, 404, { ok: false, error: 'Endpoint not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`\n  IG-Place · Google Maps & Muse API running at http://localhost:${PORT}`);
  console.log(`  Muse Webhook : POST http://localhost:${PORT}/api/muse/webhook`);
  console.log(`  Muse CSV API : POST http://localhost:${PORT}/api/muse/import-csv`);
  console.log(`  Stores API   : GET/POST http://localhost:${PORT}/api/stores\n`);
});
