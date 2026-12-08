'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// HLS segments -> H.264 access units (Annex-B) and raw AAC frames, each with its time in 90 kHz ticks.
// Three containers: MPEG-TS, fragmented MP4 (the boxes as jap-ridetube-d's ytfetch.py reads them) and
// packed AAC. Anything the car cannot play (HEVC, 10-bit, AC-3, DRM) throws an Error whose message is
// shown to the user as it is. No I/O. Node 8: no ?. / ??, no BigInt.

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const START3 = Buffer.from([0, 0, 1]);

function unplayable(msg) { return Object.assign(new Error(msg), { unplayable: true }); }

// ---------------------------------------------------------------- H.264

// [{type, start, end}] of the NAL units in an Annex-B buffer (start: the NAL header byte)
function nals(buf) {
    const out = [];
    let i = buf.indexOf(START3);
    while (i >= 0) {
        const s = i + 3;
        const n = buf.indexOf(START3, s);
        let e = n < 0 ? buf.length : n;
        while (e > s && buf[e - 1] === 0) e--;   // the next start code's leading zero, or padding
        if (e > s) out.push({ type: buf[s] & 0x1f, start: s, end: e });
        i = n;
    }
    return out;
}

function Bits(nal) {
    // the NAL's payload without its emulation prevention bytes (00 00 03 -> 00 00)
    const b = Buffer.alloc(nal.length);
    let n = 0, zeros = 0;
    for (let i = 1; i < nal.length; i++) {
        if (zeros >= 2 && nal[i] === 3) { zeros = 0; continue; }
        zeros = nal[i] === 0 ? zeros + 1 : 0;
        b[n++] = nal[i];
    }
    this.b = b.slice(0, n);
    this.p = 0;
}
Bits.prototype.u = function (n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
        const byte = this.b[this.p >> 3];
        if (byte === undefined) throw new Error('SPS too short');
        v = v * 2 + ((byte >> (7 - (this.p & 7))) & 1);
        this.p++;
    }
    return v;
};
Bits.prototype.ue = function () {
    let z = 0;
    while (this.u(1) === 0) { if (++z > 31) throw new Error('bad SPS'); }
    return z ? (Math.pow(2, z) - 1 + this.u(z)) : 0;
};
Bits.prototype.se = function () {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -(k / 2);
};

const HIGH = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];
// the picture an SPS describes: {w, h, profile, depth}
function spsInfo(nal) {
    const r = new Bits(nal);
    const profile = r.u(8);
    r.u(16);
    r.ue();
    let chroma = 1, depth = 8;
    if (HIGH.indexOf(profile) >= 0) {
        chroma = r.ue();
        if (chroma === 3) r.u(1);
        depth = 8 + r.ue();
        depth = Math.max(depth, 8 + r.ue());
        r.u(1);
        if (r.u(1)) {
            for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
                if (!r.u(1)) continue;
                let last = 8, next = 8;
                for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
                    if (next !== 0) next = (last + r.se() + 256) % 256;
                    last = next === 0 ? last : next;
                }
            }
        }
    }
    r.ue();
    const poc = r.ue();
    if (poc === 0) r.ue();
    else if (poc === 1) {
        r.u(1); r.se(); r.se();
        for (let n = r.ue(); n > 0; n--) r.se();
    }
    r.ue(); r.u(1);
    const wMbs = r.ue() + 1, hMap = r.ue() + 1;
    const frames = r.u(1);
    if (!frames) r.u(1);
    r.u(1);
    let l = 0, rr = 0, t = 0, bt = 0;
    if (r.u(1)) { l = r.ue(); rr = r.ue(); t = r.ue(); bt = r.ue(); }
    const cx = chroma === 0 || chroma === 3 ? 1 : 2;
    const cy = (chroma === 1 ? 2 : 1) * (2 - frames);
    return { w: wMbs * 16 - cx * (l + rr), h: (2 - frames) * hMap * 16 - cy * (t + bt), profile: profile, depth: depth };
}

// what an access unit holds: {idr, sps (the NAL's bytes, or null)}
function auInfo(buf) {
    const out = { idr: false, sps: null, slice: false };
    const ns = nals(buf);
    for (let i = 0; i < ns.length; i++) {
        const t = ns[i].type;
        if (t === 5) out.idr = out.slice = true;
        else if (t === 1) out.slice = true;
        else if (t === 7 && !out.sps) out.sps = buf.slice(ns[i].start, ns[i].end);
    }
    return out;
}

// length-prefixed NALs -> Annex-B with SPS/PPS before IDRs, as ffmpeg's h264_mp4toannexb (ytfetch.py's AnnexB)
function AnnexB(avcc) {
    this.ls = (avcc[4] & 3) + 1;
    const sps = [], pps = [];
    let i = 6;
    for (let n = avcc[5] & 31; n > 0; n--) {
        const len = avcc.readUInt16BE(i);
        sps.push(Buffer.from([0, 0, 0, 1]), avcc.slice(i + 2, i + 2 + len));
        i += 2 + len;
    }
    for (let n = avcc[i++]; n > 0; n--) {
        const len = avcc.readUInt16BE(i);
        pps.push(Buffer.from([0, 0, 0, 1]), avcc.slice(i + 2, i + 2 + len));
        i += 2 + len;
    }
    if (!sps.length || !pps.length) throw new Error('video: avcC without SPS/PPS');
    this.sps = Buffer.concat(sps);
    this.pps = Buffer.concat(pps);
    this.newIdr = true;
    this.spsSeen = this.ppsSeen = false;
}
AnnexB.prototype.convert = function (data) {
    const out = [], ls = this.ls;
    let i = 0;
    while (i + ls <= data.length) {
        const n = data.readUIntBE(i, ls);
        const nal = data.slice(i + ls, i + ls + n);
        i += ls + n;
        if (!nal.length) continue;
        const t = nal[0] & 31;
        if (t === 7) this.spsSeen = this.newIdr = true;
        else if (t === 8) {
            this.ppsSeen = this.newIdr = true;
            if (!this.spsSeen) { out.push(this.sps); this.spsSeen = true; }
        }
        if (!this.newIdr && t === 5 && nal.length > 1 && (nal[1] & 0x80)) this.newIdr = true;
        if (this.newIdr && t === 5 && !this.spsSeen && !this.ppsSeen) {
            out.push(this.sps, this.pps);
            this.newIdr = false;
        } else if (this.newIdr && t === 5 && this.spsSeen && !this.ppsSeen) out.push(this.pps);
        out.push(!out.length || t === 7 || t === 8 ? Buffer.from([0, 0, 0, 1]) : START3, nal);
        if (!this.newIdr && t === 1) { this.newIdr = true; this.spsSeen = this.ppsSeen = false; }
    }
    return Buffer.concat(out);
};

// ---------------------------------------------------------------- AAC (ADTS)

// ADTS frames in buf from i on: calls onFrame(raw frame, cfg) for each whole one, returns what is left
function adts(buf, onFrame) {
    let i = 0;
    while (i + 7 <= buf.length) {
        if (buf[i] !== 0xff || (buf[i + 1] & 0xf6) !== 0xf0) { i++; continue; }
        const hdr = buf[i + 1] & 1 ? 7 : 9;
        const sfi = (buf[i + 2] >> 2) & 15;
        const len = ((buf[i + 3] & 3) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
        if (len < hdr || sfi >= RATES.length) { i++; continue; }
        if (i + len > buf.length) break;
        onFrame(buf.slice(i + hdr, i + len), {
            objectType: (buf[i + 2] >> 6) + 1, sfi: sfi, rate: RATES[sfi],
            channels: ((buf[i + 2] & 1) << 2) | (buf[i + 3] >> 6)
        });
        i += len;
    }
    return i < buf.length ? buf.slice(i) : null;
}

// ---------------------------------------------------------------- MPEG-TS

const TS_AUDIO = { 0x03: 'MP3', 0x04: 'MP3', 0x11: 'AAC in LATM', 0x81: 'Dolby Digital (AC-3)', 0x87: 'Dolby Digital Plus (E-AC-3)', 0x82: 'DTS', 0x8a: 'DTS' };
const TS_VIDEO = { 0x24: 'HEVC (H.265)', 0x01: 'MPEG-1', 0x02: 'MPEG-2', 0x10: 'MPEG-4 Part 2' };

function pesTime(d, o) {
    return (d[o] & 0x0e) * 536870912 + d[o + 1] * 4194304 + (d[o + 2] & 0xfe) * 16384 + d[o + 3] * 128 + (d[o + 4] & 0xfe) / 2;
}

// h: {video(au, pts, key), audio(frame, pts, cfg)}; opts.audio false: the audio is another rendition's
function TsDemux(h, opts) {
    this.h = h;
    this.wantAudio = !opts || opts.audio !== false;
    this.pmtPid = -1;
    this.v = null;      // {pid, chunks}
    this.a = null;
    this.ref = null;    // the last time seen, to unwrap the 33-bit counter
    this.hasAudio = null;   // null until the first PMT
    this.carry = null;
    this.carryPts = 0;
}
// the first packet of a segment, past whatever a server put in front of it
TsDemux.sync = function (buf) {
    for (let i = 0; i + 376 < buf.length && i < 65536; i++) {
        if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) return i;
    }
    return -1;
};
TsDemux.prototype.unwrap = function (t) {
    if (this.ref !== null) {
        while (t - this.ref > 4294967296) t -= 8589934592;
        while (this.ref - t > 4294967296) t += 8589934592;
    }
    this.ref = t;
    return t;
};
TsDemux.prototype.push = function (buf) {
    let i = TsDemux.sync(buf);
    if (i < 0) throw new Error('not an MPEG-TS segment');
    for (; i + 188 <= buf.length; i += 188) {
        if (buf[i] !== 0x47) {
            const n = TsDemux.sync(buf.slice(i));
            if (n < 0) break;
            i += n;
        }
        this.packet(buf, i);
    }
};
TsDemux.prototype.packet = function (b, i) {
    if (b[i + 1] & 0x80) return;
    const pusi = (b[i + 1] & 0x40) !== 0, pid = ((b[i + 1] & 0x1f) << 8) | b[i + 2], afc = (b[i + 3] >> 4) & 3, end = i + 188;
    let p = i + 4;
    if (afc & 2) p += 1 + b[p];
    if (!(afc & 1) || p >= end) return;
    if (pid === 0) {
        if (pusi) p += 1 + b[p];
        const stop = Math.min(end, p + 3 + (((b[p + 1] & 0x0f) << 8) | b[p + 2]) - 4);
        for (let q = p + 8; q + 4 <= stop; q += 4) {
            if ((b[q] << 8) | b[q + 1]) { this.pmtPid = ((b[q + 2] & 0x1f) << 8) | b[q + 3]; break; }
        }
        return;
    }
    if (pid === this.pmtPid) {
        if (pusi) p += 1 + b[p];
        if (b[p] !== 2) return;
        const stop = Math.min(end, p + 3 + (((b[p + 1] & 0x0f) << 8) | b[p + 2]) - 4);
        let vpid = -1, apid = -1, badV = null, badA = null;
        for (let q = p + 12 + (((b[p + 10] & 0x0f) << 8) | b[p + 11]); q + 5 <= stop; q += 5 + (((b[q + 3] & 0x0f) << 8) | b[q + 4])) {
            const type = b[q], epid = ((b[q + 1] & 0x1f) << 8) | b[q + 2];
            if (type === 0x1b) { if (vpid < 0) vpid = epid; }
            else if (type === 0x0f) { if (apid < 0) apid = epid; }
            else if (TS_VIDEO[type]) badV = TS_VIDEO[type];
            else if (type === 0x06) {
                // private data: its descriptors say what it is (DVB's AC-3 and E-AC-3, a registration's four letters)
                const dEnd = Math.min(stop, q + 5 + (((b[q + 3] & 0x0f) << 8) | b[q + 4]));
                for (let d = q + 5; d + 2 <= dEnd; d += 2 + b[d + 1]) {
                    const reg = b[d] === 0x05 && b[d + 1] >= 4 ? b.toString('latin1', d + 2, d + 6) : '';
                    if (b[d] === 0x6a || reg === 'AC-3') badA = TS_AUDIO[0x81];
                    else if (b[d] === 0x7a || reg === 'EAC3') badA = TS_AUDIO[0x87];
                    else if (b[d] === 0x7b || /^DTS/.test(reg)) badA = 'DTS';
                    else if (reg === 'Opus') badA = 'Opus';
                    else if (reg === 'HEVC') badV = TS_VIDEO[0x24];
                }
            } else if (TS_AUDIO[type]) badA = TS_AUDIO[type];
        }
        if (vpid < 0 && badV) throw unplayable('This stream is ' + badV + ' video. VidFats plays H.264 only.');
        if (this.wantAudio && apid < 0 && badA) throw unplayable('This stream\'s sound is ' + badA + '. VidFats plays AAC only.');
        if (!this.v || this.v.pid !== vpid) this.v = vpid < 0 ? null : { pid: vpid, chunks: null };
        if (!this.wantAudio) apid = -1;
        if (!this.a || this.a.pid !== apid) this.a = apid < 0 ? null : { pid: apid, chunks: null };
        this.hasAudio = apid >= 0;
        return;
    }
    const st = this.v && pid === this.v.pid ? this.v : this.a && pid === this.a.pid ? this.a : null;
    if (!st) return;
    if (pusi) { this.pes(st); st.chunks = []; }
    if (st.chunks) st.chunks.push(b.slice(p, end));
};
TsDemux.prototype.pes = function (st) {
    if (!st.chunks || !st.chunks.length) return;
    const d = st.chunks.length === 1 ? st.chunks[0] : Buffer.concat(st.chunks);
    st.chunks = null;
    if (d.length < 9 || d[0] !== 0 || d[1] !== 0 || d[2] !== 1) return;
    const has = (d[7] & 0x80) !== 0 && d.length >= 14;
    const pts = has ? this.unwrap(pesTime(d, 9)) : null;
    const body = d.slice(9 + d[8]);
    if (st === this.v) {
        if (pts === null) return;   // no time: nothing can be shown at it
        this.h.video(body, pts);
        return;
    }
    let at = pts;
    let data = body;
    if (this.carry) { data = Buffer.concat([this.carry, body]); at = this.carryPts; }
    if (at === null) return;
    this.carry = adts(data, (frame, cfg) => {
        this.h.audio(frame, at, cfg);
        at += 1024 * 90000 / cfg.rate;
    });
    this.carryPts = at;
};
// the end of a segment: the last PES of each stream is whole now
TsDemux.prototype.flush = function () {
    if (this.v) this.pes(this.v);
    if (this.a) this.pes(this.a);
};

// ---------------------------------------------------------------- packed AAC (an .aac segment)

// Apple's ID3 PRIV timestamp in front of a packed audio segment, in 90 kHz ticks; null without one
function id3Time(buf) {
    if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return { time: null, skip: 0 };
    const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    const tag = buf.slice(0, 10 + size);
    const at = tag.indexOf('com.apple.streaming.transportStreamTimestamp');
    let time = null;
    if (at >= 0 && at + 45 + 8 <= tag.length) time = (tag[at + 45 + 3] & 1) * 4294967296 + tag.readUInt32BE(at + 45 + 4);
    return { time: time, skip: 10 + size };
}

function PackedAac(h) {
    this.h = h;
    this.next = null;
}
PackedAac.prototype.push = function (buf) {
    const tag = id3Time(buf);
    let at = tag.time !== null ? tag.time : this.next !== null ? this.next : 0;
    adts(buf.slice(tag.skip), (frame, cfg) => {
        this.h.audio(frame, at, cfg);
        at += 1024 * 90000 / cfg.rate;
    });
    this.next = at;
};
PackedAac.prototype.flush = function () {};

// ---------------------------------------------------------------- fragmented MP4

function boxes(b, i, end) {
    const out = [];
    i = i || 0;
    end = end === undefined ? b.length : end;
    while (i + 8 <= end) {
        let size = b.readUInt32BE(i), hdr = 8;
        const type = b.toString('latin1', i + 4, i + 8);
        if (size === 1) { size = b.readUInt32BE(i + 8) * 4294967296 + b.readUInt32BE(i + 12); hdr = 16; }
        else if (size === 0) size = end - i;
        if (size < hdr || i + size > end) throw new Error('bad ' + type + ' box');
        out.push({ type: type, at: i, s: i + hdr, e: i + size });
        i += size;
    }
    return out;
}
function kid(b, s, e) {
    for (let k = 3; k < arguments.length; k++) {
        const hit = boxes(b, s, e).filter((x) => x.type === arguments[k])[0];
        if (!hit) return null;
        s = hit.s; e = hit.e;
    }
    return { s: s, e: e };
}
const isKey = (flags) => !(flags & 0x01010000);
const MP4_VIDEO = { hvc1: 'HEVC (H.265)', hev1: 'HEVC (H.265)', dvh1: 'Dolby Vision', dvhe: 'Dolby Vision', av01: 'AV1', vp09: 'VP9' };
const MP4_AUDIO = { 'ac-3': 'Dolby Digital (AC-3)', 'ec-3': 'Dolby Digital Plus (E-AC-3)', Opus: 'Opus', fLaC: 'FLAC', '.mp3': 'MP3' };

// h: {video(au, pts, key), audio(frame, pts, cfg)}, cfg: {stsd, timescale, dur}
function Fmp4(h, opts) {
    this.h = h;
    this.wantAudio = !opts || opts.audio !== false;
    this.tracks = {};
    this.hasAudio = null;
}
Fmp4.prototype.init = function (b) {
    const moov = boxes(b).filter((x) => x.type === 'moov')[0];
    if (!moov) throw new Error('no moov in the stream\'s init segment');
    this.tracks = {};
    const trex = {};
    const mvex = kid(b, moov.s, moov.e, 'mvex');
    if (mvex) {
        boxes(b, mvex.s, mvex.e).filter((x) => x.type === 'trex').forEach((x) => {
            trex[b.readUInt32BE(x.s + 4)] = [b.readUInt32BE(x.s + 12), b.readUInt32BE(x.s + 16), b.readUInt32BE(x.s + 20)];
        });
    }
    let video = false, audio = false;
    const mvhd = kid(b, moov.s, moov.e, 'mvhd');
    const movieTs = (mvhd && b.readUInt32BE(mvhd.s + (b[mvhd.s] ? 20 : 12))) || 1000;
    boxes(b, moov.s, moov.e).filter((x) => x.type === 'trak').forEach((tk) => {
        const tkhd = kid(b, tk.s, tk.e, 'tkhd'), mdhd = kid(b, tk.s, tk.e, 'mdia', 'mdhd'), hdlr = kid(b, tk.s, tk.e, 'mdia', 'hdlr');
        const stsd = kid(b, tk.s, tk.e, 'mdia', 'minf', 'stbl', 'stsd');
        if (!tkhd || !mdhd || !hdlr || !stsd) return;
        const id = b.readUInt32BE(tkhd.s + (b[tkhd.s] ? 20 : 12));
        const ts = b.readUInt32BE(mdhd.s + (b[mdhd.s] ? 20 : 12));
        const handler = b.toString('latin1', hdlr.s + 8, hdlr.s + 12);
        const entry = b.toString('latin1', stsd.s + 12, stsd.s + 16);
        const es = stsd.s + 16, ee = stsd.s + 8 + b.readUInt32BE(stsd.s + 8);
        // the edit list: where on the track's own clock its time 0 lies (B-frames' reorder delay, the AAC
        // encoder's priming). Left out, the picture would sit that much late against the sound
        // An empty edit (media time -1) before it starts the track that much later; its length is on the
        // movie's clock. `shift` is both, in 90 kHz ticks, taken off each sample's time
        let shift = 0;
        const elst = kid(b, tk.s, tk.e, 'edts', 'elst');
        if (elst) {
            const v1 = b[elst.s] === 1;
            for (let k = 0, p = elst.s + 8; k < b.readUInt32BE(elst.s + 4) && p + (v1 ? 20 : 12) <= elst.e; k++, p += v1 ? 20 : 12) {
                const len = v1 ? b.readUInt32BE(p) * 4294967296 + b.readUInt32BE(p + 4) : b.readUInt32BE(p);
                const t = v1 ? b.readInt32BE(p + 8) * 4294967296 + b.readUInt32BE(p + 12) : b.readInt32BE(p + 4);
                if (t < 0) { shift -= len * 90000 / movieTs; continue; }
                shift += t * 90000 / ts;
                break;
            }
        }
        if (entry === 'encv' || entry === 'enca') throw unplayable('This stream is copy-protected (DRM) and cannot be played.');
        if (handler === 'vide' && !video) {
            if (entry !== 'avc1' && entry !== 'avc3') throw unplayable('This stream is ' + (MP4_VIDEO[entry] || entry) + ' video. VidFats plays H.264 only.');
            const avcc = kid(b, es + 78, ee, 'avcC');
            if (!avcc) throw new Error('video: no avcC');
            video = true;
            this.tracks[id] = { kind: 'video', ts: ts, shift: shift, conv: new AnnexB(b.slice(avcc.s, avcc.e)), trex: trex[id] || [0, 0, 0], dts: 0 };
        } else if (handler === 'soun' && !audio && this.wantAudio) {
            if (entry !== 'mp4a') throw unplayable('This stream\'s sound is ' + (MP4_AUDIO[entry] || entry) + '. VidFats plays AAC only.');
            audio = true;
            this.tracks[id] = { kind: 'audio', ts: ts, shift: shift, stsd: Buffer.from(b.slice(stsd.s - 8, stsd.e)), trex: trex[id] || [0, 0, 0], dts: 0 };
        }
    });
    this.hasAudio = audio;
};
Fmp4.prototype.push = function (b) {
    let moof = null;
    const top = boxes(b);
    for (let i = 0; i < top.length; i++) {
        const x = top[i];
        if (x.type === 'moof') moof = x;
        else if (x.type === 'mdat' && moof) { this.fragment(b, moof, x); moof = null; }
    }
};
Fmp4.prototype.fragment = function (b, moof, mdat) {
    const trafs = boxes(b, moof.s, moof.e).filter((x) => x.type === 'traf');
    for (let k = 0; k < trafs.length; k++) {
        const tf = trafs[k];
        const tfhd = kid(b, tf.s, tf.e, 'tfhd');
        if (!tfhd) continue;
        const fl = b.readUInt32BE(tfhd.s) & 0xffffff;
        const tk = this.tracks[b.readUInt32BE(tfhd.s + 4)];
        if (!tk) continue;
        let p = tfhd.s + 8;
        if (fl & 1) throw new Error('tfhd base_data_offset unsupported');
        if (fl & 2) p += 4;
        let dd = tk.trex[0], dsz = tk.trex[1], dfl = tk.trex[2];
        if (fl & 8) { dd = b.readUInt32BE(p); p += 4; }
        if (fl & 0x10) { dsz = b.readUInt32BE(p); p += 4; }
        if (fl & 0x20) dfl = b.readUInt32BE(p);
        const tfdt = kid(b, tf.s, tf.e, 'tfdt');
        if (tfdt) tk.dts = b[tfdt.s] ? b.readUInt32BE(tfdt.s + 4) * 4294967296 + b.readUInt32BE(tfdt.s + 8) : b.readUInt32BE(tfdt.s + 4);
        let pos = 0;
        const truns = boxes(b, tf.s, tf.e).filter((x) => x.type === 'trun');
        for (let r = 0; r < truns.length; r++) {
            const rs = truns[r].s, v = b[rs], rfl = b.readUInt32BE(rs) & 0xffffff, n = b.readUInt32BE(rs + 4);
            let q = rs + 8, first = null;
            if (rfl & 1) { pos = b.readInt32BE(q); q += 4; }
            if (rfl & 4) { first = b.readUInt32BE(q); q += 4; }
            for (let s = 0; s < n; s++) {
                let d = dd, sz = dsz, sf = s === 0 && first !== null ? first : dfl, cto = 0;
                if (rfl & 0x100) { d = b.readUInt32BE(q); q += 4; }
                if (rfl & 0x200) { sz = b.readUInt32BE(q); q += 4; }
                if (rfl & 0x400) { sf = b.readUInt32BE(q); q += 4; }
                if (rfl & 0x800) { cto = v ? b.readInt32BE(q) : b.readUInt32BE(q); q += 4; }
                const o = moof.at + pos;
                if (o < mdat.s || o + sz > mdat.e) throw new Error('sample outside mdat');
                const data = b.slice(o, o + sz);
                const pts = Math.round((tk.dts + cto) * 90000 / tk.ts - tk.shift);
                if (tk.kind === 'video') this.h.video(tk.conv.convert(data), pts, isKey(sf));
                else this.h.audio(data, pts, { stsd: tk.stsd, timescale: tk.ts, dur: d });
                pos += sz;
                tk.dts += d;
            }
        }
    }
};
Fmp4.prototype.flush = function () {};

// which of the three a segment is: 'ts' | 'mp4' | 'aac' | null
function container(buf, hasMap) {
    if (hasMap) return 'mp4';
    if (buf.length >= 8 && /^(styp|moof|ftyp|sidx|free|emsg|prft)$/.test(buf.toString('latin1', 4, 8))) return 'mp4';
    if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'ID3') return 'aac';
    if (TsDemux.sync(buf) >= 0) return 'ts';
    if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return 'aac';
    return null;
}

module.exports = { nals, spsInfo, auInfo, AnnexB, adts, TsDemux, PackedAac, Fmp4, container, id3Time, unplayable, RATES };
