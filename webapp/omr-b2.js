/**
 * Módulo nativo "Corrigir Gabarito" (OMR) do repositório b2.
 * - 100% independente dentro do b2 (sem vínculo com outros repositórios).
 * - Geometria determinística compartilhada entre o Cartão OMR imprimível (PDF/A4)
 *   e o leitor de câmera local em Canvas/JS.
 * - 4 âncoras fiduciais nos cantos + homografia projetiva 3x3 + binarização adaptativa
 *   para leitura robusta de bolhas A-D / A-E no celular.
 * - Nunca expõe fonte/origem, IDs internos nem dados de Vinculos_Google.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.B2Omr = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // Dimensões A4 em milímetros
  const PAGE_W_MM = 210;
  const PAGE_H_MM = 297;

  // Retângulo definido pelos CENTROS das 4 âncoras fiduciais (em mm)
  const FRAME_X_MM = 20;
  const FRAME_Y_MM = 62;
  const FRAME_W_MM = 170;
  const FRAME_H_MM = 214;
  const ANCHOR_SIZE_MM = 10;

  function codigoQuestao(num) {
    return 'Q' + String(num).padStart(2, '0');
  }

  function limparTexto(valor) {
    return String(valor ?? '')
      .replace(/[\x00-\x1F\uFFFE\uFFFF]/g, ' ')
      .replace(/\bSAEB\s*[/\-–—]?\s*SAEB\b/gi, 'SAEB / SAEPE')
      .replace(/\bSAEPE\s*[/\-–—]?\s*SAEPE\b/gi, 'SAEB / SAEPE')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function sanitizarNomeArquivo(titulo, fallback = 'Folha_Resposta_OMR') {
    const limpo = String(titulo || fallback)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9 _-]+/g, ' ')
      .replace(/\s+/g, '_')
      .trim()
      .slice(0, 70);
    return limpo || fallback;
  }

  function normalizarDisciplinaSigla(disciplina, descritor, titulo) {
    const d = String(disciplina || '').trim().toUpperCase();
    if (d === 'LP' || d.includes('PORT') || d.includes('LINGUA') || d.includes('LÍNGUA')) return 'LP';
    if (d === 'MT' || d.includes('MAT')) return 'MT';
    const desc = String(descritor || '').trim().toUpperCase();
    if (/^LP\b|^LP[-_]/.test(desc)) return 'LP';
    if (/^MT\b|^MT[-_]/.test(desc)) return 'MT';
    const tit = String(titulo || '').trim().toUpperCase();
    if (tit.includes('PORTUGUES') || tit.includes('LÍNGUA') || tit.includes('LINGUA') || /\bLP\b/.test(tit)) return 'LP';
    return 'MT';
  }

  /**
   * Extrai exclusivamente os dados pedagógicos necessários do simulado do b2:
   * título, número sequencial, disciplina (LP/MT), descritor, gabarito oficial e alternativas (A-D ou A-E).
   * Sem fonte/origem, sem IDs internos e sem metadados de sistema.
   */
  function prepararSimuladoOmr(titulo, questoesSelecionadas, forcarCincoOpcoes = null, disciplinaPadrao = '') {
    const lista = Array.isArray(questoesSelecionadas) ? questoesSelecionadas : [];
    const temAltE = lista.some((q) => String((q && q.alt_e) || '').trim().length > 0);
    const usarCinco = forcarCincoOpcoes === null ? temAltE : Boolean(forcarCincoOpcoes);
    const letras = usarCinco ? ['A', 'B', 'C', 'D', 'E'] : ['A', 'B', 'C', 'D'];
    const tituloLimpo = limparTexto(titulo || 'Simulado SAEB / SAEPE — 9º ano') || 'Simulado SAEB / SAEPE — 9º ano';

    const questoes = lista.map((q, idx) => {
      const numero = idx + 1;
      const gabRaw = String((q && q.gabarito) || '').trim().toUpperCase();
      const desc = limparTexto((q && q.descritor) || 'Geral') || 'Geral';
      const disc = normalizarDisciplinaSigla((q && q.disciplina) || disciplinaPadrao, desc, tituloLimpo);
      return {
        numero,
        codigo: codigoQuestao(numero),
        disciplina: disc,
        descritor: desc,
        gabarito: letras.includes(gabRaw) ? gabRaw : (/^[A-E]$/.test(gabRaw) ? gabRaw : '')
      };
    });

    return {
      titulo: tituloLimpo,
      disciplina: (questoes[0] && questoes[0].disciplina) || normalizarDisciplinaSigla(disciplinaPadrao, '', tituloLimpo),
      letras,
      questoes
    };
  }

  /**
   * Calcula a geometria exata (em mm e normalizada [0..1] em relação aos 4 centros
   * das âncoras fiduciais) para o número exato de questões do simulado.
   */
  function calcularGeometriaCartaoOmr(totalQuestoes, letras) {
    const n = Math.max(1, Math.min(100, Number(totalQuestoes) || 1));
    const opts = Array.isArray(letras) && letras.length >= 4 ? letras.slice(0, 5) : ['A', 'B', 'C', 'D'];

    let colunas = 1;
    if (n > 60) colunas = 4;
    else if (n > 40) colunas = 3;
    else if (n > 15) colunas = 2;

    const linhasPorColuna = Math.ceil(n / colunas);

    // Área útil interna dentro do quadro fiducial (margem segura longe das 4 âncoras)
    const innerPadX = 11;
    const innerPadTop = 14;
    const innerPadBottom = 11;

    const usableW = FRAME_W_MM - innerPadX * 2;
    const usableH = FRAME_H_MM - innerPadTop - innerPadBottom;
    const colGap = colunas > 1 ? (colunas >= 4 ? 5 : 8) : 0;
    const colW = (usableW - colGap * (colunas - 1)) / colunas;
    const rowStep = Math.min(11.2, usableH / Math.max(linhasPorColuna, 1));

    const labelW = colunas >= 4 ? 9.5 : 13;
    const bubblesAreaW = Math.max(18, colW - labelW - 2);
    const bubbleStepX = bubblesAreaW / opts.length;
    const bubbleRadiusMm = Math.max(
      1.85,
      Math.min(3.15, Math.min(rowStep * 0.34, bubbleStepX * 0.36))
    );

    const itens = [];
    for (let i = 0; i < n; i++) {
      const numero = i + 1;
      const col = Math.floor(i / linhasPorColuna);
      const row = i % linhasPorColuna;
      const colLeft = FRAME_X_MM + innerPadX + col * (colW + colGap);
      const cyMm = FRAME_Y_MM + innerPadTop + row * rowStep + rowStep * 0.5;

      const bolhas = opts.map((letra, lIdx) => {
        const cxMm = colLeft + labelW + bubbleStepX * (lIdx + 0.5);
        return {
          letra,
          cxMm,
          cyMm,
          u: (cxMm - FRAME_X_MM) / FRAME_W_MM,
          v: (cyMm - FRAME_Y_MM) / FRAME_H_MM,
          ru: bubbleRadiusMm / FRAME_W_MM,
          rv: bubbleRadiusMm / FRAME_H_MM
        };
      });

      itens.push({
        numero,
        codigo: codigoQuestao(numero),
        col,
        row,
        labelXMm: colLeft,
        cyMm,
        bolhas
      });
    }

    // Centros exatos das 4 âncoras fiduciais em mm
    const ancorasMm = {
      tl: { x: FRAME_X_MM, y: FRAME_Y_MM },
      tr: { x: FRAME_X_MM + FRAME_W_MM, y: FRAME_Y_MM },
      br: { x: FRAME_X_MM + FRAME_W_MM, y: FRAME_Y_MM + FRAME_H_MM },
      bl: { x: FRAME_X_MM, y: FRAME_Y_MM + FRAME_H_MM }
    };

    return {
      pageW: PAGE_W_MM,
      pageH: PAGE_H_MM,
      frame: { x: FRAME_X_MM, y: FRAME_Y_MM, w: FRAME_W_MM, h: FRAME_H_MM },
      anchorSizeMm: ANCHOR_SIZE_MM,
      ancorasMm,
      colunas,
      linhasPorColuna,
      rowStepMm: rowStep,
      bubbleRadiusMm,
      letras: opts,
      itens
    };
  }

  // ---------------------------------------------------------------------------
  // Gerador de Folha-Resposta (Cartão OMR) imprimível em PDF/A4 (vetorial)
  // ---------------------------------------------------------------------------
  function desenharAncoraPdf(doc, cx, cy, sizeMm) {
    const half = sizeMm / 2;
    const innerWhite = sizeMm * 0.62;
    const innerDot = sizeMm * 0.30;

    // Quadrado externo preto
    doc.setFillColor(15, 23, 42);
    doc.rect(cx - half, cy - half, sizeMm, sizeMm, 'F');
    // Anel interno branco
    doc.setFillColor(255, 255, 255);
    doc.rect(cx - innerWhite / 2, cy - innerWhite / 2, innerWhite, innerWhite, 'F');
    // Núcleo preto concêntrico
    doc.setFillColor(15, 23, 42);
    doc.rect(cx - innerDot / 2, cy - innerDot / 2, innerDot, innerDot, 'F');
  }

  function imprimirFallbackCartaoOmr(simuladoOmr, geom) {
    const svgAncora = (cx, cy) => {
      const s = geom.anchorSizeMm;
      const w = s * 0.62;
      const d = s * 0.30;
      return (
        `<rect x="${cx - s / 2}" y="${cy - s / 2}" width="${s}" height="${s}" fill="#0f172a"/>` +
        `<rect x="${cx - w / 2}" y="${cy - w / 2}" width="${w}" height="${w}" fill="#ffffff"/>` +
        `<rect x="${cx - d / 2}" y="${cy - d / 2}" width="${d}" height="${d}" fill="#0f172a"/>`
      );
    };

    const ancorasSvg =
      svgAncora(geom.ancorasMm.tl.x, geom.ancorasMm.tl.y) +
      svgAncora(geom.ancorasMm.tr.x, geom.ancorasMm.tr.y) +
      svgAncora(geom.ancorasMm.br.x, geom.ancorasMm.br.y) +
      svgAncora(geom.ancorasMm.bl.x, geom.ancorasMm.bl.y);

    const itensSvg = geom.itens.map((it) => {
      const numLabel = `<text x="${it.labelXMm}" y="${it.cyMm + 1.1}" font-size="3.1" font-weight="bold" fill="#0f172a">${String(it.numero).padStart(2, '0')}</text>`;
      const bolhas = it.bolhas.map((b) => (
        `<circle cx="${b.cxMm}" cy="${b.cyMm}" r="${geom.bubbleRadiusMm}" fill="#ffffff" stroke="#0f172a" stroke-width="0.4"/>` +
        `<text x="${b.cxMm}" y="${b.cyMm + 0.95}" text-anchor="middle" font-size="2.3" fill="#475569">${b.letra}</text>`
      )).join('');
      return numLabel + bolhas;
    }).join('');

    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>Folha-Resposta</title>
<style>@page{size:A4;margin:0;}body{margin:0;padding:0;font-family:Arial,sans-serif;}svg{width:210mm;height:297mm;display:block;}</style>
</head><body>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 297">
  <rect x="0" y="0" width="210" height="297" fill="#ffffff"/>
  <text x="105" y="18" text-anchor="middle" font-size="5.5" font-weight="bold" fill="#1e3a8a">${esc(simuladoOmr.titulo.slice(0, 68))}</text>
  <text x="105" y="24" text-anchor="middle" font-size="3.4" fill="#334155">FOLHA-RESPOSTA (CARTÃO OMR) • ${simuladoOmr.questoes.length} QUESTÕES</text>
  <rect x="16" y="28" width="178" height="23" rx="2" fill="none" stroke="#64748b" stroke-width="0.35"/>
  <text x="20" y="36" font-size="3.4" fill="#0f172a">Aluno: ________________________________________________________________</text>
  <text x="20" y="45" font-size="3.4" fill="#0f172a">Turma: ___________________________     Data: ____ / ____ / ________</text>
  <text x="105" y="56" text-anchor="middle" font-size="2.8" fill="#475569">Preencha completamente o círculo da alternativa escolhida com caneta escura (preta ou azul).</text>
  ${ancorasSvg}
  ${itensSvg}
</svg></body></html>`);
    doc.close();

    return new Promise((resolve) => {
      setTimeout(() => {
        try {
          iframe.contentWindow.focus();
          iframe.contentWindow.print();
        } finally {
          setTimeout(() => {
            if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
            resolve({ metodo: 'print' });
          }, 900);
        }
      }, 250);
    });
  }

  async function baixarFolhaRespostaPdf(simuladoOmr) {
    if (!simuladoOmr || !simuladoOmr.questoes || !simuladoOmr.questoes.length) {
      throw new Error('Não há questões no simulado selecionado para gerar a Folha-Resposta.');
    }

    const geom = calcularGeometriaCartaoOmr(simuladoOmr.questoes.length, simuladoOmr.letras);
    const JsPdfCtor = typeof window !== 'undefined' && window.jspdf && window.jspdf.jsPDF;
    if (!JsPdfCtor) {
      return imprimirFallbackCartaoOmr(simuladoOmr, geom);
    }

    const doc = new JsPdfCtor({ orientation: 'portrait', unit: 'mm', format: 'a4' });

    // Cabeçalho limpo (Título, Turma, Aluno — sem fonte/origem nem IDs internos)
    doc.setTextColor(30, 58, 138);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    const tituloLinhas = doc.splitTextToSize(simuladoOmr.titulo, 174);
    doc.text(tituloLinhas[0] || 'Simulado SAEB / SAEPE — 9º ano', PAGE_W_MM / 2, 17, { align: 'center' });

    doc.setTextColor(51, 65, 85);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.text(
      `FOLHA-RESPOSTA (CARTAO OMR) - ${simuladoOmr.questoes.length} QUESTOES`,
      PAGE_W_MM / 2,
      23,
      { align: 'center' }
    );

    // Quadro de identificação do estudante
    doc.setDrawColor(100, 116, 139);
    doc.setLineWidth(0.35);
    doc.roundedRect(16, 27, 178, 22, 2, 2, 'S');

    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.text('Aluno:', 20, 34.5);
    doc.setDrawColor(148, 163, 184);
    doc.line(33, 35, 189, 35);

    doc.text('Turma:', 20, 43.5);
    doc.line(34, 44, 112, 44);

    doc.text('Data:', 122, 43.5);
    doc.line(133, 44, 189, 44);

    // Instrução de preenchimento
    doc.setTextColor(71, 85, 105);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.2);
    doc.text(
      'Preencha completamente o circulo da alternativa escolhida com caneta escura (preta ou azul). Nao rasure as marcas dos cantos.',
      PAGE_W_MM / 2,
      54.2,
      { align: 'center' }
    );

    // 4 âncoras fiduciais nos cantos
    desenharAncoraPdf(doc, geom.ancorasMm.tl.x, geom.ancorasMm.tl.y, geom.anchorSizeMm);
    desenharAncoraPdf(doc, geom.ancorasMm.tr.x, geom.ancorasMm.tr.y, geom.anchorSizeMm);
    desenharAncoraPdf(doc, geom.ancorasMm.br.x, geom.ancorasMm.br.y, geom.anchorSizeMm);
    desenharAncoraPdf(doc, geom.ancorasMm.bl.x, geom.ancorasMm.bl.y, geom.anchorSizeMm);

    // Cabeçalho das letras por coluna (discreto acima da primeira linha)
    const colunasVistas = new Set();
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(30, 58, 138);
    for (const it of geom.itens) {
      if (colunasVistas.has(it.col)) continue;
      colunasVistas.add(it.col);
      const yCab = it.cyMm - geom.rowStepMm * 0.62;
      for (const b of it.bolhas) {
        doc.text(b.letra, b.cxMm, yCab, { align: 'center' });
      }
    }

    // Grade de questões e bolhas A-D / A-E
    const fontNum = geom.colunas >= 4 ? 7.8 : 9;
    const fontLetra = geom.bubbleRadiusMm < 2.2 ? 6.2 : 7.2;

    for (const it of geom.itens) {
      // Faixa zebrada ultra-suave para ajudar o estudante a não errar a linha (não afeta OMR)
      if (it.row % 2 === 1) {
        const xStart = it.labelXMm - 1;
        const xEnd = it.bolhas[it.bolhas.length - 1].cxMm + geom.bubbleRadiusMm + 1.5;
        doc.setFillColor(246, 248, 252);
        doc.rect(xStart, it.cyMm - geom.rowStepMm * 0.44, xEnd - xStart, geom.rowStepMm * 0.88, 'F');
      }

      doc.setTextColor(15, 23, 42);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(fontNum);
      doc.text(String(it.numero).padStart(2, '0'), it.labelXMm, it.cyMm + 1.0);

      for (const b of it.bolhas) {
        doc.setDrawColor(30, 41, 59);
        doc.setLineWidth(0.38);
        doc.setFillColor(255, 255, 255);
        doc.circle(b.cxMm, b.cyMm, geom.bubbleRadiusMm, 'FD');

        doc.setTextColor(100, 116, 139);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(fontLetra);
        doc.text(b.letra, b.cxMm, b.cyMm + 0.85, { align: 'center' });
      }
    }

    const nomeArquivo = `${sanitizarNomeArquivo(simuladoOmr.titulo)}_Folha_Resposta_OMR.pdf`;
    doc.save(nomeArquivo);
    return { metodo: 'jspdf', nomeArquivo };
  }

  // ---------------------------------------------------------------------------
  // Motor OMR em Canvas/JS: Homografia 3x3, Detecção de 4 Âncoras e Leitura de Bolhas
  // ---------------------------------------------------------------------------
  function resolverSistemaLinear(A, b) {
    const n = b.length;
    const M = A.map((row, i) => [...row, b[i]]);

    for (let col = 0; col < n; col++) {
      let maxRow = col;
      let maxVal = Math.abs(M[col][col]);
      for (let r = col + 1; r < n; r++) {
        const v = Math.abs(M[r][col]);
        if (v > maxVal) {
          maxVal = v;
          maxRow = r;
        }
      }
      if (maxVal < 1e-10) return null;
      if (maxRow !== col) {
        const tmp = M[col];
        M[col] = M[maxRow];
        M[maxRow] = tmp;
      }
      const pivo = M[col][col];
      for (let j = col; j <= n; j++) M[col][j] /= pivo;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const fator = M[r][col];
        for (let j = col; j <= n; j++) {
          M[r][j] -= fator * M[col][j];
        }
      }
    }

    return M.map((row) => row[n]);
  }

  /**
   * Calcula a matriz de homografia 3x3 que mapeia o quadrado unitário:
   * (0,0)->tl, (1,0)->tr, (1,1)->br, (0,1)->bl
   */
  function calcularHomografiaDoUnitario(quad) {
    const src = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1]
    ];
    const dst = [
      [quad.tl.x, quad.tl.y],
      [quad.tr.x, quad.tr.y],
      [quad.br.x, quad.br.y],
      [quad.bl.x, quad.bl.y]
    ];

    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const [u, v] = src[i];
      const [x, y] = dst[i];
      A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
      b.push(y);
    }

    const h = resolverSistemaLinear(A, b);
    if (!h) return null;
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function aplicarHomografia(H, u, v) {
    const w = H[6] * u + H[7] * v + H[8];
    if (Math.abs(w) < 1e-9) return { x: 0, y: 0 };
    return {
      x: (H[0] * u + H[1] * v + H[2]) / w,
      y: (H[3] * u + H[4] * v + H[5]) / w
    };
  }

  function rgbaParaCinza(data, width, height) {
    const gray = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    return gray;
  }

  /**
   * Binarização adaptativa rápida (Bradley-Roth via imagem integral).
   * Retorna Uint8Array (1 = pixel escuro, 0 = claro).
   */
  function binarizarAdaptativo(gray, width, height) {
    const integral = new Float64Array((width + 1) * (height + 1));
    const stride = width + 1;

    for (let y = 1; y <= height; y++) {
      let rowSum = 0;
      const rowOff = (y - 1) * width;
      const intRow = y * stride;
      const intPrev = (y - 1) * stride;
      for (let x = 1; x <= width; x++) {
        rowSum += gray[rowOff + x - 1];
        integral[intRow + x] = integral[intPrev + x] + rowSum;
      }
    }

    const bin = new Uint8Array(width * height);
    const raio = Math.max(8, Math.round(Math.min(width, height) / 22));
    const fator = 0.84;

    for (let y = 0; y < height; y++) {
      const y1 = Math.max(0, y - raio);
      const y2 = Math.min(height - 1, y + raio);
      const intY1 = y1 * stride;
      const intY2 = (y2 + 1) * stride;
      const rowOff = y * width;

      for (let x = 0; x < width; x++) {
        const x1 = Math.max(0, x - raio);
        const x2 = Math.min(width - 1, x + raio);
        const area = (x2 - x1 + 1) * (y2 - y1 + 1);
        const soma =
          integral[intY2 + x2 + 1] -
          integral[intY1 + x2 + 1] -
          integral[intY2 + x1] +
          integral[intY1 + x1];
        const media = soma / area;
        // Só considera escuro se estiver significativamente abaixo da média local e abaixo de 195
        const px = gray[rowOff + x];
        bin[rowOff + x] = (px < media * fator && px < 195) ? 1 : 0;
      }
    }

    return bin;
  }

  function mediaCinzaRegiao(gray, width, height, cx, cy, r) {
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(width - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(height - 1, Math.ceil(cy + r));
    let soma = 0;
    let count = 0;
    for (let y = y0; y <= y1; y++) {
      const off = y * width;
      for (let x = x0; x <= x1; x++) {
        soma += gray[off + x];
        count++;
      }
    }
    return count > 0 ? soma / count : 255;
  }

  function detectarAncoraNoQuadrante(bin, gray, width, height, qx0, qy0, qx1, qy1, cantoAlvo) {
    const visited = new Uint8Array(width * height);
    const minDim = Math.max(8, Math.round(Math.min(width, height) * 0.018));
    const maxDim = Math.round(Math.min(width, height) * 0.14);
    const candidatos = [];
    const queue = new Int32Array(Math.max(1024, (qx1 - qx0 + 1) * (qy1 - qy0 + 1)));

    for (let y = qy0; y < qy1; y += 2) {
      const off = y * width;
      for (let x = qx0; x < qx1; x += 2) {
        const idx = off + x;
        if (!bin[idx] || visited[idx]) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = idx;
        visited[idx] = 1;

        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        let count = 0;

        while (head < tail) {
          const cur = queue[head++];
          const cy = Math.floor(cur / width);
          const cx = cur - cy * width;
          count++;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          if (cx > qx0) {
            const n = cur - 1;
            if (bin[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
          }
          if (cx + 1 < qx1) {
            const n = cur + 1;
            if (bin[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
          }
          if (cy > qy0) {
            const n = cur - width;
            if (bin[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
          }
          if (cy + 1 < qy1) {
            const n = cur + width;
            if (bin[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
          }
        }

        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        if (bw < minDim || bh < minDim || bw > maxDim || bh > maxDim) continue;
        const ratio = bw / bh;
        if (ratio < 0.62 || ratio > 1.62) continue;

        const bboxArea = bw * bh;
        const fill = count / bboxArea;
        // Borda quadrada concêntrica tem preenchimento típico entre 0.32 e 0.85 (ou sólido até 0.98)
        if (fill < 0.28 || fill > 0.98) continue;

        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;

        // Pontuação de assinatura de alvo concêntrico: centro escuro + anel médio claro
        const rDot = Math.max(1, Math.min(bw, bh) * 0.11);
        const centroEscuro = mediaCinzaRegiao(gray, width, height, cx, cy, rDot);
        const anelOff = Math.min(bw, bh) * 0.26;
        const anelClaro = (
          mediaCinzaRegiao(gray, width, height, cx - anelOff, cy, 1) +
          mediaCinzaRegiao(gray, width, height, cx + anelOff, cy, 1) +
          mediaCinzaRegiao(gray, width, height, cx, cy - anelOff, 1) +
          mediaCinzaRegiao(gray, width, height, cx, cy + anelOff, 1)
        ) / 4;

        const contrasteAnel = Math.max(0, anelClaro - centroEscuro);
        const quadScore = 1 - Math.abs(1 - ratio);
        // Proximidade ao canto esperado dentro do quadrante
        const distCanto = Math.hypot(cx - cantoAlvo.x, cy - cantoAlvo.y) / Math.hypot(width, height);
        const score = (contrasteAnel > 22 ? 3.0 : 1.0) + (contrasteAnel / 120) + quadScore * 1.4 - distCanto * 0.6;

        candidatos.push({
          x: cx,
          y: cy,
          bw,
          bh,
          contrasteAnel,
          score
        });
      }
    }

    if (!candidatos.length) return null;
    candidatos.sort((a, b) => b.score - a.score);
    return candidatos[0];
  }

  function detectarAncorasFiduciais(gray, width, height) {
    const bin = binarizarAdaptativo(gray, width, height);
    const halfX = Math.floor(width * 0.5);
    const halfY = Math.floor(height * 0.5);

    const tl = detectarAncoraNoQuadrante(bin, gray, width, height, 0, 0, halfX, halfY, { x: 0, y: 0 });
    const tr = detectarAncoraNoQuadrante(bin, gray, width, height, halfX, 0, width, halfY, { x: width, y: 0 });
    const bl = detectarAncoraNoQuadrante(bin, gray, width, height, 0, halfY, halfX, height, { x: 0, y: height });
    const br = detectarAncoraNoQuadrante(bin, gray, width, height, halfX, halfY, width, height, { x: width, y: height });

    if (!tl || !tr || !bl || !br) {
      return { ok: false, ancoras: { tl, tr, br, bl }, motivo: 'Não foi possível localizar as 4 marcas fiduciais dos cantos.' };
    }

    // Valida geometria do quadrilátero detectado
    const larguraTopo = Math.hypot(tr.x - tl.x, tr.y - tl.y);
    const larguraBase = Math.hypot(br.x - bl.x, br.y - bl.y);
    const alturaEsq = Math.hypot(bl.x - tl.x, bl.y - tl.y);
    const alturaDir = Math.hypot(br.x - tr.x, br.y - tr.y);

    if (
      larguraTopo < width * 0.25 ||
      larguraBase < width * 0.25 ||
      alturaEsq < height * 0.25 ||
      alturaDir < height * 0.25
    ) {
      return { ok: false, ancoras: { tl, tr, br, bl }, motivo: 'Cartão muito distante ou enquadramento insuficiente.' };
    }

    const ratioW = Math.min(larguraTopo, larguraBase) / Math.max(larguraTopo, larguraBase);
    const ratioH = Math.min(alturaEsq, alturaDir) / Math.max(alturaEsq, alturaDir);
    if (ratioW < 0.6 || ratioH < 0.6) {
      return { ok: false, ancoras: { tl, tr, br, bl }, motivo: 'Perspectiva muito inclinada. Alinhe a câmera de frente para a folha.' };
    }

    return { ok: true, ancoras: { tl, tr, br, bl } };
  }

  function medirEscuridaoBolha(gray, width, height, cx, cy, rx, ry) {
    // Amostra o miolo interno da bolha (0.68 * raio, evitando a linha da borda impressa)
    const inRx = Math.max(1.5, rx * 0.68);
    const inRy = Math.max(1.5, ry * 0.68);
    const x0 = Math.max(0, Math.floor(cx - inRx));
    const x1 = Math.min(width - 1, Math.ceil(cx + inRx));
    const y0 = Math.max(0, Math.floor(cy - inRy));
    const y1 = Math.min(height - 1, Math.ceil(cy + inRy));

    let somaIn = 0;
    let cntIn = 0;
    for (let y = y0; y <= y1; y++) {
      const dy = (y - cy) / inRy;
      const off = y * width;
      for (let x = x0; x <= x1; x++) {
        const dx = (x - cx) / inRx;
        if (dx * dx + dy * dy <= 1.0) {
          somaIn += gray[off + x];
          cntIn++;
        }
      }
    }

    // Amostra o papel ao redor (anel externo 1.35..1.75 * raio) para compensar iluminação local
    const outR1 = 1.35;
    const outR2 = 1.75;
    const ox0 = Math.max(0, Math.floor(cx - rx * outR2));
    const ox1 = Math.min(width - 1, Math.ceil(cx + rx * outR2));
    const oy0 = Math.max(0, Math.floor(cy - ry * outR2));
    const oy1 = Math.min(height - 1, Math.ceil(cy + ry * outR2));

    let somaBg = 0;
    let cntBg = 0;
    for (let y = oy0; y <= oy1; y += 2) {
      const dy = (y - cy) / Math.max(1, ry);
      const off = y * width;
      for (let x = ox0; x <= ox1; x += 2) {
        const dx = (x - cx) / Math.max(1, rx);
        const d2 = dx * dx + dy * dy;
        if (d2 >= outR1 * outR1 && d2 <= outR2 * outR2) {
          const val = gray[off + x];
          // Ignora pixels muito escuros no anel (como bolha vizinha ou número da questão)
          if (val > 130) {
            somaBg += val;
            cntBg++;
          }
        }
      }
    }

    const mediaIn = cntIn > 0 ? somaIn / cntIn : 255;
    const mediaBg = cntBg > 0 ? somaBg / cntBg : 235;
    const escuridao = Math.max(0, (mediaBg - mediaIn) / Math.max(60, mediaBg));
    return { escuridao, mediaIn, mediaBg };
  }

  /**
   * Lê todas as bolhas de um cartão OMR a partir de um buffer RGBA (ImageData).
   * Se ancorasForcadas for fornecido (ex.: guia manual), usa essas 4 âncoras;
   * caso contrário detecta automaticamente as 4 âncoras fiduciais.
   */
  function lerCartaoOmrDePixels({ data, width, height }, simuladoOmr, ancorasForcadas = null) {
    const geom = calcularGeometriaCartaoOmr(simuladoOmr.questoes.length, simuladoOmr.letras);
    const gray = rgbaParaCinza(data, width, height);

    let ancoras = ancorasForcadas;
    let deteccaoAuto = false;

    if (!ancoras) {
      const det = detectarAncorasFiduciais(gray, width, height);
      if (!det.ok) {
        return {
          ok: false,
          ancorasDetectadas: false,
          ancoras: det.ancoras,
          motivo: det.motivo,
          leituras: []
        };
      }
      ancoras = det.ancoras;
      deteccaoAuto = true;
    }

    const H = calcularHomografiaDoUnitario(ancoras);
    if (!H) {
      return {
        ok: false,
        ancorasDetectadas: false,
        ancoras,
        motivo: 'Não foi possível alinhar a perspectiva da folha.',
        leituras: []
      };
    }

    // Estima escala média em pixels por unidade normalizada
    const scaleX = (Math.hypot(ancoras.tr.x - ancoras.tl.x, ancoras.tr.y - ancoras.tl.y) +
      Math.hypot(ancoras.br.x - ancoras.bl.x, ancoras.br.y - ancoras.bl.y)) / 2;
    const scaleY = (Math.hypot(ancoras.bl.x - ancoras.tl.x, ancoras.bl.y - ancoras.tl.y) +
      Math.hypot(ancoras.br.x - ancoras.tr.x, ancoras.br.y - ancoras.tr.y)) / 2;

    const LIMIAR_MARCADA = 0.24;
    const LIMIAR_FRACA = 0.16;
    const leituras = [];
    let acertos = 0;
    let ambiguas = 0;
    let emBranco = 0;

    for (let idx = 0; idx < geom.itens.length; idx++) {
      const it = geom.itens[idx];
      const qInfo = simuladoOmr.questoes[idx] || { numero: it.numero, codigo: it.codigo, descritor: 'Geral', gabarito: '' };

      const bolhasLidas = it.bolhas.map((b) => {
        const pt = aplicarHomografia(H, b.u, b.v);
        const rx = Math.max(3, b.ru * scaleX);
        const ry = Math.max(3, b.rv * scaleY);
        const med = medirEscuridaoBolha(gray, width, height, pt.x, pt.y, rx, ry);
        return {
          letra: b.letra,
          x: pt.x,
          y: pt.y,
          rx,
          ry,
          escuridao: med.escuridao
        };
      });

      const ordenadas = bolhasLidas.slice().sort((a, b) => b.escuridao - a.escuridao);
      const top1 = ordenadas[0];
      const top2 = ordenadas[1] || { escuridao: 0 };

      let marcada = '';
      let status = 'branco';

      if (top1.escuridao >= LIMIAR_MARCADA) {
        const segundaForte = top2.escuridao >= LIMIAR_MARCADA * 0.78 && (top1.escuridao - top2.escuridao) < 0.12;
        if (segundaForte) {
          marcada = top1.letra;
          status = 'ambigua';
          ambiguas++;
        } else {
          marcada = top1.letra;
          status = 'ok';
        }
      } else if (top1.escuridao >= LIMIAR_FRACA && (top1.escuridao - top2.escuridao) >= 0.06) {
        marcada = top1.letra;
        status = 'ambigua';
        ambiguas++;
      } else {
        marcada = '';
        status = 'branco';
        emBranco++;
      }

      const acertou = Boolean(marcada && qInfo.gabarito && marcada === qInfo.gabarito);
      if (acertou) acertos++;

      leituras.push({
        numero: qInfo.numero,
        codigo: qInfo.codigo,
        descritor: qInfo.descritor,
        gabarito: qInfo.gabarito,
        marcada,
        status, // 'ok' | 'ambigua' | 'branco'
        acertou,
        bolhas: bolhasLidas
      });
    }

    return {
      ok: true,
      ancorasDetectadas: deteccaoAuto,
      ancoras,
      resumo: {
        total: leituras.length,
        acertos,
        pctAcerto: leituras.length ? Math.round((acertos / leituras.length) * 1000) / 10 : 0,
        ambiguas,
        emBranco
      },
      leituras
    };
  }

  /**
   * Desenha a prévia anotada da leitura OMR sobre o canvas de conferência.
   */
  function desenharPreviaOmrNoCanvas(canvas, imagemOrigem, resultadoOmr) {
    if (!canvas || !imagemOrigem) return;
    const ctx = canvas.getContext('2d');
    const w = imagemOrigem.width || imagemOrigem.videoWidth || 640;
    const h = imagemOrigem.height || imagemOrigem.videoHeight || 480;
    canvas.width = w;
    canvas.height = h;
    ctx.drawImage(imagemOrigem, 0, 0, w, h);

    if (!resultadoOmr || !resultadoOmr.ancoras) return;
    const { tl, tr, br, bl } = resultadoOmr.ancoras;

    // Contorno dos 4 cantos fiduciais detectados
    if (tl && tr && br && bl) {
      ctx.save();
      ctx.strokeStyle = resultadoOmr.ok ? '#16a34a' : '#dc2626';
      ctx.lineWidth = Math.max(2, Math.round(Math.min(w, h) * 0.004));
      ctx.beginPath();
      ctx.moveTo(tl.x, tl.y);
      ctx.lineTo(tr.x, tr.y);
      ctx.lineTo(br.x, br.y);
      ctx.lineTo(bl.x, bl.y);
      ctx.closePath();
      ctx.stroke();

      [tl, tr, br, bl].forEach((p) => {
        ctx.fillStyle = '#16a34a';
        ctx.beginPath();
        ctx.arc(p.x, p.y, Math.max(5, Math.min(w, h) * 0.01), 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.restore();
    }

    // Anotação por bolha lida
    if (Array.isArray(resultadoOmr.leituras)) {
      ctx.save();
      for (const item of resultadoOmr.leituras) {
        for (const b of item.bolhas || []) {
          const ehMarcada = item.marcada === b.letra;
          const ehGabarito = item.gabarito && item.gabarito === b.letra;
          if (!ehMarcada && !ehGabarito) continue;

          ctx.beginPath();
          ctx.ellipse(b.x, b.y, b.rx * 1.15, b.ry * 1.15, 0, 0, Math.PI * 2);
          ctx.lineWidth = Math.max(2, b.rx * 0.28);

          if (ehMarcada && item.status === 'ambigua') {
            ctx.strokeStyle = '#d97706'; // âmbar: conferir
          } else if (ehMarcada && item.acertou) {
            ctx.strokeStyle = '#16a34a'; // verde: acerto
          } else if (ehMarcada && !item.acertou) {
            ctx.strokeStyle = '#dc2626'; // vermelho: erro
          } else if (ehGabarito) {
            ctx.strokeStyle = 'rgba(22, 163, 74, 0.55)'; // indicação discreta do gabarito oficial
            ctx.setLineDash([3, 3]);
          }
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
      ctx.restore();
    }
  }

  /**
   * Monta o registro limpo da correção OMR pronto para salvar localmente no desempenho.js
   * e sincronizar com a aba Resultados_Simulados da planilha (sem fonte/origem nem IDs internos).
   */
  function montarRegistroCorrecaoOmr({ simuladoOmr, turma, aluno, usuario = '', respostas = {} }) {
    const questoes = Array.isArray(simuladoOmr && simuladoOmr.questoes) ? simuladoOmr.questoes : [];
    const respostasLimpas = {};
    let acertos = 0;

    const questoesBase = questoes.map((q, idx) => {
      const cod = q.codigo || codigoQuestao(idx + 1);
      const resp = String((respostas && respostas[cod]) || '').trim().toUpperCase();
      respostasLimpas[cod] = resp;
      if (resp && q.gabarito && resp === q.gabarito) acertos++;
      const desc = q.descritor || 'Geral';
      const disc = normalizarDisciplinaSigla(q.disciplina || (simuladoOmr && simuladoOmr.disciplina), desc, simuladoOmr && simuladoOmr.titulo);
      return {
        numero: q.numero || idx + 1,
        codigo: cod,
        disciplina: disc,
        descritor: desc,
        gabarito: q.gabarito || ''
      };
    });

    const total = questoesBase.length;
    const pctAcerto = total > 0 ? Math.round((acertos / total) * 1000) / 10 : 0;

    const registro = {
      id: `omr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      simuladoTitulo: limparTexto((simuladoOmr && simuladoOmr.titulo) || 'Simulado SAEB / SAEPE — 9º ano'),
      disciplina: (questoesBase[0] && questoesBase[0].disciplina) || 'MT',
      usuario: String(usuario || '').trim().toLowerCase(),
      aluno: limparTexto(aluno),
      turma: limparTexto(turma),
      origem: 'omr',
      respostas: respostasLimpas,
      criadoEm: new Date().toISOString(),
      sincronizadoPlanilha: false
    };

    return {
      registro,
      questoesBase,
      acertos,
      total,
      pctAcerto
    };
  }

  return {
    PAGE_W_MM,
    PAGE_H_MM,
    FRAME_X_MM,
    FRAME_Y_MM,
    FRAME_W_MM,
    FRAME_H_MM,
    ANCHOR_SIZE_MM,
    prepararSimuladoOmr,
    calcularGeometriaCartaoOmr,
    baixarFolhaRespostaPdf,
    calcularHomografiaDoUnitario,
    aplicarHomografia,
    detectarAncorasFiduciais,
    lerCartaoOmrDePixels,
    desenharPreviaOmrNoCanvas,
    montarRegistroCorrecaoOmr
  };
});
