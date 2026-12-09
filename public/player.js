// Vista "Ver episódios"
(() => {
    const video = document.getElementById('player-video');
    const title = document.getElementById('player-title');
    const list = document.getElementById('player-list');
    const player = document.getElementById('player-box');
    const buttons = [];

    // Visto ao fim de 5 minutos de vídeo ou ao chegar ao fim
    function markWatched() {
        const button = buttons.find(b => b.classList.contains('active'));
        if (!button || button.dataset.watched) return;
        button.dataset.watched = '1';
        fetch('/api/watched', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file: button.dataset.file })
        }).then(r => {
            if (!r.ok) throw new Error(r.status);
            showWatched(button);
        }).catch(() => { delete button.dataset.watched; });
    }
    function showWatched(button) {
        button.dataset.watched = '1';
        const badge = document.createElement('span');
        badge.className = 'badge text-bg-success ms-2';
        badge.textContent = '✓ Visto';
        button.append(badge);
    }
    // played soma só o que foi mesmo reproduzido: saltar para a frente não conta
    video.addEventListener('timeupdate', () => {
        let seconds = 0;
        for (let i = 0; i < video.played.length; i++) seconds += video.played.end(i) - video.played.start(i);
        if (seconds >= 300) markWatched();
    });

    const prev = document.getElementById('player-prev');
    const next = document.getElementById('player-next');
    const current = () => buttons.findIndex(b => b.classList.contains('active'));
    prev.onclick = () => play(current() - 1);
    next.onclick = () => play(current() + 1);

    function play(i) {
        prev.disabled = i === 0;
        next.disabled = i === buttons.length - 1;
        buttons.forEach((b, j) => b.classList.toggle('active', i === j));
        title.textContent = buttons[i].dataset.name;
        player.classList.remove('d-none');
        video.src = buttons[i].dataset.src;
        video.play().catch(() => {});
    }
    video.addEventListener('ended', () => {
        markWatched();
        const i = current();
        if (buttons[i + 1]) play(i + 1);
    });
    video.addEventListener('error', () => {
        title.textContent = 'O browser não consegue reproduzir este ficheiro';
    });

    function item(text) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'list-group-item list-group-item-action';
        button.textContent = text;
        return button;
    }
    function closeVideo() {
        video.pause();
        video.removeAttribute('src');
        video.load();
        player.classList.add('d-none');
        buttons.length = 0;
    }

    function showAnimes(groups) {
        closeVideo();
        const group = document.createElement('div');
        group.className = 'list-group';
        for (const anime of groups) {
            const button = item(anime.folder.replace(/^Arquivados\//, ''));
            if (anime.folder.startsWith('Arquivados/')) {
                button.insertAdjacentHTML('beforeend', '<span class="badge text-bg-secondary ms-2">Arquivado</span>');
            }
            button.onclick = () => showEpisodes(anime);
            group.append(button);
        }
        list.replaceChildren(group);
        if (!groups.length) list.textContent = 'Ainda não há episódios descarregados.';
    }

    function showEpisodes({ folder, files, watched }) {
        closeVideo();
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'btn btn-outline-secondary mb-3';
        back.innerHTML = '<i class="bi bi-arrow-left"></i> Animes';
        back.onclick = loadVideos;
        const heading = document.createElement('h5');
        heading.textContent = folder.replace(/^Arquivados\//, '');
        const group = document.createElement('div');
        group.className = 'list-group overflow-auto';
        group.style.maxHeight = '60vh';
        for (const file of files) {
            // "Anime - Episódio 3.mp4" -> "Episódio 3" (o nome do anime já está no título)
            const name = file.split('/').pop().replace(/\.mp4$/i, '');
            const button = item(name.slice(name.lastIndexOf(' - Episódio ') + 1).replace(/^- /, ''));
            const i = buttons.push(button) - 1;
            button.dataset.name = name;
            button.dataset.file = file;
            button.dataset.src = '/videos/' + file.split('/').map(encodeURIComponent).join('/');
            if (watched.includes(file)) showWatched(button);
            button.onclick = () => play(i);
            group.append(button);
        }
        list.replaceChildren(back, heading, group);
    }

    // Volta sempre à lista de animes, já com os vistos atualizados
    function loadVideos() {
        fetch('/api/videos').then(r => r.json()).then(showAnimes)
            .catch(() => { list.textContent = 'Erro ao carregar a lista.'; });
    }

    // Navegação igual à das outras vistas (ver app.js)
    const view = document.getElementById('player-view');
    const link = document.getElementById('player-link');
    const others = ['home', 'settings', 'status', 'archived'].map(name => document.getElementById(`${name}-view`));
    const otherLinks = ['home', 'settings', 'status', 'archive'].map(name => document.getElementById(`${name}-link`));

    link.addEventListener('click', (e) => {
        e.preventDefault();
        others.forEach(v => { v.style.display = 'none'; });
        otherLinks.forEach(l => l.classList.remove('active'));
        view.style.display = 'block';
        link.classList.add('active');
        clearInterval(statusRefreshInterval);
        statusRefreshInterval = null;
        loadVideos();
    });
    otherLinks.forEach(l => l.addEventListener('click', () => {
        video.pause();
        view.style.display = 'none';
        link.classList.remove('active');
        // app.js não esconde os Arquivados ao mudar de vista
        if (l.id !== 'archive-link') document.getElementById('archived-view').style.display = 'none';
    }));
})();
