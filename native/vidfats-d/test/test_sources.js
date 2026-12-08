'use strict';
// node test/test_sources.js: the video sources against a stand-in for VixSRC and VidNest on loopback,
// the same shapes the real ones answer with (the player page, the encrypted VidNest answer), and the
// whole fetch with a source in place of an address. Skipped without ffmpeg is the fetch part only.
const assert = require('assert');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { resolve, list, VN_SECRET } = require('../sources');
const { fetchStream } = require('../hlsfetch');

const WORK = path.join(__dirname, 'work', 'sources');
const FIX = path.join(WORK, 'fix');

function has(bin) { return cp.spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0; }
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
function ffmpeg(args, cwd) {
    const r = cp.spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y'].concat(args), { cwd: cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('ffmpeg ' + args.join(' ') + ': ' + r.stderr);
}

// the VidNest answer the way its page decrypts it: AES-256-GCM, the key SHA-256(nonce | the page's constant)
function vnEncrypt(obj, n) {
    const key = crypto.createHash('sha256').update(n + '|' + VN_SECRET, 'utf8').digest();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    const d = Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return JSON.stringify({ v: 2, d: d, n: n });
}

async function main() {
    rmrf(WORK); mkdirp(FIX);
    const ff = has('ffmpeg');
    const SRC = ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6'];
    if (ff) {
        const ts = path.join(FIX, 'ts'), ts2 = path.join(FIX, 'ts2');
        fs.mkdirSync(ts);
        ffmpeg(SRC.concat(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', 'index.m3u8']), ts);
        fs.mkdirSync(ts2);
        fs.copyFileSync(path.join(ts, 'index.m3u8'), path.join(ts2, 'index.m3u8'));
        fs.readdirSync(ts).forEach((n) => { if (n !== 'index.m3u8') fs.copyFileSync(path.join(ts, n), path.join(ts2, n)); });
    } else console.log('  (no ffmpeg: the fetch part is skipped)');

    const server = http.createServer((req, res) => {
        const u = req.url.split('?')[0];
        const body = (code, s, type) => { res.statusCode = code; if (type) res.setHeader('Content-Type', type); return res.end(s); };
        if (u === '/vix/api/movie/550') return body(200, JSON.stringify({ src: '/embed/171?token=a1' }), 'application/json');
        if (u === '/vix/api/tv/1399/1/2') return body(200, JSON.stringify({ src: '/embed/172?token=a2' }), 'application/json');
        if (u.indexOf('/vix/api/') === 0) return body(404, '{"error":"not found"}', 'application/json');
        if (u === '/vix/embed/171' || u === '/vix/embed/172') {
            if (!req.headers.origin) return body(403, '<html>Forbidden</html>');
            const at2 = 'http://127.0.0.1:' + server.address().port;
            const page = '<html><head><title>p</title></head><body><script>\n' +
                'window.streams = [{"name":"Server1","active":true,"url":"' + at2 + '/ts/index.m3u8?cf=1"},{"name":"Server2","active":false,"url":"' + at2 + '/ts/index.m3u8?cf=0"}];\n' +
                'window.masterPlaylist = {\n            params: {\n                \'token\': \'tok999\',\n                \'expires\': \'123\',\n                \'asn\': \'\',\n            },\n            url: \'' + at2 + '/ts/index.m3u8\',\n        }\n</script></body></html>';
            return body(200, page, 'text/html');
        }
        if (u === '/vn/movie/550' || u === '/vn/movie/999') return body(200, vnEncrypt({ streams: [
            { url: at + '/ts2/index.m3u8', type: 'hls', videoFormat: '720p' },
            { url: at + '/ts/index.m3u8', type: 'hls', videoFormat: '1080p' }] }, 'nonce-550'), 'application/json');
        if (u === '/vn/movie/997') return body(200, vnEncrypt({ error: 'Not found', success: false, status: 404 }, 'nonce-997'), 'application/json');
        if (u === '/vn/movie/998') return body(500, 'no', 'text/plain');
        const f = path.join(FIX, u);
        if (f.indexOf(FIX) !== 0 || !fs.existsSync(f)) { res.statusCode = 404; return res.end('no'); }
        return fs.createReadStream(f).pipe(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = 'http://127.0.0.1:' + server.address().port;
    const bases = { vix: at + '/vix', vidnest: at + '/vn' };
    const events = [];
    const q = (id, extra) => Object.assign({ id: String(id), type: 'movie', title: 'T' + id, year: '2000', list: ['vixsrc', 'vidnest'], bases: bases }, extra || {});
    try {
        // the names that are sources, in order, unknowns dropped, no one twice
        assert.deepStrictEqual(list(['vidnest', 'vixsrc', 'nope', 'vixsrc']), ['vidnest', 'vixsrc']);
        assert.deepStrictEqual(list([]), []);

        // VixSRC: the movie, the playlist address the player page gives, with its parameters
        let got = await resolve(q(550), undefined, (e) => events.push(e));
        assert.strictEqual(got, at + '/ts/index.m3u8?cf=1&token=tok999&expires=123&lang=en', got);
        assert.deepStrictEqual(events.map((e) => [e.name, !!e.error]), [['vixsrc', false]], JSON.stringify(events));

        // a show's episode: its own address, with season and episode
        events.length = 0;
        got = await resolve(q(1399, { type: 'tv', season: 1, episode: 2 }), undefined, (e) => events.push(e));
        assert.strictEqual(got, at + '/ts/index.m3u8?cf=1&token=tok999&expires=123&lang=en');

        // VixSRC has no 999: VidNest answers, encrypted, and the biggest HLS is the one
        events.length = 0;
        got = await resolve(q(999), undefined, (e) => events.push(e));
        assert.strictEqual(got, at + '/ts/index.m3u8', got);
        assert.deepStrictEqual(events.map((e) => [e.name, !!e.error]), [['vixsrc', true], ['vidnest', false]], JSON.stringify(events));
        assert.ok(events[0].error, 'the failure is said: ' + events[0].error);

        // VidNest says not found: its reason reaches the caller
        events.length = 0;
        got = await resolve(q(997, { list: ['vidnest'] }), undefined, (e) => events.push(e)).then(() => 'ok', (e) => e.message);
        assert.strictEqual(got, 'Not found');
        assert.strictEqual(events[0].error, 'Not found');

        // both without it: the refusal names nothing private
        got = await resolve(q(998), undefined, () => {}).then(() => 'ok', (e) => e.message);
        assert.strictEqual(got, 'No video source has this title right now');

        // no sources at all
        got = await resolve(q(550, { list: [] }), undefined, () => {}).then(() => 'ok', (e) => e.message);
        assert.strictEqual(got, 'no video source is set');

        if (ff) {
            // the whole fetch with a source in place of an address: the title's three files
            const dir = path.join(WORK, 'out');
            rmrf(dir); mkdirp(dir);
            const ev = [];
            const out = await fetchStream({
                url: '', dir: dir, maxHeight: 1080, title: 'Source test', lease: path.join(WORK, 'no-lease.json'),
                source: q(550)
            }, (e) => ev.push(e));
            assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['audio.m4a', 'index.bin', 'video.h264']);
            assert.strictEqual(out.frames, 150, '6 s at 25 fps');
            assert.ok(ev[0].ev === 'source' && ev[0].name === 'vixsrc' && !ev[0].error, JSON.stringify(ev.slice(0, 2)));
            assert.ok(ev.some((e) => e.ev === 'plan'), 'a plan was said');
            assert.ok(ev[ev.length - 1].ev === 'done', JSON.stringify(ev[ev.length - 1]));
            console.log('  fetch with a source: 150 frames from the VixSRC stand-in');
        } else {
            console.log('  fetch with a source: skipped (no ffmpeg)');
        }
    } finally { server.close(); }
    rmrf(WORK);
    console.log('test_sources ok on Node ' + process.version);
}

main().catch((e) => { console.error(e); process.exit(1); });
