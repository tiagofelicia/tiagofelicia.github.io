/* Novos períodos horários da baixa tensão normal, em bi-horário e tri-horário (ERSE, Diretiva n.º 3/2026).
   Cada contador passa para os novos períodos num dia entre 1 de julho e 31 de dezembro de 2027.

   Os ficheiros OMIE_PERDAS_CICLOS_AAAA.csv trazem os períodos ATUAIS nas colunas BD, BS, TD e TS (bi e tri, ciclo
   diário e semanal): V = Vazio, F = Fora de Vazio, C = Cheias, P = Ponta. Aqui está a regra dos novos, para os
   simuladores trocarem essas letras nas linhas já carregadas e voltarem atrás. Só mudam as horas: os preços de
   Vazio, Fora de Vazio, Cheias e Ponta de cada tarifário são os mesmos.

   Usado pelo simulador de eletricidade e pelo de painéis solares. Sem este ficheiro, a escolha «Períodos
   Horários» não aparece e os simuladores fazem as contas com os períodos atuais. */
(function () {
    'use strict';

    // A escolha com que os simuladores abrem: 'atuais' ou 'novos'
    const OMISSAO = 'atuais';

    // --- A regra -----------------------------------------------------------------------------------------------
    // [de, até[ em hora legal. O que não é Vazio nem Ponta é Cheias; no bi-horário, tudo o que não é Vazio é Fora
    // de Vazio. O ciclo semanal depende do dia; o diário é igual todos os dias do ano.
    const DIARIO = { vazio: [['00:00', '08:30'], ['22:30', '24:00']], ponta: [['17:30', '21:30']] };
    const SEMANAL = {
        utilVerao:   { vazio: [['00:30', '07:30']], ponta: [['19:30', '22:30']] },   // 2.ª a 6.ª feira, hora de verão
        utilInverno: { vazio: [['00:30', '07:30']], ponta: [['17:00', '22:00']] },   // 2.ª a 6.ª feira, hora de inverno
        sabado:      { vazio: [['00:00', '17:00']], ponta: [] },
        domingo:     { vazio: [['00:00', '24:00']], ponta: [] }
    };

    // LETRAS[tipo de dia][quarto de hora, 0 a 95] = { BD, BS, TD, TS }
    const minutos = h => { const [a, b] = h.split(':').map(Number); return a * 60 + b; };
    const dentro = (m, partes) => partes.some(([de, ate]) => m >= minutos(de) && m < minutos(ate));
    const LETRAS = {};
    Object.keys(SEMANAL).forEach(tipo => {
        LETRAS[tipo] = Array.from({ length: 96 }, (_, q) => {
            const m = q * 15, s = SEMANAL[tipo], vd = dentro(m, DIARIO.vazio), vs = dentro(m, s.vazio);
            return Object.freeze({
                BD: vd ? 'V' : 'F', TD: vd ? 'V' : dentro(m, DIARIO.ponta) ? 'P' : 'C',
                BS: vs ? 'V' : 'F', TS: vs ? 'V' : dentro(m, s.ponta) ? 'P' : 'C'
            });
        });
    });

    // 'AAAA-MM-DD' → tipo de dia. A hora de verão vai do último domingo de março ao último domingo de outubro
    const _tipos = new Map();
    function tipoDeDia(data) {
        let t = _tipos.get(data);
        if (t) return t;
        const [a, m, d] = data.split('-').map(Number), dia = Date.UTC(a, m - 1, d), semana = new Date(dia).getUTCDay();
        const ultimoDomingo = mes => { const fim = new Date(Date.UTC(a, mes, 0)); return +fim - fim.getUTCDay() * 86400000; };
        t = semana === 0 ? 'domingo' : semana === 6 ? 'sabado'
            : dia >= ultimoDomingo(3) && dia < ultimoDomingo(10) ? 'utilVerao' : 'utilInverno';
        _tipos.set(data, t);
        return t;
    }

    // A coluna Hora é o FIM do quarto de hora: '00:15' é o das 00:00 às 00:15 e '23:59' (ou '24:00') o último do
    // dia. Num livro de Excel vem como fração do dia
    const _quartos = new Map();
    function quartoDeHora(hora) {
        let q = _quartos.get(hora);
        if (q !== undefined) return q;
        const fim = typeof hora === 'number' ? Math.round(hora * 1440) : minutos(String(hora).trim());
        q = fim > 0 ? Math.min(95, Math.ceil(fim / 15) - 1) : 95;
        _quartos.set(hora, q);
        return q;
    }
    const daRegra = (data, hora) => LETRAS[tipoDeDia(data)][quartoDeHora(hora)];

    // --- As linhas ---------------------------------------------------------------------------------------------
    // Cada linha guarda as letras do ficheiro num símbolo: não aparece ao percorrer as colunas nem ao exportar
    const ATUAIS = Symbol('períodos atuais'), _iguais = new Map();
    function guardar(r) {
        const chave = (r.BD || '-') + (r.BS || '-') + (r.TD || '-') + (r.TS || '-');
        if (!_iguais.has(chave)) _iguais.set(chave, Object.freeze({ BD: r.BD, BS: r.BS, TD: r.TD, TS: r.TS }));
        return _iguais.get(chave);
    }

    // As letras de uma linha com os períodos pedidos, sem lhe mexer. `ler` diz a data ('AAAA-MM-DD') e a hora da linha
    function letras(r, novos, ler) {
        return novos ? daRegra(ler.data(r), ler.hora(r)) : (r[ATUAIS] || r);
    }

    // Põe nas linhas os períodos novos (novos = true) ou os do ficheiro. Pode repetir-se: as linhas que já os têm
    // ficam iguais
    function aplicar(linhas, novos, ler) {
        for (let i = 0; i < linhas.length; i++) {
            const r = linhas[i];
            if (novos) { if (!r[ATUAIS]) r[ATUAIS] = guardar(r); } else if (!r[ATUAIS]) continue;
            const l = letras(r, novos, ler);
            r.BD = l.BD; r.BS = l.BS; r.TD = l.TD; r.TS = l.TS;
        }
        return linhas;
    }

    window.PeriodosNovos = { OMISSAO, letras, aplicar };
})();
