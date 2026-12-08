'use strict';
// Audio for a prepared audio.m4a.
// On the head unit this is BMW's MediaPlayer (playFile on OapGenericMedia), the
// same source and sink RideTube uses, and its currentItemTime is the clock
// viddec is paced with. Anywhere else, a local player (or a silent clock).
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const SOURCE_ID = 1046, SINK_ID = 1024, LANG = 7695972;
const SOMEIP = process.env.MGU_SOMEIP || '/usr/lib/someip.node';

function monoMs() {
    const t = process.hrtime();
    return t[0] * 1000 + Math.floor(t[1] / 1e6);
}

const seqEnum = (names) => ({ t: 'Enum', w: 1, e: names.split(' ').reduce((o, n, i) => { o[n] = i; return o; }, {}) });
const named = (n, t) => Object.assign({ n: n }, t);
const struct = function () { return { t: 'Struct', e: Array.prototype.slice.call(arguments) }; };
const u16 = (n) => ({ n: n, t: 'UInt16' });
const u32 = (n) => ({ n: n, t: 'UInt32' });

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
        events: {},
        eventGroups: { fields: { 32769: [1], 32783: [1] }, events: {} }
    };
}

function Audio(log) {
    this.log = log || function () {};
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
}

Audio.prototype.sample = function () {
    return { elapsed: Math.max(0, Math.round(this.elapsed)), mono: this.anchorMono, total: this.total || 0, paused: this.paused, mode: this.mode };
};

Audio.prototype._note = function (elapsed, total) {
    this.elapsed = elapsed;
    if (total) this.total = total;
    this.anchorMono = monoMs();
};

Audio.prototype.tryCar = async function (file) {
    if (!fs.existsSync(SOMEIP)) return false;
    const someip = require(SOMEIP);
    const cc = await someip.buildProxy(builtin('CommandControl'), '1');
    await cc.init();
    const mp = await someip.buildProxy(builtin('MediaPlayer'), 'OapGenericMedia');
    await mp.init();
    const self = this;
    mp.subscribe({ name: 'currentItemTime', onReceive: (v) => {
        if (v && typeof v.elapsed === 'number') self._note(v.elapsed, v.total || 0);
    } });
    const r = await cc.callMethod('connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
    if (!r || (r.amError !== 'E_OK' && r.amError !== 'E_ALREADY_EXISTS')) throw new Error('audio connect: ' + (r && r.amError));
    this.connId = r.mainConnectionID;
    const p = await mp.callMethod('playFile', { path: file, languageCode: LANG }, 5000);
    if (!p || p.EntError !== 'OK') throw new Error('playFile: ' + (p && p.EntError));
    this.cc = cc;
    this.mp = mp;
    this.mode = 'car';
    this.paused = false;
    this._note(0, 0);
    this.log('audio: BMW MediaPlayer ' + file);
    return true;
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

Audio.prototype.play = async function (file) {
    await this.stop();
    this.file = file;
    this.paused = false;
    this._note(0, 0);
    if (!file || !fs.existsSync(file)) {
        this.mode = 'clock';
        this.log('audio: no audio.m4a, clock only');
        return this.mode;
    }
    try {
        if (await this.tryCar(file)) return this.mode;
    } catch (e) {
        this.log('audio: MediaPlayer unavailable (' + e.message + ')');
        this.cc = null;
        this.mp = null;
    }
    if (process.env.VIDFATS_SILENT === '1') this.mode = 'clock';   // the tests: nothing is played aloud
    else this._spawnLocal(file, 0);
    this._note(0, 0);
    this.log('audio: ' + this.mode);
    return this.mode;
};

Audio.prototype.pause = function () {
    if (this.paused) return;
    const now = monoMs();
    this.elapsed = this.elapsed + (now - this.anchorMono);
    this.anchorMono = now;
    this.paused = true;
    if (this.mp) this.mp.callMethod('sendButtonEvent', { button: 'PAUSE', action: 'PRESS' }, 3000).catch((e) => this.log('pause: ' + e.message));
    if (this.child) { try { this.child.kill('SIGTERM'); } catch (e) { /* gone */ } this.child = null; }
};

Audio.prototype.resume = function () {
    if (!this.paused) return;
    this.paused = false;
    this._note(this.elapsed, this.total);
    if (this.mp) this.mp.callMethod('sendButtonEvent', { button: 'PLAY', action: 'PRESS' }, 3000).catch((e) => this.log('resume: ' + e.message));
    else if (this.file) this._spawnLocal(this.file, this.elapsed);
};

Audio.prototype.seek = function (ms) {
    const at = Math.max(0, Math.round(ms));
    this._note(at, this.total);
    if (this.mp) {
        this.mp.callMethod('setTime', { newTimeElapsed: Math.max(1, at) }, 3000).catch((e) => this.log('setTime: ' + e.message));
        return;
    }
    if (this.child) { try { this.child.kill('SIGTERM'); } catch (e) { /* gone */ } this.child = null; }
    if (!this.paused && this.file) this._spawnLocal(this.file, at);
};

Audio.prototype.stop = async function () {
    this.paused = false;
    this.file = null;
    if (this.child) { try { this.child.kill('SIGTERM'); } catch (e) { /* gone */ } this.child = null; }
    if (this.mp) {
        try { await this.mp.callMethod('sendButtonEvent', { button: 'STOP', action: 'PRESS' }, 3000); } catch (e) { /* already stopped */ }
        if (this.cc && this.connId !== null && this.connId !== undefined) {
            try { await this.cc.callMethod('disconnect', { mainConnectionID: this.connId }, 5000); } catch (e) { /* leftover sweep is the next play */ }
        }
    }
    this.mp = null;
    this.cc = null;
    this.connId = null;
    this.mode = 'none';
};

module.exports = { Audio, monoMs };
