'use strict';
// node test/test_root.js, as root on Linux (a container; skipped anywhere else): the parts that only
// root on the head unit runs. A stand-in for the unit's files (MainApp's config and registry,
// /etc/passwd, the uplink's drop-ins) is made under test/work, then:
//   the fetch uid is the lowest free one above MainApp's app uid ranges, and the uplink is told;
//   the internet helper really runs as it, and what it fetches is its own, in a 0711 folder;
//   ctl.sock is the app's uid alone, and root's once the app is uninstalled.
// The stream is the one test_fetch.js keeps (VIDFATS_KEEP=1).
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
process.env.VIDFATS_SILENT = '1';
const { Daemon } = require('../vfd');

const WORK = path.join(__dirname, 'work', 'root');
const KEPT = path.join(__dirname, 'work', 'fetch', 'fix', 'ts');
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
function put(f, text) { mkdirp(path.dirname(f)); fs.writeFileSync(f, text); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uidOf = (pid) => Number(/^Uid:\s+(\d+)/m.exec(fs.readFileSync('/proc/' + pid + '/status', 'utf8'))[1]);

async function main() {
    if (process.platform !== 'linux' || process.getuid() !== 0) { console.log('test_root skipped: not root on Linux'); return; }
    if (!fs.existsSync(path.join(KEPT, 'index.m3u8'))) { console.log('test_root skipped: no kept stream (VIDFATS_KEEP=1 node test/test_fetch.js)'); return; }
    rmrf(WORK); mkdirp(WORK);
    fs.chmodSync(WORK, 0o755);
    // the unit, in small: app uids 20000..20099; 20100 is a user, 20101 another tool's internet uid
    put(path.join(WORK, 'mainapp', 'config', 'base.json'), JSON.stringify({ usableUidsAndGids: { min: 20000, max: 20099 }, mainAppUids: [12201] }));
    put(path.join(WORK, 'etc', 'passwd'), 'root:x:0:0::/root:/bin/sh\nsomeone:x:20100:20100::/:/bin/false\n');
    put(path.join(WORK, 'etc', 'group'), 'root:x:0:\n');
    put(path.join(WORK, 'opt', 'mgu-uplink', 'uids.d', 'other-tool'), '20101\n');
    const reg = path.join(WORK, 'oap', 'oap_12201', 'data', 'apps', 'vidfats.json');
    put(reg, JSON.stringify({ userId: 20005 }));
    put(path.join(path.dirname(reg), 'another.json'), JSON.stringify({ userId: 20006 }));
    [path.join(WORK, 'oap', 'oap_12201'), path.join(WORK, 'oap', 'oap_12201', 'data'), path.dirname(reg), reg].forEach((p) => fs.chownSync(p, 12201, 12201));

    const fix = path.join(WORK, 'fix');
    mkdirp(fix);
    fs.readdirSync(KEPT).forEach((n) => fs.copyFileSync(path.join(KEPT, n), path.join(fix, n)));
    fs.copyFileSync(path.join(fix, 'index.m3u8'), path.join(fix, 'movie-550.m3u8'));
    put(path.join(fix, 'list.json'), JSON.stringify({ ok: true }));
    const server = http.createServer((req, res) => {
        if (req.url.indexOf('/3/configuration') === 0) return res.end('{}');   // TMDB's stand-in: takes any key
        const f = path.join(fix, req.url.split('?')[0]);
        if (f.indexOf(fix) !== 0 || !fs.existsSync(f)) { res.statusCode = 404; return res.end('no'); }
        return fs.createReadStream(f).pipe(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = 'http://127.0.0.1:' + server.address().port + '/';
    const fake = path.join(WORK, 'viddec');
    put(fake, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ev: "ready", w: 640, h: 360, fps: 25}));\nprocess.stdin.on("data", () => {});\nprocess.stdin.on("end", () => process.exit(0));\n');
    fs.chmodSync(fake, 0o755);
    mkdirp(path.join(WORK, 'log'));

    const sock = path.join(WORK, 'ctl.sock');
    const d = new Daemon({
        apiKey: '', template: at + '{type}-{id}.m3u8', work: path.join(WORK, 'work'), logDir: path.join(WORK, 'log'), stateDir: path.join(WORK, 'state'),
        viddec: fake, loopback: true, quiet: true, noSetuid: false, tickMs: 100, sock: sock,
        mainapps: [{ root: path.join(WORK, 'mainapp'), hmi: 'HmiMain3D' }], etcDir: path.join(WORK, 'etc'), oapRoot: path.join(WORK, 'oap'), toolRoot: path.join(WORK, 'opt'),
        leaseFile: path.join(WORK, 'no-lease.json'), tmdbApi: at + '3'
    });
    const got = [];
    let c = null;
    try {
        d.start();
        for (const end = Date.now() + 3000; Date.now() < end && !(d.server && d.server.listening && d.sockUid !== undefined);) await sleep(20);
        // the fetch uid
        assert.strictEqual(d.fetchUid, 20102, 'the lowest free uid above the app ranges');
        assert.strictEqual(fs.readFileSync(path.join(WORK, 'state', 'internet-uids'), 'utf8'), '20102\n');
        assert.strictEqual(fs.readFileSync(path.join(WORK, 'opt', 'mgu-uplink', 'uids.d', 'vidfats-d'), 'utf8'), '20102\n', 'the uplink is told');
        assert.strictEqual(fs.statSync(path.join(WORK, 'state')).mode & 0o777, 0o700);
        // the socket
        let st = fs.statSync(sock);
        assert.deepStrictEqual([st.uid, st.gid, st.mode & 0o777], [20005, 0, 0o600], 'ctl.sock is the app\'s alone');
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(WORK, 'state', 'app-uid.json'), 'utf8')).uid, 20005);
        // the helper
        const a = await d.ask({ op: 'json', url: at + 'list.json' });
        assert.deepStrictEqual([a.status, a.body], [200, '{"ok":true}']);
        assert.strictEqual(uidOf(d.srv.pid), 20102, 'the helper runs as the fetch uid');
        // a title
        c = net.createConnection(sock);
        c.setEncoding('utf8');
        let buf = '';
        c.on('data', (chunk) => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
        await new Promise((r) => c.on('connect', r));
        c.write(JSON.stringify({ cmd: 'hello' }) + '\n' + JSON.stringify({ cmd: 'play', id: '550', type: 'movie', title: 'T' }) + '\n');
        for (const end = Date.now() + 20000; Date.now() < end && !got.some((m) => m.ev === 'state' && (m.state === 'playing' || m.state === 'error'));) await sleep(20);
        assert.ok(got.some((m) => m.ev === 'hello' && m.internet === true));
        assert.ok(got.some((m) => m.state === 'playing'), got.map((m) => m.ev + ':' + (m.state || '') + ':' + (m.msg || '')).join(' | '));
        const play = path.join(WORK, 'work', 'play');
        st = fs.statSync(play);
        assert.deepStrictEqual([st.uid, st.mode & 0o777], [20102, 0o711], 'the title\'s folder is the fetch uid\'s, not listable');
        assert.strictEqual(fs.statSync(path.join(WORK, 'work')).uid, 0);
        ['audio.m4a', 'index.bin', 'video.h264'].forEach((n) => {
            const s = fs.statSync(path.join(play, n));
            assert.deepStrictEqual([n, s.uid, s.mode & 0o777], [n, 20102, 0o644]);
        });
        c.write(JSON.stringify({ cmd: 'stop' }) + '\n');
        for (const end = Date.now() + 3000; Date.now() < end && fs.existsSync(play);) await sleep(20);
        assert.ok(!fs.existsSync(play), 'removed at stop');
        // the TMDB key entered in the app: root's file, which neither the app nor the fetch uid can read
        c.write(JSON.stringify({ cmd: 'setkey', key: '0123456789abcdef0123456789abcdef' }) + '\n');
        for (const end = Date.now() + 20000; Date.now() < end && !got.some((m) => m.ev === 'key');) await sleep(20);
        assert.deepStrictEqual(got.filter((m) => m.ev === 'key').map((m) => m.ok + ' ' + m.msg), ['true TMDB accepted the key']);
        st = fs.statSync(path.join(WORK, 'state', 'settings.json'));
        assert.deepStrictEqual([st.uid, st.gid, st.mode & 0o777], [0, 0, 0o600], 'the key file is root\'s alone');
        assert.strictEqual(fs.statSync(path.join(WORK, 'state')).mode & 0o777, 0o700);
        // the app uninstalled: its uid may be the next app's
        fs.unlinkSync(reg);
        for (const end = Date.now() + 3000; Date.now() < end && fs.statSync(sock).uid !== 0;) await sleep(20);
        st = fs.statSync(sock);
        assert.deepStrictEqual([st.uid, st.gid, st.mode & 0o777], [0, 0, 0o600], 'root only once the app is gone');
        // ... and installed again under another uid
        put(reg, JSON.stringify({ userId: 20042 }));
        fs.chownSync(reg, 12201, 12201);
        for (const end = Date.now() + 3000; Date.now() < end && fs.statSync(sock).uid !== 20042;) await sleep(20);
        assert.strictEqual(fs.statSync(sock).uid, 20042);
        // a registry an app planted (world-writable folder) is not believed: the owner stays
        fs.chmodSync(path.dirname(reg), 0o777);
        put(reg, JSON.stringify({ userId: 20077 }));
        await sleep(400);
        assert.strictEqual(fs.statSync(sock).uid, 20042, 'an untrusted registry changes nothing');
    } finally {
        if (c) c.destroy();
        server.close();
        await d.close();
    }
    rmrf(WORK);
    console.log('test_root ok on Node ' + process.version);
}

main().catch((e) => { console.error(e); process.exit(1); });
