'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// The uids vidfats-d depends on, read and picked as jap-ridetube-d does (its ytd.js; the rules are
// mgu-updater's js/uids.js):
//
// - the fetch uid. mgu-uplink lets out only the uids it lists, never root, so the internet helper runs
//   as a uid of the daemon's own: the lowest number above MainApp's app uid ranges that nothing else
//   holds, kept in state/uids.json, written to state/internet-uids (component.json "uids": the deploy
//   tool copies it into the uplink's uids.d) and, while the uplink is installed, into that drop-in.
// - the app's uid, from MainApp's registry: ctl.sock belongs to it alone.
// Node 8: no ?. / ??.
const fs = require('fs');
const path = require('path');

const SELF = 'vidfats-d';
const MAX_UID = 60000; // login.defs UID_MAX
const MAINAPPS = [{ root: '/usr/lib/oap-mainapp', hmi: 'HmiMain3D' }, { root: '/usr/lib/oap-mainapp21', hmi: 'Hmi8' }];

function defaults() {
    return {
        stateDir: '/var/opt/vidfats-d/state', etcDir: '/etc', oapRoot: '/var/opt/public/oap', toolRoot: '/var/opt',
        procDir: '/proc', mainapps: MAINAPPS, mgrUid: 12201, log: function () {}
    };
}

const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n'); } catch (e) { return []; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const list = (d) => { try { return fs.readdirSync(d); } catch (e) { return []; } };
const isId = (n) => n > 0 && n === Math.floor(n);
const inRanges = (cfg, u) => !!cfg && cfg.ranges.some((r) => u >= r.min && u <= r.max);

function mkdirp(p) {
    if (fs.existsSync(p)) return;
    mkdirp(path.dirname(p));
    try { fs.mkdirSync(p); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

// MainApp's app uid ranges [{min,max}] and own uids, from the config of the MainApp the unit runs; null unknown
function mainappRanges(o) {
    const have = o.mainapps.filter((m) => fs.existsSync(path.join(m.root, 'config', 'base.json')));
    let m = have.length === 1 ? have[0] : null;
    if (have.length > 1) {
        const running = list(o.procDir).filter((n) => /^\d+$/.test(n)).map((n) => (lines(path.join(o.procDir, n, 'comm'))[0] || '').trim());
        const which = have.filter((x) => running.indexOf(x.hmi) >= 0);
        m = which.length === 1 ? which[0] : null;
    }
    const c = m && readJson(path.join(m.root, 'config', 'base.json'));
    if (!c) return null;
    const rse = c.usableUidsAndGidsRse || {};
    const ranges = [c.usableUidsAndGids].concat(Object.keys(rse).map((k) => rse[k]))
        .filter((r) => r && isId(Number(r.min)) && Number(r.max) >= Number(r.min)).map((r) => ({ min: Number(r.min), max: Number(r.max) }));
    return ranges.length ? { ranges: ranges, own: (Array.isArray(c.mainAppUids) ? c.mainAppUids : []).map(Number).filter(isId) } : null;
}

// every uid and gid in use: /etc/passwd and group, OAP apps (oap_<uid> folders, MainApp's registry and
// uids.txt), other components' uplink drop-ins, mgu-updater's and jap-ridetube-d's uids.json, MainApp's own;
// procs: running ones too
function takenIds(o, cfg, procs) {
    const ids = {};
    const add = (v) => { const n = Number(v); if (String(v).trim() !== '' && isId(n)) ids[n] = true; };
    lines(path.join(o.etcDir, 'passwd')).forEach((l) => { const f = l.split(':'); add(f[2] || ''); add(f[3] || ''); });
    lines(path.join(o.etcDir, 'group')).forEach((l) => add(l.split(':')[2] || ''));
    list(o.oapRoot).forEach((n) => { const m = /^oap_(\d+)$/.exec(n); if (m) add(m[1]); });
    const mgr = path.join(o.oapRoot, 'oap_' + o.mgrUid);
    list(path.join(mgr, 'data', 'apps')).forEach((n) => { const e = readJson(path.join(mgr, 'data', 'apps', n)); add(e && e.userId !== undefined ? e.userId : ''); });
    lines(path.join(mgr, 'security', 'uids.txt')).forEach((l) => add(l.split('=')[0]));
    const dropins = path.join(o.toolRoot, 'mgu-uplink', 'uids.d');
    list(dropins).filter((n) => n !== SELF && !/^\./.test(n))
        .forEach((n) => lines(path.join(dropins, n)).forEach((l) => l.split('#')[0].split(/[\s,]+/).forEach(add)));
    // a uid another tool keeps for itself but has in no uplink drop-in (jap-ridetube-d's web uid)
    list(o.toolRoot).filter((n) => n !== SELF).forEach((n) => {
        const kept = readJson(path.join(o.toolRoot, n, 'state', 'uids.json')) || {};
        Object.keys(kept).forEach((k) => add(kept[k]));
    });
    (cfg ? cfg.own : []).forEach(add);
    if (procs) {
        list(o.procDir).filter((n) => /^\d+$/.test(n)).forEach((pid) => lines(path.join(o.procDir, pid, 'status')).forEach((l) => {
            const m = /^[UG]id:\s+(.*)$/.exec(l);
            if (m) m[1].split(/\s+/).forEach(add);
        }));
    }
    return ids;
}

function writeIfChanged(file, text, mode) {
    try { if (fs.readFileSync(file, 'utf8') === text) return; } catch (e) { /* not there yet */ }
    fs.writeFileSync(file + '.tmp', text, { mode: mode });
    fs.renameSync(file + '.tmp', file);
}

// the kept fetch uid while nothing else holds it, else a new pick; null: none (the log says why)
function pickFetchUid(o) {
    const map = readJson(path.join(o.stateDir, 'uids.json')) || {};
    const kept = Number(map.fetch);
    const cfg = mainappRanges(o);
    let uid = null;
    if (isId(kept) && kept <= MAX_UID && !takenIds(o, cfg, false)[kept] && !inRanges(cfg, kept)) uid = kept;
    else if (cfg) {
        const all = takenIds(o, cfg, true), low = Math.max.apply(null, cfg.ranges.map((r) => r.max)) + 1;
        let u = low;
        while (u <= MAX_UID && (all[u] || inRanges(cfg, u))) u++;
        if (u <= MAX_UID) { uid = u; o.log('internet uid: ' + u + (isId(kept) ? ' (' + kept + ' is taken)' : '')); }
    }
    if (uid === null) {
        o.log('internet uid: none: ' + (cfg ? 'no free uid below ' + MAX_UID : "MainApp's config/base.json (its app uid ranges) cannot be read"));
        return null;
    }
    if (!fs.existsSync(o.stateDir)) { mkdirp(path.dirname(o.stateDir)); fs.mkdirSync(o.stateDir, 0o700); }
    writeIfChanged(path.join(o.stateDir, 'uids.json'), JSON.stringify({ fetch: uid }) + '\n', 0o644);
    writeIfChanged(path.join(o.stateDir, 'internet-uids'), uid + '\n', 0o644);
    const uplink = path.join(o.toolRoot, 'mgu-uplink');
    if (fs.existsSync(path.join(uplink, 'current')) || fs.existsSync(path.join(uplink, 'uids.d'))) {
        try { mkdirp(path.join(uplink, 'uids.d')); writeIfChanged(path.join(uplink, 'uids.d', SELF), uid + '\n', 0o644); } catch (e) { o.log('internet uid: uplink drop-in: ' + e.message); }
    }
    return uid;
}

// Every app can write /var/opt/public/oap (group mgu_persist), so one could rename MainApp's folder and
// plant a registry of its own: a path is trusted only when each part from oap_<mgr> down is no symlink,
// owned by MainApp (or root) and not world-writable.
function regOk(o, p) {
    const top = path.join(o.oapRoot, 'oap_' + o.mgrUid), parts = path.relative(top, p).split(path.sep);
    let cur = top;
    for (let i = 0; i <= parts.length; i++) {
        if (i > 0) cur = path.join(cur, parts[i - 1]);
        let st;
        try { st = fs.lstatSync(cur); } catch (e) { return false; }
        if (st.isSymbolicLink() || (st.uid !== o.mgrUid && st.uid !== 0) || (st.mode & 0o002)) return false;
    }
    return true;
}

// The uid MainApp's registry gives the app <id>: a number inside MainApp's app uid ranges (unchecked
// while those are unknown), never `not` (the fetch uid). null: not known; 0: the registry lists fine
// and has no such app (uninstalled: its old uid may go to another app).
function appUid(o, id, not) {
    const dir = path.join(o.oapRoot, 'oap_' + o.mgrUid, 'data', 'apps'), f = path.join(dir, id + '.json');
    if (!regOk(o, dir)) return null;
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return null; }
    if (names.indexOf(id + '.json') < 0) return 0;
    const e = regOk(o, f) ? readJson(f) : null, v = e && e.userId;
    const u = typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)) ? Number(v) : NaN;
    const cfg = mainappRanges(o);
    return isId(u) && u <= MAX_UID && u !== not && (!cfg || inRanges(cfg, u)) ? u : null;
}

module.exports = { defaults, pickFetchUid, appUid, mainappRanges, inRanges, mkdirp, writeIfChanged, readJson, SELF, MAX_UID };
