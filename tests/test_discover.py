"""Testes unitários da descoberta ativa de fontes (src/discover.py)."""

from __future__ import annotations

from unittest.mock import MagicMock

from src.discover import (
    ActiveDiscoverer,
    classificar_status_descoberta,
    dominio_bloqueado,
    dominio_em_whitelist,
)


def _mock_response(text: str = "", content: bytes | None = None, json_data=None, status_code: int = 200):
    resp = MagicMock()
    resp.status_code = status_code
    resp.text = text
    resp.content = content if content is not None else text.encode("utf-8")
    if json_data is not None:
        resp.json.return_value = json_data
    resp.raise_for_status.return_value = None
    return resp


def test_whitelist_e_bloqueio_paywall() -> None:
    whitelist = [".gov.br", ".edu.br", "caeddigital.net"]
    bloqueados = ["scribd.com", "docsity.com", "passeidireto.com"]

    assert dominio_bloqueado("https://pt.scribd.com/doc/123/saeb.pdf", bloqueados) is True
    assert dominio_bloqueado("https://www.docsity.com/pt/simulado-saeb/1/", bloqueados) is True
    assert dominio_em_whitelist("https://www.gov.br/inep/prova.pdf", whitelist) is True
    assert dominio_em_whitelist("https://avaliacaoemonitoramentopernambuco.caeddigital.net/x.pdf", whitelist) is True

    # PDF direto em domínio oficial -> Aprovada automaticamente
    st, _ = classificar_status_descoberta(
        "https://www.gov.br/inep/saeb-5ano.pdf", True, whitelist, bloqueados
    )
    assert st == "Aprovada"

    # Página HTML em domínio oficial -> Aguardando Aprovação
    st_html, _ = classificar_status_descoberta(
        "https://www.gov.br/inep/saeb-5ano", False, whitelist, bloqueados
    )
    assert st_html == "Aguardando Aprovação"

    # PDF fora da whitelist -> Aguardando Aprovação
    st_ext, _ = classificar_status_descoberta(
        "https://www.blogescolar.com/saeb-9ano.pdf", True, whitelist, bloqueados
    )
    assert st_ext == "Aguardando Aprovação"

    # Paywall -> Bloqueada
    st_bloq, _ = classificar_status_descoberta(
        "https://www.scribd.com/saeb.pdf", True, whitelist, bloqueados
    )
    assert st_bloq == "Bloqueada"


def test_sitemap_respeita_robots_e_filtra_relevancia() -> None:
    sitemap_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://portal.educacao.pe.gov.br/arquivos/simulado-saepe-9o-ano-matematica.pdf</loc></url>
      <url><loc>https://portal.educacao.pe.gov.br/privado/simulado-saepe.pdf</loc></url>
      <url><loc>https://portal.educacao.pe.gov.br/noticias/cardapio-merenda.html</loc></url>
    </urlset>
    """
    robots_txt = "User-agent: *\nDisallow: /privado/\n"

    session = MagicMock()

    def fake_get(url, timeout=15, **kwargs):
        if url.endswith("/robots.txt"):
            return _mock_response(text=robots_txt)
        return _mock_response(text=sitemap_xml)

    session.get.side_effect = fake_get
    session.headers = {}

    disc = ActiveDiscoverer(session=session)
    links = disc.descobrir_por_sitemap("https://portal.educacao.pe.gov.br/sitemap.xml", sistema_padrao="SAEPE")

    urls = [item.url for item in links]
    assert "https://portal.educacao.pe.gov.br/arquivos/simulado-saepe-9o-ano-matematica.pdf" in urls
    assert "https://portal.educacao.pe.gov.br/noticias/cardapio-merenda.html" not in urls

    aprovado = links[0]
    assert aprovado.status == "Aprovada"
    assert aprovado.eh_pdf_direto is True
    assert aprovado.disciplina_sugerida == "Matemática"
    assert aprovado.ano_sugerido == "9º ano"


def test_cms_wordpress_api_e_fallback_sem_search_secret(monkeypatch) -> None:
    monkeypatch.delenv("SEARCH_API_KEY", raising=False)
    monkeypatch.delenv("SEARCH_API_PROVIDER", raising=False)

    wp_json = [
        {
            "title": {"rendered": "Caderno SAEB 5º Ano Língua Portuguesa"},
            "source_url": "https://portal.educacao.go.gov.br/wp-content/uploads/saeb-5ano-lp.pdf",
            "mime_type": "application/pdf",
        }
    ]
    session = MagicMock()
    session.headers = {}
    session.get.side_effect = lambda url, **kw: (
        _mock_response(status_code=404) if url.endswith("/robots.txt") else _mock_response(json_data=wp_json)
    )

    disc = ActiveDiscoverer(session=session)
    # Fallback limpo sem SEARCH_API_KEY
    assert disc.descobrir_por_api_busca_opcional() == []

    links = disc.descobrir_por_cms_api(
        "https://portal.educacao.go.gov.br/wp-json/wp/v2/media?search=saeb"
    )
    assert len(links) == 1
    assert links[0].status == "Aprovada"
    assert links[0].disciplina_sugerida == "Língua Portuguesa"
    assert links[0].ano_sugerido == "5º ano"
