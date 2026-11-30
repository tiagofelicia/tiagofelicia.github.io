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
 *   data-bp-rotulo="#id"      o texto a mostrar: um <input type="date"> (dd/mm/aaaa),
 *                             um <select> (a opção escolhida) ou outro elemento (o texto);
 *                             com vários seletores separados por vírgulas, junta os visíveis
 *                             (ex.: o dia, ou o ano e a semana)
 *   data-bp-ant="seletor"     o botão do dia (ou período) anterior
 *   data-bp-seg="seletor"     o do seguinte
 *   data-bp-hoje="seletor"    o de «Hoje» (ou «Mais recente»; texto curto em data-bp-curto)
 *   data-bp-escolhas="sel."   botões de escolha (ex.: os períodos): viram uma lista;
 *                             o escolhido tem a classe .active; um com data-bp-abre
 *                             (ex.: «Personalizado») leva de volta aos controlos
 *   data-bp-alternar="sel."   botões de alternância (ex.: o fuso horário), com o texto
 *                             curto em data-bp-curto
 * Tocar no rótulo leva de volta aos controlos completos.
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
.barra-periodo .bp-rotulo:hover { background: #f1f5f9; }
.barra-periodo .bp-rotulo .bp-icone { margin-right: 4px; }
.barra-periodo .bp-grupo { display: inline-flex; border: 1px solid #cbd5e1; border-radius: 6px; overflow: hidden; flex: none; }
.barra-periodo .bp-grupo button { border: none; border-radius: 0; padding: 5px 8px; }
.barra-periodo .bp-grupo button + button { border-left: 1px solid #cbd5e1; }
.barra-periodo .bp-grupo button.active { background: #0369a1; color: #fff; font-weight: 600; }
.barra-periodo select { max-width: 150px; flex: none; }
@media (max-width: 480px) {
  .barra-periodo .bp-caixa { gap: 4px; padding: 4px 6px; margin-top: 4px; }
  .barra-periodo .bp-icone { display: none; }
  .barra-periodo select { max-width: 120px; }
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

    function iniciar() {
        const alvo = document.querySelector('[data-barra-periodo]');
        if (!alvo || !('IntersectionObserver' in window)) return;
        const d = alvo.dataset;
        const um = s => { try { return s ? document.querySelector(s) : null; } catch (_) { return null; } };
        const todos = s => { try { return s ? [...document.querySelectorAll(s)] : []; } catch (_) { return []; } };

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
        caixa.setAttribute('aria-label', 'Dia ou período');
        barra.appendChild(caixa);

        const botao = (cls, texto, titulo) => {
            const b = document.createElement('button');
            b.type = 'button';
            if (cls) b.className = cls;
            b.textContent = texto;
            if (titulo) { b.title = titulo; b.setAttribute('aria-label', titulo); }
            return b;
        };
        // Leva de volta aos controlos completos (com o menu fixo do telemóvel em conta)
        function irParaControlos() {
            const y = alvo.getBoundingClientRect().top + window.scrollY - topoLivre() - 12;
            window.scrollTo({ top: Math.max(0, y), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
            const foco = alvo.querySelector('input, select, button');
            if (foco) setTimeout(() => foco.focus({ preventScroll: true }), 400);
        }
        // Carrega no botão da página e volta a ler o estado (a página pode demorar a redesenhar)
        function carregar(original) {
            if (!original || original.disabled) return;
            original.click();
            [0, 150, 600, 1500].forEach(t => setTimeout(sincronizar, t));
        }

        const ant = um(d.bpAnt), seg = um(d.bpSeg), hoje = um(d.bpHoje), rotulos = todos(d.bpRotulo);
        const escolhas = todos(d.bpEscolhas), alternar = todos(d.bpAlternar);
        let bAnt = null, bSeg = null, bHoje = null, lista = null;
        const grupoAlt = [];

        if (ant) { bAnt = botao('bp-seta', '‹', ant.getAttribute('aria-label') || ant.title || 'Anterior'); bAnt.addEventListener('click', () => carregar(ant)); caixa.appendChild(bAnt); }
        const bRotulo = botao('bp-rotulo', '', 'Mudar as datas nos controlos completos');
        bRotulo.addEventListener('click', irParaControlos);
        caixa.appendChild(bRotulo);
        if (seg) { bSeg = botao('bp-seta', '›', seg.getAttribute('aria-label') || seg.title || 'Seguinte'); bSeg.addEventListener('click', () => carregar(seg)); caixa.appendChild(bSeg); }
        if (hoje) { bHoje = botao('', hoje.getAttribute('data-bp-curto') || (hoje.textContent || 'Hoje').trim(), hoje.title || ''); bHoje.addEventListener('click', () => carregar(hoje)); caixa.appendChild(bHoje); }
        if (escolhas.length) {
            lista = document.createElement('select');
            lista.setAttribute('aria-label', 'Período');
            escolhas.forEach((b, i) => {
                const o = document.createElement('option');
                o.value = String(i);
                o.textContent = (b.textContent || '').replace(/\s+/g, ' ').trim();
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
                const b = botao('', orig.getAttribute('data-bp-curto') || (orig.textContent || '').trim(), orig.title || '');
                b.addEventListener('click', () => carregar(orig));
                grupoAlt.push([b, orig]);
                g.appendChild(b);
            });
            caixa.appendChild(g);
        }
        document.body.appendChild(barra);

        // --- Estado: lido dos controlos da página ---
        // Um controlo escondido (ele ou um pai com hidden ou display: none) não conta
        const visivelNaPagina = el => !el.closest('[hidden]') && el.getClientRects().length > 0;
        function textoDe(el) {
            if (el.tagName === 'INPUT' && el.type === 'date') {
                const v = el.value;
                return /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : '';
            }
            if (el.tagName === 'SELECT') return el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '';
            return (el.textContent || '').replace(/\s+/g, ' ').trim();
        }
        function textoRotulo() {
            const vis = rotulos.filter(visivelNaPagina);
            return (vis.length ? vis : rotulos.slice(0, 1)).map(textoDe).filter(Boolean).join(' ');
        }
        function sincronizar() {
            const t = textoRotulo();
            bRotulo.innerHTML = '';
            const ic = document.createElement('span');
            ic.className = 'bp-icone';
            ic.textContent = '📅';
            ic.setAttribute('aria-hidden', 'true');
            bRotulo.appendChild(ic);
            bRotulo.appendChild(document.createTextNode(t || 'Escolher as datas'));
            bRotulo.title = t ? `${t} — mudar as datas nos controlos completos` : 'Mudar as datas nos controlos completos';
            const espelho = (b, o) => { if (b && o) { b.disabled = !!o.disabled; b.hidden = o.hidden || getComputedStyle(o).display === 'none'; } };
            espelho(bAnt, ant); espelho(bSeg, seg); espelho(bHoje, hoje);
            if (lista) {
                const i = escolhas.findIndex(b => b.classList.contains('active') || b.getAttribute('aria-pressed') === 'true');
                lista.value = String(i >= 0 ? i : 0);
                lista.classList.toggle('bp-sem-escolha', i < 0);
            }
            grupoAlt.forEach(([b, o]) => {
                const ativo = o.classList.contains('active') || o.getAttribute('aria-pressed') === 'true';
                b.classList.toggle('active', ativo);
                b.setAttribute('aria-pressed', ativo ? 'true' : 'false');
            });
        }
        let pendente = null;
        const agendar = () => { if (!pendente) pendente = setTimeout(() => { pendente = null; sincronizar(); }, 60); };
        new MutationObserver(agendar).observe(alvo.closest('main') || document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'disabled', 'aria-pressed', 'hidden'] });
        document.addEventListener('change', agendar, true);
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
