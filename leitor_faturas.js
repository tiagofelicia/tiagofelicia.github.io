// leitor_faturas.js — lê faturas de eletricidade e gás em PDF no próprio dispositivo e prepara o
// pré-preenchimento dos simuladores. Nada é enviado: o PDF é aberto com o pdf.js no browser.
//
// Módulo ES, carregado pelos simuladores só quando se clica em "Ler fatura":
//   const LF = await import('/leitor_faturas.js?v=…');
//   LF.abrirPainel({ acoes: { eletricidade: { rotulo: 'Aplicar ao simulador', aplicar: params => … } } });
// As ações possíveis são 'eletricidade', 'comparacao' (opções horárias com os registos do contador)
// e 'gas'; cada simulador passa só as que sabe aplicar. Os parâmetros têm o formato dos links de
// partilha (z=2 na eletricidade, g=1 no gás) e entram pelo mesmo caminho, sem passar pelo URL.
//
// Os testes em Node (testes/leitor_faturas/testar.mjs) importam este mesmo ficheiro.
//
// Comercializadores: ver SUPORTADOS. O formato de cada um está descrito
// junto do seu extrator; quando um comercializador mudar o PDF, corrige-se aqui.

// Muda sempre que o leitor muda: aparece no cabeçalho do texto copiado (para saber com que versão foi gerado)
export const VERSAO = '2026-12-05a';
const PDFJS = 'pdfjs/4.10.38/';

const MESES = { jan: 1, janeiro: 1, fev: 2, fevereiro: 2, mar: 3, 'março': 3, abr: 4, abril: 4, mai: 5, maio: 5, jun: 6, junho: 6,
                jul: 7, julho: 7, ago: 8, agosto: 8, set: 9, setembro: 9, out: 10, outubro: 10, nov: 11, novembro: 11, dez: 12, dezembro: 12 };
// BTN: acima de 20,7 kVA (27,6, 34,5 e 41,4 kVA) só há tri-horário, com opções próprias nos simuladores
const ESCALOES_BTN = [1.15, 2.3, 3.45, 4.6, 5.75, 6.9, 10.35, 13.8, 17.25, 20.7, 27.6, 34.5, 41.4];
const CICLO_COD = { 'Simples': 'S', 'Bi-horário - Ciclo Diário': 'BD', 'Bi-horário - Ciclo Semanal': 'BS',
                    'Tri-horário - Ciclo Diário': 'TD', 'Tri-horário - Ciclo Semanal': 'TS',
                    'Tri-horário > 20.7 kVA - Ciclo Diário': 'XD', 'Tri-horário > 20.7 kVA - Ciclo Semanal': 'XS' };
// Comercializadores que o leitor sabe ler (mostrado no painel e nas mensagens; os simuladores não repetem a lista)
export const SUPORTADOS = 'EDP Comercial, Endesa, Galp e Plenitude (eletricidade e gás), Coopérnico, EZU, G9, Goldenergy, Ibelectra, Luzboa, Luzigás, MEO Energia, Power Plus, Repsol, SU Eletricidade e YES Energy (eletricidade) e CUR Gás Natural, Floene e Gás SU (gás)';
const NOME_PERIODO ={ S: 'Simples', V: 'Vazio', F: 'Fora de vazio', P: 'Ponta', C: 'Cheias' };

// "1.040,25" → 1040.25
const num = s => parseFloat(String(s).replace(/\./g, '').replace(',', '.'));
const arr6 = v => Math.round(v * 1e6) / 1e6;
const somar = o => Object.values(o).reduce((a, b) => a + b, 0);
const diasEntre = (a, b) => Math.round((new Date(b) - new Date(a)) / 864e5) + 1;
const recente = a => a.slice().sort((x, y) => x.ate < y.ate ? 1 : -1)[0];
// CAV cobrada por mês inteiro: a linha da fatura diz "1 mês" (ou 2, 3…); repartida pelos dias diz uma fração ("1,0192 meses")
const cavInteira = q => Number.isInteger(q) && q >= 1 && q <= 12;
function data(d, m, a) { return `${a}-${String(MESES[m.toLowerCase()]).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
// A fonte da coluna IVA da EDP mapeia os dígitos para U+03EC+d e o % para U+0439 ("Ϯϯй" = 23%)
const desofuscar = s => s.replace(/[\u03EC-\u03F5]/g, c => String(c.charCodeAt(0) - 0x03EC)).replace(/\u0439/g, '%');
const mult = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
                        m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const erro = (codigo, mensagem, causa) => Object.assign(new Error(mensagem), { codigo, causa });

// ============================================================================ LEITURA DO PDF

let pdfjsPromessa = null;
function carregarPdfjs() {
  if (!pdfjsPromessa) {
    pdfjsPromessa = import(new URL(PDFJS + 'pdf.min.mjs', import.meta.url).href).then(lib => {
      lib.GlobalWorkerOptions.workerSrc = new URL(PDFJS + 'pdf.worker.min.mjs', import.meta.url).href;
      return lib;
    }).catch(e => { pdfjsPromessa = null; throw erro('PDFJS', 'Não foi possível carregar o leitor de PDF. Verifique a ligação à internet.', e); });
  }
  return pdfjsPromessa;
}

// Devolve, por página, as linhas de texto (itens agrupados pela coordenada Y, da esquerda para a
// direita, com " | " entre colunas) e os retângulos preenchidos (as barras dos gráficos).
export async function lerPDF(dados, { pdfjs, password } = {}) {
  const lib = pdfjs || await carregarPdfjs();
  const bytes = dados instanceof Uint8Array ? dados
    : new Uint8Array(dados instanceof ArrayBuffer ? dados : await dados.arrayBuffer());
  let doc;
  try {
    doc = await lib.getDocument({ data: bytes, password, isEvalSupported: false }).promise;
  } catch (e) {
    if (e?.name === 'PasswordException')
      throw erro('PASSWORD', e.code === 2 ? 'Palavra-passe errada.' : 'Este PDF está protegido por palavra-passe.', e);
    throw erro('PDF', 'Não foi possível abrir este ficheiro como PDF.', e);
  }
  const paginas = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const tc = await page.getTextContent();
      const linhas = [];
      for (const it of tc.items) {
        if (!it.str || !it.str.trim()) continue;
        const x = it.transform[4], y = it.transform[5];
        let l = linhas.find(l => Math.abs(l.y - y) <= 2);
        if (!l) linhas.push(l = { y, itens: [] });
        l.itens.push({ x, s: desofuscar(it.str), w: it.width });
      }
      linhas.sort((a, b) => b.y - a.y);
      for (const l of linhas) {
        l.itens.sort((a, b) => a.x - b.x);
        let t = '', fim = null;
        for (const it of l.itens) { if (fim !== null) t += it.x - fim > 8 ? ' | ' : (it.x - fim > 1 ? ' ' : ''); t += it.s; fim = it.x + it.w; }
        l.t = t;
      }
      // Retângulos preenchidos em coordenadas da página, com a cor (para distinguir as barras dos gráficos)
      const rects = [];
      const ops = await page.getOperatorList();
      const OPS = lib.OPS;
      let ctm = [1, 0, 0, 1, 0, 0], fill = null;
      const pilha = [];
      for (let i = 0; i < ops.fnArray.length; i++) {
        const f = ops.fnArray[i], a = ops.argsArray[i];
        if (f === OPS.save) pilha.push({ ctm, fill });
        else if (f === OPS.restore) ({ ctm, fill } = pilha.pop() || { ctm, fill });
        else if (f === OPS.transform) ctm = mult(ctm, a);
        else if (f === OPS.paintFormXObjectBegin) { pilha.push({ ctm, fill }); if (a[0]) ctm = mult(ctm, a[0]); }
        else if (f === OPS.paintFormXObjectEnd) ({ ctm, fill } = pilha.pop() || { ctm, fill });
        else if (f === OPS.setFillRGBColor) fill = Array.from(Object.values(a)).join(',');
        else if (f === OPS.constructPath && a[0].length === 1 && a[0][0] === OPS.rectangle) {
          const [x, y, w, h] = a[1];
          const p0 = mult(ctm, [1, 0, 0, 1, x, y]), p1 = mult(ctm, [1, 0, 0, 1, x + w, y + h]);
          rects.push({ x0: Math.min(p0[4], p1[4]), x1: Math.max(p0[4], p1[4]), y0: Math.min(p0[5], p1[5]), y1: Math.max(p0[5], p1[5]), fill });
        }
      }
      paginas.push({ linhas, rects });
    }
  } finally {
    doc.destroy();
  }
  if (paginas.reduce((a, p) => a + p.linhas.length, 0) < 10)
    throw erro('SEM_TEXTO', 'Este PDF não tem texto para ler — parece uma fatura digitalizada (imagem).');
  return paginas;
}

// ============================================================================ EXTRAÇÃO

// municipios (opcional): os nomes da lista do simulador, para escrever o município da TOS como lá está e,
// quando a fatura não o indica, tentar o da morada (municipioTOS)
export function extrair(paginas, { hoje, municipios } = {}) {
  const txt = paginas.flatMap(p => p.linhas).map(l => l.t).join('\n');
  // Nota de crédito à parte (sem fatura no mesmo PDF): acerta faturas anteriores, não serve para simular
  if (/NOTA DE CRÉDITO/i.test(txt) && !/VALOR DA FATURA|Fatura nº|^Fatura:|N[º°] FATURA/im.test(txt))
    throw erro('NOTA_CREDITO', 'Isto é uma nota de crédito: acerta faturas anteriores e não serve para simular. Leia a fatura do período.');
  // Propostas e simulações impressas não são faturas: "PROPOSTA DE FORNECIMENTO DE ENERGIA" com "Ref.ª de Proposta:" (G9),
  // "Simulação efetuada em 03/10/2026, 10:15:22" (página do simulador da Ibelectra guardada em PDF)
  const fatura = /Fatura n[º°.]|N[º°] FATURA|^Fatura:|^Fatura Nº/im.test(txt);
  if (!fatura && (/^PROPOSTA DE FORNECIMENTO/im.test(txt) || /Ref\.?ª de Proposta:/i.test(txt)))
    throw erro('NAO_FATURA', 'Isto é uma proposta de fornecimento, não uma fatura. Para simular, leia uma fatura do seu contrato atual; os preços da proposta podem ser escritos no «O Meu Tarifário» do simulador.');
  if (/Simulação efetuada em \d{2}\/\d{2}\/\d{4}/i.test(txt))
    throw erro('NAO_FATURA', 'Isto é uma simulação guardada de um site, não uma fatura. Para simular, leia uma fatura do seu contrato; os preços da simulação podem ser escritos no «O Meu Tarifário» do simulador.');
  // Média tensão, alta tensão ou baixa tensão especial ("Tarifa: MT, 465,00 kW, Tetra-horário", Audax; "Nível Tensão: MT",
  // EDP empresas): os simuladores são só para a baixa tensão normal (só marcas explícitas: o texto legal das faturas BTN
  // também fala de média tensão)
  if (/\bTarifa:\s*(?:MT|AT|MAT|BTE)\b|N[íi]vel (?:de )?Tens[ãa]o:\s*(?:MT|AT|MAT|BTE)\b/.test(txt))
    throw erro('NAO_BTN', 'Esta fatura é de média ou alta tensão, ou de baixa tensão especial (BTE): os simuladores são só para a baixa tensão normal (BTN, até 41,4 kVA).');
  // PDF incompleto: a fatura diz "Pág. 1/3" (ou "Página 1 de 3", ou só "2 de 4" numa linha, EDP) e o PDF tem menos
  // páginas (ex.: digitalizada sem a página do detalhe, ou só a página do detalhe, sem a 1.ª)
  const pagsDecl = Math.max(0, ...[...txt.matchAll(/P[áa]g(?:ina|\.)?\s*\d+\s*(?:\/|de)\s*(\d+)/gi)].map(m => +m[1]).filter(n => n < 50),
    ...[...txt.matchAll(/^(\d{1,2}) de (\d{1,2})$/gm)].filter(m => +m[1] <= +m[2]).map(m => +m[2]));
  const incompleto = pagsDecl > paginas.length
    ? `Este PDF parece incompleto: tem ${paginas.length} página(s), mas a fatura diz ter ${pagsDecl} — podem faltar dados da fatura (o período, a potência, os consumos ou os preços).` : null;
  let r;
  if (/EDP Comercial/.test(txt)) r = /^DETALHES DA FATURA - /m.test(txt) ? extrairEDPEmpresas(paginas) : extrairEDP(paginas);
  // "www.endesa.pt" também: no texto sem dados pessoais a célula de "ENDESA Energia" vai tapada com a morada da sede
  else if (/ENDESA Energia|www\.endesa\.pt/i.test(txt)) r = extrairEndesa(paginas);
  else if (/Plenitude Iberia|eniplenitude/i.test(txt)) r = extrairPlenitude(paginas);
  else if (/Coop[ée]rnico/i.test(txt)) r = extrairCoopernico(paginas);
  else if (/Goldenergy|GOLD ENERGY/i.test(txt)) r = extrairGoldenergy(paginas);
  else if (/floene|Tagusg[áa]s/i.test(txt)) r = extrairFloene(paginas);
  else if (/curgasnatural\.pt/i.test(txt)) r = extrairCurGas(paginas);   // antes da Galp: o mesmo grupo e o mesmo programa
  else if (/Petrogal|galp\.(?:pt|com)/i.test(txt)) r = extrairGalp(paginas);
  else if (/G9(?: ENERGY)?, S\.A\.|www\.g9(?:energy)?\.pt/i.test(txt)) r = extrairG9(paginas);   // 2026: «G9 ENERGY, S.A.», www.g9energy.pt
  else if (/ibelectra/i.test(txt)) r = extrairIbelectra(paginas);
  else if (/meoenergia\.pt|MEO Energia/i.test(txt)) r = extrairMeo(paginas);
  else if (/yesenergy\.pt|YES ENERGY|Enforcesco/i.test(txt)) r = extrairYesEnergy(paginas);
  else if (/ezu\.pt|Ezu Energia/i.test(txt)) r = extrairEzu(paginas);
  else if (/gassu\.pt/i.test(txt)) r = extrairGasSU(paginas);   // antes da Repsol: o mesmo programa de faturação
  else if (/repsol\.pt|Repsol Portuguesa/i.test(txt)) r = extrairRepsol(paginas);
  else if (/luzboa/i.test(txt)) r = extrairLuzboa(paginas);
  else if (/Luzig[áa]s/i.test(txt)) r = extrairLuzigas(paginas);
  else if (/sueletricidade\.pt|SU ELETRICIDADE/i.test(txt)) r = extrairSUEletricidade(paginas);
  else if (/Power Plus II/i.test(txt)) r = extrairPowerPlus(paginas);
  // Sem marca (PDF sem a 1.ª página): o detalhe da Goldenergy reconhece-se pelo cabeçalho da tabela e pelas linhas
  else if (/^Detalhes da Fatura \| Início \| Fim \| Qtd\. Unid\. \| Preço ?\(€\) \| Valor ?\(€\) \| IVA ?\(%\)/m.test(txt)
           && /^(?:Acesso às Redes Potência Contratada|Consumo (?:Eletricidade|Gás Natural) )/m.test(txt)) r = extrairGoldenergy(paginas);
  else return { comercializador: null, versao: VERSAO, avisos: incompleto ? [incompleto] : [], verificacoes: {} };
  if (incompleto) r.avisos.unshift(incompleto);
  cicloAcima20_7(r);
  // Taxa DGEG de 0,35 €/mês (a das instalações não residenciais; a residencial é 0,07 €): passa para o simulador
  // de eletricidade com o valor da fatura (paraParametros, "dg"); o Dual não tem esta opção e usa 0,07 €
  if (r.dgeg === 0.35) r.avisos.push('A fatura cobra a taxa DGEG de 0,35 €/mês (a das instalações não residenciais; a residencial é de 0,07 €): o simulador de eletricidade passa a usar esse valor');
  municipioTOS(r, paginas, municipios);
  // Total a comparar com o "O Meu Tarifário" depois de aplicar (mostrarComparacao)
  if (r.totalComparar === undefined && r.valorFatura) r.totalComparar = r.valorFatura;
  if (r.gas && r.gas.totalComparar === undefined && r.gas.valorFatura) r.gas.totalComparar = r.gas.valorFatura;
  ajustarAHoje(r, hoje || new Date().toISOString().slice(0, 10));
  r.versao = VERSAO;
  return r;
}

// Acima de 20,7 kVA o tri-horário tem opções próprias nos simuladores ("Tri-horário > 20.7 kVA - Ciclo …"),
// e não há simples nem bi-horário: se a fatura foi lida assim, a potência ou a opção horária estão mal lidas
function cicloAcima20_7(r) {
  if (!(r.potencia > 20.7) || !r.ciclo) return;
  const m = r.ciclo.match(/^Tri-horário - (Ciclo (?:Diário|Semanal))$/);
  if (m) r.ciclo = `Tri-horário > 20.7 kVA - ${m[1]}`;
  else r.avisos.push(`Acima de 20,7 kVA só há tri-horário, mas a fatura foi lida como ${r.ciclo}: confirme a potência e a opção horária`);
}

// Uma fatura EDP traz vários documentos (fatura da eletricidade, do gás, notas de débito/crédito, CAV, serviços)
function separarDocumentosEDP(linhas) {
  const docs = [{ tipo: 'resumo', num: null, linhas: [] }];
  let atual = docs[0];
  for (const l of linhas) {
    const m = l.t.match(/^(Fatura|Nota de débito|Nota de crédito) nº (\S+ \S+) \| De: [^|]+\| Valor: ([\d.,]+) €/);
    if (m) atual = docs.find(d => d.num === m[2]) || (docs.push({ tipo: m[1], num: m[2], valor: num(m[3]), linhas: [] }), docs[docs.length - 1]);
    atual.linhas.push(l.t);
  }
  return docs;
}

// Arredonda para inteiros mantendo a soma (maior resto)
function repartir(total, pesos) {
  const soma = somar(pesos);
  const brutos = Object.entries(pesos).map(([k, p]) => [k, total * p / soma]);
  const r = Object.fromEntries(brutos.map(([k, v]) => [k, Math.floor(v)]));
  let falta = total - somar(r);
  for (const [k] of brutos.sort((a, b) => (b[1] % 1) - (a[1] % 1))) if (falta-- > 0) r[k]++;
  return r;
}

// ---------------------------------------------------------------------------- EDP
// Tabela: cabeçalho "Consumo real|estimado", depois o período ("Simples", "Vazio", "Fora vazio", …) e
// linhas "21 ago a 15 set 2026 | 173 kWh | 0,1671 € | 28,91 € | 23,13 € | 6%" com o desconto
// "20% (-5,78 €)" na linha seguinte. As linhas partem-se por IVA 6/23% e por mudanças de desconto.
function extrairEDP(paginas) {
  const avisos = [];
  const r = { comercializador: 'EDP Comercial', periodos: {}, precos: {}, subperiodos: [], verificacoes: {} };
  const docs = separarDocumentosEDP(paginas.flatMap(p => p.linhas));
  // fatura da eletricidade: "Consumo real" sozinho na linha (a do gás diz "Consumo real (Escalão N) | ...")
  const ft = docs.find(d => d.tipo === 'Fatura' && d.linhas.some(t => /^Consumo (real|estimado)\s*$|^Potência \(/.test(t)));
  const principais = docs[0].linhas.concat(ft ? ft.linhas : []);
  const txt = principais.join('\n'), corrido = principais.join(' ');
  const tudo = docs.flatMap(d => d.linhas).join('\n');
  for (const d of docs.filter(d => d.tipo.startsWith('Nota'))) {
    const per = d.linhas.find(t => /^\d{1,2} \p{L}{3} a \d{1,2} \p{L}{3} \d{4}$/u.test(t));
    // nota do gás: tem linhas "Consumo real (Escalão N)" ou o imposto do gás (IECGNC)
    const gas = d.linhas.some(t => /\(Escalão \d\)|IECGNC/.test(t));
    avisos.push(`${gas ? 'Gás: n' : 'N'}${d.tipo.slice(1)} de ${fmtPreco(d.valor)} € ${per ? `(corrige ${per}) ` : ''}ignorada: acerta períodos anteriores`);
  }

  // "Período de faturação: 21 de agosto a 20 de setembro 2026" (o 1.º ano pode faltar)
  const per = txt.match(/Período de faturação:\s*(\d{1,2}) de (\p{L}+)(?: (\d{4}))? a (\d{1,2}) de (\p{L}+) (\d{4})/u);
  if (per) { r.inicio = data(per[1], per[2], per[3] || per[6]); r.fim = data(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }

  if (ft) {
    // "6,9 kVA - Simples - Sem ciclo" / "6,9 kVA - Bi-horário - Diário"
    // (em 2024: "Código de contrato | Potência" e na linha de baixo "… | 6,9 kVA (simples)")
    const pot = txt.match(/(\d+(?:,\d+)?) kVA - (Simples|Bi-horári[oa]|Tri-horári[oa])\s*-\s*([^\n|]+)/i)
      || txt.match(/(\d+(?:,\d+)?) kVA \((simples|bi-horári[oa]|tri-horári[oa])\s*-?\s*([^)\n|]*)\)/i);
    if (pot) {
      r.potencia = num(pot[1]);
      const opc = pot[2].toLowerCase().startsWith('bi') ? 'Bi-horário' : pot[2].toLowerCase().startsWith('tri') ? 'Tri-horário' : 'Simples';
      const cic = /semanal/i.test(pot[3]) ? 'Ciclo Semanal' : 'Ciclo Diário';
      r.ciclo = opc === 'Simples' ? 'Simples' : `${opc} - ${cic}`;
      if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
    }

    // A EDP escreve "Fora vazio" (minúscula, sem "de") nas faturas bi-horárias
    const PERIODOS = { 'simples': 'S', 'vazio': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheias': 'C' };
    const periodo = t => PERIODOS[t.trim().toLowerCase().replace(/\s+/g, ' ')];
    const faturado = { real: 0, estimado: 0 };
    let atual = null, seccao = null, leitura = null, ultimoSub = null, subCompacto = null;
    for (const t of principais) {
      const c = t.match(/^Consumo (real|estimado)\s*$/i);
      if (c) { seccao = 'energia'; leitura = c[1].toLowerCase(); if (leitura === 'estimado') avisos.push('Fatura com consumo ESTIMADO'); continue; }
      if (/^Potência \(/.test(t)) { seccao = 'potencia'; continue; }
      if (/^Total \|/.test(t) || /encargos relativos ao acesso/.test(t)) seccao = null;
      if (seccao && /acerto/i.test(t)) avisos.push('Possível acerto de faturas anteriores: ' + t.slice(0, 80));
      if (seccao === 'energia' && periodo(t)) { atual = periodo(t); continue; }
      // Formato compacto (2026): o período e os valores na mesma linha, com o desconto numa coluna própria —
      // "Simples | 1013 kWh | 0,1671 € | 169,27 € | 20% (-33,85 €) | 135,42 € | 23%" — e as datas
      // ("11 jul a 10 ago 2026") sozinhas na linha seguinte
      const mc = seccao === 'energia' && t.match(/^([\p{L} ]+?) \| ([\d.]+(?:,\d+)?) kWh \| ([\d,]+) € \| [\d.,]+ € \|(?: (\d+)% \(-[\d.,]+ €\) \|)?/u);
      if (mc && periodo(mc[1])) {
        atual = periodo(mc[1]);
        const sub = { tipo: atual, leitura, de: r.inicio, ate: r.fim, qtd: num(mc[2]), preco: num(mc[3]), desconto: mc[4] ? +mc[4] : 0 };
        r.subperiodos.push(ultimoSub = subCompacto = sub);
        r.periodos[atual] = (r.periodos[atual] || 0) + sub.qtd; faturado[leitura] += sub.qtd;
        continue;
      }
      const pd = subCompacto && t.match(/^(\d{1,2}) (\p{L}{3}) a (\d{1,2}) (\p{L}{3}) (\d{4})$/u);
      if (pd) { subCompacto.de = data(pd[1], pd[2], pd[5]); subCompacto.ate = data(pd[3], pd[4], pd[5]); subCompacto = null; continue; }
      const m = t.match(/^(\d{1,2}) (\p{L}{3}) a (\d{1,2}) (\p{L}{3}) (\d{4}) \| ([\d.]+(?:,\d+)?) (kWh|dias) \| ([\d,]+) €/u);
      if (m && seccao) {
        const sub = { tipo: seccao === 'energia' ? atual : 'pot', leitura: seccao === 'energia' ? leitura : undefined,
                      de: data(m[1], m[2], m[5]), ate: data(m[3], m[4], m[5]), qtd: num(m[6]), preco: num(m[8]), desconto: 0 };
        r.subperiodos.push(ultimoSub = sub);
        if (seccao === 'energia') { r.periodos[atual] = (r.periodos[atual] || 0) + sub.qtd; faturado[leitura] += sub.qtd; }
        continue;
      }
      const d = t.match(/^(\d+)% \(-([\d,]+) €\)/);
      if (d && ultimoSub) ultimoSub.desconto = +d[1];
    }

    // Sem a 1.ª página (PDF só com o detalhe, "2 de 4"): a potência pelo título da secção ("Potência (5,75 kVA)"), o
    // período pelas datas das linhas e a opção horária pelos períodos faturados, com o ciclo diário (o normal na E-Redes)
    if (!r.potencia) {
      const k = txt.match(/^Potência \(([\d,]+) kVA\)/m);
      if (k) { r.potencia = num(k[1]); if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`); }
    }
    if (!per && r.subperiodos.length) {
      r.inicio = r.subperiodos.map(s => s.de).sort()[0]; r.fim = r.subperiodos.map(s => s.ate).sort().at(-1); r.dias = diasEntre(r.inicio, r.fim);
    }
    if (!r.ciclo && Object.keys(r.periodos).length) {
      const ks = Object.keys(r.periodos);
      r.ciclo = ks.includes('S') ? 'Simples' : ks.includes('F') ? 'Bi-horário - Ciclo Diário' : 'Tri-horário - Ciclo Diário';
      if (!ks.includes('S')) avisos.push('A fatura não diz o ciclo (falta a 1.ª página): ficou o ciclo diário — confirme-o no simulador');
    }

    // Preços atuais = os do sub-período mais recente
    for (const k of Object.keys(r.periodos)) {
      const sub = r.subperiodos.filter(x => x.tipo === k), s = recente(sub);
      r.precos[k] = s.preco; r.precos['desc_' + k] = s.desconto;
      const precos = [...new Set(sub.map(x => x.preco))];
      if (precos.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k]} mudou dentro do período (${precos.map(fmtPreco).join(' → ')}): usado o mais recente`);
    }
    const sp = recente(r.subperiodos.filter(s => s.tipo === 'pot'));
    if (sp) { r.precos.pot = sp.preco; r.precos.desc_pot = sp.desconto; }
    const descAtual = r.precos.desc_pot ?? 0;
    const acabados = [...new Set(r.subperiodos.filter(s => s.desconto && s.desconto !== descAtual).map(s => `${s.desconto}% até ${fmtData(s.ate)}`))];
    if (acabados.length) {
      avisos.push('Desconto que já acabou dentro do período: ' + acabados.join(', '));
      // a fatura tem-no numa parte do período e o simulador não: o total não se compara
      r.semComparar = `a fatura tem o desconto de ${acabados.join(', ')} só numa parte do período, e o simulador usa o preço sem ele`;
    }

    // "20% desconto (Tarifário digital + débito direto + fatura eletrónica até 12 de setembro 2026)"
    const fimDesc = corrido.match(/(\d+)% desconto \(([^)]*?)\s+até (\d{1,2}) de (\p{L}+) (\d{4})\)/u);
    if (fimDesc) r.desconto = { pct: +fimDesc[1], motivo: fimDesc[2], ate: data(fimDesc[3], fimDesc[4], fimDesc[5]) };

    // Contador com 3 registos (a E-Redes usa normalmente o ciclo diário). Real: "foi 133 kWh (6676 - 6543) em vazio, …";
    // estimado: "estimamos que o seu consumo foi de 22 kWh em vazio, …"
    const COD = { 'vazio': 'V', 'fora de vazio': 'F', 'ponta': 'P', 'cheias': 'C' };
    const registos = s => { const o = {}; for (const m of s.matchAll(/(\d+)\s*kWh(?: \(\d+ - \d+\))? em (fora de vazio|vazio|ponta|cheias)/gi)) o[COD[m[2].toLowerCase()]] = (o[COD[m[2].toLowerCase()]] || 0) + +m[1]; return o; };
    const pReal = corrido.match(/A (\d{1,2}) de (\p{L}+) recebemos uma leitura de [^.]*\. Antes desta, tínhamos uma leitura de [^.]*? a (\d{1,2}) de (\p{L}+)\. Assim, o seu consumo real entre estas datas foi ([^.]*)\./u);
    const pEst = corrido.match(/estimamos que o seu consumo foi de ([^.]*)\./u);
    if (pReal || pEst) {
      const real = pReal ? registos(pReal[5]) : {}, est = pEst ? registos(pEst[1]) : {};
      const ano = +(r.fim || '').slice(0, 4);
      if (pReal) {
        let de = data(pReal[3], pReal[4], ano); const ate = data(pReal[1], pReal[2], ano);
        if (de > ate) de = data(pReal[3], pReal[4], ano - 1);  // leitura anterior em dezembro, atual em janeiro
        r.leituraReal = { de, ate, registos: real };
      }
      if (pEst) r.leituraEstimada = { registos: est };
      // Parte real: exata se os registos batem com o faturado, senão repartida pelas proporções dos registos
      const parteReal = !faturado.real ? {} : somar(real) === faturado.real ? real : repartir(faturado.real, real);
      const parteEst = !faturado.estimado ? {} : somar(est) === faturado.estimado ? est : repartir(faturado.estimado, Object.keys(est).length ? est : real);
      r.contador = {};
      for (const o of [parteReal, parteEst]) for (const [k, v] of Object.entries(o)) r.contador[k] = (r.contador[k] || 0) + v;
      r.contadorMetodo = (faturado.real && somar(real) !== faturado.real) ? 'proporcional' : 'exato';
      if (r.contadorMetodo === 'proporcional')
        avisos.push(`Registos reais do contador cobrem ${fmtData(r.leituraReal?.de)} a ${fmtData(r.leituraReal?.ate)} (${somar(real)} kWh); os ${faturado.real} kWh reais deste período foram repartidos pelas mesmas proporções`);
      r.verificacoes['registos do contador = kWh faturados'] = ok(somar(r.contador), somar(r.periodos));
    }

    r.tarIncluida = /inclui os encargos relativos ao acesso às redes/.test(txt);
    const tarPot = txt.match(/Potência \| [\d,]+ € \(([\d,]+) € x (\d+) ?dias\)/); if (tarPot) r.tarPotencia = num(tarPot[1]);
    // com a tarifa social a TAR da energia pode ser negativa ("Energia Vazio | -8,96 € (-0,031 € x 289kWh)")
    const tarEn = [...txt.matchAll(/Energia ([\p{L} ]+?) \| -?[\d,]+ € \((-?[\d,]+) € x ([\d.]+) ?kWh\)/gu)].map(m => ({ periodo: m[1], tar: num(m[2]), kwh: num(m[3]) }));
    if (/Preço Indexado/i.test(txt)) {
      r.indexado = true;
      avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');
    }
    if (/instalação solar/.test(txt)) avisos.push('Instalação com autoconsumo (UPAC): o consumo faturado é só o da rede');
    r.valorFatura = ft.valor;
    // Tarifa social ("Desconto Tarifa Social | 175 kWh | 0,0468 € | -8,19 €"): aplica-se a todos os tarifários,
    // por isso liga-se no simulador
    if (/^Desconto Tarifa Social \|/m.test(txt)) {
      r.tarifaSocial = true;
      avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
    }
    // Para comparar com o simulador: a fatura da eletricidade + a CAV, que a EDP fatura num documento à parte
    const docCav = docs.find(d => d !== ft && d.tipo === 'Fatura' && d.linhas.some(t => /Contribuição Audiovisual/.test(t)));
    r.totalComparar = Math.round((ft.valor + (docCav?.valor || 0)) * 100) / 100;
    // sem a 1.ª página nem a fatura da CAV, o total não tem a CAV que o simulador soma
    if (!per && !docCav && !r.semComparar) r.semComparar = 'o PDF não tem a fatura toda (falta a 1.ª página, e a Contribuição Audiovisual, que a EDP fatura à parte)';

    const iec = txt.match(/IEC \| ([\d.]+) kWh/);
    if (iec) r.verificacoes['consumo = kWh do IEC'] = ok(somar(r.periodos), num(iec[1]));
    if (tarEn.length) r.verificacoes['consumo = kWh da TAR'] = ok(somar(r.periodos), tarEn.reduce((a, b) => a + b.kwh, 0));
    if (tarPot) r.verificacoes['dias do período = dias da TAR'] = ok(r.dias, +tarPot[2]);
  }
  const cav = tudo.match(/Contribuição Audiovisual \| 1 mês \| ([\d,]+) €/); if (cav) { r.cav = num(cav[1]); r.cavMensal = true; }
  const dgeg = txt.match(/DGEG \| 1 mês \| ([\d,]+) €/); if (dgeg) r.dgeg = num(dgeg[1]);
  const regulada = tudo.match(/tarifa regulada, pagaria pelo mesmo consumo de eletricidade desta fatura ([+-][\d,]+) €/); if (regulada) r.vsRegulada = num(regulada[1]);

  historicoEDP(paginas, r, avisos);
  r.gas = extrairGasEDP(docs, avisos, r);
  // Packs e serviços ("Serviços - Pack Funciona Mais"): fatura à parte com "Mensalidade - Pack Funciona Mais | 1 | 7,23 € |
  // 7,23 € | 7,23 € | 23%" (descrição | qtd | preço | valor | [desconto |] total s/IVA | IVA) e o valor com IVA no
  // cabeçalho ("Valor: 8,89 €"). O título "Serviços - …" pode ficar no documento de antes: conta a linha da mensalidade
  const itemServ = /^(?!IVA\b)(.+?) \| (\d+(?:,\d+)?) \| ([\d.,]+) € \| ([\d.,]+) € \| (?:-?[\d.,]+ € \| )?([\d.,]+) € \| (\d+)[^\d|]{0,2}%$/;   // (no IVA, a EDP põe às vezes um carácter de controlo antes do %)
  const docsServ = docs.filter(d => d.tipo === 'Fatura' && d !== ft && d.linhas.some(l => /^Mensalidade - /.test(l)));
  registarServicos(r, avisos,
    docsServ.flatMap(d => d.linhas.map(l => l.match(itemServ)).filter(Boolean)
      .map(m => ({ nome: m[1].replace(/^Mensalidade - /, '').trim(), ref: /^Mensalidade/.test(m[1]) ? 'mensalidade' : undefined, semIva: num(m[5]), iva: +m[6] }))),
    Math.round(docsServ.reduce((a, d) => a + (d.valor || 0), 0) * 100) / 100);
  r.avisos = avisos;
  return r;
}

const ok = (a, b) => `${a} vs ${b} → ${a === b ? 'OK' : 'FALHA'}`;

// Serviços e packs faturados à parte no mesmo PDF (Endesa, EDP): ficam em r.servicos e não entram no total da
// eletricidade; o painel deixa a pessoa somá-los ao «Acrés. Fatura» (desligado por omissão)
function registarServicos(r, avisos, itens, total) {
  if (!itens.length || !(total > 0)) return;
  r.servicos = { itens, total };
  avisos.push(`A fatura também cobra serviços (${itens.map(s => s.nome).join(', ')}: ${fmtEuro(total)} com IVA), que não entram no total da eletricidade. ` +
    'Pode somá-los ao «Acrés. Fatura» do seu tarifário, mais abaixo');
}

// Gráfico "Consumo médio mensal": rótulos casados com as barras pela coordenada X; a cor diz o tipo
// (cinzento = período homólogo, verde = leitura real, branco com contorno verde = estimada; mês = real + estimado)
function historicoEDP(paginas, r, avisos) {
  const COR = { '152,175,177': 'homologo', '135,198,88': 'real', '255,255,255': 'estimado' };
  for (const pag of paginas) {
    const tit = pag.linhas.find(l => /Consumo médio mensal eletricidade/.test(l.t));
    const lMeses = tit && pag.linhas.find(l => l.y < tit.y && l.itens.filter(i => i.s.length === 3 && MESES[i.s.toLowerCase()]).length >= 6);
    if (!lMeses) continue;
    const meses = lMeses.itens.filter(i => MESES[i.s.toLowerCase()]).map(i => ({ mes: i.s, xc: i.x + i.w / 2 }));
    // barras: retângulos estreitos entre os meses e o título, todos com a mesma base (o eixo)
    const cand = pag.rects.filter(b => b.x1 - b.x0 > 8 && b.x1 - b.x0 < 20 && b.y0 > lMeses.y && b.y1 < tit.y && COR[b.fill]);
    const bases = cand.map(b => Math.round(b.y0));
    const eixo = bases.slice().sort((a, b) => bases.filter(v => v === b).length - bases.filter(v => v === a).length)[0];
    const barras = cand.filter(b => Math.round(b.y0) === eixo);
    const out = Object.fromEntries(meses.map(m => [m.mes, {}]));
    const escalas = [];
    for (const l of pag.linhas) {
      if (l.y <= lMeses.y || l.y >= tit.y) continue;
      for (const it of l.itens) {
        if (!/^\d{1,3}(\.\d{3})?$/.test(it.s)) continue;
        const xc = it.x + it.w / 2, v = num(it.s);
        const m = meses.reduce((a, b) => Math.abs(b.xc - xc) < Math.abs(a.xc - xc) ? b : a);
        const b = barras.length ? barras.reduce((a, c) => Math.abs((c.x0 + c.x1) / 2 - xc) < Math.abs((a.x0 + a.x1) / 2 - xc) ? c : a) : null;
        const tipo = b && Math.abs((b.x0 + b.x1) / 2 - xc) < 6 ? COR[b.fill] : 'real';
        out[m.mes][tipo] = v;
        if (b && v) escalas.push((b.y1 - b.y0) / v);
      }
    }
    // Mês sem barra real nem estimada = sem dados (cliente recente), não zero
    r.historico12m = meses.map(m => {
      const o = out[m.mes], tem = o.real !== undefined || o.estimado !== undefined;
      return { mes: m.mes, kwh: tem ? (o.real || 0) + (o.estimado || 0) : null, ...(o.estimado ? { estimado: o.estimado } : {}), ...(o.homologo ? { homologo: o.homologo } : {}) };
    });
    const comDados = r.historico12m.filter(m => m.kwh !== null);
    r.total12m = comDados.reduce((a, b) => a + b.kwh, 0);
    r.mesesComDados = comDados.length;
    if (comDados.length < 12) avisos.push(`Histórico de consumos só com ${comDados.length} meses`);
    if (escalas.length) {
      const desvio = Math.max(...escalas) / Math.min(...escalas) - 1;
      r.verificacoes['gráfico: altura das barras ∝ valores'] = `${barras.length} barras, desvio máx. ${(desvio * 100).toFixed(1)}% → ${desvio < 0.03 ? 'OK' : 'FALHA'}`;
    }
    return;
  }
}

// Gás da EDP: "Consumo real (Escalão 2) | 324 kWh 1 | 0,0953 € | 30,88 € | 5% (-1,54 €) | 29,34 € | 23%" + linha
// com as datas; termo fixo "2 jan a 29 jan 2026 | 0,1114 € | 3,12 € | …" + linha "28 dias | 5% (-0,16 €)"
function extrairGasEDP(docs, avisos, el) {
  const ft = docs.find(d => d.tipo === 'Fatura' && d.linhas.some(t => /^Consumo (real|estimado) \(Escalão \d\)/.test(t)));
  if (!ft) return null;
  const L = ft.linhas, txt = L.join('\n'), corrido = L.join(' ');
  const g = { valorFatura: ft.valor, inicio: el.inicio, fim: el.fim, dias: el.dias, kwh: 0, energia: [], fixos: [], verificacoes: {} };
  for (let i = 0; i < L.length; i++) {
    const m = L[i].match(/^Consumo (real|estimado) \(Escalão (\d)\) \| ([\d.]+) kWh(?: \d)? \| ([\d,]+) €(?: \| [\d,]+ €)?(?: \| (\d+)% \()?/);
    if (m) {
      const per = (L[i + 1] || '').match(/^(\d{1,2}) (\p{L}{3}) a (\d{1,2}) (\p{L}{3}) (\d{4})$/u);
      g.escalao = +m[2]; g.kwh += num(m[3]);
      g.energia.push({ leitura: m[1], kwh: num(m[3]), preco: num(m[4]), desconto: m[5] ? +m[5] : 0, ate: per ? data(per[3], per[4], per[5]) : '' });
      if (m[1] === 'estimado') avisos.push('Gás: consumo ESTIMADO');
    }
    const f = L[i].match(/^(\d{1,2}) (\p{L}{3}) a (\d{1,2}) (\p{L}{3}) (\d{4}) \| ([\d,]+) € \|/u);
    const d = (L[i + 1] || '').match(/^(\d+) dias(?: \| (\d+)% \()?/);
    if (f && d) g.fixos.push({ ate: data(f[3], f[4], f[5]), dias: +d[1], preco: num(f[6]), desconto: d[2] ? +d[2] : 0 });
  }
  const e = recente(g.energia), fx = recente(g.fixos);
  g.precos = { energia: e?.preco, fixo: fx?.preco, desc_energia: e?.desconto || 0, desc_fixo: fx?.desconto || 0 };
  const precos = [...new Set(g.energia.map(l => l.preco))];
  if (precos.length > 1) avisos.push(`Gás: preço mudou dentro do período (${precos.map(fmtPreco).join(' → ')}): usado o mais recente`);
  const fimDesc = corrido.match(/(\d+)% desconto \(([^)]*?)\s+até (\d{1,2}) de (\p{L}+) (\d{4})\)/u);
  if (fimDesc) g.desconto = { pct: +fimDesc[1], motivo: fimDesc[2], ate: data(fimDesc[3], fimDesc[4], fimDesc[5]) };
  g.tarIncluida = /inclui os encargos relativos ao acesso às redes/.test(txt);
  const tos = txt.match(/TOS \(([^)]+)\)/); if (tos) g.municipio = tos[1];
  const conv = txt.match(/Consumo kWh \((\d+)\) \| = \| Consumo m³ \(([\d,]+)\) \| x \| FCV \(([\d,]+)\) \| x \| PCS \(([\d,]+)\)/);
  if (conv) { g.m3 = num(conv[2]); g.fcv = num(conv[3]); g.pcs = num(conv[4]);
              g.verificacoes['m³ × FCV × PCS = kWh'] = `${fmtNum(g.m3 * g.fcv * g.pcs, 1)} vs ${num(conv[1])}`; }
  const isp = txt.match(/IECGNC \| ([\d.]+) kWh/);
  if (isp) g.verificacoes['consumo = kWh do imposto (ISP)'] = ok(g.kwh, num(isp[1]));
  delete g.energia; delete g.fixos;
  return g;
}

// ---------------------------------------------------------------------------- EDP (empresas)
// Faturas da EDP para empresas (também em BTN, até 41,4 kVA): "RESUMO DE FATURAÇÃO" na 1.ª página e "DETALHES DA FATURA -
// FT …" com blocos ("Energia Ativa | 743,25 €", "Redes | 695,58 €", …) e linhas "Vazio - consumo medido | 13/01/2026
// 12/02/2026 | 1.791,0000 | 0,1003800 € | 23% | 179,78 €". A TAR vem em linhas à parte ("Redes Vazio - Consumo medido | …")
// e a potência do bloco "Redes" é só a TAR ("Potência Contratada - 41,40 | … | 1,0000 | 1,9872000 € | 31 | 23% | 61,60 €").
// "Tarifa: Tripla Nível Tensão: BTN Ciclo Horário: Ciclo Semanal sem Feriados"; os registos do contador no "QUADRO GERAL DE
// LEITURAS" ("Energ. Ativa Vazio | 13/01/2026 | 12/02/2026 | 32.049 (R) | 33.840 (R) | 1.791 | 1,00 | 1.791,00").
function extrairEDPEmpresas(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n'), corrido = linhas.join(' ');
  const r = { comercializador: 'EDP Comercial', periodos: {}, precos: {}, verificacoes: {}, tarIncluida: false, tseIncluida: false };
  const dmy = x => x.split('/').reverse().join('-');
  const arr2 = v => Math.round(v * 100) / 100;
  const iPer = linhas.findIndex(t => /PER[ÍI]ODO DE FATURA[ÇC][ÃA]O/.test(t));
  const per = (linhas[iPer + 1] || '').match(/(\d{2}\/\d{2}\/\d{4}) a (\d{2}\/\d{2}\/\d{4})/)
    || txt.match(/CONSUMOS DO PER[ÍI]ODO \((\d{2}\/\d{2}\/\d{4}) a (\d{2}\/\d{2}\/\d{4})\)/);
  if (per) { r.inicio = dmy(per[1]); r.fim = dmy(per[2]); r.dias = diasEntre(r.inicio, r.fim); }
  const tarifa = txt.match(/Tarifa:\s*(Simples|Dupla|Bi-?hor[áa]ria|Tripla|Tri-?hor[áa]ria)\b/i);
  const ciclo = txt.match(/Ciclo Hor[áa]rio:\s*Ciclo (Di[áa]rio|Semanal)/i);
  if (tarifa) {
    const opc = /^S/i.test(tarifa[1]) ? 'Simples' : /^(D|Bi)/i.test(tarifa[1]) ? 'Bi-horário' : 'Tri-horário';
    r.ciclo = opc === 'Simples' ? 'Simples' : `${opc} - Ciclo ${ciclo && /^Sem/i.test(ciclo[1]) ? 'Semanal' : 'Diário'}`;
  }
  const PERIODOS = { 'simples': 'S', 'vazio': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheia': 'C', 'cheias': 'C' };
  const sub = [];
  let bloco = null;
  for (const t of linhas) {
    const b = t.match(/^([\p{L} ()]+?) \| -?[\d.]+,\d{2} €$/u); if (b) { bloco = b[1]; continue; }
    const m = t.match(/^(.+?) \| (\d{2}\/\d{2}\/\d{4}) (\d{2}\/\d{2}\/\d{4}) \| (-?[\d.]+,\d+) \| (-?[\d.]+,\d+) € \|(?: (\d+) \|)? (\d+)% \| (-?[\d.]+,\d+) €$/);
    if (!m) continue;
    const x = { nome: m[1].trim(), bloco, de: dmy(m[2]), ate: dmy(m[3]), qtd: num(m[4]), preco: num(m[5]), dias: m[6] ? +m[6] : undefined, iva: +m[7], valor: num(m[8]) };
    const d = x.nome, p = d.match(/^(Redes )?([\p{L} ]+?) - consumo (medido|estimado)/iu);
    if (p && PERIODOS[p[2].toLowerCase()]) { x.tipo = p[1] ? 'enTar' : 'en'; x.periodo = PERIODOS[p[2].toLowerCase()]; x.estimado = /estimado/i.test(p[3]); }
    else if (/^Potência Contratada/i.test(d)) { x.tipo = /^Redes/i.test(bloco || '') ? 'potTar' : 'pot'; x.kva = num(d.match(/([\d,]+)\s*$/)?.[1]); }
    else if (/Banda de Reserva/i.test(d)) x.tipo = 'reg';
    else if (/Financ\.?\s?Tarifa Social/i.test(d)) x.tipo = 'tse';
    else if (/^Imposto sobre Cons/i.test(d)) x.tipo = 'iec';
    else if (/^Contribui[çc][ãa]o [ÁA]udio/i.test(d)) x.tipo = 'cav';
    else if (/DGEG/i.test(d)) x.tipo = 'dgeg';
    else if (/Tarifa Social/i.test(d) && x.valor < 0) { x.tipo = 'ts'; r.tarifaSocial = true; }
    else { x.tipo = 'outro'; avisos.push(`Linha da fatura que o leitor não interpreta: "${d}" (${fmtEuro(x.valor)})`); }
    sub.push(x);
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  const pot = recente(de('potTar')) || recente(de('pot'));
  if (pot?.kva) r.potencia = pot.kva;
  if (r.potencia && !ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  for (const s of de('en')) r.periodos[s.periodo] = (r.periodos[s.periodo] || 0) + s.qtd;
  for (const k of Object.keys(r.periodos)) {
    const l = de('en').filter(s => s.periodo === k);
    r.precos[k] = recente(l).preco; r.precos['desc_' + k] = 0;
    const ps = [...new Set(l.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k]} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  // sem linha de potência comercial: só se paga a TAR, que o simulador junta
  r.precos.pot = de('pot').length ? recente(de('pot')).preco : 0; r.precos.desc_pot = 0;
  if (de('en').some(s => s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  if (r.tarifaSocial) avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  // "Banda de Reserva de Restab. da freq. com ativação" (serviços de sistema): um custo por kWh, como os de regulação; vem
  // às vezes com o consumo de outro mês
  const reg = de('reg');
  if (reg.length) {
    const q = reg.reduce((a, s) => a + s.qtd, 0);
    r.precos.reg = arr6(reg.reduce((a, s) => a + s.qtd * s.preco, 0) / q); r.regIva23 = reg.every(s => s.iva === 23);
    const outro = reg.some(s => s.de !== r.inicio || s.ate !== r.fim);
    avisos.push(`A fatura cobra a «Banda de Reserva» (serviços de sistema, ${fmtPreco(r.precos.reg)} €/kWh): passa para o simulador como custo de regulação` +
      (outro ? `. Nesta fatura é a de ${reg.map(s => `${fmtData(s.de)} a ${fmtData(s.ate)}`).join(', ')} (${fmtNum(q)} kWh), e o simulador aplica-a ao consumo deste período` : ''));
  }
  const cav = de('cav')[0]; if (cav) { r.cav = cav.preco; r.cavMensal = cavInteira(cav.qtd); }
  const dg = de('dgeg')[0]; if (dg) r.dgeg = dg.preco;
  // Registos do contador
  const reg3 = {}; let estimada = false;
  for (const m of txt.matchAll(/^Energ\. Ativa ([\p{L} ]+?) \| \d{2}\/\d{2}\/\d{4} \| \d{2}\/\d{2}\/\d{4} \| [\d.]+ \((\w)\) \| [\d.]+ \((\w)\) \| [\d.]+ \| [\d,]+ \| ([\d.]+,\d+)$/gmu)) {
    const k = PERIODOS[m[1].toLowerCase()]; if (!k) continue;
    reg3[k] = (reg3[k] || 0) + num(m[4]); if (m[2] === 'E' || m[3] === 'E') estimada = true;
  }
  if (Object.keys(reg3).length) {
    r.verificacoes['registos do contador = kWh faturados'] = ok(somar(reg3), somar(r.periodos));
    if (reg3.V !== undefined && reg3.P !== undefined && reg3.C !== undefined && somar(reg3) === somar(r.periodos)) { r.contador = { V: reg3.V, P: reg3.P, C: reg3.C }; r.contadorMetodo = 'exato'; }
    if (estimada && !de('en').some(s => s.estimado)) avisos.push('Fatura com leituras ESTIMADAS');
  }
  const tot = txt.match(/^Total a Pagar \|[^\n]*?([\d.]+,\d{2}) €$/m); if (tot) r.valorFatura = num(tot[1]);
  const semIva = txt.match(/^Total \(antes de IVA\) \| ([\d.]+,\d{2}) €$/m);
  const tarDecl = corrido.match(/encargos relativos ao Acesso às Redes no valor de € ([\d.]+)/);
  const regulada = corrido.match(/se aplicasse a tarifa regulada a esta fatura[^€]*?seria de ([+-]?[\d.]+) €/); if (regulada) r.vsRegulada = parseFloat(regulada[1]);
  const kwh = somar(r.periodos);
  if (de('iec').length) r.verificacoes['consumo = kWh do IEC'] = ok(kwh, de('iec').reduce((a, s) => a + s.qtd, 0));
  if (de('enTar').length) r.verificacoes['consumo = kWh da TAR'] = ok(kwh, de('enTar').reduce((a, s) => a + s.qtd, 0));
  if (pot?.dias) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, pot.dias);
  if (tarDecl) r.verificacoes['TAR (redes) = declarada'] = ok(arr2([...de('enTar'), ...de('potTar')].reduce((a, s) => a + s.valor, 0)), parseFloat(tarDecl[1]));
  if (semIva) r.verificacoes['soma das linhas = total sem IVA'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0)), num(semIva[1]));
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- ENDESA
// Documentos "Fatura: FAC …" seguidos de "LUZ|GÁS | Data: … | Período de Faturação: 30 dez 2025 a 29 jan 2026".
// Linhas "Termo … | 23 kWh | 0,164818€/kWh [0,128558€/kWh] | 3,79 € | -0,83 € | 2,96 € 23% (c)" com as datas na
// linha SEGUINTE; o preço entre parênteses retos já tem o desconto (Endesa + débito direto + fatura digital).
// Desde meados de 2026 há um espaço antes do € ("0,174880 €/kWh [0,139904 €/kWh]") e a CAV/DGEG perdem a barra
// entre os meses e o preço ("1,4795 meses 2,850000 €/meses"): as expressões aceitam os dois formatos.
// A TAR da potência (e o termo fixo de acesso do gás) vem numa linha à parte: soma-se ao preço.
// Nos planos sem desconto (ex.: "Happy Luz & Gás") não há o preço entre parênteses retos; as ofertas ("Oferta T.
// Potência Happy (6.90 kVA) | 3,00 dias | -0,411300€/dia") vêm no mesmo formato, com preço negativo.
function linhasEndesa(L) {
  const out = [];
  for (let i = 0; i < L.length; i++) {
    const m = L[i].match(/^((?:Termo|Oferta) [^|]+?) \| ([\d.,]+) (kWh|dias) \| (-?[\d,]+) ?€\/(?:kWh|dia)(?:(?: \|)? \[([\d,]+) ?€)?/);
    if (!m) continue;
    const per = (L[i + 1] || '').match(/^(\d{1,2}) (\p{L}{3}) (\d{4}) a (\d{1,2}) (\p{L}{3}) (\d{4})$/u);
    const iva = L[i].match(/(\d+)% \([a-z]\)\s*$/);
    out.push({ nome: m[1], qtd: num(m[2]), preco: num(m[4]),
               de: per ? data(per[1], per[2], per[3]) : '', ate: per ? data(per[4], per[5], per[6]) : '',
               desconto: m[5] ? Math.round((1 - num(m[5]) / num(m[4])) * 1000) / 10 : 0, iva: iva ? +iva[1] : 23 });
  }
  return out;
}

function extrairEndesa(paginas) {
  const avisos = [];
  const todas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const docs = [{ tipo: 'resumo', linhas: [] }];
  let atual = docs[0];
  for (const t of todas) {
    const f = t.match(/^Fatura: (FAC \S+)/);
    if (f) docs.push(atual = { tipo: null, num: f[1], linhas: [] });
    atual.linhas.push(t);
    const k = atual.tipo === null && t.match(/^(LUZ|GÁS) \| Data: .*Período de Faturação: (\d{1,2}) (\p{L}{3}) (\d{4}) a (\d{1,2}) (\p{L}{3}) (\d{4})/u);
    if (k) Object.assign(atual, { tipo: k[1], inicio: data(k[2], k[3], k[4]), fim: data(k[5], k[6], k[7]) });
  }
  const tudo = todas.join('\n');
  const r = { comercializador: 'Endesa', periodos: {}, precos: {}, verificacoes: {} };
  const plano = tudo.match(/^Plano: ([^|\n]+)/m)?.[1].trim();
  if (plano) r.tarifario = plano;

  const luz = docs.find(d => d.tipo === 'LUZ');
  if (luz) {
    const txt = luz.linhas.join('\n');
    Object.assign(r, { inicio: luz.inicio, fim: luz.fim, dias: diasEntre(luz.inicio, luz.fim) });
    const linhas = linhasEndesa(luz.linhas);
    const energia = linhas.filter(l => /^Termo de Energia/.test(l.nome));
    const potencia = linhas.filter(l => /^Termo de Potência/.test(l.nome));
    const tarFixo = linhas.filter(l => /^Termo Fixo Acesso às Redes/.test(l.nome));
    // "Termo de Energia (Real)" = Simples; nas bi/tri o nome do período virá antes do parêntese (por confirmar)
    const PER = { '': 'S', 'simples': 'S', 'vazio': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheia': 'C', 'cheias': 'C' };
    for (const l of energia) {
      const m = l.nome.match(/^Termo de Energia\s*(.*?)\s*\((Real|Estimad\w*)\)/i);
      l.tipo = PER[(m?.[1] || '').toLowerCase()] ?? '?';
      if (l.tipo === '?') avisos.push(`Período de energia não reconhecido: "${l.nome}"`);
      if (/estimad/i.test(m?.[2] || '')) avisos.push('Fatura com consumo ESTIMADO');
      r.periodos[l.tipo] = (r.periodos[l.tipo] || 0) + l.qtd;
    }
    for (const k of Object.keys(r.periodos)) {
      const sub = energia.filter(l => l.tipo === k), e = recente(sub);
      r.precos[k] = e.preco; r.precos['desc_' + k] = e.desconto;
      const precos = [...new Set(sub.map(l => l.preco))];
      if (precos.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${precos.map(fmtPreco).join(' → ')}): usado o mais recente`);
    }
    // o desconto aplica-se também à TAR da potência
    const p = recente(potencia), tf = recente(tarFixo);
    if (p) {
      r.potencia = parseFloat(p.nome.match(/\(([\d.,]+) kVA\)/)[1].replace(',', '.'));
      r.precos.pot = arr6(p.preco + (tf?.preco || 0)); r.precos.desc_pot = p.desconto;
      r.potComercial = p.preco; r.tarPotencia = tf?.preco;
      if (tf && tf.desconto !== p.desconto) avisos.push('Desconto diferente na TAR da potência');
      if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
    }
    r.tarIncluida = true;
    const ks = Object.keys(r.periodos);
    const cic = tudo.match(/\| [\d,]+ ?kVA \| (Sem ciclo|[^|\n]+)/);
    const ciclo = /semanal/i.test(cic?.[1] || '') ? 'Ciclo Semanal' : 'Ciclo Diário';
    r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
    const cav = txt.match(/Contribuição Audiovisual \| ([\d,]+) meses(?: \|)? ([\d,]+) ?€/);
    if (cav) { r.cav = num(cav[2]); r.cavMeses = num(cav[1]); r.cavMensal = cavInteira(r.cavMeses); }
    const dgeg = txt.match(/Taxa Exploração DGEG[^|]*\| [\d,]+ meses(?: \|)? ([\d,]+) ?€/); if (dgeg) r.dgeg = num(dgeg[1]);
    // "-13.35€" com ponto decimal
    const reg = txt.match(/paga pelo seu consumo de eletricidade ([+-]?[\d.]+)€ comparativamente à tarifa regulada/); if (reg) r.vsRegulada = parseFloat(reg[1]);
    const fimC = txt.match(/Data de Fim de Contrato (\d{4}-\d{2}-\d{2})/); if (fimC) r.fimContrato = fimC[1];
    const tot = txt.match(/TOTAL DA FATURA DE LUZ \| ([\d.,]+) €/); if (tot) r.valorFatura = num(tot[1]);
    const iec = [...txt.matchAll(/Imposto Especial Consumo(?: \((?:Real|Estimad\w*)\))? \| ([\d.]+) kWh/g)].reduce((a, m) => a + num(m[1]), 0);
    if (iec) r.verificacoes['consumo = kWh do IEC'] = ok(somar(r.periodos), iec);
    // Ofertas do tarifário (plano Happy: o sábado é oferecido — energia, potência e termo fixo de acesso, "* 1 Dia de
    // Desconto - sábado"): fazem parte do contrato, por isso vão para o "Desc. Fatura (€)" do Meu Tarifário, com IVA
    // (o simulador ajusta-o aos dias nas vistas alargadas)
    const ofertas = linhas.filter(l => /^Oferta/.test(l.nome));
    if (ofertas.length) {
      const comIva = -ofertas.reduce((a, l) => a + l.qtd * l.preco * (1 + l.iva / 100), 0);
      r.precos.desc_fat = Math.round(comIva * 100) / 100;
      const sabado = /Dia de Desconto - sábado/i.test(txt) ? ' (o sábado é oferecido)' : '';
      avisos.push(`O tarifário tem ofertas${sabado}: ${fmtPreco(r.precos.desc_fat)} € com IVA nesta fatura, passados para "Desc. Fatura (€)" ` +
        'do seu tarifário — nas vistas de N meses e 1.º ano são ajustados aos dias');
    }
    r.verificacoes['dias do período = dias da potência'] = ok(r.dias, potencia.reduce((a, l) => a + l.qtd, 0));
  }

  const gas = docs.find(d => d.tipo === 'GÁS');
  if (gas) {
    const txt = gas.linhas.join('\n');
    const linhas = linhasEndesa(gas.linhas);
    const energia = linhas.filter(l => /^Termo de Energia/.test(l.nome));
    const fixo = linhas.filter(l => /^Termo Fixo \(Escalão/.test(l.nome));
    const tarFixo = linhas.filter(l => /^Termo Fixo Acesso às Redes/.test(l.nome));
    const e = recente(energia), fx = recente(fixo), tf = recente(tarFixo);
    // Nota: o "Consumo de Gás: 389 m³" da 1.ª página é a LEITURA do contador, não o consumo
    const g = r.gas = { valorFatura: null, inicio: gas.inicio, fim: gas.fim, dias: diasEntre(gas.inicio, gas.fim),
      kwh: energia.reduce((a, l) => a + l.qtd, 0), escalao: fx ? +fx.nome.match(/Escalão (\d)/)[1] : undefined,
      precos: { energia: e?.preco, fixo: arr6((fx?.preco || 0) + (tf?.preco || 0)), desc_energia: e?.desconto || 0, desc_fixo: fx?.desconto || 0 },
      fixoComercial: fx?.preco, tarFixo: tf?.preco, tarIncluida: true, tarifario: plano, verificacoes: {} };
    const precos = [...new Set(energia.map(l => l.preco))];
    if (precos.length > 1) avisos.push(`Gás: preço mudou dentro do período (${precos.map(fmtPreco).join(' → ')}): usado o mais recente`);
    const conv = txt.match(/Consumo ([\d,]+) m³ \| X \| PCS \(([\d,]+)\) \| X \| FCV \(([\d,]+)\) \| = \| (\d+) \(kWh\)/);
    if (conv) { g.m3 = num(conv[1]); g.pcs = num(conv[2]); g.fcv = num(conv[3]);
                g.verificacoes['m³ × FCV × PCS = kWh'] = `${fmtNum(g.m3 * g.fcv * g.pcs, 1)} vs ${num(conv[4])}`; }
    const isp = [...txt.matchAll(/Imposto Especial Consumo GN \((?:Real|Estimad\w*)\) \| ([\d.]+) kWh/g)].reduce((a, m) => a + num(m[1]), 0);
    if (isp) g.verificacoes['consumo = kWh do imposto (ISP)'] = ok(g.kwh, isp);
    const tot = txt.match(/TOTAL DA FATURA DE GÁS \| ([\d.,]+) €/); if (tot) g.valorFatura = num(tot[1]);
    if (!/TOS/.test(txt)) avisos.push('Gás: a fatura não indica o município da TOS — confirme-o no simulador');
  }

  // Serviços (ex.: "Serviço OK Eletrodomésticos"): outra fatura no mesmo PDF, com "TOTAL Serviços | 4,91 €" e linhas
  // "Serviço OK Eletrodomésticos (set 2026) | 1,00 | 3,990000€ | 3.99 € | 23% (c)" (o total da linha com ponto decimal).
  // Não entram no total da eletricidade; o painel deixa a pessoa somá-los ao «Acrés. Fatura» (desligado por omissão)
  const serv = docs.find(d => d.tipo === null && d.linhas.some(l => /^TOTAL Serviços \|/.test(l) || /\| TOTAL Serviços \|/.test(l)));
  if (serv) {
    const eur = s => /,\d+$/.test(s) ? num(s) : parseFloat(s);   // "3.99" ou "1.234,56"
    const itens = [];
    for (const l of serv.linhas) {
      const m = l.match(/^(.+?) \| ([\d.,]+) \| ([\d.,]+) ?€ \| ([\d.,]+) ?€ \| (\d+)% \([a-z]\)$/);
      if (!m) continue;
      const ref = m[1].match(/\s*\(([^)]*\d{4})\)\s*$/);
      itens.push({ nome: m[1].replace(/\s*\([^)]*\d{4}\)\s*$/, '').trim(), ref: ref?.[1], semIva: eur(m[4]), iva: +m[5] });
    }
    const tot = serv.linhas.join('\n').match(/TOTAL Serviços \| ([\d.,]+) ?€/);
    const total = tot ? eur(tot[1]) : Math.round(itens.reduce((a, s) => a + s.semIva * (1 + s.iva / 100), 0) * 100) / 100;
    registarServicos(r, avisos, itens, total);
  }
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- PLENITUDE
// Cabeçalho "PERÍODO FATURAÇÃO: 03-09-2025 a 12-09-2025", "PRODUTO: BTN <=20,7 Simples (de 3,45 até 20,7 kVA) -
// 4.60 Tarifa FACIL PLUS LUZ" e "POTÊNCIA: P1: 4,600 kW". No "DETALHE DA FATURAÇÃO", a TAR e o preço comercial
// vêm em blocos separados ("Preço tarifas acesso às redes:" / "Preço da energia:" ou "Preço da potência:"), em
// linhas "Simple (03/09/2025 - 12/09/2025): 3,3333 kWh * 0,060000 €/kWh (23% IVA) | 0,20 €" partidas por IVA,
// com kWh de 4 casas; o preço total é a soma dos dois. CAV e DGEG (escrita "DGGE") são cobradas por mês e
// podem faltar numa fatura que não fecha o mês.
function extrairPlenitude(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Plenitude', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const arr2 = v => Math.round(v * 100) / 100;

  const per = txt.match(/PERÍODO FATURAÇÃO: (\d{2})-(\d{2})-(\d{4}) a (\d{2})-(\d{2})-(\d{4})/);
  if (per) { r.inicio = dmy(per[1], per[2], per[3]); r.fim = dmy(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const prod = txt.match(/PRODUTO: ([^|\n]+)/);
  // Fatura de gás ("PRODUTO: BP< Escalão 1 - Tarifa FACIL PLUS GAS", "GÁS: | 8,02 €"): só tem a parte do gás
  if (/^BP/.test(prod?.[1] || '') || /^GÁS: \|/m.test(txt)) { r.gas = gasPlenitude(linhas, txt, r, avisos); r.avisos = avisos; return r; }
  if (prod) { r.produto = prod[1].trim(); const t = r.produto.match(/-\s*[\d.,]+\s+(.+)$/); if (t) r.tarifario = t[1].trim(); }
  const pot = txt.match(/POTÊNCIA: P1: ([\d.,]+) kW/);
  if (pot) r.potencia = arr2(num(pot[1]));

  // Detalhe: bloco (energia/potência) × componente (TAR/comercial)
  const PER = { 'simple': 'S', 'simples': 'S', 'vazio': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheia': 'C', 'cheias': 'C' };
  const sub = [];
  let bloco = null, comp = null;
  for (const t of linhas) {
    if (/^ENERGIA ATIVA:/.test(t)) { bloco = 'energia'; comp = null; continue; }
    if (/^POTÊNCIA:\s*$/.test(t)) { bloco = 'pot'; comp = null; continue; }
    if (/^TOTAL ENERGIA E POTÊNCIA/.test(t)) { bloco = null; continue; }
    if (/^Preço tarifas acesso às redes:/.test(t)) { comp = 'tar'; continue; }
    if (/^Preço da (energia|potência):/.test(t)) { comp = 'com'; continue; }
    if (!bloco || !comp) continue;
    const m = t.match(/^([\p{L} ]*?)\s*\((\d{2})\/(\d{2})\/(\d{4}) - (\d{2})\/(\d{2})\/(\d{4})\): (-?[\d.,]+) (kWh|dias) \* ([\d,]+) €\/(?:kWh|dia)[^|]*\| (-?[\d.,]+) €/u);
    if (!m) { if (/desconto/i.test(t)) avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); continue; }
    const tipo = bloco === 'pot' ? 'pot' : (PER[m[1].trim().toLowerCase()] ?? '?');
    if (tipo === '?') avisos.push(`Período de energia não reconhecido: "${m[1].trim()}"`);
    sub.push({ tipo, comp, de: dmy(m[2], m[3], m[4]), ate: dmy(m[5], m[6], m[7]), qtd: num(m[8]), preco: num(m[10]), valor: num(m[11]) });
  }
  if (sub.some(s => s.qtd < 0)) avisos.push('A fatura tem linhas negativas (acerto de faturas anteriores): os consumos podem não ser só deste período');

  // Tarifa Social ("BTN <=20,7 Simples Social…", "Desconto aplicado pela tarifa social"): a TAR das linhas já vem
  // descontada, por isso passa SÓ o preço comercial, com a TAR não incluída (como na Galp) — o simulador junta-lhe
  // a TAR com o desconto. Com a TAR incluída, o desconto contava duas vezes.
  if (/\bSocial\b/i.test(r.produto || '') || /Desconto aplicado pela tarifa social/i.test(txt)) {
    r.tarifaSocial = true;
    avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  }
  const soComercial = !!r.tarifaSocial;

  // Consumos (linhas comerciais; a TAR tem as mesmas quantidades) e preços = comercial + TAR do sub-período mais recente
  const com = sub.filter(s => s.comp === 'com'), tar = sub.filter(s => s.comp === 'tar');
  for (const s of com.filter(s => s.tipo !== 'pot')) r.periodos[s.tipo] = (r.periodos[s.tipo] || 0) + s.qtd;
  for (const k of Object.keys(r.periodos)) r.periodos[k] = arr2(r.periodos[k]);
  for (const k of Object.keys(r.periodos)) {
    const c = recente(com.filter(s => s.tipo === k)), t = recente(tar.filter(s => s.tipo === k));
    r.precos[k] = arr6((c?.preco || 0) + (soComercial ? 0 : (t?.preco || 0))); r.precos['desc_' + k] = 0;
    const precos = [...new Set(com.filter(s => s.tipo === k).map(s => s.preco))];
    if (precos.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${precos.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const pc = recente(com.filter(s => s.tipo === 'pot')), pt = recente(tar.filter(s => s.tipo === 'pot'));
  if (pc || pt) { r.precos.pot = arr6((pc?.preco || 0) + (soComercial ? 0 : (pt?.preco || 0))); r.precos.desc_pot = 0; r.potComercial = pc?.preco; r.tarPotencia = pt?.preco; }
  r.tarIncluida = !soComercial;
  const ks = Object.keys(r.periodos);
  const ciclo = /semanal/i.test(r.produto || '') ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';

  // Taxas: IEC, CAV e DGEG ("DGGE" na fatura) por mês
  const iec = txt.match(/Taxa IEC \| (-?[\d.,]+) ?kWh/);
  const cav = txt.match(/Contribuição Audiovisual \| ([\d.,]+) m[eê]s(?:es)? \* ([\d,]+) ?€\/m[eê]s/);
  const dgeg = txt.match(/(?:DGEG|DGGE) \| ([\d.,]+) m[eê]s(?:es)? \* ([\d,]+) ?€\/m[eê]s/);
  if (cav) { r.cav = num(cav[2]); r.cavMensal = cavInteira(num(cav[1])); }
  else r.cavMensal = true;   // a Plenitude cobra a CAV uma vez por mês (aviso abaixo)
  if (dgeg) r.dgeg = num(dgeg[2]);
  if (!cav && !dgeg) r.semComparar = 'esta fatura não tem a CAV nem a taxa DGEG, que o simulador inclui';
  if (!cav && !dgeg) avisos.push('Esta fatura não tem a Contribuição Audiovisual nem a taxa DGEG (a Plenitude cobra-as uma vez por mês); o simulador inclui-as');
  const tarDecl = txt.match(/inclui o valor de ([\d.,]+) € \(sem IVA\) correspondente às tarifas de acesso às redes/);
  const reg = txt.match(/tarifa regulada, pagaria pelo mesmo consumo de eletricidade desta fatura ([+-][\d,]+) €/); if (reg) r.vsRegulada = num(reg[1]);
  const ren = txt.match(/Data de renovação: (\d{2})-(\d{2})-(\d{4})/); if (ren) r.fimContrato = dmy(ren[1], ren[2], ren[3]);
  const el = txt.match(/ELETRICIDADE: \| ([\d.,]+) €/); if (el) r.valorEletricidade = num(el[1]);
  const tot = txt.match(/VALOR DA FATURA: \| ([\d.,]+) €/); if (tot) r.valorFatura = num(tot[1]);

  const somaKwh = arr2(somar(r.periodos));
  if (iec) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(num(iec[1])));
  if (tar.length) r.verificacoes['kWh da TAR = kWh do preço da energia'] = ok(arr2(somar(Object.fromEntries(tar.filter(s => s.tipo !== 'pot').map((s, i) => [i, s.qtd])))), somaKwh);
  const diasPot = tar.filter(s => s.tipo === 'pot').reduce((a, s) => a + s.qtd, 0);
  if (diasPot) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, diasPot);
  if (tarDecl) r.verificacoes['TAR das linhas = TAR declarada'] = ok(arr2(tar.reduce((a, s) => a + s.valor, 0)), num(tarDecl[1]));
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// Gás da Plenitude: blocos "Termo Fixo" (já com a TAR), "Termo de Energia ACESSO ÀS REDES" (TAR) e "Termo de
// Energia" (comercial), com linhas "(14/12/2024 - 24/12/2024): 73,0000 kWh * 0,05489100 €/kWh (23% IVA) | 4,01 €";
// TOS fixa e variável sem o nome do município; ISP em "IECGNC".
function gasPlenitude(linhas, txt, r, avisos) {
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const g = { inicio: r.inicio, fim: r.fim, dias: r.dias, verificacoes: {}, tarIncluida: true };
  const prod = txt.match(/PRODUTO: BP<?\s*Escalão (\d)\s*-\s*([^|\n]+)/);
  if (prod) { g.escalao = +prod[1]; g.tarifario = prod[2].trim(); }
  const sub = [];
  let bloco = null;
  const descontos = [];
  for (const t of linhas) {
    // o termo fixo pode vir já com a TAR ("Termo Fixo") ou partido ("Termo Fixo ACESSO ÀS REDES" + "Termo Fixo")
    if (/^Termo Fixo ACESSO ÀS REDES/.test(t)) bloco = 'fixoTar';
    else if (/^Termo Fixo\s*$/.test(t)) bloco = 'fixo';
    else if (/^Termo de Energia ACESSO ÀS REDES/.test(t)) bloco = 'enTar';
    else if (/^Termo de Energia\s*$/.test(t)) bloco = 'enCom';
    else if (/^Descontos:/.test(t)) bloco = 'desc';
    else if (/^Taxa de Ocupação do Subsolo \(Taxa Variável\)/.test(t)) bloco = 'tosVar';
    else if (/^Taxa de Ocupação do Subsolo/.test(t)) bloco = 'tosFixo';
    else if (/^(IECGNC|ISP)/.test(t)) bloco = 'isp';
    // descontos: "(03/01/2026 - 28/02/2026): 15,00 % s/ 26,5700 € (23% IVA) | 3,99 €"
    const d = bloco === 'desc' && t.match(/^\([^)]*\): ([\d,]+) % s\/ ([\d.,]+) € [^|]*\| (-?[\d.,]+) €/);
    if (d) { descontos.push({ pct: num(d[1]), base: num(d[2]), valor: num(d[3]) }); continue; }
    const m = t.match(/^\((\d{2})\/(\d{2})\/(\d{4}) - (\d{2})\/(\d{2})\/(\d{4})\): (-?[\d.,]+) (kWh|dias) \* ([\d,]+) €\/(?:kWh|dia)[^|]*\| (-?[\d.,]+) €/);
    if (m && bloco && bloco !== 'desc') sub.push({ tipo: bloco, qtd: num(m[7]), preco: num(m[9]), valor: num(m[10]), ate: dmy(m[4], m[5], m[6]) });
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  g.kwh = Math.round(de('enCom').reduce((a, s) => a + s.qtd, 0) * 100) / 100;
  const ec = recente(de('enCom')), et = recente(de('enTar')), fx = recente(de('fixo')), ft = recente(de('fixoTar'));
  // Descontos em % sobre a comercialização (a base é o valor da energia ou do termo fixo comercial): vão já no preço
  // dessa parte, porque o desconto do simulador aplica-se ao preço com a TAR
  const somaVal = tipo => Math.round(de(tipo).reduce((a, s) => a + s.valor, 0) * 100) / 100;
  const pctDe = tipo => descontos.find(x => Math.abs(x.base - somaVal(tipo)) <= 0.02)?.pct || 0;
  const dEn = pctDe('enCom'), dFx = pctDe('fixo');
  const conhecido = x => Math.abs(x.base - somaVal('enCom')) <= 0.02 || Math.abs(x.base - somaVal('fixo')) <= 0.02;
  descontos.filter(x => !conhecido(x)).forEach(x => avisos.push(`Gás: desconto de ${fmtNum(x.pct)}% sobre ${fmtEuro(x.base)} que o leitor não sabe a que parte se aplica: confirme os preços no simulador`));
  if (dEn) avisos.push(`Gás: a fatura tem ${fmtNum(dEn)}% de desconto na energia (comercialização): já vai no preço da energia passado ao simulador`);
  if (dFx) avisos.push(`Gás: a fatura tem ${fmtNum(dFx)}% de desconto no termo fixo (comercialização): já vai no preço do termo fixo passado ao simulador`);
  g.precos = { energia: arr6((ec?.preco || 0) * (1 - dEn / 100) + (et?.preco || 0)), fixo: (fx || ft) ? arr6((fx?.preco || 0) * (1 - dFx / 100) + (ft?.preco || 0)) : undefined, desc_energia: 0, desc_fixo: 0 };
  if (descontos.length) g.verificacoes['descontos = % × base'] = ok(Math.round(descontos.reduce((a, x) => a + x.pct / 100 * x.base, 0) * 100) / 100,
    Math.round(descontos.reduce((a, x) => a + Math.abs(x.valor), 0) * 100) / 100);
  if (/Consumo \([^)]*\)\s*\(Estimada\)/i.test(txt)) avisos.push('Gás: consumo ESTIMADO');
  if (de('tosFixo').length || de('tosVar').length) avisos.push('Gás: a fatura não indica o município da TOS — confirme-o no simulador');
  const val = txt.match(/^GÁS: \| ([\d.,]+) €/m); if (val) g.valorGas = num(val[1]);
  const tot = txt.match(/VALOR DA FATURA: \| ([\d.,]+) €/); if (tot) g.valorFatura = num(tot[1]);
  const isp = recente(de('isp'));
  if (isp) g.verificacoes['consumo = kWh do imposto (ISP)'] = ok(g.kwh, isp.qtd);
  if (et) g.verificacoes['kWh da TAR = kWh da energia'] = ok(Math.round(de('enTar').reduce((a, s) => a + s.qtd, 0) * 100) / 100, g.kwh);
  if (fx) g.verificacoes['dias do período = dias do termo fixo'] = ok(r.dias, de('fixo').reduce((a, s) => a + s.qtd, 0));
  return g;
}

// ---------------------------------------------------------------------------- CUR GÁS NATURAL (curgasnatural.pt)
// Tarifa regulada de gás, com o mesmo programa de faturação da Galp: "Período de Faturação: 18 AGO 2026 a 17 SET 2026",
// "Tarifa Base BP < Escalão 1" e blocos "Comercialização | 4,89€" / "Tarifas de Acesso | 6,04€" / "Taxas, Impostos e
// Serviços" com linhas "18/08/2026 - 17/09/2026 | Termo Fixo | 31 dias | 0,07410000 €/dia | 2,30€ | 2,30€ | 23%"; o
// preço do contrato é comercialização + TAR. A TOS traz o município ("Taxa Ocup. Subsolo Fixo Município LOURES") e o
// ISP vem em duas linhas (CIEC e CO2); m³ e fator de conversão na 3.ª página ("11m3 | x 11.432134 = | 126kWh").
function extrairCurGas(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t.replace(/\u2212/g, '-'));
  const txt = linhas.join('\n');
  const r = { comercializador: 'CUR Gás Natural', periodos: {}, precos: {}, verificacoes: {} };
  const g = r.gas = { verificacoes: {}, tarIncluida: true, tarifario: 'Tarifa regulada (CUR)' };
  const per = txt.match(/Período de Faturação: (\d{1,2}) (\p{L}{3}) (\d{4}) a (\d{1,2}) (\p{L}{3}) (\d{4})/u);
  if (per) { g.inicio = data(per[1], per[2], per[3]); g.fim = data(per[4], per[5], per[6]); g.dias = diasEntre(g.inicio, g.fim); }
  const esc = txt.match(/Tarifa[^\n]*Escal[ãa]o (\d)/) || txt.match(/Escal[ãa]o (\d)/); if (esc) g.escalao = +esc[1];
  const dmy = x => x.split('/').reverse().join('-');
  const sub = [];
  let bloco = null;
  for (const t of linhas) {
    const b = t.match(/^(Comercialização|Tarifas de Acesso|Taxas, Impostos e Serviços) \| [\d.,]+ ?€/); if (b) { bloco = b[1]; continue; }
    const m = t.match(/^(\d{2}\/\d{2}\/\d{4}) - (\d{2}\/\d{2}\/\d{4}) \| (.+?) \| (-?[\d.,]+) (dias|kWh) \| (-?[\d.,]+) €\/(?:dia|kWh) \| (-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€ \| (\d+)%/);
    if (m && bloco) sub.push({ bloco, de: dmy(m[1]), ate: dmy(m[2]), nome: m[3].trim(), qtd: num(m[4]), unid: m[5], preco: num(m[6]), valor: num(m[8]), iva: +m[9] });
  }
  const de = (b, re) => sub.filter(x => x.bloco === b && re.test(x.nome));
  const enCom = de('Comercialização', /^Energia/), fxCom = de('Comercialização', /^Termo Fixo/);
  const enTar = de('Tarifas de Acesso', /^Energia/), fxTar = de('Tarifas de Acesso', /^Termo Fixo/);
  g.kwh = enCom.reduce((a, x) => a + x.qtd, 0);
  g.precos = { energia: arr6((recente(enCom)?.preco || 0) + (recente(enTar)?.preco || 0)),
               fixo: arr6((recente(fxCom)?.preco || 0) + (recente(fxTar)?.preco || 0)), desc_energia: 0, desc_fixo: 0 };
  const ps = [...new Set(enCom.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(x => x.preco))];
  if (ps.length > 1) avisos.push(`Gás: preço mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  if (enCom.some(x => /estimad/i.test(x.nome))) avisos.push('Gás: consumo ESTIMADO');
  if (sub.some(x => /tarifa social/i.test(x.nome))) { g.tarifaSocial = true; avisos.push('Gás: a fatura tem a Tarifa Social: fica ligada no simulador'); }
  const tos = sub.find(x => /Subsolo/i.test(x.nome) && /Município /i.test(x.nome));
  if (tos) g.municipio = tos.nome.match(/Município (.+)$/)[1].trim();   // em maiúsculas: o municipioTOS escreve-o como na lista
  avisos.push('Gás: está na tarifa regulada — na lista do simulador, a linha "Tarifa Regulada" já tem os preços em vigor (mudam a 1 de outubro)');
  const conv = txt.match(/(\d+(?:,\d+)?) ?m3 \| x ([\d.]+) = \| (\d+) ?kWh/);
  if (conv) { g.m3 = num(conv[1]); g.verificacoes['m³ × fator = kWh'] = `${fmtNum(g.m3 * parseFloat(conv[2]), 1)} vs ${conv[3]}`; }
  const isp = de('Taxas, Impostos e Serviços', /CIEC/);
  if (isp.length) g.verificacoes['consumo = kWh do imposto (ISP)'] = ok(g.kwh, isp.reduce((a, x) => a + x.qtd, 0));
  if (enTar.length) g.verificacoes['kWh da TAR = kWh da energia'] = ok(enTar.reduce((a, x) => a + x.qtd, 0), g.kwh);
  if (fxCom.length) g.verificacoes['dias do período = dias do termo fixo'] = ok(g.dias, fxCom.reduce((a, x) => a + x.qtd, 0));
  const tot = txt.match(/^Total \| ([\d.,]+) ?€/m); if (tot) g.valorFatura = num(tot[1]);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- GÁS SU (gassu.pt)
// Só gás, com o mesmo programa de faturação da Repsol: "FAC … | ESCALÃO 3 DE BP< | Domésticos GN BP Normal |
// 2026-08-30 a 2026-09-29" e linhas por células "Consumo | Estimado | 30/08 a 29/09 | ESCALÃO 3 DE BP< | 102 | 0,057100 |
// 5,82 | (c)" com o código do IVA ((b) 6%, (c) 23%). A energia já traz a TAR; o termo fixo vem em duas linhas, a
// comercial ("Termo Tarifário Fixo") e a TAR ("Termo Tarif. Fixo-Outros", a 6%). ISP em "IEC GN", TOS com o município
// ("<Município> - 2025"), m³ e fator de conversão ("Estimado | 9 | 0.967591 | 11.720541 | 102").
function extrairGasSU(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Gás SU', periodos: {}, precos: {}, verificacoes: {} };
  const g = r.gas = { verificacoes: {}, tarIncluida: true };
  const arr2 = v => Math.round(v * 100) / 100;
  const per = txt.match(/\| (\d{4})-(\d{2})-(\d{2}) a (\d{4})-(\d{2})-(\d{2})\s*$/m);
  if (per) { g.inicio = `${per[1]}-${per[2]}-${per[3]}`; g.fim = `${per[4]}-${per[5]}-${per[6]}`; g.dias = diasEntre(g.inicio, g.fim); }
  const comAno = (d, m) => `${per && +m > +per[5] ? per[1] : per?.[4]}-${m}-${d}`;
  const esc = txt.match(/ESCAL[ÃA]O (\d) DE BP/i); if (esc) g.escalao = +esc[1];
  const tar = txt.match(/\| (Domésticos [^|\n]+?)\s*\|/); if (tar) g.tarifario = tar[1].trim();
  const IVA = {};
  for (const m of txt.matchAll(/^\((\w)\) IVA (\d+)%/gm)) IVA[m[1]] = +m[2];
  const sub = [];
  for (const t of linhas) {
    const cels = t.split(' | ').map(c => c.trim());
    const cod = cels.at(-1)?.match(/^\((\w)\)$/)?.[1];
    if (!cod || cels.length < 5 || /^\(\w\) IVA/.test(cels[0])) continue;
    const [qtd, preco, valor] = cels.slice(-4, -1).map(num);
    const dt = cels.slice(1, -4).map(c => c.match(/^(\d{2})\/(\d{2}) a (\d{2})\/(\d{2})$/)).find(Boolean);
    const x = { nome: cels[0], qtd, preco, valor, cod, iva: IVA[cod], ate: dt ? comAno(dt[3], dt[4]) : g.fim,
      estimado: cels.slice(0, -4).some(c => /Estimad/i.test(c)), expl: cels.at(-5) };
    const d = x.nome;
    if (/^Consumo$/i.test(d)) x.tipo = 'en';
    else if (/^Termo Tarif\.? Fixo-Outros/i.test(d)) x.tipo = 'fxTar';
    else if (/^Termo Tarif[áa]rio Fixo/i.test(d)) x.tipo = 'fx';
    else if (/^IEC GN|ISP/i.test(d)) x.tipo = 'isp';
    else if (/Subsolo Vari[áa]vel/i.test(d)) x.tipo = 'tosVar';
    else if (/Subsolo Fix/i.test(d)) x.tipo = 'tosFixo';
    else if (/tarifa social/i.test(d) && x.valor < 0) { x.tipo = 'outro'; g.tarifaSocial = true; }
    else { x.tipo = 'outro'; avisos.push(`Gás: linha da fatura que o leitor não interpreta: "${d}" (${String(x.valor).replace('.', ',')} €)`); }
    sub.push(x);
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  g.kwh = Math.round(de('en').reduce((a, s) => a + s.qtd, 0));
  const ps = [...new Set(de('en').slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
  if (ps.length > 1) avisos.push(`Gás: preço da energia mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  const fx = recente(de('fx')), ft = recente(de('fxTar'));
  g.precos = { energia: recente(de('en'))?.preco, fixo: (fx || ft) ? arr6((fx?.preco || 0) + (ft?.preco || 0)) : undefined, desc_energia: 0, desc_fixo: 0 };
  if (de('en').some(s => s.estimado)) avisos.push('Gás: consumo ESTIMADO');
  if (g.tarifaSocial) avisos.push('Gás: a fatura tem a Tarifa Social: fica ligada no simulador');
  // município da TOS na explicação ("Guimarães - 2025")
  const tos = [...de('tosFixo'), ...de('tosVar')].map(s => s.expl?.match(/^(.+?)\s*-\s*\d{4}$/)?.[1]).find(Boolean);
  if (tos) g.municipio = tos;
  if (/Tarifas Transitórias de Venda a Clientes Finais/i.test(txt))
    avisos.push('Gás: está numa tarifa transitória (regulada) — na lista do simulador, a linha "Tarifa Regulada" já tem os preços em vigor (mudam a 1 de outubro)');
  const conv = txt.match(/^(?:Real|Estimado) \| (\d+(?:,\d+)?) \| ([\d.]+) \| ([\d.]+) \| (\d+)$/m);
  if (conv) { g.m3 = num(conv[1]); g.verificacoes['m³ × fator × PCS = kWh'] = ok(Math.round(g.m3 * parseFloat(conv[2]) * parseFloat(conv[3])), +conv[4]); }
  const tot = txt.match(/^VALOR TOTAL \| ([\d.,]+) ?€/m); if (tot) g.valorFatura = num(tot[1]);
  const semIva = txt.match(/^GÁS \(sem IVA\) \| ([\d.,]+) ?€/m);
  const isp = de('isp');
  if (isp.length) g.verificacoes['consumo = kWh do imposto (ISP)'] = ok(g.kwh, Math.round(isp.reduce((a, s) => a + s.qtd, 0)));
  if (fx) g.verificacoes['dias do período = dias do termo fixo'] = ok(g.dias, de('fx').reduce((a, s) => a + s.qtd, 0));
  const fxDecl = txt.match(/Acesso às redes - Fixo: \d+ dias x ([\d.]+)€/);
  if (fxDecl && ft) g.verificacoes['TAR do termo fixo = declarada'] = ok(ft.preco, +fxDecl[1]);
  if (semIva) g.verificacoes['soma das linhas = total sem IVA'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0)), num(semIva[1]));
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- GALP
// Dois formatos. O novo (desde dez/2025): "Período de Faturação: 17 DEZ 2025 a 14 JAN 2026", "Tarifa 6.9 kVA Social
// Bi-horário Ciclo Diário" e blocos "Comercialização | 85,26€" / "Tarifas de Acesso | 15,53€" / "Taxas e Impostos" com
// linhas "17/12/2025 - 31/12/2025 | Energia Vazio (medida) | 28 kWh | 0,09720000 €/kWh | 1 | 2,72€ | 0,00€ | 2,72€ | 6%"
// (na potência, "| Potência Contratada 6,9kVA | 1 | 0,26110000 € | 15 |", com os dias no fator). O antigo (até
// set/2025): "· ELETRICIDADE" com o preço total (com TAR) em "Energia Vazio | 112,90 kWh | 0,1221 €/kWh | …" e as datas
// ("22 AGO a 31 AGO") numa linha antes de cada grupo. CAV e DGEG por mês. Com a tarifa social a TAR da fatura já vem
// descontada (às vezes negativa, com "−"): no formato novo passa-se só a comercialização (TAR não incluída) e o
// simulador junta a sua TAR, com a tarifa social ligada.
// No formato novo, os descontos do tarifário vêm em linhas à parte só com o valor ("Desconto Energia | −2,64€"), uma
// percentagem da comercialização + TAR; quando chega a leitura real, a fatura devolve o que tinha estimado antes
// ("Devolução Energia Simples (estimada) | −16 kWh"). Uma fatura dual ("Casa & Estrada … & Gás Natural") traz o gás a
// seguir a "Gás Natural | CUI …", na mesma tabela do CUR Gás Natural (gasGalp); "Outros Serviços" (compensações) não entram.
function extrairGalp(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t.replace(/\u2212/g, '-'));
  const txt = linhas.join('\n');
  const r = { comercializador: 'Galp', periodos: {}, precos: {}, verificacoes: {} };
  const PER = { simples: 'S', vazio: 'V', 'fora vazio': 'F', 'fora do vazio': 'F', ponta: 'P', cheias: 'C', cheia: 'C' };
  const periodo = d => PER[d.replace(/^Energia\s+/i, '').replace(/\s*\(.*\)\s*$/, '').trim().toLowerCase()];
  const arr2 = v => Math.round(v * 100) / 100;
  const per = txt.match(/Período de Faturação: (\d{1,2}) (\p{L}{3}) (\d{4}) a (\d{1,2}) (\p{L}{3}) (\d{4})/u);
  if (per) { r.inicio = data(per[1], per[2], per[3]); r.fim = data(per[4], per[5], per[6]); }
  // nome da oferta: as células a seguir a "Designação da oferta" que são mesmo o nome (maiúscula e palavras da Galp)
  const iOf = linhas.findIndex(t => /Designação da oferta/i.test(t));
  if (iOf >= 0) {
    const of = linhas.slice(iOf + 1, iOf + 4).map(t => t.split(' | ')[0].trim())
      .filter(c => /^[A-ZÀ-Ý]/.test(c) && /eletricidade|gás|galp|continente|verde|evo|casa|plano|tarifa/i.test(c) && !/^Local de|^N\.?º/.test(c));
    if (of.length) r.tarifario = of.join(' ');
  }

  const novo = /^Comercialização \| [\d.,]+ ?€/m.test(txt);
  const sub = [];
  if (novo) {
    const dmy = x => x.split('/').reverse().join('-');
    // energia: 'el' nas linhas a seguir a "Eletricidade | CPE …", 'gas' a seguir a "Gás Natural | CUI …" (fatura dual)
    let bloco = null, energia = 'el';
    for (const t of linhas) {
      if (/^Eletricidade \| CPE /.test(t)) { energia = 'el'; bloco = null; continue; }
      if (/^Gás Natural \| CUI /.test(t)) { energia = 'gas'; bloco = null; continue; }
      const b = t.match(/^(Comercialização|Tarifas de Acesso|Taxas e Impostos|Taxas, Impostos e Serviços|Outros Serviços) \| -?[\d.,]+ ?€/);
      if (b) { bloco = b[1] === 'Taxas, Impostos e Serviços' ? 'Taxas e Impostos' : b[1]; continue; }
      if (!bloco) continue;
      const d0 = t.match(/^(\d{2}\/\d{2}\/\d{4}) - (\d{2}\/\d{2}\/\d{4}) \| /);
      if (!d0) continue;
      const base = { energia, bloco, de: dmy(d0[1]), ate: dmy(d0[2]) };
      // eletricidade: "… | 335 kWh | 0,12790000 €/kWh | 1 | 42,85€ | 0,00€ | 42,85€ | 23%(1)" (os dias da potência no fator)
      let m = t.match(/^[^|]+\| (.+?) \| (-?[\d.,]+)(?: ?(kWh|mês|meses|dias?))? \| (-?[\d.,]+) €(?:\/\S+)? \| ([\d.,]+) \| (-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€ \| (\d+)%/);
      if (m) { sub.push({ ...base, nome: m[1].trim(), qtd: num(m[2]), unid: m[3] || '', preco: num(m[4]), fator: num(m[5]), valor: num(m[8]), iva: +m[9] }); continue; }
      // gás: sem a coluna do fator ("… | 32 dias | 0,07240000 €/dia | 2,32€ | 0,00€ | 2,32€ | 23%(4)")
      m = t.match(/^[^|]+\| (.+?) \| (-?[\d.,]+) ?(kWh|dias?|mês|meses) \| (-?[\d.,]+) €\/\S+ \| (-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€ \| (\d+)%/);
      if (m) { sub.push({ ...base, nome: m[1].trim(), qtd: num(m[2]), unid: m[3], preco: num(m[4]), fator: 1, valor: num(m[7]), iva: +m[8] }); continue; }
      // descontos do tarifário em linhas à parte, só com o valor: "… | Desconto Energia | −2,64€ | 23%(1)"
      m = t.match(/^[^|]+\| ((?:Devolução )?Desconto [^|]+?) \| (-?[\d.,]+) ?€ \| (\d+)%/);
      if (m) sub.push({ ...base, nome: m[1].trim(), desconto: true, qtd: 0, unid: '', preco: 0, fator: 1, valor: num(m[2]), iva: +m[3] });
    }
  } else {
    // as datas dos grupos não têm ano: o do início do período, ou o do fim para os meses antes do mês de início
    const ano = mes => per && MESES[mes.toLowerCase()] < MESES[per[2].toLowerCase()] ? per[6] : (per?.[3] || '');
    let de = '', ate = '';
    // secções "· ELETRICIDADE" e "· GÁS NATURAL" (fatura dual): as linhas do gás ("Energia Escalão 2 | …") têm a mesma forma
    let energiaAntiga = 'el';
    for (const t of linhas) {
      if (/^· ELE[CT]{1,2}RICIDADE\b/.test(t)) energiaAntiga = 'el';
      else if (/^· GÁS\b/.test(t)) energiaAntiga = 'gas';
      const d = t.match(/^(\d{1,2}) (\p{L}{3}) a (\d{1,2}) (\p{L}{3})(?: \||$)/u);
      if (d && MESES[d[2].toLowerCase()] && MESES[d[4].toLowerCase()]) { de = data(d[1], d[2], ano(d[2])); ate = data(d[3], d[4], ano(d[4])); continue; }
      // "Potência Contratada | 28 dias | 0,5686 €/dia | 15,92 € | 1,27 € | 14,65 € | 23 %": valor, desconto e total
      const m = t.match(/^(Potência Contratada|Energia [^|]+?) \| ([\d.,]+) (dias|kWh) \| ([\d,]+) €\/(?:dia|kWh) \| ([\d.,]+) € \| (-?[\d.,]+) € \| ([\d.,]+) € \| (\d+) %/);
      if (m) sub.push({ energia: energiaAntiga, bloco: 'Total', de, ate, nome: m[1].trim(), qtd: num(m[2]), unid: m[3], preco: num(m[4]), fator: 1,
                        bruto: num(m[5]), descLinha: num(m[6]), valor: num(m[7]), iva: +m[8] });
      const tx = t.match(/^(CAV|ISPE|Taxa DGEG) \| ([\d.,]+)(?: (kWh))? \| ([\d,]+) €(?:\/kWh)? \| ([\d.,]+) € \| ([\d.,]+) € \| (\d+) %/);
      if (tx && energiaAntiga === 'el') sub.push({ energia: 'el', bloco: 'Taxas e Impostos', de, ate, nome: tx[1] === 'CAV' ? 'Contribuição Audiovisual' : tx[1], qtd: num(tx[2]),
                         unid: tx[3] || '', preco: num(tx[4]), fator: 1, valor: num(tx[6]), iva: +tx[7] });
    }
    if (sub.some(x => x.energia === 'gas'))
      avisos.push('A fatura também tem gás natural, que o leitor só lê nas faturas da Galp do formato novo (desde dezembro de 2025): no simulador de gás, introduza esses valores à mão');
  }
  const doBloco = b => sub.filter(x => x.energia === 'el' && x.bloco === b);
  const precos = novo ? doBloco('Comercialização') : doBloco('Total');
  // "Devolução Energia Simples (estimada) | −16 kWh": o estimado de uma fatura anterior, devolvido quando chega a leitura
  // real (que volta a cobrir esses dias). Conta com sinal: o consumo do período é o líquido
  const ehDev = x => /^Devolução /.test(x.nome);
  const semDev = s => s.replace(/^Devolução /, '');
  const energia = precos.filter(x => /^Energia/.test(semDev(x.nome)) && x.unid === 'kWh');
  const potencia = precos.filter(x => /^Potência Contratada/.test(x.nome));
  for (const x of energia) {
    x.per = periodo(semDev(x.nome));
    if (!x.per) { avisos.push(`Período de energia não reconhecido: "${x.nome}"`); continue; }
    r.periodos[x.per] = (r.periodos[x.per] || 0) + x.qtd;
  }
  if (energia.some(x => !ehDev(x) && /estimad/i.test(x.nome))) avisos.push('Fatura com consumo ESTIMADO');
  const devEl = energia.filter(ehDev);
  if (devEl.length) avisos.push(`A fatura devolve ${fmtNum(-arr2(devEl.reduce((a, x) => a + x.qtd, 0)))} kWh estimados numa fatura anterior ` +
    '(a leitura real volta a cobrir esses dias): o consumo deste período é o líquido');
  for (const k of Object.keys(r.periodos)) {
    r.periodos[k] = arr2(r.periodos[k]);
    const sk = energia.filter(x => x.per === k && !ehDev(x));
    r.precos[k] = recente(sk).preco; r.precos['desc_' + k] = 0;
    const ps = [...new Set(sk.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(x => x.preco))];
    if (ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const p = recente(potencia);
  if (p) { r.precos.pot = p.preco; r.precos.desc_pot = 0; }
  // Formato antigo: o desconto do tarifário (FE+DD…) vem numa coluna da própria linha, sobre o preço com a TAR — que é
  // como o Meu Tarifário o aplica com a TAR incluída
  if (!novo) {
    const pct = l => pctDesconto([{ valor: -l.reduce((a, x) => a + (x.descLinha || 0), 0) }], [{ valor: l.reduce((a, x) => a + (x.bruto || 0), 0) }]);
    const pe = pct(energia.filter(x => x.per && !ehDev(x))), pp = pct(potencia);
    if (pe) { for (const k of Object.keys(r.periodos)) r.precos['desc_' + k] = pe.pct; r.verificacoes['desconto da energia'] = pe.texto; }
    if (pp) { r.precos.desc_pot = pp.pct; r.verificacoes['desconto da potência'] = pp.texto; }
  }
  // datas do fornecimento (no formato antigo diferem das da faturação): as das linhas da potência
  if (potencia.length) { r.inicio = potencia.map(x => x.de).filter(Boolean).sort()[0] || r.inicio; r.fim = potencia.map(x => x.ate).filter(Boolean).sort().at(-1) || r.fim; }
  if (r.inicio && r.fim) r.dias = diasEntre(r.inicio, r.fim);
  const kva = txt.match(/Potência Contratada ([\d,]+) ?kVA/) || txt.match(/Tarifa (?:Contratada Eletricidade: )?([\d.,]+) ?kVA/);
  if (kva) r.potencia = parseFloat(kva[1].replace(',', '.'));
  r.tarIncluida = !novo;
  const ks = Object.keys(r.periodos);
  const ciclo = /Ciclo Semanal|-horário Semanal/i.test(txt) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
  if (/Tarifa [\d.,]+ ?kVA Social|desconto da tarifa social/i.test(txt)) {
    r.tarifaSocial = true;
    avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
    if (!novo) { r.semComparar = 'neste formato antigo da fatura os preços já vêm com a tarifa social'; avisos.push('Formato antigo com tarifa social: os preços da fatura já têm o desconto na TAR — confirme-os no simulador'); }
  }
  const taxas = re => doBloco('Taxas e Impostos').filter(x => re.test(x.nome));
  const taxa = re => recente(taxas(re).filter(x => !ehDev(x)));
  const cav = taxa(/Contribuição Audiovisual/), dgeg = taxa(/DGEG/);
  // A CAV pode vir por mês ("1 | 2,85 € | 1") ou pelo valor ANUAL vezes os dias ("1 | 34,20 € | 34 | 3,19€"): um
  // preço acima de 12 € é o anual (2,85 € × 12), contado pelos dias
  if (cav && cav.preco > 12) { r.cav = arr2(cav.preco / 12); r.cavMensal = false; }
  else if (cav) { r.cav = cav.preco; r.cavMensal = cavInteira(cav.qtd * cav.fator); }
  if (dgeg) r.dgeg = dgeg.preco;
  // ISPE: todas as linhas (partem-se nas mudanças de leitura) e as devoluções
  const iec = taxas(/^(?:Devolução )?ISPE$/);
  if (iec.length) r.verificacoes['consumo = kWh do imposto (ISPE)'] = ok(arr2(somar(r.periodos)), arr2(iec.reduce((a, x) => a + x.qtd, 0)));
  if (novo) {
    const tarEn = doBloco('Tarifas de Acesso').filter(x => /^Energia/.test(semDev(x.nome)));
    const tarPot = doBloco('Tarifas de Acesso').filter(x => /^Potência Contratada/.test(x.nome));
    if (tarEn.length) r.verificacoes['kWh da TAR = consumo'] = ok(arr2(tarEn.reduce((a, x) => a + x.qtd, 0)), arr2(somar(r.periodos)));
    if (potencia.length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, potencia.reduce((a, x) => a + x.fator, 0));
    // Descontos do tarifário ("Desconto Energia | −2,64€", "Desconto Potencia | −1,16€"): uma percentagem da
    // comercialização + TAR, que é como o simulador aplica o desconto quando a TAR não está incluída
    const pctEn = pctDesconto(precos.filter(x => /^(?:Devolução )?Desconto Energia/.test(x.nome)), [...energia, ...tarEn]);
    const pctPot = pctDesconto(precos.filter(x => /^(?:Devolução )?Desconto Pot[eê]ncia/i.test(x.nome)), [...potencia, ...tarPot]);
    if (pctEn) { for (const k of Object.keys(r.periodos)) r.precos['desc_' + k] = pctEn.pct; r.verificacoes['desconto da energia'] = pctEn.texto; }
    if (pctPot) { r.precos.desc_pot = pctPot.pct; r.verificacoes['desconto da potência'] = pctPot.texto; }
    // "Informações de preço": comercialização + TAR no último dia faturado
    const info = txt.slice(txt.indexOf('Informações de preço'));
    const potInfo = info.match(/Potência Contratada: ([\d,]+) €\/dia/);
    const tp = recente(tarPot);
    if (potInfo && tp && p) r.verificacoes['preço da potência + TAR = o da fatura'] = ok(arr6(p.preco + tp.preco), num(potInfo[1]));
    // Total: a fatura pode trazer gás e outros valores (compensações…); o da eletricidade soma-se pelas linhas, com o IVA
    const outros = sub.filter(x => x.bloco === 'Outros Serviços');
    if (outros.length) avisos.push(`A fatura tem outros valores (${outros.map(x => `${x.nome}: ${fmtEuro(x.valor)}`).join('; ')}) que não entram no simulador`);
    const totalEl = arr2(sub.filter(x => x.energia === 'el' && x.bloco !== 'Outros Serviços').reduce((a, x) => a + x.valor * (1 + x.iva / 100), 0));
    const iDoc = linhas.findIndex(t => /deste documento é$/.test(t));
    const tot = txt.match(/^TOTAL \| ([\d.,]+) ?€/m) || (iDoc >= 0 && linhas[iDoc + 1]?.match(/^([\d.,]+) ?€$/));
    if (tot) r.valorFatura = num(tot[1]);
    const temGas = sub.some(x => x.energia === 'gas');
    if (temGas || outros.length) r.totalComparar = totalEl;
    // (o IVA arredonda-se por taxa: 1 ou 2 cêntimos de diferença são normais)
    else if (r.valorFatura) r.verificacoes['soma das linhas = total da fatura'] = `${fmtNum(totalEl, 2)} vs ${fmtNum(r.valorFatura, 2)} → ${Math.abs(totalEl - r.valorFatura) <= 0.05 ? 'OK' : 'FALHA'}`;
    if (temGas) r.gas = gasGalp(sub, txt, r, avisos);
    contadorGalp(linhas, r, avisos);
  } else {
    if (potencia.length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, potencia.reduce((a, x) => a + x.qtd, 0));
    const tot = txt.match(/VALOR A DEBITAR: \| ([\d.,]+) €/); if (tot) r.valorFatura = num(tot[1]);
    // "111,61 € | + | 0,00 € | + | 0,00 € | + | 3,39 € | + | 25,96 € | =": eletricidade, gás, serviços, taxas, IVA
    const partes = txt.match(/^([\d.,]+) € \| \+ \| ([\d.,]+) € \| \+ \| ([\d.,]+) € \| \+ \| ([\d.,]+) € \| \+ \| ([\d.,]+) € \| =/m);
    if (partes && (num(partes[2]) || num(partes[3]))) r.semComparar = 'a fatura inclui gás ou serviços, que o simulador de eletricidade não tem';
  }
  // Desconto acumulado no cartão Continente: não abate na fatura
  const cartao = txt.match(/DESCONTO EM COMPRA A ACUMULAR NO SEU CARTÃO[\s\S]{0,300}?\| ([\d,]+) ?€/);
  if (cartao) avisos.push(`Esta fatura acumula ${cartao[1]} € no cartão Continente: não abate na fatura nem entra no simulador`);
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// Desconto em percentagem: −(soma das linhas de desconto) ÷ (soma das linhas a que se aplica). Os valores vêm
// arredondados ao cêntimo, por isso uma percentagem a menos de 0,15 de um múltiplo de 0,5 é esse múltiplo (4,03% → 4%)
function pctDesconto(descontos, bases) {
  const d = -descontos.reduce((a, x) => a + x.valor, 0), b = bases.reduce((a, x) => a + x.valor, 0);
  if (!(d > 0) || !(b > 0)) return null;
  const bruto = d / b * 100, meio = Math.round(bruto * 2) / 2;
  const pct = Math.abs(bruto - meio) < 0.15 ? meio : Math.round(bruto * 10) / 10;
  return { pct, texto: `${fmtNum(pct)}% (${fmtEuro(Math.round(d * 100) / 100)} em ${fmtEuro(Math.round(b * 100) / 100)})` };
}

// Gás de uma fatura dual da Galp (a mesma tabela do CUR Gás Natural, com o tarifário da eletricidade): "Gás Natural |
// CUI … | Tarifa Escalão 1 (…)", termo fixo e energia na comercialização e nas tarifas de acesso, descontos em linhas à
// parte e devoluções de consumos estimados quando chega a leitura real (a leitura cobre então dias de faturas anteriores)
function gasGalp(sub, txt, r, avisos) {
  const arr2 = v => Math.round(v * 100) / 100;
  const g = { verificacoes: {}, tarIncluida: true, tarifario: r.tarifario };
  const esc = txt.match(/Gás Natural \| CUI [^\n]*?Escal[ãa]o (\d)/); if (esc) g.escalao = +esc[1];
  const de = (b, re) => sub.filter(x => x.energia === 'gas' && x.bloco === b && re.test(x.nome));
  const ehDev = x => /^Devolução /.test(x.nome);
  const enCom = de('Comercialização', /^(?:Devolução )?Energia/), fxCom = de('Comercialização', /^Termo Fixo/);
  const enTar = de('Tarifas de Acesso', /^(?:Devolução )?Energia/), fxTar = de('Tarifas de Acesso', /^Termo Fixo/);
  g.kwh = Math.round(enCom.reduce((a, x) => a + x.qtd, 0));
  if (fxCom.length) { g.inicio = fxCom.map(x => x.de).sort()[0]; g.fim = fxCom.map(x => x.ate).sort().at(-1); g.dias = diasEntre(g.inicio, g.fim); }
  const ult = l => recente(l.filter(x => !ehDev(x)));
  g.precos = { energia: arr6((ult(enCom)?.preco || 0) + (ult(enTar)?.preco || 0)), fixo: arr6((ult(fxCom)?.preco || 0) + (ult(fxTar)?.preco || 0)), desc_energia: 0, desc_fixo: 0 };
  // Preços que mudam a meio do período (ex.: a 1 de janeiro): usa-se o mais recente, como na eletricidade
  // (só a comercialização: a TAR tem outros cortes de datas, e a mudança dela é a do ano gás, com aviso próprio)
  for (const [nome, l] of [['da energia', enCom], ['do termo fixo', fxCom]]) {
    const ps = [...new Set([...l].filter(x => !ehDev(x)).sort((a, b) => a.de.localeCompare(b.de)).map(x => x.preco))];
    if (ps.length > 1) avisos.push(`Gás: preço ${nome} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const pctEn = pctDesconto(de('Comercialização', /^(?:Devolução )?Desconto Energia/), [...enCom, ...enTar]);
  const pctFx = pctDesconto(de('Comercialização', /^(?:Devolução )?Desconto Termo Fixo/), [...fxCom, ...fxTar]);
  if (pctEn) { g.precos.desc_energia = pctEn.pct; g.verificacoes['desconto da energia'] = pctEn.texto; }
  if (pctFx) { g.precos.desc_fixo = pctFx.pct; g.verificacoes['desconto do termo fixo'] = pctFx.texto; }
  if (pctEn && pctFx && pctEn.pct !== pctFx.pct) avisos.push(`Gás: o desconto da energia (${fmtNum(pctEn.pct)}%) e o do termo fixo (${fmtNum(pctFx.pct)}%) são diferentes`);
  if (enCom.some(x => !ehDev(x) && /estimad/i.test(x.nome))) avisos.push('Gás: consumo ESTIMADO');
  const dev = enCom.filter(ehDev);
  if (dev.length) avisos.push(`Gás: a fatura devolve ${-dev.reduce((a, x) => a + x.qtd, 0)} kWh estimados em faturas anteriores (acerto pela leitura real): ` +
    `o consumo deste período é o líquido, ${g.kwh} kWh`);
  const tos = sub.find(x => x.energia === 'gas' && /Subsolo/i.test(x.nome) && /Município /i.test(x.nome));
  if (tos) g.municipio = tos.nome.match(/Município (.+)$/)[1].trim();
  // "305kWh | / 11.296296 = | 27m3": a leitura real (sem as devoluções)
  const conv = txt.match(/(\d+) ?kWh \| \/ ([\d.]+) = \| (\d+(?:,\d+)?) ?m3/);
  if (conv && +conv[1] === g.kwh) g.m3 = num(conv[3]);
  const isp = de('Taxas e Impostos', /CIEC/);
  if (isp.length) g.verificacoes['consumo = kWh do imposto (ISP)'] = ok(g.kwh, Math.round(isp.reduce((a, x) => a + x.qtd, 0)));
  if (enTar.length) g.verificacoes['kWh da TAR = kWh da energia'] = ok(Math.round(enTar.reduce((a, x) => a + x.qtd, 0)), g.kwh);
  if (fxCom.length) g.verificacoes['dias do período = dias do termo fixo'] = ok(g.dias, fxCom.reduce((a, x) => a + x.qtd, 0));
  g.totalComparar = arr2(sub.filter(x => x.energia === 'gas').reduce((a, x) => a + x.valor * (1 + x.iva / 100), 0));
  return g;
}

// Registos do contador de uma fatura Galp (formato novo), por baixo de "Nº de Contador": por cada registo (Cheias, Ponta,
// Vazio) os consumos entre leituras na linha de cima ("229 kWh | 9 kWh") e as leituras na de baixo ("17388 kWh | 17617 kWh |
// 17626 kWh", uma a mais). Só servem se somarem o consumo faturado: depois de uma estimativa, as leituras podem cobrir
// também a fatura anterior
function contadorGalp(linhas, r, avisos) {
  const i0 = linhas.findIndex(t => /Nº de Contador:/.test(t));
  const i1 = linhas.findIndex((t, i) => i > i0 && /Informações de preço/.test(t));
  if (i0 < 0 || i1 < 0) return;
  const zona = linhas.slice(i0, i1);
  const kwhNoFim = t => { const v = []; for (const c of (t || '').split(' | ').reverse()) { const m = c.match(/^(\d+) kWh$/); if (!m) break; v.unshift(+m[1]); } return v; };
  const REG = { Cheias: 'C', Ponta: 'P', Vazio: 'V' };
  const c = {};
  zona.forEach((t, j) => {
    const lab = t.match(/(?:^|\| )(Cheias|Ponta|Vazio)$/); if (!lab) return;
    const cons = [1, 2, 3].map(d => kwhNoFim(zona[j - d])).find(v => v.length);
    const leit = [1, 2, 3, 4].map(d => kwhNoFim(zona[j + d])).find(v => v.length);
    if (cons && leit && leit.length === cons.length + 1) c[REG[lab[1]]] = cons.reduce((a, b) => a + b, 0);
  });
  if (c.V === undefined || c.P === undefined || c.C === undefined) return;
  const soma = c.V + c.P + c.C, kwh = Math.round(somar(r.periodos));
  if (soma !== kwh) return;
  r.contador = c; r.contadorMetodo = 'exato';
  r.verificacoes['registos do contador = kWh faturados'] = ok(soma, kwh);
}

// ---------------------------------------------------------------------------- G9
// "Serviço: 6,90 kVA (Simples)"; detalhe "Designação | Período | Quantidade | IVA | P. Unit s/IVA | Desct. | Total s/IVA"
// com "Eletricidade - energia (real) | 2026-06-21 2026-07-13 | 153 kWh | 6% | 0,0949 | 14,52" (comercialização) e
// "Redes SEN - energia (real) | … | 0,0139 | …" (TAR, já com a tarifa social se for o caso), e o mesmo na potência. A
// "Repartição dos custos da tarifa social" vem descontada a 100% (a G9 não a cobra); os "Encargos de regulação de sistema
// (ERS)" têm IVA a 23% em todo o consumo; a CAV é repartida pelos dias "(2,85€ x 12 meses / 365,25 dias)". Os registos do
// contador vêm por extenso ("recebemos uma leitura de 11110 em vazio, 9363 em cheias e 4830 em ponta. A leitura anterior
// tinha sido recebida em … (10991 em vazio, …)"). Como na Galp, passa-se só a comercialização (TAR não incluída).
function extrairG9(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n'), corrido = linhas.join(' ');
  const r = { comercializador: 'G9', periodos: {}, precos: {}, verificacoes: {} };
  const arr2 = v => Math.round(v * 100) / 100;
  const sub = [];
  for (const t of linhas) {
    const m = t.match(/^(.+?) \| (\d{4}-\d{2}-\d{2}) (\d{4}-\d{2}-\d{2}) \| ([\d.,]+) (kWh|dias|mês|meses) \| (\d+)% \| (-?[\d,]+) \| (-?[\d.,]+)(?: \| (-?[\d.,]+))?$/);
    if (!m) continue;
    const x = { nome: m[1].trim(), de: m[2], ate: m[3], qtd: num(m[4]), unid: m[5], iva: +m[6], preco: num(m[7]),
                valor: num(m[9] ?? m[8]), desconto: m[9] !== undefined ? num(m[8]) : 0 };
    let c;
    if ((c = x.nome.match(/^Eletricidade - energia\s*(.*?)\s*\((real|estimad\w*)\)/i))) { x.tipo = 'enCom'; x.per = c[1]; x.estimado = /estimad/i.test(c[2]); }
    else if (/^Redes SEN - energia/i.test(x.nome)) x.tipo = 'enTar';
    else if (/^Eletricidade - potência/i.test(x.nome)) x.tipo = 'potCom';
    else if (/^Redes SEN - potência/i.test(x.nome)) x.tipo = 'potTar';
    else if (/^Repartição dos custos da tarifa social/i.test(x.nome)) x.tipo = 'tse';
    else if (/^Imposto especial consumo/i.test(x.nome)) x.tipo = 'iec';
    else if (/^Encargos de regulação/i.test(x.nome)) x.tipo = 'reg';
    else if (/^Contribuição audiovisual/i.test(x.nome)) x.tipo = 'cav';
    else if (/DGEG/.test(x.nome)) x.tipo = 'dgeg';
    else continue;
    sub.push(x);
  }
  const de = tipo => sub.filter(x => x.tipo === tipo);
  const PER = { '': 'S', simples: 'S', vazio: 'V', 'fora de vazio': 'F', 'fora vazio': 'F', ponta: 'P', cheias: 'C', cheia: 'C' };
  const energia = de('enCom');
  for (const x of energia) {
    x.k = PER[x.per.toLowerCase()];
    if (!x.k) { avisos.push(`Período de energia não reconhecido: "${x.nome}"`); continue; }
    r.periodos[x.k] = (r.periodos[x.k] || 0) + x.qtd;
  }
  if (energia.some(x => x.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  r.indexado = /Tarifa indexada/i.test(txt);
  if (r.indexado) avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');
  for (const k of Object.keys(r.periodos)) {
    const sk = energia.filter(x => x.k === k);
    // indexado: a média do período pesada pelos kWh; fixo: o preço mais recente
    r.precos[k] = r.indexado ? arr6(sk.reduce((a, x) => a + x.qtd * x.preco, 0) / sk.reduce((a, x) => a + x.qtd, 0)) : recente(sk).preco;
    r.precos['desc_' + k] = 0;
    const ps = [...new Set(sk.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(x => x.preco))];
    if (!r.indexado && ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const pCom = recente(de('potCom'));
  if (pCom) {
    r.precos.pot = pCom.preco; r.precos.desc_pot = 0;
    const ps = [...new Set(de('potCom').slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(x => x.preco))];
    if (ps.length > 1) avisos.push(`Preço da potência mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const datas = [...energia, ...de('potCom')];
  if (datas.length) { r.inicio = datas.map(x => x.de).sort()[0]; r.fim = datas.map(x => x.ate).sort().at(-1); r.dias = diasEntre(r.inicio, r.fim); }
  const serv = txt.match(/Serviço: ([\d,]+) kVA \(([^)]+)\)/);
  const kva = serv?.[1] || de('potCom')[0]?.nome.match(/\(([\d,]+) kVA\)/)?.[1];
  if (kva) r.potencia = num(kva);
  r.tarIncluida = false;
  // a TSE vem descontada a 100% (total 0): na prática está incluída; se um dia vier cobrada, o simulador acrescenta-a
  r.tseIncluida = !de('tse').some(x => x.valor > 0);
  // ERS: um por período no bi e no tri ("Encargos de regulação de sistema (ERS) fora vazio (real)" e "… vazio (real)").
  // reg = a média pesada pelos kWh (com os kWh da fatura dá o mesmo total); regPer = o de cada período, para os
  // campos por período do "O Meu Tarifário"
  const regs = de('reg');
  if (regs.length) {
    // (com um só preço, esse preço tal como vem: o arredondamento a 6 casas mudava 0,0202124)
    const media = a => new Set(a.map(x => x.preco)).size === 1 ? a[0].preco
      : arr6(a.reduce((s, x) => s + x.qtd * x.preco, 0) / (a.reduce((s, x) => s + x.qtd, 0) || 1));
    r.precos.reg = media(regs); r.regIva23 = regs.every(x => x.iva === 23);
    const porPer = {};
    for (const x of regs) {
      const k = PER[(x.nome.match(/\(ERS\)\s*(.*?)\s*\((?:real|estimad\w*)\)/i)?.[1] || '').toLowerCase()];
      if (k && k !== 'S') (porPer[k] = porPer[k] || []).push(x);
    }
    if (Object.keys(porPer).length > 1) r.precos.regPer = Object.fromEntries(Object.entries(porPer).map(([k, a]) => [k, media(a)]));
  }
  const ks = Object.keys(r.periodos);
  const ciclo = /semanal/i.test(serv?.[2] || '') ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
  if (/beneficiário da tarifa social|desconto correspondente à tarifa social/i.test(txt)) {
    r.tarifaSocial = true;
    avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  }
  const cav = txt.match(/Contribuição audiovisual \(([\d,]+)€ x 12 meses/i);
  if (cav) { r.cav = num(cav[1]); r.cavMensal = false; }
  if (de('dgeg').length) r.dgeg = recente(de('dgeg')).preco;
  // "Faturação de Eletricidade: 66,76 €" (resumo da 3.ª página; o "Valor a pagar" pode ser menor por causa de acertos)
  const tot = txt.match(/Faturação de Eletricidade: ([\d.,]+) €/) || txt.match(/Total com IVA \| ([\d.,]+) €/);
  if (tot) r.valorFatura = num(tot[1]);
  const kwh = somar(r.periodos);
  if (de('iec').length) r.verificacoes['consumo = kWh do IEC'] = ok(kwh, de('iec').reduce((a, x) => a + x.qtd, 0));
  if (de('enTar').length) r.verificacoes['kWh da TAR = consumo'] = ok(de('enTar').reduce((a, x) => a + x.qtd, 0), kwh);
  if (de('potCom').length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, de('potCom').reduce((a, x) => a + x.qtd, 0));
  // Registos do contador (Vazio, Cheias, Ponta) a partir das leituras por extenso
  const leit = [...corrido.matchAll(/recebemos uma leitura de (\d+) em vazio, (\d+) em cheias e (\d+) em ponta\. A leitura anterior tinha sido recebida em \S+ \((\d+) em vazio, (\d+) em cheias e (\d+) em ponta\)/g)];
  if (leit.length) {
    const c = leit.reduce((a, m) => ({ V: a.V + (+m[1] - +m[4]), C: a.C + (+m[2] - +m[5]), P: a.P + (+m[3] - +m[6]) }), { V: 0, C: 0, P: 0 });
    const soma = c.V + c.C + c.P;
    // uma diferença pequena (leituras arredondadas, 1 kWh) reparte-se pelo total faturado; maior, não se usa
    const perto = Math.abs(soma - kwh) <= Math.max(1, kwh * 0.02);
    r.verificacoes['registos do contador = kWh faturados'] = `${soma} vs ${kwh} → ${soma === kwh ? 'OK' : perto ? 'aproximado' : 'FALHA'}`;
    if (perto && Object.values(c).every(v => v >= 0)) {
      r.contador = soma === kwh ? c : repartir(kwh, c);
      r.contadorMetodo = soma === kwh ? 'exato' : 'proporcional';
    }
  }
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- IBELECTRA
// "Fatura Nº | Data de Emissão | Data de Vencimento | Período de Faturação" com "… | 11-08-2026 a 10-09-2026" na linha de
// baixo; "Tarifário | Tarifa Solução Segura DD+FE Simples"; "Pot. Contratada | 5,75 kVa". No "Detalhes da Fatura" o preço
// e o valor vêm numa linha ACIMA da descrição ("0,0888€ | 18,38€" e depois "Energia Ativa Simples medido [0 - 207] |
// 11-08-2026 10-09-2026 | 207 | kWh | 6 %"; às vezes as datas vêm coladas à descrição, sem " | "): a energia comercial e a
// "(Acesso às Redes)" (TAR) em linhas separadas, partidas pelo escalão do IVA; o mesmo na potência ("Potência Contratada -
// Dia" e "(Dia - Acesso às redes)"). Nos fixos não há linha do financiamento da tarifa social (incluída); nos indexados
// ("Solução Família" e "Solução Amigo", que a fatura não diz serem indexados) vem à parte ("Cus. Tar. Social Energia
// Simples medido [0 - 207]"), com o IVA da energia. CAV e DGEG por mês. Os registos do contador vêm na 2.ª página
// ("Ponta | 2065 | 2065 | 2115 | 2115 | 50 | 0", colunas Medido | Estimado).
function extrairIbelectra(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t.replace(/−/g, '-'));
  const txt = linhas.join('\n');
  const r = { comercializador: 'Ibelectra', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = s => s.split('-').reverse().join('-');
  const arr2 = v => Math.round(v * 100) / 100;

  const iPer = linhas.findIndex(t => /Período de Faturação/.test(t));
  const per = (iPer >= 0 ? linhas[iPer + 1] || '' : txt).match(/(\d{2}-\d{2}-\d{4}) a (\d{2}-\d{2}-\d{4})/) || txt.match(/(\d{2}-\d{2}-\d{4}) a (\d{2}-\d{2}-\d{4})/);
  if (per) { r.inicio = dmy(per[1]); r.fim = dmy(per[2]); r.dias = diasEntre(r.inicio, r.fim); }
  const iTar = linhas.findIndex(t => /^Tarifário \| /.test(t));
  if (iTar >= 0) {
    r.tarifario = linhas[iTar].replace(/^Tarifário \| /, '').split(' | ')[0].trim();
    // o nome pode continuar na linha de baixo ("… 3 Registadores <=" e "20,7")
    if (/^[\d.,]+(?: ?kVA)?$/i.test((linhas[iTar + 1] || '').trim())) r.tarifario += ' ' + linhas[iTar + 1].trim();
  }
  const pc = txt.match(/Pot\. Contratada \| ([\d,]+) ?kVa/i); if (pc) r.potencia = num(pc[1]);
  if (/Solução (?:Família|Amigo)\b/i.test(r.tarifario || '')) r.indexado = true;
  if (r.indexado) avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');

  const PER = { simples: 'S', vazio: 'V', 'fora de vazio': 'F', 'fora vazio': 'F', ponta: 'P', cheias: 'C', cheia: 'C' };
  const sub = [];
  linhas.forEach((t, i) => {
    let m = t.match(/^(.+?)\s*(?:\|\s*)?(\d{2}-\d{2}-\d{4}) (\d{2}-\d{2}-\d{4}) \| (-?[\d.,]+) \| (kWh|Dias?|Mês|Meses) \| (\d+) ?%$/i);
    let pv;
    if (m) pv = (linhas[i - 1] || '').match(/^(-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€$/);
    else {
      // às vezes o preço vem na linha da descrição e as datas na de baixo ("Potência Contratada (Dia - Acesso às redes)
      // 10,35 kVA | 0,5154€ | 15,98€" e "27-08-2026 26-09-2026 | 31 | Dia | 23 %")
      const a = t.match(/^(.+?) \| (-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€$/);
      const b = a && (linhas[i + 1] || '').match(/^(\d{2}-\d{2}-\d{4}) (\d{2}-\d{2}-\d{4}) \| (-?[\d.,]+) \| (kWh|Dias?|Mês|Meses) \| (\d+) ?%$/i);
      if (!b) return;
      m = [t, a[1], b[1], b[2], b[3], b[4], b[5]]; pv = [null, a[2], a[3]];
    }
    const d = m[1].trim();
    if (!pv) { avisos.push(`Linha sem preço: "${d}" — confirme os preços no simulador`); return; }
    const x = { nome: d, de: dmy(m[2]), ate: dmy(m[3]), qtd: num(m[4]), unid: m[5], iva: +m[6], preco: num(pv[1]), valor: num(pv[2]) };
    let c;
    if ((c = d.match(/^Energia Ativa (.+?) \(Acesso às Redes\) (medido|estimado)/i))) { x.tipo = 'enTar'; x.per = PER[c[1].toLowerCase()]; x.estimado = /estimado/i.test(c[2]); }
    else if ((c = d.match(/^Energia Ativa (.+?) (medido|estimado)/i))) { x.tipo = 'enCom'; x.per = PER[c[1].toLowerCase()]; x.estimado = /estimado/i.test(c[2]); }
    else if (/^Potência Contratada \(Dia - Acesso às redes\)/i.test(d)) x.tipo = 'potTar';
    else if (/^Potência Contratada - Dia/i.test(d)) x.tipo = 'potCom';
    else if (/^Imposto Especial (?:de )?Consumo/i.test(d)) x.tipo = 'iec';
    else if (/DGEG/.test(d)) x.tipo = 'dgeg';
    else if (/Audiovisual/i.test(d)) x.tipo = 'cav';
    else if (/Tar(?:ifa|\.) Social/i.test(d)) x.tipo = 'tse';   // "Cus. Tar. Social Energia Simples medido [0 - 207]"
    else if (/desconto/i.test(d)) { avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); return; }
    else return;
    if ((x.tipo === 'enCom' || x.tipo === 'enTar') && !x.per) { avisos.push(`Período de energia não reconhecido: "${d}"`); return; }
    sub.push(x);
  });
  const de = tipo => sub.filter(s => s.tipo === tipo);
  for (const s of de('enCom')) r.periodos[s.per] = (r.periodos[s.per] || 0) + s.qtd;
  for (const k of Object.keys(r.periodos)) {
    r.periodos[k] = arr2(r.periodos[k]);
    // indexado: a média do período pesada pelos kWh; fixo: o preço mais recente
    const media = a => a.length ? a.reduce((s, x) => s + x.qtd * x.preco, 0) / a.reduce((s, x) => s + x.qtd, 0) : 0;
    const cs = de('enCom').filter(s => s.per === k), ts = de('enTar').filter(s => s.per === k);
    r.precos[k] = arr6(r.indexado ? media(cs) + media(ts) : (recente(cs)?.preco || 0) + (recente(ts)?.preco || 0)); r.precos['desc_' + k] = 0;
    const ps = [...new Set(cs.sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (!r.indexado && ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  if (de('enCom').some(s => s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  const pCom = recente(de('potCom')), pTar = recente(de('potTar'));
  if (pCom || pTar) { r.precos.pot = arr6((pCom?.preco || 0) + (pTar?.preco || 0)); r.precos.desc_pot = 0; r.potComercial = pCom?.preco; r.tarPotencia = pTar?.preco; }
  // a TAR da potência vem numa linha à parte: sem ela, o preço ficava só com a parte comercial e a TAR por incluída
  if (pCom && !pTar && de('enTar').length) avisos.push('Não foi encontrada a linha da TAR da potência («Dia - Acesso às redes»): confirme o preço da potência no simulador');
  r.tarIncluida = true;
  r.tseIncluida = !de('tse').some(s => s.valor > 0);
  const ks = Object.keys(r.periodos);
  const opcao = txt.match(/Ciclo Horário \| ([^|\n]+)/)?.[1] || r.tarifario || '';
  const ciclo = /semanal/i.test(opcao) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
  const lCav = recente(de('cav'));
  if (lCav) { r.cav = lCav.preco; r.cavMensal = /^M[êe]s/i.test(lCav.unid) && cavInteira(lCav.qtd); }
  if (de('dgeg').length) r.dgeg = recente(de('dgeg')).preco;
  const tot = txt.match(/Total Faturado \| ([\d.,]+) ?€/); if (tot) r.valorFatura = num(tot[1]);
  // "O valor da fatura calculado em "Condições de Preço Regulado" resultaria numa diferença de +2,13€"
  const reg = txt.match(/Preço Regulado"? resultaria numa diferença de ([+-]?[\d.,]+) ?€/); if (reg) r.vsRegulada = num(reg[1]);

  // Registos do contador: "Ponta | ant. | ant. | atual | atual | medido | estimado"
  const REG = { ponta: 'P', cheia: 'C', cheias: 'C', vazio: 'V' };
  const cont = {};
  let estimado = 0;
  for (const t of linhas) {
    const m = t.match(/^(Ponta|Cheias?|Vazio) \| (?:[\d.,]+ \| ){4}([\d.,]+) \| ([\d.,]+)$/i);
    if (m) { cont[REG[m[1].toLowerCase()]] = (cont[REG[m[1].toLowerCase()]] || 0) + num(m[2]) + num(m[3]); estimado += num(m[3]); }
  }
  const kwh = arr2(somar(r.periodos));
  if (cont.V !== undefined && cont.P !== undefined && cont.C !== undefined) {
    const soma = cont.V + cont.P + cont.C;
    r.verificacoes['registos do contador = kWh faturados'] = ok(soma, kwh);
    if (soma === kwh) { r.contador = { V: cont.V, P: cont.P, C: cont.C }; r.contadorMetodo = 'exato'; }
    if (estimado > 0) avisos.push('Fatura com leitura ESTIMADA');
  }
  const iec = de('iec');
  if (iec.length) r.verificacoes['consumo = kWh do IEC'] = ok(kwh, arr2(iec.reduce((a, s) => a + s.qtd, 0)));
  if (de('enTar').length) r.verificacoes['kWh da TAR = kWh da energia'] = ok(arr2(de('enTar').reduce((a, s) => a + s.qtd, 0)), kwh);
  if (pTar) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, de('potTar').reduce((a, s) => a + s.qtd, 0));
  // "Subtotal | 45,94€" = soma das linhas sem IVA
  const subtotal = txt.match(/^Subtotal \| ([\d.,]+) ?€/m);
  if (subtotal) { const s = arr2(sub.reduce((a, x) => a + x.valor, 0)); r.verificacoes['soma das linhas = subtotal'] = `${fmtNum(s, 2)} vs ${subtotal[1]} → ${Math.abs(s - num(subtotal[1])) <= 0.02 ? 'OK' : 'FALHA'}`; }
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- FLOENE (CUR de gás natural, ex-Tagusgás)
// Um PDF pode trazer várias faturas ("FAC … | Domésticos | …"), cada uma com "Período Faturação: 2026-07-20 ~
// 2026-08-19": usa-se a mais recente. Linhas "descrição | [Real|Acerto |][Estimado ]dd/mm a dd/mm | 50 kWh x
// 0,04411200 €/kWh | 2,21 (4)": TAR ("Tarifa Acesso …") e comercialização ("Tarifa Comerc. …") separadas, no termo
// fixo e na energia; TOS com o município ("M. Almeirim - 0,00000000 €"). As linhas "Acerto" corrigem períodos anteriores.
// A leitura real pode cobrir dias antes do período ("Real 09/07 a 08/09 | 68 kWh" numa fatura de 20/08 a 19/09, com
// o que tinha sido estimado devolvido em "Acerto"): para o simulador conta só a parte dentro do período.
function extrairFloene(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const r = { comercializador: 'Floene', periodos: {}, precos: {}, verificacoes: {} };
  const faturas = [];
  let atual = null;
  for (const t of linhas) {
    const f = t.match(/^(FAC \S+) \|/);
    if (f) faturas.push(atual = { num: f[1], linhas: [] });
    if (!atual) continue;
    atual.linhas.push(t);
    const p = t.match(/Período Faturação: (\d{4}-\d{2}-\d{2}) ~ (\d{4}-\d{2}-\d{2})/);
    if (p) { atual.inicio = p[1]; atual.fim = p[2]; }
  }
  const fat = faturas.filter(f => f.fim).sort((a, b) => a.fim < b.fim ? 1 : -1)[0];
  if (!fat) return { ...r, avisos: ['Não foi encontrada nenhuma fatura com período no documento'] };
  if (faturas.length > 1) avisos.push(`O documento tem ${faturas.length} faturas: foi usada a mais recente (${fmtData(fat.inicio)} a ${fmtData(fat.fim)})`);
  const g = r.gas = { inicio: fat.inicio, fim: fat.fim, dias: diasEntre(fat.inicio, fat.fim), verificacoes: {}, tarIncluida: true };
  // "dd/mm" das linhas → data, no ano do fim da fatura (ou no anterior, se ficar depois do fim)
  const isoFat = dm => { const [d, m] = dm.split('/'), a = +fat.fim.slice(0, 4); const x = `${a}-${m}-${d}`; return x > fat.fim ? `${a - 1}-${m}-${d}` : x; };
  const sub = [];
  for (const t of fat.linhas) {
    const m = t.match(/^(.+?) \| (?:(Real|Acerto) \| )?(?:(Estimado) )?(\d{2}\/\d{2}) a (\d{2}\/\d{2}) \| (.+?) \| (-?[\d.,]+) \((\d)\)$/);
    if (!m) continue;
    const d = m[1], x = { valor: num(m[7]), estimado: !!m[3], acerto: m[2] === 'Acerto', de: isoFat(m[4]), ate: isoFat(m[5]) };
    const q = m[6].match(/(-?[\d.,]+) (dias|kWh) x ([\d,]+) €\/(?:Dia|kWh)/i);
    if (q) { x.qtd = num(q[1]); x.preco = num(q[3]); }
    const mun = m[6].match(/^M\. (.+?) - ([\d,]+) €/); if (mun) { x.municipio = mun[1].trim(); x.preco = num(mun[2]); }
    if (/Acesso Redes T\. Fixo/.test(d)) x.tipo = 'fixoTar';
    else if (/Acesso Rd\. Energia/.test(d)) x.tipo = 'enTar';
    else if (/Comerc\. Termo Fixo/.test(d)) x.tipo = 'fixoCom';
    else if (/Comerc\. Energia/.test(d)) x.tipo = 'enCom';
    else if (/Subsolo/.test(d)) x.tipo = 'tos';
    else if (/^ISP/.test(d)) x.tipo = 'isp';
    else continue;
    const esc = d.match(/Escalão (\d)/); if (esc) g.escalao = +esc[1];
    sub.push(x);
  }
  if (sub.some(s => s.acerto)) avisos.push('Gás: a fatura tem acertos de períodos anteriores (não entram nos consumos deste período)');
  const de = tipo => sub.filter(s => s.tipo === tipo && !s.acerto && s.qtd !== undefined);
  // kWh faturados (para as verificações) e kWh do período (para o simulador): uma linha que começa antes do período
  // conta só pelos dias dentro dele
  const parteNoPeriodo = s => {
    const ini = s.de > fat.inicio ? s.de : fat.inicio, fim = s.ate < fat.fim ? s.ate : fat.fim;
    return ini > fim ? 0 : diasEntre(ini, fim) / diasEntre(s.de, s.ate);
  };
  const kwhFaturados = de('enCom').reduce((a, s) => a + s.qtd, 0);
  g.kwh = Math.round(de('enCom').reduce((a, s) => a + s.qtd * parteNoPeriodo(s), 0));
  for (const s of de('enCom').filter(s => parteNoPeriodo(s) < 1))
    avisos.push(`Gás: o consumo ${s.estimado ? 'estimado' : 'real'} de ${fmtData(s.de)} a ${fmtData(s.ate)} (${s.qtd} kWh) vai além do período da fatura: ` +
      `conta só a parte dentro do período, ${g.kwh} kWh no total (a fatura cobra ${kwhFaturados} kWh)`);
  // Com acertos ou consumos de fora do período, o total da fatura não é o custo deste período
  if (sub.some(s => s.acerto)) g.semComparar = 'a fatura tem acertos de períodos anteriores, que mudam o total';
  else if (g.kwh !== kwhFaturados) g.semComparar = 'a fatura cobra consumos de fora do período';
  const ult = tipo => de(tipo).at(-1);
  g.precos = { energia: arr6((ult('enCom')?.preco || 0) + (ult('enTar')?.preco || 0)), fixo: arr6((ult('fixoCom')?.preco || 0) + (ult('fixoTar')?.preco || 0)), desc_energia: 0, desc_fixo: 0 };
  const tos = sub.find(s => s.tipo === 'tos' && s.municipio); if (tos) g.municipio = tos.municipio;
  if (sub.some(s => s.estimado)) avisos.push('Gás: consumo ESTIMADO');
  if (/Mercado Regulado/.test(fat.linhas.join('\n'))) {
    g.tarifario = 'Tarifa regulada (CUR)';
    avisos.push('Gás: está na tarifa regulada — na lista do simulador, a linha "Tarifa Regulada" já tem os preços em vigor (mudam a 1 de outubro)');
  }
  const media = linhas.join('\n').match(/(\d+) kWh a cada 30 dias/); if (media) avisos.push(`Gás: média dos últimos 12 meses — ${media[1]} kWh a cada 30 dias`);
  const tot = fat.linhas.join('\n').match(/^TOTAL \| ([\d.,]+)€/m); if (tot) g.valorFatura = num(tot[1]);
  const isp = de('isp');
  if (isp.length) g.verificacoes['consumo = kWh do imposto (ISP)'] = ok(kwhFaturados, isp.reduce((a, s) => a + s.qtd, 0));
  if (de('enTar').length) g.verificacoes['kWh da TAR = kWh da energia'] = ok(de('enTar').reduce((a, s) => a + s.qtd, 0), kwhFaturados);
  if (de('fixoTar').length) g.verificacoes['dias do período = dias do termo fixo'] = ok(g.dias, ult('fixoTar').qtd);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- COOPÉRNICO
// "Período de faturação: 16/08/2026 a 15/09/2026"; tarifa ("COOPERNICO BTN BASE D2.0") e "| 3,45kVA | Sem Ciclo |
// Simples" na 1.ª página. O "Detalhes Faturação" é uma tabela "descrição | início | fim | quantidade | preço | valor |
// IVA%" (as linhas das taxas não têm datas): energia comercial ("Consumo medido em Simples (até 200 kWh)") e TAR
// ("Acesso às redes em …") em linhas separadas, tal como a potência ("… Potência Contratada - Redes" é a TAR);
// "Custos de Regulação" e "Custos de Sistema" (€/kWh) vão para o campo dos custos de regulação do simulador; o
// financiamento da Tarifa Social é cobrado à parte (TSE não incluída). Sem linha de CAV = isento (consumo anual
// abaixo de 400 kWh). O PDF perde a ligadura "fi" ("Identifcação", "Certifcado"): não usar essas palavras.
function extrairCoopernico(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Coopérnico', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const arr2 = v => Math.round(v * 100) / 100;

  const per = txt.match(/Período de faturação: (\d{2})\/(\d{2})\/(\d{4}) a (\d{2})\/(\d{2})\/(\d{4})/);
  if (per) { r.inicio = dmy(per[1], per[2], per[3]); r.fim = dmy(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const tarifa = txt.match(/\| (COOP[EÉ]RNICO [^|\n]+)/i); if (tarifa) r.tarifario = tarifa[1].trim();
  const pc = txt.match(/\| ([\d,]+) ?kVA \| ([^|\n]+) \| ([^|\n]+)/);   // "| 3,45kVA | Sem Ciclo | Simples"
  if (pc) r.potencia = num(pc[1]);
  // Fatura de uma só página (2024): sem o resumo da 1.ª página — a potência só na linha ("6,9 kVA - Potência Contratada |
  // 18/11/2024 | 01/12/2024 | 14,00 | 0,343200 | …", com a TAR incluída) e o período pelas datas das linhas
  const pcLinha = !pc && txt.match(/^([\d,]+) ?kVA - Potência Contratada \|/m); if (pcLinha) r.potencia = num(pcLinha[1]);

  // Linhas da tabela: com ou sem datas
  const PER = { 'simples': 'S', 'vazio': 'V', 'vazio normal': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const periodo = s => PER[s.replace(/\(.*\)/, '').trim().toLowerCase()];
  const sub = [];
  const descSocial = [];
  for (const t of linhas) {
    const m = t.match(/^(.+?) \| (?:(\d{2})\/(\d{2})\/(\d{4}) \| (\d{2})\/(\d{2})\/(\d{4}) \| )?(-?[\d.,]+) \| (-?[\d.,]+) \| (-?[\d.,]+) \| (\d+)%$/);
    if (!m) continue;
    const d = m[1].trim(), x = { qtd: num(m[8]), preco: num(m[9]), valor: num(m[10]), de: m[2] ? dmy(m[2], m[3], m[4]) : '', ate: m[5] ? dmy(m[5], m[6], m[7]) : '' };
    let c;
    // Tarifa Social ("Desconto social em 6,9 kVA - Potência Contratada", "Desconto social em Simples (até 100 kWh)"): o
    // simulador aplica-a com a opção ligada
    if (/^Desconto social em /i.test(d)) { descSocial.push(x); continue; }
    if (/Potência Contratada - Redes$/.test(d)) x.tipo = 'potTar';
    else if (/Potência Contratada$/.test(d)) x.tipo = 'potCom';
    // (também "Consumo em Simples", sem "medido": a parte do período antes da leitura, na fatura de 2024)
    else if ((c = d.match(/^Consumo (?:(medido|estimado) )?em (.+)$/))) { x.tipo = 'enCom'; x.per = periodo(c[2]); x.estimado = c[1] === 'estimado'; }
    else if ((c = d.match(/^Acesso às redes em (.+)$/))) { x.tipo = 'enTar'; x.per = periodo(c[1]); }
    else if (/^Custos de Regulação/.test(d)) x.tipo = 'regulacao';
    else if (/^Custos de Sistema/.test(d)) x.tipo = 'sistema';
    else if (/^Financiamento Tarifa Social/.test(d)) x.tipo = 'tse';
    else if (/^Imposto Especial de Consumo/.test(d)) x.tipo = 'iec';
    else if (/DGEG/.test(d)) x.tipo = 'dgeg';
    else if (/Contribuição Audiovisual/i.test(d)) { x.tipo = 'cav'; x.mensal = d.match(/([\d,]+) € x 12 meses/)?.[1]; }
    else if (/desconto/i.test(d)) { avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); continue; }
    else continue;
    if ((x.tipo === 'enCom' || x.tipo === 'enTar') && !x.per) { avisos.push(`Período de energia não reconhecido: "${d}"`); continue; }
    sub.push(x);
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  if (!per) {
    const datas = sub.filter(s => s.de && /^(potCom|potTar|enCom)$/.test(s.tipo));
    if (datas.length) {
      r.inicio = datas.map(s => s.de).sort()[0]; r.fim = datas.map(s => s.ate).sort().at(-1); r.dias = diasEntre(r.inicio, r.fim);
    }
  }
  for (const s of de('enCom')) r.periodos[s.per] = (r.periodos[s.per] || 0) + s.qtd;
  for (const k of Object.keys(r.periodos)) r.periodos[k] = arr2(r.periodos[k]);
  for (const k of Object.keys(r.periodos)) {
    const c = recente(de('enCom').filter(s => s.per === k)), t = recente(de('enTar').filter(s => s.per === k));
    r.precos[k] = arr6((c?.preco || 0) + (t?.preco || 0)); r.precos['desc_' + k] = 0;
    const ps = [...new Set(de('enCom').filter(s => s.per === k).sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k]} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  if (de('enCom').some(s => s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  if (descSocial.length) {
    r.tarifaSocial = true;
    avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
    const totSocial = txt.match(/total de desconto social associado a esta fatura é de ([\d.,]+) €/);
    if (totSocial) r.verificacoes['desconto social das linhas = declarado'] = ok(arr2(-descSocial.reduce((a, s) => a + s.valor, 0)), num(totSocial[1]));
  }
  const pCom = recente(de('potCom')), pTar = recente(de('potTar'));
  if (pCom || pTar) { r.precos.pot = arr6((pCom?.preco || 0) + (pTar?.preco || 0)); r.precos.desc_pot = 0; r.potComercial = pCom?.preco; r.tarPotencia = pTar?.preco; }
  // Custos de regulação + de sistema (€/kWh, os mais recentes = os últimos da tabela), com o IVA da energia
  // (6% até ao limite) como na fatura — o campo "custos de regulação" do simulador, sem a opção do IVA a 23%
  const ultimo = tipo => de(tipo).at(-1);
  if (ultimo('regulacao') || ultimo('sistema')) {
    r.precos.reg = arr6((ultimo('regulacao')?.preco || 0) + (ultimo('sistema')?.preco || 0));
    if (new Set(de('regulacao').map(s => s.preco)).size > 1 || new Set(de('sistema').map(s => s.preco)).size > 1)
      avisos.push('Os custos de regulação mudaram dentro do período: usados os mais recentes');
    // (2024: só cobrados na parte medida do consumo)
    const kwhReg = arr2(de('regulacao').reduce((a, s) => a + s.qtd, 0)), kwhTot = arr2(somar(r.periodos));
    if (kwhReg && kwhReg < kwhTot)
      avisos.push(`Os custos de regulação e de sistema só são cobrados em ${fmtNum(kwhReg)} dos ${fmtNum(kwhTot)} kWh desta fatura: o simulador aplica-os a todo o consumo`);
  }
  r.tarIncluida = true;
  r.tseIncluida = !de('tse').length;   // cobrado à parte → o simulador acrescenta o seu
  const ks = Object.keys(r.periodos);
  const ciclo = /semanal/i.test(pc?.[2] || '') ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
  if (de('dgeg').length) r.dgeg = recente(de('dgeg')).preco;
  // "Contribuição AudioVisual | 2,85 € x 12 meses / 365,25 dias | 31,00 | 0,093634 | …": preço por dia, repartida pelos dias
  const lCav = recente(de('cav'));
  if (lCav) { r.cav = lCav.mensal ? num(lCav.mensal) : lCav.preco; r.cavMensal = lCav.mensal ? false : cavInteira(lCav.qtd); }
  else if (r.dias >= 28) { r.cav = 0; avisos.push('Esta fatura não tem Contribuição Audiovisual (isenção, por exemplo por consumo anual abaixo de 400 kWh): a CAV fica a 0 € no simulador'); }

  // Registos do contador ("Ponta | Vazio Normal | Cheias" e a linha "Consumo | 17,00 | 6,00 | 44,00")
  const iCab = linhas.findIndex(t => /Tipo da Leitura \| Ponta \| Vazio/.test(t));
  const cons = iCab >= 0 && linhas.slice(iCab).find(t => /^Consumo \| [\d.,]+ \| [\d.,]+ \| [\d.,]+$/.test(t));
  if (cons) {
    const [p, v, c] = cons.split(' | ').slice(1).map(num);
    r.contador = { V: v, P: p, C: c };
    r.contadorMetodo = arr2(v + p + c) === arr2(somar(r.periodos)) ? 'exato' : 'proporcional';
    if (r.contadorMetodo !== 'exato') { r.contador = repartir(Math.round(somar(r.periodos)), { V: v, P: p, C: c }); avisos.push('Os registos do contador não batem com o consumo faturado: repartição pelas mesmas proporções'); }
    r.verificacoes['registos do contador = kWh faturados'] = ok(arr2(v + p + c), arr2(somar(r.periodos)));
    if (/\| Estimativa \|/.test(txt)) avisos.push('Fatura com leitura ESTIMADA');
  }

  const reg = txt.match(/Mercado Regulado o seu tarifário apresenta uma (poupança|perda|agravamento) de ([\d.,]+) €/);
  if (reg) r.vsRegulada = (reg[1] === 'poupança' ? -1 : 1) * num(reg[2]);
  const fimC = txt.match(/Data de Termo do Contrato:[\s\S]{0,80}?(\d{2})\/(\d{2})\/(\d{4})/); if (fimC) r.fimContrato = dmy(fimC[1], fimC[2], fimC[3]);
  const tot = txt.match(/Total do documento: \| ([\d.,]+) €/); if (tot) r.valorFatura = num(tot[1]);

  const somaKwh = arr2(somar(r.periodos));
  const iec = recente(de('iec'));
  if (iec) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(iec.qtd));
  if (de('enTar').length) r.verificacoes['kWh da TAR = kWh da energia'] = ok(arr2(de('enTar').reduce((a, s) => a + s.qtd, 0)), somaKwh);
  if (pTar) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, pTar.qtd);
  else if (de('potCom').length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, arr2(de('potCom').reduce((a, s) => a + s.qtd, 0)));
  const tarDecl = txt.match(/Acesso às Redes no valor de ([\d.,]+) €/);
  if (tarDecl && pTar) r.verificacoes['TAR das linhas = TAR declarada'] = ok(arr2([...de('enTar'), ...de('potTar')].reduce((a, s) => a + s.qtd * s.preco, 0)), num(tarDecl[1]));
  // Sem a linha da TAR da potência (2024), confere-se só a da energia, pela parcela declarada ("Energia Simples: 5.66€
  // (0.0152 € x 372 kWh)"): o total declarado não bate com as parcelas
  else if (de('enTar').length) for (const m of txt.matchAll(/^Energia ([\p{L} ]+): ([\d.]+)€ \([\d.]+ € x ([\d.,]+) kWh\)/gmu)) {
    const k = periodo(m[1]); if (!k) continue;
    r.verificacoes[`TAR da energia (${NOME_PERIODO[k]}) = declarada`] = ok(arr2(de('enTar').filter(s => s.per === k).reduce((a, s) => a + s.valor, 0)), parseFloat(m[2]));
  }
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- MEO ENERGIA
// O mesmo programa de faturação da Coopérnico, com outro arranjo: "Período de faturação: 12/08/2026 a 11/09/2026",
// "Tarifa: MEO Energia FIXA DD FE 09.25", "Potência: 6,90kVA", "Ciclo: Sem Ciclo", "Horário: Simples". Tabela
// "descrição | início | fim | 31,00 (Dias) | € 0,5500 | € 17,05 | 23%", com a TAR já nos preços da potência
// ("6,9 kVA - Potência Contratada") e da energia ("Consumo medido em Simples", partida por IVA); a TAR só aparece no
// resumo ("Potência: € 10,65 (€ 0,3436 x 31 dias)"). CAV pelos dias ("€ 2,85 x 12 meses / 365,25 dias"), DGEG por
// mês, TSE não declarada. Contador com as leituras ("Data da Leitura | Tipo da Leitura | Ponta | Cheias | Vazio Normal").
function extrairMeo(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'MEO Energia', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const arr2 = v => Math.round(v * 100) / 100;
  // "€ 0,5500", "-€ 2,64" ou "€ -2,64"; "1 660,00 kWh" (espaço nos milhares)
  const eur = s => (/-/.test(s) ? -1 : 1) * num(s.replace(/[^\d,.]/g, ''));

  const per = txt.match(/Período de faturação: (\d{2})\/(\d{2})\/(\d{4}) a (\d{2})\/(\d{2})\/(\d{4})/);
  if (per) { r.inicio = dmy(per[1], per[2], per[3]); r.fim = dmy(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const tarifa = txt.match(/^Tarifa: (.+)$/m); if (tarifa) r.tarifario = tarifa[1].trim();
  const pc = txt.match(/^Potência: ([\d,]+) ?kVA/m); if (pc) r.potencia = num(pc[1]);
  const cicloTxt = txt.match(/^Ciclo: (.+)$/m)?.[1] || '';

  // Linhas da tabela, todas com datas e com a unidade a seguir à quantidade
  const PER = { 'simples': 'S', 'vazio': 'V', 'vazio normal': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const periodo = s => PER[s.replace(/\(.*\)/, '').trim().toLowerCase()];
  const sub = [];
  for (const t of linhas) {
    const m = t.match(/^(.+?) \| (\d{2})\/(\d{2})\/(\d{4}) \| (\d{2})\/(\d{2})\/(\d{4}) \| (-?[\d.,]+) \(([^)]+)\) \| (-?€ ?-?[\d.,]+) \| (-?€ ?-?[\d.,]+) \| (\d+)%$/);
    if (!m) continue;
    const d = m[1].trim(), x = { qtd: num(m[8]), preco: eur(m[10]), valor: eur(m[11]), ate: dmy(m[5], m[6], m[7]) };
    let c;
    if (/Potência Contratada - Redes$/.test(d)) x.tipo = 'potTar';
    else if (/Potência Contratada$/.test(d)) x.tipo = 'potCom';
    else if ((c = d.match(/^Consumo (medido|estimado) em (.+)$/))) { x.tipo = 'enCom'; x.per = periodo(c[2]); if (c[1] === 'estimado') avisos.push('Fatura com consumo ESTIMADO'); }
    else if ((c = d.match(/^Acesso às redes em (.+)$/))) { x.tipo = 'enTar'; x.per = periodo(c[1]); }
    else if (/^Financiamento Tarifa Social/.test(d)) x.tipo = 'tse';
    else if (/^Imposto Especial de Consumo/.test(d)) x.tipo = 'iec';
    else if (/DGEG/.test(d)) x.tipo = 'dgeg';
    else if (/Contribuição Audiovisual/i.test(d)) { x.tipo = 'cav'; x.mensal = d.match(/(?:€ ?)?([\d,]+)(?: ?€)? x 12 meses/)?.[1]; }
    else if (/desconto/i.test(d)) { x.tipo = 'outro'; avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); }
    else { x.tipo = 'outro'; avisos.push(`Linha da fatura que o leitor não interpreta: "${d}" (${String(x.valor).replace('.', ',')} €)`); }
    if ((x.tipo === 'enCom' || x.tipo === 'enTar') && !x.per) { avisos.push(`Período de energia não reconhecido: "${d}"`); x.tipo = 'outro'; }
    sub.push(x);   // as que não se interpretam também: contam na soma das linhas
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  for (const s of de('enCom')) r.periodos[s.per] = (r.periodos[s.per] || 0) + s.qtd;
  for (const k of Object.keys(r.periodos)) r.periodos[k] = arr2(r.periodos[k]);
  for (const k of Object.keys(r.periodos)) {
    const c = recente(de('enCom').filter(s => s.per === k)), t = recente(de('enTar').filter(s => s.per === k));
    r.precos[k] = arr6((c?.preco || 0) + (t?.preco || 0)); r.precos['desc_' + k] = 0;
  }
  const pCom = recente(de('potCom')), pTar = recente(de('potTar'));
  if (pCom || pTar) { r.precos.pot = arr6((pCom?.preco || 0) + (pTar?.preco || 0)); r.precos.desc_pot = 0; }
  if (new Set(de('enCom').map(s => s.per + s.preco)).size > Object.keys(r.periodos).length || new Set(de('potCom').map(s => s.preco)).size > 1)
    avisos.push('Os preços mudaram dentro do período: usados os mais recentes');
  r.tarIncluida = true;
  r.tseIncluida = !de('tse').length;   // cobrado à parte → o simulador acrescenta o seu
  const ks = Object.keys(r.periodos);
  const ciclo = /semanal/i.test(cicloTxt) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
  if (de('dgeg').length) r.dgeg = recente(de('dgeg')).preco;
  const lCav = recente(de('cav'));
  if (lCav) { r.cav = lCav.mensal ? num(lCav.mensal) : lCav.preco; r.cavMensal = lCav.mensal ? false : cavInteira(lCav.qtd); }
  else if (r.dias >= 28) { r.cav = 0; avisos.push('Esta fatura não tem Contribuição Audiovisual (isenção, por exemplo por consumo anual abaixo de 400 kWh): a CAV fica a 0 € no simulador'); }

  // TAR, só no resumo: "Potência: € 10,65 (€ 0,3436 x 31 dias)" e "Energia Simples: € 33,26 (€ 0,0607 x 548 kWh)"
  const tarPot = txt.match(/^Potência: € ?[\d.,]+ \(€ ?([\d.,]+) x (\d+) dias\)/m);
  if (tarPot) { r.tarPotencia = num(tarPot[1]); if (r.precos.pot) r.potComercial = arr6(r.precos.pot - r.tarPotencia); }
  const tarEn = [...txt.matchAll(/^Energia [^:\n]+: € ?[\d.,]+ \(€ ?([\d.,]+) x ([\d.,\s]+) kWh\)/gm)].map(m => ({ preco: num(m[1]), kwh: num(m[2].replace(/\s/g, '')) }));

  // Registos do contador: as leituras por baixo do cabeçalho ("12/08/2026 | Real | 1 660,00 kWh | …"); consumo = última − primeira
  const iCab = linhas.findIndex(t => /^Data da Leitura \| Tipo da Leitura \| /.test(t));
  if (iCab >= 0) {
    const COL = { 'ponta': 'P', 'cheias': 'C', 'cheia': 'C', 'vazio normal': 'V', 'vazio': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'simples': 'S' };
    const cols = linhas[iCab].split(' | ').slice(2).map(c => COL[c.trim().toLowerCase()]);
    const leituras = [];
    for (const t of linhas.slice(iCab + 1, iCab + 8)) {
      const m = t.match(/^(\d{2})\/(\d{2})\/(\d{4}) \| ([^|]+) \| (.+)$/);
      if (!m) break;
      leituras.push({ data: dmy(m[1], m[2], m[3]), tipo: m[4].trim(), v: m[5].split(' | ').map(v => num(v.replace(/kWh|\s/g, ''))) });
    }
    if (leituras.length >= 2 && cols.every(Boolean)) {
      leituras.sort((a, b) => a.data < b.data ? -1 : 1);
      const regs = {};
      cols.forEach((k, i) => { regs[k] = arr2(leituras.at(-1).v[i] - leituras[0].v[i]); });
      if (regs.V !== undefined && regs.P !== undefined && regs.C !== undefined) {
        const soma = arr2(regs.V + regs.P + regs.C), total = arr2(somar(r.periodos));
        r.contadorMetodo = soma === total ? 'exato' : 'proporcional';
        r.contador = r.contadorMetodo === 'exato' ? { V: regs.V, P: regs.P, C: regs.C } : repartir(Math.round(total), { V: regs.V, P: regs.P, C: regs.C });
        if (r.contadorMetodo !== 'exato') avisos.push('Os registos do contador não batem com o consumo faturado: repartição pelas mesmas proporções');
        r.verificacoes['registos do contador = kWh faturados'] = ok(soma, total);
      }
      if (leituras.some(l => /estimad/i.test(l.tipo))) avisos.push('Fatura com leitura ESTIMADA');
    }
  }

  const reg = txt.match(/Mercado Regulado o seu tarifário apresenta (?:uma? )?(poupança|perda|agravamento|encargo suplementar) de € ?([\d.,]+)/);
  if (reg) r.vsRegulada = (reg[1] === 'poupança' ? -1 : 1) * num(reg[2]);
  const fimC = txt.match(/Vigência do contrato: Termina a (\d{2})\/(\d{2})\/(\d{4})/); if (fimC) r.fimContrato = dmy(fimC[1], fimC[2], fimC[3]);
  const tot = txt.match(/^TOTAL \| € ?([\d.,]+)$/m); if (tot) r.valorFatura = num(tot[1]);

  const somaKwh = arr2(somar(r.periodos));
  const iec = recente(de('iec'));
  if (iec) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(iec.qtd));
  if (pCom) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, pCom.qtd);
  if (tarEn.length) r.verificacoes['kWh da TAR (resumo) = kWh da energia'] = ok(arr2(tarEn.reduce((a, t) => a + t.kwh, 0)), somaKwh);
  const tarDecl = txt.match(/acesso às redes no valor de € ?([\d.,]+)/i);
  if (tarDecl && tarPot) r.verificacoes['TAR do resumo = TAR declarada'] = ok(arr2(r.tarPotencia * num(tarPot[2]) + tarEn.reduce((a, t) => a + t.preco * t.kwh, 0)), num(tarDecl[1]));
  // Soma das linhas + IVA ("€ 38,01 | € 2,28 | 6%") = total: apanha linhas que o leitor não viu
  const ivas = linhas.map(t => t.match(/^€ ?[\d.,]+ \| € ?([\d.,]+) \| \d+%$/)).filter(Boolean);
  if (tot && ivas.length) r.verificacoes['soma das linhas + IVA = total da fatura'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0) + ivas.reduce((a, m) => a + num(m[1]), 0)), r.valorFatura);
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- YES ENERGY
// YES Energy (Enforcesco, "PlatformYenergy"): "PERÍODO DE FATURAÇÃO: 01/09/2026 e 30/09/2026" (com "e"), o tarifário
// no cabeçalho ("YESENERGY.PT | #SMARTLIVING | ELETRICIDADE") e "CICLO: | SC" (SC sem ciclo, DIA diário, SEM/FER/FOP/SOP
// semanais). "DETALHES DA FATURA" em linhas "descrição (n) | qtd x preço (unidades) | valor€", em que (n) é o escalão do
// IVA da tabela de baixo ("6% | (1) | 34,03 | 2,04"): energia com a TAR incluída e partida pelo limiar do IVA ("Energia
// ativa simples ( até limiar IVA reduzido ) (1)"), "Encargos de regulação incluindo mFRR" (custos de regulação, a 23% em
// todo o consumo), "Financiamento da tarifa social" à parte, "Potência Contratada (4.6 kVA) (2) | 30,00 x 0,407200 (dias
// x kW x €kW dia)" (apesar da unidade, o preço é por dia), CAV e DGEG por mês e o "Custo Administrativo Pag. Alternativo"
// (de não pagar por débito direto). Na 3.ª página: os kWh por período ("Simples | 580.00 | R | 2026-09-01 | 2026-09-30",
// R real, E estimativa), as leituras do contador (só a atual: sem a anterior não dão os registos) e a TAR e a
// comercialização separadas, com ponto decimal ("Rede - energia ativa simples | 200.00 kWh | 0.060700 kWh x €/kWh | …").
function extrairYesEnergy(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'YES Energy', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const arr2 = v => Math.round(v * 100) / 100;
  const ponto = s => parseFloat(String(s).replace(',', '.'));   // "4.6", "0.060700" (ponto decimal, sem milhares)

  const per = txt.match(/PER[ÍI]ODO DE FATURA[ÇC][ÃA]O: (\d{2})\/(\d{2})\/(\d{4}) (?:e|a) (\d{2})\/(\d{2})\/(\d{4})/i);
  if (per) { r.inicio = dmy(per[1], per[2], per[3]); r.fim = dmy(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const tarifa = txt.match(/YESENERGY\.PT \| (#[^|\n]+?)\s*(?:\||$)/im); if (tarifa) r.tarifario = tarifa[1].trim();
  const cicloCod = txt.match(/^CICLO: \| ([A-Z]+)/m)?.[1] || '';

  // Escalões do IVA: "(1)" → 6%, "(2)" → 23%
  const ivaCod = {}; let somaIva = 0;
  for (const t of linhas) {
    const m = t.match(/^(\d+)% \| \((\d)\) \| ([\d.,]+) \| ([\d.,]+)$/);
    if (m) { ivaCod[m[2]] = +m[1]; somaIva += num(m[4]); }
  }

  const PER = { 'simples': 'S', 'vazio': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const sub = [];
  for (const t of linhas) {
    const m = t.match(/^(.+?) \((\d)\) \| ([\d.,]+) x ([\d.,]+)(?: \(([^)]*)\))? \| (-?[\d.,]+) ?€$/);
    if (!m) continue;
    const d = m[1].trim(), x = { qtd: num(m[3]), preco: num(m[4]), valor: num(m[6]), iva: ivaCod[m[2]] };
    let c;
    if ((c = d.match(/^Energia ativa (.+)$/i))) {
      x.tipo = 'en'; x.per = PER[c[1].replace(/\(\s*até limiar IVA reduzido\s*\)/i, '').trim().toLowerCase()];
      if (!x.per) { avisos.push(`Período de energia não reconhecido: "${d}"`); x.tipo = 'outro'; }
    }
    else if (/^Encargos de regulação/i.test(d)) x.tipo = 'reg';
    else if (/^Financiamento da tarifa social/i.test(d)) x.tipo = 'tse';
    else if ((c = d.match(/^Potência Contratada \(([\d.,]+) ?kVA\)/i))) { x.tipo = 'pot'; x.kva = ponto(c[1]); }
    else if (/^Imposto Especial sobre o Consumo/i.test(d)) x.tipo = 'iec';
    else if (/^Contribuição Audiovisual/i.test(d)) x.tipo = 'cav';
    else if (/DGEG/.test(d)) x.tipo = 'dgeg';
    else if (/^Custo Administrativo/i.test(d)) x.tipo = 'admin';
    else if (/tarifa social/i.test(d) && x.valor < 0) { x.tipo = 'outro'; r.tarifaSocial = true; }
    else if (/desconto/i.test(d)) { x.tipo = 'outro'; avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); }
    else { x.tipo = 'outro'; avisos.push(`Linha da fatura que o leitor não interpreta: "${d}" (${String(x.valor).replace('.', ',')} €)`); }
    sub.push(x);   // as que não se interpretam também: contam na soma das linhas
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  for (const s of de('en')) r.periodos[s.per] = arr2((r.periodos[s.per] || 0) + s.qtd);
  for (const k of Object.keys(r.periodos)) {
    const ps = [...new Set(de('en').filter(s => s.per === k).map(s => s.preco))];
    r.precos[k] = ps[0]; r.precos['desc_' + k] = 0;
    if (ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} diferente entre linhas (${ps.map(fmtPreco).join(' / ')}): usado o primeiro`);
  }
  const pot = de('pot');
  if (pot.length) { r.precos.pot = pot[0].preco; r.precos.desc_pot = 0; r.potencia = pot[0].kva; }
  r.tarIncluida = true;
  r.tseIncluida = !de('tse').length;   // cobrado à parte → o simulador acrescenta o seu
  if (de('reg').length) { r.precos.reg = de('reg')[0].preco; r.regIva23 = de('reg').every(s => s.iva === 23); }
  const ks = Object.keys(r.periodos);
  const ciclo = /^(SEM|FER|FOP|SOP)$/.test(cicloCod) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
  if (r.tarifaSocial) avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  if (de('dgeg').length) r.dgeg = de('dgeg')[0].preco;
  const lCav = de('cav')[0];
  if (lCav) { r.cav = lCav.preco; r.cavMensal = cavInteira(lCav.qtd); }
  else if (r.dias >= 28) { r.cav = 0; avisos.push('Esta fatura não tem Contribuição Audiovisual (isenção, por exemplo por consumo anual abaixo de 400 kWh): a CAV fica a 0 € no simulador'); }
  // Custo de pagar sem débito direto: entra no "Acrés. Fatura (€)", com IVA (o simulador soma-o depois do IVA)
  if (de('admin').length) {
    const semIva = de('admin').reduce((a, s) => a + s.valor, 0);
    r.precos.acres_fat = arr2(de('admin').reduce((a, s) => a + s.valor * (1 + (s.iva ?? 23) / 100), 0));
    r.acresMotivo = 'custo de pagar sem débito direto';
    avisos.push(`Custo administrativo de pagamento alternativo (${fmtPreco(arr2(semIva))} € + IVA = ${fmtPreco(r.precos.acres_fat)} €): ` +
      'passado para "Acrés. Fatura (€)". Com débito direto não se paga');
  }
  const tot = txt.match(/^Total Fatura \| ([\d.,]+)/m); if (tot) r.valorFatura = num(tot[1]);

  // 3.ª página: kWh por período (R real, E estimativa) e a TAR e a comercialização em separado
  const cons = linhas.map(t => t.match(/^(Simples|Vazio|Fora de Vazio|Fora Vazio|Ponta|Cheias) \| ([\d.]+) \| ([A-Z]+) \| \d{4}-\d{2}-\d{2} \| \d{4}-\d{2}-\d{2}$/i)).filter(Boolean);
  if (cons.some(m => m[3] === 'E')) avisos.push('Fatura com consumo ESTIMADO');
  const compl = { tar: {}, com: {}, potTar: null, potCom: null };
  for (const t of linhas) {
    let m = t.match(/^(Rede - )?Energia ativa (.+?) \| [\d.]+ kWh \| ([\d.]+) kWh x/i);
    if (m) { const k = PER[m[2].replace(/\(\s*até limiar IVA reduzido\s*\)/i, '').trim().toLowerCase()]; if (k) compl[m[1] ? 'tar' : 'com'][k] = ponto(m[3]); continue; }
    m = t.match(/^(Redes - )?Potência contratada \([\d.,]+ ?kva\) \| [\d.]+ Dia \| ([\d.]+) /i);
    if (m) compl[m[1] ? 'potTar' : 'potCom'] = ponto(m[2]);
  }

  const somaKwh = arr2(somar(r.periodos));
  const iec = de('iec')[0];
  if (iec) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(iec.qtd));
  if (pot.length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, pot[0].qtd);
  if (cons.length) r.verificacoes['kWh por período (3.ª página) = kWh faturados'] = ok(arr2(cons.reduce((a, m) => a + ponto(m[2]), 0)), somaKwh);
  const kTar = ks.filter(k => compl.tar[k] !== undefined && compl.com[k] !== undefined);
  if (kTar.length) r.verificacoes['TAR + comercialização = preço da energia'] = ok(kTar.map(k => fmtPreco(arr6(compl.tar[k] + compl.com[k]))).join(' / '), kTar.map(k => fmtPreco(r.precos[k])).join(' / '));
  if (compl.potTar !== null && compl.potCom !== null && r.precos.pot) r.verificacoes['TAR + comercialização = preço da potência'] = ok(arr6(compl.potTar + compl.potCom), r.precos.pot);
  if (tot && somaIva) r.verificacoes['soma das linhas + IVA = total da fatura'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0) + somaIva), r.valorFatura);
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- EZU ENERGIA
// "Período de faturação: 27/05/2024 a 26/06/2024", "Tarifa: Tarifa EZU Indexada", "Potência: 3,45 kVA", "Ciclo: Sem
// Ciclo", "Horário: Simples". Tabela "descrição | dd/mm/aaaa a dd/mm/aaaa | 5,00 Dias | 0,027000 € | 23% | 0,14 €":
// potência comercial ("3,45 kVA - Potência Contratada") e TAR ("… - Redes") em linhas à parte; energia "Consumo (medido)
// em Simples (até 100 kWh)" com a TAR já no preço, partida por IVA (no indexado, um preço por mês). CAV pelos dias
// ("2,85 € x 12 meses / 365,25 dias | 31,00 Dias"), IEC, DGEG ("1,00 UN") e "Banda de Reserva de Regulação" (23% em
// todo o consumo). TAR declarada no fim ("Acesso às Redes no valor de 11,00 € … Potência: 4.78€ (…)"). Contador
// "Ponta | Cheias | Vazio Normal" com a linha "Consumo | 27,00 kWh | 53,00 kWh | 26,00 kWh".
function extrairEzu(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'EZU', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const arr2 = v => Math.round(v * 100) / 100;

  const per = txt.match(/Período de faturação: (\d{2})\/(\d{2})\/(\d{4}) a (\d{2})\/(\d{2})\/(\d{4})/i);
  if (per) { r.inicio = dmy(per[1], per[2], per[3]); r.fim = dmy(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const tarifa = txt.match(/Tarifa: ([^|\n]+?)\s*(?:\||$)/m); if (tarifa) r.tarifario = tarifa[1].trim();
  const kva = txt.match(/(?:^|\| )Potência: ([\d,]+) ?kVA/m); if (kva) r.potencia = num(kva[1]);
  const horario = txt.match(/Horário: ([^|\n]+)/)?.[1] || '', cicloTxt = txt.match(/Ciclo: ([^|\n]+)/)?.[1] || '';
  r.indexado = /indexad/i.test(r.tarifario || '');
  if (r.indexado) avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');

  const PER = { 'simples': 'S', 'vazio': 'V', 'vazio normal': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const sub = [];
  // (os milhares vêm com espaço: "1 621,00 kWh", "1 015,36 €")
  const nm = s => num(String(s).replace(/\s/g, ''));
  for (const t of linhas) {
    const m = t.match(/^(.+?) \| (?:(\d{2})\/(\d{2})\/(\d{4}) a (\d{2})\/(\d{2})\/(\d{4}) \| )?(\d{1,3}(?: \d{3})*(?:,\d+)?|[\d.,]+) (Dias|kWh|UN) \| ([\d,]+) € \| (\d+)% \| (-?\d{1,3}(?: \d{3})*(?:,\d+)?|-?[\d.,]+) €$/);
    if (!m) continue;
    const d = m[1].trim(), x = { qtd: nm(m[8]), unid: m[9], preco: num(m[10]), iva: +m[11], valor: nm(m[12]), ate: m[5] ? dmy(m[5], m[6], m[7]) : r.fim };
    let c;
    if ((c = d.match(/^Consumo(?: \p{L}+)? em (.+?)(?: \(até \d+ kWh\))?$/iu))) {
      x.tipo = 'en'; x.per = PER[c[1].trim().toLowerCase()];
      if (!x.per) { avisos.push(`Período de energia não reconhecido: "${d}"`); x.tipo = 'outro'; }
      if (/estimad/i.test(d)) r.estimado = true;
    }
    else if (/Potência Contratada - Redes$/i.test(d)) x.tipo = 'potTar';
    else if (/Potência Contratada$/i.test(d)) x.tipo = 'pot';
    else if (/^Contribuição Audiovisual/i.test(d)) { x.tipo = 'cav'; x.mensal = d.match(/([\d,]+) € x 12 meses/)?.[1]; }
    else if (/^Imposto Especial de Consumo/i.test(d)) x.tipo = 'iec';
    else if (/DGEG/.test(d)) x.tipo = 'dgeg';
    else if (/Regula[çc][ãa]o|Custos? de Sistema/i.test(d)) x.tipo = 'reg';
    // fixos (2026): o financiamento da Tarifa Social à parte, por período ("Financiamento Tarifa Social Cheias"), e as
    // perdas numa linha própria ("Perdas (14.48%) | 1,00 kWh | 94,21… € | 23% | 94,21 €"), sobre a energia e a regulação
    else if (/^Financiamento Tarifa Social/i.test(d)) x.tipo = 'tse';
    else if ((c = d.match(/^Perdas \(([\d.,]+) ?%\)$/i))) { x.tipo = 'perdas'; x.pct = parseFloat(c[1].replace(',', '.')); }
    else if (/tarifa social/i.test(d) && x.valor < 0) { x.tipo = 'outro'; r.tarifaSocial = true; }
    else if (/desconto/i.test(d)) { x.tipo = 'outro'; avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); }
    else { x.tipo = 'outro'; avisos.push(`Linha da fatura que o leitor não interpreta: "${d}" (${String(x.valor).replace('.', ',')} €)`); }
    sub.push(x);   // as que não se interpretam também: contam na soma das linhas
  }
  if (r.estimado) avisos.push('Fatura com consumo ESTIMADO');
  const de = tipo => sub.filter(s => s.tipo === tipo);
  for (const s of de('en')) r.periodos[s.per] = arr2((r.periodos[s.per] || 0) + s.qtd);
  for (const k of Object.keys(r.periodos)) {
    const sk = de('en').filter(s => s.per === k);
    r.precos[k] = r.indexado ? arr6(sk.reduce((a, s) => a + s.valor, 0) / sk.reduce((a, s) => a + s.qtd, 0)) : recente(sk).preco;
    r.precos['desc_' + k] = 0;
    const ps = [...new Set(sk.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (!r.indexado && ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  // Potência: comercial + TAR, do sub-período mais recente
  const pCom = recente(de('pot')), pTar = recente(de('potTar'));
  if (pCom || pTar) { r.precos.pot = arr6((pCom?.preco || 0) + (pTar?.preco || 0)); r.precos.desc_pot = 0; }
  for (const [nome, l] of [['da potência', de('pot')], ['da TAR da potência', de('potTar')]]) {
    const ps = [...new Set(l.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (ps.length > 1) avisos.push(`Preço ${nome} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  r.tarIncluida = true;
  if (de('reg').length) { r.precos.reg = arr6(de('reg').reduce((a, s) => a + s.qtd * s.preco, 0) / de('reg').reduce((a, s) => a + s.qtd, 0)); r.regIva23 = de('reg').every(s => s.iva === 23); }
  // financiamento da Tarifa Social à parte (TSE não incluída) e perdas à parte: a % da fatura passa como manual
  if (de('tse').length) r.tseIncluida = false;
  const lPerdas = de('perdas')[0];
  if (lPerdas) {
    r.perdasAut = true; r.perdasPct = lPerdas.pct;
    const calc = arr2((de('en').reduce((a, s) => a + s.valor, 0) + de('reg').reduce((a, s) => a + s.valor, 0)) * lPerdas.pct / 100);
    r.verificacoes['perdas = % × (energia + regulação)'] = `${calc} vs ${lPerdas.valor} → ${Math.abs(calc - lPerdas.valor) <= 0.1 ? 'OK' : 'FALHA'}`;
    avisos.push(`A fatura cobra as perdas à parte (${String(lPerdas.pct).replace('.', ',')}% sobre a energia e os custos de regulação): ficam marcadas no simulador, com essa percentagem`);
  }
  const ks = Object.keys(r.periodos);
  const ciclo = /semanal/i.test(cicloTxt) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') || /tri/i.test(horario) ? `Tri-horário - ${ciclo}` : ks.includes('F') || /bi/i.test(horario) ? `Bi-horário - ${ciclo}` : 'Simples';
  if (r.tarifaSocial) avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  if (de('dgeg').length) r.dgeg = de('dgeg')[0].preco;
  const lCav = de('cav')[0];
  if (lCav) { r.cav = lCav.mensal ? num(lCav.mensal) : lCav.preco; r.cavMensal = lCav.mensal ? false : cavInteira(lCav.qtd); }
  else if (r.dias >= 28) { r.cav = 0; avisos.push('Esta fatura não tem Contribuição Audiovisual (isenção, por exemplo por consumo anual abaixo de 400 kWh): a CAV fica a 0 € no simulador'); }

  // Registos do contador: a ordem das colunas vem no cabeçalho ("Ponta | Cheias | Vazio Normal")
  const iCab = linhas.findIndex(t => /^Ponta \| (?:Cheias|Vazio)/.test(t));
  const cons = iCab >= 0 && linhas.slice(iCab).find(t => /^Consumo \| [\d., ]+ kWh \| [\d., ]+ kWh \| [\d., ]+ kWh$/.test(t));
  if (cons) {
    const ordem = linhas[iCab].split(' | ').map(c => PER[c.trim().toLowerCase()]);
    const vals = cons.split(' | ').slice(1).map(c => nm(c.replace(/kWh/, '')));
    const reg = Object.fromEntries(ordem.map((k, i) => [k, vals[i]]));
    if (reg.V !== undefined && reg.P !== undefined && reg.C !== undefined) {
      r.contador = { V: reg.V, P: reg.P, C: reg.C };
      r.contadorMetodo = arr2(reg.V + reg.P + reg.C) === arr2(somar(r.periodos)) ? 'exato' : 'proporcional';
      if (r.contadorMetodo !== 'exato') { r.contador = repartir(Math.round(somar(r.periodos)), { V: reg.V, P: reg.P, C: reg.C }); avisos.push('Os registos do contador não batem com o consumo faturado: repartição pelas mesmas proporções'); }
      r.verificacoes['registos do contador = kWh faturados'] = ok(arr2(reg.V + reg.P + reg.C), arr2(somar(r.periodos)));
    }
  }

  // ("… apresenta uma poupança de 2,10 €" ou, nos fixos de 2026, "… apresenta um encargo suplementar de 264,34 €")
  const vsReg = txt.match(/Mercado Regulado o seu tarifário apresenta um[a]? (poupança|perda|agravamento|encargo suplementar) de ([\d.,]+(?: \d{3})*(?:,\d+)?) €/);
  if (vsReg) r.vsRegulada = (vsReg[1] === 'poupança' ? -1 : 1) * nm(vsReg[2]);
  const fimC = txt.match(/Data término contrato:[\s\S]{0,60}?(\d{2})\/(\d{2})\/(\d{4})/); if (fimC) r.fimContrato = dmy(fimC[1], fimC[2], fimC[3]);
  const tot = txt.match(/Valor Total com IVA: \| (\d{1,3}(?: \d{3})+(?:,\d+)?|[\d.,]+) €/) || txt.match(/TOTAL A PAGAR \| (\d{1,3}(?: \d{3})+(?:,\d+)?|[\d.,]+) €/);
  if (tot) r.valorFatura = nm(tot[1]);
  const semIva = txt.match(/Valor total sem IVA: \| (\d{1,3}(?: \d{3})+(?:,\d+)?|[\d.,]+) €/);

  const somaKwh = arr2(somar(r.periodos));
  const iec = recente(de('iec'));
  if (iec) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(iec.qtd));
  if (de('potTar').length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, de('potTar').reduce((a, s) => a + s.qtd, 0));
  const tarPotDecl = txt.match(/Acesso às Redes no valor de [\d.,]+ €[^|\n]*?Potência: ([\d.]+)€/);
  if (tarPotDecl) r.verificacoes['TAR da potência das linhas = declarada'] = ok(arr2(de('potTar').reduce((a, s) => a + s.valor, 0)), +tarPotDecl[1]);
  if (semIva) r.verificacoes['soma das linhas = total sem IVA'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0)), nm(semIva[1]));
  if (de('tse').length) r.verificacoes['consumo = kWh do financiamento da TSE'] = ok(somaKwh, arr2(de('tse').reduce((a, s) => a + s.qtd, 0)));
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- REPSOL
// "Período Faturação: 2025-09-27 ~ 2025-10-26", tarifa "LEVE SM Bi-H 2307" e "Potência: 6,90kVA". Linhas
// "descrição | Real | 27/09 a 26/10 | 105 kWh x 0,083000 €/kWh | 8,72 (b)" com o código do IVA ((b) 6%, (c) 23%, (h) 0%):
// TAR da energia por período ("Redes Energia F.Vazio"; em 2024 "Termo de Redes de Energia") e energia comercial numa
// linha só ("Energia Preço Indexado", o mesmo preço em todos os períodos); potência comercial ("Potência Contratada
// (6.90 kVA)"; em 2024 "Termo de Potência (4.60 kVA)") e TAR ("Redes Potência Contratada" / "Termo Fixo Acesso às
// Redes"); TSE à parte ("Financ. T. Social"); CAV pelos dias ("0,986301 meses x 2,850000 €/mês"). "Débitos/créditos"
// (ex.: "Apoio Luz") e "Poupança" (reembolsos de combustível, vales Repsol MOVE) não são do tarifário.
function extrairRepsol(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Repsol', periodos: {}, precos: {}, verificacoes: {} };
  const arr2 = v => Math.round(v * 100) / 100;
  // "2024-01-01 ~ 2024-01-31"; desde 2026 também "2026-09-09 - 2026-10-08"
  const per = txt.match(/Período Faturação: (\d{4})-(\d{2})-(\d{2}) [~-] (\d{4})-(\d{2})-(\d{2})/);
  if (per) { r.inicio = `${per[1]}-${per[2]}-${per[3]}`; r.fim = `${per[4]}-${per[5]}-${per[6]}`; r.dias = diasEntre(r.inicio, r.fim); }
  // "dd/mm" sem ano: o do fim do período, ou o do início para os meses depois do mês do fim (ex.: 31/12 numa fatura de janeiro)
  const comAno = (d, m) => `${per && +m > +per[5] ? per[1] : per?.[4]}-${m}-${d}`;
  const tarifa = txt.match(/^(?:[\d-]{10} \| )?((?:LEVE|Leve) [^|\n]+?|[A-Z][A-Z ]+ (?:Simples|Bi-H|Tri-H)[^|\n]*?)\s*(?:\| Potência:|$)/m);
  if (tarifa) r.tarifario = tarifa[1].trim();
  const kva = txt.match(/Potência: ([\d,]+) ?kVA/); if (kva) r.potencia = num(kva[1]);
  const IVA = {};
  for (const m of txt.matchAll(/^\((\w)\) IVA (\d+)%/gm)) IVA[m[1]] = +m[2];

  const PER = { '': null, 'simples': 'S', 'vazio': 'V', 'f.vazio': 'F', 'fora vazio': 'F', 'fora de vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const sub = [];
  for (const t of linhas) {
    // por células: o valor é a célula "8,72 (b)"; as datas, o "Real" e o "105 kWh x 0,083000 €/kWh" vêm entre a
    // descrição e o valor (os débitos têm ainda outras células, ex.: "Contrato Nº: …")
    const cels = t.split(' | ').map(c => c.trim());
    const iVal = cels.findIndex((c, i) => i > 0 && /^-?[\d.,]+ \(\w\)$/.test(c));
    if (iVal < 1 || /^\(\w\) IVA/.test(cels[0])) continue;
    const [, valor, cod] = cels[iVal].match(/^(-?[\d.,]+) \((\w)\)$/);
    const meio = cels.slice(1, iVal);
    const dt = meio.map(c => c.match(/^(\d{2})\/(\d{2}) a (\d{2})\/(\d{2})$/)).find(Boolean);
    const qp = meio.map(c => c.match(/^(-?[\d.,]+) (kWh|dias|meses|Litro\(s\)|Garrafa\(s\)) x (-?[\d,]+) €/)).find(Boolean);
    // (sem o lixo do OCR à frente da descrição numa fatura digitalizada — "Q Energia F.Vazio", "\...'.../ Contribuição
    // Audiovisual" —, no máximo uma letra solta antes de uma palavra conhecida)
    const lixo = cels[0].match(/^([^\p{L}]*\p{L}?[^\p{L}]*?)\s*(?=Energia|Desc\.|Contribui|Pot[êe]ncia|Redes|Financ|Taxa|Imposto|Termo)/u);
    const d = lixo && lixo[1] ? cels[0].slice(lixo[0].length) : cels[0], x = { nome: d, qtd: qp ? num(qp[1]) : null, unid: qp?.[2] || '', preco: qp ? num(qp[3]) : null, valor: num(valor), cod,
      de: dt ? comAno(dt[1], dt[2]) : null, ate: dt ? comAno(dt[3], dt[4]) : null, estimado: meio.some(c => /^Estimad/i.test(c)) };
    x.iva = IVA[x.cod];
    let c;
    if ((c = d.match(/^(?:Termo de )?Redes (?:de )?Energia\s*(.*)$/i))) {
      x.tipo = 'enTar'; x.per = PER[c[1].trim().toLowerCase()] ?? null;
      if (c[1].trim() && !x.per) { avisos.push(`Período de energia não reconhecido: "${d}"`); x.tipo = 'outro'; }
    }
    else if ((c = d.match(/^Energia(?: a)? Pre[çc]o (Indexado|Fixo)\s*(.*)$/i) || d.match(/^Energia()\s+(Simples|Vazio|F\.Vazio|Fora (?:de )?Vazio|Ponta|Cheias?)$/i))) {
      x.tipo = 'enCom'; x.per = PER[(c[2] || '').trim().toLowerCase()] ?? null; if (/indexado/i.test(c[1])) r.indexado = true;
    }
    // Descontos % da energia em linhas próprias (desde 2026): "Desc. DD Energia Vazio | Real | 03/10 a 08/10 |
    // 6d/6d x (6,60 € x 8,00%) | -0,53 (e)", também "Desc. FE" e "Desc. Boas Vindas"
    else if ((c = d.match(/^Desc\.\s+(.+?)\s+Energia\s+(Simples|Vazio|F\.Vazio|Fora (?:de )?Vazio|Ponta|Cheias?)$/i))) {
      const pct = meio.map(m => m.match(/\(\s*[\d.,]+\s*€\s*[xX]\s*([\d.,]+)\s*%\s*\)/)).find(Boolean);
      x.tipo = 'descEn'; x.per = PER[c[2].toLowerCase()] ?? null; x.desc = c[1]; x.pct = pct ? num(pct[1]) : null;
      if (x.pct === null) { x.tipo = 'outro'; avisos.push(`Desconto que o leitor não interpreta: "${d}"`); }
    }
    else if (/^(?:Termo Fixo Acesso às Redes|Redes Pot[êe]ncia)/i.test(d)) x.tipo = 'potTar';
    else if ((c = d.match(/^(?:Termo de )?Pot[êe]ncia(?: Contratada)? \(([\d.,]+) ?kVA\)/i))) { x.tipo = 'pot'; x.kva = parseFloat(c[1].replace(',', '.')); }
    else if (/^Financ\. T\. Social|Financiamento (?:da )?Tarifa Social/i.test(d)) x.tipo = 'tse';
    else if (/^Contribuição Audiovisual/i.test(d)) x.tipo = 'cav';
    else if (/DGEG/.test(d)) x.tipo = 'dgeg';
    else if (/^Imposto Especial (?:de )?Consumo/i.test(d)) x.tipo = 'iec';
    else if (x.cod === 'h' || /Reembolso|Vale /i.test(d)) x.tipo = 'poupanca';
    else if (/tarifa social/i.test(d) && x.valor < 0) { x.tipo = 'outro'; r.tarifaSocial = true; }
    else if (/desconto/i.test(d)) { x.tipo = 'outro'; avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); }
    else x.tipo = 'servico';   // "Apoio Luz" e outros débitos que não são do tarifário
    sub.push(x);
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  if (sub.some(s => (s.tipo === 'enTar' || s.tipo === 'enCom') && s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  // kWh por período: das linhas da TAR (vêm por período; num Simples sem nome de período). Linhas de outro preço da TAR
  // (ex.: o último dia do ano anterior, com a TAR desse ano) contam no consumo
  const tarEn = de('enTar');
  const ehBi = /Bi-H|Bi-hor/i.test(r.tarifario || ''), ehTri = /Tri-H|Tri-hor/i.test(r.tarifario || '');
  for (const s of tarEn) { const k = s.per || 'S'; r.periodos[k] = arr2((r.periodos[k] || 0) + s.qtd); }
  if (!tarEn.length) for (const s of de('enCom')) { const k = s.per || 'S'; r.periodos[k] = arr2((r.periodos[k] || 0) + s.qtd); }
  r.indexado = !!r.indexado;
  if (r.indexado) avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');
  // Preço comercial: por período se a fatura o separa; senão o mesmo em todos (a média pesada no indexado)
  const media = l => arr6(l.reduce((a, s) => a + s.qtd * s.preco, 0) / l.reduce((a, s) => a + s.qtd, 0));
  for (const k of Object.keys(r.periodos)) {
    const sk = de('enCom').filter(s => s.per === k || !s.per);
    if (!sk.length) continue;
    r.precos[k] = r.indexado ? media(sk) : recente(sk).preco; r.precos['desc_' + k] = 0;
    const ps = [...new Set(sk.map(s => s.preco))];
    if (!r.indexado && ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  // Descontos % da energia (linhas "Desc. …", desde 2026): os que acompanham a linha de energia mais recente de cada período
  const descs = de('descEn');
  if (descs.length) {
    const quais = new Set();
    for (const k of Object.keys(r.periodos)) {
      const ult = recente(de('enCom').filter(s => s.per === k || !s.per));
      if (!ult) continue;
      const dk = descs.filter(s => s.per === k && s.de === ult.de && s.ate === ult.ate && s.cod === ult.cod);
      r.precos['desc_' + k] = arr2(dk.reduce((a, s) => a + s.pct, 0));
      dk.forEach(s => quais.add(`${s.desc} ${String(s.pct).replace('.', ',')} %`));
    }
    const ds = [...new Set(Object.keys(r.periodos).map(k => r.precos['desc_' + k]))];
    if (ds.length > 1) avisos.push('A energia tem descontos diferentes por período: o simulador só tem um desconto para a energia, confirme o preço');
    else if (ds[0]) avisos.push(`Desconto de ${String(ds[0]).replace('.', ',')} % na energia (${[...quais].join(' + ')}): passa para o simulador como desconto da energia`);
  }
  const pot = recente(de('pot'));
  if (pot) { r.precos.pot = pot.preco; r.precos.desc_pot = 0; if (!r.potencia) r.potencia = pot.kva; }
  const pps = [...new Set(de('pot').map(s => s.preco))];
  if (!r.indexado && pps.length > 1) avisos.push(`Preço da potência mudou dentro do período (${pps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  // Preços que mudam a meio do período (ex.: outro tarifário): o simulador usa os mais recentes no período todo
  if (!r.indexado && [...Object.keys(r.periodos).map(k => de('enCom').filter(s => s.per === k || !s.per)), de('pot')]
    .some(l => new Set(l.map(s => s.preco)).size > 1) && !r.semComparar)
    r.semComparar = 'os preços mudaram a meio do período e o simulador usa os mais recentes no período todo';
  // A TAR vem à parte: passa só a comercialização (o simulador junta-lhe a TAR em vigor). No formato de 2026 a energia já
  // traz a TAR (não há linhas "Redes Energia") e só a da potência vem à parte: soma-se ao preço da potência e passa tudo
  // com a TAR incluída
  const tarNaEnergia = !tarEn.length && de('enCom').length > 0;
  r.tarIncluida = tarNaEnergia;
  if (tarNaEnergia && pot) { const pt = recente(de('potTar')); if (pt) r.precos.pot = arr6(pot.preco + pt.preco); }
  r.tseIncluida = !de('tse').length;
  const ks = Object.keys(r.periodos);
  const ciclo = /semanal/i.test(txt) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') || ehTri ? `Tri-horário - ${ciclo}` : ks.includes('F') || ehBi ? `Bi-horário - ${ciclo}` : 'Simples';
  if (r.tarifaSocial) avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  // Taxa DGEG (0,07 € ou 0,35 € por mês); partida em duas linhas quando os preços mudam a meio ("0,06" + "0,01"): o total
  // do período leva-se ao mês e escolhe-se o valor mais perto
  const dgs = de('dgeg');
  if (dgs.length === 1) r.dgeg = dgs[0].valor;
  else if (dgs.length > 1 && r.dias) {
    const mes = dgs.reduce((a, s) => a + s.valor, 0) * 30.4375 / r.dias;
    r.dgeg = [0.07, 0.35].reduce((a, b) => Math.abs(b - mes) < Math.abs(a - mes) ? b : a);
  }
  const lCav = de('cav')[0];
  if (lCav) { r.cav = lCav.preco; r.cavMensal = cavInteira(lCav.qtd); }
  else if (r.dias >= 28) { r.cav = 0; avisos.push('Esta fatura não tem Contribuição Audiovisual (isenção, por exemplo por consumo anual abaixo de 400 kWh): a CAV fica a 0 € no simulador'); }

  // Registos do contador: "… | Cheia | 2024-01-31 | 12.395 | 1,00000 | Real | 148,00 kWh", "Ponta | …", "Vazio | …"
  const reg = {};
  for (const t of linhas) {
    const m = t.match(/(?:^|\| )(Cheias?|Ponta|Vazio|Fora de Vazio) \| \d{4}-\d{2}-\d{2} \| [\d.]+ \| [\d,]+ \| (?:Real|Estimad\p{L}*) \| ([\d.,]+) kWh$/u);
    if (m) reg[PER[m[1].toLowerCase()]] = (reg[PER[m[1].toLowerCase()]] || 0) + num(m[2]);
  }
  if (reg.V !== undefined && reg.P !== undefined && reg.C !== undefined) {
    r.contador = { V: reg.V, P: reg.P, C: reg.C };
    r.contadorMetodo = arr2(reg.V + reg.P + reg.C) === arr2(somar(r.periodos)) ? 'exato' : 'proporcional';
    if (r.contadorMetodo !== 'exato') { r.contador = repartir(Math.round(somar(r.periodos)), { V: reg.V, P: reg.P, C: reg.C }); avisos.push('Os registos do contador não batem com o consumo faturado: repartição pelas mesmas proporções'); }
    r.verificacoes['registos do contador = kWh faturados'] = ok(arr2(reg.V + reg.P + reg.C), arr2(somar(r.periodos)));
  }

  const vsReg = txt.match(/paga pelo seu consumo de eletricidade (-?[\d.]+) ?€ comparativamente à tarifa regulada/);
  if (vsReg) r.vsRegulada = +vsReg[1];
  const tot = txt.match(/^TOTAL \| ([\d.,]+) ?€/m); if (tot) r.valorFatura = num(tot[1]);
  const semIva = txt.match(/^Total sem IVA \| ([\d.,]+) ?€/m);
  // Fora do tarifário: os serviços ("Apoio Luz") e a poupança da Repsol (reembolsos, vales) — tirados ao total a comparar
  const comIva = s => s.valor * (1 + (s.iva ?? 23) / 100);
  const serv = de('servico'), poup = de('poupanca');
  registarServicos(r, avisos, serv.map(s => ({ nome: s.nome, semIva: s.valor, iva: s.iva ?? 23 })), arr2(serv.reduce((a, s) => a + comIva(s), 0)));
  if (poup.length) avisos.push(`A fatura tem ${fmtEuro(-arr2(poup.reduce((a, s) => a + comIva(s), 0)))} de poupança Repsol (reembolsos de combustível, vales…) que não é do tarifário: fica fora da comparação`);
  if (r.valorFatura && (serv.length || poup.length)) r.totalComparar = arr2(r.valorFatura - serv.reduce((a, s) => a + comIva(s), 0) - poup.reduce((a, s) => a + comIva(s), 0));

  const somaKwh = arr2(somar(r.periodos));
  const iec = de('iec');
  if (iec.length) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(iec.reduce((a, s) => a + s.qtd, 0)));
  if (de('enCom').length && tarEn.length) r.verificacoes['kWh da energia = kWh da TAR'] = ok(arr2(de('enCom').reduce((a, s) => a + s.qtd, 0)), arr2(tarEn.reduce((a, s) => a + s.qtd, 0)));
  if (de('pot').length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, de('pot').reduce((a, s) => a + s.qtd, 0));
  const tarDecl = txt.match(/acesso às redes no valor de ([\d.]+) ?€/i);
  // (com a TAR da energia dentro do preço, confere-se só a da potência: "dos quais: Potência: 6.87 €")
  const tarDeclPot = txt.match(/dos quais: Potência: ([\d.]+) ?€/i);
  if (tarNaEnergia && tarDeclPot) r.verificacoes['TAR da potência = TAR declarada da potência'] = ok(arr2(de('potTar').reduce((a, s) => a + s.valor, 0)), +tarDeclPot[1]);
  else if (tarDecl) r.verificacoes['TAR das linhas = TAR declarada'] = ok(arr2([...tarEn, ...de('potTar')].reduce((a, s) => a + s.valor, 0)), +tarDecl[1]);
  if (semIva) r.verificacoes['soma das linhas = total sem IVA'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0)), num(semIva[1]));
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- LUZBOA
// "Período de faturação" com "21/07/2024 a 20/08/2024 | até …" na linha de baixo; produto "BTN SPOTDEF" (indexado) ou
// "BTN SPOTDEF - Tarifa Social". Tabela "descrição | 21/07/2024 20/08/2024 | 31,00 dias | 0,159400 | 4,94€ | 6%":
// potência comercial ("3,45 kVA - Potência Contratada - IVA taxa normal") e TAR ("… - Redes …"; a 3,45 kVA vem como
// "IVA taxa reduzida"); energia comercial ("Consumo medido em Simples (até 100 kWh)"), TAR ("Acesso às redes em …") e
// TSE ("Financiamento Tarifa Social …") em linhas à parte; "Desconto social …" (tarifa social, na TAR); linhas
// "Acerto …" de faturas anteriores estimadas (a fatura cobre então mais meses do que o período). Contador "Ponta |
// Vazio Normal Cheias" com "Consumo | 36 | 132 | 82".
function extrairLuzboa(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Luzboa', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = s => s.split('/').reverse().join('-');
  const arr2 = v => Math.round(v * 100) / 100;
  const iPer = linhas.findIndex(t => /^Período de faturação\s*$/i.test(t));
  const per = (iPer >= 0 ? linhas[iPer + 1] : txt).match(/(\d{2}\/\d{2}\/\d{4}) a (\d{2}\/\d{2}\/\d{4})/);
  if (per) { r.inicio = dmy(per[1]); r.fim = dmy(per[2]); r.dias = diasEntre(r.inicio, r.fim); }
  const prod = txt.match(/^(BTN [^|\n]+?)\s*(?:\||$)/m); if (prod) r.tarifario = prod[1].trim();
  r.indexado = /SPOT|indexad/i.test(r.tarifario || '');
  if (r.indexado) avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');

  const PER = { 'simples': 'S', 'vazio': 'V', 'vazio normal': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const sub = [];
  for (const t of linhas) {
    const m = t.match(/^(.+?) \| (\d{2}\/\d{2}\/\d{4}) (\d{2}\/\d{2}\/\d{4}) \| (-?[\d.,]+) (kWh|dias|kW\.dias|UN) \| (-?[\d,]+) \| (-?[\d.,]+) ?€ \| (\d+)%$/);
    if (!m) continue;
    const d = m[1].trim(), x = { nome: d, de: dmy(m[2]), ate: dmy(m[3]), qtd: num(m[4]), unid: m[5], preco: num(m[6]), valor: num(m[7]), iva: +m[8] };
    x.acerto = /^Acerto\b/i.test(d) || (r.inicio && x.de < r.inicio && x.unid === 'kWh');
    const base = d.replace(/^Acerto\s+/i, '');
    let c;
    if (/^Desconto social/i.test(base)) { x.tipo = 'descSocial'; r.tarifaSocial = true; }
    else if ((c = base.match(/^Consumo(?: \p{L}+)? em (.+?)(?: \(até \d+ kWh\))?$/iu))) {
      x.tipo = 'en'; x.per = PER[c[1].trim().toLowerCase()];
      if (!x.per) { avisos.push(`Período de energia não reconhecido: "${d}"`); x.tipo = 'outro'; }
      if (/estimad/i.test(base) && !x.acerto) r.estimado = true;
    }
    else if (/^Acesso [àa]s redes em/i.test(base)) x.tipo = 'enTar';
    else if (/^Financiamento Tarifa Social/i.test(base)) x.tipo = 'tse';
    else if ((c = base.match(/^([\d.,]+) kVA - Pot[êe]ncia Contratada(.*)$/i))) { x.kva = num(c[1].replace('.', ',')); x.tipo = /Redes|taxa reduzida/i.test(c[2]) ? 'potTar' : 'pot'; }
    else if (/^Contribuição Audiovisual/i.test(base)) { x.tipo = 'cav'; x.mensal = base.match(/([\d,]+) € x 12 meses/)?.[1]; }
    else if (/^Imposto Especial de Consumo/i.test(base)) x.tipo = 'iec';
    else if (/DGEG/.test(base)) x.tipo = 'dgeg';
    else if (/desconto/i.test(base)) { x.tipo = 'outro'; avisos.push('A fatura tem um desconto que o leitor ainda não interpreta: confirme os preços no simulador'); }
    else { x.tipo = 'outro'; avisos.push(`Linha da fatura que o leitor não interpreta: "${d}" (${String(x.valor).replace('.', ',')} €)`); }
    sub.push(x);
  }
  if (r.estimado) avisos.push('Fatura com consumo ESTIMADO');
  // Só as linhas do período de faturação; as dos meses anteriores e os "Acerto …" corrigem faturas passadas
  const atuais = tipo => sub.filter(s => s.tipo === tipo && !s.acerto);
  const acertos = sub.filter(s => s.acerto && s.tipo !== 'cav' && s.tipo !== 'dgeg');
  for (const s of atuais('en')) r.periodos[s.per] = arr2((r.periodos[s.per] || 0) + s.qtd);
  for (const k of Object.keys(r.periodos)) {
    const sk = atuais('en').filter(s => s.per === k);
    r.precos[k] = r.indexado ? arr6(sk.reduce((a, s) => a + s.qtd * s.preco, 0) / sk.reduce((a, s) => a + s.qtd, 0)) : recente(sk).preco;
    r.precos['desc_' + k] = 0;
    const ps = [...new Set(sk.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (!r.indexado && ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const pot = recente(sub.filter(s => s.tipo === 'pot' && !/^Acerto/i.test(s.nome)));
  if (pot) { r.precos.pot = pot.preco; r.precos.desc_pot = 0; r.potencia = pot.kva; }
  // A TAR vem à parte (e, com tarifa social, já descontada em linhas próprias): passa só a comercialização
  r.tarIncluida = false;
  r.tseIncluida = !sub.some(s => s.tipo === 'tse');
  const ks = Object.keys(r.periodos);
  const ciclo = /Ciclo Semanal|\bSemanal\b/i.test(txt) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = ks.includes('P') ? `Tri-horário - ${ciclo}` : ks.includes('F') ? `Bi-horário - ${ciclo}` : 'Simples';
  if (/Tarifa Social/i.test(r.tarifario || '')) r.tarifaSocial = true;
  if (r.tarifaSocial) avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  const lDg = recente(sub.filter(s => s.tipo === 'dgeg')); if (lDg) r.dgeg = lDg.preco;
  const lCav = recente(sub.filter(s => s.tipo === 'cav' && !/^Acerto/i.test(s.nome)));
  if (lCav) { r.cav = lCav.mensal ? num(lCav.mensal) : lCav.preco; r.cavMensal = lCav.mensal ? false : cavInteira(lCav.qtd); }
  if (acertos.length) {
    r.semComparar = 'a fatura acerta consumos estimados de faturas anteriores e cobre mais meses do que o período';
    avisos.push('A fatura acerta consumos estimados de faturas anteriores (linhas "Acerto" e de meses antes do período): ' +
      `o leitor usa só o consumo do período de faturação (${fmtNum(arr2(somar(r.periodos)))} kWh) e não compara com o total`);
  }

  // Registos do contador: "Data | Tipo | Ponta | Vazio Normal Cheias" (as duas últimas na mesma célula) e "Consumo | P | V | C"
  const iCab = linhas.findIndex(t => /\| Ponta \| Vazio Normal/.test(t));
  const cons = iCab >= 0 && linhas.slice(iCab).find(t => /^Consumo \| [\d.,]+ \| [\d.,]+ \| [\d.,]+$/.test(t));
  if (cons) {
    const [p, v, c] = cons.split(' | ').slice(1).map(num);
    r.contador = { V: v, P: p, C: c };
    r.contadorMetodo = arr2(v + p + c) === arr2(somar(r.periodos)) ? 'exato' : 'proporcional';
    if (r.contadorMetodo !== 'exato') {
      r.contador = repartir(Math.round(somar(r.periodos)), { V: v, P: p, C: c });
      avisos.push(acertos.length ? 'Os registos do contador cobrem também os meses acertados: repartição do consumo do período pelas mesmas proporções'
                                 : 'Os registos do contador não batem com o consumo faturado: repartição pelas mesmas proporções');
    }
    // (com acertos o contador cobre os meses acertados: não se compara com o consumo do período)
    if (!acertos.length) r.verificacoes['registos do contador = kWh faturados'] = ok(arr2(v + p + c), arr2(somar(r.periodos)));
  }
  const tot = txt.match(/Total do documento: \| ([\d.,]+) ?€/); if (tot) r.valorFatura = num(tot[1]);
  const semIva = txt.match(/Total sem IVA: \| ([\d.,]+) ?€/);

  const somaKwh = arr2(somar(r.periodos));
  const iec = atuais('iec');
  if (iec.length) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(iec.reduce((a, s) => a + s.qtd, 0)));
  if (atuais('enTar').length) r.verificacoes['kWh da TAR = consumo'] = ok(arr2(atuais('enTar').reduce((a, s) => a + s.qtd, 0)), somaKwh);
  const tarDecl = txt.match(/Acesso às Redes no valor de ([\d.,]+) €/);
  if (tarDecl && !acertos.length) r.verificacoes['TAR das linhas = TAR declarada'] = ok(arr2(sub.filter(s => s.tipo === 'enTar' || s.tipo === 'potTar').reduce((a, s) => a + s.valor, 0)), num(tarDecl[1]));
  if (semIva) r.verificacoes['soma das linhas = total sem IVA'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0)), num(semIva[1]));
  if (!ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- LUZIGÁS
// "Tarifário | BTN Bi-Horario Indexado K=0", "Pot. Contratada | 4,6 kVa"; o período na linha a seguir a "Fatura Nº | Data de
// Emissão | Data de Vencimento | Período de Faturação" ("… | 25-11-2024 | 09-12-2024 | 22-10-2024 a 21-11-2024"). Tabela
// "Descrição | De | Até | Quantidade | Unidade | Preço | Valor | IVA": a potência é só a TAR ("Potência Contratada 4,6 kVA | … |
// 31 | Dias | 0,2125€ | 6,59€ | 23 %") e o termo fixo comercial vem à parte ("Fee de Gestão - … | 31 | 0,0822€", sem unidade);
// a energia com a TAR no preço, partida pelo limite do IVA ("Energia Ponta medido[0 - 26]" e "[>26]"); o financiamento da
// Tarifa Social cobrado à parte. Registos do contador "Cheia - kW | 2002 | 2002 | 2079 | 2079 | 77 | 0" (medido, estimado).
function extrairLuzigas(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Luzigás', periodos: {}, precos: {}, verificacoes: {}, tarIncluida: true };
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const arr2 = v => Math.round(v * 100) / 100;
  const per = txt.match(/\| (\d{2})-(\d{2})-(\d{4}) a (\d{2})-(\d{2})-(\d{4})\s*$/m);
  if (per) { r.inicio = dmy(per[1], per[2], per[3]); r.fim = dmy(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const tar = txt.match(/^Tarifário \| ([^|\n]+)/m); if (tar) r.tarifario = tar[1].trim();
  const pc = txt.match(/^Pot\. Contratada \| ([\d,]+) ?kVa/im); if (pc) r.potencia = num(pc[1]);
  const opc = r.tarifario || '';
  const REG = { 'vazio': 'V', 'ponta': 'P', 'cheia': 'C', 'cheias': 'C', 'simples': 'S', 'fora de vazio': 'F', 'fora vazio': 'F' };
  const sub = [];
  for (const t of linhas) {
    const m = t.match(/^(.+?) \| (\d{2})-(\d{2})-(\d{4}) \| (\d{2})-(\d{2})-(\d{4}) \| (-?[\d.,]+) \| (?:(Dias|kWh|Unidade|UN) \| )?(-?[\d.,]+) ?€ \| (-?[\d.,]+) ?€ \| (\d+) ?%$/i);
    if (!m) continue;
    const d = m[1].trim(), x = { nome: d, qtd: num(m[8]), preco: num(m[10]), valor: num(m[11]), iva: +m[12], de: dmy(m[2], m[3], m[4]), ate: dmy(m[5], m[6], m[7]) };
    let c;
    if (/^Potência Contratada/i.test(d)) x.tipo = 'potTar';
    else if (/^Fee de Gest[ãa]o/i.test(d)) x.tipo = 'fee';
    else if ((c = d.match(/^Energia (.+?) (medido|estimado)\s*(?:\[.*\])?$/i))) {
      x.tipo = 'energia'; x.reg = REG[c[1].toLowerCase()]; x.estimado = /estimado/i.test(c[2]);
      if (!x.reg) { avisos.push(`Período de energia não reconhecido: "${c[1]}"`); continue; }
    }
    else if (/^Financiamento Tarifa Social/i.test(d)) x.tipo = 'tse';
    else if (/^Imp\.? esp\.? cons/i.test(d)) x.tipo = 'iec';
    else if (/DGEG/i.test(d)) x.tipo = 'dgeg';
    else if (/^Contribui[çc][ãa]o Audiovisual/i.test(d)) x.tipo = 'cav';
    else if (/tarifa social/i.test(d) && x.valor < 0) { x.tipo = 'ts'; r.tarifaSocial = true; }
    else { x.tipo = 'outro'; avisos.push(`Linha da fatura que o leitor não interpreta: "${d}" (${fmtEuro(x.valor)})`); }
    sub.push(x);
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  const energia = de('energia');
  const porReg = {};
  for (const s of energia) porReg[s.reg] = (porReg[s.reg] || 0) + s.qtd;
  const precoDe = regs => recente(energia.filter(s => regs.includes(s.reg)))?.preco;
  const mudou = (nome, l) => { const ps = [...new Set(l.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (ps.length > 1) avisos.push(`Preço de ${nome} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`); };
  const ciclo = /semanal/i.test(opc) ? 'Ciclo Semanal' : 'Ciclo Diário';
  if (/Tri-?Hor/i.test(opc)) {
    r.ciclo = `Tri-horário - ${ciclo}`;
    for (const k of ['V', 'P', 'C']) if (porReg[k] !== undefined) { r.periodos[k] = porReg[k]; r.precos[k] = precoDe([k]); r.precos['desc_' + k] = 0; mudou(NOME_PERIODO[k], energia.filter(s => s.reg === k)); }
  } else if (/Bi-?Hor/i.test(opc)) {
    // bi-horário: ponta e cheias são o fora de vazio, ao mesmo preço
    r.ciclo = `Bi-horário - ${ciclo}`;
    r.periodos = { V: porReg.V || 0, F: (porReg.F || 0) + (porReg.P || 0) + (porReg.C || 0) };
    r.precos = { V: precoDe(['V']), desc_V: 0, F: precoDe(['F', 'P', 'C']), desc_F: 0 };
    mudou('Vazio', energia.filter(s => s.reg === 'V')); mudou('Fora de vazio', energia.filter(s => s.reg !== 'V'));
  } else {
    r.ciclo = 'Simples';
    r.periodos = { S: somar(porReg) };
    r.precos = { S: precoDe(['S', 'V', 'F', 'P', 'C']), desc_S: 0 };
    mudou('Simples', energia);
  }
  if (energia.some(s => s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  const pTar = recente(de('potTar')), fee = recente(de('fee'));
  if (pTar || fee) { r.precos.pot = arr6((pTar?.preco || 0) + (fee?.preco || 0)); r.precos.desc_pot = 0; r.tarPotencia = pTar?.preco; r.potComercial = fee?.preco; }
  if (fee) avisos.push(`O «Fee de Gestão» (${fmtPreco(fee.preco)} €/dia) é o termo fixo comercial: fica somado ao preço da potência, que na fatura é só a TAR`);
  if (/Indexado/i.test(opc)) {
    r.indexado = true;
    avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');
  }
  if (r.tarifaSocial) avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  r.tseIncluida = !de('tse').length;   // cobrado à parte → o simulador acrescenta o seu
  if (de('cav').length) { r.cav = recente(de('cav')).preco; r.cavMensal = cavInteira(recente(de('cav')).qtd); }
  if (de('dgeg').length) r.dgeg = recente(de('dgeg')).preco;
  // Registos do contador: "Cheia - kW | 2002 | 2002 | 2079 | 2079 | 77 | 0" (as duas últimas: medido e estimado)
  const regs = {}; let estimado = 0;
  for (const m of txt.matchAll(/^(Cheia|Cheias|Ponta|Vazio) - kW \| \d+ \| \d+ \| \d+ \| \d+ \| (\d+) \| (\d+)$/gm)) {
    regs[REG[m[1].toLowerCase()]] = +m[2] + +m[3]; estimado += +m[3];
  }
  if (regs.V !== undefined && regs.P !== undefined && regs.C !== undefined) {
    const kwh = somar(r.periodos), soma = regs.V + regs.P + regs.C;
    r.contador = soma === kwh ? { V: regs.V, P: regs.P, C: regs.C } : repartir(Math.round(kwh), { V: regs.V, P: regs.P, C: regs.C });
    r.contadorMetodo = soma === kwh ? 'exato' : 'proporcional';
    r.verificacoes['registos do contador = kWh faturados'] = ok(soma, kwh);
    if (estimado && !energia.some(s => s.estimado)) avisos.push('Fatura com leituras ESTIMADAS');
  }
  const tot = txt.match(/^Total Faturado \| ([\d.,]+) ?€/m); if (tot) r.valorFatura = num(tot[1]);
  const semIva = txt.match(/^Total s\/ ?IVA \| ([\d.,]+) ?€/m);
  const reg = txt.match(/resultaria numa diferença de ([+-]?[\d.,]+) ?€/); if (reg) r.vsRegulada = num(reg[1]);
  const kwh = somar(r.periodos);
  if (de('iec').length) r.verificacoes['consumo = kWh do IEC'] = ok(kwh, de('iec').reduce((a, s) => a + s.qtd, 0));
  if (de('tse').length) r.verificacoes['consumo = kWh do financiamento da Tarifa Social'] = ok(kwh, arr2(de('tse').reduce((a, s) => a + s.qtd, 0)));
  if (pTar) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, de('potTar').reduce((a, s) => a + s.qtd, 0));
  if (fee) r.verificacoes['dias do período = dias do Fee de Gestão'] = ok(r.dias, de('fee').reduce((a, s) => a + s.qtd, 0));
  if (semIva) r.verificacoes['soma das linhas = total sem IVA'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0)), num(semIva[1]));
  if (r.potencia && !ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- SU ELETRICIDADE (tarifa regulada)
// "Período de faturação: 23 ago 2026 até 22 set 2026", "Tarifa: Simples", "Potência contratada: 2,30 kVA". Energia com
// o cabeçalho do período e do tipo de leitura ("Consumo Real (149 kWh)") e as linhas "23 ago a 22 set 2026 | 149 kWh |
// 0,1620 € | 24,14 € | 6 %" (preço da tarifa regulada, com a TAR e o financiamento da Tarifa Social); a potência em duas
// linhas, a TAR ("Taxa Reduzida | … | 31 dias | 0,1145 € | 3,55 € | 6 %", com o IVA reduzido) e o resto ("Taxa Normal |
// … | 0,0355 €"). A CAV vem numa fatura à parte no mesmo PDF ("CAV | 1 mês | 2,85 €"); "VALOR DA FATURA" soma as duas.
// Leituras "Vazio: 1 411 | Vazio: 1 454" (anterior | atual, com espaço nos milhares).
function extrairSUEletricidade(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t.trim());
  const txt = linhas.join('\n');
  const r = { comercializador: 'SU Eletricidade', tarifario: 'Tarifa regulada', periodos: {}, precos: {}, verificacoes: {}, tarIncluida: true };
  const arr2 = v => Math.round(v * 100) / 100;
  // "23 ago a 22 set 2026" (o 1.º ano pode faltar: o do fim, ou o anterior se o mês for depois)
  const intervalo = (d1, m1, a1, d2, m2, a2) => {
    const fim = data(d2, m2, a2);
    let ini = data(d1, m1, a1 || a2); if (!a1 && ini > fim) ini = data(d1, m1, +a2 - 1);
    return [ini, fim];
  };
  const per = txt.match(/Período de faturação: (\d{1,2}) (\p{L}{3})(?: (\d{4}))? até (\d{1,2}) (\p{L}{3}) (\d{4})/u);
  if (per) { [r.inicio, r.fim] = intervalo(per[1], per[2], per[3], per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const pc = txt.match(/Potência contratada: ([\d,]+) ?kVA/i); if (pc) r.potencia = num(pc[1]);
  const tar = txt.match(/Tarifa: (Simples|Bi-?hor[áa]ri[ao]|Tri-?hor[áa]ri[ao])\b([^|\n]*)/i);
  const opc = tar ? tar[1].toLowerCase() : 'simples';
  const ciclo = tar && /semanal/i.test(tar[2]) ? 'Ciclo Semanal' : 'Ciclo Diário';
  r.ciclo = opc.startsWith('bi') ? `Bi-horário - ${ciclo}` : opc.startsWith('tri') ? `Tri-horário - ${ciclo}` : 'Simples';
  const PER = { 'vazio': 'V', 'fora de vazio': 'F', 'fora vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const sub = [];
  let atual = null, leitura = null, bloco = null, blocoTS = false;
  for (const t of linhas) {
    // cabeçalho da energia ("g Consumo Real (149 kWh)", "Consumo Estimado Vazio (40 kWh)"; o "g" é um ícone); os dias
    // com a Tarifa Social vêm num bloco próprio ("g Consumo Real (62 kWh) | Tarifa Social")
    const c = t.match(/^(?:\p{L} )?Consumo (Real|Estimado)(?: ([\p{L} ]+?))? \((\d+) kWh\)( \| Tarifa Social)?$/u);
    if (c) { bloco = 'energia'; leitura = c[1].toLowerCase(); atual = c[2] ? PER[c[2].toLowerCase()] : 'S'; blocoTS = !!c[4]; continue; }
    if (/^Potência Contratada \| [\d,]+ ?kVA$/i.test(t)) { bloco = 'potencia'; continue; }
    if (/^ELETRICIDADE \(S\/IVA\)/i.test(t)) bloco = null;
    // (com o preço partido em várias linhas, o PDF pode juntar o nome à data: "Taxa Normal 19 ago a 18 set 2026 | 31 dias")
    const m = t.match(/^(?:(Taxa Reduzida|Taxa Normal)(?: \|)? )?(\d{1,2}) (\p{L}{3})(?: (\d{4}))? a (\d{1,2}) (\p{L}{3}) (\d{4}) \| ([\d.\s]+(?:,\d+)?) (kWh|dias) \| ([\d,]+) € \| (-?[\d.,]+) € \| (\d+) ?%$/u);
    if (m && bloco) {
      const [de, ate] = intervalo(m[2], m[3], m[4], m[5], m[6], m[7]);
      const x = { de, ate, qtd: num(m[8].replace(/\s/g, '')), preco: num(m[10]), valor: num(m[11]), iva: +m[12] };
      if (bloco === 'energia' && m[9] === 'kWh' && atual) Object.assign(x, { tipo: 'energia', per: atual, estimado: leitura === 'estimado', ts: blocoTS });
      else if (bloco === 'potencia' && m[9] === 'dias') x.tipo = /Reduzida/i.test(m[1] || '') ? 'potTar' : 'potResto';
      else continue;
      sub.push(x);
      continue;
    }
    const tx = t.match(/^(Taxa de Exploração DGEG|Imposto Especial Consumo Eletricidade|CAV) \| ([\d\s]+(?:,\d+)?) (mês|meses|kWh) \| ([\d,]+) € \| (-?[\d.,]+) € \| (\d+) ?%$/);
    if (tx) sub.push({ tipo: /DGEG/.test(tx[1]) ? 'dgeg' : /Imposto/.test(tx[1]) ? 'iec' : 'cav', qtd: num(tx[2].replace(/\s/g, '')), preco: num(tx[4]), valor: num(tx[5]), iva: +tx[6] });
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  const energia = de('energia');
  for (const s of energia) r.periodos[s.per] = (r.periodos[s.per] || 0) + s.qtd;
  // Tarifa Social ("Tarifa: Simples Social", "Já tem o desconto da tarifa social", blocos "| Tarifa Social"): o simulador
  // desconta-a sozinho (fl 'T'), por isso o tarifário leva os preços SEM o desconto — os dos dias antes de ela começar,
  // se a fatura os tiver (a TAR da potência desses dias pela data); senão só a parte comercial (a energia menos a TAR
  // declarada, a "Taxa Normal" da potência) com a TAR não incluída, como na Plenitude
  r.tarifaSocial = /Social/i.test(tar?.[2] || '') || /desconto da tarifa social|beneficia da tarifa social/i.test(txt) || energia.some(s => s.ts);
  const marcadas = energia.some(s => s.ts);
  const inicioTS = marcadas ? energia.filter(s => s.ts).map(s => s.de).sort()[0] : null;
  const comTS = s => r.tarifaSocial && (s.tipo === 'energia' ? (!marcadas || s.ts) : (!inicioTS || s.de >= inicioTS));
  const soComercial = r.tarifaSocial && energia.every(comTS);
  const tarDeclKwh = (linhas.join(' ').match(/com um preço de ([\d,]+) ?€ por kWh \(componente de energia\)/) || [])[1];
  for (const k of Object.keys(r.periodos)) {
    const todas = energia.filter(s => s.per === k), l = soComercial ? todas : todas.filter(s => !comTS(s));
    r.precos[k] = soComercial ? arr6(recente(l).preco - num(tarDeclKwh || '0')) : recente(l.length ? l : todas).preco;
    r.precos['desc_' + k] = 0;
    const ps = [...new Set(l.slice().sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k]} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  if (energia.some(s => s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  const potTarSemTS = de('potTar').filter(s => !comTS(s));
  const pTar = recente(potTarSemTS.length ? potTarSemTS : de('potTar')), pResto = recente(de('potResto'));
  if (soComercial) { r.tarIncluida = false; if (pResto) { r.precos.pot = pResto.preco; r.precos.desc_pot = 0; } }
  else if (pTar || pResto) { r.precos.pot = arr6((pTar?.preco || 0) + (pResto?.preco || 0)); r.precos.desc_pot = 0; r.tarPotencia = pTar?.preco; }
  if (r.tarifaSocial) {
    avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
    if (soComercial) avisos.push(`Os preços da fatura já têm o desconto da Tarifa Social: passa só a parte comercial (a energia sem a TAR${tarDeclKwh ? ` de ${tarDeclKwh} €/kWh` : ''}, a potência sem a «Taxa Reduzida»), com a TAR não incluída — o simulador junta-lhe a TAR com o desconto`);
    else if (inicioTS) {
      avisos.push(`A Tarifa Social começou a ${fmtData(inicioTS)}, a meio do período: os preços passados são os de antes dela (o simulador desconta-a sozinho)`);
      r.semComparar = `a Tarifa Social começou a ${fmtData(inicioTS)}, a meio do período, e o simulador aplica-a ao período todo`;
    }
  }
  avisos.push('Está na tarifa regulada: na lista do simulador, a linha «★ Regulada» já tem os preços da tarifa regulada em vigor (os desta fatura podem ser de antes de uma atualização)');
  if (de('cav').length) { r.cav = recente(de('cav')).preco; r.cavMensal = cavInteira(recente(de('cav')).qtd); }
  else if (r.dias >= 28) { r.cav = 0; avisos.push('Esta fatura não tem Contribuição Audiovisual (isenção, por exemplo por consumo anual abaixo de 400 kWh): a CAV fica a 0 € no simulador'); }
  if (de('dgeg').length) r.dgeg = recente(de('dgeg')).preco;
  const fimC = txt.match(/O seu contrato termina em (\d{2})-(\d{2})-(\d{4})/); if (fimC) r.fimContrato = `${fimC[3]}-${fimC[2]}-${fimC[1]}`;
  // Registos do contador (leitura anterior | atual), para a comparação de opções horárias
  const regs = {};
  for (const m of txt.matchAll(/^(Vazio|Fora de vazio|Ponta|Cheias): ([\d ]+) \| \1: ([\d ]+)$/gm)) {
    const k = PER[m[1].toLowerCase()]; regs[k] = (regs[k] || 0) + num(m[3].replace(/ /g, '')) - num(m[2].replace(/ /g, ''));
  }
  const kwh = somar(r.periodos);
  if (regs.V !== undefined && regs.P !== undefined && regs.C !== undefined) {
    const soma = regs.V + regs.P + regs.C;
    r.contador = soma === kwh ? { V: regs.V, P: regs.P, C: regs.C } : repartir(Math.round(kwh), { V: regs.V, P: regs.P, C: regs.C });
    r.contadorMetodo = soma === kwh ? 'exato' : 'proporcional';
    r.verificacoes['registos do contador = kWh faturados'] = ok(soma, kwh);
  }
  const tot = txt.match(/^VALOR DA FATURA \| ([\d.,]+) ?€/m); if (tot) r.valorFatura = num(tot[1]);
  const semIva = txt.match(/^ELETRICIDADE \(S\/IVA\) \| ([\d.,]+) ?€/m);
  // (com a Tarifa Social, o IEC só se paga nos dias antes dela: "Imposto Especial Consumo Eletricidade (isento) | 0")
  if (de('iec').length) {
    if (r.tarifaSocial) r.verificacoes['consumo sem Tarifa Social = kWh do IEC'] = ok(energia.filter(s => !comTS(s)).reduce((a, s) => a + s.qtd, 0), de('iec').reduce((a, s) => a + s.qtd, 0));
    else r.verificacoes['consumo = kWh do IEC'] = ok(kwh, de('iec').reduce((a, s) => a + s.qtd, 0));
  }
  if (pTar) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, de('potTar').reduce((a, s) => a + s.qtd, 0));
  // "tarifa de acesso às redes de 12,59 €, com um preço de 0,0607 € por kWh (componente de energia) e 0,1145 € por dia"
  // (com o preço mudado a meio, o declarado é a média dos dias: (3,61 € + 0,63 €) ÷ 31 dias = 0,1368 €)
  const corrido = linhas.join(' ');
  const tarDecl = corrido.match(/tarifa de acesso às redes de ([\d.,]+) ?€, com um preço de ([\d,]+) ?€ por kWh \(componente de energia\) e ([\d,]+) ?€ por dia/);
  if (tarDecl) {
    const lpt = de('potTar');
    const tarPotMedia = lpt.length > 1 ? Math.round(lpt.reduce((a, s) => a + s.valor, 0) / lpt.reduce((a, s) => a + s.qtd, 0) * 1e4) / 1e4 : pTar?.preco;
    if (pTar) r.verificacoes['TAR da potência = declarada'] = ok(tarPotMedia, num(tarDecl[3]));
    r.verificacoes['TAR (kWh × preço + dias × preço) = declarada'] = ok(arr2(kwh * num(tarDecl[2]) + de('potTar').reduce((a, s) => a + s.qtd, 0) * num(tarDecl[3])), num(tarDecl[1]));
  }
  if (semIva) r.verificacoes['soma das linhas = eletricidade sem IVA'] = ok(arr2([...energia, ...de('potTar'), ...de('potResto')].reduce((a, s) => a + s.valor, 0)), num(semIva[1]));
  if (r.potencia && !ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- POWER PLUS
// Power Plus II (faturas do Microsoft Dynamics NAV). 1.ª página: "Cód. Tarifa | Pioneiros26 BTN (Bi-horária 3R Fixa)",
// "Potência Contratada | 10,35 kVA" e "FT … | emissão | vencimento | 16-10-2026 a 15-11-2026". Página 2:
// "Tipo Ciclo / Opção Horária: Diário / Dupla", os registos do contador ("Ponta - kWh | 4 leituras | medido | estimado")
// e a tabela "Descrição | De | Para | Quantidade | Unidade | Preço | Valor | IVA". A energia ("Energia Ativa Vazio medido")
// e a potência trazem o preço comercial de antes do desconto ("0,1068€ (-2%)") e o valor já com ele. A TAR ("Tarifa
// Acesso …"), a TSE ("Custo Tar. Social Energia …"), o IEC, a taxa DGEG e a CAV vêm em linhas à parte.
function extrairPowerPlus(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Power Plus', periodos: {}, precos: {}, verificacoes: {} };
  const arr2 = v => Math.round(v * 100) / 100;
  const iso = s => s.split('-').reverse().join('-');   // "16-10-2026" → "2026-10-16"
  const per = txt.match(/(\d{2}-\d{2}-\d{4}) a (\d{2}-\d{2}-\d{4})/);
  if (per) { r.inicio = iso(per[1]); r.fim = iso(per[2]); r.dias = diasEntre(r.inicio, r.fim); }
  const tarifa = txt.match(/(?:^|\| )Cód\. Tarifa \| ([^|\n]+?)\s*(?:\||$)/m); if (tarifa) r.tarifario = tarifa[1];
  const kva = txt.match(/(?:^|\| )Potência Contratada \| ([\d,]+) ?kVA/m); if (kva) r.potencia = num(kva[1]);
  const opcao = txt.match(/Tipo Ciclo \/ Opção Horária:\s*(Diário|Semanal)\s*\/\s*(Simples|Dupla|Tripla)/i);

  const PER = { 'simples': 'S', 'vazio': 'V', 'fora vazio': 'F', 'fora de vazio': 'F', 'ponta': 'P', 'cheias': 'C', 'cheia': 'C' };
  const sub = [];
  for (const t of linhas) {
    // "descrição | 16-10-2026 15-11-2026 | 262 | kWh | 0,1041€ (-2%) | 26,72€ | 23 %"
    const cels = t.split(' | ').map(c => c.trim());
    if (cels.length < 7 || !/^\d{2}-\d{2}-\d{4} \d{2}-\d{2}-\d{4}$/.test(cels[1])) continue;
    const preco = cels[4].match(/^(-?[\d.,]+) ?€(?: \((-?[\d,]+) ?%\))?$/);
    const valor = cels[5].match(/^(-?[\d.,]+) ?€$/);
    if (!preco || !valor) continue;
    const [dIni, dFim] = cels[1].split(' ').map(iso);
    const d = cels[0];
    const x = { nome: d, de: dIni, ate: dFim, qtd: num(cels[2]), unid: cels[3], preco: num(preco[1]), desc: preco[2] ? -num(preco[2]) : 0,
      valor: num(valor[1]), iva: +(cels[6].match(/^(\d+)/)?.[1] ?? 23), estimado: /\bestimad/i.test(d) };
    let c;
    if ((c = d.match(/^Tarifa Acesso Energia Ativa (Simples|Vazio|Fora (?:de )?Vazio|Ponta|Cheias?)\b/i))) { x.tipo = 'enTar'; x.per = PER[c[1].toLowerCase()]; }
    else if ((c = d.match(/^Energia Ativa (Simples|Vazio|Fora (?:de )?Vazio|Ponta|Cheias?)\b/i))) { x.tipo = 'enCom'; x.per = PER[c[1].toLowerCase()]; }
    else if (/^Tarifa Acesso Pot[êe]ncia/i.test(d)) x.tipo = 'potTar';
    else if ((c = d.match(/^Pot[êe]ncia Contratada ([\d,]+) ?kVA/i))) { x.tipo = 'pot'; x.kva = num(c[1]); }
    else if (/^(?:Custo|Financ)[^|]*(?:Tar\.|Tarifa) Social/i.test(d) && x.valor >= 0) x.tipo = 'tse';
    else if (/^Imposto Especial (?:de )?Consumo/i.test(d)) x.tipo = 'iec';
    else if (/DGEG/i.test(d)) x.tipo = 'dgeg';
    else if (/^Contribui[çc][ãa]o Audiovisual/i.test(d)) x.tipo = 'cav';
    else if (/tarifa social/i.test(d) && x.valor < 0) { x.tipo = 'outro'; r.tarifaSocial = true; }
    else { x.tipo = 'outro'; avisos.push(`Linha da fatura que o leitor não interpreta: "${d}" (${fmtEuro(x.valor)})`); }
    sub.push(x);
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  const com = de('enCom'), tarEn = de('enTar');
  if ([...com, ...tarEn].some(s => s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  // kWh por período: das linhas da TAR (as da energia, se faltarem)
  for (const s of (tarEn.length ? tarEn : com)) r.periodos[s.per] = arr2((r.periodos[s.per] || 0) + s.qtd);
  r.indexado = /index/i.test(r.tarifario || '');
  if (r.indexado) avisos.push('Tarifário INDEXADO: os preços são a média deste período — servem para comparar este período, não para projetar outros meses');
  // O desconto ("(-2%)") é só da parte comercial: a TAR, à parte, não o tem. O desconto % do simulador aplica-se ao preço
  // já com a TAR, por isso os preços passam já descontados e com o desconto a 0
  const liq = s => s.preco * (1 - s.desc / 100);
  const media = l => l.reduce((a, s) => a + s.qtd * liq(s), 0) / l.reduce((a, s) => a + s.qtd, 0);
  for (const k of Object.keys(r.periodos)) {
    const sk = com.filter(s => s.per === k);
    if (!sk.length) continue;
    r.precos[k] = arr6(r.indexado ? media(sk) : liq(recente(sk))); r.precos['desc_' + k] = 0;
    const ps = [...new Set(sk.map(s => s.preco))];
    if (!r.indexado && ps.length > 1) avisos.push(`Preço de ${NOME_PERIODO[k] || k} mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const pot = recente(de('pot'));
  if (pot) { r.precos.pot = arr6(liq(pot)); r.precos.desc_pot = 0; if (!r.potencia) r.potencia = pot.kva; }
  const descs = [...new Set([...com, ...de('pot')].map(s => s.desc).filter(Boolean))];
  if (descs.length) avisos.push(`A fatura tem um desconto de ${descs.map(v => String(v).replace('.', ',')).join(' / ')} % só na parte comercial (a TAR não tem desconto): os preços passam para o simulador já com o desconto`);
  // A TAR vem à parte: passa só a comercialização (o simulador junta-lhe a TAR em vigor)
  r.tarIncluida = false;
  r.tseIncluida = !de('tse').length;
  const ks = Object.keys(r.periodos);
  const ciclo = opcao && /semanal/i.test(opcao[1]) ? 'Ciclo Semanal' : 'Ciclo Diário';
  const nivel = (opcao?.[2] || '').toLowerCase();
  r.ciclo = ks.includes('P') || nivel === 'tripla' ? `Tri-horário - ${ciclo}` : ks.includes('F') || nivel === 'dupla' ? `Bi-horário - ${ciclo}` : 'Simples';
  if (r.tarifaSocial) avisos.push('A fatura tem a Tarifa Social: fica ligada no simulador (o desconto aplica-se a todos os tarifários)');
  const lDg = de('dgeg')[0]; if (lDg) r.dgeg = lDg.preco;
  const lCav = de('cav')[0];
  if (lCav) { r.cav = lCav.preco; r.cavMensal = cavInteira(lCav.qtd); }
  else if (r.dias >= 28) { r.cav = 0; avisos.push('Esta fatura não tem Contribuição Audiovisual (isenção, por exemplo por consumo anual abaixo de 400 kWh): a CAV fica a 0 € no simulador'); }

  // Registos do contador: "Ponta - kWh | anterior | última fatura | última | a faturar | medido | estimado"
  const reg = {};
  for (const t of linhas) {
    const m = t.match(/^(Ponta|Cheias?|Vazio|Fora (?:de )?Vazio) - kWh \|(?: [\d.]+ \|){4} ([\d.]+) \| ([\d.]+)$/i);
    if (m) { const k = PER[m[1].toLowerCase()]; reg[k] = (reg[k] || 0) + num(m[2]) + num(m[3]); }
  }
  if (reg.V !== undefined && reg.P !== undefined && reg.C !== undefined) {
    const totReg = arr2(reg.V + reg.P + reg.C), somaPer = arr2(somar(r.periodos));
    if (totReg === somaPer) { r.contador = { V: reg.V, P: reg.P, C: reg.C }; r.contadorMetodo = 'exato'; }
    else {
      r.contador = repartir(Math.round(somaPer), { V: reg.V, P: reg.P, C: reg.C }); r.contadorMetodo = 'proporcional';
      avisos.push('Os registos do contador não batem com o consumo faturado: repartição pelas mesmas proporções');
    }
    r.verificacoes['registos do contador = kWh faturados'] = ok(totReg, somaPer);
  }

  // "Se tivesse optado pela tarifa regulada, pagaria pela potência e o consumo total" … "de eletricidade -25,94€, excluíndo IVA."
  // (a frase está partida em duas linhas, com o "Total Faturado" da outra coluna no meio)
  const vsReg = txt.match(/pagaria pela potência e o consumo total[\s\S]{0,80}?de eletricidade ([+-]?[\d.,]+) ?€/);
  if (vsReg) r.vsRegulada = num(vsReg[1]);
  const tot = txt.match(/^Total Faturado \| ([\d.,]+) ?€/m); if (tot) r.valorFatura = num(tot[1]);

  const somaKwh = arr2(somar(r.periodos));
  const iec = de('iec');
  if (iec.length) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, arr2(iec.reduce((a, s) => a + s.qtd, 0)));
  if (com.length && tarEn.length) r.verificacoes['kWh da energia = kWh da TAR'] = ok(arr2(com.reduce((a, s) => a + s.qtd, 0)), arr2(tarEn.reduce((a, s) => a + s.qtd, 0)));
  if (de('pot').length) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, de('pot').reduce((a, s) => a + s.qtd, 0));
  // "Acesso à Rede | 24,02% | 59,32€ (CIEG 33,81€)" no resumo da 1.ª página
  const tarDecl = txt.match(/([\d.,]+) ?€ \(CIEG [\d.,]+ ?€\)/);
  if (tarDecl) r.verificacoes['TAR das linhas = TAR declarada'] = ok(arr2([...tarEn, ...de('potTar')].reduce((a, s) => a + s.valor, 0)), num(tarDecl[1]));
  // O preço é o de antes do desconto: quantidade × preço × (1 − desconto) tem de dar o valor da linha
  const naoBatem = [...com, ...de('pot')].filter(s => Math.abs(s.qtd * s.preco * (1 - s.desc / 100) - s.valor) > 0.02).length;
  if (com.length) r.verificacoes['linhas em que quantidade × preço − desconto ≠ valor'] = ok(naoBatem, 0);
  const subt = txt.match(/^Subtotal \| ([\d.,]+) ?€/m);
  if (subt) r.verificacoes['soma das linhas = subtotal sem IVA'] = ok(arr2(sub.reduce((a, s) => a + s.valor, 0)), num(subt[1]));
  if (r.potencia && !ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// ---------------------------------------------------------------------------- GOLDENERGY
// "Período de Faturação | 22/08/2026 a 21/09/2026"; "Potência:" com "4,6 kVA/Simples" na linha de baixo. Tabela
// "descrição | início | fim | qtd unid | preço | valor | IVA%": potência com a TAR numa linha à parte ("Acesso às Redes
// Potência Contratada …" + "Potência Contratada …"); energia "Consumo Eletricidade Vazio|Ponta|Cheia medido|estimado"
// com a TAR já no preço, partida por IVA. Num contrato Simples a energia vem por registo do contador (Vazio/Ponta/Cheia,
// com o mesmo preço) — é a repartição real. O "Encargo Tarifa Social" é cobrado à parte, com o IVA da energia. As notas
// de crédito da campanha amigo vêm no mesmo PDF: não entram no tarifário.
function extrairGoldenergy(paginas) {
  const avisos = [];
  const linhas = paginas.flatMap(p => p.linhas).map(l => l.t);
  const txt = linhas.join('\n');
  const r = { comercializador: 'Goldenergy', periodos: {}, precos: {}, verificacoes: {} };
  const dmy = (d, m, a) => `${a}-${m}-${d}`;
  const arr2 = v => Math.round(v * 100) / 100;
  // Formato antigo (2024): ponto decimal ("0.2624 | 8.13", "Total Faturado | 179.33€"), unidades em maiúsculas ("31 DIA",
  // "-17 KWH", "1 UN"), "Período de faturação 18/12/2023 a 17/01/2024", "Potência Contratada: 6,90 kVA / Simples", o desconto
  // numa linha à parte a seguir a cada consumo ("Desconto Campanha Digital DD+FE 12% | -1.29 | 23") e linhas "já faturado"
  // (negativas) que tiram os dias já faturados na fatura anterior
  // (também só pelas linhas, quando faltam as páginas dos totais: "-17 KWH | 0.1476 |")
  const pontoDecimal = /^Total (?:Faturado|do documento|sem IVA) \| \d+\.\d{2} ?€/m.test(txt) || /\| -?\d+ (?:DIA|KWH|UN) \| -?\d+\.\d+ \|/.test(txt);
  const nm = s => pontoDecimal ? parseFloat(String(s).replace(/,/g, '')) : num(s);

  const per = txt.match(/Período de Faturação:? \|? ?(\d{2})\/(\d{2})\/(\d{4}) a (\d{2})\/(\d{2})\/(\d{4})/i);
  if (per) { r.inicio = dmy(per[1], per[2], per[3]); r.fim = dmy(per[4], per[5], per[6]); r.dias = diasEntre(r.inicio, r.fim); }
  const iPot = linhas.findIndex(t => /^Potência:\s*$/.test(t));
  const pc = (iPot >= 0 ? linhas.slice(iPot + 1, iPot + 3) : linhas).join('\n').match(/([\d,]+) kVA\/([^\n|]+)/)
    || txt.match(/Potência Contratada: ([\d,]+) kVA ?\/ ?([^\n|]+)/);
  if (pc) r.potencia = num(pc[1]);
  const opcao = pc?.[2].trim() || '';

  const REG = { 'vazio': 'V', 'fora vazio': 'F', 'fora de vazio': 'F', 'ponta': 'P', 'cheia': 'C', 'cheias': 'C', 'simples': 'S' };
  const sub = [], subGas = [];
  const descontos = [];
  let ultima = null;   // a linha a que se refere o desconto da linha seguinte
  for (const t of linhas) {
    // "Desconto Campanha Digital DD+FE 12% | -1.29 | 23", "Regresso (15%) | -0.28 | 23"
    const dl = t.match(/^((?:Desconto|Regresso|Campanha)[^|]*?(\d+(?:[.,]\d+)?) ?%\)?) \| (-?[\d.,]+) \| (\d+)$/);
    if (dl) { if (ultima) descontos.push({ nome: dl[1], pct: nm(dl[2].replace(',', '.')), valor: nm(dl[3]), iva: +dl[4], de: ultima }); continue; }
    // só as linhas com unidade (Dia/kWh/Mês): as das notas de crédito ("| 1 | 8,13 |") não têm
    const m = t.match(/^(.+?) \| (\d{2})\/(\d{2})\/(\d{4}) \| (\d{2})\/(\d{2})\/(\d{4}) \| (-?[\d.,]+) (Dia|Dias|kWh|Mês|Meses|UN) \| (-?[\d.,]+) \| (-?[\d.,]+) \| (\d+)$/i);
    if (!m) continue;
    const d = m[1].trim(), x = { qtd: nm(m[8]), preco: nm(m[10]), valor: nm(m[11]), iva: +m[12], de: dmy(m[2], m[3], m[4]), ate: dmy(m[5], m[6], m[7]) };
    ultima = x;
    let c;
    // Gás: "Termo Fixo", "Acesso às redes" (a TAR do termo fixo), "Consumo Gás Natural Escalão 1 BP < (0 - 220 m3/ano)
    // medido", a TOS ("Taxa de Ocupação do Subsolo do Município de CASCAIS | … | 1 UN | 3.00") e o ISP ("… GN")
    if (/^Termo Fixo$/i.test(d)) { x.tipo = 'gFixo'; subGas.push(x); continue; }
    if (/^Acesso às redes$/.test(d)) { x.tipo = 'gFixoTar'; subGas.push(x); continue; }
    if ((c = d.match(/^Consumo Gás Natural Escalão (\d)\b.*? (medido|estimado|já faturado)$/i))) {
      Object.assign(x, { tipo: 'gEnergia', escalao: +c[1], estimado: /estimado/i.test(c[2]), jaFaturado: /já faturado/i.test(c[2]) }); subGas.push(x); continue;
    }
    if ((c = d.match(/^Taxa de Ocupação do Subsolo(?: do Município)?(?: de)? (.+)$/i))) { x.tipo = 'gTos'; x.municipio = c[1].trim(); subGas.push(x); continue; }
    if (/^Imposto Especial de Consumo GN/i.test(d)) { x.tipo = 'gIsp'; subGas.push(x); continue; }
    if (/^Acesso às Redes Potência Contratada/.test(d)) x.tipo = 'potTar';
    else if (/^Potência Contratada/.test(d)) { x.tipo = 'potCom'; x.kva = d.match(/([\d,]+) ?kVA/)?.[1]; }
    else if ((c = d.match(/^Consumo Eletricidade (.+?) (medido|estimado|já faturado)$/i))) {
      x.tipo = 'energia'; x.reg = REG[c[1].toLowerCase()]; x.estimado = /estimado/i.test(c[2]); x.jaFaturado = /já faturado/i.test(c[2]);
      if (!x.reg) { avisos.push(`Período de energia não reconhecido: "${c[1]}"`); continue; }
    }
    else if (/^Contribuição Audiovisual/.test(d)) x.tipo = 'cav';
    else if (/DGEG/.test(d)) x.tipo = 'dgeg';
    else if (/^Imposto Especial de Consumo/.test(d)) x.tipo = 'iec';
    else if (/^Encargo Tarifa Social/.test(d)) x.tipo = 'tse';
    else { x.tipo = 'outro'; continue; }
    sub.push(x);
  }
  // Sem a 1.ª página (PDF incompleto): a potência e o período pelas linhas da potência
  if (!r.potencia) { const k = sub.find(s => s.kva)?.kva; if (k) r.potencia = num(k); }
  if (!per) {
    const pot = sub.filter(s => s.tipo === 'potCom' || s.tipo === 'potTar');
    if (pot.length) { r.inicio = pot.map(s => s.de).sort()[0]; r.fim = pot.map(s => s.ate).sort().at(-1); r.dias = diasEntre(r.inicio, r.fim); }
  }
  const de = tipo => sub.filter(s => s.tipo === tipo);
  const energia = de('energia');
  if (energia.some(s => s.estimado)) avisos.push('Fatura com consumo ESTIMADO');
  const porRegisto = {};
  // (as linhas "já faturado" contam a abater; os preços são os das linhas deste período)
  for (const s of energia) porRegisto[s.reg] = (porRegisto[s.reg] || 0) + s.qtd;
  const precoDe = regs => recente(energia.filter(s => regs.includes(s.reg) && !s.jaFaturado))?.preco;
  const ciclo = /semanal/i.test(opcao) ? 'Ciclo Semanal' : 'Ciclo Diário';
  if (/^Tri/i.test(opcao)) {
    r.ciclo = `Tri-horário - ${ciclo}`;
    for (const k of ['V', 'P', 'C']) if (porRegisto[k] !== undefined) { r.periodos[k] = porRegisto[k]; r.precos[k] = precoDe([k]); r.precos['desc_' + k] = 0; }
  } else if (/^Bi/i.test(opcao)) {
    r.ciclo = `Bi-horário - ${ciclo}`;
    r.periodos = { V: porRegisto.V || 0, F: (porRegisto.F || 0) + (porRegisto.P || 0) + (porRegisto.C || 0) };
    r.precos = { V: precoDe(['V']), desc_V: 0, F: precoDe(['F', 'P', 'C']), desc_F: 0 };
  } else {
    // Simples: tudo ao mesmo preço; os registos do contador ficam para a comparação de opções horárias
    r.ciclo = 'Simples';
    r.periodos = { S: somar(porRegisto) };
    r.precos = { S: precoDe(['S', 'V', 'F', 'P', 'C']), desc_S: 0 };
    if (porRegisto.V !== undefined && porRegisto.P !== undefined && porRegisto.C !== undefined) {
      r.contador = { V: porRegisto.V, P: porRegisto.P, C: porRegisto.C }; r.contadorMetodo = 'exato';
    }
    const precosEn = [...new Set(energia.filter(s => !s.jaFaturado).sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (precosEn.length > 1) avisos.push(`Preço da energia mudou dentro do período (${precosEn.map(fmtPreco).join(' → ')}): usado o mais recente`);
  }
  const pCom = recente(de('potCom')), pTar = recente(de('potTar'));
  if (pCom || pTar) { r.precos.pot = arr6((pCom?.preco || 0) + (pTar?.preco || 0)); r.precos.desc_pot = 0; r.potComercial = pCom?.preco; r.tarPotencia = pTar?.preco; }
  // Desconto em linhas à parte (formato antigo): a % da linha a seguir a cada consumo deste período
  const descEn = descontos.filter(x => x.de.tipo === 'energia');
  if (descEn.length) {
    const atuais = descEn.filter(x => !x.de.jaFaturado), pct = atuais.length ? atuais.slice().sort((a, b) => a.de.ate < b.de.ate ? 1 : -1)[0].pct : 0;
    for (const k of Object.keys(r.periodos)) r.precos['desc_' + k] = pct;
    const pcts = [...new Set(atuais.map(x => x.pct))];
    if (pcts.length > 1) avisos.push(`Desconto da energia diferente dentro do período (${pcts.join('% → ')}%): usado o mais recente`);
    avisos.push(`Desconto de ${pct}% na energia («${atuais[0]?.nome.replace(/\s*\d+(?:[.,]\d+)? ?%$/, '')}»): passa para o Desc. Energia do seu tarifário`);
    // (cada linha de desconto vem arredondada ao cêntimo: tolerância de meio cêntimo por linha)
    const dl = arr2(descEn.reduce((a, x) => a + x.valor, 0)), dc = arr2(-descEn.reduce((a, x) => a + x.de.valor * x.pct / 100, 0));
    r.verificacoes['descontos = % × energia'] = `${dl} vs ${dc} → ${Math.abs(dl - dc) <= 0.005 * descEn.length + 1e-9 ? 'OK' : 'FALHA'}`;
  }
  const descPot = descontos.filter(x => x.de.tipo === 'potCom');
  if (descPot.length) r.precos.desc_pot = descPot.at(-1).pct;
  r.tarIncluida = true;
  r.tseIncluida = !de('tse').length;
  if (de('cav').length) { r.cav = recente(de('cav')).preco; r.cavMensal = cavInteira(recente(de('cav')).qtd); }
  if (de('dgeg').length) r.dgeg = recente(de('dgeg')).preco;

  // Créditos da campanha amigo (nota de crédito no mesmo PDF: "Nota de Crédito NC … Valor a Devolver | 14,99€" e
  // "Valor Total a Pagar | 35,32€"), com IVA. Por omissão não entram no seu tarifário: são temporários (o código amigo
  // de quem adere e os créditos por amigos angariados), e o Desc. Fatura repete-se em todos os meses das vistas
  // alargadas. O painel deixa incluí-los no Desc. Fatura (opção da pessoa, para conferir esta fatura)
  const linhasCredito = [...txt.matchAll(/^(?:Oferta Fatura|Desconto)[^|\n]*Campanha Amigo[^|\n]* \|.*\| ([\d.,]+) \| (\d+)$/gm)];
  const creditos = linhasCredito.reduce((a, m) => a + num(m[1]) * (1 + +m[2] / 100), 0);
  const devolver = txt.match(/Nota de Crédito [^|\n]*Valor a Devolver \| ([\d.,]+) ?€/);
  const aPagar = txt.match(/Valor Total a Pagar \| ([\d.,]+) ?€/);
  if (devolver || creditos) {
    r.notaCredito = { valor: devolver ? num(devolver[1]) : arr2(creditos), motivo: linhasCredito.length ? 'campanha amigo' : null };
    if (aPagar) r.notaCredito.aPagar = num(aPagar[1]);
    avisos.push(`A fatura tem uma nota de crédito de ${fmtEuro(r.notaCredito.valor)}${r.notaCredito.motivo ? ` (${r.notaCredito.motivo})` : ''}. ` +
      'Por omissão não entra no seu tarifário, porque estes créditos são temporários, e o simulador compara com o valor da fatura antes do crédito' +
      (r.notaCredito.aPagar !== undefined ? ` (o valor a pagar é ${fmtEuro(r.notaCredito.aPagar)})` : '') +
      '. Pode incluí-la no «Desc. Fatura» do seu tarifário, na opção aqui em baixo. Nos tarifários da lista, os descontos amigo entram com a opção «Incluir desconto amigo»');
  }
  const reg1 = txt.match(/Tarifa Regulada, neste documento pagaria ([+-]?[\d.,]+) €/);
  const reg2 = txt.match(/em comparação com a Tarifa Regulada, neste documento beneficiou de ([\d.,]+) ?€/);
  if (reg1) r.vsRegulada = parseFloat(reg1[1].replace(',', '.')); else if (reg2) r.vsRegulada = parseFloat(reg2[1].replace(',', '.'));
  // Dual: a fatura do gás e a da eletricidade em documentos seguidos, cada um com o seu "Valor FT …" depois do resumo
  // ("Gás Natural | 4,21€ | s/IVA", "Eletricidade | 226,42€ | s/IVA"): conta o primeiro depois do da eletricidade
  const iEl = linhas.findIndex(t => /^Eletricidade \| [\d.,]+ ?€ \| s\/IVA/.test(t));
  const valorFT = (iEl >= 0 ? linhas.slice(iEl) : linhas).map(t => t.match(/Valor FT [^|\n]*\| ([\d.,]+) ?€/)).find(Boolean)
    || txt.match(/^Total (?:Faturado|do documento) \| ([\d.,]+) ?€/m);
  if (valorFT) r.valorFatura = nm(valorFT[1]);
  const gasFT = linhas.findIndex(t => /^Gás Natural \| [\d.,]+ ?€ \| s\/IVA/.test(t));
  const valorGas = gasFT >= 0 && linhas.slice(gasFT).map(t => t.match(/Valor FT [^|\n]*\| ([\d.,]+) ?€/)).find(Boolean);
  // Gás: termo fixo comercial + "Acesso às redes" (a TAR), energia com a TAR no preço ("Acesso de Energia … (0.0407€/kWh *
  // 58 kWh)" é só a parcela declarada), desconto em linhas à parte e linhas "já faturado" a abater, como na eletricidade
  const gde = tipo => subGas.filter(s => s.tipo === tipo);
  const gEn = gde('gEnergia'), gFx = gde('gFixo'), gFt = gde('gFixoTar');
  if (gEn.length) {
    const g = r.gas = { verificacoes: {}, tarIncluida: true };
    const fixos = [...gFx, ...gFt];
    const datas = fixos.length ? fixos : gEn.filter(s => !s.jaFaturado);
    g.inicio = datas.map(s => s.de).sort()[0]; g.fim = datas.map(s => s.ate).sort().at(-1); g.dias = diasEntre(g.inicio, g.fim);
    g.escalao = gEn[0].escalao;
    g.kwh = Math.round(gEn.reduce((a, s) => a + s.qtd, 0));
    // % do desconto da linha mais recente deste período (as das linhas "já faturado" anulam descontos de antes)
    const pct = l => { const d = descontos.filter(x => l.includes(x.de) && !x.de.jaFaturado); return d.length ? d.slice().sort((a, b) => a.de.ate < b.de.ate ? 1 : -1)[0].pct : 0; };
    g.precos = { energia: recente(gEn.filter(s => !s.jaFaturado))?.preco, fixo: fixos.length ? arr6((recente(gFx)?.preco || 0) + (recente(gFt)?.preco || 0)) : undefined,
                 desc_energia: pct(gEn), desc_fixo: pct(gFx.length ? gFx : gFt) };
    if (gFx.length && gFt.length && pct(gFx) !== pct(gFt))
      avisos.push(`Gás: o desconto do termo fixo (${pct(gFx)}%) não é o da TAR do termo fixo (${pct(gFt)}%): usado o do termo fixo`);
    const ps = [...new Set(gEn.filter(s => !s.jaFaturado).sort((a, b) => a.ate < b.ate ? -1 : 1).map(s => s.preco))];
    if (ps.length > 1) avisos.push(`Gás: preço da energia mudou dentro do período (${ps.map(fmtPreco).join(' → ')}): usado o mais recente`);
    if (gEn.some(s => s.estimado)) avisos.push('Gás: consumo ESTIMADO');
    if (g.precos.desc_energia || g.precos.desc_fixo)
      avisos.push(`Gás: desconto de ${g.precos.desc_energia}% na energia e de ${g.precos.desc_fixo}% no termo fixo: passa para o seu tarifário`);
    const tos = recente(gde('gTos')); if (tos) g.municipio = tos.municipio;
    if (valorGas) g.valorFatura = nm(valorGas[1]);
    const isp = gde('gIsp');
    if (isp.length) {
      const kIsp = Math.round(isp.reduce((a, s) => a + s.qtd, 0));
      g.verificacoes['consumo = kWh do imposto (ISP)'] = `${g.kwh} vs ${kIsp} → ${Math.abs(g.kwh - kIsp) <= 1 ? 'OK' : 'FALHA'}`;   // (± 1 kWh dos arredondamentos por sub-período)
    }
    const acG = [...txt.matchAll(/^Acesso de Energia Escalão \d[^|\n]*\| [\d.,]+ ?€ \([\d.,]+ ?€\/kWh \* (\d+) kWh\)/gm)];
    if (acG.length) g.verificacoes['kWh da TAR = consumo'] = ok(acG.reduce((a, m) => a + +m[1], 0), g.kwh);
    if (gFx.length) g.verificacoes['dias do período = dias do termo fixo'] = ok(g.dias, gFx.reduce((a, s) => a + s.qtd, 0));
    const totG = txt.match(/^Total de gás natural \| ([\d.,]+) ?€ \| s\/IVA/im);
    const linhasG = [...gEn, ...gFx, ...gFt];
    if (totG) g.verificacoes['soma das linhas = total do gás'] = ok(arr2(linhasG.reduce((a, s) => a + s.valor, 0) + descontos.filter(x => linhasG.includes(x.de)).reduce((a, x) => a + x.valor, 0)), nm(totG[1]));
    const conv = txt.match(/\| \d{2}\/\d{2}\/\d{4} \| \d+ \| (?:Real|Estimad\w*) \| (\d+(?:[.,]\d+)?) \| (\d+\.\d+) \| (\d+)$/m);
    if (conv) g.verificacoes['m³ × fator = kWh (das leituras)'] = ok(Math.round(nm(conv[1]) * parseFloat(conv[2])), +conv[3]);
  } else if (gFx.length || gFt.length)
    avisos.push(`A fatura do gás${valorGas ? ` (${fmtEuro(nm(valorGas[1]))})` : ''} não tem consumo: sem o preço da energia, o gás não passa para o simulador (termo fixo de ` +
      `${fmtPreco(arr6((recente(gFx)?.preco || 0) + (recente(gFt)?.preco || 0)))} €/dia, com a TAR)`);
  else if (/GÁS NATURAL/.test(txt) && !/Adira Gás/.test(txt))
    avisos.push('A parte do gás natural das faturas da Goldenergy ainda não é lida' + (valorGas ? ` (a fatura do gás, de ${fmtEuro(nm(valorGas[1]))}, fica de fora do total)` : ''));
  // Dual no formato antigo: um só total ("Total Gás Natural + Eletricidade | 80.32€", "Total Faturado | 95.64€"). Cada linha
  // tem o seu IVA: reparte-se o total pelas duas energias e confere-se a soma
  if (r.gas && /^Total Gás Natural \+ Eletricidade \|/m.test(txt) && r.valorFatura) {
    const comIva = l => l.reduce((a, s) => a + s.valor * (1 + s.iva / 100), 0);
    const el = comIva([...sub, ...descontos.filter(x => sub.includes(x.de))]), gas = comIva([...subGas, ...descontos.filter(x => subGas.includes(x.de))]);
    const conf = Math.abs(arr2(el + gas) - r.valorFatura) <= 0.02;
    r.verificacoes['eletricidade + gás (pelas linhas) = total da fatura'] = `${arr2(el + gas)} vs ${r.valorFatura} → ${conf ? 'OK' : 'FALHA'}`;
    if (conf) {
      r.totalComparar = arr2(el); r.gas.totalComparar = arr2(gas);
      avisos.push(`O total da fatura (${fmtEuro(r.valorFatura)}) junta o gás e a eletricidade: para comparar, repartido pelas linhas — eletricidade ${fmtEuro(r.totalComparar)}, gás ${fmtEuro(r.gas.totalComparar)}`);
    } else r.semComparar = r.gas.semComparar = 'o total da fatura junta o gás e a eletricidade';
  }
  if (!/Goldenergy|GOLD ENERGY/i.test(txt))
    avisos.unshift('Esta parte do PDF não diz o comercializador: pelo formato das linhas, parece uma fatura da Goldenergy');

  const somaKwh = somar(porRegisto);
  if (de('iec').length) r.verificacoes['consumo = kWh do IEC'] = ok(somaKwh, de('iec').reduce((a, s) => a + s.qtd, 0));
  // a TAR da potência pode vir partida (preços novos a 1 de janeiro): somam-se as linhas
  const potTarDias = de('potTar').reduce((a, s) => a + s.qtd, 0), potTarValor = de('potTar').reduce((a, s) => a + s.valor, 0);
  if (pTar) r.verificacoes['dias do período = dias da potência'] = ok(r.dias, potTarDias);
  // "Total de Acessos de Eletricidade: 24.76 €" = TAR da potência + "Acessos de Energia … (0,0607 €/kWh * 151 kWh)"
  const totAcessos = txt.match(/Total de Acessos de Eletricidade: ([\d.]+) €/);
  const acessosEn = [...txt.matchAll(/Acessos de Energia [^|\n]*\| ([\d,]+)€ \(([\d,]+) €\/kWh \* (\d+) kWh\)/g)];
  if (acessosEn.length) r.verificacoes['kWh da TAR = consumo'] = ok(acessosEn.reduce((a, m) => a + +m[3], 0), somaKwh);
  // (no formato antigo, "Total de Acessos de Electricidade: 19,81 €", a TAR da energia não vem discriminada: só a soma)
  const totEl = txt.match(/^Total de eletricidade \| ([\d.,]+) ?€ \| s\/IVA/im);
  const linhasEl = sub.filter(s => /^(energia|potCom|potTar)$/.test(s.tipo));
  if (totEl && pontoDecimal) r.verificacoes['soma das linhas = total da eletricidade'] = ok(arr2(linhasEl.reduce((a, s) => a + s.valor, 0) + descontos.filter(x => linhasEl.includes(x.de)).reduce((a, x) => a + x.valor, 0)), nm(totEl[1]));
  if (totAcessos && pTar && acessosEn.length) r.verificacoes['TAR das linhas = TAR declarada'] = ok(arr2(potTarValor + acessosEn.reduce((a, m) => a + num(m[1]), 0)), parseFloat(totAcessos[1]));
  if (r.potencia && !ESCALOES_BTN.includes(r.potencia)) avisos.push(`Potência ${r.potencia} kVA fora dos escalões BTN normais`);
  r.avisos = avisos;
  return r;
}

// Avisos e acertos que dependem da data de hoje (o simulador compara com as ofertas de hoje)
function ajustarAHoje(r, hoje) {
  const av = r.avisos;
  // Desconto com data de fim: se já acabou (no fim do período ou antes de hoje) não passa para o tarifário
  const descontos = [[r.desconto, r.precos, r.fim, 'Desconto', r], [r.gas?.desconto, r.gas?.precos, r.gas?.fim, 'Gás: desconto', r.gas]];
  for (const [d, precos, fim, rotulo, alvo] of descontos) {
    if (!d || !precos) continue;
    if (d.ate <= (fim || '') || d.ate < hoje) {
      for (const k of Object.keys(precos)) if (k.startsWith('desc_')) precos[k] = 0;
      alvo.semComparar = `a fatura tem o desconto de ${d.pct}%, que ${d.ate < hoje ? 'terminou' : 'termina'} e não passou para o simulador`;
      av.push(`${rotulo} de ${d.pct}% ${d.ate < hoje ? 'terminou' : 'termina'} a ${fmtData(d.ate)}: não foi passado para o seu tarifário`);
    } else av.push(`${rotulo} de ${d.pct}% em vigor até ${fmtData(d.ate)}`);
  }
  // A eletricidade muda de preços a 1 de janeiro, o gás a 1 de outubro
  if (r.potencia && r.fim && r.fim < hoje.slice(0, 4) + '-01-01')
    av.push('Fatura de um ano anterior: os preços da eletricidade mudam a 1 de janeiro — confirme os preços atuais do seu contrato');
  const anoGas = d => (d.slice(5) >= '10-01' ? +d.slice(0, 4) : +d.slice(0, 4) - 1);
  if (r.gas?.fim && anoGas(r.gas.fim) < anoGas(hoje))
    av.push('Gás: fatura de um ano gás anterior (muda a 1 de outubro) — confirme os preços atuais do seu contrato');
  r.avisos = [...new Set(av)];
}

// Município da TOS (gás), com a lista do simulador: o da fatura escrito como na lista; se a fatura não o indica,
// a localidade da morada quando é um dos municípios da lista. Só acerta se a localidade for a sede do concelho
// ("Fazendas de Almeirim" não é município e fica por indicar), por isso fica um aviso para o confirmar.
function municipioTOS(r, paginas, municipios) {
  const g = r.gas;
  if (g?.municipio?.startsWith('[')) delete g.municipio;   // tapado no texto sem dados pessoais = não indicado
  if (!g || !municipios?.length) return;
  const norm = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const lista = new Map(municipios.map(m => [norm(m), m]));
  if (g.municipio) {
    const m = lista.get(norm(g.municipio));
    if (m) g.municipio = m;
    else { r.avisos.push(`Gás: o município da TOS na fatura (${g.municipio}) não está na lista do simulador — escolha-o no simulador`); delete g.municipio; }
    return;
  }
  const localidade = clienteDaFatura(paginas).localidade;
  const m = localidade && lista.get(norm(localidade));
  if (!m) return;
  g.municipio = m; g.municipioDaMorada = true;
  r.avisos = r.avisos.filter(a => !/não indica o município da TOS/.test(a));
  r.avisos.push(`Gás: a fatura não indica o município da TOS — usado ${m}, a localidade da morada. Confirme-o: a localidade pode não ser a sede do seu concelho`);
}

// ============================================================================ PARÂMETROS PARA OS SIMULADORES

// Devolve URLSearchParams no formato dos links de partilha: eletricidade (z=2, "O Meu Tarifário"),
// comparacao (Tri-horário diário com os registos do contador + "Tarifário Personalizado" com os preços e os
// descontos da fatura, nos 14 valores de 'x') e gas (g=1, "O Meu Tarifário").
export function paraParametros(r) {
  const res = {};
  // Opções do Meu Tarifário / Personalizado: TAR incluída (e, p), TSE incluída (t), CAV por mês inteiro (m)
  const flagsEl = (r.tarIncluida ? 'ep' : '') + (r.tseIncluida === false ? '' : 't') + (r.regIva23 ? 'r' : '') + (r.perdasAut ? 'l' : '') + (r.cavMensal ? 'm' : '');
  // % das perdas cobradas à parte, a da fatura (o simulador põe-na como manual: mpp no Meu, xpp no Personalizado)
  const pctPerdas = r.perdasAut && r.perdasPct > 0 ? String(r.perdasPct) : null;
  if (r.potencia && r.ciclo && r.inicio) {
    const base = { z: '2', p: String(r.potencia), a: r.inicio.replace(/-/g, ''), b: r.fim.replace(/-/g, '') };
    const p = new URLSearchParams({ ...base, c: CICLO_COD[r.ciclo] });
    for (const [k, cod] of [['S', 's'], ['V', 'v'], ['F', 'f'], ['P', 't'], ['C', 'k']]) if (r.periodos[k]) p.set(cod, String(r.periodos[k]));
    const pr = r.precos;
    p.set('m', [pr.S, pr.V, pr.F, pr.P, pr.C, pr.pot, pr.desc_S ?? pr.desc_V ?? 0, pr.desc_pot ?? 0, pr.desc_fat ?? 0, pr.acres_fat ?? 0, pr.reg ?? 0].map(v => v ?? 0).join(','));
    p.set('mf', flagsEl);
    // ERS por período (bi/tri, ex.: G9): mr = V, F, P, C; o m leva a média pesada pelos kWh
    if (pr.regPer) p.set('mr', ['V', 'F', 'P', 'C'].map(k => pr.regPer[k] ?? '').join(','));
    if (pctPerdas) p.set('mpp', pctPerdas);
    if (r.tarifaSocial) p.set('fl', 'T');
    // CAV da fatura (normal 2,85 €, reduzida 1 € ou isenta), sempre que se sabe: senão ficava a de uma fatura
    // lida antes (ex.: a 0 € de uma fatura isenta)
    const cv = [0, 1, 2.85].includes(r.cav) ? String(r.cav) : null;
    if (cv !== null) p.set('cv', cv);
    // Taxa DGEG da fatura (0,07 € residencial ou 0,35 € não residencial, as duas opções do simulador), pela mesma razão
    const dg = [0.07, 0.35].includes(r.dgeg) ? String(r.dgeg) : null;
    if (dg !== null) p.set('dg', dg);
    res.eletricidade = p;
    // (acima de 20,7 kVA só há um tri-horário: não há opções horárias para comparar)
    if (r.contador?.P !== undefined && !/^Tri/.test(r.ciclo) && r.potencia <= 20.7) {
      const q = new URLSearchParams({ ...base, c: 'TD', v: String(r.contador.V), t: String(r.contador.P), k: String(r.contador.C), fl: r.tarifaSocial ? 'CT' : 'C' });
      // x: preços S, pot S, V bi, F bi, pot bi, V/C/P tri, pot tri, regulação, desc. energia %, desc. potência %,
      // desc. fatura €, acrés. fatura € — o desconto da energia é um só, como no "O Meu Tarifário"
      const descontos = [pr.desc_S ?? pr.desc_V ?? 0, pr.desc_pot ?? 0, pr.desc_fat ?? 0, pr.acres_fat ?? 0];
      q.set('x', (r.ciclo === 'Simples'
        ? [pr.S, pr.pot, 0, 0, 0, 0, 0, 0, 0, pr.reg ?? 0, ...descontos]
        : [0, 0, pr.V, pr.F, pr.pot, 0, 0, 0, 0, pr.reg ?? 0, ...descontos]).join(','));
      q.set('xf', flagsEl);
      if (pctPerdas) q.set('xpp', pctPerdas);
      // ERS por período da fatura bi-horária nos campos do Personalizado bi (V e F bi, V/C/P tri)
      if (pr.regPer && r.ciclo !== 'Simples') q.set('xr', [pr.regPer.V ?? '', pr.regPer.F ?? '', '', '', ''].join(','));
      if (cv !== null) q.set('cv', cv);
      if (dg !== null) q.set('dg', dg);
      res.comparacao = q;
    }
  }
  const temGas = !!(r.gas?.escalao && r.gas.inicio);
  if (temGas) {
    const g = r.gas, pg = g.precos;
    const q = new URLSearchParams({ g: '1', esc: String(g.escalao), a: g.inicio.replace(/-/g, ''), b: g.fim.replace(/-/g, ''), kwh: String(g.kwh) });
    if (g.municipio) q.set('mun', g.municipio);
    q.set('m', [pg.energia, pg.fixo, pg.desc_energia, pg.desc_fixo, 0, 0].join(','));
    if (g.tarIncluida) q.set('mf', 'ef');
    if (g.tarifaSocial) q.set('fl', 'T');
    res.gas = q;
  }
  // Dual (formato próprio: pot com 2 casas, datas ISO, consumos ekwh/evbi/…, Meu Tarifário com 11 valores
  // da eletricidade + 6 do gás). Leva só a energia que a fatura tem: a parte em falta vai vazia em 'm'
  // e sem letras em 'mf', e o simulador mantém o que lá está.
  const temEl = !!(r.potencia && r.ciclo && r.inicio);
  if (temEl || temGas) {
    const q = new URLSearchParams({ d1: temEl ? r.inicio : r.gas.inicio, d2: temEl ? r.fim : r.gas.fim });
    if (temEl) {
      const per = r.periodos;
      // ekwh leva sempre o total (é o que a Simulação Rápida do Dual mostra)
      q.set('pot', r.potencia.toFixed(2)); q.set('ciclo', r.ciclo); q.set('ekwh', somar(per));
      if (/^Bi/.test(r.ciclo)) { q.set('evbi', per.V); q.set('efv', per.F); }
      else if (/^Tri/.test(r.ciclo)) { q.set('evtri', per.V); q.set('epp', per.P); q.set('ech', per.C); }
    }
    if (temGas) { q.set('esc', r.gas.escalao); q.set('gkwh', r.gas.kwh); if (r.gas.municipio) q.set('mun', r.gas.municipio); }
    const pr = r.precos, pg = r.gas?.precos;
    const vEl = temEl ? [pr.S, pr.V, pr.F, pr.P, pr.C, pr.pot, pr.desc_S ?? pr.desc_V ?? 0, pr.desc_pot ?? 0, pr.desc_fat ?? 0, pr.acres_fat ?? 0, pr.reg ?? 0].map(v => v ?? 0) : Array(11).fill('');
    const vGas = temGas ? [pg.energia, pg.fixo, pg.desc_energia, pg.desc_fixo, 0, 0] : Array(6).fill('');
    q.set('mm', 't');
    const flDual = (temEl && r.tarifaSocial ? 'T' : '') + (temGas && r.gas.tarifaSocial ? 'G' : '');
    if (flDual) q.set('fl', flDual);
    q.set('m', [...vEl, ...vGas].join(','));
    if (temEl && pr.regPer) q.set('mr', ['V', 'F', 'P', 'C'].map(k => pr.regPer[k] ?? '').join(','));
    if (temEl && pctPerdas) q.set('mpp', pctPerdas);
    // CAV e DGEG da fatura (as opções do Dual, como no simulador de eletricidade), sempre que se sabem
    if (temEl && [0, 1, 2.85].includes(r.cav)) q.set('cv', String(r.cav));
    if (temEl && [0.07, 0.35].includes(r.dgeg)) q.set('dg', String(r.dgeg));
    q.set('mf', (temEl ? flagsEl : '') + (temGas && r.gas.tarIncluida ? 'EF' : ''));
    res.dual = q;
  }
  return res;
}

// Atalho: ficheiro → { resultado, parametros }
export async function lerFatura(dados, opcoes = {}) {
  const resultado = extrair(await lerPDF(dados, opcoes), opcoes);
  if (!resultado.comercializador)
    throw erro('NAO_SUPORTADO', `Ainda não sabemos ler faturas deste comercializador. Por agora: ${SUPORTADOS}.` +
        (resultado.avisos?.length ? ' ' + resultado.avisos.join(' ') : ''));
  return { resultado, parametros: paraParametros(resultado) };
}

// ============================================================================ TEXTO SEM DADOS PESSOAIS
// Para alargar o leitor a outros comercializadores: o texto da fatura tal como o leitor o vê (é com ele que
// se escreve um extrator novo), sem nome, morada, NIF, CPE/CUI, IBAN, números de contrato, cliente, contador
// e documento, telefones, e-mails, ligações pessoais e códigos de barras. É automático e por isso não é
// infalível — a pessoa revê o texto antes de o enviar.

// Palavras de fatura que aparecem em células só com maiúsculas e que não são nomes de pessoas
const PALAVRAS_FATURA = new Set(('TOTAL FATURA FATURAS LUZ GÁS GAS TAXAS IMPOSTOS OUTROS ENCARGOS PLANO AMIGO MENSAGENS CONSUMOS ' +
  'SERVIÇOS SERVICOS IVA CAV DGEG IEC ISP TOS EDP ENDESA COMERCIAL ENERGIA ELETRICIDADE ELÉTRICA NATURAL CPE CUI NIF IBAN BTN TAR CIEG ' +
  'ERSE KVA KWH ADERIR EUR ATCUD VALOR PAGAR DEBITAR DÉBITO DIRETO POTÊNCIA POTENCIA CONTRATADA SIMPLES VAZIO PONTA CHEIAS CHEIA ' +
  'CONTADOR LEITURA LEITURAS REAL REAIS ESTIMADA ESTIMADO DADOS CONTRATO CLIENTE PERÍODO PERIODO FATURAÇÃO FATURACAO DESCONTO ' +
  'SALDO ATUAL ANTERIOR MOVIMENTOS CONTA PAGAMENTO PAGAMENTOS DESCRIÇÃO NÚMERO EMISSÃO DATA RESUMO DETALHE INFORMAÇÃO').split(' '));
const LIGACOES_NOME = new Set(['DA', 'DE', 'DO', 'DAS', 'DOS', 'E', 'Y']);
// Forma jurídica no fim do nome de uma empresa ("Nome do Cliente: Firma Apelido, Unipessoal Lda", EDP empresas): conta
// para reconhecer o nome, mas estas palavras não se tapam no resto do texto
const FORMA_JURIDICA = new Set(['LDA', 'LDA.', 'LIMITADA', 'UNIPESSOAL', 'UNIP.', 'SA', 'S.A.', 'CRL', 'SOCIEDADE', 'COOPERATIVA']);
// Morada: as palavras inequívocas em qualquer ponto da célula; as que também aparecem em texto corrido
// ("dar lugar a", "quinta-feira") só no início da célula e com maiúscula — há faturas com cada palavra do texto
// corrido numa célula ("pode | dar | lugar | à", MEO Energia)
// (o tarifário "Casa & Estrada" da Galp não é uma morada)
const RUA_FORTE = /\b(Rua|R\.\s|Avenida|Av\.|Travessa|Tv\.|Largo|Praça|Praceta|(?<!Casa & )Estrada|Estr\b|Calçada|Alameda|Morada)\b/i;
const RUA_INICIO = new RegExp('^\\s*(' + ['Lugar', 'Quinta', 'Bairro', 'Urbanização', 'Urb\\.', 'Edifício', 'Edif\\.', 'Lote', 'Caminho', 'Beco', 'Rotunda']
  .flatMap(w => [w, w.toUpperCase()]).join('|') + ')(?!\\p{L})', 'u');
const RUA = { test: c => RUA_FORTE.test(c) || RUA_INICIO.test(c) };
// Abreviaturas da rua no início da célula, em maiúsculas e sem ponto ("R LOCALIDADE NOME 159 RC DTO", Ibelectra)
const RUA_ABREV = /^\s*(?:R|AV|TV|TRAV|LG|PCT|URB|QTA|BR|ESTR|CAM)\.?\s+\p{Lu}/u;
// (também abreviados: "B. COMERCIAL PORTUGUÊS", "CX. CRÉDITO AGRÍCOLA", na Repsol)
const BANCO = /\b(Banco|BCP|CGD|Caixa Geral|Santander|Millennium|Novo Banco|BPI|Crédito Agrícola|Montepio|ActivoBank|Bankinter|Moey|Revolut|N26|BES|Banif|Bankia|EuroBic|Banco CTT|UCI|ABANCA|BBVA|WiZink|Deutsche Bank)\b|\bB\.\s?(?:COMERCIAL|PORTUGU|ESP[IÍ]RITO|INTERNACIONAL)|\bCX\.\s?(?:GERAL|CR[ÉE]DITO)/i;

// Nome(s) do titular e localidade da morada. Servem para tapar o texto copiado e, no gás, para o município da
// TOS quando a fatura não o indica (municipioTOS).
function clienteDaFatura(paginas) {
  // 1) Nome do titular, encontrado (a) a seguir a um rótulo — "NOME DO TITULAR: …", "Nome: …", ou um rótulo
  //    sozinho ("Nome do titular", "Titular do contrato") com o nome na linha de baixo — e (b) no bloco da morada
  //    da 1.ª página: célula só em maiúsculas logo acima de uma rua ou de um código postal. Tapa-se em todo o
  //    texto, e cada palavra do nome também sozinha ("JOAN, sabia…"). Não basta estar em maiúsculas: há faturas
  //    com títulos assim ("INFORMAÇÃO DO CONSUMO", "PAGAMENTO POR TRANSFERENCIA") e tapá-los apagava "consumo" e "por".
  const nomes = new Set();
  const ehNome = s => {
    const pals = s.split(/\s+/).filter(Boolean);
    return pals.length >= 2 && pals.length <= 7 && /^[\p{L}' .-]+$/u.test(s) && pals.filter(w => !LIGACOES_NOME.has(w.toUpperCase())).length >= 2;
  };
  const ehEmpresa = s => {
    const pals = s.split(/[\s,]+/).filter(Boolean);
    return pals.length >= 2 && pals.length <= 8 && /^[\p{L}\d' .,&-]+$/u.test(s) && FORMA_JURIDICA.has(pals.at(-1).toUpperCase())
      && pals.some(w => !FORMA_JURIDICA.has(w.toUpperCase()) && !LIGACOES_NOME.has(w.toUpperCase()));
  };
  // Com um rótulo forte ("Nome do Cliente:", "Titular do Contrato:", "Nome do Titular:"), também nomes com algarismos e
  // sem forma jurídica (um clube: "Clube Exemplo 1900 Futebol Clube", EDP empresas): duas palavras e não só de fatura
  const ehNomeRotulado = s => {
    const pals = s.split(/[\s,]+/).filter(Boolean);
    return pals.length >= 2 && pals.length <= 8 && /^[\p{L}\d' .,&-]+$/u.test(s)
      && pals.filter(w => /\p{L}{2,}/u.test(w) && !LIGACOES_NOME.has(w.toUpperCase())).length >= 2
      && !pals.every(w => PALAVRAS_FATURA.has(w.toUpperCase()) || LIGACOES_NOME.has(w.toUpperCase()) || !/\p{L}/u.test(w));
  };
  // "NOME - NIF: …" → "NOME"; mas se o que vem depois do " - " não parece um rótulo (sem ":" nem algarismos),
  // faz parte do nome (Coopérnico: "Nome Apelido - Apelido XX")
  const semRotuloNoFim = s => {
    const [antes, ...depois] = s.split(/\s+[-–]\s+/);
    return (depois.length && !/[:\d]/.test(depois.join(' ')) ? s.replace(/\s+[-–]\s+/g, ' ') : antes).trim();
  };
  for (const p of paginas) p.linhas.forEach((l, j) => {
    const celulas = l.t.split(' | ').map(c => c.trim());
    celulas.forEach((c, k) => {
      const m = c.match(/^(nome do titular|titular do contrato|nome do cliente|titular|cliente|nome)\s*:\s*(.*)$/i);
      if (!m) return;
      // "Titular: Nome" na mesma célula, ou "Titular: | Nome" com o nome na célula seguinte (G9)
      const v = semRotuloNoFim(m[2] || celulas[k + 1] || '');
      if (ehNome(v) || ehEmpresa(v) || (/^(?:nome do titular|titular do contrato|nome do cliente)$/i.test(m[1]) && ehNomeRotulado(v))) nomes.add(v);
    });
    // (também "Nome" sozinho: Luzboa, "Nome | CPE" com o nome e o CPE na linha de baixo; para não tomar por nome a linha
    // de uma tabela com "Nome" no cabeçalho, não pode ser feita só de palavras de fatura)
    if (celulas.some(c => /^(nome do titular|titular do contrato|nome do cliente|titular|nome)$/i.test(c))) {
      const v = semRotuloNoFim((p.linhas[j + 1]?.t || '').split(' | ')[0]);
      // (empresas também: "Nome - Soluções Imobiliárias, Lda" debaixo de "TITULAR DO CONTRATO | RESUMO DA FATURA", EZU)
      if ((ehNome(v) || ehEmpresa(v)) && !v.split(/\s+/).every(w => PALAVRAS_FATURA.has(w.toUpperCase()) || LIGACOES_NOME.has(w.toUpperCase()))) nomes.add(v);
    }
  });
  const p1 = paginas[0]?.linhas || [];
  p1.forEach((l, j) => {
    const morada = p1.slice(j + 1, j + 3).some(x => x.t.split(' | ').some(c => RUA.test(c) || /\b\d{4}-\d{3}\b/.test(c)));
    if (!morada) return;
    for (const cel of l.t.split(' | ')) {
      const c = cel.trim();
      if (/^[A-ZÀ-ÖØ-Ý' .-]+$/.test(c) && ehNome(c) && !c.split(/\s+/).every(w => PALAVRAS_FATURA.has(w) || LIGACOES_NOME.has(w))) nomes.add(c);
    }
  });
  // 2) Localidade do cliente: a do 1.º código postal depois do nome na 1.ª página (antes pode vir a sede do
  //    comercializador)
  let localidade = null;
  const iNome = p1.findIndex(l => [...nomes].some(n => l.t.includes(n)));
  if (iNome >= 0) for (const l of p1.slice(iNome)) {
    const m = l.t.split(' | ').map(c => c.trim().match(/^\d{4}-\d{3}\s+(.+)$/)).find(Boolean);
    if (m) { localidade = m[1].trim(); break; }
  }
  // 3) Números de cliente, contrato, conta e instalação pelo rótulo: podem ter só 4–6 algarismos (G9: "Nº cliente: | 87036",
  //    "Nº contrato: 157328"), e por isso escapavam à regra dos 7 ou mais algarismos
  const numeros = new Set();
  for (const p of paginas) for (const l of p.linhas)
    // (também com o "Nº" depois — "Contrato Nº: 15727" — e "Local Consumo: 47674", Repsol)
    for (const m of l.t.matchAll(/(?:^|\| |\s)(?:N\.?[º°]\s*(?:de\s+)?)?(?:cliente|contrato|conta|instala[çc][ãa]o|local(?: de)? consumo)(?:\s+N\.?[º°])?\s*:\s*(?:\|\s*)?([A-Z0-9][A-Z0-9/-]{3,})/gi))
      if (/\d{4}/.test(m[1])) numeros.add(m[1]);
  return { nomes, localidade, numeros };
}

export function textoSemDadosPessoais(paginas, { comercializador } = {}) {
  const { nomes, localidade, numeros } = clienteDaFatura(paginas);
  // as ligações ('dos', 'das'…) comparam-se em maiúsculas: num nome escrito em minúsculas, um 'dos' tapava todos os 'dos' do
  // texto ("Repartição dos custos da tarifa social" deixava de ser lido). As palavras de fatura não: um apelido 'Luz' fica tapado
  const palavrasNome = new Set([...nomes].flatMap(n => n.split(/[\s,]+/)).filter(w => w.length >= 3 && !LIGACOES_NOME.has(w.toUpperCase())
    && !PALAVRAS_FATURA.has(w) && !FORMA_JURIDICA.has(w.toUpperCase()) && /\p{L}/u.test(w)));   // (só palavras com letras: um «1900» do nome tapava esse número em todo o texto)
  // o PDF às vezes cola duas palavras do nome sem espaço ("APELIDONOME"): também se procuram coladas duas a duas
  for (const n of nomes) {
    const pals = n.split(/[\s,]+/).filter(w => w && !LIGACOES_NOME.has(w.toUpperCase()) && !FORMA_JURIDICA.has(w.toUpperCase()));
    for (let i = 0; i + 1 < pals.length; i++) palavrasNome.add(pals[i] + pals[i + 1]);
  }
  const palavrasRe = set => set.size
    ? new RegExp(`(?<!\\p{L})(${[...set].map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?!\\p{L})`, 'giu') : null;
  const reNome = palavrasRe(palavrasNome);
  // O nome inteiro tapa-se antes de tudo: num nome com algarismos ("Clube Exemplo 1900 …"), palavra a palavra os
  // algarismos ficavam à vista
  const reNomeInteiro = nomes.size ? new RegExp(`(?<!\\p{L})(${[...nomes].sort((a, b) => b.length - a.length)
    .map(n => n.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|')})(?!\\p{L})`, 'giu') : null;
  const reNumeros = numeros.size
    ? new RegExp(`(?<![\\w/-])(${[...numeros].map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w/-])`, 'g') : null;
  // A localidade tapa-se em todo o texto: também aparece noutros sítios, como o município da TOS ("M. Almeirim")
  const localidades = new Set((localidade || '').split(/\s+/).filter(w => w.length >= 3 && /^\p{L}+$/u.test(w) && !LIGACOES_NOME.has(w.toUpperCase())));
  const reLocal = palavrasRe(localidades);

  // Os números trocam-se por marcas numeradas: o mesmo número dá sempre a mesma marca, por isso documentos
  // diferentes (fatura da luz, do gás, notas de débito) continuam distintos no texto, sem mostrar os números
  const marcas = new Map();
  const marca = n => { if (!marcas.has(n)) marcas.set(n, marcas.size + 1); return `[NÚMERO-${marcas.get(n)}]`; };   // sem espaços: os leitores tomam o número por uma só palavra

  const limparCelula = c => {
    if (/^[A-Za-z0-9:;$*]{20,}$/.test(c.trim())) return '[CÓDIGO]';   // linhas de códigos de barras/QR em texto
    if (RUA.test(c) || RUA_ABREV.test(c)) return '[MORADA]';
    if (BANCO.test(c)) return '[BANCO]';
    if (/\b\d{4}-\d{3}\b/.test(c)) return '[CÓDIGO POSTAL E LOCALIDADE]';
    return c
      .replace(reNomeInteiro || /$^/, '[NOME]')
      // ATCUD (código da série + número do documento): "ATCUD: J66HBM92-123456", também sozinho numa célula
      .replace(/\b(?=[A-Z0-9]{0,7}\d)(?=[A-Z0-9]{0,7}[A-Z])[A-Z0-9]{8}-\d{3,}\b/g, '[ATCUD]')
      // número da fatura com espaços nos milhares ("Fatura: FA ME26/2 048 806", MEO Energia): a marca do número junto
      .replace(/(Fatura:?\s*[A-Z]{1,4}[\s.]?[A-Z0-9]{2,6}\/)(\d{1,3}(?: \d{3})+)\b/g, (m, a, n) => a + marca(n.replace(/ /g, '')))
      .replace(/https?:\/\/([^\/\s|]+)[^\s|]*/g, 'https://$1/…')                          // ligações pessoais (QR, área de cliente)
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[EMAIL]')
      .replace(/\bPT\s?\d{2}[\d\s*]{18,}\d/g, '[IBAN]')
      .replace(/\bPT\s?\d{4}(?:\s?\d{2,4}){3,6}\s?[A-Z]{2}\b/g, '[CPE]')                 // CPE (luz) e CUI (gás)
      .replace(/\b[29]\d{2}(?:[\s.-]\d{2,3}){2,3}\b/g, '[TELEFONE]')   // também com pontos ou hífenes ("912.345.678")
      // referência Multibanco ("Referência: 593 132 137") e cartões já meio tapados pelo comercializador ("XXXXXXX57628X")
      .replace(/(Refer[êe]ncia:?\s*)\d{3}\s?\d{3}\s?\d{3}\b/gi, '$1[REFERÊNCIA]')
      .replace(/\bX{3,}\d+X*\b/g, '[CARTÃO]')
      .replace(/^(\s*Balc[ãa]o:\s*)\S.*$/i, '$1[BALCÃO]')
      // referência Multibanco sozinha na célula (o rótulo "Referência" numa linha acima)
      .replace(/^\s*\d{3} \d{3} \d{3}\s*$/, '[REFERÊNCIA]')
      // números de cliente/contrato encontrados pelo rótulo (clienteDaFatura)
      .replace(reNumeros || /$^/, marca)
      // Números de cliente/conta/código amigo com letras à frente (C0097275, CG2936941, MGM2936941)
      .replace(/\b[A-Z]{1,4}\d{6,}\b/g, marca)
      // NIF, contrato, cliente, contador, documento (7 ou mais dígitos) — mas não as casas decimais dos preços (0,14870385)
      .replace(/(?<![\d,.])\d{7,}(?![\d,])/g, marca)
      .replace(reNome || /$^/, '[NOME]')
      .replace(reLocal || /$^/, '[LOCALIDADE]')
      // célula com parte do nome tapada e o resto só palavras em maiúsculas (ex.: "[NOME] PALAVRASCOLADAS [NOME]"):
      // tapa-se toda
      .replace(/^(?=.*\[NOME\])(?:\[NOME\]|[A-ZÀ-ÖØ-Ý'.-]{2,}|\s)+$/, '[NOME]');
  };

  // Porta, andar ou lote noutra coluna da linha da rua ("[MORADA] | 12 2EQ"): só a célula da rua era tapada.
  // Só células com essa forma (começam pelo número da porta, ou "Lote 3", "R/C"), para não tapar "G9, S.A."
  // (também "palavra + número", ex.: "Moradia 12a", "Andar 3", e as palavras habituais dos complementos)
  const complementoMorada = c => c.length <= 16 && !/[€:@[\]]|kWh|\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}|\bde\b/i.test(c)
    && (/^(?:(?:n\.?\s?[º°o]\s*)?\d{1,4}(?:\s?[A-Z])?(?:[\s,.-].*)?|(?:lote|lt\.?|bloco|bl\.?|r\/c|rc|cv|andar|piso|fra[cç]{1,2}[ãa]o|fr\.?|porta|casa|moradia|vivenda|edif[ií]cio|edif\.?|pr[ée]dio|torre|apartamento|apart\.?|apt\.?|quinta|vila|loja|cave|s[óo]t[ãa]o)\b.*)$/i.test(c)
      || /^\p{L}{2,12}\.?\s+\d{1,4}\s?\p{L}{0,3}$/u.test(c));
  // Rótulo "Morada…" numa célula e a morada na seguinte ("Morada Fiscal | R …", Ibelectra): tapa-se a seguinte
  const rotuloMorada = c => /^\s*Morada\b[^\d|]{0,25}$/i.test(c);
  const limparLinha = t => {
    const brutas = t.split(' | ');
    const cels = brutas.map((c, i) => i > 0 && rotuloMorada(brutas[i - 1]) && /\p{L}/u.test(c) ? '[MORADA]' : limparCelula(c));
    return (cels.includes('[MORADA]') ? cels.map(c => complementoMorada(c.trim()) ? '[MORADA]' : c) : cels).join(' | ');
  };

  const saida = [`# Texto de fatura para o leitor de faturas de tiagofelicia.pt — leitor ${VERSAO}`,
    `# Comercializador reconhecido: ${comercializador || 'nenhum'} · ${paginas.length} página(s)`,
    '# Comercializador e tarifário (escreva aqui): ',
    '# Os dados pessoais foram tapados automaticamente; os números trocados por [NÚMERO-n] (o mesmo número tem sempre o mesmo n).',
    '# Reveja o texto e apague o que tenha escapado antes de o enviar.'];
  paginas.forEach((p, i) => {
    saida.push('', `=== Página ${i + 1} ===`);
    const linhas = p.linhas.map(l => ({ y: Math.round(l.y), t: limparLinha(l.t) }));
    // Bloco da morada: até 3 linhas antes do código postal que não sejam linhas de tabela, e a linha a
    // seguir a uma morada se for curta (a localidade que o PDF pôs na linha de baixo, ex. "AMR")
    // (kVA, kW e datas também: "10,35 kVA/Simples" da Goldenergy vem logo acima do código postal noutra coluna)
    // (e o texto corrido: o rodapé legal com a morada da sede vinha logo abaixo da frase da tarifa regulada, EDP empresas)
    const tabela = t => /[€|]|kWh|kVA|\bkW\b|\[|\d{1,2}\/\d{1,2}\/\d{2,4}/.test(t) || !/\p{L}/u.test(t) || t.length > 90;
    // (um número sozinho também: uma linha da morada só com algarismos passava por linha de tabela, SU Eletricidade)
    linhas.forEach((l, j) => {
      if (l.t.includes('[CÓDIGO POSTAL E LOCALIDADE]'))
        for (let k = j - 1; k >= Math.max(0, j - 3); k--) if (!tabela(linhas[k].t) || /^\d[\d ]*$/.test(linhas[k].t)) linhas[k].t = '[MORADA]';
    });
    linhas.forEach((l, j) => {
      const seg = linhas[j + 1];
      const pals = seg?.t.split(/\s+/) || [];
      if (/^\[(MORADA|CÓDIGO POSTAL E LOCALIDADE)\]$/.test(l.t) && seg && !tabela(seg.t) && !/\d/.test(seg.t) && seg.t.length <= 20
          && pals.length <= 2 && !pals.every(w => PALAVRAS_FATURA.has(w.toUpperCase())))
        seg.t = '[MORADA]';
    });
    // Balcão do banco na linha de baixo, na mesma coluna ("Balcão | Identificação do Credor" / "0123 | …", Gás SU)
    linhas.forEach((l, j) => {
      const k = l.t.split(' | ').findIndex(c => /^Balc[ãa]o:?$/i.test(c.trim()));
      const seg = linhas[j + 1], cels = seg?.t.split(' | ');
      if (k < 0 || !cels?.[k] || /^\[[^\]]+\]$/.test(cels[k].trim())) return;
      cels[k] = '[BALCÃO]'; seg.t = cels.join(' | ');
    });
    for (const l of linhas) if (l.t !== '[CÓDIGO]') saida.push(`${String(l.y).padStart(4)}  ${l.t}`);
  });
  return saida.join('\n');
}

// O inverso de textoSemDadosPessoais: as páginas a partir do texto que as pessoas enviam pelo formulário, para
// testar o leitor sem guardar o PDF. Cada linha é "y  texto" (tolera espaços mexidos pelo e-mail). Não há as
// posições das palavras nem os retângulos, por isso o gráfico do histórico (EDP) não se lê; o resto é igual.
export function paginasDeTexto(texto) {
  const paginas = [];
  for (const linha of String(texto).split(/\r?\n/)) {
    if (/^\s*=== Página \d+ ===\s*$/.test(linha)) { paginas.push({ linhas: [], rects: [] }); continue; }
    const m = linha.match(/^\s*(-?\d+)\s+(\S.*?)\s*$/);
    if (m && paginas.length) paginas.at(-1).linhas.push({ y: +m[1], itens: [], t: m[2] });
  }
  return paginas;
}

// ============================================================================ PAINEL

const fmtData = iso => iso ? iso.split('-').reverse().join('/') : '—';
const fmtNum = (v, casas) => v === undefined || v === null ? '—'
  : (casas === undefined ? String(v) : v.toFixed(casas)).replace('.', ',');
const fmtPreco = v => v === undefined || v === null ? '—' : String(arr6(v)).replace('.', ',');

const CSS = `
.lf-fundo{position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,.55);display:flex;align-items:flex-start;justify-content:center;padding:16px;overflow-y:auto}
.lf-painel{box-sizing:border-box;width:100%;max-width:640px;margin:auto 0;background:var(--surface,#fff);color:var(--text-main,#0f172a);border:1px solid var(--border,#e2e8f0);border-radius:12px;box-shadow:0 20px 50px rgba(0,0,0,.3);padding:20px;font-size:.92rem;line-height:1.45}
.lf-topo{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px}
.lf-topo h2{margin:0;font-size:1.15rem}
.lf-aviso{position:fixed;right:16px;bottom:16px;z-index:10001;box-sizing:border-box;width:460px;max-width:calc(100vw - 32px);background:var(--surface,#fff);color:var(--text-main,#0f172a);border:1px solid var(--border,#e2e8f0);border-left:4px solid var(--success,#16a34a);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.25);padding:10px 40px 10px 14px;font-size:.88rem;line-height:1.45}
.lf-aviso.lf-dif{border-left-color:var(--warning,#d97706)}
.lf-aviso p{margin:4px 0}
.lf-aviso .lf-fechar{position:absolute;top:2px;right:2px}
.lf-aviso .lf-nota{font-size:.8rem}
.lf-fechar{background:none;border:0;color:var(--text-light,#64748b);font-size:1.6rem;line-height:1;cursor:pointer;padding:4px 8px;border-radius:6px}
.lf-fechar:hover,.lf-fechar:focus-visible{background:var(--bg,#f8fafc)}
.lf-nota{color:var(--text-light,#64748b);font-size:.82rem;margin:0 0 12px}
.lf-painel .lf-nota a{color:var(--primary,#0066cc);text-decoration:underline}
.lf-painel .lf-beta{color:var(--text-main,#0f172a);background:var(--bg,#f8fafc);border-left:3px solid var(--warning,#d97706);padding:6px 10px;border-radius:4px}
.lf-topo .badge-beta{font-size:.7rem}
.lf-copiar{margin-top:12px;border:1px solid var(--border,#e2e8f0);border-radius:8px;padding:8px 12px}
.lf-copiar summary{cursor:pointer;font-weight:600;color:var(--primary,#0066cc)}
.lf-copiar[open] summary{margin-bottom:8px}
.lf-painel textarea.lf-texto{display:block;width:100%;min-height:170px;font:12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;background:var(--bg,#f8fafc);color:var(--text-main,#0f172a);border:1px solid var(--border,#e2e8f0);border-radius:6px;padding:8px;resize:vertical;white-space:pre;overflow:auto}
.lf-painel a.lf-btn{text-decoration:none;display:inline-block}
.lf-zona{position:relative;display:block;border:2px dashed var(--border,#e2e8f0);border-radius:10px;padding:18px;text-align:center;cursor:pointer}
.lf-zona:focus-within{outline:2px solid var(--primary,#0066cc);outline-offset:2px}
.lf-zona.lf-sobre{border-color:var(--primary,#0066cc);background:var(--bg,#f8fafc)}
.lf-zona input{position:absolute;width:1px;height:1px;opacity:0}
.lf-zona strong{color:var(--primary,#0066cc)}
.lf-estado{margin:12px 0 0;font-weight:600}
.lf-estado.lf-erro{color:var(--danger,#dc2626)}
.lf-pass{display:flex;gap:8px;margin-top:8px}
.lf-pass input{flex:1;min-width:0;padding:8px;border:1px solid var(--border,#e2e8f0);border-radius:6px;background:var(--surface,#fff);color:inherit}
.lf-painel *{box-sizing:border-box}
.lf-sec{margin-top:14px}
.lf-painel .lf-sec h3{font-size:.98rem;margin:0 0 6px;padding:0;border:0;color:inherit}
/* os simuladores têm regras globais para table/th/td (min-width 800px, nowrap, fundo): anulá-las aqui */
.lf-painel table.lf-tab{width:100%;min-width:0;table-layout:auto;border-collapse:collapse;margin:0;font-size:inherit;background:none;box-shadow:none}
.lf-painel .lf-tab th,.lf-painel .lf-tab td{min-width:0;max-width:none;white-space:normal;overflow-wrap:anywhere;position:static;background:none;
  font-size:inherit;text-transform:none;letter-spacing:normal;text-align:left;vertical-align:top;padding:5px 6px;border:0;border-bottom:1px solid var(--border,#e2e8f0);color:inherit}
.lf-painel .lf-tab th{font-weight:500;color:var(--text-light,#64748b);width:42%}
.lf-painel .lf-lista{margin:0;padding-left:20px}
.lf-painel .lf-lista li{margin:3px 0}
.lf-ok{color:var(--success,#16a34a)}
.lf-falha{color:var(--danger,#dc2626)}
.lf-avisos li{color:inherit}
.lf-acoes{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.lf-opcao{display:flex;gap:8px;align-items:flex-start;margin:14px 0 0;padding:8px 10px;border:1px solid var(--border,#e2e8f0);border-radius:8px;background:var(--bg,#f8fafc);cursor:pointer}
.lf-painel .lf-opcao input{flex:none;width:auto;margin:3px 0 0}
.lf-opcao .lf-nota{display:block;margin:4px 0 0}
.lf-btn{border:1px solid var(--primary,#0066cc);background:var(--primary,#0066cc);color:#fff;border-radius:8px;padding:9px 14px;font-weight:600;cursor:pointer;font-size:.9rem}
.lf-btn.lf-sec2{background:transparent;color:var(--primary,#0066cc)}
.lf-btn:focus-visible{outline:2px solid var(--primary,#0066cc);outline-offset:2px}
[data-theme="dark"] .lf-btn:not(.lf-sec2){color:#0f172a}
@media (max-width:480px){.lf-fundo{padding:8px}.lf-painel{padding:14px}.lf-tab th{width:46%}}
`;

function el(tag, atrs = {}, ...filhos) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(atrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  // só texto (textContent): o conteúdo vem de um PDF, nunca vai para innerHTML
  for (const f of filhos.flat()) if (f !== null && f !== undefined && f !== false) e.append(f instanceof Node ? f : document.createTextNode(String(f)));
  return e;
}

// Abre noutro separador, para não se perder a simulação
const linkContacto = texto => el('a', { href: '/contacto', target: '_blank', rel: 'noopener' }, texto);

// "Copiar o texto da fatura (sem dados pessoais)": o texto só é gerado quando se abre o bloco, aparece
// numa caixa editável para a pessoa rever, e só sai do dispositivo se ela o colar no formulário de Contacto
function blocoCopiar(paginas, comercializador) {
  const area = el('textarea', { class: 'lf-texto', rows: '9', spellcheck: 'false', 'aria-label': 'Texto da fatura sem dados pessoais' });
  const btnCopiar = el('button', { type: 'button', class: 'lf-btn' }, 'Copiar texto');
  btnCopiar.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(area.value); }
    catch { area.select(); document.execCommand('copy'); }
    btnCopiar.textContent = 'Copiado ✓';
    setTimeout(() => { btnCopiar.textContent = 'Copiar texto'; }, 2500);
  });
  const bloco = el('details', { class: 'lf-copiar' },
    el('summary', {}, '📋 Copiar o texto da fatura (sem dados pessoais)'),
    el('p', { class: 'lf-nota' }, 'Tapámos automaticamente o nome, a morada, o NIF, o CPE, o IBAN, o banco e os números de contrato e de cliente. ',
      el('strong', {}, 'Reveja o texto e apague o que tenha escapado'), ', e escreva no início o nome do comercializador e do tarifário. ',
      'Depois copie-o e cole-o na mensagem do ', linkContacto('formulário de Contacto'), '. Nada é enviado automaticamente.'),
    area,
    el('div', { class: 'lf-acoes' }, btnCopiar, el('a', { class: 'lf-btn lf-sec2', href: '/contacto', target: '_blank', rel: 'noopener' }, 'Abrir a página de Contacto')));
  bloco.addEventListener('toggle', () => { if (bloco.open && !area.value) area.value = textoSemDadosPessoais(paginas, { comercializador }); });
  return bloco;
}

const fmtEuro = v => `${v.toFixed(2).replace('.', ',')} €`;
const totalFaturaTexto = x => `${fmtEuro(x.totalComparar)} — ` +
  (x.semComparar ? `não dá para comparar com o simulador: ${x.semComparar}` : 'depois de aplicar, o simulador compara-o com o seu tarifário');

const tabela = linhas => el('table', { class: 'lf-tab' }, el('tbody', {}, linhas.filter(Boolean).map(([k, v]) => el('tr', {}, el('th', { scope: 'row' }, k), el('td', {}, v)))));

function resumoEletricidade(r) {
  const ks = ['S', 'V', 'F', 'P', 'C'].filter(k => r.periodos[k] !== undefined);
  const desc = r.precos.desc_pot ? ` (com desconto de ${fmtNum(r.precos.desc_pot)}%)` : '';
  return el('div', { class: 'lf-sec' }, el('h3', {}, '⚡ Eletricidade'), tabela([
    ['Período', `${fmtData(r.inicio)} a ${fmtData(r.fim)} (${r.dias} dias)`],
    r.tarifario && ['Tarifário', r.tarifario],
    ['Potência e opção horária', `${fmtNum(r.potencia)} kVA · ${r.ciclo}`],
    ['Consumo', ks.map(k => `${NOME_PERIODO[k]} ${r.periodos[k]} kWh`).join(' · ')],
    ['Preço da energia', ks.map(k => `${ks.length > 1 ? NOME_PERIODO[k] + ' ' : ''}${fmtPreco(r.precos[k])} €/kWh`).join(' · ') + desc],
    ['Preço da potência', `${fmtPreco(r.precos.pot)} €/dia${desc}`],
    ['TAR incluída nos preços', r.tarIncluida ? 'Sim' : 'Não'],
    r.perdasAut && ['Perdas cobradas à parte', `${String(r.perdasPct).replace('.', ',')}% sobre a energia e a regulação`],
    r.precos.reg && ['Custos de regulação', (r.precos.regPer
      ? Object.entries(r.precos.regPer).map(([k, v]) => `${NOME_PERIODO[k] || k} ${fmtPreco(v)}`).join(' · ') + ' €/kWh'
      : `${fmtPreco(r.precos.reg)} €/kWh`) + (r.regIva23 ? ' (IVA a 23% em todo o consumo)' : '')],
    r.precos.desc_fat && ['Desconto na fatura', `${fmtEuro(r.precos.desc_fat)} (ofertas do tarifário, nesta fatura)`],
    r.precos.acres_fat && ['Acréscimo na fatura', `${fmtEuro(r.precos.acres_fat)} com IVA (${r.acresMotivo || 'custos extra'}, nesta fatura)`],
    r.servicos && ['Serviços na mesma fatura', r.servicos.itens.map(s => s.nome + (s.ref ? ` (${s.ref})` : '')).join(' · ') +
      ` — ${fmtEuro(r.servicos.total)} com IVA, à parte do total da eletricidade${(r.totalComparar ?? r.valorFatura) ? ` (${fmtEuro(r.totalComparar ?? r.valorFatura)})` : ''}`],
    r.tarifaSocial && ['Tarifa Social', 'Sim (fica ligada no simulador)'],
    r.tseIncluida === false && ['Tarifa Social (TSE)', 'Cobrada à parte (o simulador acrescenta-a)'],
    r.cav === 0 ? ['Contribuição Audiovisual', 'Isento (0 €)']
      : r.cavMensal !== undefined && ['Contribuição Audiovisual', r.cavMensal ? 'Cobrada por mês inteiro' : 'Repartida pelos dias do período'],
    r.contador && ['Registos do contador', `Vazio ${r.contador.V} · Ponta ${r.contador.P} · Cheias ${r.contador.C} kWh` +
      (r.contadorMetodo === 'proporcional' ? ' (repartição aproximada)' : '')],
    r.total12m && ['Últimos meses (gráfico)', `${r.total12m} kWh em ${r.mesesComDados} meses`],
    r.totalComparar && ['Total da fatura', totalFaturaTexto(r)],
    r.notaCredito && ['Nota de crédito', `−${fmtEuro(r.notaCredito.valor)}` + (r.notaCredito.motivo ? ` (${r.notaCredito.motivo})` : '') +
      (r.notaCredito.aPagar !== undefined ? ` → valor a pagar ${fmtEuro(r.notaCredito.aPagar)}` : '') +
      ' — por omissão fica fora do seu tarifário (créditos temporários); pode incluí-la no «Desc. Fatura», na opção mais abaixo'],
  ]));
}

function resumoGas(g) {
  const desc = g.precos.desc_energia ? ` (com desconto de ${fmtNum(g.precos.desc_energia)}%)` : '';
  return el('div', { class: 'lf-sec' }, el('h3', {}, '🔥 Gás natural'), tabela([
    ['Período', `${fmtData(g.inicio)} a ${fmtData(g.fim)} (${g.dias} dias)`],
    g.tarifario && ['Tarifário', g.tarifario],
    ['Escalão', String(g.escalao ?? '—')],
    ['Consumo', `${g.kwh} kWh${g.m3 ? ` (${fmtNum(g.m3)} m³)` : ''}`],
    ['Preço da energia', `${fmtPreco(g.precos.energia)} €/kWh${desc}`],
    ['Termo fixo', `${fmtPreco(g.precos.fixo)} €/dia${desc}`],
    ['Município (TOS)', g.municipio ? g.municipio + (g.municipioDaMorada ? ' (da localidade da morada — confirme)' : '')
      : 'não indicado na fatura (confirme-o no simulador)'],
    g.totalComparar && ['Total da fatura', totalFaturaTexto(g)],
  ]));
}

// ver = { el, gas }: que partes da fatura interessam ao simulador que abriu o painel
function verificacoes(r, ver) {
  const todas = { ...(ver.el ? r.verificacoes : {}),
                  ...(ver.gas ? Object.fromEntries(Object.entries(r.gas?.verificacoes || {}).map(([k, v]) => ['Gás: ' + k, v])) : {}) };
  const itens = Object.entries(todas);
  if (!itens.length) return null;
  return el('div', { class: 'lf-sec' }, el('h3', {}, 'Verificações'), el('ul', { class: 'lf-lista' }, itens.map(([k, v]) => {
    const falha = /FALHA/.test(v);
    return el('li', { class: falha ? 'lf-falha' : 'lf-ok' }, `${falha ? '✗' : '✓'} ${k}: ${v.replace(/ → (OK|FALHA)$/, '')}`);
  })));
}

// Os avisos do gás começam por "Gás:"; os outros são da eletricidade ou da fatura no seu todo
function avisosEl(r, ver) {
  const avisos = (r.avisos || []).filter(a => /^Gás:/.test(a) ? ver.gas : ver.el);
  return avisos.length
    ? el('div', { class: 'lf-sec' }, el('h3', {}, 'Avisos'), el('ul', { class: 'lf-lista lf-avisos' }, avisos.map(a => el('li', {}, '⚠️ ' + a))))
    : null;
}

let cssInjetado = false;
function injetarCSS() {
  if (!cssInjetado) { document.head.append(el('style', { id: 'lf-estilo' }, CSS)); cssInjetado = true; }
}

// Depois de aplicar: o total do "O Meu Tarifário" no simulador, no período da fatura (totais = { eletricidade, gas },
// em € com IVA), contra o total da fatura. Confere com uma diferença até 0,10 € ou 0,5%; uma diferença maior pode ser
// um valor mal lido ou encargos que o simulador não tem (acertos, serviços, preços que mudaram a meio do período).
export function mostrarComparacao(r, totais = {}) {
  const linhas = [];
  const comparar = (rotulo, sim, x) => {
    // (0 € é um total válido: uma fatura toda paga pela nota de crédito incluída no Desc. Fatura)
    if (typeof x?.totalComparar !== 'number' || !(typeof sim === 'number' && isFinite(sim))) return;
    if (x.semComparar) { linhas.push({ ok: null, t: `${rotulo}: sem comparação — ${x.semComparar}.` }); return; }
    const d = sim - x.totalComparar, ok = Math.abs(d) <= Math.max(0.10, x.totalComparar * 0.005);
    linhas.push({ ok, t: `${rotulo}: ${ok ? '✓' : '⚠️'} o simulador dá ${fmtEuro(sim)} e a fatura ${fmtEuro(x.totalComparar)}` +
      (ok ? (Math.abs(d) >= 0.005 ? ` (diferença de ${fmtEuro(Math.abs(d))}) — confere` : ' — confere') : ` — diferença de ${fmtEuro(Math.abs(d))}`) +
      // a TOS muda de município para município: sem ele na fatura, é a primeira coisa a confirmar
      (!ok && x === r.gas && !x.municipio ? '. A fatura não indica o município da TOS: confirme-o no simulador' : '') });
  };
  if (r.potencia) comparar('⚡ Eletricidade', totais.eletricidade, r);
  if (r.gas?.escalao) comparar('🔥 Gás', totais.gas, r.gas);
  if (!linhas.length) return;
  injetarCSS();
  document.querySelector('.lf-aviso')?.remove();
  const dif = linhas.some(l => l.ok === false);
  // motivos prováveis de uma diferença, quando o leitor os conhece
  const motivos = [];
  if ((r.avisos || []).some(a => /mudou dentro do período/.test(a)))
    motivos.push('os preços mudaram a meio do período e o simulador usa os mais recentes no período todo');
  if (r.tarIncluida === false && r.fim && r.fim < `${new Date().getFullYear()}-01-01`)
    motivos.push('a fatura é de um ano anterior e o simulador junta-lhe as tarifas de acesso (TAR) em vigor');
  const aviso = el('div', { class: 'lf-aviso' + (dif ? ' lf-dif' : ''), role: 'status', 'aria-live': 'polite' },
    el('strong', {}, '📄 Comparação com a fatura'),
    ...linhas.map(l => el('p', {}, l.t)),
    r.notaCredito && el('p', { class: 'lf-nota' }, r.notaCredito.incluida
      ? `A nota de crédito de ${fmtEuro(r.notaCredito.valor)}${r.notaCredito.motivo ? ` (${r.notaCredito.motivo})` : ''} está no «Desc. Fatura» do seu tarifário, ` +
        'por isso compara-se com o valor a pagar. Como o crédito é temporário, nas vistas «Custo do 1.º ano» e de vários meses o Desc. Fatura repete-o em todos os meses: tire-o para comparar tarifários.'
      : `A fatura é antes da nota de crédito de ${fmtEuro(r.notaCredito.valor)}${r.notaCredito.motivo ? ` (${r.notaCredito.motivo})` : ''}` +
        (r.notaCredito.aPagar !== undefined ? `, que deixa o valor a pagar em ${fmtEuro(r.notaCredito.aPagar)}` : '') +
        '. Esse crédito não entrou no seu tarifário porque é temporário (pode incluí-lo no «Desc. Fatura», ao ler a fatura).'),
    r.servicos && el('p', { class: 'lf-nota' }, r.servicos.incluidos
      ? `Os serviços da fatura (${fmtEuro(r.servicos.total)}) estão no «Acrés. Fatura» do seu tarifário${r.semComparar ? '' : ', por isso compara-se com a eletricidade mais os serviços'}. ` +
        'Nas vistas de vários meses e do 1.º ano repetem-se em todos os meses.'
      : `A fatura também cobra serviços (${fmtEuro(r.servicos.total)}), que não entram nesta comparação nem no seu tarifário.`),
    el('p', { class: 'lf-nota' }, 'Com "O Meu Tarifário" nas datas e nos consumos da fatura. ',
      dif && motivos.length ? `Nesta fatura, a diferença vem provavelmente daqui: ${motivos.join('; ')}. ` : '',
      dif ? 'Uma diferença grande pode ser um valor mal lido, ou encargos que o simulador não inclui (acertos, serviços, preços que mudaram a meio do período): confirme os preços. Se for erro da leitura, envie-me o texto da fatura pela '
          : '',
      dif ? linkContacto('página de Contacto') : '', dif ? '.' : ''),
    el('button', { type: 'button', class: 'lf-fechar', 'aria-label': 'Fechar', onclick: () => aviso.remove() }, '×'));
  document.body.append(aviso);
}

// opcoes.acoes: { eletricidade|comparacao|gas: { rotulo, aplicar(URLSearchParams, resultado) } }
// opcoes.ficheiro: File/Blob a ler logo à abertura (por exemplo, largado sobre a página)
// opcoes.municipios: função que devolve os municípios da TOS do simulador (só nos simuladores com gás)
export function abrirPainel({ acoes = {}, ficheiro, hoje, aoFechar, municipios } = {}) {
  injetarCSS();
  const focoAnterior = document.activeElement;
  const estado = el('p', { class: 'lf-estado', role: 'status', 'aria-live': 'polite' });
  const resultadoEl = el('div');
  const input = el('input', { type: 'file', accept: '.pdf,application/pdf' });
  const zona = el('label', { class: 'lf-zona' }, input, el('strong', {}, 'Escolher o PDF da fatura'), el('br'),
    el('span', { class: 'lf-nota' }, 'ou arraste o ficheiro para aqui'));
  const fechar = () => { fundo.remove(); document.removeEventListener('keydown', teclas); focoAnterior?.focus?.(); aoFechar?.(); };
  const btnFechar = el('button', { type: 'button', class: 'lf-fechar', 'aria-label': 'Fechar', onclick: fechar }, '×');
  const painel = el('div', { class: 'lf-painel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'lf-titulo' },
    el('div', { class: 'lf-topo' }, el('h2', { id: 'lf-titulo' }, '📄 Ler fatura (PDF) ', el('span', { class: 'badge-beta' }, 'Beta')), btnFechar),
    el('p', { class: 'lf-nota' }, 'O PDF é lido só neste dispositivo — nada é enviado para a internet. ',
      `Por agora lê faturas da ${SUPORTADOS}.`),
    el('p', { class: 'lf-nota lf-beta' }, '🧪 Funcionalidade em fase beta. Mesmo nos comercializadores da lista, podem não estar cobertas todas as situações '
      + '(outros tarifários, opções horárias, acertos, descontos…) e pode haver falhas: confirme sempre os valores antes de aplicar.'),
    zona, estado, resultadoEl);
  const fundo = el('div', { class: 'lf-fundo', onclick: e => { if (e.target === fundo) fechar(); } }, painel);
  const teclas = e => { if (e.key === 'Escape') fechar(); };
  document.addEventListener('keydown', teclas);
  document.body.append(fundo);
  btnFechar.focus();

  const mostrarEstado = (texto, eErro) => { estado.textContent = texto; estado.classList.toggle('lf-erro', !!eErro); };

  async function processar(f, password) {
    resultadoEl.replaceChildren();
    if (f.type && f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name || '')) return mostrarEstado('Escolha um ficheiro PDF.', true);
    mostrarEstado('A ler a fatura…');
    let paginas = null;   // guardadas para o "copiar o texto sem dados pessoais", também quando não se sabe ler a fatura
    try {
      paginas = await lerPDF(f, { password });
      const resultado = extrair(paginas, { hoje, municipios: municipios?.() });
      if (!resultado.comercializador)
        throw erro('NAO_SUPORTADO', `Ainda não sabemos ler faturas deste comercializador. Por agora: ${SUPORTADOS}.` +
        (resultado.avisos?.length ? ' ' + resultado.avisos.join(' ') : ''));
      const parametros = paraParametros(resultado);
      mostrarEstado(`Fatura ${resultado.comercializador} lida. Confirme os valores antes de aplicar.`);
      // Nota de crédito no «Desc. Fatura» (opção da pessoa, desligada por omissão): o seu tarifário passa a dar o valor
      // a pagar desta fatura, e a comparação faz-se com esse valor
      // Serviços da fatura no «Acrés. Fatura» (também opção da pessoa, desligada por omissão: nenhuma oferta da lista os inclui)
      let chkNc = null, chkServ = null;
      const arr2 = v => Math.round(v * 100) / 100;
      const paraAplicar = () => {
        let r2 = resultado;
        const nc = resultado.notaCredito, sv = resultado.servicos;
        if (chkNc?.checked && nc) {
          r2 = { ...r2, precos: { ...r2.precos, desc_fat: arr2((r2.precos.desc_fat || 0) + nc.valor) }, notaCredito: { ...nc, incluida: true } };
          if (r2.totalComparar !== undefined) r2.totalComparar = arr2(r2.totalComparar - nc.valor);
        }
        if (chkServ?.checked && sv) {
          r2 = { ...r2, precos: { ...r2.precos, acres_fat: arr2((r2.precos.acres_fat || 0) + sv.total) }, servicos: { ...sv, incluidos: true } };
          if (r2.totalComparar !== undefined) r2.totalComparar = arr2(r2.totalComparar + sv.total);
        }
        return r2 === resultado ? { r: resultado, p: parametros } : { r: r2, p: paraParametros(r2) };
      };
      const botoes = Object.entries(acoes).filter(([tipo]) => parametros[tipo]).map(([tipo, a], i) =>
        el('button', { type: 'button', class: 'lf-btn' + (i ? ' lf-sec2' : ''), onclick: () => { const { r, p } = paraAplicar(); a.aplicar(p[tipo], r); fechar(); } }, a.rotulo));
      // Cada simulador vê só a energia que aplica; da outra fica uma nota (um simulador que aplique as
      // duas, ou que não diga o que aplica, vê tudo)
      const aplicaEl = !!(acoes.eletricidade || acoes.comparacao || acoes.dual), aplicaGas = !!(acoes.gas || acoes.dual);
      const ver = { el: !!resultado.potencia && (aplicaEl || !aplicaGas), gas: !!resultado.gas && (aplicaGas || !aplicaEl) };
      const so = acoes.dual && (!resultado.potencia ? ['gás natural', 'A eletricidade', 'da eletricidade']
                                : !resultado.gas ? ['eletricidade', 'O gás natural', 'do gás'] : null);
      const outra = resultado.gas && !ver.gas ? (resultado.potencia ? 'Esta fatura também tem gás natural: pode lê-la no simulador de gás natural ou no Dual.'
                                                     : 'Esta fatura é só de gás natural: leia-a no simulador de gás natural ou no Dual.')
        : resultado.potencia && !ver.el ? (resultado.gas ? 'Esta fatura também tem eletricidade: pode lê-la no simulador de eletricidade ou no Dual.'
                                                     : 'Esta fatura é só de eletricidade: leia-a no simulador de eletricidade ou no Dual.')
        : so ? `Esta fatura só tem ${so[0]}. ${so[1]} fica como está no simulador, com o consumo ajustado aos dias desta fatura — se tiver a fatura ${so[2]}, leia-a a seguir.` : null;
      const nc = ver.el && botoes.length && resultado.notaCredito?.valor > 0 ? resultado.notaCredito : null;
      if (nc) chkNc = el('input', { type: 'checkbox' });
      const opcaoNc = nc && el('label', { class: 'lf-opcao' }, chkNc, el('span', {},
        el('strong', {}, `Incluir a nota de crédito (−${fmtEuro(nc.valor)}) no «Desc. Fatura» do seu tarifário`),
        el('span', { class: 'lf-nota' }, 'Assim o seu tarifário dá o valor a pagar desta fatura' + (nc.aPagar !== undefined ? ` (${fmtEuro(nc.aPagar)})` : '') +
          '. O crédito é temporário: nas vistas «Custo do 1.º ano» e de vários meses o Desc. Fatura repete-se em todos os meses, ' +
          'por isso use esta opção só para conferir esta fatura.')));
      const sv = ver.el && botoes.length && resultado.servicos?.total > 0 ? resultado.servicos : null;
      if (sv) chkServ = el('input', { type: 'checkbox' });
      const opcaoServ = sv && el('label', { class: 'lf-opcao' }, chkServ, el('span', {},
        el('strong', {}, `Somar os serviços da fatura (${fmtEuro(sv.total)}) ao «Acrés. Fatura» do seu tarifário`),
        el('span', { class: 'lf-nota' }, 'Desligado, o seu tarifário tem só a eletricidade, como as ofertas da lista (nenhuma inclui serviços destes). ' +
          'Ligue-o para ver quanto paga hoje no total. Antes de mudar, confirme as condições do serviço: alguns têm fidelização ' +
          '(os packs da EDP, por exemplo, de 12 meses) e continuam a ser cobrados mesmo que mude de comercializador; outros acabam com o contrato.')));
      // (o replaceChildren do DOM escreveria "null" — só passam os blocos que existem)
      resultadoEl.replaceChildren(...[
        ver.el && resumoEletricidade(resultado),
        ver.gas && resumoGas(resultado.gas),
        outra && el('p', { class: 'lf-nota' }, outra),
        verificacoes(resultado, ver), avisosEl(resultado, ver),
        opcaoNc, opcaoServ,
        botoes.length ? el('div', { class: 'lf-acoes' }, botoes) : el('p', { class: 'lf-estado lf-erro' }, 'Esta fatura não tem dados para este simulador.'),
        botoes.length && el('p', { class: 'lf-nota' }, 'Depois de aplicar pode ajustar qualquer valor no simulador.'),
        el('p', { class: 'lf-nota' }, 'Encontrou um valor errado? Copie o texto da fatura (aqui em baixo) e envie-mo através da ',
          linkContacto('página de Contacto'), '.'),
        blocoCopiar(paginas, resultado.comercializador),
      ].filter(Boolean));
    } catch (e) {
      if (e.codigo === 'PASSWORD') {
        mostrarEstado(e.message, true);
        const campo = el('input', { type: 'password', 'aria-label': 'Palavra-passe do PDF', autocomplete: 'off' });
        const abrir = () => processar(f, campo.value);
        campo.addEventListener('keydown', ev => { if (ev.key === 'Enter') abrir(); });
        resultadoEl.replaceChildren(el('div', { class: 'lf-pass' }, campo, el('button', { type: 'button', class: 'lf-btn', onclick: abrir }, 'Abrir')));
        campo.focus();
      } else {
        mostrarEstado(e.codigo ? e.message : 'Não foi possível ler esta fatura.', true);
        if (!e.codigo) console.error('[leitor_faturas]', e);
        // Comercializador novo ou fatura que não se consegue ler: pedir o texto da fatura para alargar o leitor
        if (paginas && (e.codigo === 'NAO_SUPORTADO' || !e.codigo))
          resultadoEl.replaceChildren(
            el('p', { class: 'lf-nota' }, 'Estou à procura de faturas de outros comercializadores para os acrescentar ao leitor. Se puder ajudar, ',
              'copie o texto da fatura (sem dados pessoais) e envie-mo através da ', linkContacto('página de Contacto'), '.'),
            blocoCopiar(paginas, null));
      }
    }
  }

  input.addEventListener('change', () => { if (input.files[0]) processar(input.files[0]); input.value = ''; });
  zona.addEventListener('dragover', e => { e.preventDefault(); zona.classList.add('lf-sobre'); });
  zona.addEventListener('dragleave', () => zona.classList.remove('lf-sobre'));
  zona.addEventListener('drop', e => { e.preventDefault(); zona.classList.remove('lf-sobre'); if (e.dataTransfer.files[0]) processar(e.dataTransfer.files[0]); });
  if (ficheiro) processar(ficheiro);
  return { fechar, processar };
}
