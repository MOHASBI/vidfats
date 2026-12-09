'use strict';
// Audio for a prepared m4a file (audio.head.m4a at the start, audio.m4a once it is whole).
// On the head unit this is BMW's MediaPlayer (playFile on OapGenericMedia), the same source and
// sink RideTube uses, and its currentItemTime is the clock viddec is paced with. Anywhere else, a
// local player (or a silent clock).
//
// The two services' descriptions come from the first source that has them: MainApp's src-gen, the
// unit's SOME/IP catalog (described by the firmware's own generator in a child, vfd.js --someip-gen),
// a short built-in as the last resort. A leftover connection of our own source (a killed daemon)
// would hold the sink, so it is swept before every connect, and a failed start is the daemon's to
// retry (startAudio).
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const SOURCE_ID = 1046, SINK_ID = 1024, LANG = 7695972;
const SOMEIP = process.env.MGU_SOMEIP || '/usr/lib/someip.node';
const CATALOG = process.env.VIDFATS_CATALOG || '/etc/oap/someip/someip-interfaces.json';
const SRCGEN = process.env.VIDFATS_SRCGEN || '/usr/lib/oap-mainapp/src-gen';
const APPMGMT = '/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js';

function monoMs() {
    const t = process.hrtime();
    return t[0] * 1000 + Math.floor(t[1] / 1e6);
}

const seqEnum = (names) => ({ t: 'Enum', w: 1, e: names.split(' ').reduce((o, n, i) => { o[n] = i; return o; }, {}) });
const named = (n, t) => Object.assign({ n: n }, t);
const struct = function () { return { t: 'Struct', e: Array.prototype.slice.call(arguments) }; };
const u16 = (n) => ({ n: n, t: 'UInt16' });
const u32 = (n) => ({ n: n, t: 'UInt32' });

// Last resort, used only when MainApp's src-gen and the catalog both lack a service: our own minimal
// description of the two services, limited to what this file uses (the enums it decodes in full, the
// button enum to the three it sends). Ids, versions or instances may differ on other firmware: then
// the service never answers, and the log line says the descriptions came built-in.
function builtin(key) {
    const amError = () => named('amError', seqEnum('E_OK E_UNKNOWN E_OUT_OF_RANGE E_NOT_USED E_DATABASE_ERROR E_ALREADY_EXISTS E_NO_CHANGE E_NOT_POSSIBLE E_NON_EXISTENT E_ABORTED E_WRONG_FORMAT E_MAX'));
    const ent = () => struct(named('EntError', seqEnum('OK GENERAL_ERROR BAD_ARGUMENT NOT_SUPPORTED NOT_AVAILABLE DESTINATION_FULL NOT_BOOKMARKABLE NOT_ENOUGH_SIMILAR_MUSIC METADATA_PROVIDER_OUT_OF_DATE MAX_NUMBER_DOWNLOADS_REACHED')));
    const rel = (o) => Object.assign(o, { reliable: true });
    if (key === 'CommandControl') {
        return {
            name: 'CommandControl', serviceId: 0xB020, version: { major: 1, minor: 1 }, instances: { 1: 1 },
            methods: {
                connect: { id: 1, schema: struct(u16('sourceID'), u16('sinkID')), retSchema: struct(u16('mainConnectionID'), amError()) },
                disconnect: { id: 2, schema: struct(u16('mainConnectionID')), retSchema: struct(amError()) }
            },
            fields: {
                listOfMainConnections: {
                    schema: { n: 'am_MainConnection_L', t: 'ArrayD', nl: 0, xl: 100, e: struct(u16('mainConnectionID'), u16('sourceID'), u16('sinkID'), { n: 'delay', t: 'Int16' }, named('connectionState', seqEnum('CS_UNKNOWN CS_CONNECTING CS_CONNECTED CS_DISCONNECTING CS_DISCONNECTED CS_SUSPENDED CS_MAX'))) },
                    getter: { id: 22 }, event: { id: 32769, groups: [1] }
                }
            },
            events: {},
            eventGroups: { fields: { 32769: [1] }, events: {} }
        };
    }
    return {
        name: 'MediaPlayer', serviceId: 0xB042, version: { major: 2, minor: 0 }, instances: { OapGenericMedia: 40 },
        methods: {
            sendButtonEvent: rel({ id: 257, schema: struct(named('button', { t: 'Enum', w: 1, e: { PLAY: 0, PAUSE: 1, STOP: 2 } }), named('action', seqEnum('PRESS RELEASE'))), retSchema: ent() }),
            playFile: rel({ id: 258, schema: struct({ n: 'path', t: 'Utf16D', bo: true }, u32('languageCode')), retSchema: ent() }),
            setTime: rel({ id: 264, schema: struct(u32('newTimeElapsed')), retSchema: ent() })
        },
        fields: {
            playerState: { schema: seqEnum('PLAYER_STATE_UNKNOWN PLAYER_STATE_PLAY PLAYER_STATE_STOP PLAYER_STATE_PAUSE PLAYER_STATE_FAST_FORWARD PLAYER_STATE_FAST_BACKWARD'), getter: rel({ id: 1 }), event: rel({ id: 32769, groups: [1] }) },
            currentItemTime: { schema: struct(u32('elapsed'), u32('total')), getter: rel({ id: 15 }), event: rel({ id: 32783, groups: [1] }) }
        },
        events: {
            playbackErrorEvent: rel({ id: 33025, groups: [101], schema: struct(named('event', seqEnum('NO_ERROR ITEM_UNPLAYABLE ITEM_CORRUPTED ITEM_CHANGE_DELAYED ITEM_NO_DATA NO_NETWORK DRM PLAYLIST_EMPTY ITEM_BUFFER_UNDERRUN'))) })
        },
        eventGroups: { fields: { 32769: [1], 32783: [1] }, events: { 33025: [101] } }
    };
}

// what the catalog child (vfd.js --someip-gen) asks the firmware's generator for, per service
const IFACES = [
    { key: 'CommandControl', id: 'org.genivi.am.commandinterface.CommandControl', serviceId: 0xB020, inst: '1',
        proxy: { instances: '1', attributes: { listOfMainConnections: 'rs' }, methods: ['connect', 'disconnect'] } },
    { key: 'MediaPlayer', id: 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', serviceId: 0xB042, inst: 'OapGenericMedia', proxy: '*' }
];

function readJson(p) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function Audio(log, opts) {
    this.log = log || function () {};
    this.opts = opts || {};
    this.mode = 'none';
    this.child = null;
    this.cc = null;
    this.mp = null;
    this.connId = null;
    this.elapsed = 0;
    this.total = 0;
    this.anchorMono = monoMs();
    this.paused = false;
    this.file = null;
    this.onTick = null;    // the daemon: (elapsed, total) on every player time
    this.onState = null;   // the daemon: (v) on every player state
    this.onError = null;   // the daemon: (v) on a playback error event
    this.descP = null;
    this.from = null;
    this.tickWaiter = null; // a resolver, woken by the first tick after a file restart
}

Audio.prototype.sample = function () {
    return { elapsed: Math.max(0, Math.round(this.elapsed)), mono: this.anchorMono, total: this.total || 0, paused: this.paused, mode: this.mode };
};

Audio.prototype._note = function (elapsed, total) {
    this.elapsed = elapsed;
    if (total) this.total = total;
    this.anchorMono = monoMs();
    if (this.tickWaiter) { const w = this.tickWaiter; this.tickWaiter = null; w(); }
    if (this.onTick) { try { this.onTick(elapsed, total); } catch (e) { this.log('someip handler: ' + (e && e.stack || e)); } }
};

// -> {CommandControl, MediaPlayer}: each from the first source that has it; once per daemon
Audio.prototype.descriptions = function () {
    if (!this.descP) this.descP = this.resolve();
    return this.descP;
};
Audio.prototype.resolve = async function () {
    const out = {}, from = {};
    const missing = IFACES.filter((i) => {
        const d = readJson(path.join(SRCGEN, i.id.replace(/\./g, '_') + '.json'));
        if (!d) return true;
        out[i.key] = d;
        from[i.key] = 'MainApp';
        return false;
    });
    if (missing.length && fs.existsSync(CATALOG)) {
        const r = await this.fromCatalog(missing.map((i) => i.key));
        missing.forEach((i) => {
            const d = r && r.descs && r.descs[i.key];
            if (d) { out[i.key] = d; from[i.key] = 'catalog'; }
        });
    }
    IFACES.forEach((i) => {
        if (!out[i.key]) { out[i.key] = builtin(i.key); from[i.key] = 'built-in'; }
    });
    this.from = from;
    IFACES.forEach((i) => this.log('someip: ' + i.key + ' from ' + from[i.key]));
    return out;
};
// the catalog route (child: vfd.js --someip-gen), into the root-only state folder, made again at each
// start (a firmware update changes the catalog) -> its out.json, or {error}
Audio.prototype.fromCatalog = function (keys) {
    const dir = this.opts.stateDir || path.join(__dirname, 'state');
    const f = path.join(dir, 'someip.json');
    return new Promise((resolve) => {
        let child;
        try {
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, 0o700);
            try { fs.unlinkSync(f); } catch (e) { /* none yet */ }
            child = cp.spawn(process.execPath, [path.join(__dirname, 'vfd.js'), '--someip-gen', CATALOG, f, JSON.stringify(keys)],
                { cwd: '/', env: { OAP_APPMGMT: APPMGMT }, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (e) {
            return resolve({ error: 'generator: ' + e.message });
        }
        child.stderr.on('data', (d) => this.log('someip-gen: ' + String(d).trim().slice(0, 200)));
        child.on('error', (e) => resolve({ error: 'generator: ' + e.message }));
        child.on('exit', (code) => {
            const r = readJson(f);
            if (r) return resolve(r);
            resolve({ error: 'generator: exit ' + (code || 0) });
        });
    });
};

Audio.prototype.init = async function () {
    if (this.cc && this.mp) return;
    const someip = require(SOMEIP);
    const d = await this.descriptions();
    const cc = await someip.buildProxy(d.CommandControl, IFACES[0].inst);
    await cc.init();
    const mp = await someip.buildProxy(d.MediaPlayer, IFACES[1].inst);
    await mp.init();
    const self = this;
    const safe = (fn) => (v) => { try { fn(v); } catch (e) { self.log('someip handler: ' + (e && e.stack || e)); } };
    mp.subscribe({ name: 'playerState', onReceive: safe((v) => { if (self.onState) self.onState(v); }) });
    mp.subscribe({ name: 'currentItemTime', onReceive: safe((v) => { if (v && typeof v.elapsed === 'number') self._note(v.elapsed, v.total || 0); }) });
    mp.subscribe({ name: 'playbackErrorEvent', onReceive: safe((v) => { if (self.onError) self.onError(v); }) });
    this.cc = cc;
    this.mp = mp;
};
Audio.prototype.waitAvailable = async function () {
    const end = Date.now() + 5000;
    while (!(await this.cc.isAvailable())) {
        if (Date.now() > end) throw new Error('the media service is not available');
        await new Promise((r) => setTimeout(r, 100));
    }
};
// a connection from our source left by a killed daemon would hold the sink
Audio.prototype.dropLeftovers = async function () {
    const list = await this.cc.getValue('listOfMainConnections');
    const ours = (Array.isArray(list) ? list : []).filter((c) => c && c.sourceID === SOURCE_ID);
    for (let i = 0; i < ours.length; i++) {
        const r = await this.cc.callMethod('disconnect', { mainConnectionID: ours[i].mainConnectionID }, 5000).catch((e) => String(e));
        this.log('leftover connection ' + ours[i].mainConnectionID + ' disconnect ' + JSON.stringify(r));
    }
    return ours.length;
};

// connect + playFile. The daemon retries once around it (startAudio), after a release.
Audio.prototype.play = async function (file) {
    await this.stop();
    this.file = file;
    this.paused = false;
    this._note(0, 0);
    if (!file || !fs.existsSync(file)) {
        this.mode = 'clock';
        this.log('audio: no m4a, clock only');
        return this.mode;
    }
    try {
        if (await this.tryCar(file)) return this.mode;
    } catch (e) {
        this.log('audio: MediaPlayer unavailable (' + e.message + ')');
        this.cc = null;
        this.mp = null;
        this.connId = null;
    }
    if (process.env.VIDFATS_SILENT === '1') this.mode = 'clock';   // the tests: nothing is played aloud
    else this._spawnLocal(file, 0);
    this._note(0, 0);
    this.log('audio: ' + this.mode);
    return this.mode;
};

Audio.prototype.tryCar = async function (file) {
    if (!fs.existsSync(SOMEIP)) return false;
    await this.init();
    await this.waitAvailable();
    try { await this.dropLeftovers(); } catch (e) { this.log('leftover sweep: ' + e.message); }
    const r = await this.cc.callMethod('connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
    this.log('connect ' + JSON.stringify(r));
    if (!r || (r.amError !== 'E_OK' && r.amError !== 'E_ALREADY_EXISTS')) throw new Error('connect: ' + (r && r.amError));
    this.connId = r.mainConnectionID === undefined || r.mainConnectionID === null ? -1 : r.mainConnectionID;
    const p = await this.mp.callMethod('playFile', { path: file, languageCode: LANG }, 5000);
    this.log('playFile ' + JSON.stringify(p));
    if (!p || p.EntError !== 'OK') throw new Error('playFile: ' + (p && p.EntError));
    this.mode = 'car';
    this._note(0, 0);
    this.log('audio: BMW MediaPlayer ' + path.basename(file));
    return true;
};

// playFile again on the live connection: the head -> full switch while the head still plays. A stopped
// player ignores it (the daemon's replayAt gives it a fresh connection instead).
Audio.prototype.replay = function (file) {
    if (!this.mp) { this.file = file; return Promise.resolve(); }   // local or clock: the seek after it plays the file
    const p = this.mp.callMethod('playFile', { path: file, languageCode: LANG }, 5000).then((r) => {
        this.log('replay ' + JSON.stringify(r));
        if (!r || r.EntError !== 'OK') throw new Error('playFile: ' + (r && r.EntError));
        this.file = file;
    });
    return p;
};

Audio.prototype.button = function (b) {
    if (!this.mp) return Promise.resolve();
    return this.mp.callMethod('sendButtonEvent', { button: b, action: 'PRESS' }, 3000).catch((e) => this.log(b + ': ' + e.message));
};

// setTime(0) is ignored by the car's player, so the start is asked as 1 ms
Audio.prototype.seek = function (ms) {
    const at = Math.max(0, Math.round(ms));
    this._note(at, this.total);
    if (this.mp) {
        return this.mp.callMethod('setTime', { newTimeElapsed: Math.max(1, at) }, 3000).catch((e) => this.log('setTime: ' + e.message));
    }
    if (this.child) { try { this.child.kill('SIGTERM'); } catch (e) { /* gone */ } this.child = null; }
    if (!this.paused && this.file) this._spawnLocal(this.file, at);
    return Promise.resolve();
};

Audio.prototype._localBin = function (file, ms) {
    if (process.platform === 'darwin' && !ms) return ['afplay', [file]];
    return ['ffplay', ['-nodisp', '-autoexit', '-ss', String((ms || 0) / 1000), file]];
};

Audio.prototype._spawnLocal = function (file, ms) {
    const spec = this._localBin(file, ms);
    try {
        const child = cp.spawn(spec[0], spec[1], { stdio: 'ignore' });
        child.on('error', () => { this.child = null; this.mode = 'clock'; });
        this.child = child;
        this.mode = 'local';
        return true;
    } catch (e) {
        this.mode = 'clock';
        return false;
    }
};

Audio.prototype.pause = function () {
    if (this.paused) return;
    const now = monoMs();
    this.elapsed = this.elapsed + (now - this.anchorMono);
    this.anchorMono = now;
    this.paused = true;
    if (this.mp) this.button('PAUSE');
    if (this.child) { try { this.child.kill('SIGTERM'); } catch (e) { /* gone */ } this.child = null; }
};

Audio.prototype.resume = function () {
    if (!this.paused) return;
    this.paused = false;
    this._note(this.elapsed, this.total);
    if (this.mp) this.button('PLAY');
    else if (this.file) this._spawnLocal(this.file, this.elapsed);
};

// Every exit path ends here. Safe to call twice.
Audio.prototype.stop = async function () {
    this.paused = false;
    this.file = null;
    if (this.child) { try { this.child.kill('SIGTERM'); } catch (e) { /* gone */ } this.child = null; }
    if (this.mp) {
        try { await this.mp.callMethod('sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 3000); } catch (e) { /* already stopped */ }
        if (this.cc && this.connId !== null && this.connId !== undefined) {
            try {
                if (this.connId === -1) throw new Error('no connection id');
                await this.cc.callMethod('disconnect', { mainConnectionID: this.connId }, 5000);
            } catch (e) {
                this.log('disconnect: ' + e.message + ', sweeping source ' + SOURCE_ID);
                try { await this.dropLeftovers(); } catch (e2) { /* the next play sweeps again */ }
            }
        }
    }
    this.mp = null;
    this.cc = null;
    this.connId = null;
    this.mode = 'none';
};

module.exports = { Audio, monoMs, IFACES };
