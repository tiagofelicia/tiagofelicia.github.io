// Service worker do site.
//
// Só entra em ação quando a rede falha. Com rede, as páginas e os ficheiros vêm sempre do
// site, na versão atual: nada é servido de uma cópia. Sem rede, abre a última cópia guardada
// neste dispositivo das páginas que a pedem (<script src="/dados.js" data-copia-local>) e,
// para as outras, uma página a dizer que não há ligação.
//
// Quem guarda as cópias não é este ficheiro:
//   copia-local.js   a página e os ficheiros de que precisa   → tf-copia-paginas
//   dados.js         os dados que a página leu                → tf-copia-dados
//
// PARA O DESLIGAR: pôr LIGADO = false e publicar só este ficheiro. Na visita seguinte, cada
// browser apaga as cópias e fica sem service worker (o copia-local.js volta a registá-lo, mas
// ele anula-se a si próprio, e sem ele as páginas deixam de ser guardadas). O dados.js continua a
// guardar os dados: para parar também isso, tirar o data-copia-local das páginas.

const LIGADO = true;

const CACHE_PAGINAS = 'tf-copia-paginas';
const CACHES_DO_SITE = /^(tf-copia-|europe-prices-)/;      // as «europe-prices-» são do service worker antigo
const BIBLIOTECAS = new Set(['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'unpkg.com', 'cdn.sheetjs.com']);
const ESPERA_MS = 8000;       // com a rede muito lenta, ao fim disto abre-se a cópia (se houver)
const DEPOIS_DA_FALHA_MS = 60000;

// Quando é que a última página não chegou da rede. O browser pode dizer que está ligado sem haver
// internet (rede sem dados, Wi-Fi à espera de início de sessão): aí os ficheiros da página também
// têm de vir da cópia. Fica só em memória; chega, porque a página e os ficheiros são pedidos juntos.
let ultimaFalha = 0;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => event.waitUntil(ativar()));

async function ativar() {
    const nomes = (await caches.keys()).filter((n) => CACHES_DO_SITE.test(n) && (!LIGADO || !n.startsWith('tf-copia-')));
    await Promise.all(nomes.map((n) => caches.delete(n)));
    if (!LIGADO) {
        await self.registration.unregister();
        return;
    }
    // O pedido da página sai logo, sem esperar que o service worker arranque
    if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
    await self.clients.claim();
}

self.addEventListener('fetch', (event) => {
    const pedido = event.request;
    if (!LIGADO || pedido.method !== 'GET') return;

    if (pedido.mode === 'navigate') {
        event.respondWith(abrirPagina(event));
        return;
    }

    // Com rede, os ficheiros vão diretos à rede, sem passar por aqui
    if (self.navigator.onLine && Date.now() - ultimaFalha > DEPOIS_DA_FALHA_MS) return;
    const url = new URL(pedido.url);
    if (url.origin === self.location.origin || BIBLIOTECAS.has(url.hostname)) {
        event.respondWith(daCopiaOuDaRede(pedido));
    }
});

async function abrirPagina(event) {
    const rede = (async () => (await event.preloadResponse) || fetch(event.request))();
    event.waitUntil(rede.catch(() => {}));     // se a cópia for usada, o pedido acaba na mesma, sem erro por tratar
    try {
        const resposta = await Promise.race([rede, new Promise((r) => setTimeout(r, ESPERA_MS))]);
        if (resposta) {
            ultimaFalha = 0;
            return resposta;
        }
    } catch (e) { /* sem rede */ }

    const copia = await copiaDaPagina(event.request.url);
    if (copia) {
        ultimaFalha = Date.now();
        return copia;
    }
    // Sem cópia, espera-se pela rede o tempo que for preciso
    try {
        return await rede;
    } catch (e) {
        ultimaFalha = Date.now();
        return paginaSemRede();
    }
}

// As páginas guardam-se pelo caminho: sem ?parâmetros e sem .html
async function copiaDaPagina(endereco) {
    try {
        const url = new URL(endereco);
        const cache = await caches.open(CACHE_PAGINAS);
        return await cache.match(url.origin + url.pathname.replace(/\.html$/, ''));
    } catch (e) {
        return undefined;
    }
}

async function daCopiaOuDaRede(pedido) {
    let copia;
    try {
        const cache = await caches.open(CACHE_PAGINAS);
        copia = await cache.match(pedido.url, { ignoreSearch: true });
    } catch (e) { /* segue para a rede */ }
    return copia || fetch(pedido);
}

// ---- Página sem rede ----

const escapar = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function paginasGuardadas() {
    const lista = [];
    try {
        const cache = await caches.open(CACHE_PAGINAS);
        for (const pedido of await cache.keys()) {
            // Só as páginas têm X-Titulo; os ficheiros de que precisam não
            const titulo = (await cache.match(pedido)).headers.get('X-Titulo');
            if (titulo) lista.push({ caminho: new URL(pedido.url).pathname, titulo: decodeURIComponent(titulo) });
        }
    } catch (e) { /* sem lista */ }
    return lista.sort((a, b) => a.titulo.localeCompare(b.titulo, 'pt'));
}

async function paginaSemRede() {
    const guardadas = await paginasGuardadas();
    const lista = guardadas.length
        ? `<p>Estas páginas ficaram guardadas neste dispositivo, com os últimos dados que viu:</p>
           <ul>${guardadas.map((p) => `<li><a href="${escapar(p.caminho)}">${escapar(p.titulo)}</a></li>`).join('')}</ul>`
        : '';
    const html = `<!DOCTYPE html>
<html lang="pt-PT">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<title>Sem ligação à internet | Tiago Felícia</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; line-height: 1.5; background: #f4f4f4; color: #2c3e50; }
  main { max-width: 34rem; margin: 12vh auto 0; padding: 0 1.25rem; }
  h1 { font-size: 1.5rem; margin: 0 0 .5rem; }
  ul { padding: 0; list-style: none; }
  li a { display: block; margin: .5rem 0; padding: .75rem 1rem; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; color: #0b57a4; text-decoration: none; }
  button { margin-top: .5rem; padding: .65rem 1.25rem; border: 0; border-radius: 8px; background: #2c3e50; color: #fff; font: inherit; cursor: pointer; }
  a:focus-visible, button:focus-visible { outline: 3px solid #0b57a4; outline-offset: 2px; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f172a; color: #e2e8f0; }
    li a { background: #1e293b; border-color: #475569; color: #8ec5ff; }
    button { background: #334155; }
  }
</style>
</head>
<body>
<main>
  <h1>Sem ligação à internet</h1>
  <p>Não foi possível abrir esta página.</p>
  ${lista}
  <button type="button" onclick="location.reload()">Tentar de novo</button>
</main>
<script>addEventListener('online', () => location.reload());</script>
</body>
</html>`;
    return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
