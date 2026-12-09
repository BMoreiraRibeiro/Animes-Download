// Landing page do home server: login, estado dos serviços, upload e reiniciar/desligar via API Proxmox.
// Sem dependências externas (Node 20+).
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

const env = process.env;
const PORT = +env.PORT || 8080;
const PASSWORD = env.LANDING_PASSWORD || '';
const SECRET = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const UPLOAD_DIR = path.resolve(env.UPLOAD_DIR || './ficheiros');
const MAX_BYTES = +env.MAX_UPLOAD_BYTES || 50 * 1024 ** 3;
const PVE_HOST = env.PVE_HOST || '192.168.1.240';
const PVE_NODE = env.PVE_NODE || 'pve';
const PVE_TOKEN = env.PVE_TOKEN || ''; // utilizador@pam!nome=segredo
const SCREEN_SSH = env.SCREEN_SSH || ''; // ex.: root@192.168.1.240 (chave com comando forçado)
const SSH_KEY = env.SSH_KEY || '/keys/screen_key';
const SERVICES = JSON.parse(env.SERVICES || JSON.stringify([
  { nome: 'Home Assistant', desc: 'Automação da casa', url: 'http://192.168.1.241', icone: '🏠' },
  { nome: 'Immich', desc: 'Fotos e vídeos', url: 'http://192.168.1.242:2283', icone: '📷' },
  { nome: 'Animes', desc: 'Downloads de animes', url: 'http://192.168.1.242:3000', icone: '🎌' },
  { nome: 'Ficheiros', desc: 'Gestor de ficheiros (como o Explorador)', url: 'http://192.168.1.242:8080', porta: 8080, icone: '📁' },
  { nome: 'Proxmox', desc: 'Gestão do servidor', url: 'https://192.168.1.240:8006', icone: '🖥️' },
]));
if (!PASSWORD) { console.error('Defina LANDING_PASSWORD'); process.exit(1); }
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const mkSession = () => { const e = Date.now() + 7 * 864e5; return `${e}.${sign(String(e))}`; };
const okSession = c => { const [e, s] = (c || '').split('.'); return s && +e > Date.now() && s === sign(e); };
const cookie = req => /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie || '')?.[1];
const safeEq = (a, b) => { const x = sign(a), y = sign(b); return crypto.timingSafeEqual(Buffer.from(x), Buffer.from(y)); };

let fails = {}; // shortcut: contador em memória por IP, reinicia com o contentor
const json = (res, code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(obj)); };
const body = req => new Promise(r => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e4) req.destroy(); }); req.on('end', () => r(d)); });

function probe(url) {
  return new Promise(resolve => {
    const lib = url.startsWith('https') ? https : http;
    const r = lib.get(url, { timeout: 2500, rejectUnauthorized: false }, x => { x.resume(); resolve(true); });
    r.on('timeout', () => { r.destroy(); resolve(false); });
    r.on('error', () => resolve(false));
  });
}

function pve(action) {
  return new Promise((resolve, reject) => {
    const data = `command=${action}`;
    const r = https.request({ host: PVE_HOST, port: 8006, method: 'POST', path: `/api2/json/nodes/${PVE_NODE}/status`,
      rejectUnauthorized: false, timeout: 8000, // shortcut: certificado do Proxmox é autoassinado
      headers: { Authorization: `PVEAPIToken=${PVE_TOKEN}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': data.length } },
      x => { x.resume(); x.statusCode < 300 ? resolve() : reject(new Error('Proxmox respondeu ' + x.statusCode)); });
    r.on('error', reject); r.on('timeout', () => r.destroy(new Error('Proxmox sem resposta')));
    r.end(data);
  });
}

function uniquePath(rel) {
  const clean = rel.split('/').map(p => p.replace(/[\\:*?"<>|\x00-\x1f]/g, '_')).filter(p => p && p !== '.' && p !== '..');
  if (!clean.length) return null;
  let full = path.join(UPLOAD_DIR, 'Uploads', ...clean);
  if (!full.startsWith(UPLOAD_DIR + path.sep)) return null;
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const { dir, name, ext } = path.parse(full);
  for (let i = 1; fs.existsSync(full); i++) full = path.join(dir, `${name} (${i})${ext}`);
  return full;
}

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'POST' && u.pathname === '/api/login') {
      const ip = req.socket.remoteAddress;
      if ((fails[ip] || 0) >= 5) return json(res, 429, { erro: 'Demasiadas tentativas. Aguarde alguns minutos.' });
      let p = ''; try { p = JSON.parse(await body(req)).password || ''; } catch {}
      if (!safeEq(p, PASSWORD)) { fails[ip] = (fails[ip] || 0) + 1; setTimeout(() => delete fails[ip], 5 * 60e3).unref(); return json(res, 401, { erro: 'Palavra-passe errada' }); }
      delete fails[ip];
      return json(res, 200, { ok: true }, { 'Set-Cookie': `sid=${mkSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800` });
    }
    if (u.pathname === '/' || u.pathname === '/login.html') { // página de login é pública, a app só é servida com sessão
      const f = okSession(cookie(req)) ? 'index.html' : 'login.html';
      res.writeHead(200, { 'Content-Type': types['.html'] }); return fs.createReadStream(path.join(__dirname, 'public', f)).pipe(res);
    }
    if (u.pathname === '/style.css' || u.pathname === '/bootstrap.min.css') { res.writeHead(200, { 'Content-Type': types['.css'] }); return fs.createReadStream(path.join(__dirname, 'public', u.pathname)).pipe(res); }
    if (!okSession(cookie(req))) return json(res, 401, { erro: 'Sessão expirada' });

    if (u.pathname === '/app.js') { res.writeHead(200, { 'Content-Type': types['.js'] }); return fs.createReadStream(path.join(__dirname, 'public/app.js')).pipe(res); }
    if (req.method === 'POST' && u.pathname === '/api/logout') return json(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Max-Age=0; Path=/' });
    if (u.pathname === '/api/status') {
      const out = await Promise.all(SERVICES.map(async s => ({ ...s, online: await probe(s.url) })));
      return json(res, 200, { servicos: out, pveConfigurado: !!PVE_TOKEN });
    }
    if (req.method === 'POST' && u.pathname === '/api/power') {
      if (req.headers['x-requested-with'] !== 'landing') return json(res, 400, { erro: 'Pedido inválido' });
      const { action } = JSON.parse(await body(req) || '{}');
      if (!['reboot', 'shutdown'].includes(action)) return json(res, 400, { erro: 'Ação inválida' });
      if (!PVE_TOKEN) return json(res, 503, { erro: 'Token do Proxmox não configurado' });
      await pve(action); return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/screen') {
      if (req.headers['x-requested-with'] !== 'landing') return json(res, 400, { erro: 'Pedido inválido' });
      const { action } = JSON.parse(await body(req) || '{}');
      if (!['off', 'on'].includes(action)) return json(res, 400, { erro: 'Ação inválida' });
      if (!SCREEN_SSH) return json(res, 503, { erro: 'SCREEN_SSH não configurado' });
      await new Promise((ok, ko) => require('child_process').execFile('ssh', ['-i', SSH_KEY, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=5', SCREEN_SSH, action], { timeout: 10000 }, e => e ? ko(new Error('Falha SSH ao Proxmox')) : ok()));
      return json(res, 200, { ok: true });
    }
    if (req.method === 'PUT' && u.pathname === '/api/upload') {
      const rel = u.searchParams.get('nome') || '';
      const size = +req.headers['content-length'] || 0;
      if (size > MAX_BYTES) return json(res, 413, { erro: 'Ficheiro demasiado grande' });
      const dest = uniquePath(rel);
      if (!dest) return json(res, 400, { erro: 'Nome inválido' });
      const tmp = dest + '.parcial';
      try { await pipeline(req, fs.createWriteStream(tmp, { flags: 'wx' })); fs.renameSync(tmp, dest); }
      catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
      return json(res, 200, { ok: true, guardado: path.relative(UPLOAD_DIR, dest) });
    }
    json(res, 404, { erro: 'Não encontrado' });
  } catch (e) { if (!res.headersSent) json(res, 500, { erro: e.message }); else res.destroy(); }
}).listen(PORT, () => console.log(`Landing em :${PORT}, uploads em ${UPLOAD_DIR}`));
