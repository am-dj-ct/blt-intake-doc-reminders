#!/usr/bin/env node
// index.js — hourly TherapyNotes intake-doc reminder.
//
// Each run:
//   1. Scrape today + tomorrow's schedule (all clinicians).
//   2. Keep every scheduled appointment in the next WINDOW_HOURS, whatever
//      the grid bubble says about its format. The bubble's "Virtual"/"Video"
//      wording is not reliable: on 2026-11-10 a telehealth intake carried no
//      such word, was never opened, and no reminder went out.
//   3. Match configured rules (popup CPT + clinician + Telehealth + patient id),
//      cached so repeat runs don't re-open popups. The popup's Telehealth
//      checkbox is the only modality signal that decides anything.
//   4. Read matched charts and ask Azure OpenAI about each rule's required forms.
//   5. State machine, one email max per (patient+appt+stage) via the ledger:
//        - nag        : docs missing, > ESCALATION_HOURS before start  -> frontdesk@
//        - escalation : docs missing, within ESCALATION_HOURS of start -> frontdesk@, cc jesse@
//        - confirm    : both docs present                              -> therapist, cc frontdesk@
//
// CLI:
//   doppler run -p agent-secrets -c dev -- node index.js [--dry-run] [--test]
//                                                        [--date YYYY-MM-DD] [--time HH:MM]
//                                                        [--force] [--headful]
//   --dry-run  scrape + classify + decide, print actions, send nothing, don't touch ledger
//   --test     route every email to jesse@ only (subject prefixed [TEST])
//   --date/--time  override "now" for testing
//   --force    ignore the ledger (re-send)

const fs = require('fs');
const path = require('path');
const tn = require('./lib/tn');
const { classifyDocs } = require('./lib/classify');
const { sendEmail } = require('./lib/send');
const templates = require('./lib/templates');
const ledger = require('./lib/ledger');
const { matchRule, missingDocuments, reminderKey } = require('./lib/appointment-rules');
const { loadBroker } = require('./lib/account-broker');
const tnAccountSession = require('./lib/tn-account-session');
const {
  SENDER, FRONTDESK, ALWAYS_CC, CLINICIAN_EMAILS, APPOINTMENT_RULES,
  WINDOW_HOURS, ESCALATION_HOURS, ZERO_INTAKE_ALERT_DAYS, DIGEST_HOUR,
} = require('./config');

const CACHE_PATH = path.join(__dirname, 'data', 'appts.json');
const HOUR = 3600 * 1000;

function parseArgs() {
  const a = process.argv.slice(2);
  const o = { dryRun: false, test: false, force: false, headful: false, date: null, time: null };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--dry-run') o.dryRun = true;
    else if (a[i] === '--test') o.test = true;
    else if (a[i] === '--force') o.force = true;
    else if (a[i] === '--headful') o.headful = true;
    else if (a[i] === '--date') o.date = a[++i];
    else if (a[i] === '--time') o.time = a[++i];
    else { console.error(`unknown arg: ${a[i]}`); process.exit(2); }
  }
  return o;
}

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
function saveCache(obj, now) {
  const cutoff = now.getTime() - 2 * 24 * HOUR;
  const kept = {};
  for (const [k, v] of Object.entries(obj)) {
    const m = /\|([^|]+)$/.exec(k);
    const t = m ? Date.parse(m[1]) : NaN;
    if (Number.isNaN(t) || t >= cutoff) kept[k] = v;
  }
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(kept, null, 2));
}

// Open a TN session through the exact reviewed broker. A confirmed rejection
// from a fresh password submission may select the other standard account one
// time, but only after this exact browser is dead and this exact lock release
// is confirmed. Cleanup, identity, and all post-open work never retry. A busy
// account is the one thing that waits (bounded, see LOCK_WAIT_MAX_MS) before
// the clean skip, and only for a live holder, never a reservation or cooldown.
//
// A transient pre-work timeout (TherapyNotes login stage timeout, or a bare
// page.goto navigation timeout inside ensureLogin) is a host-contention
// symptom, not an account or credential problem — diagnosed 2026-09-27 after
// two hourly runs failed loudly on 9/26 while other Chrome jobs were busy
// around the same :35 tick. Both observed failures had already confirmed the
// browser dead and the account lock released (cleanup's `safeToClose`); only
// the cosmetic graceful-close ever timed out. isTransientPreWorkTimeout names
// exactly the error shapes worth one same-account retry.
function isTransientPreWorkTimeout(error) {
  if (error?.code === "tn_session_stage_timeout" && error?.stage === "login") return true;
  if (error?.code === "tn_identity_transient_read_error") return true;
  if (/^page\.goto: Timeout \d+ms exceeded\.$/.test(String(error?.message || ""))) return true;
  return false;
}

// Accounts whose TherapyNotes view is narrowed: bltj lists 16 of the practice's
// 20 clinicians, and a chart it cannot fully open shows no documents. On such a
// login "no SOD/GAINSS rows" is not evidence of anything. (2026-12-09: the 09:35
// run failed over from blta to bltj while the near-term refresh held blta,
// read an intake whose documents had been in the chart since the day before as
// empty, and sent the front desk a "STILL MISSING" escalation. 11/30 and 12/2
// had the same read, without a send.) A document found is still proof; only a
// "missing" answer is withheld, and the next hourly run on a full-view account
// decides it.
const NARROWED_VIEW_ACCOUNTS = new Set(['bltj']);

// null = this run may act on the read; otherwise the reason it may not claim
// documents are missing. `rows` is getDocumentTitles()'s answer (null = the list
// was never shown), `missing` the classifier's verdict.
function unverifiedMissingReason({ rows, missing, account }) {
  if (missing.length === 0) return null;
  if (rows === null || rows === undefined) return 'doc_list_unreadable';
  if (NARROWED_VIEW_ACCOUNTS.has(String(account || '').toLowerCase())) return 'narrowed_view_account';
  return null;
}

// A live holder of the account lock gets a bounded wait instead of costing
// this whole hour (2026-12-08: from 2026-12-07 the near-term schedule refresh
// started on every :35 of its weekday 08:00-17:55 five-minute cadence, the same
// minute as this job, and took blta for 51-66 s (88 s at most); the job
// skipped 10 hourly runs a day, each while an intake was waiting for
// documents). 4 minutes is about three times the longest observed hold and
// ends before the next :40 slot of that job. Each poll is the broker's own
// skip-if-busy admission, so a held lock is never broken, shared or taken
// over (only a dead owner's lock is reclaimed, exactly as before). Only a
// live-holder reason waits: a reservation or cooldown never does.
const LOCK_WAIT_MAX_MS = 4 * 60 * 1000;
const LOCK_WAIT_POLL_MS = 15 * 1000;
const WAITABLE_BUSY_REASONS = new Set(['lock_busy', 'lock_busy_pending_owner', 'takeover_mutex_busy', 'lock_busy_after_takeover']);

// The one log line for a run that never got the account. The watcher
// (scripts/watch-intake-doc.sh) keys on the "[skip] TN account busy" prefix;
// the holder (a job label, never client data) and the wait are for people.
function busySkipLine(session) {
  const detail = [
    `reason=${session.reason || 'busy'}`,
    session.holder ? `holder=${session.holder}` : null,
    session.waitedMs ? `waited=${Math.round(session.waitedMs / 1000)}s` : null,
  ].filter(Boolean).join(', ');
  return `[skip] TN account busy (skip-if-busy lock, ${detail}) — skipping this run cleanly; will retry next hourly pass.`;
}

async function openTnSession(opts = {}, deps = {}) {
  const env = deps.env || process.env;
  const tnLib = deps.tn || tn;
  const session = deps.tnAccountSession || tnAccountSession;
  session.isEnabled(env);
  const broker = deps.broker || loadBroker(env);
  const openOnce = ({ recoverStaleEnvelope = false } = {}) => broker.withPreWorkAccountFailover(async () => {
    const { decision, dopplerReader } = await session.resolveAccount({ env, broker });
    const resolved = decision.resolved;
    const profileDir = session.profileDirFor(resolved.account);
    const lockSession = await session.acquireSession({
      account: resolved.account,
      broker,
      env,
      browserProfileDir: profileDir,
      recoverStaleEnvelope,
    });
    if (!lockSession.ok) {
      const holder = lockSession.holder?.jobName;
      return { skip: true, reason: lockSession.reason, ...(holder ? { holder: String(holder) } : {}) };
    }

    let launched;
    try {
      const ownerCheck = lockSession.verifyStillOwner();
      if (!ownerCheck.ok) {
        throw new Error(`TN account lock ownership lost before browser launch (${ownerCheck.reason}).`);
      }
      launched = await tnLib.launch({ headless: !opts.headful, profileDir });
      // One call, deliberately: login, identity, and releasing the intent
      // marker the login wrote. Running the first two and forgetting the
      // third is the defect this replaced -- it leaked a marker on every run
      // that performed a fresh password login, for nine days.
      await session.ensureLoginAndIdentity({ page: launched.page, broker, resolved, env, dopplerReader });

      let released = false;
      return {
        skip: false,
        page: launched.page,
        account: resolved.account,
        release: async () => {
          if (released) return;
          released = true;
          const cleanup = await session.cleanupAndRelease({ launched, profileDir, lockSession, broker });
          if (!cleanup.confirmed) {
            // Browser death and lock release are both confirmed — a graceful
            // context/browser close that timed out is cosmetic, so warn and let
            // the run finish cleanly instead of exiting non-zero over teardown
            // that actually succeeded.
            if (cleanup.safeToClose) { console.warn("[cleanup] reason=tn_teardown_recovered graceful close was slow; browser death and lock release confirmed"); return { cleanupWarning: true }; }
            throw cleanup.error;
          }
          return { cleanupWarning: false };
        },
      };
    } catch (error) {
      const cleanup = await session.cleanupAndRelease({ launched, profileDir, lockSession, broker });
      if (cleanup.confirmed && session.retryableFreshLoginRejection(error)) {
        broker.confirmPreWorkFailoverCleanup(error, resolved.account);
      }
      if (!cleanup.confirmed) {
        // Same distinction the release() path above already draws: `confirmed`
        // is strict (any soft OR hard cleanup error fails it), but a graceful
        // context/browser close timing out is cosmetic once cleanup's harder
        // checks (browser death, lock release) are themselves confirmed. Treat
        // that case as closed — warn and surface the ORIGINAL pre-work error —
        // so a transient-timeout retry above can recognize it instead of
        // seeing only this catch-all AggregateError. A teardown that is not
        // safe (death unconfirmed or lock not released) still fails loudly and
        // is never retried.
        if (cleanup.safeToClose) {
          console.warn(`[cleanup] graceful browser close was imperfect but teardown is confirmed: ${cleanup.error?.message}`);
        } else {
          throw new AggregateError([error, cleanup.error], "TherapyNotes pre-work failure and cleanup both failed.", { cause: error });
        }
      }
      throw error;
    }
  });
  const openWithEnvelopeRecovery = async ({ recoverStaleEnvelope = false } = {}) => {
    try {
      return await openOnce({ recoverStaleEnvelope });
    } catch (error) {
      // An interrupted Chrome run can leave ordinary profile files changed
      // after the broker's last sealed fingerprint, even when no singleton
      // symlink survives. The broker has already released the account lock
      // when this error reaches us. Re-acquire the SAME account once and
      // preserve the stale profile inside the ownership-proven prelaunch hook.
      if (error?.code !== "session_envelope_mismatch") throw error;
      return openOnce({ recoverStaleEnvelope: true });
    }
  };
  // The two retries below are the run's, spent at most once each however many
  // times a busy account is polled: waiting must not replenish them.
  const retried = { launchTimeout: false, transient: false };
  const openWithRetries = async () => {
    try {
      return await openWithEnvelopeRecovery();
    } catch (error) {
      // A current system-Chrome startup can occasionally reach Playwright's
      // bounded launch timeout before its control pipe is ready. openOnce only
      // returns this original error after cleanup was confirmed; cleanup
      // uncertainty is wrapped in an AggregateError and never reaches here.
      // Re-resolve and re-acquire the same account once. A launch timeout is a
      // known stale-persistent-profile signature in this fleet, so preserve the
      // failed profile and retry from a fresh one inside the broker-owned
      // prelaunch window instead of opening the same broken bytes twice.
      if (!retried.launchTimeout && /^browserType\.launchPersistentContext: Timeout \d+ms exceeded\./.test(String(error?.message || ""))) {
        retried.launchTimeout = true;
        return openWithEnvelopeRecovery({ recoverStaleEnvelope: true });
      }
      // A transient login/page-contention timeout only reaches this bare form
      // when cleanup already confirmed the browser dead and the account lock
      // released (see the safeToClose handling above) — so it is safe to
      // re-resolve and re-acquire the same pool once, exactly like the two
      // retries above. This is a single, un-looped retry: if the retry itself
      // throws (transient again, or anything else), it propagates straight out
      // and this run fails loudly with no third attempt. Nothing before this
      // point in main() sends a reminder, so a retry here can never double-send.
      if (!retried.transient && isTransientPreWorkTimeout(error)) {
        retried.transient = true;
        return openWithEnvelopeRecovery();
      }
      throw error;
    }
  };

  // A live holder gets a bounded wait (see LOCK_WAIT_MAX_MS). The broker is
  // loaded once above; each pass re-resolves and re-acquires through the same
  // pre-work path, so the cooldown and intent-marker checks run immediately
  // before every acquisition, never against a decision made minutes earlier.
  // A busy answer returns before any browser is launched, so while the holder
  // has the account this loop touches nothing at TherapyNotes. The pass that
  // does win the lock goes on to launch and log in exactly as before, and the
  // ledger and every email still start only after openTnSession returns.
  // The bound is measured on a monotonic clock: a wall-clock step (NTP, sleep
  // and wake) must neither stretch nor cut the wait. It limits the polling for a
  // busy holder only; the whole run stays under the wrapper's 30-minute cap.
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const clock = deps.now || (() => performance.now());
  const maxWaitMs = deps.lockWaitMaxMs ?? LOCK_WAIT_MAX_MS;
  const pollMs = deps.lockWaitPollMs ?? LOCK_WAIT_POLL_MS;
  const waitStartedAt = clock();
  let result = await openWithRetries();
  let announced = false;
  while (result.skip && WAITABLE_BUSY_REASONS.has(result.reason) &&
         (clock() - waitStartedAt) + pollMs <= maxWaitMs) {
    if (!announced) {
      announced = true;
      console.log(`[wait] TN account busy (reason=${result.reason}${result.holder ? `, holder=${result.holder}` : ''}) — waiting up to ${Math.round(maxWaitMs / 1000)}s for it to free.`);
    }
    await sleep(pollMs);
    // A starved host can resume a timer long after it was due. Past the bound,
    // poll no more: keep the last busy answer.
    if (clock() - waitStartedAt > maxWaitMs) break;
    result = await openWithRetries();
  }
  if (!announced) return result;
  const waitedMs = clock() - waitStartedAt;
  if (result.skip) return { ...result, waitedMs };
  console.log(`[wait] got the TN account after ${Math.round(waitedMs / 1000)}s.`);
  return result;
}

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
// Calendar-day arithmetic, not fixed-ms — safe across DST transitions.
function addLocalDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 0, 0, 0, 0); }
function sameYmd(a, b) { return tn.ymd(a) === tn.ymd(b); }

function humanAppt(start, now) {
  const time = start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (sameYmd(start, now)) return `today at ${time}`;
  const tomorrow = new Date(now.getTime() + 24 * HOUR);
  if (sameYmd(start, tomorrow)) return `tomorrow at ${time}`;
  return `${start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })} at ${time}`;
}

function appointmentDecision(it, missing, opts, fixedNow, clock = () => new Date()) {
  const now = opts.date ? fixedNow : clock();
  const hoursToStart = (it.start - now) / HOUR;
  const stage = missing.length === 0 ? 'confirm' : hoursToStart <= ESCALATION_HOURS ? 'escalation' : 'nag';
  return { now, hoursToStart, stage };
}

// Returns an outcome string describing what this call did, so callers can
// tell "correctly skipped, already handled" apart from "this intake still
// needed something this run" — see runStatus's pendingCount below, which
// depends on this distinction to avoid comparing sentCount against the
// wrong denominator (every candidate ever seen, most of them already
// handled on an earlier pass).
function saveSentKey(sent, key, opts, ledgerLib = ledger) {
  if (opts.test) return;
  sent.add(key);
  ledgerLib.save(sent);
}

// One-time forward migration for ledger entries written before the dedupe
// key moved from the TN patient id to the client's own identity (see
// lib/ledger.js's header for why). A new-format key's identity segment is a
// 16-hex-char hash; anything else in `sent` is a legacy patient-id key. The
// classify cache still maps that legacy patient id back to a client (it's
// the same value classifyAppointment() read when the entry was written), so
// resolve it and add the equivalent new-format key -- otherwise an
// appointment already nagged under the old scheme would look unsent the
// first time this code runs and would send again. A legacy key that can't
// be resolved (its cache entry aged out) is left alone; PRUNE_DAYS will drop
// it once its appointment is old enough.
const NEW_FORMAT_KEY_PATTERN = /^[0-9a-f]{16}@/;
function migrateLegacyLedgerKeys(sent, cache, ledgerLib = ledger) {
  const patientIdToClient = new Map();
  for (const cacheKey of Object.keys(cache)) {
    const parts = cacheKey.split('|');
    if (parts.length < 2) continue;
    const client = parts[parts.length - 2];
    const cls = cache[cacheKey];
    if (cls && cls.patientId) patientIdToClient.set(cls.patientId, client);
  }
  let migrated = false;
  for (const legacyKey of [...sent]) {
    if (NEW_FORMAT_KEY_PATTERN.test(legacyKey)) continue;
    const m = /^([^@]+)@([^#]+)#(.+)$/.exec(legacyKey);
    if (!m) continue;
    const [, legacyPatientId, apptISO, stage] = m;
    const client = patientIdToClient.get(legacyPatientId);
    if (!client) continue;
    const newKey = ledgerLib.key(client, apptISO, stage);
    if (!sent.has(newKey)) { sent.add(newKey); migrated = true; }
  }
  return migrated;
}

const { recordDirectorEvent } = require('./lib/director-rollup');

async function dispatch(stage, it, now, sent, opts, deps = {}) {
  const send = deps.sendEmail || sendEmail;
  const ledgerLib = deps.ledger || ledger;
  const apptISO = it.start.toISOString();
  // Identity is the client, not it.patientId: see lib/ledger.js's header for
  // why keying on the TN patient id let the same intake occasion double-send
  // on 2026-09-28.
  const rule = it.rule || APPOINTMENT_RULES[0];
  const k = reminderKey(ledgerLib, it.client, apptISO, stage, rule);
  if (sent.has(k) && !opts.force) { console.log(`  [skip] ${stage} — already sent for ${it.client}`); return 'already-sent'; }

  const apptHuman = humanAppt(it.start, now);
  const hoursLeft = Math.max(1, Math.round((it.start - now) / HOUR));
  let to, cc = [], msg;
  if (stage === 'nag') {
    to = FRONTDESK;
    msg = templates.nag({ client: it.client, clinicianName: it.clinician, apptHuman, rule, missing: it.missing });
  } else if (stage === 'escalation') {
    to = FRONTDESK;
    if (rule.id !== 'intake') {
      const clinicianEmail = CLINICIAN_EMAILS[it.clinician];
      if (!clinicianEmail) throw new Error('No mapped clinician email for appointment escalation');
      to = [FRONTDESK, clinicianEmail];
    }
    msg = templates.escalation({ client: it.client, clinicianName: it.clinician, apptHuman, rule, missing: it.missing, hoursLeft });
  } else { // confirm
    const tEmail = CLINICIAN_EMAILS[it.clinician];
    if (!tEmail) {
      console.log(`  [warn] no email mapped for clinician "${it.clinician}" — sending confirm to front desk for forwarding`);
      to = FRONTDESK;
      msg = templates.confirm({ client: it.client, clinicianName: it.clinician, apptHuman, rule, needsForwarding: true });
    } else {
      to = tEmail; cc = [FRONTDESK];
      msg = templates.confirm({ client: it.client, clinicianName: it.clinician, apptHuman, rule });
    }
  }

  // Actual escalations remain immediate; routine director oversight joins the
  // existing weekly digest only after a durable count-only local handoff.
  let rollupError;
  const routineOversight = stage !== 'escalation' && to !== SENDER;
  if (routineOversight && !opts.dryRun && !opts.test) {
    try { (deps.recordDirectorEvent || recordDirectorEvent)({ key: k, stage, now }); }
    catch (e) { rollupError = e; }
  }
  const directorCc = stage === 'escalation' || rollupError ? [SENDER] : [];
  cc = [...new Set([...cc, ...ALWAYS_CC, ...directorCc])].filter(a => !(Array.isArray(to) ? to : [to]).includes(a));

  let { subject } = msg;
  if (opts.test) { to = SENDER; cc = []; subject = `[TEST] ${subject}`; }

  console.log(`  [${opts.dryRun ? 'DRY' : 'SEND'}] ${stage}: ${it.client} (${apptHuman}) -> ${to}${cc.length ? ` cc ${cc.join(',')}` : ''}`);
  console.log(`          subject: ${subject}`);
  if (opts.dryRun) return 'dry-run';

  await send({ to, cc, subject, html: msg.html });
  saveSentKey(sent, k, opts, ledgerLib);
  console.log(`          sent.`);
  if (rollupError) {
    const error = new Error('Intake weekly handoff failed; original director copy retained', { cause: rollupError });
    // The optional director handoff must not abort later staff notices.
    if (deps.onRollupFailure) deps.onRollupFailure(error);
    else throw error;
  }
  return 'sent';
}

// Write the local PHI digest report: temp file then rename, so a reader
// mid-refresh sees the last-good file rather than a half-written one.
function writeReportAtomically(reportPath, html) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const tmp = `${reportPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, html);
  fs.renameSync(tmp, reportPath);
}

// Decide whether the daily local digest report can be skipped this run.
//
// Skipping is allowed ONLY when the run can be trusted to have seen the whole
// picture — today and tomorrow were both scraped and every scraped day loaded
// cleanly (no failed load, no still-filtered clinician roster; both folded into
// `entry.ok`) — AND there is genuinely nothing to report: zero intakes TODAY.
//
// Keyed on TODAY's intakes only. The digest body only ever describes today, so
// an intake sitting tomorrow (even one with missing docs — that already fires
// its own nag/escalation email, cc'd to Jesse) must not force a report: doing
// so wrote a "no virtual intakes today" report on every quiet day that
// happened to precede a busy one. A broken or filtered scrape still always
// writes the report.
function digestSuppressible({ todayIntakeCount, gridByDay, todayYmd, tomorrowYmd }) {
  const requiredDaysScraped = Boolean(gridByDay[todayYmd]) && Boolean(gridByDay[tomorrowYmd]);
  const everyScrapedDayClean = Object.keys(gridByDay)
    .every(ymd => Boolean(gridByDay[ymd] && gridByDay[ymd].ok));
  const scrapeTrustworthy = requiredDaysScraped && everyScrapedDayClean;
  return scrapeTrustworthy && todayIntakeCount === 0;
}

// A day that failed to load, or a clinician view that was still filtered, makes
// the run "degraded": it finished but could not fully trust its own scrape.
// Zero intakes on a quiet day is NOT degraded. Recorded in the status artifact
// (scrapeHealth) below.
function runHealthVerdict(gridByDay) {
  const unprovable = Object.values(gridByDay).some(day => !(day && day.ok));
  return unprovable ? 'degraded' : 'ok';
}

// Outcome artifact, not just an exit code. A probe reading only launchd's
// exit status cannot tell a quiet zero-intake hour from an hour that sent
// nothing because sending itself broke — both are exit 0. This file is the
// count a probe can compare against expectation: appts scraped, candidates
// found, and how many reminder/digest sends actually happened this run.
// Counts only — no client names, dates only as YMD, no PHI.
const { readClassificationState } = require('./lib/classification-state');
const STATUS_PATH = path.join(__dirname, 'data', 'status', process.argv.includes('--dry-run') ? 'dry-run.json' : 'latest.json');
function readRunStatus(statusPath = STATUS_PATH) {
  try { return JSON.parse(fs.readFileSync(statusPath, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return null; throw e; }
}

// Which scheduled appointments get their popup opened this run: every
// not-cancelled appointment that starts inside the window. Deliberately NOT
// filtered on the grid bubble's modality: that label comes from whatever words
// TN happens to render on the bubble ("Virtual", "Video", "Teams"), and a
// telehealth intake whose bubble carried none of them (a 2026-11-10 4 PM
// intake) was skipped before its popup was ever read. The popup's
// Telehealth checkbox is the real signal; see intakeVerdict().
function selectCandidates(grid, ymd, now, windowEnd) {
  return grid
    .map(a => ({ ...a, date: ymd, start: tn.parseApptStart(ymd, a.time) }))
    .filter(a => a.start && a.status === 'scheduled' && a.start > now && a.start <= windowEnd);
}

// 'virtual'   -> eligible for reminders (legacy status label; includes psych in person).
// 'in_person' -> intake without it: skipped by design (forms are collected at
//                the visit), but counted so a quiet streak can tell "no intakes
//                at all" from "intakes exist, none telehealth".
// null        -> not an intake, or the popup could not be read.
function intakeVerdict(cls) {
  if (matchRule(cls)) return 'virtual';
  return matchRule(cls, APPOINTMENT_RULES, { ignoreModality: true }) ? 'in_person' : null;
}

// Count distinct candidate-bearing service dates since the last detected intake
// of ANY format. The rolling 30h window revisits dates hourly; empty hours and
// nonworking days preserve evidence rather than hiding a broken classifier.
// Legacy hourly counts are deliberately not carried into the new day unit.
function classificationSignal({ candidateServiceDays, intakeCount }, previousStatus = null, threshold = ZERO_INTAKE_ALERT_DAYS) {
  const previousDays = previousStatus?.zeroIntakeStreakUnit === 'service_days'
    && Array.isArray(previousStatus.zeroIntakeCandidateDays)
    ? previousStatus.zeroIntakeCandidateDays : [];
  const zeroIntakeCandidateDays = intakeCount > 0 ? []
    : [...new Set([...previousDays, ...candidateServiceDays])].sort();
  const zeroIntakeCandidateStreak = zeroIntakeCandidateDays.length;
  const red = zeroIntakeCandidateStreak >= threshold;
  return {
    zeroIntakeCandidateDays,
    zeroIntakeCandidateStreak,
    zeroIntakeStreakUnit: 'service_days',
    zeroIntakeAlertDays: threshold,
    health: red ? 'red' : 'ok',
    alertCode: red ? 'candidates_zero_intakes_streak' : null,
  };
}

// Use the wrapper's existing red-checkin channel after work and cleanup.
// Keep Done intact: the daily watcher uses it to confirm teardown finished.
function reportClassificationHealth(status, env = process.env) {
  if (status?.alertCode === 'candidates_zero_intakes_streak' && env.BLT_INTAKE_DOC_REMINDERS_HEALTH_FILE) {
    fs.writeFileSync(env.BLT_INTAKE_DOC_REMINDERS_HEALTH_FILE, 'red\n');
  }
}

function writeRunStatus(status, statusPath = STATUS_PATH) {
  try {
    writeReportAtomically(statusPath, JSON.stringify({ ranAt: new Date().toISOString(), ...readClassificationState(statusPath), ...status }, null, 2));
  } catch (e) {
    console.warn(`[status] could not write run status (${e.message}) — non-fatal`);
  }
}

function findSessionAlert(error, seen = new Set()) {
  if (!error || seen.has(error)) return null;
  seen.add(error);
  if (error.alertCode) return error;
  if (Array.isArray(error.errors)) {
    for (const child of error.errors) {
      const found = findSessionAlert(child, seen);
      if (found) return found;
    }
  }
  return findSessionAlert(error.cause, seen);
}

function reportTnSessionFailure(error, statusPath = STATUS_PATH) {
  const alert = findSessionAlert(error);
  if (!alert) return false;
  writeRunStatus({
    health: 'red',
    alertCode: alert.alertCode,
    stage: alert.stage,
    timeoutMs: alert.timeoutMs,
  }, statusPath);
  return true;
}

async function main() {
  const startedAt = Date.now();
  const opts = parseArgs();
  const now = opts.date ? new Date(`${opts.date}T${opts.time || '09:00'}:00`) : new Date();
  const windowEnd = new Date(now.getTime() + WINDOW_HOURS * HOUR);
  console.log(`=== BLT intake-doc reminder — now=${now.toISOString()} window=${WINDOW_HOURS}h ${opts.dryRun ? '[dry-run]' : ''}${opts.test ? '[test]' : ''} ===`);

  // Dates spanning the window. Stepped as calendar days (addLocalDays), not
  // fixed 24h of milliseconds — a fixed-ms step can land twice on the same
  // calendar date (or skip one) on a DST transition day, and the digest gate
  // now depends on `dates` covering both today and tomorrow.
  const dates = [];
  for (let i = 0; ; i++) {
    const day = addLocalDays(startOfDay(now), i);
    if (day.getTime() > windowEnd.getTime()) break;
    dates.push(tn.ymd(day));
  }

  let session;
  try {
    session = await openTnSession(opts);
  } catch (error) {
    reportTnSessionFailure(error);
    throw error;
  }
  if (session.skip) {
    console.log(`\n${busySkipLine(session)}`);
    console.log('\nDone.');
    return;
  }
  const page = session.page;
  const cache = loadCache();
  const previousStatus = readRunStatus();
  const intakes = [];
  // Full, unfiltered per-calendar-day scrape results (today + tomorrow), kept
  // alongside the in-window `intakes` used for dispatch. The digest gate needs
  // this because the 30h dispatch window can clip late-tomorrow or
  // already-started-today appointments out of `intakes` — those aren't proof
  // the day is empty, just proof they're outside the nag/escalation window.
  const gridByDay = {};
  let totalCandidateCount = 0;
  const candidateServiceDays = [];
  let inPersonIntakeCount = 0;
  let runStatus = null;
  const rollupErrors = [];
  const dispatchDeps = { onRollupFailure: error => rollupErrors.push(error) };
  try {
    // Phase A: per day, scrape grid, classify every in-window scheduled
    // appointment through its popup (cached).
    for (const d of dates) {
      const dayLoad = await tn.gotoDay(page, d);
      const grid = await tn.scrapeDayGrid(page);
      // A load failure (dayLoad.ok === false), a still-filtered clinician
      // view (dayLoad.coverageOk === false), and a genuinely empty day all
      // scrape to []. Record both signals per day so the digest gate can
      // tell a real empty day from one it just couldn't fully check.
      const dayOk = !(dayLoad && dayLoad.ok === false);
      const coverageOk = !(dayLoad && dayLoad.coverageOk === false);
      gridByDay[d] = { grid, ok: dayOk && coverageOk };
      if (!dayOk) console.log(`${d}: day load failed (${dayLoad.error && dayLoad.error.message || 'unknown error'}) — digest gate will treat this day as unprovable`);
      else if (!coverageOk) console.log(`${d}: clinician view may still be filtered (coverage check failed) — digest gate will treat this day as unprovable`);
      const candidates = selectCandidates(grid, d, now, windowEnd);
      console.log(`${d}: ${grid.length} appts, ${candidates.length} in-window scheduled candidate(s)`);
      totalCandidateCount += candidates.length;
      if (candidates.length) candidateServiceDays.push(d);

      for (const a of candidates) {
        // Keyed on client+time only, not clinician: TN can relabel which
        // clinician's column an appointment is filed under (a benign
        // schedule edit) without changing the client or the appointment
        // time. Including the clinician here forced a needless
        // re-classification on relabel, which on 2026-09-28 came back with a
        // different patient id for the same appointment and fed a
        // duplicate-send bug in the ledger key (see lib/ledger.js).
        const key = `${a.client}|${a.start.toISOString()}`;
        let cls = cache[key];
        if (!cls || cls.service === undefined) {
          cls = await tn.classifyAppointment(page, a.aria);
          if (cls) cache[key] = cls;
        }
        if (cls) {
          cls = { ...cls, clinician: a.clinician };
          cache[key] = cls;
        }
        const rule = matchRule(cls);
        const verdict = intakeVerdict(cls);
        if (verdict === 'virtual') {
          intakes.push({ clinician: a.clinician, client: a.client, start: a.start, patientId: cls.patientId, rule });
        } else if (verdict === 'in_person') {
          inPersonIntakeCount += 1;
        }
      }
    }
    saveCache(cache, now);
    console.log(`\nReminder appointments in window: ${intakes.length} (in-person intakes skipped: ${inPersonIntakeCount})`);
    const scrapeHealth = runHealthVerdict(gridByDay);
    const classification = classificationSignal({
      candidateServiceDays,
      intakeCount: intakes.length + inPersonIntakeCount,
    }, previousStatus);
    const health = classification.health === 'red' ? 'red' : scrapeHealth === 'degraded' ? 'yellow' : 'green';
    if (classification.health === 'red') {
      console.error(`[health] red: ${totalCandidateCount} scheduled candidate(s), zero intakes of any format, ${classification.zeroIntakeCandidateStreak} distinct service day(s)`);
    }

    // Phase B: per intake, read documents, classify, run the state machine.
    const sent = ledger.load();
    if (!opts.test && !opts.dryRun && migrateLegacyLedgerKeys(sent, cache)) ledger.save(sent);
    const sentAtPhaseBStart = sent.size;
    const results = [];
    // Every dispatch() outcome other than 'already-sent' represents an
    // intake this run genuinely needed to act on (a fresh send, or a real
    // gap like a missing clinician email mapping) — the correct denominator
    // for "did sending keep up with need", unlike candidateCount (every
    // appointment scraped, intake or not) or virtualIntakeCount (every
    // virtual intake still in the 3-day window, most already handled on an
    // earlier pass).
    let pendingCount = 0;
    let unverifiedCount = 0;
    for (const it of intakes) {
      const rows = await tn.getDocumentTitles(page, it.patientId);
      const docClassification = rows === null || rows === undefined
        ? { hasSOD: false, hasGAINSS: false }
        : await classifyDocs(rows, it.rule);
      const { hasSOD, hasGAINSS } = docClassification;
      const missing = missingDocuments(docClassification, it.rule);
      const decision = appointmentDecision(it, missing, opts, now);
      const unverifiedReason = unverifiedMissingReason({ rows, missing, account: session.account });
      results.push({ client: it.client, clinician: it.clinician, start: it.start, hasSOD, hasGAINSS, unverified: Boolean(unverifiedReason), rule: it.rule, docClassification });
      if (unverifiedReason) {
        // Loud, and never a "missing" claim: no nag, no escalation, nothing
        // written to the ledger, so the next run decides it. Nothing waits.
        unverifiedCount += 1;
        console.log(`\n${it.client} — ${it.clinician} — ${humanAppt(it.start, decision.now)} (${decision.hoursToStart.toFixed(1)}h) | docs: unverified (${unverifiedReason}) — no missing claim made`);
        console.error(`[unverified] ${unverifiedReason}: could not confirm documents missing (account=${session.account}); no reminder sent, next run decides`);
        continue;
      }
      console.log(`\n${it.client} — ${it.clinician} — ${humanAppt(it.start, decision.now)} (${decision.hoursToStart.toFixed(1)}h) | docs: ${missing.length ? 'missing ' + missing.join('+') : 'all present'}`);

      let outcome;
      if (decision.stage === 'confirm') {
        outcome = await dispatch('confirm', it, decision.now, sent, opts, dispatchDeps);
      } else if (decision.stage === 'escalation') {
        outcome = await dispatch('escalation', { ...it, missing }, decision.now, sent, opts, dispatchDeps);
      } else {
        outcome = await dispatch('nag', { ...it, missing }, decision.now, sent, opts, dispatchDeps);
      }
      if (outcome !== 'already-sent') pendingCount += 1;
    }

    // Daily digest — once per day, first run at/after DIGEST_HOUR. Writes the
    // PHI detail to a local report file inside the protected boundary. Nothing
    // is emailed (the daily status mail to sentinel@ was removed 2026-10-07).
    const digestKey = `digest@${tn.ymd(now)}T12:00:00.000Z#digest`;
    if (now.getHours() >= DIGEST_HOUR && (opts.force || !sent.has(digestKey))) {
      const todayYmd = tn.ymd(now);
      const tomorrowYmd = tn.ymd(addLocalDays(now, 1));
      const today = results.filter(r => tn.ymd(r.start) === todayYmd).sort((a, b) => a.start - b.start);

      const provablyEmpty = digestSuppressible({
        todayIntakeCount: today.length,
        gridByDay,
        todayYmd,
        tomorrowYmd,
      });

      if (provablyEmpty) {
        console.log('[digest] skipped — no virtual intakes today, today+tomorrow scraped clean');
        if (!opts.dryRun) saveSentKey(sent, digestKey, opts);
      } else {
        const dateLabel = now.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
        const ranAt = now.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        const reportHtml = templates.digestReport({
          ranAt, dateLabel,
          intakes: today.map(r => ({
            time: r.start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
            client: r.client, clinician: r.clinician, hasSOD: r.hasSOD, hasGAINSS: r.hasGAINSS, unverified: r.unverified, rule: r.rule, docClassification: r.docClassification,
          })),
        });
        const reportPath = path.join(__dirname, 'data', 'digests', `${todayYmd}.html`);
        // A report holding an unverified read is written but not marked done, so the
        // next run rewrites it once a full-view login has read the chart.
        if (!opts.dryRun) { writeReportAtomically(reportPath, reportHtml); if (!today.some(r => r.unverified)) saveSentKey(sent, digestKey, opts); }
        console.log(`\n[digest] ${opts.dryRun ? 'DRY — would write' : 'wrote'} local report for ${today.length} intake(s); not emailed.`);
      }
    }
    runStatus = {
      dates,
      apptCounts: Object.fromEntries(Object.entries(gridByDay).map(([ymd, day]) => [ymd, (day && day.grid ? day.grid.length : null)])),
      candidateCount: totalCandidateCount,
      virtualIntakeCount: intakes.length,
      inPersonIntakeCount,
      intakeCount: intakes.length + inPersonIntakeCount,
      pendingCount,
      sentCount: sent.size - sentAtPhaseBStart,
      scrapeHealth,
      unverifiedCount,
      health: rollupErrors.length ? 'red' : health === 'green' && unverifiedCount > 0 ? 'yellow' : health,
      alertCode: rollupErrors.length ? 'weekly_director_handoff_failed' : classification.alertCode || (unverifiedCount > 0 ? 'docs_unverified' : null),
      directorHandoffFailureCount: rollupErrors.length,
      zeroIntakeCandidateStreak: classification.zeroIntakeCandidateStreak,
      zeroIntakeCandidateDays: classification.zeroIntakeCandidateDays,
      zeroIntakeStreakUnit: classification.zeroIntakeStreakUnit,
      zeroIntakeAlertDays: classification.zeroIntakeAlertDays,
      workCompleted: true,
    };
    writeRunStatus({ ...runStatus, phase: 'cleanup' });
    console.log(`[work-complete] status=${rollupErrors.length ? 'error' : 'ok'}`);
  } finally {
    try {
      const released = await session.release();
      if (runStatus) writeRunStatus({ ...runStatus, phase: 'finished', outcome: runStatus.health === 'red' ? 'failed' : 'ok', lockReleased: true,
        durationMs: Date.now() - startedAt,
        cleanupReason: released?.cleanupWarning ? 'tn_teardown_recovered' : null,
        cleanupWarning: Boolean(released?.cleanupWarning) });
    } catch (error) {
      const alert = findSessionAlert(error);
      writeRunStatus({ ...runStatus, health: 'red', phase: 'cleanup_failed', outcome: 'failed',
        workCompleted: Boolean(runStatus), lockReleased: false,
        alertCode: alert?.alertCode || 'tn_teardown_failed', durationMs: Date.now() - startedAt });
      throw error;
    }
  }
  if (rollupErrors.length) throw new AggregateError(rollupErrors, 'Intake weekly handoff failed; all staff notices and reports completed');
  reportClassificationHealth(runStatus);
  console.log(`\nDone. durationMs=${Date.now() - startedAt} lockReleased=true`);
}

module.exports = { unverifiedMissingReason, NARROWED_VIEW_ACCOUNTS, openTnSession, isTransientPreWorkTimeout, busySkipLine, LOCK_WAIT_MAX_MS, LOCK_WAIT_POLL_MS, WAITABLE_BUSY_REASONS, dispatch, saveSentKey, migrateLegacyLedgerKeys, appointmentDecision, digestSuppressible, runHealthVerdict, reportTnSessionFailure, readRunStatus, classificationSignal, reportClassificationHealth, selectCandidates, intakeVerdict, writeReportAtomically, writeRunStatus };

// Print an error, then recurse into anything it bundles: AggregateError.errors
// (cleanup collects several failures into one) and .cause chains. Without this
// an "AggregateError: cleanup completed with errors." prints with no sign of
// which step actually failed.
function printErrorTree(err, seen = new Set(), depth = 0) {
  if (!err || seen.has(err)) return;
  seen.add(err);
  const pad = '  '.repeat(depth);
  console.error(`${pad}${err.stack || err}`);
  if (Array.isArray(err.errors)) {
    err.errors.forEach((sub, i) => { console.error(`${pad}[sub-error ${i}]`); printErrorTree(sub, seen, depth + 1); });
  }
  if (err.cause) { console.error(`${pad}[cause]`); printErrorTree(err.cause, seen, depth + 1); }
}

if (require.main === module) {
  main().then(() => {
    // A timed-out Playwright close can leave driver handles open even after
    // the browser died and the canonical lock released. Work and status have
    // finished; flush the Done line and end our process rather than waiting
    // on that abandoned transport until the 30-minute supervisor fires.
    require('./lib/finish-run').finishSuccessfulRun();
  }).catch(err => { console.error('FAILED:', err.message); printErrorTree(err); process.exit(1); });
}
