"""Testes unitários da deduplicação em 4 camadas (src/dedupe.py).

Cobre explicitamente:
- Camada 1: hash SHA-256 de PDF idêntico antes da leitura;
- Camada 2: normalização preservando dígitos e operadores matemáticos ("2 + 3" vs "2 - 3",
  comparações <= vs >=, raízes √, potências ^) enquanto remove numeração/cabeçalho/descritor;
- Camada 3: rapidfuzz + proteção matemática + hash perceptual PNG (dHash/pHash) para
  figuras repetidas vs figuras diferentes com enunciado genérico ("Observe a figura abaixo");
- Camada 4: dedupe_selecao() antes da montagem de simulados.
"""

from __future__ import annotations

import io
from pathlib import Path

from PIL import Image, ImageDraw

from src.dedupe import (
    DedupeConfig,
    calcular_hash_canonico,
    calcular_hashes_perceptuais,
    dedupe_selecao,
    distancia_hamming_hex,
    extrair_assinatura_matematica,
    normalizar_texto_canonico,
    sha256_arquivo,
    verificar_duplicata_questao,
)


def _criar_png_figura(tipo: str, tamanho: int = 160) -> bytes:
    """Cria imagens geométricas sintéticas distintas ou levemente variadas para testar dHash/pHash."""
    img = Image.new("RGB", (tamanho, tamanho), "white")
    draw = ImageDraw.Draw(img)

    if tipo == "barras_crescentes":
        draw.rectangle([15, 110, 45, 150], fill="black")
        draw.rectangle([55, 75, 85, 150], fill="black")
        draw.rectangle([95, 30, 125, 150], fill="black")
        draw.line([10, 150, 150, 150], fill="black", width=3)
    elif tipo == "barras_crescentes_ruido_leve":
        # Mesmo gráfico com pequena variação de 1px simulando re-renderização de PDF
        draw.rectangle([16, 110, 45, 150], fill=(15, 15, 15))
        draw.rectangle([55, 76, 85, 150], fill=(15, 15, 15))
        draw.rectangle([95, 31, 125, 150], fill=(15, 15, 15))
        draw.line([10, 150, 150, 150], fill="black", width=3)
    elif tipo == "triangulo_invertido":
        draw.polygon([(20, 20), (140, 20), (80, 140)], fill="black")
    elif tipo == "xadrez":
        for r in range(0, tamanho, 20):
            for c in range(0, tamanho, 20):
                if ((r // 20) + (c // 20)) % 2 == 0:
                    draw.rectangle([c, r, c + 19, r + 19], fill="black")

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_camada1_sha256_arquivo_identico(tmp_path: Path) -> None:
    conteudo = b"%PDF-1.4\nconteudo de teste saeb 2025\n%%EOF"
    arq1 = tmp_path / "site_a_simulado.pdf"
    arq2 = tmp_path / "site_b_copia.pdf"
    arq3 = tmp_path / "outro_pdf.pdf"

    arq1.write_bytes(conteudo)
    arq2.write_bytes(conteudo)
    arq3.write_bytes(conteudo + b"\nmodificado")

    assert sha256_arquivo(arq1) == sha256_arquivo(arq2)
    assert sha256_arquivo(arq1) != sha256_arquivo(arq3)


def test_camada2_preserva_operadores_matematicos_soma_vs_subtracao() -> None:
    enun_soma = "Questão 01 (D17) Calcule o resultado da expressão numérica 2 + 3."
    enun_sub = "Questão 01 (D17) Calcule o resultado da expressão numérica 2 - 3."
    alts = ["5", "-1", "6", "1"]

    h_soma, txt_soma, mat_soma = calcular_hash_canonico(enun_soma, alts)
    h_sub, txt_sub, mat_sub = calcular_hash_canonico(enun_sub, alts)

    assert "+" in txt_soma
    assert "-" in txt_sub
    assert mat_soma != mat_sub
    assert h_soma != h_sub

    q_soma = {"enunciado": enun_soma, "alternativas": alts}
    q_sub = {"enunciado": enun_sub, "alternativas": alts}
    eh_dup, _motivo, _ref = verificar_duplicata_questao(q_sub, [q_soma], DedupeConfig())
    assert eh_dup is False


def test_camada2_preserva_comparacoes_raizes_e_potencias() -> None:
    t1 = normalizar_texto_canonico("Resolva x ≤ 5 e calcule √9 + 2².")
    t2 = normalizar_texto_canonico("Resolva x ≥ 5 e calcule √9 + 2².")
    t3 = normalizar_texto_canonico("Resolva x <= 5 e calcule √9 + 2^2.")

    assert "<=" in t1 and "√" in t1 and "^2" in t1
    assert ">=" in t2
    # Equivalência tipográfica segura: ≤ == <= e ² == ^2
    assert t1 == t3
    # Operadores diferentes nunca colidem
    assert t1 != t2
    assert extrair_assinatura_matematica("Se a * b / c = 10") != extrair_assinatura_matematica(
        "Se a / b * c = 10"
    )


def test_camada2_remove_numeracao_cabecalho_descritor_e_acentos() -> None:
    q1_enun = (
        "SIMULADO SAEB MATEMÁTICA\n"
        "Questão 01 - (D28) Uma loja concedeu 25% de desconto sobre R$ 200,00."
    )
    q2_enun = (
        "AVALIAÇÃO SAEPE\n"
        "14) [MT-9-D28] Uma loja concedeu 25% de desconto sobre R$ 200,00!"
    )
    alts1 = ["A) R$ 150,00", "B) R$ 160,00", "C) R$ 175,00", "D) R$ 180,00"]
    alts2 = ["(a) R$ 150,00", "(b) R$ 160,00", "(c) R$ 175,00", "(d) R$ 180,00"]

    h1, _, _ = calcular_hash_canonico(q1_enun, alts1)
    h2, _, _ = calcular_hash_canonico(q2_enun, alts2)
    assert h1 == h2


def test_camada3_figuras_repetidas_vs_figuras_diferentes_em_enunciado_generico() -> None:
    enunciado_generico = "Observe a figura abaixo e assinale a alternativa correta."
    alts = ["A) Opção 1", "B) Opção 2", "C) Opção 3", "D) Opção 4"]

    d_barras, p_barras = calcular_hashes_perceptuais(_criar_png_figura("barras_crescentes"))
    d_barras_ruido, p_barras_ruido = calcular_hashes_perceptuais(
        _criar_png_figura("barras_crescentes_ruido_leve")
    )
    d_triangulo, p_triangulo = calcular_hashes_perceptuais(
        _criar_png_figura("triangulo_invertido")
    )

    assert distancia_hamming_hex(d_barras, d_barras_ruido) <= 8
    assert distancia_hamming_hex(d_barras, d_triangulo) > 8

    q_base = {
        "id_questao": "Q-01",
        "enunciado": enunciado_generico,
        "alternativas": alts,
        "tem_imagem": True,
        "dhash_imagem": d_barras,
        "phash_imagem": p_barras,
    }
    q_repetida = {
        "id_questao": "Q-02",
        "enunciado": enunciado_generico,
        "alternativas": alts,
        "tem_imagem": True,
        "dhash_imagem": d_barras_ruido,
        "phash_imagem": p_barras_ruido,
    }
    q_figura_diferente = {
        "id_questao": "Q-03",
        "enunciado": enunciado_generico,
        "alternativas": alts,
        "tem_imagem": True,
        "dhash_imagem": d_triangulo,
        "phash_imagem": p_triangulo,
    }

    cfg = DedupeConfig(limiar_similaridade_texto=0.93, distancia_hamming_dhash_max=8)

    # Figura repetida -> BLOQUEADA como duplicata
    dup_rep, motivo_rep, _ = verificar_duplicata_questao(q_repetida, [q_base], cfg)
    assert dup_rep is True
    assert "figura_igual" in motivo_rep

    # Figura diferente com enunciado genérico idêntico -> NÃO é falso positivo!
    dup_dif, _motivo_dif, _ = verificar_duplicata_questao(q_figura_diferente, [q_base], cfg)
    assert dup_dif is False


def test_camada3_fuzzy_ocr_detecta_ruido_sem_erro_matematico() -> None:
    q1 = {
        "enunciado": "No texto lido, a personagem principal decide retornar para sua cidade natal durante o outono porque sentia saudade da família.",
        "alternativas": ["A) Verão", "B) Outono", "C) Inverno", "D) Primavera"],
    }
    # Pequeno ruído de OCR ("pers0nagem" / "soudade" -> similaridade > 0.93)
    q2 = {
        "enunciado": "No texto lido, a personagem principal decide retornar para sua cidade natal durante o outono porque sentia soudade da familia.",
        "alternativas": ["A) Verão", "B) Outono", "C) Inverno", "D) Primavera"],
    }
    dup, motivo, _ = verificar_duplicata_questao(q2, [q1], DedupeConfig(limiar_similaridade_texto=0.93))
    assert dup is True
    assert motivo.startswith("camada3_fuzzy_texto")


def test_camada4_dedupe_selecao_preserva_matematica_e_figuras_distintas() -> None:
    d_barras, p_barras = calcular_hashes_perceptuais(_criar_png_figura("barras_crescentes"))
    d_xadrez, p_xadrez = calcular_hashes_perceptuais(_criar_png_figura("xadrez"))

    candidatas = [
        {"id_questao": "Q-1", "enunciado": "Calcule 2 + 3", "alt_a": "4", "alt_b": "5", "alt_c": "6", "alt_d": "7"},
        {"id_questao": "Q-2", "enunciado": "Calcule 2 - 3", "alt_a": "-1", "alt_b": "1", "alt_c": "5", "alt_d": "-5"},
        # Duplicata exata de Q-1 com outra numeração
        {"id_questao": "Q-3", "enunciado": "Questão 9 (D17) Calcule 2 + 3?", "alt_a": "4", "alt_b": "5", "alt_c": "6", "alt_d": "7"},
        # Duas questões com enunciado genérico mas figuras diferentes
        {
            "id_questao": "Q-4",
            "enunciado": "Observe a figura abaixo.",
            "alt_a": "A", "alt_b": "B", "alt_c": "C", "alt_d": "D",
            "tem_imagem": True, "dhash_imagem": d_barras, "phash_imagem": p_barras,
        },
        {
            "id_questao": "Q-5",
            "enunciado": "Observe a figura abaixo.",
            "alt_a": "A", "alt_b": "B", "alt_c": "C", "alt_d": "D",
            "tem_imagem": True, "dhash_imagem": d_xadrez, "phash_imagem": p_xadrez,
        },
        # Cópia repetida de Q-4
        {
            "id_questao": "Q-6",
            "enunciado": "Observe a figura abaixo.",
            "alt_a": "A", "alt_b": "B", "alt_c": "C", "alt_d": "D",
            "tem_imagem": True, "dhash_imagem": d_barras, "phash_imagem": p_barras,
        },
    ]

    unicas, removidas = dedupe_selecao(candidatas, DedupeConfig())
    ids_unicas = [q["id_questao"] for q in unicas]
    ids_rem = [q["id_questao"] for q in removidas]

    assert ids_unicas == ["Q-1", "Q-2", "Q-4", "Q-5"]
    assert ids_rem == ["Q-3", "Q-6"]


def test_camada3_hash_perceptual_nao_altera_png_original(tmp_path: Path) -> None:
    """Garante que calcular_hashes_perceptuais opera apenas em cópia na memória
    e não altera, reduz ou sobrescreve o arquivo PNG original em disco."""
    img_original = Image.new("RGB", (640, 400), "white")
    draw = ImageDraw.Draw(img_original)
    draw.rectangle([80, 60, 560, 340], outline=(20, 40, 120), width=6)
    draw.polygon([(140, 300), (320, 90), (500, 300)], outline=(180, 30, 30), fill=(210, 230, 250))

    png_path = tmp_path / "figura_fiel_300dpi.png"
    img_original.save(png_path, format="PNG")

    bytes_antes = png_path.read_bytes()
    sha_antes = sha256_arquivo(png_path)
    mtime_antes = png_path.stat().st_mtime_ns

    dhash_1, phash_1 = calcular_hashes_perceptuais(png_path)
    dhash_2, phash_2 = calcular_hashes_perceptuais(bytes_antes)

    bytes_depois = png_path.read_bytes()
    sha_depois = sha256_arquivo(png_path)
    mtime_depois = png_path.stat().st_mtime_ns

    assert bytes_depois == bytes_antes
    assert sha_depois == sha_antes
    assert mtime_depois == mtime_antes
    assert dhash_1 == dhash_2
    assert phash_1 == phash_2

    with Image.open(png_path) as verif:
        assert verif.format == "PNG"
        assert verif.mode == "RGB"
        assert verif.size == (640, 400)


def test_camada3_aceita_questoes_distintas_com_mesmo_texto_base_e_bloqueia_duplicata_real() -> None:
    """Regressão 9º LP (Q02/Q03 e Q11/Q12): texto-base compartilhado longo + mesma imagem
    NÃO deve bloquear questões com comando/alternativas diferentes, mas duplicata real continua bloqueada."""
    cfg = DedupeConfig(limiar_similaridade_texto=0.93, distancia_hamming_dhash_max=8)

    # 1. Estilo 9º LP Q02 vs Q03: texto-base >1400 chars + mesma imagem (Hamming=0) + mesma assinatura ("Texto 1")
    texto_base_peanuts = (
        "Leia os textos abaixo e responda as questões. "
        + ("A divisão do planeta em diferentes fusos horários acompanha o movimento de rotação da Terra e organiza a rotina das populações em cada continente. " * 11)
    )
    assert len(texto_base_peanuts) > 1400
    d_tirinha, p_tirinha = calcular_hashes_perceptuais(_criar_png_figura("barras_crescentes"))

    q02 = {
        "id_questao": "Q-LP-02",
        "enunciado": f"{texto_base_peanuts}\n\nDe acordo com o Texto 1, qual lugar do mundo segue apenas um fuso horário?",
        "alternativas": ["A) Brasil.", "B) China.", "C) Estados Unidos.", "D) Rússia."],
        "tem_imagem": True,
        "dhash_imagem": d_tirinha,
        "phash_imagem": p_tirinha,
    }
    q03 = {
        "id_questao": "Q-LP-03",
        "enunciado": f"{texto_base_peanuts}\n\nNo primeiro parágrafo do Texto 1, a palavra destacada refere-se a",
        "alternativas": ["A) a luz solar.", "B) a rotação.", "C) o planeta.", "D) o continente."],
        "tem_imagem": True,
        "dhash_imagem": d_tirinha,
        "phash_imagem": p_tirinha,
    }
    dup_q03, _, _ = verificar_duplicata_questao(q03, [q02], cfg)
    assert dup_q03 is False

    # 2. Estilo 9º LP Q11 vs Q12: texto-base >1700 chars sem imagem + comando e alternativas curtas diferentes
    texto_base_sonhos = (
        "Leia o texto abaixo e responda as questões. "
        + ("Pesquisadores observaram padrões de atividade cerebral em diferentes espécies durante o sono profundo, levantando hipóteses sobre memória e aprendizado nos animais. " * 11)
    )
    assert len(texto_base_sonhos) > 1700

    q11 = {
        "id_questao": "Q-LP-11",
        "enunciado": f"{texto_base_sonhos}\n\nO assunto desse texto é",
        "alternativas": [
            "A) a possibilidade de animais terem sonhos.",
            "B) a quantidade de aranhas no laboratório.",
            "C) o horário em que cães acordam.",
            "D) o tamanho do cérebro humano.",
        ],
    }
    q12 = {
        "id_questao": "Q-LP-12",
        "enunciado": f"{texto_base_sonhos}\n\nO objetivo desse texto é",
        "alternativas": [
            "A) divertir o leitor.",
            "B) fazer uma crítica.",
            "C) informar o leitor.",
            "D) vender um produto.",
        ],
    }
    dup_q12, _, _ = verificar_duplicata_questao(q12, [q11], cfg)
    assert dup_q12 is False

    # 3. Duplicata real (mesmo texto-base + mesmo comando + mesmas alternativas com leve ruído OCR) -> BLOQUEADA!
    q02_duplicata_real = {
        "id_questao": "Q-LP-02-DUP",
        "enunciado": f"{texto_base_peanuts}\n\nDe acordo com o Texto 1, qual lugar do mundo segue apenas um fuso horario?",
        "alternativas": ["A) Brasil.", "B) Chyna.", "C) Estados Unidos.", "D) Russia."],
        "tem_imagem": True,
        "dhash_imagem": d_tirinha,
        "phash_imagem": p_tirinha,
    }
    dup_real, motivo_real, _ = verificar_duplicata_questao(q02_duplicata_real, [q02], cfg)
    assert dup_real is True
    assert "camada" in motivo_real


