"""Testes unitários de download autenticado e validação de imagens do Drive nos geradores."""

from __future__ import annotations

import io
import logging
from pathlib import Path
from unittest.mock import MagicMock, patch

from PIL import Image

from src.generators.common import (
    SimuladoMetadata,
    extrair_id_google_drive,
    resolver_imagem_local,
    validar_magic_bytes_imagem,
)
from src.generators.docx_gen import gerar_docx
from src.generators.pdf_gen import renderizar_html_simulado
from src.generators.pptx_gen import gerar_pptx
from src.gerar_simulado import gerar_pacote_simulado


def _gerar_png_valido_bytes(cor: tuple[int, int, int] = (30, 58, 138)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (64, 48), color=cor)
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_extrair_id_google_drive_formatos_suportados() -> None:
    assert (
        extrair_id_google_drive("https://drive.google.com/uc?export=view&id=1AbCdEf_123-XYZ")
        == "1AbCdEf_123-XYZ"
    )
    assert (
        extrair_id_google_drive("https://drive.google.com/uc?id=9ZzYyXx_456&export=download")
        == "9ZzYyXx_456"
    )
    assert (
        extrair_id_google_drive("https://drive.google.com/file/d/1FileIdTeste_99/view?usp=sharing")
        == "1FileIdTeste_99"
    )
    assert (
        extrair_id_google_drive("https://drive.google.com/open?id=1OpenIdTeste_88")
        == "1OpenIdTeste_88"
    )
    assert extrair_id_google_drive("https://exemplo.org/imagens/grafico.png") is None
    assert extrair_id_google_drive("") is None


def test_validar_magic_bytes_imagem() -> None:
    png_bytes = _gerar_png_valido_bytes()
    assert validar_magic_bytes_imagem(png_bytes) == (".png", "image/png")
    assert validar_magic_bytes_imagem(b"\xff\xd8\xff\xe0dummyjpeg") == (".jpg", "image/jpeg")
    assert validar_magic_bytes_imagem(b"GIF89a\x01\x00\x01\x00") == (".gif", "image/gif")
    assert validar_magic_bytes_imagem(b"RIFF\x10\x00\x00\x00WEBPxxxx") == (".webp", "image/webp")
    assert validar_magic_bytes_imagem(b"<!doctype html><html><body>Login</body></html>") is None
    assert validar_magic_bytes_imagem(b"  <HTML><head></head></html>") is None
    assert validar_magic_bytes_imagem(b"conteudo invalido qualquer") is None
    assert validar_magic_bytes_imagem(b"") is None


def test_resolver_imagem_drive_usa_baixar_arquivo_drive_e_aceita_png_valido(tmp_path: Path) -> None:
    png_bytes = _gerar_png_valido_bytes()
    mock_client = MagicMock()
    mock_client.configurado = True
    mock_client.baixar_arquivo_drive.return_value = ("recorte_q1.png", png_bytes)

    questao = {
        "url_imagem": "https://drive.google.com/uc?export=view&id=1DrivePngPrivado_ABC",
    }

    with patch("src.generators.common.requests.get") as mock_get:
        caminho = resolver_imagem_local(questao, cache_dir=tmp_path, sheets_client=mock_client)

    assert caminho is not None
    assert caminho.exists()
    assert caminho.suffix == ".png"
    assert caminho.read_bytes() == png_bytes
    mock_client.baixar_arquivo_drive.assert_called_once_with("1DrivePngPrivado_ABC")
    mock_get.assert_not_called()


def test_resolver_imagem_drive_aceita_downloader_callback_retornando_bytes(tmp_path: Path) -> None:
    png_bytes = _gerar_png_valido_bytes((10, 20, 30))
    chamadas: list[str] = []

    def meu_downloader(file_id: str) -> bytes:
        chamadas.append(file_id)
        return png_bytes

    questao = {"url_imagem": "https://drive.google.com/open?id=1CallbackBytes_77"}
    with patch("src.generators.common.requests.get") as mock_get:
        caminho = resolver_imagem_local(questao, cache_dir=tmp_path, downloader=meu_downloader)

    assert caminho is not None
    assert caminho.suffix == ".png"
    assert caminho.read_bytes() == png_bytes
    assert chamadas == ["1CallbackBytes_77"]
    mock_get.assert_not_called()


def test_resolver_imagem_drive_rejeita_html_login_http_200_sem_criar_png(
    tmp_path: Path, caplog
) -> None:
    html_login = b"<!DOCTYPE html><html><head><title>Google Drive - Sign in</title></head></html>"
    fake_resp = MagicMock()
    fake_resp.content = html_login
    fake_resp.headers = {"Content-Type": "text/html; charset=utf-8"}
    fake_resp.raise_for_status.return_value = None

    questao = {
        "url_imagem": "https://drive.google.com/uc?export=view&id=1PrivadoSemAuth",
    }

    with caplog.at_level(logging.WARNING, logger="src.generators.common"):
        with patch("src.generators.common.requests.get", return_value=fake_resp) as mock_get:
            caminho = resolver_imagem_local(questao, cache_dir=tmp_path)

    assert caminho is None
    assert list(tmp_path.glob("*")) == []
    mock_get.assert_called_once()
    assert any("HTML" in rec.message for rec in caplog.records)


def test_resolver_imagem_url_nao_drive_usa_fallback_http_e_aceita_png(tmp_path: Path) -> None:
    png_bytes = _gerar_png_valido_bytes((16, 128, 64))
    fake_resp = MagicMock()
    fake_resp.content = png_bytes
    fake_resp.headers = {"Content-Type": "image/png"}
    fake_resp.raise_for_status.return_value = None

    mock_client = MagicMock()
    mock_client.configurado = True

    questao = {"url_imagem": "https://cdn.exemplo.edu.br/figuras/q01.png"}

    with patch("src.generators.common.requests.get", return_value=fake_resp) as mock_get:
        caminho = resolver_imagem_local(questao, cache_dir=tmp_path, sheets_client=mock_client)

    assert caminho is not None
    assert caminho.exists()
    assert caminho.read_bytes() == png_bytes
    mock_get.assert_called_once()
    mock_client.baixar_arquivo_drive.assert_not_called()


def test_geradores_repassam_cliente_autenticado_e_nao_quebram_com_html(tmp_path: Path) -> None:
    png_bytes = _gerar_png_valido_bytes((200, 30, 30))
    mock_client = MagicMock()
    mock_client.configurado = True
    mock_client.baixar_arquivo_drive.return_value = ("q1.png", png_bytes)

    questao_ok = {
        "id_questao": "Q-IMG-1",
        "descritor": "MT-9-D18",
        "enunciado": "Observe a figura a seguir e calcule o valor solicitado.",
        "alt_a": "10",
        "alt_b": "20",
        "alt_c": "30",
        "alt_d": "40",
        "gabarito": "B",
        "url_imagem": "https://drive.google.com/file/d/1ValidaDriveId_01/view?usp=sharing",
    }
    meta = SimuladoMetadata(
        titulo="Simulado Teste Drive",
        cabecalho_png=tmp_path / "sem_cabecalho.png",
    )

    with patch("src.generators.common.requests.get") as mock_get:
        gerados = gerar_pacote_simulado(
            questoes=[questao_ok],
            meta=meta,
            formatos=["DOCX", "PPTX"],
            diretorio_saida=tmp_path / "ok",
            id_simulado="SIM-TESTE",
            sheets_client=mock_client,
        )
        html_aluno = renderizar_html_simulado(
            [questao_ok],
            meta,
            versao_professor=False,
            cache_dir=tmp_path / "html_cache",
            sheets_client=mock_client,
        )

    assert gerados["docx"].exists() and gerados["docx"].stat().st_size > 0
    assert gerados["pptx"].exists() and gerados["pptx"].stat().st_size > 0
    assert "data:image/png;base64," in html_aluno
    mock_get.assert_not_called()
    assert mock_client.baixar_arquivo_drive.call_count >= 2

    # Agora testa cenário sem cliente autenticado onde Drive retorna HTML de login (HTTP 200):
    # DOCX, PPTX e HTML devem ser gerados sem lançar UnrecognizedImageError.
    fake_html_resp = MagicMock()
    fake_html_resp.content = b"<html><body>Sign in - Google Accounts</body></html>"
    fake_html_resp.headers = {"Content-Type": "text/html"}
    fake_html_resp.raise_for_status.return_value = None

    questao_html = dict(
        questao_ok,
        id_questao="Q-IMG-2",
        url_imagem="https://drive.google.com/open?id=1HtmlLoginId_02",
    )

    with patch("src.generators.common.requests.get", return_value=fake_html_resp):
        docx_path = gerar_docx([questao_html], meta, tmp_path / "sem_auth" / "sim.docx")
        pptx_path = gerar_pptx([questao_html], meta, tmp_path / "sem_auth" / "sim.pptx")
        html_sem_img = renderizar_html_simulado(
            [questao_html],
            meta,
            versao_professor=False,
            cache_dir=tmp_path / "sem_auth" / "_img_cache",
        )

    assert docx_path.exists()
    assert pptx_path.exists()
    assert 'class="q-img"' not in html_sem_img
    assert list((tmp_path / "sem_auth" / "_img_cache").glob("*.png")) == []
