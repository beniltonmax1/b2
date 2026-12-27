"""Deduplicação em 4 camadas para o Banco_Simulados_SAEB_SAEPE.

Camada 1: hash SHA-256 do arquivo PDF antes da leitura.
Camada 2: hash SHA-256 canônico (enunciado + alternativas normalizados),
          removendo numeração, cabeçalhos, tags de descritor, acentos e espaços extras,
          PRESERVANDO obrigatoriamente dígitos e operadores matemáticos
          (+, -, *, /, ^, =, sinais de comparação, raízes).
Camada 3: similaridade aproximada de texto (rapidfuzz, limiar configurável, padrão 0.93)
          + assinatura matemática + hash perceptual PNG (dHash/pHash) para questões com figuras.
Camada 4: idempotência via LockService no apps-script.gs + dedupe_selecao() antes de gerar simulados.
"""

from __future__ import annotations

import difflib
import hashlib
import io
import json
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

try:
    from rapidfuzz import fuzz as _rapidfuzz
except ImportError:  # pragma: no cover - fallback caso rapidfuzz não esteja instalado
    _rapidfuzz = None

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

try:
    import imagehash
except ImportError:  # pragma: no cover
    imagehash = None


DEFAULT_SETTINGS_PATH = Path(__file__).resolve().parent.parent / "config" / "settings.json"


@dataclass(frozen=True)
class DedupeConfig:
    limiar_similaridade_texto: float = 0.93
    distancia_hamming_dhash_max: int = 8
    distancia_hamming_phash_max: int = 8
    tamanho_minimo_texto_fuzzy_sem_imagem: int = 40
    exigir_assinatura_matematica_igual: bool = True

    @classmethod
    def from_settings(cls, settings_path: Path | str | None = None) -> "DedupeConfig":
        path = Path(settings_path) if settings_path else DEFAULT_SETTINGS_PATH
        if not path.exists():
            return cls()
        data = json.loads(path.read_text(encoding="utf-8"))
        cfg = data.get("deduplicacao", {})
        return cls(
            limiar_similaridade_texto=float(cfg.get("limiar_similaridade_texto", 0.93)),
            distancia_hamming_dhash_max=int(cfg.get("distancia_hamming_dhash_max", 8)),
            distancia_hamming_phash_max=int(cfg.get("distancia_hamming_phash_max", 8)),
            tamanho_minimo_texto_fuzzy_sem_imagem=int(
                cfg.get("tamanho_minimo_texto_fuzzy_sem_imagem", 40)
            ),
            exigir_assinatura_matematica_igual=bool(
                cfg.get("exigir_assinatura_matematica_igual", True)
            ),
        )


# Mapeamento tipográfico preservando semântica matemática estrita
_MATH_UNICODE_MAP = str.maketrans(
    {
        "\u2212": "-",  # MINUS SIGN (−)
        "\u2013": "-",  # EN DASH (–)
        "\u2014": "-",  # EM DASH (—)
        "\u00d7": "*",  # MULTIPLICATION SIGN (×)
        "\u00b7": "*",  # MIDDLE DOT (·)
        "\u2219": "*",  # BULLET OPERATOR (∙)
        "\u00f7": "/",  # DIVISION SIGN (÷)
        "\u2236": "/",  # RATIO (∶)
        "\u2264": "<=",  # LESS-THAN OR EQUAL TO (≤)
        "\u2265": ">=",  # GREATER-THAN OR EQUAL TO (≥)
        "\u2260": "!=",  # NOT EQUAL TO (≠)
        "\u00b2": "^2",  # SUPERSCRIPT TWO (²)
        "\u00b3": "^3",  # SUPERSCRIPT THREE (³)
        "\u00b9": "^1",  # SUPERSCRIPT ONE (¹)
        "\u2070": "^0",  # SUPERSCRIPT ZERO (⁰)
    }
)

# Cabeçalhos e ruídos institucionais comuns em provas/simulados SAEB/SAEPE
_HEADER_PATTERNS = [
    re.compile(
        r"^\s*(simulado|avaliacao|avaliação|prova|caderno\s+de\s+quest[oõ]es|atividade)"
        r"[^\n]{0,80}(saeb|saepe|prova\s+brasil|matem[aá]tica|l[ií]ngua\s+portuguesa)?\s*$",
        re.IGNORECASE | re.MULTILINE,
    ),
    re.compile(
        r"^\s*(escola|estudante|aluno|professor|turma|data)\s*:[^\n]*$",
        re.IGNORECASE | re.MULTILINE,
    ),
    re.compile(
        r"^\s*p[aá]gina\s+\d+(\s+de\s+\d+)?\s*$",
        re.IGNORECASE | re.MULTILINE,
    ),
]

# Numeração de questão no início do enunciado
_QUESTION_NUMBER_PREFIX = re.compile(
    r"^\s*(?:(?:quest[aã]o|item|exerc[ií]cio|q)\s*n?[º°.]?\s*\d{1,3}\s*[-–—:.)\]]*|\(?\d{1,3}\)?\s*[-–—:.)\]])\s*",
    re.IGNORECASE,
)

# Tags de descritor (ex.: (D15), [D03], D12 -, Descritor 28, (MT-9-D18), SAEB/SAEPE)
_DESCRIPTOR_TAG_PATTERNS = [
    re.compile(r"[\(\[]\s*(?:(?:mt|lp)[-_]\d[-_])?d0?\d{1,2}\s*[\)\]]", re.IGNORECASE),
    re.compile(r"[\(\[]\s*(?:saeb|saepe|prova\s+brasil|inep|caed)[^\]\)]{0,25}[\)\]]", re.IGNORECASE),
    re.compile(r"\bdescritor\s*d?0?\d{1,2}\b\s*[-–—:]?", re.IGNORECASE),
    re.compile(r"^\s*d0?\d{1,2}\s*[-–—:]\s*", re.IGNORECASE),
]

# Prefixo de alternativa: "(A) ", "A) ", "a. ", "A - " (nunca consome sinal negativo inicial)
_OPTION_PREFIX = re.compile(
    r"^\s*(?:\([a-eA-E]\)\s*|[a-eA-E](?:[\)\.:]\s*|\s+[\-–—]\s+))"
)

# Tokens matemáticos relevantes (números + operadores/sinais/raízes)
_MATH_TOKEN_RE = re.compile(
    r"(?:<=|>=|!=|[+\-*/^=<>±√∛π%]|\d+(?:[.,]\d+)?)"
)


# ---------------------------------------------------------------------------
# Camada 1: Hash SHA-256 do arquivo PDF
# ---------------------------------------------------------------------------

def sha256_bytes(data: bytes) -> str:
    """Calcula o SHA-256 hexadecimal de bytes em memória."""
    return hashlib.sha256(data).hexdigest()


def sha256_arquivo(caminho: Path | str, chunk_size: int = 65536) -> str:
    """Camada 1: calcula SHA-256 do arquivo PDF antes da leitura/parsing."""
    hasher = hashlib.sha256()
    with Path(caminho).open("rb") as fh:
        while chunk := fh.read(chunk_size):
            hasher.update(chunk)
    return hasher.hexdigest()


# ---------------------------------------------------------------------------
# Camada 2: Normalização canônica preservando dígitos e operadores matemáticos
# ---------------------------------------------------------------------------

def _remover_acentos_preservando_simbolos(texto: str) -> str:
    """Remove marcas diacríticas de letras sem alterar símbolos matemáticos."""
    decomposed = unicodedata.normalize("NFD", texto)
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")


def normalizar_texto_canonico(texto: str, eh_alternativa: bool = False) -> str:
    """Normaliza texto para deduplicação preservando dígitos e operadores matemáticos.

    Remove:
    - cabeçalhos institucionais;
    - numeração de questão ou prefixo de alternativa (A), b., etc.);
    - tags de descritor (D15, [D03], Descritor 12, (SAEB));
    - acentos e espaços extras;
    - pontuação meramente textual (?, !, ;, aspas, dois-pontos fora de razão).

    Preserva obrigatoriamente:
    - dígitos 0-9 e separadores decimais entre dígitos;
    - operadores matemáticos: +, -, *, /, ^, =, <=, >=, !=, <, >, ±, √, ∛, %, π;
    - parênteses/colchetes/chaves em expressões matemáticas.
    """
    if not texto:
        return ""

    t = str(texto)

    # 1. Remove cabeçalhos institucionais de linha inteira
    if not eh_alternativa:
        for pat in _HEADER_PATTERNS:
            t = pat.sub(" ", t)

    # 2. Remove prefixo de alternativa ou numeração de questão
    if eh_alternativa:
        t = _OPTION_PREFIX.sub("", t)
    else:
        t = _QUESTION_NUMBER_PREFIX.sub("", t)

    # 3. Remove tags de descritor (D15, (SAEB), etc.)
    for pat in _DESCRIPTOR_TAG_PATTERNS:
        t = pat.sub(" ", t)

    # 4. Normaliza símbolos matemáticos Unicode para forma canônica sem perder significado
    t = t.translate(_MATH_UNICODE_MAP)

    # 5. Remove acentos de letras mantendo operadores e raízes (√, ∛, ±, π)
    t = _remover_acentos_preservando_simbolos(t).lower()

    # 6. Padroniza espaços em torno de operadores compostos e simples
    # Protege operadores compostos antes de tratar simples
    t = re.sub(r"\s*(<=|>=|!=)\s*", r" \1 ", t)
    # Não separa '-' quando usado em palavra composta (ex.: guarda-chuva -> guarda chuva),
    # mas preserva '-' quando adjacente a número, parêntese, variável matemática isolada ou espaços.
    t = re.sub(r"(?<=[a-z]{2})-(?=[a-z]{2})", " ", t)
    # Operadores binários e percentagem/pi com espaços consistentes
    t = re.sub(r"(?<![<!>])\s*([+\-*/=<>±π%])\s*(?!=)", r" \1 ", t)
    # Potência colada (2² == 2^2 == 2 ^ 2 -> 2^2) e raízes unárias coladas ao radicando (√9, ∛8)
    t = re.sub(r"\s*\^\s*", "^", t)
    t = re.sub(r"\s*([√∛])\s*", r" \1", t)

    # 7. Remove pontuação puramente textual preservando dígitos, letras e operadores
    # Mantém ponto/vírgula SOMENTE quando cercado por dígitos nos dois lados (ex.: 3,5 ou 200,00)
    t = re.sub(r"(?<!\d)[.,]|[.,](?!\d)", " ", t)
    t = re.sub(r"[^a-z0-9\s+\-*/^=<>!±√∛π%.,()\[\]{}]", " ", t)

    # Remove '!' solto que não faz parte de '!='
    t = re.sub(r"!(?!=)", " ", t)

    # 8. Colapsa espaços extras
    t = re.sub(r"\s+", " ", t).strip()
    return t


def extrair_assinatura_matematica(
    enunciado: str,
    alternativas: Iterable[str] | dict[str, str] | None = None,
) -> str:
    """Extrai a sequência ordenada de dígitos e operadores matemáticos.

    Exemplos:
    - "Quanto é 2 + 3?" -> "2 + 3"
    - "Quanto é 2 - 3?" -> "2 - 3"
    - "Se x <= 5 e √9 = 3" -> "<= 5 √ 9 = 3"
    """
    partes = [normalizar_texto_canonico(enunciado, eh_alternativa=False)]
    for alt in _iter_alternativas_ordenadas(alternativas):
        partes.append(normalizar_texto_canonico(alt, eh_alternativa=True))

    tokens_por_parte: list[str] = []
    for parte in partes:
        tokens = _MATH_TOKEN_RE.findall(parte)
        if tokens:
            tokens_por_parte.append(" ".join(tokens))
    return " | ".join(tokens_por_parte)


def _iter_alternativas_ordenadas(
    alternativas: Iterable[str] | dict[str, str] | None,
) -> list[str]:
    if not alternativas:
        return []
    if isinstance(alternativas, dict):
        chaves = sorted(alternativas.keys(), key=lambda k: str(k).lower())
        return [str(alternativas[k]) for k in chaves if str(alternativas[k] or "").strip()]
    return [str(a) for a in alternativas if str(a or "").strip()]


def montar_texto_canonico_questao(
    enunciado: str,
    alternativas: Iterable[str] | dict[str, str] | None = None,
) -> str:
    """Combina enunciado e alternativas normalizados para hashing e fuzzy matching."""
    enun_norm = normalizar_texto_canonico(enunciado, eh_alternativa=False)
    alts_norm = [
        normalizar_texto_canonico(a, eh_alternativa=True)
        for a in _iter_alternativas_ordenadas(alternativas)
    ]
    alts_norm = [a for a in alts_norm if a]
    if alts_norm:
        return f"{enun_norm} || {' | '.join(alts_norm)}"
    return enun_norm


def calcular_hash_canonico(
    enunciado: str,
    alternativas: Iterable[str] | dict[str, str] | None = None,
) -> tuple[str, str, str]:
    """Camada 2: retorna (hash_canonico_sha256, texto_normalizado, assinatura_matematica)."""
    texto_norm = montar_texto_canonico_questao(enunciado, alternativas)
    assinatura_mat = extrair_assinatura_matematica(enunciado, alternativas)
    hash_hex = hashlib.sha256(texto_norm.encode("utf-8")).hexdigest()
    return hash_hex, texto_norm, assinatura_mat


# ---------------------------------------------------------------------------
# Camada 3: Similaridade aproximada (rapidfuzz) + Hash perceptual PNG (dHash/pHash)
# ---------------------------------------------------------------------------

def _dhash_pillow(img: "Image.Image", hash_size: int = 8) -> str:
    """Calcula dHash (64 bits em hex) usando apenas Pillow."""
    gray = img.convert("L").resize((hash_size + 1, hash_size), Image.Resampling.LANCZOS)
    pixels = list(gray.getdata())
    bits = []
    for row in range(hash_size):
        row_start = row * (hash_size + 1)
        for col in range(hash_size):
            bits.append(1 if pixels[row_start + col] < pixels[row_start + col + 1] else 0)
    value = 0
    for b in bits:
        value = (value << 1) | b
    return f"{value:0{hash_size * hash_size // 4}x}"


def _ahash_fallback_pillow(img: "Image.Image", hash_size: int = 8) -> str:
    """Fallback perceptual determinístico via Pillow quando imagehash não está instalado."""
    gray = img.convert("L").resize((hash_size, hash_size), Image.Resampling.LANCZOS)
    pixels = list(gray.getdata())
    media = sum(pixels) / len(pixels)
    value = 0
    for px in pixels:
        value = (value << 1) | (1 if px >= media else 0)
    return f"{value:0{hash_size * hash_size // 4}x}"


def calcular_hashes_perceptuais(imagem: Path | str | bytes) -> tuple[str, str]:
    """Calcula (dhash_hex, phash_hex) para um recorte PNG operando APENAS em cópia na memória.

    Nunca altera, redimensiona, recomprime ou sobrescreve o arquivo PNG original em disco.
    Usa `imagehash` (dhash e phash) quando instalado, com fallback limpo em Pillow.
    """
    if Image is None:
        raise RuntimeError("Pillow não está instalado para cálculo de hash perceptual.")

    # Lê os bytes em modo somente-leitura para garantir imutabilidade total do PNG original
    if isinstance(imagem, (bytes, bytearray)):
        raw_bytes = bytes(imagem)
    else:
        raw_bytes = Path(imagem).read_bytes()

    with Image.open(io.BytesIO(raw_bytes)) as img_original:
        img_copia = img_original.copy()

    try:
        if imagehash is not None:
            dhash_hex = str(imagehash.dhash(img_copia))
            phash_hex = str(imagehash.phash(img_copia))
        else:  # pragma: no cover
            dhash_hex = _dhash_pillow(img_copia)
            phash_hex = _ahash_fallback_pillow(img_copia)
    finally:
        img_copia.close()

    return dhash_hex, phash_hex


def distancia_hamming_hex(hash_a: str, hash_b: str) -> int:
    """Calcula a distância de Hamming entre dois hashes hexadecimais."""
    a = (hash_a or "").strip().lower()
    b = (hash_b or "").strip().lower()
    if not a or not b or len(a) != len(b):
        return 999
    xor_val = int(a, 16) ^ int(b, 16)
    return xor_val.bit_count()


def similaridade_texto(texto_a: str, texto_b: str) -> float:
    """Retorna similaridade normalizada [0.0, 1.0] usando rapidfuzz (ou difflib fallback)."""
    if not texto_a or not texto_b:
        return 0.0
    if texto_a == texto_b:
        return 1.0
    if _rapidfuzz is not None:
        return float(_rapidfuzz.ratio(texto_a, texto_b)) / 100.0
    return difflib.SequenceMatcher(None, texto_a, texto_b).ratio()


def _extrair_campos_questao(q: dict[str, Any]) -> dict[str, Any]:
    """Padroniza leitura de uma questão para comparação nas camadas 2, 3 e 4."""
    enunciado = str(q.get("enunciado", "") or "")
    if "alternativas" in q and q["alternativas"]:
        alternativas = q["alternativas"]
    else:
        alternativas = [
            q.get("alt_a", ""),
            q.get("alt_b", ""),
            q.get("alt_c", ""),
            q.get("alt_d", ""),
            q.get("alt_e", ""),
        ]

    hash_canonico = str(q.get("hash_canonico", "") or "").strip()
    texto_norm = str(q.get("texto_normalizado", "") or "").strip()
    assinatura_mat = str(q.get("assinatura_matematica", "") or "").strip()

    if not hash_canonico or not texto_norm:
        calc_hash, calc_texto, calc_mat = calcular_hash_canonico(enunciado, alternativas)
        hash_canonico = hash_canonico or calc_hash
        texto_norm = texto_norm or calc_texto
        if not assinatura_mat:
            assinatura_mat = calc_mat

    tem_img_raw = q.get("tem_imagem", False)
    if isinstance(tem_img_raw, str):
        tem_imagem = tem_img_raw.strip().upper() in {"SIM", "TRUE", "1", "YES"}
    else:
        tem_imagem = bool(tem_img_raw)

    dhash = str(q.get("dhash_imagem", "") or "").strip()
    phash = str(q.get("phash_imagem", "") or "").strip()
    if dhash or phash:
        tem_imagem = True

    return {
        "id_questao": str(q.get("id_questao", "") or "").strip(),
        "hash_canonico": hash_canonico,
        "texto_normalizado": texto_norm,
        "assinatura_matematica": assinatura_mat,
        "tem_imagem": tem_imagem,
        "dhash_imagem": dhash,
        "phash_imagem": phash,
    }


def imagens_equivalentes(
    dhash_a: str,
    phash_a: str,
    dhash_b: str,
    phash_b: str,
    config: DedupeConfig,
) -> bool:
    """Verifica se duas figuras são perceptualmente equivalentes via dHash/pHash."""
    dist_d = distancia_hamming_hex(dhash_a, dhash_b)
    dist_p = distancia_hamming_hex(phash_a, phash_b)
    return dist_d <= config.distancia_hamming_dhash_max or dist_p <= config.distancia_hamming_phash_max


def _separar_enunciado_e_alternativas_norm(texto_norm: str) -> tuple[str, str]:
    """Separa enunciado normalizado e alternativas normalizadas produzidos por montar_texto_canonico_questao."""
    if " || " in texto_norm:
        enun, alts = texto_norm.split(" || ", 1)
        return enun.strip(), alts.strip()
    return texto_norm.strip(), ""


def _tamanho_prefixo_comum(a: str, b: str) -> int:
    limite = min(len(a), len(b))
    i = 0
    while i < limite and a[i] == b[i]:
        i += 1
    return i


def _questoes_divergem_em_alternativas_ou_comando(
    texto_norm_a: str,
    texto_norm_b: str,
    limiar_divergencia: float = 0.75,
) -> bool:
    """Evita falso positivo da Camada 3 quando duas questões compartilham um texto-base longo.

    Retorna True se:
    - As alternativas (alt_a..alt_d) diferem claramente (`similaridade < limiar_divergencia`); OU
    - Há prefixo longo compartilhado (>= 120 chars, típico de texto-base em LP) e o comando final
      após esse prefixo difere claramente (`similaridade < limiar_divergencia`).
    """
    enun_a, alts_a = _separar_enunciado_e_alternativas_norm(texto_norm_a)
    enun_b, alts_b = _separar_enunciado_e_alternativas_norm(texto_norm_b)

    if alts_a and alts_b:
        if similaridade_texto(alts_a, alts_b) < limiar_divergencia:
            return True

    prefixo_len = _tamanho_prefixo_comum(enun_a, enun_b)
    if prefixo_len >= 120:
        suf_a = enun_a[prefixo_len:].strip()
        suf_b = enun_b[prefixo_len:].strip()
        if len(suf_a) >= 12 and len(suf_b) >= 12:
            if similaridade_texto(suf_a, suf_b) < limiar_divergencia:
                return True

    return False


def verificar_duplicata_questao(
    candidata: dict[str, Any],
    existentes: Iterable[dict[str, Any]],
    config: DedupeConfig | None = None,
) -> tuple[bool, str, str | None]:
    """Verifica duplicidade nas Camadas 2 e 3 contra um conjunto de questões existentes.

    Retorna: (eh_duplicata, motivo, id_ou_hash_correspondente)
    """
    cfg = config or DedupeConfig()
    cand = _extrair_campos_questao(candidata)

    for raw_exist in existentes:
        exist = _extrair_campos_questao(raw_exist)
        ref = exist["id_questao"] or exist["hash_canonico"]

        # Proteção matemática: se assinaturas matemáticas diferem, nunca são duplicatas
        if cfg.exigir_assinatura_matematica_igual:
            if (cand["assinatura_matematica"] or exist["assinatura_matematica"]) and (
                cand["assinatura_matematica"] != exist["assinatura_matematica"]
            ):
                continue

        # Tratamento especial para questões com figuras (evita falso positivo em "Observe a figura abaixo")
        if cand["tem_imagem"] and exist["tem_imagem"]:
            has_hashes = bool(
                (cand["dhash_imagem"] and exist["dhash_imagem"])
                or (cand["phash_imagem"] and exist["phash_imagem"])
            )
            if has_hashes:
                img_igual = imagens_equivalentes(
                    cand["dhash_imagem"],
                    cand["phash_imagem"],
                    exist["dhash_imagem"],
                    exist["phash_imagem"],
                    cfg,
                )
                if not img_igual:
                    # Mesmo que o texto seja idêntico ("Observe a figura abaixo"), figuras distintas => NÃO é duplicata
                    continue

                # Imagens equivalentes: verifica texto canônico exato ou similaridade
                if cand["hash_canonico"] == exist["hash_canonico"]:
                    return True, "camada2_hash_canonico_e_figura_igual", ref

                sim = similaridade_texto(cand["texto_normalizado"], exist["texto_normalizado"])
                if sim >= cfg.limiar_similaridade_texto:
                    if _questoes_divergem_em_alternativas_ou_comando(
                        cand["texto_normalizado"], exist["texto_normalizado"]
                    ):
                        continue
                    return True, f"camada3_fuzzy_texto({sim:.3f})_e_figura_igual", ref
                continue

        # Se apenas uma possui imagem e o texto é curto/genérico, evita falso positivo
        if cand["tem_imagem"] != exist["tem_imagem"]:
            if min(len(cand["texto_normalizado"]), len(exist["texto_normalizado"])) < cfg.tamanho_minimo_texto_fuzzy_sem_imagem:
                continue

        # Camada 2: hash canônico exato (para questões sem imagem ou sem hashes visuais conflitantes)
        if cand["hash_canonico"] == exist["hash_canonico"]:
            return True, "camada2_hash_canonico", ref

        # Camada 3: similaridade aproximada de texto (ruído de OCR)
        if (
            len(cand["texto_normalizado"]) >= cfg.tamanho_minimo_texto_fuzzy_sem_imagem
            and len(exist["texto_normalizado"]) >= cfg.tamanho_minimo_texto_fuzzy_sem_imagem
        ):
            sim = similaridade_texto(cand["texto_normalizado"], exist["texto_normalizado"])
            if sim >= cfg.limiar_similaridade_texto:
                if _questoes_divergem_em_alternativas_ou_comando(
                    cand["texto_normalizado"], exist["texto_normalizado"]
                ):
                    continue
                return True, f"camada3_fuzzy_texto({sim:.3f})", ref

    return False, "unica", None


# ---------------------------------------------------------------------------
# Camada 4 (lado geradores/seleção): checagem final dedupe_selecao()
# ---------------------------------------------------------------------------

def dedupe_selecao(
    questoes: Iterable[dict[str, Any]],
    config: DedupeConfig | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Checagem final de deduplicação antes de montar qualquer simulado (PDF/DOCX/PPTX).

    Remove duplicatas por id_questao, hash_canonico e Camada 3 (rapidfuzz + assinatura
    matemática + hash perceptual PNG), preservando a ordem de entrada.

    Retorna: (questoes_unicas, questoes_removidas)
    """
    cfg = config or DedupeConfig()
    unicas: list[dict[str, Any]] = []
    removidas: list[dict[str, Any]] = []
    ids_vistos: set[str] = set()

    for q in questoes:
        qid = str(q.get("id_questao", "") or "").strip()
        if qid and qid in ids_vistos:
            removidas.append(q)
            continue

        eh_dup, _motivo, _ref = verificar_duplicata_questao(q, unicas, config=cfg)
        if eh_dup:
            removidas.append(q)
            continue

        if qid:
            ids_vistos.add(qid)
        unicas.append(q)

    return unicas, removidas
