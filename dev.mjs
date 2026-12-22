#!/usr/bin/env node
// Frost's developer commands. No packages to install: `node dev.mjs` lists them, `node dev.mjs doctor`
// says what this computer is missing. Tests: tests/dev.test.js
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32', HOME = os.homedir();
const REPO = 'azizisnotme/frost-music-player', APP_ID = 'app.frost.desktop', DEV_ID = `${APP_ID}.dev`;
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, '.cache');
const KEYS = path.join(HOME, '.tauri');
const at = (...p) => path.join(ROOT, ...p), has = p => !!p && fs.existsSync(p);
const color = (n, s) => process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${n}m${s}\x1b[0m` : s;
const good = s => color(32, s), bad = s => color(31, s), dim = s => color(90, s), bold = s => color(1, s);
class Stop extends Error { }
const stop = m => { throw new Stop(m); };
const newest = dir => has(dir) ? fs.readdirSync(dir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1) : undefined;

// ---- running programs (never through a shell, so paths with spaces and quotes are safe)
function run(cmd, args, o = {}) {
  console.log(dim(`> ${cmd} ${args.join(' ')}`));
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...o, env: { ...process.env, ...o.env } });
  if (r.error) stop(`${cmd} didn't start: ${r.error.message}`);
  if (r.status) stop(`${cmd} failed (exit ${r.status})`);
}
/** Output as text, or null when it fails. */
function ask(cmd, args, o = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, ...o });
  return r.error || r.status ? null : r.stdout.trim();
}
const must = (cmd, args, o) => ask(cmd, args, o) ?? stop(`${cmd} ${args.join(' ')} failed`);
/** Runs in the background and prints one line; the output only when it failed. */
function step(name, cmd, args, env) {
  const t = Date.now();
  return new Promise(res => {
    const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    const end = ok => { console.log(`${ok ? good('ok  ') : bad('FAIL')} ${name} ${dim(`${((Date.now() - t) / 1000).toFixed(1)}s`)}`); if (!ok) console.log(out.trimEnd()); res(ok); };
    p.on('error', e => { out += e.message; end(false); }); p.on('close', code => end(code === 0));
  });
}

// ---- version
export const VERSION = /^\d+\.\d+\.\d+$/;
/** patch, minor, major or an exact version; it must be higher than the current one. */
export function nextVersion(now, want) {
  const n = now.split('.').map(Number);
  const v = { patch: `${n[0]}.${n[1]}.${n[2] + 1}`, minor: `${n[0]}.${n[1] + 1}.0`, major: `${n[0] + 1}.0.0` }[want] || want;
  if (!VERSION.test(v)) throw new Stop(`"${want}" isn't a version: use patch, minor, major or 1.2.3`);
  const m = v.split('.').map(Number), i = m.findIndex((x, k) => x !== n[k]);
  if (i < 0 || m[i] < n[i]) throw new Stop(`${v} isn't higher than ${now}`);
  return v;
}
export function setVersion(text, now, next, form) {
  const a = form(now), k = text.split(a).length - 1;
  if (k !== 1) throw new Stop(`expected ${a} once, found it ${k} times`);
  return text.replace(a, () => form(next));
}
const VERSION_FILES = [['src-tauri/tauri.conf.json', v => `"version": "${v}"`], ['Cargo.toml', v => `version = "${v}"`]];
function version() {
  const v = JSON.parse(fs.readFileSync(at('src-tauri/tauri.conf.json'), 'utf8')).version;
  if (!fs.readFileSync(at('Cargo.toml'), 'utf8').includes(`version = "${v}"`)) stop(`tauri.conf.json says ${v}, Cargo.toml says something else`);
  return v;
}

// ---- git: a clone has .git; the maintainer's git folder is elsewhere, and plain git would find another repository
const GIT_DIR = process.env.FROST_GIT_DIR || path.join(HOME, 'repos', 'frost-music-player.git');
const gitArgs = has(at('.git')) ? [] : [`--git-dir=${GIT_DIR}`, `--work-tree=${ROOT}`];
const git = (...a) => must('git', [...gitArgs, ...a]);

// ---- checks
const jsTests = () => fs.readdirSync(at('tests')).filter(f => f.endsWith('.test.js')).map(f => f.slice(0, -8));
async function checkJs() {
  const files = [...fs.readdirSync(at('dist')).filter(f => f.endsWith('.js')).map(f => `dist/${f}`), 'tests/ios-selftest.js'];
  const syntax = files.filter(f => ask(process.execPath, ['--check', f]) === null);
  console.log(`${syntax.length ? bad('FAIL') : good('ok  ')} syntax of ${files.length} files ${syntax.join(' ')}`);
  const r = await Promise.all(jsTests().map(t => step(`tests/${t}`, process.execPath, [`tests/${t}.test.js`])));
  return !syntax.length && r.every(Boolean);
}
async function checkRust(fast) {   // one after the other: cargo locks its folder anyway
  let ok = await step('format', 'cargo', ['fmt', '--all', '--', '--check']);
  ok = await step('clippy', 'cargo', ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings']) && ok;
  return fast ? ok : await step('Rust tests', 'cargo', ['test', '--workspace']) && ok;
}
const verdict = ok => { if (!ok) stop('something failed, see above'); console.log(good('All good.')); };

// ---- Android
function androidEnv() {
  const sdk = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(LOCAL, 'Android', 'Sdk'), path.join(HOME, 'Android', 'Sdk'), path.join(HOME, 'Library', 'Android', 'sdk')].find(has);
  const ndk = [process.env.NDK_HOME, sdk && newest(path.join(sdk, 'ndk')) && path.join(sdk, 'ndk', newest(path.join(sdk, 'ndk')))].find(has);
  const jdks = 'C:/Program Files/Eclipse Adoptium', jdk17 = has(jdks) && fs.readdirSync(jdks).find(d => d.startsWith('jdk-17'));
  const java = [jdk17 && path.join(jdks, jdk17), process.env.JAVA_HOME].find(has);
  const clang = [process.env.LIBCLANG_PATH, path.join(LOCAL, 'frost-dev', 'libclang', 'clang', 'native'), 'C:/Program Files/LLVM/bin'].find(d => has(d) && fs.readdirSync(d).some(f => /^libclang/.test(f)));
  const env = {};
  if (sdk) env.ANDROID_HOME = env.ANDROID_SDK_ROOT = sdk;
  if (java) env.JAVA_HOME = java;
  if (clang) env.LIBCLANG_PATH = clang;
  if (ndk) {
    env.NDK_HOME = env.ANDROID_NDK_HOME = ndk;
    const pre = path.join(ndk, 'toolchains', 'llvm', 'prebuilt'), host = path.join(pre, newest(pre)), inc = path.join(host, 'lib', 'clang');
    // rquickjs generates its bindings here: give clang Android's headers
    const f = s => s.replaceAll('\\', '/');
    for (const a of ['aarch64', 'x86_64']) env[`BINDGEN_EXTRA_CLANG_ARGS_${a}_linux_android`] = `--target=${a}-linux-android24 --sysroot=${f(path.join(host, 'sysroot'))} -isystem ${f(path.join(inc, newest(inc), 'include'))}`;
  }
  // the NDK's tools don't take a build folder with a space in its path
  if (!process.env.CARGO_TARGET_DIR && ROOT.includes(' ')) env.CARGO_TARGET_DIR = path.join(LOCAL, 'frost-android-target');
  return { sdk, ndk, java, clang, env };
}
const exe = n => WIN ? `${n}.exe` : n;
const needSdk = () => androidEnv().sdk || stop('No Android SDK found: node dev.mjs doctor');
const adbPath = () => path.join(needSdk(), 'platform-tools', exe('adb'));
const adb = (...a) => ask(adbPath(), a);
function androidBuild(target, debug) {
  const a = androidEnv();
  for (const k of ['sdk', 'ndk', 'java', 'clang']) if (!a[k]) stop(`Missing for Android: ${k}. See: node dev.mjs doctor`);
  if (!has(at('src-tauri/gen/android'))) run('cargo', ['tauri', 'android', 'init', '--ci'], { env: a.env });
  fs.cpSync(at('src-tauri/icons/android'), at('src-tauri/gen/android/app/src/main/res'), { recursive: true });   // init puts Tauri's own icon there
  run('cargo', ['tauri', 'android', 'build', '--apk', '--target', target, '--ci', ...(debug ? ['--debug'] : [])], { env: a.env });
  const kind = debug ? 'debug' : 'release', dir = at('src-tauri/gen/android/app/build/outputs/apk/universal', kind);
  return path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.apk')) || stop('no APK was made'));
}
function signedApk() {
  const key = path.join(KEYS, 'frost-android.jks'), pass = path.join(KEYS, 'frost-android.password');
  if (!has(key) || !has(pass)) stop(`The release key isn't here (${key}). For a test build use: node dev.mjs android run`);
  const apk = androidBuild('aarch64', false), { sdk, java } = androidEnv();
  const bt = path.join(sdk, 'build-tools', newest(path.join(sdk, 'build-tools')));
  const out = at('release', `Frost-Music-Player_${version()}_android-arm64.apk`), tmp = `${apk}.aligned`;
  fs.mkdirSync(at('release'), { recursive: true });
  const sign = (...x) => run(path.join(java, 'bin', exe('java')), ['-jar', path.join(bt, 'lib', 'apksigner.jar'), ...x]);
  run(path.join(bt, exe('zipalign')), ['-f', '-P', '16', '4', apk, tmp]);
  sign('sign', '--ks', key, '--ks-pass', `file:${pass}`, '--out', out, tmp);
  fs.rmSync(tmp); fs.rmSync(`${out}.idsig`, { force: true });
  sign('verify', '--print-certs', out);
  return out;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** The one connected phone or emulator; starts an emulator when there is none. */
async function device(start) {
  const list = () => (adb('devices') || '').split('\n').slice(1).filter(l => /\tdevice\s*$/.test(l)).map(l => l.split('\t')[0]);
  const d = list();
  if (d.length > 1 && !process.env.ANDROID_SERIAL) stop(`Several devices: set ANDROID_SERIAL to one of ${d.join(', ')}`);
  if (d.length) return;
  if (!start) stop('No phone or emulator is connected');
  const emu = path.join(needSdk(), 'emulator', exe('emulator')), avd = (ask(emu, ['-list-avds']) || '').split(/\r?\n/).filter(l => /^[\w.-]+$/.test(l))[0];
  if (!avd) stop('No phone is connected and there is no emulator: make one in Android Studio (Device Manager)');
  console.log(`Starting the emulator "${avd}"…`);
  spawn(emu, ['-avd', avd], { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 90; i++) { await sleep(2000); if (adb('shell', 'getprop', 'sys.boot_completed') === '1') return; }
  stop("The emulator didn't start within 3 minutes");
}
async function pageJs(code) {
  if (typeof WebSocket === 'undefined') stop('This needs Node 22 or newer');
  const pid = adb('shell', 'pidof', APP_ID) || stop('Frost isn’t running on the phone');
  const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json().catch(() => null);
    const page = (list || []).find(x => x.type === 'page') || stop('No page to talk to: only a debug build allows this (node dev.mjs android run)');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    const r = await new Promise((res, rej) => {
      setTimeout(() => rej(new Stop('No answer within 60 s')), 60000).unref();
      ws.onerror = () => rej(new Stop('The page closed the connection'));
      ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id === 1) res(d.result); };
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: code, awaitPromise: true, returnByValue: true, replMode: true } }));
    });
    ws.close();
    if (r.exceptionDetails) stop(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    console.log(typeof r.result.value === 'string' ? r.result.value : JSON.stringify(r.result.value, null, 2) ?? r.result.type);
  } catch (e) { if (e instanceof Stop) throw e; stop(`Can't reach the page (${e.message}). Only a debug build allows this: node dev.mjs android run`); }
  finally { adb('forward', '--remove', `tcp:${port}`); }
}

// ---- account server (Cloudflare)
const WORKER = at('frost-account', 'worker');
const npx = WIN ? [process.execPath, [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js')]] : ['npx', []];
const wrangler = (...a) => [npx[0], [...npx[1], '-y', 'wrangler@4.177.0', ...a]];
function buildRules() {
  run('rustup', ['target', 'add', 'wasm32-unknown-unknown']);
  run('cargo', ['build', '--release', '-p', 'frost-account-rules', '--target', 'wasm32-unknown-unknown']);
  fs.copyFileSync(path.join(process.env.CARGO_TARGET_DIR || at('target'), 'wasm32-unknown-unknown/release/frost_account_rules.wasm'), path.join(WORKER, 'rules.wasm'));
}
async function serverTest() {
  buildRules();
  const cargo = ['test', '-p', 'frost-account', '--features', 'server,client'];
  run('cargo', [...cargo, '--no-run']);
  const url = 'http://127.0.0.1:18787', state = fs.mkdtempSync(path.join(os.tmpdir(), 'frost-worker-'));
  if (await fetch(url).catch(() => null)) stop(`Something already answers on ${url}`);
  const [cmd, args] = wrangler('dev', '-c', 'test/wrangler.jsonc', '--ip', '127.0.0.1', '--port', '18787', '--persist-to', state);
  const p = spawn(cmd, args, { cwd: WORKER, detached: !WIN, env: { ...process.env, CI: '1' } });
  let out = '', ended = false;
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; }); p.on('exit', () => { ended = true; }); p.on('error', e => { out += e.message; ended = true; });
  try {
    for (let i = 0; !(await fetch(url).catch(() => null))?.ok; i++) { if (ended || i > 180) stop(`The local Cloudflare server didn't start:\n${out}`); await sleep(500); }
    // the very first request finds everything cold, as after a pause on Cloudflare
    const r = await fetch(`${url}/t/cold/v1/register`, { method: 'POST', body: JSON.stringify({ username: 'cold-start', password: 'correct horse battery' }) });
    if (!r.ok) stop(`The first request after a start failed: ${r.status} ${await r.text()}`);
    const both = await Promise.all([step('standalone server', 'cargo', cargo), step('Cloudflare server', 'cargo', [...cargo, '--test', 'accounts'], { FROST_WORKER_URL: url })]);
    if (!both.every(Boolean)) stop('something failed, see above');
  } catch (e) { console.log(out.slice(-4000)); throw e; } finally {
    if (!ended) { if (WIN) ask('taskkill', ['/PID', String(p.pid), '/T', '/F']); else process.kill(-p.pid); }
    await sleep(500); fs.rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

// ---- commands: [usage, what it does, function]
export const COMMANDS = {
  doctor: ['doctor', 'What this computer has and lacks, and how to get it', () => {
    let missing = 0;
    const line = (ok, name, hint, need) => { if (!ok && need) missing++; console.log(`${ok ? good('ok  ') : need ? bad('MISS') : dim('--  ')} ${name}${ok ? typeof ok === 'string' ? dim(`  ${ok.split(/\r?\n/)[0]}`) : '' : `  ${hint}`}`); };
    console.log(bold('Frost'));
    line(ask('cargo', ['--version']), 'Rust', 'https://rustup.rs', true);
    line(ask('cargo', ['tauri', '--version']), 'Tauri CLI', 'cargo install tauri-cli --version "~2.13" --locked', true);
    line(Number(process.versions.node.split('.')[0]) >= 18 && process.version, 'Node 18+', 'https://nodejs.org', true);
    line(version(), 'Version is the same everywhere', '', true);
    console.log(bold('Android'));
    const a = androidEnv();
    line(a.sdk, 'Android SDK', 'install Android Studio');
    line(a.ndk, 'NDK', 'Android Studio › SDK Manager › SDK Tools › NDK');
    line(a.java, 'Java 17', 'https://adoptium.net');
    line(a.clang, 'libclang', 'node dev.mjs setup');
    line((ask('rustup', ['target', 'list', '--installed']) || '').includes('aarch64-linux-android') && 'aarch64-linux-android', 'Rust target', 'node dev.mjs setup');
    console.log(bold('Releases (maintainer only)'));
    line(ask('gh', ['auth', 'status']) !== null, 'GitHub CLI, signed in', 'https://cli.github.com, then: gh auth login');
    line(has(path.join(KEYS, 'frost.key')), 'Windows update key', path.join(KEYS, 'frost.key'));
    line(has(path.join(KEYS, 'frost-android.jks')), 'Android key', path.join(KEYS, 'frost-android.jks'));
    if (missing) stop(`${missing} needed thing(s) missing`);
  }],
  setup: ['setup', 'Gets the two small Android build parts that Android Studio lacks', () => {
    run('rustup', ['target', 'add', 'aarch64-linux-android', 'x86_64-linux-android']);
    if (androidEnv().clang) return console.log(good('libclang is already here.'));
    run(WIN ? 'python' : 'python3', ['-m', 'pip', 'install', '--target', path.join(LOCAL, 'frost-dev', 'libclang'), 'libclang==18.1.1']);
  }],
  // debug build only: a release build would share the installed Frost's sign-in (account.rs)
  run: ['run', 'Starts Frost with its own empty library and sign-in; your real ones stay untouched', () =>
    run('cargo', ['tauri', 'dev', '--config', JSON.stringify({ identifier: DEV_ID })])],
  check: ['check [--fast]', 'Everything CI checks; --fast leaves out the Rust tests', async a => {
    const r = await Promise.all([checkJs(), checkRust(a.includes('--fast'))]);
    verdict(r.every(Boolean));
  }],
  test: ['test [js|rust|live|<name>]', `One group, or one file: ${jsTests().join(', ')}`, async ([w]) => {
    if (!w) return COMMANDS.check[2]([]);
    if (w === 'js') return verdict(await checkJs());
    if (w === 'rust') return run('cargo', ['test', '--workspace']);
    if (w === 'live') return run('cargo', ['test', '-p', 'frost-core', '--no-fail-fast', '--', '--ignored']);
    if (jsTests().includes(w)) return run(process.execPath, [`tests/${w}.test.js`]);
    run('cargo', ['test', '--workspace', w]);
  }],
  build: ['build [windows|android]', 'The installer, or the signed APK, into release/', ([w = 'windows']) => {
    if (w === 'android') return console.log(good(signedApk()));
    if (w !== 'windows') stop('build windows or build android (iPhone builds run on GitHub: ios-ipa.yml)');
    const key = path.join(KEYS, 'frost.key'), pass = path.join(KEYS, 'frost.password'), signed = has(key) && has(pass);
    if (!signed) console.log('No update key here: building an installer without an update signature.');
    run('cargo', ['tauri', 'build', ...(signed ? [] : ['--config', '{"bundle":{"createUpdaterArtifacts":false}}'])],
      { env: signed ? { TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(key, 'utf8').trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: fs.readFileSync(pass, 'utf8').trim() } : {} });
    const v = version(), dir = path.join(process.env.CARGO_TARGET_DIR || at('target'), 'release/bundle/msi'), out = at('release', `Frost-Music-Player_${v}_x64.msi`);
    const msi = path.join(dir, fs.readdirSync(dir).find(f => f.includes(`_${v}_x64_`) && f.endsWith('.msi')) || stop('no MSI was made'));
    fs.mkdirSync(at('release'), { recursive: true }); fs.copyFileSync(msi, out);
    if (signed) fs.copyFileSync(`${msi}.sig`, `${out}.sig`);
    console.log(good(out));
  }],
  android: ['android <run|log|shot|js|stop>', 'run: build, install, start · log · shot [file.png] · js "<code>" in the page · stop', async ([w, ...rest]) => {
    if (w === 'run') {
      await device(true);
      const apk = androidBuild((adb('shell', 'getprop', 'ro.product.cpu.abi') || '').startsWith('x86_64') ? 'x86_64' : 'aarch64', true);
      const r = spawnSync(adbPath(), ['install', '-r', apk], { encoding: 'utf8' }), said = `${r.stdout}${r.stderr}`;
      if (/UPDATE_INCOMPATIBLE/.test(said)) stop(`The Frost on this phone has another key. Removing it also removes its library; if that's fine: adb uninstall ${APP_ID}`);
      if (r.status) stop(said.trim());
      adb('shell', 'am', 'start', '-n', `${APP_ID}/.MainActivity`);
      return console.log(good('Frost is running on the phone.'));
    }
    if (!['log', 'shot', 'js', 'stop'].includes(w)) stop('android run, log, shot, js or stop');
    await device(false);
    if (w === 'stop') return void adb('shell', 'am', 'force-stop', APP_ID);
    if (w === 'js') return pageJs(rest.join(' ') || stop('What should run? node dev.mjs android js "S.queue.length"'));
    if (w === 'shot') {
      const f = path.resolve(rest[0] || 'frost-android.png'), r = spawnSync(adbPath(), ['exec-out', 'screencap', '-p'], { maxBuffer: 1 << 28 });
      if (r.status || !r.stdout.length) stop('no screenshot');
      fs.writeFileSync(f, r.stdout); return console.log(good(f));
    }
    const pid = adb('shell', 'pidof', APP_ID) || stop('Frost isn’t running on the phone');
    run(adbPath(), ['logcat', `--pid=${pid}`]);
  }],
  server: ['server <test|deploy --yes>', 'The account server on Cloudflare: test it locally (and the standalone one), or put it live', async ([w, yes]) => {
    if (w === 'test') { await serverTest(); return console.log(good('Both servers pass.')); }
    if (w !== 'deploy') stop('server test or server deploy');
    if (yes !== '--yes') stop('This replaces what answers at the address built into every app. The accounts must already be there (docs/CROSS-PLATFORM-ARCHITECTURE.md, section 8). If they are: server deploy --yes');
    buildRules();
    if (/not authenticated/i.test(ask(...wrangler('whoami')) ?? 'not authenticated')) run(...wrangler('login'));
    run(...wrangler('deploy'), { cwd: WORKER });
  }],
  logs: ['logs [--installed]', "Follows the dev copy's log, or the installed Frost's", async a => {
    const base = process.env.APPDATA || (process.platform === 'darwin' ? path.join(HOME, 'Library', 'Application Support') : path.join(HOME, '.local', 'share'));
    const f = path.join(base, a.includes('--installed') ? APP_ID : DEV_ID, 'frost-debug.log');
    if (!has(f)) stop(`No log yet: ${f}`);
    console.log(dim(`${f} (Ctrl+C ends)`));
    let pos = Math.max(0, fs.statSync(f).size - 4000);
    for (; ; await sleep(500)) {
      const n = has(f) ? fs.statSync(f).size : 0;
      if (n < pos) pos = 0;   // started afresh
      if (n > pos) { const h = fs.openSync(f, 'r'), b = Buffer.alloc(n - pos); fs.readSync(h, b, 0, b.length, pos); fs.closeSync(h); process.stdout.write(b); pos = n; }
    }
  }],
  version: ['version [patch|minor|major|1.2.3]', 'Shows the version, or sets it everywhere', ([w]) => {
    const now = version();
    if (!w) return console.log(now);
    const next = nextVersion(now, w), files = VERSION_FILES.map(([f, form]) => [at(f), setVersion(fs.readFileSync(at(f), 'utf8'), now, next, form)]);
    for (const [f, text] of files) fs.writeFileSync(f, text);
    run('cargo', ['update', '--workspace', '--offline']);
    console.log(good(`${now} → ${next}`));
  }],
  release: ['release [phones] [--yes]', 'Publishes this version; "phones" then adds the APK and IPA. Without --yes it only checks', a => {
    const tag = `v${version()}`, go = a.includes('--yes');
    if (!git('remote', 'get-url', 'origin').includes(REPO)) stop(`This isn't a copy of ${REPO}`);
    if (git('status', '--porcelain')) stop('There are uncommitted changes');
    const head = git('rev-parse', 'HEAD'), remoteTag = git('ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`);
    const runs = JSON.parse(must('gh', ['run', 'list', '-R', REPO, '-c', head, '-L', '30', '--json', 'databaseId,workflowName,conclusion']));
    const green = n => runs.find(r => r.workflowName === n && r.conclusion === 'success') || stop(`"${n}" hasn't passed on GitHub for this commit`);
    if (a.includes('phones')) {
      if (!remoteTag.includes(head)) stop(`${tag} isn't this commit: check out the released one`);
      const there = JSON.parse(must('gh', ['release', 'view', tag, '-R', REPO, '--json', 'assets'])).assets.map(x => x.name);
      const ios = green('iOS test build (unsigned IPA)'), names = [`Frost-Music-Player_${tag.slice(1)}_android-arm64.apk`, `Frost-Music-Player_${tag.slice(1)}_ios-unsigned.ipa`];
      if (names.some(n => there.includes(n))) stop(`${tag} already has phone builds`);
      if (!go) return console.log(`${good('Ready.')} --yes builds the APK, takes the IPA from GitHub and adds both to ${tag}.`);
      signedApk();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'frost-ipa-'));
      try {
        run('gh', ['run', 'download', String(ios.databaseId), '-R', REPO, '-n', 'frost-ios-unsigned', '-D', tmp]);
        const ipa = fs.readdirSync(tmp, { recursive: true }).find(f => String(f).endsWith('.ipa')) || stop('no IPA in the GitHub build');
        fs.copyFileSync(path.join(tmp, String(ipa)), at('release', names[1]));
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
      return run('gh', ['release', 'upload', tag, '-R', REPO, ...names.map(n => at('release', n))]);
    }
    if (remoteTag) stop(`${tag} is already published: node dev.mjs version patch`);
    if (git('ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0] !== head) stop("This commit isn't what main is on GitHub: push first");
    green('build');
    if (!go) return console.log(`${good('Ready.')} --yes tags ${head.slice(0, 7)} as ${tag}. GitHub then builds and publishes it, and every installed Frost offers the update.`);
    git('tag', '-a', tag, '-m', `Frost ${tag.slice(1)}`); git('push', 'origin', tag);
    console.log(good(`${tag} is on its way: https://github.com/${REPO}/actions`));
  }],
};
export function help() {
  const w = Math.max(...Object.values(COMMANDS).map(c => c[0].length));
  return `${bold('Frost developer commands')}   node dev.mjs <command>\n\n${Object.values(COMMANDS).map(c => `  ${c[0].padEnd(w)}  ${dim(c[1])}`).join('\n')}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [name, ...args] = process.argv.slice(2);
  if (!name || ['help', '-h', '--help'].includes(name)) console.log(help());
  else if (!Object.hasOwn(COMMANDS, name)) { console.error(`${bad(`There is no "${name}".`)}\n\n${help()}`); process.exitCode = 1; }
  else try { await COMMANDS[name][2](args); } catch (e) { if (!(e instanceof Stop)) throw e; console.error(bad(e.message)); process.exitCode = 1; }
}
