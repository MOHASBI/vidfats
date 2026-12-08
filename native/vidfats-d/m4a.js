'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// AAC frames -> a plain MP4 (ftyp, moov, mdat): the file BMW's MediaPlayer is given (playFile takes a
// path and nothing else, and it wants the moov first). The layout is jap-ridetube-d's flat_moov.
// Node 8: no BigInt.
const fs = require('fs');

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function u16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff, 0); return b; }
function box(type) {
    const parts = Array.prototype.slice.call(arguments, 1);
    const body = Buffer.concat(parts);
    return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]);
}
function full(type, flags) {
    return box.apply(null, [type, u32(flags)].concat(Array.prototype.slice.call(arguments, 2)));
}
const zeros = (n) => Buffer.alloc(n);
const MATRIX = Buffer.concat([0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));

// the stsd of AAC described by an ADTS header: {objectType, sfi, rate, channels}
function stsdAac(cfg) {
    const asc = Buffer.from([(cfg.objectType << 3) | (cfg.sfi >> 1), ((cfg.sfi & 1) << 7) | (cfg.channels << 3)]);
    const dsi = Buffer.concat([Buffer.from([0x05, asc.length]), asc]);
    const dcd = Buffer.concat([Buffer.from([0x04, 13 + dsi.length, 0x40, 0x15, 0, 0, 0]), u32(0), u32(0), dsi]);
    const sl = Buffer.from([0x06, 1, 2]);
    const es = Buffer.concat([Buffer.from([0x03, 3 + dcd.length + sl.length, 0, 0, 0]), dcd, sl]);
    const mp4a = box('mp4a', zeros(6), u16(1), zeros(8), u16(cfg.channels || 2), u16(16), zeros(4),
        u32((Math.min(cfg.rate, 65535) << 16) >>> 0), full('esds', 0, es));
    return full('stsd', 0, u32(1), mp4a);
}

const CHUNK = 64;   // samples in a chunk

// t: {timescale, stsd, sizes: [bytes], runs: [[count, duration]]}; offsets: each chunk's place in the file
function moov(t, offsets, title) {
    const n = t.sizes.length, chunks = Math.ceil(n / CHUNK), last = n - (chunks - 1) * CHUNK;
    let total = 0;
    t.runs.forEach((r) => { total += r[0] * r[1]; });
    const stts = Buffer.alloc(8 * t.runs.length);
    t.runs.forEach((r, i) => { stts.writeUInt32BE(r[0], i * 8); stts.writeUInt32BE(r[1], i * 8 + 4); });
    const stsc = [u32(1), u32(Math.min(CHUNK, n)), u32(1)];
    if (chunks > 1 && last !== CHUNK) stsc.push(u32(chunks), u32(last), u32(1));
    const stsz = Buffer.alloc(4 * n);
    for (let i = 0; i < n; i++) stsz.writeUInt32BE(t.sizes[i], i * 4);
    const stco = Buffer.alloc(4 * chunks);
    for (let i = 0; i < chunks; i++) stco.writeUInt32BE(offsets ? offsets[i] : 0, i * 4);
    const stbl = box('stbl', t.stsd,
        full('stts', 0, u32(t.runs.length), stts),
        full('stsc', 0, u32(stsc.length / 3), Buffer.concat(stsc)),
        full('stsz', 0, u32(0), u32(n), stsz),
        full('stco', 0, u32(chunks), stco));
    const minf = box('minf', full('smhd', 0, zeros(4)), box('dinf', full('dref', 0, u32(1), full('url ', 1))), stbl);
    const mdia = box('mdia', full('mdhd', 0, u32(0), u32(0), u32(t.timescale), u32(total), u16(0x55c4), u16(0)),
        full('hdlr', 0, zeros(4), Buffer.from('soun', 'latin1'), zeros(12), Buffer.from('SoundHandler\0', 'latin1')), minf);
    const tkhd = full('tkhd', 3, u32(0), u32(0), u32(1), u32(0), u32(total), zeros(8), u16(0), u16(0), u16(0x0100), u16(0), MATRIX, zeros(8));
    const mvhd = full('mvhd', 0, u32(0), u32(0), u32(t.timescale), u32(total), u32(0x10000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2));
    // the title, as music players read it: without one the car shows "unknown title"
    let udta = Buffer.alloc(0);
    if (title) {
        const hdlr = full('hdlr', 0, zeros(4), Buffer.from('mdirappl', 'latin1'), zeros(8), zeros(1));
        const name = box('\u00a9nam', box('data', u32(1), u32(0), Buffer.from(String(title).slice(0, 255), 'utf8')));
        udta = box('udta', full('meta', 0, hdlr, box('ilst', name)));
    }
    return { box: box('moov', mvhd, box('trak', tkhd, mdia), udta), ms: Math.floor(total * 1000 / t.timescale) };
}

// raw: the frames one after another (a file); dst: the MP4. Returns its length in ms.
function write(raw, dst, t, title) {
    const n = t.sizes.length;
    if (!n) throw new Error('audio: no frames');
    const ftyp = box('ftyp', Buffer.from('M4A ', 'latin1'), u32(0x200), Buffer.from('M4A isomiso2', 'latin1'));
    const head = ftyp.length + moov(t, null, title).box.length + 8;
    const offsets = [];
    let o = head;
    for (let i = 0; i < n; i++) {
        if (i % CHUNK === 0) offsets.push(o);
        o += t.sizes[i];
    }
    if (o > 0xffffffff) throw new Error('audio: over 4 GB');
    const m = moov(t, offsets, title);
    const out = fs.openSync(dst, 'w', 0o644), src = fs.openSync(raw, 'r');
    try {
        fs.writeSync(out, Buffer.concat([ftyp, m.box, u32(o - head + 8), Buffer.from('mdat', 'latin1')]));
        const buf = Buffer.alloc(1 << 20);
        let left = o - head;
        while (left > 0) {
            const got = fs.readSync(src, buf, 0, Math.min(buf.length, left), null);
            if (got <= 0) throw new Error('audio: the frames file is short');
            fs.writeSync(out, buf, 0, got);
            left -= got;
        }
    } finally {
        fs.closeSync(out);
        fs.closeSync(src);
    }
    return m.ms;
}

module.exports = { stsdAac, write, moov };
