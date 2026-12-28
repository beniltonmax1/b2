"""Orquestrador semanal (cron) e manual do Banco_Simulados_SAEB_SAEPE.

Fluxo executado:
1. Sincroniza matriz de descritores com a aba `Descritores`.
2. Executa busca ativa (`src/discover.py`) e registra novos links em `Fontes_Descobertas`.
3. Carrega índice de deduplicação (Camada 1: hashes PDF; Camadas 2/3: questões existentes).
4. Baixa e processa:
   - PDFs aprovados em `Fontes_Descobertas`;
   - PDFs manuais da pasta `Entrada_PDFs` no Google Drive.
5. Aplica deduplicação em 4 camadas, faz upload de recortes PNG e grava novas questões
   com `status_revisao = "Pendente Revisão"`.
6. Regenera simulados com `atualizacao_automatica = "SIM"` APENAS quando houver mudança
   real no conjunto de questões dos descritores selecionados (comparação de fingerprint).
7. Registra métricas consolidadas em `Log_Execucoes`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import tempfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import requests

from src.dedupe import (
    DedupeConfig,
    dedupe_selecao,
    sha256_bytes,
    verificar_duplicata_questao,
)
from src.discover import (
    ActiveDiscoverer,
    carregar_json,
    eh_etapa_ou_exame_bloqueado,
    eh_link_administrativo,
)
from src.docx_parser import (
    DEFAULT_WARLES_GABARITOS_PATH,
    DocxWarlesParser,
    normalizar_url_download,
    obter_gabarito_warles,
)
from src.parser import PDFQuestionParser
from src.sheets_client import AppsScriptClient

logger = logging.getLogger(__name__)

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_SETTINGS_PATH = ROOT_DIR / "config" / "settings.json"
DEFAULT_SOURCES_PATH = ROOT_DIR / "config" / "sources.json"
DEFAULT_SEED_DOMAINS_PATH = ROOT_DIR / "config" / "seed_domains.json"
DEFAULT_MATRIZ_PATH = ROOT_DIR / "config" / "matriz_descritores.json"
DEFAULT_WARLES_PILOTO_PATH = ROOT_DIR / "config" / "warles_piloto.json"


WARLES_CIRCUIT_BREAKER_LIMITE = 3


def _eh_falha_conexao(exc: BaseException) -> bool:
    """Identifica falhas de rede/conexão para acionamento do circuit breaker."""
    vistos: set[int] = set()
    pilha: list[BaseException] = [exc]
    termos_conexao = (
        "newconnectionerror",
        "connectionerror",
        "network is unreachable",
        "errno 101",
        "timed out",
        "timeout",
        "failed to establish a new connection",
    )
    nomes_conexao = {
        "NewConnectionError",
        "ConnectionError",
        "Timeout",
        "ConnectTimeout",
        "ReadTimeout",
        "TimeoutError",
        "ConnectTimeoutError",
        "ReadTimeoutError",
    }

    while pilha:
        atual = pilha.pop()
        if id(atual) in vistos:
            continue
        vistos.add(id(atual))

        if isinstance(
            atual,
            (
                requests.exceptions.ConnectionError,
                requests.exceptions.Timeout,
                ConnectionError,
                TimeoutError,
            ),
        ):
            return True
        if type(atual).__name__ in nomes_conexao:
            return True
        msg = str(atual).lower()
        if any(termo in msg for termo in termos_conexao):
            return True

        for nxt in (
            getattr(atual, "__cause__", None),
            getattr(atual, "__context__", None),
            getattr(atual, "reason", None),
        ):
            if isinstance(nxt, BaseException):
                pilha.append(nxt)
        for arg in getattr(atual, "args", ()):
            if isinstance(arg, BaseException):
                pilha.append(arg)

    return False


@dataclass
class ResumoExecucao:
    origem: str = "cron_semanal"
    links_descobertos: int = 0
    links_autoaprovados: int = 0
    pdfs_processados: int = 0
    pdfs_duplicados_c1: int = 0
    questoes_novas: int = 0
    duplicatas_bloqueadas_c2_c3: int = 0
    duplicatas_bloqueadas_c4: int = 0
    simulados_regenerados: int = 0
    erros: int = 0
    detalhes: dict[str, Any] = field(default_factory=dict)

    def to_log_dict(self) -> dict[str, Any]:
        return {
            "origem": self.origem,
            "links_descobertos": self.links_descobertos,
            "links_autoaprovados": self.links_autoaprovados,
            "pdfs_processados": self.pdfs_processados,
            "pdfs_duplicados_c1": self.pdfs_duplicados_c1,
            "questoes_novas": self.questoes_novas,
            "duplicatas_bloqueadas_c2_c3": self.duplicatas_bloqueadas_c2_c3,
            "duplicatas_bloqueadas_c4": self.duplicatas_bloqueadas_c4,
            "simulados_regenerados": self.simulados_regenerados,
            "erros": self.erros,
            "detalhes": self.detalhes,
        }


def calcular_fingerprint_questoes(questoes: list[dict[str, Any]]) -> str:
    """Gera fingerprint determinístico do conjunto de questões selecionadas para um simulado."""
    chaves = sorted(
        f"{q.get('id_questao', '')}:{q.get('hash_canonico', '')}:{q.get('gabarito', '')}"
        for q in questoes
    )
    payload = "|".join(chaves).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def filtrar_questoes_para_simulado(
    todas_questoes: list[dict[str, Any]],
    descritores: list[str],
    disciplina: str = "",
    ano_etapa: str = "",
    sistema: str = "",
    apenas_aprovadas: bool = True,
    dedupe_cfg: DedupeConfig | None = None,
) -> list[dict[str, Any]]:
    """Seleciona questões compatíveis com os filtros e aplica dedupe_selecao()."""
    desc_set = {str(d).strip().upper() for d in descritores if str(d).strip()}
    candidatas: list[dict[str, Any]] = []

    for q in todas_questoes:
        if apenas_aprovadas and str(q.get("status_revisao", "")).strip() != "Aprovada":
            continue
        if disciplina and str(q.get("disciplina", "")).strip().lower() != disciplina.strip().lower():
            continue
        if ano_etapa and str(q.get("ano_etapa", "")).strip().lower() != ano_etapa.strip().lower():
            continue
        if sistema and sistema != "SAEB/SAEPE":
            q_sis = str(q.get("sistema", "")).strip().upper()
            if q_sis and q_sis != sistema.strip().upper():
                continue
        if desc_set:
            q_desc = str(q.get("descritor", "")).strip().upper()
            # Aceita tanto código completo (MT-9-D18) quanto sufixo curto (D18)
            q_curto = q_desc.split("-")[-1] if "-" in q_desc else q_desc
            if q_desc not in desc_set and q_curto not in desc_set:
                continue
        candidatas.append(q)

    unicas, _removidas = dedupe_selecao(candidatas, config=dedupe_cfg)
    return unicas


def simulado_precisa_regenerar(
    simulado: dict[str, Any],
    todas_questoes: list[dict[str, Any]],
    dedupe_cfg: DedupeConfig | None = None,
) -> tuple[bool, str, list[dict[str, Any]]]:
    """Verifica se um simulado automático sofreu mudança real nas questões dos seus descritores."""
    if str(simulado.get("atualizacao_automatica", "")).strip().upper() != "SIM":
        return False, "", []

    raw_desc = simulado.get("descritores_json", "[]")
    descritores = json.loads(raw_desc) if isinstance(raw_desc, str) else list(raw_desc or [])

    selecionadas = filtrar_questoes_para_simulado(
        todas_questoes=todas_questoes,
        descritores=descritores,
        disciplina=str(simulado.get("disciplina", "") or ""),
        ano_etapa=str(simulado.get("ano_etapa", "") or ""),
        sistema=str(simulado.get("sistema", "") or ""),
        apenas_aprovadas=True,
        dedupe_cfg=dedupe_cfg,
    )
    if not selecionadas:
        return False, "", []

    qtd_max = int(simulado.get("quantidade_questoes") or 0)
    if qtd_max > 0:
        selecionadas = selecionadas[:qtd_max]

    novo_fp = calcular_fingerprint_questoes(selecionadas)
    antigo_fp = str(simulado.get("fingerprint_questoes", "") or "").strip()
    mudou = novo_fp != antigo_fp
    return mudou, novo_fp, selecionadas


class MonitorPipeline:
    """Pipeline principal de monitoramento, extração, deduplicação e atualização de simulados."""

    def __init__(
        self,
        settings_path: Path | str = DEFAULT_SETTINGS_PATH,
        sources_path: Path | str = DEFAULT_SOURCES_PATH,
        seed_domains_path: Path | str = DEFAULT_SEED_DOMAINS_PATH,
        matriz_path: Path | str = DEFAULT_MATRIZ_PATH,
        client: AppsScriptClient | None = None,
        discoverer: ActiveDiscoverer | None = None,
        parser: PDFQuestionParser | None = None,
        session: requests.Session | None = None,
        regenerador_callback: Any | None = None,
        warles_piloto_path: Path | str | None = None,
        warles_gabaritos_path: Path | str | None = DEFAULT_WARLES_GABARITOS_PATH,
        docx_parser: DocxWarlesParser | None = None,
        warles_piloto_ativo: bool | None = None,
    ) -> None:
        self.settings = carregar_json(settings_path)
        self.sources_cfg = carregar_json(sources_path)
        self.matriz_cfg = carregar_json(matriz_path)
        self.dedupe_cfg = DedupeConfig.from_settings(settings_path)

        self.http_cfg = self.settings.get("http", {})
        self.timeout = int(self.http_cfg.get("timeout_segundos", 25))
        self.max_pdf_bytes = int(self.http_cfg.get("tamanho_maximo_pdf_mb", 35)) * 1024 * 1024

        desc_cfg = self.settings.get("descoberta", {})
        piloto_cfg_ativo = desc_cfg.get(
            "warles_docx_piloto_ativo",
            self.settings.get("warles_docx_piloto_ativo", False),
        )
        self.warles_piloto_ativo = (
            bool(piloto_cfg_ativo) if warles_piloto_ativo is None else bool(warles_piloto_ativo)
        )
        max_piloto_cfg = int(
            desc_cfg.get(
                "max_warles_docx_por_rodada",
                self.settings.get("max_warles_docx_por_rodada", 12),
            )
        )
        # Respeita max_warles_docx_por_rodada configurado (com teto de segurança de 35 por rodada)
        self.max_warles_docx_por_rodada = min(35, max(0, max_piloto_cfg))

        # Prioriza warles_piloto_path explícito (testes/override), depois warles_lote_arquivo
        # de config/settings.json e por fim warles_piloto_path/DEFAULT_WARLES_PILOTO_PATH.
        self.warles_piloto_cfg: dict[str, Any] = {}
        caminho_lote: Path | str | None = warles_piloto_path
        if caminho_lote is None:
            lote_cfg = (
                desc_cfg.get("warles_lote_arquivo")
                or self.settings.get("warles_lote_arquivo")
                or desc_cfg.get("warles_piloto_path")
                or self.settings.get("warles_piloto_path")
            )
            if lote_cfg:
                cand_lote = Path(lote_cfg)
                caminho_lote = cand_lote if cand_lote.is_absolute() else (ROOT_DIR / cand_lote)
            else:
                caminho_lote = DEFAULT_WARLES_PILOTO_PATH
        if caminho_lote:
            piloto_p = Path(caminho_lote)
            if piloto_p.exists():
                self.warles_piloto_cfg = carregar_json(piloto_p)
        self.warles_gabaritos_path = warles_gabaritos_path

        self.session = session or requests.Session()
        self.session.headers.update(
            {"User-Agent": self.settings.get("user_agent", "BancoSimuladosSAEBSAEPEBot/1.0")}
        )
        self.client = client or AppsScriptClient(session=self.session)
        self.discoverer = discoverer or ActiveDiscoverer(
            settings_path=settings_path,
            seed_domains_path=seed_domains_path,
            session=self.session,
        )
        self.parser = parser or PDFQuestionParser(
            settings_path=settings_path,
            matriz_path=matriz_path,
        )
        self.docx_parser = docx_parser or DocxWarlesParser(
            settings_path=settings_path,
            matriz_path=matriz_path,
        )
        self.regenerador_callback = regenerador_callback

    def _baixar_pdf_http(self, url: str) -> bytes | None:
        resp = self.session.get(url, timeout=self.timeout, stream=True)
        resp.raise_for_status()
        chunks: list[bytes] = []
        total = 0
        for chunk in resp.iter_content(chunk_size=65536):
            if not chunk:
                continue
            total += len(chunk)
            if total > self.max_pdf_bytes:
                logger.warning("PDF excede limite configurado (%s bytes): %s", self.max_pdf_bytes, url)
                return None
            chunks.append(chunk)
        conteudo = b"".join(chunks)
        if not conteudo.startswith(b"%PDF"):
            logger.info("Conteúdo baixado não é PDF válido: %s", url)
            return None
        return conteudo

    def _baixar_docx_http(self, url: str) -> bytes | None:
        url_req = normalizar_url_download(url)
        resp = self.session.get(url_req, timeout=self.timeout, stream=True)
        resp.raise_for_status()
        chunks: list[bytes] = []
        total = 0
        for chunk in resp.iter_content(chunk_size=65536):
            if not chunk:
                continue
            total += len(chunk)
            if total > self.max_pdf_bytes:
                logger.warning("DOCX excede limite configurado (%s bytes): %s", self.max_pdf_bytes, url)
                return None
            chunks.append(chunk)
        conteudo = b"".join(chunks)
        if not conteudo.startswith(b"PK\x03\x04"):
            logger.info("Conteúdo baixado não é DOCX/ZIP válido: %s", url)
            return None
        return conteudo

    def _baixar_html_http(self, url: str) -> str:
        resp = self.session.get(url, timeout=self.timeout)
        resp.raise_for_status()
        return resp.text or ""

    def _registrar_questoes_extraidas(
        self,
        questoes: list[Any],
        indice_questoes: list[dict[str, Any]],
        resumo: ResumoExecucao,
        dry_run: bool,
    ) -> None:
        """Aplica Camadas 2/3 -> Upload PNGs -> Camada 4 para questões extraídas (PDF ou DOCX)."""
        lote_para_envio: list[dict[str, Any]] = []
        for q in questoes:
            rec = q.to_sheet_record()
            eh_dup, motivo, _ref = verificar_duplicata_questao(
                rec, indice_questoes, config=self.dedupe_cfg
            )
            if eh_dup:
                resumo.duplicatas_bloqueadas_c2_c3 += 1
                # Se for duplicata exata por hash_canonico, envia ao Apps Script (Camada 4)
                # para anexar fonte extra em "fontes_associadas" sem criar linha duplicada.
                if motivo.startswith("camada2_hash_canonico"):
                    lote_para_envio.append(rec)
                continue

            if q.tem_imagem and not dry_run and self.client.configurado:
                if q.caminho_recorte_png:
                    try:
                        # Envia o PNG original sem perda ao Google Drive (evita degradar nitidez)
                        rec["url_imagem"] = self.client.upload_recorte_png(q.caminho_recorte_png)
                    except Exception as exc:
                        logger.warning(
                            "Falha no upload do recorte PNG %s: %s", q.caminho_recorte_png, exc
                        )
                if q.caminho_recorte_completo_png:
                    try:
                        url_completa = self.client.upload_recorte_png(q.caminho_recorte_completo_png)
                        if not rec.get("url_imagem"):
                            rec["url_imagem"] = url_completa
                        else:
                            obs = rec.get("observacoes", "")
                            rec["observacoes"] = f"{obs} | png_completo={url_completa}".strip(" |")
                    except Exception as exc:
                        logger.warning(
                            "Falha no upload do PNG completo %s: %s",
                            q.caminho_recorte_completo_png,
                            exc,
                        )

            lote_para_envio.append(rec)
            indice_questoes.append(rec)

        if lote_para_envio:
            if not dry_run and self.client.configurado:
                resp = self.client.upsert_questoes(lote_para_envio, origem=resumo.origem)
                resumo.questoes_novas += int(resp.get("inseridas", 0))
                resumo.duplicatas_bloqueadas_c4 += int(resp.get("duplicatas_bloqueadas_c4", 0))
            else:
                resumo.questoes_novas += len(lote_para_envio)

    def _processar_pdf_bytes(
        self,
        pdf_bytes: bytes,
        fonte_label: str,
        hashes_pdf: set[str],
        indice_questoes: list[dict[str, Any]],
        resumo: ResumoExecucao,
        dry_run: bool,
        recortes_dir: Path,
        sistema_padrao: str = "",
        disciplina_padrao: str = "",
        ano_padrao: str = "",
    ) -> str:
        """Aplica Camada 1 -> Parser -> Camadas 2/3 -> Upload recortes -> Camada 4."""
        sha_pdf = sha256_bytes(pdf_bytes)

        # Camada 1: deduplicação do PDF por SHA-256 antes de abrir/ler
        if sha_pdf in hashes_pdf:
            resumo.pdfs_duplicados_c1 += 1
            logger.info("[Camada 1] PDF idêntico já processado (%s): %s", sha_pdf[:12], fonte_label)
            return sha_pdf

        questoes = self.parser.extrair_de_bytes(
            pdf_bytes=pdf_bytes,
            fonte_principal=fonte_label,
            diretorio_recortes=recortes_dir,
            sistema_padrao=sistema_padrao,
            disciplina_padrao=disciplina_padrao,
            ano_padrao=ano_padrao,
        )
        resumo.pdfs_processados += 1
        hashes_pdf.add(sha_pdf)
        self._registrar_questoes_extraidas(questoes, indice_questoes, resumo, dry_run)
        return sha_pdf

    def _processar_docx_warles_bytes(
        self,
        docx_bytes: bytes,
        fonte_label: str,
        hashes_pdf: set[str],
        indice_questoes: list[dict[str, Any]],
        resumo: ResumoExecucao,
        dry_run: bool,
        recortes_dir: Path,
        gabarito_mapa: dict[int, str] | None = None,
        sistema_padrao: str = "SAEB",
        disciplina_padrao: str = "",
        ano_padrao: str = "",
        titulo_post: str = "",
    ) -> str:
        """Processa um simulado .docx do piloto Warles reaproveitando deduplicação C1/C2/C3/C4."""
        sha_docx = sha256_bytes(docx_bytes)
        if sha_docx in hashes_pdf:
            resumo.pdfs_duplicados_c1 += 1
            logger.info("[Camada 1] DOCX idêntico já processado (%s): %s", sha_docx[:12], fonte_label)
            return sha_docx

        questoes = self.docx_parser.extrair_de_bytes(
            docx_bytes=docx_bytes,
            fonte_principal=fonte_label,
            diretorio_recortes=recortes_dir,
            gabarito_mapa=gabarito_mapa,
            sistema_padrao=sistema_padrao,
            disciplina_padrao=disciplina_padrao,
            ano_padrao=ano_padrao,
            titulo_post=titulo_post,
        )
        resumo.pdfs_processados += 1
        hashes_pdf.add(sha_docx)
        self._registrar_questoes_extraidas(questoes, indice_questoes, resumo, dry_run)
        return sha_docx

    def executar(self, origem: str = "cron_semanal", dry_run: bool = False) -> ResumoExecucao:
        """Executa o fluxo completo de descoberta, extração, deduplicação e atualização."""
        resumo = ResumoExecucao(origem=origem)
        erros_lista: list[str] = []

        # 1. Sincroniza matriz de descritores
        if not dry_run and self.client.configurado:
            try:
                self.client.sincronizar_descritores(self.matriz_cfg.get("descritores", []))
            except Exception as exc:
                resumo.erros += 1
                erros_lista.append(f"sincronizar_descritores: {exc}")

        # 2. Busca ativa de novos links
        try:
            descobertos = self.discoverer.executar_descoberta(
                fontes_curadas=self.sources_cfg.get("fontes", [])
            )
            resumo.links_descobertos = len(descobertos)
            resumo.links_autoaprovados = sum(1 for d in descobertos if d.status == "Aprovada")
            if not dry_run and self.client.configurado and descobertos:
                self.client.upsert_fontes_descobertas([d.to_dict() for d in descobertos])
        except Exception as exc:
            resumo.erros += 1
            erros_lista.append(f"descoberta: {exc}")
            descobertos = []

        # 3. Carrega índice de deduplicação
        hashes_pdf: set[str] = set()
        indice_questoes: list[dict[str, Any]] = []
        if not dry_run and self.client.configurado:
            try:
                idx = self.client.listar_hashes_existentes()
                hashes_pdf = set(idx.get("hashes_pdf", []))
                indice_questoes = list(idx.get("questoes_indice", []))
            except Exception as exc:
                resumo.erros += 1
                erros_lista.append(f"listar_hashes_existentes: {exc}")

        with tempfile.TemporaryDirectory(prefix="saeb_recortes_") as tmpdir:
            recortes_dir = Path(tmpdir)

            # 4a. Processa PDFs com status "Aprovada" em Fontes_Descobertas
            fontes_aprovadas: list[dict[str, Any]] = []
            if not dry_run and self.client.configurado:
                try:
                    fontes_aprovadas = self.client.listar_fontes_descobertas(status="Aprovada")
                except Exception as exc:
                    resumo.erros += 1
                    erros_lista.append(f"listar_fontes_descobertas: {exc}")
            else:
                fontes_aprovadas = [d.to_dict() for d in descobertos if d.status == "Aprovada"]

            for fonte in fontes_aprovadas:
                url = str(fonte.get("url", "") or "").strip()
                if not url:
                    continue
                titulo_fonte = str(fonte.get("titulo", "") or "").strip()
                if eh_link_administrativo(url, titulo_fonte):
                    logger.info(
                        "[Filtro administrativo] Ignorando PDF administrativo/licitatório aprovado anteriormente: %s",
                        url,
                    )
                    continue
                bloq_etapa, motivo_etapa = eh_etapa_ou_exame_bloqueado(url, titulo_fonte)
                if bloq_etapa:
                    logger.info(
                        "[Filtro etapa/exame] Ignorando PDF fora do foco EF 5º-9º (%s): %s",
                        motivo_etapa,
                        url,
                    )
                    continue
                try:
                    pdf_bytes = self._baixar_pdf_http(url)
                    if not pdf_bytes:
                        continue
                    sha_pdf = self._processar_pdf_bytes(
                        pdf_bytes=pdf_bytes,
                        fonte_label=url,
                        hashes_pdf=hashes_pdf,
                        indice_questoes=indice_questoes,
                        resumo=resumo,
                        dry_run=dry_run,
                        recortes_dir=recortes_dir,
                        sistema_padrao=str(fonte.get("sistema_sugerido", "") or ""),
                        disciplina_padrao=str(fonte.get("disciplina_sugerida", "") or ""),
                        ano_padrao=str(fonte.get("ano_sugerido", "") or ""),
                    )
                    if not dry_run and self.client.configurado:
                        self.client.marcar_fonte_processada(
                            id_descoberta=str(fonte.get("id_descoberta", "")),
                            url=url,
                            sha256_arquivo=sha_pdf,
                            status="Processada",
                        )
                except Exception as exc:
                    resumo.erros += 1
                    erros_lista.append(f"pdf_http({url}): {exc}")

            # 4b. Processa PDFs manuais da pasta "Entrada_PDFs" no Google Drive
            if not dry_run and self.client.configurado:
                try:
                    arquivos_drive = self.client.listar_entrada_pdfs()
                except Exception as exc:
                    resumo.erros += 1
                    erros_lista.append(f"listar_entrada_pdfs: {exc}")
                    arquivos_drive = []

                for arq in arquivos_drive:
                    file_id = str(arq.get("file_id", "") or "")
                    nome = str(arq.get("nome", "") or file_id)
                    try:
                        nome_real, pdf_bytes = self.client.baixar_arquivo_drive(file_id)
                        self._processar_pdf_bytes(
                            pdf_bytes=pdf_bytes,
                            fonte_label=f"GoogleDrive/Entrada_PDFs/{nome_real}",
                            hashes_pdf=hashes_pdf,
                            indice_questoes=indice_questoes,
                            resumo=resumo,
                            dry_run=dry_run,
                            recortes_dir=recortes_dir,
                        )
                        self.client.mover_pdf_processado(file_id)
                    except Exception as exc:
                        resumo.erros += 1
                        erros_lista.append(f"entrada_pdfs({nome}): {exc}")

            # 4c. Piloto controlado: simulados .docx do Prof. Warles (máx. 3 por rodada)
            if self.warles_piloto_ativo and self.max_warles_docx_por_rodada > 0:
                entradas_piloto = [
                    item
                    for item in self.warles_piloto_cfg.get("simulados", [])
                    if item.get("ativo", True)
                ][: self.max_warles_docx_por_rodada]

                html_cache: dict[str, str] = {}
                falhas_conexao_consecutivas = 0
                for entrada in entradas_piloto:
                    url_dl = str(entrada.get("url_download", "") or "").strip()
                    url_post = str(entrada.get("url_post", "") or "").strip()
                    titulo_sim = str(entrada.get("titulo", "") or "").strip()
                    disc_sim = str(entrada.get("disciplina", "") or "").strip()
                    ano_sim = str(entrada.get("ano_etapa", "") or "").strip()
                    if not url_dl:
                        continue
                    if eh_link_administrativo(url_dl, titulo_sim):
                        logger.info("[Piloto Warles] Ignorando link administrativo: %s", url_dl)
                        continue
                    bloq_etapa, motivo_etapa = eh_etapa_ou_exame_bloqueado(
                        url_dl, f"{titulo_sim} {ano_sim} {disc_sim}".strip()
                    )
                    if bloq_etapa:
                        logger.info(
                            "[Piloto Warles] Ignorando etapa/disciplina fora de 6º-9º Mat/LP (%s): %s",
                            motivo_etapa,
                            url_dl,
                        )
                        continue
                    try:
                        docx_bytes = self._baixar_docx_http(url_dl)
                        falhas_conexao_consecutivas = 0
                        if not docx_bytes:
                            continue
                        sha_cand = sha256_bytes(docx_bytes)
                        if sha_cand in hashes_pdf:
                            resumo.pdfs_duplicados_c1 += 1
                            logger.info(
                                "[Piloto Warles][Camada 1] DOCX já processado (%s): %s",
                                sha_cand[:12],
                                url_dl,
                            )
                            continue

                        gabarito_mapa = obter_gabarito_warles(
                            url_download=url_dl,
                            url_post=url_post,
                            gabaritos_path=self.warles_gabaritos_path,
                            http_get=self._baixar_html_http,
                            html_cache=html_cache,
                        )

                        self._processar_docx_warles_bytes(
                            docx_bytes=docx_bytes,
                            fonte_label=url_dl,
                            hashes_pdf=hashes_pdf,
                            indice_questoes=indice_questoes,
                            resumo=resumo,
                            dry_run=dry_run,
                            recortes_dir=recortes_dir,
                            gabarito_mapa=gabarito_mapa,
                            sistema_padrao=str(entrada.get("sistema", "SAEB") or "SAEB"),
                            disciplina_padrao=disc_sim,
                            ano_padrao=ano_sim,
                            titulo_post=titulo_sim,
                        )
                    except Exception as exc:
                        logger.warning("[Piloto Warles] Falha em %s: %s", url_dl, exc)
                        resumo.erros += 1
                        erros_lista.append(f"warles_docx({url_dl}): {exc}")
                        if _eh_falha_conexao(exc):
                            falhas_conexao_consecutivas += 1
                            if falhas_conexao_consecutivas >= WARLES_CIRCUIT_BREAKER_LIMITE:
                                aviso_cb = (
                                    f"[Piloto Warles] Circuit breaker acionado após "
                                    f"{falhas_conexao_consecutivas} falhas consecutivas de conexão; "
                                    f"interrompendo downloads restantes."
                                )
                                logger.warning(aviso_cb)
                                erros_lista.append(f"warles_circuit_breaker: {aviso_cb}")
                                break
                        else:
                            falhas_conexao_consecutivas = 0

        # 5. Regeneração condicional de simulados com atualizacao_automatica = "SIM"
        if not dry_run and self.client.configurado:
            try:
                simulados = self.client.listar_simulados()
                todas_questoes = self.client.listar_questoes(status_revisao="Aprovada")
                for sim in simulados:
                    mudou, novo_fp, selecionadas = simulado_precisa_regenerar(
                        sim, todas_questoes, dedupe_cfg=self.dedupe_cfg
                    )
                    if not mudou:
                        continue
                    logger.info(
                        "Mudança real detectada nos descritores do simulado %s; regenerando.",
                        sim.get("id_simulado"),
                    )
                    if self.regenerador_callback is not None:
                        self.regenerador_callback(sim, selecionadas, novo_fp)
                    else:
                        from src.gerar_simulado import regenerar_simulado_existente

                        regenerar_simulado_existente(
                            simulado=sim,
                            questoes=selecionadas,
                            novo_fingerprint=novo_fp,
                            client=self.client,
                        )
                    resumo.simulados_regenerados += 1
            except Exception as exc:
                resumo.erros += 1
                erros_lista.append(f"regeneracao_simulados: {exc}")

        resumo.detalhes = {"erros_lista": erros_lista}

        # 6. Registra Log_Execucoes
        if not dry_run and self.client.configurado:
            try:
                self.client.registrar_log(resumo.to_log_dict())
            except Exception as exc:
                logger.error("Falha ao gravar Log_Execucoes: %s", exc)

        return resumo


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    parser = argparse.ArgumentParser(description="Monitor semanal Banco_Simulados_SAEB_SAEPE")
    parser.add_argument("--origem", default="cron_semanal", help="Origem da execução (cron_semanal/manual)")
    parser.add_argument("--dry-run", action="store_true", help="Executa sem gravar na planilha")
    args = parser.parse_args()

    pipeline = MonitorPipeline()
    resumo = pipeline.executar(origem=args.origem, dry_run=args.dry_run)
    print(json.dumps(asdict(resumo), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
