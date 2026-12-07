// Acesso ao animefire.one: o site é uma SPA e só a API JSON tem dados.
const axios = require('axios');

const SITE_URL = 'https://animefire.one';
const API_URL = 'https://api.animefire.one';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const apiGet = (p) => axios.get(`${API_URL}${p}${p.includes('?') ? '&' : '?'}v=3`, {
    headers: { 'User-Agent': USER_AGENT, Referer: `${SITE_URL}/` },
    timeout: 30000
}).then(r => r.data.data);

// .../anime/<id>[/<episódio>] -> id do anime; episodeIdFromUrl -> último segmento (id do episódio)
const idFromUrl = (u) => (String(u).match(/\/anime\/([\w-]{11})(?:[/?#]|$)/) || [])[1];
const episodeIdFromUrl = (u) => String(u).split(/[?#]/)[0].split('/').filter(Boolean).pop();
const isSeriesUrl = (u) => /^https?:\/\/[^/]+\/anime\/[\w-]{11}\/?$/.test(String(u || ''));

function calculateRelevance(title, searchTerms) {
    let relevance = 0;
    for (const term of searchTerms) {
        if (title.startsWith(term)) relevance += 10;
        relevance += (title.split(term).length - 1) * 2;
    }
    return relevance;
}

// Procura animes pelo nome; devolve a lista ordenada (melhor primeiro): { id, title, url, audio, poster }
async function searchAnimes(name) {
    const q = name.trim();
    const terms = q.toLowerCase().split(/\s+/);
    const score = (r) => (r.title.toLowerCase() === q.toLowerCase() ? 1000 : 0) -
                         r.title.length + calculateRelevance(r.title.toLowerCase(), terms);
    return (await apiGet(`/animes/pesquisar?q=${encodeURIComponent(q)}`))
        .map(a => ({
            id: a.id,
            title: Object.values(a.titles)[0],
            url: `${SITE_URL}/anime/${a.id}`,
            audio: a.audio,
            poster: a.poster_src
        }))
        .sort((a, b) => score(b) - score(a));
}

// Episódios da série com número único (1..N): a API numera por temporada, por isso somamos o início da temporada
async function getSeriesEpisodes(animeId) {
    const anime = await apiGet(`/anime/${animeId}`);
    const firstOf = Object.fromEntries((anime.seasons || []).map(se => [se.number, se.first_episode_number]));
    return anime.episodes
        .sort((a, b) => a.season - b.season || a.number - b.number)
        .map(ep => ({ id: ep.id, number: (firstOf[ep.season] || 1) + ep.number - 1, title: ep.title }));
}

// Anime a que o nome/URL se refere + último episódio existente (null se não encontrado)
const lookupCache = new Map(); // chave -> { at, info }; 10 min
async function lookupAnime(title, url) {
    const key = `${title}|${url}`;
    const hit = lookupCache.get(key);
    if (hit && Date.now() - hit.at < 600000) return hit.info;
    const info = await lookupAnimeUncached(title, url);
    lookupCache.set(key, { at: Date.now(), info });
    return info;
}

async function lookupAnimeUncached(title, url) {
    const lastOf = async (id, t) => ({ id, title: t, lastEpisode: Math.max(0, ...(await getSeriesEpisodes(id)).map(e => e.number)) });
    if (isSeriesUrl(url)) {
        try { return await lastOf(idFromUrl(url), title); } catch (e) { /* URL inválido/antigo: tenta pelo nome */ }
    }
    const found = title && (await searchAnimes(title))[0];
    return found ? lastOf(found.id, found.title) : null;
}

module.exports = { getSeriesEpisodes, lookupAnime, SITE_URL, USER_AGENT, apiGet, idFromUrl, episodeIdFromUrl, isSeriesUrl, searchAnimes };
