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
const { Audio, monoMs, IFACES } = require('./audio');
const uids = require('./uids');
const sources = require('./sources');

const VERSION = '0.3.0';   // component.json's
const ID_RE = /^[0-9]{1,10}$/;
const START_MS = 6000;    // picture fetched ahead before playback starts (the buffering pause covers a slow link)
const HEAD_MARGIN = 1500; // a seek this close to the head's end joins the wait for audio.m4a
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
    this.audio = new Audio((m) => this.log(m), { stateDir: o.stateDir });
    this.audio.onTick = (el, total) => this.onAudioTick(el, total);
    this.audio.onState = (v) => this.onPlayerState(v);
    this.audio.onError = (v) => this.onAudioError(v);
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
    // one title under way (RideTube's prefix rule: a few seconds of picture and a short complete
    // sound file start the play, the fetch goes on, the buffering pause covers the slow link)
    this.playGen = 0;
    this.playDir = null;
    this.playRect = '1920x1080';
    this._what = '';
    this.started = false;
    this.fetchedMs = 0;        // picture on disk, in pts ms (Infinity: the fetch is over)
    this.headMs = null;        // audio.head.m4a's length in ms (playing it until audio.m4a is whole)
    this.fullAudio = false;    // audio.m4a complete
    this.noAudio = false;      // the stream has no AAC: the play goes on soundless, the log names it
    this.headWait = false;     // past the head: player and viddec stopped, buffering until audio.m4a
    this.switching = false;    // head -> full under way
    this.sawPlay = false;      // the player played since the last stop we know of
    this.buffering = false;    // held for the fetch, or in the head wait
    this.held = false;         // short of picture: the sound and viddec paused until more is in
    this.playerStopped = false; // the car player stopped on its own mid-file: the resume plays the file again
    this.decKnew = 0;          // the picture fetched when this viddec started (it knows that much of the index)
    this.decBehind = false;    // viddec was sent past the picture fetched: a new one there once it is in
    this.underruns = [];       // the recoveries of the last minute (onAudioError)
    this.settle = null;        // {ms, until}: a file restart's stale times are held at ms until then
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
    const msg = Object.assign({ ev: 'state', state: state, pct: this.pct, id: this.id, title: this.title,
        buffering: state === 'playing' ? !!this.buffering : false }, extra || {});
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

Daemon.prototype.stop = function (reason) {
    this.gen++;
    this.sawPlay = false;
    this.headWait = false;
    this.switching = false;
    this.headMs = null;
    this.buffering = false;
    this.held = false;
    this.playerStopped = false;
    this.decBehind = false;
    this.settle = null;
    this.audio.tickWaiter = null;
    this._killFetch();
    this._killDec();
    this.audio.stop().catch(() => {});
    try { this._rmPlay(); } catch (e) { this.log('stop: ' + e.message); }
    this.pct = 0;
    this.id = null;
    this.error = null;
    this.setState(reason === 'ended' ? 'ended' : 'idle');
    return Promise.resolve();
};

Daemon.prototype.toDec = function (line) {
    if (this.dec) { try { this.dec.stdin.write(line + '\n'); } catch (e) { /* closed */ } }
};

Daemon.prototype._failPlay = function (m) {
    if (this.gen !== this.playGen) return;
    this._killFetch();
    this.error = m;
    this.log('play ' + this._what + ': ' + m);
    this.setState('error');
};

// connect + playFile, tried once more after a release: BMW can refuse a route just after a disconnect
Daemon.prototype.startAudio = async function (file) {
    try {
        return await this.audio.play(file);
    } catch (e) {
        this.log('play ' + this._what + ': audio start ' + e.message + ', again in 1000 ms');
        await this.audio.stop().catch(() => {});
        await new Promise((r) => setTimeout(r, 1000));
        return this.audio.play(file);
    }
};

// the start rule (RideTube's): the sound is ready when audio.m4a is whole, the head file exists, or
// the stream has no AAC; the picture when START_MS of it is on disk or the fetch is over.
Daemon.prototype.checkGate = function () {
    if (this.started || this.state !== 'preparing' || this.gen !== this.playGen) return;
    if (!(this.fullAudio || this.headMs !== null || this.noAudio)) return;
    if (this.fetchedMs < START_MS) return;
    this.started = true;
    const dir = this.playDir, rect = this.playRect, gen = this.playGen;
    const file = this.noAudio ? null : (this.fullAudio ? path.join(dir, 'audio.m4a') : path.join(dir, 'audio.head.m4a'));
    this.log('play ' + this._what + ': playing with ' + (file ? path.basename(file) : 'no sound') + ', ' +
        (this.fetchedMs === Infinity ? 'all of' : Math.round(this.fetchedMs / 1000) + ' s of') + ' the picture fetched');
    this.startAudio(file).then(() => {
        if (gen !== this.gen) return;
        this._spawnDec(dir, rect);
        this.setState('playing');
        this.checkBuffering();
    }).catch((e) => this._failPlay(e.message));
};

// where the play is now: the player's last time, run on to now unless the sound is held
Daemon.prototype.position = function () {
    const s = this.audio.sample();
    return s.paused || this.headWait ? s.elapsed : s.elapsed + Math.max(0, monoMs() - s.mono);
};
Daemon.prototype.shortOfPicture = function () {
    return this.fetch !== null && this.position() + 1000 > this.fetchedMs;
};

// Playing ahead of the picture fetched so far, while the fetcher still writes it: the sound and the
// picture are held (`held`) until START_MS more of it is in or the fetch is over, so the sound never
// runs on over a frozen picture. The head wait is the other buffering.
Daemon.prototype.checkBuffering = function () {
    if (this.state === 'playing' && !this.headWait && !this.switching) {
        const at = this.position();
        if (!this.held && this.shortOfPicture()) {
            this.held = true;
            this.log('play ' + this._what + ': short of picture at ' + at + ' ms (' + this.fetchedMs + ' fetched), holding');
            this.audio.pause();
            this.toDec('pause');
        } else if (this.held && (this.fetch === null || this.fetchedMs >= at + START_MS)) {
            this.held = false;
            this.log('play ' + this._what + ': ' + (this.fetch === null ? 'the fetch is over' : this.fetchedMs + ' ms fetched') + ', going on at ' + at + ' ms');
            this.goOn();
        }
    }
    if (this.decBehind && this.dec && this.state === 'playing' && !this.headWait) {
        const at = this.position();
        if (at + 1000 < this.fetchedMs) {
            this.log('play ' + this._what + ': ' + this.fetchedMs + ' ms fetched, past the seek: viddec again at ' + at);
            this._restartDec(at);
        }
    }
    const b = this.state === 'playing' && (this.headWait || this.held);
    if (b !== this.buffering) {
        this.buffering = b;
        if (this.state === 'playing') this.setState('playing');
    }
};

// the sound and the picture on again after a pause or a hold; on the head with audio.m4a whole, that
// is the switch to it
Daemon.prototype.goOn = function () {
    if (this.playerStopped) {
        this.playerStopped = false;
        this.replayAt('the player stopped', this.playDir, this.position()).catch((e) => this.log(e.message));
        return;
    }
    if (this.headMs !== null && this.fullAudio) {
        this.switchToFull().catch((e) => this.log('audio switch: ' + e.message));
        return;
    }
    this.audio.resume();
    this.toDec('resume');
};

// every time the car player reports (audio.js): a file restart's stale times (from 0) are held at the
// switch's place until it is ours, and a file restart wakes the waiter of its first tick
Daemon.prototype.onAudioTick = function (elapsed, total) {
    const st = this.settle;
    if (st && elapsed < st.ms && Date.now() < st.until) {
        this.audio.elapsed = st.ms;
        this.audio.anchorMono = monoMs();
        return;
    }
    if (st && Date.now() >= st.until) this.settle = null;
};

Daemon.prototype.onPlayerState = function (v) {
    if (!this.started || this.gen !== this.playGen) return;
    if (this.state === 'idle' || this.state === 'error' || this.state === 'preparing') return;
    if (v === 'PLAYER_STATE_PLAY') { this.sawPlay = true; return; }
    if (v !== 'PLAYER_STATE_STOP' || this.switching || !this.sawPlay) return;
    this.sawPlay = false;
    const s = this.audio.sample();
    if (this.headMs !== null && !this.fullAudio) {
        // the head file ran out before audio.m4a: wait for it, never `ended`
        this.waitFull(s.elapsed);
        return;
    }
    const total = this.totalMs || s.total;
    if (!total || total - s.elapsed < 4000) {
        this.log('play ' + this._what + ': the sound ended');
        this.stop('ended');
        return;
    }
    // a stop we did not ask for, mid-file: hold as paused; the resume starts the file again there
    this.log('play ' + this._what + ': the player stopped at ' + s.elapsed + ' ms, held as paused');
    this.held = false;
    this.playerStopped = true;
    this.audio._note(s.elapsed, this.audio.total);
    this.audio.paused = true;
    this.toDec('pause');
    this.setState('paused');
};

// the car player ran dry: ITEM_BUFFER_UNDERRUN (its own error event), not the end. On the head before
// audio.m4a: wait for it. Mid a switch: the same stall, ignored. Else the player again at the clock
// after a short wait, three times in a rolling minute, then an error.
Daemon.prototype.onAudioError = function (v) {
    if (!this.started || this.gen !== this.playGen || this.state !== 'playing') return;
    const msg = 'playback error ' + JSON.stringify(v);
    if (!/UNDERRUN/.test(msg)) { this.log('play ' + this._what + ': ' + msg); return; }
    if (this.switching || this.headWait || this.audio.paused || this.settle) {
        this.log('play ' + this._what + ': underrun mid a switch, ignored');
        return;
    }
    const s = this.audio.sample();
    if (this.headMs !== null && !this.fullAudio) {
        this.log('play ' + this._what + ': underrun on the sound head at ' + s.elapsed + ' ms, waiting for audio.m4a');
        this.waitFull(s.elapsed);
        return;
    }
    const now = Date.now(), gen = this.gen;
    this.underruns = this.underruns.filter((t) => now - t < 60000);
    if (this.underruns.length >= 3) {
        this._failPlay('The car player ran out of sound ' + this.underruns.length + ' times in a minute');
        return;
    }
    this.underruns.push(now);
    this.log('play ' + this._what + ': the player ran out of sound at ' + s.elapsed + ' ms, again in 500 ms');
    setTimeout(() => {
        if (gen !== this.gen || this.state !== 'playing') return;
        this.replayAt('underrun recovery', this.playDir, this.audio.sample().elapsed).catch((e) => this.log(e.message));
    }, 500);
};

// past the head before audio.m4a: stop the player and viddec at ms, buffering until the switch
Daemon.prototype.waitFull = function (ms) {
    if (this.headWait || this.headMs === null) return;
    this.log('play ' + this._what + ': past the sound head at ' + ms + ' ms, waiting for audio.m4a');
    this.headWait = true;
    this.held = false;
    this.audio._note(ms, this.audio.total);
    this.toDec('pause');
    this.sawPlay = false;
    this.checkBuffering();
    this.audio.button('STOP');
};

// audio.m4a is whole. On the head: switch now; paused or held: the going on switches (goOn);
// preparing: the gate picks it; a play started soundless (the first segments said no AAC): the sound
// starts now
Daemon.prototype.onFullAudio = function () {
    this.fullAudio = true;
    if (this.started) {
        if (this.noAudio) { this.noAudio = false; return this.attachSound(path.join(this.playDir, 'audio.m4a')); }
        if (this.state === 'playing' && !this.held && this.headMs !== null && !this.switching) this.switchToFull().catch((e) => this.log('audio switch: ' + e.message));
        return;
    }
    this.checkGate();
};

// the stream turned out to have sound after all (its first segments said none): it starts now, from
// where the play already is
Daemon.prototype.attachSound = function (file) {
    const gen = this.playGen;
    const at = this.position();
    this.log('play ' + this._what + ': sound found after the start, the player takes it at ' + Math.round(at / 1000) + ' s');
    return this.startAudio(file).then(() => {
        if (gen !== this.gen) return;
        this.audio.seek(at);
        if (this.held || this.state === 'paused') this.audio.pause();
    }).catch((e) => this._failPlay(e.message));
};

// the full file on the player, then the clock where it is. While the head still plays: playFile on the
// live connection (replay). Stopped (the head wait) or paused: the player ignores playFile on its own -
// a fresh connection, as a new video starts, and its first tick before the setTime (a setTime before
// it is lost).
Daemon.prototype.switchToFull = async function () {
    if (this.headMs === null) return;
    const dir = this.playDir, gen = this.gen;
    const at = this.position();
    if (this.headWait || this.audio.paused) {
        this.log('play ' + this._what + ': sound head -> full at ' + at + ' ms (' + (this.headWait ? 'waiting' : 'paused') + ')');
        this.headWait = false;
        this.headMs = null;
        await this.replayAt('audio switch', dir, at);
        this._rmHead();
        return;
    }
    this.switching = true;
    this.sawPlay = false;
    this.settle = { ms: at, until: Date.now() + 4000 };
    this.log('play ' + this._what + ': sound head -> full at ' + at + ' ms');
    try {
        await this.audio.replay(path.join(dir, 'audio.m4a'));
        if (gen !== this.gen) return;
        this.headMs = null;
        await this.audio.seek(at);
        this._rmHead();
        this.checkBuffering();
    } catch (e) {
        if (gen === this.gen) this._failPlay('audio switch: ' + e.message);
    } finally {
        if (gen === this.gen) this.switching = false;
    }
};

// the file again at at, on a fresh connection: release, playFile(audio.m4a), the first tick, setTime(at)
Daemon.prototype.replayAt = async function (why, dir, at) {
    const gen = this.gen;
    this.sawPlay = false;
    this.switching = true;
    this.settle = { ms: at, until: Date.now() + 4000 };
    this.decSeek(at);
    try {
        await this.audio.stop();
        if (gen !== this.gen) return;
        await this.startAudio(path.join(dir, 'audio.m4a'));
        if (gen !== this.gen) return;
        if (this.headMs !== null) { this.headMs = null; this._rmHead(); }
        if (this.audio.mode === 'car') await new Promise((r) => { this.audio.tickWaiter = r; setTimeout(r, 3000); });
        this.audio.tickWaiter = null;
        if (gen !== this.gen) return;
        await this.audio.seek(at);
        if (gen !== this.gen) return;
        this.switching = false;
        // paused meanwhile, or the picture is short at the new place: the sound waits there too
        if (this.state !== 'playing' || this.shortOfPicture()) {
            this.audio.pause();
            if (this.state === 'playing') this.held = true;
        } else this.toDec('resume');
        this.checkBuffering();
    } catch (e) {
        if (gen === this.gen) this._failPlay(why + ': ' + e.message);
    } finally {
        if (gen === this.gen) this.switching = false;
    }
};

Daemon.prototype._rmHead = function () {
    if (this.playDir) {
        try { fs.unlinkSync(path.join(this.playDir, 'audio.head.m4a')); } catch (e) { /* the player keeps reading it a moment, or it is gone */ }
    }
};

Daemon.prototype.pause = function () {
    if (this.state !== 'playing') return;
    this.held = false;
    if (this.headWait) { this.setState('paused'); return; }   // the player is already stopped
    this.audio.pause();
    this.toDec('pause');
    this.setState('paused');
};

Daemon.prototype.resume = function () {
    if (this.state !== 'paused') return;
    this.setState('playing');
    // still waiting for audio.m4a (the player is stopped), or still short of picture: held from here
    if (this.headWait) return this.checkBuffering();
    if (this.shortOfPicture()) this.held = true;
    else this.goOn();
    this.checkBuffering();
    return undefined;
};

Daemon.prototype.seek = function (ms) {
    if (this.state !== 'playing' && this.state !== 'paused') return;
    const total = this.totalMs || this.audio.total || 0;
    let at = Math.max(0, Math.round(Number(ms) || 0));
    if (total) at = Math.min(at, Math.max(0, total - 1000));
    this.audio._note(at, this.audio.total || total);
    this.broadcast({ ev: 'time', elapsed: at, total: total });
    if (this.headWait) return this.checkBuffering();   // the switch replays the full file at the new place
    this.decSeek(at);
    // on the head: past its end, the wait for audio.m4a; audio.m4a already whole (a pause or a hold
    // put the switch off): the going on plays it from here
    if (this.headMs !== null && !this.fullAudio && at > this.headMs - HEAD_MARGIN) this.waitFull(at);
    else if (this.headMs === null || !this.fullAudio) this.audio.seek(at);
    this.checkBuffering();
    return undefined;
};

// viddec reads its index again only when it runs out of frames, and a seek past what it knew at its
// start decodes up to the target unseen (RideTube's ytdec, the same code: ~100 s of a frozen picture on
// the car). So past that: a new viddec there; past the picture fetched: the seek now, and a new viddec
// at the clock once the picture is in (checkBuffering).
Daemon.prototype.decSeek = function (at) {
    if (!this.dec) return;
    if (at + 1000 < this.decKnew) { this.toDec('seek ' + at); return; }
    if (at + 1000 < this.fetchedMs) { this._restartDec(at); return; }
    this.decBehind = true;
    this.toDec('seek ' + at);
};

Daemon.prototype._restartDec = function (at) {
    this._killDec();
    try { this._spawnDec(this.playDir, this.playRect, at); } catch (e) { this._failPlay(e.message); }
};

Daemon.prototype._spawnDec = function (dir, rect, seekMs) {
    const bin = this.opts.viddec;
    if (!fs.existsSync(bin)) throw new Error('The video decoder is not installed (' + bin + ')');
    const dec = cp.spawn(bin, ['--dir', dir, '--rect', rect], { stdio: ['pipe', 'pipe', 'pipe'] });
    dec.stdin.on('error', () => {});
    this.decKnew = this.fetchedMs;
    this.decBehind = seekMs !== undefined && seekMs + 1000 >= this.fetchedMs;
    if (seekMs !== undefined) {
        try { dec.stdin.write('seek ' + seekMs + '\n'); } catch (e) { /* closed */ }
    }
    if (this.state === 'paused' || this.held || this.headWait) {
        try { dec.stdin.write('pause\n'); } catch (e) { /* closed */ }
    }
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
        this.broadcast({ ev: 'time', elapsed: this.position(), total: this.totalMs || s.total || 0 });
        this.checkBuffering();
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
    this.playGen = gen;
    this._what = what;
    this.playRect = rect;
    this.started = false;
    this.fetchedMs = 0;
    this.headMs = null;
    this.fullAudio = false;
    this.noAudio = false;
    this.headWait = false;
    this.switching = false;
    this.sawPlay = false;
    this.buffering = false;
    this.held = false;
    this.playerStopped = false;
    this.decKnew = 0;
    this.decBehind = false;
    this.underruns = [];
    this.settle = null;
    this.audio.tickWaiter = null;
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
    this.playDir = dir;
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
            // once the play is on, the fetch goes on behind it: its progress, not a state
            if (this.state === 'preparing') this.broadcast({ ev: 'state', state: 'preparing', pct: ev.pct, id: id, title: this.title });
            else this.broadcast({ ev: 'progress', pct: ev.pct });
        } else if (ev.ev === 'source') {
            this.log('play ' + what + ': ' + ev.name + (ev.error ? ' said ' + ev.error : ' has the video'));
        } else if (ev.ev === 'video') {
            this.fetchedMs = Number(ev.ms) || 0;
            this.checkGate();
            this.checkBuffering();
        } else if (ev.ev === 'audio_head') {
            this.headMs = Number(ev.ms) || 0;
            this.log('play ' + what + ': sound head ' + Math.round(this.headMs / 1000) + ' s, the rest of the sound fetches on');
            if (this.started && this.noAudio) this.attachSound(path.join(dir, 'audio.head.m4a'));
            else this.checkGate();
        } else if (ev.ev === 'audio_ready') {
            this.onFullAudio();
        } else if (ev.ev === 'audio_none') {
            this.noAudio = true;
            this.log('play ' + what + ': no AAC sound in the stream, it plays without sound');
            this.checkGate();
        } else if (ev.ev === 'error') {
            ended = true;
            fail(String(ev.msg || 'The stream could not be fetched'));
        } else if (ev.ev === 'done') {
            ended = true;
            this.fetch = null;
            this.fetchedMs = Infinity;
            this.pct = 100;
            if (this.state !== 'preparing') this.broadcast({ ev: 'progress', pct: 100 });
            this.log('play ' + what + ': fetched, ' + ev.frames + ' frames ' + ev.w + 'x' + ev.h + ', ' + Math.round(ev.bytes / 1048576) + ' MiB' + (ev.audio ? '' : ', no sound'));
            if (!ev.audio) this.noAudio = true;   // not seen earlier (a container with no AAC frames)
            this.checkGate();
            this.checkBuffering();
        }
    });
    child.on('exit', (code, sig) => {
        if (this.fetch === child) this.fetch = null;
        if (!ended) {
            // playing the head: the rest of the sound is not coming; playing the full file: the picture
            // freezes at what was fetched, and the log says the stream stopped
            if (this.started && !this.fullAudio && !this.noAudio) fail('The stream stopped before its sound was complete');
            else if (this.started) {
                this.log('play ' + what + ': the fetch stopped (' + (sig || 'exit ' + code) + '), playing on with what was fetched');
                if (gen === this.gen) this.checkBuffering();
            } else fail('The fetch stopped (' + (sig || 'exit ' + code) + ')');
        }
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

// vfd.js --someip-gen <catalog> <out.json> <keys JSON>: what the unit's catalog says of the audio
// services, described by the firmware's own generator. The daemon's Audio asks for it in this child
// because the catalog is 5 MB of JSON and the generator lives inside MainApp's bundle.
function someipGen(catalog, out, keys) {
    let want = [];
    try { want = JSON.parse(keys) || []; } catch (e) { /* no keys */ }
    const r = { info: {}, descs: {} };
    try {
        const db = JSON.parse(fs.readFileSync(catalog, 'utf8'));
        const ifs = db.interfaces || {}, manifest = { proxies: {} };
        r.db = String(db.version);
        IFACES.forEach((i) => {
            const name = Object.keys(ifs).filter((n) => ifs[n] && ifs[n].serviceId === i.serviceId)[0];
            if (!name) return;
            r.info[i.key] = { name: name, serviceId: i.serviceId, version: ifs[name].version, instances: (db.instanceIDs || {})[name] || null };
            if (want.indexOf(i.key) >= 0) manifest.proxies[name] = i.proxy;
        });
        if (Object.keys(manifest.proxies).length) {
            const gen = require('./oapgen').load('IFConfigGenerator').generate(db, manifest);
            IFACES.forEach((i) => { if (r.info[i.key] && manifest.proxies[r.info[i.key].name]) r.descs[i.key] = gen[r.info[i.key].name] || null; });
        }
    } catch (e) {
        r.error = String((e && e.message) || e).slice(0, 200);
    }
    try {
        fs.writeFileSync(out, JSON.stringify(r), { mode: 0o600 });
    } catch (e) {
        r.error = 'out: ' + e.message;
        console.error('someip-gen: ' + r.error);
    }
}

if (require.main === module) {
    if (process.argv[2] === '--someip-gen' && process.argv[3]) someipGen(process.argv[3], process.argv[4], process.argv[5] || '[]');
    else main();
}

module.exports = { Daemon, streamFor, mediaUrlOk, loadConfig, VERSION };
