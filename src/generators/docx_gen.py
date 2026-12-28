"""Gerador de simulados editáveis em Word (.docx) via python-docx.

Preserva recortes PNG das questões, aceita opcionalmente `assets/cabecalho.png`,
chama `dedupe_selecao()` antes da montagem e inclui página final de gabarito do professor.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Cm, Pt, RGBColor

from src.dedupe import DedupeConfig
from src.generators.common import (
    SimuladoMetadata,
    calcular_dimensoes_proporcionais,
    extrair_alternativas_lista,
    obter_dimensoes_imagem,
    preparar_questoes_simulado,
    resolver_imagem_local,
)


def _adicionar_imagem_proporcional_docx(
    paragrafo: Any,
    caminho_img: Path,
    max_largura_cm: float,
    max_altura_cm: float,
) -> None:
    """Insere os bytes originais da imagem preservando exatamente o aspect ratio (sem distorção)."""
    dims = obter_dimensoes_imagem(caminho_img)
    run = paragrafo.add_run()
    if dims:
        w_cm, h_cm = calcular_dimensoes_proporcionais(
            dims[0], dims[1], max_largura=max_largura_cm, max_altura=max_altura_cm
        )
        run.add_picture(str(caminho_img), width=Cm(w_cm), height=Cm(h_cm))
    else:
        run.add_picture(str(caminho_img), width=Cm(max_largura_cm))


def gerar_docx(
    questoes: list[dict[str, Any]],
    meta: SimuladoMetadata,
    caminho_saida: Path | str,
    dedupe_cfg: DedupeConfig | None = None,
    sheets_client: Any | None = None,
    downloader: Any | None = None,
) -> Path:
    """Monta documento .docx editável com versão do aluno e gabarito final."""
    unicas, _removidas = preparar_questoes_simulado(questoes, dedupe_cfg=dedupe_cfg)
    out_path = Path(caminho_saida)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cache_dir = out_path.parent / "_img_cache"

    doc = Document()

    # Margens A4 confortáveis
    for sec in doc.sections:
        sec.top_margin = Cm(1.8)
        sec.bottom_margin = Cm(1.8)
        sec.left_margin = Cm(2.0)
        sec.right_margin = Cm(2.0)

    # Cabeçalho opcional (assets/cabecalho.png) ou cabeçalho textual
    cabecalho_img = meta.resolver_cabecalho()
    if cabecalho_img:
        p_img = doc.add_paragraph()
        p_img.alignment = WD_ALIGN_PARAGRAPH.CENTER
        _adicionar_imagem_proporcional_docx(p_img, cabecalho_img, max_largura_cm=16.5, max_altura_cm=3.8)
    else:
        p_org = doc.add_paragraph()
        r_org = p_org.add_run(meta.escola or "REDE PÚBLICA DE ENSINO — BANCO SAEB/SAEPE")
        r_org.font.size = Pt(9)
        r_org.font.color.rgb = RGBColor(71, 85, 105)

    p_titulo = doc.add_heading(meta.titulo, level=1)
    p_titulo.alignment = WD_ALIGN_PARAGRAPH.CENTER

    p_meta = doc.add_paragraph()
    p_meta.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r_meta = p_meta.add_run(
        f"Disciplina: {meta.disciplina or 'Geral'}  |  "
        f"Ano/Etapa: {meta.ano_etapa or '5º ao 9º ano'}  |  "
        f"Sistema: {meta.sistema or 'SAEB/SAEPE'}"
    )
    r_meta.bold = True
    r_meta.font.size = Pt(10)

    p_aluno = doc.add_paragraph()
    p_aluno.add_run("Estudante: _______________________________________________   Turma: ________   Data: ___/___/_____")
    p_aluno.paragraph_format.space_after = Pt(12)

    # Corpo das questões
    for idx, q in enumerate(unicas, start=1):
        p_q = doc.add_paragraph()
        p_q.paragraph_format.space_before = Pt(8)
        p_q.paragraph_format.space_after = Pt(4)
        r_num = p_q.add_run(f"Questão {idx:02d}")
        r_num.bold = True
        r_num.font.size = Pt(11)
        r_num.font.color.rgb = RGBColor(30, 58, 138)

        enunciado = str(q.get("enunciado", "") or "").strip()
        p_enun = doc.add_paragraph(enunciado)
        p_enun.paragraph_format.space_after = Pt(4)

        img_path = resolver_imagem_local(
            q,
            cache_dir=cache_dir,
            sheets_client=sheets_client,
            downloader=downloader,
        )
        if img_path:
            p_fig = doc.add_paragraph()
            p_fig.alignment = WD_ALIGN_PARAGRAPH.CENTER
            _adicionar_imagem_proporcional_docx(p_fig, img_path, max_largura_cm=15.0, max_altura_cm=11.0)

        for letra, texto in extrair_alternativas_lista(q):
            p_alt = doc.add_paragraph()
            p_alt.paragraph_format.left_indent = Cm(0.6)
            p_alt.paragraph_format.space_after = Pt(2)
            r_l = p_alt.add_run(f"({letra}) ")
            r_l.bold = True
            p_alt.add_run(texto)

    # Página final: Gabarito do Professor
    doc.add_page_break()
    doc.add_heading("Gabarito do Professor", level=1)

    tabela = doc.add_table(rows=1, cols=3)
    tabela.style = "Table Grid"
    hdr = tabela.rows[0].cells
    hdr[0].text = "Questão"
    hdr[1].text = "Descritor"
    hdr[2].text = "Gabarito"

    for idx, q in enumerate(unicas, start=1):
        row = tabela.add_row().cells
        row[0].text = f"{idx:02d}"
        row[1].text = str(q.get("descritor", "") or "—")
        row[2].text = str(q.get("gabarito", "") or "—").strip().upper()

    doc.save(str(out_path))
    return out_path
