"""CLI e rotina de geração/regeneração de simulados (PDF, DOCX e PPTX).

Chamado tanto pelo workflow `.github/workflows/gerar_simulado.yml` (acionado pelo PWA ou
manualmente) quanto por `src/monitor.py` quando houver mudança real nos descritores de um
simulado com `atualizacao_automatica = "SIM"`.
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import uuid
from pathlib import Path
from typing import Any

from src.dedupe import DedupeConfig
from src.generators.common import SimuladoMetadata
from src.generators.docx_gen import gerar_docx
from src.generators.pdf_gen import gerar_pdfs
from src.generators.pptx_gen import gerar_pptx
from src.monitor import calcular_fingerprint_questoes, filtrar_questoes_para_simulado
from src.sheets_client import AppsScriptClient

logger = logging.getLogger(__name__)

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_SETTINGS_PATH = ROOT_DIR / "config" / "settings.json"


def _slug(texto: str) -> str:
    limpo = re.sub(r"[^a-zA-Z0-9_-]+", "_", (texto or "simulado").strip())
    return limpo.strip("_")[:60] or "simulado"


def gerar_pacote_simulado(
    questoes: list[dict[str, Any]],
    meta: SimuladoMetadata,
    formatos: list[str],
    diretorio_saida: Path | str,
    id_simulado: str | None = None,
    dedupe_cfg: DedupeConfig | None = None,
    sheets_client: Any | None = None,
    downloader: Any | None = None,
) -> dict[str, Path]:
    """Gera os formatos solicitados (PDF, DOCX, PPTX) aplicando dedupe_selecao()."""
    sim_id = id_simulado or f"SIM-{uuid.uuid4().hex[:8].upper()}"
    prefixo = f"{sim_id}_{_slug(meta.titulo)}"
    out_dir = Path(diretorio_saida) / sim_id
    out_dir.mkdir(parents=True, exist_ok=True)

    fmt_set = {f.strip().upper() for f in formatos if f.strip()}
    gerados: dict[str, Path] = {}

    if "PDF" in fmt_set:
        pdfs = gerar_pdfs(
            questoes,
            meta,
            out_dir,
            prefixo_arquivo=prefixo,
            dedupe_cfg=dedupe_cfg,
            sheets_client=sheets_client,
            downloader=downloader,
        )
        gerados.update(pdfs)

    if "DOCX" in fmt_set:
        gerados["docx"] = gerar_docx(
            questoes,
            meta,
            out_dir / f"{prefixo}.docx",
            dedupe_cfg=dedupe_cfg,
            sheets_client=sheets_client,
            downloader=downloader,
        )

    if "PPTX" in fmt_set:
        gerados["pptx"] = gerar_pptx(
            questoes,
            meta,
            out_dir / f"{prefixo}.pptx",
            dedupe_cfg=dedupe_cfg,
            sheets_client=sheets_client,
            downloader=downloader,
        )

    return gerados


def regenerar_simulado_existente(
    simulado: dict[str, Any],
    questoes: list[dict[str, Any]],
    novo_fingerprint: str,
    client: AppsScriptClient,
    diretorio_saida: Path | str = ROOT_DIR / "output" / "simulados",
) -> dict[str, Any]:
    """Regenera um simulado automático existente, sobe arquivos no Drive e atualiza a planilha."""
    raw_desc = simulado.get("descritores_json", "[]")
    descritores = json.loads(raw_desc) if isinstance(raw_desc, str) else list(raw_desc or [])
    formatos = str(simulado.get("formatos", "PDF,DOCX,PPTX")).split(",")
    id_sim = str(simulado.get("id_simulado", "") or f"SIM-{uuid.uuid4().hex[:8].upper()}")

    meta = SimuladoMetadata(
        titulo=str(simulado.get("titulo", "Simulado SAEB/SAEPE")),
        disciplina=str(simulado.get("disciplina", "")),
        ano_etapa=str(simulado.get("ano_etapa", "")),
        sistema=str(simulado.get("sistema", "SAEB/SAEPE")),
        descritores=descritores,
    )

    arquivos = gerar_pacote_simulado(
        questoes=questoes,
        meta=meta,
        formatos=formatos,
        diretorio_saida=diretorio_saida,
        id_simulado=id_sim,
        dedupe_cfg=DedupeConfig.from_settings(DEFAULT_SETTINGS_PATH),
        sheets_client=client,
    )

    urls: dict[str, str] = {}
    if client.configurado:
        mime_map = {
            "pdf_aluno": "application/pdf",
            "pdf_professor": "application/pdf",
            "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        }
        for chave, mime in mime_map.items():
            if chave in arquivos and arquivos[chave].exists():
                urls[chave] = client.upload_simulado(arquivos[chave], mime)

    registro = {
        "id_simulado": id_sim,
        "titulo": meta.titulo,
        "disciplina": meta.disciplina,
        "ano_etapa": meta.ano_etapa,
        "sistema": meta.sistema,
        "descritores": descritores,
        "quantidade_questoes": len(questoes),
        "formatos": ",".join(f.strip().upper() for f in formatos if f.strip()),
        "atualizacao_automatica": str(simulado.get("atualizacao_automatica", "SIM")).upper(),
        "fingerprint_questoes": novo_fingerprint,
        "ids_questoes": [q.get("id_questao", "") for q in questoes],
        "url_pdf_aluno": urls.get("pdf_aluno", ""),
        "url_pdf_professor": urls.get("pdf_professor", ""),
        "url_docx": urls.get("docx", ""),
        "url_pptx": urls.get("pptx", ""),
        "status": "Atualizado",
    }
    if client.configurado:
        client.registrar_simulado(registro)
    return registro


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    ap = argparse.ArgumentParser(description="Gerador de simulados Banco_Simulados_SAEB_SAEPE")
    ap.add_argument("--titulo", required=True)
    ap.add_argument("--disciplina", default="")
    ap.add_argument("--ano-etapa", default="")
    ap.add_argument("--sistema", default="SAEB/SAEPE")
    ap.add_argument("--descritores", default="", help="Lista separada por vírgula (ex.: MT-9-D18,MT-9-D28)")
    ap.add_argument("--quantidade", type=int, default=20)
    ap.add_argument("--formatos", default="PDF,DOCX,PPTX")
    ap.add_argument("--atualizacao-automatica", default="NAO", choices=["SIM", "NAO"])
    ap.add_argument("--cabecalho", default="")
    ap.add_argument("--saida", default=str(ROOT_DIR / "output" / "simulados"))
    args = ap.parse_args()

    descritores = [d.strip() for d in args.descritores.split(",") if d.strip()]
    formatos = [f.strip().upper() for f in args.formatos.split(",") if f.strip()]
    dedupe_cfg = DedupeConfig.from_settings(DEFAULT_SETTINGS_PATH)

    client = AppsScriptClient()
    todas_questoes = client.listar_questoes(status_revisao="Aprovada")
    selecionadas = filtrar_questoes_para_simulado(
        todas_questoes=todas_questoes,
        descritores=descritores,
        disciplina=args.disciplina,
        ano_etapa=args.ano_etapa,
        sistema=args.sistema,
        apenas_aprovadas=True,
        dedupe_cfg=dedupe_cfg,
    )[: args.quantidade]

    if not selecionadas:
        raise SystemExit("Nenhuma questão aprovada encontrada para os filtros informados.")

    id_sim = f"SIM-{uuid.uuid4().hex[:8].upper()}"
    fp = calcular_fingerprint_questoes(selecionadas)
    sim_dict = {
        "id_simulado": id_sim,
        "titulo": args.titulo,
        "disciplina": args.disciplina,
        "ano_etapa": args.ano_etapa,
        "sistema": args.sistema,
        "descritores_json": json.dumps(descritores, ensure_ascii=False),
        "formatos": ",".join(formatos),
        "atualizacao_automatica": args.atualizacao_automatica,
    }

    if args.cabecalho:
        meta = SimuladoMetadata(
            titulo=args.titulo,
            disciplina=args.disciplina,
            ano_etapa=args.ano_etapa,
            sistema=args.sistema,
            descritores=descritores,
            cabecalho_png=args.cabecalho,
        )
        gerar_pacote_simulado(
            selecionadas,
            meta,
            formatos,
            args.saida,
            id_sim,
            dedupe_cfg,
            sheets_client=client,
        )
    else:
        regenerar_simulado_existente(sim_dict, selecionadas, fp, client, diretorio_saida=args.saida)

    logger.info("Simulado %s gerado com %d questões.", id_sim, len(selecionadas))


if __name__ == "__main__":
    main()
