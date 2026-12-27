"""Extração híbrida fiel de questões de múltipla escolha SAEB/SAEPE (PyMuPDF / HTML).

Garantias de fidelidade visual:
- Não depende apenas de `page.get_images()`: une imagens raster, desenhos vetoriais
  (`page.get_drawings()`) e textos/rótulos próximos (vértices, eixos, ângulos, unidades,
  legendas, títulos de figura/tabela e balões de tirinhas) com margem `crop_padding_pt`;
- Renderiza diretamente do PDF original em RGB sem perda via:
  `page.get_pixmap(matrix=fitz.Matrix(dpi/72, dpi/72), clip=rect, colorspace=fitz.csRGB, alpha=False)`
  e salva exclusivamente como PNG sem perda (proibido converter para JPEG ou aplicar
  binarização, preto e branco, sharpening ou filtros destrutivos);
- Quando há desenhos misturados ao texto, frações/fórmulas complexas ou tabelas complexas
  e `fallback_full_question_png = true`, gera também o PNG em alta resolução do bloco
  inteiro da questão como fallback fiel;
- Em páginas HTML, baixa os bytes originais em resolução integral (evitando thumbnails),
  preservando o formato original (PNG/SVG/etc.);
- Define `status_revisao = "Pendente Revisão"` para questões recém-importadas.
"""

from __future__ import annotations

import io
import json
import logging
import re
import unicodedata
from collections import Counter
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, unquote, urlencode, urljoin, urlparse, urlunparse

import requests
from bs4 import BeautifulSoup, Tag

try:
    import fitz  # PyMuPDF
except ImportError:  # pragma: no cover
    fitz = None

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

from src.dedupe import (
    calcular_hash_canonico,
    calcular_hashes_perceptuais,
    sha256_bytes,
)

logger = logging.getLogger(__name__)

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_SETTINGS_PATH = ROOT_DIR / "config" / "settings.json"
DEFAULT_MATRIZ_PATH = ROOT_DIR / "config" / "matriz_descritores.json"

# Padrões de início de questão (ex.: "Questão 01", "QUESTÃO 12", "Item 3", "01)", "1.")
_INICIO_QUESTAO_RE = re.compile(
    r"^\s*(?:(?:quest[aã]o|item)\s*n?[º°.]?\s*(\d{1,3})\b|(\d{1,2})\s*[\)\.\-–—]\s+(?=[A-ZÁÀÂÃÉÈÊÍÏÓÔÕÖÚÇ(]))",
    re.IGNORECASE,
)

# Marcador explícito inequívoco de item de prova ("Questão 01", "ITEM 12")
_MARCADOR_EXPLICITO_QUESTAO_RE = re.compile(
    r"^\s*(?:quest[aã]o|item)\s*n?[º°.]?\s*(\d{1,3})\b",
    re.IGNORECASE,
)

# Títulos típicos de seções/cláusulas de edital ou contrato (ex.: "1. DO OBJETO", "3. DAS PENALIDADES")
_SECAO_CONTRATO_RE = re.compile(
    r"^\s*(?:\d{1,2}(?:\.\d{1,2})*\s*[\)\.\-–—]?\s*)?"
    r"(?:cl[áa]usula\b|d[oa]s?\s+(?:objeto|habilita[çc][ãa]o|obriga[çc][õo]es|penalidades|"
    r"san[çc][õo]es|pagamento|vig[êe]ncia|dota[çc][ãa]o|recursos|prazos|condi[çc][õo]es|"
    r"fiscaliza[çc][ãa]o|execu[çc][ãa]o|entrega|recebimento|qualifica[çc][ãa]o|"
    r"documenta[çc][ãa]o|regularidade|rescis[ãa]o|disposi[çc][õo]es\s+gerais|foro))\b",
    re.IGNORECASE,
)

# Cabeçalhos e rodapés institucionais repetidos que não fazem parte do enunciado da questão
_CABECALHO_INSTITUCIONAL_RE = re.compile(
    r"^\s*(?:"
    r"governo\s+do\s+estado(?:\s+d[eao]\s+[a-záàâãéêíóôõúç\s]+)?|"
    r"estado\s+d[eao]\s+[a-záàâãéêíóôõúç\s]+|"
    r"secretaria\s+(?:de\s+estado\s+)?d[ae]\s+educa[çc][ãa]o(?:\s+e\s+[a-záàâãéêíóôõúç\s]+)?|"
    r"procuradoria\s+geral(?:\s+do\s+estado)?|"
    r"comiss[ãa]o\s+permanente\s+de\s+licita[çc][ãa]o|"
    r"di[áa]rio\s+oficial(?:\s+d[oa]\s+[a-záàâãéêíóôõúç\s]+)?|"
    r"p[áa]gina\s+\d+\s*(?:de|/)\s*\d+|"
    r"sei\s*n?[º°.]?\s*\d[\d./\-]+|"
    r"cnpj\s*[:\-]?\s*\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}"
    r")\s*$",
    re.IGNORECASE,
)

# Termos fortemente exclusivos de documentos administrativos/licitatórios (1 ocorrência já caracteriza)
_TERMOS_ADMIN_FORTES_PDF: tuple[str, ...] = (
    "lei no 14.133",
    "lei n.o 14.133",
    "lei n 14.133",
    "lei 14.133",
    "14.133/2021",
    "14.133/21",
    "lei 8.666",
    "termo de referencia",
    "minuta de contrato",
    "dispensa de licitacao",
    "inexigibilidade de licitacao",
    "ata de registro de precos",
    "ata de registro",
    "certidao negativa",
    "cndt",
    "processo licitatorio",
    "pregao eletronico",
    "pregao presencial",
    "aviso de licitacao",
    "extrato de contrato",
    "contrato administrativo",
    "sancoes administrativas",
    "rescisao contratual",
)

# Termos administrativos/contratuais gerais (2+ distintos caracterizam edital/contrato)
_TERMOS_ADMIN_GERAIS_PDF: tuple[str, ...] = (
    "edital",
    "pregao",
    "contratada",
    "contratante",
    "crf",
    "cnd",
    "penalidades",
    "chamamento",
    "diario oficial",
    "licitacao",
    "homologacao",
    "adjudicacao",
    "fiscal do contrato",
    "gestor do contrato",
    "dotacao orcamentaria",
    "objeto da contratacao",
    "habilitacao juridica",
    "regularidade fiscal",
    "clausula primeira",
    "malotes de lona",
)

# Termos de Ensino Médio fora do foco exclusivo (Ensino Fundamental 5º ao 9º ano)
_TERMOS_ENSINO_MEDIO_PDF: tuple[str, ...] = (
    "ensino medio",
    "novo ensino medio",
    "3a serie",
    "2a serie",
    "1a serie",
    "3o ano em",
    "2o ano em",
    "1o ano em",
    "saeb em",
    "saeb ensino medio",
    "saepe em",
    "saepe ensino medio",
    "e.m.",
    "medio/em",
)

# Termos de Ensino Superior / Educação Superior fora do foco exclusivo (EF 5º ao 9º ano)
_TERMOS_ENSINO_SUPERIOR_PDF: tuple[str, ...] = (
    "ensino superior",
    "educacao superior",
    "censo da educacao superior",
    "censo superior",
    "sinaes",
    "graduacao",
    "pos-graduacao",
    "igc",
    "cpc",
    "indicadores de qualidade da educacao superior",
    "curso superior",
    "ies",
    "enade",
    "enem",
    "enamed",
)

# Termos inequívocos que caracterizam EM/ES mesmo fora do cabeçalho
_TERMOS_ETAPA_INEQUIVOCOS_PDF: tuple[str, ...] = (
    "novo ensino medio",
    "saeb em",
    "saeb ensino medio",
    "saepe em",
    "saepe ensino medio",
    "3a serie",
    "2a serie",
    "1a serie",
    "3o ano em",
    "e.m.",
    "medio/em",
    "ensino superior",
    "educacao superior",
    "censo da educacao superior",
    "censo superior",
    "sinaes",
    "indicadores de qualidade da educacao superior",
    "enade",
    "enem",
    "enamed",
)

# Termos de anos iniciais (1º ao 5º ano / EF1 / ANA) fora do foco exclusivo (6º ao 9º ano)
_TERMOS_ANOS_INICIAIS_PDF: tuple[str, ...] = (
    "1o ano",
    "1ano",
    "2o ano",
    "2ano",
    "3o ano",
    "3ano",
    "4o ano",
    "4ano",
    "5o ano",
    "5ano",
    "ef1",
    "anos iniciais",
    "avaliacao nacional da alfabetizacao",
)

# Outras disciplinas explícitas fora de Matemática e Língua Portuguesa
_TERMOS_OUTRAS_DISCIPLINAS_PDF: tuple[str, ...] = (
    "ciencias",
    "historia",
    "geografia",
    "ingles",
    "arte",
    "educacao fisica",
    "ensino religioso",
    "fisica",
    "quimica",
    "biologia",
    "filosofia",
    "sociologia",
)

_TERMOS_DISCIPLINAS_ALVO_PDF: tuple[str, ...] = (
    "matematica",
    "lingua portuguesa",
    "portugues",
    "portuguesa",
)

# Padrão de alternativa: "(A) ...", "A) ...", "A. ...", "A: ...", "A - ..."
# Separa explicitamente os delimitadores para NUNCA consumir sinais negativos ("-", "–", "−").
_ALTERNATIVA_RE = re.compile(
    r"^\s*(?:\(([A-E])\)\s*|([A-E])(?:[\)\.:]\s*|\s+[\-–—]\s+))(.+)$",
    re.IGNORECASE,
)
_ALTERNATIVA_MAIUSCULA_RE = re.compile(
    r"^\s*(?:\(([A-E])\)\s*|([A-E])(?:[\)\.:]\s*|\s+[\-–—]\s+))(.+)$",
)

# Alternativas na mesma linha: "A) 10   B) 20   C) 30   D) 40"
_ALTERNATIVAS_INLINE_RE = re.compile(
    r"(?:^|\s)(?:\(([A-E])\)\s*|([A-E])(?:[\)\.]\s*|\s+[\-–—]\s+))",
    re.IGNORECASE,
)
_ALTERNATIVAS_INLINE_MAIUSCULA_RE = re.compile(
    r"(?:^|\s)(?:\(([A-E])\)\s*|([A-E])(?:[\)\.]\s*|\s+[\-–—]\s+))",
)

# Descritor explícito (ex.: D15, D03, Descritor 28, MT-9-D18, LP-5-D01)
_DESCRITOR_RE = re.compile(
    r"\b(?:((?:MT|LP)-[59]-D\d{2})|(?:descritor\s*)?D0?(\d{1,2}))\b",
    re.IGNORECASE,
)

# Gabarito inline dentro do bloco da questão
_GABARITO_INLINE_RE = re.compile(
    r"(?:gabarito|resposta(?:\s+correta)?|alternativa\s+correta)\s*[:\-–—]?\s*\(?([A-E])\)?\b",
    re.IGNORECASE,
)

# Pares de gabarito em tabela final: "01 - A", "1) C", "Questão 2: D", "Q3 B"
_GABARITO_TABELA_RE = re.compile(
    r"(?:quest[aã]o|item|q)?\s*0?(\d{1,3})\s*[:\-–—\)\.\s]+\(?([A-E])\)?(?=\s|$|[,;|])",
    re.IGNORECASE,
)

# Sinais de equação complexa, frações ou notação matemática especial
_EQUACAO_COMPLEXA_RE = re.compile(
    r"[√∛∑∫π≤≥≠±÷×²³⁴]|(?:\d+\s*/\s*\d+\s*[+\-*/=])|(?:[a-z]\^?\d\s*[+\-]\s*\d*[a-z])",
    re.IGNORECASE,
)

# Termos de legendas/títulos de figura, gráfico, tabela ou tirinha
_LEGENDA_VISUAL_RE = re.compile(
    r"^(?:figura|gr[aá]fico|tabela|quadro|mapa|fonte|escala|legenda|imagem|tirinha|charge)\b",
    re.IGNORECASE,
)

# Rótulos típicos ao redor de figuras geométricas/gráficos (vértices, ângulos, números, unidades)
_ROTULO_CURTO_RE = re.compile(
    r"^(?:[A-Z]'?|[a-z]|-?\d+(?:[.,]\d+)?°?%?|cm|mm|m|km|m²|cm²|m³|kg|g|l|ml|h|min|s|r\$|[αβγθπ])$",
    re.IGNORECASE,
)

# Sufixo de thumbnail WordPress/Blogger (ex.: imagem-300x200.png)
_WP_THUMB_RE = re.compile(r"-\d{2,4}x\d{2,4}(?=\.(?:png|svg|webp|gif|bmp|jpe?g)$)", re.IGNORECASE)
_EXT_IMAGEM_RE = re.compile(r"\.(png|svg|webp|gif|bmp|jpe?g)(?:\?.*)?$", re.IGNORECASE)


@dataclass(frozen=True)
class ImageExtractionConfig:
    pdf_render_dpi: int = 300
    format: str = "png"
    crop_padding_pt: float = 8.0
    fallback_full_question_png: bool = True
    max_image_bytes_for_sheet_or_repo: int = 2_097_152
    label_proximity_pt: float = 28.0
    prefer_drive_when_exceeds_bytes: bool = True

    @classmethod
    def from_settings(cls, settings: dict[str, Any]) -> "ImageExtractionConfig":
        img_cfg = settings.get("images", {})
        parser_cfg = settings.get("parser", {})
        fmt = str(img_cfg.get("format", "png")).strip().lower()
        if fmt != "png":
            raise ValueError(
                f"Formato '{fmt}' não permitido para recortes de PDF; use 'png' sem perda."
            )
        return cls(
            pdf_render_dpi=int(img_cfg.get("pdf_render_dpi", parser_cfg.get("dpi_recorte_png", 300))),
            format="png",
            crop_padding_pt=float(
                img_cfg.get("crop_padding_pt", parser_cfg.get("margem_recorte_pt", 8.0))
            ),
            fallback_full_question_png=bool(img_cfg.get("fallback_full_question_png", True)),
            max_image_bytes_for_sheet_or_repo=int(
                img_cfg.get("max_image_bytes_for_sheet_or_repo", 2_097_152)
            ),
            label_proximity_pt=float(img_cfg.get("label_proximity_pt", 28.0)),
            prefer_drive_when_exceeds_bytes=bool(
                img_cfg.get("prefer_drive_when_exceeds_bytes", True)
            ),
        )


@dataclass
class QuestaoExtraida:
    numero_origem: int
    sistema: str
    disciplina: str
    ano_etapa: str
    descritor: str
    enunciado: str
    alternativas: dict[str, str]
    gabarito: str = ""
    tem_imagem: bool = False
    caminho_recorte_png: str = ""
    caminho_recorte_completo_png: str = ""
    url_imagem: str = ""
    url_imagem_completa: str = ""
    formato_imagem: str = "png"
    dpi_imagem: int = 300
    largura_imagem_px: int = 0
    altura_imagem_px: int = 0
    tamanho_imagem_bytes: int = 0
    excede_limite_embutido: bool = False
    dhash_imagem: str = ""
    phash_imagem: str = ""
    hash_canonico: str = ""
    assinatura_matematica: str = ""
    texto_normalizado: str = ""
    status_revisao: str = "Pendente Revisão"
    fonte_principal: str = ""
    sha256_pdf_origem: str = ""
    pagina_pdf: int = 1
    motivo_recorte: str = ""
    observacoes: str = ""
    extra: dict[str, Any] = field(default_factory=dict)

    def to_sheet_record(self) -> dict[str, Any]:
        obs_partes = [p for p in (self.observacoes, self.motivo_recorte) if p]
        if self.excede_limite_embutido:
            obs_partes.append(f"png_grande_drive({self.tamanho_imagem_bytes}B)")
        if self.caminho_recorte_completo_png:
            obs_partes.append("fallback_questao_completa_png")
        return {
            "sistema": self.sistema,
            "disciplina": self.disciplina,
            "ano_etapa": self.ano_etapa,
            "descritor": self.descritor,
            "enunciado": self.enunciado,
            "alt_a": self.alternativas.get("A", ""),
            "alt_b": self.alternativas.get("B", ""),
            "alt_c": self.alternativas.get("C", ""),
            "alt_d": self.alternativas.get("D", ""),
            "alt_e": self.alternativas.get("E", ""),
            "gabarito": self.gabarito,
            "tem_imagem": self.tem_imagem,
            "url_imagem": self.url_imagem,
            "dhash_imagem": self.dhash_imagem,
            "phash_imagem": self.phash_imagem,
            "hash_canonico": self.hash_canonico,
            "assinatura_matematica": self.assinatura_matematica,
            "texto_normalizado": self.texto_normalizado,
            "status_revisao": self.status_revisao,
            "fonte_principal": self.fonte_principal,
            "fontes_associadas": self.fonte_principal,
            "sha256_pdf_origem": self.sha256_pdf_origem,
            "pagina_pdf": self.pagina_pdf,
            "observacoes": " | ".join(dict.fromkeys(obs_partes)),
        }

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def preparar_copia_ocr_memoria(png_bytes: bytes) -> "Image.Image":
    """Cria cópia temporária em memória caso um fluxo futuro precise de pré-processamento OCR.

    A imagem PNG original salva em disco/Drive NUNCA é modificada, binarizada ou recomprimida.
    """
    if Image is None:
        raise RuntimeError("Pillow não está instalado.")
    with Image.open(io.BytesIO(png_bytes)) as img:
        return img.convert("L").copy()


# ---------------------------------------------------------------------------
# Coleta fiel de imagens em páginas HTML (bytes originais, sem thumbnails)
# ---------------------------------------------------------------------------

def _melhor_url_srcset(srcset: str, url_pagina: str) -> str:
    melhor_url = ""
    melhor_peso = -1.0
    for parte in (srcset or "").split(","):
        pedacos = parte.strip().split()
        if not pedacos:
            continue
        url_cand = urljoin(url_pagina, pedacos[0])
        peso = 1.0
        if len(pedacos) > 1:
            desc = pedacos[1].lower()
            m = re.match(r"^(\d+(?:\.\d+)?)(w|x)$", desc)
            if m:
                val = float(m.group(1))
                peso = val if m.group(2) == "w" else val * 1000.0
        if peso > melhor_peso:
            melhor_peso = peso
            melhor_url = url_cand
    return melhor_url


def _remover_parametros_redimensionamento(url: str) -> str:
    """Remove parâmetros de miniatura comuns (w, width, h, height, resize, fit, quality)."""
    parsed = urlparse(url)
    if not parsed.query:
        return url
    bloqueados = {"w", "width", "h", "height", "resize", "fit", "crop", "quality", "q"}
    filtrados = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True) if k.lower() not in bloqueados]
    return urlunparse(parsed._replace(query=urlencode(filtrados)))


def resolver_url_imagem_html_integral(img_tag: Tag, url_pagina: str) -> str:
    """Seleciona a URL em resolução integral de uma tag <img>, evitando thumbnails."""
    # 1. Atributos explícitos de imagem original usados por WordPress/Jetpack/CMS
    for attr in ("data-orig-file", "data-full-url", "data-large-file", "data-src-full"):
        val = str(img_tag.get(attr) or "").strip()
        if val:
            return urljoin(url_pagina, val)

    # 2. Link pai <a href="...png|svg|..."> apontando para a imagem em tamanho real
    parent = img_tag.parent
    if isinstance(parent, Tag) and parent.name == "a" and parent.get("href"):
        href_abs = urljoin(url_pagina, str(parent["href"]).strip())
        if _EXT_IMAGEM_RE.search(href_abs):
            return href_abs

    # 3. Maior resolução declarada em srcset / data-srcset
    for attr in ("srcset", "data-srcset"):
        srcset = str(img_tag.get(attr) or "").strip()
        if srcset:
            melhor = _melhor_url_srcset(srcset, url_pagina)
            if melhor:
                return _remover_parametros_redimensionamento(melhor)

    # 4. src / data-src removendo sufixo de thumbnail (-300x200) e query params de resize
    src = str(img_tag.get("data-src") or img_tag.get("src") or "").strip()
    if not src:
        return ""
    abs_url = _remover_parametros_redimensionamento(urljoin(url_pagina, src))
    return _WP_THUMB_RE.sub("", abs_url)


def detectar_formato_bytes_imagem(conteudo: bytes, content_type: str = "", url: str = "") -> str:
    """Identifica o formato original pelos magic bytes/Content-Type sem converter."""
    if conteudo.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    head_txt = conteudo[:256].lstrip().lower()
    if b"<svg" in head_txt or "image/svg" in (content_type or "").lower():
        return "svg"
    if conteudo.startswith(b"RIFF") and conteudo[8:12] == b"WEBP":
        return "webp"
    if conteudo.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if conteudo.startswith(b"\xff\xd8\xff"):
        return "jpg"
    m = _EXT_IMAGEM_RE.search(url or "")
    if m:
        ext = m.group(1).lower()
        return "jpg" if ext == "jpeg" else ext
    return "png"


def baixar_imagem_html_original(
    url_imagem: str,
    session: requests.Session | None = None,
    url_fallback: str = "",
    timeout: int = 25,
) -> tuple[bytes, str, str]:
    """Baixa bytes originais de uma imagem HTML preservando formato original (sem recompressão).

    Retorna: (bytes_originais, formato_original, url_efetiva)
    """
    cli = session or requests.Session()
    candidatas = [url_imagem]
    if url_fallback and url_fallback != url_imagem:
        candidatas.append(url_fallback)

    ultimo_erro: Exception | None = None
    for url in candidatas:
        try:
            resp = cli.get(url, timeout=timeout)
            resp.raise_for_status()
            raw = resp.content
            fmt = detectar_formato_bytes_imagem(raw, resp.headers.get("Content-Type", ""), url)
            return raw, fmt, url
        except Exception as exc:
            ultimo_erro = exc

    raise RuntimeError(f"Falha ao baixar imagem HTML original ({url_imagem}): {ultimo_erro}")


def extrair_imagens_html_originais(
    html_texto: str,
    url_pagina: str,
    diretorio_destino: Path | str | None = None,
    session: requests.Session | None = None,
) -> list[dict[str, Any]]:
    """Extrai e baixa imagens de uma página HTML em resolução integral preservando o formato."""
    soup = BeautifulSoup(html_texto, "html.parser")
    destino = Path(diretorio_destino) if diretorio_destino else None
    if destino:
        destino.mkdir(parents=True, exist_ok=True)

    resultados: list[dict[str, Any]] = []
    vistas: set[str] = set()

    for idx, img_tag in enumerate(soup.find_all("img"), start=1):
        url_integral = resolver_url_imagem_html_integral(img_tag, url_pagina)
        src_bruto = urljoin(url_pagina, str(img_tag.get("src") or "").strip()) if img_tag.get("src") else ""
        if not url_integral or url_integral in vistas or url_integral.startswith("data:"):
            continue
        vistas.add(url_integral)

        raw, fmt, url_final = baixar_imagem_html_original(
            url_integral, session=session, url_fallback=src_bruto
        )
        caminho = ""
        if destino is not None:
            nome = f"html_img_{idx:02d}_{sha256_bytes(raw)[:10]}.{fmt}"
            out_path = destino / nome
            out_path.write_bytes(raw)
            caminho = str(out_path)

        resultados.append(
            {
                "url_original": url_final,
                "formato": fmt,
                "tamanho_bytes": len(raw),
                "caminho_local": caminho,
                "bytes": raw,
                "alt": str(img_tag.get("alt") or "").strip(),
            }
        )

    return resultados


# ---------------------------------------------------------------------------
# Filtros negativos de documentos administrativos/jurídicos e limpeza de cabeçalhos
# ---------------------------------------------------------------------------

def _normalizar_sem_acento(texto: str) -> str:
    decod = unquote(texto or "")
    decomp = unicodedata.normalize("NFKD", decod)
    sem_acento = "".join(ch for ch in decomp if not unicodedata.combining(ch))
    # Normaliza ordinal masculino/feminino (nº / n°) para "no" / "n"
    sem_acento = sem_acento.replace("º", "o").replace("°", "o")
    return re.sub(r"\s+", " ", sem_acento.lower()).strip()


def _contem_termo_palavra(texto_norm: str, termo: str) -> bool:
    t_norm = _normalizar_sem_acento(termo)
    if not t_norm:
        return False
    if "/" in t_norm:
        blocos = [re.escape(p.strip()) for p in t_norm.split("/") if p.strip()]
        padrao = r"(?<![a-z0-9])" + r"\s*/\s*".join(blocos) + r"(?![a-z0-9])"
        return bool(re.search(padrao, texto_norm))
    partes = [re.escape(p) for p in re.split(r"[\s\-_]+", t_norm) if p]
    if not partes:
        return False
    padrao = r"(?<![a-z0-9])" + r"[\s\-_/]+".join(partes) + r"(?![a-z0-9])"
    return bool(re.search(padrao, texto_norm))


def detectar_etapa_bloqueada(
    texto_completo: str,
    fonte_nome: str = "",
    termos_em: list[str] | tuple[str, ...] | None = None,
    termos_es: list[str] | tuple[str, ...] | None = None,
    termos_anos_iniciais: list[str] | tuple[str, ...] | None = None,
    termos_outras_disciplinas: list[str] | tuple[str, ...] | None = None,
) -> tuple[bool, str, list[str]]:
    """Detecta PDFs/DOCXs fora do foco exclusivo (6º ao 9º ano — Matemática e Língua Portuguesa).

    Bloqueia Ensino Médio, Ensino Superior, ENEM/ENAMED, 1º ao 5º ano (anos iniciais/EF1/ANA)
    e outras disciplinas explícitas antes da extração/geração de PNG.
    Retorna `(eh_bloqueado, categoria, termos_detectados)`.
    """
    lista_em = list(_TERMOS_ENSINO_MEDIO_PDF)
    for t in termos_em or ():
        tn = _normalizar_sem_acento(t)
        if tn and tn not in lista_em:
            lista_em.append(tn)

    lista_es = list(_TERMOS_ENSINO_SUPERIOR_PDF)
    for t in termos_es or ():
        tn = _normalizar_sem_acento(t)
        if tn and tn not in lista_es:
            lista_es.append(tn)

    lista_ai_fonte = list(_TERMOS_ANOS_INICIAIS_PDF) + ["ana"]
    lista_ai_texto = list(_TERMOS_ANOS_INICIAIS_PDF)
    for t in termos_anos_iniciais or ():
        tn = _normalizar_sem_acento(t)
        if not tn:
            continue
        if tn not in lista_ai_fonte:
            lista_ai_fonte.append(tn)
        # Evita bloquear nome próprio "Ana" no corpo de questões (bloqueia "ana" apenas em fonte ou sigla maiúscula)
        if tn != "ana" and tn not in lista_ai_texto:
            lista_ai_texto.append(tn)

    lista_od = list(_TERMOS_OUTRAS_DISCIPLINAS_PDF)
    for t in termos_outras_disciplinas or ():
        tn = _normalizar_sem_acento(t)
        if tn and tn not in lista_od:
            lista_od.append(tn)

    # 1. Verifica URL/nome do arquivo da fonte
    fonte_norm = _normalizar_sem_acento(fonte_nome)
    if fonte_norm:
        achados_es_f = [t for t in lista_es if _contem_termo_palavra(fonte_norm, t)]
        if achados_es_f:
            return True, "ensino_superior", [f"fonte:{t}" for t in achados_es_f]
        achados_em_f = [t for t in lista_em if _contem_termo_palavra(fonte_norm, t)]
        if achados_em_f:
            return True, "ensino_medio", [f"fonte:{t}" for t in achados_em_f]
        achados_ai_f = [t for t in lista_ai_fonte if _contem_termo_palavra(fonte_norm, t)]
        if achados_ai_f:
            return True, "anos_iniciais", [f"fonte:{t}" for t in achados_ai_f]
        achados_od_f = [t for t in lista_od if _contem_termo_palavra(fonte_norm, t)]
        if achados_od_f and not any(_contem_termo_palavra(fonte_norm, d) for d in _TERMOS_DISCIPLINAS_ALVO_PDF):
            return True, "outra_disciplina", [f"fonte:{t}" for t in achados_od_f]

    texto_norm = _normalizar_sem_acento(texto_completo)
    if not texto_norm:
        return False, "", []

    # 2. Verifica capa/cabeçalho do documento (primeiros 2.500 chars para EM/ES; 1.200 para 1º-5º; 600 para outras disciplinas)
    cabecalho_norm = texto_norm[:2500]
    achados_es_cab = [t for t in lista_es if _contem_termo_palavra(cabecalho_norm, t)]
    if achados_es_cab:
        return True, "ensino_superior", achados_es_cab
    achados_em_cab = [t for t in lista_em if _contem_termo_palavra(cabecalho_norm, t)]
    if achados_em_cab:
        return True, "ensino_medio", achados_em_cab

    cab_ai_norm = texto_norm[:1200]
    achados_ai_cab = [t for t in lista_ai_texto if _contem_termo_palavra(cab_ai_norm, t)]
    if not achados_ai_cab and re.search(r"\bANA\b", (texto_completo or "")[:600]):
        achados_ai_cab = ["ANA"]
    if achados_ai_cab:
        return True, "anos_iniciais", achados_ai_cab

    cab_od_norm = texto_norm[:600]
    achados_od_cab = [t for t in lista_od if _contem_termo_palavra(cab_od_norm, t)]
    if achados_od_cab and not any(
        _contem_termo_palavra(f"{fonte_norm} {cab_od_norm}", d) for d in _TERMOS_DISCIPLINAS_ALVO_PDF
    ):
        return True, "outra_disciplina", achados_od_cab

    # 3. Verifica termos inequívocos de EM/ES no corpo completo
    achados_ineq = [
        t for t in _TERMOS_ETAPA_INEQUIVOCOS_PDF if _contem_termo_palavra(texto_norm, t)
    ]
    if achados_ineq:
        cat = (
            "ensino_superior"
            if any(t in lista_es for t in achados_ineq)
            else "ensino_medio"
        )
        return True, cat, achados_ineq

    return False, "", []


def detectar_documento_administrativo(
    texto_completo: str,
    fonte_nome: str = "",
    termos_extras: list[str] | tuple[str, ...] | None = None,
) -> tuple[bool, list[str]]:
    """Identifica PDFs administrativos/licitatórios (editais, contratos, pregões, Lei 14.133).

    Retorna `(eh_administrativo, termos_detectados)` para bloquear a extração ANTES de
    segmentar questões ou gerar recortes PNG.
    """
    fonte_norm = _normalizar_sem_acento(fonte_nome)
    if fonte_norm:
        termos_fonte = (
            "edital",
            "pregao",
            "termo de referencia",
            "minuta de contrato",
            "dispensa de licitacao",
            "inexigibilidade",
            "ata de registro",
            "chamamento",
            "diario oficial",
            "licitacao",
            "lei 14.133",
            "extrato de contrato",
            "processo licitatorio",
        )
        achados_fonte = [t for t in termos_fonte if _contem_termo_palavra(fonte_norm, t)]
        if achados_fonte:
            return True, [f"fonte:{t}" for t in achados_fonte]

    texto_norm = _normalizar_sem_acento(texto_completo)
    if not texto_norm:
        return False, []

    fortes_encontrados = [
        t for t in _TERMOS_ADMIN_FORTES_PDF if _contem_termo_palavra(texto_norm, t)
    ]
    if fortes_encontrados:
        return True, fortes_encontrados

    gerais_pool = list(_TERMOS_ADMIN_GERAIS_PDF)
    for extra in termos_extras or ():
        e_norm = _normalizar_sem_acento(extra)
        if e_norm and e_norm not in gerais_pool:
            gerais_pool.append(e_norm)

    gerais_encontrados: list[str] = []
    for termo in gerais_pool:
        if _contem_termo_palavra(texto_norm, termo):
            gerais_encontrados.append(termo)
            if len(gerais_encontrados) >= 2:
                return True, gerais_encontrados

    return False, []


def _eh_linha_cabecalho_institucional(linha: str, cabecalhos_repetidos: set[str] | None = None) -> bool:
    limpa = (linha or "").strip()
    if not limpa:
        return True
    if _CABECALHO_INSTITUCIONAL_RE.match(limpa):
        return True
    if cabecalhos_repetidos and _normalizar_sem_acento(limpa) in cabecalhos_repetidos:
        return True
    return False


def _detectar_cabecalhos_repetidos_pdf(textos_paginas: list[str]) -> set[str]:
    """Identifica linhas repetidas no topo/rodapé em 3+ páginas (ex.: cabeçalho de governo)."""
    if len(textos_paginas) < 3:
        return set()
    contagem: Counter[str] = Counter()
    for txt in textos_paginas:
        linhas = [ln.strip() for ln in (txt or "").splitlines() if ln.strip()]
        bordas = linhas[:3] + linhas[-2:]
        vistas_pag: set[str] = set()
        for ln in bordas:
            if _MARCADOR_EXPLICITO_QUESTAO_RE.match(ln):
                continue
            norm = _normalizar_sem_acento(ln)
            if 4 <= len(norm) <= 120 and norm not in vistas_pag:
                vistas_pag.add(norm)
                contagem[norm] += 1
    limiar = max(3, int(len(textos_paginas) * 0.5))
    return {ln for ln, qtd in contagem.items() if qtd >= limiar}


# ---------------------------------------------------------------------------
# Extração de gabarito, descritor, contexto e blocos de múltipla escolha
# ---------------------------------------------------------------------------

def extrair_mapa_gabarito(texto_completo: str) -> dict[int, str]:
    """Localiza seção final de gabarito no texto do PDF e retorna {num_questao: letra}."""
    mapa: dict[int, str] = {}
    match_sec = re.search(r"\bgabarito\b", texto_completo, flags=re.IGNORECASE)
    if not match_sec:
        return mapa
    trecho = texto_completo[match_sec.start() :]
    for m in _GABARITO_TABELA_RE.finditer(trecho):
        num = int(m.group(1))
        letra = m.group(2).upper()
        if 1 <= num <= 200 and num not in mapa:
            mapa[num] = letra
    return mapa


def extrair_descritor_texto(
    texto: str,
    disciplina: str = "",
    ano_etapa: str = "",
    matriz: list[dict[str, Any]] | None = None,
) -> str:
    """Extrai o código do descritor e resolve para código completo da matriz quando possível."""
    m = _DESCRITOR_RE.search(texto or "")
    if not m:
        return ""
    if m.group(1):
        return m.group(1).upper()

    num = int(m.group(2))
    curto = f"D{num}"
    if matriz:
        etapa_busca = "5º ano" if "5" in (ano_etapa or "") else ("9º ano" if "9" in (ano_etapa or "") else "")
        for item in matriz:
            if str(item.get("codigo_curto", "")).upper() != curto:
                continue
            if disciplina and item.get("disciplina", "").lower() != disciplina.lower():
                continue
            if etapa_busca and item.get("etapa", "").lower() != etapa_busca.lower():
                continue
            return str(item.get("codigo", curto))
    return curto


def inferir_contexto_documento(
    texto_inicial: str,
    fonte_nome: str = "",
    sistema_padrao: str = "",
    disciplina_padrao: str = "",
    ano_padrao: str = "",
) -> tuple[str, str, str]:
    """Infere (sistema, disciplina, ano_etapa) a partir do cabeçalho do PDF e nome da fonte."""
    blob = f"{fonte_nome}\n{texto_inicial[:2500]}".lower()

    if sistema_padrao:
        sistema = sistema_padrao
    elif "saepe" in blob or "caed" in blob or "pernambuco" in blob:
        sistema = "SAEPE"
    else:
        sistema = "SAEB"

    if disciplina_padrao:
        disciplina = disciplina_padrao
    elif any(k in blob for k in ("matemática", "matematica")):
        disciplina = "Matemática"
    elif any(k in blob for k in ("língua portuguesa", "lingua portuguesa", "português", "portugues")):
        disciplina = "Língua Portuguesa"
    else:
        disciplina = ""

    if ano_padrao:
        ano = ano_padrao
    else:
        m_ano = re.search(r"\b([6-9])\s*[º°o]?\s*ano\b", blob)
        ano = f"{m_ano.group(1)}º ano" if m_ano else ""

    return sistema, disciplina, ano


def parsear_bloco_multipla_escolha(
    bloco_texto: str,
    min_alternativas: int = 4,
    max_alternativas: int = 5,
    exigir_marcador_questao: bool = False,
    cabecalhos_repetidos: set[str] | None = None,
) -> tuple[str, dict[str, str], str] | None:
    """Separa um bloco de questão em (enunciado, alternativas, gabarito_inline).

    Retorna None se o bloco não for questão de múltipla escolha válida (ex.: discursiva,
    alíneas contratuais a)/b)/c)/d), seção de edital ou cabeçalho institucional sem item real).
    """
    linhas_brutas = [ln.strip() for ln in bloco_texto.splitlines() if ln.strip()]
    linhas = [
        ln for ln in linhas_brutas if not _eh_linha_cabecalho_institucional(ln, cabecalhos_repetidos)
    ]
    if not linhas:
        return None

    primeira_linha = linhas[0]
    tem_marcador_explicito = bool(_MARCADOR_EXPLICITO_QUESTAO_RE.match(primeira_linha))
    tem_marcador_numerico = bool(_INICIO_QUESTAO_RE.match(primeira_linha))

    if exigir_marcador_questao and not (tem_marcador_explicito or tem_marcador_numerico):
        return None
    if not tem_marcador_explicito and _SECAO_CONTRATO_RE.match(primeira_linha):
        return None

    # Bloqueia blocos cujo texto contenha termos jurídicos/administrativos típicos de contrato/edital
    bloco_norm = _normalizar_sem_acento("\n".join(linhas))
    if any(_contem_termo_palavra(bloco_norm, t) for t in _TERMOS_ADMIN_FORTES_PDF):
        return None
    if sum(1 for t in _TERMOS_ADMIN_GERAIS_PDF if _contem_termo_palavra(bloco_norm, t)) >= 2:
        return None

    gabarito_inline = ""
    linhas_limpas: list[str] = []
    for ln in linhas:
        m_gab = _GABARITO_INLINE_RE.search(ln)
        if m_gab:
            gabarito_inline = m_gab.group(1).upper()
            ln_sem_gab = _GABARITO_INLINE_RE.sub("", ln).strip()
            if ln_sem_gab:
                linhas_limpas.append(ln_sem_gab)
        else:
            linhas_limpas.append(ln)

    # Sem marcador explícito ("QUESTÃO"/"ITEM"), exige letras MAIÚSCULAS nas alternativas
    # para não confundir alíneas jurídicas minúsculas "a) ... b) ... c) ... d) ..." com itens de prova.
    alt_re = _ALTERNATIVA_RE if tem_marcador_explicito else _ALTERNATIVA_MAIUSCULA_RE
    alt_inline_re = (
        _ALTERNATIVAS_INLINE_RE if tem_marcador_explicito else _ALTERNATIVAS_INLINE_MAIUSCULA_RE
    )

    enunciado_linhas: list[str] = []
    alternativas: dict[str, str] = {}
    letra_atual: str | None = None

    for ln in linhas_limpas:
        inline_matches = list(alt_inline_re.finditer(ln))
        letras_inline = [(m.group(1) or m.group(2)).upper() for m in inline_matches]
        if len(inline_matches) >= 2 and letras_inline[0] in {"A", "B", "C", "D"}:
            prefixo = ln[: inline_matches[0].start()].strip()
            if prefixo and not alternativas:
                enunciado_linhas.append(prefixo)
            for idx, m in enumerate(inline_matches):
                letra = (m.group(1) or m.group(2)).upper()
                inicio = m.end()
                fim = inline_matches[idx + 1].start() if idx + 1 < len(inline_matches) else len(ln)
                alternativas[letra] = ln[inicio:fim].strip()
                letra_atual = letra
            continue

        m_alt = alt_re.match(ln)
        if m_alt:
            letra = (m_alt.group(1) or m_alt.group(2)).upper()
            conteudo = m_alt.group(3).strip()
            if letra == "A" or "A" in alternativas:
                alternativas[letra] = conteudo
                letra_atual = letra
                continue

        if letra_atual is None:
            enunciado_linhas.append(ln)
        else:
            alternativas[letra_atual] = f"{alternativas[letra_atual]} {ln}".strip()

    obrigatorias = ["A", "B", "C", "D"][:min_alternativas]
    if not all(k in alternativas and alternativas[k].strip() for k in obrigatorias):
        return None
    if len(alternativas) > max_alternativas:
        return None

    # Rejeita listas/alíneas jurídicas encerradas com ponto e vírgula sem marcador explícito de questão
    alts_ponto_virgula = sum(
        1 for v in alternativas.values() if v.rstrip().endswith((";", "; e", "; ou"))
    )
    if not tem_marcador_explicito and alts_ponto_virgula >= 3:
        return None

    # Evita alternativas degeneradas/repetidas
    valores_unicos = {_normalizar_sem_acento(v) for v in alternativas.values() if v.strip()}
    if len(valores_unicos) < min_alternativas:
        return None

    enunciado = "\n".join(enunciado_linhas).strip()
    enunciado = re.sub(
        r"^\s*(?:(?:quest[aã]o|item)\s*n?[º°.]?\s*\d{1,3}|\d{1,2})\s*[-–—:.)]*\s*",
        "",
        enunciado,
        flags=re.IGNORECASE,
    ).strip()

    if len(enunciado) < 10 or not re.search(r"[a-záàâãéêíóôõúç]", enunciado, flags=re.IGNORECASE):
        return None
    if _eh_linha_cabecalho_institucional(enunciado, cabecalhos_repetidos):
        return None

    return enunciado, alternativas, gabarito_inline


class PDFQuestionParser:
    """Extrator híbrido (texto + recorte PNG fiel sem perda) baseado em PyMuPDF."""

    def __init__(
        self,
        settings_path: Path | str = DEFAULT_SETTINGS_PATH,
        matriz_path: Path | str = DEFAULT_MATRIZ_PATH,
        image_config: ImageExtractionConfig | None = None,
    ) -> None:
        self.settings = (
            json.loads(Path(settings_path).read_text(encoding="utf-8"))
            if Path(settings_path).exists()
            else {}
        )
        self.parser_cfg = self.settings.get("parser", {})
        self.image_cfg = image_config or ImageExtractionConfig.from_settings(self.settings)

        self.min_alternativas = int(self.parser_cfg.get("min_alternativas", 4))
        self.max_alternativas = int(self.parser_cfg.get("max_alternativas", 5))
        self.pdf_render_dpi = self.image_cfg.pdf_render_dpi
        self.crop_padding_pt = self.image_cfg.crop_padding_pt
        self.fallback_full_question_png = self.image_cfg.fallback_full_question_png
        self.label_proximity_pt = self.image_cfg.label_proximity_pt
        self.limiar_vetores = int(self.parser_cfg.get("limiar_desenhos_vetoriais", 4))
        self.status_inicial = str(
            self.parser_cfg.get("status_revisao_inicial", "Pendente Revisão")
        )
        self.termos_administrativos = list(
            self.settings.get("descoberta", {}).get("termos_negativos_administrativos", [])
        )
        self.termos_ensino_medio = list(
            self.settings.get("descoberta", {}).get("termos_negativos_ensino_medio", [])
        )
        self.termos_ensino_superior = list(
            self.settings.get("descoberta", {}).get("termos_negativos_ensino_superior", [])
        )
        self.termos_anos_iniciais = list(
            self.settings.get("descoberta", {}).get("termos_negativos_anos_iniciais", [])
        )
        self.termos_outras_disciplinas = list(
            self.settings.get("descoberta", {}).get("termos_negativos_outras_disciplinas", [])
        )

        self.matriz: list[dict[str, Any]] = []
        if Path(matriz_path).exists():
            self.matriz = json.loads(Path(matriz_path).read_text(encoding="utf-8")).get(
                "descritores", []
            )

    def extrair_de_bytes(
        self,
        pdf_bytes: bytes,
        fonte_principal: str = "",
        diretorio_recortes: Path | str | None = None,
        sistema_padrao: str = "",
        disciplina_padrao: str = "",
        ano_padrao: str = "",
    ) -> list[QuestaoExtraida]:
        """Extrai questões de múltipla escolha a partir de bytes de um PDF."""
        if fitz is None:
            raise RuntimeError("PyMuPDF (fitz) não está instalado.")

        sha_pdf = sha256_bytes(pdf_bytes)
        recortes_dir = Path(diretorio_recortes) if diretorio_recortes else None
        if recortes_dir:
            recortes_dir.mkdir(parents=True, exist_ok=True)

        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
        try:
            textos_paginas = [page.get_text("text") or "" for page in doc]
            texto_completo = "\n".join(textos_paginas)

            # Filtro negativo pré-extração: rejeita editais/contratos/documentos administrativos
            # antes de segmentar questões ou gerar/subir qualquer recorte PNG.
            eh_admin, termos_admin = detectar_documento_administrativo(
                texto_completo,
                fonte_nome=fonte_principal,
                termos_extras=self.termos_administrativos,
            )
            if eh_admin:
                logger.warning(
                    "PDF rejeitado pelo filtro administrativo antes da extração (%s): termos=%s",
                    fonte_principal or sha_pdf[:12],
                    ", ".join(termos_admin[:6]),
                )
                return []

            # Filtro negativo pré-extração: bloqueia Ensino Médio, Ensino Superior e ENEM/ENAMED
            # antes de extrair qualquer questão ou gerar/subir recortes PNG.
            eh_etapa_bloq, cat_bloq, termos_etapa = detectar_etapa_bloqueada(
                texto_completo,
                fonte_nome=fonte_principal,
                termos_em=self.termos_ensino_medio,
                termos_es=self.termos_ensino_superior,
                termos_anos_iniciais=self.termos_anos_iniciais,
                termos_outras_disciplinas=self.termos_outras_disciplinas,
            )
            if eh_etapa_bloq:
                logger.warning(
                    "PDF rejeitado pelo filtro de etapa/exame (%s) antes da extração (%s): termos=%s",
                    cat_bloq,
                    fonte_principal or sha_pdf[:12],
                    ", ".join(termos_etapa[:6]),
                )
                return []

            cabecalhos_repetidos = _detectar_cabecalhos_repetidos_pdf(textos_paginas)
            mapa_gabarito = extrair_mapa_gabarito(texto_completo)
            sistema, disciplina, ano_etapa = inferir_contexto_documento(
                texto_completo,
                fonte_nome=fonte_principal,
                sistema_padrao=sistema_padrao,
                disciplina_padrao=disciplina_padrao,
                ano_padrao=ano_padrao,
            )

            questoes: list[QuestaoExtraida] = []
            for page_idx, page in enumerate(doc):
                segmentos = self._segmentar_questoes_pagina(
                    page, cabecalhos_repetidos=cabecalhos_repetidos
                )
                for seg in segmentos:
                    parsed = parsear_bloco_multipla_escolha(
                        seg["texto"],
                        min_alternativas=self.min_alternativas,
                        max_alternativas=self.max_alternativas,
                        exigir_marcador_questao=True,
                        cabecalhos_repetidos=cabecalhos_repetidos,
                    )
                    if parsed is None:
                        continue
                    enunciado, alternativas, gab_inline = parsed
                    num_q = seg["numero"]
                    gabarito = gab_inline or mapa_gabarito.get(num_q, "")

                    descritor = extrair_descritor_texto(
                        seg["texto"],
                        disciplina=disciplina,
                        ano_etapa=ano_etapa,
                        matriz=self.matriz,
                    )

                    # Sem marcador explícito ("QUESTÃO"/"ITEM"), exige ao menos algum sinal de prova
                    # (disciplina, ano/etapa, descritor ou gabarito) para evitar falsos positivos.
                    if (
                        not seg.get("marcador_explicito", False)
                        and not any((disciplina, ano_etapa, descritor, gabarito))
                    ):
                        continue

                    visual_rect, motivo_recorte, precisa_fallback_completo = (
                        self._detectar_bbox_visual_fiel(page, seg["rect"], seg["texto"])
                    )
                    precisa_recorte = visual_rect is not None or precisa_fallback_completo

                    caminho_png = ""
                    caminho_completo_png = ""
                    dhash_hex = ""
                    phash_hex = ""
                    largura_px = 0
                    altura_px = 0
                    tamanho_bytes = 0
                    excede_limite = False

                    if precisa_recorte:
                        # 1. Recorte fiel da figura/gráfico/tabela/tirinha com rótulos próximos
                        alvo_rect = visual_rect if visual_rect is not None else seg["rect"]
                        png_bytes, largura_px, altura_px = self._renderizar_regiao_png_fiel(
                            page, alvo_rect
                        )
                        tamanho_bytes = len(png_bytes)
                        excede_limite = (
                            tamanho_bytes > self.image_cfg.max_image_bytes_for_sheet_or_repo
                        )
                        # Hash perceptual sempre sobre cópia em memória (sem alterar png_bytes)
                        dhash_hex, phash_hex = calcular_hashes_perceptuais(png_bytes)

                        if recortes_dir is not None:
                            nome_png = f"{sha_pdf[:12]}_p{page_idx + 1}_q{num_q}.png"
                            out_path = recortes_dir / nome_png
                            out_path.write_bytes(png_bytes)
                            caminho_png = str(out_path)

                        # 2. Fallback fiel do bloco inteiro apenas quando distinto do recorte principal
                        if (
                            self.fallback_full_question_png
                            and precisa_fallback_completo
                            and visual_rect is not None
                        ):
                            png_full, _, _ = self._renderizar_regiao_png_fiel(page, seg["rect"])
                            if recortes_dir is not None:
                                nome_full = f"{sha_pdf[:12]}_p{page_idx + 1}_q{num_q}_completa.png"
                                full_path = recortes_dir / nome_full
                                full_path.write_bytes(png_full)
                                caminho_completo_png = str(full_path)

                    hash_can, texto_norm, ass_mat = calcular_hash_canonico(enunciado, alternativas)

                    questoes.append(
                        QuestaoExtraida(
                            numero_origem=num_q,
                            sistema=sistema,
                            disciplina=disciplina,
                            ano_etapa=ano_etapa,
                            descritor=descritor,
                            enunciado=enunciado,
                            alternativas=alternativas,
                            gabarito=gabarito,
                            tem_imagem=precisa_recorte,
                            caminho_recorte_png=caminho_png,
                            caminho_recorte_completo_png=caminho_completo_png,
                            formato_imagem="png",
                            dpi_imagem=self.pdf_render_dpi if precisa_recorte else 0,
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
                            sha256_pdf_origem=sha_pdf,
                            pagina_pdf=page_idx + 1,
                            motivo_recorte=motivo_recorte,
                        )
                    )
            return questoes
        finally:
            doc.close()

    def extrair_de_arquivo(
        self,
        caminho_pdf: Path | str,
        fonte_principal: str = "",
        diretorio_recortes: Path | str | None = None,
        sistema_padrao: str = "",
        disciplina_padrao: str = "",
        ano_padrao: str = "",
    ) -> list[QuestaoExtraida]:
        path = Path(caminho_pdf)
        return self.extrair_de_bytes(
            pdf_bytes=path.read_bytes(),
            fonte_principal=fonte_principal or path.name,
            diretorio_recortes=diretorio_recortes,
            sistema_padrao=sistema_padrao,
            disciplina_padrao=disciplina_padrao,
            ano_padrao=ano_padrao,
        )

    def _segmentar_questoes_pagina(
        self,
        page: "fitz.Page",
        cabecalhos_repetidos: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Agrupa blocos de texto da página por início real de questão preservando bounding boxes.

        Descarta cabeçalhos institucionais repetidos e não usa fallback cego de página inteira
        quando não há marcador de questão, evitando transformar páginas de editais em itens.
        """
        blocos = page.get_text("blocks")
        blocos_texto = [b for b in blocos if len(b) >= 7 and b[6] == 0 and str(b[4]).strip()]
        blocos_texto.sort(key=lambda b: (round(b[1], 1), round(b[0], 1)))

        segmentos: list[dict[str, Any]] = []
        atual: dict[str, Any] | None = None

        for b in blocos_texto:
            x0, y0, x1, y1, texto = b[0], b[1], b[2], b[3], str(b[4]).strip()
            linhas = [
                ln
                for ln in texto.splitlines()
                if ln.strip() and not _eh_linha_cabecalho_institucional(ln, cabecalhos_repetidos)
            ]
            if not linhas:
                continue

            sub_partes = self._dividir_bloco_por_questoes(linhas)
            total_sub = len(sub_partes)
            altura = max(y1 - y0, 1.0)

            for idx, (num_encontrado, sub_texto, eh_explicito) in enumerate(sub_partes):
                sub_y0 = y0 + (altura * idx / total_sub)
                sub_y1 = y0 + (altura * (idx + 1) / total_sub)
                rect_sub = fitz.Rect(x0, sub_y0, x1, sub_y1)

                if num_encontrado is not None:
                    if atual is not None:
                        segmentos.append(atual)
                    atual = {
                        "numero": num_encontrado,
                        "texto": sub_texto,
                        "rect": rect_sub,
                        "marcador_explicito": eh_explicito,
                    }
                elif atual is not None:
                    atual["texto"] = f"{atual['texto']}\n{sub_texto}"
                    atual["rect"] = atual["rect"] | rect_sub

        if atual is not None:
            segmentos.append(atual)

        # Expande horizontal/verticalmente até o início da próxima questão para cobrir figuras entre textos
        for idx, seg in enumerate(segmentos):
            y_topo = seg["rect"].y0
            y_base = (
                segmentos[idx + 1]["rect"].y0 - 2
                if idx + 1 < len(segmentos)
                else page.rect.y1 - 10
            )
            seg["rect"] = fitz.Rect(
                max(page.rect.x0 + 6, min(seg["rect"].x0, page.rect.x0 + 36)),
                max(page.rect.y0, y_topo),
                min(page.rect.x1 - 6, max(seg["rect"].x1, page.rect.x1 - 36)),
                min(page.rect.y1, max(seg["rect"].y1, y_base)),
            )

        return segmentos

    @staticmethod
    def _dividir_bloco_por_questoes(linhas: list[str]) -> list[tuple[int | None, str, bool]]:
        partes: list[tuple[int | None, str, bool]] = []
        buf: list[str] = []
        num_corrente: int | None = None
        explicito_corrente = False

        for ln in linhas:
            m = _INICIO_QUESTAO_RE.match(ln)
            eh_explicito = bool(_MARCADOR_EXPLICITO_QUESTAO_RE.match(ln))
            if m and (eh_explicito or not _SECAO_CONTRATO_RE.match(ln)):
                if buf:
                    partes.append((num_corrente, "\n".join(buf), explicito_corrente))
                    buf = []
                num_str = m.group(1) or m.group(2)
                num_corrente = int(num_str)
                explicito_corrente = eh_explicito
                buf.append(ln)
            else:
                buf.append(ln)

        if buf:
            partes.append((num_corrente, "\n".join(buf), explicito_corrente))
        return partes

    def _coletar_caixas_visuais(self, page: "fitz.Page", q_rect: "fitz.Rect") -> tuple[list["fitz.Rect"], list[str]]:
        """Coleta caixas de imagens raster + desenhos vetoriais (linhas, curvas, polígonos, gráficos)."""
        caixas: list[fitz.Rect] = []
        motivos: list[str] = []
        page_w = max(page.rect.width, 1.0)
        page_h = max(page.rect.height, 1.0)

        # 1. Imagens raster embutidas
        try:
            for img_info in page.get_image_info(xrefs=True):
                bbox = fitz.Rect(img_info["bbox"])
                if bbox.is_empty or bbox.width < 12 or bbox.height < 12:
                    continue
                if bbox.intersects(q_rect):
                    caixas.append(bbox)
                    if "figura_raster" not in motivos:
                        motivos.append("figura_raster")
        except Exception:
            pass

        # 2. Desenhos vetoriais (gráficos, planos cartesianos, geometria, setas, tabelas)
        vetores_validos: list[fitz.Rect] = []
        try:
            for d in page.get_drawings():
                d_rect_raw = d.get("rect")
                if not d_rect_raw:
                    continue
                d_rect = fitz.Rect(d_rect_raw)
                if d_rect.is_empty:
                    continue
                # Ignora moldura/fundo da página inteira
                if d_rect.width > page_w * 0.92 and d_rect.height > page_h * 0.92:
                    continue
                # Ignora micro-ruídos < 1 pt sem extensão
                if d_rect.width < 1.0 and d_rect.height < 1.0:
                    continue
                if d_rect.intersects(q_rect):
                    vetores_validos.append(d_rect)
        except Exception:
            pass

        # Aceita desenhos vetoriais se houver múltiplas primitivas ou uma figura com área relevante
        if vetores_validos:
            uniao_vet = fitz.Rect(vetores_validos[0])
            for vr in vetores_validos[1:]:
                uniao_vet |= vr
            tem_figura_vetorial = (
                len(vetores_validos) >= self.limiar_vetores
                or (uniao_vet.width >= 35 and uniao_vet.height >= 25)
            )
            if tem_figura_vetorial:
                caixas.extend(vetores_validos)
                motivos.append(f"vetores({len(vetores_validos)})")

        return caixas, motivos

    def _expandir_bbox_com_rotulos_proximos(
        self,
        page: "fitz.Page",
        visual_rect: "fitz.Rect",
        q_rect: "fitz.Rect",
    ) -> tuple["fitz.Rect", int]:
        """Une textos/rótulos próximos (vértices, eixos, ângulos, unidades, legendas, balões)."""
        prox = self.label_proximity_pt
        rect_atual = fitz.Rect(visual_rect)
        rotulos_incluidos = 0

        # Extrai linhas com bbox via page.get_text("dict") para capturar rótulos e legendas completos
        linhas_candidatas: list[tuple[fitz.Rect, str]] = []
        try:
            page_dict = page.get_text("dict")
            for block in page_dict.get("blocks", []):
                if block.get("type") != 0:
                    continue
                for line in block.get("lines", []):
                    l_rect = fitz.Rect(line["bbox"])
                    if not l_rect.intersects(q_rect):
                        continue
                    texto_ln = "".join(span.get("text", "") for span in line.get("spans", [])).strip()
                    if not texto_ln:
                        continue
                    # Nunca puxa linhas de alternativas (A), B), C), D) ou título "Questão XX"
                    if _INICIO_QUESTAO_RE.match(texto_ln) or _ALTERNATIVA_RE.match(texto_ln):
                        continue
                    linhas_candidatas.append((l_rect, texto_ln))
        except Exception:
            pass

        # Palavras individuais (captura letras de vértices e números de eixos mesmo soltos)
        palavras_candidatas: list[tuple[fitz.Rect, str]] = []
        try:
            for w in page.get_text("words"):
                w_rect = fitz.Rect(w[0], w[1], w[2], w[3])
                w_txt = str(w[4]).strip()
                if not w_txt or not w_rect.intersects(q_rect):
                    continue
                palavras_candidatas.append((w_rect, w_txt))
        except Exception:
            pass

        # Duas passagens para capturar rótulos compostos (ex.: "10 cm", "Figura 1", balões)
        for _ in range(2):
            zona = fitz.Rect(
                max(q_rect.x0, rect_atual.x0 - prox),
                max(q_rect.y0, rect_atual.y0 - prox),
                min(q_rect.x1, rect_atual.x1 + prox),
                min(q_rect.y1, rect_atual.y1 + prox),
            )
            alterou = False

            for l_rect, texto_ln in linhas_candidatas:
                if not l_rect.intersects(zona):
                    continue
                eh_dentro_ou_muito_perto = l_rect.intersects(rect_atual) or (
                    len(texto_ln) <= 45
                )
                eh_legenda = bool(_LEGENDA_VISUAL_RE.match(texto_ln))
                eh_rotulo_curto = len(texto_ln) <= 24 or bool(_ROTULO_CURTO_RE.match(texto_ln))

                if eh_dentro_ou_muito_perto or eh_legenda or eh_rotulo_curto:
                    # Evita puxar parágrafo longo de enunciado que apenas termina acima da figura
                    if len(texto_ln) > 55 and not eh_legenda and not l_rect.intersects(rect_atual):
                        continue
                    novo = rect_atual | l_rect
                    if novo != rect_atual:
                        rect_atual = novo
                        rotulos_incluidos += 1
                        alterou = True

            for w_rect, w_txt in palavras_candidatas:
                if not w_rect.intersects(zona):
                    continue
                if _ROTULO_CURTO_RE.match(w_txt) or w_rect.intersects(rect_atual):
                    novo = rect_atual | w_rect
                    if novo != rect_atual:
                        rect_atual = novo
                        rotulos_incluidos += 1
                        alterou = True

            if not alterou:
                break

        return rect_atual, rotulos_incluidos

    def _detectar_bbox_visual_fiel(
        self, page: "fitz.Page", q_rect: "fitz.Rect", texto: str
    ) -> tuple["fitz.Rect | None", str, bool]:
        """Detecta a região visual exata (imagens + vetores + rótulos) e se precisa fallback completo.

        Retorna: (bbox_visual_ou_None, motivo, precisa_fallback_questao_completa)
        """
        caixas, motivos = self._coletar_caixas_visuais(page, q_rect)
        tem_equacao = bool(_EQUACAO_COMPLEXA_RE.search(texto or ""))
        texto_low = (texto or "").lower()
        tem_tabela_ou_tirinha = any(
            termo in texto_low for termo in ("tabela", "quadro", "tirinha", "charge", "malha quadriculada")
        )

        visual_rect: fitz.Rect | None = None
        if caixas:
            visual_rect = fitz.Rect(caixas[0])
            for c in caixas[1:]:
                visual_rect |= c
            visual_rect, qtd_rotulos = self._expandir_bbox_com_rotulos_proximos(
                page, visual_rect, q_rect
            )
            if qtd_rotulos > 0:
                motivos.append(f"rotulos_proximos({qtd_rotulos})")

        if tem_equacao:
            motivos.append("equacao_ou_fracao_complexa")

        # Fallback do bloco inteiro da questão quando há fórmulas/tabelas ou desenhos misturados ao texto
        desenho_misturado_texto = False
        if visual_rect is not None and q_rect.height > 0:
            # Se os elementos visuais ocupam mais de 65% da altura da questão, estão intercalados com texto
            if (visual_rect.height / q_rect.height) >= 0.65:
                desenho_misturado_texto = True

        precisa_fallback = tem_equacao or tem_tabela_ou_tirinha or desenho_misturado_texto
        if visual_rect is None and not precisa_fallback:
            return None, "", False

        return visual_rect, "+".join(motivos) or "bloco_visual", precisa_fallback

    def _renderizar_regiao_png_fiel(
        self, page: "fitz.Page", rect: "fitz.Rect"
    ) -> tuple[bytes, int, int]:
        """Renderiza região diretamente do PDF original em RGB sem perda (PNG).

        Nunca converte para JPEG, nunca aplica binarização, P&B ou filtros destrutivos.
        """
        pad = self.crop_padding_pt
        clip = fitz.Rect(
            max(page.rect.x0, rect.x0 - pad),
            max(page.rect.y0, rect.y0 - pad),
            min(page.rect.x1, rect.x1 + pad),
            min(page.rect.y1, rect.y1 + pad),
        )
        zoom = self.pdf_render_dpi / 72.0
        pix = page.get_pixmap(
            matrix=fitz.Matrix(zoom, zoom),
            clip=clip,
            colorspace=fitz.csRGB,
            alpha=False,
        )
        png_bytes = pix.tobytes("png")
        return png_bytes, int(pix.width), int(pix.height)
