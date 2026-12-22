"""Cliente HTTP para o Web App Google Apps Script do Banco_Simulados_SAEB_SAEPE."""

from __future__ import annotations

import base64
import os
from pathlib import Path
from typing import Any

import requests


class SheetsClientError(RuntimeError):
    """Erro de comunicação ou autenticação com o Apps Script Web App."""


class AppsScriptClient:
    """Cliente autenticado por token para todas as operações nas 6 abas e no Google Drive."""

    def __init__(
        self,
        webapp_url: str | None = None,
        token: str | None = None,
        timeout: int = 45,
        session: requests.Session | None = None,
    ) -> None:
        self.webapp_url = (webapp_url or os.getenv("APPS_SCRIPT_URL", "")).strip()
        self.token = (token or os.getenv("APPS_SCRIPT_TOKEN", "")).strip()
        self.timeout = timeout
        self.session = session or requests.Session()

    @property
    def configurado(self) -> bool:
        return bool(self.webapp_url and self.token)

    def _exigir_configuracao(self) -> None:
        if not self.configurado:
            raise SheetsClientError(
                "APPS_SCRIPT_URL e APPS_SCRIPT_TOKEN precisam estar configurados."
            )

    def _get(self, action: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self._exigir_configuracao()
        query = {"action": action, "token": self.token}
        if params:
            query.update({k: v for k, v in params.items() if v is not None})
        resp = self.session.get(self.webapp_url, params=query, timeout=self.timeout)
        resp.raise_for_status()
        data = resp.json()
        if not data.get("ok"):
            raise SheetsClientError(f"Erro Apps Script GET({action}): {data.get('error')}")
        return data

    def _post(self, action: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        self._exigir_configuracao()
        body = {"action": action, "token": self.token}
        if payload:
            body.update(payload)
        resp = self.session.post(self.webapp_url, json=body, timeout=self.timeout)
        resp.raise_for_status()
        data = resp.json()
        if not data.get("ok"):
            raise SheetsClientError(f"Erro Apps Script POST({action}): {data.get('error')}")
        return data

    def ping(self) -> dict[str, Any]:
        return self._get("ping")

    def listar_hashes_existentes(self) -> dict[str, Any]:
        return self._get("listar_hashes_existentes")

    def listar_questoes(self, **filtros: Any) -> list[dict[str, Any]]:
        return self._get("listar_questoes", filtros).get("questoes", [])

    def listar_fontes_descobertas(self, status: str | None = None) -> list[dict[str, Any]]:
        return self._get("listar_fontes_descobertas", {"status": status}).get(
            "fontes_descobertas", []
        )

    def listar_simulados(self) -> list[dict[str, Any]]:
        return self._get("listar_simulados").get("simulados", [])

    def upsert_fontes_descobertas(self, fontes: list[dict[str, Any]]) -> dict[str, Any]:
        if not fontes:
            return {"ok": True, "adicionadas": 0, "auto_aprovadas": 0, "ignoradas_existentes": 0}
        return self._post("upsert_fontes_descobertas", {"fontes": fontes})

    def upsert_questoes(
        self, questoes: list[dict[str, Any]], origem: str = "monitor_semanal"
    ) -> dict[str, Any]:
        if not questoes:
            return {"ok": True, "inseridas": 0, "duplicatas_bloqueadas_c4": 0}
        return self._post("upsert_questoes", {"questoes": questoes, "origem": origem})

    def sincronizar_descritores(self, descritores: list[dict[str, Any]]) -> dict[str, Any]:
        return self._post("sincronizar_descritores", {"descritores": descritores})

    def marcar_fonte_processada(
        self,
        id_descoberta: str = "",
        url: str = "",
        sha256_arquivo: str = "",
        status: str = "Processada",
    ) -> dict[str, Any]:
        return self._post(
            "marcar_fonte_processada",
            {
                "id_descoberta": id_descoberta,
                "url": url,
                "sha256_arquivo": sha256_arquivo,
                "status": status,
            },
        )

    def registrar_simulado(self, simulado: dict[str, Any]) -> dict[str, Any]:
        return self._post("registrar_simulado", {"simulado": simulado})

    def registrar_log(self, log: dict[str, Any]) -> dict[str, Any]:
        return self._post("registrar_log", {"log": log})

    # Integração com Google Drive via Apps Script (pasta Entrada_PDFs, Recortes_PNG e Simulados)
    def listar_entrada_pdfs(self) -> list[dict[str, Any]]:
        return self._get("listar_entrada_pdfs").get("arquivos", [])

    def baixar_arquivo_drive(self, file_id: str) -> tuple[str, bytes]:
        data = self._get("baixar_arquivo_drive", {"file_id": file_id})
        conteudo = base64.b64decode(data["conteudo_base64"])
        return data.get("nome", f"{file_id}.pdf"), conteudo

    def mover_pdf_processado(self, file_id: str) -> dict[str, Any]:
        return self._post("mover_pdf_processado", {"file_id": file_id})

    def upload_recorte_png(self, caminho_png: Path | str, nome_arquivo: str | None = None) -> str:
        path = Path(caminho_png)
        encoded = base64.b64encode(path.read_bytes()).decode("ascii")
        resp = self._post(
            "upload_recorte_png",
            {
                "nome_arquivo": nome_arquivo or path.name,
                "conteudo_base64": encoded,
            },
        )
        return str(resp.get("url", ""))

    def upload_simulado(
        self, caminho: Path | str, mime_type: str, nome_arquivo: str | None = None
    ) -> str:
        path = Path(caminho)
        encoded = base64.b64encode(path.read_bytes()).decode("ascii")
        resp = self._post(
            "upload_simulado",
            {
                "nome_arquivo": nome_arquivo or path.name,
                "mime_type": mime_type,
                "conteudo_base64": encoded,
            },
        )
        return str(resp.get("url", ""))
