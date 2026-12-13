'use strict';
// 2026-12-09: a run that failed over to the narrowed-view login (bltj) read an
// intake's documents as empty and told the front desk they were STILL MISSING
// although they had been in the chart since the day before. Synthetic data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { unverifiedMissingReason } = require('../index');
const { getDocumentTitles } = require('../lib/tn');
const templates = require('../lib/templates');

test('a missing answer from the narrowed-view account or an unreadable list is withheld', () => {
  assert.equal(unverifiedMissingReason({ rows: [], missing: ['SOD', 'GAINSS'], account: 'bltj' }), 'narrowed_view_account');
  assert.equal(unverifiedMissingReason({ rows: ['x'], missing: ['GAINSS'], account: 'BLTJ' }), 'narrowed_view_account');
  assert.equal(unverifiedMissingReason({ rows: null, missing: ['SOD', 'GAINSS'], account: 'blta' }), 'doc_list_unreadable');
});

test('documents found are still proof on any account, and a full-view empty chart is a real miss', () => {
  assert.equal(unverifiedMissingReason({ rows: ['SOD'], missing: [], account: 'bltj' }), null);
  assert.equal(unverifiedMissingReason({ rows: [], missing: ['SOD', 'GAINSS'], account: 'blta' }), null);
  assert.equal(unverifiedMissingReason({ rows: [], missing: ['SOD', 'GAINSS'], account: 'blt2' }), null);
});

test('a documents page showing neither the table nor an explicit None reads as unreadable, not empty', async () => {
  const page = {
    goto: async () => {}, waitForTimeout: async () => {}, waitForFunction: async () => { throw new Error('synthetic timeout'); },
    evaluate: async fn => {
      const body = { innerText: 'Synthetic permission page' };
      global.document = { body, querySelectorAll: () => [] };
      try { return fn(); } finally { delete global.document; }
    },
  };
  assert.equal(await getDocumentTitles(page, 'syntheticPatient'), null);
});

test('the local digest never shows an unverified read as a miss', () => {
  const html = templates.digestReport({ ranAt: 'x', dateLabel: 'y', intakes: [
    { time: '1:00 PM', client: 'Synthetic A', clinician: 'C', hasSOD: false, hasGAINSS: false, unverified: true },
    { time: '2:00 PM', client: 'Synthetic B', clinician: 'C', hasSOD: false, hasGAINSS: false, unverified: false },
  ] });
  assert.match(html, /Synthetic A<\/b> \(C\) - not verified this run/);
  assert.match(html, /Synthetic B<\/b> \(C\) - SOD ✗ &middot; GAINSS ✗/);
});

// Runs the real index.js with a synthetic TherapyNotes, one intake at 14:00,
// "now" 13:00 (escalation window), and a send stub that records instead of mailing.
function runJob(t, { account, rows, psych = false, dryRun = false, stacy = false, overlap = false, psychCode = '90792' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-unverified-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'lib'));
  fs.mkdirSync(path.join(root, 'data/status'), { recursive: true });
  for (const file of ['index.js', 'config.js', 'lib/appointment-rules.js', 'lib/ledger.js', 'lib/templates.js', 'lib/finish-run.js', 'lib/director-rollup.js', 'lib/classification-state.js']) {
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
  }
  const latest = path.join(root, 'data/status/latest.json');
  fs.writeFileSync(latest, '{"proof":"unchanged"}');
  fs.writeFileSync(path.join(root, 'preload.js'), `
    const Module = require('node:module'), fs = require('node:fs'), path = require('node:path');
    const original = Module._load, root = __dirname;
    let day;
    Module._load = function(request, parent, isMain) {
      if (parent?.filename === path.join(root, 'index.js')) {
        if (request === './lib/tn') return {
          ymd: d => d.toISOString().slice(0,10),
          parseApptStart: (d, time) => new Date(d + 'T' + time + ':00Z'),
          launch: async () => ({ page: {} }),
          gotoDay: async (_page, d) => { day = d; return { ok: true, coverageOk: true }; },
          scrapeDayGrid: async () => day === '2099-09-28' ? [{ client: 'Synthetic Client', clinician: ${JSON.stringify(stacy ? 'Stacy Gardea' : psych ? 'Laura Cain' : 'Synthetic Clinician')}, time: '14:00', aria: 'synthetic', status: 'scheduled' }] : [],
          classifyAppointment: async () => ({ cpt: ${JSON.stringify(stacy && !overlap ? 'h0001' : psych ? psychCode : '90791')}, type: ${JSON.stringify(psych ? 'Psychiatry Intake' : 'Therapy Intake')}, service: ${JSON.stringify(overlap ? 'Assessment' : 'Synthetic service label')}, isIntake: true, isTelehealth: ${!psych && (!stacy || overlap)}, patientId: 'syntheticPatient' }),
          getDocumentTitles: async () => ${JSON.stringify(rows)},
        };
        if (request === './lib/account-broker') return { loadBroker: () => ({ withPreWorkAccountFailover: async fn => fn() }) };
        if (request === './lib/tn-account-session') return {
          isEnabled: () => true,
          resolveAccount: async () => ({ decision: { resolved: { account: ${JSON.stringify(account)} } } }),
          profileDirFor: () => path.join(root, 'profile'),
          acquireSession: async () => ({ ok: true, verifyStillOwner: () => ({ ok: true }) }),
          ensureLoginAndIdentity: async () => {},
          cleanupAndRelease: async () => ({ confirmed: true }),
        };
        if (request === './lib/classify') return { classifyDocs: async (r, rule) => { if (rule.id !== ${JSON.stringify(stacy && !overlap ? 'sud-assessment' : psych ? 'psych-eval' : 'intake')}) throw new Error('Wrong classifier rule'); return { hasSOD: r.length > 0, hasGAINSS: r.length > 1 }; } };
        if (request === './lib/send') return { sendEmail: async m => { fs.appendFileSync(path.join(root, 'sends'), m.subject + '\\n'); } };
      }
      return original.call(this, request, parent, isMain);
    };
  `);
  const result = spawnSync(process.execPath, ['--require', path.join(root, 'preload.js'), path.join(root, 'index.js'), '--date', '2099-09-28', '--time', '13:00', ...(dryRun ? ['--dry-run'] : [])], {
    env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8', timeout: 8000,
  });
  const sendsFile = path.join(root, 'sends');
  return {
    result,
    latest: fs.readFileSync(latest, 'utf8'),
    sends: fs.existsSync(sendsFile) ? fs.readFileSync(sendsFile, 'utf8').trim().split('\n') : [],
    ledger: fs.existsSync(path.join(root, 'data/sent.json')) ? JSON.parse(fs.readFileSync(path.join(root, 'data/sent.json'))).sent.filter(k => !k.endsWith('#digest')) : [],
    cache: JSON.parse(fs.readFileSync(path.join(root, 'data/appts.json'))),
    status: JSON.parse(fs.readFileSync(path.join(root, dryRun ? 'data/status/dry-run.json' : 'data/status/latest.json'))),
  };
}

test('narrowed-view login reading an empty chart sends no missing claim, records nothing, and says so loudly', t => {
  const { result, sends, ledger, status } = runJob(t, { account: 'bltj', rows: [] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(sends, []);
  assert.deepEqual(ledger, []);
  assert.match(result.stdout, /\| docs: unverified \(narrowed_view_account\)/);
  assert.doesNotMatch(result.stdout, /\| docs: missing/);
  assert.match(result.stderr, /\[unverified\] narrowed_view_account/);
  assert.equal(status.unverifiedCount, 1);
  assert.equal(status.alertCode, 'docs_unverified');
  assert.equal(status.health, 'yellow');
});

test('an unreadable document list on a full-view account also sends no missing claim', t => {
  const { result, sends, status } = runJob(t, { account: 'blta', rows: null });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(sends, []);
  assert.match(result.stderr, /\[unverified\] doc_list_unreadable/);
  assert.equal(status.unverifiedCount, 1);
});

test('control: the same empty chart read on a full-view account still escalates at once', t => {
  const { result, sends, status, ledger } = runJob(t, { account: 'blta', rows: [] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sends.length, 1);
  assert.equal(ledger.length, 1);
  assert.match(sends[0], /STILL MISSING intake docs/);
  assert.match(result.stdout, /\| docs: missing SOD\+GAINSS/);
  assert.equal(status.unverifiedCount, 0);
  assert.equal(status.health, 'green');
});

test('control: documents found on the narrowed-view account still confirm', t => {
  const { result, sends, ledger } = runJob(t, { account: 'bltj', rows: ['SOD row', 'GAINSS row'] });
  assert.equal(ledger.length, 1);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /Intake docs received/);
});


test('real application flow: Laura in person confirms with her SOD alone and caches staff/service metadata', t => {
  const { result, sends, cache } = runJob(t, { account: 'blta', rows: ['Laura Cain SOD'], psych: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /psychiatric evaluation docs received/);
  const entry = Object.values(cache)[0];
  assert.equal(entry.clinician, 'Laura Cain');
  assert.equal(entry.cpt, '90792');
  assert.equal(entry.service, 'Synthetic service label');
  assert.equal(entry.type, 'Psychiatry Intake');
});

test('real application flow: Laura unverified SOD sends no missing claim', t => {
  const { result, sends, ledger, status } = runJob(t, { account: 'bltj', rows: [], psych: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(sends, []);
  assert.deepEqual(ledger, []);
  assert.equal(status.unverifiedCount, 1);
});

test('dry application flow writes separate status, never sends, and preserves latest and ledger', t => {
  const { result, sends, ledger, latest, status } = runJob(t, { account: 'blta', rows: [], dryRun: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(sends, []);
  assert.deepEqual(ledger, []);
  assert.equal(latest, '{"proof":"unchanged"}');
  assert.equal(status.phase, 'finished');
  assert.equal(status.lockReleased, true);
  assert.ok(result.stdout.includes('[DRY] escalation'));
});

for (const overlap of [false, true]) test('Stacy application flow sends one stage using the first matching rule: overlap=' + overlap, t => {
  const { result, sends, ledger } = runJob(t, { account: 'blta', rows: [], stacy: true, overlap });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sends.length, 1);
  assert.equal(ledger.length, 1);
  assert.ok(sends[0].includes(overlap ? 'intake docs' : 'SUD assessment docs'));
  assert.ok(ledger[0].endsWith(overlap ? '#escalation' : '#sud-assessment:escalation'));
});

for (const psychCode of ['99204', '99205']) {
  for (const rows of [[], ['Synthetic SOD']]) {
    test(`${psychCode} isolated application sends exactly one correct stage with SOD-only policy: rows=${rows.length}`, t => {
      const { result, sends, ledger, status, cache } = runJob(t, { account: 'blta', rows, psych: true, psychCode });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(sends.length, 1);
      assert.equal(ledger.length, 1);
      assert.match(sends[0], rows.length ? /new patient visit docs received/ : /STILL MISSING new patient visit docs/);
      assert.ok(ledger[0].endsWith(rows.length ? '#psych-eval:confirm' : '#psych-eval:escalation'));
      assert.equal(status.virtualIntakeCount, 1);
      assert.equal(status.health, 'green');
      assert.equal(Object.values(cache)[0].cpt, psychCode);
    });
  }
  test(`${psychCode} isolated dry run leaves mail, ledger and latest status unchanged`, t => {
    const { result, sends, ledger, latest, status } = runJob(t, {
      account: 'blta', rows: [], psych: true, psychCode, dryRun: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(sends, []);
    assert.deepEqual(ledger, []);
    assert.equal(latest, '{"proof":"unchanged"}');
    assert.equal(status.phase, 'finished');
    assert.equal(status.lockReleased, true);
    assert.equal(status.virtualIntakeCount, 1);
    assert.match(result.stdout, /\[DRY\] escalation/);
    assert.match(result.stdout, /new patient visit/);
  });
  test(`${psychCode} isolated unreadable account withholds missing claims`, t => {
    const { result, sends, ledger, status } = runJob(t, { account: 'bltj', rows: [], psych: true, psychCode });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(sends, []);
    assert.deepEqual(ledger, []);
    assert.equal(status.unverifiedCount, 1);
  });
}
