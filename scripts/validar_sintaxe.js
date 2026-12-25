// Procura erros de sintaxe no JavaScript do site, sem o correr: os .js da raiz e os blocos <script>
// das páginas. Serve para apanhar um ficheiro cortado ou mal gravado antes de alguém dar por isso.
//
//     node scripts/validar_sintaxe.js
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const RAIZ = path.dirname(__dirname);
const listar = (pasta, fim) => fs.readdirSync(path.join(RAIZ, pasta), { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith(fim)).map(f => pasta + f.name).sort();

let vistos = 0;
const erros = [];
function verificar(ficheiro, codigo, linhaInicial) {
    vistos++;
    try {
        new vm.Script(codigo, { filename: ficheiro, lineOffset: linhaInicial });
    } catch (erro) {
        const linha = (String(erro.stack).match(/:(\d+)\n/) || [])[1] || '?';
        erros.push(`${ficheiro}, linha ${linha}: ${erro.message}`);
    }
}

// Os módulos (com import ou export, como o leitor de faturas) têm outra gramática: verifica-os o próprio Node
function verificarModulo(ficheiro, codigo) {
    vistos++;
    const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'sintaxe-'));
    const copia = path.join(pasta, 'modulo.mjs');
    fs.writeFileSync(copia, codigo);
    const r = spawnSync(process.execPath, ['--check', copia], { encoding: 'utf8' });
    fs.rmSync(pasta, { recursive: true });
    if (r.status !== 0) erros.push(`${ficheiro}: ${(r.stderr.match(/^\w*Error: .*$/m) || [r.stderr.slice(0, 200)])[0]}`);
}

for (const f of listar('', '.js')) {
    const codigo = fs.readFileSync(path.join(RAIZ, f), 'utf8');
    if (/(?:^|[;}])\s*(?:export\s*(?:default\b|const\b|function\b|async\b|class\b|\{)|import\s*[\w{*"'])/m.test(codigo)) verificarModulo(f, codigo);
    else verificar(f, codigo, 0);
}

const paginas = listar('', '.html');
if (fs.existsSync(path.join(RAIZ, 'albufeira'))) paginas.push(...listar('albufeira/', '.html'));
for (const f of paginas) {
    const texto = fs.readFileSync(path.join(RAIZ, f), 'utf8');
    for (const m of texto.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const tipo = (m[1].match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1];
        // Só os blocos de JavaScript normal: os dados estruturados (JSON-LD) têm validação própria
        if (/\bsrc\s*=/i.test(m[1]) || (tipo && !/^(?:text|application)\/javascript$/i.test(tipo))) continue;
        const inicio = m.index + m[0].indexOf('>') + 1;
        verificar(f, m[2], texto.slice(0, inicio).split('\n').length - 1);
    }
}

erros.forEach(e => console.log('ERRO: ' + e));
console.log(`${vistos} blocos de JavaScript verificados, ${erros.length} com erros`);
process.exit(erros.length ? 1 : 0);
