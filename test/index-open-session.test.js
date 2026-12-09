"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { openTnSession, isTransientPreWorkTimeout, busySkipLine, LOCK_WAIT_MAX_MS, LOCK_WAIT_POLL_MS } = require("../index");

function preworkError(account, outcome = "confirmed_rejection") {
  const error = new Error(`synthetic ${outcome}`);
  error.code = "tn_account_prework_unavailable";
  error.loginOutcome = outcome;
  error.tnAccount = account;
  error.tnCleanupConfirmed = false;
  return error;
}

// Matches lib/tn-account-session.js's boundedSessionStage synthetic timeout
// for the "login" stage — this is exactly the shape of the first 2026-09-26
// production failure ("TherapyNotes login timed out after 180000ms").
function loginStageTimeoutError() {
  const error = new Error("TherapyNotes login timed out after 180000ms.");
  error.code = "tn_session_stage_timeout";
  error.stage = "login";
  error.alertCode = "tn_login_timeout";
  return error;
}

// Matches Playwright's own page.goto navigation timeout, raised inside
// ensureLogin before the stage timeout would fire — the shape of the second
// 2026-09-26 production failure.
function pageGotoTimeoutError() {
  return new Error("page.goto: Timeout 30000ms exceeded.");
}

function identityReadError() {
  const error = new Error('TN identity assertion failed for account "blta": identity_read_error');
  error.code = "tn_identity_transient_read_error";
  error.alertCode = "tn_identity_read_error";
  return error;
}

function canonicalFailover(events) {
  return {
    withPreWorkAccountFailover: async (runAttempt) => {
      const failed = new Set();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try { return await runAttempt({ attempt }); }
        catch (error) {
          const safe = error.code === "tn_account_prework_unavailable" && error.tnCleanupConfirmed === true &&
            ["blta", "blt2"].includes(error.tnAccount) && !failed.has(error.tnAccount);
          if (!safe || attempt === 1) throw error;
          failed.add(error.tnAccount);
          events.push(`retry-after:${error.tnAccount}`);
        }
      }
      throw new Error("unreachable");
    },
    confirmPreWorkFailoverCleanup: (error, account) => {
      events.push(`confirm-cleanup:${account}`);
      if (error.code === "tn_account_prework_unavailable" && error.tnAccount === account) error.tnCleanupConfirmed = true;
    },
  };
}

function harness({ accounts = ["blta"], acquireFailures = [], loginFailures = [], launchFailures = [], identityFailure, identityFailures = [], busy = false, busySequence = [], cleanupConfirmed = true, cleanupSafeToClose = false } = {}) {
  const events = [];
  let resolution = 0;
  const broker = canonicalFailover(events);
  const tn = {
    launch: async ({ profileDir }) => {
      events.push(`launch:${profileDir}`);
      const failure = launchFailures.shift();
      if (failure) throw failure;
      return { page: {}, context: {}, browser: {} };
    },
  };
  const tnAccountSession = {
    isEnabled: () => true,
    resolveAccount: async () => {
      const account = accounts[Math.min(resolution, accounts.length - 1)];
      resolution += 1;
      events.push(`resolve:${account}`);
      return { decision: { account, resolved: { account, username: `synthetic-${account}` } }, dopplerReader: async () => "" };
    },
    profileDirFor: (account) => `/synthetic/profiles/${account}/browser-profile`,
    acquireSession: async ({ account, browserProfileDir, recoverStaleEnvelope }) => {
      events.push(`acquire:${account}:${browserProfileDir}`);
      if (busy) return { ok: false, reason: "busy" };
      const busyNow = busySequence.shift();
      if (busyNow) return { ok: false, reason: busyNow.reason, ...(busyNow.holder ? { holder: { jobName: busyNow.holder, pid: 1 } } : {}) };
      const failure = acquireFailures.shift();
      if (failure) throw failure;
      if (recoverStaleEnvelope) events.push(`quarantine:${browserProfileDir}`);
      events.push(`secure:${browserProfileDir}`);
      return {
        ok: true,
        verifyStillOwner: () => { events.push(`owner-check:${account}`); return { ok: true }; },
        release: async () => ({ ok: true }),
      };
    },
    // Mirrors the real lib/tn-account-session.js sequencing: login, identity,
    // then release the marker the login wrote -- and NOT the release when
    // either of the first two threw.
    ensureLoginAndIdentity: async ({ resolved }) => {
      events.push(`login:${resolved.account}`);
      const failure = loginFailures[resolution - 1];
      if (failure) throw failure;
      events.push(`identity:${resolved.account}`);
      const currentIdentityFailure = identityFailures[resolution - 1] || identityFailure;
      if (currentIdentityFailure) throw currentIdentityFailure;
      events.push(`confirm-marker:${resolved.account}`);
    },
    cleanupAndRelease: async ({ profileDir }) => {
      events.push(`cleanup:${profileDir}`);
      if (cleanupConfirmed) return { confirmed: true, safeToClose: true };
      return { confirmed: false, safeToClose: cleanupSafeToClose, error: new Error("cleanup failed") };
    },
    retryableFreshLoginRejection: (error) => error.code === "tn_account_prework_unavailable" && error.loginOutcome === "confirmed_rejection",
  };
  return {
    events,
    deps: { env: { TN_ACCOUNT_SYSTEM: "1", TN_ACCOUNT: "blta" }, broker, tn, tnAccountSession },
    resolutions: () => resolution,
  };
}

test("a successful primary session opens under blta and cleans up once", async () => {
  const lane = harness();
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blta");
  await opened.release();
  await opened.release();
  assert.equal(lane.resolutions(), 1);
  assert.deepEqual(lane.events, [
    "resolve:blta",
    "acquire:blta:/synthetic/profiles/blta/browser-profile",
    "secure:/synthetic/profiles/blta/browser-profile",
    "owner-check:blta",
    "launch:/synthetic/profiles/blta/browser-profile",
    "login:blta",
    "identity:blta",
    "confirm-marker:blta",
    "cleanup:/synthetic/profiles/blta/browser-profile",
  ]);
});

test("confirmed fresh-login rejection retries once on blt2 only after cleanup", async () => {
  const lane = harness({
    accounts: ["blta", "blt2"],
    loginFailures: [preworkError("blta"), null],
  });
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blt2");
  const cleanupIndex = lane.events.indexOf("cleanup:/synthetic/profiles/blta/browser-profile");
  const retryIndex = lane.events.indexOf("retry-after:blta");
  const secondResolveIndex = lane.events.indexOf("resolve:blt2");
  assert.ok(cleanupIndex >= 0 && cleanupIndex < retryIndex && retryIndex < secondResolveIndex);
  assert.equal(lane.resolutions(), 2);
  // The account that actually succeeded must reach identity AND release its
  // marker. blta's failed login correctly releases nothing -- that marker is
  // supposed to survive an unverified login.
  assert.deepEqual(
    lane.events.filter((event) => event.startsWith("confirm-marker:")),
    ["confirm-marker:blt2"],
    JSON.stringify(lane.events),
  );
  assert.equal(lane.events.includes("identity:blt2"), true);
  await opened.release();
});

test("busy is a clean skip and never resolves or launches a second account", async () => {
  const lane = harness({ accounts: ["blta", "blt2"], busy: true });
  const result = await openTnSession({}, lane.deps);
  assert.deepEqual(result, { skip: true, reason: "busy" });
  assert.equal(lane.resolutions(), 1);
  assert.equal(lane.events.some((event) => event.startsWith("launch:")), false);
  assert.equal(lane.events.some((event) => event.startsWith("owner-check:") || event.startsWith("secure:")), false);
});

// A fake clock whose sleep advances it, so a four-minute wait runs instantly.
function fakeClock() {
  let t = 1_000_000;
  const sleeps = [];
  return {
    sleeps,
    deps: { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } },
  };
}

function quietLog(t) {
  const lines = [];
  t.mock.method(console, "log", (...args) => { lines.push(args.join(" ")); });
  return lines;
}

const busyFor = (count, holder = "synthetic.near-term") => Array.from({ length: count }, () => ({ reason: "lock_busy", holder }));

test("a live holder is waited out in short polls, then the same account opens once", async (t) => {
  const logged = quietLog(t);
  const clock = fakeClock();
  const lane = harness({ busySequence: busyFor(3) });
  const opened = await openTnSession({}, { ...lane.deps, ...clock.deps });
  assert.equal(opened.skip, false);
  assert.equal(opened.account, "blta");
  assert.deepEqual(clock.sleeps, [LOCK_WAIT_POLL_MS, LOCK_WAIT_POLL_MS, LOCK_WAIT_POLL_MS]);
  // Four admissions, each preceded by its own fresh resolution; one launch, after the last.
  assert.equal(lane.resolutions(), 4);
  assert.equal(lane.events.filter((e) => e.startsWith("acquire:")).length, 4);
  assert.equal(lane.events.filter((e) => e.startsWith("launch:")).length, 1);
  const lastAcquire = lane.events.map((e, i) => (e.startsWith("acquire:") ? i : -1)).filter((i) => i >= 0).pop();
  assert.ok(lane.events.findIndex((e) => e.startsWith("launch:")) > lastAcquire);
  assert.equal(lane.events.filter((e) => e.startsWith("login:")).length, 1);
  assert.deepEqual(logged, [
    "[wait] TN account busy (reason=lock_busy, holder=synthetic.near-term) — waiting up to 240s for it to free.",
    "[wait] got the TN account after 45s.",
  ]);
  await opened.release();
});

test("waiting never launches, logs in, or touches a lock while the holder is alive", async (t) => {
  quietLog(t);
  const clock = fakeClock();
  const lane = harness({ busySequence: busyFor(60) });
  const result = await openTnSession({}, { ...lane.deps, ...clock.deps });
  assert.equal(result.skip, true);
  assert.equal(lane.events.some((e) => /^(launch|login|identity|secure|owner-check|cleanup|quarantine)/.test(e)), false);
});

test("a holder that never lets go ends in the same clean skip after the bounded wait", async (t) => {
  quietLog(t);
  const clock = fakeClock();
  const lane = harness({ busySequence: busyFor(60, "synthetic.long-holder") });
  const result = await openTnSession({}, { ...lane.deps, ...clock.deps });
  assert.deepEqual(result, { skip: true, reason: "lock_busy", holder: "synthetic.long-holder", waitedMs: LOCK_WAIT_MAX_MS });
  assert.equal(clock.sleeps.reduce((a, b) => a + b, 0), LOCK_WAIT_MAX_MS);
  assert.equal(lane.events.filter((e) => e.startsWith("acquire:")).length, LOCK_WAIT_MAX_MS / LOCK_WAIT_POLL_MS + 1);
  assert.match(busySkipLine(result), /^\[skip\] TN account busy \(skip-if-busy lock, reason=lock_busy, holder=synthetic\.long-holder, waited=240s\)/);
});

test("a timer that resumes long after the bound starts no further admission", async (t) => {
  quietLog(t);
  let now = 5_000;
  const sleeps = [];
  // The first poll sleeps, but the host only resumes it 5 minutes later.
  const deps = { now: () => now, sleep: async (ms) => { sleeps.push(ms); now += 300_000; } };
  const lane = harness({ busySequence: busyFor(1) });
  const result = await openTnSession({}, { ...lane.deps, ...deps });
  assert.equal(result.skip, true);
  assert.equal(result.reason, "lock_busy");
  assert.equal(result.waitedMs, 300_000);
  assert.deepEqual(sleeps, [LOCK_WAIT_POLL_MS]);
  assert.equal(lane.events.filter((e) => e.startsWith("acquire:")).length, 1);
  assert.equal(lane.events.some((e) => e.startsWith("launch:")), false);
});

test("the wait is measured on a monotonic clock: a wall-clock step back cannot stretch it", async (t) => {
  quietLog(t);
  const realNow = Date.now;
  let stepped = 0;
  // Every real sleep also moves the wall clock back an hour.
  t.mock.method(Date, "now", () => realNow() - stepped);
  const sleep = async (ms) => { stepped += 3_600_000; await new Promise((resolve) => setTimeout(resolve, ms)); };
  const lane = harness({ busySequence: busyFor(200) });
  const result = await openTnSession({}, { ...lane.deps, sleep, lockWaitMaxMs: 60, lockWaitPollMs: 20 });
  assert.equal(result.skip, true);
  assert.ok(lane.events.filter((e) => e.startsWith("acquire:")).length <= 6);
  assert.ok(result.waitedMs < 5_000);
});

test("only a live holder waits: reservations, cooldowns and every other refusal skip at once", async (t) => {
  quietLog(t);
  for (const reason of ["account_reserved", "cooldown_active", "intent_marker_present", "kill_unconfirmed", "owner_write_lost_race", "lost_race_after_settle:x", "lock_wait_timeout", "busy"]) {
    const clock = fakeClock();
    const lane = harness({ busySequence: [{ reason, holder: "synthetic.other" }] });
    const result = await openTnSession({}, { ...lane.deps, ...clock.deps });
    assert.deepEqual(result, { skip: true, reason, holder: "synthetic.other" }, reason);
    assert.deepEqual(clock.sleeps, [], reason);
    assert.equal(lane.resolutions(), 1, reason);
  }
});

test("every pass re-resolves the account, so an account that went off-limits during the wait fails loudly", async (t) => {
  quietLog(t);
  const clock = fakeClock();
  const lane = harness({ busySequence: busyFor(5) });
  let calls = 0;
  const inner = lane.deps.tnAccountSession.resolveAccount;
  lane.deps.tnAccountSession.resolveAccount = async (args) => {
    calls += 1;
    if (calls === 3) throw Object.assign(new Error("synthetic cooldown armed during the wait"), { code: "tn_account_prework_unavailable" });
    return inner(args);
  };
  await assert.rejects(() => openTnSession({}, { ...lane.deps, ...clock.deps }), /synthetic cooldown armed during the wait/);
  assert.equal(lane.events.some((e) => e.startsWith("launch:")), false);
  assert.equal(calls, 3);
});

test("a transient pre-work timeout after the wait still gets only its one retry", async (t) => {
  quietLog(t);
  const clock = fakeClock();
  const lane = harness({ accounts: ["blta", "blta", "blta"], busySequence: busyFor(1), loginFailures: [undefined, loginStageTimeoutError(), loginStageTimeoutError()] });
  await assert.rejects(() => openTnSession({}, { ...lane.deps, ...clock.deps }), /login timed out/);
  assert.equal(lane.events.filter((e) => e.startsWith("launch:")).length, 2);
});

test("polling a busy account does not replenish a spent retry: no third browser attempt", async (t) => {
  quietLog(t);
  const clock = fakeClock();
  // pass 1 busy; pass 2 opens, login times out, its one retry finds the account busy again;
  // the next poll opens, login times out again, and that second timeout must propagate.
  const lane = harness({
    accounts: ["blta"],
    busySequence: [{ reason: "lock_busy", holder: "synthetic.near-term" }, null, { reason: "lock_busy", holder: "synthetic.near-term" }, null],
    loginFailures: [undefined, loginStageTimeoutError(), undefined, loginStageTimeoutError()],
  });
  await assert.rejects(() => openTnSession({}, { ...lane.deps, ...clock.deps }), /login timed out/);
  assert.equal(lane.events.filter((e) => e.startsWith("launch:")).length, 2);
  assert.equal(lane.events.filter((e) => e.startsWith("login:")).length, 2);
});

test("the busy skip line keeps the watcher's prefix and the old text when nothing waited", () => {
  assert.equal(
    busySkipLine({ skip: true, reason: "busy" }),
    "[skip] TN account busy (skip-if-busy lock, reason=busy) — skipping this run cleanly; will retry next hourly pass.",
  );
  assert.equal(busySkipLine({ skip: true }), "[skip] TN account busy (skip-if-busy lock, reason=busy) — skipping this run cleanly; will retry next hourly pass.");
});

test("an envelope mismatch re-acquires the same account and quarantines the stale profile once", async () => {
  const mismatch = Object.assign(new Error("synthetic envelope mismatch"), { code: "session_envelope_mismatch" });
  const lane = harness({ accounts: ["blta", "blta"], acquireFailures: [mismatch] });
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blta");
  assert.equal(lane.resolutions(), 2);
  assert.equal(lane.events.includes("quarantine:/synthetic/profiles/blta/browser-profile"), true);
  assert.equal(lane.events.filter((event) => event.startsWith("launch:")).length, 1);
  await opened.release();
});

test("cleanup failure blocks fresh-login failover", async () => {
  const lane = harness({
    accounts: ["blta", "blt2"],
    loginFailures: [preworkError("blta"), null],
    cleanupConfirmed: false,
  });
  await assert.rejects(() => openTnSession({}, lane.deps), AggregateError);
  assert.equal(lane.resolutions(), 1);
  assert.equal(lane.events.some((event) => event.startsWith("retry-after:")), false);
});

test("ambiguous post-submit failure never retries", async () => {
  const lane = harness({
    accounts: ["blta", "blt2"],
    loginFailures: [preworkError("blta", "post_submit_ambiguous"), null],
  });
  await assert.rejects(() => openTnSession({}, lane.deps), /post_submit_ambiguous/);
  assert.equal(lane.resolutions(), 1);
});

test("identity failure cleans up but never retries", async () => {
  const lane = harness({ accounts: ["blta", "blt2"], identityFailure: new Error("identity mismatch") });
  await assert.rejects(() => openTnSession({}, lane.deps), /identity mismatch/);
  assert.equal(lane.resolutions(), 1);
  assert.equal(lane.events.includes("cleanup:/synthetic/profiles/blta/browser-profile"), true);
  assert.equal(lane.events.some((event) => event.startsWith("retry-after:")), false);
});

test("a cleaned Playwright persistent-context timeout re-acquires and retries once", async () => {
  const lane = harness({
    accounts: ["blta", "blta"],
    launchFailures: [new Error("browserType.launchPersistentContext: Timeout 180000ms exceeded."), null],
  });
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blta");
  assert.equal(lane.resolutions(), 2);
  const firstCleanup = lane.events.indexOf("cleanup:/synthetic/profiles/blta/browser-profile");
  const secondResolve = lane.events.lastIndexOf("resolve:blta");
  assert.ok(firstCleanup >= 0 && firstCleanup < secondResolve, JSON.stringify(lane.events));
  assert.equal(lane.events.includes("quarantine:/synthetic/profiles/blta/browser-profile"), true);
  assert.equal(lane.events.filter((event) => event.startsWith("launch:")).length, 2);
  await opened.release();
});

test("a second persistent-context timeout is terminal", async () => {
  const lane = harness({
    accounts: ["blta", "blta"],
    launchFailures: [
      new Error("browserType.launchPersistentContext: Timeout 180000ms exceeded."),
      new Error("browserType.launchPersistentContext: Timeout 180000ms exceeded."),
    ],
  });
  await assert.rejects(() => openTnSession({}, lane.deps), /launchPersistentContext: Timeout/);
  assert.equal(lane.resolutions(), 2);
});

test("cleanup uncertainty blocks a persistent-context retry", async () => {
  const lane = harness({
    launchFailures: [new Error("browserType.launchPersistentContext: Timeout 180000ms exceeded.")],
    cleanupConfirmed: false,
  });
  await assert.rejects(() => openTnSession({}, lane.deps), AggregateError);
  assert.equal(lane.resolutions(), 1);
});

test("isTransientPreWorkTimeout recognizes the diagnosed transient pre-work error shapes and nothing else", () => {
  assert.equal(isTransientPreWorkTimeout(loginStageTimeoutError()), true);
  assert.equal(isTransientPreWorkTimeout(pageGotoTimeoutError()), true);
  assert.equal(isTransientPreWorkTimeout(identityReadError()), true);
  assert.equal(isTransientPreWorkTimeout(new Error("browserType.launchPersistentContext: Timeout 180000ms exceeded.")), false);
  assert.equal(isTransientPreWorkTimeout(new Error("identity mismatch")), false);
  assert.equal(isTransientPreWorkTimeout(preworkError("blta")), false);
  assert.equal(isTransientPreWorkTimeout(undefined), false);
});

test("a broker identity read exception retries once after confirmed teardown", async () => {
  const lane = harness({
    accounts: ["blta", "blta"],
    identityFailures: [identityReadError(), null],
  });
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blta");
  assert.equal(lane.resolutions(), 2);
  const firstCleanup = lane.events.indexOf("cleanup:/synthetic/profiles/blta/browser-profile");
  const secondResolve = lane.events.lastIndexOf("resolve:blta");
  assert.ok(firstCleanup >= 0 && firstCleanup < secondResolve, JSON.stringify(lane.events));
  await opened.release();
});

test("a second broker identity read exception is terminal", async () => {
  const lane = harness({
    accounts: ["blta", "blta"],
    identityFailures: [identityReadError(), identityReadError()],
  });
  await assert.rejects(() => openTnSession({}, lane.deps), /identity_read_error/);
  assert.equal(lane.resolutions(), 2);
});

test("a transient login-stage timeout retries once on the same account and succeeds", async () => {
  const lane = harness({
    accounts: ["blta", "blta"],
    loginFailures: [loginStageTimeoutError(), null],
  });
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blta");
  assert.equal(lane.resolutions(), 2);
  const firstCleanup = lane.events.indexOf("cleanup:/synthetic/profiles/blta/browser-profile");
  const secondResolve = lane.events.lastIndexOf("resolve:blta");
  assert.ok(firstCleanup >= 0 && firstCleanup < secondResolve, JSON.stringify(lane.events));
  assert.equal(lane.events.filter((event) => event.startsWith("login:")).length, 2);
  await opened.release();
});

test("a transient page.goto timeout retries once on the same account and succeeds", async () => {
  const lane = harness({
    accounts: ["blta", "blta"],
    loginFailures: [pageGotoTimeoutError(), null],
  });
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blta");
  assert.equal(lane.resolutions(), 2);
  await opened.release();
});

test("a second transient login timeout is terminal -- no third attempt", async () => {
  const lane = harness({
    accounts: ["blta", "blta"],
    loginFailures: [loginStageTimeoutError(), loginStageTimeoutError()],
  });
  await assert.rejects(() => openTnSession({}, lane.deps), /login timed out/);
  assert.equal(lane.resolutions(), 2);
  assert.equal(lane.events.filter((event) => event.startsWith("login:")).length, 2);
});

test("a cosmetic cleanup failure (browser confirmed dead, lock released) still allows a transient-timeout retry", async () => {
  // Reproduces the actual 2026-09-26 production shape: cleanupAndRelease
  // returns confirmed:false only because the polite context/browser close
  // timed out, while safeToClose is true because the broker's kill-and-
  // confirm already proved the browser dead and the lock released. Before
  // this fix, that made openTnSession throw the "pre-work failure and
  // cleanup both failed" AggregateError and skip the retry entirely.
  const lane = harness({
    accounts: ["blta", "blta"],
    loginFailures: [loginStageTimeoutError(), null],
    cleanupConfirmed: false,
    cleanupSafeToClose: true,
  });
  const opened = await openTnSession({}, lane.deps);
  assert.equal(opened.account, "blta");
  assert.equal(lane.resolutions(), 2);
  await opened.release();
});

test("an unsafe cleanup failure still blocks a transient-timeout retry", async () => {
  const lane = harness({
    loginFailures: [loginStageTimeoutError()],
    cleanupConfirmed: false,
    cleanupSafeToClose: false,
  });
  await assert.rejects(() => openTnSession({}, lane.deps), AggregateError);
  assert.equal(lane.resolutions(), 1);
});

test("a non-transient login failure never retries", async () => {
  const lane = harness({
    accounts: ["blta", "blt2"],
    loginFailures: [new Error("some other login failure")],
  });
  await assert.rejects(() => openTnSession({}, lane.deps), /some other login failure/);
  assert.equal(lane.resolutions(), 1);
});

test("post-open work failure cannot enter the pre-work failover wrapper", async () => {
  const lane = harness({ accounts: ["blta", "blt2"] });
  const opened = await openTnSession({}, lane.deps);
  await assert.rejects(async () => {
    try { throw new Error("synthetic postwork failure"); }
    finally { await opened.release(); }
  }, /postwork failure/);
  assert.equal(lane.resolutions(), 1);
});

test("legacy account-system opt-out fails before broker or browser work", async () => {
  let browserTouched = false;
  const tnAccountSession = { isEnabled: () => { throw new Error("Unbrokered TherapyNotes mode is retired."); } };
  await assert.rejects(() => openTnSession({}, {
    env: { TN_ACCOUNT_SYSTEM: "0" },
    tnAccountSession,
    tn: { launch: async () => { browserTouched = true; } },
  }), /retired/);
  assert.equal(browserTouched, false);
});
