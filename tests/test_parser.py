"""Testes unitários do parser híbrido fiel (src/parser.py) e fidelidade visual nos geradores.

Cobre:
- PDF sintético em memória com desenho vetorial + rótulos numéricos/letras próximos:
  a) recorte PNG preserva pixels do desenho e dos rótulos (não sai em branco nem cortado);
  b) mantém resolução correspondente ao pdf_render_dpi configurado (300 DPI) em RGB sem perda;
  c) preserva a proporção (aspect ratio) nos geradores PDF, DOCX e PPTX sem conversão para JPEG;
  d) gera fallback PNG do bloco inteiro da questão quando há fórmulas/desenhos complexos;
  e) preserva bytes e formato originais em páginas HTML (evitando thumbnails).
"""

from __future__ import annotations

import math
from pathlib import Path
from unittest.mock import MagicMock

import fitz
from docx import Document
from PIL import Image
from pptx import Presentation

from src.generators.common import (
    SimuladoMetadata,
    calcular_dimensoes_proporcionais,
    obter_dimensoes_imagem,
)
from src.generators.docx_gen import gerar_docx
from src.generators.pdf_gen import renderizar_html_simulado
from src.generators.pptx_gen import gerar_pptx
from src.parser import (
    ImageExtractionConfig,
    PDFQuestionParser,
    detectar_documento_administrativo,
    detectar_etapa_bloqueada,
    extrair_descritor_texto,
    extrair_imagens_html_originais,
    extrair_mapa_gabarito,
    parsear_bloco_multipla_escolha,
)


def _gerar_pdf_sintetico_saeb() -> bytes:
    """Cria PDF sintético em memória com:
    - Questão 01: múltipla escolha + desenho vetorial (triângulo retângulo e eixos)
      com rótulos de vértices (A, B, C), ângulo (90°) e medidas numéricas (10 cm, 6 cm);
    - Questão 02: discursiva (sem alternativas -> deve ser ignorada);
    - Página 2: tabela de gabarito oficial.
    """
    doc = fitz.open()

    p1 = doc.new_page(width=595, height=842)
    p1.insert_text((50, 45), "SIMULADO SAEB - MATEMÁTICA - 9º ANO", fontsize=12)
    p1.insert_text(
        (50, 80),
        "Questão 01 (D18) Observe o triângulo abaixo e calcule o valor de 2 + 3 * 4:",
        fontsize=11,
    )

    # Desenho vetorial: triângulo retângulo colorido + barras de gráfico + setas/eixos
    shape = p1.new_shape()
    # Triângulo entre (120, 130), (120, 230) e (280, 230)
    shape.draw_polyline([(120, 130), (120, 230), (280, 230), (120, 130)])
    # Quadradinho do ângulo reto em (120, 230)
    shape.draw_rect(fitz.Rect(120, 215, 135, 230))
    # Barras auxiliares vetoriais
    for i in range(6):
        x = 320 + i * 18
        shape.draw_rect(fitz.Rect(x, 160 + (i % 3) * 15, x + 12, 230))
    shape.finish(color=(0.1, 0.2, 0.6), fill=(0.82, 0.88, 0.98), width=2.0)
    shape.commit()

    # Rótulos próximos fora do contorno do triângulo (vértices, ângulo, medidas e legenda)
    p1.insert_text((112, 122), "A", fontsize=11)
    p1.insert_text((105, 240), "B", fontsize=11)
    p1.insert_text((285, 240), "C", fontsize=11)
    p1.insert_text((140, 224), "90°", fontsize=9)
    p1.insert_text((76, 185), "6 cm", fontsize=10)
    p1.insert_text((185, 248), "10 cm", fontsize=10)
    p1.insert_text((130, 264), "Figura 1: Triângulo retângulo", fontsize=9)

    # Alternativas bem separadas abaixo da legenda
    p1.insert_text((50, 305), "A) 14", fontsize=11)
    p1.insert_text((50, 325), "B) 20", fontsize=11)
    p1.insert_text((50, 345), "C) 10", fontsize=11)
    p1.insert_text((50, 365), "D) 24", fontsize=11)

    # Questão 02 discursiva (sem alternativas -> ignorada)
    p1.insert_text((50, 420), "Questão 02 Explique com suas palavras como resolver uma equação.", fontsize=11)
    p1.insert_text((50, 440), "Resposta: ____________________________________________", fontsize=11)

    # Página 2: Gabarito final
    p2 = doc.new_page()
    p2.insert_text((50, 60), "GABARITO OFICIAL", fontsize=13)
    p2.insert_text((50, 90), "01 - A", fontsize=11)

    pdf_bytes = doc.tobytes()
    doc.close()
    return pdf_bytes


def _contar_pixels_nao_brancos(img: Image.Image, box: tuple[int, int, int, int] | None = None) -> int:
    alvo = img.crop(box) if box else img
    return sum(1 for r, g, b in alvo.getdata() if r < 245 or g < 245 or b < 245)


def test_parsear_bloco_rejeita_discursiva_e_aceita_multipla_escolha() -> None:
    discursiva = "Questão 05 Explique a diferença entre fato e opinião em um texto jornalístico."
    assert parsear_bloco_multipla_escolha(discursiva) is None

    objetiva = """
    Questão 03 (D28) Um produto de R$ 100,00 teve aumento de 10%. Novo preço:
    A) R$ 105,00
    B) R$ 110,00
    C) R$ 115,00
    D) R$ 120,00
    Gabarito: B
    """
    res = parsear_bloco_multipla_escolha(objetiva)
    assert res is not None
    enun, alts, gab = res
    assert "R$ 100,00" in enun
    assert len(alts) == 4
    assert gab == "B"


def test_extrair_mapa_gabarito_e_descritor() -> None:
    mapa = extrair_mapa_gabarito("Texto qualquer\nGABARITO\n01 - C   02 - A   Questão 3: D")
    assert mapa == {1: "C", 2: "A", 3: "D"}
    assert extrair_descritor_texto("Questão (D18) Calcule") == "D18"


def test_parser_extrai_multipla_escolha_recorta_png_fiel_300dpi_e_rotulos(tmp_path: Path) -> None:
    pdf_bytes = _gerar_pdf_sintetico_saeb()
    img_cfg = ImageExtractionConfig(
        pdf_render_dpi=300,
        format="png",
        crop_padding_pt=8.0,
        fallback_full_question_png=True,
        label_proximity_pt=28.0,
    )
    parser = PDFQuestionParser(image_config=img_cfg)
    questoes = parser.extrair_de_bytes(
        pdf_bytes=pdf_bytes,
        fonte_principal="https://www.gov.br/inep/teste-saeb-9ano.pdf",
        diretorio_recortes=tmp_path,
    )

    assert len(questoes) == 1
    q = questoes[0]
    assert q.sistema == "SAEB"
    assert q.disciplina == "Matemática"
    assert q.ano_etapa == "9º ano"
    assert q.descritor == "MT-9-D18"
    assert q.gabarito == "A"
    assert q.status_revisao == "Pendente Revisão"
    assert q.tem_imagem is True
    assert q.formato_imagem == "png"
    assert q.dpi_imagem == 300
    assert "vetores" in q.motivo_recorte
    assert "rotulos_proximos" in q.motivo_recorte
    assert "2 + 3 * 4" in q.assinatura_matematica

    png_path = Path(q.caminho_recorte_png)
    assert png_path.exists()
    assert png_path.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")

    # (b) Resolução compatível com 300 DPI em RGB sem perda
    # Largura mínima esperada: de "6 cm" (~x=76) até a última barra (~x=422) + 2*8pt padding ~= 362 pt
    # Em 300 DPI: 362 * (300/72) ~= 1508 px; altura mínima: de "A" (~y=112) até legenda (~y=267) + 16pt ~= 171 pt (~712 px)
    with Image.open(png_path) as img:
        assert img.format == "PNG"
        assert img.mode == "RGB"
        w, h = img.size
        assert w == q.largura_imagem_px and h == q.altura_imagem_px
        assert w >= int(320 * (300 / 72) * 0.85)
        assert h >= int(130 * (300 / 72) * 0.85)

        # (a) Preserva pixels do desenho vetorial E dos rótulos (esquerda "6 cm", topo "A", base "Figura 1")
        assert _contar_pixels_nao_brancos(img) > 5000
        # Faixa esquerda (onde fica o rótulo "6 cm" fora do triângulo) não pode estar vazia
        assert _contar_pixels_nao_brancos(img, (0, int(h * 0.25), int(w * 0.18), int(h * 0.75))) > 40
        # Faixa inferior (onde ficam "10 cm" e "Figura 1: Triângulo retângulo") não pode estar vazia
        assert _contar_pixels_nao_brancos(img, (int(w * 0.15), int(h * 0.78), int(w * 0.80), h)) > 80

    # Fallback de bloco inteiro da questão em alta resolução (gerado porque há expressão "2 + 3 * 4" e figura)
    assert q.caminho_recorte_completo_png
    full_path = Path(q.caminho_recorte_completo_png)
    assert full_path.exists()
    with Image.open(full_path) as img_full:
        assert img_full.format == "PNG"
        assert img_full.mode == "RGB"
        assert img_full.height >= h


def test_geradores_preservam_proporcao_exata_e_png_sem_recompressao(tmp_path: Path) -> None:
    """(c) Verifica preservação de aspect ratio em common, PDF (HTML/CSS), DOCX e PPTX."""
    pdf_bytes = _gerar_pdf_sintetico_saeb()
    parser = PDFQuestionParser()
    q = parser.extrair_de_bytes(pdf_bytes, diretorio_recortes=tmp_path)[0]
    png_path = Path(q.caminho_recorte_png)
    orig_w, orig_h = obter_dimensoes_imagem(png_path)
    orig_ratio = orig_w / float(orig_h)

    # Utilitário de proporção
    calc_w, calc_h = calcular_dimensoes_proporcionais(orig_w, orig_h, max_largura=15.0, max_altura=11.0)
    assert math.isclose(calc_w / calc_h, orig_ratio, rel_tol=1e-4)
    assert calc_w <= 15.0001 and calc_h <= 11.0001

    q_dict = q.to_sheet_record()
    q_dict["id_questao"] = "Q-TEST-1"
    q_dict["caminho_recorte_png"] = str(png_path)
    meta = SimuladoMetadata(titulo="Teste Fidelidade", disciplina="Matemática", ano_etapa="9º ano")

    # 1. PDF (HTML/CSS): CSS usa max-width: 100%; height: auto; e Data URI PNG sem conversão para JPEG
    html_out = renderizar_html_simulado([q_dict], meta, versao_professor=False)
    assert "max-width: 100%; height: auto;" in html_out
    assert "data:image/png;base64," in html_out
    assert "data:image/jpeg;base64," not in html_out

    # 2. DOCX: inline_shape mantém exatamente a proporção original
    docx_path = gerar_docx([q_dict], meta, tmp_path / "simulado.docx")
    doc = Document(str(docx_path))
    assert len(doc.inline_shapes) == 1
    shp = doc.inline_shapes[0]
    docx_ratio = shp.width / float(shp.height)
    assert math.isclose(docx_ratio, orig_ratio, rel_tol=0.01)

    # 3. PPTX: Picture no slide da questão mantém exatamente a proporção original
    pptx_path = gerar_pptx([q_dict], meta, tmp_path / "simulado.pptx")
    prs = Presentation(str(pptx_path))
    slide_q = prs.slides[1]  # slide 0 = capa, slide 1 = Questão 01
    pictures = [s for s in slide_q.shapes if s.shape_type == 13]  # MSO_SHAPE_TYPE.PICTURE == 13
    assert len(pictures) == 1
    pic = pictures[0]
    pptx_ratio = pic.width / float(pic.height)
    assert math.isclose(pptx_ratio, orig_ratio, rel_tol=0.01)


def test_html_baixa_imagem_original_sem_thumbnail_preservando_formato(tmp_path: Path) -> None:
    """Se a coleta vier de página HTML, baixa resolução integral e preserva PNG/SVG originais."""
    svg_bytes = b'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100"/></svg>'
    html_pagina = """
    <html><body>
      <a href="/uploads/grafico-original.svg">
        <img src="/uploads/grafico-original-300x150.png" alt="Gráfico SAEB">
      </a>
    </body></html>
    """
    session = MagicMock()
    resp = MagicMock()
    resp.content = svg_bytes
    resp.headers = {"Content-Type": "image/svg+xml"}
    resp.raise_for_status.return_value = None
    session.get.return_value = resp

    imgs = extrair_imagens_html_originais(
        html_pagina,
        url_pagina="https://portal.educacao.pe.gov.br/simulado-saeb/",
        diretorio_destino=tmp_path,
        session=session,
    )

    assert len(imgs) == 1
    assert imgs[0]["url_original"] == "https://portal.educacao.pe.gov.br/uploads/grafico-original.svg"
    assert imgs[0]["formato"] == "svg"
    assert imgs[0]["bytes"] == svg_bytes
    assert Path(imgs[0]["caminho_local"]).read_bytes() == svg_bytes


def test_parser_rejeita_edital_contrato_lei_14133_e_nao_gera_png(tmp_path: Path) -> None:
    """Regressão: PDF de edital/contrato (Lei 14.133/2021) com alíneas a)-e) não pode gerar questões nem PNG."""
    doc = fitz.open()
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text((50, 40), "GOVERNO DO ESTADO DE PERNAMBUCO", fontsize=12)
    p1.insert_text((50, 58), "SECRETARIA DE EDUCAÇÃO E ESPORTES", fontsize=11)
    p1.insert_text((50, 90), "TERMO DE REFERÊNCIA - MINUTA DE CONTRATO (LEI Nº 14.133/2021)", fontsize=11)
    p1.insert_text((50, 120), "1. DAS OBRIGAÇÕES DA CONTRATADA E DA CONTRATANTE", fontsize=11)
    p1.insert_text((50, 145), "a) apresentar Certidão Negativa de Débitos (CND) junto à Receita Federal;", fontsize=10)
    p1.insert_text((50, 165), "b) apresentar Certificado de Regularidade do FGTS (CRF) atualizado;", fontsize=10)
    p1.insert_text((50, 185), "c) apresentar Certidão Negativa de Débitos Trabalhistas (CNDT);", fontsize=10)
    p1.insert_text((50, 205), "d) fornecer malotes de lona lacrados para transporte logístico;", fontsize=10)
    p1.insert_text((50, 225), "e) sujeitar-se às penalidades previstas na Lei 14.133/2021.", fontsize=10)

    # Desenho vetorial (moldura/tabela do contrato) que antes disparava recorte PNG de página inteira
    shape = p1.new_shape()
    shape.draw_rect(fitz.Rect(45, 80, 550, 250))
    shape.finish(color=(0.2, 0.2, 0.2), width=1.5)
    shape.commit()

    pdf_edital_bytes = doc.tobytes()
    doc.close()

    eh_admin, termos = detectar_documento_administrativo(
        "TERMO DE REFERÊNCIA Lei nº 14.133/2021 CNDT contratada penalidades"
    )
    assert eh_admin is True
    assert termos

    parser = PDFQuestionParser()
    questoes = parser.extrair_de_bytes(
        pdf_bytes=pdf_edital_bytes,
        fonte_principal="https://portal.educacao.pe.gov.br/wp-content/uploads/documento-saepe.pdf",
        diretorio_recortes=tmp_path,
    )
    assert questoes == []
    assert list(tmp_path.glob("*.png")) == []


def test_parsear_bloco_rejeita_alineas_juridicas_e_remove_cabecalho_governo() -> None:
    """Alíneas minúsculas a)-d) sem marcador de questão são rejeitadas; cabeçalho de governo é limpo."""
    bloco_alineas = """
    GOVERNO DO ESTADO DE PERNAMBUCO
    SECRETARIA DE EDUCAÇÃO E ESPORTES
    1. DO OBJETO
    a) entrega de documentos fiscais no prazo;
    b) comprovação de regularidade cadastral;
    c) guarda dos comprovantes de protocolo;
    d) comunicação formal de qualquer alteração;
    """
    assert parsear_bloco_multipla_escolha(bloco_alineas, exigir_marcador_questao=True) is None
    assert parsear_bloco_multipla_escolha(bloco_alineas, exigir_marcador_questao=False) is None

    # Questão real precedida de cabeçalho repetido de governo deve ser aceita com enunciado limpo
    bloco_questao_com_cabecalho = """
    GOVERNO DO ESTADO DE PERNAMBUCO
    SECRETARIA DE EDUCAÇÃO E ESPORTES
    Questão 04 (D15) Um reservatório tinha 50 litros de água e foram retirados 12 litros. Quantos litros restaram?
    A) 32 litros
    B) 38 litros
    C) 42 litros
    D) 62 litros
    """
    res = parsear_bloco_multipla_escolha(bloco_questao_com_cabecalho, exigir_marcador_questao=True)
    assert res is not None
    enun, alts, _ = res
    assert "GOVERNO DO ESTADO" not in enun
    assert "SECRETARIA DE EDUCAÇÃO" not in enun
    assert "50 litros" in enun
    assert len(alts) == 4


def test_parser_bloqueia_ensino_medio_e_superior_sem_gerar_png(tmp_path: Path) -> None:
    """Regressão: PDFs de Ensino Médio (3ª série EM) e Educação Superior (ENADE) retornam [] sem PNG."""
    def _criar_pdf_com_figura(cabecalho: str) -> bytes:
        doc = fitz.open()
        p = doc.new_page(width=595, height=842)
        p.insert_text((50, 45), cabecalho, fontsize=12)
        p.insert_text((50, 85), "Questão 01 (D18) Observe o gráfico abaixo e calcule o resultado:", fontsize=11)
        shape = p.new_shape()
        shape.draw_rect(fitz.Rect(80, 110, 260, 210))
        shape.finish(color=(0.1, 0.2, 0.5), fill=(0.9, 0.9, 1.0), width=1.5)
        shape.commit()
        p.insert_text((50, 240), "A) 10", fontsize=11)
        p.insert_text((50, 260), "B) 20", fontsize=11)
        p.insert_text((50, 280), "C) 30", fontsize=11)
        p.insert_text((50, 300), "D) 40", fontsize=11)
        raw = doc.tobytes()
        doc.close()
        return raw

    parser = PDFQuestionParser()

    # 1. Ensino Médio (3ª série EM) -> bloqueado antes da extração/PNG
    pdf_em = _criar_pdf_com_figura("SIMULADO SAEB 3ª SÉRIE EM - MATEMÁTICA")
    q_em = parser.extrair_de_bytes(
        pdf_bytes=pdf_em,
        fonte_principal="https://portal.educacao.pe.gov.br/saeb-3a-serie-em.pdf",
        diretorio_recortes=tmp_path,
    )
    assert q_em == []
    assert list(tmp_path.glob("*.png")) == []

    # 2. Educação Superior / ENADE -> bloqueado antes da extração/PNG
    pdf_es = _criar_pdf_com_figura("EDUCAÇÃO SUPERIOR / ENADE - AVALIAÇÃO DE GRADUAÇÃO")
    q_es = parser.extrair_de_bytes(
        pdf_bytes=pdf_es,
        fonte_principal="https://www.gov.br/inep/enade-educacao-superior.pdf",
        diretorio_recortes=tmp_path,
    )
    assert q_es == []
    assert list(tmp_path.glob("*.png")) == []

    # 3. Ensino Fundamental 9º ano (inclusive com "valor médio em matemática") NÃO é bloqueado
    bloq_ef, _, _ = detectar_etapa_bloqueada(
        "SIMULADO SAEB - 9º ANO - Questão 01 Calcule o valor médio em matemática das notas.",
        fonte_nome="https://portal.educacao.pe.gov.br/simulado-saeb-9o-ano-matematica.pdf",
    )
    assert bloq_ef is False


def test_parser_bloqueia_5_ano_e_outras_disciplinas_sem_gerar_png(tmp_path: Path) -> None:
    """Regressão: PDFs de 1º–5º ano e de Ciências/História/Geografia são bloqueados sem gerar PNG."""
    def _pdf_com_titulo(cabecalho: str) -> bytes:
        doc = fitz.open()
        p = doc.new_page(width=595, height=842)
        p.insert_text((50, 45), cabecalho, fontsize=12)
        p.insert_text((50, 85), "Questão 01 Observe a figura e responda:", fontsize=11)
        shape = p.new_shape()
        shape.draw_rect(fitz.Rect(80, 110, 240, 200))
        shape.finish(color=(0.1, 0.2, 0.5), fill=(0.9, 0.9, 1.0), width=1.5)
        shape.commit()
        p.insert_text((50, 230), "A) Opção 1", fontsize=11)
        p.insert_text((50, 250), "B) Opção 2", fontsize=11)
        p.insert_text((50, 270), "C) Opção 3", fontsize=11)
        p.insert_text((50, 290), "D) Opção 4", fontsize=11)
        raw = doc.tobytes()
        doc.close()
        return raw

    parser = PDFQuestionParser()

    # 5º ano bloqueado
    q_5ano = parser.extrair_de_bytes(
        pdf_bytes=_pdf_com_titulo("SIMULADO SAEB - 5º ANO - MATEMÁTICA"),
        fonte_principal="https://portal.educacao.pe.gov.br/saeb-5ano-mat.pdf",
        diretorio_recortes=tmp_path,
    )
    assert q_5ano == []
    assert list(tmp_path.glob("*.png")) == []

    # Outras disciplinas (Ciências, História, Geografia) bloqueadas
    for cab, slug in (
        ("AVALIAÇÃO DE CIÊNCIAS - 9º ANO", "ciencias-9ano.pdf"),
        ("SIMULADO DE HISTÓRIA - 8º ANO", "historia-8ano.pdf"),
        ("CADERNO DE GEOGRAFIA - 7º ANO", "geografia-7ano.pdf"),
    ):
        q_disc = parser.extrair_de_bytes(
            pdf_bytes=_pdf_com_titulo(cab),
            fonte_principal=f"https://portal.educacao.pe.gov.br/{slug}",
            diretorio_recortes=tmp_path,
        )
        assert q_disc == []
        assert list(tmp_path.glob("*.png")) == []

    # Nome próprio "Ana" em questão real de 9º ano Matemática NÃO pode acionar bloqueio de "ANA"
    bloq_ana, _, _ = detectar_etapa_bloqueada(
        "SIMULADO SAEB - 9º ANO - MATEMÁTICA\nQuestão 01 Ana comprou 3 cadernos por R$ 15,00 cada.",
        fonte_nome="https://portal.educacao.pe.gov.br/simulado-9o-ano-matematica.pdf",
    )
    assert bloq_ana is False


def test_parsear_bloco_preserva_sinais_negativos_em_todos_formatos() -> None:
    """Regressão: parsear_bloco_multipla_escolha preserva '-', '–' e '−' nas alternativas."""
    bloco_linhas = """
    Questão 03 Em uma cidade, a diferença de temperatura registrada foi:
    A) –8 °C.
    B)-2 °C.
    (C) –161.
    D - –72.
    """
    res = parsear_bloco_multipla_escolha(bloco_linhas, exigir_marcador_questao=True)
    assert res is not None
    _enun, alts, _gab = res
    assert alts == {
        "A": "–8 °C.",
        "B": "-2 °C.",
        "C": "–161.",
        "D": "–72.",
    }

    bloco_inline = """
    Questão 06 Observe a reta numérica e indique o valor do ponto J:
    A) –8 °C. B) -2 °C. C) 2 °C. D) −8 °C.
    """
    res2 = parsear_bloco_multipla_escolha(bloco_inline, exigir_marcador_questao=True)
    assert res2 is not None
    _enun2, alts2, _gab2 = res2
    assert alts2 == {
        "A": "–8 °C.",
        "B": "-2 °C.",
        "C": "2 °C.",
        "D": "−8 °C.",
    }

