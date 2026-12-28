"""Gerador de simulados em PDF (HTML/CSS -> PDF via WeasyPrint).

Produz duas versões:
1. Versão do Aluno (caderno limpo com folha de respostas opcional);
2. Versão do Professor (com gabarito destacado em cada questão e quadro-resumo por descritor).

Aceita opcionalmente `assets/cabecalho.png` e chama `dedupe_selecao()` antes da montagem.
"""

from __future__ import annotations

import base64
import html
import logging
from pathlib import Path
from typing import Any

from src.dedupe import DedupeConfig
from src.generators.common import (
    SimuladoMetadata,
    detectar_extensao_e_mime,
    extrair_alternativas_lista,
    preparar_questoes_simulado,
    resolver_imagem_local,
)

logger = logging.getLogger(__name__)

try:
    from weasyprint import HTML as WeasyHTML
except Exception:  # pragma: no cover - libs nativas GTK podem não existir em alguns ambientes locais
    WeasyHTML = None


def _img_para_data_uri(caminho: Path | None) -> str:
    """Embute os bytes originais exatos em Data URI preservando formato sem recompressão."""
    if not caminho or not caminho.exists():
        return ""
    raw = caminho.read_bytes()
    _ext, mime = detectar_extensao_e_mime(raw, caminho=str(caminho))
    b64 = base64.b64encode(raw).decode("ascii")
    return f"data:{mime};base64,{b64}"


def renderizar_html_simulado(
    questoes: list[dict[str, Any]],
    meta: SimuladoMetadata,
    versao_professor: bool = False,
    cache_dir: Path | None = None,
    sheets_client: Any | None = None,
    downloader: Any | None = None,
) -> str:
    """Renderiza HTML/CSS pronto para impressão A4 (WeasyPrint ou navegador)."""
    cabecalho_uri = _img_para_data_uri(meta.resolver_cabecalho())
    subtitulo_versao = "GABARITO DO PROFESSOR" if versao_professor else "CADERNO DO ESTUDANTE"

    blocos_html: list[str] = []
    linhas_gabarito: list[str] = []

    for idx, q in enumerate(questoes, start=1):
        descritor = html.escape(str(q.get("descritor", "") or "—"))
        enunciado = html.escape(str(q.get("enunciado", "") or "")).replace("\n", "<br>")
        gab = str(q.get("gabarito", "") or "").strip().upper()
        alts = extrair_alternativas_lista(q)

        img_path = resolver_imagem_local(
            q,
            cache_dir=cache_dir,
            sheets_client=sheets_client,
            downloader=downloader,
        )
        img_uri = _img_para_data_uri(img_path)
        img_html = (
            f'<div class="q-img"><img src="{img_uri}" alt="Figura da questão {idx}"></div>'
            if img_uri
            else ""
        )

        alts_html_parts: list[str] = []
        for letra, texto in alts:
            destaque = ' class="alt-correta"' if (versao_professor and gab == letra) else ""
            alts_html_parts.append(
                f"<li{destaque}><span class=\"alt-letra\">({letra})</span> {html.escape(texto)}</li>"
            )

        badge_desc = (
            f'<span class="badge-desc">{descritor}</span>'
            if versao_professor
            else ""
        )
        badge_gab = (
            f'<span class="badge-gab">Gabarito: {html.escape(gab or "N/D")}</span>'
            if versao_professor
            else ""
        )

        blocos_html.append(
            f"""
            <article class="questao">
              <div class="q-header">
                <strong>Questão {idx:02d}</strong>
                {badge_desc}
                {badge_gab}
              </div>
              <div class="q-enunciado">{enunciado}</div>
              {img_html}
              <ul class="q-alts">{''.join(alts_html_parts)}</ul>
            </article>
            """
        )

        linhas_gabarito.append(
            f"<tr><td>{idx:02d}</td><td>{descritor}</td><td><strong>{html.escape(gab or '—')}</strong></td></tr>"
        )

    bloco_cabecalho = (
        f'<div class="header-banner"><img src="{cabecalho_uri}" alt="Cabeçalho institucional"></div>'
        if cabecalho_uri
        else f"""
        <div class="header-text">
          <div class="header-org">{html.escape(meta.escola or 'REDE PÚBLICA DE ENSINO — AVALIAÇÃO FORMATIVA')}</div>
          <h1>{html.escape(meta.titulo)}</h1>
        </div>
        """
    )

    ficha_aluno = (
        ""
        if versao_professor
        else """
        <div class="ficha-aluno">
          <div><strong>Estudante:</strong> ___________________________________________________</div>
          <div class="ficha-row">
            <span><strong>Turma:</strong> ______________</span>
            <span><strong>Data:</strong> ____/____/______</span>
            <span><strong>Nota:</strong> ________</span>
          </div>
        </div>
        """
    )

    tabela_gabarito = (
        f"""
        <section class="gabarito-final">
          <h2>Quadro-Resumo do Gabarito</h2>
          <table>
            <thead><tr><th>Questão</th><th>Descritor</th><th>Gabarito</th></tr></thead>
            <tbody>{''.join(linhas_gabarito)}</tbody>
          </table>
        </section>
        """
        if versao_professor
        else ""
    )

    return f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <title>{html.escape(meta.titulo)} — {subtitulo_versao}</title>
  <style>
    @page {{
      size: A4;
      margin: 16mm 15mm 18mm 15mm;
      @bottom-right {{ content: "Página " counter(page) " de " counter(pages); font-size: 9pt; color: #475569; }}
    }}
    body {{
      font-family: "DejaVu Sans", Arial, Helvetica, sans-serif;
      font-size: 10.5pt;
      line-height: 1.45;
      color: #0f172a;
      margin: 0;
    }}
    .header-banner img {{ max-width: 100%; height: auto; width: auto; display: block; margin: 0 auto 6px auto; }}
    .header-text {{ border-bottom: 2px solid #1e3a8a; padding-bottom: 6px; margin-bottom: 10px; }}
    .header-org {{ font-size: 8.5pt; letter-spacing: 0.06em; color: #334155; text-transform: uppercase; }}
    h1 {{ font-size: 15pt; margin: 4px 0 0 0; color: #1e3a8a; }}
    .meta-bar {{
      display: flex; justify-content: space-between; flex-wrap: wrap;
      background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 6px;
      padding: 6px 10px; font-size: 9.2pt; margin-bottom: 10px;
    }}
    .versao-tag {{
      font-weight: bold; color: {'#166534' if versao_professor else '#1e3a8a'};
    }}
    .ficha-aluno {{
      border: 1px solid #94a3b8; border-radius: 6px; padding: 8px 10px;
      margin-bottom: 14px; font-size: 9.5pt;
    }}
    .ficha-row {{ display: flex; justify-content: space-between; margin-top: 6px; }}
    .questao {{
      page-break-inside: avoid;
      border-bottom: 1px solid #e2e8f0;
      padding: 8px 0 10px 0;
      margin-bottom: 8px;
    }}
    .q-header {{ display: flex; align-items: center; gap: 8px; margin-bottom: 5px; font-size: 10.5pt; }}
    .badge-desc {{
      background: #dbeafe; color: #1e40af; padding: 1px 7px; border-radius: 999px; font-size: 8.5pt; font-weight: bold;
    }}
    .badge-gab {{
      background: #dcfce7; color: #166534; padding: 1px 7px; border-radius: 999px; font-size: 8.5pt; font-weight: bold;
    }}
    .q-enunciado {{ margin-bottom: 6px; text-align: justify; }}
    .q-img {{ text-align: center; margin: 8px 0; }}
    .q-img img {{ max-width: 100%; height: auto; width: auto; display: block; margin: 0 auto; border: 1px solid #cbd5e1; border-radius: 4px; }}
    .q-alts {{ list-style: none; padding-left: 4px; margin: 6px 0 0 0; }}
    .q-alts li {{ margin: 3px 0; padding: 2px 4px; border-radius: 4px; }}
    .alt-letra {{ font-weight: bold; margin-right: 4px; }}
    .alt-correta {{ background: #dcfce7; font-weight: bold; }}
    .gabarito-final {{ page-break-before: always; }}
    .gabarito-final h2 {{ color: #1e3a8a; font-size: 13pt; margin-bottom: 8px; }}
    table {{ width: 100%; border-collapse: collapse; font-size: 9.5pt; }}
    th, td {{ border: 1px solid #cbd5e1; padding: 5px 8px; text-align: center; }}
    th {{ background: #1e3a8a; color: #ffffff; }}
  </style>
</head>
<body>
  {bloco_cabecalho}
  <div class="meta-bar">
    <span><strong>Disciplina:</strong> {html.escape(meta.disciplina or 'Geral')}</span>
    <span><strong>Ano/Etapa:</strong> {html.escape(meta.ano_etapa or '5º ao 9º ano')}</span>
    <span><strong>Sistema:</strong> {html.escape(meta.sistema or 'SAEB/SAEPE')}</span>
    <span class="versao-tag">{subtitulo_versao}</span>
  </div>
  {ficha_aluno}
  {''.join(blocos_html)}
  {tabela_gabarito}
</body>
</html>
"""


def gerar_pdfs(
    questoes: list[dict[str, Any]],
    meta: SimuladoMetadata,
    diretorio_saida: Path | str,
    prefixo_arquivo: str = "simulado",
    dedupe_cfg: DedupeConfig | None = None,
    sheets_client: Any | None = None,
    downloader: Any | None = None,
) -> dict[str, Path]:
    """Gera PDF do aluno e PDF do professor (após dedupe_selecao()).

    Retorna dicionário com caminhos gerados (`pdf_aluno`, `pdf_professor`, `html_aluno`, `html_professor`).
    """
    unicas, _removidas = preparar_questoes_simulado(questoes, dedupe_cfg=dedupe_cfg)
    out_dir = Path(diretorio_saida)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = out_dir / "_img_cache"

    html_aluno = renderizar_html_simulado(
        unicas,
        meta,
        versao_professor=False,
        cache_dir=cache_dir,
        sheets_client=sheets_client,
        downloader=downloader,
    )
    html_prof = renderizar_html_simulado(
        unicas,
        meta,
        versao_professor=True,
        cache_dir=cache_dir,
        sheets_client=sheets_client,
        downloader=downloader,
    )

    path_html_aluno = out_dir / f"{prefixo_arquivo}_aluno.html"
    path_html_prof = out_dir / f"{prefixo_arquivo}_professor.html"
    path_html_aluno.write_text(html_aluno, encoding="utf-8")
    path_html_prof.write_text(html_prof, encoding="utf-8")

    resultados: dict[str, Path] = {
        "html_aluno": path_html_aluno,
        "html_professor": path_html_prof,
    }

    path_pdf_aluno = out_dir / f"{prefixo_arquivo}_aluno.pdf"
    path_pdf_prof = out_dir / f"{prefixo_arquivo}_professor.pdf"

    if WeasyHTML is not None:
        WeasyHTML(string=html_aluno).write_pdf(str(path_pdf_aluno))
        WeasyHTML(string=html_prof).write_pdf(str(path_pdf_prof))
        resultados["pdf_aluno"] = path_pdf_aluno
        resultados["pdf_professor"] = path_pdf_prof
    else:
        logger.warning(
            "WeasyPrint não disponível neste ambiente; arquivos HTML foram salvos em %s.",
            out_dir,
        )

    return resultados
