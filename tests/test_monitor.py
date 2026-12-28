"""Testes unitários do orquestrador (src/monitor.py) e regeneração condicional."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from unittest.mock import MagicMock

import requests

from src.dedupe import DedupeConfig, sha256_bytes
from src.monitor import (
    MonitorPipeline,
    calcular_fingerprint_questoes,
    simulado_precisa_regenerar,
)
from tests.test_parser import _gerar_pdf_sintetico_saeb


def test_simulado_so_regenera_quando_ha_mudanca_real_nos_descritores() -> None:
    q1 = {
        "id_questao": "Q-1",
        "disciplina": "Matemática",
        "ano_etapa": "9º ano",
        "sistema": "SAEB",
        "descritor": "MT-9-D18",
        "enunciado": "Calcule 2 + 3",
        "alt_a": "4", "alt_b": "5", "alt_c": "6", "alt_d": "7",
        "gabarito": "B",
        "hash_canonico": "h1",
        "status_revisao": "Aprovada",
    }
    q2_outro_desc = {
        "id_questao": "Q-2",
        "disciplina": "Matemática",
        "ano_etapa": "9º ano",
        "sistema": "SAEB",
        "descritor": "MT-9-D36",
        "enunciado": "Analise a tabela",
        "alt_a": "A", "alt_b": "B", "alt_c": "C", "alt_d": "D",
        "gabarito": "A",
        "hash_canonico": "h2",
        "status_revisao": "Aprovada",
    }
    q3_mesmo_desc = {
        "id_questao": "Q-3",
        "disciplina": "Matemática",
        "ano_etapa": "9º ano",
        "sistema": "SAEB",
        "descritor": "MT-9-D18",
        "enunciado": "Calcule 10 - 4",
        "alt_a": "5", "alt_b": "6", "alt_c": "7", "alt_d": "8",
        "gabarito": "B",
        "hash_canonico": "h3",
        "status_revisao": "Aprovada",
    }

    fp_inicial = calcular_fingerprint_questoes([q1])
    sim_auto = {
        "id_simulado": "SIM-01",
        "disciplina": "Matemática",
        "ano_etapa": "9º ano",
        "sistema": "SAEB/SAEPE",
        "descritores_json": json.dumps(["MT-9-D18"]),
        "quantidade_questoes": 20,
        "atualizacao_automatica": "SIM",
        "fingerprint_questoes": fp_inicial,
    }

    # 1. Sem alteração -> NÃO regenera
    mudou, _, _ = simulado_precisa_regenerar(sim_auto, [q1], DedupeConfig())
    assert mudou is False

    # 2. Nova questão em descritor NÃO selecionado (MT-9-D36) -> NÃO regenera
    mudou, _, _ = simulado_precisa_regenerar(sim_auto, [q1, q2_outro_desc], DedupeConfig())
    assert mudou is False

    # 3. Nova questão aprovada em descritor selecionado (MT-9-D18) -> REGENERA!
    mudou, novo_fp, selecionadas = simulado_precisa_regenerar(
        sim_auto, [q1, q2_outro_desc, q3_mesmo_desc], DedupeConfig()
    )
    assert mudou is True
    assert novo_fp != fp_inicial
    assert len(selecionadas) == 2

    # 4. atualizacao_automatica == "NAO" -> nunca regenera
    sim_manual = dict(sim_auto, atualizacao_automatica="NAO")
    mudou_manual, _, _ = simulado_precisa_regenerar(
        sim_manual, [q1, q3_mesmo_desc], DedupeConfig()
    )
    assert mudou_manual is False


def test_monitor_camada1_e_leitura_entrada_pdfs_drive() -> None:
    pdf_bytes = _gerar_pdf_sintetico_saeb()
    sha_pdf = sha256_bytes(pdf_bytes)

    mock_client = MagicMock()
    mock_client.configurado = True
    mock_client.listar_hashes_existentes.return_value = {
        "hashes_pdf": [],
        "questoes_indice": [],
    }
    mock_client.listar_fontes_descobertas.return_value = []
    # Dois arquivos idênticos na pasta Entrada_PDFs do Drive: o 1º processa, o 2º cai na Camada 1!
    mock_client.listar_entrada_pdfs.return_value = [
        {"file_id": "f1", "nome": "prova_original.pdf"},
        {"file_id": "f2", "nome": "copia_identica.pdf"},
    ]
    mock_client.baixar_arquivo_drive.side_effect = [
        ("prova_original.pdf", pdf_bytes),
        ("copia_identica.pdf", pdf_bytes),
    ]
    mock_client.upload_recorte_png.return_value = "https://drive.google.com/uc?export=view&id=img1"
    mock_client.upsert_questoes.return_value = {"ok": True, "inseridas": 1, "duplicatas_bloqueadas_c4": 0}
    mock_client.listar_simulados.return_value = []
    mock_client.listar_questoes.return_value = []

    mock_discoverer = MagicMock()
    mock_discoverer.executar_descoberta.return_value = []

    pipeline = MonitorPipeline(
        client=mock_client,
        discoverer=mock_discoverer,
        warles_piloto_ativo=False,
    )
    resumo = pipeline.executar(origem="manual", dry_run=False)

    assert resumo.pdfs_processados == 1
    assert resumo.pdfs_duplicados_c1 == 1
    assert resumo.questoes_novas == 1
    assert resumo.erros == 0
    assert mock_client.mover_pdf_processado.call_count == 2
    assert mock_client.registrar_log.call_count == 1
    assert sha_pdf == mock_client.upsert_questoes.call_args[0][0][0]["sha256_pdf_origem"]


def test_monitor_piloto_warles_circuit_breaker_apos_3_falhas_conexao(
    tmp_path: Path, caplog
) -> None:
    lote_path = tmp_path / "warles_lote_teste.json"
    lote_path.write_text(
        json.dumps(
            {
                "simulados": [
                    {
                        "titulo": f"Simulado {i} (9º Ano - Matemática)",
                        "url_post": "https://profwarles.blogspot.com/2012/07/simulados.html",
                        "url_download": f"https://blogdoprofwarles.com/Simulado/Mat/9°Ano-EF/sim{i}.docx",
                        "disciplina": "Matemática",
                        "ano_etapa": "9º ano",
                        "sistema": "SAEB",
                        "ativo": True,
                    }
                    for i in range(1, 6)
                ]
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    mock_client = MagicMock()
    mock_client.configurado = True
    mock_client.listar_hashes_existentes.return_value = {
        "hashes_pdf": [],
        "questoes_indice": [],
    }
    mock_client.listar_fontes_descobertas.return_value = []
    mock_client.listar_entrada_pdfs.return_value = []
    mock_client.listar_simulados.return_value = []
    mock_client.listar_questoes.return_value = []

    mock_discoverer = MagicMock()
    mock_discoverer.executar_descoberta.return_value = []

    mock_session = MagicMock()
    mock_session.get.side_effect = [
        requests.exceptions.ConnectionError(
            "HTTPSConnectionPool(host='blogdoprofwarles.com', port=443): "
            "NewConnectionError: [Errno 101] Network is unreachable"
        ),
        requests.exceptions.Timeout("connect timed out"),
        requests.exceptions.ConnectionError("[Errno 101] Network is unreachable"),
        requests.exceptions.ConnectionError("não deveria ser tentado #4"),
        requests.exceptions.ConnectionError("não deveria ser tentado #5"),
    ]

    pipeline = MonitorPipeline(
        client=mock_client,
        discoverer=mock_discoverer,
        session=mock_session,
        warles_piloto_path=lote_path,
        warles_piloto_ativo=True,
    )
    pipeline.max_warles_docx_por_rodada = 5

    with caplog.at_level(logging.WARNING):
        resumo = pipeline.executar(origem="manual", dry_run=False)

    assert mock_session.get.call_count == 3
    assert resumo.erros == 3
    assert any(
        rec.levelno == logging.WARNING and "circuit breaker" in rec.message.lower()
        for rec in caplog.records
    )
    assert any(
        e.startswith("warles_circuit_breaker:")
        for e in resumo.detalhes.get("erros_lista", [])
    )
    assert mock_client.registrar_log.call_count == 1
