'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// The address of a title's video, from the same sources WatchSeries plays, by TMDB id: VixSRC, then
// VidNest. Each source answers with the address of the title's HLS playlist, which hlsfetch.js then
// pulls exactly like any other stream. What the daemon passes:
//
//   {id, type: 'movie' | 'tv', season, episode (a show's episode), title, year, list: [source, ...]}
//
// A source is tried only when the one before it failed; the first that names a playlist wins. Every
// request goes through get.js (the uplink's DNS, https only, one deadline). Node 8: no ?. / ??.

const crypto = require('crypto');
const net = require('./get');
const URL = require('url').URL;   // the global one is Node 10's

const DEFAULTS = { vix: 'https://vixsrc.to', vidnest: 'https://promox.vidnest.fun/hollymoviehd' };

// A small answer: a source's JSON, or the player page it points at
function text(url, lookup, headers) {
    return net.fetchBody(url, { lookup: lookup, timeoutMs: 15000, maxBytes: 4 << 20, headers: headers || {} }, 2)
        .then((r) => r.body.toString('utf8'));
}

const json = (t, what) => {
    try { return JSON.parse(t); } catch (e) { throw new Error(what + ': the answer was not JSON'); }
};

// the source answered and said the video is not there (or not in a playable form): its reason may
// reach the caller; a transport failure may not (the refusal stays general, the log keeps the reason)
const noVideo = (msg) => { const e = new Error(msg); e.noVideo = true; return e; };

// ---------------------------------------------------------------- VixSRC
// /api/movie/{id} and /api/tv/{id}/{season}/{episode} answer {src: /embed/...}; the embed page (with a
// referer, like the site that embeds it) carries window.streams and window.masterPlaylist, and the
// playlist address is the active stream with the master playlist's parameters.
function vixsrc(q, lookup, b) {
    const VIX = b.vix;
    const api = q.type === 'tv'
        ? VIX + '/api/tv/' + q.id + '/' + q.season + '/' + q.episode
        : VIX + '/api/movie/' + q.id;
    return text(api, lookup, { Accept: 'application/json' }).catch((e) => {
        if (e && e.message === 'HTTP 404') throw noVideo('VixSRC has no video for this title');
        throw e;
    }).then((t) => {
        const body = json(t, 'VixSRC');
        if (typeof body.src !== 'string' || !body.src) throw noVideo('VixSRC has no video for this title');
        const embed = /^https:\/\//.test(body.src) ? body.src : VIX + body.src;
        return text(embed, lookup, { Referer: 'https://watchseries.bar/', Origin: 'https://watchseries.bar' });
    }).then((page) => {
        const sm = /window\.streams\s*=\s*(\[[\s\S]*?\])\s*;/.exec(page);
        const mm = /window\.masterPlaylist\s*=\s*\{([\s\S]{0,500}?)\}/.exec(page);
        if (!sm || !mm) throw new Error('VixSRC: the player page has no stream');
        const streams = json(sm[1], 'VixSRC');
        const pick = (streams.filter((s) => s && s.url && s.active)[0]) || (streams.filter((s) => s && s.url)[0]);
        if (!pick) throw noVideo('VixSRC has no video for this title');
        const params = {};
        (mm[1].match(/'(\w+)'\s*:\s*'([^']*)'/g) || []).forEach((p) => {
            const kv = p.match(/'(\w+)'\s*:\s*'([^']*)'/);
            params[kv[1]] = kv[2];
        });
        const addr = new URL(pick.url);
        Object.keys(params).forEach((k) => { if (params[k]) addr.searchParams.append(k, params[k]); });
        addr.searchParams.append('lang', 'en');
        return addr.href;
    });
}

// ---------------------------------------------------------------- VidNest
// The player page's own source: one address per title, the answer an AES-256-GCM cipher (the key the
// page derives from the answer's nonce and its own constant); inside it the streams, and the HLS one
// is the answer. /hollymoviehd/tv/{id}/{s}/{e} and /hollymoviehd/movie/{id}.
const VN_SECRET = 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2';
function vnNonce() {
    return crypto.randomBytes(16).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function vnDecrypt(body) {
    if (!body || body.v !== 2 || typeof body.d !== 'string') return body;
    const raw = Buffer.from(body.d.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const iv = raw.slice(0, 12), ct = raw.slice(12);
    if (iv.length !== 12 || ct.length < 16) throw new Error('VidNest has no video for this title');
    const key = crypto.createHash('sha256').update(body.n + '|' + VN_SECRET, 'utf8').digest();
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(ct.slice(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.slice(0, ct.length - 16)), d.final()]);
    try { return JSON.parse(plain.toString('utf8')); } catch (e) { throw new Error('VidNest: the video is not there'); }
}
const fmtRank = (f) => (/1080/i.test(f || '') ? 3 : /720/i.test(f || '') ? 2 : /540|480/i.test(f || '') ? 1 : 0);
function vidnest(q, lookup, b) {
    const p = q.type === 'tv'
        ? b.vidnest + '/tv/' + q.id + '/' + q.season + '/' + q.episode
        : b.vidnest + '/movie/' + q.id;
    return text(p + '?_n=' + vnNonce(), lookup, { Referer: 'https://vidnest.fun/', Origin: 'https://vidnest.fun' })
        .then((t) => vnDecrypt(json(t, 'VidNest')))
        .then((body) => {
            if (!body || typeof body !== 'object') throw noVideo('VidNest has no video for this title');
            if (body.error || body.success === false) throw noVideo(String(body.error || body.status || 'no video'));
            const all = body.streams || body.sources || [];
            const list = all.filter((s) => s && typeof s.url === 'string' && s.url && (s.type === 'hls' || /\.m3u8(?:\?|$)/i.test(s.url)));
            if (!list.length) throw noVideo(all.length
                ? 'VidNest has this title in a format this car cannot play'
                : 'VidNest has no video for this title');
            list.sort((a, b2) => fmtRank(b2.videoFormat) - fmtRank(a.videoFormat));
            return list[0].url;
        });
}

// ---------------------------------------------------------------- the answer to a title
const ALL = { vixsrc: vixsrc, vidnest: vidnest };

// only the names that are sources, in the order given, no one twice
function list(names) {
    const out = [];
    (names || []).forEach((n) => { if (ALL[n] && out.indexOf(n) < 0) out.push(n); });
    return out;
}

// q: {id, type, season, episode, title, year, list, bases (the tests: loopback addresses)};
// emit(event) for the log; resolves to the playlist address
async function resolve(q, lookup, emit) {
    const used = list(q.list);
    if (!used.length) throw new Error('no video source is set');
    const bases = Object.assign({}, DEFAULTS, q.bases || {});
    let last = null;
    for (let i = 0; i < used.length; i++) {
        const name = used[i];
        try {
            const url = await ALL[name](q, lookup, bases);
            if (emit) emit({ ev: 'source', name: name });
            return url;
        } catch (e) {
            last = e;
            if (emit) emit({ ev: 'source', name: name, error: e && e.message ? e.message : String(e) });
        }
    }
    if (last && last.noVideo) throw last;
    throw new Error('No video source has this title right now');
}

module.exports = { resolve, list, DEFAULTS, VN_SECRET };
