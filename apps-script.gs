/**
 * Banco_Simulados_SAEB_SAEPE - Google Apps Script (Web App + Planilha + Google Drive)
 *
 * Responsabilidades:
 * 1. Criar e manter as 6 abas obrigatórias:
 *    - Fontes
 *    - Fontes_Descobertas
 *    - Descritores
 *    - Questoes
 *    - Simulados_Gerados
 *    - Log_Execucoes
 * 2. Proteger todas as rotas HTTP (doGet/doPost) via API_TOKEN em Script Properties.
 * 3. Garantir Camada 4 de deduplicação com LockService (idempotência):
 *    - Não grava questão duplicada por hash_canonico;
 *    - Registra fonte extra em "fontes_associadas";
 *    - Contabiliza bloqueios em "Log_Execucoes".
 * 4. Integrar pasta "Entrada_PDFs" do Google Drive, upload de recortes PNG e simulados gerados.
 */

var NOME_PLANILHA_PADRAO = 'Banco_Simulados_SAEB_SAEPE';
var NOME_PASTA_RAIZ = 'Banco_Simulados_SAEB_SAEPE_Arquivos';
var NOME_PASTA_ENTRADA = 'Entrada_PDFs';
var NOME_PASTA_PROCESSADOS = 'Processados';
var NOME_PASTA_RECORTES = 'Recortes_PNG';
var NOME_PASTA_SIMULADOS = 'Simulados_Saida';
var LOCK_TIMEOUT_MS = 30000;

var ABAS_SCHEMA = {
  Fontes: [
    'id_fonte',
    'nome',
    'url',
    'tipo',
    'sistema',
    'disciplinas',
    'anos',
    'ativa',
    'aprovacao_automatica',
    'sha256_ultimo_pdf',
    'ultima_verificacao',
    'ultima_coleta'
  ],
  Fontes_Descobertas: [
    'id_descoberta',
    'url',
    'dominio',
    'titulo',
    'origem_descoberta',
    'tipo_conteudo',
    'eh_pdf_direto',
    'sistema_sugerido',
    'disciplina_sugerida',
    'ano_sugerido',
    'status',
    'motivo_status',
    'sha256_arquivo',
    'data_descoberta',
    'data_atualizacao',
    'revisado_por'
  ],
  Descritores: [
    'codigo',
    'codigo_curto',
    'disciplina',
    'etapa',
    'sistema',
    'tema',
    'descricao',
    'total_questoes_aprovadas',
    'ultima_atualizacao'
  ],
  Questoes: [
    'id_questao',
    'sistema',
    'disciplina',
    'ano_etapa',
    'descritor',
    'enunciado',
    'alt_a',
    'alt_b',
    'alt_c',
    'alt_d',
    'alt_e',
    'gabarito',
    'tem_imagem',
    'url_imagem',
    'dhash_imagem',
    'phash_imagem',
    'hash_canonico',
    'assinatura_matematica',
    'texto_normalizado',
    'status_revisao',
    'fonte_principal',
    'fontes_associadas',
    'sha256_pdf_origem',
    'pagina_pdf',
    'data_importacao',
    'data_revisao',
    'revisado_por',
    'observacoes'
  ],
  Simulados_Gerados: [
    'id_simulado',
    'titulo',
    'disciplina',
    'ano_etapa',
    'sistema',
    'descritores_json',
    'quantidade_questoes',
    'formatos',
    'atualizacao_automatica',
    'fingerprint_questoes',
    'ids_questoes_json',
    'url_pdf_aluno',
    'url_pdf_professor',
    'url_docx',
    'url_pptx',
    'data_criacao',
    'ultima_geracao',
    'status'
  ],
  Log_Execucoes: [
    'id_execucao',
    'data_hora',
    'origem',
    'links_descobertos',
    'links_autoaprovados',
    'pdfs_processados',
    'pdfs_duplicados_c1',
    'questoes_novas',
    'duplicatas_bloqueadas_c2_c3',
    'duplicatas_bloqueadas_c4',
    'simulados_regenerados',
    'erros',
    'detalhes_json'
  ]
};

/**
 * Execute esta função UMA VEZ no editor do Apps Script para criar as 6 abas,
 * aplicar formatação básica e criar as pastas no Google Drive.
 */
function setupPlanilha() {
  var ss = obterPlanilha_();
  var nomesAbas = Object.keys(ABAS_SCHEMA);

  nomesAbas.forEach(function (nomeAba) {
    var sheet = ss.getSheetByName(nomeAba);
    var cabecalhos = ABAS_SCHEMA[nomeAba];
    if (!sheet) {
      sheet = ss.insertSheet(nomeAba);
    }
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, cabecalhos.length).setValues([cabecalhos]);
      sheet.setFrozenRows(1);
      var headerRange = sheet.getRange(1, 1, 1, cabecalhos.length);
      headerRange.setFontWeight('bold');
      headerRange.setBackground('#1e3a8a');
      headerRange.setFontColor('#ffffff');
    }
  });

  // Remove aba padrão vazia "Página1" / "Sheet1" se existir e estiver vazia
  ['Página1', 'Sheet1'].forEach(function (padrao) {
    var s = ss.getSheetByName(padrao);
    if (s && s.getLastRow() === 0 && ss.getSheets().length > nomesAbas.length) {
      ss.deleteSheet(s);
    }
  });

  var pastas = garantirPastasDrive_();
  Logger.log('Planilha configurada com sucesso: ' + ss.getUrl());
  Logger.log('Pasta Entrada_PDFs ID: ' + pastas.entrada.getId());
  Logger.log('Pasta Recortes_PNG ID: ' + pastas.recortes.getId());
  Logger.log('Pasta Simulados_Saida ID: ' + pastas.simulados.getId());

  return {
    spreadsheet_url: ss.getUrl(),
    spreadsheet_id: ss.getId(),
    entrada_pdfs_folder_id: pastas.entrada.getId(),
    recortes_folder_id: pastas.recortes.getId(),
    simulados_folder_id: pastas.simulados.getId()
  };
}

/**
 * Define o token de API nas Script Properties (rode manualmente no editor ou
 * configure API_TOKEN diretamente em Configurações do Projeto > Propriedades do Script).
 */
function configurarTokenAPI(novoToken) {
  if (!novoToken || String(novoToken).trim().length < 16) {
    throw new Error('Informe um token seguro com pelo menos 16 caracteres.');
  }
  PropertiesService.getScriptProperties().setProperty('API_TOKEN', String(novoToken).trim());
  Logger.log('API_TOKEN salvo com sucesso em Script Properties.');
}

function obterPlanilha_() {
  var props = PropertiesService.getScriptProperties();
  var ssId = props.getProperty('SPREADSHEET_ID');
  if (ssId) {
    return SpreadsheetApp.openById(ssId);
  }
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) {
    props.setProperty('SPREADSHEET_ID', active.getId());
    return active;
  }
  var criada = SpreadsheetApp.create(NOME_PLANILHA_PADRAO);
  props.setProperty('SPREADSHEET_ID', criada.getId());
  return criada;
}

function garantirPasta_(pai, nome) {
  var it = pai ? pai.getFoldersByName(nome) : DriveApp.getFoldersByName(nome);
  if (it.hasNext()) {
    return it.next();
  }
  return pai ? pai.createFolder(nome) : DriveApp.createFolder(nome);
}

function garantirPastasDrive_() {
  var props = PropertiesService.getScriptProperties();
  var raizId = props.getProperty('DRIVE_ROOT_FOLDER_ID');
  var raiz = raizId ? DriveApp.getFolderById(raizId) : garantirPasta_(null, NOME_PASTA_RAIZ);
  props.setProperty('DRIVE_ROOT_FOLDER_ID', raiz.getId());

  var entrada = garantirPasta_(raiz, NOME_PASTA_ENTRADA);
  var processados = garantirPasta_(entrada, NOME_PASTA_PROCESSADOS);
  var recortes = garantirPasta_(raiz, NOME_PASTA_RECORTES);
  var simulados = garantirPasta_(raiz, NOME_PASTA_SIMULADOS);

  props.setProperty('ENTRADA_PDFS_FOLDER_ID', entrada.getId());
  props.setProperty('RECORTES_PNG_FOLDER_ID', recortes.getId());
  props.setProperty('SIMULADOS_FOLDER_ID', simulados.getId());

  return {
    raiz: raiz,
    entrada: entrada,
    processados: processados,
    recortes: recortes,
    simulados: simulados
  };
}

function agoraISO_() {
  return Utilities.formatDate(new Date(), 'America/Sao_Paulo', "yyyy-MM-dd'T'HH:mm:ssXXX");
}

function respostaJSON_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function validarToken_(tokenRecebido) {
  var esperado = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (!esperado) {
    return {
      ok: false,
      erro: 'API_TOKEN não configurado em Script Properties do Apps Script.'
    };
  }
  if (!tokenRecebido || String(tokenRecebido).trim() !== String(esperado).trim()) {
    return { ok: false, erro: 'Token inválido ou ausente.' };
  }
  return { ok: true };
}

function obterAba_(nomeAba) {
  var ss = obterPlanilha_();
  var sheet = ss.getSheetByName(nomeAba);
  if (!sheet) {
    setupPlanilha();
    sheet = ss.getSheetByName(nomeAba);
  }
  return sheet;
}

function lerAbaComoObjetos_(nomeAba) {
  var sheet = obterAba_(nomeAba);
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2 || lastCol < 1) {
    return [];
  }
  var valores = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var cabecalhos = valores[0];
  var linhas = [];
  for (var r = 1; r < valores.length; r++) {
    var obj = { _row: r + 1 };
    var vazio = true;
    for (var c = 0; c < cabecalhos.length; c++) {
      var val = valores[r][c];
      if (val !== '' && val !== null && val !== undefined) {
        vazio = false;
      }
      obj[cabecalhos[c]] = val;
    }
    if (!vazio) {
      linhas.push(obj);
    }
  }
  return linhas;
}

function objetoParaLinha_(nomeAba, obj) {
  var cols = ABAS_SCHEMA[nomeAba];
  return cols.map(function (col) {
    var v = obj[col];
    return v === undefined || v === null ? '' : v;
  });
}

function executarComLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/**
 * HTTP GET: consultas de leitura (usado pelo Python e pelo PWA).
 */
function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var auth = validarToken_(params.token);
    if (!auth.ok) {
      return respostaJSON_({ ok: false, error: auth.erro });
    }

    var action = params.action || 'ping';

    switch (action) {
      case 'ping':
        return respostaJSON_({
          ok: true,
          projeto: NOME_PLANILHA_PADRAO,
          timestamp: agoraISO_()
        });

      case 'bootstrap_pwa':
        return respostaJSON_({
          ok: true,
          descritores: lerAbaComoObjetos_('Descritores'),
          questoes: lerAbaComoObjetos_('Questoes'),
          fontes_descobertas: lerAbaComoObjetos_('Fontes_Descobertas'),
          fontes: lerAbaComoObjetos_('Fontes'),
          simulados: lerAbaComoObjetos_('Simulados_Gerados'),
          logs: lerAbaComoObjetos_('Log_Execucoes').slice(-30).reverse()
        });

      case 'listar_questoes':
        return respostaJSON_({
          ok: true,
          questoes: filtrarQuestoes_(lerAbaComoObjetos_('Questoes'), params)
        });

      case 'listar_fontes':
        return respostaJSON_({
          ok: true,
          fontes: lerAbaComoObjetos_('Fontes')
        });

      case 'listar_fontes_descobertas':
        return respostaJSON_({
          ok: true,
          fontes_descobertas: filtrarFontesDescobertas_(lerAbaComoObjetos_('Fontes_Descobertas'), params)
        });

      case 'listar_descritores':
        return respostaJSON_({
          ok: true,
          descritores: lerAbaComoObjetos_('Descritores')
        });

      case 'listar_simulados':
        return respostaJSON_({
          ok: true,
          simulados: lerAbaComoObjetos_('Simulados_Gerados')
        });

      case 'listar_hashes_existentes':
        return respostaJSON_(obterIndiceDeduplicacao_());

      case 'listar_entrada_pdfs':
        return respostaJSON_(listarEntradaPdfsDrive_());

      case 'baixar_arquivo_drive':
        return respostaJSON_(baixarArquivoDriveBase64_(params.file_id));

      case 'imagem':
        return respostaJSON_(obterImagemDriveBase64_(params.id || params.file_id));

      default:
        return respostaJSON_({ ok: false, error: 'Ação GET desconhecida: ' + action });
    }
  } catch (err) {
    return respostaJSON_({ ok: false, error: String(err), stack: err && err.stack ? String(err.stack) : '' });
  }
}

/**
 * HTTP POST: mutações protegidas por LockService (deduplicação Camada 4 + aprovação PWA + uploads).
 */
function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);
    var token = payload.token || (e && e.parameter ? e.parameter.token : '');
    var auth = validarToken_(token);
    if (!auth.ok) {
      return respostaJSON_({ ok: false, error: auth.erro });
    }

    var action = payload.action || (e && e.parameter ? e.parameter.action : '');

    switch (action) {
      case 'upsert_questoes':
        return respostaJSON_(executarComLock_(function () {
          return upsertQuestoesComDeduplicacao_(payload.questoes || [], payload.origem || 'pipeline');
        }));

      case 'upsert_fontes_descobertas':
        return respostaJSON_(executarComLock_(function () {
          return upsertFontesDescobertas_(payload.fontes || []);
        }));

      case 'atualizar_status_questao':
        return respostaJSON_(executarComLock_(function () {
          return atualizarStatusQuestao_(payload);
        }));

      case 'atualizar_status_fonte':
        return respostaJSON_(executarComLock_(function () {
          return atualizarStatusFonteDescoberta_(payload);
        }));

      case 'sincronizar_descritores':
        return respostaJSON_(executarComLock_(function () {
          return sincronizarDescritores_(payload.descritores || []);
        }));

      case 'registrar_simulado':
        return respostaJSON_(executarComLock_(function () {
          return registrarOuAtualizarSimulado_(payload.simulado || {});
        }));

      case 'registrar_log':
        return respostaJSON_(executarComLock_(function () {
          return registrarLogExecucao_(payload.log || {});
        }));

      case 'marcar_fonte_processada':
        return respostaJSON_(executarComLock_(function () {
          return marcarFonteProcessada_(payload);
        }));

      case 'mover_pdf_processado':
        return respostaJSON_(moverPdfDriveProcessado_(payload.file_id));

      case 'upload_recorte_png':
        return respostaJSON_(uploadArquivoDrive_(payload.nome_arquivo, payload.conteudo_base64, 'image/png', 'recortes'));

      case 'upload_simulado':
        return respostaJSON_(uploadArquivoDrive_(payload.nome_arquivo, payload.conteudo_base64, payload.mime_type || 'application/octet-stream', 'simulados'));

      default:
        return respostaJSON_({ ok: false, error: 'Ação POST desconhecida: ' + action });
    }
  } catch (err) {
    return respostaJSON_({ ok: false, error: String(err), stack: err && err.stack ? String(err.stack) : '' });
  }
}

/**
 * Camada 4 de Deduplicação (LockService):
 * - Verifica hash_canonico contra todas as questões existentes;
 * - Se já existe: NÃO grava duplicata, anexa a nova fonte em "fontes_associadas"
 *   (sem repetir) e contabiliza em duplicatas_bloqueadas_c4;
 * - Se não existe: grava com status_revisao = "Pendente Revisão" (ou valor informado).
 */
function upsertQuestoesComDeduplicacao_(questoes, origem) {
  var sheet = obterAba_('Questoes');
  var cols = ABAS_SCHEMA.Questoes;
  var existentes = lerAbaComoObjetos_('Questoes');

  var mapaPorHash = {};
  existentes.forEach(function (q) {
    var h = String(q.hash_canonico || '').trim();
    if (h) {
      mapaPorHash[h] = q;
    }
  });

  var idxFontesAssoc = cols.indexOf('fontes_associadas') + 1;
  var novasLinhas = [];
  var inseridas = 0;
  var duplicatasBloqueadas = 0;
  var idsInseridos = [];
  var idsDuplicados = [];
  var agora = agoraISO_();

  questoes.forEach(function (q) {
    var hashCanonico = String(q.hash_canonico || '').trim();
    if (!hashCanonico) {
      return;
    }
    var fonteNova = String(q.fonte_principal || q.fonte || '').trim();

    if (mapaPorHash[hashCanonico]) {
      duplicatasBloqueadas++;
      var existente = mapaPorHash[hashCanonico];
      idsDuplicados.push(existente.id_questao);

      if (fonteNova) {
        var atuais = String(existente.fontes_associadas || existente.fonte_principal || '')
          .split(';')
          .map(function (s) { return s.trim(); })
          .filter(Boolean);

        if (atuais.indexOf(fonteNova) === -1) {
          atuais.push(fonteNova);
          var novoValorFontes = atuais.join('; ');
          existente.fontes_associadas = novoValorFontes;
          if (existente._row) {
            sheet.getRange(existente._row, idxFontesAssoc).setValue(novoValorFontes);
          }
        }
      }
      return;
    }

    var idQuestao = q.id_questao || ('Q-' + Utilities.getUuid().slice(0, 8).toUpperCase());
    var registro = {
      id_questao: idQuestao,
      sistema: q.sistema || 'SAEB',
      disciplina: q.disciplina || '',
      ano_etapa: q.ano_etapa || '',
      descritor: q.descritor || '',
      enunciado: q.enunciado || '',
      alt_a: q.alt_a || '',
      alt_b: q.alt_b || '',
      alt_c: q.alt_c || '',
      alt_d: q.alt_d || '',
      alt_e: q.alt_e || '',
      gabarito: q.gabarito || '',
      tem_imagem: q.tem_imagem ? 'SIM' : 'NAO',
      url_imagem: q.url_imagem || '',
      dhash_imagem: q.dhash_imagem || '',
      phash_imagem: q.phash_imagem || '',
      hash_canonico: hashCanonico,
      assinatura_matematica: q.assinatura_matematica || '',
      texto_normalizado: q.texto_normalizado || '',
      status_revisao: q.status_revisao || 'Pendente Revisão',
      fonte_principal: fonteNova,
      fontes_associadas: q.fontes_associadas || fonteNova,
      sha256_pdf_origem: q.sha256_pdf_origem || '',
      pagina_pdf: q.pagina_pdf || '',
      data_importacao: q.data_importacao || agora,
      data_revisao: '',
      revisado_por: '',
      observacoes: q.observacoes || ''
    };

    novasLinhas.push(objetoParaLinha_('Questoes', registro));
    mapaPorHash[hashCanonico] = registro;
    idsInseridos.push(idQuestao);
    inseridas++;
  });

  if (novasLinhas.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, novasLinhas.length, cols.length).setValues(novasLinhas);
  }

  // Contabiliza bloqueio imediato em Log_Execucoes quando chamado isoladamente com duplicatas
  if (duplicatasBloqueadas > 0 && origem === 'insercao_direta') {
    registrarLogExecucao_({
      origem: 'dedupe_camada4',
      questoes_novas: inseridas,
      duplicatas_bloqueadas_c4: duplicatasBloqueadas,
      detalhes_json: JSON.stringify({ ids_duplicados: idsDuplicados })
    });
  }

  return {
    ok: true,
    inseridas: inseridas,
    duplicatas_bloqueadas_c4: duplicatasBloqueadas,
    ids_inseridos: idsInseridos,
    ids_duplicados: idsDuplicados
  };
}

function upsertFontesDescobertas_(fontes) {
  var sheet = obterAba_('Fontes_Descobertas');
  var cols = ABAS_SCHEMA.Fontes_Descobertas;
  var existentes = lerAbaComoObjetos_('Fontes_Descobertas');
  var urlsExistentes = {};
  existentes.forEach(function (f) {
    var u = String(f.url || '').trim();
    if (u) urlsExistentes[u] = f;
  });

  var novas = [];
  var adicionadas = 0;
  var autoAprovadas = 0;
  var ignoradas = 0;
  var agora = agoraISO_();

  fontes.forEach(function (f) {
    var url = String(f.url || '').trim();
    if (!url || urlsExistentes[url]) {
      ignoradas++;
      return;
    }
    var status = f.status || 'Aguardando Aprovação';
    if (status === 'Aprovada') {
      autoAprovadas++;
    }
    var reg = {
      id_descoberta: f.id_descoberta || ('DSC-' + Utilities.getUuid().slice(0, 8).toUpperCase()),
      url: url,
      dominio: f.dominio || '',
      titulo: f.titulo || '',
      origem_descoberta: f.origem_descoberta || 'sitemap',
      tipo_conteudo: f.tipo_conteudo || '',
      eh_pdf_direto: f.eh_pdf_direto ? 'SIM' : 'NAO',
      sistema_sugerido: f.sistema_sugerido || '',
      disciplina_sugerida: f.disciplina_sugerida || '',
      ano_sugerido: f.ano_sugerido || '',
      status: status,
      motivo_status: f.motivo_status || '',
      sha256_arquivo: f.sha256_arquivo || '',
      data_descoberta: f.data_descoberta || agora,
      data_atualizacao: agora,
      revisado_por: status === 'Aprovada' ? 'auto_whitelist' : ''
    };
    novas.push(objetoParaLinha_('Fontes_Descobertas', reg));
    urlsExistentes[url] = reg;
    adicionadas++;
  });

  if (novas.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, novas.length, cols.length).setValues(novas);
  }

  return {
    ok: true,
    adicionadas: adicionadas,
    auto_aprovadas: autoAprovadas,
    ignoradas_existentes: ignoradas
  };
}

function atualizarStatusQuestao_(payload) {
  var idQuestao = String(payload.id_questao || '').trim();
  if (!idQuestao) {
    return { ok: false, error: 'id_questao é obrigatório.' };
  }
  var sheet = obterAba_('Questoes');
  var cols = ABAS_SCHEMA.Questoes;
  var todas = lerAbaComoObjetos_('Questoes');
  var alvo = null;
  for (var i = 0; i < todas.length; i++) {
    if (String(todas[i].id_questao) === idQuestao) {
      alvo = todas[i];
      break;
    }
  }
  if (!alvo) {
    return { ok: false, error: 'Questão não encontrada: ' + idQuestao };
  }

  var editaveis = [
    'status_revisao', 'disciplina', 'ano_etapa', 'descritor', 'sistema',
    'enunciado', 'alt_a', 'alt_b', 'alt_c', 'alt_d', 'alt_e', 'gabarito',
    'revisado_por', 'observacoes'
  ];
  editaveis.forEach(function (campo) {
    if (payload[campo] !== undefined) {
      var colIdx = cols.indexOf(campo) + 1;
      if (colIdx > 0) {
        sheet.getRange(alvo._row, colIdx).setValue(payload[campo]);
      }
    }
  });

  var idxDataRev = cols.indexOf('data_revisao') + 1;
  sheet.getRange(alvo._row, idxDataRev).setValue(agoraISO_());
  recalcularContagemDescritores_();

  return { ok: true, id_questao: idQuestao, status_revisao: payload.status_revisao || alvo.status_revisao };
}

function atualizarStatusFonteDescoberta_(payload) {
  var idDescoberta = String(payload.id_descoberta || '').trim();
  if (!idDescoberta) {
    return { ok: false, error: 'id_descoberta é obrigatório.' };
  }
  var sheet = obterAba_('Fontes_Descobertas');
  var cols = ABAS_SCHEMA.Fontes_Descobertas;
  var todas = lerAbaComoObjetos_('Fontes_Descobertas');
  var alvo = null;
  for (var i = 0; i < todas.length; i++) {
    if (String(todas[i].id_descoberta) === idDescoberta) {
      alvo = todas[i];
      break;
    }
  }
  if (!alvo) {
    return { ok: false, error: 'Fonte descoberta não encontrada: ' + idDescoberta };
  }

  if (payload.status !== undefined) {
    sheet.getRange(alvo._row, cols.indexOf('status') + 1).setValue(payload.status);
  }
  if (payload.motivo_status !== undefined) {
    sheet.getRange(alvo._row, cols.indexOf('motivo_status') + 1).setValue(payload.motivo_status);
  }
  if (payload.revisado_por !== undefined) {
    sheet.getRange(alvo._row, cols.indexOf('revisado_por') + 1).setValue(payload.revisado_por);
  }
  sheet.getRange(alvo._row, cols.indexOf('data_atualizacao') + 1).setValue(agoraISO_());

  return { ok: true, id_descoberta: idDescoberta, status: payload.status || alvo.status };
}

function marcarFonteProcessada_(payload) {
  var idDescoberta = String(payload.id_descoberta || '').trim();
  var sha = String(payload.sha256_arquivo || '').trim();
  var status = payload.status || 'Processada';
  var sheet = obterAba_('Fontes_Descobertas');
  var cols = ABAS_SCHEMA.Fontes_Descobertas;
  var todas = lerAbaComoObjetos_('Fontes_Descobertas');
  for (var i = 0; i < todas.length; i++) {
    if (String(todas[i].id_descoberta) === idDescoberta || (payload.url && String(todas[i].url) === String(payload.url))) {
      sheet.getRange(todas[i]._row, cols.indexOf('status') + 1).setValue(status);
      if (sha) {
        sheet.getRange(todas[i]._row, cols.indexOf('sha256_arquivo') + 1).setValue(sha);
      }
      sheet.getRange(todas[i]._row, cols.indexOf('data_atualizacao') + 1).setValue(agoraISO_());
      return { ok: true };
    }
  }
  return { ok: false, error: 'Fonte não localizada.' };
}

function sincronizarDescritores_(descritores) {
  var sheet = obterAba_('Descritores');
  var cols = ABAS_SCHEMA.Descritores;
  var existentes = lerAbaComoObjetos_('Descritores');
  var mapa = {};
  existentes.forEach(function (d) {
    mapa[String(d.codigo)] = d;
  });

  var agora = agoraISO_();
  var novas = [];
  descritores.forEach(function (d) {
    var codigo = String(d.codigo || '').trim();
    if (!codigo || mapa[codigo]) return;
    novas.push(objetoParaLinha_('Descritores', {
      codigo: codigo,
      codigo_curto: d.codigo_curto || '',
      disciplina: d.disciplina || '',
      etapa: d.etapa || '',
      sistema: d.sistema || 'SAEB/SAEPE',
      tema: d.tema || '',
      descricao: d.descricao || '',
      total_questoes_aprovadas: 0,
      ultima_atualizacao: agora
    }));
  });

  if (novas.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, novas.length, cols.length).setValues(novas);
  }
  recalcularContagemDescritores_();
  return { ok: true, adicionados: novas.length };
}

function recalcularContagemDescritores_() {
  var questoes = lerAbaComoObjetos_('Questoes');
  var contagem = {};
  questoes.forEach(function (q) {
    if (String(q.status_revisao) === 'Aprovada' && q.descritor) {
      var k = String(q.descritor).trim();
      contagem[k] = (contagem[k] || 0) + 1;
    }
  });
  var sheet = obterAba_('Descritores');
  var cols = ABAS_SCHEMA.Descritores;
  var descritores = lerAbaComoObjetos_('Descritores');
  var idxTotal = cols.indexOf('total_questoes_aprovadas') + 1;
  var idxAtu = cols.indexOf('ultima_atualizacao') + 1;
  var agora = agoraISO_();

  descritores.forEach(function (d) {
    var total = contagem[String(d.codigo)] || contagem[String(d.codigo_curto)] || 0;
    sheet.getRange(d._row, idxTotal).setValue(total);
    sheet.getRange(d._row, idxAtu).setValue(agora);
  });
}

function registrarOuAtualizarSimulado_(sim) {
  var sheet = obterAba_('Simulados_Gerados');
  var cols = ABAS_SCHEMA.Simulados_Gerados;
  var existentes = lerAbaComoObjetos_('Simulados_Gerados');
  var agora = agoraISO_();

  var idSim = sim.id_simulado || ('SIM-' + Utilities.getUuid().slice(0, 8).toUpperCase());
  var alvo = null;
  for (var i = 0; i < existentes.length; i++) {
    if (String(existentes[i].id_simulado) === String(idSim)) {
      alvo = existentes[i];
      break;
    }
  }

  var registro = {
    id_simulado: idSim,
    titulo: sim.titulo || 'Simulado SAEB/SAEPE',
    disciplina: sim.disciplina || '',
    ano_etapa: sim.ano_etapa || '',
    sistema: sim.sistema || 'SAEB/SAEPE',
    descritores_json: typeof sim.descritores_json === 'string' ? sim.descritores_json : JSON.stringify(sim.descritores || []),
    quantidade_questoes: sim.quantidade_questoes || 0,
    formatos: sim.formatos || 'PDF,DOCX,PPTX',
    atualizacao_automatica: sim.atualizacao_automatica || 'NAO',
    fingerprint_questoes: sim.fingerprint_questoes || '',
    ids_questoes_json: typeof sim.ids_questoes_json === 'string' ? sim.ids_questoes_json : JSON.stringify(sim.ids_questoes || []),
    url_pdf_aluno: sim.url_pdf_aluno || '',
    url_pdf_professor: sim.url_pdf_professor || '',
    url_docx: sim.url_docx || '',
    url_pptx: sim.url_pptx || '',
    data_criacao: alvo ? (alvo.data_criacao || agora) : agora,
    ultima_geracao: agora,
    status: sim.status || 'Concluído'
  };

  var linha = objetoParaLinha_('Simulados_Gerados', registro);
  if (alvo) {
    sheet.getRange(alvo._row, 1, 1, cols.length).setValues([linha]);
  } else {
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, cols.length).setValues([linha]);
  }
  return { ok: true, id_simulado: idSim };
}

function registrarLogExecucao_(log) {
  var sheet = obterAba_('Log_Execucoes');
  var cols = ABAS_SCHEMA.Log_Execucoes;
  var reg = {
    id_execucao: log.id_execucao || ('EXEC-' + Utilities.getUuid().slice(0, 8).toUpperCase()),
    data_hora: log.data_hora || agoraISO_(),
    origem: log.origem || 'cron_semanal',
    links_descobertos: Number(log.links_descobertos || 0),
    links_autoaprovados: Number(log.links_autoaprovados || 0),
    pdfs_processados: Number(log.pdfs_processados || 0),
    pdfs_duplicados_c1: Number(log.pdfs_duplicados_c1 || 0),
    questoes_novas: Number(log.questoes_novas || 0),
    duplicatas_bloqueadas_c2_c3: Number(log.duplicatas_bloqueadas_c2_c3 || 0),
    duplicatas_bloqueadas_c4: Number(log.duplicatas_bloqueadas_c4 || 0),
    simulados_regenerados: Number(log.simulados_regenerados || 0),
    erros: Number(log.erros || 0),
    detalhes_json: typeof log.detalhes_json === 'string' ? log.detalhes_json : JSON.stringify(log.detalhes || {})
  };
  sheet.getRange(sheet.getLastRow() + 1, 1, 1, cols.length).setValues([objetoParaLinha_('Log_Execucoes', reg)]);
  return { ok: true, id_execucao: reg.id_execucao };
}

function obterIndiceDeduplicacao_() {
  var questoes = lerAbaComoObjetos_('Questoes');
  var fontesDesc = lerAbaComoObjetos_('Fontes_Descobertas');
  var hashesPdf = {};

  fontesDesc.forEach(function (f) {
    if (f.sha256_arquivo) hashesPdf[String(f.sha256_arquivo)] = true;
  });
  questoes.forEach(function (q) {
    if (q.sha256_pdf_origem) hashesPdf[String(q.sha256_pdf_origem)] = true;
  });

  var resumoQuestoes = questoes.map(function (q) {
    return {
      id_questao: q.id_questao,
      hash_canonico: q.hash_canonico,
      assinatura_matematica: q.assinatura_matematica,
      texto_normalizado: q.texto_normalizado,
      tem_imagem: String(q.tem_imagem).toUpperCase() === 'SIM',
      dhash_imagem: q.dhash_imagem,
      phash_imagem: q.phash_imagem
    };
  });

  return {
    ok: true,
    hashes_pdf: Object.keys(hashesPdf),
    questoes_indice: resumoQuestoes
  };
}

function filtrarQuestoes_(questoes, params) {
  return questoes.filter(function (q) {
    if (params.disciplina && String(q.disciplina) !== String(params.disciplina)) return false;
    if (params.ano_etapa && String(q.ano_etapa) !== String(params.ano_etapa)) return false;
    if (params.descritor && String(q.descritor) !== String(params.descritor)) return false;
    if (params.status_revisao && String(q.status_revisao) !== String(params.status_revisao)) return false;
    if (params.sistema && String(q.sistema) !== String(params.sistema)) return false;
    return true;
  });
}

function filtrarFontesDescobertas_(fontes, params) {
  return fontes.filter(function (f) {
    if (params.status && String(f.status) !== String(params.status)) return false;
    return true;
  });
}

/**
 * Integração com a pasta "Entrada_PDFs" no Google Drive (leitura manual de PDFs).
 */
function listarEntradaPdfsDrive_() {
  var pastas = garantirPastasDrive_();
  var files = pastas.entrada.getFilesByType(MimeType.PDF);
  var lista = [];
  while (files.hasNext()) {
    var f = files.next();
    lista.push({
      file_id: f.getId(),
      nome: f.getName(),
      tamanho_bytes: f.getSize(),
      ultima_modificacao: f.getLastUpdated().toISOString(),
      url: f.getUrl()
    });
  }
  return { ok: true, arquivos: lista };
}

function baixarArquivoDriveBase64_(fileId) {
  if (!fileId) return { ok: false, error: 'file_id é obrigatório.' };
  var file = DriveApp.getFileById(fileId);
  var bytes = file.getBlob().getBytes();
  return {
    ok: true,
    file_id: fileId,
    nome: file.getName(),
    conteudo_base64: Utilities.base64Encode(bytes)
  };
}

function detectarMimePorMagicBytes_(bytes) {
  if (!bytes || bytes.length < 4) return null;
  var b = function (i) { return bytes[i] & 0xFF; };

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes.length >= 8 &&
      b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4E && b(3) === 0x47 &&
      b(4) === 0x0D && b(5) === 0x0A && b(6) === 0x1A && b(7) === 0x0A) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (b(0) === 0xFF && b(1) === 0xD8 && b(2) === 0xFF) {
    return 'image/jpeg';
  }
  // GIF: 47 49 46 38 (GIF8)
  if (b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x38) {
    return 'image/gif';
  }
  // WEBP: RIFF....WEBP
  if (bytes.length >= 12 &&
      b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 &&
      b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50) {
    return 'image/webp';
  }
  return null;
}

/**
 * Proxy autenticado de imagem para o PWA: valida ID do Drive, MIME type e
 * magic bytes antes de retornar base64/JSON (sem tornar a pasta pública).
 */
function obterImagemDriveBase64_(fileId) {
  var id = String(fileId || '').trim();
  if (!id || !/^[a-zA-Z0-9_-]{10,}$/.test(id)) {
    return { ok: false, error: 'Parâmetro id de arquivo do Drive inválido ou ausente.' };
  }

  var MAX_BYTES = 5 * 1024 * 1024; // 5 MB
  var MIMES_PERMITIDOS = {
    'image/png': true,
    'image/jpeg': true,
    'image/jpg': true,
    'image/gif': true,
    'image/webp': true,
    'application/octet-stream': true
  };

  var file;
  try {
    file = DriveApp.getFileById(id);
  } catch (e) {
    return { ok: false, error: 'Imagem não encontrada ou sem permissão no Drive.' };
  }

  if (file.isTrashed()) {
    return { ok: false, error: 'O arquivo informado está na lixeira do Drive.' };
  }

  var blob = file.getBlob();
  var mimeInformado = String(blob.getContentType() || file.getMimeType() || '')
    .toLowerCase()
    .split(';')[0]
    .trim();

  if (!MIMES_PERMITIDOS[mimeInformado]) {
    return { ok: false, error: 'Arquivo não é uma imagem permitida (' + (mimeInformado || 'desconhecido') + ').' };
  }

  var bytes = blob.getBytes();
  if (!bytes || bytes.length === 0) {
    return { ok: false, error: 'Arquivo de imagem vazio.' };
  }
  if (bytes.length > MAX_BYTES) {
    return { ok: false, error: 'Imagem excede o limite de 5 MB para proxy.' };
  }

  var mimeDetectado = detectarMimePorMagicBytes_(bytes);
  if (!mimeDetectado) {
    return { ok: false, error: 'Conteúdo do arquivo não corresponde a uma imagem válida (PNG/JPEG/GIF/WEBP).' };
  }

  var base64 = Utilities.base64Encode(bytes);
  return {
    ok: true,
    id: id,
    file_id: id,
    nome: file.getName(),
    mime_type: mimeDetectado,
    tamanho_bytes: bytes.length,
    conteudo_base64: base64,
    data_url: 'data:' + mimeDetectado + ';base64,' + base64
  };
}

function moverPdfDriveProcessado_(fileId) {
  if (!fileId) return { ok: false, error: 'file_id é obrigatório.' };
  var pastas = garantirPastasDrive_();
  var file = DriveApp.getFileById(fileId);
  file.moveTo(pastas.processados);
  return { ok: true, file_id: fileId, movido_para: NOME_PASTA_PROCESSADOS };
}

function uploadArquivoDrive_(nomeArquivo, conteudoBase64, mimeType, destino) {
  if (!nomeArquivo || !conteudoBase64) {
    return { ok: false, error: 'nome_arquivo e conteudo_base64 são obrigatórios.' };
  }
  var pastas = garantirPastasDrive_();
  var pastaAlvo = destino === 'simulados' ? pastas.simulados : pastas.recortes;
  var bytes = Utilities.base64Decode(conteudoBase64);
  var blob = Utilities.newBlob(bytes, mimeType, nomeArquivo);
  var file = pastaAlvo.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  var urlDireta = destino === 'recortes'
    ? ('https://drive.google.com/uc?export=view&id=' + file.getId())
    : file.getUrl();

  return {
    ok: true,
    file_id: file.getId(),
    nome: file.getName(),
    url: urlDireta
  };
}
