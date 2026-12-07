import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const { EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, EBAY_ENV = 'production', PORT = '3000', HOST = '127.0.0.1' } = process.env;
if (!['production', 'sandbox'].includes(EBAY_ENV)) throw Error('Set EBAY_ENV to production or sandbox');
const sandbox = EBAY_ENV === 'sandbox';
const base = sandbox ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
const markets = new Map(Object.entries({
  'ebay.com': 'EBAY_US', 'ebay.co.uk': 'EBAY_GB', 'ebay.de': 'EBAY_DE',
  'ebay.com.au': 'EBAY_AU', 'ebay.ca': 'EBAY_CA', 'ebay.fr': 'EBAY_FR',
  'ebay.it': 'EBAY_IT', 'ebay.es': 'EBAY_ES',
}));
const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/search', 'search.html', 'text/html; charset=utf-8'],
  ['/client.js', 'client.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8'],
  ['/listing-background.webp', 'listing-background.webp', 'image/webp'],
  ['/noto-thai-regular.ttf', 'noto-thai-regular.ttf', 'font/ttf'],
  ['/noto-thai-bold.ttf', 'noto-thai-bold.ttf', 'font/ttf'],
].map(async ([path, filename, type]) => [
  path, { type, body: await readFile(new URL(filename, import.meta.url)) },
])));
let cached;
let pending;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseListing(value) {
  if (/^\d{9,15}$/.test(value)) return { id: value, market: 'EBAY_US' };
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value);
    const host = url.hostname.replace(/^www\./, '');
    const market = sandbox && host === 'sandbox.ebay.com' ? 'EBAY_US' : markets.get(host);
    const id = url.pathname.match(/^\/itm\/(?:[^/]+\/)?(\d{9,15})\/?$/)?.[1];
    const variation = url.searchParams.get('var');
    if (market && id && (!variation || /^\d{1,20}$/.test(variation))) return { id, market, variation };
  } catch {}
  throw new ApiError(400, 'Enter an eBay listing URL containing /itm/ or an item number.');
}

async function mintToken() {
  const credentials = Buffer.from(EBAY_CLIENT_ID + ':' + EBAY_CLIENT_SECRET).toString('base64');
  const response = await fetch(base + '/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + credentials, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'https://api.ebay.com/oauth/api_scope' }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new ApiError(502, 'Could not obtain an access token (eBay HTTP ' + response.status + '). Check your App ID, Cert ID, and environment.');
  const { access_token, expires_in } = await response.json();
  if (!access_token || !(expires_in > 0)) throw new ApiError(502, 'eBay returned incomplete token data.');
  cached = { token: access_token, expires: Date.now() + expires_in * 1000 };
  return cached.token;
}

async function token() {
  if (!EBAY_CLIENT_ID || !EBAY_CLIENT_SECRET) throw new ApiError(503, 'Set the App ID and Cert ID in .env, then restart the server.');
  if (cached && cached.expires - Date.now() > 60000) return cached.token;
  pending ??= mintToken().finally(() => { pending = undefined; });
  return pending;
}

async function browse(url, market) {
  const call = bearer => fetch(url, {
    headers: { Authorization: 'Bearer ' + bearer, 'X-EBAY-C-MARKETPLACE-ID': market },
    signal: AbortSignal.timeout(10000),
  });
  const bearer = await token();
  const response = await call(bearer);
  if (response.status !== 401) return response;
  await response.body?.cancel();
  if (cached?.token === bearer) cached = undefined;
  return call(await token());
}

async function listing({ id, market, variation }) {
  const url = new URL(base + '/buy/browse/v1/item/get_item_by_legacy_id');
  url.searchParams.set('legacy_item_id', id);
  if (variation) url.searchParams.set('legacy_variation_id', variation);
  const response = await browse(url, market);
  const messages = {
    400: 'eBay rejected this item number or variation.',
    403: 'eBay denied access to the Browse API. Check your credentials and environment.',
    404: 'Listing not found. It may have ended. Check the item number and marketplace.',
    429: 'The eBay API rate limit was reached. Try again later.',
  };
  if (!response.ok) throw new ApiError(messages[response.status] ? response.status : 502,
    messages[response.status] ?? 'Could not load the listing from eBay (HTTP ' + response.status + ')');
  const item = await response.json();
  return {
    id, market, title: item.title, image: item.image?.imageUrl,
    images: item.additionalImages?.map(image => image.imageUrl) ?? [],
    price: item.currentBidPrice ?? item.price, condition: item.condition,
    seller: item.seller?.username, feedback: item.seller?.feedbackPercentage,
    shipping: item.shippingOptions?.[0]?.shippingCost, link: item.itemWebUrl,
    description: item.shortDescription, location: item.itemLocation?.country,
  };
}

async function similarListings(input, title) {
  const { id, market } = parseListing(input);
  const keywords = title.match(/[\p{L}\p{N}]+/gu)?.join(' ').slice(0, 100).trim();
  if (!keywords) return [];
  const url = new URL(base + '/buy/browse/v1/item_summary/search');
  url.search = new URLSearchParams({ q: keywords, limit: '12' });
  const response = await browse(url, market);
  if (!response.ok) throw new ApiError(502, 'Could not load similar listings.');
  const { itemSummaries = [] } = await response.json();
  const host = sandbox ? 'sandbox.ebay.com' : [...markets].find(([, value]) => value === market)?.[0];
  const results = new Map();
  for (const item of itemSummaries) {
    const itemId = item.legacyItemId ?? item.itemId?.match(/^v1\|(\d{9,15})\|/)?.[1];
    if (!/^\d{9,15}$/.test(itemId) || itemId === id || !item.title || results.has(itemId)) continue;
    results.set(itemId, {
      id: itemId, title: item.title, price: item.price, image: item.image?.imageUrl,
      query: 'https://' + host + '/itm/' + itemId,
    });
    if (results.size === 6) break;
  }
  return [...results.values()];
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

if (process.argv.includes('--check-token')) {
  try {
    await token();
    console.log('OAuth succeeded (' + EBAY_ENV + '). Expires in ' + Math.floor((cached.expires - Date.now()) / 1000) + ' seconds');
  } catch (error) {
    console.error(error instanceof ApiError ? error.message : 'Could not connect to eBay OAuth.');
    process.exitCode = 1;
  }
} else {
  createServer(async (req, res) => {
    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
    const url = new URL(req.url, 'http://localhost');
    const asset = assets.get(url.pathname);
    if (asset) {
      res.writeHead(200, { 'Content-Type': asset.type });
      return res.end(asset.body);
    }
    if (!['/api/listing', '/api/similar'].includes(url.pathname)) return json(res, 404, { error: 'Page not found.' });
    try {
      const input = url.searchParams.get('input')?.trim() ?? '';
      if (input.length > 2048) throw new ApiError(400, 'The listing URL is too long.');
      const data = url.pathname === '/api/similar'
        ? await similarListings(input, (url.searchParams.get('title') ?? '').slice(0, 200))
        : await listing(parseListing(input));
      json(res, 200, data);
    } catch (error) {
      json(res, error.status ?? 502, { error: error instanceof ApiError ? error.message : 'Could not connect to eBay. Try again.' });
    }
  }).listen(Number(PORT), HOST, () => console.log('Listening on ' + HOST + ':' + PORT));
}
