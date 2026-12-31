/**
 * Módulo de visualização limpa e exportação de simulados (client-side):
 * - Visualização limpa no aplicativo (Versão do Aluno / Versão do Professor)
 * - Geração local de PDF no navegador (sem salvar no Drive nem no servidor)
 * - Geração local de .docx (OOXML) para conversão nativa em Documentos Google
 * - Geração local de .pptx (OOXML) para conversão nativa em Apresentações Google
 * - Upload autenticado via OAuth do próprio professor para o Google Drive da conta dele
 *
 * Regras de privacidade e limpeza:
 * - Inclui EXCLUSIVAMENTE título, questões selecionadas, imagens e gabarito opcional.
 * - NUNCA inclui JSON, IDs internos, fonte/origem, hashes ou metadados do sistema.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SimuladoExport = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const MIME_GOOGLE_DOC = 'application/vnd.google-apps.document';
  const MIME_GOOGLE_SLIDES = 'application/vnd.google-apps.presentation';
  const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const MULTIPART_MAX_BYTES = 4.5 * 1024 * 1024;

  // ---------------------------------------------------------------------------
  // Sanitização estrita de conteúdo do simulado
  // ---------------------------------------------------------------------------
  function limparTextoXml(texto) {
    return String(texto ?? '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
  }

  function escapeHtml(texto) {
    return String(texto ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeXml(texto) {
    return limparTextoXml(texto)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function sanitizarNomeArquivo(titulo, fallback = 'Simulado') {
    const limpo = String(titulo || fallback)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9 _-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return limpo || fallback;
  }

  /**
   * Constrói o pacote estritamente limpo do simulado:
   * apenas título, flag incluirGabarito e lista numerada de questões
   * (enunciado, alternativas, gabarito opcional e imagem opcional).
   * Nenhum ID, fonte, origem, hash, descritor interno ou metadado do app entra aqui.
   */
  function montarPacoteLimpoSimulado(titulo, questoesBrutas, incluirGabarito = false) {
    const tituloLimpo = limparTextoXml(titulo || 'Simulado').trim() || 'Simulado';
    const incluirGab = Boolean(incluirGabarito);
    const lista = Array.isArray(questoesBrutas) ? questoesBrutas : [];

    const questoes = lista.map((q, idx) => {
      const alternativas = [
        ['A', q && q.alt_a],
        ['B', q && q.alt_b],
        ['C', q && q.alt_c],
        ['D', q && q.alt_d],
        ['E', q && q.alt_e]
      ]
        .map(([letra, texto]) => ({
          letra,
          texto: limparTextoXml(texto).trim()
        }))
        .filter((a) => a.texto.length > 0);

      const gabaritoRaw = String((q && q.gabarito) || '').trim().toUpperCase();
      const gabarito = /^[A-E]$/.test(gabaritoRaw) ? gabaritoRaw : '';

      const item = {
        numero: idx + 1,
        enunciado: limparTextoXml(q && q.enunciado).trim(),
        alternativas,
        gabarito,
        imagem: null
      };

      if (q && q.imagem && q.imagem.dataUrl) {
        item.imagem = {
          dataUrl: String(q.imagem.dataUrl),
          width: Number(q.imagem.width) || 640,
          height: Number(q.imagem.height) || 400
        };
      }

      return item;
    });

    return {
      titulo: tituloLimpo,
      incluirGabarito: incluirGab,
      questoes
    };
  }

  // ---------------------------------------------------------------------------
  // Conversão de Data URL para binário PNG/JPEG (OOXML)
  // ---------------------------------------------------------------------------
  function base64ParaUint8Array(base64) {
    if (typeof atob === 'function') {
      const bin = atob(base64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(base64, 'base64'));
    }
    throw new Error('Ambiente sem suporte a decodificação base64.');
  }

  function dataUrlParaImagemBinaria(dataUrl) {
    const raw = String(dataUrl || '').trim();
    const match = raw.match(/^data:(image\/(?:png|jpeg|jpg));base64,([A-Za-z0-9+/=\r\n]+)$/i);
    if (!match) return null;
    const mimeBruto = match[1].toLowerCase();
    const ext = mimeBruto === 'image/png' ? 'png' : 'jpeg';
    const mime = ext === 'png' ? 'image/png' : 'image/jpeg';
    const bytes = base64ParaUint8Array(match[2].replace(/\s+/g, ''));
    if (!bytes.length) return null;
    return { bytes, ext, mime };
  }

  function calcularTamanhoProporcionalEmu(widthPx, heightPx, maxWidthEmu, maxHeightEmu) {
    const w = Math.max(1, Number(widthPx) || 640);
    const h = Math.max(1, Number(heightPx) || 400);
    // 1 px @ 96 DPI = 9525 EMU
    let cx = Math.round(w * 9525);
    let cy = Math.round(h * 9525);
    const escalaW = cx > maxWidthEmu ? maxWidthEmu / cx : 1;
    const escalaH = cy > maxHeightEmu ? maxHeightEmu / cy : 1;
    const escala = Math.min(escalaW, escalaH, 1);
    cx = Math.max(95250, Math.round(cx * escala));
    cy = Math.max(95250, Math.round(cy * escala));
    return { cx, cy };
  }

  // ---------------------------------------------------------------------------
  // Empacotador ZIP puro (método STORE = 0, CRC-32 IEEE, UTF-8)
  // ---------------------------------------------------------------------------
  const CRC32_TABELA = (function () {
    const tab = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      tab[n] = c >>> 0;
    }
    return tab;
  })();

  function calcularCrc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC32_TABELA[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(String(str));
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(String(str), 'utf8'));
    }
    throw new Error('Ambiente sem suporte a codificação UTF-8.');
  }

  function criarZipUint8Array(arquivos) {
    const partesLocais = [];
    const partesCentrais = [];
    let offset = 0;

    for (const arq of arquivos) {
      const nomeBytes = utf8Bytes(arq.name);
      const dadosBytes = arq.data instanceof Uint8Array ? arq.data : utf8Bytes(arq.data);
      const crc = calcularCrc32(dadosBytes);
      const tamanho = dadosBytes.length;

      // Local File Header (30 bytes + nome)
      const localHeader = new Uint8Array(30 + nomeBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034B50, true); // signature
      lv.setUint16(4, 20, true);         // version needed (2.0)
      lv.setUint16(6, 0x0800, true);     // flags (UTF-8)
      lv.setUint16(8, 0, true);          // compression: STORE
      lv.setUint16(10, 0, true);         // mod time
      lv.setUint16(12, 0x5421, true);    // mod date
      lv.setUint32(14, crc, true);
      lv.setUint32(18, tamanho, true);
      lv.setUint32(22, tamanho, true);
      lv.setUint16(26, nomeBytes.length, true);
      lv.setUint16(28, 0, true);         // extra len
      localHeader.set(nomeBytes, 30);

      partesLocais.push(localHeader, dadosBytes);

      // Central Directory Header (46 bytes + nome)
      const centralHeader = new Uint8Array(46 + nomeBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014B50, true); // signature
      cv.setUint16(4, 20, true);         // version made by
      cv.setUint16(6, 20, true);         // version needed
      cv.setUint16(8, 0x0800, true);     // flags (UTF-8)
      cv.setUint16(10, 0, true);         // compression: STORE
      cv.setUint16(12, 0, true);         // mod time
      cv.setUint16(14, 0x5421, true);    // mod date
      cv.setUint32(16, crc, true);
      cv.setUint32(20, tamanho, true);
      cv.setUint32(24, tamanho, true);
      cv.setUint16(28, nomeBytes.length, true);
      cv.setUint16(30, 0, true);         // extra len
      cv.setUint16(32, 0, true);         // comment len
      cv.setUint16(34, 0, true);         // disk number
      cv.setUint16(36, 0, true);         // internal attrs
      cv.setUint32(38, 0, true);         // external attrs
      cv.setUint32(42, offset, true);    // relative offset of local header
      centralHeader.set(nomeBytes, 46);

      partesCentrais.push(centralHeader);
      offset += localHeader.length + dadosBytes.length;
    }

    let tamanhoCentral = 0;
    for (const c of partesCentrais) tamanhoCentral += c.length;

    // End of Central Directory Record (22 bytes)
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054B50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, arquivos.length, true);
    ev.setUint16(10, arquivos.length, true);
    ev.setUint32(12, tamanhoCentral, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    const total = offset + tamanhoCentral + eocd.length;
    const resultado = new Uint8Array(total);
    let pos = 0;
    for (const p of partesLocais) {
      resultado.set(p, pos);
      pos += p.length;
    }
    for (const c of partesCentrais) {
      resultado.set(c, pos);
      pos += c.length;
    }
    resultado.set(eocd, pos);
    return resultado;
  }

  // ---------------------------------------------------------------------------
  // Gerador DOCX (OOXML) limpo para conversão nativa em Documentos Google
  // ---------------------------------------------------------------------------
  function criarParagrafoDocx(texto, opcoes = {}) {
    const {
      negrito = false,
      tamanhoHalfPt = 22, // 11pt
      corHex = '0F172A',
      alinhamento = '',
      espacoAntes = 0,
      espacoDepois = 80,
      recuoEsquerda = 0,
      keepNext = false,
      bordaInferior = false
    } = opcoes;

    const pPrParts = [];
    if (alinhamento) pPrParts.push(`<w:jc w:val="${alinhamento}"/>`);
    if (keepNext) pPrParts.push('<w:keepNext/>');
    if (bordaInferior) {
      pPrParts.push('<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="4" w:color="1E3A8A"/></w:pBdr>');
    }
    pPrParts.push(`<w:spacing w:before="${espacoAntes}" w:after="${espacoDepois}" w:line="276" w:lineRule="auto"/>`);
    if (recuoEsquerda > 0) pPrParts.push(`<w:ind w:left="${recuoEsquerda}"/>`);

    const rPrParts = [
      '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>',
      `<w:sz w:val="${tamanhoHalfPt}"/>`,
      `<w:szCs w:val="${tamanhoHalfPt}"/>`,
      `<w:color w:val="${corHex}"/>`
    ];
    if (negrito) rPrParts.push('<w:b/><w:bCs/>');

    return `<w:p><w:pPr>${pPrParts.join('')}</w:pPr><w:r><w:rPr>${rPrParts.join('')}</w:rPr><w:t xml:space="preserve">${escapeXml(texto)}</w:t></w:r></w:p>`;
  }

  function criarParagrafoImagemDocx(rId, docPrId, cx, cy) {
    return (
      '<w:p>' +
        '<w:pPr><w:jc w:val="center"/><w:spacing w:before="80" w:after="120"/></w:pPr>' +
        '<w:r><w:drawing>' +
          '<wp:inline distT="0" distB="0" distL="0" distR="0">' +
            `<wp:extent cx="${cx}" cy="${cy}"/>` +
            '<wp:effectExtent l="0" t="0" r="0" b="0"/>' +
            `<wp:docPr id="${docPrId}" name="Figura ${docPrId}"/>` +
            '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
            '<a:graphic>' +
              '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
                '<pic:pic>' +
                  '<pic:nvPicPr>' +
                    `<pic:cNvPr id="${docPrId}" name="Figura ${docPrId}"/>` +
                    '<pic:cNvPicPr/>' +
                  '</pic:nvPicPr>' +
                  '<pic:blipFill>' +
                    `<a:blip r:embed="${rId}"/>` +
                    '<a:stretch><a:fillRect/></a:stretch>' +
                  '</pic:blipFill>' +
                  '<pic:spPr>' +
                    `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
                    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
                  '</pic:spPr>' +
                '</pic:pic>' +
              '</a:graphicData>' +
            '</a:graphic>' +
          '</wp:inline>' +
        '</w:drawing></w:r>' +
      '</w:p>'
    );
  }

  function gerarDocxSimulado(simulado) {
    const bodyParts = [];
    const rels = [
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    ];
    const arquivos = [];
    let nextRelId = 2;
    let nextImgIndex = 1;

    // Título limpo do simulado
    bodyParts.push(
      criarParagrafoDocx(simulado.titulo, {
        negrito: true,
        tamanhoHalfPt: 32,
        corHex: '1E3A8A',
        alinhamento: 'center',
        espacoAntes: 0,
        espacoDepois: 180,
        bordaInferior: true
      })
    );

    // Cabeçalho simples para o estudante na versão sem gabarito
    if (!simulado.incluirGabarito) {
      bodyParts.push(
        criarParagrafoDocx('Nome: ________________________________________________', {
          tamanhoHalfPt: 21,
          espacoAntes: 40,
          espacoDepois: 80
        })
      );
      bodyParts.push(
        criarParagrafoDocx('Turma: ______________________    Data: ____/____/______', {
          tamanhoHalfPt: 21,
          espacoAntes: 0,
          espacoDepois: 200
        })
      );
    }

    // Questões selecionadas (sem IDs internos e sem fonte/origem)
    const maxImgW = Math.round(5.7 * 914400);
    const maxImgH = Math.round(3.7 * 914400);

    for (const q of simulado.questoes) {
      const numStr = String(q.numero).padStart(2, '0');
      bodyParts.push(
        criarParagrafoDocx(`Questão ${numStr}`, {
          negrito: true,
          tamanhoHalfPt: 23,
          corHex: '1E3A8A',
          espacoAntes: 180,
          espacoDepois: 60,
          keepNext: true
        })
      );

      const linhasEnunciado = String(q.enunciado || '').split('\n');
      for (const linha of linhasEnunciado) {
        const txt = linha.trim();
        if (!txt) continue;
        bodyParts.push(
          criarParagrafoDocx(txt, {
            tamanhoHalfPt: 22,
            espacoAntes: 0,
            espacoDepois: 80
          })
        );
      }

      if (q.imagem && q.imagem.dataUrl) {
        const imgBin = dataUrlParaImagemBinaria(q.imagem.dataUrl);
        if (imgBin) {
          const rId = `rId${nextRelId++}`;
          const imgIdx = nextImgIndex++;
          const target = `media/image${imgIdx}.${imgBin.ext}`;
          arquivos.push({ name: `word/${target}`, data: imgBin.bytes });
          rels.push(
            `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${target}"/>`
          );
          const { cx, cy } = calcularTamanhoProporcionalEmu(q.imagem.width, q.imagem.height, maxImgW, maxImgH);
          bodyParts.push(criarParagrafoImagemDocx(rId, imgIdx, cx, cy));
        }
      }

      for (const alt of q.alternativas) {
        const ehCorreta = simulado.incluirGabarito && q.gabarito && alt.letra === q.gabarito;
        const linhaAlt = ehCorreta
          ? `(${alt.letra}) ${alt.texto}  [Gabarito]`
          : `(${alt.letra}) ${alt.texto}`;
        bodyParts.push(
          criarParagrafoDocx(linhaAlt, {
            negrito: ehCorreta,
            corHex: ehCorreta ? '166534' : '0F172A',
            tamanhoHalfPt: 21,
            recuoEsquerda: 280,
            espacoAntes: 20,
            espacoDepois: 45
          })
        );
      }
    }

    // Gabarito opcional ao final
    if (simulado.incluirGabarito) {
      bodyParts.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
      bodyParts.push(
        criarParagrafoDocx('Gabarito', {
          negrito: true,
          tamanhoHalfPt: 28,
          corHex: '1E3A8A',
          espacoAntes: 0,
          espacoDepois: 160,
          bordaInferior: true
        })
      );

      for (const q of simulado.questoes) {
        const numStr = String(q.numero).padStart(2, '0');
        bodyParts.push(
          criarParagrafoDocx(`Questão ${numStr}: ${q.gabarito || '—'}`, {
            negrito: true,
            tamanhoHalfPt: 22,
            espacoAntes: 20,
            espacoDepois: 50
          })
        );
      }
    }

    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document' +
      ' xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
      ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
      ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
      ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      `<w:body>${bodyParts.join('')}` +
      '<w:sectPr>' +
      '<w:pgSz w:w="11906" w:h="16838"/>' +
      '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>' +
      '</w:sectPr>' +
      '</w:body></w:document>';

    const stylesXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:docDefaults><w:rPrDefault><w:rPr>' +
      '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>' +
      '<w:sz w:val="22"/><w:szCs w:val="22"/>' +
      '</w:rPr></w:rPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
      '</w:styles>';

    const contentTypesXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '</Types>';

    const rootRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>';

    const docRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`;

    arquivos.unshift(
      { name: '[Content_Types].xml', data: contentTypesXml },
      { name: '_rels/.rels', data: rootRelsXml },
      { name: 'word/document.xml', data: documentXml },
      { name: 'word/styles.xml', data: stylesXml },
      { name: 'word/_rels/document.xml.rels', data: docRelsXml }
    );

    return criarZipUint8Array(arquivos);
  }

  // ---------------------------------------------------------------------------
  // Gerador PPTX (OOXML 16:9) limpo para conversão nativa em Apresentações Google
  // ---------------------------------------------------------------------------
  function criarShapeTextoPptx({ id, name, x, y, cx, cy, paragrafos, fillHex = '', valign = 't' }) {
    const fillXml = fillHex
      ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>`
      : '<a:noFill/>';

    const pXml = paragrafos.map((p) => {
      const algn = p.alinhamento ? ` algn="${p.alinhamento}"` : '';
      const spcAft = p.espacoDepoisPt !== undefined
        ? `<a:spcAft><a:spcPts val="${Math.round(p.espacoDepoisPt * 100)}"/></a:spcAft>`
        : '';
      const bAttr = p.negrito ? ' b="1"' : '';
      const sz = Math.round((p.tamanhoPt || 16) * 100);
      const cor = p.corHex || '0F172A';
      return (
        `<a:p><a:pPr${algn}>${spcAft}</a:pPr>` +
        `<a:r><a:rPr lang="pt-BR" sz="${sz}"${bAttr} dirty="0">` +
        `<a:solidFill><a:srgbClr val="${cor}"/></a:solidFill>` +
        '<a:latin typeface="Arial"/><a:cs typeface="Arial"/>' +
        `</a:rPr><a:t>${escapeXml(p.texto)}</a:t></a:r></a:p>`
      );
    }).join('');

    return (
      '<p:sp>' +
        '<p:nvSpPr>' +
          `<p:cNvPr id="${id}" name="${escapeXml(name)}"/>` +
          '<p:cNvSpPr txBox="1"/><p:nvPr/>' +
        '</p:nvSpPr>' +
        '<p:spPr>' +
          `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
          '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
          `${fillXml}<a:ln><a:noFill/></a:ln>` +
        '</p:spPr>' +
        '<p:txBody>' +
          `<a:bodyPr wrap="square" lIns="91440" tIns="54864" rIns="91440" bIns="54864" anchor="${valign}"/>` +
          '<a:lstStyle/>' +
          `${pXml}` +
        '</p:txBody>' +
      '</p:sp>'
    );
  }

  function criarPicPptx({ id, name, rId, x, y, cx, cy }) {
    return (
      '<p:pic>' +
        '<p:nvPicPr>' +
          `<p:cNvPr id="${id}" name="${escapeXml(name)}"/>` +
          '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>' +
          '<p:nvPr/>' +
        '</p:nvPicPr>' +
        '<p:blipFill>' +
          `<a:blip r:embed="${rId}"/>` +
          '<a:stretch><a:fillRect/></a:stretch>' +
        '</p:blipFill>' +
        '<p:spPr>' +
          `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
          '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
        '</p:spPr>' +
      '</p:pic>'
    );
  }

  function envolverSlideXml(shapesXml, bgHex = 'FFFFFF') {
    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld' +
      ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
      ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld>' +
        `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
        '<p:spTree>' +
          '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
          '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
          `${shapesXml}` +
        '</p:spTree>' +
      '</p:cSld>' +
      '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>' +
      '</p:sld>'
    );
  }

  function gerarPptxSimulado(simulado) {
    const SLIDE_W = 12192000; // 13.333 in (16:9)
    const SLIDE_H = 6858000;  // 7.5 in
    const slides = [];
    const mediaArquivos = [];
    let nextImgIndex = 1;

    // Slide 1: Capa limpa (sem metadados do app, sem IDs, sem fonte/origem)
    const subtituloCapa = simulado.incluirGabarito
      ? `${simulado.questoes.length} questão(ões) • Com gabarito`
      : `${simulado.questoes.length} questão(ões)`;

    const capaShapes = [
      criarShapeTextoPptx({
        id: 2,
        name: 'Faixa Superior',
        x: 0,
        y: 0,
        cx: SLIDE_W,
        cy: 340000,
        fillHex: '1E3A8A',
        paragrafos: [{ texto: ' ', tamanhoPt: 10 }]
      }),
      criarShapeTextoPptx({
        id: 3,
        name: 'Titulo',
        x: 914400,
        y: 2150000,
        cx: SLIDE_W - 1828800,
        cy: 1650000,
        valign: 'ctr',
        paragrafos: [
          {
            texto: simulado.titulo,
            tamanhoPt: 34,
            negrito: true,
            corHex: '1E3A8A',
            alinhamento: 'ctr',
            espacoDepoisPt: 14
          },
          {
            texto: subtituloCapa,
            tamanhoPt: 18,
            corHex: '475569',
            alinhamento: 'ctr'
          }
        ]
      })
    ].join('');

    slides.push({
      xml: envolverSlideXml(capaShapes, 'F8FAFC'),
      rels: [
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
      ]
    });

    // Slides das questões (1 questão por slide)
    for (const q of simulado.questoes) {
      const numStr = String(q.numero).padStart(2, '0');
      const imgBin = q.imagem && q.imagem.dataUrl ? dataUrlParaImagemBinaria(q.imagem.dataUrl) : null;
      const slideRels = [
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
      ];

      const totalChars = String(q.enunciado || '').length +
        q.alternativas.reduce((acc, a) => acc + a.texto.length + 6, 0);
      let fonteEnunc = imgBin ? 14 : 16;
      let fonteAlt = imgBin ? 13 : 15;
      if (totalChars > 550) {
        fonteEnunc = imgBin ? 11.5 : 13;
        fonteAlt = imgBin ? 11 : 12.5;
      } else if (totalChars > 350) {
        fonteEnunc = imgBin ? 12.5 : 14.5;
        fonteAlt = imgBin ? 12 : 13.5;
      }

      const paragrafosCorpo = [];
      for (const linha of String(q.enunciado || '').split('\n')) {
        const txt = linha.trim();
        if (!txt) continue;
        paragrafosCorpo.push({
          texto: txt,
          tamanhoPt: fonteEnunc,
          corHex: '0F172A',
          espacoDepoisPt: 6
        });
      }
      for (const alt of q.alternativas) {
        const ehCorreta = simulado.incluirGabarito && q.gabarito && alt.letra === q.gabarito;
        paragrafosCorpo.push({
          texto: ehCorreta ? `(${alt.letra}) ${alt.texto}  [Gabarito]` : `(${alt.letra}) ${alt.texto}`,
          tamanhoPt: fonteAlt,
          negrito: ehCorreta,
          corHex: ehCorreta ? '166534' : '1E293B',
          espacoDepoisPt: 4
        });
      }

      const shapes = [];
      // Cabeçalho limpo da questão
      shapes.push(
        criarShapeTextoPptx({
          id: 2,
          name: 'Cabecalho Questao',
          x: 0,
          y: 0,
          cx: SLIDE_W,
          cy: 760000,
          fillHex: '1E3A8A',
          valign: 'ctr',
          paragrafos: [
            {
              texto: `Questão ${numStr}`,
              tamanhoPt: 22,
              negrito: true,
              corHex: 'FFFFFF'
            }
          ]
        })
      );

      if (imgBin) {
        const imgIdx = nextImgIndex++;
        const mediaPath = `ppt/media/image${imgIdx}.${imgBin.ext}`;
        mediaArquivos.push({ name: mediaPath, data: imgBin.bytes });
        slideRels.push(
          `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${imgIdx}.${imgBin.ext}"/>`
        );

        // Coluna esquerda: texto
        shapes.push(
          criarShapeTextoPptx({
            id: 3,
            name: 'Texto Questao',
            x: 457200,
            y: 960000,
            cx: 6400000,
            cy: 5550000,
            paragrafos: paragrafosCorpo
          })
        );

        // Coluna direita: imagem centralizada proporcionalmente
        const boxX = 7080000;
        const boxY = 980000;
        const boxW = 4650000;
        const boxH = 5400000;
        const { cx, cy } = calcularTamanhoProporcionalEmu(q.imagem.width, q.imagem.height, boxW, boxH);
        const posX = boxX + Math.round((boxW - cx) / 2);
        const posY = boxY + Math.round((boxH - cy) / 2);

        shapes.push(
          criarPicPptx({
            id: 4,
            name: `Figura ${numStr}`,
            rId: 'rId2',
            x: posX,
            y: posY,
            cx,
            cy
          })
        );
      } else {
        shapes.push(
          criarShapeTextoPptx({
            id: 3,
            name: 'Texto Questao',
            x: 548640,
            y: 980000,
            cx: SLIDE_W - 1097280,
            cy: 5550000,
            paragrafos: paragrafosCorpo
          })
        );
      }

      slides.push({
        xml: envolverSlideXml(shapes.join(''), 'FFFFFF'),
        rels: slideRels
      });
    }

    // Slide final de Gabarito (somente quando incluirGabarito === true)
    if (simulado.incluirGabarito) {
      const porColuna = 12;
      const colunas = [];
      for (let i = 0; i < simulado.questoes.length; i += porColuna) {
        colunas.push(simulado.questoes.slice(i, i + porColuna));
      }
      const numCols = Math.min(Math.max(colunas.length, 1), 4);
      const colW = Math.floor((SLIDE_W - 1097280) / numCols);

      const gabShapes = [
        criarShapeTextoPptx({
          id: 2,
          name: 'Cabecalho Gabarito',
          x: 0,
          y: 0,
          cx: SLIDE_W,
          cy: 760000,
          fillHex: '166534',
          valign: 'ctr',
          paragrafos: [
            { texto: 'Gabarito', tamanhoPt: 22, negrito: true, corHex: 'FFFFFF' }
          ]
        })
      ];

      colunas.slice(0, 4).forEach((grupo, colIdx) => {
        gabShapes.push(
          criarShapeTextoPptx({
            id: 3 + colIdx,
            name: `Coluna Gabarito ${colIdx + 1}`,
            x: 548640 + colIdx * colW,
            y: 1020000,
            cx: colW - 120000,
            cy: 5400000,
            paragrafos: grupo.map((q) => ({
              texto: `Questão ${String(q.numero).padStart(2, '0')}: ${q.gabarito || '—'}`,
              tamanhoPt: 16,
              negrito: true,
              corHex: '0F172A',
              espacoDepoisPt: 6
            }))
          })
        );
      });

      slides.push({
        xml: envolverSlideXml(gabShapes.join(''), 'FFFFFF'),
        rels: [
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
        ]
      });
    }

    // Montagem da estrutura OOXML do PPTX
    const slideOverrides = slides.map((_, idx) =>
      `<Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    ).join('');

    const contentTypesXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
      `${slideOverrides}` +
      '</Types>';

    const rootRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
      '</Relationships>';

    const sldIdLstXml = slides.map((_, idx) =>
      `<p:sldId id="${256 + idx}" r:id="rId${idx + 2}"/>`
    ).join('');

    const presRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
      slides.map((_, idx) =>
        `<Relationship Id="rId${idx + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`
      ).join('') +
      '</Relationships>';

    const presentationXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:presentation' +
      ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
      ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
      `<p:sldIdLst>${sldIdLstXml}</p:sldIdLst>` +
      `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/>` +
      '<p:notesSz cx="6858000" cy="9144000"/>' +
      '</p:presentation>';

    const slideMasterXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sldMaster' +
      ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
      ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld>' +
        '<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>' +
        '<p:spTree>' +
          '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
          '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
        '</p:spTree>' +
      '</p:cSld>' +
      '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
      '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
      '</p:sldMaster>';

    const slideMasterRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
      '</Relationships>';

    const slideLayoutXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sldLayout' +
      ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
      ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"' +
      ' type="blank" preserve="1">' +
      '<p:cSld name="Blank">' +
        '<p:spTree>' +
          '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
          '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
        '</p:spTree>' +
      '</p:cSld>' +
      '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>' +
      '</p:sldLayout>';

    const slideLayoutRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
      '</Relationships>';

    const themeXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Tema Limpo">' +
      '<a:themeElements>' +
        '<a:clrScheme name="Limpo">' +
          '<a:dk1><a:srgbClr val="0F172A"/></a:dk1>' +
          '<a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
          '<a:dk2><a:srgbClr val="1E3A8A"/></a:dk2>' +
          '<a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>' +
          '<a:accent1><a:srgbClr val="1E3A8A"/></a:accent1>' +
          '<a:accent2><a:srgbClr val="15803D"/></a:accent2>' +
          '<a:accent3><a:srgbClr val="0369A1"/></a:accent3>' +
          '<a:accent4><a:srgbClr val="B45309"/></a:accent4>' +
          '<a:accent5><a:srgbClr val="475569"/></a:accent5>' +
          '<a:accent6><a:srgbClr val="334155"/></a:accent6>' +
          '<a:hlink><a:srgbClr val="1D4ED8"/></a:hlink>' +
          '<a:folHlink><a:srgbClr val="4338CA"/></a:folHlink>' +
        '</a:clrScheme>' +
        '<a:fontScheme name="Arial">' +
          '<a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
          '<a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>' +
        '</a:fontScheme>' +
        '<a:fmtScheme name="Padrao">' +
          '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
          '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
          '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
          '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>' +
        '</a:fmtScheme>' +
      '</a:themeElements>' +
      '</a:theme>';

    const arquivos = [
      { name: '[Content_Types].xml', data: contentTypesXml },
      { name: '_rels/.rels', data: rootRelsXml },
      { name: 'ppt/presentation.xml', data: presentationXml },
      { name: 'ppt/_rels/presentation.xml.rels', data: presRelsXml },
      { name: 'ppt/slideMasters/slideMaster1.xml', data: slideMasterXml },
      { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: slideMasterRelsXml },
      { name: 'ppt/slideLayouts/slideLayout1.xml', data: slideLayoutXml },
      { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: slideLayoutRelsXml },
      { name: 'ppt/theme/theme1.xml', data: themeXml }
    ];

    slides.forEach((sl, idx) => {
      const n = idx + 1;
      arquivos.push({ name: `ppt/slides/slide${n}.xml`, data: sl.xml });
      arquivos.push({
        name: `ppt/slides/_rels/slide${n}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sl.rels.join('')}</Relationships>`
      });
    });

    for (const m of mediaArquivos) {
      arquivos.push(m);
    }

    return criarZipUint8Array(arquivos);
  }

  // ---------------------------------------------------------------------------
  // Visualização limpa (HTML) para "Abrir no Aplicativo" e "Baixar PDF"
  // ---------------------------------------------------------------------------
  function renderizarBlocosHtmlLimpo(simulado, versaoProfessor) {
    const mostrarGab = Boolean(versaoProfessor);
    const fichaAluno = mostrarGab
      ? ''
      : `
        <div class="sim-doc-ficha">
          <div><strong>Nome:</strong> ______________________________________________________</div>
          <div class="sim-doc-ficha-row">
            <span><strong>Turma:</strong> __________________</span>
            <span><strong>Data:</strong> ____/____/______</span>
          </div>
        </div>
      `;

    const cabecalhoHtml = `
      <div class="sim-pdf-block sim-doc-header">
        <h1 class="sim-doc-title">${escapeHtml(simulado.titulo)}</h1>
        ${mostrarGab ? '<div class="sim-doc-version-tag">Versão do Professor (com gabarito)</div>' : ''}
        ${fichaAluno}
      </div>
    `;

    const questoesHtml = simulado.questoes.map((q) => {
      const numStr = String(q.numero).padStart(2, '0');
      const enuncHtml = escapeHtml(q.enunciado).replace(/\n/g, '<br>');
      const imgHtml = q.imagem && q.imagem.dataUrl
        ? `<div class="sim-doc-img"><img src="${escapeHtml(q.imagem.dataUrl)}" alt="Imagem da questão ${numStr}"></div>`
        : '';

      const altsHtml = q.alternativas.map((alt) => {
        const ehCorreta = mostrarGab && q.gabarito && alt.letra === q.gabarito;
        return `<li class="${ehCorreta ? 'sim-doc-alt-correta' : ''}"><strong>(${escapeHtml(alt.letra)})</strong> ${escapeHtml(alt.texto)}</li>`;
      }).join('');

      return `
        <article class="sim-pdf-block sim-doc-questao">
          <div class="sim-doc-q-titulo">Questão ${numStr}</div>
          <div class="sim-doc-q-enunciado">${enuncHtml}</div>
          ${imgHtml}
          <ul class="sim-doc-alts">${altsHtml}</ul>
        </article>
      `;
    }).join('');

    const gabaritoHtml = mostrarGab
      ? `
        <section class="sim-pdf-block sim-doc-gabarito" data-page-break="before">
          <h2>Gabarito</h2>
          <div class="sim-doc-gabarito-grid">
            ${simulado.questoes.map((q) => `
              <div class="sim-doc-gab-item">
                <span>Questão ${String(q.numero).padStart(2, '0')}</span>
                <strong>${escapeHtml(q.gabarito || '—')}</strong>
              </div>
            `).join('')}
          </div>
        </section>
      `
      : '';

    return `${cabecalhoHtml}${questoesHtml}${gabaritoHtml}`;
  }

  async function aguardarImagensNoElemento(container) {
    const imgs = [...container.querySelectorAll('img')];
    await Promise.all(imgs.map((img) => {
      if (img.complete && img.naturalWidth > 0) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => resolve();
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
        setTimeout(done, 4000);
      });
    }));
  }

  function imprimirFallbackPdfLocal(simulado, versaoProfessor) {
    const conteudo = renderizarBlocosHtmlLimpo(simulado, versaoProfessor);
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(simulado.titulo)}</title>
  <style>
    @page { size: A4; margin: 16mm 15mm 18mm 15mm; }
    body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; font-size: 11pt; line-height: 1.45; margin: 0; }
    .sim-doc-header { border-bottom: 2px solid #1e3a8a; padding-bottom: 10px; margin-bottom: 14px; }
    .sim-doc-title { margin: 0 0 6px; font-size: 16pt; color: #1e3a8a; text-align: center; }
    .sim-doc-version-tag { text-align: center; font-size: 9.5pt; font-weight: bold; color: #166534; margin-bottom: 6px; }
    .sim-doc-ficha { border: 1px solid #94a3b8; border-radius: 6px; padding: 8px 10px; font-size: 10pt; margin-top: 8px; }
    .sim-doc-ficha-row { display: flex; justify-content: space-between; margin-top: 6px; }
    .sim-doc-questao { break-inside: avoid; page-break-inside: avoid; border-bottom: 1px solid #e2e8f0; padding: 10px 0; }
    .sim-doc-q-titulo { font-weight: bold; color: #1e3a8a; margin-bottom: 5px; }
    .sim-doc-q-enunciado { margin-bottom: 8px; text-align: justify; }
    .sim-doc-img { text-align: center; margin: 8px 0; }
    .sim-doc-img img { max-width: 100%; max-height: 360px; height: auto; width: auto; }
    .sim-doc-alts { list-style: none; padding: 0; margin: 6px 0 0; }
    .sim-doc-alts li { padding: 3px 6px; margin: 2px 0; border-radius: 4px; }
    .sim-doc-alt-correta { background: #dcfce7; color: #166534; font-weight: bold; }
    .sim-doc-gabarito { page-break-before: always; break-before: page; padding-top: 8px; }
    .sim-doc-gabarito h2 { color: #1e3a8a; border-bottom: 2px solid #1e3a8a; padding-bottom: 4px; margin: 0 0 12px; }
    .sim-doc-gabarito-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
    .sim-doc-gab-item { border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 10px; display: flex; justify-content: space-between; }
  </style>
</head>
<body>${conteudo}</body>
</html>`);
    doc.close();

    return new Promise((resolve) => {
      const finalizar = () => {
        try {
          iframe.contentWindow.focus();
          iframe.contentWindow.print();
        } finally {
          setTimeout(() => {
            if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
            resolve({ metodo: 'print' });
          }, 1000);
        }
      };
      setTimeout(finalizar, 350);
    });
  }

  /**
   * Gera e baixa o PDF localmente no navegador (zero upload para o Drive/servidor).
   * Usa jsPDF + html2canvas bloco a bloco para preservar símbolos matemáticos,
   * imagens e evitar corte de questões entre páginas; cai para impressão A4 local
   * se as bibliotecas CDN não estiverem disponíveis.
   */
  async function baixarPdfLocalSimulado(simulado, onProgresso) {
    const versaoProfessor = Boolean(simulado.incluirGabarito);
    const JsPdfCtor = typeof window !== 'undefined' && window.jspdf && window.jspdf.jsPDF;
    const html2canvasFn = typeof window !== 'undefined' && window.html2canvas;

    if (!JsPdfCtor || !html2canvasFn) {
      return imprimirFallbackPdfLocal(simulado, versaoProfessor);
    }

    const host = document.createElement('div');
    host.className = 'sim-pdf-offscreen';
    host.setAttribute('aria-hidden', 'true');
    host.innerHTML = renderizarBlocosHtmlLimpo(simulado, versaoProfessor);
    document.body.appendChild(host);

    try {
      await aguardarImagensNoElemento(host);

      const pdf = new JsPdfCtor({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageW = 210;
      const pageH = 297;
      const marginX = 14;
      const marginTop = 14;
      const marginBottom = 16;
      const usableW = pageW - marginX * 2;
      const usableH = pageH - marginTop - marginBottom;

      let cursorY = marginTop;
      const blocos = [...host.querySelectorAll('.sim-pdf-block')];

      for (let i = 0; i < blocos.length; i++) {
        const bloco = blocos[i];
        if (typeof onProgresso === 'function') {
          onProgresso(i + 1, blocos.length);
        }

        if (bloco.dataset.pageBreak === 'before' && cursorY > marginTop + 1) {
          pdf.addPage();
          cursorY = marginTop;
        }

        const canvas = await html2canvasFn(bloco, {
          scale: 2,
          backgroundColor: '#ffffff',
          useCORS: true,
          logging: false
        });

        let drawW = usableW;
        let drawH = (canvas.height * drawW) / canvas.width;

        // Se o bloco exceder a altura útil da página, ajusta proporcionalmente
        if (drawH > usableH) {
          const fator = usableH / drawH;
          drawH = usableH;
          drawW = drawW * fator;
        }

        if (cursorY + drawH > pageH - marginBottom && cursorY > marginTop + 1) {
          pdf.addPage();
          cursorY = marginTop;
        }

        const xPos = marginX + (usableW - drawW) / 2;
        const imgData = canvas.toDataURL('image/png');
        pdf.addImage(imgData, 'PNG', xPos, cursorY, drawW, drawH, undefined, 'FAST');
        cursorY += drawH + 2.5;
      }

      const totalPaginas = pdf.getNumberOfPages();
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(8.5);
      pdf.setTextColor(100, 116, 139);
      for (let p = 1; p <= totalPaginas; p++) {
        pdf.setPage(p);
        pdf.text(`Página ${p} de ${totalPaginas}`, pageW - marginX, pageH - 8, { align: 'right' });
      }

      const sufixo = versaoProfessor ? '_Professor' : '_Aluno';
      const nomeArquivo = `${sanitizarNomeArquivo(simulado.titulo, 'Simulado')}${sufixo}.pdf`;
      pdf.save(nomeArquivo);
      return { metodo: 'jspdf', nomeArquivo };
    } finally {
      if (host.parentNode) host.parentNode.removeChild(host);
    }
  }

  // ---------------------------------------------------------------------------
  // Upload autenticado direto para o Google Drive da conta do professor (OAuth)
  // ---------------------------------------------------------------------------
  async function criarArquivoNoDriveDoUsuario({ accessToken, nomeArquivo, targetMimeType, sourceMimeType, bytes }) {
    if (!accessToken) {
      const err = new Error('Autorização da conta Google não encontrada.');
      err.code = 'OAUTH_MISSING_TOKEN';
      throw err;
    }

    const metadata = {
      name: String(nomeArquivo || 'Simulado').trim() || 'Simulado',
      mimeType: targetMimeType
      // Sem "parents": cria exclusivamente no "Meu Drive" da conta Google autenticada do professor
    };

    let resp;
    if (bytes.byteLength <= MULTIPART_MAX_BYTES) {
      const boundary = 'simulado_boundary_' + Math.random().toString(36).slice(2, 12);
      const corpo = new Blob([
        `--${boundary}\r\n`,
        'Content-Type: application/json; charset=UTF-8\r\n\r\n',
        JSON.stringify(metadata),
        `\r\n--${boundary}\r\n`,
        `Content-Type: ${sourceMimeType}\r\n\r\n`,
        bytes,
        `\r\n--${boundary}--`
      ]);

      resp = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`
          },
          body: corpo
        }
      );
    } else {
      // Upload resumable para simulados grandes (> 4,5 MB) com muitas imagens em alta nitidez
      const initResp = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': sourceMimeType,
            'X-Upload-Content-Length': String(bytes.byteLength)
          },
          body: JSON.stringify(metadata)
        }
      );

      if (!initResp.ok) {
        const errInit = new Error('Falha ao iniciar o envio para o Google Drive.');
        errInit.httpStatus = initResp.status;
        throw errInit;
      }

      const uploadUrl = initResp.headers.get('Location');
      if (!uploadUrl) {
        throw new Error('O Google Drive não retornou o endereço de envio.');
      }

      resp = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': sourceMimeType
        },
        body: new Blob([bytes], { type: sourceMimeType })
      });
    }

    if (!resp.ok) {
      const err = new Error('Não foi possível criar o arquivo na sua conta Google.');
      err.httpStatus = resp.status;
      throw err;
    }

    const dados = await resp.json();
    if (!dados || !dados.id) {
      throw new Error('Resposta incompleta do Google Drive ao criar o arquivo.');
    }

    const urlPadrao = targetMimeType === MIME_GOOGLE_SLIDES
      ? `https://docs.google.com/presentation/d/${encodeURIComponent(dados.id)}/edit`
      : `https://docs.google.com/document/d/${encodeURIComponent(dados.id)}/edit`;

    return {
      id: dados.id,
      name: dados.name || metadata.name,
      url: dados.webViewLink || urlPadrao
    };
  }

  return {
    MIME_GOOGLE_DOC,
    MIME_GOOGLE_SLIDES,
    MIME_DOCX,
    MIME_PPTX,
    sanitizarNomeArquivo,
    montarPacoteLimpoSimulado,
    criarZipUint8Array,
    gerarDocxSimulado,
    gerarPptxSimulado,
    renderizarBlocosHtmlLimpo,
    baixarPdfLocalSimulado,
    criarArquivoNoDriveDoUsuario
  };
});
