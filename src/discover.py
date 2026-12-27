"""Busca ativa recorrente de links públicos de provas, simulados e atividades SAEB/SAEPE.

Combina:
a) Leitura de sitemap.xml (inclusive sitemap index), feeds RSS/Atom, APIs abertas de CMS
   (ex.: WordPress REST API) e links HTML em páginas índice de `config/seed_domains.json`;
b) Consultas configuráveis via API de busca opcional (GitHub Secrets: SEARCH_API_PROVIDER,
   SEARCH_API_KEY, SEARCH_ENGINE_ID), com fallback limpo para sitemap/RSS/CMS se não
   estiver configurada (nunca faz raspagem direta do Google HTML).

Regras de segurança e curadoria:
- Respeita robots.txt por domínio;
- Bloqueia domínios com paywall/login/anti-bot (Scribd, Docsity, Passei Direto etc.);
- Aprovação automática ("Aprovada") APENAS para PDFs públicos diretos hospedados em
  domínios oficiais em whitelist (.gov.br, .edu.br, caeddigital.net);
- Todos os demais links entram como "Aguardando Aprovação" na aba Fontes_Descobertas.
"""

from __future__ import annotations

import gzip
import json
import logging
import os
import re
import time
import unicodedata
import urllib.robotparser
import warnings
import xml.etree.ElementTree as ET
from collections.abc import Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urljoin, urlparse

import feedparser
import requests
from bs4 import BeautifulSoup

try:
    import certifi
except ImportError:  # pragma: no cover
    certifi = None

try:
    from urllib3.exceptions import InsecureRequestWarning
except ImportError:  # pragma: no cover
    InsecureRequestWarning = Warning

logger = logging.getLogger(__name__)

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_SETTINGS_PATH = ROOT_DIR / "config" / "settings.json"
DEFAULT_SEED_DOMAINS_PATH = ROOT_DIR / "config" / "seed_domains.json"

# Lista restrita de hosts legados que permitem fallback pontual de leitura em caso de SSLError.
# Nunca afeta outros domínios, nunca altera session.verify globalmente e nunca afeta o Apps Script.
DEFAULT_SSL_FALLBACK_HOSTS: tuple[str, ...] = ("www.seduc.ce.gov.br",)

# Termos negativos padrão para bloquear documentos administrativos/licitatórios, outros exames
# e links de navegação/menu que não representam cadernos, provas ou simulados SAEB/SAEPE.
DEFAULT_TERMOS_ADMINISTRATIVOS: tuple[str, ...] = (
    "edital",
    "pregão",
    "pregao",
    "termo de referência",
    "termo de referencia",
    "minuta de contrato",
    "contrato administrativo",
    "contratada",
    "contratante",
    "lei nº 14.133",
    "lei n° 14.133",
    "lei 14.133",
    "14.133/2021",
    "lei 8.666",
    "certidão negativa",
    "certidao negativa",
    "cndt",
    "penalidades",
    "dispensa de licitação",
    "dispensa de licitacao",
    "inexigibilidade",
    "licitação",
    "licitacao",
    "chamamento",
    "diário oficial",
    "diario oficial",
    "ata de registro",
    "extrato de contrato",
    "processo licitatório",
    "processo licitatorio",
    "aviso de licitação",
    "aviso de licitacao",
    "homologação",
    "homologacao",
    "adjudicação",
    "adjudicacao",
    "credenciamento",
    "processo seletivo",
    "manual_aplicador",
    "manual do aplicador",
    "procuradoria",
)

DEFAULT_TERMOS_OUTROS_EXAMES: tuple[str, ...] = (
    "enem",
    "enamed",
    "pnd",
    "encceja",
    "enade",
    "revalida",
    "celpe-bras",
    "celpebras",
    "vestibular",
    "sisu",
    "prouni",
    "fies",
    "censo escolar",
    "censo da educação superior",
    "censo da educacao superior",
    "concurso público",
    "concurso publico",
    "concurso",
    "pgm",
)

DEFAULT_TERMOS_ENSINO_MEDIO: tuple[str, ...] = (
    "ensino médio",
    "ensino medio",
    "ensino-medio",
    "novo ensino médio",
    "novo ensino medio",
    "3ª série",
    "3a serie",
    "3ª serie",
    "2ª série",
    "2a serie",
    "2ª serie",
    "1ª série",
    "1a serie",
    "1ª serie",
    "3º ano em",
    "3o ano em",
    "2º ano em",
    "2o ano em",
    "1º ano em",
    "1o ano em",
    "saeb em",
    "saeb ensino médio",
    "saeb ensino medio",
    "saepe em",
    "saepe ensino médio",
    "saepe ensino medio",
    "e.m.",
    "médio/em",
    "medio/em",
    "3-4em",
    "3-4_em",
)

DEFAULT_TERMOS_ENSINO_SUPERIOR: tuple[str, ...] = (
    "ensino superior",
    "educação superior",
    "educacao superior",
    "educacao-superior",
    "censo da educação superior",
    "censo da educacao superior",
    "censo superior",
    "sinaes",
    "graduação",
    "graduacao",
    "pós-graduação",
    "pos-graduacao",
    "igc",
    "cpc",
    "indicadores de qualidade da educação superior",
    "indicadores de qualidade da educacao superior",
    "curso superior",
    "ies",
)

DEFAULT_TERMOS_ANOS_INICIAIS: tuple[str, ...] = (
    "1º ano",
    "1o ano",
    "1° ano",
    "1ºano",
    "1°ano",
    "1-ano",
    "1ano",
    "2º ano",
    "2o ano",
    "2° ano",
    "2ºano",
    "2°ano",
    "2-ano",
    "2ano",
    "3º ano",
    "3o ano",
    "3° ano",
    "3ºano",
    "3°ano",
    "3-ano",
    "3ano",
    "4º ano",
    "4o ano",
    "4° ano",
    "4ºano",
    "4°ano",
    "4-ano",
    "4ano",
    "5º ano",
    "5o ano",
    "5° ano",
    "5ºano",
    "5°ano",
    "5-ano",
    "5ano",
    "ana",
    "ef1",
    "anos iniciais",
    "5-9ef",
    "5-9_ef",
    "avaliação nacional da alfabetização",
    "avaliacao nacional da alfabetizacao",
)

DEFAULT_TERMOS_OUTRAS_DISCIPLINAS: tuple[str, ...] = (
    "ciências",
    "ciencias",
    "história",
    "historia",
    "geografia",
    "inglês",
    "ingles",
    "arte",
    "educação física",
    "educacao fisica",
    "ensino religioso",
    "física",
    "fisica",
    "química",
    "quimica",
    "biologia",
    "filosofia",
    "sociologia",
)

_TERMOS_DISCIPLINAS_PERMITIDAS: tuple[str, ...] = (
    "matematica",
    "lingua portuguesa",
    "portugues",
    "portuguesa",
    "lp",
    "mt",
)

DEFAULT_CAMINHOS_BLOQUEADOS_INEP: tuple[str, ...] = (
    "/noticias",
    "/noticia",
    "/assessoria",
    "/comunicados",
    "/comunicado",
    "/enem",
    "/enamed",
    "/educacao-superior",
    "/ensino-medio",
    "/enade",
    "/encceja",
    "/pnd",
    "/revalida",
    "/celpe-bras",
    "/sinaes",
    "/censo-escolar",
    "/censo-da-educacao-superior",
)

DEFAULT_TERMOS_NAVEGACAO: tuple[str, ...] = (
    "ir para o conteúdo",
    "ir para o conteudo",
    "ir para o menu",
    "ir para a busca",
    "ir para o rodapé",
    "ir para o rodape",
    "pular para o conteúdo",
    "pular para o conteudo",
    "alto contraste",
    "mapa do site",
    "acessibilidade",
    "fale conosco",
    "ouvidoria",
    "política de privacidade",
    "politica de privacidade",
    "termos de uso",
    "painel de resultados",
    "painel de monitoramento",
    "gov.br",
)

DEFAULT_CAMINHOS_NAVEGACAO: tuple[str, ...] = (
    "/historico",
    "/questionarios",
    "/matrizes-e-escalas",
    "/resultados",
    "/legislacao",
    "/perguntas-frequentes",
    "/acesso-a-informacao",
    "/noticias/",
    "/centrais-de-conteudo/noticias",
    "/guias-manuais-e-cartilhas",
    "/saeb-aprovacao",
    "/outros-documentos",
    "/wp-login",
    "/wp-admin",
    "/categoria/",
    "/category/",
    "/tag/",
    "/author/",
    "/contato",
    "/ouvidoria",
    "/transparencia",
)

# Evidência mínima de conteúdo avaliativo/material didático exigida para páginas HTML (não-PDF)
_TERMOS_CONTEUDO_AVALIATIVO: tuple[str, ...] = (
    "simulado",
    "simulados",
    "caderno",
    "cadernos",
    "prova",
    "provas",
    "gabarito",
    "gabaritos",
    "questao",
    "questoes",
    "descritor",
    "descritores",
    "avaliacao diagnostica",
    "atividade",
    "atividades",
    "banco de itens",
    "itens comentados",
)


@dataclass
class DescobertaLink:
    url: str
    dominio: str
    titulo: str
    origem_descoberta: str
    tipo_conteudo: str
    eh_pdf_direto: bool
    sistema_sugerido: str
    disciplina_sugerida: str
    ano_sugerido: str
    status: str
    motivo_status: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def carregar_json(path: Path | str) -> dict[str, Any]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def extrair_dominio(url: str) -> str:
    return (urlparse(url).hostname or "").lower().strip()


def dominio_bloqueado(url: str, lista_bloqueio: list[str]) -> bool:
    host = extrair_dominio(url)
    if not host:
        return True
    for bloqueado in lista_bloqueio:
        b = bloqueado.lower().strip().lstrip(".")
        if host == b or host.endswith(f".{b}"):
            return True
    return False


def dominio_em_whitelist(url: str, whitelist: list[str]) -> bool:
    host = extrair_dominio(url)
    if not host:
        return False
    for regra in whitelist:
        r = regra.lower().strip()
        if r.startswith("."):
            if host.endswith(r) or host == r.lstrip("."):
                return True
        else:
            if host == r or host.endswith(f".{r}"):
                return True
    return False


def eh_url_pdf_direto(url: str, content_type: str = "") -> bool:
    parsed = urlparse(url)
    path_lower = (parsed.path or "").lower()
    if path_lower.endswith(".pdf"):
        return True
    if "application/pdf" in (content_type or "").lower():
        return True
    return False


def _normalizar_para_filtro(texto: str) -> str:
    """Remove acentos, decodifica URL e normaliza separadores para comparação robusta."""
    decodificado = unquote(texto or "")
    decomp = unicodedata.normalize("NFKD", decodificado)
    sem_acento = "".join(ch for ch in decomp if not unicodedata.combining(ch))
    sem_acento = sem_acento.replace("°", "o")
    return re.sub(r"\s+", " ", sem_acento.lower()).strip()


def encontrar_termo_negativo(texto: str, termos: list[str] | tuple[str, ...]) -> str | None:
    """Retorna o primeiro termo negativo encontrado com fronteira de palavra/separador."""
    alvo = _normalizar_para_filtro(texto)
    if not alvo:
        return None
    for termo in termos:
        t_norm = _normalizar_para_filtro(termo)
        if not t_norm:
            continue
        # Preserva "/" explícito (ex.: "medio/em" -> "medio/em" ou "medio / em", nunca "medio em")
        if "/" in t_norm:
            blocos_barra = [re.escape(p.strip()) for p in t_norm.split("/") if p.strip()]
            padrao = r"(?<![a-z0-9])" + r"\s*/\s*".join(blocos_barra) + r"(?![a-z0-9])"
        else:
            # Aceita espaços, hífens ou underscores entre palavras do termo (ex.: ensino-medio)
            partes = [re.escape(p) for p in re.split(r"[\s\-_]+", t_norm) if p]
            if not partes:
                continue
            padrao = r"(?<![a-z0-9])" + r"[\s\-_/]+".join(partes) + r"(?![a-z0-9])"
        if re.search(padrao, alvo):
            return termo
    return None


def eh_link_administrativo(
    url: str,
    titulo: str = "",
    termos_admin: list[str] | tuple[str, ...] | None = None,
) -> bool:
    """Indica se URL/título corresponde a edital, pregão, contrato ou documento administrativo."""
    lista = DEFAULT_TERMOS_ADMINISTRATIVOS if termos_admin is None else termos_admin
    return encontrar_termo_negativo(f"{url} {titulo}", lista) is not None


def eh_outro_exame_irrelevante(
    url: str,
    titulo: str = "",
    termos_exames: list[str] | tuple[str, ...] | None = None,
) -> bool:
    """Indica se URL/título refere-se a outros exames/programas (ENEM, ENAMED, PND etc.)."""
    lista = DEFAULT_TERMOS_OUTROS_EXAMES if termos_exames is None else termos_exames
    return encontrar_termo_negativo(f"{url} {titulo}", lista) is not None


def eh_ensino_medio_ou_superior(
    url: str,
    titulo: str = "",
    termos_em: list[str] | tuple[str, ...] | None = None,
    termos_es: list[str] | tuple[str, ...] | None = None,
) -> tuple[bool, str]:
    """Indica se URL/título pertence ao Ensino Médio ou Ensino/Educação Superior (fora do EF 5º-9º)."""
    lista_em = DEFAULT_TERMOS_ENSINO_MEDIO if termos_em is None else termos_em
    lista_es = DEFAULT_TERMOS_ENSINO_SUPERIOR if termos_es is None else termos_es
    blob = f"{url} {titulo}"
    if encontrar_termo_negativo(blob, lista_es) is not None:
        return True, "Ensino Superior / Educação Superior fora do escopo (foco EF 5º ao 9º ano)."
    if encontrar_termo_negativo(blob, lista_em) is not None:
        return True, "Ensino Médio fora do escopo (foco exclusivo EF 5º ao 9º ano)."
    return False, ""


def eh_url_inep_bloqueada(
    url: str,
    caminhos_inep: list[str] | tuple[str, ...] | None = None,
) -> bool:
    """Bloqueia páginas de notícias, comunicados, assessoria, ENEM, ENAMED, EM e ES no INEP."""
    parsed = urlparse(url or "")
    host = (parsed.hostname or "").lower().strip()
    path_norm = _normalizar_para_filtro(parsed.path or "")
    eh_inep = (
        host == "inep.gov.br"
        or host.endswith(".inep.gov.br")
        or ((host == "gov.br" or host.endswith(".gov.br")) and (path_norm == "/inep" or path_norm.startswith("/inep/")))
    )
    if not eh_inep:
        return False
    lista = DEFAULT_CAMINHOS_BLOQUEADOS_INEP if caminhos_inep is None else caminhos_inep
    for seg in lista:
        seg_norm = _normalizar_para_filtro(seg)
        if not seg_norm:
            continue
        if seg_norm in path_norm:
            return True
    return False


def eh_anos_iniciais(
    url: str,
    titulo: str = "",
    termos_anos_iniciais: list[str] | tuple[str, ...] | None = None,
) -> bool:
    """Indica se URL/título pertence ao 1º–5º ano / EF1 / ANA (fora do foco 6º–9º ano)."""
    lista = DEFAULT_TERMOS_ANOS_INICIAIS if termos_anos_iniciais is None else termos_anos_iniciais
    return encontrar_termo_negativo(f"{url} {titulo}", lista) is not None


def eh_outra_disciplina_bloqueada(
    url: str,
    titulo: str = "",
    termos_outras_disc: list[str] | tuple[str, ...] | None = None,
) -> bool:
    """Indica se URL/título pertence a disciplina fora de Matemática e Língua Portuguesa."""
    lista = (
        DEFAULT_TERMOS_OUTRAS_DISCIPLINAS
        if termos_outras_disc is None
        else termos_outras_disc
    )
    path_url = urlparse(url or "").path or ""
    if encontrar_termo_negativo(path_url, lista) is not None:
        return True
    blob = f"{url} {titulo}"
    if encontrar_termo_negativo(blob, lista) is not None:
        # Só libera se o título/URL declarar explicitamente Matemática ou Língua Portuguesa
        # (ex.: questão de LP sobre "história em quadrinhos")
        if encontrar_termo_negativo(blob, _TERMOS_DISCIPLINAS_PERMITIDAS) is None:
            return True
    return False


def eh_etapa_ou_exame_bloqueado(
    url: str,
    titulo: str = "",
    termos_exames: list[str] | tuple[str, ...] | None = None,
    termos_em: list[str] | tuple[str, ...] | None = None,
    termos_es: list[str] | tuple[str, ...] | None = None,
    caminhos_inep: list[str] | tuple[str, ...] | None = None,
    termos_anos_iniciais: list[str] | tuple[str, ...] | None = None,
    termos_outras_disc: list[str] | tuple[str, ...] | None = None,
) -> tuple[bool, str]:
    """Verifica de forma unificada se URL/título está fora do foco 6º–9º ano Mat/LP."""
    if eh_url_inep_bloqueada(url, caminhos_inep):
        return True, "URL do INEP em seção bloqueada (notícias/assessoria/comunicados/ENEM/ENAMED/EM/ES)."
    if eh_outro_exame_irrelevante(url, titulo, termos_exames):
        return True, "Outro exame/programa fora do escopo SAEB/SAEPE."
    eh_etapa, motivo_etapa = eh_ensino_medio_ou_superior(url, titulo, termos_em, termos_es)
    if eh_etapa:
        return True, motivo_etapa
    if eh_anos_iniciais(url, titulo, termos_anos_iniciais):
        return True, "Anos iniciais (1º ao 5º ano / ANA / EF1) fora do foco exclusivo (6º ao 9º ano)."
    if eh_outra_disciplina_bloqueada(url, titulo, termos_outras_disc):
        return True, "Disciplina fora do foco exclusivo (apenas Matemática e Língua Portuguesa)."
    return False, ""


def eh_url_redirect_google(url: str) -> bool:
    """Detecta links de redirecionamento do Google (ex.: https://www.google.com/url?q=...)."""
    parsed = urlparse(url or "")
    host = (parsed.hostname or "").lower().strip()
    path = (parsed.path or "").lower().strip()
    return host in ("google.com", "www.google.com") and (path == "/url" or path.startswith("/url/"))


def eh_link_navegacao_ou_generico(
    url: str,
    titulo: str = "",
    eh_pdf_direto: bool = False,
    termos_nav: list[str] | tuple[str, ...] | None = None,
    caminhos_nav: list[str] | tuple[str, ...] | None = None,
    pagina_origem: str = "",
) -> bool:
    """Detecta âncoras de menu/navegação, redirects do Google, auto-links e páginas genéricas."""
    if eh_url_redirect_google(url):
        return True

    url_limpa = (url or "").strip().split("#")[0].rstrip("/")
    origem_limpa = (pagina_origem or "").strip().split("#")[0].rstrip("/")
    if origem_limpa and url_limpa == origem_limpa:
        return True

    # Rótulos típicos de menu/acessibilidade (ex.: "Ir para o Conteúdo 1", "GOV.BR")
    titulo_norm = _normalizar_para_filtro(titulo)
    titulo_sem_atalho = re.sub(r"\s+\d+$", "", titulo_norm).strip()
    lista_nav = DEFAULT_TERMOS_NAVEGACAO if termos_nav is None else termos_nav
    if titulo_sem_atalho:
        for nav in lista_nav:
            nav_norm = _normalizar_para_filtro(nav)
            if titulo_sem_atalho == nav_norm or titulo_sem_atalho.startswith(f"{nav_norm} "):
                return True

    if eh_pdf_direto:
        return False

    host = extrair_dominio(url)
    eh_drive_docs = host in ("drive.google.com", "docs.google.com")
    if eh_drive_docs:
        return False

    parsed = urlparse(url)
    path_norm = _normalizar_para_filtro(parsed.path or "")
    if not path_norm or path_norm == "/":
        return True

    lista_caminhos = DEFAULT_CAMINHOS_NAVEGACAO if caminhos_nav is None else caminhos_nav
    for caminho in lista_caminhos:
        c_norm = _normalizar_para_filtro(caminho)
        if not c_norm:
            continue
        if path_norm == c_norm or path_norm.endswith(c_norm) or c_norm in path_norm:
            return True

    # Para páginas HTML não-PDF, exigir sinal real de caderno/prova/simulado/gabarito/atividade
    blob_norm = _normalizar_para_filtro(f"{parsed.path} {titulo}")
    tem_sinal_avaliativo = any(
        encontrar_termo_negativo(blob_norm, [t]) is not None for t in _TERMOS_CONTEUDO_AVALIATIVO
    )
    if not tem_sinal_avaliativo:
        return True

    return False


def texto_relevante_saeb_saepe(texto: str, palavras_chave: list[str]) -> bool:
    alvo = (texto or "").lower()
    if not alvo:
        return False
    return any(kw.lower() in alvo for kw in palavras_chave)


def inferir_metadados_link(url: str, titulo: str, sistema_padrao: str = "") -> tuple[str, str, str]:
    """Infere (sistema, disciplina, ano_etapa) a partir da URL e título."""
    blob = f"{url} {titulo}".lower()

    if "saepe" in blob or "caed" in blob or "pe.gov.br" in blob:
        sistema = "SAEPE"
    elif "saeb" in blob or "prova brasil" in blob or "inep" in blob:
        sistema = "SAEB"
    else:
        sistema = sistema_padrao or "SAEB/SAEPE"

    tem_mat = any(k in blob for k in ("matematica", "matemática", "mat-", "_mat", "mt-")) or bool(
        re.search(r"\bmt\b", blob)
    )
    tem_lp = any(
        k in blob
        for k in ("portuguesa", "portugues", "português", "leitura", "lp-", "_lp")
    ) or bool(re.search(r"\blp\b", blob))
    if tem_mat and tem_lp:
        disciplina = "Matemática e Língua Portuguesa"
    elif tem_mat:
        disciplina = "Matemática"
    elif tem_lp:
        disciplina = "Língua Portuguesa"
    else:
        disciplina = ""

    match_ano = re.search(r"(?<![0-9])([6-9])\s*[º°o]?(?:[\s\-_]*?)ano(?![a-z])", blob)
    if match_ano:
        ano = f"{match_ano.group(1)}º ano"
    else:
        ano = ""

    return sistema, disciplina, ano


def classificar_status_descoberta(
    url: str,
    eh_pdf_direto: bool,
    whitelist: list[str],
    bloqueados: list[str],
    titulo: str = "",
    termos_administrativos: list[str] | tuple[str, ...] | None = None,
) -> tuple[str, str]:
    """Determina status de aprovação para a aba Fontes_Descobertas.

    - Domínios bloqueados, documentos administrativos/licitatórios, Ensino Médio,
      Ensino Superior ou notícias/exames bloqueados do INEP -> "Bloqueada";
    - PDF público direto em domínio oficial da whitelist -> "Aprovada";
    - Demais URLs públicas -> "Aguardando Aprovação".
    """
    if dominio_bloqueado(url, bloqueados):
        return "Bloqueada", "Domínio em lista de bloqueio (paywall/login/anti-bot)."
    if eh_url_redirect_google(url):
        return "Bloqueada", "Link de redirecionamento do Google (google.com/url) ignorado."
    if eh_link_administrativo(url, titulo, termos_administrativos):
        return "Bloqueada", "Documento administrativo/licitatório rejeitado pelo filtro negativo."
    bloqueado_etapa, motivo_etapa = eh_etapa_ou_exame_bloqueado(url, titulo)
    if bloqueado_etapa:
        return "Bloqueada", motivo_etapa
    if eh_pdf_direto and dominio_em_whitelist(url, whitelist):
        return "Aprovada", "Aprovação automática: PDF público direto em domínio oficial whitelist."
    if eh_pdf_direto:
        return "Aguardando Aprovação", "PDF fora da whitelist oficial; requer aprovação humana."
    host = extrair_dominio(url)
    if host in ("drive.google.com", "docs.google.com"):
        return (
            "Aguardando Aprovação",
            "Link externo (Google Drive/Docs); requer verificação e envio manual do PDF para Entrada_PDFs.",
        )
    path_lower = (urlparse(url).path or "").lower()
    if path_lower.endswith((".docx", ".doc")):
        return (
            "Aguardando Aprovação",
            "Arquivo não-PDF (DOC/DOCX); requer revisão/conversão manual para PDF em Entrada_PDFs.",
        )
    return "Aguardando Aprovação", "Link HTML/página (não é PDF direto); requer aprovação humana."


def obter_ca_bundle() -> str | bool:
    """Retorna o caminho do bundle CA do certifi quando disponível; caso contrário True."""
    if certifi is not None:
        caminho = certifi.where()
        if caminho and Path(caminho).is_file():
            return caminho
    return True


def extrair_sitemaps_de_robots(texto_robots: str, robots_url: str) -> list[str]:
    """Extrai URLs de diretivas `Sitemap:` declaradas em um arquivo robots.txt."""
    encontrados: list[str] = []
    vistos: set[str] = set()
    for linha in (texto_robots or "").splitlines():
        limpa = linha.split("#", 1)[0].strip()
        match = re.match(r"^sitemap\s*:\s*(\S+)$", limpa, flags=re.IGNORECASE)
        if not match:
            continue
        url_resolvida = urljoin(robots_url, match.group(1).strip())
        if url_resolvida.startswith(("http://", "https://")) and url_resolvida not in vistos:
            vistos.add(url_resolvida)
            encontrados.append(url_resolvida)
    return encontrados


class RobotsCache:
    """Cache de parsers robots.txt e sitemaps declarados por origem (esquema + host)."""

    def __init__(
        self,
        user_agent: str,
        session: requests.Session,
        timeout: int = 15,
        http_get: Callable[..., requests.Response] | None = None,
    ) -> None:
        self.user_agent = user_agent
        self.session = session
        self.timeout = timeout
        self._http_get = http_get or session.get
        self._cache: dict[str, urllib.robotparser.RobotFileParser | None] = {}
        self._sitemaps: dict[str, list[str]] = {}

    @staticmethod
    def _extrair_origem(url: str) -> str:
        parsed = urlparse(url)
        if not parsed.scheme or not parsed.netloc:
            return ""
        return f"{parsed.scheme}://{parsed.netloc}"

    def _carregar(self, origem: str) -> None:
        if origem in self._cache:
            return
        rp = urllib.robotparser.RobotFileParser()
        robots_url = f"{origem}/robots.txt"
        self._sitemaps[origem] = []
        try:
            resp = self._http_get(robots_url, timeout=self.timeout)
            if resp.status_code == 200 and resp.text:
                rp.parse(resp.text.splitlines())
                self._cache[origem] = rp
                self._sitemaps[origem] = extrair_sitemaps_de_robots(resp.text, robots_url)
            else:
                # Sem robots.txt (404/403 etc.): permitido por convenção padrão
                self._cache[origem] = None
        except Exception as exc:  # pragma: no cover - falhas transitórias de rede
            logger.warning("Falha ao ler robots.txt de %s: %s", origem, exc)
            self._cache[origem] = None

    def permitido(self, url: str) -> bool:
        origem = self._extrair_origem(url)
        if not origem:
            return False
        self._carregar(origem)
        parser = self._cache[origem]
        if parser is None:
            return True
        return parser.can_fetch(self.user_agent, url)

    def obter_sitemaps(self, url: str) -> list[str]:
        """Retorna as URLs de sitemap declaradas no robots.txt da origem da URL."""
        origem = self._extrair_origem(url)
        if not origem:
            return []
        self._carregar(origem)
        return list(self._sitemaps.get(origem, []))


class ActiveDiscoverer:
    """Motor de descoberta ativa de links públicos SAEB/SAEPE."""

    def __init__(
        self,
        settings_path: Path | str = DEFAULT_SETTINGS_PATH,
        seed_domains_path: Path | str = DEFAULT_SEED_DOMAINS_PATH,
        session: requests.Session | None = None,
    ) -> None:
        self.settings = carregar_json(settings_path)
        self.seed_config = carregar_json(seed_domains_path)
        self.http_cfg = self.settings.get("http", {})
        self.desc_cfg = self.settings.get("descoberta", {})

        self.user_agent = self.settings.get("user_agent", "BancoSimuladosSAEBSAEPEBot/1.0")
        self.timeout = int(self.http_cfg.get("timeout_segundos", 25))
        self.delay = float(self.http_cfg.get("intervalo_entre_requisicoes_segundos", 1.0))

        self.session = session or requests.Session()
        self.session.headers.update({"User-Agent": self.user_agent})

        self.ca_bundle: str | bool = obter_ca_bundle()
        hosts_fallback_cfg = self.desc_cfg.get("ssl_fallback_hosts_leitura")
        if hosts_fallback_cfg is None:
            hosts_fallback_cfg = DEFAULT_SSL_FALLBACK_HOSTS
        self.ssl_fallback_hosts: set[str] = {
            str(h).lower().strip() for h in hosts_fallback_cfg if str(h).strip()
        }

        self.robots = RobotsCache(
            self.user_agent,
            self.session,
            timeout=min(self.timeout, 15),
            http_get=self._http_get,
        )

        self.palavras_chave = list(self.desc_cfg.get("palavras_chave_relevancia", []))
        self.whitelist = list(self.desc_cfg.get("whitelist_autoaprovacao_pdf", []))
        self.bloqueados = list(self.desc_cfg.get("dominios_bloqueados_paywall_antibot", []))
        self.termos_administrativos = list(
            self.desc_cfg.get("termos_negativos_administrativos", DEFAULT_TERMOS_ADMINISTRATIVOS)
        )
        self.termos_outros_exames = list(
            self.desc_cfg.get("termos_negativos_outros_exames", DEFAULT_TERMOS_OUTROS_EXAMES)
        )
        self.termos_ensino_medio = list(
            self.desc_cfg.get("termos_negativos_ensino_medio", DEFAULT_TERMOS_ENSINO_MEDIO)
        )
        self.termos_ensino_superior = list(
            self.desc_cfg.get("termos_negativos_ensino_superior", DEFAULT_TERMOS_ENSINO_SUPERIOR)
        )
        self.termos_anos_iniciais = list(
            self.desc_cfg.get("termos_negativos_anos_iniciais", DEFAULT_TERMOS_ANOS_INICIAIS)
        )
        self.termos_outras_disciplinas = list(
            self.desc_cfg.get("termos_negativos_outras_disciplinas", DEFAULT_TERMOS_OUTRAS_DISCIPLINAS)
        )
        self.caminhos_bloqueados_inep = list(
            self.desc_cfg.get("caminhos_bloqueados_inep", DEFAULT_CAMINHOS_BLOQUEADOS_INEP)
        )
        self.termos_navegacao = list(
            self.desc_cfg.get("termos_navegacao_irrelevantes", DEFAULT_TERMOS_NAVEGACAO)
        )
        self.caminhos_navegacao = list(
            self.desc_cfg.get("caminhos_navegacao_irrelevantes", DEFAULT_CAMINHOS_NAVEGACAO)
        )
        self.respeitar_robots = bool(self.desc_cfg.get("respeitar_robots_txt", True))
        self.max_urls_por_dominio = int(self.desc_cfg.get("max_urls_por_dominio", 60))
        self.max_profundidade_sitemap = int(self.desc_cfg.get("max_profundidade_sitemap", 2))

    def _http_get(
        self,
        url: str,
        timeout: int | None = None,
        **kwargs: Any,
    ) -> requests.Response:
        """Executa GET com verificação SSL estrita (certifi) e fallback restrito por host.

        - Nunca altera `self.session.verify` globalmente nem afeta outros hosts/Apps Script;
        - Tenta primeiro com o bundle CA atualizado (`certifi.where()` quando disponível);
        - Em `SSLError`, só repete a leitura pontual com `verify=False` se o host exato
          estiver na lista explícita `self.ssl_fallback_hosts`, registrando aviso no log.
        """
        req_timeout = self.timeout if timeout is None else timeout
        try:
            return self.session.get(url, timeout=req_timeout, verify=self.ca_bundle, **kwargs)
        except requests.exceptions.SSLError as exc:
            host = extrair_dominio(url)
            if host not in self.ssl_fallback_hosts:
                raise
            logger.warning(
                "Erro SSL na verificação estrita para host autorizado em fallback de leitura (%s): %s. "
                "Repetindo somente esta leitura com verify=False (sem afetar demais hosts).",
                host,
                exc,
            )
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", InsecureRequestWarning)
                return self.session.get(url, timeout=req_timeout, verify=False, **kwargs)

    def _coletar_sitemaps_dominio(self, dom: dict[str, Any]) -> list[str]:
        """Combina sitemaps configurados e sitemaps compatíveis declarados no robots.txt."""
        urls: list[str] = []
        vistos: set[str] = set()

        for sm in dom.get("sitemaps", []):
            s = (sm or "").strip()
            if s and s not in vistos:
                vistos.add(s)
                urls.append(s)

        base_url = (dom.get("base_url") or "").strip()
        if not base_url or not dom.get("usar_sitemaps_robots", True):
            return urls

        base_parsed = urlparse(base_url)
        base_host = (base_parsed.hostname or "").lower()
        segmentos = [seg for seg in (base_parsed.path or "").split("/") if seg]
        prefixo_escopo = f"/{segmentos[0].lower()}/" if segmentos else ""

        for sm_robots in self.robots.obter_sitemaps(base_url):
            if sm_robots in vistos:
                continue
            sm_parsed = urlparse(sm_robots)
            sm_host = (sm_parsed.hostname or "").lower()
            if base_host and sm_host != base_host:
                continue
            if prefixo_escopo:
                sm_path = (sm_parsed.path or "").lower()
                if not (sm_path == prefixo_escopo.rstrip("/") or sm_path.startswith(prefixo_escopo)):
                    continue
            vistos.add(sm_robots)
            urls.append(sm_robots)

        return urls

    def _pode_acessar(self, url: str) -> bool:
        if dominio_bloqueado(url, self.bloqueados):
            return False
        if self.respeitar_robots and not self.robots.permitido(url):
            logger.info("URL bloqueada por robots.txt: %s", url)
            return False
        return True

    def _registrar_candidato(
        self,
        resultados: dict[str, DescobertaLink],
        url: str,
        titulo: str,
        origem: str,
        sistema_padrao: str = "",
        content_type: str = "",
        pagina_origem: str = "",
    ) -> None:
        url_limpa = (url or "").strip().split("#")[0]
        if not url_limpa.startswith(("http://", "https://")):
            return
        if url_limpa in resultados:
            return
        if dominio_bloqueado(url_limpa, self.bloqueados):
            return
        if eh_link_administrativo(url_limpa, titulo, self.termos_administrativos):
            logger.info("Link administrativo/licitatório descartado na descoberta: %s", url_limpa)
            return
        bloqueado_etapa, _motivo_etapa = eh_etapa_ou_exame_bloqueado(
            url_limpa,
            titulo=titulo,
            termos_exames=self.termos_outros_exames,
            termos_em=self.termos_ensino_medio,
            termos_es=self.termos_ensino_superior,
            caminhos_inep=self.caminhos_bloqueados_inep,
            termos_anos_iniciais=self.termos_anos_iniciais,
            termos_outras_disc=self.termos_outras_disciplinas,
        )
        if bloqueado_etapa:
            return

        eh_pdf = eh_url_pdf_direto(url_limpa, content_type)
        if eh_link_navegacao_ou_generico(
            url_limpa,
            titulo=titulo,
            eh_pdf_direto=eh_pdf,
            termos_nav=self.termos_navegacao,
            caminhos_nav=self.caminhos_navegacao,
            pagina_origem=pagina_origem,
        ):
            return
        if not texto_relevante_saeb_saepe(f"{url_limpa} {titulo}", self.palavras_chave):
            return

        status, motivo = classificar_status_descoberta(
            url_limpa,
            eh_pdf,
            self.whitelist,
            self.bloqueados,
            titulo=titulo,
            termos_administrativos=self.termos_administrativos,
        )
        if status == "Bloqueada":
            return

        sistema, disciplina, ano = inferir_metadados_link(url_limpa, titulo, sistema_padrao)
        resultados[url_limpa] = DescobertaLink(
            url=url_limpa,
            dominio=extrair_dominio(url_limpa),
            titulo=(titulo or Path(urlparse(url_limpa).path).name or url_limpa)[:200],
            origem_descoberta=origem,
            tipo_conteudo=content_type or ("application/pdf" if eh_pdf else "text/html"),
            eh_pdf_direto=eh_pdf,
            sistema_sugerido=sistema,
            disciplina_sugerida=disciplina,
            ano_sugerido=ano,
            status=status,
            motivo_status=motivo,
        )

    # ------------------------------------------------------------------
    # Estratégia A1: Sitemaps XML (suporta .xml e .xml.gz e sitemapindex)
    # ------------------------------------------------------------------
    def descobrir_por_sitemap(
        self,
        sitemap_url: str,
        sistema_padrao: str = "",
        profundidade: int = 0,
    ) -> list[DescobertaLink]:
        if profundidade > self.max_profundidade_sitemap or not self._pode_acessar(sitemap_url):
            return []

        resultados: dict[str, DescobertaLink] = {}
        try:
            resp = self._http_get(sitemap_url, timeout=self.timeout)
            if getattr(resp, "status_code", 200) == 404:
                logger.info("Sitemap opcional não encontrado (404): %s", sitemap_url)
                return []
            resp.raise_for_status()
            raw = resp.content
            if sitemap_url.lower().endswith(".gz") or raw[:2] == b"\x1f\x8b":
                raw = gzip.decompress(raw)
            root = ET.fromstring(raw)
        except requests.exceptions.HTTPError as exc:
            status_code = exc.response.status_code if exc.response is not None else None
            if status_code == 404:
                logger.info("Sitemap opcional não encontrado (404): %s", sitemap_url)
            else:
                logger.warning("Erro HTTP ao ler sitemap %s: %s", sitemap_url, exc)
            return []
        except Exception as exc:
            logger.warning("Erro ao ler sitemap %s: %s", sitemap_url, exc)
            return []

        tag_root = root.tag.lower()
        if tag_root.endswith("sitemapindex"):
            for child in root:
                loc = self._find_xml_text(child, "loc")
                if not loc:
                    continue
                if len(resultados) >= self.max_urls_por_dominio:
                    break
                # Ignora sub-sitemaps de Ensino Médio, Ensino Superior, ENEM ou notícias do INEP
                bloq_sub, _ = eh_etapa_ou_exame_bloqueado(
                    loc,
                    termos_exames=self.termos_outros_exames,
                    termos_em=self.termos_ensino_medio,
                    termos_es=self.termos_ensino_superior,
                    caminhos_inep=self.caminhos_bloqueados_inep,
                    termos_anos_iniciais=self.termos_anos_iniciais,
                    termos_outras_disc=self.termos_outras_disciplinas,
                )
                if bloq_sub:
                    continue
                # Prioriza sub-sitemaps relevantes ou genéricos
                sub_links = self.descobrir_por_sitemap(
                    loc, sistema_padrao=sistema_padrao, profundidade=profundidade + 1
                )
                for item in sub_links:
                    resultados[item.url] = item
                    if len(resultados) >= self.max_urls_por_dominio:
                        break
        else:
            for child in root:
                loc = self._find_xml_text(child, "loc")
                if not loc:
                    continue
                self._registrar_candidato(
                    resultados,
                    url=loc,
                    titulo="",
                    origem="sitemap",
                    sistema_padrao=sistema_padrao,
                )
                if len(resultados) >= self.max_urls_por_dominio:
                    break

        return list(resultados.values())

    @staticmethod
    def _find_xml_text(elem: ET.Element, suffix: str) -> str:
        for child in elem:
            if child.tag.lower().endswith(suffix):
                return (child.text or "").strip()
        return ""

    # ------------------------------------------------------------------
    # Estratégia A2: Feeds RSS / Atom
    # ------------------------------------------------------------------
    def descobrir_por_rss(self, feed_url: str, sistema_padrao: str = "") -> list[DescobertaLink]:
        if not self._pode_acessar(feed_url):
            return []

        resultados: dict[str, DescobertaLink] = {}
        try:
            resp = self._http_get(feed_url, timeout=self.timeout)
            resp.raise_for_status()
            parsed = feedparser.parse(resp.content)
        except Exception as exc:
            logger.warning("Erro ao ler RSS %s: %s", feed_url, exc)
            return []

        for entry in parsed.entries[: self.max_urls_por_dominio]:
            link = entry.get("link", "")
            titulo = entry.get("title", "")
            resumo = entry.get("summary", "")
            self._registrar_candidato(
                resultados,
                url=link,
                titulo=titulo,
                origem="rss",
                sistema_padrao=sistema_padrao,
            )
            # Extrai eventuais links diretos para PDF dentro do resumo/enclosures do RSS
            for enc in entry.get("enclosures", []):
                enc_url = enc.get("href") or enc.get("url") or ""
                self._registrar_candidato(
                    resultados,
                    url=enc_url,
                    titulo=titulo,
                    origem="rss",
                    sistema_padrao=sistema_padrao,
                    content_type=enc.get("type", ""),
                )
            for pdf_match in re.findall(r'https?://[^\s"\'<>]+\.pdf', resumo, flags=re.IGNORECASE):
                self._registrar_candidato(
                    resultados,
                    url=pdf_match,
                    titulo=titulo,
                    origem="rss",
                    sistema_padrao=sistema_padrao,
                    content_type="application/pdf",
                )

        return list(resultados.values())

    # ------------------------------------------------------------------
    # Estratégia A3: APIs abertas de CMS (ex.: WordPress REST API)
    # ------------------------------------------------------------------
    def descobrir_por_cms_api(self, api_url: str, sistema_padrao: str = "") -> list[DescobertaLink]:
        if not self._pode_acessar(api_url):
            return []

        resultados: dict[str, DescobertaLink] = {}
        try:
            resp = self._http_get(api_url, timeout=self.timeout)
            resp.raise_for_status()
            payload = resp.json()
        except Exception as exc:
            logger.warning("Erro ao consultar CMS API %s: %s", api_url, exc)
            return []

        itens = payload if isinstance(payload, list) else payload.get("items", [])
        for item in itens[: self.max_urls_por_dominio]:
            if not isinstance(item, dict):
                continue
            titulo_raw = item.get("title", "")
            titulo = titulo_raw.get("rendered", "") if isinstance(titulo_raw, dict) else str(titulo_raw)
            titulo = BeautifulSoup(titulo, "html.parser").get_text(" ", strip=True)

            # Media endpoint (WordPress): source_url aponta direto para o PDF
            source_url = item.get("source_url") or ""
            mime = item.get("mime_type") or ""
            if source_url:
                self._registrar_candidato(
                    resultados,
                    url=source_url,
                    titulo=titulo,
                    origem="cms_api",
                    sistema_padrao=sistema_padrao,
                    content_type=mime,
                )

            link = item.get("link") or item.get("url") or ""
            if link:
                self._registrar_candidato(
                    resultados,
                    url=link,
                    titulo=titulo,
                    origem="cms_api",
                    sistema_padrao=sistema_padrao,
                )

            # Extrai links PDF embutidos no conteúdo HTML do post
            content_raw = item.get("content", {})
            html_content = (
                content_raw.get("rendered", "") if isinstance(content_raw, dict) else str(content_raw or "")
            )
            if html_content:
                soup = BeautifulSoup(html_content, "html.parser")
                for a in soup.find_all("a", href=True):
                    href = urljoin(link or api_url, a["href"])
                    if eh_url_pdf_direto(href):
                        self._registrar_candidato(
                            resultados,
                            url=href,
                            titulo=a.get_text(" ", strip=True) or titulo,
                            origem="cms_api",
                            sistema_padrao=sistema_padrao,
                            content_type="application/pdf",
                        )

        return list(resultados.values())

    # ------------------------------------------------------------------
    # Estratégia A4: Extração de links PDF de páginas índice oficiais
    # ------------------------------------------------------------------
    def descobrir_links_pagina_html(
        self, pagina_url: str, sistema_padrao: str = ""
    ) -> list[DescobertaLink]:
        if not self._pode_acessar(pagina_url):
            return []

        resultados: dict[str, DescobertaLink] = {}
        try:
            resp = self._http_get(pagina_url, timeout=self.timeout)
            resp.raise_for_status()
            soup = BeautifulSoup(resp.text, "html.parser")
        except Exception as exc:
            logger.warning("Erro ao inspecionar página HTML %s: %s", pagina_url, exc)
            return []

        for a in soup.find_all("a", href=True):
            raw_href = a["href"].strip()
            if not raw_href or raw_href.startswith(("#", "javascript:", "mailto:", "tel:")):
                continue
            href = urljoin(pagina_url, raw_href)
            texto = a.get_text(" ", strip=True)
            if eh_url_pdf_direto(href) or texto_relevante_saeb_saepe(
                f"{href} {texto}", self.palavras_chave
            ):
                self._registrar_candidato(
                    resultados,
                    url=href,
                    titulo=texto,
                    origem="html_links",
                    sistema_padrao=sistema_padrao,
                    content_type="application/pdf" if eh_url_pdf_direto(href) else "text/html",
                    pagina_origem=pagina_url,
                )
            if len(resultados) >= self.max_urls_por_dominio:
                break

        return list(resultados.values())

    # ------------------------------------------------------------------
    # Estratégia B: Busca via API opcional (GitHub Secrets) com fallback limpo
    # ------------------------------------------------------------------
    def descobrir_por_api_busca_opcional(self) -> list[DescobertaLink]:
        """Executa consultas configuradas se SEARCH_API_KEY estiver presente no ambiente.

        Provedores suportados (via SEARCH_API_PROVIDER):
        - "google_cse": Google Custom Search JSON API (exige SEARCH_API_KEY + SEARCH_ENGINE_ID)
        - "serper": Serper.dev API (exige SEARCH_API_KEY)
        - "brave": Brave Search API (exige SEARCH_API_KEY)

        Caso SEARCH_API_KEY não esteja configurado, retorna [] silenciosamente (fallback limpo
        para modo sitemap/RSS/CMS, sem nunca raspar páginas HTML do Google).
        """
        api_key = os.getenv("SEARCH_API_KEY", "").strip()
        provider = os.getenv("SEARCH_API_PROVIDER", "google_cse").strip().lower()
        cx = os.getenv("SEARCH_ENGINE_ID", "").strip()

        if not api_key:
            logger.info(
                "SEARCH_API_KEY não configurado; usando modo gratuito (sitemap/RSS/CMS)."
            )
            return []

        consultas = list(self.desc_cfg.get("consultas_busca_opcional", []))
        max_por_consulta = int(self.desc_cfg.get("max_resultados_por_consulta_api", 10))
        resultados: dict[str, DescobertaLink] = {}

        for consulta in consultas:
            try:
                itens = self._executar_consulta_api(provider, api_key, cx, consulta, max_por_consulta)
            except Exception as exc:
                logger.warning("Falha na busca API (%s) para '%s': %s", provider, consulta, exc)
                continue

            for item in itens:
                url = item.get("url", "")
                titulo = item.get("titulo", "")
                if self._pode_acessar(url):
                    self._registrar_candidato(
                        resultados,
                        url=url,
                        titulo=titulo,
                        origem=f"search_api:{provider}",
                    )
            if self.delay > 0:
                time.sleep(min(self.delay, 1.0))

        return list(resultados.values())

    def _executar_consulta_api(
        self,
        provider: str,
        api_key: str,
        cx: str,
        consulta: str,
        max_resultados: int,
    ) -> list[dict[str, str]]:
        if provider == "google_cse":
            if not cx:
                logger.warning("SEARCH_ENGINE_ID ausente para provider=google_cse; pulando.")
                return []
            resp = self.session.get(
                "https://www.googleapis.com/customsearch/v1",
                params={"key": api_key, "cx": cx, "q": consulta, "num": min(max_resultados, 10)},
                timeout=self.timeout,
            )
            resp.raise_for_status()
            data = resp.json()
            return [
                {"url": i.get("link", ""), "titulo": i.get("title", "")}
                for i in data.get("items", [])
            ]

        if provider == "serper":
            resp = self.session.post(
                "https://google.serper.dev/search",
                headers={"X-API-KEY": api_key, "Content-Type": "application/json"},
                json={"q": consulta, "num": max_resultados, "gl": "br", "hl": "pt-br"},
                timeout=self.timeout,
            )
            resp.raise_for_status()
            data = resp.json()
            return [
                {"url": i.get("link", ""), "titulo": i.get("title", "")}
                for i in data.get("organic", [])
            ]

        if provider == "brave":
            resp = self.session.get(
                "https://api.search.brave.com/res/v1/web/search",
                headers={"X-Subscription-Token": api_key, "Accept": "application/json"},
                params={"q": consulta, "count": min(max_resultados, 20), "country": "BR"},
                timeout=self.timeout,
            )
            resp.raise_for_status()
            data = resp.json()
            web_results = data.get("web", {}).get("results", [])
            return [
                {"url": i.get("url", ""), "titulo": i.get("title", "")}
                for i in web_results
            ]

        logger.warning("Provedor de busca desconhecido: %s", provider)
        return []

    # ------------------------------------------------------------------
    # Execução completa da descoberta ativa
    # ------------------------------------------------------------------
    def executar_descoberta(
        self,
        fontes_curadas: list[dict[str, Any]] | None = None,
    ) -> list[DescobertaLink]:
        """Executa todas as estratégias ativas (seed_domains + fontes curadas + API opcional)."""
        descobertos: dict[str, DescobertaLink] = {}

        for dom in self.seed_config.get("dominios", []):
            if not dom.get("ativo", True):
                continue
            sistema = dom.get("sistema_padrao", "")
            estrategias = set(dom.get("estrategias", []))

            if "sitemap" in estrategias:
                for sm in self._coletar_sitemaps_dominio(dom):
                    for item in self.descobrir_por_sitemap(sm, sistema_padrao=sistema):
                        descobertos.setdefault(item.url, item)

            if "rss" in estrategias:
                for feed in dom.get("feeds_rss", []):
                    for item in self.descobrir_por_rss(feed, sistema_padrao=sistema):
                        descobertos.setdefault(item.url, item)

            if "wordpress_api" in estrategias or "cms_api" in estrategias:
                for api_url in dom.get("cms_apis", []):
                    for item in self.descobrir_por_cms_api(api_url, sistema_padrao=sistema):
                        descobertos.setdefault(item.url, item)

            if "html_links" in estrategias and dom.get("base_url"):
                for item in self.descobrir_links_pagina_html(dom["base_url"], sistema_padrao=sistema):
                    descobertos.setdefault(item.url, item)

        # Páginas índice cadastradas em config/sources.json
        for src in fontes_curadas or []:
            if not src.get("ativa", True):
                continue
            url = src.get("url", "")
            sistema = src.get("sistema", "")
            if eh_url_pdf_direto(url):
                self._registrar_candidato(
                    descobertos,
                    url=url,
                    titulo=src.get("nome", ""),
                    origem="fonte_curada",
                    sistema_padrao=sistema,
                    content_type="application/pdf",
                )
            else:
                for item in self.descobrir_links_pagina_html(url, sistema_padrao=sistema):
                    descobertos.setdefault(item.url, item)

        # Estratégia B (API opcional com fallback limpo)
        for item in self.descobrir_por_api_busca_opcional():
            descobertos.setdefault(item.url, item)

        return list(descobertos.values())
