# Landing page do servidor

## Preparar no Proxmox (uma vez, shell do host)
```
# token com privilégios mínimos: só desligar/reiniciar o nó
pveum role add Energia --privs Sys.PowerMgmt
pveum user add landing@pve
pveum aclmod /nodes/pve --users landing@pve --roles Energia
pveum user token add landing@pve botoes --privsep 0   # copiar o segredo -> PVE_TOKEN=landing@pve!botoes=SEGREDO
# ecrã: chave SSH que só pode correr host/screen.sh
cp screen.sh /usr/local/bin/screen.sh && chmod +x /usr/local/bin/screen.sh
echo 'command="/usr/local/bin/screen.sh",restrict <CONTEÚDO DE screen_key.pub>' >> /root/.ssh/authorized_keys
```
Na VM .242: `ssh-keygen -t ed25519 -N "" -f screen_key`, criar `.env` (LANDING_PASSWORD, SESSION_SECRET, PVE_TOKEN, FICHEIROS_DIR) e `docker compose up -d --build`.
Nota: o desligar do nó termina as VMs de forma limpa (incluindo esta).
