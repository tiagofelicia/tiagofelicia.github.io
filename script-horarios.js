document.addEventListener('DOMContentLoaded', function () {
    // --- VARIÁVEIS GLOBAIS ---
    let dadosEstruturados = {};       // Dados quarto-horários (96 pontos por dia/tarifário/opção)
    let dadosEstruturadosHora = {};   // Dados horários (24 pontos), derivados por média das QH
    let dadosCSVGlobal = "";
    let chartInstance = null; // Guardar referência ao gráfico
    let constantes = {}; // Constantes carregadas da TABELA_CONSTANTES

    // Estado da tabela
    let estadoTabela = {
        dados: [],
        quartisOmie: {},
        quartisPreco: {},
        colunaOrdenada: null,
        direcaoOrdenacao: 1
    };

    // --- HELPERS: data ---
    function getHojeStr() {
        return new Intl.DateTimeFormat('pt-PT', { timeZone: 'Europe/Lisbon', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date());
    }
    function getAmanhaStr() {
        return new Intl.DateTimeFormat('pt-PT', { timeZone: 'Europe/Lisbon', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));
    }
    // Data + hora atuais em Lisboa. hourCycle h23 evita "24" à meia-noite em alguns browsers.
    // horaInverno: Lisboa está em UTC+0 (hora de inverno). No último domingo de outubro a hora
    // 01:00–02:00 passa duas vezes: a 1.ª ainda em hora de verão, a 2.ª já em hora de inverno.
    function getAgoraLisboa() {
        const agora = new Date();
        const partes = new Intl.DateTimeFormat('pt-PT', {
            timeZone: 'Europe/Lisbon', day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        }).formatToParts(agora);
        const val = t => partes.find(p => p.type === t)?.value || '00';
        const hora = parseInt(val('hour'), 10);
        return {
            dia: `${val('day')}/${val('month')}/${val('year')}`,
            hora: hora,
            minuto: parseInt(val('minute'), 10),
            horaInverno: (hora - agora.getUTCHours() + 24) % 24 === 0
        };
    }
    // Etiqueta da 2.ª passagem pela hora que se repete no último domingo de outubro (o CSV
    // marca-a com " (2.ª)", ver SUFIXO_HORA_REPETIDA no atualizar_precos-horarios_csv.py)
    const SUFIXO_REPETIDA = ' (2.ª)';
    const ehRepetida = cat => (cat || '').includes(SUFIXO_REPETIDA);
    // Índice do intervalo em curso. Procura pela etiqueta ("[HH:MM-") para ser
    // robusto em dias de mudança de hora (92/100 pontos); só usa aritmética como recurso.
    function encontrarIndiceAgora(dados, vista, agora) {
        if (!dados || !Array.isArray(dados.categorias)) return -1;
        const hh = String(agora.hora).padStart(2, '0');
        const mm = vista === "horaria" ? '00' : String(Math.floor(agora.minuto / 15) * 15).padStart(2, '0');
        const alvo = `${hh}:${mm}`;
        const iguais = [];
        dados.categorias.forEach((c, i) => { if ((c || '').replace('[', '').split('-')[0] === alvo) iguais.push(i); });
        // Na hora que se repete há duas etiquetas iguais: a 2.ª é a que já está em hora de inverno
        if (iguais.length) return (iguais.length > 1 && agora.horaInverno) ? iguais[iguais.length - 1] : iguais[0];
        const fallback = vista === "horaria" ? agora.hora : (agora.hora * 4) + Math.floor(agora.minuto / 15);
        return (fallback >= 0 && fallback < dados.categorias.length) ? fallback : -1;
    }

    // "20/08/2026" → timestamp, para ordenar dias
    function parseDiaPt(s) {
        const [d, m, y] = (s || '').split('/');
        return new Date(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10)).getTime();
    }

    // "20/08/2026" → "quinta-feira" ('long') ou "qui" ('short')
    function diaDaSemana(diaStr, formato) {
        const t = parseDiaPt(diaStr);
        if (isNaN(t)) return '';
        // parseDiaPt devolve meia-noite local, por isso não há desvio de fuso a corrigir
        return new Date(t).toLocaleDateString('pt-PT', { weekday: formato || 'long' }).replace('.', '');
    }

    // Etiqueta do seletor: "Hoje · qui, 20/08/2026" (o value continua a ser só a data)
    function etiquetaDia(diaStr) {
        let prefixo = '';
        if (diaStr === getHojeStr()) prefixo = 'Hoje · ';
        else if (diaStr === getAmanhaStr()) prefixo = 'Amanhã · ';
        return `${prefixo}${diaDaSemana(diaStr, 'short')}, ${diaStr}`;
    }

    // Data por extenso para títulos: "quinta-feira, 20/08/2026"
    function diaPorExtenso(diaStr) {
        const ds = diaDaSemana(diaStr, 'long');
        return ds ? `${ds}, ${diaStr}` : diaStr;
    }

    // --- HELPERS: vista atual ---
    function getVistaAtual() {
        return document.querySelector('input[name="vista"]:checked')?.value || "quartohoraria";
    }
    function getFonteDadosAtual() {
        return getVistaAtual() === "horaria" ? dadosEstruturadosHora : dadosEstruturados;
    }

    // --- HELPER: formato numérico português (vírgula decimal) ---
    function fmtPt(v, casas) {
        if (v === null || v === undefined || isNaN(v)) return "—";
        return Number(v).toFixed(casas).replace('.', ',');
    }

    // --- HELPER: escapar texto para dentro de um atributo HTML ---
    function escAttr(s) {
        return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // --- HELPERS: localStorage para consumos ---
    function chaveConsumos(vista) {
        return `precosHorariosConsumos:${vista}`;
    }
    function carregarConsumosGravados(vista) {
        try {
            const raw = localStorage.getItem(chaveConsumos(vista));
            return raw ? JSON.parse(raw) : {};
        } catch (e) { return {}; }
    }
    function gravarConsumo(vista, intervalo, valor) {
        try {
            const atual = carregarConsumosGravados(vista);
            if (valor && valor > 0) atual[intervalo] = valor;
            else delete atual[intervalo];
            localStorage.setItem(chaveConsumos(vista), JSON.stringify(atual));
        } catch (e) {}
    }
    function limparConsumosGravados(vista) {
        try { localStorage.removeItem(chaveConsumos(vista)); } catch (e) {}
    }

    // --- DURAÇÃO DA MELHOR JANELA (radios estáticos no HTML) ---
    // Com 7 durações vale a pena não obrigar a reescolher a cada visita: guarda-se a
    // última e aceita-se ?janela= no link (o link manda sobre o que está guardado).
    const JANELAS_VALIDAS = [1, 2, 3, 4, 6, 8];
    const JANELA_PADRAO = 2;
    const CHAVE_JANELA = 'precosHorariosJanela';

    // Tarifário mostrado por omissão (e que deixa o link limpo). Escolhido pelo NOME porque
    // a lista é alfabética e muda quando entram ou saem tarifários; se faltar nesse dia,
    // o mesmo comercializador e, em último caso, a 2.ª posição (o critério antigo).
    const TARIFARIO_PADRAO = 'Coopérnico Único';
    function procurarTarifario(nomes, nome) {
        const porNome = nomes.indexOf(nome);
        if (porNome >= 0) return porNome;
        const marca = nome.split(' ')[0];
        return nomes.findIndex(t => t.split(' ')[0] === marca);
    }
    function indiceTarifarioPadrao(nomes) {
        const i = procurarTarifario(nomes, TARIFARIO_PADRAO);
        return i >= 0 ? i : Math.min(1, nomes.length - 1);
    }

    // --- TARIFÁRIO E OPÇÃO GUARDADOS ---
    // Os últimos que o visitante escolheu nos seletores, para a página abrir logo neles. Guardam-se
    // pelo nome (a posição na lista muda) e só quando a escolha é feita à mão: um link partilhado
    // mostra o tarifário do link sem mexer no que estava guardado.
    const CHAVE_TARIFARIO = 'precosHorariosTarifario';
    // O que estava guardado ao abrir: tal como a duração da janela, é uma preferência pessoal e não
    // suja o link
    let tarifarioGuardadoAoAbrir = null;   // { tarifario, opcao }
    function lerTarifarioGuardado() {
        try {
            const g = JSON.parse(localStorage.getItem(CHAVE_TARIFARIO));
            return (g && typeof g.tarifario === 'string' && g.tarifario) ? { tarifario: g.tarifario, opcao: String(g.opcao || '') } : null;
        } catch (e) { return null; }
    }
    function guardarTarifario() {
        const sel = getSelecao();
        if (!sel || !sel.tarifario) return;
        try { localStorage.setItem(CHAVE_TARIFARIO, JSON.stringify({ tarifario: sel.tarifario, opcao: sel.opcao })); } catch (e) {}
    }
    // Onde a página abre: no tarifário e na opção guardados ou, sem eles, nos de omissão
    function indiceTarifarioInicial(nomes) {
        const i = tarifarioGuardadoAoAbrir ? procurarTarifario(nomes, tarifarioGuardadoAoAbrir.tarifario) : -1;
        return i >= 0 ? i : indiceTarifarioPadrao(nomes);
    }
    function indiceOpcaoInicial(opcoes) {
        return tarifarioGuardadoAoAbrir ? Math.max(0, opcoes.indexOf(tarifarioGuardadoAoAbrir.opcao)) : 0;
    }

    // O estado em parâmetros, para o link do «Partilhar» e do calendário (vazio nos valores de omissão
    // do site). Não serve o da barra de endereço: esse também fica limpo nas preferências guardadas
    // neste browser, e quem recebesse o link abria noutro tarifário.
    let parametrosDoLink = '';

    function janelaValida(v) {
        return JANELAS_VALIDAS.includes(parseInt(v, 10));
    }
    function guardarJanela(horas) {
        try { localStorage.setItem(CHAVE_JANELA, String(horas)); } catch (e) {}
    }
    // Janela que o visitante já tinha guardada ao abrir: é uma preferência pessoal, por isso
    // não obriga a pôr parâmetros no link (senão quem entrasse no URL limpo com outra janela
    // guardada via logo o link passar a ?dia=hoje&tarifario=…&opcao=0&janela=N).
    let janelaGuardadaAoAbrir = null;

    // Corre antes do primeiro desenho, para não redesenhar o gráfico duas vezes
    function reporJanelaGuardada(paramJanela) {
        let guardada = null;
        try { guardada = localStorage.getItem(CHAVE_JANELA); } catch (e) {}
        if (janelaValida(guardada)) janelaGuardadaAoAbrir = parseInt(guardada, 10);
        const v = janelaValida(paramJanela) ? paramJanela : guardada;
        if (!janelaValida(v)) return;
        const radio = document.querySelector(`input[name="janela"][value="${parseInt(v, 10)}"]`);
        if (radio) radio.checked = true;
    }

    // --- MELHOR JANELA POR ENERGIA ---
    // Em vez da duração, a energia a consumir ou a carregar (um carro, uma bateria, um
    // termoacumulador ou outro aparelho) e a potência a que o aparelho a gasta: a duração sai
    // da conta (kWh ÷ kW) e o último intervalo pode ficar só em parte. A forma escolhida, os kWh
    // e os kW ficam guardados, como a duração, e vão no link (?kwh=&kw=).
    const CHAVE_JANELA_ENERGIA = 'precosHorariosJanelaEnergia';
    const ENERGIA_PADRAO = { kwh: 10, kw: 3.7 };
    const KWH_MAX = 500;
    const KW_MAX = 50;
    // O que estava guardado ao abrir: tal como a duração, é uma preferência pessoal e não suja o link
    let energiaGuardadaAoAbrir = null;

    const numCampo = id => parseFloat(String(document.getElementById(id)?.value ?? '').replace(',', '.'));
    const energiaValida = (kwh, kw) => kwh > 0 && kwh <= KWH_MAX && kw > 0 && kw <= KW_MAX;
    function getModoJanela() {
        return document.querySelector('input[name="janelaModo"]:checked')?.value === 'energia' ? 'energia' : 'duracao';
    }
    function getEnergiaJanela() {
        const kwh = numCampo('janelaKwh'), kw = numCampo('janelaKw');
        return energiaValida(kwh, kw) ? { kwh, kw } : null;
    }
    function guardarEnergia() {
        const e = getEnergiaJanela();
        try {
            localStorage.setItem(CHAVE_JANELA_ENERGIA, JSON.stringify({ modo: getModoJanela(), kwh: e ? e.kwh : null, kw: e ? e.kw : null }));
        } catch (err) {}
    }
    // 2,7 h → "2h42"; menos de uma hora → "45 min"
    function fmtDuracao(horas) {
        const min = Math.round(horas * 60);
        return min < 60 ? `${min} min` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
    }
    // 3,70 → "3,7"; 10,00 → "10"
    const fmtNumCurto = v => fmtPt(v, 2).replace(/,?0+$/, '');

    // Os kWh de cada intervalo da janela: kW × duração do intervalo, e o último só na parte que
    // falta. É com eles que se pesa o preço de cada intervalo para escolher o arranque mais barato.
    function planoEnergia(vista) {
        const e = getEnergiaJanela();
        if (!e) return null;
        const slotH = vista === 'horaria' ? 1 : 0.25;
        const horas = e.kwh / e.kw;
        const n = Math.max(1, Math.ceil(horas / slotH - 1e-9));
        const resto = horas / slotH - (n - 1);   // a parte do último intervalo que se usa (0 a 1)
        const pesos = Array.from({ length: n }, (_, k) => e.kw * slotH * (k < n - 1 ? 1 : resto));
        return { kwh: e.kwh, kw: e.kw, horas, pontos: n, pesos, resto, slotMin: slotH * 60 };
    }
    // A hora a que acaba de facto: o início do último intervalo mais a parte dele que se usa
    function fimExato(catUltimo, plano) {
        const [h, m] = inicioIntervalo(catUltimo).split(':').map(x => parseInt(x, 10));
        const t = (h * 60 + m + Math.round(plano.resto * plano.slotMin)) % 1440;
        return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    }
    // Mostra as durações ou os campos da energia, e a duração que sai da conta
    function aplicarModoJanela() {
        const energia = getModoJanela() === 'energia';
        const dur = document.getElementById('janelaDuracoes');
        const ene = document.getElementById('janelaEnergia');
        if (dur) dur.hidden = energia;
        if (ene) ene.hidden = !energia;
        const e = getEnergiaJanela();
        const calc = document.getElementById('janelaDuracaoCalc');
        if (calc) calc.textContent = e ? `≈ ${fmtDuracao(e.kwh / e.kw)}` : '';
        document.querySelectorAll('#janelaPotencias button').forEach(b =>
            b.classList.toggle('ativo', !!e && Math.abs(parseFloat(b.dataset.kw) - e.kw) < 1e-9));
        const tirarLimite = document.getElementById('janelaLimiteLimpar');
        if (tirarLimite) tirarLimite.hidden = !document.getElementById('janelaLimite')?.value;
    }
    // Corre logo a seguir ao reporJanelaGuardada. O link manda sobre o que está guardado:
    // ?kwh=&kw= abre a energia, ?janela= abre a duração.
    function reporEnergiaGuardada(urlParams) {
        let g = null;
        try { g = JSON.parse(localStorage.getItem(CHAVE_JANELA_ENERGIA) || 'null'); } catch (e) {}
        if (g && (g.modo === 'energia' || g.modo === 'duracao')) {
            const ok = energiaValida(g.kwh, g.kw);
            energiaGuardadaAoAbrir = { modo: g.modo, kwh: ok ? g.kwh : null, kw: ok ? g.kw : null };
        }
        const kwhUrl = parseFloat(urlParams.get('kwh')), kwUrl = parseFloat(urlParams.get('kw'));
        let modo = energiaGuardadaAoAbrir ? energiaGuardadaAoAbrir.modo : 'duracao';
        let kwh = energiaGuardadaAoAbrir?.kwh ?? ENERGIA_PADRAO.kwh;
        let kw = energiaGuardadaAoAbrir?.kw ?? ENERGIA_PADRAO.kw;
        if (energiaValida(kwhUrl, kwUrl)) { modo = 'energia'; kwh = kwhUrl; kw = kwUrl; }
        else if (janelaValida(urlParams.get('janela'))) modo = 'duracao';
        const campoKwh = document.getElementById('janelaKwh'), campoKw = document.getElementById('janelaKw');
        if (campoKwh) campoKwh.value = kwh;
        if (campoKw) campoKw.value = kw;
        const radio = document.querySelector(`input[name="janelaModo"][value="${modo}"]`);
        if (radio) radio.checked = true;
        aplicarModoJanela();
    }
    function ligarJanelaEnergia() {
        document.querySelectorAll('input[name="janelaModo"]').forEach(r =>
            r.addEventListener('change', () => { aplicarModoJanela(); desenhaGrafico(); }));
        // Enquanto se escreve, só a duração calculada; o resto meio segundo depois da última tecla
        let espera = null;
        ['janelaKwh', 'janelaKw'].forEach(id => {
            const el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('input', () => { aplicarModoJanela(); clearTimeout(espera); espera = setTimeout(desenhaGrafico, 500); });
            el.addEventListener('change', () => { clearTimeout(espera); aplicarModoJanela(); desenhaGrafico(); });
        });
        const pots = document.getElementById('janelaPotencias');
        if (pots) pots.addEventListener('click', e => {
            const b = e.target.closest('button[data-kw]');
            if (!b) return;
            document.getElementById('janelaKw').value = b.dataset.kw;
            aplicarModoJanela();
            desenhaGrafico();
        });
        // A hora limite e o botão que a tira
        const limite = document.getElementById('janelaLimite');
        let esperaLimite = null;
        if (limite) {
            limite.addEventListener('change', () => { clearTimeout(esperaLimite); aplicarModoJanela(); desenhaGrafico(); });
            limite.addEventListener('input', () => { clearTimeout(esperaLimite); esperaLimite = setTimeout(() => { aplicarModoJanela(); desenhaGrafico(); }, 600); });
        }
        const tirarLimite = document.getElementById('janelaLimiteLimpar');
        if (tirarLimite) tirarLimite.addEventListener('click', () => {
            if (limite) limite.value = '';
            aplicarModoJanela();
            desenhaGrafico();
        });
    }

    // --- O INTERVALO EM CURSO ---
    // Só conta para a janela enquanto não passou de metade: às 22:44 a janela já não começa às
    // 22:30 (14 minutos no passado, e com o quarto de hora inteiro no custo), começa às 22:45.
    // Vale para a janela, para o «começar já» e para o «Repartir».
    function primeiroIntervaloUtil(estadoAgora, vista) {
        const agora = getAgoraLisboa();
        const slot = vista === 'horaria' ? 60 : 15;
        return estadoAgora.i + ((agora.minuto % slot) > slot / 2 ? 1 : 0);
    }

    // --- HORA LIMITE («acabar até às HH:MM», opcional, nas duas formas) ---
    // No dia de hoje é a próxima vez que o relógio marca essa hora (hoje, se ainda não passou;
    // senão amanhã); ao ver outro dia, a desse dia. Guarda-se e vai no link (?ate=HH:MM).
    const CHAVE_JANELA_LIMITE = 'precosHorariosJanelaLimite';
    const RE_HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
    let limiteGuardadoAoAbrir = '';
    const minutosHHMM = s => parseInt(s.slice(0, 2), 10) * 60 + parseInt(s.slice(3, 5), 10);
    function getLimiteJanela() {
        const v = document.getElementById('janelaLimite')?.value || '';
        return RE_HHMM.test(v) ? v : null;
    }
    // "07:30" ou, no dia de hoje com a hora já passada, "07:30 de amanhã"
    function textoLimite(isHoje) {
        const l = getLimiteJanela();
        if (!l) return '';
        const a = getAgoraLisboa();
        return l + (isHoje && minutosHHMM(l) <= a.hora * 60 + a.minuto ? ' de amanhã' : '');
    }
    function guardarLimite() {
        try { localStorage.setItem(CHAVE_JANELA_LIMITE, getLimiteJanela() || ''); } catch (e) {}
    }
    // Corre a seguir ao reporEnergiaGuardada. Um link com parâmetros (?dia=…) reproduz o que se
    // via: sem ?ate=, abre sem limite, mesmo que haja um guardado.
    function reporLimiteGuardado(urlParams) {
        let g = '';
        try { g = localStorage.getItem(CHAVE_JANELA_LIMITE) || ''; } catch (e) {}
        limiteGuardadoAoAbrir = RE_HHMM.test(g) ? g : '';
        const doLink = urlParams.get('ate') || '';
        const campo = document.getElementById('janelaLimite');
        if (campo) campo.value = RE_HHMM.test(doLink) ? doLink : (urlParams.has('dia') ? '' : limiteGuardadoAoAbrir);
        aplicarModoJanela();
    }
    // O índice (na série) do último intervalo em que a janela pode acabar, com a hora limite;
    // undefined sem limite, ou quando o limite cai num dia de que ainda não há preços (aí tudo serve).
    function fimMaxPorLimite(serie, nHoje, isHoje, plano) {
        const limite = getLimiteJanela();
        if (!limite || !serie) return undefined;
        const lim = minutosHHMM(limite);
        let ini = 0, fimDia = nHoje;
        if (isHoje) {
            const agora = getAgoraLisboa();
            if (lim <= agora.hora * 60 + agora.minuto) { ini = nHoje; fimDia = serie.colunas.length; }
            if (ini >= serie.colunas.length) return undefined;
        }
        // O último intervalo do dia acaba às "00:00", que aqui são as 24:00
        const fimEmMin = cat => { const m = minutosHHMM(fimIntervalo(cat)); return m === 0 ? 1440 : m; };
        let k = ini - 1;
        for (let j = ini; j < fimDia; j++) if (fimEmMin(serie.categorias[j]) <= lim) k = j;
        // Por energia, o último intervalo fica a meio: pode ser o seguinte, se acabar antes do limite
        if (plano && k + 1 < fimDia && minutosDoIntervalo(serie.categorias[k + 1]) + plano.resto * plano.slotMin <= lim) k++;
        return k;
    }

    // --- «ADICIONAR AO CALENDÁRIO»: um .ics com a janela ---
    // O ficheiro faz-se no browser e descarrega-se; não passa por nenhum servidor. Leva um aviso 5
    // minutos antes, para o telemóvel lembrar quem quer ligar a máquina ou o carregador.
    let janelaParaCalendario = null;   // { ini, fim (Date), titulo, descricao, url, nome }
    // "DD/MM/AAAA" + "HH:MM" em Lisboa → instante. Estima-se o UTC e acerta-se pelo desvio de
    // Lisboa nesse instante (duas voltas, para as horas junto da mudança de hora).
    const fmtLisboa = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    function instanteLisboa(diaStr, hhmm) {
        const [d, m, a] = diaStr.split('/').map(Number);
        const [h, mi] = hhmm.slice(0, 5).split(':').map(Number);
        const desvio = ms => {
            const p = fmtLisboa.formatToParts(new Date(ms));
            const v = t => parseInt(p.find(x => x.type === t).value, 10);
            return Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute')) - ms;
        };
        const local = Date.UTC(a, m - 1, d, h, mi);
        let t = local - desvio(local);
        t = local - desvio(t);
        return new Date(t);
    }
    const icsData = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const icsTexto = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
    // As linhas de um .ics não passam de 75 octetos: o resto continua na linha seguinte, a começar por um espaço
    function icsDobrar(linha) {
        const enc = new TextEncoder();
        const partes = [];
        let atual = '', n = 0;
        for (const ch of linha) {
            const b = enc.encode(ch).length;
            if (n + b > 75) { partes.push(atual); atual = ' ' + ch; n = 1 + b; }
            else { atual += ch; n += b; }
        }
        partes.push(atual);
        return partes.join('\r\n');
    }
    // No iPhone e no iPad, a página aberta pelo ícone do ecrã principal não tem como voltar atrás: um
    // ficheiro descarregado ocupa o ecrã e só se sai dele fechando-a à força. Nesse modo o evento vai
    // pela folha «Partilhar», de onde se volta sempre, e o gráfico fica sem o menu de descarregar.
    const ABERTA_PELO_ICONE = window.navigator.standalone === true;
    function partilharCalendario(ics, nome) {
        const naoDeu = () => avisoToast('Para o pôr no calendário, abra esta página no Safari');
        const ficheiros = { files: [new File([ics], nome, { type: 'text/calendar' })] };
        if (!navigator.canShare || !navigator.canShare(ficheiros)) { naoDeu(); return; }
        // AbortError é quem fechou a folha sem escolher: não precisa de aviso
        navigator.share(ficheiros).catch(e => { if (e.name !== 'AbortError') naoDeu(); });
    }
    function descarregarCalendario() {
        const j = janelaParaCalendario;
        if (!j) return;
        const linhas = [
            'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//tiagofelicia.pt//Precos horarios//PT', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
            'BEGIN:VEVENT',
            `UID:${Date.now()}-${Math.random().toString(36).slice(2, 10)}@tiagofelicia.pt`,
            `DTSTAMP:${icsData(new Date())}`,
            `DTSTART:${icsData(j.ini)}`,
            `DTEND:${icsData(j.fim)}`,
            `SUMMARY:${icsTexto(j.titulo)}`,
            `DESCRIPTION:${icsTexto(j.descricao)}`,
            `URL:${j.url}`,
            'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsTexto(j.titulo)}`, 'TRIGGER:-PT5M', 'END:VALARM',
            'END:VEVENT', 'END:VCALENDAR'
        ];
        const ics = linhas.map(icsDobrar).join('\r\n') + '\r\n';
        const nome = `melhor-janela-${j.nome}.ics`;
        if (ABERTA_PELO_ICONE) { partilharCalendario(ics, nome); return; }
        const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = nome;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        avisoToast('✓ Evento descarregado: abra-o para o pôr no calendário');
    }

    // --- PARSE DAS CONSTANTES ---
    function parseConstantes(csv) {
        constantes = {};
        const linhas = csv.split("\n");
        const idxTag = linhas.findIndex(l => l.includes("TABELA_CONSTANTES"));
        if (idxTag === -1) return;

        // Linha seguinte é o cabeçalho — ignorar; depois vêm os dados
        for (let i = idxTag + 2; i < linhas.length; i++) {
            const linha = linhas[i];
            if (!linha.trim()) break;
            // Cada linha tem 18 vírgulas de offset: ,,,,,,,,,,,,,,,,,, chave, valor
            const colunas = linha.split(",");
            const chave = colunas[18]?.trim();
            const valor = colunas[19]?.trim();
            if (chave && valor !== undefined && valor !== "") {
                constantes[chave] = parseFloat(valor);
            }
        }
    }

    // --- PARSE DO CSV ---
    function parseCSV(csv) {
        dadosEstruturados = {};
        const linhas = csv.split("\n");

        linhas.slice(1).forEach(row => {
            if (!row.trim()) return;
            const colunas = row.split(",");
            
            // Proteção básica contra linhas mal formatadas
            if (colunas.length < 8) return;

            const dia = colunas[0];
            const tarifario = colunas[1];
            const opcao = colunas[2];
            const intervalo = colunas[3];
            
            const parseNum = (val) => {
                if (!val || val.trim() === "") return null;
                return parseFloat(val.replace(",", "."));
            };

            const col = parseNum(colunas[4]);
            const omie = parseNum(colunas[5]);
            const tar = parseNum(colunas[6]);
            const omieTar = parseNum(colunas[7]);
            // ERC previsto (€/MWh). Só vem nos tarifários que o aplicam ao quarto de
            // hora; vazio nos outros, nos CSV antigos e quando entrou a constante da BD.
            const erc = parseNum(colunas[8]);

            if (!dia) return;

            if (!dadosEstruturados[dia]) dadosEstruturados[dia] = {};
            if (!dadosEstruturados[dia][tarifario]) dadosEstruturados[dia][tarifario] = {};
            if (!dadosEstruturados[dia][tarifario][opcao]) {
                dadosEstruturados[dia][tarifario][opcao] = {
                    categorias: [], colunas: [], omie: [], tar: [], omieTar: [], erc: []
                };
            }
            const grupo = dadosEstruturados[dia][tarifario][opcao];
            grupo.categorias.push(intervalo);
            grupo.colunas.push(col);
            grupo.omie.push(omie);
            grupo.tar.push(tar);
            grupo.omieTar.push(omieTar);
            grupo.erc.push(erc);
        });
    }

    // --- CONSTRUIR DADOS HORÁRIOS (média das 4 QH de cada hora) ---
    // Equivale matematicamente ao bloco TABELA_HORARIA do CSV, mas obtemos
    // tar e omieTar para que as linhas opcionais do gráfico funcionem na vista Horária.
    // As horas agrupam-se pela ETIQUETA de cada quarto de hora e não pela posição: nos dias de
    // mudança de hora há 92 (março, sem as 01:00) ou 100 quartos de hora (outubro, a hora 01:00
    // passa duas vezes), e a conta por posição desalinhava todas as horas seguintes.
    function horasDosIntervalos(categorias) {
        // Para cada quarto de hora: { chave, rotulo } da hora a que pertence. A 2.ª passagem pela
        // hora repetida vem marcada no CSV; num CSV antigo sem a marca, reconhece-se por o
        // relógio andar para trás.
        let anterior = -1, horaRepetida = null;
        return categorias.map(cat => {
            const min = minutosDoIntervalo(cat), h = Math.floor(min / 60);
            let rep;
            if (ehRepetida(cat)) rep = true;
            else {
                if (min < anterior) horaRepetida = h;
                rep = (horaRepetida === h);
                if (!rep) horaRepetida = null;
            }
            anterior = min;
            const hh = String(h).padStart(2, '0'), fimH = String((h + 1) % 24).padStart(2, '0');
            return { chave: h + (rep ? 'b' : ''), rotulo: `[${hh}:00-${fimH}:00[` + (rep ? SUFIXO_REPETIDA : '') };
        });
    }
    function construirDadosHorarios() {
        dadosEstruturadosHora = {};
        const media = v => { const n = v.filter(x => x !== null && x !== undefined && !isNaN(x)); return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null; };
        for (const dia in dadosEstruturados) {
            dadosEstruturadosHora[dia] = {};
            for (const tarifario in dadosEstruturados[dia]) {
                dadosEstruturadosHora[dia][tarifario] = {};
                for (const opcao in dadosEstruturados[dia][tarifario]) {
                    const qh = dadosEstruturados[dia][tarifario][opcao];
                    // Índices dos quartos de hora de cada hora, pela ordem em que as horas aparecem
                    const grupos = new Map();
                    horasDosIntervalos(qh.categorias).forEach((hr, i) => {
                        if (!grupos.has(hr.chave)) grupos.set(hr.chave, { rotulo: hr.rotulo, idx: [] });
                        grupos.get(hr.chave).idx.push(i);
                    });
                    const hora = { categorias: [], colunas: [], omie: [], tar: [], omieTar: [], erc: [] };
                    grupos.forEach(g => {
                        const de = arr => media(g.idx.map(i => (arr || [])[i]));
                        hora.categorias.push(g.rotulo);
                        hora.colunas.push(de(qh.colunas));
                        hora.omie.push(de(qh.omie));
                        hora.tar.push(de(qh.tar));
                        hora.omieTar.push(de(qh.omieTar));
                        hora.erc.push(de(qh.erc));
                    });
                    dadosEstruturadosHora[dia][tarifario][opcao] = hora;
                }
            }
        }
    }

    // --- DROPDOWNS ---
    function populaDropdowns(hojePadrao) {
        const urlParams = new URLSearchParams(window.location.search);
        const paramDia = urlParams.get('dia');
        const paramTarifario = urlParams.get('tarifario');
        const paramOpcao = urlParams.get('opcao');
        // Antes de qualquer desenho: os radios da janela são estáticos, basta marcá-los
        reporJanelaGuardada(urlParams.get('janela'));
        reporEnergiaGuardada(urlParams);
        reporLimiteGuardado(urlParams);
        tarifarioGuardadoAoAbrir = lerTarifarioGuardado();
        // Um link com tarifário reproduz o que se via: sem ?opcao=, abre na 1.ª opção e não na guardada
        const linkComTarifario = paramTarifario !== null || paramOpcao !== null;

        const diaSelect = document.getElementById("dropdownDia");
        const tarifarioSelect = document.getElementById("dropdownTarifario");
        const opcaoSelect = document.getElementById("dropdownOpcao");

        // Ordem cronológica: a ordem do CSV não é garantida (hoje chega a vir depois de
        // amanhã), e o fallback abaixo depende de o último ser mesmo o mais recente.
        const diasDisponiveis = Object.keys(dadosEstruturados).sort((a, b) => parseDiaPt(a) - parseDiaPt(b));
        // O value continua a ser a data crua (é a chave de dadosEstruturados); só a etiqueta muda
        diaSelect.innerHTML = diasDisponiveis.map(d => `<option value="${d}">${etiquetaDia(d)}</option>`).join("");
        hojeDasEtiquetas = hojePadrao;

        if (diasDisponiveis.includes(hojePadrao)) {
            diaSelect.value = hojePadrao;
        } else if (diasDisponiveis.length > 0) {
            // Sem dados de hoje, mostrar o dia mais recente disponível
            diaSelect.value = diasDisponiveis[diasDisponiveis.length - 1];
        }

        diaSelect.addEventListener("change", atualizaTarifario);
        tarifarioSelect.addEventListener("change", () => { atualizaOpcao(); guardarTarifario(); });
        opcaoSelect.addEventListener("change", () => { desenhaGrafico(); guardarTarifario(); });

        function atualizaTarifario() {
            const dia = diaSelect.value;
            const tarifarios = Object.keys(dadosEstruturados[dia] || {});
            const tarifarioSelecionadoIndex = tarifarioSelect.selectedIndex;
            const tarifarioSelecionadoNome = tarifarioSelect.value;
            tarifarioSelect.innerHTML = tarifarios.map(t => `<option value="${t}">${t}</option>`).join("");

            // Os dias podem ter listas diferentes (um tarifário que termina ou começa, ex.:
            // Coopérnico Base/GO → Único a 01/10/2026), por isso ao mudar de dia mantém-se o
            // tarifário pelo NOME; se não existir nesse dia, o do mesmo comercializador; só
            // em último caso a posição (antes era sempre a posição, e trocava de tarifário).
            const porNome = tarifarios.indexOf(tarifarioSelecionadoNome);
            const marca = (tarifarioSelecionadoNome || '').split(' ')[0];
            const porMarca = marca ? tarifarios.findIndex(t => t.split(' ')[0] === marca) : -1;
            if (porNome >= 0) {
                tarifarioSelect.selectedIndex = porNome;
            } else if (porMarca >= 0) {
                tarifarioSelect.selectedIndex = porMarca;
            } else if (tarifarios.length > 1) {
                if (tarifarioSelecionadoIndex >= 0 && tarifarioSelecionadoIndex < tarifarios.length) {
                    tarifarioSelect.selectedIndex = tarifarioSelecionadoIndex;
                } else {
                    tarifarioSelect.selectedIndex = indiceTarifarioInicial(tarifarios);
                }
            }
            atualizaOpcao();
        }

        function atualizaOpcao() {
            const dia = diaSelect.value;
            const tarifario = tarifarioSelect.value;
            const opcaoSelecionadaIndex = opcaoSelect.selectedIndex;
            const opcoes = Object.keys(dadosEstruturados[dia]?.[tarifario] || {});
            opcaoSelect.innerHTML = opcoes.map(o => `<option value="${o}">${o}</option>`).join("");

            if (opcaoSelecionadaIndex >= 0 && opcaoSelecionadaIndex < opcoes.length) {
                opcaoSelect.selectedIndex = opcaoSelecionadaIndex;
            } else if (opcaoSelecionadaIndex < 0 && !linkComTarifario) {
                opcaoSelect.selectedIndex = indiceOpcaoInicial(opcoes);
            }
            desenhaGrafico();
        }
        
        atualizaTarifario();

        // --- QUERY PARAMS: aplicar estado da URL após o carregamento inicial ---
        // Passo 1: aplicar 'dia' ('hoje', 'amanha' ou índice numérico)
        if (paramDia) {
            if (paramDia === 'hoje') {
                diaSelect.value = hojePadrao;
                atualizaTarifario();
            } else if (paramDia === 'amanha') {
                const fmtLx = new Intl.DateTimeFormat('pt-PT', { timeZone: 'Europe/Lisbon', day: '2-digit', month: '2-digit', year: 'numeric' });
                const amanhaStr = fmtLx.format(new Date(Date.now() + 24 * 60 * 60 * 1000));
                if (Array.from(diaSelect.options).some(o => o.value === amanhaStr)) {
                    diaSelect.value = amanhaStr;
                    atualizaTarifario();
                }
            } else {
                const idx = parseInt(paramDia);
                if (!isNaN(idx) && idx >= 0 && idx < diaSelect.options.length) {
                    diaSelect.selectedIndex = idx;
                    atualizaTarifario();
                }
            }
        }

        // Passo 2: aplicar 'tarifario' por índice
        if (paramTarifario !== null) {
            const idx = parseInt(paramTarifario);
            if (!isNaN(idx) && idx >= 0 && idx < tarifarioSelect.options.length) {
                tarifarioSelect.selectedIndex = idx;
                atualizaOpcao();
            }
        }

        // Passo 3: aplicar 'opcao' por índice
        if (paramOpcao !== null) {
            const idx = parseInt(paramOpcao);
            if (!isNaN(idx) && idx >= 0 && idx < opcaoSelect.options.length) {
                opcaoSelect.selectedIndex = idx;
                desenhaGrafico();
            }
        }
    }

    // Função auxiliar para calcular quartis (USADA NO GRÁFICO E NA TABELA)
    function calcularQuartisEstatisticos(arr) {
        // Filtra nulos e ordena
        const valores = arr.filter(v => v !== null && v !== undefined && !isNaN(v)).sort((a, b) => a - b);
        
        if (valores.length === 0) return { q1: 0, q2: 0, q3: 0 };

        const getQuartile = (sortedArr, q) => {
            const pos = (sortedArr.length - 1) * q;
            const base = Math.floor(pos);
            const rest = pos - base;
            if (sortedArr[base + 1] !== undefined) {
                return sortedArr[base] + rest * (sortedArr[base + 1] - sortedArr[base]);
            } else {
                return sortedArr[base];
            }
        };

        return {
            q1: getQuartile(valores, 0.25),
            q2: getQuartile(valores, 0.50),
            q3: getQuartile(valores, 0.75)
        };
    }

    function formatValue(value, casas) {
        if (value === null) return "Não disponível";
        const n = (typeof casas === 'number') ? casas : 5;
        const formatted = `${fmtPt(value, n)} €/kWh`;
        return value < 0 ? `<span class="valor-negativo">${formatted}</span>` : formatted;
    }

    // --- FÓRMULAS POR TARIFÁRIO ---
    // dadosQH: dados quarto-horários do dia/tarifário/opção (a coluna erc vem daí,
    // seja qual for a vista), para o texto do ERC poder dar os números do dia.
    function mostrarFormula(tarifario, dadosQH) {
        const container = document.getElementById('formula-container');
        const details = document.getElementById('formula-details');
        if (!container || !details) return;

        // Helper: lê constante do objeto global, formata com 4 casas decimais + unidade
        const c = (key, unit = '€/kWh', decimais = 4) => {
            const val = constantes[key];
            if (val === undefined || isNaN(val)) return `<em title="${key}">${key}</em>`;
            return `<strong>${val.toFixed(decimais).replace('.', ',')} ${unit}</strong>`;
        };

        // ERC previsto do dia (€/MWh, coluna erc do CSV). Sem valores, o CSV usou a
        // constante da BD: dados da REN em falta ou com mais de 30 dias de atraso
        // (erc_previsao.ATRASO_MAX_DIAS no dados-energia).
        const ercDia = (dadosQH?.erc || []).filter(v => v !== null && !isNaN(v));
        const ercTexto = (chave, comPerdas = false) => {
            if (!ercDia.length) {
                return `Sem previsão para este dia: utiliza-se o valor médio de ERC do mês atual, ${c(chave, '€/kWh', 5)}.`;
            }
            const kwh = v => `${fmtPt(v / 1000, 5)} €/kWh`;
            const media = ercDia.reduce((s, v) => s + v, 0) / ercDia.length;
            // AAAAMMDD, porque a TABELA_CONSTANTES só leva números
            const ate = constantes['ERC_REN_Ultimo_Dia'];
            const s = ate ? String(Math.round(ate)) : '';
            const ateTxt = s.length === 8 ? ` (dados até ${s.slice(6, 8)}/${s.slice(4, 6)}/${s.slice(0, 4)})` : '';
            return `Varia a cada quarto de hora. Previsão própria, a partir dos Encargos de Regulação imputados ao Consumo (ERC) publicados pela REN${ateTxt}: `
                + `a média desse quarto de hora nos últimos 7 dias publicados, ajustada ao tipo de dia (dia útil, sábado ou domingo)`
                + `${comPerdas ? ' e multiplicada por (1 + Perdas)' : ''}. `
                + `Neste dia: média <strong>${kwh(media)}</strong>, de ${kwh(Math.min(...ercDia))} a ${kwh(Math.max(...ercDia))}`
                + `${comPerdas ? ', antes das perdas' : ''}. O valor real só se conhece quando a REN o publica, alguns dias depois. `
                + `Pode ver-se no gráfico, na linha "ERC previsto".`;
        };

        const formulas = {
            "Alfa Power Index BTN": {
                expr: `Preço = (OMIE + CGS) × (1 + Perdas) + k`,
                extras: [`TAR`, `TSE`],
                legenda: [
                    ["OMIE", "Preço de energia por hora no mercado OMIE (€/kWh)"],
                    ["CGS", () => `Custos de gestão geral do sistema. ${ercTexto('Alfa_CGS')}`],
                    ["Perdas", "Perdas da rede fixadas pela ERSE (variável)"],
                    ["k", () => `Gastos operacionais Alfa Energia: ${c('Alfa_K', '€/kWh', 3)}`],
                ],
                legendaExtras: [
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                    ["TSE", () => `Financiamento Tarifa Social de Eletricidade: ${c('Financiamento_TSE', '€/kWh', 7)}`],
                ]
            },
            "Coopérnico Único": {
                expr: `P<sub>Energia</sub> = OMIE × (1 + FP) + k`,
                extras: [`CS × (1 + FP)`, `TAR`, `TSE`],
                legenda: [
                    ["OMIE", "Preço de mercado grossista para cada quarto de hora (€/kWh)"],
                    ["FP", "Perfil de Perda (variável)"],
                    ["k", () => `Margem Coopérnico: ${c('Coop_K', '€/kWh', 3)}`],
                ],
                legendaExtras: [
                    ["CS", () => `Custos de Sistema, que a Coopérnico cobra numa linha à parte da fatura, com o Fator de Perda aplicado. ${ercTexto('Coop_CS')}`],
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                    ["TSE", () => `Financiamento Tarifa Social de Eletricidade: ${c('Financiamento_TSE', '€/kWh', 7)}`],
                ]
            },
            "EDP Indexada Horária": {
                expr: `P<sub>i</sub> = Σ<sub>i</sub> [(P<sub>OMIE i</sub> × (1 + Perdas<sub>i</sub>) × K<sub>1</sub> + K<sub>2</sub> + TAR<sub>Energia i</sub>]`,
                legenda: [
                    ["OMIE", "Preço de mercado grossista para cada quarto de hora (€/kWh)"],
                    ["Perdas<sub>i</sub>", "Coeficiente de ajustamento para perdas na rede (variável)"],
                    ["K<sub>1</sub>", () => c('EDP_H_K1', '(adimensional)', 2)],
                    ["K<sub>2</sub>", () => c('EDP_H_K2')],
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                ]
            },
            "EZU Tarifa Indexada": {
                expr: `P<sub>p</sub> = Σ (OMIE<sub>h</sub> + CGS<sub>h</sub> + k<sub>p</sub>) × (1 + Perda<sub>ERSE</sub>)`,
                extras: [`TAR`, `TSE`],
                legenda: [
                    ["OMIE", "Preço de energia por hora no mercado OMIE (€/kWh)"],
                    ["CGS", () => `Custos de gestão geral do sistema. ${ercTexto('EZU_CGS')}`],
                    ["Perda<sub>ERSE</sub>", "Perdas da rede fixadas pela ERSE (variável)"],
                    ["k", () => { const mwh = constantes['EZU_K'] !== undefined ? ` (${(constantes['EZU_K']*1000).toFixed(2).replace('.',',')} €/MWh)` : ''; return `Gastos operacionais EZU Energia: ${c('EZU_K')}${mwh}`; }],
                ],
                legendaExtras: [
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                    ["TSE", () => `Financiamento Tarifa Social de Eletricidade: ${c('Financiamento_TSE', '€/kWh', 7)}`],
                ]
            },
            "G9 Smart Dynamic SPOT 8!": {
                expr: `PE<sub>(15m)</sub> = (OMIE<sub>(15m)</sub> + K) × (1 + Perdas<sub>(15m)</sub>) × Fadeq`,
                extras: [`ERS × (1 + Perdas<sub>(15m)</sub>)`, `TAR`, `TSE`],
                legenda: [
                    ["OMIE", "Preço de mercado grossista para cada quarto de hora (€/kWh). Se for negativo, conta como 0"],
                    ["K", () => `Custos fixos da operação retalhista - Margem comercial da G9: ${c('G9_K3')}`],
                    ["Perdas", "Perdas nas redes de transporte e distribuição (variável)"],
                    ["Fadeq", () => `Fator de Adequação publicado pelo operador da rede de distribuição (E-REDES): ${c('G9_K1', '(adimensional)', 2)}`],
                ],
                legendaExtras: [
                    ["ERS", () => `Custos de regulação, que a G9 cobra numa linha à parte da fatura. ${ercTexto('G9_K2')}`],
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                    ["TSE", () => `Financiamento Tarifa Social de Eletricidade: ${c('Financiamento_TSE', '€/kWh', 7)}`],
                ]
            },
            "Galp Plano Dinâmico": {
                expr: `Preço = ENERGIA<sub>GALP</sub> + TAR<sub>ENERGIA</sub><br>ENERGIA<sub>GALP</sub> = Σ[(PMi + Ci) × (1 + Li)]`,
                legenda: [
                    ["PMi", "Preço horário OMIE Portugal (€/kWh), vigente em cada 15 minutos"],
                    ["Ci", () => `Componente de Comercializador (margem, desvios, garantias de origem, etc.): ${c('Galp_Ci')}`],
                    ["Li", "Perdas em percentagem para cada 15 minutos, publicadas pela ERSE (percentual)"],
                    ["TAR<sub>ENERGIA</sub>", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                ]
            },
            "Iberdrola - Simples Indexado Dinâmico": {
                expr: `Preço Energia <sub>IBERDROLA</sub> = POMIE<sub>P</sub> × (1 + Perdas) + Q + Banda mFRR`,
                extras: [`TAR`, `TSE`],
                legenda: [
                    ["POMIE<sub>P</sub>", "Custo da eletricidade no mercado ibérico em Portugal (€/kWh), em intervalos de 15 minutos"],
                    ["Perdas", "Coeficientes de perdas por quarto de hora, conforme legislação em vigor (%)"],
                    ["Q", () => `Custo de operação e gestão do sistema + componente de comercialização da Iberdrola: ${c('Iberdrola_Dinamico_Q', '€/kWh', 3)}`],
                    ["Banda mFRR", () => `Sobrecusto associado ao leilão da Banda de Reserva de Restabelecimento de Frequência com Ativação Manual: ${c('Iberdrola_mFRR', '€/kWh', 5)}`],
                ],
                legendaExtras: [
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): tarifa única, aplicável apenas à opção Simples."],
                    ["TSE", () => `Financiamento Tarifa Social de Eletricidade: ${c('Financiamento_TSE', '€/kWh', 7)}`],
                ]
            },
            "MeoEnergia Tarifa Dinâmica": {
                expr: `P<sub>ENERGIA</sub> = (P<sub>OMIE</sub> + CG) × (1 + FP) + K`,
                extras: [`TAR`],
                legenda: [
                    ["P<sub>OMIE</sub>", "Custo da eletricidade no mercado ibérico em Portugal (€/kWh), em intervalos de 15 minutos"],
                    ["CG", () => `Custo de gestão: Engloba os custos de gestão do operacional do sistema, bem como os custos relativos aos desvios de programação do comercializador, apurados em períodos de 15 minutos. ${ercTexto('Meo_CG')}`],
                    ["K", () => `Margem comercial da MeoEnergia: ${c('Meo_K')}`],
                    ["FP", "Fator de Perdas — ajustamento para perdas na rede de Baixa Tensão (variável, ERSE)"],
                    ["Piso", "Se (P<sub>OMIE</sub> + CG) × (1 + FP) + K der negativo num quarto de hora, conta como 0 (a TAR soma-se depois)"],
                ],
                legendaExtras: [
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                ]
            },
            "Plenitude - Tendência": {
                expr: `(OMIE + CGS + GDOs) × Perdas + Fee + TAR`,
                legenda: [
                    ["OMIE", "Preço do mercado diário (OMIE)"],
                    ["CGS", () => `Corresponde à soma dos custos de gestão do sistema da REN com os custos de desvio a pagar por todos os comercializadores de eletricidade. ${ercTexto('Plenitude_CGS')}`],
                    ["GDOs", () => `Custo das garantias de origem: ${c('Plenitude_GDOs', '€/kWh', 5)}`],
                    ["Perdas", "Perfil de perdas da rede de distribuição, com base no perfil de perdas regulado pela ERSE."],
                    ["Fee", () => `Margem comercial da Plenitude, estabelecida para o preço indexado: ${c('Plenitude_Fee', '€/kWh', 3)}`],
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): tarifa única, aplicável apenas à opção Simples."],
                ]
            },
            "Repsol Leve Sem Mais": {
                expr: `Preço = Σ (P<sub>OMIE</sub> × (1 + Perdas) × FA + QTarifa + FinTS)`,
                extras: [`TAR`],
                legenda: [
                    ["P<sub>OMIE 15min</sub>", "Preço marginal no sistema Português por quarto de hora, publicado pelo OMIE (€/MWh)"],
                    ["Perdas<sub>15min</sub>", "Coeficientes de perdas por quarto de hora, conforme legislação em vigor (%)"],
                    ["FA", () => `Fator de adequação: ${c('Repsol_FA', '(adimensional)', 2)}`],
                    ["QTarifa", () => `Serviços Complementares, Encargos, Desvios e Margem Repsol: ${c('Repsol_Q_Tarifa', '€/kWh', 5)}`],
                    ["FinTS", () => `Financiamento Tarifa Social de Eletricidade: ${c('Financiamento_TSE', '€/kWh', 7)}`],
                ],
                legendaExtras: [
                    ["TAR", "Tarifas de Acesso às Redes (ERSE): o valor quarto-horário varia consoante o ciclo (Diário ou Semanal) e a opção horária. A opção Simples tem uma tarifa única; a Bi-horária distingue Vazio e Fora de Vazio; e a Tri-horária divide-se em Vazio, Cheias e Ponta."],
                ]
            },
        };

        const def = formulas[tarifario];
        if (!def || !def.expr) {
            details.style.display = 'none';
            return;
        }

        const legendaDe = (itens) => (itens || [])
            .map(([sigla, desc]) => {
                const texto = typeof desc === 'function' ? desc() : desc;
                return `<span>${sigla}</span> — ${texto}`;
            })
            .join('<br>');
        const legendaHTML = legendaDe(def.legenda);
        const legendaExtrasHTML = legendaDe(def.legendaExtras);
        // O preço do gráfico: a fórmula publicada mais o que o comercializador cobra noutras linhas da fatura
        // (def.extras: TAR, TSE, custos de regulação), como no simulador, para comparar todos da mesma maneira
        const extras = def.extras || [];
        const compararHTML = extras.length
            ? `<div class="formula-rotulo">Preço no gráfico <small>(e no simulador)</small></div>
               <div class="formula-expr">Fórmula acima ${extras.map(x => `+ <span class="formula-extra" title="Cobrado noutra linha da fatura">${x}</span>`).join(' ')}</div>`
            : `<div class="formula-sem-extras">Nada à parte: o gráfico usa esta fórmula tal como está.</div>`;

        container.innerHTML = `
            <div class="formula-rotulo">Fórmula publicada pelo comercializador</div>
            <div class="formula-expr">${def.expr}</div>
            ${compararHTML}
            ${legendaHTML ? `<div class="formula-legenda">${legendaHTML}</div>` : ''}
            ${legendaExtrasHTML ? `<div class="formula-rotulo" style="margin-top: 10px;">Cobrados à parte na fatura <small>(no contorno tracejado)</small></div>
            <div class="formula-legenda">${legendaExtrasHTML}</div>` : ''}
        `;
        details.style.display = 'block';
    }

    // --- MINI-RESUMO DO DIA (chips acima do gráfico) ---
    // O container é aria-live: só se escreve quando o conteúdo muda mesmo, senão
    // um leitor de ecrã relê os chips a cada redesenho do gráfico.
    let htmlMiniResumoRenderizado = null;

    function atualizarMiniResumo(dados, fonte, dia, tarifario, opcao) {
        const container = document.getElementById('miniResumo');
        if (!container) return;
        const limpar = () => {
            if (container.innerHTML !== '') container.innerHTML = '';
            htmlMiniResumoRenderizado = null;
        };

        if (!dados || !Array.isArray(dados.colunas) || !Array.isArray(dados.categorias)) return limpar();

        const valores = dados.colunas
            .map((v, i) => ({ v, i }))
            .filter(x => x.v !== null && x.v !== undefined && !isNaN(x.v));
        if (valores.length === 0) return limpar();

        const ordenados = valores.slice().sort((a, b) => a.v - b.v);
        const minimo = ordenados[0];
        const maximo = ordenados[ordenados.length - 1];
        const media = valores.reduce((s, x) => s + x.v, 0) / valores.length;
        // O último dia publicado ainda não tem a última hora (é leiloada no dia seguinte): a média
        // é só até aí, e diz-se, como no omie-diario
        const ultimoComPreco = valores[valores.length - 1].i;
        const ateAs = ultimoComPreco < dados.colunas.length - 1 ? fimIntervalo(dados.categorias[ultimoComPreco]) : null;

        // Dia anterior no dataset (pode não ser literalmente "ontem" se houver gaps)
        const diasOrdenados = Object.keys(fonte).sort((a, b) => parseDiaPt(a) - parseDiaPt(b));
        const idxAtual = diasOrdenados.indexOf(dia);
        const diaAnteriorLabel = idxAtual > 0 ? diasOrdenados[idxAtual - 1] : null;
        // As comparações entre dias usam só os intervalos que os dois têm: amanhã sem a última
        // hora contra hoje com as 24 enviesava a percentagem
        const comparacaoAnterior = diaAnteriorLabel ? mediasNasMesmasHoras(dados, fonte[diaAnteriorLabel]?.[tarifario]?.[opcao]) : null;

        // O dataset só traz hoje e amanhã, pelo que na vista por omissão (hoje) nunca
        // há dia anterior. Nesse caso comparamos com amanhã, que é a informação útil
        // para quem está a decidir se adia um consumo.
        const comparacaoAmanha = (!comparacaoAnterior && dia === getHojeStr())
            ? mediasNasMesmasHoras(dados, fonte[getAmanhaStr()]?.[tarifario]?.[opcao]) : null;
        // Tooltip das comparações quando ficaram de fora intervalos (ex.: a última hora de amanhã)
        const notaMesmasHoras = c => c && c.n < Math.max(dados.colunas.length, c.nOutro)
            ? ` — só nos intervalos com preço nos dois dias (até às ${c.ateAs})` : '';

        const horaria = getVistaAtual() === "horaria";
        const decimaisMR = horaria ? 4 : 5;
        const fmtPreco = v => v.toFixed(decimaisMR).replace('.', ',') + ' €/kWh';
        const fmtHora = cat => (cat || '').replace('[', '').split('-')[0] + (ehRepetida(cat) ? SUFIXO_REPETIDA : '');
        // Diz se é um quarto de hora ou uma hora: o omie-diario mostra as horas inteiras mais baratas.
        // No telemóvel, «Mais barato (15 min)», para o chip caber numa linha.
        const rotuloMin = horaria ? 'Hora mais barata' : '<span class="so-largo">Quarto de hora mais barato</span><span class="so-estreito">Mais barato (15 min)</span>';
        const rotuloMax = horaria ? 'Hora mais cara' : '<span class="so-largo">Quarto de hora mais caro</span><span class="so-estreito">Mais caro (15 min)</span>';

        let html = '';
        html += `<div class="mini-resumo-chip">${rotuloMin}: <strong>${fmtHora(dados.categorias[minimo.i])} (${fmtPreco(minimo.v)})</strong></div>`;
        html += `<div class="mini-resumo-chip">${rotuloMax}: <strong>${fmtHora(dados.categorias[maximo.i])} (${fmtPreco(maximo.v)})</strong></div>`;
        const tipMedia = ateAs ? ` title="A última hora deste dia ainda não foi leiloada: a média vai até às ${ateAs}"` : '';
        html += `<div class="mini-resumo-chip"${tipMedia}>Média do dia${ateAs ? ` (até às ${ateAs})` : ''}: <strong>${fmtPreco(media)}</strong></div>`;

        if (comparacaoAnterior && comparacaoAnterior.b !== 0) {
            const diff = (comparacaoAnterior.a - comparacaoAnterior.b) / comparacaoAnterior.b * 100;
            const cls = diff > 0.05 ? 'up' : (diff < -0.05 ? 'down' : '');
            const sinal = diff > 0 ? '+' : '';
            const tipLabel = ` (vs. ${diaAnteriorLabel})${notaMesmasHoras(comparacaoAnterior)}`;
            html += `<div class="mini-resumo-chip ${cls}" title="${escAttr('Comparação com a média do dia anterior disponível' + tipLabel)}">Vs. dia anterior: <strong>${sinal}${diff.toFixed(1).replace('.', ',')}%</strong></div>`;
        } else if (comparacaoAmanha && comparacaoAmanha.a !== 0) {
            // Quanto amanhã fica acima/abaixo de hoje (sinal na perspetiva de amanhã)
            const diff = (comparacaoAmanha.b - comparacaoAmanha.a) / comparacaoAmanha.a * 100;
            const cls = diff > 0.05 ? 'up' : (diff < -0.05 ? 'down' : '');
            const sinal = diff > 0 ? '+' : '';
            html += `<div class="mini-resumo-chip ${cls}" title="${escAttr(`Média de amanhã (${getAmanhaStr()}) comparada com a média de hoje${notaMesmasHoras(comparacaoAmanha)}`)}">Amanhã vs. hoje: <strong>${sinal}${diff.toFixed(1).replace('.', ',')}%</strong></div>`;
        }

        if (html !== htmlMiniResumoRenderizado) {
            container.innerHTML = html;
            htmlMiniResumoRenderizado = html;
        }
    }

    // --- HELPERS: seleção atual e intervalo em curso ---
    function getSelecao() {
        const diaSel = document.getElementById('dropdownDia');
        const tarifarioSel = document.getElementById('dropdownTarifario');
        const opcaoSel = document.getElementById('dropdownOpcao');
        if (!diaSel || !tarifarioSel || !opcaoSel) return null;
        return { dia: diaSel.value, tarifario: tarifarioSel.value, opcao: opcaoSel.value, vista: getVistaAtual() };
    }
    // Estado do intervalo em curso: null quando o dia selecionado não é hoje
    // ou quando não há dados para esse intervalo.
    function obterEstadoAgora() {
        const sel = getSelecao();
        if (!sel) return null;
        const agora = getAgoraLisboa();
        if (sel.dia !== agora.dia) return null;
        const dados = getFonteDadosAtual()[sel.dia]?.[sel.tarifario]?.[sel.opcao];
        const i = encontrarIndiceAgora(dados, sel.vista, agora);
        if (i < 0) return null;
        return { sel, dados, i };
    }
    // "[14:15-14:30[" → "14:15" / "14:30"
    const inicioIntervalo = cat => (cat || '').replace('[', '').split('-')[0];
    const fimIntervalo = cat => ((cat || '').split('-')[1] || '').replace(/[\[\]]/g, '');
    // "[14:15-14:30[" → 855 (minutos desde a meia-noite), para ordenação
    function minutosDoIntervalo(cat) {
        const [h, m] = inicioIntervalo(cat).split(':');
        return (parseInt(h, 10) || 0) * 60 + (parseInt(m, 10) || 0);
    }
    const temValor = v => v !== null && v !== undefined && !isNaN(v);
    // Médias de dois dias só nos intervalos com preço em ambos, emparelhados pela etiqueta (nos dias
    // de mudança de hora a hora a mais ou a menos fica de fora). a/b: médias; n: intervalos usados;
    // nOutro: intervalos do 2.º dia; ateAs: fim do último intervalo usado.
    function mediasNasMesmasHoras(datA, datB) {
        if (!datA?.colunas || !datB?.colunas) return null;
        const doB = new Map();
        datB.categorias.forEach((c, i) => { if (temValor(datB.colunas[i])) doB.set(c, datB.colunas[i]); });
        let sa = 0, sb = 0, n = 0, ultima = null;
        datA.categorias.forEach((c, i) => {
            if (!temValor(datA.colunas[i]) || !doB.has(c)) return;
            sa += datA.colunas[i]; sb += doB.get(c); n++; ultima = c;
        });
        return n ? { a: sa / n, b: sb / n, n, nOutro: datB.colunas.length, ateAs: fimIntervalo(ultima) } : null;
    }

    // --- PREÇOS ATUAIS (OMIE + comercializador do intervalo em curso) ---
    // Só aparece quando o dia selecionado é hoje. Atualiza-se sozinho ao virar
    // o quarto de hora (ver setInterval no fim do ficheiro), sem redesenhar o gráfico.
    let chaveAgoraRenderizada = null;

    function atualizarPrecosAgora() {
        const container = document.getElementById('precosAgora');
        if (!container) return;
        container.classList.remove('a-carregar');   // já há dados: deixa de guardar o lugar

        const limpar = () => {
            if (container.innerHTML !== '') container.innerHTML = '';
            chaveAgoraRenderizada = null;
        };

        const estado = obterEstadoAgora();
        if (!estado) return limpar();

        const { dia, tarifario, opcao, vista } = estado.sel;
        const dados = estado.dados;
        const i = estado.i;

        const precoKwh = dados.colunas[i];
        const omieKwh = dados.omie[i];
        const temPreco = (precoKwh !== null && precoKwh !== undefined && !isNaN(precoKwh));
        const temOmie = (omieKwh !== null && omieKwh !== undefined && !isNaN(omieKwh));
        if (!temPreco && !temOmie) return limpar();

        const chave = `${dia}|${tarifario}|${opcao}|${vista}|${i}|${precoKwh}|${omieKwh}`;
        if (chave === chaveAgoraRenderizada) return; // evita re-anúncios do aria-live
        chaveAgoraRenderizada = chave;

        const intervalo = `${inicioIntervalo(dados.categorias[i])}–${fimIntervalo(dados.categorias[i])}`;
        const isHoraria = (vista === "horaria");
        const sufixoMedia = isHoraria ? ' (média da hora)' : '';
        const decimais = isHoraria ? 4 : 5;

        const omieMwh = temOmie ? fmtPt(omieKwh * 1000, 2) : '—';
        const omieTip = temOmie
            ? `Preço do mercado grossista OMIE (Portugal) em ${intervalo}${sufixoMedia} — equivale a ${fmtPt(omieKwh, 5)} €/kWh`
            : 'Sem valor OMIE para este intervalo';
        const precoTip = temPreco
            ? `Preço de energia de ${tarifario} | ${opcao} em ${intervalo}${sufixoMedia} — inclui TAR de energia, sem IVA`
            : 'Sem preço para este intervalo';

        let html = '';
        html += `<div class="agora-chip periodo" title="Intervalo em curso, hora de Portugal continental">Agora · ${intervalo}</div>`;
        html += `<div class="agora-chip" title="${escAttr(omieTip)}">OMIE: <strong>${omieMwh} €/MWh</strong></div>`;
        // «Tarifário» e não «Comercializador»: é o preço do tarifário e opção escolhidos (o nome vai no tooltip)
        html += `<div class="agora-chip" title="${escAttr(precoTip)}">Tarifário: <strong>${temPreco ? fmtPt(precoKwh, decimais) + ' €/kWh' : '—'}</strong></div>`;

        container.innerHTML = html;
    }

    // --- MELHOR JANELA DE CONSUMO ---
    // Janela de N horas seguidas com o preço médio mais baixo. No dia de hoje
    // procura só a partir do intervalo em curso (o que já passou não serve para
    // planear); se já não couber no que resta do dia, usa a de amanhã.
    let htmlJanelaRenderizado = null;

    function getHorasJanela() {
        const v = document.querySelector('input[name="janela"]:checked')?.value;
        return janelaValida(v) ? parseInt(v, 10) : JANELA_PADRAO;
    }

    // inicioMax limita o ARRANQUE da janela, não o seu fim: é o que permite procurar
    // numa série de dois dias e mesmo assim obrigar a janela a começar hoje.
    // pesos (opcional): os kWh de cada intervalo da janela, na janela por energia. Com eles, a
    // média é pesada e vem também o custo (Σ kWh × €/kWh); sem eles, todos os intervalos pesam o mesmo.
    // fimMax (opcional): o último índice em que a janela pode acabar (a hora limite).
    function calcularMelhorJanela(dados, pontos, inicioMin, inicioMax, pesos, fimMax) {
        if (!dados || !Array.isArray(dados.colunas) || pontos <= 0) return null;
        const v = dados.colunas;
        const limiteNatural = v.length - pontos;
        let iMax = (inicioMax === undefined || inicioMax === null)
            ? limiteNatural
            : Math.min(inicioMax, limiteNatural);
        if (fimMax !== undefined && fimMax !== null) iMax = Math.min(iMax, fimMax - pontos + 1);
        const somaPesos = pesos ? pesos.reduce((s, p) => s + p, 0) : pontos;
        let melhor = null;
        for (let i = Math.max(0, inicioMin); i <= iMax; i++) {
            let soma = 0, valido = true;
            for (let k = 0; k < pontos; k++) {
                const x = v[i + k];
                if (x === null || x === undefined || isNaN(x)) { valido = false; break; }
                soma += pesos ? pesos[k] * x : x;
            }
            if (!valido) continue;
            const media = soma / somaPesos;
            if (!melhor || media < melhor.media) melhor = { i: i, fim: i + pontos - 1, media: media, custo: pesos ? soma : null };
        }
        return melhor;
    }

    // Renderiza a linha da melhor janela. Devolve {i, fim} quando a janela
    // pertence ao dia mostrado no gráfico (para desenhar a banda), senão null.
    function atualizarMelhorJanela() {
        const container = document.getElementById('janelaResultado');
        if (!container) return null;

        const limpar = () => {
            if (container.innerHTML !== '') container.innerHTML = '';
            htmlJanelaRenderizado = null;
            return null;
        };

        const sel = getSelecao();
        if (!sel) return limpar();

        const fonte = getFonteDadosAtual();
        const dados = fonte[sel.dia]?.[sel.tarifario]?.[sel.opcao];
        if (!dados) return limpar();

        const horas = getHorasJanela();
        // Por energia: os intervalos e os kWh de cada um saem dos kWh e dos kW escritos
        const porEnergia = getModoJanela() === 'energia';
        const plano = porEnergia ? planoEnergia(sel.vista) : null;
        janelaParaCalendario = null;
        const aviso = msg => {
            const html = `<span class="janela-chip subiu">${msg}</span>`;
            if (html !== htmlJanelaRenderizado) { container.innerHTML = html; htmlJanelaRenderizado = html; }
            return null;
        };
        if (porEnergia && !plano) return aviso(`Escreva a energia (até ${KWH_MAX} kWh) e a potência (até ${KW_MAX} kW)`);
        const pontos = plano ? plano.pontos : (sel.vista === "horaria" ? horas : horas * 4);
        const pesos = plano ? plano.pesos : undefined;
        const estadoAgora = obterEstadoAgora();
        const isHoje = !!estadoAgora;

        // Série de pesquisa: no dia de hoje anexa-se amanhã (quando já há dados) para a
        // janela poder ATRAVESSAR A MEIA-NOITE — 23:00→07:00 é o caso típico do carro
        // elétrico, e sem isto a melhor janela da noite ficava invisível. O arranque
        // continua obrigatoriamente em hoje (inicioMax): é a decisão de 2026-08-20 —
        // a resposta principal é sempre "ligue hoje", amanhã só acrescenta.
        const dadosAmanha = isHoje ? fonte[getAmanhaStr()]?.[sel.tarifario]?.[sel.opcao] : null;
        const nHoje = dados.colunas.length;
        let serie = dados;
        let inicioMax;
        if (dadosAmanha && Array.isArray(dadosAmanha.colunas)) {
            serie = {
                colunas: dados.colunas.concat(dadosAmanha.colunas),
                categorias: dados.categorias.concat(dadosAmanha.categorias)
            };
            inicioMax = nHoje - 1; // pode arrancar no último intervalo de hoje
        }

        // O intervalo em curso só conta até meio; a hora limite (se houver) fixa o último fim possível
        const inicioUtil = isHoje ? primeiroIntervaloUtil(estadoAgora, sel.vista) : 0;
        const limite = getLimiteJanela();
        const fimMax = fimMaxPorLimite(serie, nHoje, isHoje, plano);
        let melhor = calcularMelhorJanela(serie, pontos, inicioUtil, inicioMax, pesos, fimMax);
        let cats = serie.categorias;
        let dadosJanela = dados;  // dia de referência da média (o que está no gráfico)
        // Com limite, a janela encontrada cumpre-o sempre (também quando o limite cai amanhã e ainda não há
        // preços de amanhã: aí a janela é toda de hoje)
        let escopo = (isHoje ? ' · a partir de agora' : '') + (limite ? ` · até às ${textoLimite(isHoje)}` : '');
        let noGrafico = true;
        const cruzaMeiaNoite = !!melhor && melhor.fim >= nHoje;

        // Rede de segurança: nada serve a começar hoje (ex.: buracos nos dados do que
        // resta do dia) → mostrar a melhor janela de amanhã, como antes.
        if (!melhor && isHoje && dadosAmanha) {
            const melhorAmanha = calcularMelhorJanela(dadosAmanha, pontos, 0, undefined, pesos,
                fimMax === undefined ? undefined : fimMax - nHoje);
            if (melhorAmanha) {
                melhor = melhorAmanha;
                cats = dadosAmanha.categorias;
                dadosJanela = dadosAmanha;
                escopo = ' · amanhã' + (limite ? ` · até às ${textoLimite(isHoje)}` : '');
                noGrafico = false; // pertence a outro dia que não o do gráfico
            }
        }
        const oQueCurto = plano ? `${fmtNumCurto(plano.kwh)} kWh a ${fmtNumCurto(plano.kw)} kW (${fmtDuracao(plano.horas)})` : `${horas}h seguidas`;
        if (!melhor && limite && fimMax !== undefined) {
            return aviso(`${oQueCurto} não cabem ${isHoje ? 'entre agora e' : 'até'} as ${textoLimite(isHoje)}`);
        }
        if (!melhor && plano) {
            // A energia não cabe nos preços que já saíram, a contar de agora: conta só os intervalos
            // seguidos com preço (no último dia publicado falta a última hora)
            let livres = 0;
            for (let k = inicioUtil; k < serie.colunas.length && temValor(serie.colunas[k]); k++) livres++;
            const ateKwh = livres * (plano.slotMin / 60) * plano.kw;
            return aviso(`${fmtNumCurto(plano.kwh)} kWh a ${fmtNumCurto(plano.kw)} kW (${fmtDuracao(plano.horas)}) não cabem nos preços já publicados`
                + `${isHoje && !dadosAmanha ? ' (os de amanhã ainda não saíram)' : ''}: a esta potência, cabem até ${fmtNumCurto(Math.floor(ateKwh * 10) / 10)} kWh`);
        }
        if (!melhor) return limpar();

        // O fim já traz o " (2.ª)" da hora repetida; o início só o leva se a janela sair dela
        const inicio = inicioIntervalo(cats[melhor.i])
            + (ehRepetida(cats[melhor.i]) && !ehRepetida(cats[melhor.fim]) ? SUFIXO_REPETIDA : '');
        // Por energia, a hora a que acaba de facto (o último intervalo pode ficar a meio)
        const fim = plano ? fimExato(cats[melhor.fim], plano) : fimIntervalo(cats[melhor.fim]);
        const decimais = sel.vista === "horaria" ? 4 : 5;

        // Poupança face à média do dia a que a janela pertence. Quando a janela
        // atravessa a meia-noite a referência passa a ser os dois dias: quase todas
        // as horas dessa janela são de amanhã, e compará-las com a média do dia que
        // está a acabar não diz nada a quem quer decidir agora.
        const refMedia = cruzaMeiaNoite ? serie : dadosJanela;
        const validos = refMedia.colunas.filter(v => v !== null && v !== undefined && !isNaN(v));
        const mediaDia = validos.length > 0 ? validos.reduce((s, v) => s + v, 0) / validos.length : null;
        let chipPoupanca = '';
        if (mediaDia) {
            const diff = (melhor.media - mediaDia) / mediaDia * 100;
            const sinal = diff > 0 ? '+' : '';
            const tipPoupanca = cruzaMeiaNoite
                ? 'Preço médio da janela comparado com a média de hoje e de amanhã (a janela atravessa a meia-noite)'
                : `Preço médio da janela comparado com a média ${noGrafico ? 'do dia selecionado' : 'do dia de amanhã'}`;
            const rotuloRef = cruzaMeiaNoite ? 'média dos 2 dias' : 'média do dia';
            chipPoupanca = `<span class="janela-chip ${diff < 0 ? 'poupa' : 'subiu'}" title="${escAttr(tipPoupanca)}">${sinal}${fmtPt(diff, 1)}% vs. ${rotuloRef}</span>`;
        }

        // Aviso "amanhã ainda melhor": só quando estamos a ver hoje, a janela de hoje
        // cabe (não é já o recurso a amanhã) e a diferença é material. A resposta
        // principal é sempre a de hoje — este chip acrescenta, não substitui.
        // Se a janela já entra pela noite dentro, a de amanhã procura-se só depois de ela
        // acabar: propor horas que a própria janela já inclui seria redundante, mas uma
        // janela bem mais barata noutra altura de amanhã (o sol do meio-dia) não pode
        // ficar escondida (27/10 às 19h: 23:30–01:30 a 0,332 contra 09:30–11:30 a 0,170).
        // Com hora limite, não: proporia horas depois dela
        const chipAmanha = (isHoje && noGrafico && !limite)
            ? construirChipAmanha(fonte, sel, pontos, melhor, decimais, cruzaMeiaNoite ? melhor.fim - nHoje : -1, plano) : '';

        // Por energia: o custo da energia e quanto poupa face a começar no intervalo em curso
        let chipsEnergia = '';
        if (plano && melhor.custo !== null) {
            const tipCusto = `Custo de ${fmtNumCurto(plano.kwh)} kWh a ${fmtNumCurto(plano.kw)} kW nesta janela, ao preço de ${sel.tarifario} | ${sel.opcao} — inclui TAR de energia, sem IVA nem termo fixo`;
            chipsEnergia += `<span class="janela-chip" title="${escAttr(tipCusto)}"><strong>${fmtPt(melhor.custo, 2)} €</strong> de energia</span>`;
            if (isHoje && noGrafico) {
                const ja = calcularMelhorJanela(serie, pontos, inicioUtil, inicioUtil, pesos, fimMax);
                if (ja && ja.i === inicioUtil) {
                    const dif = ja.custo - melhor.custo;
                    const tipJa = `Se começar já (às ${inicioIntervalo(serie.categorias[inicioUtil])}), a mesma energia custa ${fmtPt(ja.custo, 2)} €`;
                    chipsEnergia += dif < 0.005
                        ? `<span class="janela-chip poupa" title="${escAttr(tipJa)}">começar já é o mais barato</span>`
                        : `<span class="janela-chip poupa" title="${escAttr(tipJa)}">−${fmtPt(dif, 2)} € vs. começar já</span>`;
                }
            }
        }

        const marcaAmanha = cruzaMeiaNoite ? '<span class="janela-escopo"> (acaba amanhã)</span>' : '';
        const fimTexto = cruzaMeiaNoite ? `${fim} de amanhã` : fim;
        const oQue = plano
            ? `A janela mais barata para ${fmtNumCurto(plano.kwh)} kWh a ${fmtNumCurto(plano.kw)} kW (${fmtDuracao(plano.horas)} seguidas)`
            : `As ${horas}h seguidas mais baratas`;
        const tipLimite = limite ? ` Tem de acabar até às ${textoLimite(isHoje)}.` : '';
        const tipPeriodo = (cruzaMeiaNoite
            ? `${oQue} a contar do intervalo em curso. Começa hoje às ${inicio} e termina às ${fim} de amanhã.`
            : `${oQue}${isHoje && noGrafico ? ', a contar do intervalo em curso' : ''}.`) + tipLimite;
        const tipPreco = `Preço médio de energia entre as ${inicio} e as ${fimTexto}, para ${sel.tarifario} | ${sel.opcao} — inclui TAR de energia, sem IVA`;

        // O evento para o calendário: o dia de cada índice (a série pode ter hoje e amanhã)
        const diaDe = k => (noGrafico && k < nHoje) ? sel.dia : getAmanhaStr();
        const minSlot = sel.vista === 'horaria' ? 60 : 15;
        const iniCal = instanteLisboa(diaDe(melhor.i), inicioIntervalo(cats[melhor.i]));
        // ao minuto, como a hora do fim que se mostra (o último intervalo da energia é fracionário)
        const fimCal = new Date(instanteLisboa(diaDe(melhor.fim), inicioIntervalo(cats[melhor.fim])).getTime()
            + Math.round(plano ? plano.resto * plano.slotMin : minSlot) * 60000);
        const [dCal, mCal, aCal] = diaDe(melhor.i).split('/');
        janelaParaCalendario = {
            ini: iniCal, fim: fimCal,
            titulo: plano ? `⚡ Melhor janela: ${fmtNumCurto(plano.kwh)} kWh a ${fmtNumCurto(plano.kw)} kW` : `⚡ Melhor janela de ${horas}h`,
            descricao: `${sel.tarifario} | ${sel.opcao}: ${fmtPt(melhor.media, decimais)} €/kWh médios`
                + (plano && melhor.custo !== null ? `, ${fmtPt(melhor.custo, 2)} € de energia` : '')
                + ` (com TAR de energia, sem IVA). Das ${inicio} às ${fimTexto}.\nPreços horários: https://www.tiagofelicia.pt/precos-horarios`,
            url: 'https://www.tiagofelicia.pt/precos-horarios' + parametrosDoLink,
            nome: `${aCal}${mCal}${dCal}-${inicio.slice(0, 5).replace(':', '')}`
        };
        const chipCalendario = `<button type="button" class="janela-chip calendario" title="Descarregar um evento (.ics) com esta janela, para o calendário do telemóvel ou do computador avisar 5 minutos antes" aria-label="Adicionar ao calendário">📅<span class="so-largo"> Calendário</span></button>`;

        const html =
            `<span class="janela-chip periodo" title="${escAttr(tipPeriodo)}">${inicio}–${fim}${marcaAmanha}<span class="janela-escopo">${escopo}</span></span>` +
            `<span class="janela-chip" title="${escAttr(tipPreco)}"><strong>${fmtPt(melhor.media, decimais)} €/kWh</strong> médios</span>` +
            chipsEnergia +
            chipPoupanca +
            chipAmanha +
            chipCalendario;

        if (html !== htmlJanelaRenderizado) {
            container.innerHTML = html;
            htmlJanelaRenderizado = html;
        }

        // A banda só pode ir até ao fim do dia desenhado: quando a janela atravessa a
        // meia-noite, corta-se aqui e assinala-se com a seta na etiqueta.
        return noGrafico
            ? { i: melhor.i, fim: Math.min(melhor.fim, nHoje - 1), cortada: cruzaMeiaNoite }
            : null;
    }

    // Limiares do aviso de amanhã: exige ganho relativo E absoluto. Só a percentagem
    // engana — com preços muito baixos, 0,02 vs 0,03 €/kWh são -33% que não justificam
    // adiar uma máquina de lavar.
    const GANHO_MIN_PCT = 15;
    const GANHO_MIN_KWH = 0.03;

    // fimJaIncluido: índice (em amanhã) onde acaba a janela de hoje quando ela atravessa a
    // meia-noite, ou -1; a janela de amanhã só pode começar depois dele.
    // plano: o da janela por energia (null na duração), para a de amanhã ter os mesmos pesos.
    function construirChipAmanha(fonte, sel, pontos, melhorHoje, decimais, fimJaIncluido, plano) {
        // Preços negativos ou nulos: a comparação relativa deixa de fazer sentido
        if (!(melhorHoje.media > 0)) return '';

        const amanhaStr = getAmanhaStr();
        const dadosAmanha = fonte[amanhaStr]?.[sel.tarifario]?.[sel.opcao];
        const cruza = fimJaIncluido >= 0;
        const melhorAmanha = calcularMelhorJanela(dadosAmanha, pontos, cruza ? fimJaIncluido + 1 : 0, undefined, plano ? plano.pesos : undefined);
        if (!melhorAmanha) return '';

        const ganhoAbs = melhorHoje.media - melhorAmanha.media;
        const ganhoPct = ganhoAbs / melhorHoje.media * 100;
        if (ganhoPct < GANHO_MIN_PCT || ganhoAbs < GANHO_MIN_KWH) return '';

        const inicio = inicioIntervalo(dadosAmanha.categorias[melhorAmanha.i]);
        const fim = plano ? fimExato(dadosAmanha.categorias[melhorAmanha.fim], plano) : fimIntervalo(dadosAmanha.categorias[melhorAmanha.fim]);
        const custoAmanha = plano && melhorAmanha.custo !== null ? ` Custaria ${fmtPt(melhorAmanha.custo, 2)} € (hoje, ${fmtPt(melhorHoje.custo, 2)} €).` : '';
        const tip = `Clique para ver amanhã no gráfico. A melhor janela de amanhã fica ${fmtPt(ganhoPct, 0)}% mais barata (menos ${fmtPt(ganhoAbs, decimais)} €/kWh) do que a melhor ${cruza ? 'a começar hoje (que acaba amanhã às ' + fimIntervalo(dadosAmanha.categorias[fimJaIncluido]) + ')' : 'que resta hoje'}.${custoAmanha}`;

        // "ainda melhor" desaparece em ecrãs estreitos (CSS), para o chip caber numa linha
        return `<button type="button" class="janela-chip amanha" data-dia="${escAttr(amanhaStr)}" title="${escAttr(tip)}">` +
               `Amanhã<span class="so-largo"> ainda melhor</span>: <strong>${inicio}–${fim}</strong> · ${fmtPt(melhorAmanha.media, decimais)} €/kWh (-${fmtPt(ganhoPct, 0)}%)</button>`;
    }

    // Clique no chip de amanhã → muda o seletor do dia, para o gráfico acompanhar
    function ligarChipAmanha() {
        const container = document.getElementById('janelaResultado');
        if (!container) return;
        container.addEventListener('click', function (e) {
            if (e.target.closest('.janela-chip.calendario')) { descarregarCalendario(); return; }
            const btn = e.target.closest('.janela-chip.amanha');
            if (!btn) return;
            const diaSelect = document.getElementById('dropdownDia');
            const dia = btn.getAttribute('data-dia');
            if (!diaSelect || !dia) return;
            if (Array.from(diaSelect.options).some(o => o.value === dia)) {
                diaSelect.value = dia;
                diaSelect.dispatchEvent(new Event('change'));
            }
        });
    }

    // --- BANDAS DO GRÁFICO ("Agora" e "Melhor janela") ---
    // Ambas têm id para poderem ser trocadas sem redesenhar o gráfico, mantendo
    // os chips e o gráfico sincronizados quando vira o quarto de hora.
    const ID_BANDA_AGORA = 'banda-agora';
    const ID_BANDA_JANELA = 'banda-janela';
    let idxBandaAgora = -1;      // índice marcado pela banda "Agora" no gráfico atual
    let janelaNoGrafico = null;  // {i, fim} da banda "Melhor janela" no gráfico atual

    function opcoesBandaAgora(idx) {
        return {
            id: ID_BANDA_AGORA,
            from: idx - 0.5,
            to: idx + 0.5,
            color: 'rgba(255, 165, 0, 0.3)',
            label: {
                text: 'Agora',
                // textOverflow: o Highcharts corta a etiqueta à largura da banda e um
                // quarto de hora tem ~8px, o que deixava o texto vazio no gráfico.
                style: { color: '#D98A00', fontWeight: 'bold', textOverflow: 'none', whiteSpace: 'nowrap' },
                align: 'center',
                verticalAlign: 'top',
                y: 15
            },
            zIndex: 3
        };
    }

    // Deitado pelo limite do style.css (que dá a altura de 1500px): a largura da janela. Pela do gráfico (maxWidth),
    // deitava-se com a altura do computador entre 601 e 655px e nas imagens exportadas, que têm 600px por omissão
    function graficoDeitado() {
        return window.innerWidth <= 600;
    }

    function opcoesBandaJanela(i, fim, cortada, nCats) {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        // A etiqueta é centrada na banda e tem ~75px de largura: se o centro da banda
        // cair perto de um extremo do eixo, o texto sai do gráfico e é cortado (foi o
        // que aconteceu com a janela das 23:30, encostada à meia-noite). Nesses casos
        // encosta-se ao lado de dentro. A margem é meia etiqueta convertida em pontos
        // do eixo (~5% do total, tanto na vista horária como na quarto-horária).
        const centro = (i + fim) / 2;
        const margem = (nCats || 0) * 0.05;
        let align = 'center';
        if (nCats && centro > nCats - 1 - margem) align = 'right';
        else if (nCats && centro < margem) align = 'left';
        // No telemóvel o gráfico está deitado: a etiqueta vai para o canto de baixo, à direita, onde não toca nos
        // valores das barras (o Highcharts esconde as etiquetas que se tocam)
        const deitado = graficoDeitado();
        const banda = { id: ID_BANDA_JANELA, from: i - 0.5, to: fim + 0.5 };
        // Duas bandas com o mesmo id: a verde fica atrás das barras, a outra só leva a etiqueta, à frente delas
        return [{
            ...banda,
            color: isDark ? 'rgba(84, 130, 53, 0.28)' : 'rgba(84, 130, 53, 0.14)',
            borderColor: 'rgba(84, 130, 53, 0.55)',
            borderWidth: 1,
            zIndex: 2
        }, {
            ...banda,
            color: 'none',
            label: {
                // A seta assinala que a janela continua para lá da meia-noite
                text: cortada ? 'Melhor janela →' : 'Melhor janela',
                style: { color: isDark ? '#A9D08E' : '#3F6128', fontWeight: 'bold', fontSize: '10px', textOverflow: 'none', whiteSpace: 'nowrap', textOutline: `3px ${isDark ? '#1e293b' : '#ffffff'}` },
                align: deitado ? 'right' : align,
                x: deitado ? -5 : 0,
                verticalAlign: deitado ? 'bottom' : 'top',
                y: deitado ? -4 : 32 // ao centro, abaixo da etiqueta "Agora" (y: 15), para as duas não se sobreporem
            },
            zIndex: 4
        }];
    }

    function sincronizarBandaAgora() {
        const eixo = chartInstance && chartInstance.xAxis && chartInstance.xAxis[0];
        if (!eixo) return;
        const estado = obterEstadoAgora();
        const idxNovo = estado ? estado.i : -1;
        if (idxNovo === idxBandaAgora) return;
        if (idxBandaAgora >= 0) eixo.removePlotBand(ID_BANDA_AGORA);
        if (idxNovo >= 0) eixo.addPlotBand(opcoesBandaAgora(idxNovo));
        idxBandaAgora = idxNovo;
    }

    function sincronizarBandaJanela(janela) {
        const eixo = chartInstance && chartInstance.xAxis && chartInstance.xAxis[0];
        if (!eixo) return;
        const igual = (!janela && !janelaNoGrafico) ||
                      (janela && janelaNoGrafico && janela.i === janelaNoGrafico.i &&
                       janela.fim === janelaNoGrafico.fim && janela.cortada === janelaNoGrafico.cortada);
        if (igual) return;
        if (janelaNoGrafico) eixo.removePlotBand(ID_BANDA_JANELA);
        if (janela) opcoesBandaJanela(janela.i, janela.fim, janela.cortada, (eixo.categories || []).length).forEach(b => eixo.addPlotBand(b));
        janelaNoGrafico = janela;
    }

    // --- VISIBILIDADE DO TOGGLE "SOBREPOR AMANHÃ" ---
    // Mostrar apenas quando: dia selecionado = hoje, AND amanhã existe no dataset para (tarifário, opção).
    function atualizarVisibilidadeSobreporAmanha() {
        const container = document.getElementById('sobreporAmanhaContainer');
        const checkbox = document.getElementById('checkboxSobreporAmanha');
        if (!container || !checkbox) return;

        const dia = document.getElementById('dropdownDia').value;
        const tarifario = document.getElementById('dropdownTarifario').value;
        const opcao = document.getElementById('dropdownOpcao').value;
        const hojeStr = getHojeStr();
        const amanhaStr = getAmanhaStr();

        const isHoje = (dia === hojeStr);
        const amanhaTemDados = !!(dadosEstruturados[amanhaStr]?.[tarifario]?.[opcao]);

        if (isHoje && amanhaTemDados) {
            container.style.display = 'flex';
        } else {
            container.style.display = 'none';
            if (checkbox.checked) checkbox.checked = false;
        }
    }

    // --- DESENHO DO GRÁFICO ---
    window.desenhaGrafico = function() {
        const dia = document.getElementById("dropdownDia").value;
        const tarifario = document.getElementById("dropdownTarifario").value;
        const opcao = document.getElementById("dropdownOpcao").value;

        const vista = getVistaAtual();
        const fonte = getFonteDadosAtual();
        const dados = fonte[dia]?.[tarifario]?.[opcao];
        if (!dados) return;

        // Texto da checkbox do simulador, conforme vista
        const lblSim = document.getElementById('labelSimular');
        if (lblSim) lblSim.textContent = vista === "horaria" ? "Simular consumos horários?" : "Simular consumos quarto-horários?";
        // Preenchimento «na melhor janela de Nh»: acompanha a duração escolhida
        const optJanela = document.querySelector('#preencherModo option[value="janela"]');
        // No dia de hoje, a janela do «Repartir» procura-se a partir de agora, como a de cima
        const sufixoRep = dia === getHojeStr() ? ' a partir de agora' : ' do dia';
        if (optJanela) optJanela.textContent = `na melhor janela de ${getHorasJanela()}h${sufixoRep}`;
        // … e «na melhor janela para N kWh a P kW», com os valores da janela por energia
        const optEnergia = document.querySelector('#preencherModo option[value="energia"]');
        const energiaAtual = getEnergiaJanela();
        if (optEnergia) optEnergia.textContent = energiaAtual
            ? `na melhor janela para ${fmtNumCurto(energiaAtual.kwh)} kWh a ${fmtNumCurto(energiaAtual.kw)} kW${sufixoRep}`
            : 'na melhor janela para a energia da «Melhor janela»';
        aplicarModoJanela();

        // Atualizar visibilidade do checkbox "Sobrepor amanhã" antes de o lermos
        atualizarVisibilidadeSobreporAmanha();
        const sobreporAmanhaActivo = document.getElementById("checkboxSobreporAmanha")?.checked;
        const amanhaStr = getAmanhaStr();
        const dadosAmanha = (sobreporAmanhaActivo && dia === getHojeStr())
            ? fonte[amanhaStr]?.[tarifario]?.[opcao]
            : null;

        // --- Atualizar URL com o estado atual (Omitir valores por defeito) ---
        (function() {
            const hojeStr = getHojeStr();
            const diaSelect = document.getElementById("dropdownDia");
            const tarifarioSelect = document.getElementById("dropdownTarifario");
            const opcaoSelect = document.getElementById("dropdownOpcao");

            let diaParam;
            if (dia === hojeStr) diaParam = 'hoje';
            else if (dia === amanhaStr) diaParam = 'amanha';
            else diaParam = diaSelect.selectedIndex.toString();

            const tarifarioParam = tarifarioSelect.selectedIndex.toString();
            const opcaoParam = opcaoSelect.selectedIndex.toString();

            // A duração da janela acompanha o link e fica guardada para a visita seguinte
            const horasJanela = getHorasJanela();
            guardarJanela(horasJanela);
            // A janela por energia também: a forma, os kWh e os kW
            const modoJanela = getModoJanela();
            guardarEnergia();
            const g = energiaGuardadaAoAbrir;
            // A hora limite também, e só deixa o link limpo se for a que estava guardada ao abrir
            guardarLimite();
            const limiteAtual = getLimiteJanela() || '';
            const janelaPadrao = (modoJanela === 'energia'
                ? !!(g && g.modo === 'energia' && energiaAtual && energiaAtual.kwh === g.kwh && energiaAtual.kw === g.kw)
                : (horasJanela === JANELA_PADRAO || horasJanela === janelaGuardadaAoAbrir))
                && limiteAtual === limiteGuardadoAoAbrir;

            // Verifica se as opções atuais são aquelas com que a página abre neste browser
            const nomesTarifarios = Array.from(tarifarioSelect.options, o => o.value);
            const nomesOpcoes = Array.from(opcaoSelect.options, o => o.value);
            const isDefault = (diaParam === 'hoje'
                               && tarifarioSelect.selectedIndex === indiceTarifarioInicial(nomesTarifarios)
                               && opcaoSelect.selectedIndex === indiceOpcaoInicial(nomesOpcoes)
                               && janelaPadrao);

            const qp = new URLSearchParams();
            qp.set('dia', diaParam);
            qp.set('tarifario', tarifarioParam);
            qp.set('opcao', opcaoParam);
            if (modoJanela === 'energia' && energiaAtual) {
                qp.set('kwh', String(energiaAtual.kwh));
                qp.set('kw', String(energiaAtual.kw));
            } else if (horasJanela !== JANELA_PADRAO) qp.set('janela', horasJanela.toString());
            if (limiteAtual) qp.set('ate', limiteAtual);

            // Se for o estado com que a página abre, limpa a querystring mantendo o link limpo
            window.history.replaceState(null, '', isDefault ? window.location.pathname : '?' + qp.toString());

            // Para outras pessoas ou aparelhos, só fica limpo nos valores de omissão do site
            const deOmissao = diaParam === 'hoje'
                && tarifarioSelect.selectedIndex === indiceTarifarioPadrao(nomesTarifarios) && opcaoParam === '0'
                && modoJanela === 'duracao' && horasJanela === JANELA_PADRAO && !limiteAtual;
            parametrosDoLink = deOmissao ? '' : '?' + qp.toString();
        })();

        mostrarFormula(tarifario, dadosEstruturados[dia]?.[tarifario]?.[opcao]);

        // Mini-resumo do dia (chips acima do gráfico) + preços do intervalo em curso
        atualizarMiniResumo(dados, fonte, dia, tarifario, opcao);
        // «Ver também»: o OMIE Diário no mesmo dia ("28/10/2026" → ?data=2026-10-28)
        const ligacaoOmieDiario = document.getElementById('verOmieDiario');
        if (ligacaoOmieDiario && /^\d{2}\/\d{2}\/\d{4}$/.test(dia)) {
            const [dd, mm, aaaa] = dia.split('/');
            ligacaoOmieDiario.href = `/omie-diario?data=${aaaa}-${mm}-${dd}`;
        }
        // Força o redesenho das linhas "Agora"/"Melhor janela" após mudar dia/tarifário/opção/vista
        chaveAgoraRenderizada = null;
        htmlJanelaRenderizado = null;
        atualizarPrecosAgora();
        const janela = atualizarMelhorJanela();

        // Destruir gráfico existente se houver
        if (chartInstance) {
            chartInstance.destroy();
            chartInstance = null;
        }

        // Atualiza a tabela se a checkbox estiver ativa
        if (document.getElementById("checkboxSimular").checked) {
            prepararDadosTabela(dia, tarifario, opcao, vista);
            document.getElementById("tabelaContainer").style.display = "block";
        }

        // Guard: se o Highcharts não carregou (teste local), não crashar
        if (typeof Highcharts === 'undefined') {
            const container = document.getElementById("container-chart");
            if (container) container.innerHTML = "<p style='color:orange; text-align:center; padding:20px;'>⚠️ Highcharts não disponível (teste local). O gráfico requer ligação ao CDN.</p>";
            return;
        }

        // Lógica de Quartis
        const quartis = calcularQuartisEstatisticos(dados.colunas);
        const Q1 = quartis.q1;
        const Q2 = quartis.q2;
        const Q3 = quartis.q3;

        // Stacks de cores
        const stack1 = dados.colunas.map(v => v !== null && v <= Q1 ? v : null);
        const stack2 = dados.colunas.map(v => v !== null && v > Q1 && v <= Q2 ? v : null);
        const stack3 = dados.colunas.map(v => v !== null && v > Q2 && v <= Q3 ? v : null);
        const stack4 = dados.colunas.map(v => v !== null && v > Q3 ? v : null);

        // Lógica "Agora"
        const agoraLisboa = getAgoraLisboa();
        const isHoje = (dia === agoraLisboa.dia);
        // Índice "Agora" depende da vista: 0..23 (horária) ou 0..95 (QH)
        const idxAgora = encontrarIndiceAgora(dados, vista, agoraLisboa);

        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        const chartTextColor = isDark ? '#e2e8f0' : '#333';
        const chartBg = isDark ? '#1e293b' : '#ffffff';
        const omieLineColor = isDark ? '#e2e8f0' : 'black';

        let xAxisConfig = {
            categories: dados.categorias,
            labels: { rotation: -45, style: { fontSize: '10px', color: chartTextColor } },
            plotBands: [],
            crosshair: true
        };

        // Bandas "Melhor janela" (por baixo) e "Agora" (por cima). Os índices ficam
        // guardados para que o setInterval as possa mover sem redesenhar o gráfico.
        janelaNoGrafico = null;
        if (janela) {
            xAxisConfig.plotBands.push(...opcoesBandaJanela(janela.i, janela.fim, janela.cortada, dados.categorias.length));
            janelaNoGrafico = janela;
        }

        idxBandaAgora = -1;
        if (isHoje && idxAgora >= 0 && idxAgora < dados.categorias.length) {
            xAxisConfig.plotBands.push(opcoesBandaAgora(idxAgora));
            idxBandaAgora = idxAgora;
        }

        // Largura das barras adaptada à vista (24 vs 96 pontos)
        const pointWidthDesktop = vista === "horaria" ? 22 : 9;
        const pointWidthMobile  = vista === "horaria" ? 22 : 15;
        // Espaçamento entre etiquetas no mobile (horária = de 2 em 2; QH = de 4 em 4 = hora a hora)
        const labelStepMobile = vista === "horaria" ? 2 : 4;
        // Casas decimais: QH = 5 (mais detalhe); H = 4 (mais legível)
        const decimaisPreco = vista === "horaria" ? 4 : 5;

        // DataLabels acima/à frente das barras — só na vista Horária (24 barras cabem; em QH ficaria poluído)
        // Caixa com fundo semi-transparente para contraste, sobretudo quando o valor calha sobre a linha do eixo Y
        const dataLabelsBarra = vista === "horaria" ? {
            enabled: true,
            formatter: function () {
                return (this.y === null || this.y === undefined) ? '' : this.y.toFixed(4).replace('.', ',');
            },
            style: { fontSize: '10px', color: chartTextColor, textOutline: 'none', fontWeight: 'normal' },
            backgroundColor: isDark ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 255, 255, 0.9)',
            borderColor: isDark ? '#475569' : '#dee2e6',
            borderRadius: 3,
            borderWidth: 1,
            padding: 3,
            y: -10, // Sobe a caixa para libertar o topo da barra (Highcharts default é -6)
            crop: false,
            overflow: 'allow',
            inside: false
        } : { enabled: false };

        const seriesArr = [
            { name: "Baixo", color: "#548235", data: stack1.map(v => ({ y: v, color: v < 0 ? 'red' : '#548235' })), stack: "stack1", pointWidth: pointWidthDesktop, dataLabels: dataLabelsBarra },
            { name: "Baixo/Médio", color: "#C5E0B4", data: stack2.map(v => ({ y: v, color: v < 0 ? 'red' : '#C5E0B4' })), stack: "stack1", pointWidth: pointWidthDesktop, dataLabels: dataLabelsBarra },
            { name: "Médio/Elevado", color: "#FFD966", data: stack3.map(v => ({ y: v, color: v < 0 ? 'red' : '#FFD966' })), stack: "stack1", pointWidth: pointWidthDesktop, dataLabels: dataLabelsBarra },
            { name: "Elevado", color: "red", data: stack4.map(v => ({ y: v, color: v < 0 ? 'red' : 'red' })), stack: "stack1", pointWidth: pointWidthDesktop, dataLabels: dataLabelsBarra },
            { name: "OMIE PT", type: "line", data: dados.omie, color: omieLineColor, marker: { enabled: false } },
            { name: "TAR", type: "line", data: dados.tar, color: "#B4C7E7", marker: { enabled: false }, visible: false },
            { name: "OMIE*Perdas+TAR", type: "line", data: dados.omieTar, color: "#D3B5E9", marker: { enabled: false }, visible: false }
        ];

        // ERC previsto (linha opcional, como a TAR): só nos tarifários que o aplicam
        // ao quarto de hora. Vem em €/MWh no CSV; passa a €/kWh para partilhar o eixo.
        if (Array.isArray(dados.erc) && dados.erc.some(v => v !== null && !isNaN(v))) {
            seriesArr.push({
                name: "ERC previsto", type: "line", color: "#F4B183", marker: { enabled: false }, visible: false,
                data: dados.erc.map(v => (v === null || isNaN(v)) ? null : v / 1000)
            });
        }

        // Linha tracejada com os preços de amanhã, quando aplicável. Alinhada pela hora de cada
        // intervalo e não pela posição: na véspera de uma mudança de hora os dois dias têm um
        // n.º diferente de quartos de hora (96 contra 92 ou 100).
        if (dadosAmanha && Array.isArray(dadosAmanha.colunas)) {
            const amanhaPorHora = new Map();
            dadosAmanha.categorias.forEach((c, i) => {
                if (!ehRepetida(c) && !amanhaPorHora.has(inicioIntervalo(c))) amanhaPorHora.set(inicioIntervalo(c), dadosAmanha.colunas[i]);
            });
            const amanhaAlinhado = dados.categorias.map(c => {
                const v = ehRepetida(c) ? undefined : amanhaPorHora.get(inicioIntervalo(c));
                return v === undefined ? null : v;
            });
            seriesArr.push({
                name: `Amanhã (${amanhaStr})`,
                type: 'line',
                data: amanhaAlinhado,
                color: '#8e44ad',
                dashStyle: 'ShortDash',
                lineWidth: 2,
                marker: { enabled: false },
                zIndex: 4
            });
        }

        chartInstance = Highcharts.chart("container-chart", {
            chart: {
                type: "column",
                marginTop: 30,
                backgroundColor: chartBg,
                style: { color: chartTextColor }
            },
            title: { text: `${tarifario} | ${opcao} | ${diaPorExtenso(dia)}`, style: { color: chartTextColor } },
            xAxis: xAxisConfig,
            yAxis: { title: { text: "", style: { color: chartTextColor } }, labels: { formatter: function () { return `${String(this.value).replace('.', ',')} €/kWh`; }, style: { color: chartTextColor } } },
            legend: { itemStyle: { color: chartTextColor } },
            tooltip: { pointFormatter: function () { return `<span style="color:${this.color}">●</span> ${this.series.name}: <b>${formatValue(this.y, decimaisPreco)}</b><br/>`; } },
            series: seriesArr,
            credits: { enabled: false },
            exporting: {
                enabled: !ABERTA_PELO_ICONE,
                // A imagem exportada fica como no ecrã: deitada e alta no telemóvel, em pé e larga no computador
                sourceWidth: graficoDeitado() ? 600 : 1200,
                sourceHeight: graficoDeitado() ? 1500 : 500
            },

            // Desliga o pixel-snapping das colunas/barras para que o centro visual da coluna
            // bata certo com o ponto da linha (que usa posições fracionais).
            // As quatro cores são quatro séries, mas em cada hora só uma tem barra: agrupadas, o Highcharts
            // punha-as lado a lado e cada barra ficava desviada da sua hora, conforme a cor.
            plotOptions: {
                column: { crisp: false, grouping: false },
                bar:    { crisp: false, grouping: false }
            },

            // --- RESPONSIVIDADE COM HIGHCHARTS ---
            responsive: {
                rules: [{
                    condition: {
                        callback: graficoDeitado // Telemóveis
                    },
                    chartOptions: {
                        chart: {
                            type: 'bar',  // Barras horizontais
                            marginTop: null, // Sem margem fixa: o título ocupa 2 ou 3 linhas e tapava as 00:00
                            marginLeft: 65 // Espaço para as etiquetas das horas à esquerda
                        },
                        xAxis: {
                            reversed: true, // 00:00 no topo
                            labels: {
                                // Quarto-horária: só a hora de início. O intervalo inteiro («[09:00-09:15[») não cabe
                                // e saía cortado; na horária há espaço para ele, em duas linhas
                                formatter: vista === "horaria" ? undefined : function () { return inicioIntervalo(String(this.value)); },
                                rotation: 0,
                                step: labelStepMobile, // Etiqueta a cada N pontos (varia entre H e QH)
                                style: {
                                    fontSize: '11px',
                                    color: chartTextColor
                                }
                            },
                            tickInterval: 1
                        },
                        yAxis: {
                            labels: {
                                align: 'left',
                                x: 0,
                                y: -2,
                                style: { color: chartTextColor }
                            },
                            title: {
                                text: '€/kWh',
                                align: 'high',
                                style: { color: chartTextColor }
                            }
                        },
                        plotOptions: {
                            column: { crisp: false },
                            bar:    { crisp: false },
                            series: {
                                pointWidth: pointWidthMobile,
                                pointPadding: 0.1,
                                groupPadding: 0
                            }
                        }
                    }
                }]
            }
        });

        // O resto do código (tooltip automático) mantém-se igual
        if (isHoje) {
            setTimeout(() => {
                try {
                    if (idxAgora >= 0 && idxAgora < dados.categorias.length) {
                        const seriesEnergia = chartInstance.series.slice(0, 4);
                        let targetPoint = null;
                        for (const serie of seriesEnergia) {
                            const point = chartInstance.series[serie.index].points[idxAgora];
                            if (point && point.y !== null) {
                                targetPoint = point;
                                break;
                            }
                        }
                        if (targetPoint) {
                            chartInstance.xAxis[0].drawCrosshair(null, targetPoint);
                            chartInstance.tooltip.refresh(targetPoint);
                        }
                    }
                } catch (e) {
                    console.error("Erro tooltip:", e);
                }
            }, 0);
        }

        // --- FORÇAR REFLOW APÓS CRIAÇÃO ---
        setTimeout(() => {
            if (chartInstance) {
                chartInstance.reflow();
            }
        }, 100);
    };

    // Event listener para resize que redesenha o gráfico
    let resizeTimer;
    let lastWidth = window.innerWidth;
    
    window.addEventListener('resize', function() {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function() {
            const currentWidth = window.innerWidth;
            const wasDesktop = lastWidth > 600;
            const isDesktop = currentWidth > 600;
            
            // Se mudou entre desktop e mobile, redesenhar
            if (wasDesktop !== isDesktop) {
                desenhaGrafico();
            } else if (chartInstance) {
                // Apenas reflow se manteve no mesmo modo
                chartInstance.reflow();
            }
            
            lastWidth = currentWidth;
        }, 250);
    });

    // «Partilhar» (como no omie e no omie-diario): o link do que se está a ver — dia, tarifário, opção e
    // janela — e um resumo do dia. No telemóvel abre a partilha do sistema; senão copia.
    window.partilharDia = async function() {
        const dia = document.getElementById('dropdownDia').value;
        const tarifario = document.getElementById('dropdownTarifario').value;
        const opcaoSel = document.getElementById('dropdownOpcao');
        const opcao = opcaoSel.options[opcaoSel.selectedIndex]?.text || '';
        // Texto do chip sem a versão curta do telemóvel (.so-estreito), que também está no HTML
        const limpo = el => { const c = el.cloneNode(true); c.querySelectorAll('.so-estreito').forEach(s => s.remove()); return (c.textContent || '').replace(/\s+/g, ' ').trim(); };
        const chips = Array.from(document.querySelectorAll('#miniResumo .mini-resumo-chip'), limpo);
        // 1.ª linha da janela sem o «· a partir de agora» (relativo ao momento) e 2.ª com o preço médio
        const janela = (document.getElementById('janelaResultado')?.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
        const horas = document.querySelector('input[name="janela"]:checked')?.value;
        const ene = getModoJanela() === 'energia' ? getEnergiaJanela() : null;
        const rotJanela = ene ? `Melhor janela para ${fmtNumCurto(ene.kwh)} kWh a ${fmtNumCurto(ene.kw)} kW` : (horas ? `Melhor janela de ${horas}h` : '');
        // Por energia, também o custo (o 3.º chip)
        const linhaJanela = janela.length >= 2 && rotJanela
            ? `${rotJanela}: ${janela[0].split(' · ')[0]} · ${janela[1]}${ene && janela[2] ? ' · ' + janela[2] : ''}` : '';
        const resumo = [`⚡ Preços horários — ${tarifario} (${opcao})`, etiquetaDia(dia), ...chips, linhaJanela].filter(Boolean).join('\n');
        const url = window.location.origin + window.location.pathname + parametrosDoLink;
        const textoCompleto = `${resumo}\n${url}`;
        if (navigator.share) {
            try { await navigator.share({ title: 'Preços horários — Tiago Felícia', text: resumo, url }); return; }
            catch (e) { if (e && e.name === 'AbortError') return; }
        }
        try {
            await navigator.clipboard.writeText(textoCompleto);
            avisoToast('✓ Link e resumo copiados');
        } catch (e) {
            prompt('Copie este link:', textoCompleto);
        }
    };

    // Aviso breve no canto (o do Partilhar; também o dos preços de amanhã e do preenchimento)
    function avisoToast(msg) {
        const antigo = document.getElementById('toast-feedback');
        if (antigo) antigo.remove();
        const t = document.createElement('div');
        t.id = 'toast-feedback';
        t.className = 'toast-feedback';
        t.setAttribute('role', 'status');
        t.textContent = msg;
        document.body.appendChild(t);
        setTimeout(() => t.remove(), 2500);
    }

    window.controlarTabela = function() {
        const checkbox = document.getElementById("checkboxSimular");
        const tabelaContainer = document.getElementById("tabelaContainer");

        if (checkbox.checked) {
            const dia = document.getElementById("dropdownDia").value;
            const tarifario = document.getElementById("dropdownTarifario").value;
            const opcao = document.getElementById("dropdownOpcao").value;
            const vista = getVistaAtual();
            prepararDadosTabela(dia, tarifario, opcao, vista);
            tabelaContainer.style.display = "block";
        } else {
            tabelaContainer.style.display = "none";
            const cmp = document.getElementById('comparacaoOpcoes');
            if (cmp) cmp.innerHTML = '';
        }
    }

    // --- LIGAÇÃO DO BOTÃO "LIMPAR CONSUMOS" ---
    function ligarBotaoLimparConsumos() {
        const btn = document.getElementById("btnLimparConsumos");
        if (!btn) return;
        btn.addEventListener("click", () => {
            const vista = getVistaAtual();
            const label = vista === "horaria" ? "horária" : "quarto-horária";
            if (!confirm(`Limpar todos os consumos gravados da vista ${label}?`)) return;
            limparConsumosGravados(vista);
            // Re-renderiza a tabela com os consumos a zero
            if (document.getElementById("checkboxSimular").checked) {
                const dia = document.getElementById("dropdownDia").value;
                const tarifario = document.getElementById("dropdownTarifario").value;
                const opcao = document.getElementById("dropdownOpcao").value;
                prepararDadosTabela(dia, tarifario, opcao, vista);
            }
        });
    }

    // --- PREENCHER CONSUMOS (perfil típico da ERSE, por igual ou na melhor janela) ---
    // 96 caixas vazias afastavam quem queria só uma ideia do custo do dia, e as comparações só
    // aparecem com consumos. Isto preenche a vista atual num clique; os valores ficam guardados
    // como os escritos à mão (por vista e por intervalo).
    const PERFIL_ERSE = 'BTN_C';   // até 13,8 kVA e até 7140 kWh/ano: a maioria das casas
    let perfilErsePromessa = null;

    // Ano do perfil: o ficheiro não o diz. Descobre-se pelo fim de semana, que tem a menor fatia
    // do consumo do dia entre as 7h e as 9h: o ano certo é o que põe aí o sábado e o domingo.
    function anoDoPerfil(perfil, anoRef) {
        const fatia = [0, 0, 0, 0, 0, 0, 0];
        for (let dia = 0; dia < 364 && (dia + 1) * 96 <= perfil.length; dia++) {
            let manha = 0, total = 0;
            for (let k = 0; k < 96; k++) { const v = perfil[dia * 96 + k]; total += v; if (k >= 28 && k < 36) manha += v; }
            if (total > 0) fatia[dia % 7] += manha / total;
        }
        const baixos = [0, 1, 2, 3, 4, 5, 6].sort((a, b) => fatia[a] - fatia[b]).slice(0, 2);
        for (const ano of [anoRef, anoRef - 1, anoRef + 1, anoRef - 2]) {
            const jan1 = new Date(Date.UTC(ano, 0, 1)).getUTCDay();   // 0 = domingo
            if (baixos.map(k => (jan1 + k) % 7).sort().join() === '0,6') return ano;
        }
        return anoRef;
    }

    function carregarPerfilErse() {
        if (!perfilErsePromessa) {
            perfilErsePromessa = fetchDados('regulado/perfis_erse_9.json')
                .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
                .then(j => {
                    const p = j[PERFIL_ERSE];
                    if (!Array.isArray(p) || p.length < 96 * 364) throw new Error('perfil ' + PERFIL_ERSE);
                    return { pesos: p, ano: anoDoPerfil(p, new Date().getFullYear()) };
                })
                .catch(e => { perfilErsePromessa = null; throw e; });
        }
        return perfilErsePromessa;
    }

    // Os 96 pesos do dia (96 por dia, todos os dias, como no simulador de autoconsumo): o mesmo dia
    // do calendário no ano do perfil, acertado para o mesmo dia da semana — os perfis da ERSE
    // distinguem dias úteis, sábados e domingos.
    function pesosPerfilDoDia(perfil, diaStr) {
        const [d, m, a] = diaStr.split('/').map(Number);
        const semana = new Date(Date.UTC(a, m - 1, d)).getUTCDay();
        const base = new Date(Date.UTC(perfil.ano, m - 1, d));
        let delta = (semana - base.getUTCDay() + 7) % 7;
        if (delta > 3) delta -= 7;
        const nDias = Math.floor(perfil.pesos.length / 96);
        let doAno = Math.round((base.getTime() - Date.UTC(perfil.ano, 0, 1)) / 86400000) + delta;
        if (doAno < 0) doAno += 7;
        if (doAno >= nDias) doAno -= 7;
        return perfil.pesos.slice(doAno * 96, doAno * 96 + 96);
    }

    async function preencherConsumos() {
        const sel = getSelecao();
        const dados = sel && getFonteDadosAtual()[sel.dia]?.[sel.tarifario]?.[sel.opcao];
        if (!dados) return;
        const modo = document.getElementById('preencherModo').value;
        // Na janela por energia, os kWh e a potência são os da «Melhor janela» (e passam para a caixa)
        const planoE = modo === 'energia' ? planoEnergia(sel.vista) : null;
        if (modo === 'energia' && !planoE) { avisoToast('Escreva primeiro a energia e a potência na «Melhor janela»'); return; }
        if (planoE) document.getElementById('preencherKwh').value = planoE.kwh;
        const total = planoE ? planoE.kwh : parseFloat(String(document.getElementById('preencherKwh').value).replace(',', '.'));
        if (!(total > 0)) { avisoToast('Escreva primeiro quantos kWh quer repartir'); return; }
        if (estadoTabela.dados.some(d => d.consumo > 0) && !confirm('Substituir os consumos que já estão na tabela?')) return;

        const comPreco = dados.colunas.map(temValor);
        let pesos, descricao;
        // A janela procura-se no dia mostrado (a tabela é de um dia só): no de hoje, a partir de agora,
        // como a de cima (com o intervalo em curso só até meio); e até à hora limite, se cair neste dia
        const estadoHoje = obterEstadoAgora();
        const inicioRep = estadoHoje ? primeiroIntervaloUtil(estadoHoje, sel.vista) : 0;
        const fimMaxRep = fimMaxPorLimite(dados, dados.colunas.length, !!estadoHoje, planoE);
        const ondeRep = (estadoHoje ? 'no que resta de hoje' : 'neste dia')
            + (getLimiteJanela() && fimMaxRep !== undefined ? ` até às ${textoLimite(!!estadoHoje)}` : '');
        if (planoE) {
            // Para esta energia: cada intervalo com os kWh da potência, e o último só com o que falta
            const jan = calcularMelhorJanela(dados, planoE.pontos, inicioRep, undefined, planoE.pesos, fimMaxRep);
            if (!jan) { avisoToast(`Não cabem ${fmtNumCurto(planoE.kwh)} kWh a ${fmtNumCurto(planoE.kw)} kW ${ondeRep}`); return; }
            pesos = dados.colunas.map((_, i) => (i >= jan.i && i <= jan.fim) ? planoE.pesos[i - jan.i] : 0);
            descricao = `a ${fmtNumCurto(planoE.kw)} kW, entre as ${inicioIntervalo(dados.categorias[jan.i])} e as ${fimExato(dados.categorias[jan.fim], planoE)}`;
        } else if (modo === 'janela') {
            const horas = getHorasJanela();
            const jan = calcularMelhorJanela(dados, sel.vista === 'horaria' ? horas : horas * 4, inicioRep, undefined, undefined, fimMaxRep);
            if (!jan) { avisoToast(`Não há ${horas}h seguidas com preço ${ondeRep}`); return; }
            pesos = dados.colunas.map((_, i) => (i >= jan.i && i <= jan.fim) ? 1 : 0);
            descricao = `entre as ${inicioIntervalo(dados.categorias[jan.i])} e as ${fimIntervalo(dados.categorias[jan.fim])}`;
        } else if (modo === 'igual') {
            pesos = comPreco.map(c => c ? 1 : 0);
            descricao = 'repartidos por igual';
        } else {
            const btn = document.getElementById('btnPreencher');
            const textoBtn = btn.textContent;
            btn.disabled = true; btn.textContent = 'A carregar o perfil…';
            try {
                const pesos96 = pesosPerfilDoDia(await carregarPerfilErse(), sel.dia);
                // Na vista horária, cada hora soma os seus 4 quartos; a hora repetida de outubro
                // usa os pesos da mesma hora
                pesos = dados.categorias.map(c => {
                    const q = Math.floor(minutosDoIntervalo(c) / 15);
                    if (sel.vista !== 'horaria') return pesos96[q] || 0;
                    return (pesos96[q] || 0) + (pesos96[q + 1] || 0) + (pesos96[q + 2] || 0) + (pesos96[q + 3] || 0);
                });
                descricao = 'com o perfil típico de uma casa (ERSE)';
            } catch (e) {
                avisoToast('Não foi possível carregar o perfil da ERSE');
                return;
            } finally {
                btn.disabled = false; btn.textContent = textoBtn;
            }
        }
        // Só nos intervalos com preço (no último dia publicado falta a última hora)
        pesos = pesos.map((p, i) => comPreco[i] ? p : 0);
        const soma = pesos.reduce((s, p) => s + p, 0);
        if (!(soma > 0)) return;
        // 3 casas, como as caixas; o que o arredondamento deixa vai para o maior, para o total bater certo
        const valores = pesos.map(p => Math.round(total * p / soma * 1000) / 1000);
        let iMaior = 0;
        valores.forEach((v, i) => { if (v > valores[iMaior]) iMaior = i; });
        valores[iMaior] = Math.round((valores[iMaior] + total - valores.reduce((s, v) => s + v, 0)) * 1000) / 1000;

        const guardar = {};
        dados.categorias.forEach((c, i) => { if (valores[i] > 0) guardar[c] = valores[i]; });
        try { localStorage.setItem(chaveConsumos(sel.vista), JSON.stringify(guardar)); } catch (e) {}
        prepararDadosTabela(sel.dia, sel.tarifario, sel.opcao, sel.vista);
        // Também sem localStorage (navegação privada): os valores vão diretos para a tabela
        estadoTabela.dados.forEach(d => { d.consumo = guardar[d.hora] || 0; d.custo = d.consumo * (d.precoMedio || 0); });
        renderizarTabela();
        avisoToast(`✓ ${fmtPt(total, 3).replace(/,?0+$/, '')} kWh ${descricao}`);
    }

    function ligarPreenchimento() {
        const btn = document.getElementById('btnPreencher');
        if (btn) btn.addEventListener('click', preencherConsumos);
    }

    // --- TABELA ---

    function atualizarCabecalhosTabela(tipo) {
        const isQH = (tipo === "quartohoraria");
        const titulo = document.getElementById("tabelaTitulo");
        const thHora = document.getElementById("thHora");
        const thOmie = document.getElementById("thOmie");
        const thConsumo = document.getElementById("thConsumo");
        const thCusto = document.getElementById("thCusto");
        if (titulo) titulo.textContent = isQH ? "Tabela Quarto-horária" : "Tabela Horária";
        if (thHora) thHora.textContent = isQH ? "Quarto-hora PT" : "Hora PT";
        // Em vista Horária o OMIE mostrado é a média das 4 QH; em QH é o valor "instantâneo" de cada quarto
        if (thOmie) thOmie.textContent = isQH ? "OMIE (€/MWh)" : "OMIE Médio (€/MWh)";
        if (thConsumo) thConsumo.textContent = isQH ? "Consumo quarto-horário (kWh)" : "Consumo horário (kWh)";
        if (thCusto) thCusto.textContent = isQH ? "Custo quarto-horário (€)" : "Custo horário (€)";
    }

    // --- TABELA UNIFICADA (Horária ou Quarto-horária) ---
    // Usa dadosEstruturados (QH) ou dadosEstruturadosHora (H) — mesma estrutura.
    // OMIE é mostrado em €/MWh em ambas as vistas (consistente com o comportamento anterior).
    function prepararDadosTabela(dia, tarifario, opcao, vista) {
        vista = vista || getVistaAtual();
        atualizarCabecalhosTabela(vista);

        const fonte = vista === "horaria" ? dadosEstruturadosHora : dadosEstruturados;
        const dados = fonte[dia]?.[tarifario]?.[opcao];
        if (!dados) return;

        const subtitulo = document.querySelector("#subtituloTabela");
        const sufixo = vista === "horaria" ? "(Horária)" : "(Quarto-horária)";
        if (subtitulo) subtitulo.textContent = `${tarifario} | ${opcao} | ${diaPorExtenso(dia)} ${sufixo}`;

        const consumosGravados = carregarConsumosGravados(vista);

        let omieValores = [];
        let precoValores = [];
        let novosDados = [];

        for (let i = 0; i < dados.categorias.length; i++) {
            const intervalo = dados.categorias[i];
            const precoKwh = dados.colunas[i];                  // €/kWh
            const omieKwh = dados.omie[i];                      // €/kWh
            const omieParaTabela = (omieKwh !== null && omieKwh !== undefined && !isNaN(omieKwh)) ? omieKwh * 1000 : null; // €/MWh

            if (omieParaTabela !== null) omieValores.push(omieParaTabela);
            if (precoKwh !== null) precoValores.push(precoKwh);

            const consumoGravado = (precoKwh !== null && consumosGravados[intervalo]) ? consumosGravados[intervalo] : 0;
            const custo = (consumoGravado > 0 && precoKwh !== null) ? consumoGravado * precoKwh : 0;

            novosDados.push({
                hora: intervalo,
                omie: omieParaTabela,
                precoMedio: precoKwh,
                consumo: consumoGravado,
                custo: custo
            });
        }

        estadoTabela.dados = novosDados;
        estadoTabela.quartisOmie = calcularQuartisEstatisticos(omieValores);
        estadoTabela.quartisPreco = calcularQuartisEstatisticos(precoValores);
        estadoTabela.colunaOrdenada = null;

        configurarOrdenacao();
        renderizarTabela();
    }

    function renderizarTabela() {
        const corpoTabela = document.querySelector("#tabelaHoraria tbody");
        corpoTabela.innerHTML = "";

        const isDarkTable = document.documentElement.getAttribute('data-theme') === 'dark';
        // Preço Médio: QH = 5 casas; H = 4 casas
        const decimaisPrecoTabela = getVistaAtual() === "horaria" ? 4 : 5;

        // Função de cor baseada nos quartis estatísticos
        const obterCorDeFundo = (valor, quartis) => {
            if (valor === null || valor === undefined || isNaN(valor)) return isDarkTable ? '#1e293b' : 'white';
            
            if (isDarkTable) {
                if (valor <= quartis.q1) return "#2d5016"; // Baixo (verde escuro)
                if (valor <= quartis.q2) return "#3a5a28"; // Baixo/Médio
                if (valor <= quartis.q3) return "#5c4a10"; // Médio/Elevado (amarelo escuro)
                return "#6b2020"; // Elevado (vermelho escuro)
            }
            
            if (valor <= quartis.q1) return "#A9D08E"; // Baixo
            if (valor <= quartis.q2) return "#E2EFDA"; // Baixo/Médio
            if (valor <= quartis.q3) return "#F9E79F"; // Médio/Elevado
            return "#F5B7B1"; // Elevado
        };

        estadoTabela.dados.forEach((dado) => {
            const tr = document.createElement('tr');
            
            // Coluna Hora
            const tdHora = document.createElement('td');
            tdHora.textContent = dado.hora;
            tr.appendChild(tdHora);

            // Coluna OMIE — 2 casas decimais, vírgula
            const tdOmie = document.createElement('td');
            tdOmie.textContent = fmtPt(dado.omie, 2);
            tdOmie.style.backgroundColor = obterCorDeFundo(dado.omie, estadoTabela.quartisOmie);
            if (dado.omie < 0) tdOmie.style.color = 'red';
            tr.appendChild(tdOmie);

            // Coluna Preço Médio — casas decimais variam por vista (QH = 5, H = 4)
            const tdPreco = document.createElement('td');
            tdPreco.textContent = fmtPt(dado.precoMedio, decimaisPrecoTabela);
            tdPreco.style.backgroundColor = obterCorDeFundo(dado.precoMedio, estadoTabela.quartisPreco);
            if (dado.precoMedio < 0) tdPreco.style.color = 'red';
            tr.appendChild(tdPreco);

            // Coluna Consumo
            const tdConsumo = document.createElement('td');
            const input = document.createElement('input');
            // type="number" (setas, roda do rato e teclado numérico no telemóvel). O browser
            // aceita a vírgula escrita pelo utilizador e normaliza-a — o replace abaixo é só
            // uma rede de segurança. Atenção: atribuir "0,5" a .value por JS não funciona,
            // porque essa via exige ponto; usar sempre número, como aqui.
            input.type = "number";
            input.step = "0.001";
            input.min = "0";
            input.className = "input-consumo";
            input.value = dado.consumo > 0 ? dado.consumo : "";
            input.setAttribute('aria-label', `Consumo em ${dado.hora} (kWh)`);
            if (dado.precoMedio === null) input.disabled = true;

            input.addEventListener('input', (e) => {
                const valor = parseFloat(e.target.value.replace(",", "."));
                dado.consumo = (isNaN(valor) || valor < 0) ? 0 : valor;
                dado.custo = dado.consumo * (dado.precoMedio || 0);
                tdCusto.textContent = fmtPt(dado.custo, 4);
                atualizarTotaisNaPagina();
                // Persistir em localStorage por (vista, intervalo)
                gravarConsumo(getVistaAtual(), dado.hora, dado.consumo);
            });

            tdConsumo.appendChild(input);
            tr.appendChild(tdConsumo);

            // Coluna Custo — 4 casas decimais, vírgula
            const tdCusto = document.createElement('td');
            tdCusto.textContent = dado.custo > 0 ? fmtPt(dado.custo, 4) : (dado.precoMedio !== null ? "0,0000" : "");
            tr.appendChild(tdCusto);

            corpoTabela.appendChild(tr);
        });

        atualizarTotaisNaPagina();
    }

    function atualizarTotaisNaPagina() {
        let somaConsumo = 0;
        let somaCusto = 0;

        estadoTabela.dados.forEach(d => {
            somaConsumo += d.consumo;
            somaCusto += d.custo;
        });

        document.getElementById("somaConsumo").textContent = fmtPt(somaConsumo, 3);
        document.getElementById("somaCusto").textContent = fmtPt(somaCusto, 4);
        document.getElementById("mediaPonderada").textContent = somaConsumo > 0 ? fmtPt(somaCusto / somaConsumo, 5) : "—";

        atualizarComparacaoOpcoes();
    }

    // --- COMPARAÇÃO DE OPÇÕES HORÁRIAS ---
    // Aplica o mesmo padrão de consumo introduzido pelo utilizador às outras opções
    // (Simples / Bi / Tri-horário) do mesmo tarifário e mostra quanto pagaria em cada uma.
    function atualizarComparacaoOpcoes() {
        const container = document.getElementById('comparacaoOpcoes');
        if (!container) return;

        // Esconde se o simulador estiver desligado (mas o container já está dentro do tabelaContainer)
        if (!document.getElementById("checkboxSimular")?.checked) {
            container.innerHTML = '';
            return;
        }

        const dia = document.getElementById("dropdownDia").value;
        const tarifario = document.getElementById("dropdownTarifario").value;
        const opcaoAtual = document.getElementById("dropdownOpcao").value;
        const vista = getVistaAtual();
        const fonte = vista === "horaria" ? dadosEstruturadosHora : dadosEstruturados;
        const tarifarioDados = fonte[dia]?.[tarifario];

        if (!tarifarioDados) { container.innerHTML = ''; return; }

        const opcoes = Object.keys(tarifarioDados);

        // Soma do consumo do utilizador
        let consumoTotalUtilizador = 0;
        estadoTabela.dados.forEach(d => { consumoTotalUtilizador += (d.consumo || 0); });
        if (consumoTotalUtilizador <= 0) { container.innerHTML = ''; return; }

        // Indexa consumos por intervalo (chave = "[HH:MM-HH:MM[")
        const consumosPorIntervalo = {};
        estadoTabela.dados.forEach(d => {
            if (d.consumo > 0) consumosPorIntervalo[d.hora] = d.consumo;
        });

        // Custo do padrão do utilizador com os preços de uma série (opção ou tarifário)
        const custoCom = dadosX => {
            let custo = 0, consumoCoberto = 0;
            for (let i = 0; i < dadosX.categorias.length; i++) {
                const consumo = consumosPorIntervalo[dadosX.categorias[i]];
                const preco = dadosX.colunas[i];
                if (consumo && temValor(preco)) {
                    custo += consumo * preco;
                    consumoCoberto += consumo;
                }
            }
            return { custo, consumoCoberto };
        };

        // Tabela de comparação: linhas {nome, custo, consumoCoberto}, a atual marcada; o «mais barato» só
        // entre as que cobrem o mesmo consumo que a atual (uma série com buracos pareceria mais barata)
        const tabelaComparacao = (linhas, nomeAtual, cabecalhoNome, cabecalhoCusto) => {
            const cobertoAtual = linhas.find(r => r.nome === nomeAtual)?.consumoCoberto || 0;
            const elegiveis = linhas.filter(r => Math.abs(r.consumoCoberto - cobertoAtual) < 1e-6);
            const maisBarato = elegiveis.length ? elegiveis.reduce((min, r) => r.custo < min.custo ? r : min) : null;
            const custoAtual = linhas.find(r => r.nome === nomeAtual)?.custo;
            let t = `<table class="comparacao-tabela"><thead><tr><th>${cabecalhoNome}</th><th>${cabecalhoCusto}</th><th>vs. atual</th></tr></thead><tbody>`;
            linhas.forEach(r => {
                const isAtual = r.nome === nomeAtual;
                const isMaisBarato = (maisBarato && r === maisBarato && !isAtual);
                const classes = [];
                if (isAtual) classes.push('atual');
                if (isMaisBarato) classes.push('mais-barato');
                let badges = '';
                if (isAtual) badges += ` <span class="badge-pill atual">Atual</span>`;
                if (isMaisBarato) badges += ` <span class="badge-pill mb">Mais barato</span>`;
                if (Math.abs(r.consumoCoberto - cobertoAtual) >= 1e-6) badges += ` <span class="badge-pill incompleto" title="Faltam preços em parte dos intervalos com consumo">incompleto</span>`;
                let diffStr = '—';
                if (!isAtual && custoAtual) {
                    const diff = (r.custo - custoAtual) / custoAtual * 100;
                    diffStr = `${diff > 0 ? '+' : ''}${fmtPt(diff, 1)}%`;
                }
                t += `<tr class="${classes.join(' ')}">
                <td>${r.nome}${badges}</td>
                <td>${fmtPt(r.custo, 4)}</td>
                <td>${diffStr}</td>
            </tr>`;
            });
            return t + `</tbody></table>`;
        };

        let html = '';

        // Opções horárias do mesmo tarifário (só quando há mais do que uma)
        if (opcoes.length >= 2) {
            const resultados = opcoes.map(opcao => ({ nome: opcao, ...custoCom(tarifarioDados[opcao]) }));
            html += `<h4 class="comparacao-titulo">Comparação de opções horárias</h4>`;
            html += `<p class="comparacao-subtitulo">Custo que pagaria com o mesmo padrão de consumo introduzido, para cada opção do tarifário <strong>${tarifario}</strong></p>`;
            html += tabelaComparacao(resultados, opcaoAtual, 'Opção horária e ciclo', 'Custo total (€)');
        }

        // Os outros tarifários indexados, na mesma opção, do mais barato para o mais caro. Só a energia:
        // o termo fixo de potência muda de tarifário para tarifário e não está no CSV
        const tarifariosDia = fonte[dia] || {};
        const porTarifario = Object.keys(tarifariosDia)
            .filter(t => tarifariosDia[t]?.[opcaoAtual])
            .map(t => ({ nome: t, ...custoCom(tarifariosDia[t][opcaoAtual]) }))
            .sort((a, b) => a.custo - b.custo);
        if (porTarifario.length >= 2) {
            html += `<h4 class="comparacao-titulo">Comparação de tarifários indexados</h4>`;
            html += `<p class="comparacao-subtitulo">O mesmo padrão de consumo na opção <strong>${opcaoAtual}</strong> dos ${porTarifario.length} tarifários deste dia. `
                + `Só a energia (com TAR de energia, sem IVA): o termo fixo de potência muda de tarifário para tarifário e não está aqui — para o custo total use o <a href="/eletricidade-tiagofelicia">simulador de eletricidade</a>.</p>`;
            html += tabelaComparacao(porTarifario, tarifario, 'Tarifário', 'Custo da energia (€)');
        }

        container.innerHTML = html;
    }

    function configurarOrdenacao() {
        const headers = document.querySelectorAll("#tabelaHoraria thead th");
        const campos = ["hora", "omie", "precoMedio", "consumo", "custo"];

        headers.forEach((th, index) => {
            const novoTh = th.cloneNode(true);
            th.parentNode.replaceChild(novoTh, th);

            // Ordenável também por teclado, e o estado anunciado por leitores de ecrã.
            // Mantém-se o papel implícito de columnheader (um role="button" apagá-lo-ia).
            if (campos[index]) {
                novoTh.tabIndex = 0;
                novoTh.setAttribute('aria-sort', 'none');
                novoTh.title = 'Clique (ou Enter) para ordenar por esta coluna';
                novoTh.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                        e.preventDefault(); // impede o scroll da barra de espaços
                        novoTh.click();
                    }
                });
            }

            novoTh.addEventListener("click", () => {
                const campo = campos[index];
                if (!campo) return;

                // 1. Lógica de Direção
                if (estadoTabela.colunaOrdenada === campo) {
                    estadoTabela.direcaoOrdenacao *= -1;
                } else {
                    estadoTabela.colunaOrdenada = campo;
                    estadoTabela.direcaoOrdenacao = 1;
                }

                // 2. Ordenação dos Dados
                estadoTabela.dados.sort((a, b) => {
                    let valA = a[campo];
                    let valB = b[campo];

                    // Tratamento especial para Hora: minutos desde a meia-noite, senão
                    // os 4 quartos da mesma hora ficam empatados e não invertem na descendente
                    if (campo === "hora") {
                        valA = minutosDoIntervalo(valA);
                        valB = minutosDoIntervalo(valB);
                    }

                    if (valA === null) valA = -999999;
                    if (valB === null) valB = -999999;

                    if (valA < valB) return -1 * estadoTabela.direcaoOrdenacao;
                    if (valA > valB) return 1 * estadoTabela.direcaoOrdenacao;
                    return 0;
                });

                // 3. Atualizar a Tabela (Renderizar linhas)
                renderizarTabela();
                
                // 4. ATUALIZAR AS CLASSES CSS NO CABEÇALHO
                document.querySelectorAll("#tabelaHoraria thead th").forEach(h => {
                    h.classList.remove("sort-asc", "sort-desc");
                    if (h.hasAttribute('aria-sort')) h.setAttribute('aria-sort', 'none');
                });

                // Depois, adiciona a classe correta apenas no cabeçalho clicado
                const ascendente = (estadoTabela.direcaoOrdenacao === 1);
                novoTh.classList.add(ascendente ? "sort-asc" : "sort-desc");
                novoTh.setAttribute('aria-sort', ascendente ? 'ascending' : 'descending');
            });
        });
    }

    function init() {
        // fetchDados (dados.js) trata da origem (same-origin vs GitHub raw)
        // e do fallback entre ambas. Cache-busting para dados sempre frescos.
        // Cache-bust por quarto de hora (não por milissegundo): dentro do mesmo
        // quarto o URL é igual, pelo que recarregar a página reaproveita a cache
        // do browser (ou revalida com o ETag da origem, que envia max-age=600).
        // O ficheiro tem ~1,6 MB, e só muda quando saem preços novos.
        const CSV_URL = "omie/precos-horarios.csv?cache_bust=" + Math.floor(Date.now() / 900000);

        fetchDados(CSV_URL)
            .then(res => res.text())
            .then(data => {
                dadosCSVGlobal = data;
                parseCSV(data);
                construirDadosHorarios();
                parseConstantes(data);
                ligarBotaoLimparConsumos();
                ligarPreenchimento();
                ligarChipAmanha();
                ligarJanelaEnergia();
                const hojeEmLisboa = getHojeStr();
                populaDropdowns(hojeEmLisboa);
            })
            .catch(error => {
                console.error("Erro CSV:", error);
                const container = document.getElementById("container-chart");
                if (container) container.innerHTML = "<p style='color: red;'>Erro ao carregar dados.</p>";
            });
    }

    // Reagir a mudanças de tema (dark mode toggle)
    document.addEventListener('themeChanged', function() {
        desenhaGrafico();
    });

    // --- DADOS NOVOS COM A PÁGINA ABERTA ---
    // O CSV só era lido ao abrir: quem deixava o separador aberto de manhã não via os preços de
    // amanhã quando saíam (~13h CET), e depois da meia-noite o «Hoje» ficava no dia anterior.
    // Agora o seletor do dia acompanha a viragem do dia e, enquanto faltarem os preços de hoje
    // ou (a partir das 12h) os de amanhã, o CSV volta a ser pedido de 10 em 10 minutos.
    const VERIFICAR_CADA_MS = 10 * 60 * 1000;
    let ultimaVerificacao = Date.now();
    let hojeDasEtiquetas = null;   // o «hoje» com que o seletor do dia foi escrito
    let aVerificar = false;

    function faltamDadosNovos() {
        const dias = Object.keys(dadosEstruturados);
        if (!dias.length) return false;
        if (!dias.includes(getHojeStr())) return true;
        return !dias.includes(getAmanhaStr()) && getAgoraLisboa().hora >= 12;
    }

    // Reescreve o seletor do dia (etiquetas «Hoje»/«Amanhã») mantendo a escolha; se a escolha era
    // o «hoje» que entretanto passou, segue para o novo hoje. Depois redesenha tudo (o «hoje» mudou
    // os chips Agora, a melhor janela, o «Sobrepor amanhã» e o link).
    function reescreverSeletorDia() {
        const diaSelect = document.getElementById('dropdownDia');
        if (!diaSelect) return;
        const antes = diaSelect.value;
        const hoje = getHojeStr();
        const dias = Object.keys(dadosEstruturados).sort((a, b) => parseDiaPt(a) - parseDiaPt(b));
        diaSelect.innerHTML = dias.map(d => `<option value="${d}">${etiquetaDia(d)}</option>`).join('');
        let novo = (antes === hojeDasEtiquetas && antes !== hoje && dias.includes(hoje)) ? hoje : antes;
        if (!dias.includes(novo)) novo = dias.includes(hoje) ? hoje : dias[dias.length - 1];
        diaSelect.value = novo;
        hojeDasEtiquetas = hoje;
        diaSelect.dispatchEvent(new Event('change'));
    }

    function acompanharViragemDoDia() {
        if (hojeDasEtiquetas && getHojeStr() !== hojeDasEtiquetas && Object.keys(dadosEstruturados).length) reescreverSeletorDia();
    }

    function verificarDadosNovos(forcar) {
        if (aVerificar || document.hidden) return;
        if (!forcar && Date.now() - ultimaVerificacao < VERIFICAR_CADA_MS) return;
        if (!faltamDadosNovos()) return;
        aVerificar = true;
        ultimaVerificacao = Date.now();
        // Sem cache_bust: o browser revalida o que já tem (304 quando nada mudou) em vez de voltar
        // a descarregar o ficheiro inteiro de 10 em 10 minutos
        fetchDados("omie/precos-horarios.csv", { cache: 'no-cache' })
            .then(res => res.ok ? res.text() : null)
            .then(data => {
                if (!data || data === dadosCSVGlobal) return;
                const tinhaAmanha = !!dadosEstruturados[getAmanhaStr()];
                dadosCSVGlobal = data;
                parseCSV(data);
                construirDadosHorarios();
                parseConstantes(data);
                reescreverSeletorDia();
                if (!tinhaAmanha && dadosEstruturados[getAmanhaStr()]) avisoToast('✓ Já há preços de amanhã');
            })
            .catch(() => {})
            .finally(() => { aVerificar = false; });
    }

    // No telemóvel o browser não recarrega o separador quando se volta a ele
    document.addEventListener('visibilitychange', function () {
        if (document.hidden) return;
        acompanharViragemDoDia();
        if (Date.now() - ultimaVerificacao > 60000) verificarDadosNovos(true);
    });

    // Manter "Agora" e "Melhor janela" em dia: ao virar o quarto de hora, os chips
    // e as bandas do gráfico mudam sozinhos, sem redesenhar o gráfico (preserva o zoom).
    setInterval(function () {
        acompanharViragemDoDia();
        verificarDadosNovos(false);
        atualizarPrecosAgora();
        sincronizarBandaAgora();
        sincronizarBandaJanela(atualizarMelhorJanela());
    }, 30000);

    init();
});