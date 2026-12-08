'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// One HTTPS GET, as the head unit needs it: names resolved through the uplink's own DNS servers (the
// unit's resolver answers no internet names), redirects followed to https only, a size cap and one
// deadline for the whole answer. Plain http only to this machine (the tests' server). Node 8.
const fs = require('fs');
const dns = require('dns');
const http = require('http');
const https = require('https');
const url = require('url');

const LEASE = '/run/mgu-uplink/lease.json';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
// the day this build was made: a head unit clock before it is wrong, and every certificate then looks not yet valid
const BUILT = '2026-12-07';

// jap-ridetube-d's uplinkLookup; a newer Node asks with {all: true}
function lookupFor(leaseFile) {
    let servers = [];
    try { servers = (JSON.parse(fs.readFileSync(leaseFile || LEASE, 'utf8')).dns || []).filter((x) => typeof x === 'string'); } catch (e) { /* no lease: the system resolver */ }
    if (!servers.length) return undefined;
    const r = new dns.Resolver();
    r.setServers(servers);
    return function (host, opts, cb) {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        r.resolve4(host, (e, a) => (e ? cb(e) : opts && opts.all ? cb(null, a.map((address) => ({ address: address, family: 4 }))) : cb(null, a[0], 4)));
    };
}

function why(e) {
    const code = e && e.code;
    if (Date.now() < Date.parse(BUILT) && /CERT_NOT_YET_VALID|CERT_HAS_EXPIRED/.test(String(code))) {
        return 'the head unit\'s clock is wrong (' + new Date().toISOString().slice(0, 10) + '), so secure connections fail';
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ESERVFAIL' || code === 'ETIMEOUT' || code === 'ECONNREFUSED' && /:53$/.test(String(e.message))) return 'no internet (the name could not be looked up)';
    if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'EPERM' || code === 'EACCES') return 'no internet on the car (' + code + ')';
    return e && e.message ? e.message : String(e);
}

// opts: {timeoutMs, maxBytes, lookup, headers, range: {offset, length}} -> {status, headers, body, url}
function get(target, opts) {
    opts = opts || {};
    const deadline = Date.now() + (opts.timeoutMs || 15000);
    const once = (u, hops) => new Promise((resolve, reject) => {
        let p;
        try { p = new url.URL(u); } catch (e) { return reject(new Error('not an https address')); }
        const loop = p.protocol === 'http:' && /^(127\.0\.0\.1|localhost)$/.test(p.hostname);
        if (p.protocol !== 'https:' && !loop) return reject(new Error('not an https address'));
        const headers = Object.assign({ 'User-Agent': UA, Accept: '*/*' }, opts.headers || {});
        if (opts.range) headers.Range = 'bytes=' + opts.range.offset + '-' + (opts.range.offset + opts.range.length - 1);
        let done = false, timer = null, req = null;
        const finish = (e, v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (e) { try { req.abort(); } catch (x) { /* gone */ } reject(Object.assign(new Error(why(e)), { code: e.code })); } else resolve(v);
        };
        req = (loop ? http : https).request({ hostname: p.hostname, port: p.port || undefined, path: p.pathname + p.search, method: 'GET', headers: headers, lookup: loop ? undefined : opts.lookup }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (hops >= 5) return finish(new Error('too many redirects'));
                let next;
                try { next = new url.URL(res.headers.location, u).href; } catch (e) { return finish(new Error('bad redirect')); }
                done = true;
                clearTimeout(timer);
                return once(next, hops + 1).then(resolve, reject);
            }
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size > (opts.maxBytes || 8 << 20)) return finish(new Error('answer too big'));
                chunks.push(c);
                return undefined;
            });
            res.on('end', () => finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), url: u }));
            res.on('error', finish);
            return undefined;
        });
        timer = setTimeout(() => finish(new Error('timeout')), Math.max(1, deadline - Date.now()));
        req.on('error', finish);
        req.end();
        return undefined;
    });
    return once(target, 0);
}

// a body whose status is 200 (206 for a range); a few tries, for a link that drops while driving
async function fetchBody(target, opts, tries) {
    let last = null;
    for (let i = 0; i < (tries || 1); i++) {
        if (i) await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, i - 1)));
        try {
            const r = await get(target, opts);
            if (r.status === 200 || r.status === 206) return r;
            last = new Error('HTTP ' + r.status);
            if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) break;
        } catch (e) {
            last = e;
            if (/not an https address|clock is wrong/.test(e.message)) break;
        }
    }
    throw last;
}

module.exports = { get, fetchBody, lookupFor, why, LEASE, BUILT };
