'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// TMDB metadata only. Every request goes through `request` (the daemon's internet helper, as its fetch
// uid): root itself has no internet on the car. Node 8.

const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/w185';
const THUMB_W = 160, THUMB_H = 240;

function mapItem(m) {
    const date = m.release_date || m.first_air_date || '';
    return {
        id: String(m.id),
        media_type: m.media_type === 'tv' ? 'tv' : 'movie',
        title: m.title || m.name || '',
        year: date.slice(0, 4),
        rating: typeof m.vote_average === 'number' ? Math.round(m.vote_average * 10) / 10 : null,
        poster: m.poster_path || null
    };
}

// request(url) -> Promise<{status, body}> (body: the answer's text); api: another address (the tests)
function Tmdb(key, request, api) {
    this.key = key || '';
    this.request = request;
    this.api = api || API;
}

Tmdb.prototype._get = async function (path, query) {
    if (!this.key) throw new Error('No TMDB key is set. Enter it on the app\'s Key page.');
    const q = Object.assign({ api_key: this.key, language: 'en-US' }, query || {});
    const s = Object.keys(q).filter((k) => q[k] !== undefined && q[k] !== null)
        .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(q[k])).join('&');
    const r = await this.request(this.api + path + '?' + s);
    if (r.status === 401) {
        const e = new Error('TMDB refused the key. Enter it again on the app\'s Key page.');
        e.refused = true;
        throw e;
    }
    if (r.status === 404) throw new Error('TMDB has nothing under that id');
    if (r.status !== 200) throw new Error('TMDB answered HTTP ' + r.status);
    try { return JSON.parse(r.body); } catch (e) { throw new Error('TMDB\'s answer was not JSON'); }
};

// A show's seasons that have episodes, in order, the specials (season 0) last:
// {title, items: [{season, title, count, year}]}
Tmdb.prototype.seasons = async function (id) {
    const t = await this._get('/tv/' + id);
    const items = (t.seasons || []).filter((s) => s && Number.isInteger(s.season_number) && s.season_number >= 0 && s.episode_count > 0)
        .map((s) => ({ season: s.season_number, title: s.name || 'Season ' + s.season_number, count: s.episode_count, year: String(s.air_date || '').slice(0, 4) }))
        .sort((a, b) => (a.season === 0) - (b.season === 0) || a.season - b.season);
    return { title: t.name || '', items: items };
};

// One season's episodes: [{episode, title, runtime (minutes | null), date}]
Tmdb.prototype.episodes = async function (id, season) {
    const t = await this._get('/tv/' + id + '/season/' + season);
    return (t.episodes || []).filter((e) => e && Number.isInteger(e.episode_number) && e.episode_number >= 0)
        .map((e) => ({ episode: e.episode_number, title: e.name || 'Episode ' + e.episode_number, runtime: typeof e.runtime === 'number' && e.runtime > 0 ? e.runtime : null, date: String(e.air_date || '') }))
        .sort((a, b) => a.episode - b.episode);
};

// resolves when TMDB takes the key; the Error has .refused when TMDB itself said no (HTTP 401)
Tmdb.prototype.check = async function () {
    await this._get('/configuration');
};

Tmdb.prototype.list = async function (which, page) {
    const path = which === 'trending' ? '/trending/movie/day' : which === 'toprated' ? '/movie/top_rated' : '/movie/popular';
    return ((await this._get(path, { page: page || 1 })).results || []).map(mapItem);
};

Tmdb.prototype.genres = async function () {
    return ((await this._get('/genre/movie/list')).genres || []).map((g) => ({ id: String(g.id), title: g.name, media_type: 'genre' }));
};

Tmdb.prototype.discover = async function (genreId, page) {
    return ((await this._get('/discover/movie', { with_genres: genreId, page: page || 1, sort_by: 'popularity.desc' })).results || []).map(mapItem);
};

Tmdb.prototype.search = async function (q, page) {
    return ((await this._get('/search/multi', { query: q, page: page || 1 })).results || [])
        .filter((m) => m.media_type === 'movie' || m.media_type === 'tv').map(mapItem);
};

const posterUrl = (posterPath) => IMG + posterPath;

// a v3 "API Key": 32 hex digits (the long v4 token is not taken: nobody types 200 characters on a knob)
const KEY_RE = /^[0-9a-f]{32}$/;

module.exports = { Tmdb, mapItem, posterUrl, THUMB_W, THUMB_H, KEY_RE };
