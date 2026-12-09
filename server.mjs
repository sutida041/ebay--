import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { admitApiRequest, ApiError, cachedLookup, observeMonthlySales, spendEbayCall, teamAccess, teamLogin, withQuotaAccess } from './ebay-guard.mjs';

const { EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, EBAY_USER_REFRESH_TOKEN, EBAY_ENV = 'production', PORT = '3000', HOST = '127.0.0.1' } = process.env;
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
  ['/keywords', 'keywords.html', 'text/html; charset=utf-8'],
  ['/keywords.css', 'keywords.css', 'text/css; charset=utf-8'],
  ['/keywords.js', 'keywords.js', 'text/javascript; charset=utf-8'],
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
let tokenRetryAt = 0;
let browseRetryAt = 0;
let userToken;
let pendingUserToken;
const siteIds = { EBAY_US: 0, EBAY_CA: 2, EBAY_GB: 3, EBAY_AU: 15, EBAY_FR: 71, EBAY_DE: 77, EBAY_IT: 101, EBAY_ES: 186 };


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
  if (Date.now() < tokenRetryAt) {
    throw new ApiError(503, 'eBay authorization is temporarily unavailable. Try again shortly.',
      Math.ceil((tokenRetryAt - Date.now()) / 1000));
  }
  await spendEbayCall('appToken');
  tokenRetryAt = Date.now() + 30000;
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
  tokenRetryAt = 0;
  return cached.token;
}

async function token() {
  if (!EBAY_CLIENT_ID || !EBAY_CLIENT_SECRET) throw new ApiError(503, 'Set the App ID and Cert ID in .env, then restart the server.');
  if (cached && cached.expires - Date.now() > 60000) return cached.token;
  pending ??= mintToken().finally(() => { pending = undefined; });
  return pending;
}

async function browse(url, market) {
  const call = async bearer => {
    if (Date.now() < browseRetryAt) {
      throw new ApiError(429, 'eBay is limiting requests. Try again later.',
        Math.ceil((browseRetryAt - Date.now()) / 1000));
    }
    await spendEbayCall('browse');
    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + bearer, 'X-EBAY-C-MARKETPLACE-ID': market },
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      const seconds = /^\d+$/.test(retryAfter ?? '') ? Number(retryAfter) :
        Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000);
      const wait = Math.max(60, seconds || 0);
      browseRetryAt = Date.now() + wait * 1000;
      await response.body?.cancel();
      throw new ApiError(429, 'eBay is limiting requests. Try again later.', wait);
    }
    return response;
  };
  const bearer = await token();
  const response = await call(bearer);
  if (response.status !== 401) return response;
  await response.body?.cancel();
  if (cached?.token === bearer) cached = undefined;
  const refreshed = await token();
  const retry = await call(refreshed);
  if (retry.status === 401 && cached?.token === refreshed) {
    tokenRetryAt = Date.now() + 30000;
    cached = undefined;
  }
  return retry;
}

async function listing({ id, market, variation }) {
  const url = new URL(base + '/buy/browse/v1/item/get_item_by_legacy_id');
  url.searchParams.set('legacy_item_id', id);
  if (variation) url.searchParams.set('legacy_variation_id', variation);
  let response = await browse(url, market);
  let groupFallback = false;
  let item;
  if (response.ok) {
    item = await response.json();
  } else if (!variation && [400, 404].includes(response.status)) {
    const groupUrl = new URL(base + '/buy/browse/v1/item/get_items_by_item_group');
    groupUrl.searchParams.set('item_group_id', id);
    const groupResponse = await browse(groupUrl, market);
    if (groupResponse.ok) {
      const { items = [] } = await groupResponse.json();
      item = items.find(candidate => candidate.itemId?.startsWith('v1|' + id + '|'));
      groupFallback = Boolean(item);
    } else if (![400, 404].includes(groupResponse.status)) {
      await response.body?.cancel();
      response = groupResponse;
    }
    if (groupResponse !== response && !groupResponse.bodyUsed) await groupResponse.body?.cancel();
  }
  if (!item) {
    const messages = {
      400: 'eBay could not resolve this listing. For an item with options, select an option on eBay and copy its full URL.',
      403: 'eBay denied access to the Browse API. Check your credentials and environment.',
      404: 'Listing not found. It may have ended. Check the item number and marketplace.',
      429: 'The eBay API rate limit was reached. Try again later.',
    };
    const errorBody = await response.json().catch(() => null);
    const errorId = errorBody?.errors?.[0]?.errorId;
    const message = messages[response.status] ?? 'Could not load the listing from eBay (HTTP ' + response.status + ').';
    throw new ApiError(messages[response.status] ? response.status : 502,
      Number.isInteger(errorId) ? message + ' eBay error code: ' + errorId + '.' : message);
  }
  if (groupFallback) await response.body?.cancel();
  const estimatedSold = sold(item);
  const monthlySales = observeMonthlySales(market, item.itemId, estimatedSold);
  const automotive = /motor|automotive|powersports|vehicle parts|pièces auto|autoteile/i.test(item.categoryPath ?? '') ||
    item.localizedAspects?.some(aspect => /manufacturer part number|oe\/oem part number|vehicle fitment/i.test(aspect.name));
  const fitments = automotive ? await tradingFitments(id, market).catch(error => {
    const diagnostic = error instanceof FitmentError ? error.message : 'unexpected';
    console.warn('[eBay fitment]', { id, market, diagnostic });
    return { state: 'error', vehicles: [], diagnostic };
  }) : null;
  return {
    id, market, groupFallback, categoryId: item.leafCategoryIds?.[0], sold: estimatedSold, monthlySales: await monthlySales, fitments, title: item.title, image: item.image?.imageUrl,
    images: item.additionalImages?.map(image => image.imageUrl) ?? [],
    price: item.buyingOptions?.includes('FIXED_PRICE') ? item.price : item.currentBidPrice ?? item.price,
    isBid: Boolean(item.currentBidPrice && !item.buyingOptions?.includes('FIXED_PRICE')), condition: item.condition, conditionId: item.conditionId,
    seller: item.seller?.username, feedback: item.seller?.feedbackPercentage,
    shipping: item.shippingOptions?.[0]?.shippingCost, link: item.itemWebUrl,
    description: item.shortDescription, location: item.itemLocation?.country,
  };
}

async function searchListings({ id, market, keywords, category, limit, offset = 0, includeSales = false }) {
  if (!keywords) return [];
  const url = new URL(base + '/buy/browse/v1/item_summary/search');
  url.search = new URLSearchParams({ q: keywords, limit: '12', offset, filter: 'buyingOptions:{FIXED_PRICE}' });
  if (category) url.searchParams.set('category_ids', category);
  const response = await browse(url, market);
  if (!response.ok) throw new ApiError(response.status === 429 ? 429 : 502, 'Could not search eBay listings. Try again.');
  const { itemSummaries = [], next } = await response.json();
  const host = sandbox ? 'sandbox.ebay.com' : [...markets].find(([, value]) => value === market)?.[0];
  const results = new Map();
  for (const item of itemSummaries) {
    const itemId = item.legacyItemId ?? item.itemId?.match(/^v1\|(\d{9,15})\|/)?.[1];
    if (!/^\d{9,15}$/.test(itemId) || itemId === id || !item.title || results.has(itemId)) continue;
    results.set(itemId, item);
    if (results.size === limit) break;
  }
  const items = await Promise.all([...results].map(async ([id, item]) => {
    const detail = includeSales && item.itemId ? await browse(new URL(base + '/buy/browse/v1/item/' + encodeURIComponent(item.itemId)), market)
      .then(async response => {
        if (response.ok) return response.json();
        await response.body?.cancel();
        return null;
      }).catch(() => null) : null;
    const link = new URL('https://' + host + '/itm/' + id);
    const variation = item.itemId?.split('|')[2];
    if (/^[1-9]\d*$/.test(variation)) link.searchParams.set('var', variation);
    return { id, title: item.title, price: item.price, image: item.image?.imageUrl,
      condition: item.condition, conditionId: item.conditionId, sold: sold(detail ?? item), query: link.href };
  }));
  return { items, next: Boolean(next) && offset + 12 <= 9984 };
}

function sold(item) {
  const counts = item.estimatedAvailabilities?.map(row => row.estimatedSoldQuantity)
    .filter(value => Number.isInteger(value) && value >= 0) ?? [];
  return counts.length ? Math.max(...counts) : null;
}

class FitmentError extends Error {}

async function refreshUserToken() {
  await spendEbayCall('userToken');
  const credentials = Buffer.from(EBAY_CLIENT_ID + ':' + EBAY_CLIENT_SECRET).toString('base64');
  const response = await fetch(base + '/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + credentials, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: EBAY_USER_REFRESH_TOKEN }),
    signal: AbortSignal.timeout(6000),
  }).catch(() => { throw new FitmentError('oauth-network'); });
  const { access_token, expires_in, error } = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = ['invalid_grant', 'invalid_client', 'invalid_scope', 'invalid_request'].includes(error) ? '-' + error : '';
    throw new FitmentError('oauth-http-' + response.status + code);
  }
  if (!access_token || !(expires_in > 0)) throw new FitmentError('oauth-response');
  userToken = { value: access_token, expires: Date.now() + expires_in * 1000 };
  return userToken.value;
}

async function tradingFitments(id, market) {
  if (!EBAY_USER_REFRESH_TOKEN) return { state: 'unconfigured', vehicles: [] };
  const bearer = userToken?.expires > Date.now() + 60000 ? userToken.value :
    await (pendingUserToken ??= refreshUserToken().finally(() => { pendingUserToken = undefined; }));
  await spendEbayCall('trading');
  const response = await fetch(base + '/ws/api.dll', {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml', 'X-EBAY-API-CALL-NAME': 'GetItem',
      'X-EBAY-API-SITEID': String(siteIds[market]), 'X-EBAY-API-COMPATIBILITY-LEVEL': '1489',
      'X-EBAY-API-IAF-TOKEN': bearer },
    body: '<?xml version="1.0" encoding="utf-8"?>' +
      '<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">' +
      '<IncludeItemCompatibilityList>true</IncludeItemCompatibilityList>' +
      '<ItemID>' + id + '</ItemID></GetItemRequest>',
    signal: AbortSignal.timeout(7000),
  }).catch(() => { throw new FitmentError('get-item-network'); });
  const xml = await response.text().catch(() => { throw new FitmentError('get-item-response'); });
  const errorCodes = [...xml.matchAll(/<ErrorCode>\s*(\d{1,12})\s*<\/ErrorCode>/g)]
    .slice(0, 3).map(([, code]) => code);
  const suffix = errorCodes.length ? '-' + errorCodes.join('-') : '';
  if (!response.ok) throw new FitmentError('get-item-http-' + response.status + suffix);
  if (!/<Ack>(Success|Warning)<\/Ack>/.test(xml)) throw new FitmentError('get-item-ack' + suffix);
  const list = xml.match(/<ItemCompatibilityList>([\s\S]*?)<\/ItemCompatibilityList>/)?.[1] ?? '';
  const decode = value => value.replace(/&(amp|quot|apos|lt|gt);/g,
    (_, name) => ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' })[name]);
  const vehicles = Array.from(list.matchAll(/<Compatibility>([\s\S]*?)<\/Compatibility>/g), ([, block]) => ({
    properties: Array.from(block.matchAll(/<NameValueList>\s*<Name>([^<]+)<\/Name>\s*<Value>([^<]+)<\/Value>\s*<\/NameValueList>/g),
      ([, name, value]) => ({ name: decode(name), value: decode(value) })),
    notes: decode(block.match(/<CompatibilityNotes>([^<]+)<\/CompatibilityNotes>/)?.[1] ?? ''),
  })).filter(vehicle => vehicle.properties.length);
  return { state: vehicles.length ? 'available' : 'missing', vehicles };
}

function json(res, status, data, retryAfter) {
  if (retryAfter) res.setHeader('Retry-After', retryAfter);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const setupKeyHash = Buffer.from('d9c1e8b418f616209fd4089aba1402ce9c18f39d0ade9b59dc0cea59ee35950e', 'hex');
const setupRuName = 'sutida_saraban-sutidasa-AMCAut-pdozq';
let fitmentSetup;
let fitmentSetupComplete = false;

function setupPage(res, status, content, cookie) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...(cookie ? { 'Set-Cookie': cookie } : {}),
  });
  res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>eBay fitment setup</title><main><h1>eBay fitment setup</h1>' + content + '</main></html>');
}

async function handleFitmentSetup(req, res, url) {
  if (sandbox || fitmentSetupComplete) return setupPage(res, 404, '<p>Setup is closed.</p>');
  if (url.pathname === '/oauth/ebay/setup' && req.method === 'GET') {
    return setupPage(res, 200, '<form method="post"><label>Setup key <input type="password" name="key" required maxlength="128" autocomplete="off"></label> <button>Continue to eBay</button></form>');
  }
  if (url.pathname === '/oauth/ebay/setup' && req.method === 'POST') {
    if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
      return setupPage(res, 415, '<p>Open the setup form to continue.</p>');
    }
    let payload = '';
    for await (const chunk of req) {
      payload += chunk.toString();
      if (payload.length > 1024) return setupPage(res, 413, '<p>Setup request too large.</p>');
    }
    const supplied = createHash('sha256').update(new URLSearchParams(payload).get('key') ?? '').digest();
    if (!timingSafeEqual(supplied, setupKeyHash)) return setupPage(res, 403, '<p>Invalid setup key.</p>');
    const session = randomBytes(24).toString('hex');
    const state = randomBytes(24).toString('hex');
    fitmentSetup = { session, state, until: Date.now() + 10 * 60_000 };
    const consent = new URL('https://auth.ebay.com/oauth2/authorize');
    consent.search = new URLSearchParams({
      client_id: EBAY_CLIENT_ID, redirect_uri: setupRuName, response_type: 'code',
      scope: 'https://api.ebay.com/oauth/api_scope', state,
    });
    res.writeHead(303, { Location: consent.href, 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Set-Cookie': 'fitment_setup=' + session + '; Path=/oauth/ebay/; Max-Age=600; Secure; HttpOnly; SameSite=Lax' });
    return res.end();
  }

  if (req.method !== 'GET') return setupPage(res, 405, '<p>Method not allowed.</p>');
  const session = req.headers.cookie?.match(/(?:^|;\s*)fitment_setup=([a-f0-9]{48})(?:;|$)/)?.[1];
  const pending = fitmentSetup;
  if (!pending || pending.until < Date.now() || session !== pending.session) {
    return setupPage(res, 403, '<p>Start from the private setup page.</p>');
  }
  if (url.pathname === '/oauth/ebay/result') {
    if (!pending.refresh) return setupPage(res, 409, '<p>Authorization is still pending.</p>');
    fitmentSetup = undefined;
    fitmentSetupComplete = true;
    return setupPage(res, 200, '<p>Copy the full Refresh Token into EBAY_USER_REFRESH_TOKEN on Render. This page can be viewed once.</p><label>Refresh Token <textarea readonly rows="5" cols="50">' +
      pending.refresh.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') +
      '</textarea></label>', 'fitment_setup=; Path=/oauth/ebay/; Max-Age=0; Secure; HttpOnly; SameSite=Lax');
  }

  const code = url.searchParams.get('code');
  if (url.searchParams.get('state') !== pending.state || !code || pending.exchanging) {
    return setupPage(res, 400, '<p>Authorization was declined or expired. Start from the setup page again.</p>');
  }
  pending.exchanging = true;
  const credentials = Buffer.from(EBAY_CLIENT_ID + ':' + EBAY_CLIENT_SECRET).toString('base64');
  const response = await fetch(base + '/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + credentials, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: setupRuName }),
    signal: AbortSignal.timeout(10000),
  });
  const { refresh_token } = await response.json();
  if (!response.ok || typeof refresh_token !== 'string' || !refresh_token) {
    return setupPage(res, 502, '<p>eBay rejected the token exchange. Start from the setup page again.</p>');
  }
  if (fitmentSetup !== pending) return setupPage(res, 409, '<p>Setup was restarted. Use the latest authorization page.</p>');
  pending.refresh = refresh_token;
  res.writeHead(303, { Location: '/oauth/ebay/result', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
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
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return json(res, 400, { error: 'Invalid request URL.' });
    }
    if (['/oauth/ebay/setup', '/oauth/ebay/callback', '/oauth/ebay/result'].includes(url.pathname)) {
      try {
        return await handleFitmentSetup(req, res, url);
      } catch {
        return setupPage(res, 502, '<p>Could not complete eBay setup. Start from the setup page again.</p>');
      }
    }
    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
    if (url.pathname === '/team') {
      try {
        return teamLogin(req, res);
      } catch (error) {
        return json(res, error.status ?? 503, { error: 'Team sign-in is temporarily unavailable.' }, error.retryAfter);
      }
    }
    const asset = assets.get(url.pathname);
    if (asset) {
      res.writeHead(200, { 'Content-Type': asset.type });
      return res.end(asset.body);
    }
    if (!['/api/listing', '/api/similar', '/api/keywords'].includes(url.pathname)) return json(res, 404, { error: 'Page not found.' });
    try {
      admitApiRequest(req, teamAccess(req) ? 'team-api' : 'api');
      return await withQuotaAccess(req, async () => {
        const input = url.searchParams.get('input')?.trim() ?? '';
        if (input.length > 2048) throw new ApiError(400, 'The listing URL is too long.');
        if (url.pathname === '/api/keywords') {
          const keywords = url.searchParams.get('q')?.trim().replace(/\s+/g, ' ') ?? '';
          const market = url.searchParams.get('market') ?? 'EBAY_US';
          const offset = Number(url.searchParams.get('offset') ?? 0);
          if (!keywords || keywords.length > 100) throw new ApiError(400, 'Enter a keyword of 1–100 characters.');
          if (!Object.hasOwn(siteIds, market) || !Number.isInteger(offset) || offset < 0 || offset > 9984 || offset % 12) {
            throw new ApiError(400, 'Invalid marketplace or page.');
          }
          const key = JSON.stringify(['keywords', market, keywords.toLowerCase(), offset]);
          const data = await cachedLookup(key, () => searchListings({ market, keywords, limit: 12, offset }));
          return json(res, 200, data);
        }
        const parsed = parseListing(input);
        if (url.pathname === '/api/similar') {
          const keywords = url.searchParams.get('title')?.trim().slice(0, 100) ?? '';
          const categoryParam = url.searchParams.get('category') ?? '';
          const category = /^\d{1,12}$/.test(categoryParam) ? categoryParam : undefined;
          const key = JSON.stringify(['similar', parsed.market, parsed.id, keywords.toLowerCase(), category]);
          const data = await cachedLookup(key, () => searchListings({ ...parsed, keywords, category, limit: 6, includeSales: true }));
          return json(res, 200, data.items ?? []);
        }
        const key = JSON.stringify(['listing', parsed.market, parsed.id, parsed.variation ?? '']);
        json(res, 200, await cachedLookup(key, () => listing(parsed)));
      });
    } catch (error) {
      json(res, error.status ?? 502, { error: error instanceof ApiError ? error.message : 'Could not connect to eBay. Try again.' }, error.retryAfter);
    }
  }).listen(Number(PORT), HOST, () => console.log('Listening on ' + HOST + ':' + PORT));
}
