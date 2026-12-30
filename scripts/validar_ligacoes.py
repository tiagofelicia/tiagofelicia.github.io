#!/usr/bin/env python3
"""Verifica as ligações internas do site: o ficheiro de destino tem de existir.

As páginas são publicadas sem extensão (/omie abre omie.html), por isso cada endereço é procurado
como o GitHub Pages o procura: o próprio ficheiro, ficheiro.html ou pasta/index.html. Os endereços
completos de www.tiagofelicia.pt também contam como internos.

Vê as páginas, os .js e .css da raiz, o sitemap e os manifestos (images/*.webmanifest). Termina com
erro se faltar um ficheiro. Uma âncora (#secao) que não esteja no HTML da página de destino é só um
aviso, porque há secções criadas por JavaScript.

    python scripts/validar_ligacoes.py
"""
import glob
import os
import re
import sys
from urllib.parse import unquote

SITE = "https://www.tiagofelicia.pt"
RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# href="…", src='…', também com as aspas escapadas dentro de uma string de JavaScript. Uma expressão
# por atributo, a começar pelo nome: numa página de 1 MB é muito mais rápido do que uma só para todos
VALOR = r"""\s*=\s*\\?["']([^"'\\\n]*)\\?["']"""
ATRIBUTOS = {nome: re.compile(nome + VALOR) for nome in ("href", "src", "srcset", "poster")}
IDENTIFICADORES = [re.compile(nome + VALOR) for nome in ("id", "name")]
CSS_URL = re.compile(r"""url\(\s*(["']?)([^"')]+)\1\s*\)""")
LOC = re.compile(r"<loc>\s*([^<\s]+)\s*</loc>")
ICONE = re.compile(r'"(?:src|start_url|url)"\s*:\s*"([^"]+)"')
# Só há ficheiro para procurar num endereço completo: os montados por JavaScript ficam de fora
MONTADO = re.compile(r"[${}<>+\\\s`]|^$")
ESQUEMA = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|//)", re.I)


def ler(caminho):
    with open(os.path.join(RAIZ, caminho), encoding="utf-8", errors="replace") as f:
        return f.read()


def valores(expressao, texto):
    """Os valores do atributo, sem os de outro nome que acabe igual (data-src, data-id)."""
    return [m.group(1) for m in expressao.finditer(texto)
            if not (texto[m.start() - 1].isalnum() or texto[m.start() - 1] in "-_")]


def destino(endereco, origem):
    """Caminho no site e âncora, ou None se for para fora ou montado por JavaScript."""
    if endereco.startswith(SITE):
        endereco = endereco[len(SITE):] or "/"
        if endereco[0] not in "/?#":
            return None
    if ESQUEMA.match(endereco) or MONTADO.search(endereco):
        return None
    caminho, _, ancora = endereco.partition("#")
    caminho = unquote(caminho.partition("?")[0])
    if not caminho:
        return origem, ancora
    if caminho.startswith("/"):
        alvo = caminho.lstrip("/")
    else:
        alvo = os.path.normpath(os.path.join(os.path.dirname(origem), caminho)).replace(os.sep, "/")
    if caminho.endswith("/") or alvo in ("", "."):
        alvo = (alvo.strip("./") + "/index.html").lstrip("/")
    return alvo, ancora


def ficheiro_publicado(alvo):
    """O ficheiro que o GitHub Pages serve para este caminho, ou None."""
    for candidato in (alvo, alvo + ".html", alvo.rstrip("/") + "/index.html"):
        if os.path.isfile(os.path.join(RAIZ, candidato)):
            return candidato
    return None


def enderecos(origem, texto):
    if origem == "sitemap.xml":
        return LOC.findall(texto)
    if origem.endswith(".webmanifest"):
        return ICONE.findall(texto)
    lista = []
    for nome, expressao in ATRIBUTOS.items():
        for valor in valores(expressao, texto):
            if nome == "srcset":
                lista += [parte.split()[0] for parte in valor.split(",") if parte.split()]
            else:
                lista.append(valor.strip().replace("&amp;", "&"))
    if origem.endswith((".css", ".html")):
        lista += [valor for _, valor in CSS_URL.findall(texto)]
    return lista


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    os.chdir(RAIZ)
    origens = (sorted(glob.glob("*.html")) + sorted(glob.glob("albufeira/*.html"))
               + sorted(glob.glob("*.js")) + sorted(glob.glob("*.css"))
               + sorted(glob.glob("images/*.webmanifest")) + sorted(glob.glob("sitemap.xml")))
    textos = {f.replace(os.sep, "/"): ler(f) for f in origens}
    ids, faltam, sem_ancora, vistas = {}, {}, {}, 0
    for origem, texto in textos.items():
        # Um .js ou .css da raiz corre dentro das páginas: os endereços são os da página
        for endereco in enderecos(origem, texto):
            achado = destino(endereco, "index.html" if origem.endswith((".js", ".css")) else origem)
            if achado is None:
                continue
            vistas += 1
            alvo, ancora = achado
            publicado = ficheiro_publicado(alvo)
            if publicado is None:
                faltam.setdefault(endereco, set()).add(origem)
            elif ancora and publicado.endswith(".html") and not origem.endswith(".js"):
                if publicado not in ids:
                    pagina = textos.get(publicado) or ler(publicado)
                    ids[publicado] = {i for e in IDENTIFICADORES for i in valores(e, pagina)}
                if unquote(ancora) not in ids[publicado]:
                    sem_ancora.setdefault(f"{publicado}#{ancora}", set()).add(origem)

    def mostrar(titulo, casos):
        for caso, onde in sorted(casos.items()):
            onde = sorted(onde)
            print(f"{titulo}: {caso}  (em {', '.join(onde[:4])}{'…' if len(onde) > 4 else ''})")

    mostrar("AVISO: a página existe, mas não tem a secção", sem_ancora)
    mostrar("ERRO: não existe", faltam)
    print(f"{vistas} ligações internas em {len(textos)} ficheiros: "
          f"{len(faltam)} sem ficheiro, {len(sem_ancora)} sem secção")
    return 1 if faltam else 0


if __name__ == "__main__":
    sys.exit(main())
