/* =====================================================================
 * copia-local.js — Páginas que abrem sem internet.
 *
 * É o dados.js que o carrega, depois de a página abrir, e só nas páginas com
 *   <script src="/dados.js" data-copia-local></script>
 *
 * Faz três coisas:
 *   1. Avisa quando os dados à vista são os guardados neste dispositivo.
 *   2. Regista o service worker (sw.js), que abre a cópia quando a rede falha.
 *   3. Guarda a página e os ficheiros que ela acabou de carregar (os estilos, os
 *      scripts, o menu, as bibliotecas). Não há lista a manter: um ficheiro novo na
 *      página entra na cópia sozinho. Os dados são guardados pelo dados.js.
 * ===================================================================== */

(function () {
    'use strict';

    var CACHE_PAGINAS = 'tf-copia-paginas';
    var BIBLIOTECAS = ['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'unpkg.com', 'cdn.sheetjs.com'];
    var DE_NOVO_MS = 60 * 60 * 1000;               // a mesma página não se volta a guardar antes de 1 hora
    var VALIDADE_MS = 30 * 24 * 60 * 60 * 1000;    // o que não é usado há 30 dias sai

    // ----- 1. Aviso -----

    var EN = (document.documentElement.lang || '').indexOf('en') === 0;
    var aviso = null;

    function quandoFoi(iso) {
        var d = new Date(iso);
        if (isNaN(d)) return '';
        var local = EN ? 'en-GB' : 'pt-PT';
        var horas = d.toLocaleTimeString(local, { hour: '2-digit', minute: '2-digit' });
        var dias = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
        if (EN) return (dias === 0 ? 'today' : dias === 1 ? 'yesterday' : 'on ' + d.toLocaleDateString(local, { day: 'numeric', month: 'long' })) + ' at ' + horas;
        return (dias === 0 ? 'hoje' : dias === 1 ? 'ontem' : 'a ' + d.toLocaleDateString(local, { day: 'numeric', month: 'long' })) + ' às ' + horas;
    }

    function avisar() {
        var principal = document.querySelector('main');
        if (!window.tfCopiaUsada || !principal) return;
        if (!aviso) {
            var estilo = document.createElement('style');
            estilo.textContent = '.tf-sem-rede{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:center;max-width:95%;box-sizing:border-box;margin:0 auto 14px;padding:9px 14px;border:1px solid #e0b64d;border-radius:8px;background:#fff7e0;color:#5c4500;font-size:.92em;text-align:center}'
                + '.tf-sem-rede button{padding:4px 12px;border:1px solid #b98a1d;border-radius:6px;background:#fff;color:#5c4500;font:inherit;cursor:pointer}'
                + '[data-theme="dark"] .tf-sem-rede{background:#3a2f06;border-color:#8a7420;color:#ffe9b8}'
                + '[data-theme="dark"] .tf-sem-rede button{background:#1e293b;border-color:#8a7420;color:#ffe9b8}';
            document.head.appendChild(estilo);
            aviso = document.createElement('div');
            aviso.className = 'tf-sem-rede';
            aviso.setAttribute('role', 'status');
            aviso.appendChild(document.createElement('span'));
            var botao = document.createElement('button');
            botao.type = 'button';
            botao.addEventListener('click', function () { location.reload(); });
            aviso.appendChild(botao);
            principal.insertBefore(aviso, principal.firstChild);
        }
        escrever(EN ? 'No connection: showing the data saved on this device ' + quandoFoi(window.tfCopiaUsada) + '.'
            : 'Sem ligação: a mostrar os dados guardados neste dispositivo ' + quandoFoi(window.tfCopiaUsada) + '.',
            EN ? 'Try again' : 'Tentar de novo');
    }

    function escrever(texto, textoBotao) {
        aviso.firstChild.textContent = texto;
        aviso.lastChild.textContent = textoBotao;
    }

    avisar();
    document.addEventListener('dadosDaCopia', avisar);
    window.addEventListener('online', function () {
        if (aviso) escrever(EN ? 'You are back online.' : 'Já há ligação à internet.', EN ? 'Refresh' : 'Atualizar');
    });

    // ----- 2. Service worker -----

    if (!('serviceWorker' in navigator) || !('caches' in window)) return;
    navigator.serviceWorker.register('/sw.js').catch(function () { /* browser que não o permite: fica tudo como sem ele */ });

    // ----- 3. Guardar a página -----

    var CHAVE = location.origin + location.pathname.replace(/\.html$/, '');

    function ficheirosDaPagina() {
        var lista = {};
        performance.getEntriesByType('resource').forEach(function (r) {
            var u;
            try { u = new URL(r.name); } catch (e) { return; }
            var doSite = u.origin === location.origin && /\.(js|css|html|webp|png|svg|ico|webmanifest)$/.test(u.pathname);
            if (doSite || BIBLIOTECAS.indexOf(u.hostname) >= 0) lista[u.origin + u.pathname] = true;
        });
        return Object.keys(lista);
    }

    // O ficheiro acabou de ser carregado: o fetch vem da cache do browser, sem novo download
    function guardar(cache, endereco, chave, titulo) {
        return fetch(endereco).then(function (r) {
            // Com X-Guardado-Em já vem da cópia (sem rede): não se volta a guardar com a data de hoje
            if (!r.ok || r.headers.get('X-Guardado-Em')) throw new Error('sem cópia nova: ' + endereco);
            return r.blob().then(function (corpo) {
                var h = {
                    'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream',
                    'X-Guardado-Em': new Date().toISOString()
                };
                if (titulo) h['X-Titulo'] = encodeURIComponent(titulo);
                return cache.put(chave, new Response(corpo, { headers: h }));
            });
        });
    }

    function idade(copia) {
        var t = copia ? Date.parse(copia.headers.get('X-Guardado-Em')) : NaN;
        return isNaN(t) ? Infinity : Date.now() - t;
    }

    function apagarAntigas(cache) {
        return cache.keys().then(function (chaves) {
            return Promise.all(chaves.map(function (c) {
                return cache.match(c).then(function (copia) { if (idade(copia) > VALIDADE_MS) return cache.delete(c); });
            }));
        });
    }

    function guardarPagina() {
        if (window.tfCopiaUsada || navigator.onLine === false) return;
        var titulo = document.querySelector('.breadcrumb [aria-current="page"]');
        titulo = ((titulo && titulo.textContent) || document.title.split('|')[0]).trim();
        navigator.serviceWorker.getRegistration().then(function (registo) {
            if (!registo) throw new Error('sem service worker, a cópia não servia para nada');
            return caches.open(CACHE_PAGINAS);
        }).then(function (cache) {
            return cache.match(CHAVE).then(function (ja) {
                if (idade(ja) < DE_NOVO_MS) return;
                // A página fica para o fim: só aparece como guardada quando tem tudo o que precisa
                return Promise.all(ficheirosDaPagina().map(function (f) { return guardar(cache, f, f); }))
                    .then(function () { return guardar(cache, location.pathname, CHAVE, titulo); })
                    .then(function () { return apagarAntigas(cache); });
            });
        }).catch(function () { /* falhou um ficheiro ou não há espaço: tenta-se na visita seguinte */ });
    }

    // Só depois de a página assentar: o menu, o rodapé e o glossário chegam a seguir ao load
    setTimeout(function () {
        if ('requestIdleCallback' in window) requestIdleCallback(guardarPagina, { timeout: 4000 });
        else guardarPagina();
    }, 3000);
})();
