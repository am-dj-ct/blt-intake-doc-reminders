'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** The 1Password CLI looks for the desktop app's settings and enforced-policy
 * files under $HOME/Library/Group Containers/2BUA8C4S2C.com.1password even in
 * service-account mode. That folder belongs to another app, so macOS raises a
 * "<program> would like to access data from other apps" dialog, and every later
 * op call from that program waits on it until its timeout (2026-12-06: two such
 * dialogs, from resolver copies like this one, stalled jobs for hours). Jobs
 * never use desktop-app integration, so op gets its own plain home under the
 * per-user temp folder and never opens the other app's data. */
function opChildEnv(env = process.env, overrides = {}) {
  const home = path.join(String(env.TMPDIR || os.tmpdir()), 'blt-op-cli-home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(home);
  // Reuse only a private folder this user owns (never a symlink or a folder
  // another account pre-created when TMPDIR falls back to the shared /tmp).
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('OP_HOME_UNSAFE');
  return { ...overrides, HOME: home, OP_LOAD_DESKTOP_APP_SETTINGS: 'false' };
}

/** Resolve in memory only. Never expose subprocess errors or credential values. */
function resolveCredential(reference, fallbackName, env = process.env) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(fallbackName)) throw new Error('FALLBACK_NAME_INVALID');
  if (reference && !/^op:\/\/[^/\x00-\x1f?\x7f]+\/[^/\x00-\x1f?\x7f]+\/(?:[^/\x00-\x1f?\x7f]+\/)?[^/\x00-\x1f?\x7f]+$/.test(reference)) throw new Error('OP_REFERENCE_INVALID');
  if (reference && String(env.OP_SERVICE_ACCOUNT_TOKEN || '').trim()) {
    const childEnv = {};
    for (const name of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'TMPDIR']) {
      if (env[name] !== undefined) childEnv[name] = env[name];
    }
    try {
      Object.assign(childEnv, opChildEnv(env, { OP_SERVICE_ACCOUNT_TOKEN: env.OP_SERVICE_ACCOUNT_TOKEN,
        OP_BIOMETRIC_UNLOCK_ENABLED: 'false', OP_CACHE: 'false' }));
      const value = execFileSync('op', ['read', '--no-newline', reference], {
        env: childEnv, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 20000,
        maxBuffer: 1024 * 1024,
      });
      if (value.trim() && !value.includes('\0')) return { value, source: '1password' };
    } catch { /* Fall back without retaining or logging child output. */ }
  }
  const value = String(env[fallbackName] || '');
  if (value.trim()) return { value, source: 'doppler' };
  throw new Error('CREDENTIALS_MISSING');
}
module.exports = { resolveCredential };

// Keep only account/source names for duplicate suppression, never credential values.
const reportedSources = new Set();
function credential(name, title, field = 'password') {
  let resolved;
  try { resolved = resolveCredential(`op://BLT Automation/${title}/${field}`, name); }
  catch { return ''; }
  const stamp = `${title}:${resolved.source}`;
  if (!reportedSources.has(stamp)) {
    reportedSources.add(stamp);
    process.stderr.write(`account=${title.replaceAll(' ', '_')} credential_source=${resolved.source}\n`);
  }
  return resolved.value;
}
module.exports = { resolveCredential, credential };
