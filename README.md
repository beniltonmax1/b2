# Banco_Simulados_SAEB_SAEPE

Banco automatizado de questões de múltipla escolha de **Matemática** e **Língua Portuguesa** (**SAEB** e **SAEPE**, **5º ao 9º ano**), organizado por descritores em uma planilha **Google Sheets** e operado via **PWA estático no GitHub Pages**, com execução 100% em nuvem via **GitHub Actions (Python 3.12)**, busca ativa de novos links públicos, deduplicação rigorosa em 4 camadas e geração de simulados prontos em **PDF** (versão do aluno e gabarito do professor), **Word (.docx)** e **PowerPoint (.pptx)**.

---

## Árvore de Pastas

```text
b2/   # (pasta local: banco-simulados-saeb-saepe/)
├── .github/
│   └── workflows/
│       ├── monitor_fontes.yml     # Cron semanal (domingo 03:00 BRT) + execução manual
│       ├── gerar_simulado.yml     # Geração de PDF/DOCX/PPTX disparada pelo PWA ou manual
│       ├── pages.yml              # Deploy automático de /webapp no GitHub Pages
│       └── ci.yml                 # Testes unitários (pytest) em Python 3.12
├── assets/
│   ├── README.md                  # Instruções para assets/cabecalho.png (opcional)
│   └── cabecalho.png              # (opcional) Cabeçalho institucional nos simulados
├── config/
│   ├── settings.json              # Limiares de deduplicação, whitelist, bloqueios e consultas
│   ├── sources.json               # Fontes públicas curadas iniciais (INEP, SAEPE/CAEd, SEEs)
│   ├── seed_domains.json          # Domínios semente (sitemap.xml, RSS, WordPress/CMS APIs)
│   └── matriz_descritores.json    # Matriz SAEB/SAEPE de Matemática e Língua Portuguesa
├── src/
│   ├── __init__.py
│   ├── discover.py                # Busca ativa (sitemap/RSS/CMS + API opcional + robots.txt)
│   ├── dedupe.py                  # Deduplicação em 4 camadas + dedupe_selecao()
│   ├── parser.py                  # Extração híbrida PyMuPDF (texto + recorte PNG)
│   ├── sheets_client.py           # Cliente HTTP autenticado para apps-script.gs
│   ├── monitor.py                 # Orquestrador semanal/manual + regeneração condicional
│   ├── gerar_simulado.py          # CLI de geração de simulados (PDF/DOCX/PPTX)
│   └── generators/
│       ├── __init__.py
│       ├── common.py              # dedupe_selecao(), resolução de imagens e cabeçalho
│       ├── pdf_gen.py             # HTML/CSS -> PDF (versão do aluno + gabarito do professor)
│       ├── docx_gen.py            # Word (.docx) editável preservando figuras
│       └── pptx_gen.py            # PowerPoint (.pptx) 1 questão/slide + gabarito final
├── tests/
│   ├── test_dedupe.py             # Testes de deduplicação matemática ("2 + 3" vs "2 - 3") e figuras
│   ├── test_discover.py           # Testes de sitemap, CMS, robots.txt, paywall e whitelist
│   ├── test_parser.py             # Testes de extração PyMuPDF e recorte PNG
│   └── test_monitor.py            # Testes de regeneração condicional e Camada 1 / Drive
├── webapp/                        # PWA estático (HTML/CSS/JS puro para GitHub Pages)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   ├── manifest.json
│   └── sw.js
├── apps-script.gs                 # Web App Google Sheets (6 abas + LockService + Entrada_PDFs)
├── pyproject.toml
├── requirements.txt
└── README.md
```

- **Extração visual fiel sem perda (`config/settings.json` → `"images"`)**:
  - Renderiza figuras raster, desenhos vetoriais (`page.get_drawings()`) e textos/rótulos próximos (vértices, eixos, ângulos, unidades, legendas e balões de tirinhas) diretamente do PDF original em **300 DPI**, RGB, formato **PNG sem perda** (sem conversão para JPEG, binarização ou filtros destrutivos), com margem `crop_padding_pt: 8` e fallback opcional do bloco inteiro da questão (`fallback_full_question_png: true`);
  - Imagens acima de `max_image_bytes_for_sheet_or_repo` são armazenadas diretamente no Google Drive (`Recortes_PNG`) sem degradar nitidez;
  - O cálculo de hash perceptual (`dHash`/`pHash`) em `src/dedupe.py` atua exclusivamente sobre cópia em memória, e os geradores (PDF/DOCX/PPTX) e o PWA preservam a proporção original exata (`max-width: 100%; height: auto;`).

---

## Deduplicação Rigorosa em 4 Camadas

1. **Camada 1 — Hash SHA-256 do arquivo PDF (`src/dedupe.py`)**: calculado antes da leitura no PyMuPDF. Cópias idênticas de um mesmo PDF hospedadas em sites diferentes ou enviadas duas vezes para `Entrada_PDFs` são descartadas instantaneamente.
2. **Camada 2 — Hash SHA-256 canônico matemático (`src/dedupe.py`)**: combina enunciado + alternativas normalizados removendo numeração de questão (`Questão 01`, `12)`), cabeçalhos, tags de descritor (`(D15)`, `[MT-9-D18]`), acentos e espaços extras, **preservando obrigatoriamente dígitos e operadores matemáticos** (`+`, `-`, `*`, `/`, `^`, `=`, `<`, `>`, `<=`, `>=`, `!=`, `√`, `∛`, `±`, `%`, `π`). Assim, `"2 + 3"` e `"2 - 3"` nunca colidem.
3. **Camada 3 — Similaridade aproximada + Hash perceptual PNG (`src/dedupe.py`)**:
   - Usa `rapidfuzz` (limiar padrão `0.93`, configurável em `config/settings.json`) para pegar duplicatas com ruído de OCR;
   - Compara a **assinatura matemática** antes de aprovar qualquer match aproximado (impede falso positivo entre `"2 + 3"` e `"2 - 3"`);
   - Para questões com figura/gráfico/tabela, exige também equivalência visual por **dHash/pHash** do recorte PNG, evitando falsos positivos em enunciados genéricos como *"Observe a figura abaixo"*.
4. **Camada 4 — Idempotência com `LockService` + `dedupe_selecao()`**:
   - No `apps-script.gs`, todas as escritas usam `LockService.getScriptLock()`: questões já existentes não são gravadas novamente, a nova origem é adicionada em `fontes_associadas` e o bloqueio é contabilizado em `Log_Execucoes`;
   - Antes de gerar qualquer simulado (no PWA e nos geradores PDF/DOCX/PPTX), `dedupe_selecao()` faz uma checagem final garantindo zero duplicidade na prova entregue.

---

## Frequência Agendada (Conversão BRT / UTC)

O workflow `.github/workflows/monitor_fontes.yml` roda **uma única vez por semana** usando cron em **UTC** (padrão do GitHub Actions), além de permitir execução manual sob demanda via `workflow_dispatch`:

```yaml
on:
  schedule:
    # Todo domingo às 03:00 BRT (UTC-3) => 06:00 UTC
    - cron: "0 6 * * 0"
```

### Como alterar o dia e horário (BRT → UTC)

O horário oficial de Brasília (**BRT**) é **UTC-3** (some **+3 horas** ao horário desejado em BRT):

| Horário desejado (BRT) | Expressão `cron` (UTC) | Observação |
|---|---|---|
| Domingo às 03:00 BRT (padrão) | `0 6 * * 0` | Baixo tráfego, pronto para segunda-feira |
| Sábado às 22:00 BRT | `0 1 * * 0` | 22h + 3h = 01h UTC do domingo (`0`) |
| Segunda às 05:00 BRT | `0 8 * * 1` | `1` = segunda-feira |
| Quarta às 02:30 BRT | `30 5 * * 3` | `3` = quarta-feira |

> **Regeneração inteligente:** simulados marcados com `atualizacao_automatica = "SIM"` na aba `Simulados_Gerados` só são regenerados se houver mudança real nas questões aprovadas dos descritores selecionados (comparação por `fingerprint_questoes`).

---

## Busca Ativa na Web (Modo Gratuito + API Opcional)

O módulo `src/discover.py` combina duas estratégias:

1. **Modo gratuito padrão (sem API paga obrigatória)**:
   - Lê `sitemap.xml` (inclusive `sitemap_index.xml` e `.xml.gz`), feeds RSS/Atom, APIs abertas de CMS (ex.: WordPress REST API `/wp-json/wp/v2/...`) e páginas índice configuradas em `config/seed_domains.json` e `config/sources.json`;
   - Respeita `robots.txt` e descarta domínios com paywall/login/anti-bot (`scribd.com`, `docsity.com`, `passeidireto.com` etc.).
2. **Busca ativa opcional via API Secret**:
   - Se você configurar `SEARCH_API_KEY` nos GitHub Secrets, o script executa adicionalmente as consultas configuradas em `config/settings.json` (`consultas_busca_opcional`) usando uma API oficial (`google_cse`, `serper` ou `brave`), **sem nunca raspar páginas HTML do Google** (evita bloqueios/CAPTCHA);
   - Se `SEARCH_API_KEY` não estiver definido, ocorre **fallback limpo e automático** para o modo `sitemap/RSS/CMS`.

### Regra de Aprovação de Links (`Fontes_Descobertas`)
- **Aprovação automática (`Aprovada`)**: somente para **PDFs públicos diretos** em domínios oficiais da whitelist (`.gov.br`, `.edu.br`, `caeddigital.net`);
- **Todos os demais links**: entram como `Aguardando Aprovação` para curadoria na aba **Fontes Descobertas** do PWA;
- **Entrada manual no Google Drive**: qualquer PDF colocado manualmente na pasta `Entrada_PDFs` (criada pelo `setupPlanilha()`) é lido, deduplicado, processado e movido automaticamente para `Entrada_PDFs/Processados`.

---

## GitHub Secrets Necessários

Configure em **Settings → Secrets and variables → Actions** no repositório `b2`:

| Secret | Obrigatório? | Descrição |
|---|---|---|
| `APPS_SCRIPT_URL` | **Sim** | URL do Web App publicado a partir de `apps-script.gs` (`https://script.google.com/macros/s/.../exec`). |
| `APPS_SCRIPT_TOKEN` | **Sim** | Mesmo token configurado em `API_TOKEN` nas *Script Properties* do Apps Script. |
| `SEARCH_API_PROVIDER` | Opcional | Provedor de busca ativa via API: `google_cse`, `serper` ou `brave`. |
| `SEARCH_API_KEY` | Opcional | Chave da API de busca escolhida. Se ausente, roda normalmente em modo sitemap/RSS/CMS. |
| `SEARCH_ENGINE_ID` | Opcional | ID (`cx`) do mecanismo de busca, necessário apenas se `SEARCH_API_PROVIDER=google_cse`. |

---

## Passo a Passo de Implantação

### 1. Planilha Google Sheets + Google Apps Script
1. Crie uma planilha no Google Sheets chamada `Banco_Simulados_SAEB_SAEPE` (ou deixe `setupPlanilha()` criá-la).
2. Abra **Extensões → Apps Script**, cole o conteúdo de `apps-script.gs` e salve.
3. No menu do editor, execute a função **`setupPlanilha`** uma vez para criar as 6 abas (`Fontes`, `Fontes_Descobertas`, `Descritores`, `Questoes`, `Simulados_Gerados`, `Log_Execucoes`) e as pastas do Drive (`Entrada_PDFs`, `Recortes_PNG`, `Simulados_Saida`).
4. Em **Configurações do Projeto → Propriedades do Script**, adicione a propriedade `API_TOKEN` com uma senha forte (mín. 16 caracteres) — ou execute `configurarTokenAPI("seu-token-seguro")`.
5. Clique em **Implantar → Nova implantação → App da Web**:
   - **Executar como**: *Eu* (dono da planilha/Drive);
   - **Quem pode acessar**: *Qualquer pessoa* (todas as rotas exigem `API_TOKEN`).
6. Copie a URL gerada e cadastre `APPS_SCRIPT_URL` e `APPS_SCRIPT_TOKEN` nos GitHub Secrets.

#### Gerenciamento de usuários e senhas (aba `Usuarios`)
- Execute `configurarAbaUsuarios` (ou pelo menu **Simulados SAEB → Criar / padronizar aba Usuarios**) para criar a aba `Usuarios` com linhas modelo para `admin`, `diretor`, `professor` e `aluno`.
- Para cadastrar um usuário ou trocar uma senha, preencha `senha_plana_ou_nova` (mín. 6 caracteres) na aba `Usuarios` e clique em **Simulados SAEB → Sincronizar senhas da aba Usuarios**.
- O script gera automaticamente o hash SHA-256 com `salt` em `senha_hash`/`salt`, apaga a senha em texto puro da célula e mantém o login do PWA atualizado sem usar *Script Properties*.

### 2. GitHub Pages (PWA `/webapp`)
1. No repositório GitHub **`b2`**, vá em **Settings → Pages → Source** e escolha **GitHub Actions**.
2. Ao fazer push na branch `main`, o workflow `.github/workflows/pages.yml` publica o PWA automaticamente em `https://<SEU_USUARIO>.github.io/b2/`.
3. Abra o PWA, clique em **Configurações** e informe `APPS_SCRIPT_URL`, `APPS_SCRIPT_TOKEN`, `GitHub Owner`, `Repositório` (padrão já preenchido como `b2`) e um **Fine-grained PAT** (permissão `Actions: Read and write` somente no repositório `b2`) para disparar `gerar_simulado.yml` pelo botão do PWA. Os dados ficam salvos apenas no `localStorage` do seu navegador.

### 3. Cabeçalho Institucional Opcional
- Para exibir o cabeçalho da sua escola/rede em todos os simulados (PDF, DOCX e PPTX), adicione o arquivo `assets/cabecalho.png` ao repositório.

---

## Execução Local e Testes Unitários

```bash
python -m venv .venv
# Linux/macOS: source .venv/bin/activate
# Windows PowerShell: .venv\Scripts\Activate.ps1

pip install -r requirements.txt
pytest
```

Os testes em `tests/` validam:
- Deduplicação matemática (`"2 + 3"` vs `"2 - 3"`, operadores `<=`, `>=`, `√`, `^`, `*`, `/`);
- Deduplicação visual por dHash/pHash (figuras repetidas bloqueadas vs figuras diferentes preservadas em enunciados genéricos como `"Observe a figura abaixo"`);
- Regras de `robots.txt`, bloqueio de paywall, whitelist de PDFs oficiais e fallback sem API Secret;
- Extração híbrida PyMuPDF com recorte PNG e `status_revisao = "Pendente Revisão"`;
- Regeneração condicional de simulados automáticos e leitura da pasta `Entrada_PDFs`.
