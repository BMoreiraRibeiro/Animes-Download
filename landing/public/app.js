const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function api(url, opt) { const r = await fetch(url, opt); if (r.status === 401) location.href = '/'; return r; }

async function status() {
  try {
    const d = await (await api('/api/status')).json();
    $('svc').innerHTML = d.servicos.map(s => `<a class="card ${s.online ? 'on' : 'off'}" href="${esc(s.porta ? `http://${location.hostname}:${s.porta}` : s.url)}" target="_blank" rel="noopener">
      <div class="ic">${esc(s.icone)}</div><b>${esc(s.nome)}</b><small>${esc(s.desc)}</small>
      <div class="st"><span class="dot"></span>${s.online ? 'Online' : 'Offline'}</div></a>`).join('');
  } catch { $('svc').innerHTML = '<p class="err-msg">Servidor indisponível</p>'; }
}
status(); setInterval(status, 15000);

function confirmar(t, p) { $('dt').textContent = t; $('dp').textContent = p; $('dlg').showModal(); return new Promise(r => { $('yes').onclick = () => { $('dlg').close(); r(true); }; $('no').onclick = () => { $('dlg').close(); r(false); }; }); }
async function power(action, t, p, fim) {
  if (!await confirmar(t, p)) return;
  const r = await api('/api/power', { method: 'POST', headers: { 'X-Requested-With': 'landing' }, body: JSON.stringify({ action }) });
  alert(r.ok ? fim : 'Erro: ' + (await r.json()).erro);
}
$('re').onclick = () => power('reboot', 'Reiniciar o servidor?', 'As VMs são desligadas de forma limpa e o servidor volta a arrancar sozinho (demora uns minutos).', 'A reiniciar. Volte a abrir esta página dentro de uns minutos.');
$('sh').onclick = () => power('shutdown', 'Desligar o servidor?', '⚠️ Depois de desligar NÃO é possível voltar a ligá-lo remotamente (sem Wake-on-LAN): terá de carregar no botão físico do portátil.', 'A desligar. Esta página vai deixar de responder.');
$('out').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/'; };

// Upload: fila sequencial, XHR por ficheiro para ter barra de progresso; o servidor recebe o corpo em stream.
const fmt = b => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.ceil(b / 1e3) + ' KB';
let fila = Promise.resolve();
function enviar(file, nome) {
  const el = document.createElement('div'); el.className = 'f';
  el.innerHTML = `<div class="top"><span class="n">${esc(nome)}</span><span class="s">Em fila · ${fmt(file.size)}</span></div><div class="bar"><i></i></div>`;
  $('list').prepend(el);
  const s = el.querySelector('.s'), bar = el.querySelector('i');
  fila = fila.then(() => new Promise(done => {
    const x = new XMLHttpRequest(); x.open('PUT', '/api/upload?nome=' + encodeURIComponent(nome));
    x.upload.onprogress = e => { if (e.lengthComputable) { bar.style.width = e.loaded / e.total * 100 + '%'; s.textContent = `${Math.round(e.loaded / e.total * 100)}% · ${fmt(e.loaded)} / ${fmt(e.total)}`; } };
    x.onload = () => { if (x.status === 200) { el.classList.add('done'); bar.style.width = '100%'; s.textContent = '✓ Concluído'; } else { el.classList.add('err'); try { s.textContent = JSON.parse(x.responseText).erro; } catch { s.textContent = 'Erro ' + x.status; } } done(); };
    x.onerror = () => { el.classList.add('err'); s.textContent = 'Falha de ligação'; done(); };
    x.send(file);
  }));
}
const adicionar = fs => [...fs].forEach(f => enviar(f, f._rel || f.webkitRelativePath || f.name));
$('drop').onclick = () => $('pick').click();
$('pick').onchange = e => { adicionar(e.target.files); e.target.value = ''; };
['dragenter', 'dragover'].forEach(t => $('drop').addEventListener(t, e => { e.preventDefault(); $('drop').classList.add('over'); }));
['dragleave', 'drop'].forEach(t => $('drop').addEventListener(t, e => { e.preventDefault(); $('drop').classList.remove('over'); }));
// Percorre pastas arrastadas (webkitGetAsEntry) para manter a estrutura.
async function ler(entry, pre = '') {
  if (entry.isFile) return [await new Promise(r => entry.file(f => { f._rel = pre + f.name; r(f); }))];
  const rd = entry.createReader(), out = []; let lote;
  do { lote = await new Promise(r => rd.readEntries(r)); for (const e of lote) out.push(...await ler(e, pre + entry.name + '/')); } while (lote.length);
  return out;
}
$('drop').addEventListener('drop', async e => {
  const ents = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  const fs = ents.length ? (await Promise.all(ents.map(x => ler(x)))).flat() : e.dataTransfer.files;
  adicionar(fs);
});

async function ecra(action) { const r = await api('/api/screen', { method: 'POST', headers: { 'X-Requested-With': 'landing' }, body: JSON.stringify({ action }) }); if (!r.ok) alert('Erro: ' + (await r.json()).erro); }
$('so').onclick = () => ecra('off'); $('sn').onclick = () => ecra('on');
