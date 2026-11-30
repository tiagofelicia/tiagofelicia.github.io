/* =====================================================================
 * barra-periodo.js — uma barra fixa e compacta, no topo do ecrã, com o dia
 * ou o período escolhido, para mudar as datas sem voltar ao topo da página.
 *
 * Aparece quando os controlos da página saem do ecrã (para cima) e desaparece
 * quando voltam. Não repete a lógica de nenhuma página: os botões da barra
 * carregam nos botões da própria página, e a barra lê deles o estado.
 * É fixa (position: fixed) e entra por cima do conteúdo: não empurra nada
 * (sem saltos de layout).
 *
 * Uso: no elemento dos controlos (o que, ao sair do ecrã, faz aparecer a barra),
 *   data-barra-periodo
 * e, conforme a página:
 *   data-bp-rotulo="#id"      o texto a mostrar: um <input type="date"> (dd/mm/aaaa), type="month"
 *                             (mm/aaaa), outro <input> (o valor), um <select> (a opção escolhida) ou
 *                             outro elemento (o texto); com vários seletores separados por vírgulas,
 *                             junta os visíveis (ex.: o dia, ou o ano e a semana). Num controlo,
 *                             data-bp-prefixo="Semana |Week " põe um texto antes do valor (pt|en)
 *   data-bp-junta=" – "       o separador entre duas datas seguidas do rótulo (ex.: início e fim);
 *                             com ele, se nenhuma estiver visível (datas escondidas fora do
 *                             «Personalizado»), mostra-as todas
 *   data-bp-ant="seletor"     o botão do dia (ou período) anterior; com vários seletores (ex.: as
 *                             setas do dia, da semana e do mês), conta o que estiver visível
 *   data-bp-seg="seletor"     o do seguinte
 *   data-bp-hoje="seletor"    o de «Hoje» (ou «Mais recente»; texto curto em data-bp-curto)
 *   data-bp-escolhas="sel."   botões de escolha (ex.: os períodos) ou botões de opção (rádios):
 *                             viram uma lista; o escolhido tem a classe .active (ou aria-pressed,
 *                             aria-selected, checked); um com data-bp-abre (ex.: «Personalizado»)
 *                             leva de volta aos controlos; texto curto em data-bp-curto
 *   data-bp-alternar="sel."   botões de alternância (ex.: o fuso horário), com o texto
 *                             curto em data-bp-curto
 *   data-bp-lista="#select"   uma lista (<select>) da página, repetida na barra (ex.: o dia)
 * Tocar no rótulo leva de volta aos controlos completos. Os textos da barra seguem a
 * língua da página (<html lang>): português ou inglês.
 *
 * Incluir no fim da página: <script src="/barra-periodo.js" defer></script>
 * ===================================================================== */
(function () {
    'use strict';

    const CSS = `
.barra-periodo { position: fixed; left: 0; right: 0; top: 0; z-index: 990; display: flex; justify-content: center;
  pointer-events: none; transform: translateY(-120%); transition: transform .18s ease-out, visibility 0s linear .18s; visibility: hidden; }
.barra-periodo.visivel { transform: translateY(0); visibility: visible; transition: transform .18s ease-out, visibility 0s; }
.barra-periodo .bp-caixa { pointer-events: auto; display: flex; align-items: center; gap: 6px; max-width: min(760px, calc(100% - 16px));
  margin-top: 6px; padding: 5px 8px; background: rgba(255, 255, 255, .97); border: 1px solid #cbd5e1; border-radius: 10px;
  box-shadow: 0 4px 14px rgba(15, 23, 42, .14); font-size: 14px; color: #1e293b; box-sizing: border-box; }
.barra-periodo button, .barra-periodo select { font: inherit; font-size: 13px; color: #1e293b; background: #fff; border: 1px solid #cbd5e1;
  border-radius: 6px; padding: 5px 9px; cursor: pointer; min-width: 0; min-height: 32px; line-height: 1.2; white-space: nowrap; }
.barra-periodo button:hover:not(:disabled), .barra-periodo select:hover { background: #f1f5f9; }
.barra-periodo button:disabled { opacity: .4; cursor: default; }
.barra-periodo .bp-seta { padding: 5px 10px; font-weight: 700; }
.barra-periodo .bp-rotulo { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  border-color: transparent; background: transparent; font-weight: 600; padding: 5px 4px; }
.barra-periodo .bp-rotulo.bp-so-icone { flex: none; padding: 5px 6px; }
.barra-periodo .bp-rotulo:hover { background: #f1f5f9; }
.barra-periodo .bp-rotulo .bp-icone { margin-right: 4px; }
.barra-periodo .bp-rotulo.bp-so-icone .bp-icone { margin-right: 0; }
.barra-periodo .bp-grupo { display: inline-flex; border: 1px solid #cbd5e1; border-radius: 6px; overflow: hidden; flex: none; }
.barra-periodo .bp-grupo button { border: none; border-radius: 0; padding: 5px 8px; }
.barra-periodo .bp-grupo button + button { border-left: 1px solid #cbd5e1; }
.barra-periodo .bp-grupo button.active { background: #0369a1; color: #fff; font-weight: 600; }
.barra-periodo select { max-width: 150px; flex: none; }
.barra-periodo select.bp-lista-pagina { max-width: 230px; flex: 1 1 auto; }
@media (max-width: 480px) {
  .barra-periodo .bp-caixa { gap: 4px; padding: 4px 6px; margin-top: 4px; }
  .barra-periodo .bp-rotulo:not(.bp-so-icone) .bp-icone { display: none; }
  .barra-periodo select { max-width: 120px; }
  .barra-periodo select.bp-lista-pagina { max-width: 200px; }
}
[data-theme="dark"] .barra-periodo .bp-caixa { background: rgba(15, 23, 42, .97); border-color: #475569; color: #e2e8f0; box-shadow: 0 4px 14px rgba(0, 0, 0, .45); }
[data-theme="dark"] .barra-periodo button, [data-theme="dark"] .barra-periodo select { background: #1e293b; color: #e2e8f0; border-color: #475569; }
[data-theme="dark"] .barra-periodo .bp-rotulo { background: transparent; border-color: transparent; }
[data-theme="dark"] .barra-periodo button:hover:not(:disabled), [data-theme="dark"] .barra-periodo select:hover,
[data-theme="dark"] .barra-periodo .bp-rotulo:hover { background: #334155; }
[data-theme="dark"] .barra-periodo .bp-grupo { border-color: #475569; }
[data-theme="dark"] .barra-periodo .bp-grupo button + button { border-left-color: #475569; }
[data-theme="dark"] .barra-periodo .bp-grupo button.active { background: #0369a1; color: #fff; }
@media print { .barra-periodo { display: none !important; } }
@media (prefers-reduced-motion: reduce) { .barra-periodo, .barra-periodo.visivel { transition: none; } }
`;

    // Os textos da própria barra, na língua da página
    const TEXTOS = {
        pt: { barra: 'Dia ou período', periodo: 'Período', anterior: 'Anterior', seguinte: 'Seguinte', hoje: 'Hoje',
              mudar: 'Mudar as datas nos controlos completos', escolher: 'Escolher as datas' },
        en: { barra: 'Day or period', periodo: 'Period', anterior: 'Previous', seguinte: 'Next', hoje: 'Today',
              mudar: 'Change the dates in the full controls', escolher: 'Choose the dates' }
    };
    const ingles = () => (document.documentElement.lang || '').toLowerCase().startsWith('en');
    const T = k => TEXTOS[ingles() ? 'en' : 'pt'][k];

    function iniciar() {
        const alvo = document.querySelector('[data-barra-periodo]');
        if (!alvo || !('IntersectionObserver' in window)) return;
        const d = alvo.dataset;
        const um = s => { try { return s ? document.querySelector(s) : null; } catch (_) { return null; } };
        const todos = s => { try { return s ? [...document.querySelectorAll(s)] : []; } catch (_) { return []; } };
        // Um controlo escondido (ele ou um pai com hidden ou display: none) não conta
        const visivelNaPagina = el => !el.closest('[hidden]') && el.getClientRects().length > 0;
        // Com vários seletores (ex.: as setas do dia, da semana e do mês), o que estiver visível
        const atual = lista => lista.find(visivelNaPagina) || lista[0] || null;
        const ativo = el => el.classList.contains('active') || el.getAttribute('aria-pressed') === 'true'
            || el.getAttribute('aria-selected') === 'true' || el.checked === true;
        // O nome de um botão (ou, num botão de opção, o da sua <label>); data-bp-curto manda
        const nome = el => (el.getAttribute('data-bp-curto')
            || (el.tagName === 'INPUT' && el.labels && el.labels[0] ? el.labels[0].textContent : el.textContent) || '')
            .replace(/\s+/g, ' ').trim();

        const estilo = document.createElement('style');
        estilo.textContent = CSS;
        document.head.appendChild(estilo);

        const barra = document.createElement('div');
        barra.className = 'barra-periodo';
        barra.setAttribute('aria-hidden', 'true');
        barra.inert = true;
        const caixa = document.createElement('div');
        caixa.className = 'bp-caixa';
        caixa.setAttribute('role', 'toolbar');
        barra.appendChild(caixa);

        const botao = (cls, texto) => {
            const b = document.createElement('button');
            b.type = 'button';
            if (cls) b.className = cls;
            b.textContent = texto;
            return b;
        };
        const titulo = (b, t) => { b.title = t; b.setAttribute('aria-label', t); };
        // Leva de volta aos controlos completos (com o menu fixo do telemóvel em conta)
        function irParaControlos() {
            const y = alvo.getBoundingClientRect().top + window.scrollY - topoLivre() - 12;
            window.scrollTo({ top: Math.max(0, y), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
            const foco = alvo.querySelector('input, select, button');
            if (foco) setTimeout(() => foco.focus({ preventScroll: true }), 400);
        }
        // Carrega no botão da página e volta a ler o estado (a página pode demorar a redesenhar)
        function voltarALer() { [0, 150, 600, 1500].forEach(t => setTimeout(sincronizar, t)); }
        function carregar(original) {
            if (!original || original.disabled) return;
            original.click();
            voltarALer();
        }

        const antes = todos(d.bpAnt), depois = todos(d.bpSeg), hojes = todos(d.bpHoje), rotulos = todos(d.bpRotulo);
        const escolhas = todos(d.bpEscolhas), alternar = todos(d.bpAlternar), listaPagina = um(d.bpLista);
        const juntar = d.bpJunta;
        let bAnt = null, bSeg = null, bHoje = null, lista = null, bLista = null;
        const grupoAlt = [];

        if (antes.length) { bAnt = botao('bp-seta', '‹'); bAnt.addEventListener('click', () => carregar(atual(antes))); caixa.appendChild(bAnt); }
        const bRotulo = botao('bp-rotulo' + (rotulos.length ? '' : ' bp-so-icone'), '');
        bRotulo.addEventListener('click', irParaControlos);
        caixa.appendChild(bRotulo);
        if (listaPagina) {
            bLista = document.createElement('select');
            bLista.className = 'bp-lista-pagina';
            bLista.addEventListener('change', () => {
                listaPagina.value = bLista.value;
                listaPagina.dispatchEvent(new Event('input', { bubbles: true }));
                listaPagina.dispatchEvent(new Event('change', { bubbles: true }));
                voltarALer();
            });
            caixa.appendChild(bLista);
        }
        if (depois.length) { bSeg = botao('bp-seta', '›'); bSeg.addEventListener('click', () => carregar(atual(depois))); caixa.appendChild(bSeg); }
        if (hojes.length) { bHoje = botao('', ''); bHoje.addEventListener('click', () => carregar(atual(hojes))); caixa.appendChild(bHoje); }
        if (escolhas.length) {
            lista = document.createElement('select');
            escolhas.forEach((b, i) => {
                const o = document.createElement('option');
                o.value = String(i);
                lista.appendChild(o);
            });
            lista.addEventListener('change', () => {
                const b = escolhas[+lista.value];
                carregar(b);
                if (b && b.hasAttribute('data-bp-abre')) irParaControlos();
            });
            caixa.appendChild(lista);
        }
        if (alternar.length) {
            const g = document.createElement('div');
            g.className = 'bp-grupo';
            g.setAttribute('role', 'group');
            alternar.forEach(orig => {
                const b = botao('', '');
                b.addEventListener('click', () => carregar(orig));
                grupoAlt.push([b, orig]);
                g.appendChild(b);
            });
            caixa.appendChild(g);
        }
        document.body.appendChild(barra);

        // --- Estado: lido dos controlos da página ---
        function textoDe(el) {
            const pre = (el.getAttribute('data-bp-prefixo') || '').split('|');
            const prefixo = pre.length > 1 && ingles() ? pre[1] : pre[0];
            let t;
            if (el.tagName === 'INPUT') {
                const v = el.value;
                if (el.type === 'date') t = /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : '';
                else if (el.type === 'month') t = /^\d{4}-\d{2}$/.test(v) ? `${v.slice(5, 7)}/${v.slice(0, 4)}` : '';
                else t = (v || '').trim();
            } else if (el.tagName === 'SELECT') t = el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '';
            else t = (el.textContent || '').replace(/\s+/g, ' ').trim();
            return t ? prefixo + t : '';
        }
        const eData = el => el.tagName === 'INPUT' && (el.type === 'date' || el.type === 'month');
        function textoRotulo() {
            const vis = rotulos.filter(visivelNaPagina);
            const usar = vis.length ? vis : (juntar !== undefined ? rotulos : rotulos.slice(0, 1));
            let partes = usar.map(el => ({ t: textoDe(el), data: eData(el) })).filter(p => p.t);
            // Um período de um só dia (início = fim) mostra a data uma vez
            if (juntar !== undefined && partes.length === 2 && partes[0].data && partes[1].data && partes[0].t === partes[1].t) partes = partes.slice(0, 1);
            // No mesmo ano, a primeira data sem o ano (01/11 – 29/11/2026): cabe no telemóvel
            if (juntar !== undefined && partes.length === 2 && /^\d{2}\/\d{2}\/\d{4}$/.test(partes[0].t) && /^\d{2}\/\d{2}\/\d{4}$/.test(partes[1].t)
                && partes[0].t.slice(6) === partes[1].t.slice(6)) partes[0] = Object.assign({}, partes[0], { t: partes[0].t.slice(0, 5) });
            // O separador só entre duas datas seguidas (início e fim); o resto com um espaço
            return partes.map((p, i) => (i ? (juntar !== undefined && p.data && partes[i - 1].data ? juntar : ' ') : '') + p.t).join('');
        }
        function sincronizar() {
            caixa.setAttribute('aria-label', T('barra'));
            const t = rotulos.length ? textoRotulo() : '';
            bRotulo.innerHTML = '';
            const ic = document.createElement('span');
            ic.className = 'bp-icone';
            ic.textContent = '📅';
            ic.setAttribute('aria-hidden', 'true');
            bRotulo.appendChild(ic);
            if (rotulos.length) bRotulo.appendChild(document.createTextNode(t || T('escolher')));
            titulo(bRotulo, t ? `${t} — ${T('mudar')}` : T('mudar'));
            const espelho = (b, o, texto) => {
                if (!b) return;
                if (!o) { b.hidden = true; return; }
                b.disabled = !!o.disabled;
                b.hidden = o.hidden || getComputedStyle(o).display === 'none' || !visivelNaPagina(o);
                titulo(b, o.getAttribute('aria-label') || o.title || texto);
            };
            espelho(bAnt, atual(antes), T('anterior'));
            espelho(bSeg, atual(depois), T('seguinte'));
            if (bHoje) {
                const h = atual(hojes);
                espelho(bHoje, h, T('hoje'));
                if (h) bHoje.textContent = h.getAttribute('data-bp-curto') || (h.textContent || '').trim() || T('hoje');
            }
            if (bLista) {
                // As opções da lista da página (podem chegar depois, com os dados)
                const opts = [...listaPagina.options].map(o => [o.value, o.text]);
                const atuais = [...bLista.options].map(o => [o.value, o.text]);
                if (JSON.stringify(opts) !== JSON.stringify(atuais)) {
                    bLista.innerHTML = '';
                    opts.forEach(([v, tx]) => { const o = document.createElement('option'); o.value = v; o.textContent = tx; bLista.appendChild(o); });
                }
                bLista.value = listaPagina.value;
                const rot = listaPagina.labels && listaPagina.labels[0] ? listaPagina.labels[0].textContent.trim() : '';
                bLista.setAttribute('aria-label', listaPagina.getAttribute('aria-label') || rot || T('periodo'));
            }
            if (lista) {
                lista.setAttribute('aria-label', T('periodo'));
                escolhas.forEach((b, i) => { if (lista.options[i]) lista.options[i].textContent = nome(b); });
                const i = escolhas.findIndex(ativo);
                lista.value = String(i >= 0 ? i : 0);
                lista.classList.toggle('bp-sem-escolha', i < 0);
            }
            grupoAlt.forEach(([b, o]) => {
                const sim = ativo(o);
                b.textContent = nome(o);
                if (o.title) b.title = o.title;
                b.classList.toggle('active', sim);
                b.setAttribute('aria-pressed', sim ? 'true' : 'false');
            });
        }
        let pendente = null;
        const agendar = () => { if (!pendente) pendente = setTimeout(() => { pendente = null; sincronizar(); }, 60); };
        new MutationObserver(agendar).observe(alvo.closest('main') || document.body, { subtree: true, childList: true, characterData: true,
            attributes: true, attributeFilter: ['class', 'disabled', 'aria-pressed', 'aria-selected', 'hidden'] });
        document.addEventListener('change', agendar, true);
        // Mudar de modo (dia, semana, período) mostra e esconde controlos sem mexer nas classes
        document.addEventListener('click', () => setTimeout(agendar, 0), true);
        rotulos.forEach(el => el.addEventListener('input', agendar));

        // --- Quando aparece: os controlos saíram do ecrã por cima ---
        // O topo livre: no telemóvel o menu do site fica fixo no topo e a barra fica logo por baixo dele.
        function topoLivre() {
            let fundo = 0;
            document.querySelectorAll('nav, header, #menu-placeholder > *').forEach(el => {
                if (barra.contains(el)) return;
                const cs = getComputedStyle(el);
                if (cs.position !== 'sticky' && cs.position !== 'fixed') return;
                const r = el.getBoundingClientRect();
                if (r.top <= 1 && r.bottom > 0 && r.bottom < window.innerHeight / 3) fundo = Math.max(fundo, r.bottom);
            });
            return fundo;
        }
        let visivel = false;
        function mostrar(sim) {
            if (sim === visivel) return;
            visivel = sim;
            if (sim) { barra.style.top = topoLivre() + 'px'; sincronizar(); }
            barra.classList.toggle('visivel', sim);
            barra.setAttribute('aria-hidden', sim ? 'false' : 'true');
            barra.inert = !sim;
        }
        // Os controlos contam como fora do ecrã logo que ficam escondidos atrás do menu fixo
        const margem = Math.round(topoLivre());
        new IntersectionObserver(entradas => {
            const e = entradas[entradas.length - 1];
            // Os controlos ainda escondidos (ex.: à espera dos dados) não têm tamanho: não contam como fora do ecrã
            mostrar(!e.isIntersecting && e.boundingClientRect.height > 0 && e.boundingClientRect.bottom < margem + 1);
        }, { threshold: 0, rootMargin: `-${margem}px 0px 0px 0px` }).observe(alvo);
        window.addEventListener('resize', () => { if (visivel) barra.style.top = topoLivre() + 'px'; }, { passive: true });
        sincronizar();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
    else iniciar();
})();
