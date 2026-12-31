/**
 * Módulo independente "Desempenho & Gráficos" (v1) do repositório b2.
 * - 100% autônomo dentro do PWA (sem integração/dependência externa).
 * - Armazenamento local (localStorage) + entrada via CSV ou registro rápido.
 * - Cálculos para 3 blocos visuais leves:
 *   1) Acertos por questão (destacando maior acerto e maior erro)
 *   2) Comparativo entre turmas por descritor
 *   3) Visão por aluno (RBAC: professor/diretor/admin veem todos; aluno vê apenas o próprio desempenho e a média da turma)
 * - Nunca expõe fonte/origem, IDs internos das questões nem dados de Vinculos_Google.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.B2Desempenho = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const STORAGE_KEY_DESEMPENHO = 'saeb_saepe_b2_desempenho_v1';

  function normalizarTextoChave(valor) {
    return String(valor || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function codigoQuestao(numero) {
    return 'Q' + String(numero).padStart(2, '0');
  }

  function normalizarDisciplinaSigla(disciplina, descritor, tituloSimulado) {
    const d = String(disciplina || '').trim().toUpperCase();
    if (d === 'LP' || d.includes('PORT') || d.includes('LINGUA') || d.includes('LÍNGUA')) {
      return 'LP';
    }
    if (d === 'MT' || d.includes('MAT')) {
      return 'MT';
    }
    const desc = String(descritor || '').trim().toUpperCase();
    if (/^LP\b|^LP[-_]/.test(desc)) return 'LP';
    if (/^MT\b|^MT[-_]/.test(desc)) return 'MT';

    const tit = String(tituloSimulado || '').trim().toUpperCase();
    if (tit.includes('PORTUGUES') || tit.includes('LÍNGUA') || tit.includes('LINGUA') || /\bLP\b/.test(tit)) {
      return 'LP';
    }
    if (tit.includes('MATEM') || /\bMT\b/.test(tit)) {
      return 'MT';
    }
    return 'MT';
  }

  function limparTituloSimulado(titulo) {
    const t = String(titulo || 'Simulado SAEB / SAEPE — 9º ano')
      .replace(/\bSAEB\s*[/\-–—]?\s*SAEB\b/gi, 'SAEB / SAEPE')
      .replace(/\bSAEPE\s*[/\-–—]?\s*SAEPE\b/gi, 'SAEB / SAEPE')
      .trim();
    return t || 'Simulado SAEB / SAEPE — 9º ano';
  }

  function criarBaseQuestoesDoSimulado(titulo, questoesSelecionadas, disciplinaPadrao = '') {
    const lista = Array.isArray(questoesSelecionadas) ? questoesSelecionadas : [];
    const tituloLimpo = limparTituloSimulado(titulo);
    return {
      tituloSimulado: tituloLimpo,
      questoesBase: lista.map((q, idx) => {
        const num = idx + 1;
        const gabRaw = String((q && q.gabarito) || '').trim().toUpperCase();
        const descRaw = String((q && q.descritor) || '').trim() || 'Geral';
        const discSigla = normalizarDisciplinaSigla((q && q.disciplina) || disciplinaPadrao, descRaw, tituloLimpo);
        return {
          numero: num,
          codigo: codigoQuestao(num),
          disciplina: discSigla,
          descritor: descRaw,
          gabarito: /^[A-E]$/.test(gabRaw) ? gabRaw : ''
        };
      })
    };
  }

  function avaliarResposta(valorBruto, gabaritoOficial) {
    const raw = String(valorBruto === undefined || valorBruto === null ? '' : valorBruto).trim().toUpperCase();
    if (!raw || raw === '-' || raw === '—') {
      return { respondida: false, acertou: false, valor: '' };
    }

    // Aceita registro binário direto (1/0, S/N, C/E, V/F, ACERTO/ERRO)
    if (raw === '1' || raw === 'S' || raw === 'SIM' || raw === 'C' || raw === 'CERTO' || raw === 'ACERTO' || raw === 'TRUE' || raw === 'V') {
      return { respondida: true, acertou: true, valor: raw };
    }
    if (raw === '0' || raw === 'N' || raw === 'NAO' || raw === 'NÃO' || raw === 'ERRO' || raw === 'ERRADO' || raw === 'FALSE' || raw === 'F') {
      return { respondida: true, acertou: false, valor: raw };
    }

    // Compara alternativa marcada (A-E) com o gabarito oficial da questão no b2
    const gab = String(gabaritoOficial || '').trim().toUpperCase();
    const letra = raw.replace(/[^A-E]/g, '').slice(0, 1);
    if (letra && gab) {
      return { respondida: true, acertou: letra === gab, valor: letra };
    }
    if (letra) {
      return { respondida: true, acertou: false, valor: letra };
    }
    return { respondida: false, acertou: false, valor: '' };
  }

  function detectarDelimitadorCsv(linhaCabecalho) {
    const semi = (linhaCabecalho.match(/;/g) || []).length;
    const comma = (linhaCabecalho.match(/,/g) || []).length;
    return semi >= comma && semi > 0 ? ';' : ',';
  }

  function dividirLinhaCsv(linha, delim) {
    const out = [];
    let atual = '';
    let emAspas = false;
    for (let i = 0; i < linha.length; i++) {
      const ch = linha[i];
      if (ch === '"') {
        if (emAspas && linha[i + 1] === '"') {
          atual += '"';
          i++;
        } else {
          emAspas = !emAspas;
        }
      } else if (ch === delim && !emAspas) {
        out.push(atual.trim());
        atual = '';
      } else {
        atual += ch;
      }
    }
    out.push(atual.trim());
    return out;
  }

  /**
   * Faz parse de CSV simples de respostas.
   * Formato aceito:
   *   aluno,turma,Q01,Q02,Q03...
   *   usuario,aluno,turma,Q01,Q02,Q03...
   * Valores das questões: alternativa (A-E) ou binário (1/0, S/N, C/E).
   * Se não houver questoesBase prévia, cria base genérica a partir das colunas Q01..QN do CSV.
   */
  function parseCsvRespostas(textoCsv, questoesBaseExistente = []) {
    const linhas = String(textoCsv || '')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (linhas.length < 2) {
      return {
        registros: [],
        questoesBase: questoesBaseExistente,
        erros: ['Informe ao menos o cabeçalho e uma linha de resposta no CSV.']
      };
    }

    const delim = detectarDelimitadorCsv(linhas[0]);
    const cab = dividirLinhaCsv(linhas[0], delim);
    const cabNorm = cab.map(normalizarTextoChave);

    const idxAluno = cabNorm.findIndex((c) => c === 'aluno' || c === 'estudante' || c === 'nome');
    const idxTurma = cabNorm.findIndex((c) => c === 'turma' || c === 'classe' || c === 'sala');
    const idxUsuario = cabNorm.findIndex((c) => c === 'usuario' || c === 'login');
    const idxDisciplina = cabNorm.findIndex((c) => c === 'disciplina' || c === 'materia');

    if (idxAluno === -1 || idxTurma === -1) {
      return {
        registros: [],
        questoesBase: questoesBaseExistente,
        erros: ['O cabeçalho do CSV precisa conter as colunas "aluno" e "turma" (ex.: aluno,turma,Q01,Q02,...).']
      };
    }

    // Mapeia colunas de questões (Q01, Q1, 1, Questao 1, etc.)
    const colunasQuestao = [];
    for (let c = 0; c < cab.length; c++) {
      if (c === idxAluno || c === idxTurma || c === idxUsuario || c === idxDisciplina) continue;
      const m = cab[c].match(/^(?:q|quest[aã]o\s*)?0*(\d{1,3})$/i);
      if (m) {
        const num = Number(m[1]);
        if (num >= 1 && num <= 200) {
          colunasQuestao.push({ colIdx: c, numero: num, codigo: codigoQuestao(num) });
        }
      }
    }

    if (!colunasQuestao.length) {
      return {
        registros: [],
        questoesBase: questoesBaseExistente,
        erros: ['Nenhuma coluna de questão encontrada no CSV (use Q01, Q02, Q03...).']
      };
    }

    let questoesBase = Array.isArray(questoesBaseExistente) && questoesBaseExistente.length
      ? questoesBaseExistente.map((q) => ({
          ...q,
          disciplina: normalizarDisciplinaSigla(q.disciplina, q.descritor, '')
        }))
      : [];

    if (!questoesBase.length) {
      questoesBase = colunasQuestao
        .slice()
        .sort((a, b) => a.numero - b.numero)
        .map((cq) => ({
          numero: cq.numero,
          codigo: cq.codigo,
          disciplina: 'MT',
          descritor: `D${String(cq.numero).padStart(2, '0')}`,
          gabarito: ''
        }));
    }

    const registros = [];
    const erros = [];
    const agora = new Date().toISOString();

    for (let r = 1; r < linhas.length; r++) {
      const vals = dividirLinhaCsv(linhas[r], delim);
      const nomeAluno = String(vals[idxAluno] || '').trim();
      const turma = String(vals[idxTurma] || '').trim();
      const usuario = idxUsuario >= 0 ? String(vals[idxUsuario] || '').trim().toLowerCase() : '';
      const discLinha = idxDisciplina >= 0 ? normalizarDisciplinaSigla(vals[idxDisciplina], '', '') : '';

      if (!nomeAluno || !turma) {
        erros.push(`Linha ${r + 1}: aluno ou turma em branco (ignorada).`);
        continue;
      }

      const respostas = {};
      for (const cq of colunasQuestao) {
        respostas[cq.codigo] = String(vals[cq.colIdx] || '').trim().toUpperCase();
      }

      registros.push({
        id: `reg-${Date.now()}-${r}-${Math.random().toString(36).slice(2, 7)}`,
        usuario,
        aluno: nomeAluno,
        turma,
        disciplina: discLinha || (questoesBase[0] ? questoesBase[0].disciplina : 'MT'),
        origem: 'csv',
        respostas,
        criadoEm: agora,
        sincronizadoPlanilha: false
      });
    }

    return { registros, questoesBase, erros };
  }

  function gerarModeloCsv(questoesBase) {
    const base = Array.isArray(questoesBase) && questoesBase.length
      ? questoesBase
      : [
          { numero: 1, codigo: 'Q01', descritor: 'MT-9-D18', gabarito: 'A' },
          { numero: 2, codigo: 'Q02', descritor: 'MT-9-D28', gabarito: 'B' },
          { numero: 3, codigo: 'Q03', descritor: 'MT-9-D36', gabarito: 'C' }
        ];
    const colsQ = base.map((q) => q.codigo);
    const header = ['usuario', 'aluno', 'turma', ...colsQ].join(';');
    const exemplo1 = ['aluno1', 'Ana Clara', '9º A', ...base.map((q) => q.gabarito || '1')].join(';');
    const exemplo2 = ['aluno2', 'Bruno Silva', '9º B', ...base.map((q, i) => (i % 2 === 0 ? (q.gabarito || '1') : '0'))].join(';');
    return `${header}\n${exemplo1}\n${exemplo2}\n`;
  }

  function gerarDadosExemploLocal(questoesBaseExistente) {
    const base = Array.isArray(questoesBaseExistente) && questoesBaseExistente.length
      ? questoesBaseExistente.map((q) => ({ ...q }))
      : [
          { numero: 1, codigo: 'Q01', descritor: 'MT-9-D18', gabarito: 'A' },
          { numero: 2, codigo: 'Q02', descritor: 'MT-9-D36', gabarito: 'C' },
          { numero: 3, codigo: 'Q03', descritor: 'MT-9-D28', gabarito: 'B' },
          { numero: 4, codigo: 'Q04', descritor: 'LP-9-D14', gabarito: 'D' }
        ];

    const alternativaErrada = (gab) => {
      const opcoes = ['A', 'B', 'C', 'D'];
      const g = String(gab || '').toUpperCase();
      return opcoes.find((l) => l !== g) || '0';
    };

    const modelos = [
      { usuario: 'aluno1', aluno: 'Aluno 1 (Exemplo)', turma: '9º A', padrao: [1, 1, 1, 0] },
      { usuario: 'aluno2', aluno: 'Beatriz Oliveira', turma: '9º A', padrao: [1, 1, 0, 1] },
      { usuario: 'aluno3', aluno: 'Carlos Eduardo', turma: '9º A', padrao: [1, 0, 1, 0] },
      { usuario: 'aluno4', aluno: 'Daniela Santos', turma: '9º B', padrao: [1, 1, 1, 1] },
      { usuario: 'aluno5', aluno: 'Eduardo Lima', turma: '9º B', padrao: [0, 1, 0, 0] },
      { usuario: 'aluno6', aluno: 'Fernanda Costa', turma: '9º B', padrao: [1, 0, 1, 0] }
    ];

    const agora = new Date().toISOString();
    const registros = modelos.map((m, idx) => {
      const respostas = {};
      base.forEach((q, qIdx) => {
        const acertar = m.padrao[qIdx % m.padrao.length] === 1;
        if (q.gabarito) {
          respostas[q.codigo] = acertar ? q.gabarito : alternativaErrada(q.gabarito);
        } else {
          respostas[q.codigo] = acertar ? '1' : '0';
        }
      });
      return {
        id: `demo-${idx + 1}`,
        usuario: m.usuario,
        aluno: m.aluno,
        turma: m.turma,
        origem: 'manual',
        respostas,
        criadoEm: agora,
        sincronizadoPlanilha: false
      };
    });

    return {
      tituloSimulado: 'Simulado Diagnóstico (Exemplo Local)',
      questoesBase: base,
      registros
    };
  }

  function arredondar1(valor) {
    return Math.round(Number(valor || 0) * 10) / 10;
  }

  function calcularEstatisticasDesempenho(estado) {
    const questoesBase = Array.isArray(estado && estado.questoesBase) ? estado.questoesBase : [];
    const registros = Array.isArray(estado && estado.registros) ? estado.registros : [];

    if (!questoesBase.length || !registros.length) {
      return {
        vazio: true,
        tituloSimulado: (estado && estado.tituloSimulado) || 'Simulado',
        totalAlunos: registros.length,
        totalQuestoes: questoesBase.length,
        mediaGeralPct: 0,
        porQuestao: [],
        maiorAcerto: null,
        maiorErro: null,
        turmas: [],
        descritores: [],
        mediaPorTurma: {},
        comparativoTurmasPorDescritor: [],
        porAluno: []
      };
    }

    const qStatsMap = new Map();
    questoesBase.forEach((q) => {
      qStatsMap.set(q.codigo, {
        numero: q.numero,
        codigo: q.codigo,
        descritor: q.descritor || 'Geral',
        acertos: 0,
        erros: 0,
        total: 0,
        pctAcerto: 0,
        pctErro: 0
      });
    });

    const turmasSet = new Set();
    const descSet = new Set();
    // chave: `${descritor}:::${turma}` -> { acertos, total }
    const descTurmaMap = new Map();
    const descGeralMap = new Map();
    const turmaAcum = new Map();
    const alunosParciais = [];

    for (const reg of registros) {
      const turma = String(reg.turma || 'Sem turma').trim() || 'Sem turma';
      turmasSet.add(turma);

      let acertosAluno = 0;
      let totalAluno = 0;
      const porDescAluno = new Map();

      for (const q of questoesBase) {
        const desc = q.descritor || 'Geral';
        descSet.add(desc);

        const respRaw = reg.respostas ? reg.respostas[q.codigo] : '';
        const aval = avaliarResposta(respRaw, q.gabarito);

        // Cada questão do simulado entra no denominador do aluno e da questão
        const qs = qStatsMap.get(q.codigo);
        qs.total += 1;
        totalAluno += 1;

        const dtKey = `${desc}:::${turma}`;
        if (!descTurmaMap.has(dtKey)) descTurmaMap.set(dtKey, { acertos: 0, total: 0 });
        if (!descGeralMap.has(desc)) descGeralMap.set(desc, { acertos: 0, total: 0 });
        if (!porDescAluno.has(desc)) porDescAluno.set(desc, { acertos: 0, total: 0 });

        const dt = descTurmaMap.get(dtKey);
        const dg = descGeralMap.get(desc);
        const da = porDescAluno.get(desc);

        dt.total += 1;
        dg.total += 1;
        da.total += 1;

        if (aval.acertou) {
          qs.acertos += 1;
          acertosAluno += 1;
          dt.acertos += 1;
          dg.acertos += 1;
          da.acertos += 1;
        } else {
          qs.erros += 1;
        }
      }

      const pctAluno = totalAluno > 0 ? arredondar1((acertosAluno / totalAluno) * 100) : 0;
      if (!turmaAcum.has(turma)) turmaAcum.set(turma, { somaPct: 0, qtd: 0 });
      const ta = turmaAcum.get(turma);
      ta.somaPct += pctAluno;
      ta.qtd += 1;

      const descResumoAluno = {};
      porDescAluno.forEach((v, k) => {
        descResumoAluno[k] = v.total > 0 ? arredondar1((v.acertos / v.total) * 100) : 0;
      });

      alunosParciais.push({
        id: reg.id || '',
        usuario: String(reg.usuario || '').trim().toLowerCase(),
        aluno: String(reg.aluno || 'Estudante').trim(),
        turma,
        acertos: acertosAluno,
        total: totalAluno,
        pctAcerto: pctAluno,
        porDescritor: descResumoAluno
      });
    }

    const porQuestao = [...qStatsMap.values()].map((qs) => {
      const pctAcerto = qs.total > 0 ? arredondar1((qs.acertos / qs.total) * 100) : 0;
      const pctErro = qs.total > 0 ? arredondar1((qs.erros / qs.total) * 100) : 0;
      return { ...qs, pctAcerto, pctErro };
    });

    let maiorAcerto = porQuestao[0] || null;
    let maiorErro = porQuestao[0] || null;
    for (const qs of porQuestao) {
      if (maiorAcerto && qs.pctAcerto > maiorAcerto.pctAcerto) maiorAcerto = qs;
      if (maiorErro && qs.pctErro > maiorErro.pctErro) maiorErro = qs;
    }

    const turmas = [...turmasSet].sort((a, b) => a.localeCompare(b, 'pt-BR'));
    const descritores = [...descSet].sort((a, b) => a.localeCompare(b, 'pt-BR'));

    const mediaPorTurma = {};
    turmas.forEach((t) => {
      const ta = turmaAcum.get(t);
      mediaPorTurma[t] = ta && ta.qtd > 0 ? arredondar1(ta.somaPct / ta.qtd) : 0;
    });

    const mediaGeralPct = alunosParciais.length > 0
      ? arredondar1(alunosParciais.reduce((acc, a) => acc + a.pctAcerto, 0) / alunosParciais.length)
      : 0;

    const comparativoTurmasPorDescritor = descritores.map((desc) => {
      const dg = descGeralMap.get(desc) || { acertos: 0, total: 0 };
      const mediaDesc = dg.total > 0 ? arredondar1((dg.acertos / dg.total) * 100) : 0;
      const porTurma = turmas.map((turma) => {
        const dt = descTurmaMap.get(`${desc}:::${turma}`) || { acertos: 0, total: 0 };
        return {
          turma,
          acertos: dt.acertos,
          total: dt.total,
          pctAcerto: dt.total > 0 ? arredondar1((dt.acertos / dt.total) * 100) : 0
        };
      });
      return {
        descritor: desc,
        mediaGeralPct: mediaDesc,
        porTurma
      };
    });

    const porAluno = alunosParciais
      .map((a) => {
        const mediaTurmaPct = mediaPorTurma[a.turma] ?? mediaGeralPct;
        return {
          ...a,
          mediaTurmaPct,
          diffMediaTurma: arredondar1(a.pctAcerto - mediaTurmaPct)
        };
      })
      .sort((a, b) => b.pctAcerto - a.pctAcerto || a.aluno.localeCompare(b.aluno, 'pt-BR'));

    return {
      vazio: false,
      tituloSimulado: (estado && estado.tituloSimulado) || 'Simulado',
      totalAlunos: porAluno.length,
      totalQuestoes: questoesBase.length,
      mediaGeralPct,
      porQuestao,
      maiorAcerto,
      maiorErro,
      turmas,
      descritores,
      mediaPorTurma,
      comparativoTurmasPorDescritor,
      porAluno
    };
  }

  /**
   * RBAC estrito da visão por aluno:
   * - admin, diretor, professor: veem todos os alunos e todos os comparativos.
   * - aluno: vê APENAS o próprio desempenho e a média da própria turma (nunca notas de outros colegas).
   */
  function filtrarVisaoParaPerfil(stats, sessao) {
    const perfil = String((sessao && sessao.perfil) || '').trim().toLowerCase();
    if (perfil !== 'aluno') {
      return {
        modoAluno: false,
        stats,
        meuDesempenho: null,
        mediaTurmaPct: null,
        turmaAluno: ''
      };
    }

    const userNorm = normalizarTextoChave(sessao && sessao.usuario);
    const nomeNorm = normalizarTextoChave(sessao && sessao.nome);

    const meu = (stats.porAluno || []).find((a) => {
      const aUser = normalizarTextoChave(a.usuario);
      const aNome = normalizarTextoChave(a.aluno);
      return (userNorm && aUser && aUser === userNorm) ||
        (nomeNorm && aNome && aNome === nomeNorm) ||
        (userNorm && aNome && aNome.includes(userNorm));
    }) || null;

    if (!meu) {
      return {
        modoAluno: true,
        stats: {
          ...stats,
          porAluno: []
        },
        meuDesempenho: null,
        mediaTurmaPct: null,
        turmaAluno: ''
      };
    }

    const turmaAluno = meu.turma;
    const mediaTurmaPct = stats.mediaPorTurma[turmaAluno] ?? stats.mediaGeralPct;

    // Para o aluno, no comparativo por descritor, mostra apenas a própria turma vs seu desempenho
    const comparativoAluno = (stats.comparativoTurmasPorDescritor || []).map((item) => {
      const dadosTurma = item.porTurma.find((t) => t.turma === turmaAluno) || { pctAcerto: item.mediaGeralPct };
      return {
        descritor: item.descritor,
        meuPct: meu.porDescritor[item.descritor] ?? 0,
        mediaTurmaPct: dadosTurma.pctAcerto
      };
    });

    return {
      modoAluno: true,
      stats: {
        ...stats,
        porAluno: [meu]
      },
      meuDesempenho: meu,
      mediaTurmaPct,
      turmaAluno,
      comparativoAluno
    };
  }

  function carregarEstadoLocal() {
    if (typeof localStorage === 'undefined') {
      return { tituloSimulado: '', questoesBase: [], registros: [] };
    }
    try {
      const raw = localStorage.getItem(STORAGE_KEY_DESEMPENHO);
      if (!raw) return { tituloSimulado: '', questoesBase: [], registros: [] };
      const parsed = JSON.parse(raw);
      return {
        tituloSimulado: String(parsed.tituloSimulado || ''),
        questoesBase: Array.isArray(parsed.questoesBase) ? parsed.questoesBase : [],
        registros: Array.isArray(parsed.registros) ? parsed.registros : []
      };
    } catch {
      return { tituloSimulado: '', questoesBase: [], registros: [] };
    }
  }

  function salvarEstadoLocal(estado) {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY_DESEMPENHO, JSON.stringify({
      tituloSimulado: String((estado && estado.tituloSimulado) || ''),
      questoesBase: Array.isArray(estado && estado.questoesBase) ? estado.questoesBase : [],
      registros: Array.isArray(estado && estado.registros) ? estado.registros : []
    }));
  }

  function contarRegistrosPendentes(estado) {
    const regs = Array.isArray(estado && estado.registros) ? estado.registros : [];
    return regs.filter((r) => !r.sincronizadoPlanilha).length;
  }

  /**
   * Monta payload limpo para a rota salvar_resultados_desempenho do Apps Script.
   * Sem fonte/origem das questões e sem IDs internos de Questoes.
   */
  function prepararPayloadPlanilha(estado, { apenasPendentes = true, registrosEspecificos = null, atualizarPainel = false } = {}) {
    const base = Array.isArray(estado && estado.questoesBase) ? estado.questoesBase : [];
    const todos = Array.isArray(registrosEspecificos)
      ? registrosEspecificos
      : (Array.isArray(estado && estado.registros) ? estado.registros : []);

    const filtrados = apenasPendentes
      ? todos.filter((r) => r && !r.sincronizadoPlanilha)
      : todos.filter(Boolean);

    const questoesBaseLimpas = base.map((q, idx) => {
      const desc = String(q.descritor || 'Geral').trim() || 'Geral';
      const disc = normalizarDisciplinaSigla(q.disciplina, desc, estado && estado.tituloSimulado);
      return {
        numero: q.numero || idx + 1,
        codigo: q.codigo || codigoQuestao(idx + 1),
        disciplina: disc,
        descritor: desc,
        gabarito: String(q.gabarito || '').trim().toUpperCase()
      };
    });

    const registrosLimpos = filtrados.map((r) => {
      const tituloReg = limparTituloSimulado(r.simuladoTitulo || (estado && estado.tituloSimulado));
      const discReg = normalizarDisciplinaSigla(
        r.disciplina || (questoesBaseLimpas[0] && questoesBaseLimpas[0].disciplina),
        questoesBaseLimpas[0] && questoesBaseLimpas[0].descritor,
        tituloReg
      );
      return {
        id_registro: String(r.id || `reg-${Date.now()}`),
        simulado_titulo: tituloReg,
        disciplina: discReg,
        usuario_aluno: String(r.usuario || '').trim().toLowerCase(),
        aluno: String(r.aluno || '').trim(),
        turma: String(r.turma || '').trim(),
        origem: String(r.origem || 'manual').trim().toLowerCase(),
        respostas: r.respostas && typeof r.respostas === 'object' ? { ...r.respostas } : {},
        criado_em: String(r.criadoEm || new Date().toISOString())
      };
    });

    return {
      titulo_simulado: limparTituloSimulado(estado && estado.tituloSimulado),
      disciplina: (questoesBaseLimpas[0] && questoesBaseLimpas[0].disciplina) || 'MT',
      questoes_base: questoesBaseLimpas,
      registros: registrosLimpos,
      atualizar_painel: Boolean(atualizarPainel)
    };
  }

  function marcarRegistrosSincronizados(estado, idsSincronizados) {
    const setIds = new Set((idsSincronizados || []).map((id) => String(id)));
    if (!estado || !Array.isArray(estado.registros) || !setIds.size) return estado;
    estado.registros = estado.registros.map((r) =>
      setIds.has(String(r.id)) ? { ...r, sincronizadoPlanilha: true } : r
    );
    return estado;
  }

  function mesclarRegistrosDaPlanilha(estadoLocal, dadosPlanilha) {
    const baseLocal = Array.isArray(estadoLocal && estadoLocal.questoesBase) ? estadoLocal.questoesBase : [];
    const baseRemota = Array.isArray(dadosPlanilha && dadosPlanilha.questoes_base) ? dadosPlanilha.questoes_base : [];
    const regsLocais = Array.isArray(estadoLocal && estadoLocal.registros) ? estadoLocal.registros : [];
    const regsRemotos = Array.isArray(dadosPlanilha && dadosPlanilha.registros) ? dadosPlanilha.registros : [];

    const porId = new Map();
    regsRemotos.forEach((r) => {
      if (!r || !r.id) return;
      porId.set(String(r.id), { ...r, sincronizadoPlanilha: true });
    });
    regsLocais.forEach((r) => {
      if (!r || !r.id) return;
      const key = String(r.id);
      if (!porId.has(key)) {
        porId.set(key, { ...r });
      }
    });

    return {
      tituloSimulado: limparTituloSimulado((dadosPlanilha && dadosPlanilha.titulo_simulado) || (estadoLocal && estadoLocal.tituloSimulado)),
      questoesBase: baseLocal.length ? baseLocal : baseRemota,
      registros: [...porId.values()]
    };
  }

  return {
    STORAGE_KEY_DESEMPENHO,
    codigoQuestao,
    normalizarDisciplinaSigla,
    criarBaseQuestoesDoSimulado,
    avaliarResposta,
    parseCsvRespostas,
    gerarModeloCsv,
    gerarDadosExemploLocal,
    calcularEstatisticasDesempenho,
    filtrarVisaoParaPerfil,
    contarRegistrosPendentes,
    prepararPayloadPlanilha,
    marcarRegistrosSincronizados,
    mesclarRegistrosDaPlanilha,
    carregarEstadoLocal,
    salvarEstadoLocal
  };
});
