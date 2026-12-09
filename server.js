const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn, exec } = require('child_process');
const bodyParser = require('body-parser');
const { lookupAnime, SITE_URL, apiGet, isSeriesUrl, searchAnimes } = require('./animefire');
const sanitize = require('sanitize-filename'); // Importar módulo sanitize-filename
const { currentSlot, share } = require('./schedule');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(bodyParser.json());
// Títulos/nomes de pasta vindos do cliente viram caminhos em disco: recusar segmentos '..' (evita sair da pasta de downloads)
const NAME_KEYS = ['title', 'titles', 'ids', 'safeFolderName', 'originalTitle', 'animeTitle', 'folderNames'];
app.use('/api', (req, res, next) => {
    const values = [...NAME_KEYS.map(k => req.body && req.body[k]), req.query.title].flat();
    if (values.some(v => typeof v === 'string' && /(^|[\\/])\.\.([\\/]|$)/.test(v))) {
        return res.status(400).json({ error: 'Nome inválido' });
    }
    next();
});
app.use(express.static(path.join(__dirname, 'public')));

// Constants
// DATA_DIR: onde ficam lista, config, estado e filas (em Docker é um volume); por omissão a pasta da app
const DATA_DIR = process.env.DATA_DIR || __dirname;
const ANIME_LIST_FILE = path.join(DATA_DIR, 'anime-list.txt');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATUS_FILE = path.join(DATA_DIR, 'download-status.json');
const QUEUE_FILE = path.join(DATA_DIR, 'download-queue.json');
const IMAGES_CACHE_FILE = path.join(DATA_DIR, 'anime-images-cache.json');

// Adicione esta constante no início do arquivo com outros mapeamentos de constantes
const ANIME_ALIASES = {
    // Mapeia nomes alternativos para o mesmo anime
    "Re:Zero kara Hajimeru Isekai Seikatsu 3rd Season": "re-zero-kara-hajimeru-isekai-seikatsu-3rd-season",
    "re-zero-kara-hajimeru-isekai-seikatsu-3rd-season": "Re:Zero kara Hajimeru Isekai Seikatsu 3rd Season",
    // Adicionar caso especial para anime com ponto de interrogação
    "Saikyou no Ousama, Nidome no Jinsei wa Nani wo Suru?": "Saikyou no Ousama, Nidome no Jinsei wa Nani wo Suru",
    "Saikyou no Ousama, Nidome no Jinsei wa Nani wo Suru": "Saikyou no Ousama, Nidome no Jinsei wa Nani wo Suru?"
};

// Rastrear processos de download ativos
const activeDownloadProcesses = new Map(); // Map<animeTitle, childProcess>

// Função para limpar ficheiros temporários antigos
function cleanupTempFiles() {
    try {
        const files = fs.readdirSync(DATA_DIR);
        const tempFiles = files.filter(f => f.startsWith('temp-') && f.endsWith('.txt'));
        
        tempFiles.forEach(file => {
            const filePath = path.join(DATA_DIR, file);
            try {
                fs.unlinkSync(filePath);
                console.log(`Ficheiro temporário removido: ${file}`);
            } catch (err) {
                console.error(`Erro ao remover ${file}:`, err.message);
            }
        });
        
        if (tempFiles.length > 0) {
            console.log(`Limpeza concluída: ${tempFiles.length} ficheiro(s) temporário(s) removido(s)`);
        }
    } catch (err) {
        console.error('Erro durante limpeza de ficheiros temporários:', err.message);
    }
}

// Limpar ficheiros temporários ao iniciar
cleanupTempFiles();

// Carregar configurações
let config = {};
try {
    config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (error) {
    console.error('Erro ao ler configurações:', error);
    config = {
        defaultQuality: 'HD',
        startFromEpisode: 1,
        downloadFolder: (process.env.DOWNLOAD_FOLDER || path.join(__dirname, 'downloads'))
    };
    
    // Salvar configurações padrão
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

// Garantir que a pasta de downloads existe (variáveis em runtime, atualizáveis via /api/config)
let DOWNLOAD_FOLDER = config.downloadFolder || (process.env.DOWNLOAD_FOLDER || path.join(__dirname, 'downloads'));
function ensureDownloadFolder(folder) {
    try {
        if (!fs.existsSync(folder)) {
            fs.mkdirSync(folder, { recursive: true });
            console.log(`[INIT] Created download folder: ${folder}`);
        }
    } catch (err) {
        console.error(`[INIT] Failed to ensure download folder ${folder}:`, err && err.message);
    }
}
ensureDownloadFolder(DOWNLOAD_FOLDER);

// Folder to hold archived anime folders (derived from DOWNLOAD_FOLDER)
let ARCHIVE_FOLDER = path.join(DOWNLOAD_FOLDER, 'Arquivados');
function ensureArchiveFolder(folder) {
    try {
        if (!fs.existsSync(folder)) {
            fs.mkdirSync(folder, { recursive: true });
            console.log(`[INIT] Created archive folder: ${folder}`);
        }
    } catch (err) {
        console.error(`[INIT] Failed to ensure archive folder ${folder}:`, err && err.message);
    }
}
ensureArchiveFolder(ARCHIVE_FOLDER);

// Ensure anime list exists
if (!fs.existsSync(ANIME_LIST_FILE)) {
    fs.writeFileSync(ANIME_LIST_FILE, '# Add your anime list here\n# Format: Anime Name | HD/SD | Starting Episode\n');
}

// Ensure images cache exists
let animeImagesCache = {};
if (fs.existsSync(IMAGES_CACHE_FILE)) {
    try {
        animeImagesCache = JSON.parse(fs.readFileSync(IMAGES_CACHE_FILE, 'utf8'));
    } catch (error) {
        console.error('Error reading images cache:', error);
    }
}

// Helper: read anime list into objects, assign persistent numeric ids when missing
function readAnimeList() {
    const content = fs.existsSync(ANIME_LIST_FILE) ? fs.readFileSync(ANIME_LIST_FILE, 'utf8') : '';
    const lines = content.split('\n');
    const entries = [];
    const usedIds = new Set();
    const rawLines = [];

    for (const line of lines) {
        rawLines.push(line);
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const parts = line.split('|').map(p => p.trim());
        let id = null;
        let title = '';
        let quality = 'HD';
        let startEpisode = 1;
        let animeUrl = '';
        let imageUrl = '';

        if (parts.length > 0 && /^\d+$/.test(parts[0])) {
            // new format: id | title | quality | startEpisode | "animeUrl" | "imageUrl"
            id = parseInt(parts[0], 10);
            title = parts[1] || '';
            quality = parts[2] || 'HD';
            startEpisode = parseInt(parts[3] || '1', 10);
            if (parts[4]) animeUrl = parts[4].replace(/^"|"$/g, '');
            if (parts[5]) imageUrl = parts[5].replace(/^"|"$/g, '');
        } else {
            // old format: title | quality | startEpisode | "animeUrl"
            title = parts[0] || '';
            quality = parts[1] || 'HD';
            startEpisode = parseInt(parts[2] || '1', 10);
            if (parts[3]) animeUrl = parts[3].replace(/^"|"$/g, '');
            // imageUrl not present in old format
        }

        entries.push({ id, title, quality, startEpisode, animeUrl, imageUrl });
        if (id !== null) usedIds.add(id);
    }

    // Assign ids for entries missing them
    let changed = false;
    function nextAvailableId() {
        for (let i = 0; i <= 9999; i++) {
            if (!usedIds.has(i)) return i;
        }
        return null;
    }

    for (const entry of entries) {
        if (entry.id === null || entry.id === undefined) {
            const nid = nextAvailableId();
            if (nid === null) throw new Error('No available IDs left');
            entry.id = nid;
            usedIds.add(nid);
            changed = true;
        }
    }

    // If we assigned new ids, persist the file in new format
    if (changed) {
        writeAnimeList(entries);
    }

    return entries;
}

// Normalize an anime link to the series "-todos-os-episodios" page
function normalizeToSeriesUrl(rawUrl) {
    // Só URLs do site atual (/anime/<id>) servem; as antigas (/animes/<slug>-todos-os-episodios) são descartadas
    const m = String(rawUrl || '').match(/^https?:\/\/[^/]+\/anime\/[\w-]{11}(?=[/?#]|$)/);
    return m ? m[0] : '';
}

function writeAnimeList(entries) {
    // Header
    const header = '# Add your anime list here\n# Format: id | Title | Quality | Starting Episode | "animeUrl" | "imageUrl"\n';
    const lines = [header.trim()];
    for (const e of entries) {
        const animeUrl = e.animeUrl ? ` | "${e.animeUrl.replace(/"/g, '')}"` : ' | ""';
        const imageUrl = e.imageUrl ? ` | "${e.imageUrl.replace(/"/g, '')}"` : ' | ""';
        lines.push(`${e.id} | ${e.title} | ${e.quality || 'HD'} | ${e.startEpisode || 1}${animeUrl}${imageUrl}`);
    }
    fs.writeFileSync(ANIME_LIST_FILE, lines.join('\n'));
}

// On startup, normalize any existing animeUrl entries in anime-list.txt
try {
    const existing = readAnimeList();
    let migrated = false;
    for (const e of existing) {
        const orig = e.animeUrl || '';
        const norm = normalizeToSeriesUrl(orig);
        if ((orig || '') !== (norm || '')) {
            e.animeUrl = norm;
            migrated = true;
        }
    }
    if (migrated) {
        console.log('Normalizing stored anime URLs to series pages...');
        writeAnimeList(existing);
    }
} catch (err) {
    console.error('Error normalizing stored anime URLs on startup:', err);
}

// API Routes
// Get anime list (excluindo arquivados)
app.get('/api/animes', (req, res) => {
    try {
        console.log('[API /animes] Request received from', req.ip || (req.connection && req.connection.remoteAddress));
        try {
            console.log(`[API /animes] ANIME_LIST_FILE exists: ${fs.existsSync(ANIME_LIST_FILE)} size: ${fs.existsSync(ANIME_LIST_FILE) ? fs.statSync(ANIME_LIST_FILE).size : 0}`);
        } catch (err) {
            console.error('[API /animes] Error checking anime list file:', err && err.message);
        }
        try {
            console.log(`[API /animes] DOWNLOAD_FOLDER exists: ${fs.existsSync(DOWNLOAD_FOLDER)}`);
            console.log(`[API /animes] ARCHIVE_FOLDER exists: ${fs.existsSync(ARCHIVE_FOLDER)}`);
        } catch (err) {
            console.error('[API /animes] Error checking folders:', err && err.message);
        }
        // Use readAnimeList to get entries with persistent ids
        const list = readAnimeList();

        const animes = list.map(entry => {
            const title = entry.title;
            const displayTitle = title.replace(/-/g, ' ');
            return {
                id: `anime-${entry.id}`,
                title: title,
                displayTitle: displayTitle,
                quality: entry.quality || 'HD',
                startEpisode: parseInt(entry.startEpisode || '1', 10),
                animeUrl: entry.animeUrl || '',
                imageUrl: entry.imageUrl || animeImagesCache[title] || '',
                _internalId: entry.id
            };
        });

        // Check for downloaded episodes and filter out archived animes
        const nonArchivedAnimes = [];
        
        animes.forEach(anime => {
            anime.episodes = [];
            anime.isArchived = false;
            
            // Lista de possíveis nomes de pasta para este anime
            const folderNames = [anime.title]; // Nome original (armazenado)

            // Adicionar variações comuns para corresponder às pastas no sistema de arquivos
            try {
                // versão com espaços
                const withSpaces = anime.title.replace(/-/g, ' ').trim();
                if (withSpaces && !folderNames.includes(withSpaces)) folderNames.push(withSpaces);

                // versões sanitizadas (removendo caracteres inválidos e trimming)
                const sanitized1 = sanitize(anime.title);
                if (sanitized1 && !folderNames.includes(sanitized1)) folderNames.push(sanitized1);

                const sanitized2 = sanitize(withSpaces);
                if (sanitized2 && !folderNames.includes(sanitized2)) folderNames.push(sanitized2);
            } catch (err) {
                // ignore sanitization errors
            }
            
            // Adicionar aliases se existirem
            if (ANIME_ALIASES[anime.title]) {
                folderNames.push(ANIME_ALIASES[anime.title]);
            }
            
            // Se o título contém Re:Zero, adicione variações específicas
            if (anime.title.toLowerCase().includes('re:zero') ||
                anime.title.toLowerCase().includes('re-zero')) {
                folderNames.push('Re:Zero kara Hajimeru Isekai Seikatsu 3rd Season');
                folderNames.push('re-zero-kara-hajimeru-isekai-seikatsu-3rd-season');
                folderNames.push(sanitize('Re:Zero kara Hajimeru Isekai Seikatsu 3rd Season'));
            }
            
            // Primeiro verificar se está arquivado
            for (const folderName of folderNames) {
                const archivedFolder = path.join(ARCHIVE_FOLDER, folderName);
                if (fs.existsSync(archivedFolder)) {
                    anime.isArchived = true;
                    console.log(`[API /animes] Anime arquivado detectado: ${anime.title} (pasta: ${folderName})`);
                    break;
                }
            }
            
            // Se está arquivado, não adicionar à lista principal
            if (anime.isArchived) {
                return; // Skip this anime
            }
            
            // Verificar cada pasta possível para episódios baixados
            for (const folderName of folderNames) {
                const animeFolder = path.join(DOWNLOAD_FOLDER, folderName);
                
                if (fs.existsSync(animeFolder)) {
                    const files = fs.readdirSync(animeFolder);
                    
                    // Procurar por arquivos de episódios
                    const episodeFiles = files.filter(file => 
                        file.endsWith('.mp4') || 
                        (file.endsWith('.url') && file.includes('Episódio'))
                    );
                    
                    episodeFiles.forEach(file => {
                        const match = file.match(/Episódio\s*(\d+)/i);
                        if (match && match[1]) {
                            const epNumber = parseInt(match[1], 10);
                            
                            // Evitar duplicações
                            if (!anime.episodes.some(ep => ep.number === epNumber)) {
                                anime.episodes.push({
                                    number: epNumber,
                                    title: `Episódio ${epNumber}`,
                                    downloaded: true,
                                    isUrl: file.endsWith('.url'),
                                    filePath: path.join(animeFolder, file)
                                });
                            }
                        }
                    });
                }
            }
            
            // Ordenar episódios por número
            anime.episodes.sort((a, b) => a.number - b.number);
            
            // Adicionar à lista de não arquivados
            nonArchivedAnimes.push(anime);
        });

        console.log(`[API /animes] Total: ${animes.length}, Arquivados: ${animes.length - nonArchivedAnimes.length}, Retornando: ${nonArchivedAnimes.length}`);
        res.json(nonArchivedAnimes);
    } catch (error) {
        console.error('Error reading anime list:', error);
        res.status(500).json({ error: error.message });
    }
});

// Get config
app.get('/api/config', (req, res) => {
    try {
        const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        res.json(config);
    } catch (error) {
        console.error('Error reading config:', error);
        res.status(500).json({ error: error.message });
    }
});

// Update config
app.put('/api/config', (req, res) => {
    try {
        // Persist new config to disk and apply runtime changes (download/archive folders)
        const newConfig = { ...req.body };
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(newConfig, null, 2));

        // Update in-memory config
        config = newConfig;

        // Update DOWNLOAD_FOLDER and ARCHIVE_FOLDER at runtime
        if (config.downloadFolder) {
            const newDownloadFolder = config.downloadFolder;
            if (newDownloadFolder !== DOWNLOAD_FOLDER) {
                console.log(`[CONFIG] Updating DOWNLOAD_FOLDER: ${DOWNLOAD_FOLDER} -> ${newDownloadFolder}`);
                DOWNLOAD_FOLDER = newDownloadFolder;
                ensureDownloadFolder(DOWNLOAD_FOLDER);

                // Recompute archive folder and ensure it exists
                ARCHIVE_FOLDER = path.join(DOWNLOAD_FOLDER, 'Arquivados');
                ensureArchiveFolder(ARCHIVE_FOLDER);
            }
        }

        res.json(config);
    } catch (error) {
        console.error('Error updating config:', error);
        res.status(500).json({ error: error.message });
    }
});

// Duplicados: mesmo nome (ignorando maiúsculas, acentos, espaços e hífens) ou mesmo URL /anime/<id>
const normName = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
function findDuplicate(entries, title, animeUrl, ignoreId) {
    const url = normalizeToSeriesUrl(animeUrl);
    return entries.find(e => e.id !== ignoreId &&
        (normName(e.title) === normName(title) || (url && e.animeUrl === url)));
}

// Add anime
app.post('/api/animes', async (req, res) => {
    try {
        const { title, displayTitle, quality = 'HD', startEpisode = 1, animeUrl = '', imageUrl = '' } = req.body;

        if (!title) {
            return res.status(400).json({ error: 'Anime title is required' });
        }
        const dup = findDuplicate(readAnimeList(), title, animeUrl);
        if (dup) return res.status(409).json({ message: `"${dup.title.replace(/-/g, ' ')}" já está na lista`, error: 'Anime duplicado' });
        const last = await startEpisodeTooHigh(title, animeUrl, startEpisode);
        if (last) return res.status(400).json({ message: `O último episódio existente é o ${last}`, error: 'Episódio inicial acima do último existente' });

        // Read existing list and assign a new numeric id
        const entries = readAnimeList();
        const used = new Set(entries.map(e => e.id));
        let newId = null;
        for (let i = 0; i <= 9999; i++) {
            if (!used.has(i)) { newId = i; break; }
        }
        if (newId === null) return res.status(500).json({ error: 'No available ID slots' });

        const normalizedUrl = normalizeToSeriesUrl(animeUrl || '');
        const newEntry = {
            id: newId,
            title: title,
            quality: quality,
            startEpisode: startEpisode,
            animeUrl: normalizedUrl || '',
            imageUrl: imageUrl || ''
        };

        entries.push(newEntry);
        writeAnimeList(entries);

        // Update image cache asynchronously
        if (!imageUrl) {
            searchAnimeImage(title).then(found => {
                if (found) {
                    animeImagesCache[title] = found;
                    saveImageCache();
                    // update file entry with imageUrl
                    const updated = readAnimeList();
                    const e = updated.find(x => x.id === newId);
                    if (e) { e.imageUrl = found; writeAnimeList(updated); }
                }
            });
        } else {
            animeImagesCache[title] = imageUrl;
            saveImageCache();
        }

        res.json({
            id: `anime-${newId}`,
            title,
            displayTitle: displayTitle || title.replace(/-/g, ' '),
            quality,
            startEpisode,
            animeUrl: newEntry.animeUrl,
            imageUrl: newEntry.imageUrl,
            episodes: []
        });
    } catch (error) {
        console.error('Error adding anime:', error);
        res.status(500).json({ error: error.message });
    }
});

// Update anime
app.put('/api/animes/:id', async (req, res) => {
    try {
        const { title, displayTitle, quality, startEpisode, animeUrl, imageUrl } = req.body;
        const animeIdParam = req.params.id; // expected form: anime-<num>
        const idNum = typeof animeIdParam === 'string' && animeIdParam.startsWith('anime-') ? parseInt(animeIdParam.replace('anime-', ''), 10) : parseInt(animeIdParam, 10);

        const entries = readAnimeList();
        const entry = entries.find(e => e.id === idNum);
        if (!entry) return res.status(404).json({ error: 'Anime not found' });
        const dup = (title || animeUrl) && findDuplicate(entries, title || entry.title, animeUrl !== undefined ? animeUrl : entry.animeUrl, entry.id);
        if (dup) return res.status(409).json({ message: `"${dup.title.replace(/-/g, ' ')}" já está na lista`, error: 'Anime duplicado' });
        if (startEpisode) {
            const last = await startEpisodeTooHigh(title || entry.title, animeUrl !== undefined ? animeUrl : entry.animeUrl, startEpisode);
            if (last) return res.status(400).json({ message: `O último episódio existente é o ${last}`, error: 'Episódio inicial acima do último existente' });
        }

        // Update allowed fields
        if (title) entry.title = title;
        if (quality) entry.quality = quality;
        if (startEpisode) entry.startEpisode = startEpisode;
    if (animeUrl !== undefined) entry.animeUrl = normalizeToSeriesUrl(animeUrl);
        if (imageUrl !== undefined) entry.imageUrl = imageUrl;

        writeAnimeList(entries);

        // Update image cache
        if (entry.imageUrl) {
            animeImagesCache[entry.title] = entry.imageUrl;
            saveImageCache();
        }

        res.json({
            id: `anime-${entry.id}`,
            title: entry.title,
            displayTitle: displayTitle || entry.title.replace(/-/g, ' '),
            quality: entry.quality,
            startEpisode: entry.startEpisode,
            animeUrl: entry.animeUrl,
            imageUrl: entry.imageUrl || animeImagesCache[entry.title] || ''
        });
    } catch (error) {
        console.error('Error updating anime:', error);
        res.status(500).json({ error: error.message });
    }
});

// Delete anime
app.delete('/api/animes/:id', (req, res) => {
    try {
        const { title } = req.query;
        const deleteFiles = req.query.deleteFiles === '1' || req.query.deleteFiles === 'true';
        const animeIdParam = req.params.id; // expected anime-<num>
        const idNum = typeof animeIdParam === 'string' && animeIdParam.startsWith('anime-') ? parseInt(animeIdParam.replace('anime-', ''), 10) : parseInt(animeIdParam, 10);
        
        if (!title) {
            return res.status(400).json({ error: 'Anime title is required' });
        }
        
        // Read entries
        const entries = readAnimeList();
        const idx = entries.findIndex(e => e.id === idNum || (title && e.title === title));
        if (idx === -1) return res.status(404).json({ error: 'Anime not found' });

        const removed = entries.splice(idx, 1)[0];
        writeAnimeList(entries);

        // Remove from image cache (optional)
        if (animeImagesCache[removed.title]) {
            delete animeImagesCache[removed.title];
            saveImageCache();
        }

        // If requested, also delete files/folder from downloads
        if (deleteFiles) {
            try {
                const titleToRemove = removed.title;
                const safeName = sanitize(titleToRemove);
                const candidates = [safeName, titleToRemove, titleToRemove.replace(/-/g, ' ').trim(), sanitize(titleToRemove.replace(/-/g, ' ').trim())].filter(Boolean);
                for (const cand of candidates) {
                    const p = path.join(DOWNLOAD_FOLDER, cand);
                    if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
                        fs.rmSync(p, { recursive: true, force: true });
                        break;
                    }
                }
            } catch (err) {
                console.error('Error deleting files for anime:', err);
            }
        }
        
        res.json({ success: true });
    } catch (error) {
        console.error('Error deleting anime:', error);
        res.status(500).json({ error: error.message });
    }
});

// Archive one or more animes
app.post('/api/animes/archive', (req, res) => {
    try {
        // Accept either titles (backwards compatibility) or ids (preferred)
        let titles = [];
        if (Array.isArray(req.body.ids) && req.body.ids.length > 0) {
            // Map ids (anime-<index>) to titles by reading ANIME_LIST_FILE
            const ids = req.body.ids;
            console.log(`[ARCHIVE] Received IDs to archive:`, ids);
            
            // Read and parse anime list using the same helper function
            const entries = readAnimeList();
            console.log(`[ARCHIVE] Total entries in anime-list.txt: ${entries.length}`);
            
            for (const id of ids) {
                if (typeof id === 'string' && id.startsWith('anime-')) {
                    const numericId = parseInt(id.replace('anime-', ''), 10);
                    console.log(`[ARCHIVE] Looking for numeric ID: ${numericId} from "${id}"`);
                    
                    // Find entry by numeric id
                    const entry = entries.find(e => e.id === numericId);
                    if (entry) {
                        titles.push(entry.title);
                        console.log(`[ARCHIVE] ✓ Mapped ID "${id}" (numericId ${numericId}) → title "${entry.title}"`);
                    } else {
                        console.warn(`[ARCHIVE] ✗ No entry found for ID "${id}" (numericId ${numericId})`);
                    }
                } else if (typeof id === 'string') {
                    // if it's not anime- format, treat as title
                    titles.push(id);
                    console.log(`[ARCHIVE] Using raw string as title: "${id}"`);
                }
            }
        } else if (Array.isArray(req.body.titles)) {
            titles = req.body.titles;
            console.log(`[ARCHIVE] Received titles directly:`, titles);
        } else if (req.body.title) {
            titles = [req.body.title];
            console.log(`[ARCHIVE] Received single title: "${req.body.title}"`);
        } else {
            return res.status(400).json({ error: 'title(s) or id(s) is required' });
        }
        
        console.log(`[ARCHIVE] Final titles to archive:`, titles);

        // Read current list and preserve image URLs for archived animes
        // NOTE: When archiving, we DON'T remove from anime-list.txt
        // Only when permanently deleting we remove from the list
        const content = fs.existsSync(ANIME_LIST_FILE) ? fs.readFileSync(ANIME_LIST_FILE, 'utf8') : '';
        const lines = content.split('\n');
        const imagesToPreserve = {}; // Store image URLs for archived animes

        // Preserve image URLs without removing from list
        for (const line of lines) {
            if (line.trim() && !line.startsWith('#')) {
                const parts = line.split('|').map(p => p.trim());
                // parts[0] is numeric ID, parts[1] is title
                const title = parts.length > 1 ? parts[1] : parts[0];
                if (titles.includes(title)) {
                    // Preserve the image URL (parts[5] in format: id | title | quality | ep | url | imageUrl)
                    const imageUrl = parts.length > 5 ? parts[5].replace(/^"|"$/g, '') : '';
                    if (imageUrl) {
                        imagesToPreserve[title] = imageUrl;
                        console.log(`Preserving image for "${title}": ${imageUrl}`);
                    }
                }
            }
        }

        // Don't modify anime-list.txt when archiving
        // The list stays intact so downloads can continue working
        
        console.log(`[ARCHIVE] DOWNLOAD_FOLDER: ${DOWNLOAD_FOLDER}`);
        console.log(`[ARCHIVE] ARCHIVE_FOLDER: ${ARCHIVE_FOLDER}`);

        const results = [];

        for (const title of titles) {
            console.log(`\n[ARCHIVE] Processing: "${title}"`);
            const safeName = sanitize(title);
            console.log(`[ARCHIVE] Sanitized name: "${safeName}"`);
            
            // Build candidate folder names to try to find the real folder on disk
            const candidates = [];
            try {
                candidates.push(safeName);
                const withSpaces = title.replace(/-/g, ' ').trim();
                if (withSpaces && !candidates.includes(withSpaces)) candidates.push(withSpaces);
                const sanitizedSpaces = sanitize(withSpaces);
                if (sanitizedSpaces && !candidates.includes(sanitizedSpaces)) candidates.push(sanitizedSpaces);
                const raw = title;
                if (raw && !candidates.includes(raw)) candidates.push(raw);
            } catch (err) {
                candidates.push(safeName);
            }
            
            console.log(`[ARCHIVE] Candidate folder names:`, candidates);

            // Determine source folder by checking candidates
            let srcFolder = null;
            let chosenName = null;
            for (const c of candidates) {
                const p = path.join(DOWNLOAD_FOLDER, c);
                console.log(`[ARCHIVE] Checking: ${p}`);
                if (fs.existsSync(p)) {
                    const stat = fs.lstatSync(p);
                    if (stat.isDirectory()) {
                        srcFolder = p;
                        chosenName = c;
                        console.log(`[ARCHIVE] ✓ Found folder for "${title}": ${p}`);
                        break;
                    } else {
                        console.log(`[ARCHIVE] Path exists but is not a directory: ${p}`);
                    }
                } else {
                    console.log(`[ARCHIVE] Path does not exist: ${p}`);
                }
            }

            // Destination folder name - preserve original folder name if found, otherwise use sanitized
            const destFolderName = chosenName || safeName;
            const destFolder = path.join(ARCHIVE_FOLDER, destFolderName);
            console.log(`[ARCHIVE] Destination folder will be: ${destFolder}`);

            try {
                // If user requested deletion of files during archive, delete instead of moving
                if (req.body.deleteFiles) {
                    if (srcFolder && fs.existsSync(srcFolder)) {
                        fs.rmSync(srcFolder, { recursive: true, force: true });
                        results.push({ title, archived: true, deletedFiles: true, removedFrom: chosenName });
                    } else {
                        console.warn(`⚠ Folder not found for deletion: "${title}" - tried:`, candidates);
                        results.push({ title, archived: false, error: 'Pasta não encontrada', candidates });
                    }
                    continue;
                }

                // Ensure archive parent folder exists
                if (!fs.existsSync(ARCHIVE_FOLDER)) {
                    console.log(`[ARCHIVE] Creating archive folder: ${ARCHIVE_FOLDER}`);
                    try {
                        fs.mkdirSync(ARCHIVE_FOLDER, { recursive: true });
                        console.log(`[ARCHIVE] ✓ Archive folder created successfully`);
                    } catch (mkdirErr) {
                        console.error(`[ARCHIVE] ✗ Failed to create archive folder:`, mkdirErr.message);
                        results.push({ title, archived: false, error: `Failed to create archive folder: ${mkdirErr.message}` });
                        continue;
                    }
                } else {
                    console.log(`[ARCHIVE] Archive folder already exists: ${ARCHIVE_FOLDER}`);
                }

                // If destination exists, try to create a unique name
                let finalDest = destFolder;
                let counter = 1;
                while (fs.existsSync(finalDest)) {
                    finalDest = path.join(ARCHIVE_FOLDER, `${destFolderName}-${counter}`);
                    counter++;
                }

                if (srcFolder && fs.existsSync(srcFolder)) {
                    // Case 1: Folder exists - move it to archive
                    console.log(`[ARCHIVE] Moving: ${srcFolder} → ${finalDest}`);
                    try {
                        fs.renameSync(srcFolder, finalDest);
                        console.log(`[ARCHIVE] ✓ Moved successfully via fs.renameSync`);
                    } catch (renameErr) {
                        console.warn(`[ARCHIVE] fs.renameSync failed (${renameErr.message}), trying copy+delete...`);
                        try {
                            // Fallback: copy recursively then delete original
                            fs.cpSync(srcFolder, finalDest, { recursive: true });
                            fs.rmSync(srcFolder, { recursive: true, force: true });
                            console.log(`[ARCHIVE] ✓ Moved successfully via copy+delete`);
                        } catch (copyErr) {
                            console.error(`[ARCHIVE] ✗ Copy+delete also failed:`, copyErr.message);
                            results.push({ title, archived: false, error: `Failed to move folder: ${copyErr.message}` });
                            continue;
                        }
                    }
                    
                    // Preserve image URL in cache with multiple key variations
                    const imageUrl = imagesToPreserve[title] || animeImagesCache[title];
                    if (imageUrl) {
                        // Save with multiple possible folder name variations
                        const finalFolderName = path.basename(finalDest);
                        animeImagesCache[finalFolderName] = imageUrl;
                        animeImagesCache[safeName] = imageUrl;
                        animeImagesCache[title] = imageUrl;
                        // Save the cache to disk
                        fs.writeFileSync(IMAGES_CACHE_FILE, JSON.stringify(animeImagesCache, null, 2));
                        console.log(`✓ Saved image URL for archived anime: ${title}`);
                    }
                    
                    results.push({ title, archived: true, path: finalDest, movedFrom: chosenName });
                } else {
                    // Case 2: No folder exists (anime never downloaded) - create empty archive folder
                    console.warn(`[ARCHIVE] ⚠ Folder not found, creating empty archive folder for: "${title}"`);
                    
                    try {
                        // Create empty folder in archive
                        fs.mkdirSync(finalDest, { recursive: true });
                        console.log(`[ARCHIVE] ✓ Created empty archive folder: ${finalDest}`);
                        
                        // Preserve image URL in cache
                        const imageUrl = imagesToPreserve[title] || animeImagesCache[title];
                        if (imageUrl) {
                            const finalFolderName = path.basename(finalDest);
                            animeImagesCache[finalFolderName] = imageUrl;
                            animeImagesCache[safeName] = imageUrl;
                            animeImagesCache[title] = imageUrl;
                            fs.writeFileSync(IMAGES_CACHE_FILE, JSON.stringify(animeImagesCache, null, 2));
                            console.log(`✓ Saved image URL for archived anime (no downloads): ${title}`);
                        }
                        
                        results.push({ title, archived: true, path: finalDest, noDownloads: true });
                    } catch (createErr) {
                        console.error(`[ARCHIVE] ✗ Failed to create archive folder:`, createErr.message);
                        results.push({ 
                            title, 
                            archived: false, 
                            error: `Failed to create archive folder: ${createErr.message}`
                        });
                    }
                }
            } catch (err) {
                console.error(`[ARCHIVE] Error archiving ${title}:`, err);
                results.push({ title, archived: false, error: err.message, stack: err.stack });
            }
        }

        console.log(`[ARCHIVE] Archive operation completed. Results:`, results);
        res.json({ success: true, results });
    } catch (error) {
        console.error('[ARCHIVE] Error archiving animes:', error);
        res.status(500).json({ error: error.message, stack: error.stack });
    }
});

// Get archived animes by scanning the archive folder
app.get('/api/animes/archived', (req, res) => {
    try {
        if (!fs.existsSync(ARCHIVE_FOLDER)) return res.json([]);

        const entries = fs.readdirSync(ARCHIVE_FOLDER, { withFileTypes: true });
        const archived = [];

        let index = 0;
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const folderName = entry.name;
                const animeFolder = path.join(ARCHIVE_FOLDER, folderName);
                const files = fs.readdirSync(animeFolder);

                const episodeFiles = files.filter(file => file.endsWith('.mp4') || (file.endsWith('.url') && file.includes('Episódio')));

                const episodes = episodeFiles.map(file => {
                    const match = file.match(/Episódio\s*(\d+)/i);
                    const number = match && match[1] ? parseInt(match[1], 10) : null;
                    return {
                        file,
                        number,
                        isUrl: file.endsWith('.url')
                    };
                });

                // Try to find cached image for this archived folder
                let imageUrl = '';
                try {
                    // Direct key
                    if (animeImagesCache[folderName]) imageUrl = animeImagesCache[folderName];
                    // sanitized key
                    const sanitized = sanitize(folderName);
                    if (!imageUrl && animeImagesCache[sanitized]) imageUrl = animeImagesCache[sanitized];
                    // with spaces
                    const withSpaces = folderName.replace(/-/g, ' ').trim();
                    if (!imageUrl && animeImagesCache[withSpaces]) imageUrl = animeImagesCache[withSpaces];
                    const sanitizedSpaces = sanitize(withSpaces);
                    if (!imageUrl && animeImagesCache[sanitizedSpaces]) imageUrl = animeImagesCache[sanitizedSpaces];
                } catch (err) {
                    // ignore
                }

                // Try to get a better display name by checking variations
                let displayTitle = folderName;
                
                // If folder name doesn't look like a proper title (too short, just numbers, etc.)
                // try to find it in the image cache keys which might have the original title
                if (folderName.length < 3 || /^\d+$/.test(folderName)) {
                    // Search through image cache to find a matching key
                    for (const key in animeImagesCache) {
                        if (animeImagesCache[key] === imageUrl && imageUrl) {
                            // Found a key with the same image URL, likely the original title
                            displayTitle = key;
                            break;
                        }
                    }
                }
                
                archived.push({
                    id: `arch-${index}`,
                    title: folderName,
                    displayTitle: displayTitle.replace(/-/g, ' '),
                    imageUrl: imageUrl || '',
                    episodes: episodes
                });
                
                index++;
            }
        }

        res.json(archived);
    } catch (error) {
        console.error('Error listing archived animes:', error);
        res.status(500).json({ error: error.message });
    }
});

// Permanently delete archived folders (remove from archive)
app.post('/api/animes/archive-delete', (req, res) => {
    try {
        // Accept ids (arch-<index>) or titles for backwards compatibility
        let folderNames = [];
        
        if (Array.isArray(req.body.ids) && req.body.ids.length > 0) {
            // Get list of archived folders to map IDs
            const archivedFolders = [];
            if (fs.existsSync(ARCHIVE_FOLDER)) {
                const entries = fs.readdirSync(ARCHIVE_FOLDER, { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.isDirectory()) {
                        archivedFolders.push(entry.name);
                    }
                }
            }
            
            for (const id of req.body.ids) {
                if (typeof id === 'string' && id.startsWith('arch-')) {
                    // Extract index from arch-<index>
                    const idx = parseInt(id.replace('arch-', ''), 10);
                    if (!isNaN(idx) && idx >= 0 && idx < archivedFolders.length) {
                        folderNames.push(archivedFolders[idx]);
                    }
                } else if (typeof id === 'string') {
                    folderNames.push(id);
                }
            }
        } else if (Array.isArray(req.body.titles)) {
            folderNames = req.body.titles;
        } else if (req.body.title) {
            folderNames = [req.body.title];
        } else {
            return res.status(400).json({ error: 'title(s) or id(s) is required' });
        }

        const results = [];

        for (const folderName of folderNames) {
            const folderPath = path.join(ARCHIVE_FOLDER, folderName);
            try {
                if (fs.existsSync(folderPath) && fs.lstatSync(folderPath).isDirectory()) {
                    fs.rmSync(folderPath, { recursive: true, force: true });
                    
                    // Remove from anime-list.txt when permanently deleting
                    removeFromAnimeList(folderName);
                    
                    results.push({ title: folderName, deleted: true, path: folderPath });
                } else {
                    // Try sanitized version
                    const safeName = sanitize(folderName);
                    const altPath = path.join(ARCHIVE_FOLDER, safeName);
                    if (fs.existsSync(altPath) && fs.lstatSync(altPath).isDirectory()) {
                        fs.rmSync(altPath, { recursive: true, force: true });
                        
                        // Remove from anime-list.txt when permanently deleting
                        removeFromAnimeList(safeName);
                        
                        results.push({ title: folderName, deleted: true, path: altPath });
                    } else {
                        results.push({ title: folderName, deleted: false, error: 'folder not found' });
                    }
                }
            } catch (err) {
                console.error(`Error deleting archived ${folderName}:`, err);
                results.push({ title: folderName, deleted: false, error: err.message });
            }
        }

        res.json({ success: true, results });
    } catch (error) {
        console.error('Error deleting archived folders:', error);
        res.status(500).json({ error: error.message });
    }
});

// Unarchive one or more animes: move folder back to downloads and re-add to anime list
app.post('/api/animes/unarchive', (req, res) => {
    try {
        // Accept archived ids (ids) or titles for backwards compatibility
        let folderNames = [];
        
        if (Array.isArray(req.body.ids) && req.body.ids.length > 0) {
            // Get list of archived folders to map IDs
            const archivedFolders = [];
            if (fs.existsSync(ARCHIVE_FOLDER)) {
                const entries = fs.readdirSync(ARCHIVE_FOLDER, { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.isDirectory()) {
                        archivedFolders.push(entry.name);
                    }
                }
            }
            
            for (const id of req.body.ids) {
                if (typeof id === 'string' && id.startsWith('arch-')) {
                    // Extract index from arch-<index>
                    const idx = parseInt(id.replace('arch-', ''), 10);
                    if (!isNaN(idx) && idx >= 0 && idx < archivedFolders.length) {
                        folderNames.push(archivedFolders[idx]);
                    }
                } else if (typeof id === 'string') {
                    // If provided a raw folder name or title
                    folderNames.push(id);
                }
            }
        } else if (Array.isArray(req.body.titles)) {
            folderNames = req.body.titles;
        } else if (req.body.title) {
            folderNames = [req.body.title];
        } else {
            return res.status(400).json({ error: 'title(s) or id(s) is required' });
        }

        const results = [];

        for (const folderName of folderNames) {
            const safeName = sanitize(folderName);
            const src = path.join(ARCHIVE_FOLDER, folderName);
            
            // Verificar se a pasta existe
            let srcFolder = null;
            let realFolderName = folderName; // Nome real da pasta encontrada
            if (fs.existsSync(src) && fs.lstatSync(src).isDirectory()) {
                srcFolder = src;
                realFolderName = folderName;
            } else {
                // Try sanitized version
                const altSrc = path.join(ARCHIVE_FOLDER, safeName);
                if (fs.existsSync(altSrc) && fs.lstatSync(altSrc).isDirectory()) {
                    srcFolder = altSrc;
                    realFolderName = safeName;
                }
            }

            if (!srcFolder) {
                results.push({ title: folderName, unarchived: false, error: 'source folder not found' });
                continue;
            }

            // Target destination - usar o nome real da pasta encontrada no arquivo
            const destBase = path.join(DOWNLOAD_FOLDER, realFolderName);
            let finalDest = destBase;
            let counter = 1;
            while (fs.existsSync(finalDest)) {
                finalDest = path.join(DOWNLOAD_FOLDER, `${realFolderName}-${counter}`);
                counter++;
            }

            try {
                fs.renameSync(srcFolder, finalDest);

                // Re-add to anime-list if not present
                const existingEntries = readAnimeList();
                
                // Usar o nome real da pasta para criar o título na lista
                const titleForList = realFolderName.replace(/\s+/g, '-');
                
                // Verificar se já existe
                const exists = existingEntries.some(e => e.title === titleForList);
                
                if (!exists) {
                    // Try to retrieve imageUrl from cache with multiple key variations
                    let imageUrl = animeImagesCache[realFolderName] || 
                                   animeImagesCache[folderName] || 
                                   animeImagesCache[titleForList] || '';
                    
                    // Gerar novo ID
                    const usedIds = new Set(existingEntries.map(e => e.id).filter(id => id !== null));
                    let newId = 0;
                    while (usedIds.has(newId)) newId++;
                    
                    // Adicionar nova entrada
                    existingEntries.push({
                        id: newId,
                        title: titleForList,
                        quality: 'HD',
                        startEpisode: 1,
                        animeUrl: '',
                        imageUrl: imageUrl
                    });
                    
                    writeAnimeList(existingEntries);
                    console.log(`[UNARCHIVE] Re-adicionado à lista: ${titleForList} (ID: ${newId})`);
                }

                results.push({ title: folderName, unarchived: true, path: finalDest });
            } catch (err) {
                console.error(`Error unarchiving ${folderName}:`, err);
                results.push({ title: folderName, unarchived: false, error: err.message });
            }
        }

        res.json({ success: true, results });
    } catch (error) {
        console.error('Error unarchiving animes:', error);
        res.status(500).json({ error: error.message });
    }
});

// Helper function to check if an anime is legendado (subtitled)
async function checkAnimeIsLegendado(animeTitle) {
    try {
        const best = (await searchAnimes(animeTitle))[0];
        if (!best) return true; // não encontrado: deixar o downloader decidir
        const isLegendado = /legendado/i.test(best.audio || '');
        console.log(`Anime "${animeTitle}" is ${isLegendado ? 'Legendado' : 'NOT Legendado'}`);
        return isLegendado;
    } catch (error) {
        console.error(`Error checking if anime is legendado: ${error.message}`);
        // Default to true in case of error to not block downloads
        return true;
    }
}

// Último episódio existente de um anime (para limitar o "Episódio Inicial" na interface)
app.get('/api/anime-info', async (req, res) => {
    try {
        const info = await lookupAnime(String(req.query.title || '').trim(), String(req.query.url || '').trim());
        res.json(info || {});
    } catch (error) {
        res.status(502).json({ error: error.message });
    }
});

// Rejeita um episódio inicial acima do último existente (se o site não responder, não bloqueia)
async function startEpisodeTooHigh(title, url, startEpisode) {
    try {
        const info = await lookupAnime(String(title || '').replace(/-/g, ' '), url);
        return info && startEpisode > info.lastEpisode ? info.lastEpisode : 0;
    } catch (e) {
        return 0;
    }
}

// ===== Gestor da fila de downloads =====
// O downloader grava o estado em ficheiros partilhados, por isso corre UM anime de cada vez; os pedidos
// seguintes esperam aqui, por ordem. A fila e o download em curso ficam em disco (server-queue.json):
// se o servidor reiniciar ou o downloader falhar, o anime é retomado — os episódios já descarregados são
// saltados e o episódio interrompido continua dos segmentos que já tinha.
const QUEUE_STATE_FILE = path.join(DATA_DIR, 'server-queue.json');
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 30000;
const downloadQueue = [];            // [{ title, quality, startEpisode, attempts }]
const retryTimers = new Map();       // title -> timeout (à espera para tentar de novo)
const cancelledTitles = new Set();   // cancelados pelo utilizador: não repetir
let activeJob = null;                // item a descarregar agora

function saveQueueState() {
    try {
        fs.writeFileSync(QUEUE_STATE_FILE, JSON.stringify({ queue: downloadQueue, active: activeJob }, null, 2));
    } catch (err) {
        console.error('[QUEUE] Erro ao guardar a fila:', err.message);
    }
}

const isQueuedOrRunning = (title) =>
    activeDownloadProcesses.has(title) || retryTimers.has(title) || downloadQueue.some(q => q.title === title);

function enqueueDownload(job, { front = false } = {}) {
    if (front) downloadQueue.unshift({ attempts: 0, ...job }); else downloadQueue.push({ attempts: 0, ...job });
    saveQueueState();
    pumpDownloadQueue();
}

function startSingleDownload(job) {
    const { title } = job;
    activeJob = job;
    saveQueueState();
    const animeProcess = spawn(process.execPath || 'node', [path.join(__dirname, 'anime-downloader.js')], {
        // PARENT_PID: o downloader termina sozinho se o servidor morrer (evita processos órfãos a pisar o retomar)
        env: { ...process.env, DOWNLOAD_SINGLE_ANIME: title, PARENT_PID: String(process.pid) },
        detached: true
    });
    activeDownloadProcesses.set(title, animeProcess);
    console.log(`[DOWNLOAD] Processo iniciado para "${title}" (PID: ${animeProcess.pid}, tentativa ${job.attempts + 1})`);
    animeProcess.stdout.on('data', (data) => console.log(`[${title}]: ${data}`));
    animeProcess.stderr.on('data', (data) => console.error(`[${title}] Error: ${data}`));
    animeProcess.on('close', (code) => {
        console.log(`Download process for ${title} exited with code ${code}`);
        activeDownloadProcesses.delete(title);
        activeJob = null;
        if (cancelledTitles.delete(title)) {
            // cancelado pelo utilizador: não repetir
        } else if (code !== 0 && job.attempts + 1 < MAX_ATTEMPTS) {
            // falha (rede, episódio em falta...): tentar de novo mais tarde, a retomar o que ficou a meio
            const delay = RETRY_DELAY_MS * (job.attempts + 1);
            console.log(`[QUEUE] "${title}" falhou (código ${code}); nova tentativa em ${delay / 1000}s`);
            retryTimers.set(title, setTimeout(() => {
                retryTimers.delete(title);
                enqueueDownload({ ...job, attempts: job.attempts + 1 }, { front: true });
            }, delay));
        }
        saveQueueState();
        pumpDownloadQueue();
    });
    animeProcess.unref();
}

function pumpDownloadQueue() {
    if (activeDownloadProcesses.size === 0 && downloadQueue.length > 0) {
        startSingleDownload(downloadQueue.shift());
    }
}

// No arranque: retomar o que ficou a meio (download em curso + fila). Espera um pouco para o
// downloader antigo, se ainda estiver vivo, detetar que o servidor morreu e sair.
try {
    if (fs.existsSync(QUEUE_STATE_FILE)) {
        const saved = JSON.parse(fs.readFileSync(QUEUE_STATE_FILE, 'utf8'));
        const jobs = [...(saved.active ? [saved.active] : []), ...(saved.queue || [])];
        if (jobs.length > 0) {
            console.log(`[QUEUE] A retomar ${jobs.length} download(s) guardado(s): ${jobs.map(j => j.title).join(', ')}`);
            downloadQueue.push(...jobs);
            setTimeout(pumpDownloadQueue, 8000);
        }
    }
} catch (err) {
    console.error('[QUEUE] Erro ao ler a fila guardada:', err.message);
}

// Download a single anime
app.post('/api/animes/:id/download', async (req, res) => {
    try {
        const animeIdParam = req.params.id; // expected form: anime-<num>
        const idNum = typeof animeIdParam === 'string' && animeIdParam.startsWith('anime-') 
            ? parseInt(animeIdParam.replace('anime-', ''), 10) 
            : parseInt(animeIdParam, 10);
        
        // Read anime list by ID
        const entries = readAnimeList();
        const entry = entries.find(e => e.id === idNum);
        
        if (!entry) {
            return res.status(404).json({ error: 'Anime not found' });
        }
        
        const title = entry.title;
        
        // Check if anime is legendado before downloading
        const isLegendado = await checkAnimeIsLegendado(title);
        if (!isLegendado) {
            return res.status(400).json({ 
                error: 'Este anime não está disponível legendado (apenas dublado)',
                isLegendado: false 
            });
        }
        
        // Atualizar o anime no anime-list.txt com configurações do request (se fornecidas)
        const finalQuality = req.body.quality || entry.quality || 'HD';
        const finalStart = req.body.startEpisode || entry.startEpisode || 1;
        
        // Se houve mudanças, atualizar no arquivo
        if (finalQuality !== entry.quality || finalStart !== entry.startEpisode) {
            entry.quality = finalQuality;
            entry.startEpisode = finalStart;
            
            const entries = readAnimeList();
            const index = entries.findIndex(e => e.id === idNum);
            if (index !== -1) {
                entries[index] = entry;
                writeAnimeList(entries);
            }
        }
        
        // Já a descarregar ou já na fila: não duplicar
        if (isQueuedOrRunning(title)) {
            return res.status(409).json({ message: 'Este anime já está a descarregar ou na fila' });
        }
        const busy = activeDownloadProcesses.size > 0;
        enqueueDownload({ title, quality: finalQuality, startEpisode: finalStart });
        
        res.json({ success: true, message: busy ? 'Download adicionado à fila' : 'Download started', queued: busy, animeId: `anime-${idNum}`, title });
    } catch (error) {
        console.error('Error starting download:', error);
        res.status(500).json({ error: error.message });
    }
});

// Um trabalho por anime na fila do servidor: dá para cancelar um a um e retoma após reiniciar.
// Os arquivados ficam de fora.
async function enqueueAll(entries) {
    const animeList = [];
    const skippedAnimes = [];
    for (const entry of entries.filter(e => !isArchivedTitle(e.title))) {
        if (await checkAnimeIsLegendado(entry.title)) {
            animeList.push(entry);
        } else {
            skippedAnimes.push(entry.displayTitle || entry.title);
            console.log(`Skipping "${entry.displayTitle || entry.title}" - not available with subtitles`);
        }
    }
    const pending = animeList.filter(e => !isQueuedOrRunning(e.title));
    pending.forEach(e => enqueueDownload({ title: e.title, quality: e.quality, startEpisode: e.startEpisode }));
    return { animeList, skippedAnimes, pending };
}

function isArchivedTitle(title) {
    return [title, title.replace(/-/g, ' '), ANIME_ALIASES[title]]
        .filter(Boolean).map(n => sanitize(n)).filter(Boolean)
        .some(n => fs.existsSync(path.join(ARCHIVE_FOLDER, n)));
}

// Download automático (configurado nas Configurações)
const SCHEDULE_FILE = path.join(DATA_DIR, 'schedule.json');
const SCHEDULE_DEFAULT = { period: 'off', times: 1, hour: 3, lastSlot: null };
function loadSchedule() {
    try {
        return { ...SCHEDULE_DEFAULT, ...JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8')) };
    } catch (e) {
        if (e.code !== 'ENOENT') console.error('[SCHEDULE] schedule.json ilegível:', e.message);
        return { ...SCHEDULE_DEFAULT };
    }
}
const saveSchedule = (schedule) => fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(schedule, null, 2));

function scheduleInfo(schedule) {
    const total = readAnimeList().filter(e => !isArchivedTitle(e.title)).length;
    const next = schedule.period === 'off' ? null : currentSlot(schedule).next;
    return { period: schedule.period, times: schedule.times, hour: schedule.hour, total, next };
}

app.get('/api/schedule', (req, res) => res.json(scheduleInfo(loadSchedule())));
app.put('/api/schedule', (req, res) => {
    const { period, times, hour } = req.body || {};
    if (!['off', 'day', 'week'].includes(period) || !Number.isInteger(times) || times < 1 || times > 14 ||
        !Number.isInteger(hour) || hour < 0 || hour > 23) {
        return res.status(400).json({ error: 'Agendamento inválido' });
    }
    const schedule = { period, times, hour };
    // A primeira execução é no próximo horário, não no momento em que se guarda
    schedule.lastSlot = period === 'off' ? null : currentSlot(schedule).id;
    saveSchedule(schedule);
    res.json(scheduleInfo(schedule));
});

async function runSchedule() {
    const schedule = loadSchedule();
    if (schedule.period === 'off') return;
    const slot = currentSlot(schedule);
    if (slot.id === schedule.lastSlot) return;
    saveSchedule({ ...schedule, lastSlot: slot.id });
    const { pending } = await enqueueAll(share(readAnimeList(), schedule.times, slot.index));
    console.log(`[SCHEDULE] Parte ${slot.index + 1}/${schedule.times}: ${pending.length} anime(s) na fila`);
}
setInterval(() => runSchedule().catch(e => console.error('[SCHEDULE]', e.message)), 60000);

// Start downloading all animes
app.post('/api/download-all', async (req, res) => {
    try {
        // Read anime list from database
        const entries = readAnimeList();
        
        if (entries.length === 0) {
            return res.status(404).json({ 
                error: 'Nenhum anime encontrado na lista'
            });
        }
        
        const { animeList, skippedAnimes, pending } = await enqueueAll(entries);
        if (animeList.length === 0) {
            return res.status(404).json({ 
                error: 'Nenhum anime legendado encontrado para download',
                skippedAnimes
            });
        }
        if (pending.length === 0) {
            return res.status(409).json({ message: 'Todos os animes já estão a descarregar ou na fila' });
        }
        res.json({ success: true, message: 'Download of subtitled animes started', count: pending.length });
    } catch (error) {
        console.error('Error starting download of all animes:', error);
        res.status(500).json({ error: error.message });
    }
});

// Cancel download endpoint
app.post('/api/cancel-download', (req, res) => {
    try {
        const { animeTitle } = req.body;
        
        // Log para debug
        console.log(`[CANCEL] Tentando cancelar: "${animeTitle}"`);
        console.log(`[CANCEL] Downloads ativos:`, Array.from(activeDownloadProcesses.keys()));
        
        // Se não especificar título, cancela todos
        if (!animeTitle || animeTitle === 'all') {
            let canceledCount = downloadQueue.length + retryTimers.size;
            downloadQueue.length = 0;
            retryTimers.forEach(clearTimeout);
            retryTimers.clear();
            activeDownloadProcesses.forEach((_, t) => cancelledTitles.add(t));
            saveQueueState();
            for (const [title, childProcess] of activeDownloadProcesses.entries()) {
                try {
                    // No Windows, usar taskkill para matar o processo e seus filhos
                    if (childProcess.pid) {
                        if (process.platform === 'win32') {
                            spawn('taskkill', ['/pid', childProcess.pid, '/f', '/t']);
                        } else {
                            childProcess.kill('SIGTERM');
                        }
                        canceledCount++;
                    }
                } catch (err) {
                    console.error(`Erro ao cancelar processo ${title}:`, err);
                }
            }
            // (o 'close' de cada processo tira-o de activeDownloadProcesses)
            
            // Limpar a fila de downloads do status
            try {
                const statusPath = path.join(DATA_DIR, 'download-status.json');
                if (fs.existsSync(statusPath)) {
                    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
                    status.current = null;
                    status.queue = [];
                    status.episodeQueue = { episodes: [], currentAnime: null };
                    fs.writeFileSync(statusPath, JSON.stringify(status, null, 2));
                    console.log(`[CANCEL ALL] Fila de downloads limpa`);
                }
                
                // Limpar também o arquivo download-queue.json
                const queuePath = path.join(DATA_DIR, 'download-queue.json');
                if (fs.existsSync(queuePath)) {
                    fs.writeFileSync(queuePath, JSON.stringify({ episodes: [], currentAnime: null, lastUpdate: new Date().toISOString() }, null, 2));
                    console.log(`[CANCEL ALL] Arquivo download-queue.json limpo`);
                }
            } catch (statusErr) {
                console.error('[CANCEL ALL] Erro ao limpar fila:', statusErr);
            }
            
            return res.json({ 
                success: true, 
                message: `${canceledCount} download(s) cancelado(s)`,
                count: canceledCount
            });
        }
        
        // Se ainda está só na fila, basta tirá-lo de lá
        const wanted = String(animeTitle).toLowerCase();
        const queuedIdx = downloadQueue.findIndex(q => q.title.toLowerCase() === wanted);
        const timerKey = [...retryTimers.keys()].find(k => k.toLowerCase() === wanted);
        if (queuedIdx !== -1 || timerKey) {
            if (queuedIdx !== -1) downloadQueue.splice(queuedIdx, 1);
            if (timerKey) { clearTimeout(retryTimers.get(timerKey)); retryTimers.delete(timerKey); }
            saveQueueState();
            return res.json({ success: true, message: 'Removido da fila' });
        }
        
        // Cancelar download específico - buscar por correspondência exata primeiro
        let childProcess = activeDownloadProcesses.get(animeTitle);
        let foundKey = animeTitle;
        
        // Se não encontrar, tentar buscar case-insensitive
        if (!childProcess) {
            const keys = Array.from(activeDownloadProcesses.keys());
            foundKey = keys.find(key => key.toLowerCase() === animeTitle.toLowerCase());
            if (foundKey) {
                childProcess = activeDownloadProcesses.get(foundKey);
            }
        }
        
        if (!childProcess) {
            console.log(`[CANCEL] Download não encontrado para "${animeTitle}"`);
            return res.status(404).json({ 
                success: false, 
                message: 'Nenhum download ativo encontrado para este anime' 
            });
        }
        
        try {
            if (childProcess.pid) {
                console.log(`[CANCEL] Cancelando processo PID ${childProcess.pid} para "${foundKey}"`);
                if (process.platform === 'win32') {
                    spawn('taskkill', ['/pid', childProcess.pid, '/f', '/t']);
                } else {
                    childProcess.kill('SIGTERM');
                }
            }
            cancelledTitles.add(foundKey);
            
            // Limpar a fila de downloads do status
            try {
                const statusPath = path.join(DATA_DIR, 'download-status.json');
                if (fs.existsSync(statusPath)) {
                    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
                    
                    // Limpar current, queue e episodeQueue
                    status.current = null;
                    status.queue = [];
                    status.episodeQueue = { episodes: [], currentAnime: null };
                    
                    fs.writeFileSync(statusPath, JSON.stringify(status, null, 2));
                    console.log(`[CANCEL] Fila de downloads limpa`);
                }
                
                // Limpar também o arquivo download-queue.json
                const queuePath = path.join(DATA_DIR, 'download-queue.json');
                if (fs.existsSync(queuePath)) {
                    fs.writeFileSync(queuePath, JSON.stringify({ episodes: [], currentAnime: null, lastUpdate: new Date().toISOString() }, null, 2));
                    console.log(`[CANCEL] Arquivo download-queue.json limpo`);
                }
            } catch (statusErr) {
                console.error('[CANCEL] Erro ao limpar fila:', statusErr);
            }
            
            console.log(`[CANCEL] Download cancelado com sucesso: "${foundKey}"`);
            res.json({ 
                success: true, 
                message: `Download de "${foundKey}" cancelado com sucesso` 
            });
        } catch (err) {
            console.error('Erro ao cancelar download:', err);
            res.status(500).json({ 
                success: false, 
                message: `Erro ao cancelar download: ${err.message}` 
            });
        }
    } catch (error) {
        console.error('Error in cancel-download endpoint:', error);
        res.status(500).json({ error: error.message });
    }
});

// Search image API endpoint
app.get('/api/search-image', async (req, res) => {
    try {
        const { title } = req.query;
        
        if (!title) {
            return res.status(400).json({ error: 'Anime title is required' });
        }
        
        // Check cache first
        if (animeImagesCache[title]) {
            return res.json({ imageUrl: animeImagesCache[title] });
        }
        
        // Verificar se existe um alias para este anime
        if (ANIME_ALIASES[title]) {
            // Verificar no cache o alias
            if (animeImagesCache[ANIME_ALIASES[title]]) {
                animeImagesCache[title] = animeImagesCache[ANIME_ALIASES[title]];
                saveImageCache();
                return res.json({ imageUrl: animeImagesCache[title] });
            }
        }
        
        const imageUrl = await searchAnimeImage(title);
        
        // Add to cache if found
        if (imageUrl) {
            animeImagesCache[title] = imageUrl;
            saveImageCache();
        }
        
        res.json({ imageUrl: imageUrl || '' });
    } catch (error) {
        console.error('Error searching anime image:', error);
        res.status(500).json({ error: error.message });
    }
});

// Listas da página inicial (vêm de /home da API; cada uma é um carrossel)
async function homeItems(key, limit, extra = () => ({})) {
    const home = await apiGet('/home');
    const carousel = home.carousels.find(c => c.key === key);
    const seen = new Set();
    return (carousel ? carousel.items : [])
        .filter(a => !seen.has(a.id) && seen.add(a.id))
        .slice(0, limit)
        .map((a, i) => ({
            title: Object.values(a.titles)[0],
            imageUrl: a.poster_src,
            url: `${SITE_URL}/anime/${a.id}`,
            rating: a.audio || 'N/A',
            ...extra(a, i)
        }));
}

const homeRoute = (key, limit, extra) => async (req, res) => {
    try {
        res.json(await homeItems(key, limit, extra));
    } catch (error) {
        console.error(`Error fetching ${key}:`, error.message || error);
        res.status(500).json({ error: error.message });
    }
};

app.get('/api/top10', homeRoute('top-10', 10, (a, i) => ({ rank: i + 1 })));
// "Novos episódios": os itens da home trazem o id do EPISÓDIO, não o do anime; resolvemos o anime (guardado em cache)
const episodeAnimeCache = new Map(); // id do episódio -> id do anime
app.get('/api/latest', async (req, res) => {
    try {
        const home = await apiGet('/home');
        const seen = new Set();
        const eps = home.carousels.find(c => c.key === 'new-episodes').items
            .filter(e => !seen.has(e.titles.BR) && seen.add(e.titles.BR))
            .slice(0, 12);
        const items = await Promise.all(eps.map(async e => {
            if (!episodeAnimeCache.has(e.id)) episodeAnimeCache.set(e.id, (await apiGet(`/episode/${e.id}`)).anime.id);
            return {
                title: Object.values(e.titles)[0],
                imageUrl: e.poster_src,
                url: `${SITE_URL}/anime/${episodeAnimeCache.get(e.id)}`,
                rating: `${e.season > 1 ? `T${e.season} ` : ''}EP ${e.number}`
            };
        }));
        res.json(items);
    } catch (error) {
        console.error('Error fetching latest:', error.message || error);
        res.status(500).json({ error: error.message });
    }
});
app.get('/api/featured', homeRoute('top-airing', 12));

// Helper function to search for anime image (poster do melhor resultado da pesquisa)
async function searchAnimeImage(animeTitle) {
    try {
        if (animeImagesCache[animeTitle]) return animeImagesCache[animeTitle];
        const best = (await searchAnimes(animeTitle))[0];
        return (best && best.poster) || '';
    } catch (error) {
        console.error(`Error finding image for ${animeTitle}:`, error.message);
        return '';
    }
}

// Function to save image cache
function saveImageCache() {
    try {
        fs.writeFileSync(IMAGES_CACHE_FILE, JSON.stringify(animeImagesCache, null, 2));
    } catch (error) {
        console.error('Error saving image cache:', error);
    }
}

// Endpoint para obter status dos downloads
app.get('/api/download-status', (req, res) => {
    try {
        let status = {
            current: null,
            queue: [],
            completed: [],
            lastUpdate: new Date().toISOString()
        };
        
        // Ler status de downloads (animes na fila para processar)
        if (fs.existsSync(STATUS_FILE)) {
            const downloadStatus = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
            status.current = downloadStatus.current;
            status.queue = downloadStatus.queue || [];
            status.completed = downloadStatus.completed || [];
        }
        
        // Animes à espera na fila do servidor, por ordem de pedido (depois dos que o downloader já lista)
        const waiting = [...downloadQueue, ...[...retryTimers.keys()].map(t => ({ title: t }))];
        for (const q of waiting) {
            if (!status.queue.some(x => x.name === q.title)) {
                status.queue.push({ name: q.title, displayName: q.title.replace(/-/g, ' '), quality: q.quality, startEpisode: q.startEpisode, status: 'queued' });
            }
        }
        
        // Ler fila de episódios (episódios pendentes do anime atual)
        if (fs.existsSync(QUEUE_FILE)) {
            const episodeQueue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
            
            // Se há episódios na fila, adicionar informação da fila de episódios
            if (episodeQueue.episodes && episodeQueue.episodes.length > 0) {
                status.episodeQueue = {
                    currentAnime: episodeQueue.currentAnime,
                    episodes: episodeQueue.episodes,
                    totalEpisodes: episodeQueue.episodes.length
                };
            }
        }
        
        res.json(status);
    } catch (error) {
        console.error('Error reading download status:', error);
        res.status(500).json({ error: error.message });
    }
});

// Endpoint para obter a pasta de download
app.get('/api/download-folder', (req, res) => {
    try {
        res.json({ folder: DOWNLOAD_FOLDER });
    } catch (error) {
        console.error('Error getting download folder:', error);
        res.status(500).json({ error: error.message });
    }
});

// Endpoint para alterar a pasta de download
app.put('/api/download-folder', (req, res) => {
    try {
        const { folder } = req.body;
        
        if (!folder) {
            return res.status(400).json({ error: 'Folder path is required' });
        }
        
        // Verificar se a pasta existe, se não, tentar criar
        if (!fs.existsSync(folder)) {
            try {
                fs.mkdirSync(folder, { recursive: true });
                console.log(`[CONFIG] Created new download folder: ${folder}`);
            } catch (error) {
                return res.status(400).json({ error: `Could not create folder: ${error.message}` });
            }
        }
        
        // Atualizar configuração em memória
        config.downloadFolder = folder;
        
        // Salvar no arquivo config.json
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
        console.log(`[CONFIG] Saved downloadFolder to config.json: ${folder}`);
        
        // Atualizar variáveis runtime (DOWNLOAD_FOLDER e ARCHIVE_FOLDER)
        const oldDownloadFolder = DOWNLOAD_FOLDER;
        DOWNLOAD_FOLDER = folder;
        ensureDownloadFolder(DOWNLOAD_FOLDER);
        
        // Recompute archive folder based on new download folder
        ARCHIVE_FOLDER = path.join(DOWNLOAD_FOLDER, 'Arquivados');
        ensureArchiveFolder(ARCHIVE_FOLDER);
        
        console.log(`[CONFIG] Updated runtime folders:`);
        console.log(`[CONFIG]   DOWNLOAD_FOLDER: ${oldDownloadFolder} -> ${DOWNLOAD_FOLDER}`);
        console.log(`[CONFIG]   ARCHIVE_FOLDER: ${ARCHIVE_FOLDER}`);
        
        res.json({ folder, downloadFolder: DOWNLOAD_FOLDER, archiveFolder: ARCHIVE_FOLDER });
    } catch (error) {
        console.error('Error updating download folder:', error);
        res.status(500).json({ error: error.message });
    }
});

// Endpoint para listar diretórios disponíveis
app.get('/api/directories', (req, res) => {
    try {
        // Se o usuário fornecer um caminho base, usamos ele. Senão, listamos drives (Windows) ou diretórios raiz (Linux/Mac)
        const { basePath } = req.query;
        
        // Se estamos no Windows (process.platform === 'win32')
        if (!basePath && process.platform === 'win32') {
            // No Windows, vamos listar os drives disponíveis
            try {
                const { execSync } = require('child_process');
                const drivesOutput = execSync('wmic logicaldisk get caption', { encoding: 'utf8' });
                const drives = drivesOutput
                    .split('\n')
                    .map(line => line.trim())
                    .filter(line => /^[A-Z]:/.test(line))
                    .map(drive => ({ 
                        name: drive, 
                        path: drive + '\\',
                        isDirectory: true
                    }));
                    
                return res.json(drives);
            } catch (err) {
                console.error('[/api/directories] Error listing drives on Windows:', err.message);
                // Fallback to listing from C:\ if wmic fails
                return res.json([{ name: 'C:', path: 'C:\\', isDirectory: true }]);
            }
        } else if (!basePath && process.platform !== 'win32') {
            // No Linux/Mac, listar os principais diretórios de / e incluir symlinks
            const rootDirs = ['/home', '/media', '/mnt', '/opt', '/srv', '/tmp', '/usr', '/var'];
            const directories = [];
            
            for (const dir of rootDirs) {
                if (fs.existsSync(dir)) {
                    try {
                        const stats = fs.lstatSync(dir);
                        directories.push({
                            name: path.basename(dir),
                            path: dir,
                            isDirectory: true,
                            isSymlink: stats.isSymbolicLink()
                        });
                    } catch (err) {
                        console.log(`[/api/directories] Error checking ${dir}:`, err.message);
                    }
                }
            }
            
            // Also check for symlinks directly in root
            try {
                const rootEntries = fs.readdirSync('/', { withFileTypes: true });
                for (const entry of rootEntries) {
                    const fullPath = path.join('/', entry.name);
                    // Skip already added common directories
                    if (rootDirs.includes(fullPath)) continue;
                    
                    try {
                        const stats = fs.lstatSync(fullPath);
                        if (stats.isSymbolicLink()) {
                            // Check if symlink points to a directory
                            const realStats = fs.statSync(fullPath);
                            if (realStats.isDirectory()) {
                                directories.push({
                                    name: entry.name,
                                    path: fullPath,
                                    isDirectory: true,
                                    isSymlink: true
                                });
                            }
                        } else if (stats.isDirectory() && !entry.name.startsWith('.')) {
                            // Add other visible root directories
                            directories.push({
                                name: entry.name,
                                path: fullPath,
                                isDirectory: true,
                                isSymlink: false
                            });
                        }
                    } catch (err) {
                        // Skip entries we can't access
                    }
                }
            } catch (err) {
                console.log(`[/api/directories] Error reading root directory:`, err.message);
            }
            
            return res.json(directories);
        }
        
        // Para qualquer outro caso, listamos os diretórios do caminho fornecido
        // Caminho fornecido pelo user OU raiz
        let directoryPath = basePath || (process.platform === 'win32' ? 'C:\\' : '/');

        // Forçar caminhos absolutos no Linux/Mac
        if (process.platform !== 'win32' && directoryPath && !directoryPath.startsWith('/')) {
            directoryPath = '/' + directoryPath;
        }

        // Normalizar o caminho (remove // etc)
        directoryPath = path.normalize(directoryPath);
        
        // Ensure absolute path on Unix systems
        let absolutePath = directoryPath || '/';

        // Garantir slash inicial no Linux
        if (process.platform !== 'win32' && !absolutePath.startsWith('/')) {
            absolutePath = '/' + absolutePath;
        }
        
        const entries = fs.readdirSync(absolutePath, { withFileTypes: true });
        
        const directories = [];
        for (const entry of entries) {
            try {
                const fullPath = path.join(absolutePath, entry.name);
                const stats = fs.lstatSync(fullPath);
                
                // Include directories and symlinks that point to directories
                if (stats.isDirectory()) {
                    directories.push({
                        name: entry.name,
                        path: fullPath,
                        isDirectory: true,
                        isSymlink: false
                    });
                } else if (stats.isSymbolicLink()) {
                    // Check if symlink points to a directory
                    try {
                        const realStats = fs.statSync(fullPath);
                        if (realStats.isDirectory()) {
                            directories.push({
                                name: entry.name,
                                path: fullPath,
                                isDirectory: true,
                                isSymlink: true
                            });
                        }
                    } catch (symlinkErr) {
                        // Broken symlink or permission issue, skip it
                        console.log(`[/api/directories] Skipping broken symlink: ${fullPath}`);
                    }
                }
            } catch (err) {
                console.log(`[/api/directories] Error checking entry ${entry.name}:`, err.message);
            }
        }
            
        res.json(directories);
    } catch (error) {
        console.error('Error listing directories:', error);
        res.status(500).json({ error: error.message });
    }
});

// Função auxiliar para sanitizar nomes de arquivo de maneira consistente
// Helper function to remove anime from anime-list.txt
function removeFromAnimeList(titleToRemove) {
    try {
        if (!fs.existsSync(ANIME_LIST_FILE)) {
            console.log(`anime-list.txt não existe, nada a remover`);
            return;
        }

        const content = fs.readFileSync(ANIME_LIST_FILE, 'utf8');
        const lines = content.split('\n');
        
        // Filter out the line with the matching title
        const remaining = lines.filter(line => {
            if (line.trim() && !line.startsWith('#')) {
                const parts = line.split('|').map(p => p.trim());
                // parts[0] is numeric ID, parts[1] is title
                const title = parts.length > 1 ? parts[1] : parts[0];
                
                // Check if title matches (with or without hyphens/spaces)
                const normalizedTitle = title.replace(/[-\s]/g, '').toLowerCase();
                const normalizedToRemove = titleToRemove.replace(/[-\s]/g, '').toLowerCase();
                
                return normalizedTitle !== normalizedToRemove;
            }
            return true; // Keep comments and empty lines
        });

        fs.writeFileSync(ANIME_LIST_FILE, remaining.join('\n'));
        console.log(`✓ Removido "${titleToRemove}" da lista de animes`);
    } catch (error) {
        console.error(`Erro ao remover "${titleToRemove}" da lista:`, error);
    }
}

function sanitizeFilename(filename) {
    // Use a mesma lógica do anime-downloader.js para sanitizar nomes
    const sanitize = require('sanitize-filename');
    return sanitize(filename);
}

// Função para sanitizar nomes de anime para o sistema de arquivos
function sanitizeAnimeNameForFileSystem(name) {
    if (!name) return '';
    
    // Remover caracteres problemáticos antes de usar sanitize
    // Especialmente remover o "?" no final, como mencionado
    let cleanedName = name
        .replace(/\?+$/g, '')      // Remove ? no final do nome
        .replace(/[?]/g, '')       // Remove todos os pontos de interrogação
        .replace(/:/g, '')         // Remove dois pontos
        .replace(/\./g, '')        // Remove pontos
        .replace(/[\\\/]/g, '-');  // Substitui barras por hifens
        
    return sanitize(cleanedName);
}

// Add this utility function to safely open folders (cross-platform)
function safeOpenFolder(folderPath, res) {
    // Create the folder if it doesn't exist
    if (!fs.existsSync(folderPath)) {
        try {
            fs.mkdirSync(folderPath, { recursive: true });
            console.log(`Created folder: ${folderPath}`);
        } catch (error) {
            console.error(`Error creating folder: ${error.message}`);
            return res.status(500).json({ message: `Error creating folder: ${error.message}` });
        }
    }
    
    // Determine OS-specific command to open folder
    let openCommand;
    if (process.platform === 'win32') {
        openCommand = `explorer "${folderPath}"`;
    } else if (process.platform === 'darwin') {
        openCommand = `open "${folderPath}"`;
    } else {
        // Linux/Unix - xdg-open is the standard way to open files/folders
        openCommand = `xdg-open "${folderPath}"`;
    }
    
    // Try to open the folder
    exec(openCommand, (error) => {
        if (error) {
            console.error(`Failed to open folder: ${error.message}`);
            
            // Try opening the parent folder instead
            const parentFolder = path.dirname(folderPath);
            console.log(`Attempting to open parent folder: ${parentFolder}`);
            
            let parentCommand;
            if (process.platform === 'win32') {
                parentCommand = `explorer "${parentFolder}"`;
            } else if (process.platform === 'darwin') {
                parentCommand = `open "${parentFolder}"`;
            } else {
                parentCommand = `xdg-open "${parentFolder}"`;
            }
            
            exec(parentCommand, (parentError) => {
                if (parentError) {
                    return res.status(500).json({ 
                        message: `Failed to open folder. Path may be too long or folder doesn't exist.`
                    });
                } else {
                    return res.json({ 
                        message: `Opened parent folder because the anime folder path was too long.`,
                        openedParent: true
                    });
                }
            });
        } else {
            return res.json({ message: `Folder opened successfully.` });
        }
    });
}

// Update your endpoint that handles opening folders (keep this)
// Replace the existing endpoint with this implementation
app.post('/api/animes/:id/open-folder', (req, res) => {
    try {
        const animeId = req.params.id;
        const { title, originalTitle, safeFolderName, archived } = req.body;

        if (!title) {
            return res.status(400).json({ message: 'Anime title is required' });
        }

        // Determinar o nome da pasta
        let folderName;
        
        if (archived) {
            // Para arquivados, o safeFolderName já vem como o nome real da pasta
            folderName = safeFolderName || title;
        } else {
            // Para não arquivados, usar safeFolderName ou criar um
            folderName = safeFolderName || createSafeFolderName(originalTitle || title.replace(/-/g, ' '));
        }

        // If archived flag is true, open from ARCHIVE_FOLDER
        const folderPath = archived ? path.join(ARCHIVE_FOLDER, folderName) : path.join(DOWNLOAD_FOLDER, folderName);

        // Use the safe function to handle folder opening
        safeOpenFolder(folderPath, res);

    } catch (error) {
        console.error('Error in open-folder endpoint:', error);
        res.status(500).json({ message: error.message });
    }
});

// Add utility function for safe folder names
function createSafeFolderName(name) {
    // Remove invalid characters for Windows folders
    let safeName = name.replace(/[<>:"/\\|?*]/g, '');
    
    // Limit length to avoid path length issues
    if (safeName.length > 50) {
        safeName = safeName.substring(0, 47) + '...';
    }
    
    return safeName;
}

// Global error handlers
process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('UNHANDLED REJECTION at:', promise, 'reason:', reason);
});

// Vistos: guardados pelo nome do ficheiro, por isso sobrevivem a arquivar, apagar e voltar a descarregar
const WATCHED_FILE = path.join(DATA_DIR, 'watched.json');
function loadWatched() {
    // Um ficheiro estragado dá erro em vez de ser substituído por um vazio
    return fs.existsSync(WATCHED_FILE) ? JSON.parse(fs.readFileSync(WATCHED_FILE, 'utf8')) : {};
}
app.post('/api/watched', (req, res) => {
    const { file } = req.body || {};
    if (typeof file !== 'string' || !file.toLowerCase().endsWith('.mp4') || file.length > 500) {
        return res.status(400).json({ error: 'Ficheiro inválido' });
    }
    const watched = loadWatched();
    watched[path.posix.basename(file)] ||= new Date().toISOString();
    fs.writeFileSync(`${WATCHED_FILE}.tmp`, JSON.stringify(watched, null, 2));
    fs.renameSync(`${WATCHED_FILE}.tmp`, WATCHED_FILE);
    res.json({ ok: true });
});

// Player: lista os .mp4 descarregados e serve-os (express.static trata dos pedidos Range)
app.get('/api/videos', (req, res) => {
    const groups = {};
    for (const entry of fs.readdirSync(DOWNLOAD_FOLDER, { recursive: true })) {
        if (!entry.toLowerCase().endsWith('.mp4')) continue;
        const file = entry.split(path.sep).join('/');
        (groups[path.posix.dirname(file)] ||= []).push(file);
    }
    const watched = loadWatched();
    res.json(Object.keys(groups).sort().map(folder => {
        const files = groups[folder].sort((a, b) => a.localeCompare(b, 'pt', { numeric: true }));
        return { folder, files, watched: files.filter(f => Object.hasOwn(watched, path.posix.basename(f))) };
    }));
});
app.use('/videos', (req, res, next) => {
    if (!req.path.toLowerCase().endsWith('.mp4')) return res.sendStatus(404);
    express.static(DOWNLOAD_FOLDER)(req, res, next);
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
  console.log(`Open your browser at http://localhost:${PORT}`);
});
