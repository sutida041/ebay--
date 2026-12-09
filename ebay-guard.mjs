import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export class ApiError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const scope = createHash('sha256').update(process.env.RENDER_SERVICE_ID ?? process.cwd()).digest('hex').slice(0, 16);
const ledgerPath = process.env.EBAY_QUOTA_FILE || join(tmpdir(), 'listing-scout-' + scope + '.json');
const day = 24 * 60 * 60 * 1000;
const limits = {
  browse: [800, 1200],
  trading: [200, 300],
  appToken: [32, 48],
  userToken: [32, 48],
};
const quotaContext = new AsyncLocalStorage();
const quotaUrl = process.env.UPSTASH_REDIS_REST_URL;
const quotaToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const sharedQuota = Boolean(quotaUrl || quotaToken || process.env.EBAY_QUOTA_REQUIRED === 'true');
const quotaScope = createHash('sha256')
  .update(JSON.stringify([process.env.EBAY_ENV ?? 'production', process.env.EBAY_CLIENT_ID ?? scope]))
  .digest('hex').slice(0, 24);
const teamPassword = process.env.EBAY_TEAM_PASSWORD;
const teamSessionLifetime = 8 * 60 * 60;
const teamCookie = '__Host-listing_scout_team';
const quotaScript = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local window = tonumber(ARGV[1])
for _, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
end
local function retry(key, limit)
  local excess = redis.call('ZCARD', key) - limit
  if excess < 0 then return 0 end
  local entry = redis.call('ZRANGE', key, excess, excess, 'WITHSCORES')
  return math.max(1, math.ceil((tonumber(entry[2]) + window - now) / 1000))
end
local wait = retry(KEYS[1], tonumber(ARGV[2]))
if ARGV[4] == 'public' then
  wait = math.max(wait, retry(KEYS[2], tonumber(ARGV[3])))
end
if wait > 0 then return wait end
for _, key in ipairs(KEYS) do
  if key == KEYS[1] or ARGV[4] == 'public' then
    redis.call('ZADD', key, now, ARGV[5])
    redis.call('PEXPIRE', key, window)
  end
end
return 0
`;
let ledger = {};
if (!sharedQuota) {
  try {
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function signature(value) {
  return createHmac('sha256', teamPassword).update(value).digest('hex');
}

function safeEqual(left, right) {
  const a = createHash('sha256').update(left).digest();
  const b = createHash('sha256').update(right).digest();
  return timingSafeEqual(a, b);
}

export function teamAccess(req) {
  if (!teamPassword) return false;
  const session = req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => value.startsWith(teamCookie + '='))?.slice(teamCookie.length + 1);
  const [expiry, mac] = session?.split('.') ?? [];
  return Boolean(mac && /^\d{10}$/.test(expiry) && Number(expiry) > Date.now() / 1000 &&
    safeEqual(mac, signature('team-session:' + expiry)));
}

export function teamLogin(req, res) {
  const headers = { 'Cache-Control': 'no-store' };
  if (!teamPassword) {
    res.writeHead(404, headers);
    return res.end('Not found');
  }
  admitApiRequest(req, 'team-login');
  const auth = req.headers.authorization ?? '';
  const supplied = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString('utf8') : '';
  if (!safeEqual(supplied, 'team:' + teamPassword)) {
    res.writeHead(401, { ...headers, 'WWW-Authenticate': 'Basic realm="Listing Scout team", charset="UTF-8"' });
    return res.end('Team sign-in required');
  }
  const expiry = Math.floor(Date.now() / 1000) + teamSessionLifetime;
  const cookie = teamCookie + '=' + expiry + '.' + signature('team-session:' + expiry);
  res.writeHead(303, { ...headers, Location: '/search',
    'Set-Cookie': cookie + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + teamSessionLifetime });
  res.end();
}

export function withQuotaAccess(req, callback) {
  return quotaContext.run(teamAccess(req) ? 'team' : 'public', callback);
}

async function redisCommand(command) {
  const url = new URL(quotaUrl);
  if (url.protocol !== 'https:' || !quotaToken) throw new Error('Redis is not configured');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + quotaToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(2500),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Redis returned an error');
  const payload = await response.json();
  if (payload.error || !Object.hasOwn(payload, 'result')) throw new Error('Invalid Redis response');
  return payload.result;
}

const salesScript = `
local data = redis.call('HGET', KEYS[1], ARGV[1])
local date = ARGV[2]
local count = tonumber(ARGV[3])
if not data then
  data = {firstDate = date, firstCount = count, lastDate = date, lastCount = count}
else
  data = cjson.decode(data)
  if date >= data.lastDate then
    if count < data.lastCount then data.corrected = true end
    data.lastDate = date
    data.lastCount = count
  end
end
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(data))
redis.call('EXPIRE', KEYS[1], 184 * 86400)
local result = redis.call('HGETALL', KEYS[1])
local kept = {}
for i = 1, #result, 2 do
  if result[i] < ARGV[4] then
    redis.call('HDEL', KEYS[1], result[i])
  else
    kept[#kept + 1] = result[i + 1]
  end
end
return kept
`;

export async function observeMonthlySales(market, itemId, count, observedAt = new Date()) {
  if (!itemId || !Number.isSafeInteger(count) || count < 0) return { state: 'unreported', months: [] };
  if (!quotaUrl || !quotaToken) return { state: 'unavailable', months: [] };
  const date = observedAt.toISOString().slice(0, 10);
  const cutoff = new Date(Date.UTC(observedAt.getUTCFullYear(), observedAt.getUTCMonth() - 5, 1))
    .toISOString().slice(0, 7);
  const id = createHash('sha256').update(JSON.stringify([market, itemId])).digest('hex');
  const key = 'listing-scout:sales:' + quotaScope + ':' + id;
  try {
    const rows = await redisCommand(['EVAL', salesScript, '1', key, date.slice(0, 7), date, String(count), cutoff]);
    const months = rows.map(row => JSON.parse(row)).sort((a, b) => b.firstDate.localeCompare(a.firstDate))
      .map(({ firstDate, firstCount, lastDate, lastCount, corrected }) => ({
        month: firstDate.slice(0, 7), firstDate, lastDate,
        units: !corrected && firstDate < lastDate ? lastCount - firstCount : null,
      }));
    return { state: 'observed', months };
  } catch {
    return { state: 'unavailable', months: [] };
  }
}

async function spendSharedCall(kind, tier, publicLimit, totalLimit) {
  let wait;
  try {
    const key = 'listing-scout:{' + quotaScope + ':' + kind + '}';
    const result = await redisCommand(['EVAL', quotaScript, '2', key + ':all', key + ':public',
      String(day), String(totalLimit), String(publicLimit), tier, randomUUID()]);
    if (!Number.isSafeInteger(result) || result < 0) throw new Error('Quota storage returned an invalid result');
    wait = result;
  } catch {
    throw new ApiError(503, 'New eBay requests are temporarily paused. Try again shortly.', 15);
  }
  if (wait) throw new ApiError(429, 'The site has reached its eBay request budget. Try again later.', wait);
}

export async function spendEbayCall(kind) {
  const tier = quotaContext.getStore() ?? 'public';
  const [reserveLimit, totalLimit] = limits[kind];
  const publicLimit = teamPassword ? reserveLimit : totalLimit;
  if (sharedQuota) return spendSharedCall(kind, tier, publicLimit, totalLimit);
  const now = Date.now();
  // Earlier ledger entries were numeric timestamps and count as public usage.
  const recent = (ledger[kind] ?? []).map(entry => typeof entry === 'number' ? [entry, 'public'] : entry)
    .filter(([time]) => time > now - day);
  const publicRecent = tier === 'public' ? recent.filter(([, type]) => type === 'public') : [];
  const blocked = [];
  if (recent.length >= totalLimit) blocked.push(recent[recent.length - totalLimit][0]);
  if (publicRecent.length >= publicLimit) blocked.push(publicRecent[publicRecent.length - publicLimit][0]);
  if (blocked.length) {
    throw new ApiError(429, 'The site has reached its eBay request budget. Try again later.',
      Math.max(1, Math.ceil((Math.max(...blocked) + day - now) / 1000)));
  }
  recent.push([now, tier]);
  const updated = { ...ledger, [kind]: recent };
  const temporary = ledgerPath + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(updated), { mode: 0o600 });
  renameSync(temporary, ledgerPath);
  ledger = updated;
}

const clients = new Map();
const cache = new Map();
const pending = new Map();
const minute = 60000;
let lastSweep = 0;

export function admitApiRequest(req, zone = 'api') {
  const now = Date.now();
  if (now - lastSweep >= minute) {
    for (const [ip, entry] of clients) {
      if (entry.expires <= now) clients.delete(ip);
    }
    lastSweep = now;
  }
  // Render appends the trusted hop. Ignore client-controlled values to its left.
  const forwarded = process.env.RENDER === 'true' ?
    req.headers['x-forwarded-for']?.split(',').at(-1)?.trim() : '';
  const ip = isIP(forwarded ?? '') ? forwarded : req.socket.remoteAddress;
  const clientKey = zone + ':' + ip;
  let entry = clients.get(clientKey);
  if (!entry || entry.expires <= now) {
    if (!entry && clients.size >= 4096) throw new ApiError(429, 'Search is busy. Try again shortly.', 15);
    entry = { count: 0, expires: now + minute };
    clients.set(clientKey, entry);
  }
  if (entry.count >= 20) {
    throw new ApiError(429, 'Too many searches from this connection. Wait a moment and try again.',
      Math.max(1, Math.ceil((entry.expires - now) / 1000)));
  }
  entry.count++;
}

export async function cachedLookup(key, load) {
  const hit = cache.get(key);
  if (hit?.expires > Date.now()) return hit.value;
  const pendingKey = JSON.stringify([quotaContext.getStore(), key]);
  if (pending.has(pendingKey)) return pending.get(pendingKey);
  if (pending.size >= 10) throw new ApiError(503, 'Search is busy. Try again shortly.', 5);
  const task = Promise.resolve().then(load).then(value => {
    // Try the upstream fitment service again on the next lookup after its failure.
    if (value.fitments?.state === 'error') return value;
    cache.delete(key);
    if (cache.size >= 384) cache.delete(cache.keys().next().value);
    cache.set(key, { value, expires: Date.now() + 2 * minute });
    return value;
  }).finally(() => pending.delete(pendingKey));
  pending.set(pendingKey, task);
  return task;
}
