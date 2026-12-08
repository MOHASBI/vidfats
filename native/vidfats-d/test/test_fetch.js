'use strict';
// node test/test_fetch.js: the fetcher against HLS streams ffmpeg makes here, served from 127.0.0.1.
// Each playable stream's index.bin is compared, record by record, with ffprobe's packets of the source
// (time counted from the first audio frame, keyframe flag) and with an independent access-unit splitter
// (RideTube's test/mgyi.py, when that checkout is beside this one); audio.m4a is decoded by ffmpeg.
// The unplayable ones must be refused with the reason. Skipped without ffmpeg.
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { fetchStream } = require('../hlsfetch');
const dm = require('../demux');

const WORK = path.join(__dirname, 'work', 'fetch');
const FIX = path.join(WORK, 'fix');
const MGYI = path.join(__dirname, '..', '..', '..', '..', 'mgu-apps', 'ridetube', 'native', 'jap-ridetube-d', 'test');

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
function ffprobe(args) {
    const r = cp.spawnSync('ffprobe', ['-v', 'error'].concat(args), { encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) throw new Error('ffprobe ' + args.join(' ') + ': ' + r.stderr);
    return r.stdout;
}

const SRC = ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6'];
const X264 = ['-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '25', '-bf', '2', '-sc_threshold', '0'];
const AAC = ['-c:a', 'aac', '-b:a', '96k', '-ac', '2'];
const HLS = ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod'];

function make() {
    const d = (n) => { const p = path.join(FIX, n); mkdirp(p); return p; };
    ffmpeg(SRC.concat(X264, AAC, HLS, ['index.m3u8']), d('ts'));
    ffmpeg(SRC.concat(X264, AAC, HLS, ['-hls_segment_type', 'fmp4', 'index.m3u8']), d('fmp4'));
    const aes = d('aes');
    fs.writeFileSync(path.join(aes, 'key.bin'), Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'));
    fs.writeFileSync(path.join(aes, 'keyinfo'), 'key.bin\n' + path.join(aes, 'key.bin') + '\n');
    ffmpeg(SRC.concat(X264, AAC, HLS, ['-hls_key_info_file', 'keyinfo', 'index.m3u8']), aes);
    // a master playlist: HEVC first and bigger, H.264 below it, the sound a playlist of its own
    const sep = d('sep');
    mkdirp(path.join(sep, 'video')); mkdirp(path.join(sep, 'audio')); mkdirp(path.join(sep, 'hevc'));
    ffmpeg(SRC.concat(X264, ['-an'], HLS, ['index.m3u8']), path.join(sep, 'video'));
    ffmpeg(SRC.concat(['-vn'], AAC, HLS, ['index.m3u8']), path.join(sep, 'audio'));
    fs.writeFileSync(path.join(sep, 'hevc', 'index.m3u8'), '#EXTM3U\n#EXT-X-ENDLIST\n');
    fs.writeFileSync(path.join(sep, 'master.m3u8'), [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.90,mp4a.40.2",AUDIO="a"',
        'hevc/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,FRAME-RATE=25.000,CODECS="avc1.64001e,mp4a.40.2",AUDIO="a"',
        'video/index.m3u8', ''].join('\n'));
    fs.writeFileSync(path.join(d('hevconly'), 'master.m3u8'), [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=3840x2160,CODECS="hvc1.2.4.L150.90,ec-3"',
        'a/index.m3u8', ''].join('\n'));
    // streams that do not say what they are: the segments must be looked at
    ffmpeg(SRC.concat(['-c:v', 'libx265', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p'], AAC, HLS, ['index.m3u8']), d('hevc'));
    ffmpeg(SRC.concat(X264, ['-c:a', 'ac3', '-b:a', '192k'], HLS, ['index.m3u8']), d('ac3'));
    ffmpeg(SRC.concat(['-c:v', 'libx264', '-profile:v', 'high10', '-pix_fmt', 'yuv420p10le', '-g', '25'], AAC, HLS, ['index.m3u8']), d('ten'));
    fs.writeFileSync(path.join(d('page'), 'index.m3u8'), '<!DOCTYPE html><html><body>player</body></html>');
    fs.writeFileSync(path.join(d('dash'), 'index.m3u8'), '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>');
    const live = fs.readFileSync(path.join(FIX, 'ts', 'index.m3u8'), 'utf8').replace('#EXT-X-ENDLIST', '').replace('#EXT-X-PLAYLIST-TYPE:VOD\n', '');
    fs.writeFileSync(path.join(d('live'), 'index.m3u8'), live);
}

// the source as ffprobe reads it: video packets in decode order, time counted from the first audio packet
function reference(videoSrc, audioSrc) {
    const rows = (src, sel) => ffprobe(['-select_streams', sel, '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', src])
        .trim().split('\n').map((l) => l.split(',')).filter((f) => f[0] && f[0] !== 'N/A');
    const a0 = Number(rows(audioSrc, 'a:0')[0][0]);
    return rows(videoSrc, 'v:0').map((f) => ({ ms: Math.round((Number(f[0]) - a0) * 1000), key: /K/.test(f[1]) ? 1 : 0 }));
}

function readIndex(dir) {
    const b = fs.readFileSync(path.join(dir, 'index.bin'));
    assert.strictEqual(b.toString('latin1', 0, 4), 'MGYI');
    assert.strictEqual(b.readUInt16LE(4), 1);
    const n = b.readUInt32LE(16);
    assert.strictEqual(b.length, 32 + n * 17, 'index length');
    const recs = [];
    for (let i = 0; i < n; i++) {
        const o = 32 + i * 17;
        recs.push({ ms: b.readUInt32LE(o), pos: b.readUInt32LE(o + 4) + b.readUInt32LE(o + 8) * 4294967296, size: b.readUInt32LE(o + 12), key: b[o + 16] });
    }
    return { w: b.readUInt16LE(6), h: b.readUInt16LE(8), num: b.readUInt16LE(10), den: b.readUInt16LE(12), recs: recs };
}

const FILES = ['audio.m4a', 'index.bin', 'video.h264'];
const sha = (f) => require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const EXPECTED = path.join(WORK, 'expected.json');
let expected = null;   // set: no ffmpeg here, the outputs are compared with those made where it is

async function playable(name, url, videoSrc, audioSrc) {
    const dir = path.join(WORK, (expected ? 'again-' : 'out-') + name);
    rmrf(dir); mkdirp(dir);
    const events = [];
    const out = await fetchStream({ url: url, dir: dir, maxHeight: 1080, title: 'Test ' + name, lease: path.join(WORK, 'no-lease.json') }, (e) => events.push(e));
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), FILES, name + ': files left');
    const sums = FILES.map((f) => sha(path.join(dir, f)));
    if (expected) {
        assert.deepStrictEqual(sums, expected[name], name + ': not byte for byte what the checked run wrote');
        console.log('  ' + name + ': the same three files, byte for byte');
        return events;
    }
    made[name] = sums;
    const ix = readIndex(dir), video = fs.readFileSync(path.join(dir, 'video.h264'));
    assert.deepStrictEqual([ix.w, ix.h, ix.num, ix.den], [640, 360, 25, 1], name + ': header');
    const ref = reference(videoSrc, audioSrc);
    assert.strictEqual(ix.recs.length, ref.length, name + ': frame count');
    assert.strictEqual(ix.recs.length, 150, name + ': 6 s at 25 fps');
    let pos = 0;
    ix.recs.forEach((r, i) => {
        assert.strictEqual(r.pos, pos, name + ': record ' + i + ' position');
        assert.ok(Math.abs(r.ms - Math.max(0, ref[i].ms)) <= 1, name + ': record ' + i + ' at ' + r.ms + ' ms, ffprobe says ' + ref[i].ms);
        assert.strictEqual(r.key, ref[i].key, name + ': record ' + i + ' key flag');
        if (r.key) assert.ok(dm.auInfo(video.slice(r.pos, r.pos + r.size)).sps, name + ': keyframe ' + i + ' has no SPS');
        pos += r.size;
    });
    assert.strictEqual(pos, video.length, name + ': sizes add up to the file');
    assert.strictEqual(ix.recs[0].key, 1);
    assert.ok(ix.recs.filter((r) => r.key).length >= 6, name + ': a keyframe a second');
    if (fs.existsSync(path.join(MGYI, 'mgyi.py'))) {
        const py = 'import sys, json; sys.path.insert(0, sys.argv[1]); import mgyi; print(json.dumps(mgyi.split_aus(open(sys.argv[2], "rb").read())))';
        const r = cp.spawnSync('python3', ['-c', py, MGYI, path.join(dir, 'video.h264')], { encoding: 'utf8', maxBuffer: 64 << 20 });
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(JSON.parse(r.stdout), ix.recs.map((x) => [x.pos, x.size]), name + ': each record is one access unit');
    }
    const frames = ffprobe(['-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames,width,height', '-of', 'csv=p=0', path.join(dir, 'video.h264')]).trim();
    assert.strictEqual(frames, '640,360,150', name + ': ffprobe decodes video.h264');
    const a = JSON.parse(ffprobe(['-show_entries', 'stream=codec_name,sample_rate,channels:format=duration:format_tags=title', '-of', 'json', path.join(dir, 'audio.m4a')]));
    assert.deepStrictEqual([a.streams[0].codec_name, a.streams[0].sample_rate, a.streams[0].channels], ['aac', '48000', 2], name + ': audio.m4a');
    assert.ok(Math.abs(Number(a.format.duration) - 6) < 0.1, name + ': audio lasts ' + a.format.duration + ' s');
    assert.strictEqual(a.format.tags.title, 'Test ' + name);
    const dec = cp.spawnSync('ffmpeg', ['-v', 'error', '-i', path.join(dir, 'audio.m4a'), '-f', 'null', '-'], { encoding: 'utf8' });
    assert.strictEqual(dec.status === 0 && dec.stderr.trim(), '', name + ': ffmpeg decodes audio.m4a cleanly: ' + dec.stderr);
    assert.ok(Math.abs(out.audioMs - 6000) < 100 && out.frames === 150);
    assert.ok(events[0].ev === 'plan' && events[events.length - 1].ev === 'done' && events.some((e) => e.ev === 'progress' && e.pct === 99), name + ': events');
    console.log('  ' + name + ': 150 frames, ' + video.length + ' bytes, audio ' + out.audioMs + ' ms, first picture at ' + ix.recs[0].ms + ' ms');
    return events;
}

async function refused(name, url, re) {
    const dir = path.join(WORK, 'out-' + name);
    rmrf(dir); mkdirp(dir);
    let err = null;
    try { await fetchStream({ url: url, dir: dir, maxHeight: 1080, lease: path.join(WORK, 'no-lease.json') }, () => {}); } catch (e) { err = e; }
    assert.ok(err, name + ': was not refused');
    assert.ok(re.test(err.message), name + ': refused with "' + err.message + '"');
    assert.strictEqual(err.unplayable, true, name + ': not marked unplayable');
    assert.ok(!fs.existsSync(path.join(dir, 'video.h264')), name + ': left a video.h264');
    console.log('  ' + name + ': ' + err.message);
}

const made = {};

async function main() {
    const ff = has('ffmpeg') && has('ffprobe');
    if (!ff) {
        // VIDFATS_KEEP=1 on a machine with ffmpeg leaves the streams and what was written from them
        try { expected = JSON.parse(fs.readFileSync(EXPECTED, 'utf8')); } catch (e) { console.log('test_fetch skipped: no ffmpeg'); return; }
    } else {
        rmrf(WORK); mkdirp(FIX);
        make();
    }
    const server = http.createServer((req, res) => {
        const f = path.join(FIX, decodeURIComponent(req.url.split('?')[0]));
        if (f.indexOf(FIX) !== 0 || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; return res.end('no'); }
        return fs.createReadStream(f).pipe(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = 'http://127.0.0.1:' + server.address().port + '/';
    try {
        const local = (n) => path.join(FIX, n, 'index.m3u8');
        await playable('ts', at + 'ts/index.m3u8', local('ts'), local('ts'));
        await playable('fmp4', at + 'fmp4/index.m3u8', local('fmp4'), local('fmp4'));
        await playable('aes', at + 'aes/index.m3u8', local('ts'), local('ts'));
        const ev = await playable('sep', at + 'sep/master.m3u8', path.join(FIX, 'sep', 'video', 'index.m3u8'), path.join(FIX, 'sep', 'audio', 'index.m3u8'));
        assert.deepStrictEqual([ev[0].w, ev[0].h, ev[0].audio], [640, 360, 'separate'], 'the H.264 variant under the HEVC one, its audio playlist');
        await refused('hevconly', at + 'hevconly/master.m3u8', /only as HEVC \(H\.265\)\. VidFats plays H\.264/);
        await refused('hevc', at + 'hevc/index.m3u8', /HEVC \(H\.265\) video/);
        await refused('ac3', at + 'ac3/index.m3u8', /sound is Dolby Digital \(AC-3\)/);
        await refused('ten', at + 'ten/index.m3u8', /10-bit H\.264/);
        await refused('page', at + 'page/index.m3u8', /web page/);
        await refused('dash', at + 'dash/index.m3u8', /MPEG-DASH/);
        await refused('live', at + 'live/index.m3u8', /Live streams/);
    } finally { server.close(); }
    if (expected) { console.log('test_fetch ok on Node ' + process.version + ' (compared with the run that had ffmpeg)'); return; }
    if (process.env.VIDFATS_KEEP === '1') fs.writeFileSync(EXPECTED, JSON.stringify(made));
    else rmrf(WORK);
    console.log('test_fetch ok on Node ' + process.version);
}

main().catch((e) => { console.error(e); process.exit(1); });
