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

module.exports = { SITE_URL, USER_AGENT, apiGet, idFromUrl, episodeIdFromUrl, isSeriesUrl, searchAnimes };
