import { createHash } from 'node:crypto';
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
const limits = { browse: 1200, trading: 300, appToken: 48, userToken: 48 };
let ledger = {};
try {
  ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

export function spendEbayCall(kind) {
  const now = Date.now();
  const recent = (ledger[kind] ?? []).filter(time => time > now - day);
  if (recent.length >= limits[kind]) {
    throw new ApiError(429, 'The site has reached its eBay request budget. Try again later.',
      Math.max(1, Math.ceil((recent[0] + day - now) / 1000)));
  }
  recent.push(now);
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

export function admitApiRequest(req) {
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
  let entry = clients.get(ip);
  if (!entry || entry.expires <= now) {
    if (!entry && clients.size >= 4096) throw new ApiError(429, 'Search is busy. Try again shortly.', 15);
    entry = { count: 0, expires: now + minute };
    clients.set(ip, entry);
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
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 10) throw new ApiError(503, 'Search is busy. Try again shortly.', 5);
  const task = Promise.resolve().then(load).then(value => {
    // Try the upstream fitment service again on the next lookup after its failure.
    if (value.fitments?.state === 'error') return value;
    cache.delete(key);
    if (cache.size >= 384) cache.delete(cache.keys().next().value);
    cache.set(key, { value, expires: Date.now() + 2 * minute });
    return value;
  }).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}
