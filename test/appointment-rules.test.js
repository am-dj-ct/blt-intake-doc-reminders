'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { APPOINTMENT_RULES: rules, FRONTDESK, SENDER, CLINICIAN_EMAILS } = require('../config');
const { matchRule, missingDocuments, reminderKey, codeFromService } = require('../lib/appointment-rules');
const { dispatch, appointmentDecision } = require('../index');
const { classifyDocs } = require('../lib/classify');
const ledger = require('../lib/ledger');
const templates = require('../lib/templates');
const [intake, psych, sud] = rules;
const appointment = overrides => ({ patientId: 'synthetic', cpt: '90791', isTelehealth: true, clinician: 'Laura Cain', ...overrides });

test('90791 retains the same checkbox-based candidates across clinicians', () => {
  for (const clinician of Object.keys(CLINICIAN_EMAILS)) {
    assert.equal(matchRule(appointment({ clinician })), intake);
    assert.equal(matchRule(appointment({ clinician, isTelehealth: false })), null);
  }
});

test('90792 Psychiatry Intake exclusively matches Laura, in either modality', () => {
  for (const isTelehealth of [true, false]) {
    assert.equal(matchRule(appointment({ cpt: '90792', isIntake: true, type: 'Psychiatry Intake', isTelehealth })), psych);
    assert.equal(matchRule(appointment({ cpt: '90792', isIntake: true, type: 'Psychiatry Intake', clinician: 'Beth Wareing', isTelehealth })), null);
  }
  assert.equal(matchRule(appointment({ cpt: '90837', type: 'Intake', isIntake: true })), null);
  assert.equal(matchRule(appointment({ cpt: null, type: 'Therapy Intake' })), intake);
  assert.equal(matchRule(appointment({ patientId: null })), null);
});

test('Stacy matches H0001 or popup assessment text, any modality, with one winner', () => {
  assert.equal(sud.enabled, true);
  for (const isTelehealth of [true, false]) {
    for (const fields of [{ cpt: 'h0001' }, { cpt: '90837', service: 'SUD ASSESSMENT' },
      { cpt: null, type: 'Assessment' }]) {
      const candidate = appointment({ clinician: 'Stacy Gardea', isTelehealth, ...fields });
      assert.equal(matchRule(candidate), sud);
      assert.equal(matchRule(candidate, [{ ...sud, enabled: false }]), null);
      assert.equal(matchRule({ ...candidate, clinician: 'Laura Cain' }), null);
    }
  }
  assert.equal(matchRule(appointment({ clinician: 'Stacy Gardea' })), intake);
  assert.equal(matchRule(appointment({ clinician: 'Stacy Gardea', cpt: '90837', type: 'Reassessment' })), null);
  const overlap = appointment({ clinician: 'Stacy Gardea', service: 'Assessment' });
  assert.equal(matchRule(overlap), intake);
  assert.equal(matchRule(overlap, [sud, intake]), sud);
  // The selected rule alone supplies the stage and key, even when both match.
  assert.equal(rules.filter(rule => matchRule(overlap, [rule])).length, 2);
  assert.equal([matchRule(overlap)].map(rule => reminderKey(ledger, 'Synthetic', '2099-01-01', 'nag', rule)).length, 1);
});

test('required document sets follow the matched rule', () => {
  assert.deepEqual(missingDocuments({ hasSOD: true, hasGAINSS: false }, intake), ['GAINSS']);
  assert.deepEqual(missingDocuments({ hasSOD: true, hasGAINSS: false }, psych), []);
  assert.deepEqual(missingDocuments({ hasSOD: false, hasGAINSS: true }, psych), ['SOD']);
  assert.deepEqual(missingDocuments({}, sud), ['SOD', 'GAINSS']);
});

test('Laura own-SOD requirement reaches the actual classifier request without network', async () => {
  const calls = [];
  const client = { chat: { completions: { create: async request => {
    calls.push(request);
    return { choices: [{ message: { content: JSON.stringify({ hasSOD: false, hasGAINSS: true }) } }] };
  } } } };
  const result = await classifyDocs(['Synthetic other clinician SOD'], psych, { client });
  const prompt = calls[0].messages[0].content;
  assert.match(prompt, /Required documents: \["SOD"\]/);
  assert.match(prompt, /title clearly identifies Laura Cain's own Statement of Disclosure/);
  assert.match(prompt, /Another clinician's SOD/);
  assert.match(prompt, /author alone is Laura Cain/);
  assert.deepEqual(missingDocuments(result, psych), ['SOD']);
});

test('a later consent requires only rule configuration changes', async () => {
  const rule = { ...psych, requiredDocs: ['SOD', 'Consent'], documentDefinitions: { Consent: 'Signed medication consent' } };
  let prompt;
  const client = { chat: { completions: { create: async request => {
    prompt = request.messages[0].content;
    return { choices: [{ message: { content: '{"hasSOD":true,"hasConsent":true}' } }] };
  } } } };
  const result = await classifyDocs(['Synthetic consent'], rule, { client });
  assert.match(prompt, /Signed medication consent/);
  assert.deepEqual(missingDocuments(result, rule), []);
  assert.deepEqual(missingDocuments(await classifyDocs([], rule), rule), ['SOD', 'Consent']);
});

test('each kind keeps stage timing and sends to its configured staff recipients', async () => {
  for (const rule of rules) {
    const clinician = rule.clinicians?.[0] || 'Beth Wareing';
    for (const stage of ['nag', 'escalation', 'confirm']) {
      let message;
      const start = new Date('2099-01-01T18:00:00Z');
      const it = { client: 'Synthetic Client', clinician, start, rule, missing: ['SOD'] };
      const sent = new Set();
      await dispatch(stage, it, new Date('2099-01-01T16:00:00Z'), sent, {}, {
        sendEmail: async msg => { message = msg; }, recordDirectorEvent: () => {},
        ledger: { key: ledger.key, save: () => {} },
      });
      assert.deepEqual(message.to, stage === 'confirm' ? CLINICIAN_EMAILS[clinician]
        : stage === 'escalation' && rule.id !== 'intake' ? [FRONTDESK, CLINICIAN_EMAILS[clinician]] : FRONTDESK);
      assert.deepEqual(message.cc, stage === 'confirm' ? [FRONTDESK] : stage === 'escalation' ? [SENDER] : []);
      assert.ok(sent.has(reminderKey(ledger, it.client, start.toISOString(), stage, rule)));
      assert.equal(appointmentDecision(it, ['SOD'], {}, new Date(), () => new Date('2099-01-01T15:00:00Z')).stage, 'escalation');
      assert.equal(appointmentDecision(it, ['SOD'], {}, new Date(), () => new Date('2099-01-01T14:59:00Z')).stage, 'nag');
      assert.equal(appointmentDecision(it, [], {}, new Date()).stage, 'confirm');
    }
  }
});

test('90791 ledger keys are unchanged and an existing key prevents sending', async () => {
  const iso = '2099-01-01T18:00:00.000Z';
  for (const stage of ['nag', 'escalation', 'confirm']) {
    const oldKey = ledger.key('Synthetic Client', iso, stage);
    assert.equal(reminderKey(ledger, 'Synthetic Client', iso, stage, intake), oldKey);
    const keys = rules.map(rule => reminderKey(ledger, 'Synthetic Client', iso, stage, rule));
    assert.equal(new Set(keys).size, 3);
    const outcome = await dispatch(stage, { client: 'Synthetic Client', clinician: 'Beth Wareing', start: new Date(iso), rule: intake }, new Date(), new Set([oldKey]), {}, {
      sendEmail: async () => { throw new Error('must not resend'); }, ledger: { key: ledger.key },
    });
    assert.equal(outcome, 'already-sent');
  }
});

test('templates name only the required forms and correct appointment kind', () => {
  for (const rule of rules) {
    const args = { rule, client: 'Synthetic Client', clinicianName: rule.clinicians?.[0] || 'Beth Wareing', apptHuman: 'tomorrow at 1 PM', missing: rule.requiredDocs, hoursLeft: 2 };
    for (const stage of ['nag', 'escalation', 'confirm']) {
      const msg = templates[stage](args);
      const text = msg.subject + msg.html;
      assert.match(text, new RegExp(rule.label));
      assert.doesNotMatch(text, /—|the practice/);
      if (rule === psych) {
        assert.match(text, /SOD for Laura Cain/);
        assert.doesNotMatch(text, /GAINSS|virtual intake|Since it's telehealth/);
      }
    }
  }
  const report = templates.digestReport({ ranAt: 'now', dateLabel: 'today', intakes: [{ rule: psych, hasSOD: true, hasGAINSS: false }] });
  assert.doesNotMatch(report, /GAINSS/);
});

for (const code of ['90792', 'h0001', 'H0001']) test('popup classification retains the service label and never calls 90792 a generic intake', async () => {
  const { classifyAppointment } = require('../lib/tn');
  const bubble = { scrollIntoViewIfNeeded: async () => {}, click: async () => {} };
  const page = {
    $: async () => bubble, waitForTimeout: async () => {}, waitForSelector: async () => {},
    evaluate: async fn => {
      const select = text => ({ selectedIndex: 0, options: [{ textContent: text }] });
      global.document = {
        getElementById: id => id.endsWith('ServiceCodeSelect') ? select(code + ' Psychiatry Evaluation')
          : id.endsWith('TypeSelect') ? select('Psychiatry Intake') : { checked: false },
        querySelector: () => ({ getAttribute: () => '/app/patients/edit/syntheticId/' }),
      };
      try { return fn(); } finally { delete global.document; }
    },
  };
  const result = await classifyAppointment(page, 'synthetic');
  assert.equal(result.isIntake, false);
  assert.equal(result.cpt, code.toUpperCase());
  assert.equal(result.service, code + ' Psychiatry Evaluation');
  assert.equal(result.type, 'Psychiatry Intake');
});

test('a classification cached before letter codes were read still matches by its service text', () => {
  assert.equal(codeFromService('H0001 SUD screen'), 'H0001');
  assert.equal(codeFromService('h0001'), 'H0001');
  assert.equal(codeFromService('90791 Psychiatric diagnostic evaluation'), '90791');
  assert.equal(codeFromService(''), null);
  // Cached by the earlier five-digit reader: cpt null, service kept, no "assessment" word.
  const cached = { patientId: 'synthetic', cpt: null, service: 'H0001 SUD screen', type: 'Therapy Session', isIntake: false, isTelehealth: false, clinician: 'Stacy Gardea' };
  assert.equal(matchRule(cached), sud);
  assert.equal(matchRule({ ...cached, clinician: 'Laura Cain' }), null);
  // A code already on the entry wins over the service text, and old intake entries behave as before.
  assert.equal(matchRule(appointment({ cpt: '90791', service: 'H0001', isTelehealth: true, clinician: 'Stacy Gardea' })), intake);
  assert.equal(matchRule({ patientId: 'synthetic', cpt: null, service: '', type: 'Therapy Intake', isIntake: true, isTelehealth: true, clinician: 'Stacy Gardea' }), intake);
});

for (const cpt of ['99204', '99205']) {
  test(`${cpt} matches only Laura in either modality, with her existing SOD policy`, async () => {
    for (const isTelehealth of [true, false]) {
      const rule = matchRule(appointment({ cpt, isTelehealth }));
      assert.ok(rule);
      assert.equal(rule.label, 'new patient visit');
      assert.equal(rule.id, psych.id);
      assert.deepEqual(rule.requiredDocs, psych.requiredDocs);
      assert.equal(rule.sodClinician, psych.sodClinician);
      assert.deepEqual(missingDocuments({ hasSOD: true, hasGAINSS: false }, rule), []);
      assert.equal(rules.filter(candidate => matchRule(appointment({ cpt, isTelehealth }), [candidate])).length, 1);
      assert.equal(matchRule(appointment({ cpt: null, service: `${cpt} Office Visit`, isTelehealth })), rule);
      for (const clinician of Object.keys(CLINICIAN_EMAILS).filter(name => name !== 'Laura Cain')) {
        assert.equal(matchRule(appointment({ cpt, clinician, isTelehealth })), null);
      }
      for (const stage of ['nag', 'escalation', 'confirm']) {
        const iso = '2099-01-01T18:00:00.000Z';
        const priorKey = reminderKey(ledger, 'Synthetic Client', iso, stage, psych);
        assert.equal(reminderKey(ledger, 'Synthetic Client', iso, stage, rule), priorKey);
        assert.equal(await dispatch(stage, {
          client: 'Synthetic Client', clinician: 'Laura Cain', start: new Date(iso), rule,
        }, new Date(), new Set([priorKey]), {}, {
          sendEmail: async () => { throw new Error('must not resend after code correction'); },
          ledger: { key: ledger.key },
        }), 'already-sent');
        const msg = templates[stage]({ rule, client: 'Synthetic Client', clinicianName: 'Laura Cain',
          apptHuman: 'tomorrow at 1 PM', missing: ['SOD'], hoursLeft: 2 });
        assert.match(msg.subject + msg.html, /new patient visit/);
        assert.match(msg.html, /SOD for Laura Cain/);
        assert.doesNotMatch(msg.subject + msg.html, /GAINSS|psychiatric evaluation/);
      }
    }
    assert.equal(matchRule(appointment({ cpt: '99203' })), null);
  });
}
