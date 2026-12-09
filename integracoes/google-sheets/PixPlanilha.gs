/**
 * Pix automático -- preenche a coluna COD PIX da planilha oficial com os Pix
 * extraídos no site (todos os operadores). Roda SÓ quando alguém clica
 * "Atualizar Pix na planilha" no site: o backend chama este script (publicado
 * como App da Web) mandando a lista de Pix.
 *
 * Instalação: ver LEIAME.md nesta mesma pasta.
 *
 * Regras (as mesmas do upload manual no site -- src/lib/casarPlanilhaPix.ts):
 *  - Abas: todas que tiverem cabeçalho com OS + CLIENTE + VENCIMENTO nas 15
 *    primeiras linhas. As outras (ex.: PROC) são ignoradas.
 *  - Coluna de Pix: "COD PIX"/"PIX"/... Se a coluna com esse nome tiver
 *    outro conteúdo (ex.: "PAGO 14-08"), ela NÃO é tocada e o Pix vai pra
 *    uma coluna "COD PIX" nova, na 1ª coluna vazia à direita do cabeçalho.
 *  - Casamento: 1º OS + vencimento + nome; 2º OS + vencimento (desde que
 *    não existam 2 Pix diferentes pra essa OS + vencimento). OS sozinha
 *    nunca basta. Na dúvida, fica vazio.
 *  - SÓ escreve em célula vazia. Não mexe em cor, borda, fórmula nem em
 *    nenhuma outra célula.
 *  - Tudo que foi preenchido vai pra aba "Log Pix".
 *
 * As funções de casamento (normalizar ... casarPixNaGrade) não usam nada do
 * Google -- são testadas em Node com a planilha real (ver
 * PixPlanilha.check.mjs).
 */

var LINHAS_PROCURA_CABECALHO = 15;
var NOME_ABA_LOG = 'Log Pix';

var COL_OS = [/^os$/, /^o s$/, /^n os$/, /^num(ero)? (da )?os$/, /^cod(igo)? os$/, /ordem( de)? servico/, /^n[rm] contrato$/, /^(num(ero)? )?contrato$/];
var COL_NOME = [/^cliente$/, /^nome$/, /^nome (do )?cliente$/, /^titular$/, /razao social/];
// [2026-12] Planilha sem nome (ex.: "PGT CLARO") identifica o cliente pelo CPF (mesma regra de casarPlanilhaPix.ts).
// [2026-12] Coluna que diz se a linha é FPD ou SPD (na planilha: "SAFRA").
var COL_TIPO = [/^safra$/, /^tipo( de)? fatura$/, /^fpd spd$/];
var COL_CPF = [/^cpf$/, /^cpf cnpj$/, /^cnpj cpf$/, /^cpf ou cnpj$/, /^cpf cliente$/, /^cnpj$/, /^documento$/, /^doc$/];
var COL_VENC = [/^vencimento$/, /^venc$/, /^dt venc/, /^data (de )?venc/, /^vencto$/, /^dat(a)? (de )?venc/];
var COL_PIX = [/^cod pix$/, /^pix$/, /codigo.*pix/, /chave.*pix/, /pix.*copia/];

function normalizar(v) {
  return String(v == null ? '' : v)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\.pdf$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// "010/022067040" -> "22067040"
function chaveOs(v) {
  var s = String(v == null ? '' : v);
  if (typeof v === 'number') s = String(Math.round(v));
  var depois = s.indexOf('/') >= 0 ? s.slice(s.lastIndexOf('/') + 1) : s;
  return depois.replace(/\D/g, '').replace(/^0+/, '');
}

function nomeBate(nomePlanilha, e) {
  var alvo = normalizar(nomePlanilha).split(' ').filter(Boolean);
  return [e.nome, e.arquivo].some(function (fonte) {
    var n = normalizar(fonte).split(' ').filter(Boolean);
    var curto = n.length < alvo.length ? n : alvo;
    var longo = n.length < alvo.length ? alvo : n;
    return curto.length >= 2 && curto.every(function (p) { return longo.indexOf(p) >= 0; });
  });
}

function pareceCodigoPix(t) {
  return /^000201/.test(String(t).replace(/\s/g, ''));
}

function doisDigitos(n) { return (n < 10 ? '0' : '') + n; }

// "10/10/2026" / "2026-10-10" -> "2026-10-10"; inválida -> "".
function textoParaIso(t) {
  var s = String(t == null ? '' : t).trim();
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  var a, mes, d;
  if (m) { a = +m[1]; mes = +m[2]; d = +m[3]; } else {
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
    if (!m) return '';
    d = +m[1]; mes = +m[2]; a = +m[3]; if (m[3].length === 2) a += 2000;
  }
  if (mes < 1 || mes > 12 || d < 1 || d > 31) return '';
  return a + '-' + doisDigitos(mes) + '-' + doisDigitos(d);
}

// Célula de vencimento: Date (formatada como data na planilha), número
// (serial, dias desde 30/12/1899) ou texto. `dataParaIso`: ver
// dataDaCelulaParaIso.
// [2026-10] Data de célula (Date) -> "aaaa-mm-dd" SEM depender de fuso.
// O Google entrega a data como "meia-noite no fuso da planilha". No App da Web
// o fuso da planilha veio vazio e formatar no fuso do script (EUA) jogava
// TODO vencimento 1 dia pra trás (10/10 virava 09/10 -- erro real: 0 de 4013
// linhas casaram). Meia-noite + 12h cai no MESMO dia em UTC pra qualquer fuso
// entre -12h e +12h (todo o Brasil), então dá o dia certo sem saber o fuso.
function dataDaCelulaParaIso(d) {
  var meioDia = new Date(d.getTime() + 12 * 3600000);
  return meioDia.getUTCFullYear() + '-' + doisDigitos(meioDia.getUTCMonth() + 1) + '-' + doisDigitos(meioDia.getUTCDate());
}

function vencimentoDaCelula(v, dataParaIso) {
  if (v == null || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') return isNaN(v.getTime()) ? '' : dataParaIso(v);
  if (typeof v === 'number') {
    var dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return dt.getUTCFullYear() + '-' + doisDigitos(dt.getUTCMonth() + 1) + '-' + doisDigitos(dt.getUTCDate());
  }
  return textoParaIso(v);
}

function acharColuna(cabecalho, regexes) {
  for (var i = 0; i < regexes.length; i++) {
    for (var c = 0; c < cabecalho.length; c++) if (regexes[i].test(cabecalho[c])) return c;
  }
  return -1;
}

function letraColuna(c) {
  var s = '';
  for (var n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// [2026-12] CPF/CNPJ só em dígitos, comparação TOLERANTE (planilha com CPF sem o zero à esquerda / com dígito faltando; PDF
// mascarado "***.456.789-**"): iguais após completar zeros, ou o mais curto (>= 6 dígitos) aparece, na ordem, dentro do mais longo.
function soDigitos(v) { return String(v == null ? '' : v).replace(/\D/g, ''); }
function cpfBate(cpfPlanilha, cpfExtraido) {
  var a = soDigitos(cpfPlanilha), b = soDigitos(cpfExtraido);
  if (a.length < 6 || b.length < 6) return false;
  var completar = function (d) {
    if (d.length <= 11) { while (d.length < 11) d = '0' + d; return d; }
    if (d.length <= 14) { while (d.length < 14) d = '0' + d; return d; }
    return d;
  };
  if (completar(a) === completar(b)) return true;
  var curto = a.length <= b.length ? a : b, longo = a.length <= b.length ? b : a;
  var i = 0;
  for (var k = 0; k < longo.length; k++) if (longo.charAt(k) === curto.charAt(i)) i++;
  return i === curto.length;
}

// "2026-11-10" -> "2026-10-10" (mesmo dia no mês anterior; dia 31 vira o último dia do mês anterior).
function mesAnteriorIso(iso) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return '';
  var ano = Number(m[1]), mes = Number(m[2]) - 1;
  if (mes === 0) { mes = 12; ano -= 1; }
  var dia = Math.min(Number(m[3]), new Date(Date.UTC(ano, mes, 0)).getUTCDate());
  var dois = function (n) { return (n < 10 ? '0' : '') + n; };
  return ano + '-' + dois(mes) + '-' + dois(dia);
}

function novoResumo(extracoes) {
  return {
    abas: [], puladas: [], linhas: 0, preenchidas: 0, jaTinhamPix: 0, semExtracao: 0, divergentes: 0,
    ocupadas: 0, extracoesRecebidas: extracoes.length, extracoesComOs: 0, detalhes: [], colunasRedirecionadas: [],
  };
}

// [2026-12] DICAS no relatório (mesma ideia de casarPlanilhaPix.ts): linha que não casou + PDF extraído com o MESMO NOME (ou CPF) mas
// com Código/vencimento diferentes ou não lidos. Só explica; nunca casa por conta própria.
function palavras(v) { return normalizar(v).split(' ').filter(Boolean); }
function palavrasBatem(a, b) {
  var c = b.length < a.length ? b : a, l = b.length < a.length ? a : b;
  return c.length >= 2 && c.every(function (p) { return l.indexOf(p) >= 0; });
}
function dicasDaLinha(idx, os, nome, cpf) {
  var alvo = nome ? palavras(nome) : [];
  var doc = soDigitos(cpf);
  if (alvo.length < 2 && doc.length < 6) return '';
  var achados = (idx || []).filter(function (x) {
    return chaveOs(x.e.codigo) !== os && ((alvo.length >= 2 && (palavrasBatem(alvo, x.nome) || palavrasBatem(alvo, x.arq))) || (doc.length >= 6 && cpfBate(doc, x.e.cpf)));
  }).slice(0, 3);
  if (!achados.length) return '';
  var texto = achados.map(function (x) {
    return 'PDF "' + (x.e.arquivo || x.e.nome || '?') + '" (Código lido: ' + (chaveOs(x.e.codigo) || 'não lido') + ', vencimento lido: ' + (textoParaIso(x.e.vencimento) || 'não lido') + ')';
  });
  return ' | DICA: ' + texto.join('; ') + ' -- mas a OS da planilha é ' + os + ': confira se o Código/vencimento lidos do PDF estão certos';
}

function indexarPorOs(extracoes, resumo) {
  var porOs = {};
  porOs.__dicas = extracoes.map(function (e) { return { e: e, nome: palavras(e.nome), arq: palavras(e.arquivo) }; });
  extracoes.forEach(function (e) {
    var k = chaveOs(e.codigo);
    // Segurança: só entra valor que É código Pix (começa com 000201, texto
    // curto) -- nada que comece com "=" vira fórmula na planilha.
    if (!k || typeof e.pix_code !== 'string' || e.pix_code.length > 512 || !pareceCodigoPix(e.pix_code)) return;
    (porOs[k] = porOs[k] || []).push(e);
    resumo.extracoesComOs++;
  });
  return porOs;
}

/**
 * Casa UMA aba. `valores` = sheet.getDataRange().getValues() (linha/coluna
 * 0-based). Devolve as escritas a fazer -- nada é escrito aqui:
 *   { r, c, valor, copiarFormatoDe?: { r, c } }
 */
function casarPixNaGrade(nomeAba, valores, porOs, resumo, dataParaIso) {
  var escritas = [];
  var totalLinhas = valores.length;
  var largura = valores.reduce(function (m, l) { return Math.max(m, l.length); }, 0);
  var texto = function (r, c) { var v = (valores[r] || [])[c]; return v == null ? '' : String(v).trim(); };

  // [2026-12] BLOCOS DE CABEÇALHO (mesma regra de casarPlanilhaPix.ts): cada linha com OS + VENCIMENTO + (CLIENTE ou CPF) abre um
  // bloco que vale até o próximo cabeçalho; cabeçalhos em linhas SEGUIDAS são um só (vale o de baixo). A aba "PGT" real tem 3
  // cabeçalhos (linhas 1-2 empilhadas e linha 46), cada um com as colunas em ordem diferente.
  var faltando = ['OS', 'CLIENTE (ou CPF)', 'VENCIMENTO'];
  var lerCabecalho = function (rr) {
    var lin = [];
    for (var cc = 0; cc < largura; cc++) lin[cc] = normalizar((valores[rr] || [])[cc]);
    return { linha: lin, o: acharColuna(lin, COL_OS), n: acharColuna(lin, COL_NOME), cp: acharColuna(lin, COL_CPF), v: acharColuna(lin, COL_VENC), t: acharColuna(lin, COL_TIPO) };
  };
  var blocos = [];
  var anteriorEraCabecalho = false;
  for (var r = 0; r < totalLinhas; r++) {
    var h = lerCabecalho(r);
    var falta = [h.o === -1 && 'OS', h.n === -1 && h.cp === -1 && 'CLIENTE (ou CPF)', h.v === -1 && 'VENCIMENTO'].filter(Boolean);
    if (!falta.length) {
      var novoBloco = { r0: r, rFim: totalLinhas - 1, cabecalho: h.linha, colOs: h.o, colNome: h.n, colCpf: h.cp, colVenc: h.v, colTipo: h.t };
      if (anteriorEraCabecalho) blocos[blocos.length - 1] = novoBloco; else blocos.push(novoBloco);
      anteriorEraCabecalho = true;
      continue;
    }
    anteriorEraCabecalho = false;
    if (r < LINHAS_PROCURA_CABECALHO && falta.length < faltando.length) faltando = falta;
  }
  blocos.forEach(function (b, i) { if (i + 1 < blocos.length) b.rFim = blocos[i + 1].r0 - 1; });
  if (!blocos.length) {
    resumo.puladas.push({ aba: nomeAba, motivo: totalLinhas ? 'sem coluna ' + faltando.join(', ') : 'aba vazia' });
    return escritas;
  }

  blocos.forEach(function (bloco) {
  var r0 = bloco.r0, rFim = bloco.rFim, cabecalho = bloco.cabecalho, colOs = bloco.colOs, colNome = bloco.colNome, colCpf = bloco.colCpf, colVenc = bloco.colVenc, colTipo = bloco.colTipo;

  // Entre as colunas com nome de Pix, usa a 1ª que só tem Pix (ou está
  // vazia). Assim a "COD PIX" criada numa execução anterior é reaproveitada,
  // em vez de criar outra coluna a cada mês. Coluna "de Pix" com outro texto
  // (ex.: "PAGO 14-08") nunca é usada.
  var colPix = -1, primeiraOcupada = -1;
  for (var cp = 0; cp < cabecalho.length && colPix === -1; cp++) {
    if (!COL_PIX.some(function (re) { return re.test(cabecalho[cp]); })) continue;
    // [2026-12] "É coluna de Pix?": só Pix e vazias, OU >= 2/3 dos preenchidos é Pix (anotação como "pago cli" nunca é
    // sobrescrita: a célula fica ocupada). Coluna sem nenhum Pix e com outro texto continua não sendo de Pix.
    var qtdPix = 0, qtdOutros = 0;
    for (var r1 = r0 + 1; r1 <= rFim; r1++) {
      var t = texto(r1, cp);
      if (!t) continue;
      if (pareceCodigoPix(t)) qtdPix++; else qtdOutros++;
    }
    var limpa = qtdOutros === 0 || (qtdPix >= 1 && qtdPix >= qtdOutros * 2);
    if (limpa) colPix = cp; else if (primeiraOcupada === -1) primeiraOcupada = cp;
  }
  if (colPix === -1 && primeiraOcupada !== -1) {
    resumo.colunasRedirecionadas.push({ aba: nomeAba, de: letraColuna(primeiraOcupada), para: '' });
  }
  var colunaNova = colPix === -1;
  if (colunaNova) {
    var ultimo = 0;
    cabecalho.forEach(function (h, i) { if (h) ultimo = i; });
    colPix = ultimo + 1;
    var colunaVazia = function (col) {
      for (var rr = r0 + 1; rr <= rFim; rr++) if (texto(rr, col)) return false;
      return true;
    };
    while (!colunaVazia(colPix)) colPix++;
    escritas.push({ r: r0, c: colPix, valor: 'COD PIX', copiarFormatoDe: { r: r0, c: colPix - 1 } });
    resumo.colunasRedirecionadas.forEach(function (x) { if (x.aba === nomeAba && !x.para) x.para = letraColuna(colPix); });
  }
  if (resumo.abas.indexOf(nomeAba) < 0) resumo.abas.push(nomeAba);

  for (var rl = r0 + 1; rl <= rFim; rl++) {
    var linhaVals = valores[rl] || [];
    var os = chaveOs(linhaVals[colOs]);
    if (!os) continue;
    resumo.linhas++;
    var venc = vencimentoDaCelula(linhaVals[colVenc], dataParaIso);
    var nome = colNome === -1 ? undefined : linhaVals[colNome];
    var cpfPlanilha = colCpf === -1 ? undefined : linhaVals[colCpf];
    var detalhe = function (status, motivo) {
      resumo.detalhes.push({ aba: nomeAba, linha: rl + 1, os: os, cliente: String(nome != null ? nome : (cpfPlanilha ? 'CPF …' + soDigitos(cpfPlanilha).slice(-4) : '')), vencimento: venc, status: status, motivo: motivo });
    };

    var atual = texto(rl, colPix);
    if (atual) {
      if (pareceCodigoPix(atual)) { resumo.jaTinhamPix++; detalhe('ja_tinha_pix', 'célula Pix já preenchida -- não sobrescreve'); }
      else { resumo.ocupadas++; detalhe('ocupada', 'célula Pix tem outro texto ("' + atual.slice(0, 40) + '") -- não sobrescreve'); }
      continue;
    }

    var candidatas = porOs[os];
    if (!candidatas) { resumo.semExtracao++; detalhe('sem_extracao', 'nenhum PDF extraído com essa OS no "Código"' + dicasDaLinha(porOs.__dicas, os, nome, cpfPlanilha)); continue; }

    var mesmoVenc = venc ? candidatas.filter(function (e) { return textoParaIso(e.vencimento) === venc; }) : [];
    // [2026-12] Fallbacks (só quando NENHUM PDF tem o vencimento exato), sempre sinalizados no relatório -- mesma regra de
    // casarPlanilhaPix.ts: a) linha SPD: fatura do MÊS ANTERIOR ao vencimento da planilha; b) PDF sem vencimento lido, mas nome OU CPF batem.
    var sufixo = '';
    var ehSpd = colTipo !== -1 && normalizar(linhaVals[colTipo]) === 'spd';
    if (!mesmoVenc.length && venc && ehSpd) {
      var anterior = mesAnteriorIso(venc);
      mesmoVenc = anterior ? candidatas.filter(function (e) { return textoParaIso(e.vencimento) === anterior; }) : [];
      if (mesmoVenc.length) sufixo = ' (SPD: fatura do mês anterior ao vencimento da planilha)';
    }
    if (!mesmoVenc.length) {
      mesmoVenc = candidatas.filter(function (e) {
        return !textoParaIso(e.vencimento) && ((colNome !== -1 && nomeBate(nome, e)) || (colCpf !== -1 && cpfBate(cpfPlanilha, e.cpf)));
      });
      if (mesmoVenc.length) sufixo = ' (vencimento do PDF não lido)';
    }
    var porNome = null;
    if (colNome !== -1) for (var i = 0; i < mesmoVenc.length; i++) if (nomeBate(nome, mesmoVenc[i])) { porNome = mesmoVenc[i]; break; }
    var porCpf = null;
    if (colCpf !== -1) for (var j = 0; j < mesmoVenc.length; j++) if (cpfBate(cpfPlanilha, mesmoVenc[j].cpf)) { porCpf = mesmoVenc[j]; break; }
    var pixDistintos = {};
    mesmoVenc.forEach(function (e) { pixDistintos[e.pix_code] = true; });
    var qtdPix = Object.keys(pixDistintos).length;
    var certa = porNome || porCpf || (qtdPix === 1 ? mesmoVenc[0] : null);
    var criterio = (porNome ? 'OS + vencimento + nome' : porCpf ? 'OS + vencimento + CPF' : 'OS + vencimento') + sufixo;

    if (!certa && qtdPix > 1) {
      resumo.divergentes++;
      detalhe('divergente', 'OS + vencimento batem com ' + qtdPix + ' PDFs de Pix diferentes e nenhum com o ' + (colNome === -1 ? 'CPF' : 'nome') + ' da planilha -- ambíguo');
      continue;
    }
    if (!certa) {
      resumo.divergentes++;
      var porque = candidatas.slice(0, 3).map(function (e) {
        var ev = textoParaIso(e.vencimento);
        return [
          !venc ? 'vencimento vazio/ilegível na planilha' : ev !== venc ? 'vencimento do PDF ' + (ev || 'não lido') : '',
          colNome !== -1 && !nomeBate(nome, e) ? 'nome no PDF "' + (e.nome || e.arquivo || '?') + '"' : '',
        ].filter(Boolean).join(' e ');
      });
      detalhe('divergente', 'OS achada em ' + candidatas.length + ' PDF(s), mas: ' + porque.join(' | '));
      continue;
    }

    escritas.push(colunaNova
      ? { r: rl, c: colPix, valor: certa.pix_code, copiarFormatoDe: { r: rl, c: colPix - 1 } }
      : { r: rl, c: colPix, valor: certa.pix_code });
    resumo.preenchidas++;
    detalhe('preenchida', criterio + ' -- PDF "' + (certa.arquivo || certa.nome || '?') + '"');
  }
  });
  return escritas;
}

/* ------------------------------------------------------------------------ */
/* Daqui pra baixo: só Google (SpreadsheetApp etc.)                          */
/* ------------------------------------------------------------------------ */

// [2026-10] No App da Web a planilha "ativa" e o fuso podem vir vazios
// (erro real: "Invalid argument: timeZone. Should be of type: String").
// O id da planilha é guardado no "Configurar chave"; datas são lidas sem
// depender de fuso (ver dataDaCelulaParaIso).
function planilha_() {
  var id = PropertiesService.getScriptProperties().getProperty('PLANILHA_ID');
  var ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('planilha não encontrada -- abra a planilha e rode "Pix automático > Configurar chave" de novo');
  return ss;
}


function abasProcessaveis_(ss) {
  return ss.getSheets().filter(function (a) { return a.getName() !== NOME_ABA_LOG; });
}

// Processa UMA aba (o backend chama aba por aba, pra mostrar progresso no
// site). Depois de escrever, RELÊ as células e conta quantas ficaram mesmo
// com o Pix ("verificadas") -- é o "atualizou de verdade?".
function processarAba_(ss, aba, extracoes) {
  var dataParaIso = dataDaCelulaParaIso;
  var resumo = novoResumo(extracoes);
  var porOs = indexarPorOs(extracoes, resumo);
  var nome = aba.getName();
  var valores = aba.getDataRange().getValues();
  var escritas = casarPixNaGrade(nome, valores, porOs, resumo, dataParaIso);
  var escritasPix = escritas.filter(function (w) { return w.valor !== 'COD PIX'; });
  resumo.escritas = 0;
  resumo.verificadas = 0;
  if (!escritas.length) return resumo;

  // Relê logo antes de escrever: célula preenchida por alguém nesse meio
  // tempo não é sobrescrita.
  var atuais = aba.getDataRange().getValues();
  var vazia = function (w) { var v = (atuais[w.r] || [])[w.c]; return v == null || String(v).trim() === ''; };
  var cabecalhoNovo = escritas.filter(function (w) { return w.valor === 'COD PIX' && w.copiarFormatoDe; })[0];
  if (cabecalhoNovo && vazia(cabecalhoNovo) && cabecalhoNovo.c > 0) {
    var nLinhas = Math.max(1, valores.length - cabecalhoNovo.r);
    aba.getRange(cabecalhoNovo.r + 1, cabecalhoNovo.c, nLinhas, 1)
      .copyTo(aba.getRange(cabecalhoNovo.r + 1, cabecalhoNovo.c + 1, nLinhas, 1), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  }
  // Linhas seguidas na mesma coluna viram 1 escrita só.
  var aEscrever = escritas.filter(vazia).sort(function (x, y) { return x.c - y.c || x.r - y.r; });
  for (var i = 0; i < aEscrever.length; ) {
    var j = i;
    while (j + 1 < aEscrever.length && aEscrever[j + 1].c === aEscrever[i].c && aEscrever[j + 1].r === aEscrever[j].r + 1) j++;
    var bloco = aEscrever.slice(i, j + 1).map(function (w) { return [w.valor]; });
    aba.getRange(aEscrever[i].r + 1, aEscrever[i].c + 1, bloco.length, 1).setValues(bloco);
    i = j + 1;
  }
  SpreadsheetApp.flush();

  var depois = aba.getDataRange().getValues();
  var escritosPix = aEscrever.filter(function (w) { return w.valor !== 'COD PIX'; });
  resumo.escritas = escritosPix.length;
  resumo.verificadas = escritosPix.filter(function (w) { return String((depois[w.r] || [])[w.c]) === w.valor; }).length;
  // Linhas que casaram mas a célula foi preenchida por outra pessoa no meio do caminho.
  resumo.puladasNaHora = escritasPix.length - escritosPix.length;

  if (resumo.verificadas) {
    var agora = new Date();
    var abaLog = ss.getSheetByName(NOME_ABA_LOG) || ss.insertSheet(NOME_ABA_LOG);
    if (abaLog.getLastRow() === 0) abaLog.appendRow(['Quando', 'Aba', 'Linha', 'OS', 'Cliente', 'Vencimento', 'Critério / PDF']);
    var linhas = resumo.detalhes
      .filter(function (d) { return d.status === 'preenchida'; })
      .map(function (d) { return [agora, d.aba, d.linha, d.os, d.cliente, d.vencimento, d.motivo]; });
    if (linhas.length) abaLog.getRange(abaLog.getLastRow() + 1, 1, linhas.length, linhas[0].length).setValues(linhas);
  }
  return resumo;
}

function responder_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Chamado pelo backend do site. Corpo: { chave, acao, ... }
//   acao "abas": lista as abas (o backend usa pra montar o progresso).
//   acao "aba":  { nome, extracoes } processa UMA aba.
function doPost(e) {
  var corpo;
  try { corpo = JSON.parse(e.postData.contents); } catch (err) { return responder_({ ok: false, erro: 'corpo inválido' }); }
  var chave = PropertiesService.getScriptProperties().getProperty('CHAVE');
  if (!chave) return responder_({ ok: false, erro: 'chave não configurada na planilha (menu Pix automático > Configurar chave)' });
  if (!mesmaChave_(String(corpo.chave || ''), chave)) return responder_({ ok: false, erro: 'chave inválida' });

  var trava = LockService.getDocumentLock();
  if (!trava.tryLock(60000)) return responder_({ ok: false, erro: 'planilha ocupada com outra atualização -- tente de novo em 1 minuto' });
  try {
    var ss = planilha_();
    if (corpo.acao === 'abas') {
      return responder_({ ok: true, planilha: ss.getName(), abas: abasProcessaveis_(ss).map(function (a) { return { nome: a.getName(), linhas: a.getLastRow() }; }) });
    }
    if (corpo.acao === 'aba') {
      if (!Array.isArray(corpo.extracoes)) return responder_({ ok: false, erro: 'extracoes ausente' });
      var aba = ss.getSheetByName(corpo.nome);
      if (!aba) return responder_({ ok: false, erro: 'aba "' + corpo.nome + '" não existe mais' });
      return responder_({ ok: true, resumo: processarAba_(ss, aba, corpo.extracoes) });
    }
    return responder_({ ok: false, erro: 'acao desconhecida -- atualize o script da planilha (versão nova no LEIAME)' });
  } catch (err) {
    return responder_({ ok: false, erro: String(err && err.message || err) });
  } finally {
    trava.releaseLock();
  }
}

// Abrir o endereço do App da Web no navegador mostra isto (teste rápido).
// Compara sem parar no 1º caractere diferente (não vaza a chave por tempo).
function mesmaChave_(a, b) {
  var dif = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) dif |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return dif === 0;
}

function doGet() {
  var props = PropertiesService.getScriptProperties();
  return responder_({ ok: true, script: 'Pix automático', versao: 4, chaveConfigurada: !!props.getProperty('CHAVE'), planilhaVinculada: !!props.getProperty('PLANILHA_ID') });
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Pix automático')
    .addItem('Configurar chave', 'configurarChave')
    .addItem('Ver status', 'verStatus')
    .addToUi();
}

function configurarChave() {
  var ui = SpreadsheetApp.getUi();
  var r = ui.prompt('Pix automático', 'Cole a chave (a MESMA da variável PLANILHA_CHAVE_INTEGRACAO do Render):', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  var chave = r.getResponseText().trim();
  if (chave.length < 20) { ui.alert('Chave curta demais (mínimo 20 caracteres).'); return; }
  var props = PropertiesService.getScriptProperties();
  props.setProperty('CHAVE', chave);
  props.setProperty('PLANILHA_ID', SpreadsheetApp.getActiveSpreadsheet().getId());
  ui.alert('Chave salva e planilha vinculada.');
}

function verStatus() {
  var props = PropertiesService.getScriptProperties();
  SpreadsheetApp.getUi().alert(
    'Chave configurada: ' + (props.getProperty('CHAVE') ? 'sim' : 'NÃO') +
    '\nPlanilha vinculada: ' + (props.getProperty('PLANILHA_ID') ? 'sim' : 'NÃO (rode Configurar chave)'));
}
