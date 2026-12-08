'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// vidfats-d: the car side of VidFats. TMDB metadata, one HLS stream at a time pulled into the work
// folder (hlsfetch.js), viddec for the picture and BMW's MediaPlayer for the sound, whose clock paces
// the picture. The app talks JSON lines on /run/vidfats-d/ctl.sock.
//
// It runs as root (SOME/IP to the MediaPlayer), and root has no internet on the car: everything that
// goes out runs in hlsfetch.js as the daemon's own fetch uid (uids.js), with an empty environment.
// ctl.sock belongs to the app's uid alone. Node 8: no ?. / ??.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { Tmdb, posterUrl, THUMB_W, THUMB_H, KEY_RE } = require('./tmdb');
const { Audio, monoMs } = require('./audio');
const uids = require('./uids');
const sources = require('./sources');

const VERSION = '0.2.1';   // component.json's
const ID_RE = /^[0-9]{1,10}$/;
const TYPE_RE = /^(movie|tv)$/;
const RECT_RE = /^[0-9]{2,4}x[0-9]{2,4}$/;
const SEASON_RE = /^[0-9]{1,3}$/, EPISODE_RE = /^[0-9]{1,4}$/;
const SHM = '/dev/shm/mgu-video-vidfats';
const NODE22 = '/var/opt/jap-node22/current/bin/node';   // RideTube's newer Node, used when it is installed
const LOG_MAX = 1 << 20;

// the address of one title: {id} the TMDB id, {type} movie | tv, {season} and {episode} of a show's episode
function streamFor(id, type, explicit, template, season, episode) {
    if (explicit) return explicit;
    const t = template || '';
    if (!t) return '';
    const num = (v) => (v === undefined || v === null ? '' : String(v));
    return t.split('{id}').join(id).split('{type}').join(type || 'movie').split('{season}').join(num(season)).split('{episode}').join(num(episode));
}

// https only; loopback: plain http to this machine too (the tests' server)
function mediaUrlOk(url, loopback) {
    if (typeof url !== 'string' || url.length < 12 || url.length > 2000) return false;
    if (/\s/.test(url)) return false;
    if (loopback && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/\S*$/.test(url)) return true;
    return /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/\S*$/.test(url);
}

function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}

function defaults() {
    const env = process.env, here = __dirname;
    const onCar = fs.existsSync('/usr/lib/oap-mainapp') || fs.existsSync('/usr/lib/oap-mainapp21');
    const home = env.VIDFATS_HOME || (onCar ? '/var/opt/vidfats-d' : path.join(os.tmpdir(), 'vidfats-d'));
    const beside = path.join(here, '..', 'viddec', 'build', 'target', 'viddec');
    return Object.assign(uids.defaults(), {
        sock: env.VIDFATS_SOCKET || (onCar ? '/run/vidfats-d/ctl.sock' : path.join(os.tmpdir(), 'vidfats-d.sock')),
        sockGid: 12202,        // tm_oap_app
        appId: 'vidfats',      // the app's id in MainApp's registry: ctl.sock is that uid's
        workDir: env.VIDFATS_WORK || path.join(home, 'work'),
        stateDir: path.join(home, 'state'),
        logDir: path.join(home, 'log'),
        // the owner's settings: the first file that exists. /var/opt/vidfats-d/config.json survives updates
        configFiles: [path.join(home, 'config.json'), path.join(here, 'config.json')],
        helper: [fs.existsSync(NODE22) ? NODE22 : process.execPath, path.join(here, 'hlsfetch.js')],
        leaseFile: '/run/mgu-uplink/lease.json',
        viddec: env.VIDDEC || (fs.existsSync(beside) ? beside : '/var/opt/viddec/current/viddec'),
        noSetuid: process.getuid() !== 0,   // not root (a desk, the tests): no uid can be switched to
        loopback: false,
        tickMs: 5000,
        quiet: env.VIDFATS_QUIET === '1'
    });
}

// The TMDB key the driver entered in the app: state/settings.json, root's alone (0600 in a 0700 folder).
// It survives updates of the service and is never sent back over the socket or written to the log.
const keyFile = (o) => path.join(o.stateDir, 'settings.json');
function savedKey(o) {
    if (!o.stateDir) return '';
    const k = (uids.readJson(keyFile(o)) || {}).tmdbKey;
    return typeof k === 'string' && KEY_RE.test(k) ? k : '';
}

// {tmdbKey, keyFrom, stream, streamTv, sources, maxHeight}. streamTv: the address of a show's episode
// (none: stream's, for an address that takes both or a fixed one). sources: the video sources, in the
// order they are tried, when no stream address is set (false or []: no sources, the address is needed).
// The key: the environment (a desk, the tests), else the one entered in the app on this car, else
// config.json's. keyFrom: 'env' | 'car' | 'file' | ''.
function loadConfig(o) {
    let c = {};
    for (let i = 0; i < o.configFiles.length; i++) {
        const j = uids.readJson(o.configFiles[i]);
        if (j && typeof j === 'object') { c = j; break; }
    }
    const h = Number(c.maxHeight);
    const keys = [['env', process.env.TMDB_API_KEY], ['car', savedKey(o)], ['file', c.tmdbKey]]
        .map((k) => [k[0], String(k[1] || '').trim()]).filter((k) => k[1]);
    const given = Array.isArray(c.sources) ? c.sources : (c.sources === false || c.sources === null ? [] : ['vixsrc', 'vidnest']);
    return {
        tmdbKey: keys.length ? keys[0][1] : '',
        keyFrom: keys.length ? keys[0][0] : '',
        stream: String(process.env.VIDFATS_STREAM_TEMPLATE || c.stream || '').trim(),
        streamTv: String(c.streamTv || '').trim(),
        sources: sources.list(given),
        maxHeight: h >= 144 && h <= 1080 ? Math.floor(h) : 1080
    };
}

function Daemon(opts) {
    opts = opts || {};
    const o = this.opts = Object.assign(defaults(), opts);
    if (opts.work) o.workDir = opts.work;
    o.log = (m) => this.log(m);
    this.cfg = loadConfig(o);
    if (opts.apiKey !== undefined) { this.cfg.tmdbKey = opts.apiKey; this.cfg.keyFrom = opts.apiKey ? 'file' : ''; }
    if (opts.template !== undefined) this.cfg.stream = opts.template;
    if (opts.templateTv !== undefined) this.cfg.streamTv = opts.templateTv;
    if (opts.sources !== undefined) this.cfg.sources = sources.list(opts.sources);
    this.request = (url) => this.ask({ op: 'json', url: url });
    this.tmdb = new Tmdb(this.cfg.tmdbKey, this.request, o.tmdbApi);
    this.keyBusy = false;
    this.audio = new Audio((m) => this.log(m));
    this.clients = [];
    this.fetchUid = null;
    this.srv = null;          // the helper that answers TMDB requests, kept running
    this.asked = {};
    this.askN = 0;
    this.thumbs = {};         // poster path -> {w, h, rgba}
    this.thumbOrder = [];
    this.thumbQueue = [];
    this.thumbBusy = 0;
    this.gen = 0;
    this.fetch = null;
    this.dec = null;
    this.clockTimer = null;
    this.timers = [];
    this.state = 'idle';
    this.id = null;
    this.title = '';
    this.pct = 0;
    this.error = null;
    this.play_ = path.join(o.workDir, 'play');
}

Daemon.prototype.log = function (m) {
    const line = new Date().toISOString() + ' ' + m;
    try {
        const f = path.join(this.opts.logDir, 'vidfats-d.log');
        try { if (fs.statSync(f).size > LOG_MAX) fs.renameSync(f, f + '.1'); } catch (e) { /* none yet */ }
        fs.appendFileSync(f, line + '\n');
    } catch (e) { /* no log dir */ }
    if (!this.opts.quiet) console.error(line);
};

Daemon.prototype.broadcast = function (msg) {
    const line = JSON.stringify(msg) + '\n';
    this.clients.forEach((s) => { try { s.write(line); } catch (e) { /* dropped */ } });
};

Daemon.prototype.setState = function (state, extra) {
    this.state = state;
    const msg = Object.assign({ ev: 'state', state: state, pct: this.pct, id: this.id, title: this.title }, extra || {});
    if (state === 'error') msg.msg = this.error;
    this.broadcast(msg);
};

// ---------------------------------------------------------------- the internet helper

// the fetch uid (picked on first need; none: an error naming why, never a crash)
Daemon.prototype.uid = function () {
    if (this.opts.noSetuid) return null;
    if (this.fetchUid === null) {
        try { this.fetchUid = uids.pickFetchUid(this.opts); } catch (e) { this.log('internet uid: ' + e.message); }
    }
    if (this.fetchUid === null) throw new Error('No internet user could be set up on the car (see the service\'s log)');
    return this.fetchUid;
};

Daemon.prototype.spawnHelper = function (cmd) {
    const u = this.uid(), h = this.opts.helper;
    const ids = u === null ? {} : { uid: u, gid: u };
    return cp.spawn(h[0], h.slice(1).concat([cmd]), Object.assign(ids, { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe'] }));
};

function onLines(stream, fn) {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line.trim()) fn(line);
        }
    });
}

// one request to the serving helper -> its answer; q: {op, url, ...}
Daemon.prototype.ask = function (q) {
    return new Promise((resolve, reject) => {
        if (!this.srv) {
            let child;
            try { child = this.spawnHelper('serve'); } catch (e) { return reject(e); }
            this.srv = child;
            const gone = (why) => {
                if (this.srv === child) this.srv = null;
                Object.keys(this.asked).forEach((n) => { const a = this.asked[n]; if (a.child === child) { delete this.asked[n]; clearTimeout(a.timer); a.reject(new Error(why)); } });
            };
            child.on('error', (e) => gone('the internet helper did not start: ' + e.message));
            child.on('exit', () => gone('the internet helper stopped'));
            child.stdin.on('error', () => {});
            child.stderr.on('data', (d) => this.log('helper: ' + String(d).trim().slice(0, 300)));
            onLines(child.stdout, (line) => {
                let a = null;
                try { a = JSON.parse(line); } catch (e) { return; }
                const w = this.asked[a.n];
                if (!w) return;
                delete this.asked[a.n];
                clearTimeout(w.timer);
                if (a.error) w.reject(new Error(a.error)); else w.resolve(a);
            });
        }
        const n = ++this.askN, child = this.srv;
        const timer = setTimeout(() => { delete this.asked[n]; reject(new Error('timeout')); }, 25000);
        this.asked[n] = { resolve: resolve, reject: reject, timer: timer, child: child };
        try { child.stdin.write(JSON.stringify(Object.assign({ n: n, lease: this.opts.leaseFile }, q)) + '\n'); } catch (e) { delete this.asked[n]; clearTimeout(timer); reject(e); }
        return undefined;
    });
};

// ---------------------------------------------------------------- commands

Daemon.prototype.onLine = function (msg) {
    const cmd = msg && msg.cmd;
    if (cmd === 'hello') {
        let internet = true;
        try { this.uid(); } catch (e) { internet = false; }
        this.broadcast({
            ev: 'hello', service: VERSION, caps: ['tmdb', 'hls', 'h264', 'aac', 'setkey', 'tv'],
            tmdb: !!this.cfg.tmdbKey, keyFrom: this.cfg.keyFrom, stream: !!(this.cfg.stream || this.cfg.streamTv || this.cfg.sources.length), internet: internet,
            rect: '1920x1080', fps: 30, shm: SHM
        });
        return undefined;
    }
    if (cmd === 'status') {
        const s = this.audio.sample();
        this.broadcast({ ev: 'state', state: this.state, pct: this.pct, id: this.id, title: this.title });
        this.broadcast({ ev: 'time', elapsed: s.elapsed, total: s.total });
        return undefined;
    }
    if (cmd === 'home' || cmd === 'trending' || cmd === 'toprated') return this._list(cmd, msg.page);
    if (cmd === 'genres') return this._genres();
    if (cmd === 'genre') return this._genre(msg.id, msg.page);
    if (cmd === 'search') return this._search(msg.q, msg.page);
    if (cmd === 'seasons') return this._seasons(msg.id);
    if (cmd === 'episodes') return this._episodes(msg.id, msg.season);
    if (cmd === 'thumb') return this._thumb(msg.poster, msg.id);
    if (cmd === 'setkey') return this.setKey(msg.key);
    if (cmd === 'play') return this.play(msg);
    if (cmd === 'pause') return this.pause();
    if (cmd === 'resume') return this.resume();
    if (cmd === 'seek') return this.seek(msg.ms);
    if (cmd === 'stop') return this.stop();
    return this.broadcast({ ev: 'error', msg: 'unknown cmd ' + cmd });
};

Daemon.prototype._fail = function (e) {
    this.broadcast({ ev: 'error', msg: e && e.message ? e.message : String(e) });
};

Daemon.prototype._list = function (which, page) {
    this.tmdb.list(which, page).then((items) => this.broadcast({ ev: 'list', which: which, items: items })).catch((e) => this._fail(e));
};

Daemon.prototype._genres = function () {
    this.tmdb.genres().then((items) => this.broadcast({ ev: 'genres', items: items })).catch((e) => this._fail(e));
};

Daemon.prototype._genre = function (id, page) {
    if (!ID_RE.test(String(id || ''))) return this._fail(new Error('bad genre id'));
    return this.tmdb.discover(String(id), page).then((items) => this.broadcast({ ev: 'list', which: 'genre', genre: String(id), items: items })).catch((e) => this._fail(e));
};

Daemon.prototype._search = function (q, page) {
    q = String(q || '').trim();
    if (q.length < 2 || q.length > 80) return this._fail(new Error('search needs 2 to 80 characters'));
    return this.tmdb.search(q, page).then((items) => this.broadcast({ ev: 'list', which: 'search', q: q, items: items })).catch((e) => this._fail(e));
};

// a show's seasons, then one season's episodes: what the app lists before an episode can be played
Daemon.prototype._seasons = function (id) {
    id = String(id || '');
    if (!ID_RE.test(id)) return this._fail(new Error('seasons needs a numeric TMDB id'));
    return this.tmdb.seasons(id).then((r) => this.broadcast({ ev: 'seasons', id: id, title: r.title, items: r.items })).catch((e) => this._fail(e));
};
Daemon.prototype._episodes = function (id, season) {
    id = String(id || '');
    if (!ID_RE.test(id) || !SEASON_RE.test(String(season))) return this._fail(new Error('episodes needs a numeric TMDB id and a season'));
    return this.tmdb.episodes(id, Number(season)).then((items) => this.broadcast({ ev: 'episodes', id: id, season: Number(season), items: items })).catch((e) => this._fail(e));
};

// The TMDB key typed in the app ('' forgets it). TMDB is asked first: a key it refuses is not kept. One
// that could not be checked (no internet just now) is kept, so nobody types 32 characters twice. The
// answer is {ev: 'key', ok, msg} and a new hello; the key itself never goes back or into the log.
Daemon.prototype.setKey = function (key) {
    key = String(key === undefined || key === null ? '' : key).replace(/\s+/g, '').toLowerCase();
    const say = (ok, msg) => { this.broadcast({ ev: 'key', ok: ok, msg: msg }); this.onLine({ cmd: 'hello' }); };
    const keep = (k) => {
        const o = this.opts;
        if (!fs.existsSync(o.stateDir)) { uids.mkdirp(path.dirname(o.stateDir)); fs.mkdirSync(o.stateDir, 0o700); }
        if (k) { uids.writeIfChanged(keyFile(o), JSON.stringify({ tmdbKey: k }) + '\n', 0o600); fs.chmodSync(keyFile(o), 0o600); }
        else { try { fs.unlinkSync(keyFile(o)); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
        const c = loadConfig(o);
        this.cfg.tmdbKey = this.tmdb.key = c.tmdbKey;
        this.cfg.keyFrom = c.keyFrom;
    };
    if (this.keyBusy) return say(false, 'A key is being checked already');
    if (!key) {
        try { keep(''); } catch (e) { return say(false, 'The key could not be removed: ' + e.message); }
        this.log('TMDB key: the one entered in the app was removed');
        return say(true, this.cfg.tmdbKey ? 'Removed. The key in the service\'s config.json is used now.' : 'The key was removed');
    }
    if (!KEY_RE.test(key)) return say(false, 'A TMDB key has 32 characters: 0-9 and a-f');
    this.keyBusy = true;
    const clean = (m) => String(m).split(key).join('...');
    return new Tmdb(key, this.request, this.opts.tmdbApi).check()
        .then(() => '', (e) => { if (e.refused) throw e; return clean(e.message); })
        .then((unchecked) => {
            keep(key);
            this.log('TMDB key: entered in the app and saved' + (unchecked ? ' (not checked: ' + unchecked + ')' : ', TMDB accepts it'));
            say(true, unchecked ? 'Saved. TMDB could not be asked just now, so the key is not checked.' : 'TMDB accepted the key');
        })
        .catch((e) => {
            this.log('TMDB key: not saved: ' + (e.refused ? 'TMDB refused it' : clean(e.message)));
            say(false, e.refused ? 'TMDB refused that key. Check it and enter it again.' : 'The key could not be saved: ' + clean(e.message));
        })
        .then(() => { this.keyBusy = false; });
};

// posters: three at a time, the last 80 kept
Daemon.prototype._thumb = function (poster, id) {
    if (typeof poster !== 'string' || !/^\/[A-Za-z0-9._/-]{1,200}$/.test(poster) || poster.indexOf('..') >= 0) return;
    const send = (pic) => this.broadcast({ ev: 'thumb', id: String(id || poster), w: pic.w, h: pic.h, rgba: pic.rgba });
    if (this.thumbs[poster]) { send(this.thumbs[poster]); return; }
    if (this.thumbQueue.length > 200) this.thumbQueue.shift();
    this.thumbQueue.push({ poster: poster, send: send });
    this._thumbNext();
};
Daemon.prototype._thumbNext = function () {
    while (this.thumbBusy < 3 && this.thumbQueue.length) {
        const job = this.thumbQueue.shift();
        if (this.thumbs[job.poster]) { job.send(this.thumbs[job.poster]); continue; }
        this.thumbBusy++;
        this.ask({ op: 'thumb', url: posterUrl(job.poster), w: THUMB_W, h: THUMB_H }).then((a) => {
            const pic = { w: a.w, h: a.h, rgba: a.rgba };
            this.thumbs[job.poster] = pic;
            this.thumbOrder.push(job.poster);
            if (this.thumbOrder.length > 80) delete this.thumbs[this.thumbOrder.shift()];
            job.send(pic);
        }).catch(() => { /* a missing poster is an empty tile */ }).then(() => { this.thumbBusy--; this._thumbNext(); });
    }
};

// ---------------------------------------------------------------- playback

Daemon.prototype._killDec = function () {
    if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null; }
    if (this.dec) {
        try { this.dec.stdin.write('quit\n'); } catch (e) { /* closed */ }
        try { this.dec.kill('SIGTERM'); } catch (e) { /* gone */ }
        this.dec = null;
    }
};

Daemon.prototype._killFetch = function () {
    if (this.fetch) { try { this.fetch.kill('SIGKILL'); } catch (e) { /* gone */ } this.fetch = null; }
};

// The folder one title is pulled into. It is the fetch uid's (0711: BMW's media engine, a uid of its
// own, must pass through to open audio.m4a; nobody can list it), in root's work folder. A tree the fetch
// uid owns is emptied as that uid, so a symlink in it reaches nothing that uid could not touch already.
Daemon.prototype._rmPlay = function () {
    const p = this.play_;
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (!st.isDirectory() || st.uid === 0 || this.opts.noSetuid) { rmrf(p); return; }
    cp.spawnSync('/bin/rm', ['-rf', '--', p], { uid: st.uid, gid: st.uid, cwd: '/', env: {}, stdio: 'ignore', timeout: 30000 });
    try { fs.rmdirSync(p); } catch (e) { if (e.code !== 'ENOENT') this.log('rm ' + p + ': ' + e.message); }
};
Daemon.prototype._newPlay = function () {
    this._rmPlay();
    uids.mkdirp(this.opts.workDir);
    if (!this.opts.noSetuid) fs.chmodSync(this.opts.workDir, 0o711);
    fs.mkdirSync(this.play_, 0o711);
    if (!this.opts.noSetuid) { fs.chownSync(this.play_, this.uid(), this.uid()); fs.chmodSync(this.play_, 0o711); }
    return this.play_;
};

Daemon.prototype.stop = function () {
    this.gen++;
    this._killFetch();
    this._killDec();
    this.audio.stop().catch(() => {});
    try { this._rmPlay(); } catch (e) { this.log('stop: ' + e.message); }
    this.pct = 0;
    this.id = null;
    this.error = null;
    this.setState('idle');
    return Promise.resolve();
};

Daemon.prototype.pause = function () {
    if (this.state !== 'playing') return;
    this.audio.pause();
    if (this.dec) { try { this.dec.stdin.write('pause\n'); } catch (e) { /* closed */ } }
    this.setState('paused');
};

Daemon.prototype.resume = function () {
    if (this.state !== 'paused') return;
    this.audio.resume();
    if (this.dec) { try { this.dec.stdin.write('resume\n'); } catch (e) { /* closed */ } }
    this.setState('playing');
};

Daemon.prototype.seek = function (ms) {
    if (this.state !== 'playing' && this.state !== 'paused') return;
    const total = this.audio.total || this.totalMs || 0;
    let at = Math.max(0, Math.round(Number(ms) || 0));
    if (total) at = Math.min(at, Math.max(0, total - 1000));
    this.audio.seek(at);
    if (this.dec) { try { this.dec.stdin.write('seek ' + at + '\n'); } catch (e) { /* closed */ } }
    this.broadcast({ ev: 'time', elapsed: at, total: total });
};

Daemon.prototype._spawnDec = function (dir, rect) {
    const bin = this.opts.viddec;
    if (!fs.existsSync(bin)) throw new Error('The video decoder is not installed (' + bin + ')');
    const dec = cp.spawn(bin, ['--dir', dir, '--rect', rect], { stdio: ['pipe', 'pipe', 'pipe'] });
    dec.stdin.on('error', () => {});
    onLines(dec.stdout, (line) => {
        let ev = null;
        try { ev = JSON.parse(line); } catch (e) { return; }
        if (this.dec !== dec) return;
        if (ev.ev === 'ready') this.broadcast({ ev: 'ready', w: ev.w, h: ev.h, fps: ev.fps });
        else if (ev.ev === 'eof') this.setState('ended');
        else if (ev.ev === 'error') { this.error = ev.msg; this.setState('error'); }
    });
    dec.stderr.on('data', (d) => this.log('viddec: ' + String(d).trim().slice(0, 300)));
    dec.on('error', (e) => { if (this.dec === dec) { this.error = 'The video decoder did not start: ' + e.message; this.setState('error'); } });
    dec.on('exit', (code) => {
        if (this.dec === dec && code && (this.state === 'playing' || this.state === 'paused')) {
            this.error = 'The video decoder stopped (exit ' + code + ')';
            this.setState('error');
        }
    });
    this.dec = dec;
    this.clockTimer = setInterval(() => {
        if (this.dec !== dec || this.audio.paused || this.state !== 'playing') return;
        const s = this.audio.sample();
        try { dec.stdin.write('clock ' + s.elapsed + ' ' + s.mono + '\n'); } catch (e) { /* closed */ }
        this.broadcast({ ev: 'time', elapsed: s.elapsed + Math.max(0, monoMs() - s.mono), total: s.total || this.totalMs || 0 });
    }, 200);
};

Daemon.prototype.play = function (msg) {
    const id = String(msg.id || '');
    const type = TYPE_RE.test(msg.type) ? msg.type : 'movie';
    if (!ID_RE.test(id)) return this._fail(new Error('play needs a numeric TMDB id'));
    // a show is played one episode at a time
    const tv = type === 'tv' && !msg.url;
    if (tv && !(SEASON_RE.test(String(msg.season)) && EPISODE_RE.test(String(msg.episode)))) return this._fail(new Error('Pick a season and an episode of the show first'));
    const url = tv ? streamFor(id, type, '', this.cfg.streamTv || this.cfg.stream, Number(msg.season), Number(msg.episode)) : streamFor(id, type, msg.url, this.cfg.stream);
    // no address, but sources: the fetch finds the video's address from the title's id
    const bySource = !url && this.cfg.sources.length > 0;
    if (!bySource && !mediaUrlOk(url, this.opts.loopback)) {
        return this._fail(new Error(url
            ? 'The stream address is not an https address'
            : 'No stream address is set (stream in the service\'s config.json, with {id} and {type})'));
    }
    const what = id + (tv ? ' s' + Number(msg.season) + 'e' + Number(msg.episode) : '');
    const rect = RECT_RE.test(String(msg.rect || '')) ? String(msg.rect) : '1920x1080';
    const gen = ++this.gen;
    this._killFetch();
    this._killDec();
    this.audio.stop().catch(() => {});
    this.id = id;
    this.title = String(msg.title || '').slice(0, 200);
    this.pct = 0;
    this.error = null;
    this.totalMs = 0;
    this.setState('preparing');
    const fail = (m) => {
        if (gen !== this.gen) return;
        this._killFetch();
        this.error = m;
        this.log('play ' + what + ': ' + m);
        this.setState('error');
    };
    let dir, child;
    try {
        dir = this._newPlay();
        child = this.spawnHelper('fetch');
    } catch (e) { return fail(e.message); }
    this.fetch = child;
    let ended = false;
    child.stdin.on('error', () => {});
    child.stderr.on('data', (d) => this.log('fetch: ' + String(d).trim().slice(0, 300)));
    child.on('error', (e) => { ended = true; fail('The fetch did not start: ' + e.message); });
    onLines(child.stdout, (line) => {
        let ev = null;
        try { ev = JSON.parse(line); } catch (e) { return; }
        if (gen !== this.gen) return;
        if (ev.ev === 'plan') {
            this.totalMs = (ev.seconds || 0) * 1000;
            this.log('play ' + what + ': ' + (ev.w ? ev.w + 'x' + ev.h + ' ' : '') + (ev.kbps ? ev.kbps + ' kbit/s ' : '') + ev.seconds + ' s, ' + ev.segments + ' segments, audio ' + ev.audio);
        } else if (ev.ev === 'progress') {
            this.pct = ev.pct;
            this.broadcast({ ev: 'state', state: 'preparing', pct: ev.pct, id: id, title: this.title });
        } else if (ev.ev === 'source') {
            this.log('play ' + what + ': ' + ev.name + (ev.error ? ' said ' + ev.error : ' has the video'));
        } else if (ev.ev === 'error') {
            ended = true;
            fail(String(ev.msg || 'The stream could not be fetched'));
        } else if (ev.ev === 'done') {
            ended = true;
            this.fetch = null;
            this.pct = 100;
            this.log('play ' + what + ': fetched, ' + ev.frames + ' frames ' + ev.w + 'x' + ev.h + ', ' + Math.round(ev.bytes / 1048576) + ' MiB' + (ev.audio ? '' : ', no sound'));
            const audio = path.join(dir, 'audio.m4a');
            this.audio.play(ev.audio && fs.existsSync(audio) ? audio : null).then(() => {
                if (gen !== this.gen) return;
                this._spawnDec(dir, rect);
                this.setState('playing');
            }).catch((e) => fail(e.message));
        }
    });
    child.on('exit', (code, sig) => {
        if (this.fetch === child) this.fetch = null;
        if (!ended) fail('The fetch stopped (' + (sig || 'exit ' + code) + ')');
    });
    const req = { url: url, dir: dir, maxHeight: this.cfg.maxHeight, title: this.title, lease: this.opts.leaseFile };
    if (bySource) {
        req.source = {
            id: id, type: type, title: this.title, year: String(msg.year || ''), list: this.cfg.sources,
            season: tv ? Number(msg.season) : null, episode: tv ? Number(msg.episode) : null
        };
        if (this.opts.srcBases) req.source.bases = this.opts.srcBases;   // the tests: the sources on loopback
    }
    child.stdin.end(JSON.stringify(req));
    return undefined;
};

// ---------------------------------------------------------------- the control socket

// The app's uid from MainApp's registry; the last good one is kept (state/app-uid.json), so a failed
// read or a restart does not open the socket. 0: the app was known and is no longer installed (its old
// uid may go to another app): root only. null: never known.
Daemon.prototype.knownAppUid = function () {
    const o = this.opts, f = path.join(o.stateDir, 'app-uid.json');
    if (this.lastAppUid === undefined) {
        const k = Number((uids.readJson(f) || {}).uid);
        this.lastAppUid = k > 0 && k === Math.floor(k) && k <= uids.MAX_UID && k !== this.fetchUid ? k : null;
    }
    const u = uids.appUid(o, o.appId, this.fetchUid);
    if (u === 0) return this.lastAppUid === null ? null : 0;
    if (u === null) return this.lastAppUid;
    if (u !== this.lastAppUid) {
        this.lastAppUid = u;
        try {
            if (!fs.existsSync(o.stateDir)) { uids.mkdirp(path.dirname(o.stateDir)); fs.mkdirSync(o.stateDir, 0o700); }
            uids.writeIfChanged(f, JSON.stringify({ uid: u }) + '\n', 0o600);
        } catch (e) { this.log('app uid: ' + e.message); }
    }
    return u;
};
// ctl.sock belongs to the app's uid alone (<uid>:root 0600): no other app on the unit can drive the
// service. Shared with every app (0660 root:tm_oap_app) only while no app uid was ever known (the
// service installed before the app). Applied when it changes; a client connected before is dropped
// and reconnects under the new owner. A failed chown never leaves it shared.
Daemon.prototype.lockSocket = function () {
    if (this.opts.noSetuid || !this.server || !this.server.listening) return;
    const u = this.knownAppUid(), sock = this.sockPath, was = this.sockUid;
    if (u === was) return;
    try {
        if (u === null) { fs.chmodSync(sock, 0o660); fs.chownSync(sock, 0, this.opts.sockGid); }
        else { fs.chmodSync(sock, 0o600); fs.chownSync(sock, u, 0); }
        this.log(u === null ? 'ctl.sock: shared with every app (0660 root:tm_oap_app): no app uid known yet' : u === 0 ? 'ctl.sock: root only (0600): the app is not installed' : 'ctl.sock: app uid ' + u + ' only (0600)');
        this.sockUid = u;
    } catch (e) {
        try { fs.chmodSync(sock, 0o600); fs.chownSync(sock, 0, 0); } catch (e2) { /* as it was */ }
        this.sockUid = 0;
        this.log('ctl.sock: ' + e.message + ': root only (0600)');
    }
    if (this.sockUid !== was && was !== undefined) this.clients.slice().forEach((c) => c.destroy());
};

Daemon.prototype.listen = function (where, cb) {
    const sock = this.sockPath = where || this.opts.sock;
    try { uids.mkdirp(path.dirname(sock)); } catch (e) { /* exists */ }
    try { fs.unlinkSync(sock); } catch (e) { /* none */ }
    const server = this.server = net.createServer((s) => {
        this.clients.push(s);
        let buf = '';
        s.setEncoding('utf8');
        s.on('data', (d) => {
            buf += d;
            if (buf.length > 65536 && buf.indexOf('\n') < 0) { s.destroy(); return; }
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                if (!line.trim()) continue;
                let msg = null;
                try { msg = JSON.parse(line); } catch (e) { this.broadcast({ ev: 'error', msg: 'bad line' }); continue; }
                try { this.onLine(msg); } catch (e) { this.log('fault: ' + (e && e.stack || e)); this._fail(e); }
            }
        });
        s.on('close', () => {
            this.clients = this.clients.filter((c) => c !== s);
            // the app went away: nothing plays to nobody, and the title's files are not kept
            if (!this.clients.length && this.state !== 'idle') { this.log('client gone: stop'); this.stop(); }
        });
        s.on('error', () => {});
    });
    server.on('error', (e) => this.log('socket ' + sock + ': ' + e.message));
    // closed to everyone but root until lockSocket hands it to the app
    const mask = process.umask(0o177);
    server.listen(sock, () => {
        process.umask(mask);
        try { fs.chmodSync(sock, 0o600); } catch (e) { this.log('ctl.sock: ' + e.message); }
        this.sockUid = undefined;
        this.lockSocket();
        this.log('vidfats-d ' + VERSION + ' listening on ' + sock);
        if (cb) cb();
    });
    return server;
};

Daemon.prototype.start = function () {
    const o = this.opts;
    try { uids.mkdirp(o.logDir); } catch (e) { /* logs to stderr */ }
    try { this._rmPlay(); } catch (e) { this.log('work folder: ' + e.message); }   // a title an earlier run left
    this.log('settings: TMDB key ' + (this.cfg.tmdbKey ? { car: 'entered in the app', file: 'from config.json', env: 'from the environment' }[this.cfg.keyFrom] : 'not set') + ', stream address ' + (this.cfg.stream ? 'set' : 'not set') + (this.cfg.streamTv ? ', one for episodes too' : '') + (this.cfg.sources.length ? ', sources ' + this.cfg.sources.join(', ') : '') + ', at most ' + this.cfg.maxHeight + 'p');
    // the uplink learns the fetch uid at start (it rescans its drop-ins), before the app asks for anything
    try { this.uid(); } catch (e) { this.log(e.message); }
    this.listen();
    this.timers.push(setInterval(() => { try { this.lockSocket(); } catch (e) { this.log('ctl.sock: ' + e.message); } }, o.tickMs));   // a reinstall can change the app's uid
};

Daemon.prototype.close = function () {
    this.timers.forEach(clearInterval);
    this.gen++;
    this._killFetch();
    this._killDec();
    if (this.srv) { try { this.srv.kill('SIGKILL'); } catch (e) { /* gone */ } this.srv = null; }
    if (this.server) this.server.close();
    this.clients.slice().forEach((c) => c.destroy());
    return this.audio.stop().catch(() => {}).then(() => { try { this._rmPlay(); } catch (e) { /* next start */ } });
};

function main() {
    const d = new Daemon();
    process.on('uncaughtException', (e) => { d.log('fault: ' + (e && e.stack || e)); d.stop(); });
    process.on('unhandledRejection', (e) => { d.log('fault: ' + (e && e.stack || e)); });
    let exiting = false;
    ['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((s) => process.on(s, () => {
        if (exiting) return;
        exiting = true;
        d.log(s + ': releasing audio');
        setTimeout(() => process.exit(0), 4000);   // TimeoutStopSec=5
        d.close().then(() => process.exit(0), () => process.exit(0));
    }));
    d.start();
}

if (require.main === module) main();

module.exports = { Daemon, streamFor, mediaUrlOk, loadConfig, VERSION };
