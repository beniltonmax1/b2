"""Gerador de apresentações PowerPoint (.pptx) via python-pptx.

Estrutura:
- Slide de capa (com `assets/cabecalho.png` opcional);
- 1 questão por slide (preservando recorte PNG quando houver figura);
- Slides finais de gabarito (tabela paginada por descritor).

Chama obrigatoriamente `dedupe_selecao()` antes da montagem.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN
from pptx.util import Inches, Pt

from src.dedupe import DedupeConfig
from src.generators.common import (
    SimuladoMetadata,
    calcular_dimensoes_proporcionais,
    extrair_alternativas_lista,
    obter_dimensoes_imagem,
    preparar_questoes_simulado,
    resolver_imagem_local,
)

AZUL_ESCURO = RGBColor(30, 58, 138)
CINZA_TEXTO = RGBColor(30, 41, 59)
CINZA_SUAVE = RGBColor(100, 116, 139)


def _adicionar_imagem_proporcional_pptx(
    slide: Any,
    caminho_img: Path,
    left_in: float,
    top_in: float,
    max_width_in: float,
    max_height_in: float,
) -> None:
    """Insere os bytes originais da imagem no slide preservando exatamente o aspect ratio."""
    dims = obter_dimensoes_imagem(caminho_img)
    if dims:
        w_in, h_in = calcular_dimensoes_proporcionais(
            dims[0], dims[1], max_largura=max_width_in, max_altura=max_height_in
        )
        # Centraliza dentro da caixa disponível sem esticar
        offset_x = left_in + (max_width_in - w_in) / 2.0
        offset_y = top_in + (max_height_in - h_in) / 2.0
        slide.shapes.add_picture(
            str(caminho_img),
            Inches(offset_x),
            Inches(offset_y),
            width=Inches(w_in),
            height=Inches(h_in),
        )
    else:
        slide.shapes.add_picture(str(caminho_img), Inches(left_in), Inches(top_in), width=Inches(max_width_in))


def gerar_pptx(
    questoes: list[dict[str, Any]],
    meta: SimuladoMetadata,
    caminho_saida: Path | str,
    dedupe_cfg: DedupeConfig | None = None,
    sheets_client: Any | None = None,
    downloader: Any | None = None,
) -> Path:
    """Gera apresentação .pptx (1 questão por slide + slides finais de gabarito)."""
    unicas, _removidas = preparar_questoes_simulado(questoes, dedupe_cfg=dedupe_cfg)
    out_path = Path(caminho_saida)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cache_dir = out_path.parent / "_img_cache"

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank_layout = prs.slide_layouts[6]

    cabecalho_img = meta.resolver_cabecalho()

    # Slide 1: Capa
    capa = prs.slides.add_slide(blank_layout)
    if cabecalho_img:
        _adicionar_imagem_proporcional_pptx(capa, cabecalho_img, 0.8, 0.35, 11.7, 1.8)

    tb_capa = capa.shapes.add_textbox(Inches(0.8), Inches(2.4), Inches(11.7), Inches(3.2))
    tf_capa = tb_capa.text_frame
    tf_capa.word_wrap = True
    p_tit = tf_capa.paragraphs[0]
    p_tit.text = meta.titulo
    p_tit.alignment = PP_ALIGN.CENTER
    p_tit.font.size = Pt(36)
    p_tit.font.bold = True
    p_tit.font.color.rgb = AZUL_ESCURO

    p_sub = tf_capa.add_paragraph()
    p_sub.text = (
        f"{meta.disciplina or 'Matemática / Língua Portuguesa'}  •  "
        f"{meta.ano_etapa or '5º ao 9º ano'}  •  {meta.sistema or 'SAEB/SAEPE'}"
    )
    p_sub.alignment = PP_ALIGN.CENTER
    p_sub.font.size = Pt(20)
    p_sub.font.color.rgb = CINZA_TEXTO

    p_qtd = tf_capa.add_paragraph()
    p_qtd.text = f"{len(unicas)} questões de múltipla escolha"
    p_qtd.alignment = PP_ALIGN.CENTER
    p_qtd.font.size = Pt(16)
    p_qtd.font.color.rgb = CINZA_SUAVE

    # Slides de questões: 1 questão por slide
    for idx, q in enumerate(unicas, start=1):
        slide = prs.slides.add_slide(blank_layout)

        if cabecalho_img:
            _adicionar_imagem_proporcional_pptx(slide, cabecalho_img, 0.5, 0.15, 12.3, 0.65)
            topo_y_in = 0.95
        else:
            topo_y_in = 0.35

        # Cabeçalho da questão
        tb_hdr = slide.shapes.add_textbox(Inches(0.5), Inches(topo_y_in), Inches(12.3), Inches(0.45))
        p_hdr = tb_hdr.text_frame.paragraphs[0]
        descritor = str(q.get("descritor", "") or "").strip()
        p_hdr.text = f"Questão {idx:02d}" + (f"   |   {descritor}" if descritor else "")
        p_hdr.font.size = Pt(20)
        p_hdr.font.bold = True
        p_hdr.font.color.rgb = AZUL_ESCURO

        img_path = resolver_imagem_local(
            q,
            cache_dir=cache_dir,
            sheets_client=sheets_client,
            downloader=downloader,
        )
        corpo_y_in = topo_y_in + 0.55

        if img_path:
            # Layout em 2 colunas: texto à esquerda, recorte PNG à direita preservando proporção exata
            tb_body = slide.shapes.add_textbox(Inches(0.5), Inches(corpo_y_in), Inches(6.5), Inches(5.6))
            _adicionar_imagem_proporcional_pptx(
                slide,
                img_path,
                left_in=7.2,
                top_in=corpo_y_in + 0.05,
                max_width_in=5.6,
                max_height_in=5.5,
            )
        else:
            tb_body = slide.shapes.add_textbox(Inches(0.5), Inches(corpo_y_in), Inches(12.3), Inches(5.7))

        tf = tb_body.text_frame
        tf.word_wrap = True
        p_enun = tf.paragraphs[0]
        p_enun.text = str(q.get("enunciado", "") or "").strip()
        p_enun.font.size = Pt(16 if len(p_enun.text) < 420 else 13)
        p_enun.font.color.rgb = CINZA_TEXTO
        p_enun.space_after = Pt(10)

        for letra, texto in extrair_alternativas_lista(q):
            p_alt = tf.add_paragraph()
            p_alt.text = f"({letra}) {texto}"
            p_alt.font.size = Pt(15 if len(p_enun.text) < 420 else 12)
            p_alt.font.color.rgb = CINZA_TEXTO
            p_alt.space_after = Pt(4)

    # Slides finais de gabarito (12 questões por slide)
    itens_por_slide = 12
    for start in range(0, max(len(unicas), 1), itens_por_slide):
        bloco = unicas[start : start + itens_por_slide]
        slide_gab = prs.slides.add_slide(blank_layout)

        tb_gt = slide_gab.shapes.add_textbox(Inches(0.6), Inches(0.4), Inches(12.0), Inches(0.6))
        p_gt = tb_gt.text_frame.paragraphs[0]
        pagina_num = (start // itens_por_slide) + 1
        p_gt.text = f"Gabarito Oficial — Parte {pagina_num}"
        p_gt.font.size = Pt(26)
        p_gt.font.bold = True
        p_gt.font.color.rgb = AZUL_ESCURO

        if not bloco:
            continue

        linhas = len(bloco) + 1
        table_shape = slide_gab.shapes.add_table(
            linhas, 3, Inches(1.2), Inches(1.2), Inches(10.8), Inches(0.45 * linhas)
        )
        tbl = table_shape.table
        cabecalhos = ("Questão", "Descritor", "Gabarito")
        for c_idx, titulo_col in enumerate(cabecalhos):
            cell = tbl.cell(0, c_idx)
            cell.text = titulo_col
            cell.text_frame.paragraphs[0].font.bold = True
            cell.text_frame.paragraphs[0].font.size = Pt(14)

        for r_idx, q in enumerate(bloco, start=1):
            num_q = start + r_idx
            tbl.cell(r_idx, 0).text = f"Questão {num_q:02d}"
            tbl.cell(r_idx, 1).text = str(q.get("descritor", "") or "—")
            tbl.cell(r_idx, 2).text = str(q.get("gabarito", "") or "—").strip().upper()
            for c_idx in range(3):
                tbl.cell(r_idx, c_idx).text_frame.paragraphs[0].font.size = Pt(13)

    prs.save(str(out_path))
    return out_path
