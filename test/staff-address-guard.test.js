const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Synthetic tenant only; fetch is stubbed, so no Graph call and no mail is real.
process.env.BLT_GRAPH_CLIENT_ID = 'synthetic-client';
process.env.BLT_GRAPH_CLIENT_SECRET = 'synthetic-secret';
function freshCache() { process.env.BLT_STAFF_ADDRESS_CACHE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sag-')), 'ok.json'); }
function stubTenant(real, lookupStatus) {
  const calls = { sends: 0, lookups: 0 };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/oauth2/v2.0/token')) return new Response(JSON.stringify({ access_token: 'eyJsynthetic.token.value' }), { status: 200 });
    if (init.method === 'POST') { calls.sends += 1; return new Response(null, { status: 202 }); }
    if (/\/users\/[^?]+\?\$select=id/.test(u)) return new Response('{}', { status: real.some((a) => u.includes(encodeURIComponent(a))) ? 200 : 404 });
    if (u.includes('/users?$filter=')) {
      calls.lookups += 1;
      if (lookupStatus) return new Response('{}', { status: lookupStatus });
      const filter = decodeURIComponent(u.split('$filter=')[1].split('&')[0]);
      return new Response(JSON.stringify({ value: real.filter((a) => filter.includes(`'${a}'`)).map((id) => ({ id })) }), { status: 200 });
    }
    return new Response(JSON.stringify({ value: real.map((mail) => ({ mail, displayName: mail })) }), { status: 200 });
  };
  return calls;
}
const { sendEmail } = require('../lib/send');
const mail = (to) => ({ to, subject: 'Synthetic', html: '<p>Synthetic</p>' });

test('intake-doc sender refuses a practice address with no mailbox and names the real one', async () => {
  freshCache();
  const calls = stubTenant(['frontdesk@balancedlivingtherapy.com']);
  await assert.rejects(sendEmail(mail(['armaan@balancedlivingtherapy.com'])), /no mailbox armaan@balancedlivingtherapy\.com; did you mean frontdesk@balancedlivingtherapy\.com\?/);
  assert.equal(calls.sends, 0);
});

test('intake-doc sender sends to a real mailbox and sends anyway when the lookup fails', async () => {
  freshCache();
  let calls = stubTenant(['gigi@balancedlivingtherapy.com']);
  await sendEmail(mail(['gigi@balancedlivingtherapy.com']));
  assert.equal(calls.sends, 1);
  freshCache();
  calls = stubTenant([], 503);
  await sendEmail(mail(['gigi@balancedlivingtherapy.com']));
  assert.equal(calls.sends, 1);
  assert.ok(calls.lookups >= 1);
});
