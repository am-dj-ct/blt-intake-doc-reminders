// The 1Password CLI must never see the real home: with it, op opens
// <home>/Library/Group Containers/2BUA8C4S2C.com.1password and macOS raises a
// "<program> wants data from other apps" dialog that stalls every later op call
// from that program until it is answered (two such dialogs on 2026-12-06).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const resolver = fileURLToPath(new URL('../lib/job-credentials.cjs', import.meta.url));
const loader = "const {resolveCredential}=require(process.argv[1]);process.stdout.write(resolveCredential('op://BLT Automation/Item/password','FALLBACK_SECRET').source);";

test('op runs with a private home and the desktop-settings flag, never the real home', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-home-'));
  try {
    const bin = path.join(dir, 'bin'); const realHome = path.join(dir, 'real-home'); const tmp = path.join(dir, 'tmp');
    for (const folder of [bin, realHome, tmp]) fs.mkdirSync(folder, { mode: 0o700 });
    fs.writeFileSync(path.join(bin, 'op'), `#!/bin/sh
[ "$OP_LOAD_DESKTOP_APP_SETTINGS" = false ] || exit 3
[ "$HOME" = "${tmp}/blt-op-cli-home" ] || exit 4
[ "$OP_CACHE" = false ] || exit 5
printf vault-fixture
`, { mode: 0o700 });
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: realHome, TMPDIR: tmp, OP_SERVICE_ACCOUNT_TOKEN: 'fake-token' };
    const ok = spawnSync(process.execPath, ['-e', loader, resolver], { encoding: 'utf8', env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, '1password', 'op must see the private home, never the real one');
    assert.equal(fs.statSync(path.join(tmp, 'blt-op-cli-home')).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(realHome), [], 'nothing is created under the real home');
    // A home folder another account could read is refused: op never runs and
    // the Doppler fallback is used instead.
    fs.chmodSync(path.join(tmp, 'blt-op-cli-home'), 0o755);
    const unsafe = spawnSync(process.execPath, ['-e', loader, resolver], { encoding: 'utf8', env: { ...env, FALLBACK_SECRET: 'doppler-fixture' } });
    assert.equal(unsafe.status, 0, unsafe.stderr);
    assert.equal(unsafe.stdout, 'doppler');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
