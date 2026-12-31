/**
 * Banco_Simulados_SAEB_SAEPE - Google Apps Script (Web App + Planilha + Google Drive)
 *
 * Responsabilidades:
 * 1. Criar e manter as abas obrigatórias:
 *    - Fontes
 *    - Fontes_Descobertas
 *    - Descritores
 *    - Questoes
 *    - Simulados_Gerados
 *    - Log_Execucoes
 *    - Usuarios (gerenciamento de perfis e senhas via planilha)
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
var SESSION_TTL_SECONDS = 21600; // 6 horas
var LOGIN_MAX_TENTATIVAS = 5;
var LOGIN_BLOQUEIO_SECONDS = 600; // 10 minutos
var AUTH_HASH_ROUNDS = 200;
var AUTH_SHEET_CACHE_KEY = 'auth_users_sheet_cache_v1';
var AUTH_SHEET_CACHE_TTL_SECONDS = 120;
var PERFIS_VALIDOS = { admin: true, diretor: true, professor: true, aluno: true };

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
  ],
  Usuarios: [
    'usuario',
    'nome',
    'perfil',
    'senha_plana_ou_nova',
    'senha_hash',
    'salt',
    'ativo',
    'atualizado_em'
  ],
  Vinculos_Google: [
    'usuario',
    'perfil',
    'google_email',
    'google_sub',
    'acao',
    'titulo_arquivo',
    'status_acesso',
    'criado_em'
  ],
  Resultados_Simulados: [
    'id_registro',
    'simulado_titulo',
    'disciplina',
    'turma',
    'usuario_aluno',
    'aluno',
    'questao',
    'descritor',
    'resposta_aluno',
    'gabarito',
    'acertou',
    'origem',
    'registrado_por',
    'criado_em'
  ]
};

/**
 * Menu customizado exibido automaticamente ao abrir a planilha Google Sheets.
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Simulados SAEB')
    .addItem('Atualizar Painel de Desempenho', 'atualizarPainelDesempenho')
    .addSeparator()
    .addItem('Sincronizar senhas da aba Usuarios', 'sincronizarSenhasDaPlanilha')
    .addItem('Criar / padronizar aba Usuarios', 'configurarAbaUsuarios')
    .addToUi();
}

/**
 * Cria ou padroniza a aba "Usuarios" na planilha e pré-popula linhas modelo
 * com senhas simples de exemplo (sem senhas reais pessoais) caso a aba esteja
 * vazia ou contenha apenas o cabeçalho.
 */
function configurarAbaUsuarios() {
  var ss = obterPlanilha_();
  var cols = ABAS_SCHEMA.Usuarios;
  var sheet = ss.getSheetByName('Usuarios');
  if (!sheet) {
    sheet = ss.insertSheet('Usuarios');
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, cols.length).setValues([cols]);
    sheet.setFrozenRows(1);
    var headerRange = sheet.getRange(1, 1, 1, cols.length);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#1e3a8a');
    headerRange.setFontColor('#ffffff');
  } else {
    var lastCol = Math.max(sheet.getLastColumn(), cols.length);
    var cabAtual = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (c) {
      return String(c || '').trim();
    });
    var faltantes = cols.filter(function (c) { return cabAtual.indexOf(c) === -1; });
    if (faltantes.length > 0) {
      var colInicio = sheet.getLastColumn() + 1;
      sheet.getRange(1, colInicio, 1, faltantes.length).setValues([faltantes]);
      var novoHeader = sheet.getRange(1, colInicio, 1, faltantes.length);
      novoHeader.setFontWeight('bold');
      novoHeader.setBackground('#1e3a8a');
      novoHeader.setFontColor('#ffffff');
    }
    sheet.setFrozenRows(1);
  }

  var modelosCriados = 0;
  if (sheet.getLastRow() < 2) {
    var modelos = [
      ['admin', 'Benílton', 'admin', 'Admin@2026', '', '', 'SIM', ''],
      ['diretor', 'Diretor', 'diretor', 'Diretor@2026', '', '', 'SIM', '']
    ];
    for (var p = 1; p <= 10; p++) {
      modelos.push(['professor' + p, 'Professor ' + p, 'professor', 'Prof@2026', '', '', 'SIM', '']);
    }
    for (var a = 1; a <= 10; a++) {
      modelos.push(['aluno' + a, 'Aluno ' + a, 'aluno', 'Aluno@2026', '', '', 'SIM', '']);
    }
    var cabMap = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    var linhas = modelos.map(function (m) {
      var obj = {};
      for (var i = 0; i < cols.length; i++) obj[cols[i]] = m[i];
      return cabMap.map(function (colName) {
        var k = String(colName || '').trim();
        return obj[k] !== undefined ? obj[k] : '';
      });
    });
    sheet.getRange(2, 1, linhas.length, cabMap.length).setValues(linhas);
    modelosCriados = linhas.length;
  }

  try {
    var cabFinal = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(function (c) {
      return String(c || '').trim();
    });
    var colPerfil = cabFinal.indexOf('perfil') + 1;
    var colAtivo = cabFinal.indexOf('ativo') + 1;
    if (colPerfil > 0) {
      var rulePerfil = SpreadsheetApp.newDataValidation()
        .requireValueInList(['admin', 'diretor', 'professor', 'aluno'], true)
        .setAllowInvalid(false)
        .build();
      sheet.getRange(2, colPerfil, 200, 1).setDataValidation(rulePerfil);
    }
    if (colAtivo > 0) {
      var ruleAtivo = SpreadsheetApp.newDataValidation()
        .requireValueInList(['SIM', 'NAO'], true)
        .setAllowInvalid(false)
        .build();
      sheet.getRange(2, colAtivo, 200, 1).setDataValidation(ruleAtivo);
    }
  } catch (e) {
    Logger.log('Aviso ao aplicar validação na aba Usuarios: ' + e);
  }

  invalidarCacheUsuariosAba_();
  Logger.log('Aba Usuarios configurada. Linhas modelo criadas: ' + modelosCriados);
  return { ok: true, aba: 'Usuarios', modelos_criados: modelosCriados };
}

function normalizarAtivoUsuario_(valor) {
  var v = String(valor === undefined || valor === null ? '' : valor).trim().toUpperCase();
  if (!v) return 'SIM';
  if (v === 'NAO' || v === 'NÃO' || v === 'FALSE' || v === '0' || v === 'INATIVO' || v === 'N') {
    return 'NAO';
  }
  return 'SIM';
}

function invalidarCacheUsuariosAba_() {
  try {
    CacheService.getScriptCache().remove(AUTH_SHEET_CACHE_KEY);
  } catch (e) {
    // Ignora falha de cache
  }
}

/**
 * Lê a aba "Usuarios", converte qualquer senha preenchida em "senha_plana_ou_nova"
 * (mín. 6 caracteres) para hash SHA-256 + salt em "senha_hash"/"salt", apaga a senha
 * em texto puro da célula e sincroniza AUTH_USERS_JSON + cache de login.
 */
function sincronizarSenhasDaPlanilha() {
  var resultado = executarComLock_(function () {
    configurarAbaUsuarios();
    var sheet = obterPlanilha_().getSheetByName('Usuarios');
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow < 2 || lastCol < 1) {
      return { ok: true, senhas_atualizadas: 0, usuarios_ativos: 0, usuarios_inativos: 0, avisos: [] };
    }

    var valores = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    var cab = valores[0].map(function (c) { return String(c || '').trim(); });
    var idx = function (nome) { return cab.indexOf(nome); };
    var cUser = idx('usuario');
    var cNome = idx('nome');
    var cPerfil = idx('perfil');
    var cPlana = idx('senha_plana_ou_nova');
    var cHash = idx('senha_hash');
    var cSalt = idx('salt');
    var cAtivo = idx('ativo');
    var cAtu = idx('atualizado_em');

    var authProps = lerUsuariosAuth_();
    var agora = agoraISO_();
    var senhasAtualizadas = 0;
    var usuariosAtivos = 0;
    var usuariosInativos = 0;
    var avisos = [];

    for (var r = 1; r < valores.length; r++) {
      var linha = valores[r];
      var rawUser = cUser >= 0 ? String(linha[cUser] || '').trim() : '';
      var rawNome = cNome >= 0 ? String(linha[cNome] || '').trim() : '';
      var rawPerfil = cPerfil >= 0 ? String(linha[cPerfil] || '').trim().toLowerCase() : '';
      var rawPlana = cPlana >= 0 ? String(linha[cPlana] || '').trim() : '';
      var rawHash = cHash >= 0 ? String(linha[cHash] || '').trim() : '';
      var rawSalt = cSalt >= 0 ? String(linha[cSalt] || '').trim() : '';
      var ativoNorm = normalizarAtivoUsuario_(cAtivo >= 0 ? linha[cAtivo] : 'SIM');
      var rawAtu = cAtu >= 0 ? String(linha[cAtu] || '').trim() : '';

      if (!rawUser && !rawNome && !rawPlana && !rawHash) {
        continue;
      }

      var u = normalizarUsuario_(rawUser);
      var numLinha = r + 1;
      if (!u || u.length < 3) {
        avisos.push('Linha ' + numLinha + ': usuário inválido (mín. 3 caracteres).');
        continue;
      }
      if (!PERFIS_VALIDOS[rawPerfil]) {
        avisos.push('Linha ' + numLinha + ' (' + u + '): perfil inválido ("' + rawPerfil + '"). Use admin, diretor, professor ou aluno.');
        continue;
      }

      if (rawPlana) {
        if (rawPlana.length < 6) {
          avisos.push('Linha ' + numLinha + ' (' + u + '): senha deve ter no mínimo 6 caracteres (não alterada).');
        } else {
          rawSalt = Utilities.getUuid().replace(/-/g, '');
          rawHash = gerarHashSenha_(rawPlana, rawSalt, AUTH_HASH_ROUNDS);
          rawAtu = agora;
          if (cPlana >= 0) sheet.getRange(numLinha, cPlana + 1).setValue('');
          if (cHash >= 0) sheet.getRange(numLinha, cHash + 1).setValue(rawHash);
          if (cSalt >= 0) sheet.getRange(numLinha, cSalt + 1).setValue(rawSalt);
          if (cAtivo >= 0) sheet.getRange(numLinha, cAtivo + 1).setValue(ativoNorm);
          if (cAtu >= 0) sheet.getRange(numLinha, cAtu + 1).setValue(rawAtu);
          senhasAtualizadas++;
        }
      }

      if (ativoNorm === 'NAO') {
        if (authProps[u]) {
          delete authProps[u];
        }
        usuariosInativos++;
        continue;
      }

      if (rawHash && rawSalt) {
        authProps[u] = {
          usuario: u,
          nome: rawNome || u,
          perfil: rawPerfil,
          salt: rawSalt,
          hash: rawHash,
          rounds: AUTH_HASH_ROUNDS,
          atualizado_em: rawAtu || agora
        };
        usuariosAtivos++;
      } else if (authProps[u] && authProps[u].hash && authProps[u].salt) {
        // Mantém fallback já existente em AUTH_USERS_JSON até que uma nova senha seja definida na aba
        usuariosAtivos++;
      }
    }

    salvarUsuariosAuth_(authProps);
    invalidarCacheUsuariosAba_();

    return {
      ok: true,
      senhas_atualizadas: senhasAtualizadas,
      usuarios_ativos: usuariosAtivos,
      usuarios_inativos: usuariosInativos,
      avisos: avisos
    };
  });

  Logger.log('Sincronização de senhas concluída: ' + JSON.stringify(resultado));
  try {
    var ui = SpreadsheetApp.getUi();
    var msg = 'Sincronização concluída!\n\n' +
      '• Senhas convertidas em hash e limpas da planilha: ' + resultado.senhas_atualizadas + '\n' +
      '• Usuários ativos prontos para login: ' + resultado.usuarios_ativos + '\n' +
      '• Usuários inativos bloqueados: ' + resultado.usuarios_inativos;
    if (resultado.avisos && resultado.avisos.length) {
      msg += '\n\nAvisos:\n- ' + resultado.avisos.join('\n- ');
    }
    ui.alert('Simulados SAEB — Usuários', msg, ui.ButtonSet.OK);
  } catch (e) {
    // Execução fora da UI da planilha (editor/trigger)
  }

  return resultado;
}

function lerUsuariosDaAbaComCache_() {
  var cache = CacheService.getScriptCache();
  try {
    var cached = cache.get(AUTH_SHEET_CACHE_KEY);
    if (cached) {
      var parsedCache = JSON.parse(cached);
      if (parsedCache && typeof parsedCache === 'object') {
        return parsedCache;
      }
    }
  } catch (e) {
    // Recarrega da planilha
  }

  var mapa = {};
  try {
    var ss = obterPlanilha_();
    var sheet = ss.getSheetByName('Usuarios');
    if (!sheet || sheet.getLastRow() < 2) {
      return mapa;
    }
    var linhas = lerAbaComoObjetos_('Usuarios');
    linhas.forEach(function (row) {
      var u = normalizarUsuario_(row.usuario);
      var p = String(row.perfil || '').trim().toLowerCase();
      if (!u || !PERFIS_VALIDOS[p]) return;
      var ativo = normalizarAtivoUsuario_(row.ativo) === 'SIM';
      var hash = String(row.senha_hash || '').trim();
      var salt = String(row.salt || '').trim();
      mapa[u] = {
        usuario: u,
        nome: String(row.nome || u).trim(),
        perfil: p,
        salt: salt,
        hash: hash,
        rounds: AUTH_HASH_ROUNDS,
        ativo: ativo,
        atualizado_em: String(row.atualizado_em || '')
      };
    });
    try {
      cache.put(AUTH_SHEET_CACHE_KEY, JSON.stringify(mapa), AUTH_SHEET_CACHE_TTL_SECONDS);
    } catch (eCache) {
      // Cache opcional
    }
  } catch (eSheet) {
    Logger.log('Aviso ao ler aba Usuarios: ' + eSheet);
  }
  return mapa;
}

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

  // Garante a aba Usuarios padronizada com linhas modelo se ainda estiver vazia
  configurarAbaUsuarios();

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
 * Define o Client ID público do OAuth 2.0 (Google Identity Services) nas Script Properties
 * para permitir que professores criem Documentos e Apresentações diretamente no próprio Drive.
 */
function configurarGoogleOAuthClientId(clientId) {
  var valor = String(clientId || '').trim();
  var props = PropertiesService.getScriptProperties();
  if (!valor) {
    props.deleteProperty('GOOGLE_OAUTH_CLIENT_ID');
    Logger.log('GOOGLE_OAUTH_CLIENT_ID removido das Script Properties.');
    return { ok: true, google_oauth_client_id: '' };
  }
  if (!/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(valor)) {
    throw new Error('Client ID OAuth inválido. Use um ID no formato "...apps.googleusercontent.com".');
  }
  props.setProperty('GOOGLE_OAUTH_CLIENT_ID', valor);
  Logger.log('GOOGLE_OAUTH_CLIENT_ID salvo com sucesso em Script Properties.');
  return { ok: true, google_oauth_client_id: valor };
}

function obterGoogleOAuthClientId_() {
  try {
    return String(PropertiesService.getScriptProperties().getProperty('GOOGLE_OAUTH_CLIENT_ID') || '').trim();
  } catch (e) {
    return '';
  }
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
  if (!tokenRecebido || !compararTempoConstante_(String(tokenRecebido).trim(), String(esperado).trim())) {
    return { ok: false, erro: 'Token inválido ou ausente.' };
  }
  return { ok: true };
}

function compararTempoConstante_(a, b) {
  var sa = String(a || '');
  var sb = String(b || '');
  var len = Math.max(sa.length, sb.length);
  var diff = sa.length ^ sb.length;
  for (var i = 0; i < len; i++) {
    var ca = i < sa.length ? sa.charCodeAt(i) : 0;
    var cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff |= (ca ^ cb);
  }
  return diff === 0;
}

function bytesParaHex_(bytes) {
  var out = [];
  for (var i = 0; i < bytes.length; i++) {
    var v = (bytes[i] < 0 ? bytes[i] + 256 : bytes[i]).toString(16);
    if (v.length === 1) v = '0' + v;
    out.push(v);
  }
  return out.join('');
}

function gerarHashSenha_(senha, salt, rounds) {
  var iter = Number(rounds || AUTH_HASH_ROUNDS);
  var valor = String(salt || '') + ':' + String(senha || '');
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, valor, Utilities.Charset.UTF_8);
  var hex = bytesParaHex_(digest);
  for (var i = 1; i < iter; i++) {
    digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + hex, Utilities.Charset.UTF_8);
    hex = bytesParaHex_(digest);
  }
  return hex;
}

function normalizarUsuario_(usuario) {
  return String(usuario || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
}

function lerUsuariosAuth_() {
  var raw = PropertiesService.getScriptProperties().getProperty('AUTH_USERS_JSON');
  if (!raw) return {};
  try {
    var parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) {
    Logger.log('Erro ao ler AUTH_USERS_JSON: ' + e);
    return {};
  }
}

function salvarUsuariosAuth_(mapa) {
  PropertiesService.getScriptProperties().setProperty('AUTH_USERS_JSON', JSON.stringify(mapa || {}));
}

/**
 * Cadastra ou atualiza um usuário no Script Properties com hash SHA-256 + salt.
 * Execute no editor do Apps Script (NUNCA coloque senhas no repositório Git).
 *
 * Exemplo:
 *   configurarUsuario('admin', 'SUA_SENHA_FORTE_AQUI', 'admin', 'Professor Benílton');
 *   configurarUsuario('diretor', 'SENHA_DIRETOR_FORTE', 'diretor', 'Direção Escolar');
 *   configurarUsuario('prof1', 'OUTRA_SENHA_FORTE', 'professor', 'Professor(a)');
 *   configurarUsuario('aluno1', 'SENHA_ALUNO', 'aluno', 'Turma 9º Ano');
 */
function configurarUsuario(usuario, senha, perfil, nomeExibicao) {
  var u = normalizarUsuario_(usuario);
  var p = String(perfil || '').trim().toLowerCase();
  var s = String(senha || '');
  if (!u || u.length < 3) {
    throw new Error('Usuário inválido (mínimo 3 caracteres alfanuméricos, ponto, _ ou -).');
  }
  if (!PERFIS_VALIDOS[p]) {
    throw new Error('Perfil inválido. Use: admin, diretor, professor ou aluno.');
  }
  if (s.length < 6) {
    throw new Error('A senha deve ter pelo menos 6 caracteres.');
  }
  var salt = Utilities.getUuid().replace(/-/g, '');
  var hash = gerarHashSenha_(s, salt, AUTH_HASH_ROUNDS);
  var usuarios = lerUsuariosAuth_();
  usuarios[u] = {
    usuario: u,
    nome: String(nomeExibicao || u).trim(),
    perfil: p,
    salt: salt,
    hash: hash,
    rounds: AUTH_HASH_ROUNDS,
    atualizado_em: agoraISO_()
  };
  salvarUsuariosAuth_(usuarios);
  invalidarCacheUsuariosAba_();
  Logger.log('Usuário configurado com sucesso: ' + u + ' (perfil: ' + p + ')');
  return { ok: true, usuario: u, perfil: p, nome: usuarios[u].nome };
}

function removerUsuario(usuario) {
  var u = normalizarUsuario_(usuario);
  var usuarios = lerUsuariosAuth_();
  if (!usuarios[u]) {
    return { ok: false, error: 'Usuário não encontrado: ' + u };
  }
  delete usuarios[u];
  salvarUsuariosAuth_(usuarios);
  Logger.log('Usuário removido: ' + u);
  return { ok: true, usuario: u };
}

function listarUsuariosConfigurados() {
  var usuarios = lerUsuariosAuth_();
  var lista = Object.keys(usuarios).sort().map(function (k) {
    var u = usuarios[k];
    return {
      usuario: u.usuario || k,
      nome: u.nome || k,
      perfil: u.perfil || 'aluno',
      atualizado_em: u.atualizado_em || ''
    };
  });
  Logger.log(JSON.stringify(lista, null, 2));
  return lista;
}

/**
 * Helper sem senhas no código: defina temporariamente em Script Properties
 * SETUP_ADMIN_PASS, SETUP_DIRETOR_PASS, SETUP_PROF_PASS e/ou SETUP_ALUNO_PASS,
 * execute esta função e ela criará os hashes e apagará as senhas temporárias automaticamente.
 */
function configurarUsuariosIniciais() {
  var props = PropertiesService.getScriptProperties();
  var criados = [];
  var mapa = [
    { prop: 'SETUP_ADMIN_PASS', usuario: 'admin', perfil: 'admin', nome: 'Administrador' },
    { prop: 'SETUP_DIRETOR_PASS', usuario: 'diretor', perfil: 'diretor', nome: 'Diretor' },
    { prop: 'SETUP_PROF_PASS', usuario: 'professor', perfil: 'professor', nome: 'Professor' },
    { prop: 'SETUP_ALUNO_PASS', usuario: 'aluno', perfil: 'aluno', nome: 'Aluno' }
  ];
  mapa.forEach(function (item) {
    var senhaTemp = props.getProperty(item.prop);
    if (senhaTemp && String(senhaTemp).length >= 6) {
      configurarUsuario(item.usuario, senhaTemp, item.perfil, item.nome);
      props.deleteProperty(item.prop);
      criados.push(item.usuario + ' (' + item.perfil + ')');
    }
  });
  if (!criados.length) {
    throw new Error(
      'Nenhuma senha temporária encontrada. Defina SETUP_ADMIN_PASS, SETUP_DIRETOR_PASS, SETUP_PROF_PASS e/ou SETUP_ALUNO_PASS em Script Properties (mín. 6 caracteres) ou chame configurarUsuario(...).'
    );
  }
  Logger.log('Usuários iniciais configurados e senhas temporárias removidas: ' + criados.join(', '));
  return { ok: true, criados: criados };
}

function autenticarLogin_(payload) {
  var usuario = normalizarUsuario_(payload.usuario);
  var senha = String(payload.senha || '');
  if (!usuario || !senha) {
    return { ok: false, error: 'Informe usuário e senha.' };
  }

  var cache = CacheService.getScriptCache();
  var chaveFalhas = 'auth_fail_' + usuario;
  var falhas = Number(cache.get(chaveFalhas) || 0);
  if (falhas >= LOGIN_MAX_TENTATIVAS) {
    return { ok: false, error: 'Muitas tentativas inválidas. Aguarde alguns minutos e tente novamente.' };
  }

  var usuariosAba = lerUsuariosDaAbaComCache_();
  var registroAba = usuariosAba[usuario];
  var registro = null;

  if (registroAba) {
    if (!registroAba.ativo) {
      return { ok: false, error: 'Usuário inativo. Contate o administrador.' };
    }
    if (registroAba.salt && registroAba.hash) {
      registro = registroAba;
    }
  }

  // Fallback para AUTH_USERS_JSON caso o usuário não tenha hash gravado na aba Usuarios
  if (!registro) {
    var usuariosProps = lerUsuariosAuth_();
    registro = usuariosProps[usuario];
  }

  var valido = false;
  if (registro && registro.salt && registro.hash && PERFIS_VALIDOS[registro.perfil]) {
    var hashCalculado = gerarHashSenha_(senha, registro.salt, registro.rounds || AUTH_HASH_ROUNDS);
    valido = compararTempoConstante_(hashCalculado, registro.hash);
  }

  if (!valido) {
    cache.put(chaveFalhas, String(falhas + 1), LOGIN_BLOQUEIO_SECONDS);
    return { ok: false, error: 'Usuário ou senha inválidos.' };
  }

  cache.remove(chaveFalhas);
  var sessionToken = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  var expiraEm = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  var sessao = {
    usuario: registro.usuario || usuario,
    nome: registro.nome || usuario,
    perfil: registro.perfil,
    expira_em: expiraEm
  };
  cache.put('auth_sess_' + sessionToken, JSON.stringify(sessao), SESSION_TTL_SECONDS);

  return {
    ok: true,
    session_token: sessionToken,
    usuario: {
      usuario: sessao.usuario,
      nome: sessao.nome,
      perfil: sessao.perfil
    },
    expira_em: expiraEm
  };
}

function encerrarSessao_(sessionToken) {
  var st = String(sessionToken || '').trim();
  if (st) {
    CacheService.getScriptCache().remove('auth_sess_' + st);
  }
  return { ok: true };
}

function autorizarRequisicao_(paramsOuPayload) {
  var p = paramsOuPayload || {};
  var sessionToken = String(p.session_token || '').trim();
  if (sessionToken) {
    var rawSessao = CacheService.getScriptCache().get('auth_sess_' + sessionToken);
    if (!rawSessao) {
      return { ok: false, code: 'SESSION_EXPIRED', erro: 'Sessão expirada ou inválida. Faça login novamente.' };
    }
    try {
      var sessao = JSON.parse(rawSessao);
      if (!sessao || !PERFIS_VALIDOS[sessao.perfil]) {
        return { ok: false, code: 'SESSION_EXPIRED', erro: 'Sessão inválida.' };
      }
      return {
        ok: true,
        via: 'session',
        usuario: sessao.usuario,
        nome: sessao.nome,
        perfil: sessao.perfil,
        expira_em: sessao.expira_em || ''
      };
    } catch (e) {
      return { ok: false, code: 'SESSION_EXPIRED', erro: 'Sessão corrompida. Faça login novamente.' };
    }
  }

  var apiToken = String(p.token || '').trim();
  if (apiToken) {
    var authApi = validarToken_(apiToken);
    if (!authApi.ok) {
      return authApi;
    }
    return {
      ok: true,
      via: 'api_token',
      usuario: 'sistema',
      nome: 'API_TOKEN',
      perfil: 'admin',
      expira_em: ''
    };
  }

  return { ok: false, code: 'UNAUTHORIZED', erro: 'Autenticação necessária (faça login ou informe API_TOKEN).' };
}

function exigirPerfil_(auth, perfisPermitidos) {
  if (!auth || !auth.ok) {
    return { ok: false, error: (auth && auth.erro) || 'Não autorizado.', code: (auth && auth.code) || 'UNAUTHORIZED' };
  }
  if (perfisPermitidos.indexOf(auth.perfil) === -1) {
    return { ok: false, error: 'Acesso negado para o perfil "' + auth.perfil + '".', code: 'FORBIDDEN' };
  }
  return { ok: true };
}

function sanitizarQuestaoSemFonte_(q) {
  var out = {};
  Object.keys(q || {}).forEach(function (k) {
    if (
      k === 'fonte_principal' ||
      k === 'fontes_associadas' ||
      k === 'sha256_pdf_origem' ||
      k === 'pagina_pdf' ||
      k === 'observacoes'
    ) {
      return;
    }
    out[k] = q[k];
  });
  return out;
}

/**
 * Sanitização estrita para perfis professor e diretor: remove IDs internos,
 * hashes, fonte/origem, observações e metadados de revisão/sistema.
 */
function sanitizarQuestaoParaDocente_(q) {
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

function sanitizarSimuladoParaDocente_(s) {
  return {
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
  };
}

function sanitizarQuestaoParaAluno_(q) {
  return {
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
  };
}

function sanitizarSimuladoParaAluno_(s) {
  return {
    id_simulado: s.id_simulado,
    titulo: s.titulo,
    disciplina: s.disciplina,
    ano_etapa: s.ano_etapa,
    sistema: s.sistema,
    quantidade_questoes: s.quantidade_questoes,
    url_pdf_aluno: s.url_pdf_aluno,
    ultima_geracao: s.ultima_geracao,
    status: s.status
  };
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
 * Suporta session_token (perfis admin/diretor/professor/aluno) e API_TOKEN (pipeline/admin).
 */
function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var action = params.action || 'ping';
    var auth = autorizarRequisicao_(params);
    if (!auth.ok) {
      return respostaJSON_({ ok: false, error: auth.erro, code: auth.code || 'UNAUTHORIZED' });
    }

    var perm;
    switch (action) {
      case 'ping':
        return respostaJSON_({
          ok: true,
          projeto: NOME_PLANILHA_PADRAO,
          timestamp: agoraISO_(),
          perfil: auth.perfil
        });

      case 'sessao':
        return respostaJSON_({
          ok: true,
          usuario: {
            usuario: auth.usuario,
            nome: auth.nome,
            perfil: auth.perfil
          },
          via: auth.via,
          expira_em: auth.expira_em || ''
        });

      case 'bootstrap_pwa':
        var todasQuestoes = lerAbaComoObjetos_('Questoes');
        var descritores = lerAbaComoObjetos_('Descritores');
        var simulados = lerAbaComoObjetos_('Simulados_Gerados');

        if (auth.perfil === 'aluno') {
          var aprovadasAluno = todasQuestoes
            .filter(function (q) { return String(q.status_revisao) === 'Aprovada'; })
            .map(sanitizarQuestaoParaAluno_);
          return respostaJSON_({
            ok: true,
            perfil: 'aluno',
            descritores: descritores,
            questoes: aprovadasAluno,
            fontes_descobertas: [],
            fontes: [],
            simulados: simulados.map(sanitizarSimuladoParaAluno_),
            logs: []
          });
        }

        if (auth.perfil === 'professor' || auth.perfil === 'diretor') {
          var checkDocente = verificarStatusAcessoGoogle_(auth.usuario, '', '');
          return respostaJSON_({
            ok: true,
            perfil: auth.perfil,
            google_oauth_client_id: obterGoogleOAuthClientId_(),
            google_export_bloqueado: !checkDocente.permitido,
            descritores: descritores,
            questoes: todasQuestoes.map(sanitizarQuestaoParaDocente_),
            fontes_descobertas: [],
            fontes: [],
            simulados: simulados.map(sanitizarSimuladoParaDocente_),
            logs: []
          });
        }

        return respostaJSON_({
          ok: true,
          perfil: 'admin',
          google_oauth_client_id: obterGoogleOAuthClientId_(),
          google_export_bloqueado: false,
          descritores: descritores,
          questoes: todasQuestoes.map(sanitizarQuestaoSemFonte_),
          fontes_descobertas: lerAbaComoObjetos_('Fontes_Descobertas'),
          fontes: lerAbaComoObjetos_('Fontes'),
          simulados: simulados,
          logs: lerAbaComoObjetos_('Log_Execucoes').slice(-30).reverse(),
          vinculos_google: listarVinculosGoogle_()
        });

      case 'listar_questoes':
        var filtradasQ = filtrarQuestoes_(lerAbaComoObjetos_('Questoes'), params);
        if (auth.perfil === 'aluno') {
          filtradasQ = filtradasQ
            .filter(function (q) { return String(q.status_revisao) === 'Aprovada'; })
            .map(sanitizarQuestaoParaAluno_);
        } else if (auth.perfil === 'professor' || auth.perfil === 'diretor') {
          filtradasQ = filtradasQ.map(sanitizarQuestaoParaDocente_);
        } else {
          filtradasQ = filtradasQ.map(sanitizarQuestaoSemFonte_);
        }
        return respostaJSON_({
          ok: true,
          questoes: filtradasQ
        });

      case 'listar_fontes':
        perm = exigirPerfil_(auth, ['admin']);
        if (!perm.ok) return respostaJSON_(perm);
        return respostaJSON_({
          ok: true,
          fontes: lerAbaComoObjetos_('Fontes')
        });

      case 'listar_fontes_descobertas':
        perm = exigirPerfil_(auth, ['admin']);
        if (!perm.ok) return respostaJSON_(perm);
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
        var simsLista = lerAbaComoObjetos_('Simulados_Gerados');
        if (auth.perfil === 'aluno') {
          simsLista = simsLista.map(sanitizarSimuladoParaAluno_);
        } else if (auth.perfil === 'professor' || auth.perfil === 'diretor') {
          simsLista = simsLista.map(sanitizarSimuladoParaDocente_);
        }
        return respostaJSON_({
          ok: true,
          simulados: simsLista
        });

      case 'listar_hashes_existentes':
        perm = exigirPerfil_(auth, ['admin']);
        if (!perm.ok) return respostaJSON_(perm);
        return respostaJSON_(obterIndiceDeduplicacao_());

      case 'listar_entrada_pdfs':
        perm = exigirPerfil_(auth, ['admin']);
        if (!perm.ok) return respostaJSON_(perm);
        return respostaJSON_(listarEntradaPdfsDrive_());

      case 'baixar_arquivo_drive':
        perm = exigirPerfil_(auth, ['admin']);
        if (!perm.ok) return respostaJSON_(perm);
        return respostaJSON_(baixarArquivoDriveBase64_(params.file_id));

      case 'imagem':
        // Proxy autenticado mantido para admin, diretor, professor, aluno e API_TOKEN
        return respostaJSON_(obterImagemDriveBase64_(params.id || params.file_id));

      case 'auditar_imagens':
        perm = exigirPerfil_(auth, ['admin']);
        if (!perm.ok) return respostaJSON_(perm);
        return respostaJSON_(auditarQuestoesSemImagem());

      case 'validar_exportacao_google':
        perm = exigirPerfil_(auth, ['admin', 'diretor', 'professor']);
        if (!perm.ok) return respostaJSON_(perm);
        return respostaJSON_(validarAcessoExportacaoGoogle_(auth, params));

      case 'listar_vinculos_google':
        perm = exigirPerfil_(auth, ['admin']);
        if (!perm.ok) return respostaJSON_(perm);
        return respostaJSON_(listarVinculosGoogle_());

      case 'listar_resultados_desempenho':
        return respostaJSON_(listarResultadosDesempenho_(auth));

      default:
        return respostaJSON_({ ok: false, error: 'Ação GET desconhecida: ' + action });
    }
  } catch (err) {
    return respostaJSON_({ ok: false, error: String(err), stack: err && err.stack ? String(err.stack) : '' });
  }
}

/**
 * HTTP POST: login/logout e mutações protegidas por LockService e RBAC.
 */
function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);
    var action = payload.action || (e && e.parameter ? e.parameter.action : '');

    if (action === 'login') {
      return respostaJSON_(autenticarLogin_(payload));
    }
    if (action === 'logout') {
      return respostaJSON_(encerrarSessao_(payload.session_token || (e && e.parameter ? e.parameter.session_token : '')));
    }

    var auth = autorizarRequisicao_({
      token: payload.token || (e && e.parameter ? e.parameter.token : ''),
      session_token: payload.session_token || (e && e.parameter ? e.parameter.session_token : '')
    });
    if (!auth.ok) {
      return respostaJSON_({ ok: false, error: auth.erro, code: auth.code || 'UNAUTHORIZED' });
    }

    // Rotas autorizadas para admin, diretor e professor (vínculo e exportação Google na conta do próprio usuário)
    if (action === 'validar_exportacao_google') {
      var permVal = exigirPerfil_(auth, ['admin', 'diretor', 'professor']);
      if (!permVal.ok) return respostaJSON_(permVal);
      return respostaJSON_(validarAcessoExportacaoGoogle_(auth, payload));
    }
    if (action === 'registrar_exportacao_google') {
      var permReg = exigirPerfil_(auth, ['admin', 'diretor', 'professor']);
      if (!permReg.ok) return respostaJSON_(permReg);
      return respostaJSON_(executarComLock_(function () {
        return registrarExportacaoGoogle_(auth, payload);
      }));
    }
    if (action === 'salvar_resultados_desempenho') {
      var permDesemp = exigirPerfil_(auth, ['admin', 'diretor', 'professor']);
      if (!permDesemp.ok) return respostaJSON_(permDesemp);
      return respostaJSON_(executarComLock_(function () {
        return salvarResultadosDesempenho_(auth, payload);
      }));
    }
    if (action === 'atualizar_painel_desempenho') {
      var permPainel = exigirPerfil_(auth, ['admin', 'diretor', 'professor']);
      if (!permPainel.ok) return respostaJSON_(permPainel);
      return respostaJSON_(executarComLock_(function () {
        return atualizarPainelDesempenhoInterno_();
      }));
    }

    var perm = exigirPerfil_(auth, ['admin']);
    if (!perm.ok) {
      return respostaJSON_(perm);
    }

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
          payload.revisado_por = payload.revisado_por || auth.usuario || 'admin';
          return atualizarStatusQuestao_(payload);
        }));

      case 'atualizar_status_fonte':
        return respostaJSON_(executarComLock_(function () {
          payload.revisado_por = payload.revisado_por || auth.usuario || 'admin';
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

      case 'configurar_google_oauth':
        return respostaJSON_(configurarGoogleOAuthClientId(payload.google_oauth_client_id || ''));

      case 'atualizar_status_vinculo_google':
        return respostaJSON_(executarComLock_(function () {
          return atualizarStatusVinculoGoogle_(auth, payload);
        }));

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

/**
 * Audita a aba Questoes cruzando com a pasta Recortes_PNG do Google Drive.
 * Separa tabelas/quadros já transcritos em texto de faltas reais de imagem.
 * NUNCA inventa imagens — faltas reais permanecem para revisão humana.
 */
function auditarQuestoesSemImagem() {
  var questoes = lerAbaComoObjetos_('Questoes');
  var arquivosDrive = [];
  try {
    var pastas = garantirPastasDrive_();
    var it = pastas.recortes.getFiles();
    while (it.hasNext()) {
      var f = it.next();
      if (!f.isTrashed()) {
        arquivosDrive.push({
          id: f.getId(),
          nome: f.getName(),
          url: 'https://drive.google.com/uc?export=view&id=' + f.getId()
        });
      }
    }
  } catch (e) {
    Logger.log('Aviso ao listar Recortes_PNG: ' + e);
  }

  var reFigEstrita = /\b(figuras?|imagem|gr[aá]ficos?|tirinhas?|charges?|quadrinhos?|ilustra[cç][aã]o|fotografia|foto|mapa|planta baixa|desenho|cartaz|an[uú]ncio|esquema|diagrama|reta num[eé]rica|plano cartesiano|malha quadriculada|rel[oó]gio|balan[cç]a|term[oô]metro|infogr[aá]fico|bandeira|s[oó]lidos? geom[eé]tricos?|pol[ií]gonos?|tri[aâ]ngulos?|circunfer[eê]ncia|logotipo|placa|etiqueta|r[oó]tulo|embalagem|p[oô]ster)\b/i;
  var reTabelaQuadro = /\b(tabelas?|quadros?|grade|agenda|calend[aá]rio|card[aá]pio|hor[aá]rio|lista de pre[cç]os)\b/i;

  var faltasReais = [];
  var tabelasTexto = [];
  var textoPuro = 0;
  var comImagem = 0;

  questoes.forEach(function (q) {
    var temImg = String(q.tem_imagem || '').trim().toUpperCase() === 'SIM';
    var urlImg = String(q.url_imagem || '').trim();
    if (temImg && urlImg) {
      comImagem++;
      return;
    }

    var en = String(q.enunciado || '').trim();
    // Remove URLs, nomes de autores literários e expressões não-visuais antes de testar as regexes
    var enAuditavel = en
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\b(?:manuel|pedro)\s+bandeira\b/gi, ' ')
      .replace(/\bbandeira,\s*(?:manuel|pedro)\b/gi, ' ')
      .replace(/\bfiguras?\s+de\s+linguagem\b/gi, ' ')
      .replace(/\bdesenhos?\s+animados?\b/gi, ' ');
    var exigeFig = reFigEstrita.test(enAuditavel);
    var citaTab = reTabelaQuadro.test(enAuditavel);
    var linhas = en.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    var temDadosTranscritos = (en.indexOf('|') !== -1) ||
      (en.match(/\d+/g) || []).length >= 2 ||
      linhas.length >= 2 ||
      /[+\-×x÷*/=]/i.test(en);

    var idUpper = String(q.id_questao || '').toUpperCase();
    var arquivosCorrespondentes = idUpper
      ? arquivosDrive.filter(function (a) { return String(a.nome || '').toUpperCase().indexOf(idUpper) !== -1; })
      : [];

    var item = {
      id_questao: q.id_questao,
      disciplina: q.disciplina,
      ano_etapa: q.ano_etapa,
      descritor: q.descritor,
      status_revisao: q.status_revisao,
      tem_imagem: q.tem_imagem || 'NAO',
      possui_url_imagem: Boolean(urlImg),
      enunciado_resumo: en.replace(/\s+/g, ' ').slice(0, 140),
      recortes_correspondentes: arquivosCorrespondentes.map(function (a) { return a.nome; })
    };

    if (exigeFig) {
      faltasReais.push(item);
    } else if (citaTab && temDadosTranscritos) {
      tabelasTexto.push(item);
    } else if (citaTab) {
      faltasReais.push(item);
    } else {
      textoPuro++;
    }
  });

  var resumo = {
    ok: true,
    total_questoes: questoes.length,
    com_imagem: comImagem,
    total_recortes_drive: arquivosDrive.length,
    faltas_reais_count: faltasReais.length,
    tabelas_quadros_texto_count: tabelasTexto.length,
    texto_puro_count: textoPuro,
    faltas_reais: faltasReais,
    tabelas_quadros_texto: tabelasTexto,
    executado_em: agoraISO_()
  };

  Logger.log('=== AUDITORIA DE IMAGENS ===');
  Logger.log('Total: ' + resumo.total_questoes + ' | Com imagem: ' + comImagem + ' | Recortes_PNG: ' + arquivosDrive.length);
  Logger.log('Faltas reais de imagem: ' + faltasReais.length + ' | Tabelas/quadros em texto: ' + tabelasTexto.length + ' | Texto puro: ' + textoPuro);
  faltasReais.forEach(function (it) {
    Logger.log('[FALTA] ' + it.id_questao + ' (' + it.status_revisao + ') ' + it.disciplina + ' ' + it.ano_etapa + ' -> ' + it.enunciado_resumo);
  });
  tabelasTexto.forEach(function (it) {
    Logger.log('[TABELA/QUADRO] ' + it.id_questao + ' (' + it.status_revisao + ') -> ' + it.enunciado_resumo);
  });

  return resumo;
}

// ===========================================================================
// Auditoria de Vínculos e Exportações Google (aba Vinculos_Google + bloqueio)
// ===========================================================================

function normalizarStatusAcessoGoogle_(valor) {
  var v = String(valor === undefined || valor === null ? '' : valor).trim().toUpperCase();
  if (v === 'BLOQUEADO' || v === 'BLOCKED' || v === 'INATIVO' || v === 'NAO' || v === 'NÃO') {
    return 'BLOQUEADO';
  }
  return 'ATIVO';
}

function garantirAbaVinculosGoogle_() {
  var ss = obterPlanilha_();
  var cols = ABAS_SCHEMA.Vinculos_Google;
  var sheet = ss.getSheetByName('Vinculos_Google');
  if (!sheet) {
    sheet = ss.insertSheet('Vinculos_Google');
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, cols.length).setValues([cols]);
    sheet.setFrozenRows(1);
    var headerRange = sheet.getRange(1, 1, 1, cols.length);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#1e3a8a');
    headerRange.setFontColor('#ffffff');
  } else {
    var lastCol = Math.max(sheet.getLastColumn(), cols.length);
    var cabAtual = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (c) {
      return String(c || '').trim();
    });
    var faltantes = cols.filter(function (c) { return cabAtual.indexOf(c) === -1; });
    if (faltantes.length > 0) {
      var colInicio = sheet.getLastColumn() + 1;
      sheet.getRange(1, colInicio, 1, faltantes.length).setValues([faltantes]);
      var novoHeader = sheet.getRange(1, colInicio, 1, faltantes.length);
      novoHeader.setFontWeight('bold');
      novoHeader.setBackground('#1e3a8a');
      novoHeader.setFontColor('#ffffff');
    }
    sheet.setFrozenRows(1);
  }

  try {
    var cabFinal = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(function (c) {
      return String(c || '').trim();
    });
    var colStatus = cabFinal.indexOf('status_acesso') + 1;
    if (colStatus > 0) {
      var ruleStatus = SpreadsheetApp.newDataValidation()
        .requireValueInList(['ATIVO', 'BLOQUEADO'], true)
        .setAllowInvalid(false)
        .build();
      sheet.getRange(2, colStatus, 500, 1).setDataValidation(ruleStatus);
    }
  } catch (e) {
    Logger.log('Aviso ao aplicar validação na aba Vinculos_Google: ' + e);
  }

  return sheet;
}

function lerVinculosGoogleRaw_() {
  var ss = obterPlanilha_();
  var sheet = ss.getSheetByName('Vinculos_Google');
  if (!sheet || sheet.getLastRow() < 2 || sheet.getLastColumn() < 1) {
    return [];
  }
  var valores = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
  var cab = valores[0].map(function (c) { return String(c || '').trim(); });
  var linhas = [];
  for (var r = 1; r < valores.length; r++) {
    var obj = { _row: r + 1 };
    var vazio = true;
    for (var c = 0; c < cab.length; c++) {
      var val = valores[r][c];
      if (val !== '' && val !== null && val !== undefined) vazio = false;
      obj[cab[c]] = val;
    }
    if (!vazio) linhas.push(obj);
  }
  return linhas;
}

function verificarStatusAcessoGoogle_(usuario, googleSub, googleEmail) {
  var u = normalizarUsuario_(usuario);
  var sub = String(googleSub || '').trim();
  var email = String(googleEmail || '').trim().toLowerCase();

  // Confere se o usuário está inativo na aba Usuarios
  if (u) {
    try {
      var usuariosAba = lerUsuariosDaAbaComCache_();
      if (usuariosAba[u] && !usuariosAba[u].ativo) {
        return {
          permitido: false,
          bloqueado: true,
          status_acesso: 'BLOQUEADO',
          code: 'GOOGLE_EXPORT_BLOCKED',
          error: 'Usuário inativo. O acesso para exportação Google está bloqueado.'
        };
      }
    } catch (eUser) {
      // Continua verificação na aba Vinculos_Google
    }
  }

  var registros = lerVinculosGoogleRaw_();
  for (var i = 0; i < registros.length; i++) {
    var reg = registros[i];
    var regU = normalizarUsuario_(reg.usuario);
    var regSub = String(reg.google_sub || '').trim();
    var regEmail = String(reg.google_email || '').trim().toLowerCase();

    var corresponde = (u && regU && regU === u) ||
      (sub && regSub && regSub === sub) ||
      (email && regEmail && regEmail === email);

    if (corresponde && normalizarStatusAcessoGoogle_(reg.status_acesso) === 'BLOQUEADO') {
      return {
        permitido: false,
        bloqueado: true,
        status_acesso: 'BLOQUEADO',
        code: 'GOOGLE_EXPORT_BLOCKED',
        error: 'Seu acesso para vincular ou exportar para Documentos/Apresentações Google foi bloqueado pelo administrador.'
      };
    }
  }

  return {
    permitido: true,
    bloqueado: false,
    status_acesso: 'ATIVO'
  };
}

function validarAcessoExportacaoGoogle_(auth, paramsOuPayload) {
  var p = paramsOuPayload || {};
  var check = verificarStatusAcessoGoogle_(
    auth.usuario,
    p.google_sub || '',
    p.google_email || ''
  );
  if (!check.permitido) {
    return {
      ok: false,
      bloqueado: true,
      status_acesso: 'BLOQUEADO',
      code: check.code || 'GOOGLE_EXPORT_BLOCKED',
      error: check.error
    };
  }
  return {
    ok: true,
    bloqueado: false,
    status_acesso: 'ATIVO'
  };
}

function registrarExportacaoGoogle_(auth, payload) {
  var p = payload || {};
  var acoesPermitidas = { vincular: true, doc: true, slides: true };
  var acao = String(p.acao || '').trim().toLowerCase();
  if (!acoesPermitidas[acao]) {
    return { ok: false, error: 'Ação de exportação Google inválida. Use: vincular, doc ou slides.' };
  }

  var usuario = normalizarUsuario_(auth.usuario);
  var perfil = String(auth.perfil || '').trim().toLowerCase();
  var googleEmail = String(p.google_email || '').trim().toLowerCase().slice(0, 160);
  var googleSub = String(p.google_sub || '').trim().slice(0, 120);
  var tituloArquivo = String(p.titulo_arquivo || '').trim().slice(0, 180);

  var check = verificarStatusAcessoGoogle_(usuario, googleSub, googleEmail);
  if (!check.permitido) {
    return {
      ok: false,
      bloqueado: true,
      status_acesso: 'BLOQUEADO',
      code: check.code || 'GOOGLE_EXPORT_BLOCKED',
      error: check.error
    };
  }

  var sheet = garantirAbaVinculosGoogle_();
  var cols = ABAS_SCHEMA.Vinculos_Google;
  var registro = {
    usuario: usuario,
    perfil: perfil,
    google_email: googleEmail,
    google_sub: googleSub,
    acao: acao,
    titulo_arquivo: tituloArquivo,
    status_acesso: 'ATIVO',
    criado_em: agoraISO_()
  };

  sheet.getRange(sheet.getLastRow() + 1, 1, 1, cols.length).setValues([objetoParaLinha_('Vinculos_Google', registro)]);
  return {
    ok: true,
    bloqueado: false,
    status_acesso: 'ATIVO',
    usuario: usuario,
    acao: acao,
    criado_em: registro.criado_em
  };
}

function atualizarStatusVinculoGoogle_(adminAuth, payload) {
  var p = payload || {};
  var usuario = normalizarUsuario_(p.usuario);
  var googleSub = String(p.google_sub || '').trim();
  var googleEmail = String(p.google_email || '').trim().toLowerCase();
  var novoStatus = normalizarStatusAcessoGoogle_(p.status_acesso);

  if (!usuario && !googleSub && !googleEmail) {
    return { ok: false, error: 'Informe usuario, google_sub ou google_email para alterar o status de acesso.' };
  }

  var sheet = garantirAbaVinculosGoogle_();
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  var linhasAtualizadas = 0;

  if (lastRow >= 2 && lastCol >= 1) {
    var valores = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    var cab = valores[0].map(function (c) { return String(c || '').trim(); });
    var idxUser = cab.indexOf('usuario');
    var idxSub = cab.indexOf('google_sub');
    var idxEmail = cab.indexOf('google_email');
    var idxStatus = cab.indexOf('status_acesso');

    if (idxStatus >= 0) {
      for (var r = 1; r < valores.length; r++) {
        var rowUser = idxUser >= 0 ? normalizarUsuario_(valores[r][idxUser]) : '';
        var rowSub = idxSub >= 0 ? String(valores[r][idxSub] || '').trim() : '';
        var rowEmail = idxEmail >= 0 ? String(valores[r][idxEmail] || '').trim().toLowerCase() : '';

        var corresponde = (usuario && rowUser && rowUser === usuario) ||
          (googleSub && rowSub && rowSub === googleSub) ||
          (googleEmail && rowEmail && rowEmail === googleEmail);

        if (corresponde) {
          sheet.getRange(r + 1, idxStatus + 1).setValue(novoStatus);
          linhasAtualizadas++;
        }
      }
    }
  }

  // Se não havia registro prévio, grava uma entrada administrativa para persistir o bloqueio/desbloqueio
  if (linhasAtualizadas === 0) {
    var perfilAlvo = String(p.perfil || '').trim().toLowerCase();
    if (!PERFIS_VALIDOS[perfilAlvo]) perfilAlvo = 'professor';
    var cols = ABAS_SCHEMA.Vinculos_Google;
    var registro = {
      usuario: usuario,
      perfil: perfilAlvo,
      google_email: googleEmail,
      google_sub: googleSub,
      acao: 'vincular',
      titulo_arquivo: 'Controle administrativo (' + (adminAuth.usuario || 'admin') + ')',
      status_acesso: novoStatus,
      criado_em: agoraISO_()
    };
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, cols.length).setValues([objetoParaLinha_('Vinculos_Google', registro)]);
    linhasAtualizadas = 1;
  }

  return {
    ok: true,
    usuario: usuario,
    google_sub: googleSub,
    google_email: googleEmail,
    status_acesso: novoStatus,
    linhas_atualizadas: linhasAtualizadas
  };
}

function listarVinculosGoogle_() {
  var registros = lerVinculosGoogleRaw_();
  var mapaResumo = {};

  registros.forEach(function (reg) {
    var u = normalizarUsuario_(reg.usuario);
    var sub = String(reg.google_sub || '').trim();
    var email = String(reg.google_email || '').trim().toLowerCase();
    var chave = u || sub || email;
    if (!chave) return;

    var statusNorm = normalizarStatusAcessoGoogle_(reg.status_acesso);
    var acao = String(reg.acao || '').trim().toLowerCase();
    if (!mapaResumo[chave]) {
      mapaResumo[chave] = {
        usuario: u,
        perfil: String(reg.perfil || '').trim().toLowerCase(),
        google_email: email,
        google_sub: sub,
        status_acesso: statusNorm,
        total_exportacoes: 0,
        ultima_acao: acao,
        ultimo_titulo: String(reg.titulo_arquivo || ''),
        ultimo_evento_em: String(reg.criado_em || '')
      };
    }

    var item = mapaResumo[chave];
    if (email) item.google_email = email;
    if (sub) item.google_sub = sub;
    if (reg.perfil) item.perfil = String(reg.perfil).trim().toLowerCase();
    if (statusNorm === 'BLOQUEADO') {
      item.status_acesso = 'BLOQUEADO';
    }
    if (acao === 'doc' || acao === 'slides') {
      item.total_exportacoes++;
    }
    item.ultima_acao = acao || item.ultima_acao;
    if (reg.titulo_arquivo) item.ultimo_titulo = String(reg.titulo_arquivo);
    if (reg.criado_em) item.ultimo_evento_em = String(reg.criado_em);
  });

  var resumoUsuarios = Object.keys(mapaResumo).sort().map(function (k) {
    return mapaResumo[k];
  });

  var ultimos = registros.slice(-50).reverse().map(function (r) {
    return {
      usuario: String(r.usuario || ''),
      perfil: String(r.perfil || ''),
      google_email: String(r.google_email || ''),
      google_sub: String(r.google_sub || ''),
      acao: String(r.acao || ''),
      titulo_arquivo: String(r.titulo_arquivo || ''),
      status_acesso: normalizarStatusAcessoGoogle_(r.status_acesso),
      criado_em: String(r.criado_em || '')
    };
  });

  return {
    ok: true,
    resumo_usuarios: resumoUsuarios,
    registros: ultimos
  };
}

// ===========================================================================
// Persistência de Desempenho (aba Resultados_Simulados) + Painel_Desempenho
// ===========================================================================

function garantirAbaResultadosSimulados_() {
  var ss = obterPlanilha_();
  var cols = ABAS_SCHEMA.Resultados_Simulados;
  var sheet = ss.getSheetByName('Resultados_Simulados');
  if (!sheet) {
    sheet = ss.insertSheet('Resultados_Simulados');
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, cols.length).setValues([cols]);
    sheet.setFrozenRows(1);
    var headerRange = sheet.getRange(1, 1, 1, cols.length);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#1e3a8a');
    headerRange.setFontColor('#ffffff');
  } else {
    var lastCol = Math.max(sheet.getLastColumn(), cols.length);
    var cabAtual = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (c) {
      return String(c || '').trim();
    });
    var faltantes = cols.filter(function (c) { return cabAtual.indexOf(c) === -1; });
    if (faltantes.length > 0) {
      var colInicio = sheet.getLastColumn() + 1;
      sheet.getRange(1, colInicio, 1, faltantes.length).setValues([faltantes]);
      var novoHeader = sheet.getRange(1, colInicio, 1, faltantes.length);
      novoHeader.setFontWeight('bold');
      novoHeader.setBackground('#1e3a8a');
      novoHeader.setFontColor('#ffffff');
    }
    sheet.setFrozenRows(1);
  }

  return sheet;
}

function lerResultadosSimuladosRaw_() {
  var ss = obterPlanilha_();
  var sheet = ss.getSheetByName('Resultados_Simulados');
  if (!sheet || sheet.getLastRow() < 2 || sheet.getLastColumn() < 1) {
    return [];
  }
  var valores = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
  var cab = valores[0].map(function (c) { return String(c || '').trim(); });
  var linhas = [];
  for (var r = 1; r < valores.length; r++) {
    var obj = { _row: r + 1 };
    var vazio = true;
    for (var c = 0; c < cab.length; c++) {
      var val = valores[r][c];
      if (val !== '' && val !== null && val !== undefined) vazio = false;
      obj[cab[c]] = val;
    }
    if (!vazio) linhas.push(obj);
  }
  return linhas;
}

function avaliarAcertoItemPlanilha_(respostaAluno, gabarito) {
  var raw = String(respostaAluno === undefined || respostaAluno === null ? '' : respostaAluno).trim().toUpperCase();
  if (!raw || raw === '-' || raw === '—') return 0;
  if (raw === '1' || raw === 'S' || raw === 'SIM' || raw === 'C' || raw === 'CERTO' || raw === 'ACERTO' || raw === 'TRUE' || raw === 'V') {
    return 1;
  }
  if (raw === '0' || raw === 'N' || raw === 'NAO' || raw === 'NÃO' || raw === 'ERRO' || raw === 'ERRADO' || raw === 'FALSE' || raw === 'F') {
    return 0;
  }
  var gab = String(gabarito || '').trim().toUpperCase();
  var letra = raw.replace(/[^A-E]/g, '').slice(0, 1);
  if (letra && gab && letra === gab) return 1;
  return 0;
}

function normalizarDisciplinaSigla_(disciplina, descritor, tituloSimulado) {
  var d = String(disciplina || '').trim().toUpperCase();
  if (d === 'LP' || d.indexOf('PORT') !== -1 || d.indexOf('LINGUA') !== -1 || d.indexOf('LÍNGUA') !== -1) {
    return 'LP';
  }
  if (d === 'MT' || d.indexOf('MAT') !== -1) {
    return 'MT';
  }

  var desc = String(descritor || '').trim().toUpperCase();
  if (/^LP\b|^LP[-_]/.test(desc)) return 'LP';
  if (/^MT\b|^MT[-_]/.test(desc)) return 'MT';

  var tit = String(tituloSimulado || '').trim().toUpperCase();
  if (tit.indexOf('PORTUGUES') !== -1 || tit.indexOf('LÍNGUA') !== -1 || tit.indexOf('LINGUA') !== -1 || /\bLP\b/.test(tit)) {
    return 'LP';
  }
  if (tit.indexOf('MATEM') !== -1 || /\bMT\b/.test(tit)) {
    return 'MT';
  }

  return 'MT';
}

function obterMapaColunasResultados_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), ABAS_SCHEMA.Resultados_Simulados.length);
  var cab = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (c) {
    return String(c || '').trim();
  });
  var mapa = {};
  for (var i = 0; i < cab.length; i++) {
    if (cab[i]) mapa[cab[i]] = colunaLetraSheets_(i + 1);
  }
  return { cabecalhos: cab, letras: mapa };
}

/**
 * Salva correções (OMR, registro manual ou CSV) na aba Resultados_Simulados.
 * Garante disciplina (LP/MT), turma e descritor em todas as linhas.
 * Idempotente por (id_registro, questao) e protegida por LockService.
 * Nunca armazena fonte/origem de questões nem metadados internos.
 */
function salvarResultadosDesempenho_(auth, payload) {
  var p = payload || {};
  var registrosEntrada = Array.isArray(p.registros) ? p.registros : [];
  if (!registrosEntrada.length) {
    return { ok: false, error: 'Nenhum registro de resultado enviado.' };
  }

  var tituloPadrao = String(p.titulo_simulado || 'Simulado SAEB/SAEPE').trim().slice(0, 160) || 'Simulado SAEB/SAEPE';
  var disciplinaPadraoPayload = String(p.disciplina || '').trim();
  var questoesBase = Array.isArray(p.questoes_base) ? p.questoes_base : [];
  var mapaBase = {};
  questoesBase.forEach(function (q, idx) {
    var cod = String((q && q.codigo) || ('Q' + (idx + 1 < 10 ? '0' : '') + (idx + 1))).trim().toUpperCase();
    var descBase = String((q && q.descritor) || 'Geral').trim().slice(0, 60) || 'Geral';
    mapaBase[cod] = {
      questao: cod,
      descritor: descBase,
      disciplina: normalizarDisciplinaSigla_((q && q.disciplina) || disciplinaPadraoPayload, descBase, tituloPadrao),
      gabarito: String((q && q.gabarito) || '').trim().toUpperCase().replace(/[^A-E]/g, '').slice(0, 1)
    };
  });

  var sheet = garantirAbaResultadosSimulados_();
  var infoCols = obterMapaColunasResultados_(sheet);
  var cabReais = infoCols.cabecalhos.filter(Boolean);
  var existentes = lerResultadosSimuladosRaw_();
  var chavesExistentes = {};
  existentes.forEach(function (r) {
    var chave = String(r.id_registro || '').trim() + '::' + String(r.questao || '').trim().toUpperCase();
    if (chave !== '::') chavesExistentes[chave] = true;
  });

  var agora = agoraISO_();
  var registradoPor = normalizarUsuario_(auth.usuario) || 'docente';
  var novasLinhas = [];
  var idsSalvosMap = {};
  var itensInseridos = 0;
  var itensIgnoradosDup = 0;

  registrosEntrada.forEach(function (reg, rIdx) {
    if (!reg || typeof reg !== 'object') return;
    var aluno = String(reg.aluno || '').trim().slice(0, 140);
    var turma = String(reg.turma || '').trim().slice(0, 60);
    if (!aluno || !turma) return;

    var idRegistro = String(reg.id_registro || reg.id || ('REG-' + Utilities.getUuid().slice(0, 10) + '-' + rIdx)).trim().slice(0, 80);
    var usuarioAluno = normalizarUsuario_(reg.usuario_aluno || reg.usuario || '');
    var tituloSim = String(reg.simulado_titulo || tituloPadrao).trim().slice(0, 160) || tituloPadrao;
    var disciplinaReg = String(reg.disciplina || disciplinaPadraoPayload || '').trim();
    var origemReg = String(reg.origem || 'manual').trim().toLowerCase();
    if (origemReg !== 'omr' && origemReg !== 'csv' && origemReg !== 'manual') origemReg = 'manual';
    var criadoEm = String(reg.criado_em || reg.criadoEm || agora).trim();

    var itens = [];
    if (Array.isArray(reg.itens) && reg.itens.length) {
      itens = reg.itens;
    } else if (reg.respostas && typeof reg.respostas === 'object') {
      var codigos = questoesBase.length
        ? questoesBase.map(function (q, idx) {
            return String((q && q.codigo) || ('Q' + (idx + 1 < 10 ? '0' : '') + (idx + 1))).trim().toUpperCase();
          })
        : Object.keys(reg.respostas);

      codigos.forEach(function (cod) {
        var cNorm = String(cod || '').trim().toUpperCase();
        var info = mapaBase[cNorm] || { questao: cNorm, descritor: 'Geral', disciplina: disciplinaReg, gabarito: '' };
        itens.push({
          questao: cNorm,
          descritor: info.descritor,
          disciplina: info.disciplina || disciplinaReg,
          resposta_aluno: reg.respostas[cod] !== undefined ? reg.respostas[cod] : (reg.respostas[cNorm] || ''),
          gabarito: info.gabarito
        });
      });
    }

    var teveAlgoDoRegistro = false;
    itens.forEach(function (it) {
      var qCod = String((it && it.questao) || '').trim().toUpperCase().slice(0, 16);
      if (!qCod) return;
      var chave = idRegistro + '::' + qCod;
      if (chavesExistentes[chave]) {
        itensIgnoradosDup++;
        teveAlgoDoRegistro = true;
        return;
      }

      var infoBase = mapaBase[qCod] || {};
      var desc = String((it && it.descritor) || infoBase.descritor || 'Geral').trim().slice(0, 60) || 'Geral';
      var discSigla = normalizarDisciplinaSigla_(
        (it && it.disciplina) || infoBase.disciplina || disciplinaReg,
        desc,
        tituloSim
      );
      var gab = String((it && it.gabarito) || infoBase.gabarito || '').trim().toUpperCase().replace(/[^A-E]/g, '').slice(0, 1);
      var respAluno = String((it && it.resposta_aluno !== undefined ? it.resposta_aluno : '')).trim().toUpperCase().slice(0, 12);
      var acertou = (it && (it.acertou === 0 || it.acertou === 1))
        ? Number(it.acertou)
        : avaliarAcertoItemPlanilha_(respAluno, gab);

      var linhaObj = {
        id_registro: idRegistro,
        simulado_titulo: tituloSim,
        disciplina: discSigla,
        turma: turma,
        usuario_aluno: usuarioAluno,
        aluno: aluno,
        questao: qCod,
        descritor: desc,
        resposta_aluno: respAluno,
        gabarito: gab,
        acertou: acertou,
        origem: origemReg,
        registrado_por: registradoPor,
        criado_em: criadoEm
      };

      var linhaOrdenada = cabReais.map(function (colName) {
        var v = linhaObj[colName];
        return v === undefined || v === null ? '' : v;
      });

      novasLinhas.push(linhaOrdenada);
      chavesExistentes[chave] = true;
      itensInseridos++;
      teveAlgoDoRegistro = true;
    });

    if (teveAlgoDoRegistro) {
      idsSalvosMap[idRegistro] = true;
    }
  });

  if (novasLinhas.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, novasLinhas.length, cabReais.length).setValues(novasLinhas);
  }

  var painelAtualizado = false;
  if (p.atualizar_painel === true) {
    try {
      atualizarPainelDesempenhoInterno_();
      painelAtualizado = true;
    } catch (ePainel) {
      Logger.log('Aviso ao atualizar Painel_Desempenho: ' + ePainel);
    }
  }

  return {
    ok: true,
    itens_inseridos: itensInseridos,
    itens_duplicados_ignorados: itensIgnoradosDup,
    ids_sincronizados: Object.keys(idsSalvosMap),
    painel_atualizado: painelAtualizado
  };
}

function listarResultadosDesempenho_(auth) {
  var linhas = lerResultadosSimuladosRaw_();
  if (!linhas.length) {
    return { ok: true, titulo_simulado: '', questoes_base: [], registros: [] };
  }

  var ehPerfilAluno = auth && auth.perfil === 'aluno';
  var userNorm = normalizarUsuario_(auth && auth.usuario);
  var nomeNorm = String((auth && auth.nome) || '').trim().toLowerCase();

  var questoesMap = {};
  var registrosMap = {};
  var ultimoTitulo = '';

  linhas.forEach(function (r) {
    var idReg = String(r.id_registro || '').trim();
    var qCod = String(r.questao || '').trim().toUpperCase();
    if (!idReg || !qCod) return;

    if (r.simulado_titulo) ultimoTitulo = String(r.simulado_titulo).trim();

    var desc = String(r.descritor || 'Geral').trim() || 'Geral';
    var discSigla = normalizarDisciplinaSigla_(r.disciplina, desc, r.simulado_titulo);

    if (!questoesMap[qCod]) {
      var mNum = qCod.match(/\d+/);
      questoesMap[qCod] = {
        numero: mNum ? Number(mNum[0]) : 999,
        codigo: qCod,
        disciplina: discSigla,
        descritor: desc,
        gabarito: ehPerfilAluno ? '' : String(r.gabarito || '').trim().toUpperCase()
      };
    }

    if (!registrosMap[idReg]) {
      registrosMap[idReg] = {
        id: idReg,
        usuario: normalizarUsuario_(r.usuario_aluno || ''),
        aluno: String(r.aluno || '').trim(),
        turma: String(r.turma || '').trim(),
        disciplina: discSigla,
        origem: String(r.origem || 'manual').trim(),
        respostas: {},
        criadoEm: String(r.criado_em || ''),
        sincronizadoPlanilha: true
      };
    }

    // Para aluno, não expõe gabarito nem alternativas de outros colegas
    if (ehPerfilAluno) {
      registrosMap[idReg].respostas[qCod] = Number(r.acertou) === 1 ? '1' : '0';
    } else {
      registrosMap[idReg].respostas[qCod] = String(r.resposta_aluno !== undefined ? r.resposta_aluno : (Number(r.acertou) === 1 ? '1' : '0')).trim();
    }
  });

  var questoesBase = Object.keys(questoesMap)
    .map(function (k) { return questoesMap[k]; })
    .sort(function (a, b) { return a.numero - b.numero || a.codigo.localeCompare(b.codigo); });

  var todosRegistros = Object.keys(registrosMap).map(function (k) { return registrosMap[k]; });

  // Para o perfil aluno, envia apenas o próprio registro e registros anonimizados da mesma turma para cálculo de média
  if (ehPerfilAluno) {
    var meuReg = null;
    for (var i = 0; i < todosRegistros.length; i++) {
      var cand = todosRegistros[i];
      var matchUser = userNorm && cand.usuario && cand.usuario === userNorm;
      var matchNome = nomeNorm && cand.aluno && cand.aluno.toLowerCase() === nomeNorm;
      if (matchUser || matchNome) {
        meuReg = cand;
        break;
      }
    }
    if (!meuReg) {
      return { ok: true, titulo_simulado: ultimoTitulo, questoes_base: questoesBase, registros: [] };
    }
    var filtradosAluno = todosRegistros
      .filter(function (reg) { return reg.turma === meuReg.turma; })
      .map(function (reg, idx) {
        if (reg.id === meuReg.id) return reg;
        return {
          id: 'turma-anon-' + idx,
          usuario: '',
          aluno: 'Estudante ' + (idx + 1),
          turma: reg.turma,
          disciplina: reg.disciplina,
          origem: 'turma',
          respostas: reg.respostas,
          criadoEm: '',
          sincronizadoPlanilha: true
        };
      });
    return {
      ok: true,
      titulo_simulado: ultimoTitulo,
      questoes_base: questoesBase,
      registros: filtradosAluno
    };
  }

  return {
    ok: true,
    titulo_simulado: ultimoTitulo,
    questoes_base: questoesBase,
    registros: todosRegistros
  };
}

function colunaLetraSheets_(indice1Base) {
  var n = Number(indice1Base);
  var out = '';
  while (n > 0) {
    var rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

function obterDescritoresPadrao9Ano_(sigla) {
  var lista = [];
  try {
    var ss = obterPlanilha_();
    var shDesc = ss.getSheetByName('Descritores');
    if (shDesc && shDesc.getLastRow() >= 2) {
      var objs = lerAbaComoObjetos_('Descritores');
      objs.forEach(function (d) {
        var cod = String(d.codigo || '').trim();
        var disc = normalizarDisciplinaSigla_(d.disciplina, cod, '');
        var etapa = String(d.etapa || '').trim();
        if (cod && disc === sigla && (!etapa || etapa.indexOf('9') !== -1)) {
          if (lista.indexOf(cod) === -1) lista.push(cod);
        }
      });
    }
  } catch (e) {
    // Usa fallback padrão abaixo
  }
  if (lista.length > 0) {
    return lista.sort().slice(0, 12);
  }
  return sigla === 'LP'
    ? ['LP-9-D01', 'LP-9-D04', 'LP-9-D06', 'LP-9-D14']
    : ['MT-9-D18', 'MT-9-D28', 'MT-9-D30', 'MT-9-D36'];
}

/**
 * Menu "Simulados SAEB → Atualizar Painel de Desempenho".
 * SEMPRE gera/atualiza a estrutura completa e os gráficos nativos da aba Painel_Desempenho
 * (mesmo quando Resultados_Simulados estiver vazia, exibindo aviso discreto "Aguardando lançamentos"),
 * separando explicitamente o 9º ano por:
 *  - Disciplina: Língua Portuguesa (LP) e Matemática (MT)
 *  - Descritores separados por LP e MT (com maior acerto e maior erro)
 *  - Turmas (média geral e comparativo LP x MT por turma)
 *  - Desempenho por aluno (com filtros por turma e disciplina)
 */
function atualizarPainelDesempenho() {
  var resultado = executarComLock_(function () {
    return atualizarPainelDesempenhoInterno_();
  });

  Logger.log('Painel_Desempenho atualizado: ' + JSON.stringify(resultado));
  try {
    var ui = SpreadsheetApp.getUi();
    var msg = resultado.aguardando_lancamentos
      ? ('Painel_Desempenho estruturado com sucesso!\n\n' +
          '• Status: Aguardando lançamentos em Resultados_Simulados\n' +
          '• Gráficos nativos preparados: ' + resultado.graficos_criados + '\n' +
          '• As fórmulas e gráficos serão preenchidos automaticamente conforme as correções chegarem.')
      : ('Painel_Desempenho atualizado com sucesso!\n\n' +
          '• Respostas analisadas: ' + resultado.total_respostas + '\n' +
          '• Descritores LP: ' + resultado.total_descritores_lp + ' | Descritores MT: ' + resultado.total_descritores_mt + '\n' +
          '• Turmas: ' + resultado.total_turmas + ' | Alunos: ' + resultado.total_alunos + '\n' +
          '• Gráficos nativos gerados: ' + resultado.graficos_criados);
    ui.alert('Simulados SAEB — Painel de Desempenho', msg, ui.ButtonSet.OK);
  } catch (e) {
    // Execução via Web App / trigger (sem UI da planilha)
  }
  return resultado;
}

function atualizarPainelDesempenhoInterno_() {
  var sheetRes = garantirAbaResultadosSimulados_();
  var infoCols = obterMapaColunasResultados_(sheetRes);
  var colDisc = infoCols.letras.disciplina || 'C';
  var colTurma = infoCols.letras.turma || 'D';
  var colAluno = infoCols.letras.aluno || 'F';
  var colQuestao = infoCols.letras.questao || 'G';
  var colDesc = infoCols.letras.descritor || 'H';
  var colAcerto = infoCols.letras.acertou || 'K';

  var R_DISC = 'Resultados_Simulados!$' + colDisc + '$2:$' + colDisc;
  var R_TURMA = 'Resultados_Simulados!$' + colTurma + '$2:$' + colTurma;
  var R_ALUNO = 'Resultados_Simulados!$' + colAluno + '$2:$' + colAluno;
  var R_QUEST = 'Resultados_Simulados!$' + colQuestao + '$2:$' + colQuestao;
  var R_DESC = 'Resultados_Simulados!$' + colDesc + '$2:$' + colDesc;
  var R_ACERTO = 'Resultados_Simulados!$' + colAcerto + '$2:$' + colAcerto;

  var ss = obterPlanilha_();
  var sheet = ss.getSheetByName('Painel_Desempenho');
  if (!sheet) {
    sheet = ss.insertSheet('Painel_Desempenho');
  }

  // Remove gráficos antigos antes de reconstruir para evitar duplicação
  try {
    var graficosAntigos = sheet.getCharts();
    for (var g = 0; g < graficosAntigos.length; g++) {
      sheet.removeChart(graficosAntigos[g]);
    }
  } catch (eChartRm) {
    // Ambiente de teste/mock sem getCharts
  }

  sheet.clear();

  var linhas = lerResultadosSimuladosRaw_();
  var semDados = linhas.length === 0;

  // Cabeçalho principal
  sheet.getRange('A1:G1').merge();
  sheet.getRange('A1').setValue('PAINEL DE DESEMPENHO — 9º ANO (LP & MT) • SIMULADOS SAEB / SAEPE');
  sheet.getRange('A1').setFontWeight('bold').setFontSize(14).setBackground('#1e3a8a').setFontColor('#ffffff');

  sheet.getRange('A2:G2').merge();
  sheet.getRange('A2').setValue('Atualizado em: ' + agoraISO_() + ' • Fórmulas dinâmicas conectadas à aba Resultados_Simulados');
  sheet.getRange('A2').setFontSize(9).setFontColor('#475569').setBackground('#f1f5f9');

  // Linha 3: aviso discreto quando ainda não há lançamentos
  sheet.getRange('A3:G3').merge();
  if (semDados) {
    sheet.getRange('A3').setValue('Aguardando lançamentos em Resultados_Simulados — tabelas, fórmulas e gráficos prontos para atualização automática.');
    sheet.getRange('A3').setFontSize(9).setFontWeight('bold').setBackground('#fef3c7').setFontColor('#92400e');
  } else {
    sheet.getRange('A3').setValue('Painel ativo com dados reais da aba Resultados_Simulados (' + linhas.length + ' resposta(s) registrada(s)).');
    sheet.getRange('A3').setFontSize(9).setBackground('#dcfce7').setFontColor('#166534');
  }

  // Coleta chaves únicas por LP, MT, Turmas e Alunos (com placeholders limpos quando vazia)
  var descLpSet = {};
  var descMtSet = {};
  var turmasSet = {};
  var alunosMapa = {};

  linhas.forEach(function (r) {
    var desc = String(r.descritor || 'Geral').trim() || 'Geral';
    var disc = normalizarDisciplinaSigla_(r.disciplina, desc, r.simulado_titulo);
    var turma = String(r.turma || '9º A').trim() || '9º A';
    var aluno = String(r.aluno || 'Estudante').trim() || 'Estudante';

    if (disc === 'LP') descLpSet[desc] = true;
    else descMtSet[desc] = true;
    turmasSet[turma] = true;

    var chaveAl = aluno + '|||' + turma + '|||' + disc;
    if (!alunosMapa[chaveAl]) {
      alunosMapa[chaveAl] = { aluno: aluno, turma: turma, disciplina: disc };
    }
  });

  var listaDescLp = Object.keys(descLpSet).sort();
  if (!listaDescLp.length) listaDescLp = obterDescritoresPadrao9Ano_('LP');

  var listaDescMt = Object.keys(descMtSet).sort();
  if (!listaDescMt.length) listaDescMt = obterDescritoresPadrao9Ano_('MT');

  var listaTurmas = Object.keys(turmasSet).sort();
  if (!listaTurmas.length) listaTurmas = ['9º A', '9º B', '9º C'];

  var listaAlunos = Object.keys(alunosMapa)
    .map(function (k) { return alunosMapa[k]; })
    .sort(function (a, b) {
      return a.turma.localeCompare(b.turma) || a.disciplina.localeCompare(b.disciplina) || a.aluno.localeCompare(b.aluno);
    });
  if (!listaAlunos.length) {
    listaAlunos = [
      { aluno: 'Aguardando lançamentos', turma: listaTurmas[0], disciplina: 'LP' },
      { aluno: 'Aguardando lançamentos', turma: listaTurmas[0], disciplina: 'MT' }
    ];
  }

  // -------------------------------------------------------------------------
  // SEÇÃO 1: Resumo Geral por Disciplina (LP vs MT) — linhas 8..10
  // -------------------------------------------------------------------------
  var discTitleRow = 7;
  var discHeaderRow = 8;
  var discStartRow = 9;

  // KPIs Gerais (linhas 4-5)
  sheet.getRange('A4:F4').setValues([[
    'Total de Respostas',
    'Média Geral (9º ano)',
    'Média Língua Portuguesa (LP)',
    'Média Matemática (MT)',
    'Turmas com Dados',
    'Status do Painel'
  ]]);
  sheet.getRange('A4:F4').setFontWeight('bold').setBackground('#e2e8f0').setFontColor('#0f172a');

  sheet.getRange('A5').setFormula('=COUNTA(' + R_QUEST + ')');
  sheet.getRange('B5').setFormula('=IFERROR(AVERAGE(' + R_ACERTO + '), 0)');
  sheet.getRange('C5').setFormula('=IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_DISC + ', "LP"), 0)');
  sheet.getRange('D5').setFormula('=IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_DISC + ', "MT"), 0)');
  sheet.getRange('E5').setFormula('=IF(COUNTA(' + R_TURMA + ')=0, 0, COUNTA(UNIQUE(FILTER(' + R_TURMA + ', ' + R_TURMA + '<>""))))');
  sheet.getRange('F5').setFormula('=IF(A5=0, "Aguardando lançamentos", "Atualizado")');

  sheet.getRange('A5:F5').setFontWeight('bold').setFontSize(11);
  sheet.getRange('B5:D5').setNumberFormat('0.0%');
  sheet.getRange('C5').setBackground('#e0f2fe').setFontColor('#0369a1');
  sheet.getRange('D5').setBackground('#dcfce7').setFontColor('#166534');

  // Tabela 1: Disciplinas (LP e MT)
  sheet.getRange(discTitleRow, 1, 1, 6).merge();
  sheet.getRange(discTitleRow, 1).setValue('1. Resumo por Disciplina — 9º Ano (Língua Portuguesa x Matemática)');
  sheet.getRange(discTitleRow, 1).setFontWeight('bold').setBackground('#dbeafe').setFontColor('#1e3a8a');

  sheet.getRange(discHeaderRow, 1, 1, 6).setValues([[
    'Sigla', 'Disciplina', 'Acertos', 'Respostas', 'Taxa de Acerto', 'Taxa de Erro'
  ]]);
  sheet.getRange(discHeaderRow, 1, 1, 6).setFontWeight('bold').setBackground('#1e3a8a').setFontColor('#ffffff');

  var discRows = [
    ['LP', 'Língua Portuguesa'],
    ['MT', 'Matemática']
  ].map(function (d, idx) {
    var r = discStartRow + idx;
    return [
      d[0],
      d[1],
      '=SUMIFS(' + R_ACERTO + ', ' + R_DISC + ', A' + r + ')',
      '=COUNTIFS(' + R_DISC + ', A' + r + ')',
      '=IF(D' + r + '>0, C' + r + '/D' + r + ', 0)',
      '=IF(D' + r + '>0, 1-E' + r + ', 0)'
    ];
  });
  sheet.getRange(discStartRow, 1, discRows.length, 6).setValues(discRows);
  sheet.getRange(discStartRow, 5, discRows.length, 2).setNumberFormat('0.0%');

  // -------------------------------------------------------------------------
  // SEÇÃO 2A: Descritores de Língua Portuguesa (LP) — Maior Acerto e Maior Erro
  // -------------------------------------------------------------------------
  var lpTitleRow = discStartRow + discRows.length + 2;
  var lpKpiRow = lpTitleRow + 1;
  var lpHeaderRow = lpKpiRow + 1;
  var lpStartRow = lpHeaderRow + 1;
  var lpEndRow = lpStartRow + listaDescLp.length - 1;

  sheet.getRange(lpTitleRow, 1, 1, 6).merge();
  sheet.getRange(lpTitleRow, 1).setValue('2A. Descritores — Língua Portuguesa (LP • 9º Ano)');
  sheet.getRange(lpTitleRow, 1).setFontWeight('bold').setBackground('#e0f2fe').setFontColor('#0369a1');

  sheet.getRange(lpKpiRow, 1, 1, 6).setValues([[
    'Maior Acerto (LP):',
    '=IF(SUM(C' + lpStartRow + ':C' + lpEndRow + ')+SUM(D' + lpStartRow + ':D' + lpEndRow + ')=0, "Aguardando lançamentos", IFERROR(INDEX(A' + lpStartRow + ':A' + lpEndRow + ', MATCH(MAX(E' + lpStartRow + ':E' + lpEndRow + '), E' + lpStartRow + ':E' + lpEndRow + ', 0)), "-"))',
    '=IFERROR(MAX(E' + lpStartRow + ':E' + lpEndRow + '), 0)',
    'Maior Erro (LP):',
    '=IF(SUM(D' + lpStartRow + ':D' + lpEndRow + ')=0, "Aguardando lançamentos", IFERROR(INDEX(A' + lpStartRow + ':A' + lpEndRow + ', MATCH(MAX(F' + lpStartRow + ':F' + lpEndRow + '), F' + lpStartRow + ':F' + lpEndRow + ', 0)), "-"))',
    '=IFERROR(MAX(F' + lpStartRow + ':F' + lpEndRow + '), 0)'
  ]]);
  sheet.getRange(lpKpiRow, 1, 1, 3).setFontWeight('bold').setBackground('#dcfce7').setFontColor('#166534');
  sheet.getRange(lpKpiRow, 4, 1, 3).setFontWeight('bold').setBackground('#fee2e2').setFontColor('#b91c1c');
  sheet.getRange(lpKpiRow, 3).setNumberFormat('0.0%');
  sheet.getRange(lpKpiRow, 6).setNumberFormat('0.0%');

  sheet.getRange(lpHeaderRow, 1, 1, 6).setValues([[
    'Descritor (LP)', 'Disciplina', 'Acertos', 'Respostas', 'Taxa de Acerto', 'Taxa de Erro'
  ]]);
  sheet.getRange(lpHeaderRow, 1, 1, 6).setFontWeight('bold').setBackground('#0369a1').setFontColor('#ffffff');

  var lpRows = listaDescLp.map(function (desc, idx) {
    var r = lpStartRow + idx;
    return [
      desc,
      'LP',
      '=SUMIFS(' + R_ACERTO + ', ' + R_DISC + ', "LP", ' + R_DESC + ', A' + r + ')',
      '=COUNTIFS(' + R_DISC + ', "LP", ' + R_DESC + ', A' + r + ')',
      '=IF(D' + r + '>0, C' + r + '/D' + r + ', 0)',
      '=IF(D' + r + '>0, 1-E' + r + ', 0)'
    ];
  });
  sheet.getRange(lpStartRow, 1, lpRows.length, 6).setValues(lpRows);
  sheet.getRange(lpStartRow, 5, lpRows.length, 2).setNumberFormat('0.0%');

  // -------------------------------------------------------------------------
  // SEÇÃO 2B: Descritores de Matemática (MT) — Maior Acerto e Maior Erro
  // -------------------------------------------------------------------------
  var mtTitleRow = lpEndRow + 2;
  var mtKpiRow = mtTitleRow + 1;
  var mtHeaderRow = mtKpiRow + 1;
  var mtStartRow = mtHeaderRow + 1;
  var mtEndRow = mtStartRow + listaDescMt.length - 1;

  sheet.getRange(mtTitleRow, 1, 1, 6).merge();
  sheet.getRange(mtTitleRow, 1).setValue('2B. Descritores — Matemática (MT • 9º Ano)');
  sheet.getRange(mtTitleRow, 1).setFontWeight('bold').setBackground('#dcfce7').setFontColor('#166534');

  sheet.getRange(mtKpiRow, 1, 1, 6).setValues([[
    'Maior Acerto (MT):',
    '=IF(SUM(C' + mtStartRow + ':C' + mtEndRow + ')+SUM(D' + mtStartRow + ':D' + mtEndRow + ')=0, "Aguardando lançamentos", IFERROR(INDEX(A' + mtStartRow + ':A' + mtEndRow + ', MATCH(MAX(E' + mtStartRow + ':E' + mtEndRow + '), E' + mtStartRow + ':E' + mtEndRow + ', 0)), "-"))',
    '=IFERROR(MAX(E' + mtStartRow + ':E' + mtEndRow + '), 0)',
    'Maior Erro (MT):',
    '=IF(SUM(D' + mtStartRow + ':D' + mtEndRow + ')=0, "Aguardando lançamentos", IFERROR(INDEX(A' + mtStartRow + ':A' + mtEndRow + ', MATCH(MAX(F' + mtStartRow + ':F' + mtEndRow + '), F' + mtStartRow + ':F' + mtEndRow + ', 0)), "-"))',
    '=IFERROR(MAX(F' + mtStartRow + ':F' + mtEndRow + '), 0)'
  ]]);
  sheet.getRange(mtKpiRow, 1, 1, 3).setFontWeight('bold').setBackground('#dcfce7').setFontColor('#166534');
  sheet.getRange(mtKpiRow, 4, 1, 3).setFontWeight('bold').setBackground('#fee2e2').setFontColor('#b91c1c');
  sheet.getRange(mtKpiRow, 3).setNumberFormat('0.0%');
  sheet.getRange(mtKpiRow, 6).setNumberFormat('0.0%');

  sheet.getRange(mtHeaderRow, 1, 1, 6).setValues([[
    'Descritor (MT)', 'Disciplina', 'Acertos', 'Respostas', 'Taxa de Acerto', 'Taxa de Erro'
  ]]);
  sheet.getRange(mtHeaderRow, 1, 1, 6).setFontWeight('bold').setBackground('#15803d').setFontColor('#ffffff');

  var mtRows = listaDescMt.map(function (desc, idx) {
    var r = mtStartRow + idx;
    return [
      desc,
      'MT',
      '=SUMIFS(' + R_ACERTO + ', ' + R_DISC + ', "MT", ' + R_DESC + ', A' + r + ')',
      '=COUNTIFS(' + R_DISC + ', "MT", ' + R_DESC + ', A' + r + ')',
      '=IF(D' + r + '>0, C' + r + '/D' + r + ', 0)',
      '=IF(D' + r + '>0, 1-E' + r + ', 0)'
    ];
  });
  sheet.getRange(mtStartRow, 1, mtRows.length, 6).setValues(mtRows);
  sheet.getRange(mtStartRow, 5, mtRows.length, 2).setNumberFormat('0.0%');

  // -------------------------------------------------------------------------
  // SEÇÃO 3: Turmas do 9º Ano (Média Geral e Comparativo LP x MT por Turma)
  // -------------------------------------------------------------------------
  var tTitleRow = mtEndRow + 2;
  var tHeaderRow = tTitleRow + 1;
  var tStartRow = tHeaderRow + 1;
  var tEndRow = tStartRow + listaTurmas.length - 1;

  sheet.getRange(tTitleRow, 1, 1, 5).merge();
  sheet.getRange(tTitleRow, 1).setValue('3. Turmas — Média Geral e Comparativo LP x MT');
  sheet.getRange(tTitleRow, 1).setFontWeight('bold').setBackground('#dbeafe').setFontColor('#1e3a8a');

  sheet.getRange(tHeaderRow, 1, 1, 5).setValues([[
    'Turma', 'Média LP', 'Média MT', 'Média Geral', 'Respostas'
  ]]);
  sheet.getRange(tHeaderRow, 1, 1, 5).setFontWeight('bold').setBackground('#1e3a8a').setFontColor('#ffffff');

  var tRows = listaTurmas.map(function (turma, idx) {
    var r = tStartRow + idx;
    return [
      turma,
      '=IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_TURMA + ', A' + r + ', ' + R_DISC + ', "LP"), 0)',
      '=IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_TURMA + ', A' + r + ', ' + R_DISC + ', "MT"), 0)',
      '=IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_TURMA + ', A' + r + '), 0)',
      '=COUNTIFS(' + R_TURMA + ', A' + r + ')'
    ];
  });
  sheet.getRange(tStartRow, 1, tRows.length, 5).setValues(tRows);
  sheet.getRange(tStartRow, 2, tRows.length, 3).setNumberFormat('0.0%');

  // -------------------------------------------------------------------------
  // SEÇÃO 4: Desempenho por Aluno (com filtros por Turma e Disciplina)
  // -------------------------------------------------------------------------
  var aTitleRow = tEndRow + 2;
  var aFilterRow = aTitleRow + 1;
  var aHeaderRow = aFilterRow + 1;
  var aStartRow = aHeaderRow + 1;
  var aEndRow = aStartRow + listaAlunos.length - 1;

  sheet.getRange(aTitleRow, 1, 1, 7).merge();
  sheet.getRange(aTitleRow, 1).setValue('4. Desempenho por Aluno (filtrado por Turma / Disciplina)');
  sheet.getRange(aTitleRow, 1).setFontWeight('bold').setBackground('#dbeafe').setFontColor('#1e3a8a');

  sheet.getRange(aFilterRow, 1, 1, 7).setValues([[
    'Filtro Turma:',
    'Todas',
    'Filtro Disciplina:',
    'Todas',
    'Média do Filtro:',
    '=IF(AND(B' + aFilterRow + '="Todas", D' + aFilterRow + '="Todas"), IFERROR(AVERAGE(' + R_ACERTO + '), 0), IF(B' + aFilterRow + '="Todas", IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_DISC + ', D' + aFilterRow + '), 0), IF(D' + aFilterRow + '="Todas", IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_TURMA + ', B' + aFilterRow + '), 0), IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_TURMA + ', B' + aFilterRow + ', ' + R_DISC + ', D' + aFilterRow + '), 0))))',
    ''
  ]]);
  sheet.getRange(aFilterRow, 1, 1, 6).setFontWeight('bold').setBackground('#f8fafc');
  sheet.getRange(aFilterRow, 6).setNumberFormat('0.0%');

  try {
    var ruleTurma = SpreadsheetApp.newDataValidation()
      .requireValueInList(['Todas'].concat(listaTurmas), true)
      .setAllowInvalid(true)
      .build();
    var ruleDisc = SpreadsheetApp.newDataValidation()
      .requireValueInList(['Todas', 'LP', 'MT'], true)
      .setAllowInvalid(true)
      .build();
    sheet.getRange(aFilterRow, 2).setDataValidation(ruleTurma);
    sheet.getRange(aFilterRow, 4).setDataValidation(ruleDisc);
  } catch (eVal) {
    // Validação opcional
  }

  sheet.getRange(aHeaderRow, 1, 1, 7).setValues([[
    'Aluno', 'Turma', 'Disciplina', 'Acertos', 'Questões', 'Taxa de Acerto', 'Média da Turma'
  ]]);
  sheet.getRange(aHeaderRow, 1, 1, 7).setFontWeight('bold').setBackground('#1e3a8a').setFontColor('#ffffff');

  var aRows = listaAlunos.map(function (al, idx) {
    var r = aStartRow + idx;
    return [
      al.aluno,
      al.turma,
      al.disciplina,
      '=SUMIFS(' + R_ACERTO + ', ' + R_ALUNO + ', A' + r + ', ' + R_TURMA + ', B' + r + ', ' + R_DISC + ', C' + r + ')',
      '=COUNTIFS(' + R_ALUNO + ', A' + r + ', ' + R_TURMA + ', B' + r + ', ' + R_DISC + ', C' + r + ')',
      '=IF(E' + r + '>0, D' + r + '/E' + r + ', 0)',
      '=IFERROR(AVERAGEIFS(' + R_ACERTO + ', ' + R_TURMA + ', B' + r + ', ' + R_DISC + ', C' + r + '), 0)'
    ];
  });
  sheet.getRange(aStartRow, 1, aRows.length, 7).setValues(aRows);
  sheet.getRange(aStartRow, 6, aRows.length, 2).setNumberFormat('0.0%');

  // -------------------------------------------------------------------------
  // GRÁFICOS NATIVOS DO GOOGLE SHEETS (sempre criados, mesmo aguardando dados)
  // -------------------------------------------------------------------------
  var graficosCriados = 0;
  var colGrafico = 9; // Coluna I

  if (typeof sheet.newChart === 'function' && typeof Charts !== 'undefined') {
    try {
      // Gráfico 1: LP x MT (Disciplinas)
      var chartDisc = sheet.newChart()
        .setChartType(Charts.ChartType.COLUMN)
        .addRange(sheet.getRange(discHeaderRow, 2, discRows.length + 1, 1))
        .addRange(sheet.getRange(discHeaderRow, 5, discRows.length + 1, 1))
        .setNumHeaders(1)
        .setOption('title', 'Média por Disciplina — 9º Ano (LP vs MT)')
        .setOption('legend', { position: 'none' })
        .setOption('vAxis', { format: '0%', minValue: 0, maxValue: 1 })
        .setOption('colors', ['#1e3a8a'])
        .setOption('width', 560)
        .setOption('height', 260)
        .setPosition(4, colGrafico, 0, 0)
        .build();
      sheet.insertChart(chartDisc);
      graficosCriados++;

      // Gráfico 2: Descritores de Língua Portuguesa (LP)
      var chartDescLp = sheet.newChart()
        .setChartType(Charts.ChartType.COLUMN)
        .addRange(sheet.getRange(lpHeaderRow, 1, lpRows.length + 1, 1))
        .addRange(sheet.getRange(lpHeaderRow, 5, lpRows.length + 1, 1))
        .setNumHeaders(1)
        .setOption('title', 'Descritores — Língua Portuguesa (LP • 9º Ano)')
        .setOption('legend', { position: 'none' })
        .setOption('vAxis', { format: '0%', minValue: 0, maxValue: 1 })
        .setOption('colors', ['#0369a1'])
        .setOption('width', 560)
        .setOption('height', 280)
        .setPosition(18, colGrafico, 0, 0)
        .build();
      sheet.insertChart(chartDescLp);
      graficosCriados++;

      // Gráfico 3: Descritores de Matemática (MT)
      var chartDescMt = sheet.newChart()
        .setChartType(Charts.ChartType.COLUMN)
        .addRange(sheet.getRange(mtHeaderRow, 1, mtRows.length + 1, 1))
        .addRange(sheet.getRange(mtHeaderRow, 5, mtRows.length + 1, 1))
        .setNumHeaders(1)
        .setOption('title', 'Descritores — Matemática (MT • 9º Ano)')
        .setOption('legend', { position: 'none' })
        .setOption('vAxis', { format: '0%', minValue: 0, maxValue: 1 })
        .setOption('colors', ['#15803d'])
        .setOption('width', 560)
        .setOption('height', 280)
        .setPosition(33, colGrafico, 0, 0)
        .build();
      sheet.insertChart(chartDescMt);
      graficosCriados++;

      // Gráfico 4: Comparativo por Turma (LP x MT x Média Geral)
      var chartTurmas = sheet.newChart()
        .setChartType(Charts.ChartType.COLUMN)
        .addRange(sheet.getRange(tHeaderRow, 1, tRows.length + 1, 4))
        .setNumHeaders(1)
        .setOption('title', 'Turmas — Comparativo LP x MT x Média Geral (%)')
        .setOption('legend', { position: 'bottom' })
        .setOption('vAxis', { format: '0%', minValue: 0, maxValue: 1 })
        .setOption('colors', ['#0369a1', '#15803d', '#1e3a8a'])
        .setOption('width', 560)
        .setOption('height', 290)
        .setPosition(48, colGrafico, 0, 0)
        .build();
      sheet.insertChart(chartTurmas);
      graficosCriados++;

      // Gráfico 5: Desempenho por Aluno
      var chartAlunos = sheet.newChart()
        .setChartType(Charts.ChartType.BAR)
        .addRange(sheet.getRange(aHeaderRow, 1, aRows.length + 1, 1))
        .addRange(sheet.getRange(aHeaderRow, 6, aRows.length + 1, 1))
        .setNumHeaders(1)
        .setOption('title', 'Desempenho por Aluno (%)')
        .setOption('legend', { position: 'none' })
        .setOption('hAxis', { format: '0%', minValue: 0, maxValue: 1 })
        .setOption('colors', ['#1d4ed8'])
        .setOption('width', 560)
        .setOption('height', Math.max(260, Math.min(540, 120 + aRows.length * 24)))
        .setPosition(64, colGrafico, 0, 0)
        .build();
      sheet.insertChart(chartAlunos);
      graficosCriados++;
    } catch (eCharts) {
      Logger.log('Aviso ao criar gráficos nativos em Painel_Desempenho: ' + eCharts);
    }
  }

  return {
    ok: true,
    aba: 'Painel_Desempenho',
    aguardando_lancamentos: semDados,
    total_respostas: linhas.length,
    total_descritores_lp: listaDescLp.length,
    total_descritores_mt: listaDescMt.length,
    total_turmas: listaTurmas.length,
    total_alunos: semDados ? 0 : listaAlunos.length,
    graficos_criados: graficosCriados
  };
}
