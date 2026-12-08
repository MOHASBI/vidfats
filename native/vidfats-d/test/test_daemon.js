'use strict';
// node test/test_daemon.js: the daemon over its control socket, as the app drives it. The internet
// helper is the real one (a child process), the stream an HLS one ffmpeg makes here and a local server
// serves, viddec a stand-in that writes down what it is told. Nothing is played aloud.
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
process.env.VIDFATS_SILENT = '1';
delete process.env.TMDB_API_KEY;
delete process.env.VIDFATS_STREAM_TEMPLATE;
const { Daemon, streamFor, mediaUrlOk, loadConfig, VERSION } = require('../vfd');
const { VN_SECRET } = require('../sources');
const crypto = require('crypto');

const WORK = path.join(__dirname, 'work', 'daemon');
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- pure parts
assert.strictEqual(streamFor('550', 'movie', '', 'https://cdn.example/hls/{type}/{id}/index.m3u8'), 'https://cdn.example/hls/movie/550/index.m3u8');
assert.strictEqual(streamFor('1399', 'tv', '', 'https://cdn.example/hls/{type}/{id}/{season}/{episode}.m3u8', 2, 10), 'https://cdn.example/hls/tv/1399/2/10.m3u8');
assert.strictEqual(streamFor('550', 'movie', '', 'https://cdn.example/fixed.m3u8'), 'https://cdn.example/fixed.m3u8', 'an address with nothing to fill in');
assert.strictEqual(mediaUrlOk('https://cdn.example/hls/movie/550/index.m3u8'), true);
assert.strictEqual(mediaUrlOk('http://cdn.example/a.m3u8'), false);
assert.strictEqual(mediaUrlOk('http://127.0.0.1:8080/a.m3u8'), false);
assert.strictEqual(mediaUrlOk('http://127.0.0.1:8080/a.m3u8', true), true);
assert.strictEqual(mediaUrlOk('https://cdn.example/a.m3u8\n'), false);
assert.strictEqual(mediaUrlOk('file:///tmp/a.m3u8'), false);
assert.strictEqual(VERSION, JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'component.json'), 'utf8')).version, 'VERSION is component.json\'s');

async function main() {
    rmrf(WORK); mkdirp(WORK);
    // settings: the first file that exists, the shipped one after the owner's
    const own = path.join(WORK, 'config.json'), shipped = path.join(__dirname, '..', 'config.json');
    assert.deepStrictEqual(loadConfig({ configFiles: [own, shipped] }), { tmdbKey: '', keyFrom: '', stream: '', streamTv: '', sources: ['vixsrc', 'vidnest'], maxHeight: 1080 }, 'the shipped config.json sets the sources only');
    fs.writeFileSync(own, JSON.stringify({ tmdbKey: ' k ', stream: 'https://h.example/{type}/{id}.m3u8', streamTv: ' https://h.example/tv/{id}/{season}/{episode}.m3u8', maxHeight: 720 }));
    assert.deepStrictEqual(loadConfig({ configFiles: [own, shipped] }), { tmdbKey: 'k', keyFrom: 'file', stream: 'https://h.example/{type}/{id}.m3u8', streamTv: 'https://h.example/tv/{id}/{season}/{episode}.m3u8', sources: ['vixsrc', 'vidnest'], maxHeight: 720 });
    fs.writeFileSync(own, JSON.stringify({ sources: false, maxHeight: 1080 }));
    assert.strictEqual(loadConfig({ configFiles: [own, shipped] }).sources.length, 0, 'sources: false turns the sources off');
    fs.writeFileSync(own, JSON.stringify({ tmdbKey: ' k ', stream: 'https://h.example/{type}/{id}.m3u8', streamTv: ' https://h.example/tv/{id}/{season}/{episode}.m3u8', maxHeight: 720 }));

    // a 6 s stream: made here, or (no ffmpeg: the Node 8 run) the one test_fetch.js kept
    let haveFf = cp.spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
    const fix = path.join(WORK, 'fix'), kept = path.join(__dirname, 'work', 'fetch', 'fix', 'ts');
    mkdirp(fix);
    if (haveFf) {
        const r = cp.spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
            '-t', '6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', 'index.m3u8'], { cwd: fix, encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
    } else if (fs.existsSync(path.join(kept, 'index.m3u8'))) {
        fs.readdirSync(kept).forEach((n) => fs.copyFileSync(path.join(kept, n), path.join(fix, n)));
        haveFf = true;
    }
    fs.writeFileSync(path.join(fix, 'list.json'), JSON.stringify({ results: [{ id: 550, title: 'Fight Club' }] }));
    fs.writeFileSync(path.join(fix, 'page.m3u8'), '<html><body>a player page</body></html>');
    // TMDB's stand-in under /3: one key it takes, one it refuses (401), one it fails on (500)
    const GOOD = '0123456789abcdef0123456789abcdef', BAD = 'ffffffffffffffffffffffffffffffff', DOWN = 'dddddddddddddddddddddddddddddddd';
    // the VidNest answer the way its page decrypts it: AES-256-GCM, the key SHA-256(nonce | the page's constant)
    const vnEncrypt = (obj, n) => {
        const key = crypto.createHash('sha256').update(n + '|' + VN_SECRET, 'utf8').digest();
        const iv = crypto.randomBytes(12);
        const c = crypto.createCipheriv('aes-256-gcm', key, iv);
        const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
        return JSON.stringify({ v: 2, d: Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), n: n });
    };
    const server = http.createServer((req, res) => {
        // the sources' stand-in: VixSRC's api and player page under /vix, VidNest's encrypted answer under /vn
        if (req.url.indexOf('/vix/api/movie/550') === 0) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ src: '/embed/171?token=a1' })); }
        if (req.url.indexOf('/vix/api/') === 0) { res.statusCode = 404; return res.end('{"error":"not found"}'); }
        if (req.url.indexOf('/vix/embed/') === 0) {
            if (!req.headers.origin) { res.statusCode = 403; return res.end('<html>Forbidden</html>'); }
            return res.end('<html><body><script>window.streams = [{"name":"Server1","active":true,"url":"' + at + '/index.m3u8?cf=1"}];' +
                'window.masterPlaylist = { params: { \'token\': \'tok123\', \'expires\': \'\' }, url: \'' + at + '/index.m3u8\' }</script></body></html>');
        }
        if (req.url.indexOf('/vn/movie/550') === 0) { res.setHeader('Content-Type', 'application/json'); return res.end(vnEncrypt({ streams: [{ url: at + '/index.m3u8', type: 'hls', videoFormat: '720p' }] }, 'n550')); }
        if (req.url.indexOf('/vn/') === 0) { res.statusCode = 404; return res.end('no'); }
        if (req.url.indexOf('/3/') === 0) {
            const key = (/[?&]api_key=([^&]*)/.exec(req.url) || [])[1];
            res.statusCode = key === GOOD ? 200 : key === DOWN ? 500 : 401;
            const p = req.url.split('?')[0];
            if (res.statusCode !== 200) return res.end('{"status_code":7}');
            if (p === '/3/movie/popular') return res.end(fs.readFileSync(path.join(fix, 'list.json')));
            // a show as TMDB lists one: the specials first, a season nothing was made of, numbers out of order
            if (p === '/3/tv/1399') {
                return res.end(JSON.stringify({ name: 'Game of Thrones', seasons: [
                    { season_number: 0, name: 'Specials', episode_count: 3, air_date: '2010-12-05' }, { season_number: 2, name: 'Season 2', episode_count: 10, air_date: '2012-04-01' },
                    { season_number: 1, name: 'Season 1', episode_count: 10, air_date: '2011-04-17' }, { season_number: 3, name: 'Season 3', episode_count: 0, air_date: null }] }));
            }
            if (p === '/3/tv/1399/season/1') {
                return res.end(JSON.stringify({ episodes: [{ episode_number: 2, name: 'The Kingsroad', runtime: 56, air_date: '2011-04-24' }, { episode_number: 1, name: 'Winter Is Coming', runtime: 62, air_date: '2011-04-17' },
                    { episode_number: 3, name: '', runtime: null, air_date: null }] }));
            }
            if (/^\/3\/tv\//.test(p)) { res.statusCode = 404; return res.end('{"status_code":34}'); }
            return res.end('{}');
        }
        const f = path.join(fix, req.url.split('?')[0]);
        if (f.indexOf(fix) !== 0 || !fs.existsSync(f)) { res.statusCode = 404; return res.end('no'); }
        return fs.createReadStream(f).pipe(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = 'http://127.0.0.1:' + server.address().port + '/';

    // viddec's stand-in: says ready, writes each stdin line to a file
    const fake = path.join(WORK, 'viddec');
    const told = path.join(WORK, 'viddec.told');
    fs.writeFileSync(fake, '#!/usr/bin/env node\nconst fs = require("fs");\nfs.appendFileSync(' + JSON.stringify(told) + ', "args " + process.argv.slice(2).join(" ") + "\\n");\n' +
        'console.log(JSON.stringify({ev: "ready", w: 640, h: 360, fps: 25}));\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (d) => fs.appendFileSync(' + JSON.stringify(told) + ', d));\nprocess.stdin.on("end", () => process.exit(0));\n');
    fs.chmodSync(fake, 0o755);

    const sock = path.join(WORK, 'ctl.sock');
    mkdirp(path.join(WORK, 'log'));
    const d = new Daemon({ apiKey: '', template: at + '{type}-{id}.m3u8', templateTv: at + 'tv-{id}-s{season}e{episode}.m3u8', work: path.join(WORK, 'work'), logDir: path.join(WORK, 'log'), stateDir: path.join(WORK, 'state'), viddec: fake, loopback: true, quiet: true, noSetuid: true, tmdbApi: at + '3' });
    const got = [];
    await new Promise((r) => d.listen(sock, r));
    assert.strictEqual(fs.statSync(sock).mode & 0o777, 0o600, 'ctl.sock is closed to other users from the start');
    const c = net.createConnection(sock);
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    });
    await new Promise((r) => c.on('connect', r));
    const send = (o) => c.write(JSON.stringify(o) + '\n');
    const until = async (what, test, ms) => {
        for (const end = Date.now() + (ms || 5000); Date.now() < end;) {
            const hit = got.filter(test)[0];
            if (hit) return hit;
            await sleep(20);
        }
        throw new Error('no ' + what + ' in: ' + got.map((m) => m.ev + (m.state ? ':' + m.state : '') + (m.msg ? ':' + m.msg : '')).join(' | '));
    };
    try {
        send({ cmd: 'hello' });
        const hello = await until('hello', (m) => m.ev === 'hello');
        assert.deepStrictEqual([hello.service, hello.tmdb, hello.stream, hello.internet, hello.rect], [VERSION, false, true, true, '1920x1080']);
        assert.deepStrictEqual(hello.caps, ['tmdb', 'hls', 'h264', 'aac', 'setkey', 'tv'], 'hello names only what the service does');
        assert.strictEqual(hello.keyFrom, '');
        send({ cmd: 'home' });
        await until('the missing-key error', (m) => m.ev === 'error' && /No TMDB key/.test(m.msg));
        send({ cmd: 'play', id: '550', url: 'http://insecure.example/a.m3u8' });
        await until('the https error', (m) => m.ev === 'error' && /not an https address/.test(m.msg));
        send({ cmd: 'play', id: 'abc' });
        await until('the id error', (m) => m.ev === 'error' && /numeric TMDB id/.test(m.msg));

        // the helper, as the daemon uses it for TMDB: a child process, the answer's text back
        const a = await d.ask({ op: 'json', url: at + 'list.json' });
        assert.deepStrictEqual([a.status, JSON.parse(a.body).results[0].title], [200, 'Fight Club']);
        const missing = await d.ask({ op: 'json', url: at + 'nothing.json' });
        assert.strictEqual(missing.status, 404);
        const plain = await d.ask({ op: 'json', url: 'http://example.com/x.json' }).then(() => 'answered', (e) => e.message);
        assert.ok(/not an https address/.test(plain), plain);

        // the TMDB key entered in the app: checked with TMDB, kept in state/settings.json, used at once
        const keyFile = path.join(WORK, 'state', 'settings.json');
        const setkey = async (key) => {
            got.length = 0;
            send({ cmd: 'setkey', key: key });
            const k = await until('the key answer', (m) => m.ev === 'key', 20000);
            const h = await until('the hello after it', (m) => m.ev === 'hello' && got.indexOf(m) > got.indexOf(k));
            assert.ok(!JSON.stringify(got).match(/[0-9a-f]{32}/), 'the key is not sent back');
            return { ok: k.ok, msg: k.msg, tmdb: h.tmdb, from: h.keyFrom };
        };
        let k = await setkey('abc123');
        assert.ok(!k.ok && /32 characters/.test(k.msg) && !k.tmdb, JSON.stringify(k));
        k = await setkey(BAD);
        assert.ok(!k.ok && /TMDB refused that key/.test(k.msg) && !k.tmdb, JSON.stringify(k));
        assert.ok(!fs.existsSync(keyFile), 'a refused key is not kept');
        k = await setkey(' ' + GOOD.slice(0, 16).toUpperCase() + ' ' + GOOD.slice(16) + '\n');   // as typed: spaces, capitals
        assert.deepStrictEqual(k, { ok: true, msg: 'TMDB accepted the key', tmdb: true, from: 'car' });
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(keyFile, 'utf8')), { tmdbKey: GOOD });
        assert.strictEqual(fs.statSync(keyFile).mode & 0o777, 0o600, 'the key file is its owner\'s alone');
        got.length = 0;
        send({ cmd: 'home' });
        const list = await until('the list, with the new key', (m) => m.ev === 'list' && m.which === 'home', 20000);
        assert.deepStrictEqual(list.items.map((i) => i.title), ['Fight Club']);
        // a show: its seasons (the specials last, none without episodes), then a season's episodes in order
        got.length = 0;
        send({ cmd: 'seasons', id: '1399' });
        const seasons = await until('the seasons', (m) => m.ev === 'seasons', 20000);
        assert.deepStrictEqual([seasons.id, seasons.title], ['1399', 'Game of Thrones']);
        assert.deepStrictEqual(seasons.items, [{ season: 1, title: 'Season 1', count: 10, year: '2011' }, { season: 2, title: 'Season 2', count: 10, year: '2012' }, { season: 0, title: 'Specials', count: 3, year: '2010' }]);
        send({ cmd: 'episodes', id: '1399', season: 1 });
        const eps = await until('the episodes', (m) => m.ev === 'episodes', 20000);
        assert.deepStrictEqual([eps.id, eps.season], ['1399', 1]);
        assert.deepStrictEqual(eps.items, [{ episode: 1, title: 'Winter Is Coming', runtime: 62, date: '2011-04-17' }, { episode: 2, title: 'The Kingsroad', runtime: 56, date: '2011-04-24' }, { episode: 3, title: 'Episode 3', runtime: null, date: '' }]);
        got.length = 0;
        send({ cmd: 'episodes', id: '1399', season: 9 });
        await until('a season TMDB does not have', (m) => m.ev === 'error' && /TMDB has nothing under that id/.test(m.msg), 20000);
        send({ cmd: 'episodes', id: '1399', season: '1/../2' });
        await until('a season that is no number', (m) => m.ev === 'error' && /needs a numeric TMDB id and a season/.test(m.msg));
        send({ cmd: 'play', id: '1399', type: 'tv', title: 'A show' });
        await until('a show without an episode', (m) => m.ev === 'error' && /Pick a season and an episode/.test(m.msg));
        // a restart finds it; it wins over config.json's
        const again = loadConfig({ configFiles: [own, shipped], stateDir: path.join(WORK, 'state') });
        assert.deepStrictEqual([again.tmdbKey, again.keyFrom], [GOOD, 'car']);
        k = await setkey(BAD);
        assert.ok(!k.ok && k.tmdb && k.from === 'car', 'a refused key leaves the saved one: ' + JSON.stringify(k));
        assert.strictEqual(JSON.parse(fs.readFileSync(keyFile, 'utf8')).tmdbKey, GOOD);
        k = await setkey(DOWN);
        assert.ok(k.ok && /not checked/.test(k.msg) && k.tmdb, 'a key that could not be checked is kept: ' + JSON.stringify(k));
        assert.strictEqual(JSON.parse(fs.readFileSync(keyFile, 'utf8')).tmdbKey, DOWN);
        k = await setkey('');
        assert.deepStrictEqual([k.ok, k.tmdb, k.from, fs.existsSync(keyFile)], [true, false, '', false], 'forgotten: ' + JSON.stringify(k));
        got.length = 0;
        send({ cmd: 'home' });
        await until('the missing-key error again', (m) => m.ev === 'error' && /No TMDB key/.test(m.msg));

        // an address that answers with a web page: the reason reaches the app, nothing is left behind
        got.length = 0;
        fs.copyFileSync(path.join(fix, 'page.m3u8'), path.join(fix, 'movie-7.m3u8'));
        send({ cmd: 'play', id: '7', type: 'movie', title: 'A page' });
        const refused = await until('the refusal', (m) => m.ev === 'state' && m.state === 'error', 10000);
        assert.ok(/web page, not a video stream/.test(refused.msg), refused.msg);

        if (haveFf) {
            got.length = 0;
            fs.copyFileSync(path.join(fix, 'index.m3u8'), path.join(fix, 'movie-550.m3u8'));
            send({ cmd: 'play', id: '550', type: 'movie', title: 'Fight Club', rect: '1280x720' });
            await until('preparing', (m) => m.ev === 'state' && m.state === 'preparing');
            await until('playing', (m) => m.ev === 'state' && m.state === 'playing', 20000);
            await until('ready', (m) => m.ev === 'ready' && m.w === 640);
            const play = path.join(WORK, 'work', 'play');
            assert.deepStrictEqual(fs.readdirSync(play).sort(), ['audio.m4a', 'index.bin', 'video.h264']);
            assert.strictEqual(fs.readFileSync(path.join(play, 'index.bin')).readUInt32LE(16), 150, '6 s at 25 fps');
            const time = await until('time', (m) => m.ev === 'time' && m.elapsed > 0 && m.total === 6000);
            assert.ok(time.elapsed < 6000);
            send({ cmd: 'pause' });
            await until('paused', (m) => m.ev === 'state' && m.state === 'paused');
            send({ cmd: 'seek', ms: 999999 });
            await until('the seek, held inside the title', (m) => m.ev === 'time' && m.elapsed === 5000);
            send({ cmd: 'resume' });
            await until('playing again', (m) => m.ev === 'state' && m.state === 'playing' && got.indexOf(m) > got.findIndex((x) => x.state === 'paused'));
            await sleep(450);
            send({ cmd: 'stop' });
            await until('idle', (m) => m.ev === 'state' && m.state === 'idle');
            await sleep(200);
            assert.ok(!fs.existsSync(play), 'the title\'s files are removed at stop');
            const lines = fs.readFileSync(told, 'utf8').split('\n');
            assert.strictEqual(lines[0], 'args --dir ' + play + ' --rect 1280x720');
            assert.ok(lines.some((l) => /^clock \d+ \d+$/.test(l)), 'viddec is given the clock');
            assert.ok(lines.indexOf('pause') > 0 && lines.indexOf('seek 5000') > lines.indexOf('pause') && lines.indexOf('resume') > lines.indexOf('seek 5000'), lines.join(' / '));
            assert.ok(lines.slice(lines.indexOf('resume')).some((l) => /^clock 5\d\d\d \d+$/.test(l)), 'the clock goes on from the seek');

            // an episode: the show's own address, with its season and episode
            got.length = 0;
            ['index.m3u8'].forEach((n) => fs.copyFileSync(path.join(fix, n), path.join(fix, 'tv-1399-s1e2.m3u8')));
            send({ cmd: 'play', id: '1399', type: 'tv', season: 1, episode: 2, title: 'Game of Thrones S1 E2: The Kingsroad' });
            const ep = await until('the episode playing', (m) => m.ev === 'state' && (m.state === 'playing' || m.state === 'error'), 20000);
            assert.deepStrictEqual([ep.state, ep.id, ep.title], ['playing', '1399', 'Game of Thrones S1 E2: The Kingsroad'], ep.msg);
            send({ cmd: 'stop' });
            await until('idle after the episode', (m) => m.ev === 'state' && m.state === 'idle');
            assert.ok(/play 1399 s1e2: fetched/.test(fs.readFileSync(path.join(WORK, 'log', 'vidfats-d.log'), 'utf8')), 'the log names the episode');

            // the app goes away mid-title: playback stops
            got.length = 0;
            send({ cmd: 'play', id: '550', type: 'movie', title: 'Fight Club' });
            await until('playing', (m) => m.ev === 'state' && m.state === 'playing', 20000);
            c.destroy();
            for (const end = Date.now() + 3000; Date.now() < end && d.state !== 'idle';) await sleep(20);
            assert.strictEqual(d.state, 'idle', 'stopped when the last client left');
            assert.ok(!fs.existsSync(play));

            // no stream address, but sources: the service finds the video's address from the id
            const d2 = new Daemon({ apiKey: '', template: '', templateTv: '', sources: ['vixsrc', 'vidnest'], srcBases: { vix: at + 'vix', vidnest: at + 'vn' }, work: path.join(WORK, 'work2'), logDir: path.join(WORK, 'log'), stateDir: path.join(WORK, 'state2'), viddec: fake, loopback: true, quiet: true, noSetuid: true, tmdbApi: at + '3' });
            const sock2 = path.join(WORK, 'ctl2.sock');
            await new Promise((r) => d2.listen(sock2, r));
            const c2 = net.createConnection(sock2);
            c2.setEncoding('utf8');
            let buf2 = '';
            const got2 = [];
            c2.on('data', (chunk) => { buf2 += chunk; let i; while ((i = buf2.indexOf('\n')) >= 0) { got2.push(JSON.parse(buf2.slice(0, i))); buf2 = buf2.slice(i + 1); } });
            await new Promise((r) => c2.on('connect', r));
            const send2 = (o) => c2.write(JSON.stringify(o) + '\n');
            const until2 = async (what, test, ms) => {
                for (const end = Date.now() + (ms || 5000); Date.now() < end;) {
                    const hit = got2.filter(test)[0];
                    if (hit) return hit;
                    await sleep(20);
                }
                throw new Error('no ' + what + ' in: ' + got2.map((m) => m.ev + (m.state ? ':' + m.state : '') + (m.msg ? ':' + m.msg : '')).join(' | '));
            };
            send2({ cmd: 'hello' });
            const hello2 = await until2('the second hello', (m) => m.ev === 'hello');
            assert.strictEqual(hello2.stream, true, 'the sources count as a stream address');
            send2({ cmd: 'play', id: '550', type: 'movie', title: 'Fight Club', year: '1999' });
            await until2('playing from a source', (m) => m.ev === 'state' && m.state === 'playing', 20000);
            assert.ok(!fs.existsSync(path.join(WORK, 'work2', 'play', 'index.bin')) || fs.statSync(path.join(WORK, 'work2', 'play', 'index.bin')).size > 32, 'the title was pulled');
            send2({ cmd: 'stop' });
            await until2('idle after the source', (m) => m.ev === 'state' && m.state === 'idle');
            c2.destroy();
            await d2.close();
            assert.ok(/play 550: vixsrc has the video/.test(fs.readFileSync(path.join(WORK, 'log', 'vidfats-d.log'), 'utf8')), 'the log names the source');
        } else console.log('  playback part skipped: no ffmpeg');
        const log = fs.readFileSync(path.join(WORK, 'log', 'vidfats-d.log'), 'utf8');
        assert.ok(!/127\.0\.0\.1:\d+\//.test(log), 'the stream address is not written to the log');
        assert.ok(!/[0-9a-f]{32}/.test(log), 'no key is written to the log');
        assert.ok(/TMDB key: entered in the app and saved, TMDB accepts it/.test(log) && /TMDB key: not saved: TMDB refused it/.test(log), log);
    } finally {
        c.destroy();
        server.close();
        await d.close();
    }
    rmrf(WORK);
    console.log('test_daemon ok');
}

main().catch((e) => { console.error(e); process.exit(1); });
