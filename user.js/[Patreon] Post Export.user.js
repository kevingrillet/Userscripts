// ==UserScript==
// @name          [Patreon] Post Export
// @namespace     https://github.com/kevingrillet
// @author        Kevin GRILLET
// @description   Export accessible Patreon posts, gallery images, and attachments to a ZIP using the current creator feed filters
// @copyright     https://github.com/kevingrillet
// @license       GPL-3.0 License
// @tag           kevingrillet
// @tag           patreon.com
// @version       1.0.2
//
// @homepageURL   https://github.com/kevingrillet/Userscripts/
// @supportURL    https://github.com/kevingrillet/Userscripts/issues
// @downloadURL   https://raw.githubusercontent.com/kevingrillet/Userscripts/main/user.js/[Patreon]%20Post%20Export.user.js
// @updateURL     https://raw.githubusercontent.com/kevingrillet/Userscripts/main/user.js/[Patreon]%20Post%20Export.user.js
//
// @match         https://www.patreon.com/*
// @icon          https://www.google.com/s2/favicons?sz=64&domain=patreon.com
// @connect       patreonusercontent.com
// @require       https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.js
// @grant         GM_xmlhttpRequest
// @noframes
// @run-at        document-idle
// ==/UserScript==

(function () {
    'use strict';

    const ACCESS = 'filters[user_can_access]';
    const PERIOD = 'filters[month]';
    const CARD = '[data-tag="post-card"]';
    const LOCK = '[data-tag="locked-badge-button"], [data-tag="teaser-post-content"], [data-tag="paywall-blur"]';
    const BODY = '[data-tag="post-content-content"], [data-tag="post-content"]';
    const IMAGE = 'img[data-tag="gallery-image"]';
    const COMMENT = '[data-tag="content-card-comment-thread-container"]';
    const REQUEST_TIMEOUT = 30000;
    const french = document.documentElement.lang.startsWith('fr');
    const label = (english, translated) => (french ? translated : english);
    const imageExtensions = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/avif': 'avif',
        'image/bmp': 'bmp',
        'image/tiff': 'tiff',
        'image/svg+xml': 'svg',
    };

    let toolbarButton;
    let activeExport;
    let currentScan;
    let objectURL;

    function element(tag, text = '') {
        const node = document.createElement(tag);
        node.textContent = text;
        if (tag === 'button') node.type = 'button';
        return node;
    }

    const caption = label('Export ZIP', 'Exporter en ZIP');
    const dialog = element('dialog');
    dialog.setAttribute('aria-label', caption);
    dialog.style.cssText = 'max-width:min(32rem, calc(100vw - 3rem));padding:1.4rem;border:1px solid GrayText;border-radius:.75rem;color-scheme:light dark';
    const instructions = element(
        'p',
        label(
            'Choose the year and other criteria in Patreon’s Filters before exporting.',
            'Choisis l’année et les autres critères dans les filtres Patreon avant l’export.',
        ),
    );
    const status = element('p');
    status.setAttribute('role', 'status');
    const enableAccess = element('a', label('Enable “Posts I can access”', 'Activer « Publications auxquelles je peux accéder »'));
    const scanButton = element('button', label('Find matching posts', 'Rechercher les publications'));
    const buildButton = element('button', label('Build ZIP', 'Préparer le ZIP'));
    const download = element('a', label('Download ZIP', 'Télécharger le ZIP'));
    const closeButton = element('button', label('Close', 'Fermer'));
    const actions = element('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:.75rem;align-items:center';
    actions.append(enableAccess, scanButton, buildButton, download, closeButton);
    dialog.append(element('h2', caption), instructions, status, actions);

    function isCreatorFeed() {
        return /^\/(?:cw\/|c\/)?[^/]+\/posts\/?$/i.test(location.pathname);
    }

    function mount() {
        if (!isCreatorFeed()) {
            toolbarButton?.remove();
            if (dialog.open) dialog.close();
            return;
        }
        const filter = document.querySelector('[data-tag="post-feed-filter-toggle"]');
        if (!filter || toolbarButton?.isConnected) return;
        toolbarButton = element('button', caption);
        toolbarButton.style.cssText =
            'margin-inline-start:.5rem;padding:.3rem .6rem;border:1px solid currentColor;border-radius:.5rem;background:transparent;color:inherit;white-space:nowrap;cursor:pointer';
        toolbarButton.addEventListener('click', openDialog);
        filter.after(toolbarButton);
    }

    function openDialog() {
        const scope = new URL(location.href);
        const filtered = scope.searchParams.get(ACCESS) === 'true';
        const period = scope.searchParams.get(PERIOD);
        scope.searchParams.set(ACCESS, 'true');
        enableAccess.href = scope.href;
        enableAccess.hidden = filtered;
        scanButton.hidden = !filtered;
        buildButton.hidden = true;
        download.hidden = true;
        currentScan = null;
        releaseDownload();
        status.textContent = !filtered
            ? label('Enable Patreon’s access filter first.', 'Active d’abord le filtre d’accès de Patreon.')
            : label(`Period: ${period || 'all dates'}`, `Période sélectionnée : ${period || 'toutes les dates'}`);
        // Patreon can replace its initial document during hydration.
        if (!dialog.isConnected) document.body.append(dialog);
        dialog.showModal();
    }

    function releaseDownload() {
        if (objectURL) URL.revokeObjectURL(objectURL);
        objectURL = null;
        download.removeAttribute('href');
    }

    function assertScope(source, signal) {
        if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
        if (location.href !== source)
            throw new Error(label('The Patreon filters changed. Run a new search.', 'Les filtres Patreon ont changé. Relance la recherche.'));
    }

    function parseURL(value, base = location.href) {
        try {
            const url = new URL(value, base);
            return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
        } catch {
            return null;
        }
    }

    function getPostURL(value) {
        const url = value && parseURL(value);
        if (!url || url.origin !== location.origin) return null;
        const match = url.pathname.match(/^\/(?:[^/]+\/)?posts\/(?:[^/]*-)?(\d+)\/?$/);
        if (!match) return null;
        return { id: match[1], url: url.origin + url.pathname };
    }

    function mediaURL(value, base) {
        const url = value && parseURL(value, base);
        if (!url || url.protocol !== 'https:') return null;
        return url.origin === location.origin || /(^|\.)patreonusercontent\.com$/.test(url.hostname) ? url : null;
    }

    function readCard(card, url) {
        const body = card.querySelector('[data-tag="post-content-content"]') || card.querySelector(BODY);
        const copy = body?.cloneNode(true);
        copy?.querySelectorAll('script, style, noscript, svg').forEach((item) => item.remove());
        copy?.querySelectorAll('br').forEach((item) => item.replaceWith('\n'));
        copy?.querySelectorAll('p, li, blockquote, pre, h1, h2, h3, h4, h5, h6').forEach((item) => item.append('\n'));
        const text = copy?.textContent.trim() || '';
        const files = [];
        const links = new Set();
        card.querySelectorAll(`${IMAGE}, img, a[href], iframe[src]`).forEach((item) => {
            if (item.closest(COMMENT)) return;
            if (item.tagName === 'IMG' && (item.matches(IMAGE) || body?.contains(item))) {
                const image = mediaURL(item.getAttribute('src') || item.currentSrc, url);
                if (image) files.push({ url: image.href, key: image.origin + image.pathname, image: true });
                return;
            }
            if (item.tagName === 'A') {
                const href = parseURL(item.getAttribute('href'), url);
                if (!href || !item.getAttribute('href')) return;
                const isAttachment =
                    item.hasAttribute('download') ||
                    item.closest('[data-tag*="attachment"]') ||
                    (href.origin === location.origin && /^\/(file|api\/media)(\/|$)/.test(href.pathname));
                if (isAttachment && mediaURL(href.href, url)) {
                    files.push({ url: href.href, key: href.href, name: item.getAttribute('download') || item.textContent.trim() });
                } else if (body?.contains(item)) {
                    links.add(href.href);
                }
            } else if (item.tagName === 'IFRAME' && body?.contains(item)) {
                const src = parseURL(item.getAttribute('src'), url);
                if (src) links.add(src.href);
            }
        });
        return { text, files, links: [...links] };
    }

    function collectVisiblePosts(posts) {
        document.querySelectorAll(CARD).forEach((card) => {
            if (card.querySelector(LOCK)) return;
            const title = card.querySelector('[data-tag="post-title"] a');
            const post = getPostURL(title?.getAttribute('href'));
            if (!post || posts.has(post.id)) return;
            post.title = title.textContent.trim() || post.id;
            post.dateLabel = card.querySelector('[data-tag="post-published-at"]')?.textContent.trim() || '';
            Object.assign(post, readCard(card, post.url));
            posts.set(post.id, post);
        });
    }

    function findLoadMore() {
        return [...document.querySelectorAll('main button, [role="main"] button')].find(
            (button) => /^(load more(?: posts)?|charger plus(?: de publications)?)$/i.test(button.textContent.trim()) && button.getClientRects().length,
        );
    }

    async function waitForMore(posts, source, signal, previousCardCount) {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
            assertScope(source, signal);
            collectVisiblePosts(posts);
            if (document.querySelectorAll(CARD).length > previousCardCount) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error(label('Patreon did not finish loading the next page. Try again.', 'Patreon n’a pas chargé la page suivante. Réessaie.'));
    }

    async function scan(source, signal) {
        if (new URL(source).searchParams.get(ACCESS) !== 'true') throw new Error(label('Enable the access filter first.', 'Active d’abord le filtre d’accès.'));
        const posts = new Map();
        collectVisiblePosts(posts);
        let next = findLoadMore();
        while (next) {
            assertScope(source, signal);
            const previousCardCount = document.querySelectorAll(CARD).length;
            next.click();
            await waitForMore(posts, source, signal, previousCardCount);
            status.textContent = label(`Searching… ${posts.size} posts found`, `Recherche… ${posts.size} publication(s) trouvée(s)`);
            next = findLoadMore();
        }
        return [...posts.values()];
    }

    function requireOK(response) {
        if (response.status < 200 || response.status >= 300) {
            const error = new Error(`HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }
        return response;
    }

    async function fetchPatreon(url, signal, read) {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        if (signal.aborted) cancel();
        signal.addEventListener('abort', cancel, { once: true });
        const timer = setTimeout(cancel, REQUEST_TIMEOUT);
        try {
            return await read(requireOK(await fetch(url, { credentials: 'same-origin', signal: controller.signal })));
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
        }
    }

    function fetchCDN(url, signal) {
        return new Promise((resolve, reject) => {
            if (signal.aborted) {
                reject(new DOMException('Export cancelled', 'AbortError'));
                return;
            }
            const finish = (callback, value) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
                callback(value);
            };
            const cancel = () => {
                request.abort();
                finish(reject, new DOMException('Export cancelled', 'AbortError'));
            };
            const timer = setTimeout(() => {
                finish(reject, new Error(label('Download timed out', 'Délai de téléchargement dépassé')));
                request.abort();
            }, REQUEST_TIMEOUT);
            const request = GM_xmlhttpRequest({
                method: 'GET',
                url,
                anonymous: true,
                responseType: 'blob',
                onload: (response) => finish(resolve, response),
                onerror: () => finish(reject, new Error(label('Download failed', 'Échec du téléchargement'))),
                onabort: () => finish(reject, new DOMException('Download cancelled', 'AbortError')),
            });
            signal.addEventListener('abort', cancel, { once: true });
        });
    }

    async function getPostDetails(post, signal) {
        return fetchPatreon(post.url, signal, async (response) => {
            if (getPostURL(response.url)?.id !== post.id) throw new Error(label('Publication unavailable', 'Publication indisponible'));
            // A template keeps scripts and media in the fetched HTML inert.
            const template = element('template');
            template.innerHTML = await response.text();
            const page = template.content;
            const card = page.querySelector(CARD);
            const date = page.querySelector('meta[property="article:published_time"]')?.getAttribute('content');
            if (card?.querySelector(LOCK)) return { locked: true };
            const details = card ? readCard(card, post.url) : { files: [], links: [] };
            return { ...details, date: /^\d{4}-\d{2}-\d{2}/.test(date || '') ? date : '' };
        });
    }

    async function getFile(asset, signal) {
        const isLocal = new URL(asset.url).origin === location.origin;
        const file = isLocal
            ? await fetchPatreon(asset.url, signal, async (response) => ({
                  blob: await response.blob(),
                  disposition: response.headers.get('content-disposition') || '',
                  url: response.url,
              }))
            : await fetchCDN(asset.url, signal).then((response) => ({
                  blob: requireOK(response).response,
                  disposition: response.responseHeaders?.match(/^content-disposition:\s*(.+)$/im)?.[1] || '',
                  url: response.finalUrl || asset.url,
              }));
        const type = file.blob?.type.split(';')[0].toLowerCase();
        if (!file.blob?.size || /html|javascript/.test(type) || (asset.image && !type.startsWith('image/'))) {
            throw new Error(label('Unexpected file contents', 'Contenu du fichier inattendu'));
        }
        return { ...file, type };
    }

    function safeName(value) {
        const name = value
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 100)
            .replace(/[. ]+$/, '');
        return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? `_${name}` : name || 'Patreon';
    }

    function tryDecode(value) {
        try {
            return decodeURIComponent(value);
        } catch {
            return value;
        }
    }

    function fileName(asset, file, position) {
        const prefix = String(position).padStart(2, '0');
        if (asset.image) return `image-${prefix}.${imageExtensions[file.type] || 'img'}`;
        const extended = file.disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
        const filename = file.disposition.match(/filename="?([^";]+)/i)?.[1];
        const basename = tryDecode(new URL(file.url, location.href).pathname.split('/').pop());
        return `attachment-${prefix}-${safeName((extended && tryDecode(extended)) || filename || asset.name || basename || 'file')}`;
    }

    function escapeHTML(value) {
        return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
    }

    function addZipText(zip, path, text) {
        const entry = new fflate.ZipPassThrough(path);
        zip.add(entry);
        entry.push(new TextEncoder().encode(text), true);
    }

    async function addZipFile(zip, path, blob, signal) {
        const entry = new fflate.ZipPassThrough(path);
        zip.add(entry);
        const reader = blob.stream().getReader();
        try {
            for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
                if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
                entry.push(chunk.value);
            }
            entry.push(new Uint8Array(0), true);
        } finally {
            if (signal.aborted) await reader.cancel();
            reader.releaseLock();
        }
    }

    async function build({ posts, source }, signal) {
        const chunks = [];
        // Store already-compressed media directly and avoid background callback scheduling in the userscript.
        const zip = new fflate.Zip((error, chunk) => {
            if (error) throw error;
            chunks.push(chunk);
        });
        const entries = [];
        const issues = [];
        for (const [index, post] of posts.entries()) {
            assertScope(source, signal);
            status.textContent = label(`Preparing post ${index + 1} of ${posts.length}…`, `Préparation de la publication ${index + 1} sur ${posts.length}…`);
            let details;
            try {
                details = await getPostDetails(post, signal);
            } catch (error) {
                assertScope(source, signal);
                if (error.status === 429) throw error;
                if ([401, 403, 404].includes(error.status)) {
                    issues.push(`${post.title} — ${error.message}`);
                    continue;
                }
            }
            if (details?.locked) {
                issues.push(`${post.title} — ${label('locked', 'verrouillée')}`);
                continue;
            }
            const date = details?.date || post.dateLabel;
            const folder = `${details?.date ? details.date.slice(0, 10) + ' ' : ''}${safeName(post.title)} - ${post.id}`;
            const assets = [...new Map([...post.files, ...(details?.files || [])].map((asset) => [asset.key, asset])).values()];
            const links = [...new Set([...post.links, ...(details?.links || [])])];
            const saved = [];
            for (const [assetIndex, asset] of assets.entries()) {
                assertScope(source, signal);
                let file;
                try {
                    file = await getFile(asset, signal);
                } catch (error) {
                    assertScope(source, signal);
                    if (error.status === 429) throw error;
                    issues.push(`${post.title} — ${asset.name || label(`file ${assetIndex + 1}`, `fichier ${assetIndex + 1}`)} — ${error.message}`);
                    continue;
                }
                const name = fileName(asset, file, assetIndex + 1);
                await addZipFile(zip, `${folder}/${name}`, file.blob, signal);
                saved.push(name);
            }
            const text = [post.title, date, post.url, '', details?.text || post.text, '', ...links, ...saved].join('\n');
            addZipText(zip, `${folder}/post.txt`, text);
            entries.push({ ...post, date, folder, saved });
        }

        assertScope(source, signal);
        const title = label('Patreon post export', 'Export des publications Patreon');
        const index = entries
            .map(({ title: name, folder, date, url, saved }) => {
                const local = encodeURIComponent(folder);
                const filenames = saved.map((file) => `<a href="${local}/${encodeURIComponent(file)}">${escapeHTML(file)}</a>`).join(' · ');
                return `<li><a href="${local}/post.txt">${escapeHTML(name)}</a> — ${escapeHTML(date)} · <a href="${escapeHTML(url)}">Patreon</a>${filenames ? `<br>${filenames}` : ''}</li>`;
            })
            .join('\n');
        const problems = issues.map((issue) => `<li>${escapeHTML(issue)}</li>`).join('\n');
        addZipText(
            zip,
            'index.html',
            `<!doctype html><html lang="${french ? 'fr' : 'en'}"><meta charset="utf-8"><title>${title}</title><h1>${title}</h1><p><a href="${escapeHTML(source)}">Patreon</a></p><ol>${index}</ol>${problems ? `<h2>${label('Export issues', 'Éléments manquants')}</h2><ul>${problems}</ul>` : ''}</html>`,
        );
        zip.end();
        return { blob: new Blob(chunks, { type: 'application/zip' }), count: entries.length, issues: issues.length };
    }

    async function run(action) {
        if (activeExport) return;
        const controller = new AbortController();
        activeExport = controller;
        scanButton.disabled = buildButton.disabled = true;
        closeButton.textContent = label('Cancel', 'Annuler');
        try {
            await action(controller.signal);
        } catch (error) {
            if (!controller.signal.aborted) status.textContent = error.message || label('Export failed', 'Échec de l’export');
        } finally {
            activeExport = null;
            scanButton.disabled = buildButton.disabled = false;
            closeButton.textContent = label('Close', 'Fermer');
        }
    }

    scanButton.addEventListener('click', () =>
        run(async (signal) => {
            const source = location.href;
            buildButton.hidden = download.hidden = true;
            status.textContent = label('Searching…', 'Recherche…');
            const posts = await scan(source, signal);
            assertScope(source, signal);
            currentScan = { source, posts };
            buildButton.hidden = !posts.length;
            status.textContent = posts.length
                ? label(`${posts.length} accessible posts found.`, `${posts.length} publication(s) accessible(s) trouvée(s).`)
                : label('No accessible posts match these filters.', 'Aucune publication accessible ne correspond à ces filtres.');
        }),
    );
    buildButton.addEventListener('click', () =>
        run(async (signal) => {
            const selection = currentScan;
            download.hidden = true;
            releaseDownload();
            if (!selection) return;
            const result = await build(selection, signal);
            assertScope(selection.source, signal);
            const source = new URL(selection.source);
            const creator = source.pathname.split('/').filter(Boolean).slice(-2)[0];
            const period = source.searchParams.get(PERIOD) || 'all-dates';
            objectURL = URL.createObjectURL(result.blob);
            download.href = objectURL;
            download.download = `Patreon - ${safeName(tryDecode(creator))} - ${safeName(period)}.zip`;
            download.hidden = false;
            status.textContent = label(
                `ZIP ready with ${result.count} posts. ${result.issues} issues are listed in the index.`,
                `ZIP prêt avec ${result.count} publication(s). Éléments manquants indiqués dans l’index : ${result.issues}.`,
            );
        }),
    );
    closeButton.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
        activeExport?.abort();
        releaseDownload();
    });

    function start() {
        mount();
        new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
    }

    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
})();
