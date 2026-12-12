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

const marca = e => { $('so').classList.toggle('pri', e === 'off'); $('sn').classList.toggle('pri', e === 'on'); };
async function ecra(action) { const r = await api('/api/screen', { method: 'POST', headers: { 'X-Requested-With': 'landing' }, body: JSON.stringify({ action }) }); const d = await r.json(); if (r.ok) marca(d.estado); else alert('Erro: ' + d.erro); }
$('so').onclick = () => ecra('off'); $('sn').onclick = () => ecra('on');
api('/api/screen').then(r => r.json()).then(d => marca(d.estado)).catch(() => {});
