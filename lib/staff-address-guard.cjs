'use strict';
// Staff-address guard (2026-12-07, Jesse: "Make sure no agents ever do this again").
// Refuses a send whose To/Cc/Bcc names an address at the practice domains that is not a real
// mailbox in the tenant (armaan@ does not exist; Armaan is frontdesk@). This is a refused write
// with a reason for an address that cannot receive mail, not a hold on valid sends:
//  - one cached Graph lookup per address (a positive answer is remembered 24 hours; a negative
//    answer is never remembered, so a new mailbox works at once)
//  - any lookup failure (network, token, Graph error) lets the send go, with one warning line
//  - addresses outside the two internal domains are never looked at
// Dependency-free CommonJS so every sender can carry the same file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const INTERNAL = /@(?:balancedlivingtherapy\.com|netorg4372860\.onmicrosoft\.com)$/i;
const TTL_MS = 24 * 60 * 60 * 1000;
// The Graph app cannot read groups (Group.Read.All is not granted), so tenant groups are listed here.
const KNOWN_GROUPS = ['allstaff@netorg4372860.onmicrosoft.com'];
// Plain role names people guess, mapped to the real address.
const HINTS = { armaan: 'frontdesk@balancedlivingtherapy.com', 'front-desk': 'frontdesk@balancedlivingtherapy.com',
  allstaff: 'allstaff@netorg4372860.onmicrosoft.com', 'all-staff': 'allstaff@netorg4372860.onmicrosoft.com' };

class StaffAddressError extends Error {
  constructor(refusals) {
    super('REFUSED staff-address-guard: ' + refusals.map((r) => r.message).join(' | ') + ' Nothing was sent.');
    this.name = 'StaffAddressError';
    this.code = 'staff_address_unknown';
    this.refusals = refusals;
  }
}

const isInternal = (address) => typeof address === 'string' && INTERNAL.test(address.trim());
const norm = (address) => String(address).trim().toLowerCase();

function recipientsOf(message) {
  const out = [];
  if (!message || typeof message !== 'object') return out;
  for (const key of ['toRecipients', 'ccRecipients', 'bccRecipients']) {
    const list = message[key];
    if (!Array.isArray(list)) continue;
    for (const r of list) { const a = r && r.emailAddress && r.emailAddress.address; if (typeof a === 'string') out.push(a); }
  }
  return out;
}

function cachePath() { return process.env.BLT_STAFF_ADDRESS_CACHE || path.join(os.tmpdir(), 'blt-staff-address-ok.json'); }
function readCache(now) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}
function writeCache(cache) {
  try {
    const target = cachePath(); const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 }); fs.renameSync(tmp, target);
  } catch { /* cache is an optimisation only */ }
}

const q = (a) => a.replace(/'/g, "''");
async function lookupUser(fetcher, authorization, address, signal) {
  const a = norm(address);
  const filter = `mail eq '${q(a)}' or userPrincipalName eq '${q(a)}' or proxyAddresses/any(p:p eq 'smtp:${q(a)}') or proxyAddresses/any(p:p eq 'SMTP:${q(a)}')`;
  const url = `https://graph.microsoft.com/v1.0/users?$filter=${encodeURIComponent(filter)}&$select=id&$count=true`;
  const res = await fetcher(url, { method: 'GET', headers: { authorization, ConsistencyLevel: 'eventual' }, signal });
  if (!res.ok) throw new Error(`graph ${res.status}`);
  const body = await res.json();
  if (Array.isArray(body.value) && body.value.length > 0) return true;
  // The search index can lag a brand-new mailbox; a direct read by sign-in name does not.
  const direct = await fetcher(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(a)}?$select=id`, { method: 'GET', headers: { authorization }, signal });
  if (direct.ok) return true;
  if (direct.status === 404) return false;
  throw new Error(`graph ${direct.status}`);
}

async function suggest(fetcher, authorization, address, signal) {
  const local = norm(address).split('@')[0];
  if (Object.prototype.hasOwnProperty.call(HINTS, local)) return HINTS[local];
  try {
    const res = await fetcher('https://graph.microsoft.com/v1.0/users?$select=mail,displayName&$top=200', { method: 'GET', headers: { authorization }, signal });
    if (!res.ok) return null;
    const people = ((await res.json()).value || []).filter((u) => u && u.mail && isInternal(u.mail));
    const hit = people.find((u) => norm(u.mail).split('@')[0].startsWith(local) || local.startsWith(norm(u.mail).split('@')[0]))
      || people.find((u) => String(u.displayName || '').toLowerCase().split(/\s+/).includes(local));
    return hit ? norm(hit.mail) : null;
  } catch { return null; }
}

/**
 * Throws StaffAddressError when an internal address has no mailbox. Returns { checked, warnings }.
 * authorization: the full "Bearer ..." header value the caller already holds.
 */
async function assertInternalRecipients(addresses, { authorization, fetcher = globalThis.fetch, warn = (m) => console.error(m), now = Date.now() } = {}) {
  const internal = [...new Set((addresses || []).filter(isInternal).map(norm))];
  const warnings = [];
  if (process.env.BLT_STAFF_ADDRESS_GUARD === 'off' || internal.length === 0) return { checked: 0, warnings };
  // A header that is not a real Graph (JWT) token cannot be a live send; nothing to look up with.
  if (!authorization || !/^Bearer eyJ/.test(authorization)) return { checked: 0, warnings };
  const cache = readCache(now);
  const refusals = []; let cacheDirty = false;
  // One total budget for all lookups, so a hung Graph delays a send by seconds, not minutes.
  const deadline = Date.now() + 8000;
  const signal = () => AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now())));
  for (const address of internal) {
    if (KNOWN_GROUPS.includes(address)) continue;
    if (typeof cache[address] === 'number' && now - cache[address] < TTL_MS) continue;
    if (Date.now() >= deadline) { const w = `staff-address-guard: could not check ${address} (lookup budget used up); sending anyway`; warnings.push(w); warn(w); continue; }
    try {
      if (await lookupUser(fetcher, authorization, address, signal())) { cache[address] = now; cacheDirty = true; continue; }
      const hint = await suggest(fetcher, authorization, address, signal());
      refusals.push({ address, suggestion: hint, message: hint ? `no mailbox ${address}; did you mean ${hint}?` : `no mailbox ${address}; take the address from the Hub roster work-address column.` });
    } catch (error) {
      const w = `staff-address-guard: could not check ${address} (${error && error.message ? error.message : 'lookup failed'}); sending anyway`;
      warnings.push(w); warn(w);
    }
  }
  for (const k of Object.keys(cache)) if (now - cache[k] >= TTL_MS) { delete cache[k]; cacheDirty = true; }
  if (cacheDirty) writeCache(cache);
  if (refusals.length) throw new StaffAddressError(refusals);
  return { checked: internal.length, warnings };
}

/** Pulls the Authorization header out of any fetch init. */
function authorizationOf(init) {
  try { return new Headers(init && init.headers).get('authorization') || null; } catch { return null; }
}

/**
 * Wraps a fetcher for Graph mail calls. Checks recipients of a sendMail / message-create / reply
 * payload, and of a saved draft just before /send. Every other call passes through untouched.
 */
async function preflightMail(fetcher, input, init = {}, options = {}) {
  const url = new URL(input);
  const method = String(init.method || 'GET').toUpperCase();
  if (url.origin !== 'https://graph.microsoft.com' || method !== 'POST') return;
  const p = url.pathname;
  const authorization = options.authorization || authorizationOf(init);
  // A header that is not a real Graph (JWT) token cannot be a live send; nothing to look up with.
  if (!authorization || !/^Bearer eyJ/.test(authorization) || process.env.BLT_STAFF_ADDRESS_GUARD === 'off') return;
  const opts = { authorization, fetcher, warn: options.warn };
  if (/\/messages\/[^/]+\/send$/i.test(p)) {
    try {
      const draft = new URL(url); draft.pathname = p.replace(/\/send$/i, ''); draft.search = '?$select=toRecipients,ccRecipients,bccRecipients';
      const res = await fetcher(draft, { method: 'GET', headers: init.headers, signal: AbortSignal.timeout(8000) });
      if (res.ok) await assertInternalRecipients(recipientsOf(await res.json()), opts);
    } catch (error) { if (error instanceof StaffAddressError) throw error; }
  } else if (/\/(?:sendMail|messages|messages\/[^/]+\/(?:reply|replyAll|forward|createReply|createReplyAll|createForward))$/i.test(p)) {
    let payload = null;
    try { payload = typeof init.body === 'string' ? JSON.parse(init.body) : null; } catch { payload = null; }
    if (payload) {
      const msg = payload.message && typeof payload.message === 'object' ? payload.message : payload;
      await assertInternalRecipients([...recipientsOf(msg), ...recipientsOf({ toRecipients: payload.toRecipients })], opts);
    }
  }
}

async function guardedMailFetch(fetcher, input, init = {}, options = {}) {
  await preflightMail(fetcher, input, init, options);
  return fetcher(input, init);
}

module.exports = { assertInternalRecipients, guardedMailFetch, preflightMail, recipientsOf, isInternal, StaffAddressError, KNOWN_GROUPS, INTERNAL };
