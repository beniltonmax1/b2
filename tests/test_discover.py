"""Testes unitários da descoberta ativa de fontes (src/discover.py)."""

from __future__ import annotations

import logging
from pathlib import Path
from unittest.mock import MagicMock

import requests

from src.discover import (
    ActiveDiscoverer,
    carregar_json,
    classificar_status_descoberta,
    dominio_bloqueado,
    dominio_em_whitelist,
    eh_anos_iniciais,
    eh_ensino_medio_ou_superior,
    eh_link_administrativo,
    eh_link_navegacao_ou_generico,
    eh_outra_disciplina_bloqueada,
    eh_outro_exame_irrelevante,
    eh_url_inep_bloqueada,
    eh_url_redirect_google,
    extrair_sitemaps_de_robots,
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

    # PDF direto em domínio oficial (6º ao 9º ano) -> Aprovada automaticamente
    st, _ = classificar_status_descoberta(
        "https://www.gov.br/inep/saeb-9ano.pdf", True, whitelist, bloqueados
    )
    assert st == "Aprovada"

    # Página HTML em domínio oficial -> Aguardando Aprovação
    st_html, _ = classificar_status_descoberta(
        "https://www.gov.br/inep/saeb-9ano", False, whitelist, bloqueados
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
            "title": {"rendered": "Caderno SAEB 8º Ano Língua Portuguesa"},
            "source_url": "https://portal.educacao.go.gov.br/wp-content/uploads/saeb-8ano-lp.pdf",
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
    assert links[0].ano_sugerido == "8º ano"


def test_robots_txt_extrai_sitemaps_e_respeita_escopo_subportal() -> None:
    robots_pe = (
        "User-agent: *\n"
        "Disallow: /wp-admin/\n"
        "Sitemap: https://portal.educacao.pe.gov.br/wp-sitemap.xml\n"
    )
    assert extrair_sitemaps_de_robots(robots_pe, "https://portal.educacao.pe.gov.br/robots.txt") == [
        "https://portal.educacao.pe.gov.br/wp-sitemap.xml"
    ]

    robots_gov = "Sitemap: https://www.gov.br/sitemap.xml.gz\nUser-agent: *\nDisallow:\n"
    session = MagicMock()
    session.headers = {}

    def fake_get(url, **kwargs):
        if url == "https://portal.educacao.pe.gov.br/robots.txt":
            return _mock_response(text=robots_pe)
        if url == "https://www.gov.br/robots.txt":
            return _mock_response(text=robots_gov)
        return _mock_response(status_code=404)

    session.get.side_effect = fake_get
    disc = ActiveDiscoverer(session=session)

    # Domínio raiz: herda o sitemap declarado no robots.txt
    sitemaps_pe = disc._coletar_sitemaps_dominio(
        {"base_url": "https://portal.educacao.pe.gov.br", "sitemaps": []}
    )
    assert sitemaps_pe == ["https://portal.educacao.pe.gov.br/wp-sitemap.xml"]

    # Subportal (/inep/...): não puxa sitemap genérico da raiz de outro escopo
    sitemaps_inep = disc._coletar_sitemaps_dominio(
        {
            "base_url": "https://www.gov.br/inep/pt-br/areas-de-atuacao/avaliacao-e-exames-educacionais/saeb",
            "sitemaps": ["https://www.gov.br/inep/sitemap.xml"],
        }
    )
    assert sitemaps_inep == ["https://www.gov.br/inep/sitemap.xml"]


def test_sitemap_404_rebaixado_para_info_sem_warning(caplog) -> None:
    session = MagicMock()
    session.headers = {}

    def fake_get(url, **kwargs):
        if url.endswith("/robots.txt"):
            return _mock_response(status_code=404)
        resp_404 = _mock_response(status_code=404)
        resp_404.raise_for_status.side_effect = requests.exceptions.HTTPError(
            "404 Not Found", response=resp_404
        )
        return resp_404

    session.get.side_effect = fake_get
    disc = ActiveDiscoverer(session=session)

    with caplog.at_level(logging.INFO, logger="src.discover"):
        links = disc.descobrir_por_sitemap("https://portal.educacao.pe.gov.br/sitemap_index.xml")

    assert links == []
    assert any(r.levelno == logging.INFO and "404" in r.message for r in caplog.records)
    assert not any(r.levelno >= logging.WARNING for r in caplog.records)


def test_ssl_fallback_restrito_somente_ao_host_autorizado(caplog) -> None:
    chamadas: list[tuple[str, object]] = []
    html_seduc = '<a href="https://www.seduc.ce.gov.br/arquivos/simulado-saeb-9o-ano-matematica.pdf">Simulado SAEB</a>'

    session = MagicMock()
    session.headers = {}
    session.verify = True

    def fake_get(url, **kwargs):
        verify = kwargs.get("verify", True)
        chamadas.append((url, verify))
        if url.endswith("/robots.txt"):
            return _mock_response(status_code=404)
        if verify is not False:
            raise requests.exceptions.SSLError("unable to get local issuer certificate")
        return _mock_response(text=html_seduc)

    session.get.side_effect = fake_get
    disc = ActiveDiscoverer(session=session)

    # 1. Host na lista explícita (www.seduc.ce.gov.br): tenta SSL estrito primeiro e só depois fallback
    with caplog.at_level(logging.WARNING, logger="src.discover"):
        links_ce = disc.descobrir_links_pagina_html("https://www.seduc.ce.gov.br/", sistema_padrao="SAEB")

    assert len(links_ce) == 1
    assert links_ce[0].url == "https://www.seduc.ce.gov.br/arquivos/simulado-saeb-9o-ano-matematica.pdf"
    chamadas_ce = [v for u, v in chamadas if u == "https://www.seduc.ce.gov.br/"]
    assert len(chamadas_ce) == 2
    assert chamadas_ce[0] is not False
    assert chamadas_ce[1] is False
    assert session.verify is True
    assert any("www.seduc.ce.gov.br" in r.message and r.levelno == logging.WARNING for r in caplog.records)

    # 2. Outro host NÃO autorizado: nunca tenta verify=False
    chamadas.clear()
    links_outro = disc.descobrir_links_pagina_html("https://www.gov.br/inep/saeb", sistema_padrao="SAEB")
    assert links_outro == []
    chamadas_outro = [v for u, v in chamadas if u == "https://www.gov.br/inep/saeb"]
    assert len(chamadas_outro) == 1
    assert chamadas_outro[0] is not False


def test_novas_fontes_config_e_links_drive_e_blogger() -> None:
    root = Path(__file__).resolve().parent.parent
    sources = carregar_json(root / "config" / "sources.json")["fontes"]
    seeds = carregar_json(root / "config" / "seed_domains.json")["dominios"]

    mg_url = "https://avaliacoes.educacao.mg.gov.br/avalia%C3%A7%C3%B5es-nacionais/simulados-saeb"
    warles_url = "https://profwarles.blogspot.com/"

    src_por_url = {f["url"]: f for f in sources}
    assert mg_url in src_por_url
    assert src_por_url[mg_url]["aprovacao_automatica"] is True
    assert warles_url in src_por_url
    assert src_por_url[warles_url]["aprovacao_automatica"] is False

    seed_por_base = {d["base_url"]: d for d in seeds}
    assert mg_url in seed_por_base
    assert "sitemap" not in seed_por_base[mg_url]["estrategias"]
    assert warles_url in seed_por_base
    assert "rss" in seed_por_base[warles_url]["estrategias"]

    # Links externos do Google Drive na página de MG -> 5º ano é bloqueado; 8º/9º entram em Aguardando Aprovação
    html_mg = """
    <html><body>
      <a href="https://drive.google.com/file/d/bloq5/view?usp=sharing">5º ano LP</a>
      <a href="https://drive.google.com/file/d/abc123/view?usp=sharing">8º ano LP</a>
      <a href="https://drive.google.com/file/d/def456/view?usp=sharing">9º ano MT</a>
    </body></html>
    """
    rss_warles = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Blog do Prof. Warles</title>
      <item>
        <title>Simulado SAEB 9º ano Matemática</title>
        <link>https://profwarles.blogspot.com/2016/03/9-ano-matematica-simulados.html</link>
        <description>Simulados preparatórios para o SAEB.</description>
      </item>
    </channel></rss>
    """

    session = MagicMock()
    session.headers = {}

    def fake_get(url, **kwargs):
        if url.endswith("/robots.txt"):
            return _mock_response(status_code=404)
        if url == mg_url:
            return _mock_response(text=html_mg)
        return _mock_response(text=rss_warles)

    session.get.side_effect = fake_get
    disc = ActiveDiscoverer(session=session)

    links_mg = disc.descobrir_links_pagina_html(mg_url, sistema_padrao="SAEB")
    assert len(links_mg) == 2
    assert all(item.status == "Aguardando Aprovação" for item in links_mg)
    assert all("Google Drive/Docs" in item.motivo_status for item in links_mg)
    assert {item.disciplina_sugerida for item in links_mg} == {"Língua Portuguesa", "Matemática"}
    assert {item.ano_sugerido for item in links_mg} == {"8º ano", "9º ano"}

    links_warles = disc.descobrir_por_rss(
        "https://profwarles.blogspot.com/feeds/posts/default?alt=rss&q=saeb&max-results=25",
        sistema_padrao="SAEB",
    )
    assert len(links_warles) == 1
    assert links_warles[0].status == "Aguardando Aprovação"
    assert links_warles[0].disciplina_sugerida == "Matemática"
    assert links_warles[0].ano_sugerido == "9º ano"


def test_filtro_negativo_rejeita_edital_licitacao_outros_exames_e_menus() -> None:
    whitelist = [".gov.br", ".edu.br", "caeddigital.net"]
    bloqueados = ["scribd.com"]

    # 1. PDF de licitação/edital em .gov.br NUNCA pode ser autoaprovado
    url_edital = "https://portal.educacao.pe.gov.br/wp-content/uploads/edital-pregao-saepe-lei-14133.pdf"
    assert eh_link_administrativo(url_edital, "Termo de Referência - Minuta de Contrato SAEPE") is True
    st_edital, _ = classificar_status_descoberta(
        url_edital,
        eh_pdf_direto=True,
        whitelist=whitelist,
        bloqueados=bloqueados,
        titulo="Edital de Pregão Eletrônico - Malotes SAEPE",
    )
    assert st_edital == "Bloqueada"

    # 2. Outros exames irrelevantes (ENEM, ENAMED, PND, ENCCEJA)
    assert eh_outro_exame_irrelevante("https://www.gov.br/inep/pt-br/noticias/enem-gabarito", "Gabarito ENEM") is True
    assert eh_outro_exame_irrelevante("https://www.gov.br/inep/pt-br/noticias/enamed-2026", "Avaliação ENAMED") is True
    assert eh_outro_exame_irrelevante("https://www.gov.br/inep/pt-br/noticias/pnd-resultado", "Prova Nacional Docente PND") is True

    # 3. Links de menu/navegação e páginas institucionais genéricas do INEP
    pagina_saeb = "https://www.gov.br/inep/pt-br/areas-de-atuacao/avaliacao-e-exames-educacionais/saeb"
    assert eh_link_navegacao_ou_generico(pagina_saeb, "Ir para o Conteúdo 1", pagina_origem=pagina_saeb) is True
    assert eh_link_navegacao_ou_generico("https://www.gov.br/", "GOV.BR") is True
    assert eh_link_navegacao_ou_generico(f"{pagina_saeb}/historico", "Histórico") is True
    assert eh_link_navegacao_ou_generico(f"{pagina_saeb}/questionarios", "Questionários") is True
    assert eh_link_navegacao_ou_generico(f"{pagina_saeb}/matrizes-e-escalas", "Matrizes e Escalas") is True

    # 4. End-to-end na página HTML: mantém apenas o PDF real de simulado SAEB
    html_inep_ruidoso = f"""
    <html><body>
      <a href="#main-content">Ir para o Conteúdo 1</a>
      <a href="https://www.gov.br/">GOV.BR</a>
      <a href="{pagina_saeb}/historico">Histórico</a>
      <a href="{pagina_saeb}/questionarios">Questionários</a>
      <a href="{pagina_saeb}/matrizes-e-escalas">Matrizes e Escalas</a>
      <a href="https://www.gov.br/inep/pt-br/centrais-de-conteudo/noticias/enem/enem-gabarito">Gabarito ENEM 2026</a>
      <a href="https://www.gov.br/inep/pt-br/centrais-de-conteudo/noticias/enamed/edital-enamed">ENAMED 2026</a>
      <a href="https://www.gov.br/inep/pt-br/centrais-de-conteudo/noticias/pnd/pnd-avaliacao">PND 2026</a>
      <a href="https://portal.educacao.pe.gov.br/uploads/termo-de-referencia-contrato-saepe.pdf">Termo de Referência SAEPE</a>
      <a href="https://www.gov.br/inep/arquivos/caderno-simulado-saeb-9o-ano-matematica.pdf">Caderno Simulado SAEB 9º ano Matemática</a>
    </body></html>
    """
    session = MagicMock()
    session.headers = {}
    session.get.side_effect = lambda url, **kw: (
        _mock_response(status_code=404) if url.endswith("/robots.txt") else _mock_response(text=html_inep_ruidoso)
    )

    disc = ActiveDiscoverer(session=session)
    links = disc.descobrir_links_pagina_html(pagina_saeb, sistema_padrao="SAEB")
    assert [item.url for item in links] == [
        "https://www.gov.br/inep/arquivos/caderno-simulado-saeb-9o-ano-matematica.pdf"
    ]
    assert links[0].status == "Aprovada"


def test_bloqueia_ensino_medio_superior_e_noticias_inep_preservando_fundamental() -> None:
    whitelist = [".gov.br", ".edu.br", "caeddigital.net"]
    bloqueados = ["scribd.com"]

    # 1. Ensino Médio bloqueado (URLs e títulos variados)
    casos_em = [
        ("https://portal.educacao.pe.gov.br/uploads/saeb-3a-serie-em.pdf", "SAEB 3ª série EM"),
        ("https://portal.educacao.go.gov.br/ensino-medio/simulado.pdf", "Novo Ensino Médio"),
        ("https://portal.educacao.pe.gov.br/uploads/simulado-2a-serie.pdf", "2ª série - E.M."),
        ("https://portal.educacao.pe.gov.br/uploads/simulado-1a-serie.pdf", "1ª série Médio/EM"),
        ("https://portal.educacao.pe.gov.br/uploads/simulado-3o-ano-em.pdf", "SAEB Ensino Médio"),
    ]
    for url, titulo in casos_em:
        eh_bloq, _ = eh_ensino_medio_ou_superior(url, titulo)
        assert eh_bloq is True
        st, _ = classificar_status_descoberta(url, True, whitelist, bloqueados, titulo=titulo)
        assert st == "Bloqueada"

    # 2. Ensino Superior / Educação Superior bloqueado
    casos_es = [
        ("https://www.gov.br/inep/uploads/enade-2026.pdf", "Educação Superior / ENADE"),
        ("https://www.gov.br/inep/uploads/censo-superior.pdf", "Censo da Educação Superior SINAES"),
        ("https://portal.educacao.pe.gov.br/uploads/graduacao-ies.pdf", "Indicadores IGC e CPC IES"),
        ("https://portal.educacao.pe.gov.br/uploads/pos-graduacao.pdf", "Curso Superior"),
    ]
    for url, titulo in casos_es:
        eh_bloq, _ = eh_ensino_medio_ou_superior(url, titulo)
        assert eh_bloq is True
        st, _ = classificar_status_descoberta(url, True, whitelist, bloqueados, titulo=titulo)
        assert st == "Bloqueada"

    # 3. Notícias, comunicados, assessoria, ENEM e ENAMED no INEP bloqueados
    urls_inep_bloq = [
        "https://www.gov.br/inep/pt-br/assessoria-de-comunicacao/noticias/enem/enem-2026",
        "https://www.gov.br/inep/pt-br/comunicados/enamed-2026",
        "https://portal.inep.gov.br/educacao-superior/enade",
        "https://www.gov.br/inep/pt-br/areas-de-atuacao/ensino-medio/saeb",
    ]
    for u in urls_inep_bloq:
        assert eh_url_inep_bloqueada(u) is True
        st, _ = classificar_status_descoberta(u, True, whitelist, bloqueados)
        assert st == "Bloqueada"

    # 4. Ensino Fundamental (5º ao 9º ano) preservado — inclusive frase com "médio em"
    url_ef = "https://www.gov.br/inep/arquivos/caderno-saeb-9o-ano-matematica.pdf"
    titulo_ef = "Simulado SAEB 9º ano - Cálculo do valor médio em Matemática"
    eh_bloq_ef, _ = eh_ensino_medio_ou_superior(url_ef, titulo_ef)
    assert eh_bloq_ef is False
    assert eh_url_inep_bloqueada(url_ef) is False
    st_ef, _ = classificar_status_descoberta(url_ef, True, whitelist, bloqueados, titulo=titulo_ef)
    assert st_ef == "Aprovada"

    # 5. Seed do INEP não inclui mais sitemap de notícias
    root = Path(__file__).resolve().parent.parent
    seeds = carregar_json(root / "config" / "seed_domains.json")["dominios"]
    seed_inep = next(d for d in seeds if "gov.br/inep" in d.get("base_url", ""))
    assert seed_inep["sitemaps"] == []
    assert "sitemap" not in seed_inep["estrategias"]


def test_bloqueia_anos_iniciais_e_outras_disciplinas_mantendo_6a9_mat_lp() -> None:
    whitelist = [".gov.br", ".edu.br", "caeddigital.net"]
    bloqueados = ["scribd.com"]

    # 1. Bloqueio explícito de 1º ao 5º ano / ANA / EF1 / Anos Iniciais
    casos_ai = [
        ("https://portal.educacao.pe.gov.br/simulado-5-ano-mat.pdf", "Simulado SAEB 5º ano"),
        ("https://blogdoprofwarles.com/Simulado/Port/5ºAno-EF/prova.docx", "5ºano EF"),
        ("https://portal.educacao.go.gov.br/saeb-5o-ano.pdf", "Anos Iniciais EF1"),
        ("https://portal.educacao.pe.gov.br/avaliacao-3-ano-ana.pdf", "ANA 3º ano"),
        ("https://portal.educacao.pe.gov.br/caderno-4ano.pdf", "4º ano Matemática"),
    ]
    for url, titulo in casos_ai:
        assert eh_anos_iniciais(url, titulo) is True
        st, _ = classificar_status_descoberta(url, True, whitelist, bloqueados, titulo=titulo)
        assert st == "Bloqueada"

    # 2. Bloqueio explícito de outras disciplinas fora de Matemática e Língua Portuguesa
    casos_disc = [
        ("https://portal.educacao.pe.gov.br/simulado-ciencias-9ano.pdf", "Simulado de Ciências 9º ano"),
        ("https://portal.educacao.pe.gov.br/simulado-historia-8ano.pdf", "Avaliação de História 8º ano"),
        ("https://portal.educacao.pe.gov.br/simulado-geografia-7ano.pdf", "Caderno de Geografia 7º ano"),
        ("https://portal.educacao.pe.gov.br/simulado-ingles-9ano.pdf", "Inglês 9º ano"),
        ("https://portal.educacao.pe.gov.br/biologia-quimica-fisica.pdf", "Física e Química"),
    ]
    for url, titulo in casos_disc:
        assert eh_outra_disciplina_bloqueada(url, titulo) is True
        st, _ = classificar_status_descoberta(url, True, whitelist, bloqueados, titulo=titulo)
        assert st == "Bloqueada"

    # 3. 6º ao 9º ano Matemática e Língua Portuguesa continuam aceitos
    for ano in ("6", "7", "8", "9"):
        u = f"https://portal.educacao.pe.gov.br/simulado-saepe-{ano}ano-matematica.pdf"
        st, _ = classificar_status_descoberta(u, True, whitelist, bloqueados, titulo=f"Simulado {ano}º ano Matemática")
        assert st == "Aprovada"

    # 4. Matriz de descritores não contém mais descritores de 1º ao 5º ano
    root = Path(__file__).resolve().parent.parent
    matriz = carregar_json(root / "config" / "matriz_descritores.json")["descritores"]
    assert len(matriz) > 0
    assert all(not str(d.get("etapa", "")).startswith(("1", "2", "3", "4", "5")) for d in matriz)


def test_bloqueia_manual_aplicador_pgm_e_redirect_google() -> None:
    whitelist = [".gov.br", ".edu.br", "caeddigital.net"]
    bloqueados = ["scribd.com"]

    # 1. Manual do Aplicador com faixa mista 5-9EF / 3-4EM bloqueado
    url_manual = "https://portal.educacao.go.gov.br/wp-content/uploads/2020/03/SAEB2019_Manual_Aplicador_5-9EF_3-4EM_VF.pdf"
    st_manual, _ = classificar_status_descoberta(
        url_manual, True, whitelist, bloqueados, titulo="SAEB2019_Manual_Aplicador_5-9EF_3-4EM_VF"
    )
    assert st_manual == "Bloqueada"

    # 2. Concurso / PGM / Procuradoria bloqueados
    url_pgm = "https://portal.educacao.pe.gov.br/see-divulga-gabarito-definitivo-e-resultado-preliminar-das-provas-objetivas-do-pgm-2026/"
    st_pgm, _ = classificar_status_descoberta(
        url_pgm, False, whitelist, bloqueados, titulo="SEE divulga gabarito do PGM 2026"
    )
    assert st_pgm == "Bloqueada"

    st_proc, _ = classificar_status_descoberta(
        "https://portal.educacao.pe.gov.br/concurso-procuradoria.pdf",
        True,
        whitelist,
        bloqueados,
        titulo="Concurso Procuradoria",
    )
    assert st_proc == "Bloqueada"

    # 3. Redirect www.google.com/url e título de painel genérico ignorados
    url_redir = "https://www.google.com/url?q=https%3A%2F%2Fdados.educacao.mg.gov.br&sa=D&sntz=1"
    assert eh_url_redirect_google(url_redir) is True
    assert eh_link_navegacao_ou_generico(url_redir, "Painel de Resultados Simulados-Saeb") is True
    st_redir, _ = classificar_status_descoberta(
        url_redir, False, whitelist, bloqueados, titulo="Painel de Resultados Simulados-Saeb"
    )
    assert st_redir == "Bloqueada"
    assert eh_link_navegacao_ou_generico(
        "https://dados.educacao.mg.gov.br/saeb", "Painel de Resultados Simulados-Saeb"
    ) is True

