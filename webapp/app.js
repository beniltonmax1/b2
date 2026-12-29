/**
 * PWA Banco de Simulados SAEB/SAEPE
 * - Filtros por disciplina, ano/etapa, descritor e status de revisão
 * - Fila de revisão de questões exibindo recorte PNG ao lado do texto
 * - Fila de aprovação de links em Fontes_Descobertas
 * - Seletor de descritores com checagem final dedupeSelecao() (Camada 4)
 * - Disparo de .github/workflows/gerar_simulado.yml via GitHub API
 */

const STORAGE_KEY = 'saeb_saepe_pwa_config_v1';

// Cache em memória por sessão para imagens privadas carregadas via Apps Script
const imageCache = new Map();
const imageInFlight = new Map();
const IMG_CONCORRENCIA_MAX = 4;

const state = {
  config: carregarConfig(),
  descritores: [],
  questoes: [],
  fontesDescobertas: [],
  simulados: [],
  logs: [],
  descritoresSelecionados: new Set(),
  modoDemo: true
};

// Dados de exemplo para uso imediato antes de conectar a planilha real
const DEMO_DATA = {
  descritores: [
    { codigo: 'MT-9-D18', codigo_curto: 'D18', disciplina: 'Matemática', etapa: '9º ano', descricao: 'Efetuar cálculos com números inteiros envolvendo as operações.' },
    { codigo: 'MT-9-D28', codigo_curto: 'D28', disciplina: 'Matemática', etapa: '9º ano', descricao: 'Resolver problema que envolva porcentagem.' },
    { codigo: 'MT-9-D36', codigo_curto: 'D36', disciplina: 'Matemática', etapa: '9º ano', descricao: 'Resolver problema envolvendo informações apresentadas em tabelas e/ou gráficos.' },
    { codigo: 'LP-9-D14', codigo_curto: 'D14', disciplina: 'Língua Portuguesa', etapa: '9º ano', descricao: 'Distinguir um fato da opinião relativa a esse fato.' }
  ],
  questoes: [
    {
      id_questao: 'Q-DEMO01',
      sistema: 'SAEB',
      disciplina: 'Matemática',
      ano_etapa: '9º ano',
      descritor: 'MT-9-D18',
      enunciado: 'Calcule o valor da expressão numérica (-12) + 5 * (-2) - 4.',
      alt_a: '-26',
      alt_b: '-18',
      alt_c: '10',
      alt_d: '26',
      alt_e: '',
      gabarito: 'A',
      tem_imagem: 'NAO',
      url_imagem: '',
      hash_canonico: 'demo-hash-01',
      assinatura_matematica: '- 12 + 5 * - 2 - 4 | - 26 | - 18 | 10 | 26',
      status_revisao: 'Pendente Revisão',
      fonte_principal: 'https://www.gov.br/inep/exemplo-saeb-9ano.pdf',
      fontes_associadas: 'https://www.gov.br/inep/exemplo-saeb-9ano.pdf'
    },
    {
      id_questao: 'Q-DEMO02',
      sistema: 'SAEPE',
      disciplina: 'Matemática',
      ano_etapa: '9º ano',
      descritor: 'MT-9-D36',
      enunciado: 'Observe o gráfico de colunas abaixo com a produção mensal de livros da biblioteca escolar e indique qual mês teve maior crescimento.',
      alt_a: 'Março',
      alt_b: 'Abril',
      alt_c: 'Maio',
      alt_d: 'Junho',
      alt_e: '',
      gabarito: 'C',
      tem_imagem: 'SIM',
      url_imagem: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='360' height='210'%3E%3Crect width='360' height='210' fill='%23ffffff'/%3E%3Ctext x='20' y='24' font-family='Arial' font-size='13' font-weight='bold' fill='%231e3a8a'%3ERecorte PNG de Exemplo (Gráfico SAEPE)%3C/text%3E%3Cline x1='40' y1='175' x2='330' y2='175' stroke='%23334155' stroke-width='2'/%3E%3Crect x='60' y='115' width='40' height='60' fill='%233b82f6'/%3E%3Crect x='130' y='95' width='40' height='80' fill='%233b82f6'/%3E%3Crect x='200' y='50' width='40' height='125' fill='%231e3a8a'/%3E%3Crect x='270' y='80' width='40' height='95' fill='%233b82f6'/%3E%3Ctext x='65' y='193' font-size='11' font-family='Arial'%3EMar%3C/text%3E%3Ctext x='135' y='193' font-size='11' font-family='Arial'%3EAbr%3C/text%3E%3Ctext x='205' y='193' font-size='11' font-family='Arial'%3EMai%3C/text%3E%3Ctext x='275' y='193' font-size='11' font-family='Arial'%3EJun%3C/text%3E%3C/svg%3E",
      dhash_imagem: 'a1b2c3d4e5f60708',
      hash_canonico: 'demo-hash-02',
      assinatura_matematica: '',
      status_revisao: 'Aprovada',
      fonte_principal: 'https://avaliacaoemonitoramentopernambuco.caeddigital.net/caderno-mat-9.pdf',
      fontes_associadas: 'https://avaliacaoemonitoramentopernambuco.caeddigital.net/caderno-mat-9.pdf'
    },
    {
      id_questao: 'Q-DEMO03',
      sistema: 'SAEB',
      disciplina: 'Matemática',
      ano_etapa: '9º ano',
      descritor: 'MT-9-D28',
      enunciado: 'Uma mochila custava R$ 120,00 e recebeu desconto de 25%. Qual o valor pago pelo estudante?',
      alt_a: 'R$ 80,00',
      alt_b: 'R$ 90,00',
      alt_c: 'R$ 95,00',
      alt_d: 'R$ 100,00',
      alt_e: '',
      gabarito: 'B',
      tem_imagem: 'NAO',
      url_imagem: '',
      hash_canonico: 'demo-hash-03',
      assinatura_matematica: '120,00 25 % | 80,00 | 90,00 | 95,00 | 100,00',
      status_revisao: 'Aprovada',
      fonte_principal: 'GoogleDrive/Entrada_PDFs/simulado_escola.pdf',
      fontes_associadas: 'GoogleDrive/Entrada_PDFs/simulado_escola.pdf'
    }
  ],
  fontes_descobertas: [
    {
      id_descoberta: 'DSC-DEMO01',
      url: 'https://www.tudosaladeaula.com/simulado-saeb-9-ano-matematica/',
      dominio: 'www.tudosaladeaula.com',
      titulo: 'Simulado SAEB 9º Ano Matemática com Gabarito',
      origem_descoberta: 'rss',
      eh_pdf_direto: 'NAO',
      sistema_sugerido: 'SAEB',
      disciplina_sugerida: 'Matemática',
      ano_sugerido: '9º ano',
      status: 'Aguardando Aprovação',
      motivo_status: 'Link HTML/página (não é PDF direto); requer aprovação humana.'
    },
    {
      id_descoberta: 'DSC-DEMO02',
      url: 'https://www.gov.br/inep/pt-br/saeb/caderno-matematica-9ano.pdf',
      dominio: 'www.gov.br',
      titulo: 'Caderno SAEB Matemática 9º Ano (INEP)',
      origem_descoberta: 'sitemap',
      eh_pdf_direto: 'SIM',
      sistema_sugerido: 'SAEB',
      disciplina_sugerida: 'Matemática',
      ano_sugerido: '9º ano',
      status: 'Aprovada',
      motivo_status: 'Aprovação automática: PDF público direto em domínio oficial whitelist.'
    }
  ],
  simulados: [],
  logs: []
};

function carregarConfig() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function salvarConfig(cfg) {
  state.config = cfg;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
}

function mostrarToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(mostrarToast._t);
  mostrarToast._t = setTimeout(() => el.classList.add('hidden'), 3800);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Proxy autenticado de imagens do Google Drive (via Apps Script)
// ---------------------------------------------------------------------------
function extrairIdGoogleDriveJS(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'drive.google.com' || host === 'docs.google.com') {
    const matchPath = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
    if (matchPath) return matchPath[1];
    const idParam = parsed.searchParams.get('id');
    if (idParam && /^[a-zA-Z0-9_-]{10,}$/.test(idParam)) return idParam;
  }
  if (host === 'lh3.googleusercontent.com') {
    const matchLh = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
    if (matchLh) return matchLh[1];
  }
  return null;
}

async function buscarImagemDriveAutenticada(fileId) {
  if (imageCache.has(fileId)) {
    return imageCache.get(fileId);
  }
  if (imageInFlight.has(fileId)) {
    return imageInFlight.get(fileId);
  }

  const promessa = (async () => {
    if (!state.config.appsUrl || !state.config.appsToken) {
      throw new Error('Configure a URL e o API_TOKEN do Apps Script para carregar imagens privadas.');
    }
    const data = await apiAppsGet('imagem', { id: fileId });
    const mime = String(data.mime_type || 'image/png').toLowerCase().split(';')[0].trim();
    const mimesValidos = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    if (!mimesValidos.has(mime)) {
      throw new Error(`Tipo MIME de imagem inválido (${mime || 'desconhecido'}).`);
    }
    let dataUrl = '';
    if (data.data_url && /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(String(data.data_url))) {
      dataUrl = String(data.data_url);
    } else if (data.conteudo_base64) {
      dataUrl = `data:${mime};base64,${data.conteudo_base64}`;
    } else {
      throw new Error('Resposta do Apps Script sem dados de imagem.');
    }
    imageCache.set(fileId, dataUrl);
    return dataUrl;
  })();

  imageInFlight.set(fileId, promessa);
  try {
    return await promessa;
  } finally {
    imageInFlight.delete(fileId);
  }
}

function renderFallbackImagem(slot, mensagem, urlOriginal, onRetry) {
  const linkDrive = urlOriginal
    ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(urlOriginal)}" target="_blank" rel="noopener noreferrer">Abrir no Drive</a>`
    : '';
  const btnRetry = onRetry
    ? '<button type="button" class="btn btn-secondary btn-sm btn-retry-img">Tentar novamente</button>'
    : '';
  slot.className = 'q-img-fallback';
  slot.innerHTML = `
    <strong>Imagem indisponível</strong>
    <span class="q-img-fallback-msg">${escapeHtml(mensagem)}</span>
    <div class="q-img-fallback-actions">${btnRetry}${linkDrive}</div>
  `;
  if (onRetry) {
    slot.querySelector('.btn-retry-img').addEventListener('click', onRetry);
  }
}

async function carregarFiguraDrive(fig) {
  const fileId = fig.dataset.driveId;
  const qid = fig.dataset.qid || '';
  const urlOriginal = fig.dataset.originalUrl || '';
  const slot = fig.querySelector('.q-img-slot');
  if (!fileId || !slot || !fig.isConnected) return;

  slot.className = 'q-img-slot q-img-status';
  slot.textContent = 'Carregando imagem privada do Drive...';

  try {
    const dataUrl = await buscarImagemDriveAutenticada(fileId);
    if (!fig.isConnected) return;
    const img = document.createElement('img');
    img.src = dataUrl;
    img.alt = `Recorte PNG da questão ${qid}`;
    img.addEventListener('error', () => {
      imageCache.delete(fileId);
      const fb = document.createElement('div');
      fb.className = 'q-img-slot';
      img.replaceWith(fb);
      renderFallbackImagem(fb, 'Não foi possível decodificar a imagem recebida.', urlOriginal, () => carregarFiguraDrive(fig));
    });
    slot.replaceWith(img);
  } catch (err) {
    if (!fig.isConnected) return;
    renderFallbackImagem(
      slot,
      err && err.message ? err.message : 'Falha ao carregar imagem via Apps Script.',
      urlOriginal,
      () => carregarFiguraDrive(fig)
    );
    slot.classList.add('q-img-slot');
  }
}

function carregarImagensDriveVisiveis(container) {
  const pendentes = [...container.querySelectorAll('.q-figure[data-drive-id]')].filter(
    (fig) => fig.querySelector('.q-img-slot')
  );
  if (!pendentes.length) return;

  let indice = 0;
  const executarWorker = async () => {
    while (indice < pendentes.length) {
      const atual = pendentes[indice++];
      if (!atual.isConnected) continue;
      await carregarFiguraDrive(atual);
    }
  };
  const workers = Math.min(IMG_CONCORRENCIA_MAX, pendentes.length);
  for (let i = 0; i < workers; i++) {
    executarWorker();
  }
}

// ---------------------------------------------------------------------------
// Camada 4 no PWA: normalização preservando operadores matemáticos + dedupeSelecao()
// ---------------------------------------------------------------------------
function normalizarCanonicoJS(texto) {
  let t = String(texto || '');
  t = t
    .replace(/^\s*(?:quest[aã]o|item)\s*n?[º°.]?\s*\d{1,3}\s*[-–—:.)]*\s*/i, '')
    .replace(/[\(\[]\s*(?:(?:mt|lp)[-_]\d[-_])?d0?\d{1,2}\s*[\)\]]/gi, ' ')
    .replace(/\u2212|\u2013|\u2014/g, '-')
    .replace(/\u00d7|\u00b7/g, '*')
    .replace(/\u00f7/g, '/')
    .replace(/\u2264/g, '<=')
    .replace(/\u2265/g, '>=')
    .replace(/\u2260/g, '!=');
  t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function extrairAssinaturaMatematicaJS(q) {
  const blob = [q.enunciado, q.alt_a, q.alt_b, q.alt_c, q.alt_d, q.alt_e]
    .map(normalizarCanonicoJS)
    .join(' | ');
  const tokens = blob.match(/(?:<=|>=|!=|[+\-*/^=<>±√∛π%]|\d+(?:[.,]\d+)?)/g) || [];
  return tokens.join(' ');
}

function dedupeSelecao(questoes) {
  const unicas = [];
  const removidas = [];
  const idsVistos = new Set();
  const hashesVistos = new Map();

  for (const q of questoes) {
    const id = String(q.id_questao || '').trim();
    if (id && idsVistos.has(id)) {
      removidas.push(q);
      continue;
    }
    const chaveCanon = String(q.hash_canonico || '').trim() ||
      normalizarCanonicoJS([q.enunciado, q.alt_a, q.alt_b, q.alt_c, q.alt_d, q.alt_e].join(' || '));
    const assMat = String(q.assinatura_matematica || '').trim() || extrairAssinaturaMatematicaJS(q);
    const temImg = String(q.tem_imagem || '').toUpperCase() === 'SIM' || Boolean(q.url_imagem);
    const dhash = String(q.dhash_imagem || '').trim();

    if (hashesVistos.has(chaveCanon)) {
      const prev = hashesVistos.get(chaveCanon);
      const mesmaMat = prev.assMat === assMat;
      const figuraDistinta = temImg && prev.temImg && dhash && prev.dhash && dhash !== prev.dhash;
      if (mesmaMat && !figuraDistinta) {
        removidas.push(q);
        continue;
      }
    }

    if (id) idsVistos.add(id);
    hashesVistos.set(chaveCanon, { assMat, temImg, dhash });
    unicas.push(q);
  }

  return { unicas, removidas };
}

// ---------------------------------------------------------------------------
// Comunicação com Apps Script Web App
// ---------------------------------------------------------------------------
async function apiAppsGet(action, params = {}) {
  const { appsUrl, appsToken } = state.config;
  const qs = new URLSearchParams({ action, token: appsToken, ...params });
  const resp = await fetch(`${appsUrl}?${qs.toString()}`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data.ok) throw new Error(data.error || 'Erro desconhecido no Apps Script');
  return data;
}

async function apiAppsPost(action, payload = {}) {
  const { appsUrl, appsToken } = state.config;
  const resp = await fetch(appsUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action, token: appsToken, ...payload })
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data.ok) throw new Error(data.error || 'Erro desconhecido no Apps Script');
  return data;
}

async function sincronizarDados() {
  const pill = document.getElementById('connStatus');
  if (!state.config.appsUrl || !state.config.appsToken) {
    state.modoDemo = true;
    state.descritores = DEMO_DATA.descritores;
    state.questoes = JSON.parse(JSON.stringify(DEMO_DATA.questoes));
    state.fontesDescobertas = JSON.parse(JSON.stringify(DEMO_DATA.fontes_descobertas));
    state.simulados = DEMO_DATA.simulados;
    state.logs = DEMO_DATA.logs;
    pill.textContent = 'Modo Demonstração';
    pill.className = 'status-pill status-demo';
    renderizarTudo();
    return;
  }

  try {
    pill.textContent = 'Sincronizando...';
    const data = await apiAppsGet('bootstrap_pwa');
    state.modoDemo = false;
    state.descritores = data.descritores || [];
    state.questoes = data.questoes || [];
    state.fontesDescobertas = data.fontes_descobertas || [];
    state.simulados = data.simulados || [];
    state.logs = data.logs || [];
    pill.textContent = 'Conectado à Planilha';
    pill.className = 'status-pill status-ok';
    renderizarTudo();
    mostrarToast('Dados sincronizados com Google Sheets.');
  } catch (err) {
    pill.textContent = 'Erro de Conexão';
    pill.className = 'status-pill status-err';
    mostrarToast(`Falha ao sincronizar: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Renderização das abas
// ---------------------------------------------------------------------------
function renderizarTudo() {
  renderKPIs();
  preencherFiltroDescritores();
  renderQuestoes();
  renderFontes();
  renderSeletorDescritores();
  renderPreviewSimulado();
  renderHistorico();
}

function renderKPIs() {
  const aprovadas = state.questoes.filter((q) => q.status_revisao === 'Aprovada').length;
  const pendentes = state.questoes.filter((q) => q.status_revisao === 'Pendente Revisão').length;
  const fontesPend = state.fontesDescobertas.filter((f) => f.status === 'Aguardando Aprovação').length;
  document.getElementById('kpiAprovadas').textContent = aprovadas;
  document.getElementById('kpiPendentes').textContent = pendentes;
  document.getElementById('kpiFontesPendentes').textContent = fontesPend;
  document.getElementById('kpiSimulados').textContent = state.simulados.length;
}

function preencherFiltroDescritores() {
  const sel = document.getElementById('fDescritor');
  const atual = sel.value;
  const codigos = new Set([
    ...state.descritores.map((d) => d.codigo),
    ...state.questoes.map((q) => q.descritor).filter(Boolean)
  ]);
  sel.innerHTML = '<option value="">Todos os descritores</option>';
  [...codigos].sort().forEach((c) => {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    if (c === atual) opt.selected = true;
    sel.appendChild(opt);
  });
}

function renderQuestoes() {
  const disc = document.getElementById('fDisciplina').value;
  const ano = document.getElementById('fAno').value;
  const desc = document.getElementById('fDescritor').value;
  const status = document.getElementById('fStatus').value;
  const busca = document.getElementById('fBusca').value.trim().toLowerCase();

  const filtradas = state.questoes.filter((q) => {
    if (disc && q.disciplina !== disc) return false;
    if (ano && q.ano_etapa !== ano) return false;
    if (desc && q.descritor !== desc) return false;
    if (status && q.status_revisao !== status) return false;
    if (busca) {
      const hay = `${q.enunciado} ${q.descritor} ${q.alt_a} ${q.alt_b} ${q.alt_c} ${q.alt_d}`.toLowerCase();
      if (!hay.includes(busca)) return false;
    }
    return true;
  });

  const cont = document.getElementById('listaQuestoes');
  if (!filtradas.length) {
    cont.innerHTML = '<div class="card muted">Nenhuma questão encontrada para os filtros selecionados.</div>';
    return;
  }

  cont.innerHTML = filtradas.map((q) => {
    const statusClass =
      q.status_revisao === 'Aprovada' ? 'badge-green'
      : q.status_revisao === 'Rejeitada' ? 'badge-red' : 'badge-warn';

    const temImg = Boolean(q.url_imagem);
    const driveFileId = temImg ? extrairIdGoogleDriveJS(q.url_imagem) : null;
    const alts = [
      ['A', q.alt_a], ['B', q.alt_b], ['C', q.alt_c], ['D', q.alt_d], ['E', q.alt_e]
    ].filter(([, txt]) => String(txt || '').trim());

    const altsHtml = alts.map(([l, txt]) => {
      const cor = String(q.gabarito || '').toUpperCase() === l ? 'correta' : '';
      return `<li class="${cor}"><strong>(${l})</strong> ${escapeHtml(txt)}</li>`;
    }).join('');

    let figHtml = '';
    if (temImg) {
      const dhashTxt = escapeHtml(q.dhash_imagem || '—');
      if (driveFileId) {
        const cachedSrc = imageCache.get(driveFileId);
        const conteudoImg = cachedSrc
          ? `<img src="${cachedSrc}" alt="Recorte PNG da questão ${escapeHtml(q.id_questao)}" loading="lazy">`
          : `<div class="q-img-slot q-img-status">Aguardando imagem privada do Drive...</div>`;
        figHtml = `
      <figure class="q-figure" data-drive-id="${escapeHtml(driveFileId)}" data-qid="${escapeHtml(q.id_questao)}" data-original-url="${escapeHtml(q.url_imagem)}">
        ${conteudoImg}
        <figcaption>Recorte PNG original • dHash: <code>${dhashTxt}</code></figcaption>
      </figure>
    `;
      } else {
        figHtml = `
      <figure class="q-figure" data-qid="${escapeHtml(q.id_questao)}" data-original-url="${escapeHtml(q.url_imagem)}">
        <img src="${escapeHtml(q.url_imagem)}" alt="Recorte PNG da questão ${escapeHtml(q.id_questao)}" loading="lazy">
        <figcaption>Recorte PNG original • dHash: <code>${dhashTxt}</code></figcaption>
      </figure>
    `;
      }
    }

    return `
      <article class="question-card" data-qid="${escapeHtml(q.id_questao)}">
        <div class="q-top">
          <div class="badges">
            <strong>${escapeHtml(q.id_questao)}</strong>
            <span class="badge badge-blue">${escapeHtml(q.sistema || 'SAEB')}</span>
            <span class="badge badge-blue">${escapeHtml(q.disciplina || 'Sem disciplina')}</span>
            <span class="badge badge-blue">${escapeHtml(q.ano_etapa || 'Sem ano')}</span>
            <span class="badge ${statusClass}">${escapeHtml(q.status_revisao)}</span>
          </div>
          <small class="muted">Fonte: ${escapeHtml(q.fonte_principal || '—')}</small>
        </div>

        <div class="q-split ${temImg ? '' : 'no-img'}">
          <div>
            <p class="q-enunciado">${escapeHtml(q.enunciado)}</p>
            <ul class="q-alts">${altsHtml}</ul>
          </div>
          ${figHtml}
        </div>

        <div class="q-actions">
          <label>Descritor:
            <input type="text" class="inp-desc" value="${escapeHtml(q.descritor || '')}" style="width:110px;">
          </label>
          <label>Gabarito:
            <select class="inp-gab">
              ${['', 'A', 'B', 'C', 'D', 'E'].map((g) => `<option value="${g}" ${String(q.gabarito || '').toUpperCase() === g ? 'selected' : ''}>${g || '—'}</option>`).join('')}
            </select>
          </label>
          <button class="btn btn-success btn-sm btn-aprovar-q">Aprovar</button>
          <button class="btn btn-danger btn-sm btn-rejeitar-q">Rejeitar</button>
          <button class="btn btn-secondary btn-sm btn-salvar-q">Salvar Edição</button>
        </div>
      </article>
    `;
  }).join('');

  cont.querySelectorAll('.question-card').forEach((card) => {
    const qid = card.dataset.qid;
    const lerEdicao = () => ({
      descritor: card.querySelector('.inp-desc').value.trim().toUpperCase(),
      gabarito: card.querySelector('.inp-gab').value.trim().toUpperCase()
    });
    card.querySelector('.btn-aprovar-q').addEventListener('click', () =>
      atualizarQuestao(qid, { ...lerEdicao(), status_revisao: 'Aprovada' })
    );
    card.querySelector('.btn-rejeitar-q').addEventListener('click', () =>
      atualizarQuestao(qid, { ...lerEdicao(), status_revisao: 'Rejeitada' })
    );
    card.querySelector('.btn-salvar-q').addEventListener('click', () =>
      atualizarQuestao(qid, lerEdicao())
    );
  });

  // Fallback legível para imagens externas/diretas que falharem
  cont.querySelectorAll('.q-figure:not([data-drive-id]) img').forEach((img) => {
    const fig = img.closest('.q-figure');
    img.addEventListener('error', () => {
      if (!fig) return;
      const fb = document.createElement('div');
      img.replaceWith(fb);
      renderFallbackImagem(fb, 'Não foi possível carregar a imagem.', fig.dataset.originalUrl || '', null);
    });
  });

  carregarImagensDriveVisiveis(cont);
}

async function atualizarQuestao(idQuestao, alteracoes) {
  const alvo = state.questoes.find((q) => q.id_questao === idQuestao);
  if (!alvo) return;

  if (state.modoDemo) {
    Object.assign(alvo, alteracoes);
    renderizarTudo();
    mostrarToast(`[Demo] Questão ${idQuestao} atualizada para "${alvo.status_revisao}".`);
    return;
  }

  try {
    await apiAppsPost('atualizar_status_questao', {
      id_questao: idQuestao,
      revisado_por: 'PWA',
      ...alteracoes
    });
    Object.assign(alvo, alteracoes);
    renderizarTudo();
    mostrarToast(`Questão ${idQuestao} salva na planilha.`);
  } catch (err) {
    mostrarToast(`Erro ao atualizar questão: ${err.message}`);
  }
}

function renderFontes() {
  const status = document.getElementById('fFonteStatus').value;
  const busca = document.getElementById('fFonteBusca').value.trim().toLowerCase();

  const filtradas = state.fontesDescobertas.filter((f) => {
    if (status && f.status !== status) return false;
    if (busca) {
      const hay = `${f.dominio} ${f.titulo} ${f.url} ${f.origem_descoberta}`.toLowerCase();
      if (!hay.includes(busca)) return false;
    }
    return true;
  });

  const cont = document.getElementById('listaFontes');
  if (!filtradas.length) {
    cont.innerHTML = '<div class="card muted">Nenhum link encontrado nesta fila.</div>';
    return;
  }

  cont.innerHTML = filtradas.map((f) => {
    const cls =
      f.status === 'Aprovada' || f.status === 'Processada' ? 'badge-green'
      : f.status === 'Rejeitada' ? 'badge-red' : 'badge-warn';

    return `
      <article class="question-card" data-fid="${escapeHtml(f.id_descoberta)}">
        <div class="q-top">
          <div class="badges">
            <span class="badge ${cls}">${escapeHtml(f.status)}</span>
            <span class="badge badge-blue">${escapeHtml(f.origem_descoberta || 'web')}</span>
            <span class="badge badge-blue">${String(f.eh_pdf_direto) === 'SIM' ? 'PDF Direto' : 'Página HTML'}</span>
            <strong>${escapeHtml(f.dominio)}</strong>
          </div>
          <small class="muted">${escapeHtml(f.sistema_sugerido || '')} ${escapeHtml(f.ano_sugerido || '')}</small>
        </div>
        <p style="margin: 4px 0;"><strong>${escapeHtml(f.titulo || f.url)}</strong></p>
        <p style="margin: 4px 0;"><a href="${escapeHtml(f.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(f.url)}</a></p>
        <p class="muted" style="margin-bottom: 10px;">${escapeHtml(f.motivo_status || '')}</p>
        <div class="q-actions">
          <button class="btn btn-success btn-sm btn-aprovar-f">Aprovar Link</button>
          <button class="btn btn-danger btn-sm btn-rejeitar-f">Rejeitar Link</button>
        </div>
      </article>
    `;
  }).join('');

  cont.querySelectorAll('.question-card').forEach((card) => {
    const fid = card.dataset.fid;
    card.querySelector('.btn-aprovar-f').addEventListener('click', () =>
      atualizarFonte(fid, 'Aprovada')
    );
    card.querySelector('.btn-rejeitar-f').addEventListener('click', () =>
      atualizarFonte(fid, 'Rejeitada')
    );
  });
}

async function atualizarFonte(idDescoberta, novoStatus) {
  const alvo = state.fontesDescobertas.find((f) => f.id_descoberta === idDescoberta);
  if (!alvo) return;

  if (state.modoDemo) {
    alvo.status = novoStatus;
    renderizarTudo();
    mostrarToast(`[Demo] Link ${idDescoberta} marcado como "${novoStatus}".`);
    return;
  }

  try {
    await apiAppsPost('atualizar_status_fonte', {
      id_descoberta: idDescoberta,
      status: novoStatus,
      revisado_por: 'PWA'
    });
    alvo.status = novoStatus;
    renderizarTudo();
    mostrarToast(`Fonte ${idDescoberta} atualizada para "${novoStatus}".`);
  } catch (err) {
    mostrarToast(`Erro ao atualizar fonte: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Seletor de descritores + dedupeSelecao() + Disparo de gerar_simulado.yml
// ---------------------------------------------------------------------------
function renderSeletorDescritores() {
  const disc = document.getElementById('simDisciplina').value;
  const ano = document.getElementById('simAno').value;
  const cont = document.getElementById('seletorDescritores');

  const contagem = {};
  state.questoes.forEach((q) => {
    if (q.status_revisao === 'Aprovada' && q.descritor) {
      contagem[q.descritor] = (contagem[q.descritor] || 0) + 1;
    }
  });

  const lista = state.descritores.filter((d) => {
    if (disc && d.disciplina !== disc) return false;
    if (ano && ano === '9º ano' && d.etapa && d.etapa !== ano) return false;
    return true;
  });

  if (!lista.length) {
    cont.innerHTML = '<div class="muted">Nenhum descritor carregado para este filtro.</div>';
    return;
  }

  cont.innerHTML = lista.map((d) => {
    const checked = state.descritoresSelecionados.has(d.codigo) ? 'checked' : '';
    const qtd = contagem[d.codigo] || 0;
    return `
      <label class="desc-chip">
        <input type="checkbox" value="${escapeHtml(d.codigo)}" ${checked}>
        <span>
          <strong>${escapeHtml(d.codigo)}</strong> (${qtd} aprov.)<br>
          <span class="muted">${escapeHtml((d.descricao || '').slice(0, 72))}</span>
        </span>
      </label>
    `;
  }).join('');

  cont.querySelectorAll('input[type="checkbox"]').forEach((chk) => {
    chk.addEventListener('change', () => {
      if (chk.checked) state.descritoresSelecionados.add(chk.value);
      else state.descritoresSelecionados.delete(chk.value);
      renderPreviewSimulado();
    });
  });
}

function renderPreviewSimulado() {
  const disc = document.getElementById('simDisciplina').value;
  const ano = document.getElementById('simAno').value;
  const sis = document.getElementById('simSistema').value;
  const qtdMax = Number(document.getElementById('simQtd').value || 20);

  const candidatas = state.questoes.filter((q) => {
    if (q.status_revisao !== 'Aprovada') return false;
    if (disc && q.disciplina !== disc) return false;
    if (ano && q.ano_etapa !== ano) return false;
    if (sis && sis !== 'SAEB/SAEPE' && q.sistema && q.sistema !== sis) return false;
    if (state.descritoresSelecionados.size > 0 && !state.descritoresSelecionados.has(q.descritor)) {
      return false;
    }
    return true;
  });

  const { unicas, removidas } = dedupeSelecao(candidatas);
  const selecionadas = unicas.slice(0, qtdMax);

  document.getElementById('previewResumo').innerHTML =
    `<strong>${selecionadas.length}</strong> questão(ões) aprovada(s) e única(s) selecionada(s) ` +
    `(<code>dedupe_selecao()</code> bloqueou <strong>${removidas.length}</strong> duplicata(s)).`;

  const listEl = document.getElementById('previewQuestoes');
  if (!selecionadas.length) {
    listEl.innerHTML = '<div class="muted">Nenhuma questão aprovada corresponde aos critérios atuais. Aprove questões na aba "Fila de Questões".</div>';
    return;
  }

  listEl.innerHTML = selecionadas.map((q, i) => `
    <div class="question-card" style="padding:10px 12px;">
      <div class="badges" style="margin-bottom:4px;">
        <strong>#${String(i + 1).padStart(2, '0')}</strong>
        <span class="badge badge-blue">${escapeHtml(q.descritor || '—')}</span>
        <span class="badge badge-green">Gab: ${escapeHtml(q.gabarito || 'N/D')}</span>
      </div>
      <div style="font-size:0.88rem;">${escapeHtml(String(q.enunciado || '').slice(0, 160))}</div>
    </div>
  `).join('');
}

async function dispararWorkflowSimulado(ev) {
  ev.preventDefault();
  const formatos = [...document.querySelectorAll('input[name="fmt"]:checked')].map((i) => i.value);
  if (!formatos.length) {
    mostrarToast('Selecione pelo menos um formato (PDF, DOCX ou PPTX).');
    return;
  }

  const { ghOwner, ghRepo, ghBranch, ghToken } = state.config;
  if (!ghOwner || !ghRepo || !ghToken) {
    mostrarToast('Configure GitHub Owner, Repositório e PAT em Configurações para disparar o workflow.');
    document.getElementById('modalConfig').showModal();
    return;
  }

  const inputs = {
    titulo: document.getElementById('simTitulo').value.trim(),
    disciplina: document.getElementById('simDisciplina').value,
    ano_etapa: document.getElementById('simAno').value,
    sistema: document.getElementById('simSistema').value,
    descritores: [...state.descritoresSelecionados].join(','),
    quantidade: String(document.getElementById('simQtd').value || 20),
    formatos: formatos.join(','),
    atualizacao_automatica: document.getElementById('simAuto').checked ? 'SIM' : 'NAO'
  };

  try {
    const url = `https://api.github.com/repos/${encodeURIComponent(ghOwner)}/${encodeURIComponent(ghRepo)}/actions/workflows/gerar_simulado.yml/dispatches`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ref: ghBranch || 'main',
        inputs
      })
    });

    if (resp.status === 204) {
      mostrarToast('Workflow gerar_simulado.yml disparado com sucesso! Acompanhe na aba Actions.');
    } else {
      const txt = await resp.text();
      throw new Error(`HTTP ${resp.status}: ${txt}`);
    }
  } catch (err) {
    mostrarToast(`Erro ao disparar GitHub Actions: ${err.message}`);
  }
}

function renderHistorico() {
  const tbSim = document.getElementById('tbodySimulados');
  tbSim.innerHTML = state.simulados.length
    ? state.simulados.map((s) => {
        const links = [
          s.url_pdf_aluno ? `<a href="${escapeHtml(s.url_pdf_aluno)}" target="_blank">PDF Aluno</a>` : '',
          s.url_pdf_professor ? `<a href="${escapeHtml(s.url_pdf_professor)}" target="_blank">PDF Prof</a>` : '',
          s.url_docx ? `<a href="${escapeHtml(s.url_docx)}" target="_blank">DOCX</a>` : '',
          s.url_pptx ? `<a href="${escapeHtml(s.url_pptx)}" target="_blank">PPTX</a>` : ''
        ].filter(Boolean).join(' • ') || '—';

        return `
          <tr>
            <td><code>${escapeHtml(s.id_simulado)}</code></td>
            <td>${escapeHtml(s.titulo)}</td>
            <td>${escapeHtml(s.disciplina)} / ${escapeHtml(s.ano_etapa)}</td>
            <td>${escapeHtml(s.quantidade_questoes)}</td>
            <td><span class="badge ${s.atualizacao_automatica === 'SIM' ? 'badge-green' : 'badge-blue'}">${escapeHtml(s.atualizacao_automatica)}</span></td>
            <td>${links}</td>
            <td>${escapeHtml(s.ultima_geracao || '')}</td>
          </tr>
        `;
      }).join('')
    : '<tr><td colspan="7" class="muted">Nenhum simulado gerado ainda.</td></tr>';

  const tbLogs = document.getElementById('tbodyLogs');
  tbLogs.innerHTML = state.logs.length
    ? state.logs.map((l) => `
        <tr>
          <td>${escapeHtml(l.data_hora)}</td>
          <td>${escapeHtml(l.origem)}</td>
          <td>${escapeHtml(l.links_descobertos)} (${escapeHtml(l.links_autoaprovados)})</td>
          <td>${escapeHtml(l.pdfs_processados)} (${escapeHtml(l.pdfs_duplicados_c1)})</td>
          <td><strong>${escapeHtml(l.questoes_novas)}</strong></td>
          <td>${escapeHtml(l.duplicatas_bloqueadas_c2_c3)}</td>
          <td>${escapeHtml(l.duplicatas_bloqueadas_c4)}</td>
          <td>${escapeHtml(l.simulados_regenerados)}</td>
          <td>${escapeHtml(l.erros)}</td>
        </tr>
      `).join('')
    : '<tr><td colspan="9" class="muted">Nenhum log de execução registrado ainda.</td></tr>';
}

// ---------------------------------------------------------------------------
// Inicialização e eventos
// ---------------------------------------------------------------------------
function init() {
  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });

  // Filtros
  ['fDisciplina', 'fAno', 'fDescritor', 'fStatus', 'fBusca'].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderQuestoes);
    document.getElementById(id).addEventListener('change', renderQuestoes);
  });
  ['fFonteStatus', 'fFonteBusca'].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderFontes);
    document.getElementById(id).addEventListener('change', renderFontes);
  });
  ['simDisciplina', 'simAno', 'simSistema', 'simQtd'].forEach((id) => {
    document.getElementById(id).addEventListener('change', () => {
      renderSeletorDescritores();
      renderPreviewSimulado();
    });
  });

  document.getElementById('formSimulado').addEventListener('submit', dispararWorkflowSimulado);
  document.getElementById('btnSync').addEventListener('click', sincronizarDados);

  // Modal de configuração
  const modal = document.getElementById('modalConfig');
  document.getElementById('btnConfig').addEventListener('click', () => {
    document.getElementById('cfgAppsUrl').value = state.config.appsUrl || '';
    document.getElementById('cfgAppsToken').value = state.config.appsToken || '';
    document.getElementById('cfgGhOwner').value = state.config.ghOwner || '';
    document.getElementById('cfgGhRepo').value = state.config.ghRepo || 'b2';
    document.getElementById('cfgGhBranch').value = state.config.ghBranch || 'main';
    document.getElementById('cfgGhToken').value = state.config.ghToken || '';
    modal.showModal();
  });
  document.getElementById('btnFecharConfig').addEventListener('click', () => modal.close());
  document.getElementById('formConfig').addEventListener('submit', (ev) => {
    ev.preventDefault();
    salvarConfig({
      appsUrl: document.getElementById('cfgAppsUrl').value.trim(),
      appsToken: document.getElementById('cfgAppsToken').value.trim(),
      ghOwner: document.getElementById('cfgGhOwner').value.trim(),
      ghRepo: document.getElementById('cfgGhRepo').value.trim() || 'b2',
      ghBranch: document.getElementById('cfgGhBranch').value.trim() || 'main',
      ghToken: document.getElementById('cfgGhToken').value.trim()
    });
    imageCache.clear();
    modal.close();
    sincronizarDados();
  });

  // Service Worker PWA
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  sincronizarDados();
}

document.addEventListener('DOMContentLoaded', init);
