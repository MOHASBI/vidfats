'use strict';
/**
 * VidFats. Browse TMDB through vidfats-d and play the HTTPS stream that service
 * is configured with. viddec writes /dev/shm/mgu-video-vidfats; mgu-render draws
 * it; the daemon plays audio.m4a through BMW MediaPlayer when the unit has it.
 *
 *   VIEW   rail + poster grid (Home, Trending, Top Rated, Genres, Search, Player)
 */
const mgu = require('./kit/mgu');
const { setImage } = require('./kit/record');
const { Ctl, SOCKET } = require('./vfd');

const W = 1600, H = 520;
const VID = 1, VPATH = process.env.VIDFATS_VIDEO || '/dev/shm/mgu-video-vidfats';
const PAGES = ['home', 'trending', 'toprated', 'genres', 'search', 'key'];
const NAMES = { home: 'Home', trending: 'Trending', toprated: 'Top Rated', genres: 'Genres', search: 'Search', results: 'Search', genre: 'Genres', key: 'TMDB key', player: 'Player' };
const RAIL = { key: 'Key' };          // the rail's shorter names
const HEX = '0123456789abcdef';       // a TMDB "API Key" (v3) is 32 of these
const KEY_LEN = 32;
const COLS = 4, TW = 200, TH = 280, GAP = 16;

const fs = require('fs');

mgu.run({
    async start(ctx) {
        const { ui, log } = ctx;
        const ctl = new Ctl(process.env.VIDFATS_SOCKET || SOCKET, log);
        let mode = 'home';
        let items = [];
        let genres = [];
        let genreId = null;
        let query = '';
        let status = 'Connecting to vidfats-d...';
        let connected = false;
        let hello = null;
        let play = { state: 'idle', pct: 0, id: null, title: '', elapsed: 0, total: 0, error: null, buffering: false };
        let focus = 0;
        let dirty = true;
        let videoIno = null;
        let videoOn = false;
        const thumbs = {};
        const asked = {};
        // the Key page: the TMDB key is typed here and handed to the service, which checks and keeps it
        let keyText = '';
        let keyBusy = false;
        let keyNote = '';
        let keySaved = false;
        // a show from the search: its seasons, then one season's episodes; an episode is what plays
        // {id, title, from (the page it was opened on), seasons, sp, season, seasonTitle, episodes, ep}; sp/ep: the page shown
        let tv = null;

        const canKey = () => !!hello && Array.isArray(hello.caps) && hello.caps.indexOf('setkey') >= 0;
        // what the service still lacks, as its hello says; '' when nothing
        function setup() {
            if (!hello) return 'Connecting to vidfats-d...';
            if (hello.internet === false) return 'The service could not set up its internet user (see its log)';
            if (!hello.tmdb) return canKey() ? 'No TMDB key yet: enter it on the Key page' : 'No TMDB key: set tmdbKey in the service\'s config.json';
            if (!hello.stream) return 'No stream address: set stream in the service\'s config.json';
            return '';
        }
        function saveKey() {
            if (keyText.length !== KEY_LEN || keyBusy) return;
            if (!ctl.send({ cmd: 'setkey', key: keyText })) { keyNote = 'vidfats-d is not running'; changed(); return; }
            keyBusy = true;
            keyNote = 'Checking the key with TMDB...';
            changed();
        }
        function forgetKey() {
            if (keyBusy) return;
            if (ctl.send({ cmd: 'setkey', key: '' })) { keyBusy = true; keyNote = 'Removing the key...'; }
            changed();
        }
        function changed() { dirty = true; if (ctx.background) ctx.background('playing', play.state === 'playing' || play.state === 'paused' || play.state === 'preparing'); }
        function show(m) { mode = m; focus = 0; dirty = true; load(); }
        function load() {
            if (!connected) return;
            if (mode === 'home' || mode === 'trending' || mode === 'toprated') ctl.send({ cmd: mode });
            else if (mode === 'genres') ctl.send({ cmd: 'genres' });
            else if (mode === 'genre' && genreId) ctl.send({ cmd: 'genre', id: genreId });
            else if (mode === 'search' && query.length >= 2) ctl.send({ cmd: 'search', q: query });
        }

        ctl.on('up', () => { connected = true; status = ''; ctl.send({ cmd: 'hello' }); load(); changed(); });
        ctl.on('down', () => { connected = false; keyBusy = false; status = 'vidfats-d is not running'; changed(); });
        ctl.on('msg', (m) => {
            if (m.ev === 'hello') {
                hello = m;
                status = setup();
                // no key yet: straight to where it is entered; just saved: on to the films
                if (!m.tmdb && canKey() && mode !== 'player' && mode !== 'key') { mode = 'key'; focus = 0; }
                else if (m.tmdb && keySaved && mode === 'key') { keySaved = false; show('home'); }
                keySaved = false;
                changed();
                return;
            }
            if (m.ev === 'key') {
                keyBusy = false;
                keyNote = typeof m.msg === 'string' ? m.msg.slice(0, 120) : '';
                if (m.ok) { keySaved = keyText.length === KEY_LEN; keyText = ''; }
                changed();
                return;
            }
            if (m.ev === 'error') {
                status = m.msg;
                if (play.state === 'preparing' || play.state === 'playing') { play.state = 'error'; play.error = m.msg; }
                // a list that was being waited for is not coming
                if (tv && mode === 'seasons' && !tv.seasons) tv.seasons = [];
                if (tv && mode === 'episodes' && !tv.episodes) tv.episodes = [];
                changed();
                return;
            }
            if (m.ev === 'seasons') {
                if (!tv || String(m.id) !== tv.id) return;
                tv.seasons = Array.isArray(m.items) ? m.items : [];
                if (!tv.title && m.title) tv.title = String(m.title);
                if (mode === 'seasons') {
                    status = tv.seasons.length ? '' : 'TMDB lists no seasons for this show';
                    if (tv.seasons.length === 1) openSeason(tv.seasons[0]);   // nothing to choose
                }
                changed();
                return;
            }
            if (m.ev === 'episodes') {
                if (!tv || String(m.id) !== tv.id || m.season !== tv.season) return;
                tv.episodes = Array.isArray(m.items) ? m.items : [];
                if (mode === 'episodes') status = tv.episodes.length ? '' : 'TMDB lists no episodes for this season';
                changed();
                return;
            }
            if (m.ev === 'list') {
                items = m.items || [];
                status = items.length ? '' : 'Nothing here';
                if (m.which === 'search') mode = 'results';
                changed();
                return;
            }
            if (m.ev === 'genres') { genres = m.items || []; status = ''; changed(); return; }
            if (m.ev === 'thumb' && m.rgba) {
                const buf = Buffer.from(m.rgba, 'base64');
                const n = 8 + Object.keys(thumbs).length;
                setImage(n, m.w, m.h, buf);
                thumbs[m.id] = n;
                changed();
                return;
            }
            if (m.ev === 'state') {
                play.state = m.state; play.pct = m.pct || 0; play.id = m.id; play.title = m.title || play.title;
                play.buffering = m.state === 'playing' ? !!m.buffering : false;
                if (m.state === 'error') play.error = m.msg || play.error;
                if (m.state === 'preparing' || m.state === 'playing' || m.state === 'paused') mode = 'player';
                changed();
    return;
  }
            if (m.ev === 'progress') { play.pct = m.pct || 0; dirty = true; return; }   // the fetch behind the play
            if (m.ev === 'time') { play.elapsed = m.elapsed || 0; play.total = m.total || 0; dirty = true; return; }
            if (m.ev === 'ready') changed();
        });
        ctl.connect();

        function openItem(it) {
            if (!it) return;
            if (it.media_type === 'genre') { genreId = it.id; mode = 'genre'; load(); return; }
            if (it.media_type === 'tv') { openShow(it); return; }
            start({ cmd: 'play', id: it.id, type: 'movie', title: it.title, year: it.year, rect: '1920x1080' }, it.title, null);
        }
        // the player page at once, "Preparing" on it until the service says more (or why not)
        function start(cmd, title, from) {
            ctl.send(cmd);
            play = { state: 'preparing', pct: 0, id: cmd.id, title: title, elapsed: 0, total: 0, error: null, from: from };
            mode = 'player';
            status = '';
            changed();
        }
        function openShow(it) {
            tv = { id: String(it.id), title: it.title || '', from: mode, seasons: null, sp: 0, season: null, seasonTitle: '', episodes: null, ep: 0 };
            mode = 'seasons';
            status = '';
            ctl.send({ cmd: 'seasons', id: tv.id });
            changed();
        }
        function openSeason(s) {
            tv.season = s.season; tv.seasonTitle = s.title || 'Season ' + s.season; tv.episodes = null; tv.ep = 0;
            mode = 'episodes';
            status = '';
            ctl.send({ cmd: 'episodes', id: tv.id, season: s.season });
            changed();
        }
        function playEpisode(e) {
            const title = tv.title + ' S' + tv.season + ' E' + e.episode + (e.title ? ': ' + e.title : '');
            start({ cmd: 'play', id: tv.id, type: 'tv', season: tv.season, episode: e.episode, title: title, rect: '1920x1080' }, title, 'episodes');
        }
        // back one step: episodes -> seasons (when there was a choice) -> the page the show was opened on
        function tvBack() {
            if (!tv) { show('home'); return; }
            if (mode === 'episodes' && tv.seasons && tv.seasons.length > 1) mode = 'seasons';
            else mode = tv.from || 'home';
            status = '';
            changed();
        }
        // stop, and back to the episodes when it was one (the next is a tap away), else Home
        function leavePlayer() {
            ctl.send({ cmd: 'stop' });
            if (play.from === 'episodes' && tv && tv.episodes) { mode = 'episodes'; status = ''; changed(); } else show('home');
        }

        function wantThumbs(list) {
            list.slice(0, 12).forEach((it) => {
                if (!it.poster || thumbs[it.id] || asked[it.id]) return;
                asked[it.id] = true;
                ctl.send({ cmd: 'thumb', id: it.id, poster: it.poster });
            });
        }

        const gpu = () => (ctx.display && ctx.display.gpu && ctx.display.gpu.native ? ctx.display.gpu : null);
        function syncVideo() {
            let ino = null;
            const want = mode === 'player' && (play.state === 'playing' || play.state === 'paused');
            if (want) { try { const st = fs.statSync(VPATH); ino = st.isFile() ? st.ino : null; } catch (e) { ino = null; } }
            const g = gpu();
            if (g) {
                if (!ino || ino !== videoIno) g.dropVideo(VID);
                if (ino) g.video(VID, VPATH);
            }
            videoIno = ino;
            videoOn = !!(ino && g);
        }
        setInterval(() => { try { syncVideo(); } catch (e) { log.error('sync', e); } }, 250);

        ui.onClick('BTN_HOME', () => show('home'));
        ui.onClick('BTN_TRENDING', () => show('trending'));
        ui.onClick('BTN_TOPRATED', () => show('toprated'));
        ui.onClick('BTN_GENRES', () => show('genres'));
        ui.onClick('BTN_SEARCH', () => show('search'));
        ui.onClick('BTN_PLAY', () => { if (play.state === 'playing') ctl.send({ cmd: 'pause' }); else if (play.state === 'paused') ctl.send({ cmd: 'resume' }); });
        ui.onClick('BTN_RW', () => ctl.send({ cmd: 'seek', ms: Math.max(0, play.elapsed - 10000) }));
        ui.onClick('BTN_PP', () => ctl.send({ cmd: 'seek', ms: play.elapsed + 10000 }));
        ui.onClick('BTN_BACK', () => { if (mode === 'player') leavePlayer(); else if (mode === 'seasons' || mode === 'episodes') tvBack(); else show('home'); });
        ui.onClick('BTN_PLAY_PAUSE', () => { if (play.state === 'playing') ctl.send({ cmd: 'pause' }); else ctl.send({ cmd: 'resume' }); });
        ui.onClick('BTN_SKIP', () => ctl.send({ cmd: 'seek', ms: play.elapsed + 10000 }));
        ui.onClick('BTN_LIST', leavePlayer);
        ui.onClick('BTN_NOW_PLAYING', () => { mode = 'player'; changed(); });
        ui.onClick('BTN_SIGNIN', () => show('key'));
        if (ctx.onBack) {
            ctx.onBack(() => {
                if (mode === 'player') { leavePlayer(); return true; }
                if (mode === 'seasons' || mode === 'episodes') { tvBack(); return true; }
                if (mode === 'genre') { show('genres'); return true; }
                return false;
            });
        }

        function clock(ms) {
            const s = Math.floor((ms || 0) / 1000), m = Math.floor(s / 60);
            const ss = String(s % 60);
            return m + ':' + (ss.length < 2 ? '0' + ss : ss);
        }

        function drawGrid(cv, list, y0) {
            wantThumbs(list);
            const x0 = 150;
            list.slice(0, 8).forEach((it, i) => {
                const x = x0 + (i % COLS) * (TW + GAP);
                const y = y0 + Math.floor(i / COLS) * (TH + GAP);
                const on = focus === i;
                cv.roundRect(x, y, TW, TH, 8, on ? '#3a3a3a' : '#1c1c1c');
                if (thumbs[it.id]) cv.image(thumbs[it.id], x + 20, y + 12, TW - 40, 180);
                else cv.roundRect(x + 20, y + 12, TW - 40, 180, 4, '#2a2a2a');
                cv.text(fit(cv, it.title || it.id, 22, TW - 24, { literal: true }), x + 12, y + 220, 22, '#ffffff', { literal: true });
                const meta = [it.media_type === 'tv' ? 'TV' : '', it.year, it.rating ? String(it.rating) : ''].filter(Boolean).join('  ');
                if (meta) cv.text(meta, x + 12, y + 252, 18, '#aaaaaa', { literal: true });
                if (cv.own) cv.target(x, y, TW, TH, () => openItem(it), 'tile:' + it.id);
            });
        }

        // s, cut with "..." to at most w px wide
        function fit(cv, s, size, w, opts) {
            s = String(s === undefined || s === null ? '' : s);
            if (cv.textWidth(s, size, opts) <= w) return s;
            while (s.length > 1 && cv.textWidth(s + '...', size, opts) > w) s = s.slice(0, -1);
            return s.replace(/\s+$/, '') + '...';
        }
        // A show's seasons or a season's episodes: rows in two columns, ten a page (down the left, then the
        // right), with Back and the pager under them. rows: [{text, meta, run, key}]; page(n) moves to page n.
        const PER = 10;
        function drawRows(cv, rows, at, page) {
            const LIT = { literal: true };
            const pages = Math.max(1, Math.ceil(rows.length / PER));
            at = Math.max(0, Math.min(at, pages - 1));
            rows.slice(at * PER, at * PER + PER).forEach((r, i) => {
                const x = 150 + Math.floor(i / 5) * 436, y = 96 + (i % 5) * 64;
                const mw = r.meta ? cv.textWidth(r.meta, 18, LIT) : 0;
                cv.roundRect(x, y, 420, 56, 8, '#1c1c1c');
                cv.text(fit(cv, r.text, 22, 420 - 32 - (mw ? mw + 16 : 0), LIT), x + 16, y + 36, 22, '#ffffff', LIT);
                if (r.meta) cv.text(r.meta, x + 420 - 16 - mw, y + 35, 18, '#aaaaaa', LIT);
                if (cv.own) cv.target(x, y, 420, 56, r.run, r.key);
            });
            const y = 432;
            cv.roundRect(150, y, 140, 48, 8, '#222222');
            cv.text('Back', 196, y + 31, 20, '#ffffff', LIT);
            if (cv.own) cv.target(150, y, 140, 48, tvBack, 'tv:back');
            if (pages > 1) {
                const prev = at > 0, next = at < pages - 1;
                cv.roundRect(586, y, 140, 48, 8, prev ? '#222222' : '#161616');
                cv.text('Previous', 614, y + 31, 20, prev ? '#ffffff' : '#555555', LIT);
                cv.text((at + 1) + ' / ' + pages, 760, y + 31, 20, '#aaaaaa', LIT);
                cv.roundRect(866, y, 140, 48, 8, next ? '#222222' : '#161616');
                cv.text('Next', 914, y + 31, 20, next ? '#ffffff' : '#555555', LIT);
                if (cv.own && prev) cv.target(586, y, 140, 48, () => { page(at - 1); changed(); }, 'page:prev');
                if (cv.own && next) cv.target(866, y, 140, 48, () => { page(at + 1); changed(); }, 'page:next');
            }
        }
        function drawShow(cv) {
            const LIT = { literal: true };
            const list = mode === 'seasons' ? tv.seasons : tv.episodes;
            if (!list) { if (!status) cv.text('Loading...', 150, 130, 24, '#ffffff', LIT); drawRows(cv, [], 0, () => {}); return; }
            if (mode === 'seasons') {
                drawRows(cv, list.map((s) => ({
                    text: s.title || 'Season ' + s.season, key: 'season:' + s.season, run: () => openSeason(s),
                    meta: [s.count === 1 ? '1 episode' : s.count + ' episodes', s.year].filter(Boolean).join('  ')
                })), tv.sp, (n) => { tv.sp = n; });
            } else {
                drawRows(cv, list.map((e) => ({
                    text: e.episode + '  ' + (e.title || 'Episode ' + e.episode), key: 'ep:' + e.episode, run: () => playEpisode(e),
                    meta: e.runtime ? e.runtime + ' min' : ''
                })), tv.ep, (n) => { tv.ep = n; });
            }
        }

        // The Key page. 16 keys, so the knob gets through them quickly; what is typed shows in fours, as
        // TMDB's page can be read off. Save is live at 32 characters; the service answers with a `key` event.
        function drawKey(cv) {
            const LIT = { literal: true };
            if (!canKey()) { cv.text('This vidfats-d cannot take a key from the app: update the service.', 150, 160, 24, '#ffffff', LIT); return; }
            cv.text('The API key from themoviedb.org (Settings, API, "API Key"): 32 characters, 0-9 and a-f.', 150, 106, 20, '#aaaaaa', LIT);
            const have = !hello.tmdb ? 'No key yet. A key entered here stays on the car and goes only to TMDB.'
                : hello.keyFrom === 'car' ? 'A key is saved on this car. Enter another to replace it.'
                    : 'The key in the service\'s config.json is in use. One entered here replaces it on this car.';
            cv.text(have, 150, 132, 20, '#aaaaaa', LIT);
            cv.roundRect(150, 148, 756, 52, 8, '#1c1c1c');
            cv.text(keyText ? keyText.replace(/(.{4})/g, '$1 ').trim() : 'Enter the key', 166, 183, 26, keyText ? '#ffffff' : '#888888', LIT);
            cv.text(keyText.length + ' / ' + KEY_LEN, 922, 183, 22, keyText.length === KEY_LEN ? '#66dd88' : '#aaaaaa', LIT);
            for (let i = 0; i < HEX.length; i++) {
                const x = 150 + (i % 8) * 96, y = 214 + Math.floor(i / 8) * 72;
                cv.roundRect(x, y, 84, 60, 8, '#222222');
                cv.text(HEX.charAt(i), x + 34, y + 40, 26, '#ffffff', LIT);
                if (cv.own) cv.target(x, y, 84, 60, () => { if (keyText.length < KEY_LEN && !keyBusy) { keyText += HEX.charAt(i); keyNote = ''; } changed(); }, 'hex:' + HEX.charAt(i));
            }
            const full = keyText.length === KEY_LEN && !keyBusy;
            cv.roundRect(150, 364, 180, 52, 8, '#222222');
            cv.text('Delete', 198, 398, 22, '#ffffff', LIT);
            cv.roundRect(342, 364, 180, 52, 8, '#222222');
            cv.text('Clear', 398, 398, 22, '#ffffff', LIT);
            cv.roundRect(534, 364, 372, 52, 8, full ? '#e1001a' : '#1c1c1c');
            cv.text(keyBusy ? 'Checking...' : 'Save', keyBusy ? 660 : 692, 398, 22, full || keyBusy ? '#ffffff' : '#666666', LIT);
            if (keyNote) cv.text(keyNote, 150, 446, 20, '#ffcc66', LIT);
            const forget = hello.keyFrom === 'car' && !keyBusy;
            if (forget) {
                cv.roundRect(150, 460, 280, 44, 8, '#1c1c1c');
                cv.text('Forget the saved key', 172, 489, 20, '#dddddd', LIT);
            }
            if (cv.own) {
                cv.target(150, 364, 180, 52, () => { if (!keyBusy) keyText = keyText.slice(0, -1); changed(); }, 'key:del');
                cv.target(342, 364, 180, 52, () => { if (!keyBusy) keyText = ''; changed(); }, 'key:clear');
                cv.target(534, 364, 372, 52, saveKey, 'key:save');
                if (forget) cv.target(150, 460, 280, 44, forgetKey, 'key:forget');
            }
        }

        function draw(cv) {
            cv.clear('#0f0f0f');
            PAGES.forEach((p, i) => {
                const y = 24 + i * 64;
                const on = mode === p || (p === 'genres' && mode === 'genre') || (p === 'search' && (mode === 'results' || mode === 'seasons' || mode === 'episodes'));
                cv.roundRect(16, y, 116, 52, 8, on ? '#e1001a' : '#1c1c1c');
                cv.text(RAIL[p] || NAMES[p], 28, y + 34, 20, '#ffffff', { literal: true });
                if (cv.own) cv.target(16, y, 116, 52, () => show(p), 'rail:' + p);
            });
            const inShow = tv && (mode === 'seasons' || mode === 'episodes');
            const head = !inShow ? NAMES[mode] || 'VidFats' : fit(cv, tv.title + (mode === 'episodes' ? ', ' + tv.seasonTitle : ''), 28, 850, { literal: true, font: 'bold' });
            cv.text(head, 150, 36, 28, '#ffffff', { literal: true, font: 'bold' });
            // (on the Key page "no key yet" is what the page is for, not news)
            if (status && !(mode === 'key' && /^No TMDB key/.test(status))) cv.text(status, 150, 70, 22, '#ffcc66', { literal: true });
            if (!connected) {
                cv.text('Start vidfats-d, then open this page again.', 150, 160, 24, '#ffffff', { literal: true });
                return;
            }
            if (mode === 'player') {
                if (cv.place && videoOn) {
                    cv.video(VID, 0, 0, cv.place.w, cv.place.h, 0);
                    if (play.buffering) cv.text('Buffering the stream...', 150, 210, 24, '#ffcc66', { literal: true });
                } else {
                    cv.text(play.title || 'Player', 150, 160, 32, '#ffffff', { literal: true, font: 'bold' });
                    let line = 'Starting the picture...';
                    if (play.state === 'preparing') line = 'Preparing ' + (play.pct || 0) + '%';
                    else if (play.state === 'error') line = play.error || 'Playback failed';
                    else if (play.buffering) line = 'Buffering the stream...';
                    else if (!videoOn) line = 'Picture needs mgu-render. Sound still follows the service.';
                    cv.text(line, 150, 210, 24, '#dddddd', { literal: true });
                }
                // the rest of the title still downloads behind the play
                const loading = (play.state === 'playing' || play.state === 'paused') && play.pct < 100 ? '   Downloaded ' + play.pct + '%' : '';
                cv.text(clock(play.elapsed) + (play.total ? ' / ' + clock(play.total) : '') + loading, 150, 480, 22, '#ffffff', { literal: true });
                if (cv.own) {
                    cv.target(150, 420, 160, 48, () => ctl.send({ cmd: play.state === 'playing' ? 'pause' : 'resume' }), 'pp');
                    cv.target(330, 420, 120, 48, () => ctl.send({ cmd: 'seek', ms: Math.max(0, play.elapsed - 10000) }), 'rw');
                    cv.target(470, 420, 120, 48, () => ctl.send({ cmd: 'seek', ms: play.elapsed + 10000 }), 'ff');
                }
                return;
            }
            if (mode === 'key') { drawKey(cv); return; }
            if (mode === 'seasons' || mode === 'episodes') { if (tv) drawShow(cv); return; }
            if (mode === 'search') {
                cv.text(query ? query : 'Type a title', 150, 110, 28, query ? '#ffffff' : '#888888', { literal: true });
                const keys = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
                for (let i = 0; i < keys.length; i++) {
                    const x = 150 + (i % 13) * 52, y = 150 + Math.floor(i / 13) * 56;
                    cv.roundRect(x, y, 46, 46, 6, '#222222');
                    cv.text(keys.charAt(i), x + 12, y + 32, 22, '#ffffff', { literal: true });
                    if (cv.own) cv.target(x, y, 46, 46, () => { if (query.length < 40) query += keys.charAt(i); changed(); }, 'k' + i);
                }
                if (cv.own) {
                    cv.target(150, 380, 140, 48, () => { query = query.slice(0, -1); changed(); }, 'bs');
                    cv.target(310, 380, 140, 48, () => { query += ' '; changed(); }, 'sp');
                    cv.target(470, 380, 140, 48, () => { if (query.trim().length >= 2) ctl.send({ cmd: 'search', q: query.trim() }); }, 'go');
                }
                cv.text('Delete      Space      Search', 160, 412, 18, '#aaaaaa', { literal: true });
                return;
            }
            if (mode === 'results') {
                cv.text(query, 400, 36, 24, '#aaaaaa', { literal: true });
            }
            const list = mode === 'genres' ? genres : items;
            if (!list.length && !status) cv.text('Loading...', 150, 160, 24, '#ffffff', { literal: true });
            else drawGrid(cv, list, status ? 100 : 70);
        }

        ctx.loop('VIEW', 4, async () => {
            if (!dirty && mode !== 'player') return;
            dirty = false;
            const cv = ctx.canvas(W, H);
            draw(cv);
            ui.image('VIEW_GFX', cv);
        });
        show('home');
    }
});
