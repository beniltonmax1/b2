/**
 * PWA Banco de Simulados SAEB/SAEPE
 * - Aviso inicial antes do login ("Projeto idealizado pelo Professor Benílton")
 * - Login/senha validados no backend Google Apps Script (hash SHA-256 + salt em PropertiesService)
 *   conectado automaticamente pela URL padrão /exec (substituível apenas nas Configurações do admin)
 * - 4 perfis: admin (total), diretor (questões/filtros/histórico/downloads e montar simulados),
 *   professor (simulados/filtros/downloads), aluno (restrito, sem gabarito)
 * - Aba "Montar Simulado": Abrir no Aplicativo (Aluno/Professor), Baixar PDF local,
 *   Criar no Documentos Google e Criar nas Apresentações Google via OAuth da conta do próprio usuário
 * - Proxy autenticado action=imagem do Apps Script preservado para todos os perfis autenticados
 */

const STORAGE_KEY = 'saeb_saepe_pwa_config_v1';
const SESSION_KEY = 'saeb_saepe_pwa_session_v1';
const TURMAS_9ANO_STORAGE_KEY = 'saeb_saepe_b2_turmas_9ano_v1';
const TURMAS_9ANO_PADRAO = ['9º A', '9º B', '9º C', '9º D'];
const DEFAULT_APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbw00SPx1fCVtFcEnQRmqd-Uvp-4M-nIUXeFWKOgIQqs5DurHflU1vaNzXuskdffQUT4/exec';
// Fallback configurável no frontend caso GOOGLE_OAUTH_CLIENT_ID não esteja no Apps Script
const DEFAULT_GOOGLE_OAUTH_CLIENT_ID = '';
const GOOGLE_OAUTH_SCOPES = 'https://www.googleapis.com/auth/drive.file openid email';
const RE_GOOGLE_CLIENT_ID = /^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/;
const GOOGLE_OAUTH_TIMEOUT_MS = 120000;

// Cache em memória por sessão para imagens privadas carregadas via Apps Script
const imageCache = new Map();
const imageInFlight = new Map();
const IMG_CONCORRENCIA_MAX = 4;

// Estado OAuth Google do usuário (exclusivamente em memória — nunca salvo em storage nem enviado ao backend)
const googleOAuthState = {
  accessToken: '',
  expiraEm: 0,
  clientIdAtivo: '',
  email: '',
  sub: '',
  emAndamento: false
};

const PERFIS_LABEL = {
  admin: 'Administrador',
  diretor: 'Diretor',
  professor: 'Professor',
  aluno: 'Aluno'
};

// Regras de classificação de imagem (espelhadas de auditarQuestoesSemImagem no Apps Script)
const RE_FIG_ESTRITA = /(figura|imagem|gr[aá]fico|tirinha|charge|quadrinhos?|ilustra[cç][aã]o|fotografia|foto\b|mapa\b|planta baixa|desenho|cartaz|an[uú]ncio|esquema|diagrama|reta num[eé]rica|plano cartesiano|malha quadriculada|rel[oó]gio|balan[cç]a|term[oô]metro|infogr[aá]fico|bandeira|s[oó]lido geom[eé]trico|pol[ií]gono|tri[aâ]ngulo|circunfer[eê]ncia|logotipo|placa\b|etiqueta|r[oó]tulo|embalagem|p[oô]ster)/i;
const RE_TABELA_QUADRO = /(tabela|quadro|grade|agenda|calend[aá]rio|card[aá]pio|hor[aá]rio|lista de pre[cç]os)/i;

const state = {
  config: carregarConfig(),
  sessao: carregarSessao(),
  turmas9Ano: carregarTurmas9Ano(),
  googleOAuthClientId: '',
  googleExportBloqueado: false,
  vinculosGoogle: { resumo_usuarios: [], registros: [] },
  desempenho: window.B2Desempenho
    ? window.B2Desempenho.carregarEstadoLocal()
    : { tituloSimulado: '', questoesBase: [], registros: [] },
  descritores: [],
  questoes: [],
  fontesDescobertas: [],
  simulados: [],
  logs: [],
  descritoresSelecionados: new Set(),
  respostasAluno: new Map(),
  simuladoViewerPacote: null,
  simuladoViewerModoProfessor: false,
  simuladoExportEmAndamento: false,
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
      status_revisao: 'Pendente Revisão'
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
      status_revisao: 'Aprovada'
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
      status_revisao: 'Aprovada'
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
      status_revisao: 'Pendente Revisão'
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
      status_revisao: 'Pendente Revisão'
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

function normalizarNomeTurma9Ano(entrada) {
  let raw = String(entrada || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  // Remove prefixo redundante "9º ano", "9o", "9°", "9" e padroniza como "9º <SUFIXO>"
  const match9 = raw.match(/^9\s*[º°o]?\s*(?:ano\s*)?(.*)$/i);
  let sufixo = match9 ? match9[1].trim() : raw;
  if (!sufixo) return '';
  if (sufixo.length <= 2) {
    sufixo = sufixo.toUpperCase();
  }
  return `9º ${sufixo}`;
}

function carregarTurmas9Ano() {
  try {
    const raw = localStorage.getItem(TURMAS_9ANO_STORAGE_KEY);
    if (!raw) return [...TURMAS_9ANO_PADRAO];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.length) return [...TURMAS_9ANO_PADRAO];
    const unicas = [];
    const vistas = new Set();
    parsed.forEach((item) => {
      const norm = normalizarNomeTurma9Ano(item);
      const chave = norm.toLowerCase();
      if (norm && !vistas.has(chave)) {
        vistas.add(chave);
        unicas.push(norm);
      }
    });
    return unicas.length ? unicas : [...TURMAS_9ANO_PADRAO];
  } catch {
    return [...TURMAS_9ANO_PADRAO];
  }
}

function salvarTurmas9Ano(lista) {
  state.turmas9Ano = Array.isArray(lista) && lista.length ? [...lista] : [...TURMAS_9ANO_PADRAO];
  try {
    localStorage.setItem(TURMAS_9ANO_STORAGE_KEY, JSON.stringify(state.turmas9Ano));
  } catch {
    // Ignora falha de storage
  }
}

function preencherSelectTurma(el, turmas, incluirOpcaoTodas = false) {
  if (!el) return;
  const atual = el.value;
  const opcoes = [];
  if (incluirOpcaoTodas) {
    opcoes.push('<option value="">Todas as turmas (9º ano)</option>');
  }
  turmas.forEach((t) => {
    opcoes.push(`<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`);
  });
  el.innerHTML = opcoes.join('');
  if (atual && turmas.includes(atual)) {
    el.value = atual;
  } else if (!incluirOpcaoTodas && turmas.length) {
    el.value = turmas[0];
  } else {
    el.value = '';
  }
}

function preencherSeletoresTurmas9Ano() {
  const ativas = state.turmas9Ano && state.turmas9Ano.length ? state.turmas9Ano : [...TURMAS_9ANO_PADRAO];
  preencherSelectTurma(document.getElementById('simTurma'), ativas, true);
  preencherSelectTurma(document.getElementById('omrTurma'), ativas, false);
  preencherSelectTurma(document.getElementById('desempAlunoTurma'), ativas, false);
}

function renderGerenciadorTurmas9Ano() {
  if (ehAluno()) return;
  const cont = document.getElementById('listaTurmas9Ano');
  if (!cont) return;
  const ativas = state.turmas9Ano && state.turmas9Ano.length ? state.turmas9Ano : [...TURMAS_9ANO_PADRAO];

  cont.innerHTML = ativas.map((t) => `
    <span class="turma-chip">
      <span>${escapeHtml(t)}</span>
      <button type="button" class="turma-chip-remove" data-turma="${escapeHtml(t)}" title="Remover ${escapeHtml(t)} da lista ativa" aria-label="Remover ${escapeHtml(t)}">&times;</button>
    </span>
  `).join('');

  cont.querySelectorAll('.turma-chip-remove').forEach((btn) => {
    btn.addEventListener('click', () => removerTurma9Ano(btn.dataset.turma));
  });
}

function adicionarTurma9Ano(entrada) {
  if (!(ehAdmin() || ehDiretor() || ehProfessor())) return;
  const nome = normalizarNomeTurma9Ano(entrada);
  if (!nome) {
    mostrarToast('Informe o nome ou letra da turma de 9º ano (ex.: 9º E ou E).');
    return;
  }
  const existe = state.turmas9Ano.some((t) => t.toLowerCase() === nome.toLowerCase());
  if (existe) {
    mostrarToast(`A turma "${nome}" já está na lista ativa.`);
    return;
  }
  const novaLista = [...state.turmas9Ano, nome].sort((a, b) =>
    a.localeCompare(b, 'pt-BR', { numeric: true })
  );
  salvarTurmas9Ano(novaLista);
  renderGerenciadorTurmas9Ano();
  preencherSeletoresTurmas9Ano();
  renderDesempenho();
  mostrarToast(`Turma "${nome}" incluída.`);
}

function removerTurma9Ano(nomeTurma) {
  if (!(ehAdmin() || ehDiretor() || ehProfessor())) return;
  if (state.turmas9Ano.length <= 1) {
    mostrarToast('Mantenha pelo menos uma turma ativa do 9º ano.');
    return;
  }
  // Remove apenas da lista ativa no localStorage — nunca apaga registros históricos
  const novaLista = state.turmas9Ano.filter((t) => t !== nomeTurma);
  salvarTurmas9Ano(novaLista);
  renderGerenciadorTurmas9Ano();
  preencherSeletoresTurmas9Ano();
  renderDesempenho();
  mostrarToast(`Turma "${nomeTurma}" removida da lista ativa (histórico preservado).`);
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

function ehDiretor() {
  return perfilAtual() === 'diretor';
}

function ehProfessor() {
  return perfilAtual() === 'professor';
}

function ehAluno() {
  return perfilAtual() === 'aluno';
}

function obterAppsUrl() {
  return String(state.config.appsUrl || '').trim() || DEFAULT_APPS_SCRIPT_URL;
}

function temBackendConfigurado() {
  return Boolean(obterAppsUrl());
}

function sanitizarQuestaoSemFonte(q) {
  const copia = { ...q };
  delete copia.fonte_principal;
  delete copia.fontes_associadas;
  delete copia.sha256_pdf_origem;
  delete copia.pagina_pdf;
  delete copia.observacoes;
  return copia;
}

function sanitizarQuestaoParaDocente(q) {
  return {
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
    gabarito: q.gabarito,
    tem_imagem: q.tem_imagem,
    url_imagem: q.url_imagem,
    status_revisao: q.status_revisao
  };
}

/**
 * Sanitização defensiva no cliente (espelha a sanitização do servidor).
 * Remove fonte/origem para todos os perfis, remove IDs/hashes/metadados internos
 * para professor/diretor e garante que o perfil aluno NUNCA tenha gabarito em memória/DOM.
 */
function sanitizarQuestoesParaPerfil(questoes, perfil) {
  if (perfil === 'aluno') {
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
        status_revisao: q.status_revisao
      }));
  }
  if (perfil === 'professor' || perfil === 'diretor') {
    return questoes.map(sanitizarQuestaoParaDocente);
  }
  return questoes.map(sanitizarQuestaoSemFonte);
}

function sanitizarSimuladosParaPerfil(simulados, perfil) {
  if (perfil === 'aluno') {
    return simulados.map((s) => ({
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
  if (perfil === 'professor' || perfil === 'diretor') {
    return simulados.map((s) => ({
      titulo: s.titulo,
      disciplina: s.disciplina,
      ano_etapa: s.ano_etapa,
      sistema: s.sistema,
      quantidade_questoes: s.quantidade_questoes,
      atualizacao_automatica: s.atualizacao_automatica,
      url_pdf_aluno: s.url_pdf_aluno,
      url_pdf_professor: s.url_pdf_professor,
      url_docx: s.url_docx,
      url_pptx: s.url_pptx,
      ultima_geracao: s.ultima_geracao,
      status: s.status
    }));
  }
  return simulados;
}

function mostrarToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(mostrarToast._t);
  mostrarToast._t = setTimeout(() => el.classList.add('hidden'), 3800);
}

function normalizarRotuloSaebSaepe(texto) {
  return String(texto ?? '')
    .replace(/\bSAEB\s*[/\-–—]?\s*SAEB\b/gi, 'SAEB / SAEPE')
    .replace(/\bSAEPE\s*[/\-–—]?\s*SAEPE\b/gi, 'SAEB / SAEPE');
}

function escapeHtml(s) {
  return normalizarRotuloSaebSaepe(s)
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
    if (!obterAppsUrl() || (!creds.session_token && !creds.token)) {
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
  const linkDrive = urlOriginal && ehAdmin()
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
  const appsUrl = obterAppsUrl();
  const creds = credenciaisRequisicao();
  const qs = new URLSearchParams({ action, ...creds, ...params });
  const resp = await fetch(`${appsUrl}?${qs.toString()}`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data.ok) {
    if (data.code === 'SESSION_EXPIRED') {
      encerrarSessaoLocal('Sessão expirada. Faça login novamente.');
    }
    const err = new Error(data.error || 'Erro desconhecido no Apps Script');
    err.code = data.code || '';
    err.bloqueado = Boolean(data.bloqueado);
    throw err;
  }
  return data;
}

async function apiAppsPost(action, payload = {}, semCredenciais = false) {
  const appsUrl = obterAppsUrl();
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
    const err = new Error(data.error || 'Erro desconhecido no Apps Script');
    err.code = data.code || '';
    err.bloqueado = Boolean(data.bloqueado);
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Fluxo de Aviso Inicial, Login, Logout e Aplicação de Perfil na UI
// ---------------------------------------------------------------------------
function atualizarEstadoTelaLogin() {
  const btnEntrar = document.getElementById('btnEntrar');
  const inpUsuario = document.getElementById('loginUsuario');
  const inpSenha = document.getElementById('loginSenha');
  if (btnEntrar) btnEntrar.disabled = false;
  if (inpUsuario) inpUsuario.disabled = false;
  if (inpSenha) inpSenha.disabled = false;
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
  const inpUsuario = document.getElementById('loginUsuario');
  if (inpUsuario) inpUsuario.focus();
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
  } else if (perfil === 'professor' || perfil === 'diretor') {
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
  if (nome !== 'corrigir') {
    pararCameraOmr();
  }
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === nome);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${nome}`);
  });
  if (nome === 'corrigir' && !ehAluno()) {
    sincronizarSimuladoOmr(false);
    renderCorrigirGabarito();
  }
  if (nome === 'desempenho') {
    renderDesempenho();
  }
}

async function realizarLoginRemoto(ev) {
  ev.preventDefault();
  const errEl = document.getElementById('loginErro');
  errEl.classList.add('hidden');

  if (!temBackendConfigurado()) {
    errEl.textContent = 'Servidor indisponível no momento. Contate o administrador.';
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

function limparTokenGoogleOAuth(revogar = false) {
  const tokenAnterior = googleOAuthState.accessToken;
  googleOAuthState.accessToken = '';
  googleOAuthState.expiraEm = 0;
  googleOAuthState.clientIdAtivo = '';
  googleOAuthState.email = '';
  googleOAuthState.sub = '';
  if (revogar && tokenAnterior && window.google && window.google.accounts && window.google.accounts.oauth2) {
    try {
      window.google.accounts.oauth2.revoke(tokenAnterior, () => {});
    } catch {
      // Ignora erro de revogação best-effort
    }
  }
  renderBarraContaGoogle();
}

function encerrarSessaoLocal(aviso = '') {
  pararCameraOmr();
  limparTokenGoogleOAuth(true);
  salvarSessao(null);
  imageCache.clear();
  state.googleOAuthClientId = '';
  state.googleExportBloqueado = false;
  state.vinculosGoogle = { resumo_usuarios: [], registros: [] };
  state.respostasAluno.clear();
  state.descritores = [];
  state.questoes = [];
  state.fontesDescobertas = [];
  state.simulados = [];
  state.logs = [];
  state.descritoresSelecionados.clear();
  state.simuladoViewerPacote = null;
  mostrarStatusSimulado('', '');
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
    state.googleOAuthClientId = String(data.google_oauth_client_id || '').trim();
    state.googleExportBloqueado = Boolean(data.google_export_bloqueado);
    if (state.googleExportBloqueado) {
      limparTokenGoogleOAuth(true);
    }
    state.descritores = data.descritores || [];
    state.questoes = sanitizarQuestoesParaPerfil(data.questoes || [], perfil);
    state.fontesDescobertas = ehAdmin() ? (data.fontes_descobertas || []) : [];
    state.simulados = sanitizarSimuladosParaPerfil(data.simulados || [], perfil);
    state.logs = ehAdmin() ? (data.logs || []) : [];
    state.vinculosGoogle = ehAdmin() && data.vinculos_google
      ? data.vinculos_google
      : { resumo_usuarios: [], registros: [] };
    pill.textContent = 'Conectado à Planilha';
    pill.className = 'status-pill status-ok';
    if (perfil === 'aluno' && window.B2Desempenho) {
      try {
        const resDesempAluno = await apiAppsGet('listar_resultados_desempenho');
        if (resDesempAluno && Array.isArray(resDesempAluno.registros) && resDesempAluno.registros.length) {
          state.desempenho = window.B2Desempenho.mesclarRegistrosDaPlanilha(state.desempenho, resDesempAluno);
          salvarEstadoDesempenho();
        }
      } catch {
        // Mantém backup local se offline ou sem resultados remotos
      }
    }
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
  if (ehAdmin() || ehDiretor() || ehProfessor()) {
    renderGerenciadorTurmas9Ano();
    preencherSeletoresTurmas9Ano();
    renderSeletorDescritores();
    renderPreviewSimulado();
    renderBarraContaGoogle();
    sincronizarSimuladoOmr(false);
    renderCorrigirGabarito();
  }
  renderDesempenho();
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
      const hay = perfil === 'admin'
        ? `${q.id_questao || ''} ${q.enunciado} ${q.descritor} ${q.alt_a} ${q.alt_b} ${q.alt_c} ${q.alt_d}`.toLowerCase()
        : `${q.enunciado} ${q.descritor} ${q.alt_a} ${q.alt_b} ${q.alt_c} ${q.alt_d}`.toLowerCase();
      if (!hay.includes(busca)) return false;
    }
    return true;
  });

  const cont = document.getElementById('listaQuestoes');
  if (!filtradas.length) {
    cont.innerHTML = '<div class="card muted">Nenhuma questão encontrada para os filtros selecionados.</div>';
    return;
  }

  cont.innerHTML = filtradas.map((q, idxQuestao) => {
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

    const chaveAluno = q.id_questao || `idx-${idxQuestao}`;
    const marcadaAluno = state.respostasAluno.get(chaveAluno) || '';
    const altsHtml = alts.map(([l, txt]) => {
      if (perfil === 'aluno') {
        const cls = marcadaAluno === l ? 'selecionavel selecionada-aluno' : 'selecionavel';
        return `<li class="${cls}" data-alt="${l}"><strong>(${l})</strong> ${escapeHtml(txt)}</li>`;
      }
      const cor = String(q.gabarito || '').toUpperCase() === l ? 'correta' : '';
      return `<li class="${cor}"><strong>(${l})</strong> ${escapeHtml(txt)}</li>`;
    }).join('');

    const rotuloQuestao = perfil === 'admin' && q.id_questao
      ? q.id_questao
      : `Questão ${String(idxQuestao + 1).padStart(2, '0')}`;

    let figHtml = '';
    if (temImg) {
      const caption = perfil === 'admin'
        ? `Recorte PNG original • dHash: <code>${escapeHtml(q.dhash_imagem || '—')}</code>`
        : 'Figura da questão';
      const urlOriginalVisivel = perfil === 'admin' ? q.url_imagem : '';
      if (driveFileId) {
        const cachedSrc = imageCache.get(driveFileId);
        const conteudoImg = cachedSrc
          ? `<img src="${cachedSrc}" alt="Figura da ${escapeHtml(rotuloQuestao)}" loading="lazy">`
          : `<div class="q-img-slot q-img-status">Carregando imagem da questão...</div>`;
        figHtml = `
      <figure class="q-figure" data-drive-id="${escapeHtml(driveFileId)}" data-qid="${escapeHtml(rotuloQuestao)}" data-original-url="${escapeHtml(urlOriginalVisivel)}">
        ${conteudoImg}
        <figcaption>${caption}</figcaption>
      </figure>
    `;
      } else {
        figHtml = `
      <figure class="q-figure" data-qid="${escapeHtml(rotuloQuestao)}" data-original-url="${escapeHtml(urlOriginalVisivel)}">
        <img src="${escapeHtml(q.url_imagem)}" alt="Figura da ${escapeHtml(rotuloQuestao)}" loading="lazy">
        <figcaption>${caption}</figcaption>
      </figure>
    `;
      }
    }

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
    } else if (perfil === 'professor' || perfil === 'diretor') {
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

    const attrQid = perfil === 'admin'
      ? `data-qid="${escapeHtml(q.id_questao || '')}"`
      : (perfil === 'aluno' ? `data-qid="${escapeHtml(chaveAluno)}"` : '');

    return `
      <article class="question-card" ${attrQid}>
        <div class="q-top">
          <div class="badges">
            <strong>${escapeHtml(rotuloQuestao)}</strong>
            <span class="badge badge-blue">${escapeHtml(q.sistema || 'SAEB / SAEPE')}</span>
            <span class="badge badge-blue">${escapeHtml(q.disciplina || 'Sem disciplina')}</span>
            <span class="badge badge-blue">${escapeHtml(q.ano_etapa || 'Sem ano')}</span>
            ${perfil !== 'aluno' ? `<span class="badge ${statusClass}">${escapeHtml(q.status_revisao)}</span>` : ''}
            ${badgeImgHtml}
          </div>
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
  const { selecionadas } = obterSelecaoSimulado();
  const incluirGab = Boolean(document.getElementById('simIncluirGabarito') && document.getElementById('simIncluirGabarito').checked);

  document.getElementById('previewResumo').innerHTML =
    `<strong>${selecionadas.length}</strong> questão(ões) aprovada(s) pronta(s) para o simulado.` +
    (incluirGab ? ' <span>Modo: <strong>Professor (com gabarito)</strong>.</span>' : ' <span>Modo: <strong>Aluno (sem gabarito)</strong>.</span>');

  const listEl = document.getElementById('previewQuestoes');
  if (!selecionadas.length) {
    listEl.innerHTML = '<div class="muted">Nenhuma questão aprovada corresponde aos critérios atuais. Ajuste os filtros acima para selecionar questões.</div>';
    return;
  }

  listEl.innerHTML = selecionadas.map((q, i) => `
    <div class="question-card" style="padding:10px 12px;">
      <div class="badges" style="margin-bottom:4px;">
        <strong>Questão ${String(i + 1).padStart(2, '0')}</strong>
        ${q.url_imagem ? '<span class="badge badge-blue">Com imagem</span>' : ''}
        ${incluirGab ? `<span class="badge badge-green">Gabarito: ${escapeHtml(q.gabarito || 'N/D')}</span>` : ''}
      </div>
      <div style="font-size:0.88rem;">${escapeHtml(String(q.enunciado || '').slice(0, 180))}</div>
    </div>
  `).join('');
}

// ---------------------------------------------------------------------------
// Montar Simulado: Visualização no App, PDF Local e Google Docs/Slides (OAuth)
// ---------------------------------------------------------------------------
function mostrarStatusSimulado(tipo, mensagem, acoesHtml = '') {
  const box = document.getElementById('simuladoStatusBox');
  if (!box) return;
  if (!mensagem) {
    box.className = 'sim-status-box hidden';
    box.innerHTML = '';
    return;
  }
  const cls = tipo ? `status-${tipo}` : 'status-info';
  box.className = `sim-status-box ${cls}`;
  box.innerHTML = `
    <div>${escapeHtml(mensagem)}</div>
    ${acoesHtml ? `<div class="sim-status-actions">${acoesHtml}</div>` : ''}
  `;
}

function definirBotoesSimuladoOcupados(ocupado) {
  state.simuladoExportEmAndamento = ocupado;
  ['btnAbrirNoApp', 'btnBaixarPdf', 'btnCriarGoogleDocs', 'btnCriarGoogleSlides', 'btnVincularGoogle', 'btnDesvincularGoogle'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = ocupado;
  });
}

function temTokenGoogleAtivo() {
  const clientId = obterGoogleOAuthClientId();
  return Boolean(
    clientId &&
    googleOAuthState.accessToken &&
    googleOAuthState.clientIdAtivo === clientId &&
    Date.now() < googleOAuthState.expiraEm
  );
}

function renderBarraContaGoogle() {
  const bar = document.getElementById('googleAccountBar');
  const txt = document.getElementById('googleAccountText');
  const btnVinc = document.getElementById('btnVincularGoogle');
  const btnDesv = document.getElementById('btnDesvincularGoogle');
  if (!bar || !txt || !btnVinc || !btnDesv) return;

  bar.classList.remove('vinculada', 'bloqueada');

  if (state.googleExportBloqueado) {
    bar.classList.add('bloqueada');
    txt.textContent = 'Exportação Google bloqueada pelo administrador. Use "Abrir no Aplicativo" ou "Baixar PDF".';
    btnVinc.textContent = 'Tentar novamente';
    btnDesv.classList.add('hidden');
    return;
  }

  if (temTokenGoogleAtivo()) {
    bar.classList.add('vinculada');
    txt.textContent = googleOAuthState.email
      ? `Conta Google vinculada: ${googleOAuthState.email}`
      : 'Conta Google vinculada nesta sessão.';
    btnVinc.textContent = 'Trocar conta Google';
    btnDesv.classList.remove('hidden');
    return;
  }

  txt.textContent = 'Vincule sua própria conta Google para criar no Documentos ou Apresentações Google (sem aprovação prévia).';
  btnVinc.textContent = 'Vincular conta Google';
  btnDesv.classList.add('hidden');
}

function medirImagemDataUrl(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        width: img.naturalWidth || 640,
        height: img.naturalHeight || 400
      });
    };
    img.onerror = () => resolve({ width: 640, height: 400 });
    img.src = dataUrl;
  });
}

function converterDataUrlParaPng(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = Math.max(1, img.naturalWidth || 640);
        const h = Math.max(1, img.naturalHeight || 400);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve({
          dataUrl: canvas.toDataURL('image/png'),
          width: w,
          height: h
        });
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Não foi possível decodificar a imagem.'));
    img.src = dataUrl;
  });
}

async function resolverImagemQuestaoParaExportacao(urlImagem) {
  const raw = String(urlImagem || '').trim();
  if (!raw) return null;

  let dataUrl = '';
  const driveId = extrairIdGoogleDriveJS(raw);
  if (driveId) {
    dataUrl = await buscarImagemDriveAutenticada(driveId);
  } else if (/^data:image\//i.test(raw)) {
    dataUrl = raw;
  } else if (/^https?:\/\//i.test(raw)) {
    const resp = await fetch(raw);
    if (!resp.ok) throw new Error('Falha ao baixar imagem.');
    const blob = await resp.blob();
    dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Falha ao ler imagem.'));
      reader.readAsDataURL(blob);
    });
  } else {
    return null;
  }

  if (!dataUrl) return null;

  // Garante formato PNG/JPEG padrão compatível com PDF, Google Docs e Google Slides
  if (/^data:image\/(?:png|jpeg|jpg);base64,/i.test(dataUrl)) {
    const dims = await medirImagemDataUrl(dataUrl);
    return { dataUrl, width: dims.width, height: dims.height };
  }
  return converterDataUrlParaPng(dataUrl);
}

async function prepararSimuladoComImagens(incluirGabarito, onProgresso) {
  if (!window.SimuladoExport) {
    throw new Error('Módulo de montagem do simulado não carregado. Recarregue a página.');
  }
  const { selecionadas } = obterSelecaoSimulado();
  if (!selecionadas.length) {
    throw new Error('Não há questões selecionadas para montar o simulado.');
  }

  const titulo = (document.getElementById('simTitulo').value || '').trim() || 'Simulado';
  const comImagens = [];
  let falhasImagem = 0;

  for (let i = 0; i < selecionadas.length; i++) {
    const q = selecionadas[i];
    if (typeof onProgresso === 'function') {
      onProgresso(i + 1, selecionadas.length);
    }
    let imgResolvida = null;
    if (q.url_imagem) {
      try {
        imgResolvida = await resolverImagemQuestaoParaExportacao(q.url_imagem);
      } catch {
        falhasImagem++;
        imgResolvida = null;
      }
    }
    comImagens.push({
      enunciado: q.enunciado,
      alt_a: q.alt_a,
      alt_b: q.alt_b,
      alt_c: q.alt_c,
      alt_d: q.alt_d,
      alt_e: q.alt_e,
      gabarito: q.gabarito,
      imagem: imgResolvida
    });
  }

  const pacote = window.SimuladoExport.montarPacoteLimpoSimulado(titulo, comImagens, incluirGabarito);
  return { pacote, falhasImagem };
}

function renderizarModalVisualizacaoSimulado() {
  const pacote = state.simuladoViewerPacote;
  if (!pacote || !window.SimuladoExport) return;

  const modoProf = Boolean(state.simuladoViewerModoProfessor);
  const btnAluno = document.getElementById('btnViewModoAluno');
  const btnProf = document.getElementById('btnViewModoProfessor');
  if (btnAluno) btnAluno.className = modoProf ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm';
  if (btnProf) btnProf.className = modoProf ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';

  const body = document.getElementById('simuladoViewerBody');
  body.innerHTML = window.SimuladoExport.renderizarBlocosHtmlLimpo(pacote, modoProf);
}

async function abrirSimuladoNoAplicativo() {
  if (state.simuladoExportEmAndamento) return;
  const { selecionadas } = obterSelecaoSimulado();
  if (!selecionadas.length) {
    mostrarToast('Selecione pelo menos uma questão aprovada para abrir o simulado.');
    return;
  }

  const incluirGab = Boolean(document.getElementById('simIncluirGabarito') && document.getElementById('simIncluirGabarito').checked);
  definirBotoesSimuladoOcupados(true);
  mostrarStatusSimulado('info', 'Preparando visualização limpa do simulado...');

  try {
    const { pacote, falhasImagem } = await prepararSimuladoComImagens(incluirGab, (atual, total) => {
      mostrarStatusSimulado('info', `Carregando questões e imagens (${atual}/${total})...`);
    });
    state.simuladoViewerPacote = pacote;
    state.simuladoViewerModoProfessor = incluirGab;
    renderizarModalVisualizacaoSimulado();
    mostrarStatusSimulado('', '');
    const modal = document.getElementById('modalVisualizacaoSimulado');
    if (modal) modal.showModal();
    if (falhasImagem > 0) {
      mostrarToast(`Simulado aberto (${falhasImagem} imagem(ns) não puderam ser carregadas).`);
    }
  } catch (err) {
    mostrarStatusSimulado('err', err && err.message ? err.message : 'Não foi possível abrir o simulado.');
  } finally {
    definirBotoesSimuladoOcupados(false);
  }
}

async function baixarPdfLocal() {
  if (state.simuladoExportEmAndamento) return;
  const { selecionadas } = obterSelecaoSimulado();
  if (!selecionadas.length) {
    mostrarToast('Selecione pelo menos uma questão aprovada para baixar o PDF.');
    return;
  }

  const incluirGab = Boolean(document.getElementById('simIncluirGabarito') && document.getElementById('simIncluirGabarito').checked);
  definirBotoesSimuladoOcupados(true);
  mostrarStatusSimulado('info', 'Preparando PDF localmente no navegador...');

  try {
    const { pacote, falhasImagem } = await prepararSimuladoComImagens(incluirGab, (atual, total) => {
      mostrarStatusSimulado('info', `Preparando questões e imagens para PDF (${atual}/${total})...`);
    });
    const res = await window.SimuladoExport.baixarPdfLocalSimulado(pacote, (blocoAtual, totalBlocos) => {
      mostrarStatusSimulado('info', `Montando páginas do PDF (${blocoAtual}/${totalBlocos})...`);
    });
    const avisoImg = falhasImagem > 0 ? ` (${falhasImagem} imagem(ns) indisponível(is)).` : '.';
    if (res && res.metodo === 'jspdf') {
      mostrarStatusSimulado('ok', `PDF "${res.nomeArquivo}" baixado localmente no navegador (sem salvar no Drive)${avisoImg}`);
      mostrarToast('PDF gerado e baixado localmente.');
    } else {
      mostrarStatusSimulado('ok', `Janela de impressão em PDF aberta localmente no navegador (sem salvar no Drive)${avisoImg}`);
    }
  } catch (err) {
    mostrarStatusSimulado('err', err && err.message ? err.message : 'Não foi possível gerar o PDF localmente.');
  } finally {
    definirBotoesSimuladoOcupados(false);
  }
}

function validarGoogleClientId(valor) {
  const v = String(valor || '').trim();
  return RE_GOOGLE_CLIENT_ID.test(v) ? v : '';
}

function obterGoogleOAuthClientId() {
  // 1. Configurado no backend (Apps Script PropertiesService: GOOGLE_OAUTH_CLIENT_ID)
  const doBackend = validarGoogleClientId(state.googleOAuthClientId);
  if (doBackend) return doBackend;

  // 2. Fallback configurável global no frontend (window.GOOGLE_OAUTH_CLIENT_ID)
  const globalFrontend = validarGoogleClientId(typeof window !== 'undefined' ? window.GOOGLE_OAUTH_CLIENT_ID : '');
  if (globalFrontend) return globalFrontend;

  // 3. Fallback configurável em <meta name="google-oauth-client-id" content="...">
  const metaEl = typeof document !== 'undefined' ? document.querySelector('meta[name="google-oauth-client-id"]') : null;
  const doMeta = validarGoogleClientId(metaEl ? metaEl.getAttribute('content') : '');
  if (doMeta) return doMeta;

  // 4. Fallback configurável na constante do frontend (DEFAULT_GOOGLE_OAUTH_CLIENT_ID)
  const daConstante = validarGoogleClientId(DEFAULT_GOOGLE_OAUTH_CLIENT_ID);
  if (daConstante) return daConstante;

  // 5. Fallback local salvo em Configurações no navegador
  const localCfg = validarGoogleClientId(state.config && state.config.googleClientId);
  if (localCfg) return localCfg;

  return '';
}

function aguardarScriptGoogleGsi(timeoutMs = 5000) {
  if (window.google && window.google.accounts && window.google.accounts.oauth2) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const inicio = Date.now();
    const timer = setInterval(() => {
      if (window.google && window.google.accounts && window.google.accounts.oauth2) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - inicio >= timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, 150);
  });
}

function solicitarAccessTokenGooglePopup(clientId) {
  return new Promise((resolve, reject) => {
    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      const err = new Error('Serviço de login Google indisponível no navegador no momento. Verifique sua conexão e tente novamente.');
      err.code = 'GSI_UNAVAILABLE';
      reject(err);
      return;
    }

    let finalizado = false;
    const timeoutId = setTimeout(() => {
      if (finalizado) return;
      finalizado = true;
      const err = new Error('Tempo esgotado aguardando autorização na sua conta Google. Sua sessão continua ativa.');
      err.code = 'OAUTH_TIMEOUT';
      reject(err);
    }, GOOGLE_OAUTH_TIMEOUT_MS);

    const concluir = (fn, arg) => {
      if (finalizado) return;
      finalizado = true;
      clearTimeout(timeoutId);
      fn(arg);
    };

    try {
      const tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: GOOGLE_OAUTH_SCOPES,
        callback: (resp) => {
          if (!resp || resp.error) {
            const errCode = (resp && resp.error) || 'access_denied';
            const err = new Error(
              errCode === 'access_denied'
                ? 'Permissão negada ou cancelada na sua conta Google. Sua sessão continua ativa.'
                : 'Não foi possível concluir a autorização na sua conta Google. Sua sessão continua ativa.'
            );
            err.code = errCode;
            concluir(reject, err);
            return;
          }
          if (!resp.access_token) {
            const err = new Error('Autorização Google incompleta. Tente novamente.');
            err.code = 'OAUTH_EMPTY_TOKEN';
            concluir(reject, err);
            return;
          }
          const expiresInSec = Math.max(60, Number(resp.expires_in || 3500));
          googleOAuthState.accessToken = resp.access_token;
          googleOAuthState.expiraEm = Date.now() + (expiresInSec - 60) * 1000;
          googleOAuthState.clientIdAtivo = clientId;
          googleOAuthState.email = '';
          googleOAuthState.sub = '';
          concluir(resolve, resp.access_token);
        },
        error_callback: (errObj) => {
          const tipo = (errObj && errObj.type) || 'unknown';
          let msg = 'Autorização Google cancelada. Sua sessão continua ativa.';
          if (tipo === 'popup_failed_to_open') {
            msg = 'O navegador bloqueou a janela de login Google. Permita popups para este site e tente novamente.';
          } else if (tipo === 'popup_closed') {
            msg = 'Janela de login Google fechada antes da confirmação. Sua sessão continua ativa.';
          }
          const err = new Error(msg);
          err.code = tipo;
          concluir(reject, err);
        }
      });

      tokenClient.requestAccessToken({
        prompt: 'select_account'
      });
    } catch {
      const err = new Error('Não foi possível iniciar a autenticação com sua conta Google.');
      err.code = 'OAUTH_INIT_ERROR';
      concluir(reject, err);
    }
  });
}

async function buscarIdentidadeGoogleUsuario(accessToken) {
  if (!accessToken) return { email: '', sub: '' };
  try {
    const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!resp.ok) return { email: '', sub: '' };
    const info = await resp.json();
    const email = String((info && info.email) || '').trim().toLowerCase();
    const sub = String((info && info.sub) || '').trim();
    googleOAuthState.email = email;
    googleOAuthState.sub = sub;
    return { email, sub };
  } catch {
    return { email: '', sub: '' };
  }
}

function tratarBloqueioGoogleSeAplicavel(err) {
  if (err && (err.code === 'GOOGLE_EXPORT_BLOCKED' || err.bloqueado === true)) {
    state.googleExportBloqueado = true;
    limparTokenGoogleOAuth(true);
    return true;
  }
  return false;
}

async function validarPermissaoGoogleNoBackend(googleSub = '', googleEmail = '') {
  if (state.modoDemo || !temBackendConfigurado()) {
    state.googleExportBloqueado = false;
    return { ok: true, bloqueado: false };
  }
  try {
    const res = await apiAppsPost('validar_exportacao_google', {
      google_sub: googleSub || googleOAuthState.sub || '',
      google_email: googleEmail || googleOAuthState.email || ''
    });
    state.googleExportBloqueado = false;
    renderBarraContaGoogle();
    return res;
  } catch (err) {
    tratarBloqueioGoogleSeAplicavel(err);
    throw err;
  }
}

async function registrarEventoGoogleNoBackend(acao, tituloArquivo = '') {
  if (state.modoDemo || !temBackendConfigurado()) {
    state.googleExportBloqueado = false;
    return { ok: true, bloqueado: false };
  }
  try {
    const res = await apiAppsPost('registrar_exportacao_google', {
      acao,
      google_email: googleOAuthState.email || '',
      google_sub: googleOAuthState.sub || '',
      titulo_arquivo: String(tituloArquivo || '').slice(0, 180)
    });
    state.googleExportBloqueado = false;
    renderBarraContaGoogle();
    return res;
  } catch (err) {
    tratarBloqueioGoogleSeAplicavel(err);
    throw err;
  }
}

function erroClientIdAusente() {
  const msg = ehAdmin()
    ? 'Nenhum Google OAuth Client ID válido encontrado. Informe-o em Configurações (ou no fallback do frontend) para habilitar a vinculação e criação no Documentos/Apresentações Google.'
    : 'A vinculação com a conta Google ainda não possui um Client ID válido configurado. Enquanto isso, utilize "Abrir no Aplicativo" ou "Baixar PDF".';
  const err = new Error(msg);
  err.code = 'OAUTH_NOT_CONFIGURED';
  return err;
}

async function vincularContaGoogleUsuario({ forcarEscolhaConta = true, silencioso = false } = {}) {
  const clientId = obterGoogleOAuthClientId();
  if (!clientId) {
    throw erroClientIdAusente();
  }

  // Se o perfil já estava marcado como bloqueado na sessão, revalida antes de abrir popup
  if (state.googleExportBloqueado) {
    await validarPermissaoGoogleNoBackend('', '');
  }

  if (!forcarEscolhaConta && temTokenGoogleAtivo()) {
    await validarPermissaoGoogleNoBackend(googleOAuthState.sub, googleOAuthState.email);
    renderBarraContaGoogle();
    return googleOAuthState.accessToken;
  }

  if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
    const ok = await aguardarScriptGoogleGsi(4000);
    if (!ok) {
      const err = new Error('Não foi possível carregar o login Google no navegador. Verifique a conexão ou tente novamente.');
      err.code = 'GSI_UNAVAILABLE';
      throw err;
    }
  }

  // Abre o popup OAuth no gesto do clique (evita bloqueio de popup no navegador)
  const accessToken = await solicitarAccessTokenGooglePopup(clientId);

  // Coleta e-mail e sub da conta Google do professor (quando disponíveis)
  await buscarIdentidadeGoogleUsuario(accessToken);

  // Valida bloqueio e registra o vínculo automático na aba Vinculos_Google (sem aprovação prévia)
  await registrarEventoGoogleNoBackend('vincular', '');

  renderBarraContaGoogle();
  if (!silencioso) {
    const rotulo = googleOAuthState.email ? ` (${googleOAuthState.email})` : '';
    mostrarStatusSimulado('ok', `Conta Google vinculada com sucesso${rotulo}. Agora você pode criar no Documentos Google ou nas Apresentações Google.`);
    mostrarToast(`Conta Google vinculada${rotulo}.`);
  }
  return accessToken;
}

async function acionarVinculacaoGoogleDireta() {
  if (state.simuladoExportEmAndamento || googleOAuthState.emAndamento) return;
  googleOAuthState.emAndamento = true;
  definirBotoesSimuladoOcupados(true);
  mostrarStatusSimulado('info', 'Aguardando você escolher e autorizar sua conta Google...');

  try {
    await vincularContaGoogleUsuario({ forcarEscolhaConta: true, silencioso: false });
  } catch (err) {
    const bloqueado = tratarBloqueioGoogleSeAplicavel(err);
    const tipo = bloqueado ? 'err' : 'warn';
    const msg = (err && err.message) || 'Não foi possível vincular sua conta Google. Sua sessão continua ativa.';
    mostrarStatusSimulado(tipo, msg);
    mostrarToast(msg);
  } finally {
    googleOAuthState.emAndamento = false;
    definirBotoesSimuladoOcupados(false);
    renderBarraContaGoogle();
  }
}

async function criarSimuladoNoGoogle(destino, forcarEscolhaConta = false) {
  if (state.simuladoExportEmAndamento || googleOAuthState.emAndamento) return;

  const { selecionadas } = obterSelecaoSimulado();
  if (!selecionadas.length) {
    mostrarToast('Selecione pelo menos uma questão aprovada antes de criar o arquivo.');
    return;
  }

  const ehSlides = destino === 'slides';
  const acaoAuditoria = ehSlides ? 'slides' : 'doc';
  const prepDestino = ehSlides ? 'nas Apresentações Google' : 'no Documentos Google';
  const incluirGab = Boolean(document.getElementById('simIncluirGabarito') && document.getElementById('simIncluirGabarito').checked);

  googleOAuthState.emAndamento = true;
  definirBotoesSimuladoOcupados(true);
  mostrarStatusSimulado('info', `Verificando vínculo da sua conta Google para criar ${prepDestino}...`);

  try {
    // 1. Auto-vincula (ou revalida o vínculo existente) no gesto do clique, validando bloqueio no servidor
    const accessToken = await vincularContaGoogleUsuario({
      forcarEscolhaConta: Boolean(forcarEscolhaConta || !temTokenGoogleAtivo()),
      silencioso: true
    });

    // 2. Prepara questões limpas + imagens em memória (sem IDs, sem fonte/origem, sem metadados)
    const { pacote, falhasImagem } = await prepararSimuladoComImagens(incluirGab, (atual, total) => {
      mostrarStatusSimulado('info', `Preparando questões e imagens (${atual}/${total})...`);
    });

    // 3. Gera o arquivo limpo localmente no navegador e cria diretamente no Drive do professor
    mostrarStatusSimulado('info', `Criando arquivo ${prepDestino} da sua conta Google...`);
    const bytes = ehSlides
      ? window.SimuladoExport.gerarPptxSimulado(pacote)
      : window.SimuladoExport.gerarDocxSimulado(pacote);

    const sufixo = incluirGab ? ' (Professor)' : ' (Aluno)';
    const nomeArquivo = `${pacote.titulo}${sufixo}`;

    const criado = await window.SimuladoExport.criarArquivoNoDriveDoUsuario({
      accessToken,
      nomeArquivo,
      targetMimeType: ehSlides
        ? window.SimuladoExport.MIME_GOOGLE_SLIDES
        : window.SimuladoExport.MIME_GOOGLE_DOC,
      sourceMimeType: ehSlides
        ? window.SimuladoExport.MIME_PPTX
        : window.SimuladoExport.MIME_DOCX,
      bytes
    });

    // 4. Registra a exportação na aba Vinculos_Google (best-effort sem afetar o arquivo já criado)
    try {
      await registrarEventoGoogleNoBackend(acaoAuditoria, criado.name || nomeArquivo);
    } catch (errReg) {
      tratarBloqueioGoogleSeAplicavel(errReg);
    }

    // Tenta abrir em nova aba e também disponibiliza link clicável no card de status
    try {
      window.open(criado.url, '_blank', 'noopener,noreferrer');
    } catch {
      // Usuário pode clicar no link exibido no card de status
    }

    const avisoImg = falhasImagem > 0
      ? ` (${falhasImagem} imagem(ns) não puderam ser carregadas).`
      : '.';
    const contaTxt = googleOAuthState.email ? ` (${googleOAuthState.email})` : '';
    const acoesHtml =
      `<a class="btn btn-primary btn-sm" href="${escapeHtml(criado.url)}" target="_blank" rel="noopener noreferrer">Abrir ${escapeHtml(prepDestino)}</a>` +
      `<button type="button" class="btn btn-secondary btn-sm" id="btnTrocarContaGoogle">Usar outra conta Google</button>`;

    mostrarStatusSimulado(
      'ok',
      `Arquivo "${criado.name}" criado exclusivamente no Google Drive da sua conta${contaTxt}${avisoImg}`,
      acoesHtml
    );

    const btnTrocar = document.getElementById('btnTrocarContaGoogle');
    if (btnTrocar) {
      btnTrocar.addEventListener('click', () => {
        limparTokenGoogleOAuth(false);
        mostrarStatusSimulado('info', 'Conta Google desconectada deste navegador. Clique em "Vincular conta Google" ou no botão desejado para escolher outra conta.');
      });
    }

    mostrarToast(`Criado ${prepDestino} da sua conta Google.`);
  } catch (err) {
    // Isolamento total: falhas, cancelamentos ou bloqueios nunca afetam sessão, planilha nem outros usuários
    const bloqueado = tratarBloqueioGoogleSeAplicavel(err);
    if (!bloqueado && err && (err.httpStatus === 401 || err.httpStatus === 403)) {
      limparTokenGoogleOAuth(false);
    }

    let tipoAviso = bloqueado ? 'err' : 'warn';
    let msg = (err && err.message) || `Não foi possível criar o arquivo ${prepDestino}. Sua sessão continua ativa.`;

    if (!bloqueado && err && err.httpStatus === 401) {
      msg = 'A autorização da sua conta Google expirou. Clique novamente para vincular sua conta.';
    } else if (!bloqueado && err && err.httpStatus === 403) {
      msg = 'Sua conta Google não autorizou a criação de arquivos no Drive (ou a Google Drive API não está habilitada no projeto OAuth). Sua sessão continua ativa.';
    } else if (!bloqueado && err && err.httpStatus && err.httpStatus >= 500) {
      tipoAviso = 'err';
      msg = 'O serviço do Google Drive apresentou instabilidade temporária. Tente novamente em instantes.';
    }

    mostrarStatusSimulado(tipoAviso, msg);
    mostrarToast(msg);
  } finally {
    googleOAuthState.emAndamento = false;
    definirBotoesSimuladoOcupados(false);
    renderBarraContaGoogle();
  }
}

// ---------------------------------------------------------------------------
// Painel Admin: Controle de Vínculos e Bloqueio de Exportações Google
// ---------------------------------------------------------------------------
function renderVinculosGoogleAdmin() {
  if (!ehAdmin()) return;
  const tbody = document.getElementById('tbodyVinculosGoogle');
  if (!tbody) return;

  const lista = (state.vinculosGoogle && state.vinculosGoogle.resumo_usuarios) || [];
  if (!lista.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">Nenhum vínculo ou exportação Google registrado ainda.</td></tr>';
    return;
  }

  tbody.innerHTML = lista.map((item) => {
    const bloqueado = String(item.status_acesso || '').toUpperCase() === 'BLOQUEADO';
    const badgeCls = bloqueado ? 'badge-red' : 'badge-green';
    const contaTxt = item.google_email
      ? escapeHtml(item.google_email)
      : (item.google_sub ? `<code>${escapeHtml(item.google_sub)}</code>` : '<span class="muted">—</span>');
    const proximoStatus = bloqueado ? 'ATIVO' : 'BLOQUEADO';
    const btnCls = bloqueado ? 'btn-success' : 'btn-danger';
    const btnLabel = bloqueado ? 'Desbloquear' : 'Bloquear';

    return `
      <tr>
        <td><strong>${escapeHtml(item.usuario || '—')}</strong></td>
        <td>${escapeHtml(item.perfil || '—')}</td>
        <td>${contaTxt}</td>
        <td>${escapeHtml(item.total_exportacoes || 0)}</td>
        <td>${escapeHtml(item.ultima_acao || '—')}<br><small class="muted">${escapeHtml(item.ultimo_evento_em || '')}</small></td>
        <td><span class="badge ${badgeCls}">${bloqueado ? 'BLOQUEADO' : 'ATIVO'}</span></td>
        <td>
          <button
            type="button"
            class="btn ${btnCls} btn-sm btn-toggle-vinculo-google"
            data-usuario="${escapeHtml(item.usuario || '')}"
            data-email="${escapeHtml(item.google_email || '')}"
            data-sub="${escapeHtml(item.google_sub || '')}"
            data-perfil="${escapeHtml(item.perfil || 'professor')}"
            data-status="${proximoStatus}"
          >${btnLabel}</button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.btn-toggle-vinculo-google').forEach((btn) => {
    btn.addEventListener('click', () => {
      alterarStatusVinculoGoogleAdmin({
        usuario: btn.dataset.usuario || '',
        google_email: btn.dataset.email || '',
        google_sub: btn.dataset.sub || '',
        perfil: btn.dataset.perfil || 'professor',
        status_acesso: btn.dataset.status || 'BLOQUEADO'
      });
    });
  });
}

async function recarregarVinculosGoogleAdmin() {
  if (!ehAdmin()) return;
  if (state.modoDemo || !temBackendConfigurado()) {
    renderVinculosGoogleAdmin();
    return;
  }
  try {
    const res = await apiAppsGet('listar_vinculos_google');
    state.vinculosGoogle = {
      resumo_usuarios: res.resumo_usuarios || [],
      registros: res.registros || []
    };
    renderVinculosGoogleAdmin();
  } catch (err) {
    mostrarToast(`Falha ao carregar vínculos Google: ${err.message}`);
  }
}

async function alterarStatusVinculoGoogleAdmin({ usuario, google_email, google_sub, perfil, status_acesso }) {
  if (!ehAdmin()) {
    mostrarToast('Apenas o Administrador pode bloquear ou desbloquear vínculos Google.');
    return;
  }
  const u = String(usuario || '').trim().toLowerCase();
  const email = String(google_email || '').trim().toLowerCase();
  const sub = String(google_sub || '').trim();
  if (!u && !email && !sub) {
    mostrarToast('Informe o usuário ou e-mail Google.');
    return;
  }

  if (state.modoDemo || !temBackendConfigurado()) {
    mostrarToast(`[Demo] Status de "${u || email}" atualizado para ${status_acesso}.`);
    return;
  }

  try {
    await apiAppsPost('atualizar_status_vinculo_google', {
      usuario: u,
      google_email: email,
      google_sub: sub,
      perfil: perfil || 'professor',
      status_acesso
    });
    mostrarToast(`Acesso Google de "${u || email}" definido como ${status_acesso}.`);
    await recarregarVinculosGoogleAdmin();
  } catch (err) {
    mostrarToast(`Erro ao atualizar status do vínculo: ${err.message}`);
  }
}

function renderHistorico() {
  const perfil = perfilAtual();
  const tbSim = document.getElementById('tbodySimulados');
  const colspan = perfil === 'admin' ? 7 : (perfil === 'aluno' ? 5 : 6);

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

        const colId = perfil === 'admin'
          ? `<td><code>${escapeHtml(s.id_simulado || '')}</code></td>`
          : '';
        const colAuto = perfil === 'aluno'
          ? ''
          : `<td><span class="badge ${s.atualizacao_automatica === 'SIM' ? 'badge-green' : 'badge-blue'}">${escapeHtml(s.atualizacao_automatica || 'NAO')}</span></td>`;

        return `
          <tr>
            ${colId}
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
    renderVinculosGoogleAdmin();
  }
}

// ---------------------------------------------------------------------------
// Módulo nativo "Corrigir Gabarito" (OMR local no b2 + integração Desempenho)
// ---------------------------------------------------------------------------
const omrState = {
  simulado: { titulo: '', letras: ['A', 'B', 'C', 'D'], questoes: [] },
  respostas: {},
  statusPorQuestao: {},
  stream: null
};

function mostrarStatusOmr(tipo, mensagem) {
  const el = document.getElementById('omrStatusBanner');
  if (!el) return;
  if (!mensagem) {
    el.className = 'sim-status-box hidden';
    el.textContent = '';
    return;
  }
  el.className = `sim-status-box status-${tipo || 'info'}`;
  el.textContent = mensagem;
}

function obterForcarCincoOpcoesOmr() {
  const sel = document.getElementById('omrOpcoesLetras');
  const val = sel ? sel.value : 'auto';
  if (val === '5') return true;
  if (val === '4') return false;
  return null;
}

function sincronizarSimuladoOmr(limparGrade = false) {
  if (ehAluno() || !window.B2Omr) return;
  const fonteSel = document.getElementById('omrFonteSimulado');
  const fonte = fonteSel ? fonteSel.value : 'selecao_atual';
  const forcarCinco = obterForcarCincoOpcoesOmr();

  const discPadrao = (document.getElementById('simDisciplina') && document.getElementById('simDisciplina').value) || '';
  let novoSim = null;
  if (fonte === 'base_desempenho' && state.desempenho && state.desempenho.questoesBase && state.desempenho.questoesBase.length) {
    const questoesDaBase = state.desempenho.questoesBase.map((q) => ({
      disciplina: q.disciplina || discPadrao,
      descritor: q.descritor,
      gabarito: q.gabarito,
      alt_e: q.gabarito === 'E' ? 'E' : ''
    }));
    novoSim = window.B2Omr.prepararSimuladoOmr(
      state.desempenho.tituloSimulado || 'Simulado SAEB / SAEPE — 9º ano',
      questoesDaBase,
      forcarCinco,
      discPadrao
    );
  } else {
    const { selecionadas } = obterSelecaoSimulado();
    const lista = selecionadas.length
      ? selecionadas
      : state.questoes.filter((q) => q.status_revisao === 'Aprovada');
    const titulo = (document.getElementById('simTitulo') && document.getElementById('simTitulo').value.trim()) || 'Simulado SAEB / SAEPE — 9º ano';
    novoSim = window.B2Omr.prepararSimuladoOmr(titulo, lista, forcarCinco, discPadrao);
  }

  const mudouQtd = novoSim.questoes.length !== omrState.simulado.questoes.length;
  omrState.simulado = novoSim;

  if (limparGrade || mudouQtd) {
    omrState.respostas = {};
    omrState.statusPorQuestao = {};
  }
}

function atualizarDatalistTurmasOmr() {
  preencherSeletoresTurmas9Ano();
}

function renderCorrigirGabarito() {
  if (ehAluno() || !window.B2Omr) return;
  const sim = omrState.simulado;
  const resumoEl = document.getElementById('omrSimuladoResumo');
  if (resumoEl) {
    const rangeLetras = sim.letras.length === 5 ? 'A–E' : 'A–D';
    resumoEl.textContent = sim.questoes.length
      ? `Simulado ativo: ${sim.titulo} • ${sim.questoes.length} questão(ões) • Bolhas ${rangeLetras} • Gabarito e descritores carregados automaticamente do banco.`
      : 'Nenhuma questão aprovada disponível para este simulado. Ajuste os filtros na aba "Montar Simulado".';
  }
  atualizarDatalistTurmasOmr();
  renderGradeManualOmr();
}

function renderGradeManualOmr() {
  const gradeEl = document.getElementById('omrGradeManual');
  const resumoEl = document.getElementById('omrResumoLeitura');
  if (!gradeEl || !resumoEl) return;

  const sim = omrState.simulado;
  if (!sim.questoes.length) {
    resumoEl.innerHTML = 'Selecione questões aprovadas na aba <strong>Montar Simulado</strong> para corrigir.';
    gradeEl.innerHTML = '';
    return;
  }

  let acertos = 0;
  let respondidas = 0;
  let ambiguas = 0;

  sim.questoes.forEach((q) => {
    const resp = String(omrState.respostas[q.codigo] || '').toUpperCase();
    const st = omrState.statusPorQuestao[q.codigo] || (resp ? 'manual' : 'branco');
    if (resp) respondidas++;
    if (st === 'ambigua') ambiguas++;
    if (resp && q.gabarito && resp === q.gabarito) acertos++;
  });

  const total = sim.questoes.length;
  const pct = total > 0 ? Math.round((acertos / total) * 1000) / 10 : 0;
  const emBranco = total - respondidas;
  resumoEl.innerHTML =
    `<strong>Acertos: ${acertos}/${total} (${pct}%)</strong> • ` +
    `Respondidas: <strong>${respondidas}</strong> • ` +
    `Em branco: <strong>${emBranco}</strong>` +
    (ambiguas > 0 ? ` • <span style="color:var(--warn);"><strong>${ambiguas} para conferir</strong></span>` : '');

  gradeEl.innerHTML = sim.questoes.map((q) => {
    const resp = String(omrState.respostas[q.codigo] || '').toUpperCase();
    const st = omrState.statusPorQuestao[q.codigo] || (resp ? 'manual' : 'branco');
    const acertou = Boolean(resp && q.gabarito && resp === q.gabarito);
    const errou = Boolean(resp && q.gabarito && resp !== q.gabarito);

    let rowCls = 'omr-grade-row';
    if (st === 'ambigua') rowCls += ' status-ambigua';
    else if (acertou) rowCls += ' status-acerto';
    else if (errou) rowCls += ' status-erro';

    const badgeSt = st === 'ambigua'
      ? '<span class="badge badge-warn">Conferir</span>'
      : (acertou
          ? '<span class="badge badge-green">Acerto</span>'
          : (errou ? `<span class="badge badge-red">Gab: ${escapeHtml(q.gabarito)}</span>` : ''));

    const botoes = sim.letras.map((letra) => {
      let btnCls = 'omr-bubble-btn';
      if (resp === letra) {
        btnCls += acertou ? ' selected-ok' : (errou ? ' selected-err' : ' selected');
      }
      return `<button type="button" class="${btnCls}" data-qcod="${escapeHtml(q.codigo)}" data-letra="${letra}">${letra}</button>`;
    }).join('');

    const btnBranco = `<button type="button" class="omr-bubble-btn blank-btn ${!resp ? 'selected' : ''}" data-qcod="${escapeHtml(q.codigo)}" data-letra="">Branco</button>`;

    return `
      <div class="${rowCls}">
        <div class="omr-grade-info">
          <strong>${escapeHtml(q.codigo)}</strong>
          <span class="muted">${escapeHtml(q.descritor)}</span>
          ${badgeSt}
        </div>
        <div class="omr-bubble-btns">
          ${botoes}
          ${btnBranco}
        </div>
      </div>
    `;
  }).join('');

  gradeEl.querySelectorAll('.omr-bubble-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const qcod = btn.dataset.qcod;
      const letra = btn.dataset.letra || '';
      omrState.respostas[qcod] = letra;
      omrState.statusPorQuestao[qcod] = letra ? 'manual' : 'branco';
      renderGradeManualOmr();
    });
  });
}

async function baixarCartaoOmrAtual() {
  if (ehAluno() || !window.B2Omr) return;
  sincronizarSimuladoOmr(false);
  if (!omrState.simulado.questoes.length) {
    mostrarToast('Não há questões selecionadas para gerar a Folha-Resposta.');
    return;
  }
  try {
    const res = await window.B2Omr.baixarFolhaRespostaPdf(omrState.simulado);
    if (res && res.metodo === 'jspdf') {
      mostrarStatusOmr('ok', `Folha-Resposta "${res.nomeArquivo}" baixada em PDF/A4 com 4 marcas fiduciais (sem fonte/origem).`);
      mostrarToast('Folha-Resposta OMR baixada em PDF/A4.');
    } else {
      mostrarStatusOmr('ok', 'Janela de impressão A4 da Folha-Resposta aberta localmente.');
    }
  } catch (err) {
    mostrarStatusOmr('err', (err && err.message) || 'Não foi possível gerar a Folha-Resposta.');
  }
}

async function abrirCameraOmr() {
  if (ehAluno()) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    mostrarStatusOmr('warn', 'Este navegador não suporta acesso direto à câmera. Use "Ler de Foto" ou a Grade Rápida ao lado.');
    return;
  }
  pararCameraOmr();
  mostrarStatusOmr('info', 'Solicitando acesso à câmera...');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 960 }
      },
      audio: false
    });
    omrState.stream = stream;
    const video = document.getElementById('omrVideo');
    video.srcObject = stream;
    await video.play();

    document.getElementById('omrCameraWrap').classList.remove('hidden');
    document.getElementById('btnOmrAbrirCamera').classList.add('hidden');
    document.getElementById('btnOmrCapturar').classList.remove('hidden');
    document.getElementById('btnOmrFecharCamera').classList.remove('hidden');
    mostrarStatusOmr('info', 'Câmera ativa. Enquadre as 4 marcas dos cantos da folha e clique em "Capturar e Ler Cartão".');
  } catch {
    mostrarStatusOmr('warn', 'Não foi possível abrir a câmera (permissão negada ou sem câmera). Use "Ler de Foto" ou a Grade Rápida manual.');
  }
}

function pararCameraOmr() {
  if (omrState.stream) {
    try {
      omrState.stream.getTracks().forEach((t) => t.stop());
    } catch {
      // Ignora erro ao parar tracks
    }
    omrState.stream = null;
  }
  const video = document.getElementById('omrVideo');
  if (video) video.srcObject = null;
  const wrap = document.getElementById('omrCameraWrap');
  if (wrap) wrap.classList.add('hidden');
  const btnAbrir = document.getElementById('btnOmrAbrirCamera');
  if (btnAbrir) btnAbrir.classList.remove('hidden');
  const btnCap = document.getElementById('btnOmrCapturar');
  if (btnCap) btnCap.classList.add('hidden');
  const btnFechar = document.getElementById('btnOmrFecharCamera');
  if (btnFechar) btnFechar.classList.add('hidden');
}

function processarImagemNoMotorOmr(origemCanvasOuImg) {
  if (!window.B2Omr) return;
  sincronizarSimuladoOmr(false);
  if (!omrState.simulado.questoes.length) {
    mostrarStatusOmr('warn', 'Selecione um simulado com questões antes de ler o cartão.');
    return;
  }

  const origW = origemCanvasOuImg.videoWidth || origemCanvasOuImg.naturalWidth || origemCanvasOuImg.width || 0;
  const origH = origemCanvasOuImg.videoHeight || origemCanvasOuImg.naturalHeight || origemCanvasOuImg.height || 0;
  if (!origW || !origH) {
    mostrarStatusOmr('err', 'Imagem inválida para leitura.');
    return;
  }

  // Redimensiona mantendo proporção para largura/altura máxima de 1200px (rápido no celular)
  const maxLado = 1200;
  const escala = Math.min(1, maxLado / Math.max(origW, origH));
  const w = Math.max(1, Math.round(origW * escala));
  const h = Math.max(1, Math.round(origH * escala));

  const workCanvas = document.createElement('canvas');
  workCanvas.width = w;
  workCanvas.height = h;
  const wCtx = workCanvas.getContext('2d', { willReadFrequently: true });
  wCtx.drawImage(origemCanvasOuImg, 0, 0, w, h);

  const imgData = wCtx.getImageData(0, 0, w, h);
  const resultado = window.B2Omr.lerCartaoOmrDePixels(imgData, omrState.simulado);

  const previewWrap = document.getElementById('omrPreviewWrap');
  const previewCanvas = document.getElementById('omrPreviewCanvas');
  if (previewWrap && previewCanvas) {
    previewWrap.classList.remove('hidden');
    window.B2Omr.desenharPreviaOmrNoCanvas(previewCanvas, workCanvas, resultado);
  }

  if (!resultado.ok) {
    mostrarStatusOmr(
      'warn',
      `${resultado.motivo || 'Não foi possível detectar os 4 cantos.'} Tente melhorar a luz/enquadramento ou preencha rapidamente na Grade Rápida ao lado.`
    );
    mostrarToast('4 cantos não detectados — ajuste o enquadramento ou use a grade manual.');
    return;
  }

  omrState.respostas = {};
  omrState.statusPorQuestao = {};
  resultado.leituras.forEach((it) => {
    omrState.respostas[it.codigo] = it.marcada;
    omrState.statusPorQuestao[it.codigo] = it.status;
  });

  renderGradeManualOmr();

  const { acertos, total, pctAcerto, ambiguas, emBranco } = resultado.resumo;
  const tipo = ambiguas > 0 ? 'warn' : 'ok';
  const msg =
    `Leitura concluída: ${acertos}/${total} acertos (${pctAcerto}%). ` +
    (ambiguas > 0 ? `${ambiguas} questão(ões) ambígua(s) destacada(s) em amarelo para revisão. ` : '') +
    (emBranco > 0 ? `${emBranco} em branco. ` : '') +
    'Confira na grade ao lado e clique em "Confirmar e Salvar no Desempenho".';

  mostrarStatusOmr(tipo, msg);
  mostrarToast(`Cartão lido: ${acertos}/${total} (${pctAcerto}%).`);
}

function capturarELerCameraOmr() {
  const video = document.getElementById('omrVideo');
  if (!video || !omrState.stream) {
    mostrarStatusOmr('warn', 'Abra a câmera primeiro.');
    return;
  }
  processarImagemNoMotorOmr(video);
}

function lerFotoArquivoOmr(file) {
  if (!file) return;
  const urlObj = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    try {
      processarImagemNoMotorOmr(img);
    } finally {
      URL.revokeObjectURL(urlObj);
    }
  };
  img.onerror = () => {
    URL.revokeObjectURL(urlObj);
    mostrarStatusOmr('err', 'Não foi possível abrir a imagem selecionada.');
  };
  img.src = urlObj;
}

function confirmarESalvarOmrNoDesempenho() {
  if (ehAluno() || !window.B2Desempenho || !window.B2Omr) return;
  const sim = omrState.simulado;
  if (!sim.questoes.length) {
    mostrarToast('Nenhum simulado carregado para salvar.');
    return;
  }

  const turma = (document.getElementById('omrTurma').value || '').trim();
  const aluno = (document.getElementById('omrAlunoNome').value || '').trim();
  const usuario = (document.getElementById('omrAlunoUsuario').value || '').trim().toLowerCase();

  if (!turma || !aluno) {
    mostrarStatusOmr('warn', 'Informe a Turma e o Nome do aluno antes de confirmar.');
    mostrarToast('Informe a turma e o nome do aluno.');
    return;
  }

  const { registro, questoesBase, acertos, total, pctAcerto } = window.B2Omr.montarRegistroCorrecaoOmr({
    simuladoOmr: sim,
    turma,
    aluno,
    usuario,
    respostas: omrState.respostas
  });

  state.desempenho.tituloSimulado = sim.titulo;
  state.desempenho.questoesBase = questoesBase;
  state.desempenho.registros.push(registro);

  // Backup imediato em localStorage + atualização instantânea dos gráficos no PWA
  salvarEstadoDesempenho();
  renderDesempenho();
  atualizarDatalistTurmasOmr();

  mostrarStatusOmr('ok', `Salvo em Desempenho: ${aluno} (${turma}) — ${acertos}/${total} acertos (${pctAcerto}%). Enviando para a planilha...`);
  mostrarToast(`${aluno}: ${acertos}/${total} (${pctAcerto}%) salvo!`);

  // Envio automático para Resultados_Simulados no backend (mantém backup local se offline)
  enviarRegistrosDesempenhoParaPlanilha([registro], { silencioso: true, atualizarPainel: false }).then((enviado) => {
    if (enviado) {
      mostrarStatusOmr('ok', `Salvo no app e na planilha (Resultados_Simulados): ${aluno} (${turma}) — ${acertos}/${total} (${pctAcerto}%). Pronto para o próximo aluno.`);
    } else if (!state.modoDemo && temBackendConfigurado()) {
      mostrarStatusOmr('warn', `Salvo localmente: ${aluno} (${turma}) — ${acertos}/${total} (${pctAcerto}%). Sem conexão com a planilha agora; use "Sincronizar com a Planilha" na aba Desempenho.`);
    }
  });

  // Prepara rapidamente para o próximo aluno da mesma turma
  document.getElementById('omrAlunoNome').value = '';
  document.getElementById('omrAlunoUsuario').value = '';
  omrState.respostas = {};
  omrState.statusPorQuestao = {};
  const previewWrap = document.getElementById('omrPreviewWrap');
  if (previewWrap) previewWrap.classList.add('hidden');
  renderGradeManualOmr();
}

// ---------------------------------------------------------------------------
// Módulo independente "Desempenho & Gráficos" (v1 dentro do b2)
// ---------------------------------------------------------------------------
const CORES_TURMA_HEX = ['#1e3a8a', '#0284c7', '#15803d', '#d97706', '#7c3aed', '#be123c'];

function salvarEstadoDesempenho() {
  if (window.B2Desempenho) {
    window.B2Desempenho.salvarEstadoLocal(state.desempenho);
  }
}

function garantirBaseQuestoesDesempenho() {
  if (!window.B2Desempenho) return;
  if (state.desempenho.questoesBase && state.desempenho.questoesBase.length > 0) return;

  // Inicializa apenas a partir das questões aprovadas do próprio b2 (sem fonte/origem nem IDs)
  if (!ehAluno()) {
    const { selecionadas } = obterSelecaoSimulado();
    const fonte = selecionadas.length
      ? selecionadas
      : state.questoes.filter((q) => q.status_revisao === 'Aprovada').slice(0, 10);
    if (fonte.length) {
      const titulo = (document.getElementById('simTitulo') && document.getElementById('simTitulo').value.trim()) || 'Simulado SAEB / SAEPE — 9º ano';
      const discPadrao = (document.getElementById('simDisciplina') && document.getElementById('simDisciplina').value) || '';
      const base = window.B2Desempenho.criarBaseQuestoesDoSimulado(titulo, fonte, discPadrao);
      state.desempenho.tituloSimulado = base.tituloSimulado;
      state.desempenho.questoesBase = base.questoesBase;
      salvarEstadoDesempenho();
    }
  }
}

function usarSelecaoSimuladoNoDesempenho() {
  if (ehAluno() || !window.B2Desempenho) return;
  const { selecionadas } = obterSelecaoSimulado();
  if (!selecionadas.length) {
    mostrarToast('Não há questões aprovadas na aba Montar Simulado.');
    return;
  }
  const titulo = (document.getElementById('simTitulo') && document.getElementById('simTitulo').value.trim()) || 'Simulado SAEB / SAEPE — 9º ano';
  const discPadrao = (document.getElementById('simDisciplina') && document.getElementById('simDisciplina').value) || '';
  const base = window.B2Desempenho.criarBaseQuestoesDoSimulado(titulo, selecionadas, discPadrao);
  state.desempenho.tituloSimulado = base.tituloSimulado;
  state.desempenho.questoesBase = base.questoesBase;
  salvarEstadoDesempenho();
  renderDesempenho();
  mostrarToast(`Base de correção atualizada com ${base.questoesBase.length} questão(ões) de "${base.tituloSimulado}".`);
}

function carregarExemploDesempenhoLocal() {
  if (ehAluno() || !window.B2Desempenho) return;
  garantirBaseQuestoesDesempenho();
  const exemplo = window.B2Desempenho.gerarDadosExemploLocal(state.desempenho.questoesBase);
  state.desempenho = exemplo;
  salvarEstadoDesempenho();
  renderDesempenho();
  mostrarToast('Exemplo local carregado (2 turmas, 6 alunos).');
}

function baixarModeloCsvDesempenho() {
  if (ehAluno() || !window.B2Desempenho) return;
  garantirBaseQuestoesDesempenho();
  const csv = window.B2Desempenho.gerarModeloCsv(state.desempenho.questoesBase);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'modelo_respostas_simulado_b2.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  mostrarToast('Modelo CSV baixado.');
}

function atualizarBotaoSyncDesempenho() {
  const btn = document.getElementById('btnDesempSincronizarPlanilha');
  if (!btn || !window.B2Desempenho) return;
  const pend = window.B2Desempenho.contarRegistrosPendentes(state.desempenho);
  btn.textContent = pend > 0
    ? `Sincronizar com a Planilha (${pend})`
    : 'Sincronizar com a Planilha';
}

async function enviarRegistrosDesempenhoParaPlanilha(registrosEspecificos = null, { silencioso = false, atualizarPainel = false } = {}) {
  if (ehAluno() || !window.B2Desempenho) return false;
  if (state.modoDemo || !temBackendConfigurado()) return false;

  const payload = window.B2Desempenho.prepararPayloadPlanilha(state.desempenho, {
    apenasPendentes: !registrosEspecificos,
    registrosEspecificos,
    atualizarPainel
  });
  if (!payload.registros.length) return true;

  try {
    const res = await apiAppsPost('salvar_resultados_desempenho', payload);
    window.B2Desempenho.marcarRegistrosSincronizados(state.desempenho, res.ids_sincronizados || []);
    salvarEstadoDesempenho();
    atualizarBotaoSyncDesempenho();
    if (!silencioso) {
      mostrarToast(`Planilha atualizada (${res.itens_inseridos || 0} item(ns) salvo(s)).`);
    }
    return true;
  } catch (err) {
    atualizarBotaoSyncDesempenho();
    if (!silencioso) {
      mostrarToast(`Backup mantido localmente; falha ao enviar para a planilha: ${err.message}`);
    }
    return false;
  }
}

async function sincronizarDesempenhoComPlanilha() {
  if (ehAluno() || !window.B2Desempenho) return;
  if (state.modoDemo || !temBackendConfigurado()) {
    mostrarToast('Conecte-se à planilha (login ativo) para sincronizar os resultados.');
    return;
  }

  const btn = document.getElementById('btnDesempSincronizarPlanilha');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Sincronizando...';
  }

  try {
    const pendAntes = window.B2Desempenho.contarRegistrosPendentes(state.desempenho);
    let inseridos = 0;
    let painelAtualizado = false;

    if (pendAntes > 0) {
      const payload = window.B2Desempenho.prepararPayloadPlanilha(state.desempenho, {
        apenasPendentes: true,
        atualizarPainel: true
      });
      if (payload.registros.length) {
        const resEnv = await apiAppsPost('salvar_resultados_desempenho', payload);
        inseridos = Number(resEnv.itens_inseridos || 0);
        painelAtualizado = Boolean(resEnv.painel_atualizado);
        window.B2Desempenho.marcarRegistrosSincronizados(state.desempenho, resEnv.ids_sincronizados || []);
        salvarEstadoDesempenho();
      }
    }

    // Atualiza o Painel_Desempenho mesmo se não havia pendentes novos
    if (!painelAtualizado) {
      try {
        await apiAppsPost('atualizar_painel_desempenho', {});
        painelAtualizado = true;
      } catch {
        // Segue com a leitura dos resultados
      }
    }

    const resLista = await apiAppsGet('listar_resultados_desempenho');
    if (resLista && Array.isArray(resLista.registros) && resLista.registros.length) {
      state.desempenho = window.B2Desempenho.mesclarRegistrosDaPlanilha(state.desempenho, resLista);
      salvarEstadoDesempenho();
    }

    renderDesempenho();
    mostrarToast(
      `Sincronizado com a planilha (${inseridos} novo(s) item(ns) enviado(s)${painelAtualizado ? ' e Painel_Desempenho atualizado' : ''}).`
    );
  } catch (err) {
    mostrarToast(`Falha ao sincronizar com a planilha (dados locais preservados): ${err.message}`);
  } finally {
    if (btn) btn.disabled = false;
    atualizarBotaoSyncDesempenho();
  }
}

function importarCsvDesempenhoTexto(textoCsv) {
  if (ehAluno() || !window.B2Desempenho) return;
  garantirBaseQuestoesDesempenho();
  const res = window.B2Desempenho.parseCsvRespostas(textoCsv, state.desempenho.questoesBase);
  if (!res.registros.length) {
    mostrarToast(res.erros[0] || 'Nenhum registro válido encontrado no CSV.');
    return;
  }
  state.desempenho.questoesBase = res.questoesBase;
  if (!state.desempenho.tituloSimulado) {
    state.desempenho.tituloSimulado = 'Simulado (CSV Local)';
  }
  state.desempenho.registros = [...state.desempenho.registros, ...res.registros];
  salvarEstadoDesempenho();
  renderDesempenho();
  const aviso = res.erros.length ? ` (${res.erros.length} linha(s) ignorada(s))` : '';
  mostrarToast(`${res.registros.length} registro(s) importado(s) do CSV${aviso}.`);

  enviarRegistrosDesempenhoParaPlanilha(res.registros, { silencioso: true, atualizarPainel: false });
}

function registrarRespostaManualDesempenho(ev) {
  ev.preventDefault();
  if (ehAluno() || !window.B2Desempenho) return;
  garantirBaseQuestoesDesempenho();
  if (!state.desempenho.questoesBase.length) {
    mostrarToast('Configure primeiro a base clicando em "Usar seleção de Montar Simulado" ou importe um CSV.');
    return;
  }

  const aluno = document.getElementById('desempAlunoNome').value.trim();
  const turma = document.getElementById('desempAlunoTurma').value.trim();
  const usuario = document.getElementById('desempAlunoUsuario').value.trim().toLowerCase();
  if (!aluno || !turma) {
    mostrarToast('Informe o nome do aluno e a turma.');
    return;
  }

  const respostas = {};
  document.querySelectorAll('#desempQuestoesInputs select[data-qcodigo]').forEach((sel) => {
    respostas[sel.dataset.qcodigo] = sel.value;
  });

  const discBase = (state.desempenho.questoesBase[0] && state.desempenho.questoesBase[0].disciplina) ||
    window.B2Desempenho.normalizarDisciplinaSigla(
      (document.getElementById('simDisciplina') && document.getElementById('simDisciplina').value) || '',
      '',
      state.desempenho.tituloSimulado
    );
  const novoReg = {
    id: `reg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    simuladoTitulo: state.desempenho.tituloSimulado || 'Simulado SAEB / SAEPE — 9º ano',
    disciplina: discBase,
    usuario,
    aluno,
    turma,
    origem: 'manual',
    respostas,
    criadoEm: new Date().toISOString(),
    sincronizadoPlanilha: false
  };

  state.desempenho.registros.push(novoReg);

  salvarEstadoDesempenho();
  document.getElementById('desempAlunoNome').value = '';
  document.getElementById('desempAlunoUsuario').value = '';
  renderDesempenho();
  mostrarToast(`Respostas de "${aluno}" (${turma}) registradas.`);

  enviarRegistrosDesempenhoParaPlanilha([novoReg], { silencioso: true, atualizarPainel: false });
}

function renderInputsQuestoesDesempenho() {
  const cont = document.getElementById('desempQuestoesInputs');
  if (!cont || ehAluno()) return;
  const base = state.desempenho.questoesBase || [];
  if (!base.length) {
    cont.innerHTML = '<div class="muted" style="grid-column:1/-1;">Clique em "Usar seleção de Montar Simulado" ou "Carregar exemplo local" para montar as questões.</div>';
    return;
  }
  cont.innerHTML = base.map((q) => `
    <label class="desemp-q-cell">
      <span><strong>${escapeHtml(q.codigo)}</strong> <span class="muted">${escapeHtml(q.descritor || '')}</span></span>
      <select data-qcodigo="${escapeHtml(q.codigo)}">
        <option value="">—</option>
        <option value="A">A</option>
        <option value="B">B</option>
        <option value="C">C</option>
        <option value="D">D</option>
        <option value="E">E</option>
        <option value="1">1 (Acerto)</option>
        <option value="0">0 (Erro)</option>
      </select>
    </label>
  `).join('');
}

function renderDesempenho() {
  if (!window.B2Desempenho || !perfilAtual()) return;
  garantirBaseQuestoesDesempenho();

  const infoEl = document.getElementById('desempSimuladoInfo');
  if (infoEl && !ehAluno()) {
    const qtdQ = (state.desempenho.questoesBase || []).length;
    const qtdR = (state.desempenho.registros || []).length;
    const qtdPend = window.B2Desempenho.contarRegistrosPendentes(state.desempenho);
    const sufixoSync = qtdPend > 0 ? ` • ${qtdPend} pendente(s) de sincronização` : ' • sincronizado';
    infoEl.textContent = `Simulado em análise: ${state.desempenho.tituloSimulado || 'Sem título'} • ${qtdQ} questão(ões) na base • ${qtdR} aluno(s) registrado(s)${qtdR > 0 ? sufixoSync : ''}.`;
  }
  atualizarBotaoSyncDesempenho();

  renderInputsQuestoesDesempenho();

  const statsBrutas = window.B2Desempenho.calcularEstatisticasDesempenho(state.desempenho);
  const visao = window.B2Desempenho.filtrarVisaoParaPerfil(statsBrutas, state.sessao);
  const stripEl = document.getElementById('desempResumoStrip');
  const tituloAlunosEl = document.getElementById('tituloBlocoAlunos');
  const alunosCont = document.getElementById('desempVisaoAlunos');

  // VISÃO RESTRITA DO ALUNO: apenas o próprio desempenho + média da turma
  if (visao.modoAluno) {
    if (tituloAlunosEl) tituloAlunosEl.textContent = 'Meu Desempenho vs Média da Turma';

    if (!visao.meuDesempenho) {
      stripEl.innerHTML = '';
      alunosCont.innerHTML = `
        <div class="info-banner" style="margin-bottom:0;">
          Ainda não há respostas registradas para o seu usuário (<strong>${escapeHtml((state.sessao && (state.sessao.nome || state.sessao.usuario)) || 'Aluno')}</strong>) neste navegador.
        </div>
      `;
      return;
    }

    const meu = visao.meuDesempenho;
    const mediaTurma = visao.mediaTurmaPct;
    const diff = meu.diffMediaTurma;
    const sinalDiff = diff > 0 ? `+${diff}` : `${diff}`;
    const clsDiff = diff >= 0 ? 'kpi-value' : 'kpi-value kpi-warn';

    stripEl.innerHTML = `
      <div class="kpi-card">
        <span class="kpi-label">Seu Desempenho (${escapeHtml(meu.turma)})</span>
        <strong class="kpi-value">${meu.pctAcerto}%</strong>
        <small class="muted">${meu.acertos} de ${meu.total} acertos</small>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Média da Turma (${escapeHtml(meu.turma)})</span>
        <strong class="kpi-value kpi-info">${mediaTurma}%</strong>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Diferença para a Turma</span>
        <strong class="${clsDiff}">${sinalDiff} p.p.</strong>
      </div>
    `;

    const barrasDesc = (visao.comparativoAluno || []).map((item) => `
      <div class="desc-group-card">
        <div class="desc-group-head">
          <strong>${escapeHtml(item.descritor)}</strong>
          <span class="muted">Você: <strong>${item.meuPct}%</strong> • Turma: <strong>${item.mediaTurmaPct}%</strong></span>
        </div>
        <div class="bar-chart">
          <div class="bar-row">
            <span class="bar-label">Seu acerto</span>
            <div class="bar-track"><div class="bar-fill turma-0" style="width:${Math.min(100, item.meuPct)}%"></div></div>
            <span class="bar-val">${item.meuPct}%</span>
          </div>
          <div class="bar-row">
            <span class="bar-label">Média da turma</span>
            <div class="bar-track"><div class="bar-fill media-turma" style="width:${Math.min(100, item.mediaTurmaPct)}%"></div></div>
            <span class="bar-val">${item.mediaTurmaPct}%</span>
          </div>
        </div>
      </div>
    `).join('');

    alunosCont.innerHTML = `
      <div class="aluno-compare-card">
        <div class="bar-chart">
          <div class="bar-row">
            <span class="bar-label">Você (${escapeHtml(meu.aluno)})</span>
            <div class="bar-track"><div class="bar-fill best" style="width:${Math.min(100, meu.pctAcerto)}%"></div></div>
            <span class="bar-val">${meu.pctAcerto}%</span>
          </div>
          <div class="bar-row">
            <span class="bar-label">Média (${escapeHtml(meu.turma)})</span>
            <div class="bar-track"><div class="bar-fill media-turma" style="width:${Math.min(100, mediaTurma)}%"></div></div>
            <span class="bar-val">${mediaTurma}%</span>
          </div>
        </div>
        ${barrasDesc ? `<div><h3 style="margin:0 0 8px;font-size:0.95rem;color:var(--primary);">Desempenho por Descritor</h3><div class="stack-sm">${barrasDesc}</div></div>` : ''}
      </div>
    `;
    return;
  }

  // VISÃO COMPLETA (admin, diretor, professor)
  if (tituloAlunosEl) tituloAlunosEl.textContent = '3. Visão por Aluno';
  const stats = visao.stats;

  if (stats.vazio) {
    stripEl.innerHTML = '';
    document.getElementById('desempDestaquesQuestao').innerHTML = '';
    document.getElementById('desempChartQuestoes').innerHTML =
      '<div class="muted">Registre respostas ou importe um CSV acima (ou clique em "Carregar exemplo local") para visualizar os gráficos.</div>';
    document.getElementById('desempLegendaTurmas').innerHTML = '';
    document.getElementById('desempChartTurmas').innerHTML =
      '<div class="muted">Sem dados de turmas por descritor ainda.</div>';
    alunosCont.innerHTML = '<div class="muted">Nenhum aluno registrado ainda.</div>';
    return;
  }

  stripEl.innerHTML = `
    <div class="kpi-card">
      <span class="kpi-label">Alunos Registrados</span>
      <strong class="kpi-value">${stats.totalAlunos}</strong>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Questões Avaliadas</span>
      <strong class="kpi-value">${stats.totalQuestoes}</strong>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Média Geral</span>
      <strong class="kpi-value kpi-info">${stats.mediaGeralPct}%</strong>
    </div>
    <div class="kpi-card">
      <span class="kpi-label">Turmas</span>
      <strong class="kpi-value">${stats.turmas.length}</strong>
    </div>
  `;

  // BLOCO 1: Acertos por questão (destacando maior acerto e maior erro)
  const destEl = document.getElementById('desempDestaquesQuestao');
  const qBest = stats.maiorAcerto;
  const qWorst = stats.maiorErro;
  destEl.innerHTML = `
    <div class="desemp-highlight best">
      <strong>Maior acerto:</strong> ${escapeHtml(qBest.codigo)} (${escapeHtml(qBest.descritor)}) —
      <strong>${qBest.pctAcerto}%</strong> (${qBest.acertos}/${qBest.total} acertos)
    </div>
    <div class="desemp-highlight worst">
      <strong>Maior erro:</strong> ${escapeHtml(qWorst.codigo)} (${escapeHtml(qWorst.descritor)}) —
      <strong>${qWorst.pctErro}% de erro</strong> (${qWorst.erros}/${qWorst.total} erros • ${qWorst.pctAcerto}% de acerto)
    </div>
  `;

  document.getElementById('desempChartQuestoes').innerHTML = stats.porQuestao.map((q) => {
    const ehBest = qBest && q.codigo === qBest.codigo;
    const ehWorst = qWorst && q.codigo === qWorst.codigo && qWorst.pctErro > 0;
    const clsFill = ehBest ? 'best' : (ehWorst ? 'worst' : '');
    const tag = ehBest
      ? ' ★'
      : (ehWorst ? ' !' : '');
    return `
      <div class="bar-row">
        <span class="bar-label" title="${escapeHtml(q.codigo)} — ${escapeHtml(q.descritor)}">${escapeHtml(q.codigo)} (${escapeHtml(q.descritor)})${tag}</span>
        <div class="bar-track">
          <div class="bar-fill ${clsFill}" style="width:${Math.min(100, q.pctAcerto)}%"></div>
        </div>
        <span class="bar-val">${q.pctAcerto}% (${q.acertos}/${q.total})</span>
      </div>
    `;
  }).join('');

  // BLOCO 2: Comparativo entre turmas por descritor
  const legEl = document.getElementById('desempLegendaTurmas');
  legEl.innerHTML = stats.turmas.map((t, idx) => `
    <span class="turma-legend-item">
      <span class="turma-dot" style="background:${CORES_TURMA_HEX[idx % CORES_TURMA_HEX.length]}"></span>
      ${escapeHtml(t)} (Média: ${stats.mediaPorTurma[t]}%)
    </span>
  `).join('');

  document.getElementById('desempChartTurmas').innerHTML = stats.comparativoTurmasPorDescritor.map((grupo) => `
    <div class="desc-group-card">
      <div class="desc-group-head">
        <strong>${escapeHtml(grupo.descritor)}</strong>
        <span class="badge badge-blue">Média geral: ${grupo.mediaGeralPct}%</span>
      </div>
      <div class="bar-chart">
        ${grupo.porTurma.map((pt, tIdx) => `
          <div class="bar-row">
            <span class="bar-label">${escapeHtml(pt.turma)}</span>
            <div class="bar-track">
              <div class="bar-fill turma-${tIdx % 6}" style="width:${Math.min(100, pt.pctAcerto)}%"></div>
            </div>
            <span class="bar-val">${pt.pctAcerto}% (${pt.acertos}/${pt.total})</span>
          </div>
        `).join('')}
      </div>
    </div>
  `).join('');

  // BLOCO 3: Visão por aluno (professor, diretor, admin)
  const selTurma = document.getElementById('desempFiltroTurma');
  if (selTurma) {
    const atual = selTurma.value;
    // Reúne turmas ativas + turmas históricas já lançadas (excluir turma ativa não oculta histórico)
    const turmasFiltro = [...new Set([...(state.turmas9Ano || []), ...(stats.turmas || [])])]
      .sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
    selTurma.innerHTML = '<option value="">Todas as turmas</option>' +
      turmasFiltro.map((t) => `<option value="${escapeHtml(t)}" ${t === atual ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('');
  }
  const filtroTurma = selTurma ? selTurma.value : '';
  const buscaAluno = (document.getElementById('desempBuscaAluno') && document.getElementById('desempBuscaAluno').value.trim().toLowerCase()) || '';

  const alunosFiltrados = stats.porAluno.filter((a) => {
    if (filtroTurma && a.turma !== filtroTurma) return false;
    if (buscaAluno && !`${a.aluno} ${a.turma}`.toLowerCase().includes(buscaAluno)) return false;
    return true;
  });

  if (!alunosFiltrados.length) {
    alunosCont.innerHTML = '<div class="muted">Nenhum aluno encontrado para o filtro selecionado.</div>';
    return;
  }

  alunosCont.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Aluno</th>
            <th>Turma</th>
            <th>Acertos</th>
            <th style="min-width:160px;">Desempenho</th>
            <th>vs Média da Turma</th>
            <th>Ação</th>
          </tr>
        </thead>
        <tbody>
          ${alunosFiltrados.map((a) => {
            const diffStr = a.diffMediaTurma > 0 ? `+${a.diffMediaTurma}` : `${a.diffMediaTurma}`;
            const badgeCls = a.diffMediaTurma >= 0 ? 'badge-green' : 'badge-warn';
            return `
              <tr>
                <td><strong>${escapeHtml(a.aluno)}</strong></td>
                <td>${escapeHtml(a.turma)}</td>
                <td>${a.acertos}/${a.total}</td>
                <td>
                  <div class="bar-track" style="height:12px;margin-bottom:2px;">
                    <div class="bar-fill ${a.pctAcerto >= 70 ? 'best' : (a.pctAcerto < 50 ? 'worst' : '')}" style="width:${Math.min(100, a.pctAcerto)}%"></div>
                  </div>
                  <small><strong>${a.pctAcerto}%</strong></small>
                </td>
                <td><span class="badge ${badgeCls}">${diffStr} p.p.</span> <small class="muted">(turma: ${a.mediaTurmaPct}%)</small></td>
                <td>
                  <button type="button" class="btn btn-secondary btn-sm btn-rem-desemp" data-reg-id="${escapeHtml(a.id)}">Remover</button>
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;

  alunosCont.querySelectorAll('.btn-rem-desemp').forEach((btn) => {
    btn.addEventListener('click', () => {
      const regId = btn.dataset.regId;
      state.desempenho.registros = state.desempenho.registros.filter((r) => r.id !== regId);
      salvarEstadoDesempenho();
      renderDesempenho();
      mostrarToast('Registro removido.');
    });
  });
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
  ['simDisciplina', 'simAno', 'simSistema', 'simQtd', 'simIncluirGabarito'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', () => {
      renderSeletorDescritores();
      renderPreviewSimulado();
    });
  });

  document.getElementById('formSimulado').addEventListener('submit', (ev) => {
    ev.preventDefault();
    abrirSimuladoNoAplicativo();
  });

  // Gerenciador de turmas de 9º ano (admin, diretor, professor)
  const inpNovaTurma = document.getElementById('inpNovaTurma9Ano');
  const btnAddTurma = document.getElementById('btnAddTurma9Ano');
  if (btnAddTurma && inpNovaTurma) {
    const incluirTurmaHandler = () => {
      adicionarTurma9Ano(inpNovaTurma.value);
      inpNovaTurma.value = '';
      inpNovaTurma.focus();
    };
    btnAddTurma.addEventListener('click', incluirTurmaHandler);
    inpNovaTurma.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        incluirTurmaHandler();
      }
    });
  }
  document.getElementById('btnAbrirNoApp').addEventListener('click', abrirSimuladoNoAplicativo);
  document.getElementById('btnBaixarPdf').addEventListener('click', baixarPdfLocal);
  document.getElementById('btnCriarGoogleDocs').addEventListener('click', () => criarSimuladoNoGoogle('docs'));
  document.getElementById('btnCriarGoogleSlides').addEventListener('click', () => criarSimuladoNoGoogle('slides'));
  document.getElementById('btnVincularGoogle').addEventListener('click', acionarVinculacaoGoogleDireta);
  document.getElementById('btnDesvincularGoogle').addEventListener('click', () => {
    limparTokenGoogleOAuth(true);
    mostrarStatusSimulado('info', 'Conta Google desvinculada deste navegador.');
    mostrarToast('Conta Google desvinculada.');
  });

  // Painel Admin: vínculos e bloqueio de exportação Google
  const btnAtuVinc = document.getElementById('btnAtualizarVinculosGoogle');
  if (btnAtuVinc) btnAtuVinc.addEventListener('click', recarregarVinculosGoogleAdmin);
  const btnBloqMan = document.getElementById('btnBloquearVinculoManual');
  if (btnBloqMan) {
    btnBloqMan.addEventListener('click', () => {
      alterarStatusVinculoGoogleAdmin({
        usuario: document.getElementById('inpVinculoUsuario').value,
        google_email: document.getElementById('inpVinculoEmail').value,
        status_acesso: 'BLOQUEADO'
      });
    });
  }
  const btnDesbloqMan = document.getElementById('btnDesbloquearVinculoManual');
  if (btnDesbloqMan) {
    btnDesbloqMan.addEventListener('click', () => {
      alterarStatusVinculoGoogleAdmin({
        usuario: document.getElementById('inpVinculoUsuario').value,
        google_email: document.getElementById('inpVinculoEmail').value,
        status_acesso: 'ATIVO'
      });
    });
  }

  // Aba Corrigir Gabarito (OMR nativo do b2)
  const btnOmrPdf = document.getElementById('btnOmrBaixarCartao');
  if (btnOmrPdf) btnOmrPdf.addEventListener('click', baixarCartaoOmrAtual);
  const btnOmrAtu = document.getElementById('btnOmrAtualizarBase');
  if (btnOmrAtu) {
    btnOmrAtu.addEventListener('click', () => {
      sincronizarSimuladoOmr(false);
      renderCorrigirGabarito();
      mostrarToast('Simulado de referência atualizado.');
    });
  }
  ['omrFonteSimulado', 'omrOpcoesLetras'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', () => {
      sincronizarSimuladoOmr(false);
      renderCorrigirGabarito();
    });
  });
  const btnCamAbrir = document.getElementById('btnOmrAbrirCamera');
  if (btnCamAbrir) btnCamAbrir.addEventListener('click', abrirCameraOmr);
  const btnCamCap = document.getElementById('btnOmrCapturar');
  if (btnCamCap) btnCamCap.addEventListener('click', capturarELerCameraOmr);
  const btnCamFechar = document.getElementById('btnOmrFecharCamera');
  if (btnCamFechar) btnCamFechar.addEventListener('click', () => {
    pararCameraOmr();
    mostrarStatusOmr('', '');
  });
  const inpOmrFoto = document.getElementById('inpOmrFotoArquivo');
  if (inpOmrFoto) {
    inpOmrFoto.addEventListener('change', (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      lerFotoArquivoOmr(file);
      inpOmrFoto.value = '';
    });
  }
  const btnOmrLimpar = document.getElementById('btnOmrLimparGrade');
  if (btnOmrLimpar) {
    btnOmrLimpar.addEventListener('click', () => {
      omrState.respostas = {};
      omrState.statusPorQuestao = {};
      const pw = document.getElementById('omrPreviewWrap');
      if (pw) pw.classList.add('hidden');
      mostrarStatusOmr('', '');
      renderGradeManualOmr();
    });
  }
  const btnOmrSalvar = document.getElementById('btnOmrConfirmarSalvar');
  if (btnOmrSalvar) btnOmrSalvar.addEventListener('click', confirmarESalvarOmrNoDesempenho);
  const btnOmrVerGraf = document.getElementById('btnOmrIrDesempenho');
  if (btnOmrVerGraf) btnOmrVerGraf.addEventListener('click', () => ativarAba('desempenho'));

  // Aba Desempenho & Gráficos (v1 independente do b2)
  const btnUsarSel = document.getElementById('btnDesempUsarSelecao');
  if (btnUsarSel) btnUsarSel.addEventListener('click', usarSelecaoSimuladoNoDesempenho);
  const btnSyncPlanilha = document.getElementById('btnDesempSincronizarPlanilha');
  if (btnSyncPlanilha) btnSyncPlanilha.addEventListener('click', sincronizarDesempenhoComPlanilha);
  const btnExDesemp = document.getElementById('btnDesempExemplo');
  if (btnExDesemp) btnExDesemp.addEventListener('click', carregarExemploDesempenhoLocal);
  const btnModCsv = document.getElementById('btnDesempModeloCsv');
  if (btnModCsv) btnModCsv.addEventListener('click', baixarModeloCsvDesempenho);
  const btnLimparDesemp = document.getElementById('btnDesempLimpar');
  if (btnLimparDesemp) {
    btnLimparDesemp.addEventListener('click', () => {
      state.desempenho.registros = [];
      salvarEstadoDesempenho();
      renderDesempenho();
      mostrarToast('Registros locais de desempenho limpos.');
    });
  }
  const formDesemp = document.getElementById('formDesempRegistro');
  if (formDesemp) formDesemp.addEventListener('submit', registrarRespostaManualDesempenho);
  const inpCsvArq = document.getElementById('desempCsvArquivo');
  if (inpCsvArq) {
    inpCsvArq.addEventListener('change', (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const txt = String(reader.result || '');
        const ta = document.getElementById('desempCsvTexto');
        if (ta) ta.value = txt;
        importarCsvDesempenhoTexto(txt);
        inpCsvArq.value = '';
      };
      reader.readAsText(file, 'utf-8');
    });
  }
  const btnImpCsv = document.getElementById('btnDesempImportarCsv');
  if (btnImpCsv) {
    btnImpCsv.addEventListener('click', () => {
      const txt = (document.getElementById('desempCsvTexto') && document.getElementById('desempCsvTexto').value) || '';
      importarCsvDesempenhoTexto(txt);
    });
  }
  const selFiltroTurma = document.getElementById('desempFiltroTurma');
  if (selFiltroTurma) selFiltroTurma.addEventListener('change', renderDesempenho);
  const inpBuscaAluno = document.getElementById('desempBuscaAluno');
  if (inpBuscaAluno) inpBuscaAluno.addEventListener('input', renderDesempenho);

  // Modal de visualização limpa do simulado (Aluno / Professor)
  const modalViewer = document.getElementById('modalVisualizacaoSimulado');
  document.getElementById('btnViewModoAluno').addEventListener('click', () => {
    state.simuladoViewerModoProfessor = false;
    renderizarModalVisualizacaoSimulado();
  });
  document.getElementById('btnViewModoProfessor').addEventListener('click', () => {
    state.simuladoViewerModoProfessor = true;
    renderizarModalVisualizacaoSimulado();
  });
  document.getElementById('btnFecharVisualizacao').addEventListener('click', () => modalViewer.close());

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
    document.getElementById('cfgAppsUrl').value = obterAppsUrl();
    document.getElementById('cfgAppsToken').value = state.config.appsToken || '';
    document.getElementById('cfgGoogleClientId').value = state.googleOAuthClientId || state.config.googleClientId || '';
    document.getElementById('cfgGhOwner').value = state.config.ghOwner || '';
    document.getElementById('cfgGhRepo').value = state.config.ghRepo || 'b2';
    document.getElementById('cfgGhBranch').value = state.config.ghBranch || 'main';
    document.getElementById('cfgGhToken').value = state.config.ghToken || '';
    modal.showModal();
  });
  document.getElementById('btnFecharConfig').addEventListener('click', () => modal.close());
  document.getElementById('formConfig').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!ehAdmin()) return;
    const novoClientId = document.getElementById('cfgGoogleClientId').value.trim();
    salvarConfig({
      appsUrl: document.getElementById('cfgAppsUrl').value.trim() || DEFAULT_APPS_SCRIPT_URL,
      appsToken: document.getElementById('cfgAppsToken').value.trim(),
      googleClientId: novoClientId,
      ghOwner: document.getElementById('cfgGhOwner').value.trim(),
      ghRepo: document.getElementById('cfgGhRepo').value.trim() || 'b2',
      ghBranch: document.getElementById('cfgGhBranch').value.trim() || 'main',
      ghToken: document.getElementById('cfgGhToken').value.trim()
    });
    state.googleOAuthClientId = novoClientId;
    limparTokenGoogleOAuth(false);
    imageCache.clear();

    if (!state.modoDemo && temBackendConfigurado()) {
      try {
        await apiAppsPost('configurar_google_oauth', { google_oauth_client_id: novoClientId });
      } catch (err) {
        mostrarToast(`Configuração local salva; aviso ao sincronizar OAuth no servidor: ${err.message}`);
      }
    }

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
