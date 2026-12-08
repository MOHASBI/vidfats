'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// vidfats-d's internet helper. The daemon is root, and the uplink lets root out nowhere, so everything
// that talks to the internet runs here, as the daemon's own fetch uid (env {}, cwd /):
//
//   hlsfetch.js fetch          one JSON on stdin: {url, dir, maxHeight, title, lease}
//       pulls an HLS stream into dir: video.h264 (Annex-B; .part while running), index.bin (MGYI) and
//       audio.m4a, and prints one JSON event a line: plan, progress, done | error (then exit 1)
//   hlsfetch.js serve          JSON lines on stdin: {n, op: 'json' | 'thumb', url, w, h, lease}
//       answers each on stdout: {n, status, body} | {n, w, h, rgba} | {n, error}
//   hlsfetch.js probe <url>    what the address offers and what would be played; downloads one segment
//
// No ffmpeg: the head unit has none. H.264 and AAC are taken out of the segments as they are (MPEG-TS,
// fragmented MP4, packed AAC; AES-128 with a plain key). The address and its tokens come on stdin, never
// argv or env (ps shows those). Node 8: no ?. / ??, no BigInt.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const hls = require('./hls');
const dm = require('./demux');
const m4a = require('./m4a');
const net = require('./get');
const sources = require('./sources');

const unplayable = dm.unplayable;
const FPS = [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [50, 1], [60000, 1001], [60, 1]];

// ---------------------------------------------------------------- what viddec and the player read

// a picture playback can start at. MP4 says so itself; in MPEG-TS it is an IDR, or (an open GOP) the
// picture that comes with an SPS
function isKey(f, info) { return f.key === undefined ? info.idr || (!!info.sps && info.slice) : !!f.key; }

function Sink(dir, title) {
    this.dir = dir;
    this.title = title || '';
    this.vfd = fs.openSync(path.join(dir, 'video.h264.part'), 'w', 0o644);
    this.ifd = fs.openSync(path.join(dir, 'index.bin'), 'w', 0o644);
    this.afd = null;
    this.mode = 'muxed';      // 'muxed' | 'separate' (the audio is another playlist, read first) | 'none'
    this.head = null;         // {w, h, num, den} once the index header is written
    this.count = 0;
    this.pos = 0;
    this.maxMs = 0;
    this.wait = [];           // access units held until the header and their time base are known
    this.vbuf = [];
    this.ibuf = [];
    this.abuf = [];
    this.audio = { stsd: null, timescale: 0, sizes: [], runs: [], ticks: 0, key: null };
    // a stretch of the stream with one clock: its time `ms` on the audio's clock lies at `base` (90 kHz).
    // The audio is the clock the car plays by, so a picture's time is counted from the audio's first frame
    this.era = null;
    this.eras = [];           // 'separate': one per stretch of the audio playlist
    this.eraAt = 0;
    this.audioNew = true;
}
Sink.prototype.audioMs = function () { return this.audio.timescale ? this.audio.ticks * 1000 / this.audio.timescale : 0; };
Sink.prototype.onAudio = function (frame, pts, cfg) {
    const a = this.audio;
    const key = cfg.stsd ? cfg.stsd.toString('hex') : cfg.objectType + '/' + cfg.sfi + '/' + cfg.channels;
    if (a.key === null) {
        a.key = key;
        a.stsd = cfg.stsd || m4a.stsdAac(cfg);
        a.timescale = cfg.stsd ? cfg.timescale : cfg.rate;
        this.afd = fs.openSync(path.join(this.dir, 'audio.raw.part'), 'w', 0o644);
    } else if (key !== a.key) throw unplayable('The sound format changes partway through this stream.');
    if (this.mode === 'separate') {
        if (this.audioNew) { this.eras.push({ base: pts, ms: this.audioMs() }); this.audioNew = false; }
    } else if (!this.era) this.era = { base: pts, ms: this.audioMs() };
    const dur = cfg.stsd ? cfg.dur : 1024;
    const last = a.runs[a.runs.length - 1];
    if (last && last[1] === dur) last[0]++; else a.runs.push([1, dur]);
    a.ticks += dur;
    a.sizes.push(frame.length);
    this.abuf.push(frame);
};
Sink.prototype.onVideo = function (au, pts, key) {
    this.wait.push({ au: au, pts: pts, key: key });
    if (this.head && this.era) this.drain(false);
};
Sink.prototype.start = function (final) {
    // the first picture must be one a decoder can start at: a keyframe that carries its SPS
    let info = null;
    while (this.wait.length) {
        const f = this.wait[0];
        info = dm.auInfo(f.au);
        if (isKey(f, info) && info.sps) break;
        this.wait.shift();
        info = null;
    }
    if (!info || (this.wait.length < 24 && !final)) return false;
    const s = dm.spsInfo(info.sps);
    if (s.depth > 8) throw unplayable('This stream is ' + s.depth + '-bit H.264, which the head unit cannot decode.');
    if (s.w > 2048 || s.h > 2048 || s.w < 16 || s.h < 16) throw unplayable('This stream is ' + s.w + 'x' + s.h + ', which the decoder cannot take.');
    const ts = this.wait.slice(0, 48).map((f) => f.pts).sort((a, b) => a - b);
    const ds = [];
    for (let i = 1; i < ts.length; i++) if (ts[i] > ts[i - 1]) ds.push(ts[i] - ts[i - 1]);
    ds.sort((a, b) => a - b);
    const fps = ds.length ? 90000 / ds[ds.length >> 1] : 25;
    let rate = FPS.filter((r) => Math.abs(r[0] / r[1] - fps) / fps < 0.005)[0];
    if (!rate) rate = [Math.max(1, Math.min(65535, Math.round(fps * 1000))), 1000];
    this.head = { w: s.w, h: s.h, num: rate[0], den: rate[1], frameMs: 1000 / fps };
    const h = Buffer.alloc(32);
    h.write('MGYI', 0, 'latin1');
    h.writeUInt16LE(1, 4); h.writeUInt16LE(s.w, 6); h.writeUInt16LE(s.h, 8); h.writeUInt16LE(rate[0], 10); h.writeUInt16LE(rate[1], 12);
    fs.writeSync(this.ifd, h, 0, 32, 0);
    return true;
};
Sink.prototype.drain = function (final) {
    if (!this.wait.length) return;
    if (!this.era) {
        // no sound to count from (or none came): the picture's own first time
        if (this.mode !== 'none' && !final && this.wait.length < 3000) return;
        this.era = { base: this.wait[0].pts, ms: this.count ? this.maxMs + this.head.frameMs : 0, own: true };
    }
    if (!this.head && !this.start(final)) return;
    if (this.era.own && !this.count) this.era.base = this.wait[0].pts;
    for (let i = 0; i < this.wait.length; i++) {
        const f = this.wait[i];
        const key = f.key === undefined ? isKey(f, dm.auInfo(f.au)) : f.key;
        const ms = Math.max(0, Math.round((f.pts - this.era.base) / 90 + this.era.ms));
        const rec = Buffer.alloc(17);
        rec.writeUInt32LE(ms >>> 0, 0);
        rec.writeUInt32LE(this.pos % 4294967296, 4);
        rec.writeUInt32LE(Math.floor(this.pos / 4294967296), 8);
        rec.writeUInt32LE(f.au.length, 12);
        rec[16] = key ? 1 : 0;
        this.vbuf.push(f.au);
        this.ibuf.push(rec);
        this.pos += f.au.length;
        this.count++;
        if (ms > this.maxMs) this.maxMs = ms;
    }
    this.wait = [];
};
// a break in the stream's clock (EXT-X-DISCONTINUITY) in the video or the audio playlist
Sink.prototype.discontinuity = function (role) {
    if (role === 'audio') { this.audioNew = true; return; }
    this.drain(true);
    if (this.mode === 'separate') { this.eraAt++; this.era = this.eras[this.eraAt] || this.era; }
    else this.era = null;
};
// the reader's order: the bytes, then their records, then the count
Sink.prototype.endSegment = function (final) {
    if (this.mode === 'separate' && !this.era && this.eras.length) this.era = this.eras[0];
    this.drain(!!final);
    if (this.vbuf.length) {
        fs.writeSync(this.vfd, Buffer.concat(this.vbuf));
        fs.writeSync(this.ifd, Buffer.concat(this.ibuf), 0, this.ibuf.length * 17, 32 + (this.count - this.ibuf.length) * 17);
        const c = Buffer.alloc(4);
        c.writeUInt32LE(this.count, 0);
        fs.writeSync(this.ifd, c, 0, 4, 16);
        this.vbuf = [];
        this.ibuf = [];
    }
    if (this.abuf.length) {
        fs.writeSync(this.afd, Buffer.concat(this.abuf));
        this.abuf = [];
    }
};
Sink.prototype.finish = function () {
    this.endSegment(true);
    fs.closeSync(this.vfd);
    fs.closeSync(this.ifd);
    if (!this.count) throw new Error('the stream had no video frames');
    let audioMs = 0;
    if (this.afd !== null) {
        fs.closeSync(this.afd);
        const raw = path.join(this.dir, 'audio.raw.part'), tmp = path.join(this.dir, 'audio.m4a.part');
        audioMs = m4a.write(raw, tmp, this.audio, this.title);
        fs.renameSync(tmp, path.join(this.dir, 'audio.m4a'));
        fs.unlinkSync(raw);
    }
    // last: under its final name the video is complete (viddec's eof)
    fs.renameSync(path.join(this.dir, 'video.h264.part'), path.join(this.dir, 'video.h264'));
    return { frames: this.count, ms: this.maxMs, audioMs: audioMs, w: this.head.w, h: this.head.h, fps: this.head.num / this.head.den, bytes: this.pos };
};

// ---------------------------------------------------------------- the stream

function check(pl, what) {
    if (!pl.segments.length) throw new Error('the ' + what + ' playlist lists no segments');
    if (!pl.endlist) throw unplayable('Live streams cannot be played yet.');
    pl.segments.forEach((s) => {
        if (s.key && (s.key.method !== 'AES-128' || s.key.format !== 'identity' || !s.key.url)) throw unplayable('This stream is copy-protected (' + pl.encrypted + ') and cannot be played.');
    });
}

function freeKiB(dir) {
    try {
        const r = cp.spawnSync('/bin/df', ['-Pk', dir], { encoding: 'utf8', timeout: 5000 });
        const f = String(r.stdout || '').trim().split('\n').pop().split(/\s+/);
        const n = Number(f[3]);
        return n > 0 || f[3] === '0' ? n : null;
    } catch (e) { return null; }
}

// One playlist's segments, in order, a few downloads ahead. role: 'video' (with the sound inside unless
// it is its own playlist) or 'audio'.
function Reader(pl, role, sink, o) {
    this.pl = pl;
    this.role = role;
    this.sink = sink;
    this.o = o;
    this.keys = {};
    this.maps = {};
    this.demux = null;
    this.kind = null;
    this.map = null;
    const wantAudio = role === 'audio' || sink.mode !== 'separate';
    this.h = {
        video: (au, pts, key) => { if (role === 'video') sink.onVideo(au, pts, key); },
        audio: (frame, pts, cfg) => { if (wantAudio) sink.onAudio(frame, pts, cfg); }
    };
    this.opts = { audio: wantAudio };
}
Reader.prototype.body = async function (u, range, maxBytes) {
    const r = await net.fetchBody(u, { lookup: this.o.lookup, timeoutMs: 60000, maxBytes: maxBytes, range: range }, 4);
    return range && r.status === 200 ? r.body.slice(range.offset, range.offset + range.length) : r.body;
};
Reader.prototype.once = function (cache, key, make) {
    if (!cache[key]) cache[key] = make();
    return cache[key];
};
Reader.prototype.load = async function (seg) {
    let data = await this.body(seg.url, seg.range, 96 << 20);
    if (seg.key) {
        const key = await this.once(this.keys, seg.key.url, () => this.body(seg.key.url, null, 4096));
        if (key.length !== 16) throw new Error('the stream\'s key is not 16 bytes');
        let iv = Buffer.alloc(16);
        if (seg.key.iv) {
            const hex = seg.key.iv.replace(/^0x/i, '');
            iv = Buffer.from(('0'.repeat(32) + hex).slice(-32), 'hex');
        } else iv.writeUInt32BE(seg.seq >>> 0, 12);
        const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
        data = Buffer.concat([d.update(data), d.final()]);
    }
    return data;
};
Reader.prototype.segment = async function (data, seg, i) {
    if (seg.discontinuity && i > 0) {
        if (this.demux) this.demux.flush();
        this.sink.discontinuity(this.role);
        this.demux = null;
    }
    const kind = dm.container(data, !!seg.map);
    if (!kind) throw new Error('segment ' + (i + 1) + ' is not MPEG-TS, MP4 or AAC (a web page or an error text?)');
    if (!this.demux || kind !== this.kind) {
        this.kind = kind;
        this.map = null;
        this.demux = kind === 'ts' ? new dm.TsDemux(this.h, this.opts) : kind === 'mp4' ? new dm.Fmp4(this.h, this.opts) : new dm.PackedAac(this.h);
    }
    if (kind === 'mp4') {
        if (!seg.map) throw new Error('the playlist names no init segment (EXT-X-MAP) for its MP4 segments');
        const id = seg.map.url + (seg.map.range ? '#' + seg.map.range.offset + '+' + seg.map.range.length : '');
        if (id !== this.map) {
            this.demux.init(await this.once(this.maps, id, () => this.body(seg.map.url, seg.map.range, 4 << 20)));
            this.map = id;
        }
    }
    this.demux.push(data);
    this.demux.flush();
    if (this.role === 'video' && this.sink.mode === 'muxed' && this.demux.hasAudio === false) this.sink.mode = 'none';
    this.sink.endSegment(false);
};
Reader.prototype.run = async function (limit, onDone) {
    const segs = limit ? this.pl.segments.slice(0, limit) : this.pl.segments, jobs = {};
    const ahead = (i) => {
        for (let j = i; j < Math.min(segs.length, i + 3); j++) {
            if (!jobs[j]) { jobs[j] = this.load(segs[j]); jobs[j].catch(() => {}); }
        }
    };
    for (let i = 0; i < segs.length; i++) {
        ahead(i);
        const data = await jobs[i];
        delete jobs[i];
        await this.segment(data, segs[i], i);
        onDone(segs[i]);
    }
};

// q: {url, dir, maxHeight, title, lease, limit}; emit(event)
async function fetchStream(q, emit) {
    const lookup = net.lookupFor(q.lease);
    const text = async (u) => {
        const r = await net.fetchBody(u, { lookup: lookup, timeoutMs: 15000, maxBytes: 4 << 20 }, 3);
        return { text: r.body.toString('utf8'), url: r.url };
    };
    let url = q.url;
    if (!url && q.source) url = await sources.resolve(q.source, lookup, emit);
    if (!url) throw new Error('no stream address');
    let r = await text(url);
    const kind = hls.kind(r.text);
    if (kind === 'html') throw unplayable('The stream address answered with a web page, not a video stream.');
    if (kind === 'dash') throw unplayable('This stream is MPEG-DASH. VidFats plays HLS only.');
    if (kind === 'unknown') throw unplayable('The stream address did not answer with an HLS playlist.');
    const plan = { ev: 'plan', audio: 'muxed' };
    let video = null, audio = null;
    if (kind === 'master') {
        const master = hls.parseMaster(r.text, r.url);
        if (!master.variants.length) throw new Error('the playlist lists no streams');
        plan.offered = master.variants.map((v) => (v.height ? v.height + 'p' : '?') + ' ' + (v.codecs.video || '?') + '+' + (v.codecs.audio || '?'));
        const pick = hls.choose(master, q.maxHeight);
        plan.w = pick.variant.width; plan.h = pick.variant.height; plan.kbps = Math.round(pick.variant.bandwidth / 1000);
        r = await text(pick.variant.url);
        video = hls.parseMedia(r.text, r.url);
        if (pick.audio) {
            r = await text(pick.audio.url);
            audio = hls.parseMedia(r.text, r.url);
            plan.audio = 'separate';
        }
    } else video = hls.parseMedia(r.text, r.url);
    check(video, 'video');
    if (audio) check(audio, 'audio');
    plan.seconds = Math.round(video.duration);
    plan.segments = video.segments.length + (audio ? audio.segments.length : 0);
    plan.encrypted = !!(video.encrypted || (audio && audio.encrypted));
    if (plan.kbps && !q.limit) {
        const free = freeKiB(q.dir), need = Math.ceil(plan.kbps * 1000 / 8 * video.duration * 1.15 / 1024);
        if (free !== null && free < need + 65536) throw unplayable('Not enough free space on the head unit: this title needs about ' + Math.ceil(need / 1024) + ' MB, ' + Math.floor(free / 1024) + ' MB are free.');
    }
    emit(plan);
    const sink = new Sink(q.dir, q.title);
    if (audio) sink.mode = 'separate';
    const total = (q.limit ? Math.min(q.limit, video.segments.length) : video.segments.length) + (audio ? (q.limit ? Math.min(q.limit, audio.segments.length) : audio.segments.length) : 0);
    let done = 0, said = -1;
    const tick = () => {
        done++;
        const pct = Math.min(99, Math.floor(100 * done / total));
        if (pct !== said) { said = pct; emit({ ev: 'progress', pct: pct, ms: sink.maxMs, bytes: sink.pos }); }
    };
    if (audio) await new Reader(audio, 'audio', sink, { lookup: lookup }).run(q.limit, tick);
    await new Reader(video, 'video', sink, { lookup: lookup }).run(q.limit, tick);
    const out = sink.finish();
    emit(Object.assign({ ev: 'done', audio: out.audioMs > 0 }, out));
    return out;
}

// ---------------------------------------------------------------- serve: TMDB's JSON and posters

function thumb(jpeg, w, h) {
    const pic = require('./vendor/jpeg-js/decoder.js')(jpeg, { useTArray: true, maxMemoryUsageInMB: 64 });
    const out = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
        const sy = Math.min(pic.height - 1, (y * pic.height / h) | 0);
        for (let x = 0; x < w; x++) {
            const si = (sy * pic.width + Math.min(pic.width - 1, (x * pic.width / w) | 0)) * 4, di = (y * w + x) * 4;
            out[di] = pic.data[si]; out[di + 1] = pic.data[si + 1]; out[di + 2] = pic.data[si + 2]; out[di + 3] = 255;
        }
    }
    return out;
}

async function answer(q) {
    const lookup = net.lookupFor(q.lease);
    if (q.op === 'json') {
        const r = await net.get(q.url, { lookup: lookup, timeoutMs: q.timeoutMs || 15000, maxBytes: 8 << 20, headers: { Accept: 'application/json' } });
        return { status: r.status, body: r.body.toString('utf8') };
    }
    if (q.op === 'thumb') {
        const w = Math.max(16, Math.min(640, q.w | 0)), h = Math.max(16, Math.min(640, q.h | 0));
        const r = await net.fetchBody(q.url, { lookup: lookup, timeoutMs: q.timeoutMs || 12000, maxBytes: 2 << 20 }, 1);
        if (r.body[0] !== 0xff || r.body[1] !== 0xd8) throw new Error('not a JPEG');
        return { w: w, h: h, rgba: thumb(r.body, w, h).toString('base64') };
    }
    throw new Error('unknown op');
}

function serve() {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            let q = null;
            try { q = JSON.parse(line); } catch (e) { continue; }
            answer(q).then((a) => Object.assign({ n: q.n }, a), (e) => ({ n: q.n, error: e.message }))
                .then((a) => process.stdout.write(JSON.stringify(a) + '\n'));
        }
    });
    process.stdin.on('end', () => process.exit(0));
}

function readStdin() {
    return new Promise((resolve) => {
        let s = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (d) => { s += d; });
        process.stdin.on('end', () => resolve(s));
    });
}

async function main(argv) {
    process.umask(0o022);
    process.stdout.on('error', () => process.exit(0));   // the daemon went away: nobody is listening
    const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
    // exits at once: downloads still running for later segments must not keep it alive
    const fail = (e) => {
        const line = JSON.stringify({ ev: 'error', msg: e && e.message ? e.message : String(e), unplayable: !!(e && e.unplayable) }) + '\n';
        process.stdout.write(line, () => process.exit(1));
    };
    if (argv[0] === 'serve') return serve();
    if (argv[0] === 'fetch') {
        let q;
        try { q = JSON.parse(await readStdin()); } catch (e) { return fail(new Error('bad request')); }
        return fetchStream(q, say).catch(fail);
    }
    if (argv[0] === 'probe' && argv[1]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidfats-probe-'));
        const clean = () => { try { fs.readdirSync(dir).forEach((f) => fs.unlinkSync(path.join(dir, f))); fs.rmdirSync(dir); } catch (e) { /* left in tmp */ } };
        return fetchStream({ url: argv[1], dir: dir, maxHeight: Number(argv[2]) || 1080, limit: 1 }, say).then(clean, (e) => { clean(); fail(e); });
    }
    process.stderr.write('usage: hlsfetch.js fetch | serve | probe <https address of an .m3u8> [max height]\n');
    process.exitCode = 2;
    return undefined;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { Sink, fetchStream, thumb };
