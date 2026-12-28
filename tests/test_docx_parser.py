"""Testes unitários do piloto de importação .docx do Prof. Warles (src/docx_parser.py)."""

from __future__ import annotations

import io
import json
import logging
import zipfile
from pathlib import Path
from unittest.mock import MagicMock

import requests
from PIL import Image

from src.docx_parser import (
    DEFAULT_WARLES_GABARITOS_PATH,
    DocxWarlesParser,
    carregar_gabarito_local_warles,
    extrair_gabarito_html_warles,
    extrair_numeros_questoes_compartilhadas,
    obter_gabarito_warles,
)
from src.monitor import MonitorPipeline


def _gerar_imagem_bytes(formato: str, cor: tuple[int, int, int] = (20, 90, 180)) -> bytes:
    img = Image.new("RGB", (64, 48), color=cor)
    buf = io.BytesIO()
    img.save(buf, format=formato)
    return buf.getvalue()


def _montar_docx_warles_sintetico(
    *,
    cabecalho_extra: str = "",
    descritor_celula_q1: str = "D",
    descritor_celula_q2: str = "D",
) -> bytes:
    """Cria .docx mínimo em memória com o padrão real do Blog do Prof. Warles:
    - Cabeçalho ESCOLA/Prof./Nome + logo (rId1 -> image1.png) que deve ser ignorado;
    - Texto-base compartilhado para questões 01 e 02 com imagem PNG (rId2 -> image2.png);
    - Questão 01 em tabela ('D' / 'Questão' / '0' + '1' em runs separados) com alternativas inline;
    - Questão 02 em tabela ('D' / 'Questão' / '02') com imagem JPEG (rId3 -> image3.jpeg).
    """
    rels_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.png"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image3.jpeg"/>
    </Relationships>
    """

    def _bloco_img(rid: str) -> str:
        return (
            f'<w:p><w:r><w:drawing>'
            f'<a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            f'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="{rid}"/>'
            f'</w:drawing></w:r></w:p>'
        )

    cab_xml = f"<w:p><w:r><w:t>{cabecalho_extra}</w:t></w:r></w:p>" if cabecalho_extra else ""

    document_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>ESCOLA: ________________________</w:t></w:r></w:p>
        <w:p><w:r><w:t>Prof.: _________________________</w:t></w:r></w:p>
        <w:p><w:r><w:t>Nome: __________________________</w:t></w:r></w:p>
        {_bloco_img("rId1")}
        {cab_xml}

        <w:p><w:r><w:t>Leia o texto abaixo e responda as questões 01 e 02.</w:t></w:r></w:p>
        <w:p><w:r><w:t>Os peixes descansam reduzindo o metabolismo durante a noite.</w:t></w:r></w:p>
        {_bloco_img("rId2")}

        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>{descritor_celula_q1}</w:t></w:r></w:p></w:tc>
            <w:tc>
              <w:p><w:r><w:t>Questão</w:t></w:r></w:p>
              <w:p><w:r><w:t>0</w:t></w:r><w:r><w:t>1</w:t></w:r></w:p>
            </w:tc>
          </w:tr>
        </w:tbl>
        <w:p><w:r><w:t>Qual ponto da reta representa a fração 3/5?</w:t></w:r></w:p>
        <w:p><w:r><w:t>A) P.    B) Q.    C) R.    D) S.</w:t></w:r></w:p>

        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>{descritor_celula_q2}</w:t></w:r></w:p></w:tc>
            <w:tc>
              <w:p><w:r><w:t>Questão</w:t></w:r></w:p>
              <w:p><w:r><w:t>02</w:t></w:r></w:p>
            </w:tc>
          </w:tr>
        </w:tbl>
        <w:p><w:r><w:t>De acordo com o texto e a tirinha abaixo, o assunto principal é</w:t></w:r></w:p>
        {_bloco_img("rId3")}
        <w:p><w:r><w:t>A) o funcionamento dos oceanos.</w:t></w:r></w:p>
        <w:p><w:r><w:t>B) o modo como os peixes descansam.</w:t></w:r></w:p>
        <w:p><w:r><w:t>C) a pesca esportiva.</w:t></w:r></w:p>
        <w:p><w:r><w:t>D) a poluição marinha.</w:t></w:r></w:p>
      </w:body>
    </w:document>
    """

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", document_xml.encode("utf-8"))
        zf.writestr("word/_rels/document.xml.rels", rels_xml.encode("utf-8"))
        zf.writestr("word/media/image1.png", _gerar_imagem_bytes("PNG", (200, 200, 200)))
        zf.writestr("word/media/image2.png", _gerar_imagem_bytes("PNG", (10, 120, 40)))
        zf.writestr("word/media/image3.jpeg", _gerar_imagem_bytes("JPEG", (180, 40, 20)))
    return buf.getvalue()


def test_docx_parser_extrai_questoes_texto_base_inline_e_converte_jpeg_para_png(tmp_path: Path) -> None:
    assert extrair_numeros_questoes_compartilhadas("01, 02 e 03") == [1, 2, 3]
    assert extrair_numeros_questoes_compartilhadas("05 a 07") == [5, 6, 7]

    docx_bytes = _montar_docx_warles_sintetico(descritor_celula_q1="D18", descritor_celula_q2="D")
    parser = DocxWarlesParser()
    questoes = parser.extrair_de_bytes(
        docx_bytes=docx_bytes,
        fonte_principal="https://blogdoprofwarles.com/Simulado/Port/9ºAno-EF/1ªA.D-2026-(9ºAno-Port-E.F)-(BPWarles).docx",
        diretorio_recortes=tmp_path,
        gabarito_mapa={1: "C", 2: "B"},
        disciplina_padrao="Língua Portuguesa",
        ano_padrao="9º ano",
    )

    assert len(questoes) == 2

    q1, q2 = questoes[0], questoes[1]
    # Questão 01: tabela com runs fragmentados "0"+"1", alternativas inline, texto-base anexado, descritor D18
    assert q1.numero_origem == 1
    assert "Os peixes descansam" in q1.enunciado
    assert "fração 3/5" in q1.enunciado
    assert q1.alternativas == {"A": "P.", "B": "Q.", "C": "R.", "D": "S."}
    assert q1.gabarito == "C"
    assert q1.descritor == "D18"
    assert q1.status_revisao == "Pendente Revisão"
    assert q1.tem_imagem is True
    assert Path(q1.caminho_recorte_png).read_bytes().startswith(b"\x89PNG\r\n\x1a\n")

    # Questão 02: célula "D" vazia NÃO inventa descritor; imagem JPEG + imagem texto-base viram PNG válido
    assert q2.numero_origem == 2
    assert q2.descritor == ""
    assert q2.gabarito == "B"
    assert "Os peixes descansam" in q2.enunciado
    assert len(q2.alternativas) == 4
    assert q2.tem_imagem is True
    png_q2 = Path(q2.caminho_recorte_png)
    assert png_q2.exists()
    assert png_q2.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(png_q2) as img_q2:
        assert img_q2.format == "PNG"
        assert img_q2.mode == "RGB"
        # Compôs verticalmente a imagem do texto-base (48px) + a imagem JPEG da Q2 (48px) + 12px margem
        assert img_q2.height == 48 + 48 + 12


def test_pareamento_gabarito_tooltip_html_com_multiplos_simulados() -> None:
    html_pagina = """
    <html><body>
      <table>
        <tr>
          <td>Simulado 01</td>
          <td><a class="myButton" href=" https://blogdoprofwarles.com/Simulado/Mat/9°Ano-EF/Simulado01.docx ">Download</a></td>
          <td><a class="gabari">Gabarito<span class="tooltiptext">Gabarito: Simulado 01 <br>
            (01): A &nbsp; (02): B &nbsp; (03): C</span></a></td>
        </tr>
        <tr>
          <td>1ª A.D. - 2026</td>
          <td><a class="myButton" href=" https://blogdoprofwarles.com/Simulado/Mat/9°Ano-EF/1ªA.D-2026-(9ºAno-Mat-E.F)-(BPWarles).docx ">Download</a></td>
          <td><a class="gabari">Gabarito<span class="tooltiptext">Gabarito: 1ª A.D. - 2026 <br>
            (01): C &nbsp;&nbsp; (02): A &nbsp;&nbsp; (03): B &nbsp;&nbsp; (12): D</span></a></td>
        </tr>
      </table>
    </body></html>
    """
    gab_sim2 = extrair_gabarito_html_warles(
        html_pagina,
        "https://blogdoprofwarles.com/Simulado/Mat/9°Ano-EF/1ªA.D-2026-(9ºAno-Mat-E.F)-(BPWarles).docx",
    )
    assert gab_sim2 == {1: "C", 2: "A", 3: "B", 12: "D"}

    gab_sim1 = extrair_gabarito_html_warles(
        html_pagina,
        "https://blogdoprofwarles.com/Simulado/Mat/9°Ano-EF/Simulado01.docx",
    )
    assert gab_sim1 == {1: "A", 2: "B", 3: "C"}


def test_docx_parser_rejeita_ensino_medio_e_edital_sem_gerar_png(tmp_path: Path) -> None:
    parser = DocxWarlesParser()

    # 1. URL de Ensino Médio (3ª série EM)
    docx_valido = _montar_docx_warles_sintetico()
    q_url_em = parser.extrair_de_bytes(
        docx_bytes=docx_valido,
        fonte_principal="https://blogdoprofwarles.com/Simulado/Mat/3ªserie-EM/Simulado-3a-serie-EM.docx",
        diretorio_recortes=tmp_path,
        titulo_post="3ª Série EM - Matemática",
    )
    assert q_url_em == []
    assert list(tmp_path.glob("*.png")) == []

    # 2. Conteúdo de Ensino Médio dentro do DOCX
    docx_texto_em = _montar_docx_warles_sintetico(cabecalho_extra="SIMULADO SAEB 3ª SÉRIE DO ENSINO MÉDIO")
    q_txt_em = parser.extrair_de_bytes(
        docx_bytes=docx_texto_em,
        fonte_principal="https://blogdoprofwarles.com/Simulado/Mat/simulado.docx",
        diretorio_recortes=tmp_path,
    )
    assert q_txt_em == []
    assert list(tmp_path.glob("*.png")) == []

    # 3. Conteúdo administrativo (Lei 14.133) dentro do DOCX
    docx_edital = _montar_docx_warles_sintetico(
        cabecalho_extra="TERMO DE REFERÊNCIA - LEI Nº 14.133/2021 - CNDT"
    )
    q_edital = parser.extrair_de_bytes(
        docx_bytes=docx_edital,
        fonte_principal="https://portal.educacao.pe.gov.br/doc.docx",
        diretorio_recortes=tmp_path,
    )
    assert q_edital == []
    assert list(tmp_path.glob("*.png")) == []

    # 4. 5º ano (Anos Iniciais) e outras disciplinas (Ciências/História/Geografia) bloqueados
    q_5ano = parser.extrair_de_bytes(
        docx_bytes=docx_valido,
        fonte_principal="https://blogdoprofwarles.com/Simulado/Port/5ºAno-EF/1ªP.D-2026-(5ºAno-Port-E.F)-(BPWarles).docx",
        diretorio_recortes=tmp_path,
        ano_padrao="5º ano",
        disciplina_padrao="Língua Portuguesa",
    )
    assert q_5ano == []

    q_ciencias = parser.extrair_de_bytes(
        docx_bytes=docx_valido,
        fonte_principal="https://blogdoprofwarles.com/Simulado/Ciencias/9ºAno-EF/simulado-ciencias.docx",
        diretorio_recortes=tmp_path,
        ano_padrao="9º ano",
        disciplina_padrao="Ciências",
    )
    assert q_ciencias == []
    assert list(tmp_path.glob("*.png")) == []


def test_gabarito_local_json_sem_blogger_e_fallback_resiliente_em_http_429(caplog) -> None:
    url_9ano_lp = "https://blogdoprofwarles.com/Simulado/Port/9ºAno-EF/1ªA.D-2026-(9ºAno-Port-E.F)-(BPWarles).docx"

    # 1. Carrega direto de config/warles_gabaritos.json sem chamar HTTP ao Blogger
    http_mock = MagicMock()
    gab_local = obter_gabarito_warles(
        url_download=url_9ano_lp,
        url_post="https://profwarles.blogspot.com/2013/08/simulados-preparatorio-para-saebprova.html",
        gabaritos_path=DEFAULT_WARLES_GABARITOS_PATH,
        http_get=http_mock,
    )
    assert len(gab_local) == 12
    assert gab_local[1] == "C"
    assert http_mock.call_count == 0

    # Confirma que os 3 simulados de warles_piloto.json possuem gabarito no JSON local
    root = Path(__file__).resolve().parent.parent
    piloto = json.loads((root / "config" / "warles_piloto.json").read_text(encoding="utf-8"))["simulados"]
    for item in piloto:
        g = carregar_gabarito_local_warles(item["url_download"], DEFAULT_WARLES_GABARITOS_PATH)
        assert len(g) == 12

    # 2. URL fora do JSON local com Blogger retornando HTTP 429 -> registra warning e retorna {} sem abortar
    resp_429 = MagicMock()
    resp_429.status_code = 429

    def _erro_429(_url):
        raise requests.exceptions.HTTPError("429 Client Error: Too Many Requests", response=resp_429)

    with caplog.at_level(logging.WARNING, logger="src.docx_parser"):
        gab_fallback = obter_gabarito_warles(
            url_download="https://blogdoprofwarles.com/Simulado/Mat/7ºAno-EF/OutroSimulado.docx",
            url_post="https://profwarles.blogspot.com/2016/09/7-ano-matematica-simulados.html",
            gabaritos_path=DEFAULT_WARLES_GABARITOS_PATH,
            http_get=_erro_429,
        )
    assert gab_fallback == {}
    assert any("429" in r.message and r.levelno == logging.WARNING for r in caplog.records)


def test_piloto_warles_config_e_deduplicacao_em_duas_execucoes(tmp_path: Path) -> None:
    root = Path(__file__).resolve().parent.parent
    piloto_cfg = json.loads((root / "config" / "warles_piloto.json").read_text(encoding="utf-8"))
    simulados = piloto_cfg["simulados"]
    assert len(simulados) == 3
    assert all(s["ano_etapa"] in {"6º ano", "7º ano", "8º ano", "9º ano"} for s in simulados)
    assert all(s["disciplina"] in {"Matemática", "Língua Portuguesa"} for s in simulados)

    # Testa 2 rodadas consecutivas com gabarito vindo de config/warles_gabaritos.json (sem Blogger)
    docx_bytes = _montar_docx_warles_sintetico()
    url_dl = "https://blogdoprofwarles.com/Simulado/Port/9ºAno-EF/1ªA.D-2026-(9ºAno-Port-E.F)-(BPWarles).docx"
    url_post = "https://profwarles.blogspot.com/2013/08/simulados-preparatorio-para-saebprova.html"
    piloto_tmp = tmp_path / "warles_piloto_tmp.json"
    piloto_tmp.write_text(
        json.dumps(
            {
                "simulados": [
                    {
                        "titulo": "1ª A.D - 2026 (9º Ano - Língua Portuguesa)",
                        "url_post": url_post,
                        "url_download": url_dl,
                        "disciplina": "Língua Portuguesa",
                        "ano_etapa": "9º ano",
                        "sistema": "SAEB",
                        "ativo": True,
                    }
                ]
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    urls_chamadas: list[str] = []

    def _fake_get(url, **kwargs):
        urls_chamadas.append(url)
        resp = MagicMock()
        resp.status_code = 200
        resp.raise_for_status.return_value = None
        resp.iter_content.return_value = [docx_bytes]
        resp.content = docx_bytes
        return resp

    session = MagicMock()
    session.headers = {}
    session.get.side_effect = _fake_get

    hashes_salvos: list[str] = []
    questoes_salvas: list[dict] = []

    mock_client = MagicMock()
    mock_client.configurado = True
    mock_client.listar_hashes_existentes.side_effect = lambda: {
        "hashes_pdf": list(hashes_salvos),
        "questoes_indice": list(questoes_salvas),
    }
    mock_client.listar_fontes_descobertas.return_value = []
    mock_client.listar_entrada_pdfs.return_value = []
    mock_client.listar_simulados.return_value = []
    mock_client.listar_questoes.return_value = []
    mock_client.upload_recorte_png.return_value = "https://drive.google.com/uc?export=view&id=png1"

    def _fake_upsert(lote, origem="manual"):
        for q in lote:
            hashes_salvos.append(q["sha256_pdf_origem"])
            questoes_salvas.append(q)
        return {"ok": True, "inseridas": len(lote), "duplicatas_bloqueadas_c4": 0}

    mock_client.upsert_questoes.side_effect = _fake_upsert

    mock_discoverer = MagicMock()
    mock_discoverer.executar_descoberta.return_value = []

    pipeline = MonitorPipeline(
        client=mock_client,
        discoverer=mock_discoverer,
        session=session,
        warles_piloto_path=piloto_tmp,
        warles_gabaritos_path=DEFAULT_WARLES_GABARITOS_PATH,
        warles_piloto_ativo=True,
    )

    # Rodada 1: importa as 2 questões usando gabarito do JSON local (0 chamadas ao Blogger!)
    r1 = pipeline.executar(origem="manual", dry_run=False)
    assert r1.erros == 0
    assert r1.questoes_novas == 2
    assert r1.pdfs_duplicados_c1 == 0
    assert not any("profwarles.blogspot.com" in u for u in urls_chamadas)
    assert {q["gabarito"] for q in questoes_salvas} == {"C", "B"}
    assert all(q["status_revisao"] == "Pendente Revisão" for q in questoes_salvas)

    # Rodada 2: mesmo DOCX -> Camada 1 bloqueia e NÃO duplica nenhuma questão
    r2 = pipeline.executar(origem="manual", dry_run=False)
    assert r2.erros == 0
    assert r2.questoes_novas == 0
    assert r2.pdfs_duplicados_c1 == 1
    assert len(questoes_salvas) == 2


def test_docx_parser_preserva_sinais_negativos_em_linha_e_inline() -> None:
    """Regressão: sinais negativos ('-', '–', '−') nunca podem ser consumidos pela regex de alternativas."""
    from src.docx_parser import _separar_enunciado_e_alternativas_maiusculas

    # 1. Alternativas por linha com formatos mistos
    res_linha = _separar_enunciado_e_alternativas_maiusculas(
        [
            "Qual é a temperatura registrada?",
            "A) –8 °C.",
            "B)-2 °C.",
            "(C) –161.",
            "D - –72.",
        ]
    )
    assert res_linha is not None
    _enun, alts = res_linha
    assert alts["A"] == "–8 °C."
    assert alts["B"] == "-2 °C."
    assert alts["C"] == "–161."
    assert alts["D"] == "–72."

    # 2. Alternativas inline com sinais negativos Unicode e ASCII
    res_inline = _separar_enunciado_e_alternativas_maiusculas(
        [
            "Observe a reta numérica e indique o valor do ponto J:",
            "A) –8 °C. B) -2 °C. C) 2 °C. D) −8 °C.",
        ]
    )
    assert res_inline is not None
    _enun2, alts2 = res_inline
    assert alts2 == {
        "A": "–8 °C.",
        "B": "-2 °C.",
        "C": "2 °C.",
        "D": "−8 °C.",
    }


def test_docx_parser_recupera_questao_q07_com_alternativas_em_imagem(tmp_path: Path) -> None:
    """Regressão Q07 (9º Mat): sem texto A–D no XML, mas com 2 imagens + gabarito conhecido."""
    rels_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId13" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image7.png"/>
      <Relationship Id="rId14" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image8.png"/>
    </Relationships>
    """
    doc_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Questão</w:t></w:r></w:p><w:p><w:r><w:t>0</w:t></w:r><w:r><w:t>7</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
        <w:p><w:r><w:t>Observe a reta numérica abaixo, que está dividida em partes iguais.</w:t></w:r></w:p>
        <w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rId13"/></w:drawing></w:r></w:p>
        <w:p><w:r><w:t>O ponto P representa a localização de qual fração nessa reta?</w:t></w:r></w:p>
        <w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rId14"/></w:drawing></w:r></w:p>
      </w:body>
    </w:document>
    """

    def _png(w: int, h: int, cor: tuple[int, int, int]) -> bytes:
        im = Image.new("RGB", (w, h), color=cor)
        b = io.BytesIO()
        im.save(b, format="PNG")
        return b.getvalue()

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))
        zf.writestr("word/_rels/document.xml.rels", rels_xml.encode("utf-8"))
        zf.writestr("word/media/image7.png", _png(80, 30, (20, 40, 120)))
        zf.writestr("word/media/image8.png", _png(80, 40, (120, 40, 20)))

    parser = DocxWarlesParser()
    qs = parser.extrair_de_bytes(
        docx_bytes=buf.getvalue(),
        fonte_principal="https://blogdoprofwarles.com/Simulado/Mat/9°Ano-EF/1ªA.D-2026-(9ºAno-Mat-E.F)-(BPWarles).docx",
        diretorio_recortes=tmp_path,
        gabarito_mapa={7: "D"},
        disciplina_padrao="Matemática",
        ano_padrao="9º ano",
    )
    assert len(qs) == 1
    q7 = qs[0]
    assert q7.numero_origem == 7
    assert q7.gabarito == "D"
    assert q7.alternativas == {
        "A": "(ver imagem)",
        "B": "(ver imagem)",
        "C": "(ver imagem)",
        "D": "(ver imagem)",
    }
    assert "alternativas_em_imagem" in q7.observacoes
    assert q7.tem_imagem is True
    with Image.open(q7.caminho_recorte_png) as img_comb:
        assert img_comb.format == "PNG"
        assert img_comb.height == 30 + 40 + 12


def test_descritor_por_descritor_e_lote1_gabaritos_sem_bom_e_grau_ordinal(tmp_path: Path) -> None:
    """Valida mapeamento de descritor de PorDescritor/ contra a matriz, Lote 1 e JSONs sem BOM."""
    root = Path(__file__).resolve().parent.parent

    # 1. JSONs em UTF-8 SEM BOM
    for nome_json in ("warles_lote1.json", "warles_gabaritos.json", "settings.json"):
        raw_bytes = (root / "config" / nome_json).read_bytes()
        assert not raw_bytes.startswith(b"\xef\xbb\xbf"), f"{nome_json} contém BOM UTF-8"

    # 2. Lote 1 tem 12 entradas inéditas (sem sobrepor as 3 do piloto) e todos têm 12 gabaritos
    piloto_urls = {
        s["url_download"]
        for s in json.loads((root / "config" / "warles_piloto.json").read_text(encoding="utf-8"))["simulados"]
    }
    lote1 = json.loads((root / "config" / "warles_lote1.json").read_text(encoding="utf-8"))["simulados"]
    assert len(lote1) == 12
    assert all(s["url_download"] not in piloto_urls for s in lote1)
    assert all(s["ano_etapa"] in {"6º ano", "7º ano", "8º ano", "9º ano"} for s in lote1)
    assert all(s["disciplina"] in {"Matemática", "Língua Portuguesa"} for s in lote1)

    for item in lote1:
        gab = carregar_gabarito_local_warles(item["url_download"], DEFAULT_WARLES_GABARITOS_PATH)
        assert len(gab) == 12
        # Também deve casar trocando ° por º (normalização resiliente de grau/ordinal)
        url_trocada = item["url_download"].replace("°", "º") if "°" in item["url_download"] else item["url_download"].replace("º", "°")
        gab_trocado = carregar_gabarito_local_warles(url_trocada, DEFAULT_WARLES_GABARITOS_PATH)
        assert gab_trocado == gab

    # 3. Extração de descritor a partir do nome de arquivo PorDescritor/ (9º ano mapeia para matriz; 8º fica vazio)
    docx_bytes = _montar_docx_warles_sintetico(descritor_celula_q1="D", descritor_celula_q2="D")
    parser = DocxWarlesParser()

    qs_mat9 = parser.extrair_de_bytes(
        docx_bytes=docx_bytes,
        fonte_principal="https://blogdoprofwarles.com/PorDescritor/Mat/9ºAno-EF/D1-(9ºANO-Mat)-(BPWarles).docx",
        diretorio_recortes=tmp_path,
        disciplina_padrao="Matemática",
        ano_padrao="9º ano",
    )
    assert len(qs_mat9) == 2
    assert all(q.descritor == "MT-9-D01" for q in qs_mat9)

    qs_lp9 = parser.extrair_de_bytes(
        docx_bytes=docx_bytes,
        fonte_principal="https://blogdoprofwarles.com/PorDescritor/Port/9ºAno-EF/D12-Port-9ºAno-(BPWarles).docx",
        diretorio_recortes=tmp_path,
        disciplina_padrao="Língua Portuguesa",
        ano_padrao="9º ano",
    )
    assert len(qs_lp9) == 2
    assert all(q.descritor == "LP-9-D12" for q in qs_lp9)

    # 8º ano sem entrada correspondente na matriz -> descritor permanece vazio (não inventa MT-9-D01)
    qs_mat8 = parser.extrair_de_bytes(
        docx_bytes=docx_bytes,
        fonte_principal="https://blogdoprofwarles.com/PorDescritor/Mat/8ºAno-EF/D1-(8ºANO-Mat)-(BPWarles).docx",
        diretorio_recortes=tmp_path,
        disciplina_padrao="Matemática",
        ano_padrao="8º ano",
    )
    assert len(qs_mat8) == 2
    assert all(q.descritor == "" for q in qs_mat8)

    # 4. MonitorPipeline carrega warles_lote6.json automaticamente com limite 31
    pipe = MonitorPipeline(client=MagicMock(), discoverer=MagicMock())
    assert pipe.max_warles_docx_por_rodada == 31
    assert len(pipe.warles_piloto_cfg.get("simulados", [])) == 31


def _montar_docx_sequencia_customizada(
    numeros: list[int],
    *,
    indices_com_imagem: set[int] | None = None,
    usar_cabecalho_paragrafo_2025: bool = False,
) -> bytes:
    """Monta .docx sintético com sequência arbitrária de numeração de questões e imagens distintas."""
    indices_img = indices_com_imagem or set()
    rels_linhas: list[str] = []
    media_arquivos: dict[str, bytes] = {}
    blocos_xml: list[str] = []

    for pos, num_rotulo in enumerate(numeros, start=1):
        if usar_cabecalho_paragrafo_2025:
            blocos_xml.append(
                f"<w:p><w:r><w:t>D19 Questão {num_rotulo:02d} –––––––––––––––––––◊</w:t></w:r></w:p>"
            )
        else:
            blocos_xml.append(
                f"""
                <w:tbl>
                  <w:tr>
                    <w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc>
                    <w:tc>
                      <w:p><w:r><w:t>Questão</w:t></w:r></w:p>
                      <w:p><w:r><w:t>{num_rotulo:02d}</w:t></w:r></w:p>
                    </w:tc>
                  </w:tr>
                </w:tbl>
                """
            )

        blocos_xml.append(
            f"<w:p><w:r><w:t>Enunciado exclusivo da posicao ordinal {pos} (rotulo {num_rotulo:02d}).</w:t></w:r></w:p>"
        )

        if pos in indices_img:
            rid = f"rId{pos}"
            nome_media = f"image{pos}.png"
            rels_linhas.append(
                f'<Relationship Id="{rid}" '
                f'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" '
                f'Target="media/{nome_media}"/>'
            )
            # Gera dimensões e cores distintas por posição para provar ausência de sobrescrita
            im = Image.new("RGB", (40 + pos * 4, 30 + pos * 2), color=((pos * 37) % 255, 80, 140))
            b_img = io.BytesIO()
            im.save(b_img, format="PNG")
            media_arquivos[f"word/media/{nome_media}"] = b_img.getvalue()
            blocos_xml.append(
                f'<w:p><w:r><w:drawing>'
                f'<a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                f'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="{rid}"/>'
                f'</w:drawing></w:r></w:p>'
            )

        blocos_xml.append(f"<w:p><w:r><w:t>A) Opção A da pos {pos}.</w:t></w:r></w:p>")
        blocos_xml.append(f"<w:p><w:r><w:t>B) Opção B da pos {pos}.</w:t></w:r></w:p>")
        blocos_xml.append(f"<w:p><w:r><w:t>C) Opção C da pos {pos}.</w:t></w:r></w:p>")
        blocos_xml.append(f"<w:p><w:r><w:t>D) Opção D da pos {pos}.</w:t></w:r></w:p>")

    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(rels_linhas)
        + "</Relationships>"
    )
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        "<w:body>"
        + "".join(blocos_xml)
        + "</w:body></w:document>"
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))
        zf.writestr("word/_rels/document.xml.rels", rels_xml.encode("utf-8"))
        for caminho_m, raw in media_arquivos.items():
            zf.writestr(caminho_m, raw)
    return buf.getvalue()


def test_numeracao_repetida_q06_gera_pngs_distintos_e_gabarito_q05(tmp_path: Path, caplog) -> None:
    """Regressão bd4db75eab9a: sequência [1,2,3,4,6,6,7..12] não sobrescreve PNG e pareia gab[05]."""
    seq = [1, 2, 3, 4, 6, 6, 7, 8, 9, 10, 11, 12]
    gabaritos = {
        1: "C", 2: "B", 3: "C", 4: "B", 5: "D", 6: "A",
        7: "D", 8: "A", 9: "C", 10: "B", 11: "D", 12: "B",
    }
    docx_bytes = _montar_docx_sequencia_customizada(seq, indices_com_imagem={5, 6})
    parser = DocxWarlesParser()

    with caplog.at_level(logging.WARNING, logger="src.docx_parser"):
        qs = parser.extrair_de_bytes(
            docx_bytes=docx_bytes,
            fonte_principal="https://blogdoprofwarles.com/Simulado/Mat/7°Ano-EF/1ªA.D-2026-(7ºAno-Mat-E.F)-(BPWarles).docx",
            diretorio_recortes=tmp_path,
            gabarito_mapa=gabaritos,
            disciplina_padrao="Matemática",
            ano_padrao="7º ano",
        )

    assert len(qs) == 12
    q5, q6 = qs[4], qs[5]
    # 5ª questão (rotulada 06 no XML) recebe gabarito da 05 ('D') e 6ª questão recebe 'A'
    assert q5.numero_origem == 5
    assert q5.gabarito == "D"
    assert q6.numero_origem == 6
    assert q6.gabarito == "A"
    # PNGs distintos em disco e com bytes diferentes (sem sobrescrita!)
    assert q5.caminho_recorte_png != q6.caminho_recorte_png
    assert Path(q5.caminho_recorte_png).exists()
    assert Path(q6.caminho_recorte_png).exists()
    assert Path(q5.caminho_recorte_png).read_bytes() != Path(q6.caminho_recorte_png).read_bytes()
    assert any(
        r.levelno == logging.WARNING and "numeração" in r.message.lower()
        for r in caplog.records
    )


def test_numeracao_repetida_q04_e_q10_recebe_gabarito_q11(tmp_path: Path, caplog) -> None:
    """Regressão 2875e473b970: sequência [1,2,3,4,4,6..10,10,12] pareia 11ª questão com gab[11]."""
    seq = [1, 2, 3, 4, 4, 6, 7, 8, 9, 10, 10, 12]
    gabaritos = {
        1: "A", 2: "C", 3: "B", 4: "C", 5: "C", 6: "B",
        7: "A", 8: "B", 9: "A", 10: "B", 11: "C", 12: "A",
    }
    docx_bytes = _montar_docx_sequencia_customizada(
        seq, indices_com_imagem={10, 11}, usar_cabecalho_paragrafo_2025=True
    )
    parser = DocxWarlesParser()

    with caplog.at_level(logging.WARNING, logger="src.docx_parser"):
        qs = parser.extrair_de_bytes(
            docx_bytes=docx_bytes,
            fonte_principal="https://blogdoprofwarles.com/Simulado/Mat/7°Ano-EF/2ªA.D-2026-(7ºAno-Mat-E.F)-(BPWarles).docx",
            diretorio_recortes=tmp_path,
            gabarito_mapa=gabaritos,
            disciplina_padrao="Matemática",
            ano_padrao="7º ano",
        )

    assert len(qs) == 12
    assert qs[9].numero_origem == 10
    assert qs[9].gabarito == "B"
    assert qs[10].numero_origem == 11
    assert qs[10].gabarito == "C"
    assert qs[9].caminho_recorte_png != qs[10].caminho_recorte_png
    assert any(r.levelno == logging.WARNING for r in caplog.records)


def test_salto_estritamente_crescente_com_menos_questoes_mantem_num_q_original(tmp_path: Path) -> None:
    """Se há menos questões que gabaritos e numeração estritamente crescente com salto, preserva num_q."""
    # Faltam Q03 e Q06; 4 questões presentes para 6 gabaritos
    seq = [1, 2, 4, 5]
    gabaritos = {1: "A", 2: "B", 3: "C", 4: "D", 5: "A", 6: "B"}
    docx_bytes = _montar_docx_sequencia_customizada(seq, indices_com_imagem={3, 4})
    parser = DocxWarlesParser()

    qs = parser.extrair_de_bytes(
        docx_bytes=docx_bytes,
        fonte_principal="https://blogdoprofwarles.com/Simulado/Mat/8°Ano-EF/TesteSalto.docx",
        diretorio_recortes=tmp_path,
        gabarito_mapa=gabaritos,
        disciplina_padrao="Matemática",
        ano_padrao="8º ano",
    )

    assert len(qs) == 4
    assert [q.numero_origem for q in qs] == [1, 2, 4, 5]
    assert [q.gabarito for q in qs] == ["A", "B", "D", "A"]


def test_carregamento_lote2_e_gabaritos_utf8_sem_bom() -> None:
    """Valida config/warles_lote2.json (15 inéditos), config/warles_gabaritos.json (360) e UTF-8 sem BOM."""
    root = Path(__file__).resolve().parent.parent

    for nome_json in ("warles_lote2.json", "warles_gabaritos.json", "settings.json"):
        raw = (root / "config" / nome_json).read_bytes()
        assert not raw.startswith(b"\xef\xbb\xbf"), f"{nome_json} contém BOM UTF-8"

    piloto_urls = {
        s["url_download"]
        for s in json.loads((root / "config" / "warles_piloto.json").read_text(encoding="utf-8"))["simulados"]
    }
    lote1_urls = {
        s["url_download"]
        for s in json.loads((root / "config" / "warles_lote1.json").read_text(encoding="utf-8"))["simulados"]
    }
    usados = piloto_urls | lote1_urls

    lote2 = json.loads((root / "config" / "warles_lote2.json").read_text(encoding="utf-8"))["simulados"]
    assert len(lote2) == 15
    assert len({s["url_download"] for s in lote2}) == 15
    assert all(s["url_download"] not in usados for s in lote2)
    assert all("/Simulado/" in s["url_download"] and "/PorDescritor/" not in s["url_download"] for s in lote2)
    assert all(s["ano_etapa"] in {"6º ano", "7º ano", "8º ano", "9º ano"} for s in lote2)
    assert all(s["disciplina"] in {"Matemática", "Língua Portuguesa"} for s in lote2)
    assert any(
        "2ªA.D-2026-(7ºAno-Port-E.F)" in s["url_download"]
        for s in lote2
    )

    gabs_json = json.loads((root / "config" / "warles_gabaritos.json").read_text(encoding="utf-8"))["gabaritos"]
    assert len(gabs_json) >= 45
    total_gabs = sum(len(v) for v in gabs_json.values())
    assert total_gabs >= 540

    for item in lote2:
        gab = carregar_gabarito_local_warles(item["url_download"], DEFAULT_WARLES_GABARITOS_PATH)
        assert len(gab) == 12
        assert all(v in {"A", "B", "C", "D"} for v in gab.values())

    # Valida também Lote 3 (15 simulados inéditos sem sobrepor piloto/Lote 1/Lote 2, UTF-8 sem BOM)
    raw_lote3 = (root / "config" / "warles_lote3.json").read_bytes()
    assert not raw_lote3.startswith(b"\xef\xbb\xbf"), "warles_lote3.json contém BOM UTF-8"
    lote2_urls = {s["url_download"] for s in lote2}
    usados_ate_l2 = usados | lote2_urls
    lote3 = json.loads(raw_lote3.decode("utf-8"))["simulados"]
    assert len(lote3) == 15
    assert len({s["url_download"] for s in lote3}) == 15
    assert all(s["url_download"] not in usados_ate_l2 for s in lote3)
    assert all("/Simulado/" in s["url_download"] and "/PorDescritor/" not in s["url_download"] for s in lote3)
    assert all(s["ano_etapa"] in {"6º ano", "7º ano", "8º ano", "9º ano"} for s in lote3)
    assert all(s["disciplina"] in {"Matemática", "Língua Portuguesa"} for s in lote3)
    for item in lote3:
        gab3 = carregar_gabarito_local_warles(item["url_download"], DEFAULT_WARLES_GABARITOS_PATH)
        assert len(gab3) == 12
        assert all(v in {"A", "B", "C", "D"} for v in gab3.values())

    # Valida também Lote 4 (20 simulados inéditos sem sobrepor piloto/Lote 1/Lote 2/Lote 3, UTF-8 sem BOM)
    raw_lote4 = (root / "config" / "warles_lote4.json").read_bytes()
    assert not raw_lote4.startswith(b"\xef\xbb\xbf"), "warles_lote4.json contém BOM UTF-8"
    lote3_urls = {s["url_download"] for s in lote3}
    usados_ate_l3 = usados_ate_l2 | lote3_urls
    lote4 = json.loads(raw_lote4.decode("utf-8"))["simulados"]
    assert len(lote4) == 20
    assert len({s["url_download"] for s in lote4}) == 20
    assert all(s["url_download"] not in usados_ate_l3 for s in lote4)
    assert all("/Simulado/" in s["url_download"] and "/PorDescritor/" not in s["url_download"] for s in lote4)
    assert all(s["ano_etapa"] in {"6º ano", "7º ano", "8º ano", "9º ano"} for s in lote4)
    assert all(s["disciplina"] in {"Matemática", "Língua Portuguesa"} for s in lote4)
    assert len(gabs_json) >= 65
    assert total_gabs >= 780
    for item in lote4:
        gab4 = carregar_gabarito_local_warles(item["url_download"], DEFAULT_WARLES_GABARITOS_PATH)
        assert len(gab4) == 12
        assert all(v in {"A", "B", "C", "D"} for v in gab4.values())

    # Valida também Lote 5 (25 simulados inéditos: 12x12q + 13x10q, sem sobrepor piloto/Lotes 1-4, UTF-8 sem BOM)
    raw_lote5 = (root / "config" / "warles_lote5.json").read_bytes()
    assert not raw_lote5.startswith(b"\xef\xbb\xbf"), "warles_lote5.json contém BOM UTF-8"
    lote4_urls = {s["url_download"] for s in lote4}
    usados_ate_l4 = usados_ate_l3 | lote4_urls
    lote5 = json.loads(raw_lote5.decode("utf-8"))["simulados"]
    assert len(lote5) == 25
    assert len({s["url_download"] for s in lote5}) == 25
    assert all(s["url_download"] not in usados_ate_l4 for s in lote5)
    assert all("/Simulado/" in s["url_download"] and "/PorDescritor/" not in s["url_download"] for s in lote5)
    assert all(s["ano_etapa"] in {"6º ano", "7º ano", "8º ano", "9º ano"} for s in lote5)
    assert all(s["disciplina"] in {"Matemática", "Língua Portuguesa"} for s in lote5)
    assert len(gabs_json) >= 90
    assert total_gabs >= 1054
    tamanhos_lote5 = []
    for item in lote5:
        gab5 = carregar_gabarito_local_warles(item["url_download"], DEFAULT_WARLES_GABARITOS_PATH)
        assert len(gab5) in {10, 12}
        assert all(v in {"A", "B", "C", "D"} for v in gab5.values())
        tamanhos_lote5.append(len(gab5))
    assert tamanhos_lote5.count(12) == 12
    assert tamanhos_lote5.count(10) == 13
    assert sum(tamanhos_lote5) == 274

    # Valida também Lote 6 (31 simulados inéditos de 10q, sem sobrepor piloto/Lotes 1-5, UTF-8 sem BOM)
    raw_lote6 = (root / "config" / "warles_lote6.json").read_bytes()
    assert not raw_lote6.startswith(b"\xef\xbb\xbf"), "warles_lote6.json contém BOM UTF-8"
    lote5_urls = {s["url_download"] for s in lote5}
    usados_ate_l5 = usados_ate_l4 | lote5_urls
    lote6 = json.loads(raw_lote6.decode("utf-8"))["simulados"]
    assert len(lote6) == 31
    assert len({s["url_download"] for s in lote6}) == 31
    assert all(s["url_download"] not in usados_ate_l5 for s in lote6)
    assert all("/Simulado/" in s["url_download"] and "/PorDescritor/" not in s["url_download"] for s in lote6)
    assert all(s["ano_etapa"] in {"6º ano", "7º ano", "8º ano", "9º ano"} for s in lote6)
    assert all(s["disciplina"] in {"Matemática", "Língua Portuguesa"} for s in lote6)
    assert len(gabs_json) >= 121
    assert total_gabs >= 1364
    for item in lote6:
        gab6 = carregar_gabarito_local_warles(item["url_download"], DEFAULT_WARLES_GABARITOS_PATH)
        assert len(gab6) == 10
        assert all(v in {"A", "B", "C", "D"} for v in gab6.values())



