/**
 * PWA Banco de Simulados SAEB/SAEPE
 * - Aviso inicial antes do login ("Projeto idealizado pelo Professor Benílton")
 * - Login/senha validados no backend Google Apps Script (hash SHA-256 + salt em PropertiesService)
 *   com fallback explícito apenas para desenvolvimento local quando não há backend configurado
 * - 3 perfis: admin (total), professor (simulados/filtros/downloads, sem PAT), aluno (restrito, sem gabarito/PAT)
 * - Filtros por disciplina, ano/etapa, descritor, status de revisão e pendência de imagem
 * - Proxy autenticado action=imagem do Apps Script preservado para todos os perfis autenticados
 * - Camada 4 no PWA: dedupeSelecao()
 * - Disparo de .github/workflows/gerar_simulado.yml via GitHub API (exclusivo admin)
 */

const STORAGE_KEY = 'saeb_saepe_pwa_config_v1';
const SESSION_KEY = 'saeb_saepe_pwa_session_v1';

// Cache em memória por sessão para imagens privadas carregadas via Apps Script
const imageCache = new Map();
const imageInFlight = new Map();
const IMG_CONCORRENCIA_MAX = 4;

const PERFIS_LABEL = {
  admin: 'Administrador',
  professor: 'Professor',
  aluno: 'Aluno'
};

// Regras de classificação de imagem (espelhadas de auditarQuestoesSemImagem no Apps Script)
const RE_FIG_ESTRITA = /(figura|imagem|gr[aá]fico|tirinha|charge|quadrinhos?|ilustra[cç][aã]o|fotografia|foto\b|mapa\b|planta baixa|desenho|cartaz|an[uú]ncio|esquema|diagrama|reta num[eé]rica|plano cartesiano|malha quadriculada|rel[oó]gio|balan[cç]a|term[oô]metro|infogr[aá]fico|bandeira|s[oó]lido geom[eé]trico|pol[ií]gono|tri[aâ]ngulo|circunfer[eê]ncia|logotipo|placa\b|etiqueta|r[oó]tulo|embalagem|p[oô]ster)/i;
const RE_TABELA_QUADRO = /(tabela|quadro|grade|agenda|calend[aá]rio|card[aá]pio|hor[aá]rio|lista de pre[cç]os)/i;

const state = {
  config: carregarConfig(),
  sessao: carregarSessao(),
  descritores: [],
  questoes: [],
  fontesDescobertas: [],
  simulados: [],
  logs: [],
  descritoresSelecionados: new Set(),
  respostasAluno: new Map(),
  modoDemo: true
};

// Dados de exemplo para uso local antes de conectar a planilha real (6º ao 9º ano EF - Mat/LP)
const DEMO_DATA = {
  descritores: [
    { codigo: 'MT-9-D18', codigo_curto: 'D18', disciplina: 'Matemática', etapa: '9º ano', descricao: 'Efetuar cálculos com números inteiros envolvendo as operações.' },
    { codigo: 'MT-9-D28', codigo_curto: 'D28', disciplina: 'Matemática', etapa: '9º ano', descricao: 'Resolver problema que envolva porcentagem.' },
    { codigo: 'MT-9-D36', codigo_curto: 'D36', disciplina: 'Matemática', etapa: '9º ano', descricao: 'Resolver problema envolvendo informações apresentadas em tabelas e/ou gráficos.' },
    { codigo: 'MT-8-D18', codigo_curto: 'D18', disciplina: 'Matemática', etapa: '8º ano', descricao: 'Efetuar cálculos com números inteiros envolvendo multiplicação.' },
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
    },
    {
      id_questao: 'Q-DEMO04',
      sistema: 'SAEB',
      disciplina: 'Matemática',
      ano_etapa: '9º ano',
      descritor: 'MT-9-D36',
      enunciado: 'Observe a figura e o gráfico de setores abaixo (recorte pendente de anexação na revisão) para determinar a porcentagem correspondente.',
      alt_a: '15%',
      alt_b: '25%',
      alt_c: '40%',
      alt_d: '60%',
      alt_e: '',
      gabarito: 'C',
      tem_imagem: 'NAO',
      url_imagem: '',
      hash_canonico: 'demo-hash-04',
      assinatura_matematica: '',
      status_revisao: 'Pendente Revisão',
      fonte_principal: 'demo://falta-imagem',
      fontes_associadas: 'demo://falta-imagem'
    },
    {
      id_questao: 'Q-DEMO05',
      sistema: 'SAEPE',
      disciplina: 'Matemática',
      ano_etapa: '8º ano',
      descritor: 'MT-8-D18',
      enunciado: 'Observe a operação apresentada no quadro abaixo.\n–27 × (–45)\nQual é o resultado dessa operação?',
      alt_a: '–1215',
      alt_b: '–72',
      alt_c: '72',
      alt_d: '1215',
      alt_e: '',
      gabarito: 'D',
      tem_imagem: 'NAO',
      url_imagem: '',
      hash_canonico: 'demo-hash-05',
      assinatura_matematica: '- 27 * - 45',
      status_revisao: 'Pendente Revisão',
      fonte_principal: 'demo://quadro-transcrito',
      fontes_associadas: 'demo://quadro-transcrito'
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
  simulados: [
    {
      id_simulado: 'SIM-DEMO01',
      titulo: 'Simulado Diagnóstico 9º Ano (Demo)',
      disciplina: 'Matemática',
      ano_etapa: '9º ano',
      sistema: 'SAEB/SAEPE',
      quantidade_questoes: 2,
      atualizacao_automatica: 'SIM',
      url_pdf_aluno: '',
      url_pdf_professor: '',
      url_docx: '',
      url_pptx: '',
      ultima_geracao: '2026-12-28'
    }
  ],
  logs: []
};

// ---------------------------------------------------------------------------
// Config, Sessão e Segurança de Perfil (RBAC)
// ---------------------------------------------------------------------------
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

function carregarSessao() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !PERFIS_LABEL[s.perfil]) return null;
    if (s.expira_em && Date.parse(s.expira_em) < Date.now()) {
      sessionStorage.removeItem(SESSION_KEY);
      return null;
    }
    return s;
  } catch {
    return null;
  }
}

function salvarSessao(sessao) {
  state.sessao = sessao;
  if (sessao) {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessao));
  } else {
    sessionStorage.removeItem(SESSION_KEY);
  }
}

function perfilAtual() {
  return (state.sessao && state.sessao.perfil) || '';
}

function ehAdmin() {
  return perfilAtual() === 'admin';
}

function ehProfessor() {
  return perfilAtual() === 'professor';
}

function ehAluno() {
  return perfilAtual() === 'aluno';
}

function temBackendConfigurado() {
  return Boolean(String(state.config.appsUrl || '').trim());
}

/**
 * Sanitização defensiva no cliente (espelha a sanitização do servidor).
 * Garante que o perfil aluno NUNCA tenha gabarito, fonte ou metadados de revisão em memória/DOM.
 */
function sanitizarQuestoesParaPerfil(questoes, perfil) {
  if (perfil !== 'aluno') return questoes;
  return questoes
    .filter((q) => String(q.status_revisao) === 'Aprovada')
    .map((q) => ({
      id_questao: q.id_questao,
      sistema: q.sistema,
      disciplina: q.disciplina,
      ano_etapa: q.ano_etapa,
      descritor: q.descritor,
      enunciado: q.enunciado,
      alt_a: q.alt_a,
      alt_b: q.alt_b,
      alt_c: q.alt_c,
      alt_d: q.alt_d,
      alt_e: q.alt_e,
      tem_imagem: q.tem_imagem,
      url_imagem: q.url_imagem,
      dhash_imagem: q.dhash_imagem,
      status_revisao: q.status_revisao
    }));
}

function sanitizarSimuladosParaPerfil(simulados, perfil) {
  if (perfil !== 'aluno') return simulados;
  return simulados.map((s) => ({
    id_simulado: s.id_simulado,
    titulo: s.titulo,
    disciplina: s.disciplina,
    ano_etapa: s.ano_etapa,
    sistema: s.sistema,
    quantidade_questoes: s.quantidade_questoes,
    url_pdf_aluno: s.url_pdf_aluno,
    ultima_geracao: s.ultima_geracao,
    status: s.status
  }));
}

function mostrarToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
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
// Classificação de pendência de imagem
// ---------------------------------------------------------------------------
function classificarPendenciaImagem(q) {
  const temImg = String(q.tem_imagem || '').trim().toUpperCase() === 'SIM';
  const urlImg = String(q.url_imagem || '').trim();
  if (temImg && urlImg) return 'com_imagem';
  if (urlImg) return 'com_imagem';

  const en = String(q.enunciado || '').trim();
  const exigeFig = RE_FIG_ESTRITA.test(en);
  const citaTab = RE_TABELA_QUADRO.test(en);
  const linhas = en.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const temDadosTranscritos = en.includes('|') ||
    (en.match(/\d+/g) || []).length >= 2 ||
    linhas.length >= 2 ||
    /[+\-×x÷*/=]/i.test(en);

  if (exigeFig) return 'falta_imagem';
  if (citaTab && temDadosTranscritos) return 'tabela_quadro_texto';
  if (citaTab) return 'falta_imagem';
  return 'sem_imagem';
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

function credenciaisRequisicao() {
  const creds = {};
  if (state.sessao && state.sessao.session_token) {
    creds.session_token = state.sessao.session_token;
  } else if (ehAdmin() && state.config.appsToken) {
    // Somente admin pode recorrer ao API_TOKEN salvo localmente
    creds.token = state.config.appsToken;
  }
  return creds;
}

async function buscarImagemDriveAutenticada(fileId) {
  if (imageCache.has(fileId)) {
    return imageCache.get(fileId);
  }
  if (imageInFlight.has(fileId)) {
    return imageInFlight.get(fileId);
  }

  const promessa = (async () => {
    const creds = credenciaisRequisicao();
    if (!state.config.appsUrl || (!creds.session_token && !creds.token)) {
      throw new Error('Faça login conectado ao Apps Script para carregar imagens privadas do Drive.');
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
  const linkDrive = urlOriginal && !ehAluno()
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
  const appsUrl = state.config.appsUrl;
  const creds = credenciaisRequisicao();
  const qs = new URLSearchParams({ action, ...creds, ...params });
  const resp = await fetch(`${appsUrl}?${qs.toString()}`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data.ok) {
    if (data.code === 'SESSION_EXPIRED') {
      encerrarSessaoLocal('Sessão expirada. Faça login novamente.');
    }
    throw new Error(data.error || 'Erro desconhecido no Apps Script');
  }
  return data;
}

async function apiAppsPost(action, payload = {}, semCredenciais = false) {
  const appsUrl = state.config.appsUrl;
  const creds = semCredenciais ? {} : credenciaisRequisicao();
  const resp = await fetch(appsUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action, ...creds, ...payload })
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data.ok) {
    if (!semCredenciais && data.code === 'SESSION_EXPIRED') {
      encerrarSessaoLocal('Sessão expirada. Faça login novamente.');
    }
    throw new Error(data.error || 'Erro desconhecido no Apps Script');
  }
  return data;
}

// ---------------------------------------------------------------------------
// Fluxo de Aviso Inicial, Login, Logout e Aplicação de Perfil na UI
// ---------------------------------------------------------------------------
function atualizarEstadoTelaLogin() {
  const banner = document.getElementById('loginServerBadge');
  const devBox = document.getElementById('loginDevFallback');
  const urlInput = document.getElementById('loginAppsUrl');
  const btnEntrar = document.getElementById('btnEntrar');
  const inpUsuario = document.getElementById('loginUsuario');
  const inpSenha = document.getElementById('loginSenha');

  if (urlInput) urlInput.value = state.config.appsUrl || '';

  if (temBackendConfigurado()) {
    banner.textContent = 'Servidor Apps Script configurado. Entre com seu usuário e senha.';
    devBox.classList.add('hidden');
    btnEntrar.disabled = false;
    inpUsuario.disabled = false;
    inpSenha.disabled = false;
  } else {
    banner.textContent = 'Sem backend configurado — usando fallback local apenas para desenvolvimento.';
    devBox.classList.remove('hidden');
    btnEntrar.disabled = true;
    inpUsuario.disabled = true;
    inpSenha.disabled = true;
  }
}

function mostrarAvisoInicial() {
  document.getElementById('telaAvisoInicial').classList.remove('hidden');
  document.getElementById('telaLogin').classList.add('hidden');
  document.getElementById('appShell').classList.add('hidden');
  const btn = document.getElementById('btnProsseguirLogin');
  if (btn) btn.focus();
}

function mostrarTelaLogin(msgErro = '') {
  document.getElementById('telaAvisoInicial').classList.add('hidden');
  document.getElementById('telaLogin').classList.remove('hidden');
  document.getElementById('appShell').classList.add('hidden');
  atualizarEstadoTelaLogin();

  const errEl = document.getElementById('loginErro');
  if (msgErro) {
    errEl.textContent = msgErro;
    errEl.classList.remove('hidden');
  } else {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function mostrarAppAutenticado() {
  document.getElementById('telaAvisoInicial').classList.add('hidden');
  document.getElementById('telaLogin').classList.add('hidden');
  document.getElementById('appShell').classList.remove('hidden');
  aplicarPermissoesPerfil();
  sincronizarDados();
}

function aplicarPermissoesPerfil() {
  const perfil = perfilAtual();
  if (!perfil) return;

  // Badge do usuário na topbar
  const badge = document.getElementById('userBadge');
  badge.textContent = `${PERFIS_LABEL[perfil] || perfil}: ${state.sessao.nome || state.sessao.usuario}`;
  badge.className = `user-pill role-${perfil}`;

  // Controle de visibilidade declarativo por data-roles
  document.querySelectorAll('[data-roles]').forEach((el) => {
    const permitidos = String(el.dataset.roles || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (permitidos.includes(perfil)) {
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  });

  // Ajustes de rótulos/banners por perfil
  const tabQ = document.getElementById('tabBtnQuestoes');
  const tabH = document.getElementById('tabBtnHistorico');
  const bannerAluno = document.getElementById('bannerAluno');
  const lblAprov = document.getElementById('lblKpiAprovadas');
  const lblSim = document.getElementById('lblKpiSimulados');
  const fStatus = document.getElementById('fStatus');
  const fImagem = document.getElementById('fImagem');

  if (perfil === 'aluno') {
    tabQ.textContent = 'Questões (Estudo)';
    tabH.textContent = 'Simulados';
    lblAprov.textContent = 'Questões Disponíveis';
    lblSim.textContent = 'Simulados Disponíveis';
    bannerAluno.classList.remove('hidden');
    fStatus.value = 'Aprovada';
    fImagem.value = '';
  } else if (perfil === 'professor') {
    tabQ.textContent = 'Questões';
    tabH.textContent = 'Simulados';
    lblAprov.textContent = 'Questões Aprovadas';
    lblSim.textContent = 'Simulados Gerados';
    bannerAluno.classList.add('hidden');
    fStatus.value = 'Pendente Revisão';
  } else {
    tabQ.textContent = 'Fila de Questões';
    tabH.textContent = 'Simulados & Logs';
    lblAprov.textContent = 'Questões Aprovadas';
    lblSim.textContent = 'Simulados Gerados';
    bannerAluno.classList.add('hidden');
    fStatus.value = 'Pendente Revisão';
  }

  // Garante que a aba ativa seja permitida ao perfil atual
  const abaAtivaBtn = document.querySelector('.tab.active');
  if (!abaAtivaBtn || abaAtivaBtn.classList.contains('hidden')) {
    ativarAba('questoes');
  }
}

function ativarAba(nome) {
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === nome);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${nome}`);
  });
}

async function realizarLoginRemoto(ev) {
  ev.preventDefault();
  const errEl = document.getElementById('loginErro');
  errEl.classList.add('hidden');

  if (!temBackendConfigurado()) {
    errEl.textContent = 'Configure a URL do Apps Script ou use os botões de desenvolvimento local abaixo.';
    errEl.classList.remove('hidden');
    return;
  }

  const usuario = document.getElementById('loginUsuario').value.trim();
  const senha = document.getElementById('loginSenha').value;
  if (!usuario || !senha) {
    errEl.textContent = 'Informe usuário e senha.';
    errEl.classList.remove('hidden');
    return;
  }

  const btn = document.getElementById('btnEntrar');
  btn.disabled = true;
  btn.textContent = 'Validando...';

  try {
    const resp = await apiAppsPost('login', { usuario, senha }, true);
    salvarSessao({
      session_token: resp.session_token,
      usuario: resp.usuario.usuario,
      nome: resp.usuario.nome,
      perfil: resp.usuario.perfil,
      expira_em: resp.expira_em,
      local_dev: false
    });
    document.getElementById('loginSenha').value = '';
    imageCache.clear();
    state.respostasAluno.clear();
    mostrarAppAutenticado();
    mostrarToast(`Bem-vindo(a), ${resp.usuario.nome} (${PERFIS_LABEL[resp.usuario.perfil]}).`);
  } catch (err) {
    errEl.textContent = err && err.message ? err.message : 'Falha ao autenticar no servidor.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Entrar';
  }
}

function realizarLoginDevLocal(perfil) {
  if (temBackendConfigurado()) {
    mostrarToast('O servidor está configurado: faça login com usuário e senha.');
    return;
  }
  salvarSessao({
    session_token: '',
    usuario: `demo_${perfil}`,
    nome: `${PERFIS_LABEL[perfil]} (Dev)`,
    perfil,
    expira_em: '',
    local_dev: true
  });
  imageCache.clear();
  state.respostasAluno.clear();
  mostrarAppAutenticado();
  mostrarToast(`Acesso local de desenvolvimento ativado como ${PERFIS_LABEL[perfil]}.`);
}

function encerrarSessaoLocal(aviso = '') {
  salvarSessao(null);
  imageCache.clear();
  state.respostasAluno.clear();
  state.descritores = [];
  state.questoes = [];
  state.fontesDescobertas = [];
  state.simulados = [];
  state.logs = [];
  state.descritoresSelecionados.clear();
  mostrarTelaLogin(aviso);
}

async function logout() {
  const token = state.sessao && state.sessao.session_token;
  if (token && temBackendConfigurado()) {
    try {
      await apiAppsPost('logout', { session_token: token }, true);
    } catch {
      // Ignora erro de rede ao sair
    }
  }
  encerrarSessaoLocal();
  mostrarToast('Sessão encerrada.');
}

// ---------------------------------------------------------------------------
// Sincronização de dados
// ---------------------------------------------------------------------------
async function sincronizarDados() {
  const pill = document.getElementById('connStatus');
  const perfil = perfilAtual();
  if (!perfil) return;

  const creds = credenciaisRequisicao();
  const podeConectar = temBackendConfigurado() && (creds.session_token || creds.token) && !(state.sessao && state.sessao.local_dev);

  if (!podeConectar) {
    state.modoDemo = true;
    state.descritores = JSON.parse(JSON.stringify(DEMO_DATA.descritores));
    state.questoes = sanitizarQuestoesParaPerfil(JSON.parse(JSON.stringify(DEMO_DATA.questoes)), perfil);
    state.fontesDescobertas = ehAdmin() ? JSON.parse(JSON.stringify(DEMO_DATA.fontes_descobertas)) : [];
    state.simulados = sanitizarSimuladosParaPerfil(JSON.parse(JSON.stringify(DEMO_DATA.simulados)), perfil);
    state.logs = ehAdmin() ? JSON.parse(JSON.stringify(DEMO_DATA.logs)) : [];
    pill.textContent = 'Modo Dev Local';
    pill.className = 'status-pill status-demo';
    renderizarTudo();
    return;
  }

  try {
    pill.textContent = 'Sincronizando...';
    const data = await apiAppsGet('bootstrap_pwa');
    state.modoDemo = false;
    state.descritores = data.descritores || [];
    state.questoes = sanitizarQuestoesParaPerfil(data.questoes || [], perfil);
    state.fontesDescobertas = ehAdmin() ? (data.fontes_descobertas || []) : [];
    state.simulados = sanitizarSimuladosParaPerfil(data.simulados || [], perfil);
    state.logs = ehAdmin() ? (data.logs || []) : [];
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
  if (ehAdmin()) {
    renderFontes();
  }
  if (ehAdmin() || ehProfessor()) {
    renderSeletorDescritores();
    renderPreviewSimulado();
  }
  renderHistorico();
}

function renderKPIs() {
  const aprovadas = state.questoes.filter((q) => q.status_revisao === 'Aprovada').length;
  const pendentes = state.questoes.filter((q) => q.status_revisao === 'Pendente Revisão').length;
  const semImg = state.questoes.filter((q) => classificarPendenciaImagem(q) === 'falta_imagem').length;
  const fontesPend = state.fontesDescobertas.filter((f) => f.status === 'Aguardando Aprovação').length;
  document.getElementById('kpiAprovadas').textContent = aprovadas;
  document.getElementById('kpiPendentes').textContent = pendentes;
  document.getElementById('kpiSemImagem').textContent = semImg;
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
  const perfil = perfilAtual();
  const disc = document.getElementById('fDisciplina').value;
  const ano = document.getElementById('fAno').value;
  const desc = document.getElementById('fDescritor').value;
  const status = perfil === 'aluno' ? 'Aprovada' : document.getElementById('fStatus').value;
  const filtroImg = perfil === 'aluno' ? '' : document.getElementById('fImagem').value;
  const busca = document.getElementById('fBusca').value.trim().toLowerCase();

  const filtradas = state.questoes.filter((q) => {
    if (disc && q.disciplina !== disc) return false;
    if (ano && q.ano_etapa !== ano) return false;
    if (desc && q.descritor !== desc) return false;
    if (status && q.status_revisao !== status) return false;
    if (filtroImg && classificarPendenciaImagem(q) !== filtroImg) return false;
    if (busca) {
      const hay = `${q.id_questao} ${q.enunciado} ${q.descritor} ${q.alt_a} ${q.alt_b} ${q.alt_c} ${q.alt_d}`.toLowerCase();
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

    const classImg = classificarPendenciaImagem(q);
    let badgeImgHtml = '';
    if (perfil !== 'aluno') {
      if (classImg === 'falta_imagem') {
        badgeImgHtml = '<span class="badge badge-red">Falta imagem — revisar</span>';
      } else if (classImg === 'tabela_quadro_texto') {
        badgeImgHtml = '<span class="badge badge-blue">Tabela/quadro em texto</span>';
      } else if (classImg === 'com_imagem') {
        badgeImgHtml = '<span class="badge badge-green">Com imagem</span>';
      }
    }

    const temImg = Boolean(q.url_imagem);
    const driveFileId = temImg ? extrairIdGoogleDriveJS(q.url_imagem) : null;
    const alts = [
      ['A', q.alt_a], ['B', q.alt_b], ['C', q.alt_c], ['D', q.alt_d], ['E', q.alt_e]
    ].filter(([, txt]) => String(txt || '').trim());

    const marcadaAluno = state.respostasAluno.get(q.id_questao) || '';
    const altsHtml = alts.map(([l, txt]) => {
      if (perfil === 'aluno') {
        const cls = marcadaAluno === l ? 'selecionavel selecionada-aluno' : 'selecionavel';
        return `<li class="${cls}" data-alt="${l}"><strong>(${l})</strong> ${escapeHtml(txt)}</li>`;
      }
      const cor = String(q.gabarito || '').toUpperCase() === l ? 'correta' : '';
      return `<li class="${cor}"><strong>(${l})</strong> ${escapeHtml(txt)}</li>`;
    }).join('');

    let figHtml = '';
    if (temImg) {
      const caption = perfil === 'aluno'
        ? 'Figura da questão'
        : `Recorte PNG original • dHash: <code>${escapeHtml(q.dhash_imagem || '—')}</code>`;
      if (driveFileId) {
        const cachedSrc = imageCache.get(driveFileId);
        const conteudoImg = cachedSrc
          ? `<img src="${cachedSrc}" alt="Recorte PNG da questão ${escapeHtml(q.id_questao)}" loading="lazy">`
          : `<div class="q-img-slot q-img-status">Aguardando imagem privada do Drive...</div>`;
        figHtml = `
      <figure class="q-figure" data-drive-id="${escapeHtml(driveFileId)}" data-qid="${escapeHtml(q.id_questao)}" data-original-url="${escapeHtml(perfil === 'aluno' ? '' : q.url_imagem)}">
        ${conteudoImg}
        <figcaption>${caption}</figcaption>
      </figure>
    `;
      } else {
        figHtml = `
      <figure class="q-figure" data-qid="${escapeHtml(q.id_questao)}" data-original-url="${escapeHtml(perfil === 'aluno' ? '' : q.url_imagem)}">
        <img src="${escapeHtml(q.url_imagem)}" alt="Recorte PNG da questão ${escapeHtml(q.id_questao)}" loading="lazy">
        <figcaption>${caption}</figcaption>
      </figure>
    `;
      }
    }

    const fonteHtml = perfil === 'aluno'
      ? ''
      : `<small class="muted">Fonte: ${escapeHtml(q.fonte_principal || '—')}</small>`;

    let actionsHtml = '';
    if (perfil === 'admin') {
      actionsHtml = `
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
      `;
    } else if (perfil === 'professor') {
      actionsHtml = `
        <div class="q-actions">
          <span class="badge badge-blue">Descritor: ${escapeHtml(q.descritor || '—')}</span>
          <span class="badge badge-green">Gabarito: ${escapeHtml(q.gabarito || 'N/D')}</span>
        </div>
      `;
    } else if (marcadaAluno) {
      actionsHtml = `
        <div class="q-actions">
          <span class="muted">Alternativa marcada para leitura: <strong>${escapeHtml(marcadaAluno)}</strong> (gabarito oculto no perfil Aluno)</span>
        </div>
      `;
    }

    return `
      <article class="question-card" data-qid="${escapeHtml(q.id_questao)}">
        <div class="q-top">
          <div class="badges">
            <strong>${escapeHtml(q.id_questao)}</strong>
            <span class="badge badge-blue">${escapeHtml(q.sistema || 'SAEB')}</span>
            <span class="badge badge-blue">${escapeHtml(q.disciplina || 'Sem disciplina')}</span>
            <span class="badge badge-blue">${escapeHtml(q.ano_etapa || 'Sem ano')}</span>
            ${perfil !== 'aluno' ? `<span class="badge ${statusClass}">${escapeHtml(q.status_revisao)}</span>` : ''}
            ${badgeImgHtml}
          </div>
          ${fonteHtml}
        </div>

        <div class="q-split ${temImg ? '' : 'no-img'}">
          <div>
            <p class="q-enunciado">${escapeHtml(q.enunciado)}</p>
            <ul class="q-alts">${altsHtml}</ul>
          </div>
          ${figHtml}
        </div>

        ${actionsHtml}
      </article>
    `;
  }).join('');

  if (perfil === 'admin') {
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
  } else if (perfil === 'aluno') {
    cont.querySelectorAll('.question-card').forEach((card) => {
      const qid = card.dataset.qid;
      card.querySelectorAll('.q-alts li[data-alt]').forEach((li) => {
        li.addEventListener('click', () => {
          state.respostasAluno.set(qid, li.dataset.alt);
          renderQuestoes();
        });
      });
    });
  }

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
  if (!ehAdmin()) {
    mostrarToast('Apenas o perfil Administrador pode editar ou revisar questões.');
    return;
  }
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
      revisado_por: (state.sessao && state.sessao.usuario) || 'admin',
      ...alteracoes
    });
    Object.assign(alvo, alteracoes);
    renderizarTudo();
    mostrarToast(`Questão ${idQuestao} salva na planilha.`);
  } catch (err) {
    mostrarToast(`Erro ao atualizar questão: ${err.message}`);
  }
}

async function executarAuditoriaImagens() {
  if (!ehAdmin()) return;
  const modal = document.getElementById('modalAuditoriaImagens');
  const cont = document.getElementById('auditContent');
  cont.innerHTML = '<div class="muted">Executando auditoria de imagens...</div>';
  modal.showModal();

  let resumo = null;
  if (!state.modoDemo && temBackendConfigurado()) {
    try {
      resumo = await apiAppsGet('auditar_imagens');
    } catch (err) {
      cont.innerHTML = `<div class="auth-error">Falha na auditoria ao vivo no Apps Script: ${escapeHtml(err.message)}. Exibindo auditoria local das questões carregadas.</div>`;
    }
  }

  if (!resumo) {
    const faltas = [];
    const tabelas = [];
    let comImg = 0;
    let textoPuro = 0;
    state.questoes.forEach((q) => {
      const c = classificarPendenciaImagem(q);
      if (c === 'com_imagem') comImg++;
      else if (c === 'falta_imagem') {
        faltas.push({
          id_questao: q.id_questao,
          disciplina: q.disciplina,
          ano_etapa: q.ano_etapa,
          status_revisao: q.status_revisao,
          enunciado_resumo: String(q.enunciado || '').replace(/\s+/g, ' ').slice(0, 140),
          recortes_correspondentes: []
        });
      } else if (c === 'tabela_quadro_texto') {
        tabelas.push({
          id_questao: q.id_questao,
          disciplina: q.disciplina,
          ano_etapa: q.ano_etapa,
          status_revisao: q.status_revisao,
          enunciado_resumo: String(q.enunciado || '').replace(/\s+/g, ' ').slice(0, 140)
        });
      } else {
        textoPuro++;
      }
    });
    resumo = {
      origem: 'local',
      total_questoes: state.questoes.length,
      com_imagem: comImg,
      total_recortes_drive: null,
      faltas_reais_count: faltas.length,
      tabelas_quadros_texto_count: tabelas.length,
      texto_puro_count: textoPuro,
      faltas_reais: faltas,
      tabelas_quadros_texto: tabelas
    };
  }

  const infoDrive = resumo.total_recortes_drive === null
    ? 'Auditoria local (sem acesso direto à pasta Recortes_PNG neste modo).'
    : `Arquivos encontrados em <code>Recortes_PNG</code>: <strong>${resumo.total_recortes_drive}</strong>.`;

  const faltasHtml = (resumo.faltas_reais || []).length
    ? resumo.faltas_reais.map((it) => `
        <div class="audit-item falta">
          <strong>${escapeHtml(it.id_questao)}</strong> • ${escapeHtml(it.disciplina || '')} ${escapeHtml(it.ano_etapa || '')}
          <span class="badge badge-warn">${escapeHtml(it.status_revisao || 'Pendente Revisão')}</span><br>
          <span class="muted">${escapeHtml(it.enunciado_resumo || '')}</span>
          ${(it.recortes_correspondentes || []).length
            ? `<div style="margin-top:4px;">Possível recorte em <code>Recortes_PNG</code>: <strong>${escapeHtml(it.recortes_correspondentes.join(', '))}</strong></div>`
            : ''}
        </div>
      `).join('')
    : '<div class="muted">Nenhuma falta real de imagem detectada.</div>';

  const tabelasHtml = (resumo.tabelas_quadros_texto || []).length
    ? resumo.tabelas_quadros_texto.map((it) => `
        <div class="audit-item tabela">
          <strong>${escapeHtml(it.id_questao)}</strong> • ${escapeHtml(it.disciplina || '')} ${escapeHtml(it.ano_etapa || '')}
          <span class="badge badge-blue">Tabela/quadro em texto</span><br>
          <span class="muted">${escapeHtml(it.enunciado_resumo || '')}</span>
        </div>
      `).join('')
    : '<div class="muted">Nenhuma tabela/quadro transcrito identificado.</div>';

  const html = `
    <div class="info-banner">
      Total: <strong>${resumo.total_questoes}</strong> •
      Com imagem: <strong>${resumo.com_imagem}</strong> •
      Faltas reais: <strong>${resumo.faltas_reais_count}</strong> •
      Tabelas/quadros em texto: <strong>${resumo.tabelas_quadros_texto_count}</strong> •
      Texto puro: <strong>${resumo.texto_puro_count}</strong><br>
      ${infoDrive}
    </div>
    <h3>Faltas reais de imagem (manter em Pendente Revisão)</h3>
    <div class="stack-sm">${faltasHtml}</div>
    <h3 style="margin-top:12px;">Tabelas / quadros já transcritos em texto</h3>
    <div class="stack-sm">${tabelasHtml}</div>
  `;

  if (cont.querySelector('.auth-error')) {
    cont.insertAdjacentHTML('beforeend', html);
  } else {
    cont.innerHTML = html;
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
  if (!ehAdmin()) {
    mostrarToast('Apenas o perfil Administrador pode aprovar ou rejeitar fontes.');
    return;
  }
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
      revisado_por: (state.sessao && state.sessao.usuario) || 'admin'
    });
    alvo.status = novoStatus;
    renderizarTudo();
    mostrarToast(`Fonte ${idDescoberta} atualizada para "${novoStatus}".`);
  } catch (err) {
    mostrarToast(`Erro ao atualizar fonte: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Seletor de descritores + dedupeSelecao() + Disparo (admin) / Export (professor)
// ---------------------------------------------------------------------------
function obterSelecaoSimulado() {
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
  return { selecionadas: unicas.slice(0, qtdMax), removidas };
}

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
  const { selecionadas, removidas } = obterSelecaoSimulado();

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

function exportarSelecaoJSON() {
  const { selecionadas } = obterSelecaoSimulado();
  if (!selecionadas.length) {
    mostrarToast('Não há questões selecionadas para exportar.');
    return;
  }
  const pacote = {
    titulo: document.getElementById('simTitulo').value.trim(),
    disciplina: document.getElementById('simDisciplina').value,
    ano_etapa: document.getElementById('simAno').value,
    sistema: document.getElementById('simSistema').value,
    descritores: [...state.descritoresSelecionados],
    quantidade: selecionadas.length,
    gerado_em: new Date().toISOString(),
    questoes: selecionadas
  };
  const blob = new Blob([JSON.stringify(pacote, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'selecao_simulado_saeb_saepe.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  mostrarToast('Seleção exportada em JSON.');
}

async function dispararWorkflowSimulado(ev) {
  ev.preventDefault();
  if (!ehAdmin()) {
    mostrarToast('Apenas o perfil Administrador pode disparar o workflow no GitHub Actions.');
    return;
  }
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
  const perfil = perfilAtual();
  const tbSim = document.getElementById('tbodySimulados');
  const colspan = perfil === 'aluno' ? 6 : 7;

  tbSim.innerHTML = state.simulados.length
    ? state.simulados.map((s) => {
        const links = perfil === 'aluno'
          ? (s.url_pdf_aluno ? `<a href="${escapeHtml(s.url_pdf_aluno)}" target="_blank" rel="noopener noreferrer">PDF Aluno</a>` : '—')
          : ([
              s.url_pdf_aluno ? `<a href="${escapeHtml(s.url_pdf_aluno)}" target="_blank" rel="noopener noreferrer">PDF Aluno</a>` : '',
              s.url_pdf_professor ? `<a href="${escapeHtml(s.url_pdf_professor)}" target="_blank" rel="noopener noreferrer">PDF Prof</a>` : '',
              s.url_docx ? `<a href="${escapeHtml(s.url_docx)}" target="_blank" rel="noopener noreferrer">DOCX</a>` : '',
              s.url_pptx ? `<a href="${escapeHtml(s.url_pptx)}" target="_blank" rel="noopener noreferrer">PPTX</a>` : ''
            ].filter(Boolean).join(' • ') || '—');

        const colAuto = perfil === 'aluno'
          ? ''
          : `<td><span class="badge ${s.atualizacao_automatica === 'SIM' ? 'badge-green' : 'badge-blue'}">${escapeHtml(s.atualizacao_automatica || 'NAO')}</span></td>`;

        return `
          <tr>
            <td><code>${escapeHtml(s.id_simulado)}</code></td>
            <td>${escapeHtml(s.titulo)}</td>
            <td>${escapeHtml(s.disciplina)} / ${escapeHtml(s.ano_etapa)}</td>
            <td>${escapeHtml(s.quantidade_questoes)}</td>
            ${colAuto}
            <td>${links}</td>
            <td>${escapeHtml(s.ultima_geracao || '')}</td>
          </tr>
        `;
      }).join('')
    : `<tr><td colspan="${colspan}" class="muted">Nenhum simulado gerado ainda.</td></tr>`;

  if (perfil === 'admin') {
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
}

// ---------------------------------------------------------------------------
// Inicialização e eventos
// ---------------------------------------------------------------------------
function init() {
  // 1. Aviso inicial -> Login
  document.getElementById('btnProsseguirLogin').addEventListener('click', () => {
    mostrarTelaLogin();
  });

  // 2. Eventos da tela de Login
  document.getElementById('formLogin').addEventListener('submit', realizarLoginRemoto);
  document.getElementById('btnToggleSenha').addEventListener('click', () => {
    const inp = document.getElementById('loginSenha');
    const btn = document.getElementById('btnToggleSenha');
    if (inp.type === 'password') {
      inp.type = 'text';
      btn.textContent = 'Ocultar';
    } else {
      inp.type = 'password';
      btn.textContent = 'Ver';
    }
  });
  document.querySelectorAll('.btn-dev-login').forEach((btn) => {
    btn.addEventListener('click', () => realizarLoginDevLocal(btn.dataset.role));
  });
  document.getElementById('btnSalvarUrlLogin').addEventListener('click', () => {
    const url = document.getElementById('loginAppsUrl').value.trim();
    salvarConfig({ ...state.config, appsUrl: url });
    atualizarEstadoTelaLogin();
    mostrarToast(url ? 'URL do Apps Script salva. Faça login com usuário e senha.' : 'URL removida (modo dev local).');
  });
  document.getElementById('btnLimparUrlLogin').addEventListener('click', () => {
    salvarConfig({ ...state.config, appsUrl: '' });
    atualizarEstadoTelaLogin();
    mostrarToast('Modo desenvolvimento local ativado.');
  });

  // 3. Abas
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.classList.contains('hidden')) return;
      ativarAba(btn.dataset.tab);
    });
  });

  // 4. Filtros
  ['fDisciplina', 'fAno', 'fDescritor', 'fStatus', 'fImagem', 'fBusca'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', renderQuestoes);
    el.addEventListener('change', renderQuestoes);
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
  document.getElementById('btnExportarSelecao').addEventListener('click', exportarSelecaoJSON);
  document.getElementById('btnSync').addEventListener('click', sincronizarDados);
  document.getElementById('btnLogout').addEventListener('click', logout);
  document.getElementById('btnAuditarImagens').addEventListener('click', executarAuditoriaImagens);

  // Modal de auditoria
  const modalAud = document.getElementById('modalAuditoriaImagens');
  document.getElementById('btnFecharAuditoria').addEventListener('click', () => modalAud.close());

  // Modal de configuração (exclusivo admin)
  const modal = document.getElementById('modalConfig');
  document.getElementById('btnConfig').addEventListener('click', () => {
    if (!ehAdmin()) {
      mostrarToast('Acesso restrito ao perfil Administrador.');
      return;
    }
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
    if (!ehAdmin()) return;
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

  // Inicialização do fluxo: se já há sessão válida em sessionStorage, abre direto o app;
  // caso contrário, exibe SEMPRE o aviso inicial primeiro ("Projeto idealizado pelo Professor Benílton").
  if (state.sessao) {
    mostrarAppAutenticado();
  } else {
    mostrarAvisoInicial();
  }
}

document.addEventListener('DOMContentLoaded', init);
