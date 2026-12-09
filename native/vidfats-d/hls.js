'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// HLS playlists: parsing, and which rendition this head unit can play. No I/O.
// The decoder (viddec) takes 8-bit H.264 only and the car's player is given AAC in an MP4, so a
// title offered only as HEVC, VP9, AV1, AC-3 or E-AC-3 is refused here with the reason, before
// anything is downloaded. Node 8: no ?. / ??.
const URL = require('url').URL;

// a refusal the user is shown as it is; trying again would not help
function unplayable(msg) { return Object.assign(new Error(msg), { unplayable: true }); }

function attrs(s) {
    const out = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^",]*)/g;
    let m;
    while ((m = re.exec(s))) out[m[1]] = m[2].charAt(0) === '"' ? m[2].slice(1, -1) : m[2].trim();
    return out;
}

function lines(text) {
    return String(text).replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l);
}

function resolve(ref, base) {
    return new URL(ref, base).href;
}

// what the address answered with: 'master' | 'media' | 'dash' | 'html' | 'unknown'
function kind(text) {
    const head = String(text).slice(0, 2048).replace(/^\uFEFF/, '').trim();
    if (/^#EXTM3U/.test(head)) return /#EXT-X-STREAM-INF/.test(text) ? 'master' : 'media';
    if (/<MPD[\s>]/.test(head)) return 'dash';
    if (/^<(!doctype|html|head|body|script)/i.test(head)) return 'html';
    return 'unknown';
}

function videoCodec(c) {
    if (/^avc[13]/.test(c)) return 'h264';
    if (/^(hvc1|hev1)/.test(c)) return 'hevc';
    if (/^(dvh1|dvhe|dva1|dvav)/.test(c)) return 'dolby';
    if (/^(vp09|vp9|vp08|vp8)/.test(c)) return 'vp9';
    if (/^av01/.test(c)) return 'av1';
    return null;
}

function audioCodec(c) {
    if (/^mp4a\.40\.(34|33|32)$/.test(c) || /^mp4a\.(69|6b)$/i.test(c)) return 'mp3';
    if (/^mp4a/.test(c)) return 'aac';
    if (/^ac-3/.test(c)) return 'ac3';
    if (/^ec-3/.test(c)) return 'eac3';
    if (/^opus/i.test(c)) return 'opus';
    if (/^flac/i.test(c)) return 'flac';
    return null;
}

// CODECS="avc1.640028,mp4a.40.2" -> {video, audio}: a name from above, null when the list names none
function codecs(list) {
    const out = { video: null, audio: null, given: !!list };
    String(list || '').split(',').map((c) => c.trim()).filter((c) => c).forEach((c) => {
        const v = videoCodec(c), a = audioCodec(c);
        if (v && !out.video) out.video = v;
        if (a && !out.audio) out.audio = a;
    });
    return out;
}

function parseMaster(text, base) {
    const out = { variants: [], audio: [] };
    const ls = lines(text);
    for (let i = 0; i < ls.length; i++) {
        const l = ls[i];
        if (l.indexOf('#EXT-X-MEDIA:') === 0) {
            const a = attrs(l.slice(13));
            if (a.TYPE !== 'AUDIO') continue;
            out.audio.push({
                group: a['GROUP-ID'] || '', name: a.NAME || '', lang: a.LANGUAGE || '',
                def: a.DEFAULT === 'YES', auto: a.AUTOSELECT === 'YES',
                codec: codecs(a.CODECS).audio,
                url: a.URI ? resolve(a.URI, base) : null
            });
        } else if (l.indexOf('#EXT-X-STREAM-INF:') === 0) {
            const a = attrs(l.slice(18));
            let j = i + 1;
            while (j < ls.length && ls[j].charAt(0) === '#') j++;
            if (j >= ls.length) break;
            const res = /^(\d+)x(\d+)$/.exec(a.RESOLUTION || '');
            out.variants.push({
                url: resolve(ls[j], base),
                bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0,
                width: res ? Number(res[1]) : 0, height: res ? Number(res[2]) : 0,
                fps: Number(a['FRAME-RATE']) || 0,
                codecs: codecs(a.CODECS), audio: a.AUDIO || ''
            });
            i = j;
        }
    }
    return out;
}

function parseMedia(text, base) {
    const out = { segments: [], endlist: false, live: true, duration: 0, encrypted: null };
    const ls = lines(text);
    let seq = 0, key = null, map = null, dur = 0, range = null, disc = false, lastEnd = {};
    for (let i = 0; i < ls.length; i++) {
        const l = ls[i];
        if (l.charAt(0) !== '#') {
            const url = resolve(l, base);
            if (range && range.offset === null) range.offset = lastEnd[url] || 0;
            if (range) lastEnd[url] = range.offset + range.length;
            out.segments.push({ url: url, duration: dur, seq: seq, key: key, map: map, range: range, discontinuity: disc });
            out.duration += dur;
            seq++; dur = 0; range = null; disc = false;
            continue;
        }
        if (l.indexOf('#EXTINF:') === 0) dur = parseFloat(l.slice(8)) || 0;
        else if (l.indexOf('#EXT-X-MEDIA-SEQUENCE:') === 0) seq = Number(l.slice(22)) || 0;
        else if (l.indexOf('#EXT-X-DISCONTINUITY') === 0 && l.indexOf('#EXT-X-DISCONTINUITY-SEQUENCE') !== 0) disc = true;
        else if (l === '#EXT-X-ENDLIST') out.endlist = true;
        else if (l.indexOf('#EXT-X-PLAYLIST-TYPE:') === 0) { if (l.slice(21).trim() === 'VOD') out.live = false; }
        else if (l.indexOf('#EXT-X-BYTERANGE:') === 0) {
            const m = /^(\d+)(?:@(\d+))?/.exec(l.slice(17));
            if (m) range = { length: Number(m[1]), offset: m[2] !== undefined ? Number(m[2]) : null };
        } else if (l.indexOf('#EXT-X-KEY:') === 0) {
            const a = attrs(l.slice(11));
            if (!a.METHOD || a.METHOD === 'NONE') key = null;
            else {
                key = { method: a.METHOD, url: a.URI ? resolve(a.URI, base) : null, iv: a.IV || null, format: a.KEYFORMAT || 'identity' };
                if (!out.encrypted) out.encrypted = a.METHOD + (key.format !== 'identity' ? ' (' + key.format + ')' : '');
            }
        } else if (l.indexOf('#EXT-X-MAP:') === 0) {
            const a = attrs(l.slice(11));
            const m = /^(\d+)@(\d+)$/.exec(a.BYTERANGE || '');
            map = a.URI ? { url: resolve(a.URI, base), range: m ? { length: Number(m[1]), offset: Number(m[2]) } : null } : null;
        }
    }
    if (out.endlist) out.live = false;
    return out;
}

const NAMES = {
    hevc: 'HEVC (H.265)', vp9: 'VP9', av1: 'AV1', dolby: 'Dolby Vision',
    ac3: 'Dolby Digital (AC-3)', eac3: 'Dolby Digital Plus (E-AC-3)', mp3: 'MP3', opus: 'Opus', flac: 'FLAC'
};

// The variant to play, and its audio rendition (null: the audio is inside the variant's own segments).
// The best H.264 + AAC picture at most maxHeight tall, 30 fps or less before a faster one. A variant
// that names no CODECS is taken as playable: the segments say what they are, and the fetch refuses then.
function choose(master, maxHeight) {
    const max = maxHeight || 1080;
    const why = {};
    const ok = master.variants.filter((v) => {
        const c = v.codecs;
        if (c.video && c.video !== 'h264') { why[c.video] = true; return false; }
        if (c.audio && c.audio !== 'aac') { why[c.audio] = true; return false; }
        return true;
    });
    if (!ok.length) {
        const names = Object.keys(why).map((k) => NAMES[k] || k);
        throw unplayable('This title is offered only as ' + (names.join(', ') || 'formats this car cannot play') + '. VidFats plays H.264 video with AAC audio.');
    }
    let fit = ok.filter((v) => !v.height || v.height <= max);
    if (!fit.length) {
        // nothing small enough: the smallest there is, if the decoder still takes it (viddec: at most 2048 wide)
        const small = ok.slice().sort((a, b) => a.height - b.height)[0];
        if (small.width > 2048 || small.height > 1152) throw unplayable('This title is offered in H.264 only above 1080p (' + small.width + 'x' + small.height + '), which the decoder cannot take.');
        fit = [small];
    }
    fit.sort((a, b) => {
        const fa = a.fps > 30.5 ? 1 : 0, fb = b.fps > 30.5 ? 1 : 0;
        return fa - fb || b.height - a.height || b.bandwidth - a.bandwidth;
    });
    const v = fit[0];
    let audio = null;
    if (v.audio) {
        // the group's AAC rendition, if it has one: the DEFAULT is often the Dolby one, and the car
        // has no path for that
        const group = master.audio.filter((a) => a.group === v.audio);
        const withUrl = group.filter((a) => a.url);
        const aac = withUrl.filter((a) => a.codec === 'aac');
        const pool = aac.length ? aac : withUrl;
        const pick = pool.filter((a) => a.def)[0] || pool.filter((a) => a.auto)[0] || pool[0];
        if (pick) audio = pick;
        else if (withUrl.length && withUrl.every((a) => a.codec && a.codec !== 'aac')) {
            throw unplayable('This title\'s sound is ' + NAMES[withUrl[0].codec] + '. VidFats plays AAC only.');
        }
    }
    return { variant: v, audio: audio };
}

module.exports = { attrs, kind, codecs, parseMaster, parseMedia, choose, resolve, NAMES };
