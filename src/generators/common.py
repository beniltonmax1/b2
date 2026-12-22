"""Utilitários comuns aos geradores PDF, DOCX e PPTX com preservação fiel de imagens."""

from __future__ import annotations

import hashlib
import io
import logging
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import requests

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

from src.dedupe import DedupeConfig, dedupe_selecao

logger = logging.getLogger(__name__)

ROOT_DIR = Path(__file__).resolve().parent.parent.parent
DEFAULT_CABECALHO_PATH = ROOT_DIR / "assets" / "cabecalho.png"


@dataclass
class SimuladoMetadata:
    titulo: str = "Simulado SAEB / SAEPE"
    disciplina: str = "Matemática"
    ano_etapa: str = "9º ano"
    sistema: str = "SAEB/SAEPE"
    escola: str = ""
    professor: str = ""
    descritores: list[str] = field(default_factory=list)
    cabecalho_png: Path | str | None = None

    def resolver_cabecalho(self) -> Path | None:
        candidato = Path(self.cabecalho_png) if self.cabecalho_png else DEFAULT_CABECALHO_PATH
        if candidato.exists() and candidato.is_file():
            return candidato
        return None


def extrair_alternativas_lista(q: dict[str, Any]) -> list[tuple[str, str]]:
    """Retorna lista ordenada [(letra, texto), ...] das alternativas não vazias."""
    if isinstance(q.get("alternativas"), dict):
        alts = q["alternativas"]
        return [
            (letra, str(alts[letra]).strip())
            for letra in ("A", "B", "C", "D", "E")
            if str(alts.get(letra, "")).strip()
        ]
    pares: list[tuple[str, str]] = []
    for letra, campo in (("A", "alt_a"), ("B", "alt_b"), ("C", "alt_c"), ("D", "alt_d"), ("E", "alt_e")):
        txt = str(q.get(campo, "") or "").strip()
        if txt:
            pares.append((letra, txt))
    return pares


def preparar_questoes_simulado(
    questoes: list[dict[str, Any]],
    dedupe_cfg: DedupeConfig | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Chama obrigatoriamente dedupe_selecao() antes da montagem de qualquer simulado."""
    unicas, removidas = dedupe_selecao(questoes, config=dedupe_cfg)
    if removidas:
        logger.info("dedupe_selecao() removeu %d questão(ões) duplicada(s).", len(removidas))
    return unicas, len(removidas)


def detectar_extensao_e_mime(conteudo: bytes, content_type: str = "", caminho: str = "") -> tuple[str, str]:
    """Detecta extensão e MIME reais dos bytes da imagem sem converter ou recomprimir."""
    if conteudo.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png", "image/png"
    head = conteudo[:256].lstrip().lower()
    if b"<svg" in head or "image/svg" in (content_type or "").lower():
        return ".svg", "image/svg+xml"
    if conteudo.startswith(b"RIFF") and conteudo[8:12] == b"WEBP":
        return ".webp", "image/webp"
    if conteudo.startswith((b"GIF87a", b"GIF89a")):
        return ".gif", "image/gif"
    if conteudo.startswith(b"\xff\xd8\xff"):
        return ".jpg", "image/jpeg"
    ext = Path(caminho).suffix.lower()
    if ext == ".svg":
        return ".svg", "image/svg+xml"
    if ext in {".jpg", ".jpeg"}:
        return ".jpg", "image/jpeg"
    if ext == ".webp":
        return ".webp", "image/webp"
    return ".png", "image/png"


def obter_dimensoes_imagem(caminho: Path | str) -> tuple[int, int] | None:
    """Lê (largura_px, altura_px) em modo somente-leitura sem alterar o arquivo original."""
    if Image is None:
        return None
    raw = Path(caminho).read_bytes()
    try:
        with Image.open(io.BytesIO(raw)) as img:
            return int(img.width), int(img.height)
    except Exception:
        return None


def calcular_dimensoes_proporcionais(
    largura_px: int,
    altura_px: int,
    max_largura: float,
    max_altura: float,
) -> tuple[float, float]:
    """Calcula (largura, altura) finais cabendo na caixa máxima preservando EXATAMENTE o aspect ratio."""
    if largura_px <= 0 or altura_px <= 0:
        return max_largura, max_altura
    ratio = largura_px / float(altura_px)
    largura = max_largura
    altura = largura / ratio
    if altura > max_altura:
        altura = max_altura
        largura = altura * ratio
    return largura, altura


def resolver_imagem_local(
    questao: dict[str, Any],
    cache_dir: Path | None = None,
    timeout: int = 20,
) -> Path | None:
    """Resolve imagem original da questão (local ou baixada sem recompressão).

    Prioriza o recorte PNG principal e usa o fallback da questão completa se indicado.
    """
    chaves_locais = (
        ("caminho_recorte_completo_png", "caminho_recorte_png")
        if questao.get("usar_fallback_completo")
        else ("caminho_recorte_png", "caminho_recorte_completo_png")
    )
    for chave in chaves_locais:
        local_raw = str(questao.get(chave, "") or "").strip()
        if local_raw:
            p = Path(local_raw)
            if p.exists() and p.is_file():
                return p

    url = str(questao.get("url_imagem", "") or "").strip()
    if not url or not url.startswith(("http://", "https://")):
        return None

    destino_dir = cache_dir or Path(tempfile.gettempdir()) / "saeb_img_cache"
    destino_dir.mkdir(parents=True, exist_ok=True)
    chave_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]

    for existente in destino_dir.glob(f"{chave_hash}.*"):
        if existente.stat().st_size > 0:
            return existente

    try:
        resp = requests.get(url, timeout=timeout)
        resp.raise_for_status()
        raw = resp.content
        ext, _mime = detectar_extensao_e_mime(raw, resp.headers.get("Content-Type", ""), url)
        destino = destino_dir / f"{chave_hash}{ext}"
        destino.write_bytes(raw)
        return destino
    except Exception as exc:
        logger.warning("Não foi possível baixar imagem da questão (%s): %s", url, exc)
        return None
