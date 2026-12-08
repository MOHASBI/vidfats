'use strict';
// The app's link to vidfats-d. JSON lines on the control socket.
const net = require('net');

const SOCKET = '/run/vidfats-d/ctl.sock';

class Ctl {
    constructor(path, log) {
        this.path = path || SOCKET;
        this.log = log;
        this.sock = null;
        this.up = false;
        this.buf = '';
        this.closed = false;
        this.handlers = { msg: [], up: [], down: [] };
    }
    on(ev, fn) { this.handlers[ev].push(fn); return this; }
    _emit(ev, a) { this.handlers[ev].forEach((fn) => { try { fn(a); } catch (e) { this.log.error('vfd ' + ev, e); } }); }
    connect() {
        if (this.closed) return this;
        const s = this.sock = net.createConnection(this.path);
        const self = this;
        s.setEncoding('utf8');
        s.on('connect', () => { self.up = true; self.buf = ''; self.log.info('vidfats-d: connected'); self._emit('up'); });
        s.on('data', (d) => self._data(d));
        s.on('error', (e) => { if (!self.errLogged) { self.errLogged = true; self.log.warn('vidfats-d: ' + e.message); } });
        s.on('close', () => {
            const was = self.up;
            self.up = false; self.sock = null;
            if (was) { self.errLogged = false; self.log.warn('vidfats-d: connection closed'); self._emit('down'); }
            if (!self.closed) self.retry = setTimeout(() => self.connect(), 2000);
        });
        return this;
    }
    _data(d) {
        this.buf += d;
        if (this.buf.length > (1 << 20) && this.buf.indexOf('\n') < 0) { this.buf = ''; return; }
        let i;
        while ((i = this.buf.indexOf('\n')) >= 0) {
            const line = this.buf.slice(0, i);
            this.buf = this.buf.slice(i + 1);
            if (!line.trim()) continue;
            try {
                const m = JSON.parse(line);
                if (m && typeof m.ev === 'string') this._emit('msg', m);
            } catch (e) { this.log.warn('vidfats-d: bad line'); }
        }
    }
    send(obj) {
        if (!this.up || !this.sock) return false;
        this.sock.write(JSON.stringify(obj) + '\n');
        return true;
    }
    close() {
        this.closed = true;
        clearTimeout(this.retry);
        if (this.sock) this.sock.destroy();
    }
}

module.exports = { Ctl, SOCKET };
