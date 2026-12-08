'use strict';
// node test/test_app.js: the built app (dist/vidfats, from `python3 kit/tools/build.py vidfats`) on the
// kit's stand-in head unit, talking to the real service over its socket. The Key page: a new install
// lands on it, a key TMDB refuses is not kept, a good one is saved by the service and the films show,
// Forget removes it. A show from the search: its seasons, a season's episodes (paged), the episode asked
// for by number, and Back one step at a time. TMDB is a local stand-in. Keys are pressed as the touchscreen or the knob would:
// through the page's targets.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
process.env.VIDFATS_SILENT = '1';
delete process.env.TMDB_API_KEY;
delete process.env.VIDFATS_STREAM_TEMPLATE;
const { Daemon } = require('../vfd');

const ROOT = path.join(__dirname, '..', '..', '..');
const STAGE = path.join(ROOT, 'dist', 'vidfats');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'vidfats-app-'));
const GOOD = '0123456789abcdef0123456789abcdef', BAD = 'ffffffffffffffffffffffffffffffff';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}

async function main() {
    assert.ok(fs.existsSync(path.join(STAGE, 'source', 'javascript', 'app.js')), 'build the app first: python3 kit/tools/build.py vidfats');
    const asked = [];
    const server = http.createServer((req, res) => {
        const key = (/[?&]api_key=([^&]*)/.exec(req.url) || [])[1];
        asked.push(req.url.split('?')[0]);
        res.statusCode = key === GOOD ? 200 : 401;
        const p = req.url.split('?')[0].slice(2), film = { id: 550, title: 'Fight Club', release_date: '1999-10-15' };
        const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
        const answer = key !== GOOD ? { status_code: 7 }
            : p === '/movie/popular' ? { results: [film] }
            : p === '/search/multi' ? { results: [{ id: 1399, media_type: 'tv', name: 'Game of Thrones', first_air_date: '2011-04-17', vote_average: 8.4 }, Object.assign({ media_type: 'movie' }, film),
                { id: 66732, media_type: 'tv', name: 'A Miniseries With A Name Far Too Long For One Tile', first_air_date: '2016-07-15' }, { id: 9, media_type: 'person', name: 'Somebody' }] }
            : p === '/tv/1399' ? { name: 'Game of Thrones', seasons: [{ season_number: 0, name: 'Specials', episode_count: 3 }, { season_number: 1, name: 'Season 1', episode_count: 12, air_date: '2011-04-17' }, { season_number: 2, name: 'Season 2', episode_count: 10, air_date: '2012-04-01' }] }
            : p === '/tv/1399/season/1' ? { episodes: words.map((w, i) => ({ episode_number: i + 1, name: i === 2 ? 'An episode whose name is much too long to fit in one row of the list' : 'Episode ' + w, runtime: 50 + i })) }
            : p === '/tv/66732' ? { name: 'A Miniseries', seasons: [{ season_number: 1, name: 'Miniseries', episode_count: 2 }] }
            : p === '/tv/66732/season/1' ? { episodes: [{ episode_number: 1, name: 'Chapter One', runtime: 48 }, { episode_number: 2, name: 'Chapter Two', runtime: 51 }] }
            : {};
        res.end(JSON.stringify(answer));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const sock = path.join(WORK, 'ctl.sock'), keyFile = path.join(WORK, 'state', 'settings.json');
    fs.mkdirSync(path.join(WORK, 'log'));
    const d = new Daemon({
        apiKey: '', template: '', sources: false, work: path.join(WORK, 'work'), logDir: path.join(WORK, 'log'), stateDir: path.join(WORK, 'state'),
        loopback: true, quiet: true, noSetuid: true, tmdbApi: 'http://127.0.0.1:' + server.address().port + '/3'
    });
    await new Promise((r) => d.listen(sock, r));
    const plays = [], play = d.play.bind(d);
    d.play = (m) => { plays.push(m); return play(m); };      // what the app asks to be played

    // the app, on the kit's stand-in head unit; every frame's texts and targets are kept
    process.env.VIDFATS_SOCKET = sock;
    const quiet = { info() {}, warn() {}, error(a, b) { console.error('app:', a, b || ''); }, debug() {} };
    const say = console.log;
    console.log = () => {};                       // the stand-in prints each ui call
    const { headUnit } = require(path.join(ROOT, 'kit', 'tools', 'hu-stub.js'));
    // VIDFATS_SHOTS=<folder>: the pages as PNGs, to look at
    const shots = process.env.VIDFATS_SHOTS;
    let shot = null;
    const hu = headUnit(STAGE, { dataDir: path.join(WORK, 'data'), image: (n, im) => { shot = im; }, fresh: true, log: quiet });
    const snap = (name) => { if (shots && shot && typeof shot.png === 'function') fs.writeFileSync(path.join(shots, name + '.png'), shot.png()); };
    fs.mkdirSync(path.join(WORK, 'data'));
    let texts = [], cv = null;
    const canvas = hu.ctx.canvas;
    hu.ctx.canvas = (w, h) => {
        cv = canvas(w, h);
        cv.own = true;                            // as where mgu-render shows the page: its targets are live
        if (!cv.text.spy) {
            const text = cv.text;
            cv.text = function (s) { texts.push(String(s)); return text.apply(this, arguments); };
            cv.text.spy = true;
        }
        return cv;
    };
    hu.start();
    const frame = async () => { texts = []; await hu.loopFn(); return texts; };
    const shows = async (what, test, ms) => {
        for (const end = Date.now() + (ms || 8000); Date.now() < end; await sleep(30)) {
            const t = await frame();
            if (test(t)) return t;
        }
        throw new Error('the page never showed ' + what + ': ' + texts.join(' | '));
    };
    const has = (s) => (t) => t.indexOf(s) >= 0;
    const tap = async (key) => {
        await frame();
        const t = cv.targets.filter((x) => x.key === key)[0];
        assert.ok(t, 'no target ' + key + ' among ' + cv.targets.map((x) => x.key).join(' '));
        t.run();
    };
    const played = async (n) => { for (const end = Date.now() + 5000; Date.now() < end && plays.length < n;) await sleep(20); return plays[n - 1]; };
    const type = async (s) => { for (let i = 0; i < s.length; i++) await tap('hex:' + s.charAt(i)); };

    try {
        // a new install: no key anywhere, so the app opens on the Key page
        let t = await shows('the Key page', (x) => has('TMDB key')(x) && x.some((s) => /^No key yet\./.test(s)));
        assert.ok(has('Enter the key')(t) && has('0 / 32')(t), t.join(' | '));
        snap('key-empty');
        assert.ok(!cv.targets.some((x) => x.key === 'key:forget'), 'nothing to forget yet');
        assert.deepStrictEqual(cv.targets.filter((x) => /^hex:/.test(x.key)).map((x) => x.key.slice(4)).join(''), '0123456789abcdef');

        // Save does nothing short of 32 characters; Delete and Clear work
        await type('abc12');
        await tap('key:del');
        t = await frame();
        assert.ok(has('abc1')(t) && has('4 / 32')(t), t.join(' | '));
        await tap('key:save');
        await sleep(200);
        assert.deepStrictEqual(asked.filter((u) => /configuration/.test(u)), [], 'a short key is not sent');
        await tap('key:clear');
        assert.ok(has('0 / 32')(await frame()));

        // a key TMDB refuses: said on the page, not kept, what was typed stays to be corrected
        await type(BAD + '0');                    // the 33rd key press adds nothing
        assert.ok(has('ffff ffff ffff ffff ffff ffff ffff ffff')(await frame()));
        await tap('key:save');
        t = await shows('the refusal', has('TMDB refused that key. Check it and enter it again.'));
        assert.ok(has('32 / 32')(t) && !fs.existsSync(keyFile), t.join(' | '));
        snap('key-refused');

        // the right one: the service keeps it and the app goes on to the films
        await tap('key:clear');
        await type(GOOD);
        assert.ok(has('0123 4567 89ab cdef 0123 4567 89ab cdef')(await frame()));
        await tap('key:save');
        t = await shows('the films', (x) => has('Home')(x) && has('Fight Club')(x));
        assert.ok(!t.some((s) => /No TMDB key/.test(s)), t.join(' | '));
        snap('home');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(keyFile, 'utf8')), { tmdbKey: GOOD });

        // a show from the search: marked as one on its tile, and opened as seasons, not played
        const keys = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        await tap('rail:search');
        for (const ch of 'GOT') await tap('k' + keys.indexOf(ch));
        await tap('go');
        t = await shows('the results', (x) => has('Game of Thrones')(x) && has('Fight Club')(x));
        assert.ok(has('TV  2011  8.4')(t) && has('1999')(t) && !has('Somebody')(t), t.join(' | '));
        snap('results');
        await tap('tile:1399');
        t = await shows('the seasons', has('Season 1'));
        assert.deepStrictEqual(cv.targets.filter((x) => /^season:/.test(x.key)).map((x) => x.key), ['season:1', 'season:2', 'season:0'], 'in order, the specials last');
        assert.ok(has('Game of Thrones')(t) && has('12 episodes  2011')(t) && has('Specials')(t) && has('3 episodes')(t) && has('Back')(t), t.join(' | '));
        assert.strictEqual(plays.length, 0, 'a show itself is not played');
        snap('seasons');

        // a season: ten episodes a page
        await tap('season:1');
        t = await shows('the episodes', has('1  Episode one'));
        assert.ok(has('Game of Thrones, Season 1')(t) && has('50 min')(t) && has('10  Episode ten')(t) && !has('11  Episode eleven')(t) && has('1 / 2')(t), t.join(' | '));
        assert.ok(t.some((x) => /^3 {2}An episode whose name.*\.\.\.$/.test(x)), 'a long name is cut: ' + t.join(' | '));
        assert.ok(!cv.targets.some((x) => x.key === 'page:prev'), 'no page before the first');
        snap('episodes');
        await tap('page:next');
        t = await frame();
        assert.ok(has('11  Episode eleven')(t) && has('12  Episode twelve')(t) && !has('1  Episode one')(t) && has('2 / 2')(t), t.join(' | '));
        assert.ok(!cv.targets.some((x) => x.key === 'page:next'), 'no page after the last');

        // an episode: asked for by show, season and episode; what the service says is on the player page
        await tap('ep:11');
        t = await shows('the service\'s answer', (x) => x.some((y) => /No stream address is set/.test(y)));
        assert.deepStrictEqual(plays, [{ cmd: 'play', id: '1399', type: 'tv', season: 1, episode: 11, title: 'Game of Thrones S1 E11: Episode eleven', rect: '1920x1080' }]);
        assert.ok(has('Game of Thrones S1 E11: Episode eleven')(t) && has('Player')(t), t.join(' | '));
        // Back, a step at a time: the page of episodes it was on, the seasons, the results
        assert.strictEqual(hu.display.onBack(false), true);
        t = await frame();
        assert.ok(has('11  Episode eleven')(t) && has('2 / 2')(t), t.join(' | '));
        await tap('tv:back');
        assert.ok(has('Season 2')(await frame()));
        assert.strictEqual(hu.display.onBack(false), true);
        t = await frame();
        assert.ok(has('Search')(t) && has('Fight Club')(t) && !has('Season 2')(t), t.join(' | '));

        // a show with one season: nothing to choose, so straight to its episodes, and Back skips the seasons
        await tap('tile:66732');
        t = await shows('the only season\'s episodes', has('1  Chapter One'));
        assert.ok(t.some((x) => x.indexOf('A Miniseries With A Name') === 0 && /, Miniseries$|\.\.\.$/.test(x)), t.join(' | '));
        await tap('ep:2');
        await shows('the player', has('Player'));
        assert.deepStrictEqual(await played(2), { cmd: 'play', id: '66732', type: 'tv', season: 1, episode: 2, title: 'A Miniseries With A Name Far Too Long For One Tile S1 E2: Chapter Two', rect: '1920x1080' });
        assert.strictEqual(hu.display.onBack(false), true);
        assert.ok(has('2  Chapter Two')(await frame()));
        await tap('tv:back');
        assert.ok(has('Fight Club')(await frame()));

        // a film still plays at a tap
        await tap('tile:550');
        await shows('the player', has('Player'));
        assert.deepStrictEqual(await played(3), { cmd: 'play', id: '550', type: 'movie', title: 'Fight Club', year: '1999', rect: '1920x1080' });
        assert.strictEqual(hu.display.onBack(false), true);
        await shows('Home again', (x) => has('Home')(x) && has('Fight Club')(x));

        // back on the Key page: it says a key is saved, never shows it, and can forget it
        await tap('rail:key');
        t = await shows('the saved state', (x) => x.some((s) => /^A key is saved on this car\./.test(s)));
        assert.ok(has('Enter the key')(t) && !t.join(' ').replace(/\s/g, '').match(/[0-9a-f]{32}/), t.join(' | '));
        snap('key-saved');
        await tap('key:forget');
        t = await shows('no key again', (x) => x.some((s) => /^No key yet\./.test(s)));
        assert.ok(has('The key was removed')(t) && !fs.existsSync(keyFile), t.join(' | '));
    } finally {
        console.log = say;
        server.close();
        await d.close();
        rmrf(WORK);
    }
    console.log('test_app ok on Node ' + process.version);
    process.exit(0);                               // the app's timers would keep the process
}

main().catch((e) => { console.error(e); process.exit(1); });
