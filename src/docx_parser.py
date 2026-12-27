"""Extrator piloto de simulados .docx (OOXML) do Blog do Prof. Warles com gabarito HTML.

Lê arquivos .docx diretamente via biblioteca padrão (`zipfile`, `xml.etree.ElementTree`,
`re`, `html`) e pacotes já disponíveis em `requirements.txt` (`requests`, `beautifulsoup4`,
`Pillow`), sem adicionar dependências novas.

Recursos implementados:
- Reconhece o padrão real de cabeçalho de questão em tabela ("D" / "Questão" / "01".."12")
  bem como variações textuais ("QUESTÃO 01", "Questão 1"), tratando runs XML fragmentados;
- Preserva textos-base compartilhados em Língua Portuguesa
  (ex.: "Leia o texto abaixo e responda as questões 01, 02 e 03.") e suas imagens;
- Extrai as 4 alternativas MAIÚSCULAS A), B), C), D), tanto uma por linha quanto inline;
- Extrai imagens de `word/media/` associadas a cada questão via `word/_rels/document.xml.rels`,
  convertendo formatos não-PNG (ex.: JPEG) para PNG RGB sem perda em memória via Pillow para
  compatibilidade segura com `upload_recorte_png` (`image/png`) do Apps Script;
- Ignora a célula "D" vazia e captura código de descritor apenas quando explícito;
- Extrai e pareia o gabarito do HTML da `url_post` (`<a class="gabari"><span class="tooltiptext">`)
  correspondente à mesma linha (`<tr>`) do link `.docx`;
- Aplica os filtros negativos de Ensino Médio, Ensino Superior, ENEM/ENAMED e licitação/Lei 14.133
  antes de baixar ou extrair qualquer questão.
"""

from __future__ import annotations

import html as html_lib
import io
import json
import logging
import re
import unicodedata
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlparse, urlunparse

from bs4 import BeautifulSoup

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

from src.dedupe import (
    calcular_hash_canonico,
    calcular_hashes_perceptuais,
    sha256_bytes,
)
from src.discover import eh_etapa_ou_exame_bloqueado, eh_link_administrativo
from src.parser import (
    DEFAULT_MATRIZ_PATH,
    DEFAULT_SETTINGS_PATH,
    ROOT_DIR,
    QuestaoExtraida,
    detectar_documento_administrativo,
    detectar_etapa_bloqueada,
    extrair_descritor_texto,
)

logger = logging.getLogger(__name__)

DEFAULT_WARLES_GABARITOS_PATH = ROOT_DIR / "config" / "warles_gabaritos.json"

_NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_V = "urn:schemas-microsoft-com:vml"

_TAG_P = f"{{{_NS_W}}}p"
_TAG_TBL = f"{{{_NS_W}}}tbl"
_TAG_T = f"{{{_NS_W}}}t"
_TAG_BR = f"{{{_NS_W}}}br"
_TAG_TAB = f"{{{_NS_W}}}tab"
_TAG_BLIP = f"{{{_NS_A}}}blip"
_TAG_IMAGEDATA = f"{{{_NS_V}}}imagedata"
_ATTR_R_EMBED = f"{{{_NS_R}}}embed"
_ATTR_R_ID = f"{{{_NS_R}}}id"

# Marcador de texto-base compartilhado (ex.: "Leia o texto abaixo e responda as questões 01, 02 e 03.")
_TEXTO_BASE_COMPARTILHADO_RE = re.compile(
    r"(?:leia\s+(?:o|os)\s+textos?\s+abaixo(?:\s+para|\s+e)?\s+respond(?:a|er)\s+[aà]s?\s+quest[õo]es|"
    r"para\s+responder\s+[aà]s?\s+quest[õo]es)\s+([0-9,\s]+(?:(?:e|a|até)\s*\d+)?)",
    re.IGNORECASE,
)

# Marcador de início de questão em parágrafo solto ("QUESTÃO 01", "Questão 1",
# ou formato 2024/2025 do Warles: "D19 Questão 01 –––––––––––◊", "D53 Questão 02 ––––◊")
_PARAGRAFO_QUESTAO_RE = re.compile(
    r"^\s*(?:(?:[A-Z]{1,3}[-_]?\d{0,3}[._]?\d{0,2}|D\s*_*\s*)\s+)?"
    r"(?:quest[aã]o|item)\s*n?[º°.]?\s*(\d{1,3})\s*[-–—_:.)◊◆●•|]*\s*(.*)$",
    re.IGNORECASE,
)

# Alternativas MAIÚSCULAS A), B), C), D), E) com separação explícita de delimitadores:
# - "(A) ..." ou "(A)..." (parênteses sem exigir delimitador extra);
# - "A) ..." / "A. ..." / "A: ..." (pontuação explícita antes do texto);
# - "A - ..." (espaço antes e depois do hífen/travessão).
# Nunca consome sinais negativos ("-", "–", "−") no início do conteúdo (ex.: "A) –8 °C.").
_ALT_LINHA_RE = re.compile(
    r"^\s*(?:\(([A-E])\)\s*|([A-E])(?:[\)\.:]\s*|\s+[\-–—]\s+))(.+)$"
)
_ALT_INLINE_RE = re.compile(
    r"(?:^|\s)(?:\(([A-E])\)\s*|([A-E])(?:[\)\.]\s*|\s+[\-–—]\s+))"
)

# Descritor explícito com número (nunca aceita "D" isolado vazio)
_DESCRITOR_NUM_RE = re.compile(
    r"\b(?:((?:MT|LP)-[59]-D\d{2})|D0?(\d{1,2})|([5-9][NGMEA]\d\.\d))\b",
    re.IGNORECASE,
)

# Pares de gabarito dentro do tooltip do Prof. Warles: "(01): C  (02): A"
_GABARITO_TOOLTIP_RE = re.compile(
    r"(?:\(\s*0?(\d{1,3})\s*\)|\b0?(\d{1,3}))\s*[:\-–—\)]\s*\(?([A-E])\)?(?=\s|$|[,;|<])",
    re.IGNORECASE,
)

# Linhas de cabeçalho de identificação da prova (escola/professor/aluno)
_CABECALHO_PROVA_RE = re.compile(
    r"^\s*(?:escola|prof\.?|professor(?:a)?|nome|aluno(?:a)?|turma|data)\s*[:_.\-]*\s*[_.\s]*$",
    re.IGNORECASE,
)


def _norm_comparacao(texto: str) -> str:
    decod = unquote(texto or "")
    decomp = unicodedata.normalize("NFKD", decod)
    sem_acento = "".join(ch for ch in decomp if not unicodedata.combining(ch))
    sem_acento = sem_acento.replace("°", "o")
    return re.sub(r"\s+", " ", sem_acento.lower()).strip()


def normalizar_url_download(url: str) -> str:
    """Codifica caracteres não-ASCII no caminho da URL preservando esquema e delimitadores."""
    limpa = (url or "").strip()
    if not limpa:
        return ""
    parsed = urlparse(limpa)
    path_enc = quote(unquote(parsed.path), safe="/:%@!$&'()*+,;=-._~")
    return urlunparse(parsed._replace(path=path_enc))


def extrair_numeros_questoes_compartilhadas(trecho_numeros: str) -> list[int]:
    """Converte '01, 02 e 03' ou '05 a 07' em [1, 2, 3] ou [5, 6, 7]."""
    texto = (trecho_numeros or "").strip()
    if not texto:
        return []
    m_intervalo = re.search(r"0?(\d{1,2})\s*(?:a|até|-|–)\s*0?(\d{1,2})", texto, flags=re.IGNORECASE)
    if m_intervalo:
        ini, fim = int(m_intervalo.group(1)), int(m_intervalo.group(2))
        if 1 <= ini <= fim <= 100 and (fim - ini) <= 20:
            return list(range(ini, fim + 1))

    nums: list[int] = []
    for m in re.finditer(r"\b0?(\d{1,2})\b", texto):
        val = int(m.group(1))
        if 1 <= val <= 100 and val not in nums:
            nums.append(val)
    return nums


def extrair_gabarito_de_texto_tooltip(texto_tooltip: str) -> dict[int, str]:
    """Converte texto de tooltip '(01): C  (02): A ...' em {1: 'C', 2: 'A', ...}."""
    limpo = html_lib.unescape(texto_tooltip or "")
    limpo = limpo.replace("\xa0", " ")
    mapa: dict[int, str] = {}
    for m in _GABARITO_TOOLTIP_RE.finditer(limpo):
        num = int(m.group(1) or m.group(2))
        letra = m.group(3).upper()
        if 1 <= num <= 200 and num not in mapa:
            mapa[num] = letra
    return mapa


def extrair_gabarito_html_warles(html_post: str, url_download: str) -> dict[int, str]:
    """Localiza o `<span class="tooltiptext">` correspondente ao link `.docx` na página HTML.

    Quando a postagem lista vários simulados em uma tabela, casa o tooltip da mesma linha
    (`<tr>`) ou container mais próximo do `<a href="...docx">` correspondente.
    """
    if not html_post or not url_download:
        return {}

    soup = BeautifulSoup(html_post, "html.parser")
    alvo_url_norm = _norm_comparacao(url_download)
    alvo_nome_norm = _norm_comparacao(Path(unquote(urlparse(url_download).path)).name)

    ancora_alvo = None
    for a in soup.find_all("a", href=True):
        href = str(a.get("href") or "").strip()
        if not href:
            continue
        href_norm = _norm_comparacao(href)
        href_nome_norm = _norm_comparacao(Path(unquote(urlparse(href).path)).name)
        if href_norm == alvo_url_norm or (alvo_nome_norm and href_nome_norm == alvo_nome_norm):
            ancora_alvo = a
            break

    if ancora_alvo is None:
        return {}

    # Sobe até <tr> (padrão do blog) ou container mais próximo que contenha span.tooltiptext
    container = ancora_alvo.find_parent("tr")
    if container is None:
        atual = ancora_alvo.parent
        for _ in range(4):
            if atual is None:
                break
            if atual.find("span", class_="tooltiptext") is not None:
                container = atual
                break
            atual = atual.parent

    if container is None:
        return {}

    gab_anchor = container.find("a", class_="gabari")
    tooltip = (
        gab_anchor.find("span", class_="tooltiptext")
        if gab_anchor is not None
        else container.find("span", class_="tooltiptext")
    )
    if tooltip is None:
        return {}

    return extrair_gabarito_de_texto_tooltip(tooltip.get_text(" ", strip=True))


def carregar_gabarito_local_warles(
    url_download: str,
    gabaritos_path: Path | str | None = DEFAULT_WARLES_GABARITOS_PATH,
) -> dict[int, str]:
    """Consulta `config/warles_gabaritos.json` pela URL exata (ou nome normalizado) do .docx."""
    if not url_download or not gabaritos_path:
        return {}
    path = Path(gabaritos_path)
    if not path.exists():
        return {}
    try:
        dados = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        logger.warning("Falha ao ler %s: %s", path, exc)
        return {}

    mapa_gabs = dados.get("gabaritos", dados) if isinstance(dados, dict) else {}
    if not isinstance(mapa_gabs, dict):
        return {}

    alvo_raw = url_download.strip()
    encontrado = mapa_gabs.get(alvo_raw)
    if encontrado is None:
        alvo_norm = _norm_comparacao(alvo_raw)
        alvo_nome = _norm_comparacao(Path(unquote(urlparse(alvo_raw).path)).name)
        for chave, val in mapa_gabs.items():
            if not isinstance(chave, str):
                continue
            ch_norm = _norm_comparacao(chave)
            ch_nome = _norm_comparacao(Path(unquote(urlparse(chave).path)).name)
            if ch_norm == alvo_norm or (alvo_nome and ch_nome == alvo_nome):
                encontrado = val
                break

    if not isinstance(encontrado, dict):
        return {}

    resultado: dict[int, str] = {}
    for k, v in encontrado.items():
        try:
            num = int(str(k).strip())
        except ValueError:
            continue
        letra = str(v or "").strip().upper()
        if 1 <= num <= 200 and letra in {"A", "B", "C", "D", "E"}:
            resultado[num] = letra
    return resultado


def obter_gabarito_warles(
    url_download: str,
    url_post: str = "",
    *,
    gabaritos_path: Path | str | None = DEFAULT_WARLES_GABARITOS_PATH,
    http_get: Any | None = None,
    html_cache: dict[str, str] | None = None,
) -> dict[int, str]:
    """Obtém gabarito priorizando `config/warles_gabaritos.json` e com fallback resiliente a HTTP 429.

    1) Consulta primeiro `config/warles_gabaritos.json` (evita requisições ao Blogger no CI/Actions);
    2) Se não estiver no arquivo local e `url_post` + `http_get` forem fornecidos, tenta ler o HTML;
    3) Se o Blogger retornar HTTP 429 ou qualquer erro, registra aviso e devolve `{}` para permitir
       a importação do `.docx` com gabarito em branco para revisão manual (sem abortar a coleta).
    """
    local = carregar_gabarito_local_warles(url_download, gabaritos_path=gabaritos_path)
    if local:
        return local

    if not url_post or http_get is None:
        return {}

    try:
        if html_cache is not None and url_post in html_cache:
            html_post = html_cache[url_post]
        else:
            html_post = str(http_get(url_post) or "")
            if html_cache is not None:
                html_cache[url_post] = html_post
        return extrair_gabarito_html_warles(html_post, url_download)
    except Exception as exc:
        logger.warning(
            "Falha ao consultar gabarito no Blogger (%s) — seguindo importação do DOCX com "
            "gabarito em branco para revisão manual: %s",
            url_post,
            exc,
        )
        return {}


def _extrair_texto_paragrafo_xml(p_elem: ET.Element) -> str:
    """Concatena runs `<w:t>` de um parágrafo sem inserir espaços espúrios entre dígitos."""
    partes: list[str] = []
    for node in p_elem.iter():
        if node.tag == _TAG_T and node.text:
            partes.append(node.text)
        elif node.tag == _TAG_TAB:
            partes.append(" ")
        elif node.tag == _TAG_BR:
            partes.append("\n")
    texto = "".join(partes)
    texto = re.sub(r"[ \t]+", " ", texto)
    return texto.strip()


def _extrair_rids_imagens(elem: ET.Element) -> list[str]:
    """Coleta relationship IDs (`r:embed` / `r:id`) de imagens referenciadas no elemento XML."""
    rids: list[str] = []
    for node in elem.iter():
        if node.tag == _TAG_BLIP:
            rid = node.attrib.get(_ATTR_R_EMBED, "").strip()
            if rid and rid not in rids:
                rids.append(rid)
        elif node.tag == _TAG_IMAGEDATA:
            rid = node.attrib.get(_ATTR_R_ID, "").strip()
            if rid and rid not in rids:
                rids.append(rid)
    return rids


def _analisar_tabela_cabecalho_questao(tbl_elem: ET.Element) -> tuple[int, str] | None:
    """Identifica tabela de cabeçalho de questão no padrão Warles ('D' / 'Questão' / '01').

    Retorna `(numero_questao, descritor_explicito_ou_vazio)` ou `None` se for tabela comum.
    """
    linhas = [
        txt
        for p in tbl_elem.iter(_TAG_P)
        if (txt := _extrair_texto_paragrafo_xml(p))
    ]
    if not linhas or len(linhas) > 8:
        return None

    texto_unido = " ".join(linhas)
    m_q = re.search(
        r"\b(?:quest[aã]o|item)\s*n?[º°.]?\s*(\d)(?:\s*(\d))?(?:\s*(\d))?\b",
        texto_unido,
        flags=re.IGNORECASE,
    )
    if not m_q:
        return None

    digitos = "".join(g for g in m_q.groups() if g)
    num = int(digitos)
    if not (1 <= num <= 200):
        return None

    # Captura descritor SOMENTE se houver código explícito (ignora "D" isolado vazio)
    descritor = ""
    for ln in linhas:
        if ln.strip().upper() == "D":
            continue
        m_desc = _DESCRITOR_NUM_RE.search(ln)
        if m_desc:
            if m_desc.group(1):
                descritor = m_desc.group(1).upper()
            elif m_desc.group(2):
                descritor = f"D{int(m_desc.group(2))}"
            elif m_desc.group(3):
                descritor = m_desc.group(3).upper()
            break

    return num, descritor


def _extrair_descritor_explicito(
    texto: str,
    disciplina: str = "",
    ano_etapa: str = "",
    matriz: list[dict[str, Any]] | None = None,
) -> str:
    """Extrai código de descritor apenas quando há código numérico explícito (ignora 'D' vazio).

    Quando a matriz de descritores é fornecida, resolve códigos curtos (ex.: D01..D37 em
    arquivos `PorDescritor/`) para o código oficial exato da matriz (ex.: `MT-9-D01`, `LP-9-D01`),
    mantendo vazio quando a etapa (ex.: 6º–8º ano) ou o código não existir na matriz.
    """
    m = _DESCRITOR_NUM_RE.search(texto or "")
    if not m:
        return ""
    if m.group(1):
        return m.group(1).upper()
    if m.group(3):
        return m.group(3).upper()

    curto = f"D{int(m.group(2))}"
    if matriz is not None:
        etapa_norm = (ano_etapa or "").strip().lower()
        disc_norm = (disciplina or "").strip().lower()
        for item in matriz:
            if str(item.get("codigo_curto", "")).strip().upper() != curto:
                continue
            if disc_norm and str(item.get("disciplina", "")).strip().lower() != disc_norm:
                continue
            if etapa_norm and str(item.get("etapa", "")).strip().lower() != etapa_norm:
                continue
            return str(item.get("codigo", "")).strip().upper()
        # Etapa (ex.: 6º–8º ano) ou descritor sem correspondência na matriz -> manter vazio
        return ""

    return extrair_descritor_texto(
        m.group(0),
        disciplina=disciplina,
        ano_etapa=ano_etapa,
        matriz=None,
    )


def _garantir_png_sem_perda(imagens_bytes: list[bytes]) -> tuple[bytes, int, int, bool]:
    """Converte ou empilha imagens da questão para PNG RGB sem perda compatível com Apps Script.

    - 1 imagem já em PNG (`\x89PNG\r\n\x1a\n`): preserva os bytes originais intactos;
    - 1 imagem em JPEG/outro formato: converte para PNG RGB via Pillow (apps-script.gs envia
      `upload_recorte_png` com MIME type fixo `image/png`);
    - 2+ imagens na mesma questão: empilha verticalmente em fundo branco em único PNG sem perda.

    Retorna `(png_bytes, largura_px, altura_px, foi_convertida_ou_composta)`.
    """
    validas = [b for b in imagens_bytes if b]
    if not validas:
        return b"", 0, 0, False

    if len(validas) == 1 and validas[0].startswith(b"\x89PNG\r\n\x1a\n"):
        raw = validas[0]
        w, h = 0, 0
        if Image is not None:
            with Image.open(io.BytesIO(raw)) as im:
                w, h = im.size
        return raw, w, h, False

    if Image is None:  # pragma: no cover
        raise RuntimeError("Pillow não está instalado para converter imagem JPEG/composta em PNG.")

    pil_imgs: list["Image.Image"] = []
    try:
        for raw in validas:
            with Image.open(io.BytesIO(raw)) as im:
                if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
                    rgba = im.convert("RGBA")
                    fundo = Image.new("RGB", rgba.size, (255, 255, 255))
                    fundo.paste(rgba, mask=rgba.split()[-1])
                    pil_imgs.append(fundo)
                else:
                    pil_imgs.append(im.convert("RGB").copy())

        if len(pil_imgs) == 1:
            final_img = pil_imgs[0]
        else:
            espacamento = 12
            largura = max(im.width for im in pil_imgs)
            altura = sum(im.height for im in pil_imgs) + espacamento * (len(pil_imgs) - 1)
            final_img = Image.new("RGB", (largura, altura), (255, 255, 255))
            y = 0
            for im in pil_imgs:
                x = (largura - im.width) // 2
                final_img.paste(im, (x, y))
                y += im.height + espacamento

        buf = io.BytesIO()
        final_img.save(buf, format="PNG")
        return buf.getvalue(), int(final_img.width), int(final_img.height), True
    finally:
        for im in pil_imgs:
            im.close()


def _separar_enunciado_e_alternativas_maiusculas(
    linhas: list[str],
    min_alternativas: int = 4,
    max_alternativas: int = 5,
) -> tuple[str, dict[str, str]] | None:
    """Separa enunciado e alternativas MAIÚSCULAS A), B), C), D) (por linha ou inline)."""
    enunciado_linhas: list[str] = []
    alternativas: dict[str, str] = {}
    letra_atual: str | None = None

    for ln in linhas:
        limpa = (ln or "").strip()
        if not limpa:
            continue

        inline_matches = list(_ALT_INLINE_RE.finditer(limpa))
        letras_inline = [m.group(1) or m.group(2) for m in inline_matches]
        if len(inline_matches) >= 2 and letras_inline[0] in {"A", "B", "C", "D"}:
            prefixo = limpa[: inline_matches[0].start()].strip()
            if prefixo and not alternativas:
                enunciado_linhas.append(prefixo)
            for idx, m in enumerate(inline_matches):
                letra = m.group(1) or m.group(2)
                inicio = m.end()
                fim = inline_matches[idx + 1].start() if idx + 1 < len(inline_matches) else len(limpa)
                alternativas[letra] = limpa[inicio:fim].strip()
                letra_atual = letra
            continue

        m_alt = _ALT_LINHA_RE.match(limpa)
        if m_alt:
            letra = m_alt.group(1) or m_alt.group(2)
            conteudo = m_alt.group(3).strip()
            if letra == "A" or "A" in alternativas:
                alternativas[letra] = conteudo
                letra_atual = letra
                continue

        if letra_atual is None:
            enunciado_linhas.append(limpa)
        else:
            alternativas[letra_atual] = f"{alternativas[letra_atual]} {limpa}".strip()

    obrigatorias = ["A", "B", "C", "D"][:min_alternativas]
    if not all(k in alternativas and alternativas[k].strip() for k in obrigatorias):
        return None
    if len(alternativas) > max_alternativas:
        return None

    enunciado = "\n".join(enunciado_linhas).strip()
    if len(enunciado) < 8:
        return None

    return enunciado, alternativas


class DocxWarlesParser:
    """Extrator de questões a partir de simulados .docx do Prof. Warles."""

    def __init__(
        self,
        settings_path: Path | str = DEFAULT_SETTINGS_PATH,
        matriz_path: Path | str = DEFAULT_MATRIZ_PATH,
    ) -> None:
        self.settings = (
            json.loads(Path(settings_path).read_text(encoding="utf-8"))
            if Path(settings_path).exists()
            else {}
        )
        self.parser_cfg = self.settings.get("parser", {})
        self.desc_cfg = self.settings.get("descoberta", {})
        self.img_cfg = self.settings.get("images", {})

        self.min_alternativas = int(self.parser_cfg.get("min_alternativas", 4))
        self.max_alternativas = int(self.parser_cfg.get("max_alternativas", 5))
        self.status_inicial = str(
            self.parser_cfg.get("status_revisao_inicial", "Pendente Revisão")
        )
        self.max_img_bytes = int(self.img_cfg.get("max_image_bytes_for_sheet_or_repo", 2_097_152))

        self.termos_administrativos = list(self.desc_cfg.get("termos_negativos_administrativos", []))
        self.termos_ensino_medio = list(self.desc_cfg.get("termos_negativos_ensino_medio", []))
        self.termos_ensino_superior = list(self.desc_cfg.get("termos_negativos_ensino_superior", []))
        self.termos_anos_iniciais = list(self.desc_cfg.get("termos_negativos_anos_iniciais", []))
        self.termos_outras_disciplinas = list(
            self.desc_cfg.get("termos_negativos_outras_disciplinas", [])
        )

        self.matriz: list[dict[str, Any]] = []
        if Path(matriz_path).exists():
            self.matriz = json.loads(Path(matriz_path).read_text(encoding="utf-8")).get(
                "descritores", []
            )

    def _carregar_mapa_media(self, zf: zipfile.ZipFile) -> dict[str, bytes]:
        """Lê `word/_rels/document.xml.rels` e devolve `{rId: bytes_da_imagem}`."""
        mapa: dict[str, bytes] = {}
        rels_path = "word/_rels/document.xml.rels"
        if rels_path not in zf.namelist():
            return mapa

        rels_root = ET.fromstring(zf.read(rels_path))
        for rel in rels_root:
            if not rel.tag.endswith("Relationship"):
                continue
            rid = rel.attrib.get("Id", "").strip()
            target = rel.attrib.get("Target", "").strip().lstrip("/")
            if not rid or not target:
                continue
            zip_member = target if target.startswith("word/") else f"word/{target}"
            if zip_member.startswith("word/media/") and zip_member in zf.namelist():
                mapa[rid] = zf.read(zip_member)
        return mapa

    def extrair_de_bytes(
        self,
        docx_bytes: bytes,
        fonte_principal: str = "",
        diretorio_recortes: Path | str | None = None,
        gabarito_mapa: dict[int, str] | None = None,
        sistema_padrao: str = "SAEB",
        disciplina_padrao: str = "",
        ano_padrao: str = "",
        titulo_post: str = "",
        tags: str = "",
    ) -> list[QuestaoExtraida]:
        """Extrai questões de múltipla escolha de um .docx válido aplicando todos os filtros negativos."""
        if not docx_bytes or not docx_bytes.startswith(b"PK\x03\x04"):
            logger.warning("Arquivo não é um .docx ZIP/OOXML válido: %s", fonte_principal)
            return []

        # 1. Filtros negativos na URL/título/etapa/disciplina antes de abrir o ZIP
        if eh_link_administrativo(fonte_principal, titulo_post, self.termos_administrativos):
            logger.warning("DOCX rejeitado pelo filtro administrativo (URL/título): %s", fonte_principal)
            return []
        bloq_url, motivo_url = eh_etapa_ou_exame_bloqueado(
            fonte_principal,
            titulo=f"{titulo_post} {tags} {ano_padrao} {disciplina_padrao}".strip(),
            termos_em=self.termos_ensino_medio,
            termos_es=self.termos_ensino_superior,
            termos_anos_iniciais=self.termos_anos_iniciais,
            termos_outras_disc=self.termos_outras_disciplinas,
        )
        if bloq_url:
            logger.warning("DOCX rejeitado pelo filtro de etapa/disciplina (%s): %s", motivo_url, fonte_principal)
            return []

        sha_doc = sha256_bytes(docx_bytes)
        recortes_dir = Path(diretorio_recortes) if diretorio_recortes else None
        if recortes_dir is not None:
            recortes_dir.mkdir(parents=True, exist_ok=True)

        with zipfile.ZipFile(io.BytesIO(docx_bytes)) as zf:
            if "word/document.xml" not in zf.namelist():
                logger.warning("DOCX sem word/document.xml: %s", fonte_principal)
                return []

            doc_root = ET.fromstring(zf.read("word/document.xml"))
            media_por_rid = self._carregar_mapa_media(zf)

        body = doc_root.find(f"{{{_NS_W}}}body")
        if body is None:
            return []

        # Texto completo para os filtros negativos de conteúdo (edital/Lei 14.133, EM, ES)
        texto_completo = "\n".join(
            t for p in body.iter(_TAG_P) if (t := _extrair_texto_paragrafo_xml(p))
        )
        eh_admin, termos_admin = detectar_documento_administrativo(
            texto_completo,
            fonte_nome=f"{fonte_principal} {titulo_post}",
            termos_extras=self.termos_administrativos,
        )
        if eh_admin:
            logger.warning(
                "DOCX rejeitado pelo filtro administrativo (%s): termos=%s",
                fonte_principal or sha_doc[:12],
                ", ".join(termos_admin[:6]),
            )
            return []

        eh_etapa, cat_etapa, termos_etapa = detectar_etapa_bloqueada(
            texto_completo,
            fonte_nome=f"{fonte_principal} {titulo_post} {ano_padrao} {disciplina_padrao}",
            termos_em=self.termos_ensino_medio,
            termos_es=self.termos_ensino_superior,
            termos_anos_iniciais=self.termos_anos_iniciais,
            termos_outras_disciplinas=self.termos_outras_disciplinas,
        )
        if eh_etapa:
            logger.warning(
                "DOCX rejeitado pelo filtro de etapa/exame (%s) em %s: termos=%s",
                cat_etapa,
                fonte_principal or sha_doc[:12],
                ", ".join(termos_etapa[:6]),
            )
            return []

        # 2. Varredura sequencial de <w:body> preservando textos-base compartilhados e imagens
        estado = "cabecalho"  # "cabecalho" | "texto_base" | "questao"
        tb_numeros_alvo: list[int] = []
        tb_linhas: list[str] = []
        tb_rids: list[str] = []
        textos_compartilhados: dict[int, tuple[str, list[str]]] = {}

        questoes_brutas: list[dict[str, Any]] = []
        q_atual: dict[str, Any] | None = None

        def _fechar_texto_base() -> None:
            nonlocal tb_numeros_alvo, tb_linhas, tb_rids
            if tb_numeros_alvo and (tb_linhas or tb_rids):
                texto_tb = "\n".join(tb_linhas).strip()
                rids_copia = list(tb_rids)
                for nq in tb_numeros_alvo:
                    textos_compartilhados[nq] = (texto_tb, rids_copia)
            tb_numeros_alvo = []
            tb_linhas = []
            tb_rids = []

        def _fechar_questao() -> None:
            nonlocal q_atual
            if q_atual is not None:
                questoes_brutas.append(q_atual)
                q_atual = None

        for child in list(body):
            if child.tag == _TAG_TBL:
                cab = _analisar_tabela_cabecalho_questao(child)
                if cab is not None:
                    if estado == "texto_base":
                        _fechar_texto_base()
                    else:
                        _fechar_questao()
                    num_q, desc_cab = cab
                    q_atual = {
                        "numero": num_q,
                        "descritor_cabecalho": desc_cab,
                        "linhas": [],
                        "rids": [],
                    }
                    estado = "questao"
                    continue

                # Tabela de dados dentro de texto-base ou de questão
                linhas_tbl = [
                    txt for p in child.iter(_TAG_P) if (txt := _extrair_texto_paragrafo_xml(p))
                ]
                rids_tbl = _extrair_rids_imagens(child)
                if estado == "texto_base":
                    tb_linhas.extend(linhas_tbl)
                    for r in rids_tbl:
                        if r not in tb_rids:
                            tb_rids.append(r)
                elif estado == "questao" and q_atual is not None:
                    q_atual["linhas"].extend(linhas_tbl)
                    for r in rids_tbl:
                        if r not in q_atual["rids"]:
                            q_atual["rids"].append(r)
                continue

            if child.tag != _TAG_P:
                continue

            texto_p = _extrair_texto_paragrafo_xml(child)
            rids_p = _extrair_rids_imagens(child)

            if estado == "cabecalho" and _CABECALHO_PROVA_RE.match(texto_p):
                continue

            # Verifica se o parágrafo abre um texto-base compartilhado ("Leia o texto abaixo e responda...")
            m_tb = _TEXTO_BASE_COMPARTILHADO_RE.search(texto_p) if texto_p else None
            if m_tb:
                nums_alvo = extrair_numeros_questoes_compartilhadas(m_tb.group(1))
                if nums_alvo:
                    if estado == "texto_base":
                        _fechar_texto_base()
                    else:
                        _fechar_questao()
                    estado = "texto_base"
                    tb_numeros_alvo = nums_alvo
                    tb_linhas = [texto_p]
                    tb_rids = list(rids_p)
                    continue

            # Verifica variação textual sem tabela ("QUESTÃO 01 ..." / "Questão 1 ...")
            m_q_txt = _PARAGRAFO_QUESTAO_RE.match(texto_p) if texto_p else None
            if m_q_txt:
                if estado == "texto_base":
                    _fechar_texto_base()
                else:
                    _fechar_questao()
                num_q = int(m_q_txt.group(1))
                resto = (m_q_txt.group(2) or "").strip()
                q_atual = {
                    "numero": num_q,
                    "descritor_cabecalho": _extrair_descritor_explicito(
                        texto_p, disciplina=disciplina_padrao, ano_etapa=ano_padrao, matriz=self.matriz
                    ),
                    "linhas": [resto] if resto else [],
                    "rids": list(rids_p),
                }
                estado = "questao"
                continue

            if estado == "texto_base":
                if texto_p:
                    tb_linhas.append(texto_p)
                for r in rids_p:
                    if r not in tb_rids:
                        tb_rids.append(r)
            elif estado == "questao" and q_atual is not None:
                if texto_p:
                    q_atual["linhas"].append(texto_p)
                for r in rids_p:
                    if r not in q_atual["rids"]:
                        q_atual["rids"].append(r)

        if estado == "texto_base":
            _fechar_texto_base()
        else:
            _fechar_questao()

        # 3. Montagem final das questões com textos-base, imagens PNG, descritor e gabarito
        gabaritos = gabarito_mapa or {}
        descritor_arquivo = _extrair_descritor_explicito(
            f"{Path(unquote(urlparse(fonte_principal).path)).name} {titulo_post} {tags}",
            disciplina=disciplina_padrao,
            ano_etapa=ano_padrao,
            matriz=self.matriz,
        )

        questoes_final: list[QuestaoExtraida] = []
        nums_brutos = [qb["numero"] for qb in questoes_brutas]
        tem_num_repetido = len(set(nums_brutos)) < len(nums_brutos)
        num_fora_de_ordem = any(
            nums_brutos[i] <= nums_brutos[i - 1] for i in range(1, len(nums_brutos))
        )
        if tem_num_repetido or num_fora_de_ordem:
            logger.warning(
                "DOCX com numeração de questões repetida ou fora de ordem (%s): sequencia=%s",
                fonte_principal or sha_doc[:12],
                nums_brutos,
            )

        gabaritos_sequenciais = bool(gabaritos) and (
            set(gabaritos.keys()) == set(range(1, len(questoes_brutas) + 1))
        )
        usar_ordinal_gabarito = tem_num_repetido or (
            bool(gabaritos)
            and len(questoes_brutas) == len(gabaritos)
            and gabaritos_sequenciais
        )
        nomes_png_usados: set[str] = set()

        for idx_ord, qb in enumerate(questoes_brutas, start=1):
            num_rotulo = qb["numero"]
            num_q = idx_ord if usar_ordinal_gabarito else num_rotulo
            gabarito = str(gabaritos.get(num_q, "") or "").strip().upper()

            # Coleta antecipada de imagens (texto-base + questão) para suportar alternativas em imagem
            rids_finais: list[str] = []
            tb_txt = ""
            chave_tb = (
                num_q
                if num_q in textos_compartilhados
                else (num_rotulo if num_rotulo in textos_compartilhados else None)
            )
            if chave_tb is not None:
                tb_txt, tb_img_rids = textos_compartilhados[chave_tb]
                for r in tb_img_rids:
                    if r not in rids_finais:
                        rids_finais.append(r)
            for r in qb["rids"]:
                if r not in rids_finais:
                    rids_finais.append(r)

            imgs_raw = [media_por_rid[r] for r in rids_finais if r in media_por_rid]

            separado = _separar_enunciado_e_alternativas_maiusculas(
                qb["linhas"],
                min_alternativas=self.min_alternativas,
                max_alternativas=self.max_alternativas,
            )
            alternativas_em_imagem = False
            if separado is None:
                enun_bruto = "\n".join(
                    ln.strip() for ln in qb["linhas"] if (ln or "").strip()
                ).strip()
                # Recupera questão cujas alternativas estão embutidas em imagem (ex.: frações na Q07)
                # quando há imagem(ns) associada(s), gabarito conhecido e enunciado válido.
                if imgs_raw and gabarito and len(enun_bruto) >= 8:
                    enunciado_q = enun_bruto
                    alternativas = {
                        "A": "(ver imagem)",
                        "B": "(ver imagem)",
                        "C": "(ver imagem)",
                        "D": "(ver imagem)",
                    }
                    alternativas_em_imagem = True
                else:
                    continue
            else:
                enunciado_q, alternativas = separado

            # Anexa texto-base compartilhado ao enunciado
            if tb_txt:
                enunciado = f"{tb_txt}\n\n{enunciado_q}"
            else:
                enunciado = enunciado_q

            descritor = (
                qb.get("descritor_cabecalho")
                or _extrair_descritor_explicito(
                    enunciado_q,
                    disciplina=disciplina_padrao,
                    ano_etapa=ano_padrao,
                    matriz=self.matriz,
                )
                or descritor_arquivo
            )

            tem_imagem = bool(imgs_raw)
            caminho_png = ""
            dhash_hex = ""
            phash_hex = ""
            largura_px = 0
            altura_px = 0
            tamanho_bytes = 0
            excede_limite = False
            motivo_recorte = ""

            if tem_imagem:
                png_bytes, largura_px, altura_px, convertida = _garantir_png_sem_perda(imgs_raw)
                tamanho_bytes = len(png_bytes)
                excede_limite = tamanho_bytes > self.max_img_bytes
                dhash_hex, phash_hex = calcular_hashes_perceptuais(png_bytes)
                motivo_recorte = (
                    f"docx_media_png_convertida({len(imgs_raw)})"
                    if convertida
                    else f"docx_media_png_original({len(imgs_raw)})"
                )
                if recortes_dir is not None:
                    nome_png = f"{sha_doc[:12]}_docx_q{num_q:02d}.png"
                    if nome_png in nomes_png_usados:
                        nome_png = f"{sha_doc[:12]}_docx_q{num_q:02d}_i{idx_ord:02d}.png"
                    nomes_png_usados.add(nome_png)
                    out_path = recortes_dir / nome_png
                    out_path.write_bytes(png_bytes)
                    caminho_png = str(out_path)

            hash_can, texto_norm, ass_mat = calcular_hash_canonico(enunciado, alternativas)
            obs_q = (
                "origem=warles_docx_piloto | alternativas_em_imagem"
                if alternativas_em_imagem
                else "origem=warles_docx_piloto"
            )

            questoes_final.append(
                QuestaoExtraida(
                    numero_origem=num_q,
                    sistema=sistema_padrao or "SAEB",
                    disciplina=disciplina_padrao,
                    ano_etapa=ano_padrao,
                    descritor=descritor,
                    enunciado=enunciado,
                    alternativas=alternativas,
                    gabarito=gabarito,
                    tem_imagem=tem_imagem,
                    caminho_recorte_png=caminho_png,
                    formato_imagem="png",
                    dpi_imagem=0,
                    largura_imagem_px=largura_px,
                    altura_imagem_px=altura_px,
                    tamanho_imagem_bytes=tamanho_bytes,
                    excede_limite_embutido=excede_limite,
                    dhash_imagem=dhash_hex,
                    phash_imagem=phash_hex,
                    hash_canonico=hash_can,
                    assinatura_matematica=ass_mat,
                    texto_normalizado=texto_norm,
                    status_revisao=self.status_inicial,
                    fonte_principal=fonte_principal,
                    sha256_pdf_origem=sha_doc,
                    pagina_pdf=1,
                    motivo_recorte=motivo_recorte,
                    observacoes=obs_q,
                )
            )

        return questoes_final

    def extrair_de_arquivo(
        self,
        caminho_docx: Path | str,
        fonte_principal: str = "",
        diretorio_recortes: Path | str | None = None,
        gabarito_mapa: dict[int, str] | None = None,
        sistema_padrao: str = "SAEB",
        disciplina_padrao: str = "",
        ano_padrao: str = "",
        titulo_post: str = "",
        tags: str = "",
    ) -> list[QuestaoExtraida]:
        path = Path(caminho_docx)
        return self.extrair_de_bytes(
            docx_bytes=path.read_bytes(),
            fonte_principal=fonte_principal or path.name,
            diretorio_recortes=diretorio_recortes,
            gabarito_mapa=gabarito_mapa,
            sistema_padrao=sistema_padrao,
            disciplina_padrao=disciplina_padrao,
            ano_padrao=ano_padrao,
            titulo_post=titulo_post,
            tags=tags,
        )
