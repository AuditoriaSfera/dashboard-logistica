import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import * as XLSXModule from "xlsx";
import { Unzip, UnzipInflate } from "fflate";

// O pacote publica CommonJS no Node e uma superfície ESM diferente no build
// do Vinext. Normalizar aqui mantém o parser funcionando nos dois ambientes.
const XLSX = XLSXModule.default ?? XLSXModule;

// XLSX.readFile só funciona se a biblioteca tiver acesso ao "fs". No build ESM do vinext ela o perde e falha com
// "Cannot access file ...". Lemos os bytes nós mesmos e usamos XLSX.read, que funciona igual em qualquer ambiente.
function readWorkbook(filePath, options) {
  return XLSX.read(fs.readFileSync(filePath), { ...options, type: "buffer" });
}

function readWorkbookBuffer(bytes, options) {
  return XLSX.read(bytes, { ...options, type: "buffer" });
}

// Raiz do projeto. Rodando direto (server/parser.mjs) é a pasta acima; empacotado pelo vinext o arquivo vira
// dist/server/_next/static/route-*.js e "../config" deixa de existir (a rota /api/refresh caía em HTTP 500 vazio).
// Nesse caso a raiz é o diretório de execução (o Railway executa a partir da raiz do repositório).
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = fs.existsSync(path.join(moduleDirectory, "..", "config", "metrics.json")) ? path.resolve(moduleDirectory, "..") : process.cwd();
const projectFile = (...segments) => path.join(projectRoot, ...segments);

const metricConfig = JSON.parse(fs.readFileSync(projectFile("config", "metrics.json"), "utf8"));
const cycleConfig = JSON.parse(fs.readFileSync(projectFile("config", "cycles.json"), "utf8"));
let ordersMemo = null;
const ZERO_WHEN_ABSENT = new Set(["retirada", "trilogo"]);
export const INDICATORS = Object.entries(metricConfig).map(([id, config]) => ({
  id, label: config.label, direction: config.direction, alias: config.sheetAlias,
  configuredTarget: config.target, scoreWeight: config.scoreWeight, unit: config.unit ?? "percent",
}));

export const normalizeText = (value) => String(value ?? "")
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, " ").trim();
const isGeneralSummaryLabel = (value) => {
  const normalized = normalizeText(value);
  return normalized === "geral" || normalized === "total geral"
    || normalized.includes("resultado geral") || normalized.includes("nps total");
};
const isGeneralSummaryStore = (value) => isGeneralSummaryLabel(value);

const STORE_CODE_ALIASES = new Map([["23433", "25195"], ["23443", "25195"]]);
const canonicalStoreCode = (code) => STORE_CODE_ALIASES.get(String(code ?? "")) || String(code ?? "");

const number = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const raw = value.trim().replace(/\s/g, "").replace("%", "");
  if (!raw) return null;
  const parsed = Number(raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : raw);
  return Number.isFinite(parsed) ? parsed : null;
};

// Valores da aba Pag podem chegar como números do XML do Excel ("1234.56")
// ou como textos formatados no padrão brasileiro ("1.234,56"). Não remova
// pontos cegamente: no primeiro formato o ponto é o separador decimal.
const orderNumber = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  let text = String(value ?? "").trim().replace(/[R$\s\u00a0]/g, "");
  if (!text) return 0;
  const comma = text.lastIndexOf(",");
  const dot = text.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    text = comma > dot ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, "");
  } else if (comma >= 0) {
    text = text.replace(",", ".");
  } else if (/^-?\d{1,3}(?:\.\d{3})+$/.test(text)) {
    text = text.replace(/\./g, "");
  }
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : 0;
};

const ratio = (value) => {
  const n = number(value);
  return n == null ? null : Math.abs(n) > 1.5 ? n / 100 : n;
};

const excelDate = (value) => {
  if (value == null || value === "") return null;
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return value.toISOString();
  if (typeof value === "number" && value > 20000 && value < 80000) {
    const d = XLSX.SSF.parse_date_code(value);
    if (d) return new Date(Date.UTC(d.y, d.m - 1, d.d)).toISOString();
  }
  const brazilianDate = String(value).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (brazilianDate) {
    const [, day, month, year] = brazilianDate.map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return date.toISOString();
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString();
};

const cycleForDate = (date) => {
  const day = excelDate(date)?.slice(0, 10);
  if (!day) return null;
  const match = Object.entries(cycleConfig).find(([, period]) => period.start <= day && day <= period.end);
  return match ? Number(match[0]) : null;
};

const storeParts = (value, explicitCode) => {
  const text = String(value ?? "").trim();
  const match = text.match(/^(\d{4,6})\s+(.+)$/);
  const codeOnly = text.match(/^\d{4,6}$/)?.[0] ?? null;
  return {
    code: explicitCode != null && String(explicitCode).trim() ? String(explicitCode).trim() : match?.[1] ?? codeOnly,
    name: (match?.[2] ?? text).replace(/^ER\s+/i, "").trim() || "Loja não identificada",
  };
};

const rowsOf = (sheet, { blankrows = false } = {}) => XLSX.utils.sheet_to_json(sheet, {
  header: 1, defval: null, raw: true, blankrows,
});

const volumeNumber = (value) => {
  const direct = number(value);
  if (direct != null) return Math.round(direct);
  if (typeof value !== "string") return null;
  const match = value.match(/\d+(?:[.,]\d+)?/);
  return match ? Math.round(number(match[0])) : null;
};

const findHeader = (rows, terms, limit = 35) => {
  let winner = { index: 0, score: -1 };
  rows.slice(0, limit).forEach((row, index) => {
    const values = row.map(normalizeText);
    const score = terms.filter((term) => values.some((value) => value.includes(term))).length;
    if (score > winner.score) winner = { index, score };
  });
  return winner.index;
};

const findColumn = (headers, terms) => headers.map(normalizeText)
  .findIndex((header) => terms.some((term) => header.includes(term)));

const record = (indicator, data) => ({
  indicator: indicator.id,
  indicatorLabel: indicator.label,
  direction: indicator.direction,
  storeCode: data.storeCode ?? null,
  store: data.store || "Loja não identificada",
  cycle: data.cycle ?? null,
  periodStart: data.periodStart ?? null,
  periodEnd: data.periodEnd ?? null,
  date: data.date ?? data.periodEnd ?? data.periodStart ?? null,
  value: data.value ?? null,
  target: indicator.configuredTarget ?? data.target ?? null,
  unit: data.unit ?? "percent",
  numerator: data.numerator ?? null,
  denominator: data.denominator ?? null,
  volume: data.volume ?? null,
  sourceRow: data.sourceRow ?? null,
  statusSource: data.statusSource ?? null,
  notes: data.notes ?? null,
  complaints: data.complaints ?? null,
  raw: data.raw ?? {},
});

function parseMedallia(rows, indicator) {
  const headerIndex = findHeader(rows, ["ciclo", "loja", "nps"]);
  const headers = rows[headerIndex];
  const col = {
    cycle: findColumn(headers, ["ciclo"]),
    start: findColumn(headers, ["data inicio"]),
    end: findColumn(headers, ["data final"]),
    store: findColumn(headers, ["loja"]),
    responses: findColumn(headers, ["resposta"]),
    nps: findColumn(headers, ["nps"]),
    notes: findColumn(headers, ["observ"]),
    complaints: findColumn(headers, ["reclam"]),
  };
  const generalByCycle = new Map();
  let activeCycle = null;
  rows.slice(headerIndex + 1).forEach((row) => {
    const rowCycle = col.cycle >= 0 ? number(row[col.cycle]) : null;
    if (rowCycle != null) activeCycle = rowCycle;
    const labelIndex = row.findIndex((cell) => normalizeText(cell).includes("nps total"));
    if (labelIndex < 0) return;
    // A linha consolidada pode trazer a quantidade de respostas antes do NPS.
    // O percentual consolidado é o último valor numérico nessa linha.
    const total = row.slice(labelIndex + 1).map(number).filter((item) => item != null).at(-1);
    if (activeCycle != null && total != null) generalByCycle.set(String(activeCycle), total);
  });
  return rows.slice(headerIndex + 1).flatMap((row, rowOffset) => {
    if (!row[col.store] || normalizeText(row[col.store]).includes("nps total")) return [];
    const store = storeParts(row[col.store]);
    return [record(indicator, {
      storeCode: store.code, store: store.name, cycle: number(row[col.cycle]),
      periodStart: excelDate(row[col.start]), periodEnd: excelDate(row[col.end]),
      sourceRow: headerIndex + rowOffset + 2,
      value: ratio(row[col.nps]), volume: number(row[col.responses]),
      notes: row[col.notes] || null, complaints: row[col.complaints] || null,
      raw: {
        responses: number(row[col.responses]),
        resultadoGeral: generalByCycle.get(String(col.cycle >= 0 ? number(row[col.cycle]) : "")) ?? null,
      },
    })];
  });
}

function findReceivingChatFile() {
  const candidates = [
    process.env.OPERATIONS_RECEIVING_CHAT_PATH,
    projectFile("data", "chat.txt"),
    path.resolve("chat.txt"),
    path.resolve("data/chat.txt"),
    "C:/Users/carlos.saraiva/Downloads/chat.txt",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function parseReceivingChatVolumes() {
  const chatPath = findReceivingChatFile();
  if (!chatPath) return new Map();
  const volumes = new Map();
  const pendingInvoices = [];
  const cleanInvoice = (value) => {
    const token = String(value ?? "").trim().replace(/[.,]/g, "").split("-")[0].replace(/\D/g, "");
    return token.length >= 4 ? token : null;
  };
  const add = (invoice, volume) => {
    const key = cleanInvoice(invoice);
    const parsed = number(volume);
    if (key && parsed != null) volumes.set(key, Math.round(parsed));
  };
  for (const line of fs.readFileSync(chatPath, "utf8").split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) pendingInvoices.length = 0;
    const explicitText = line.match(/\bnf(?:'s|s)?\b\s*[.:#\-]*\s*(.*)/i);
    const explicitInvoices = explicitText
      ? [...explicitText[1].split(/\b(?:quantidade|qtd|qtde|qnt)\b/i)[0].matchAll(/\d[\d.]*/g)]
        .map((match) => cleanInvoice(match[0])).filter(Boolean)
      : [];
    for (const key of [...new Set(explicitInvoices)]) pendingInvoices.push(key);
    // Aceita tanto "23 Volumes" quanto "Volumes 23". Quando a palavra
    // vem depois da NF ("NF 644396 volumes 10"), priorizamos o número
    // depois de "volumes" para não confundir o número da própria NF com
    // a quantidade de caixas.
    const volumeAfterLabel = line.match(/(?:volumes?|vol\.?|vls?\.?|caixas?|cx\.?)\s*[:\-]?\s*(\d+(?:[.,]\d+)?)(?:\b|$)/i);
    const volumeBeforeLabel = line.match(/(\d+(?:[.,]\d+)?)\s*(?:volumes?|vol\.?|vls?\.?|caixas?|cx\.?)\b/i);
    const volumeMatch = volumeAfterLabel || volumeBeforeLabel;
    const quantityMatch = line.match(/\b(?:quantidade|qtd|qtde|qnt)\s*[:\-]?\s*(\d+(?:[.,]\d+)?)/i);
    // Quando a mensagem informa uma quantidade para várias NFs, a regra
    // operacional é que cada nota recebeu essa mesma quantidade.
    if (quantityMatch && (explicitInvoices.length > 1 || (!volumeMatch && pendingInvoices.length > 1))) {
      const quantity = number(quantityMatch[1]);
      const targets = [...new Set(explicitInvoices.length ? explicitInvoices : pendingInvoices)];
      targets.forEach((invoice) => add(invoice, quantity));
      pendingInvoices.length = 0;
      continue;
    }
    const matchedUnit = volumeMatch || (quantityMatch && pendingInvoices.length === 1 ? quantityMatch : null);
    if (!matchedUnit) {
      if (quantityMatch && pendingInvoices.length > 1) pendingInvoices.length = 0;
      continue;
    }
    const volume = number(matchedUnit[1]);
    let invoice = explicitInvoices[0] || null;
    if (!invoice) {
      const beforeVolume = line.slice(0, matchedUnit.index || 0);
      const candidates = [...beforeVolume.matchAll(/\b\d[\d.\-]*\b/g)]
        .map((match) => cleanInvoice(match[0])).filter(Boolean);
      invoice = candidates.at(-1) || null;
    }
    if (!invoice) invoice = pendingInvoices.shift() || null;
    else if (pendingInvoices[0] === invoice) pendingInvoices.shift();
    if (invoice) add(invoice, volume);
  }
  return volumes;
}

function parseRecebimento(rows, indicator) {
  const h = findHeader(rows, ["codigo", "loja", "recebimento", "retaguarda", "status"]);
  const headers = rows[h];
  const c = {
    cycle: findColumn(headers, ["ciclo"]), code: findColumn(headers, ["codigo"]),
    store: findColumn(headers, ["loja"]), received: findColumn(headers, ["data de recebimento"]),
    entered: findColumn(headers, ["data de entrada"]), days: findColumn(headers, ["tempo de conferencia"]),
    status: findColumn(headers, ["status"]), notes: findColumn(headers, ["observ"]),
    invoice: findColumn(headers, ["numero da nota fiscal", "nota fiscal"]), volumes: findColumn(headers, ["quantidade de volumes", "volumes"]),
  };
  const chatVolumes = parseReceivingChatVolumes();
  const parsed = rows.slice(h + 1).flatMap((row, rowOffset) => {
    if (!row[c.store]) return [];
    const sheetRow = h + rowOffset + 2;
    const store = storeParts(row[c.store], row[c.code]);
    const start = excelDate(row[c.received]);
    const end = excelDate(row[c.entered]);
    let days = number(row[c.days]);
    if (days == null && start && end) days = Math.max(0, Math.round((new Date(end) - new Date(start)) / 86400000));
    const statusSource = String(row[c.status] ?? "");
    const invoiceKey = String(row[c.invoice] ?? "").replace(/\D/g, "") || null;
    const spreadsheetVolumes = c.volumes >= 0 ? volumeNumber(row[c.volumes]) : null;
    // A partir da linha 743, a coluna F da planilha passa a ser a fonte
    // oficial de volumes. Antes dela, preservamos o histórico informado no chat.
    const useSpreadsheetVolumes = sheetRow >= 743;
    const receivingVolumes = useSpreadsheetVolumes
      ? spreadsheetVolumes
      : invoiceKey ? (chatVolumes.get(invoiceKey) ?? spreadsheetVolumes) : spreadsheetVolumes;
    const within = statusSource ? normalizeText(statusSource).includes("dentro") : days == null ? null : days <= 2;
    return [record(indicator, {
      storeCode: store.code, store: store.name, cycle: number(row[c.cycle]),
      sourceRow: sheetRow,
      // A competência do Recebimento é determinada pela data em que a carga
      // foi recebida. A data de entrada/conferência serve para apurar o SLA,
      // mas não deve mover a linha para outro ciclo.
      date: start, periodStart: start, periodEnd: end, value: within == null ? null : within ? 1 : 0,
      target: 1, numerator: within ? 1 : 0, denominator: 1,
      statusSource: statusSource || null, notes: row[c.notes] || null,
      raw: {
        conferenceDays: days, slaDays: 2, invoice: invoiceKey, receivingVolumes,
        receivingVolumeSource: useSpreadsheetVolumes ? "planilha" : "chat",
        receivingSheetRow: sheetRow,
      },
    })];
  });
  const seenInvoices = new Set();
  return parsed.filter((item) => {
    const invoice = item.raw?.invoice;
    if (!invoice) return true;
    const key = `${item.storeCode || item.store}\u0000${invoice}`;
    if (seenInvoices.has(key)) return false;
    seenInvoices.add(key);
    return true;
  });
}

function parseRetirada(rows, indicator) {
  const h = findHeader(rows, ["data da verificacao", "ciclo", "loja", "sem separacao"]);
  const headers = rows[h];
  const c = {
    date: findColumn(headers, ["data da verificacao"]), cycle: findColumn(headers, ["ciclo"]),
    store: findColumn(headers, ["loja"]), separation: findColumn(headers, ["sem separacao"]),
    cancellation: findColumn(headers, ["sem cancelamento"]), notes: findColumn(headers, ["observ"]),
  };
  return rows.slice(h + 1).flatMap((row, rowIndex) => {
    if (!row[c.store]) return [];
    const store = storeParts(row[c.store]);
    const separationIssue = Boolean(row[c.separation]);
    const cancellationIssue = Boolean(row[c.cancellation]);
    if (!separationIssue && !cancellationIssue) return [];
    return [
      separationIssue ? record(indicator, {
        storeCode: store.code, store: store.name, cycle: number(row[c.cycle]), date: excelDate(row[c.date]),
        sourceRow: h + rowIndex + 2,
        value: 1, unit: "count", notes: row[c.notes] || null,
        raw: { scoreType: "sem_separacao_apos_16h", sourceMark: row[c.separation], orderKey: rowIndex },
      }) : null,
      cancellationIssue ? record(indicator, {
        storeCode: store.code, store: store.name, cycle: number(row[c.cycle]), date: excelDate(row[c.date]),
        sourceRow: h + rowIndex + 2,
        value: 1, unit: "count", notes: row[c.notes] || null,
        raw: { scoreType: "sem_cancelamento", sourceMark: row[c.cancellation], orderKey: rowIndex },
      }) : null,
    ].filter(Boolean);
  });
}

function parseDailyOrderTotals(rows, indicator, resultColumn) {
  const result = [];
  for (let headerRow = 0; headerRow < rows.length - 2; headerRow += 1) {
    const labels = rows[headerRow] ?? [];
    const storeColumn = labels.findIndex((value) => normalizeText(value) === "loja");
    if (storeColumn < 0) continue;
    const metricLabels = rows[headerRow + 1] ?? [];
    const normalizedMetrics = metricLabels.map(normalizeText);
    if (!normalizedMetrics.includes("captados")) continue;
    const codeColumn = labels.findIndex((value, index) => index > storeColumn && normalizeText(value).includes("codigo"));
    const firstMetricColumn = codeColumn >= 0 ? codeColumn + 1 : storeColumn + 1;
    const dailyColumns = [];
    let activeDate = null;
    for (let column = firstMetricColumn; column < Math.max(labels.length, metricLabels.length); column += 1) {
      const headerDate = excelDate(labels[column]);
      if (headerDate) activeDate = headerDate;
      if (normalizedMetrics[column] !== "captados" || !activeDate) continue;
      const expectedResult = resultColumn === "faturados" ? "faturados" : "cancelados";
      if (!normalizedMetrics[column + 1]?.includes(expectedResult)) continue;
      dailyColumns.push({ date: activeDate, captured: column, result: column + 1 });
    }
    if (!dailyColumns.length) continue;

    for (let rowIndex = headerRow + 2; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex] ?? [];
      const storeCell = row[storeColumn];
      const explicitCode = codeColumn >= 0 && /^\d{4,6}$/.test(String(row[codeColumn] ?? "").trim()) ? row[codeColumn] : null;
      if (!storeCell || isGeneralSummaryStore(storeCell) || /^(total|media)/i.test(String(storeCell).trim())) break;
      const store = storeParts(storeCell, explicitCode);
      if (!store.code || !/^\d{4,6}$/.test(String(store.code).trim())) break;
      for (const day of dailyColumns) {
        const captured = number(row[day.captured]) ?? 0;
        const resultCount = number(row[day.result]) ?? 0;
        if (captured <= 0) continue;
        const value = resultCount / captured;
        const cycle = cycleForDate(day.date);
        const cyclePeriod = cycle == null ? null : cycleConfig[String(cycle)];
        result.push(record(indicator, {
          storeCode: store.code, store: store.name, cycle, date: day.date,
          periodStart: cyclePeriod?.start ? `${cyclePeriod.start}T00:00:00.000Z` : null,
          periodEnd: cyclePeriod?.end ? `${cyclePeriod.end}T00:00:00.000Z` : null,
          value, unit: "percent", numerator: resultCount, denominator: captured, volume: captured,
          sourceRow: rowIndex + 1,
          raw: { captured, [resultColumn]: resultCount, dailyDate: day.date, sourceFormat: "tabela_diaria_por_loja" },
        }));
      }
    }
  }
  return result;
}

function parseCancellation(rows, indicator) {
  const daily = parseDailyOrderTotals(rows, indicator, "cancelados");
  const result = [];
  for (let h = 0; h < rows.length - 2; h += 1) {
    const headerText = normalizeText(rows[h].filter(Boolean).join(" "));
    if (!headerText.includes("captados") || normalizeText(rows[h + 1]?.[0]) !== "loja") continue;
    const summaryColumn = rows[h].findIndex((value) => normalizeText(value) === "saldo total");
    if (summaryColumn < 0) continue;
    const dates = rows[h + 1].slice(0, summaryColumn).map(excelDate).filter(Boolean).sort();
    const periodEnd = dates.at(-1) ?? excelDate(rows[h]?.[0]);
    let end = h + 2;
    while (end < rows.length && normalizeText(rows[end]?.[0]) !== "loja"
      && !normalizeText(rows[end].filter(Boolean).join(" ")).includes("captados")) end += 1;
    for (let r = h + 2; r < end; r += 1) {
      if (!rows[r]?.[0]) continue;
      const store = storeParts(rows[r][0]);
      const sourceSaldoTotal = ratio(rows[r][summaryColumn]);
      const totalCaptured = number(rows[r][summaryColumn + 1]);
      const totalCancelled = number(rows[r][summaryColumn + 2]);
      if (sourceSaldoTotal == null && totalCaptured == null) continue;
      const cancellationRate = sourceSaldoTotal ?? (totalCaptured ? (totalCancelled || 0) / totalCaptured : null);
      // Para cancelamentos, o valor exibido é o próprio Saldo Total da planilha:
      // quanto menor, melhor (meta abaixo de 2%).
      const performance = cancellationRate == null ? null : Math.max(0, Math.min(1, cancellationRate));
      result.push(record(indicator, {
        storeCode: store.code, store: store.name, date: periodEnd, value: performance,
        sourceRow: r + 1,
        numerator: totalCaptured == null ? null : totalCancelled || 0,
        denominator: totalCaptured, volume: totalCaptured,
        raw: { sourceSaldoTotal, cancellationRate, performance, totalCaptured, totalCancelled },
      }));
    }
  }
  const dailySourceRows = new Set(daily.map((item) => item.sourceRow));
  return [...result.filter((item) => !dailySourceRows.has(item.sourceRow)), ...daily];
}

function parseTrilogo(rows, indicator) {
  const h = findHeader(rows, ["ciclo", "data da verificacao", "loja", "ticket", "status"]);
  const headers = rows[h];
  const c = {
    cycle: findColumn(headers, ["ciclo"]), verifyDate: findColumn(headers, ["data da verificacao"]),
    store: findColumn(headers, ["loja"]), openedAt: findColumn(headers, ["data abertura"]),
    ticket: findColumn(headers, ["ticket", "chamado"]), status: findColumn(headers, ["status"]),
    notes: findColumn(headers, ["observ"]),
  };
  return rows.slice(h + 1).flatMap((row, rowOffset) => {
    if (!row[c.store] || (c.ticket >= 0 && !row[c.ticket])) return [];
    const store = storeParts(row[c.store]);
    return [record(indicator, {
      storeCode: store.code, store: store.name, cycle: number(row[c.cycle]),
      // O ciclo do chamado é definido pela data em que ele foi aberto.
      // A data de verificação permanece disponível no raw para auditoria,
      // mas não deve determinar a competência do ciclo.
      date: excelDate(c.openedAt >= 0 ? row[c.openedAt] : row[c.verifyDate]), value: 1, unit: "count",
      sourceRow: h + rowOffset + 2,
      statusSource: c.status >= 0 ? row[c.status] : null,
      notes: c.notes >= 0 ? row[c.notes] || null : null,
      raw: Object.fromEntries(headers.map((header, index) => [String(header ?? `column_${index + 1}`), row[index]])),
    })];
  });
}

function parseQuebra(rows, indicator) {
  const h = findHeader(rows, ["ciclo", "periodo", "loja", "quebra", "vendidos"]);
  const headers = rows[h];
  const c = {
    cycle: findColumn(headers, ["ciclo"]), start: 1, end: 2, store: findColumn(headers, ["loja"]),
    broken: findColumn(headers, ["quebra de itens"]), sold: findColumn(headers, ["itens vendidos"]),
    value: findColumn(headers, ["sem quebra", "%"]),
  };
  return rows.slice(h + 1).flatMap((row, rowOffset) => {
    if (!row[c.store]) return [];
    const store = storeParts(row[c.store]);
    const broken = number(row[c.broken]);
    const sold = number(row[c.sold]);
    const value = sold ? (broken || 0) / sold : ratio(row[c.value]);
    return [record(indicator, {
      storeCode: store.code, store: store.name, cycle: number(row[c.cycle]),
      sourceRow: h + rowOffset + 2,
      periodStart: excelDate(row[c.start]), periodEnd: excelDate(row[c.end]), value,
      numerator: broken, denominator: sold, volume: sold, raw: { brokenItems: broken, soldItems: sold },
    })];
  });
}

function parseSaldo(rows, indicator) {
  const daily = parseDailyOrderTotals(rows, indicator, "faturados");
  const result = [];
  for (let h = 0; h < rows.length - 2; h += 1) {
    const text = normalizeText(rows[h].filter(Boolean).join(" "));
    if (!text.includes("captados") || !text.includes("faturados") || normalizeText(rows[h + 1]?.[0]) !== "loja") continue;
    const summaryColumn = rows[h].findIndex((value) => normalizeText(value) === "saldo total");
    if (summaryColumn < 0) continue;
    const dates = rows[h + 1].slice(0, summaryColumn).map(excelDate).filter(Boolean).sort();
    const periodEnd = dates.at(-1) ?? excelDate(rows[h]?.[0]);
    let end = h + 2;
    while (end < rows.length && normalizeText(rows[end]?.[0]) !== "loja" && !normalizeText(rows[end].filter(Boolean).join(" ")).includes("captados")) end += 1;
    for (let r = h + 2; r < end; r += 1) {
      if (!rows[r]?.[0]) continue;
      const store = storeParts(rows[r][0]);
      const sourceSaldoTotal = ratio(rows[r][summaryColumn]);
      const totalCaptured = number(rows[r][summaryColumn + 1]);
      const totalBilled = number(rows[r][summaryColumn + 2]);
      if (sourceSaldoTotal == null && totalCaptured == null) continue;
      const fulfillmentRate = sourceSaldoTotal ?? (totalCaptured ? (totalBilled || 0) / totalCaptured : null);
      const performance = fulfillmentRate == null ? null : Math.max(0, Math.min(1, fulfillmentRate));
      result.push(record(indicator, {
        storeCode: store.code, store: store.name, date: periodEnd,
        sourceRow: r + 1,
        value: performance, volume: totalCaptured,
        raw: { sourceSaldoTotal, fulfillmentRate, performance, totalCaptured, totalBilled },
      }));
    }
  }
  const dailySourceRows = new Set(daily.map((item) => item.sourceRow));
  return [...result.filter((item) => !dailySourceRows.has(item.sourceRow)), ...daily];
}

function parseGeneric(rows, indicator) {
  const h = findHeader(rows, ["loja", "ciclo", "codigo", "resultado", "percentual", "meta"]);
  const headers = rows[h] ?? [];
  const c = {
    cycle: findColumn(headers, ["ciclo"]), code: findColumn(headers, ["codigo", "cod loja"]),
    store: findColumn(headers, ["loja", "filial"]), start: findColumn(headers, ["data inicio", "periodo inicial", "inicio"]),
    end: findColumn(headers, ["data final", "periodo final", "fim"]), date: findColumn(headers, ["data"]),
    target: findColumn(headers, ["meta", "limite"]), status: findColumn(headers, ["status", "situacao"]),
    volume: findColumn(headers, ["volume", "quantidade", "qtd", "pedidos"]),
    numerator: findColumn(headers, ["numerador", "no prazo", "dentro do prazo", "entregues no prazo", "acertos"]),
    denominator: findColumn(headers, ["denominador", "total de pedidos", "pedidos totais", "total pedidos", "entregas"]),
    value: findColumn(headers, ["percentual", "atingido", "resultado", "realizado", "utilizacao", "aderencia", "performance", "conformidade", "d 1", "nps", "%", "saldo", "quebra"]),
  };
  if (c.store < 0) c.store = 0;
  if (c.value < 0) c.value = headers.findIndex((header) => String(header ?? "").includes("%"));
  const generalByCycle = new Map();
  let activeCycle = null;
  rows.slice(h + 1).forEach((row) => {
    const rowCycle = c.cycle >= 0 ? number(row[c.cycle]) : null;
    if (rowCycle != null) activeCycle = rowCycle;
    const labelIndex = row.findIndex(isGeneralSummaryLabel);
    if (labelIndex < 0 || activeCycle == null) return;
    const general = c.value >= 0 ? number(row[c.value]) : null;
    const fallback = general == null ? row.slice(labelIndex + 1).map(number).find((item) => item != null) : general;
    if (fallback != null) generalByCycle.set(String(activeCycle), indicator.id === "saldo-pedidos" ? fallback : ratio(fallback));
  });
  let rowActiveCycle = null;
  return rows.slice(h + 1).flatMap((row, rowOffset) => {
    if (!row || row.every((cell) => cell == null || cell === "")) return [];
    const rowCycle = c.cycle >= 0 ? number(row[c.cycle]) : null;
    if (rowCycle != null) rowActiveCycle = rowCycle;
    const cycleValue = rowCycle ?? rowActiveCycle;
    const storeCell = row[c.store];
    if (!storeCell || isGeneralSummaryStore(storeCell) || /total|media/i.test(String(storeCell))) return [];
    const store = storeParts(storeCell, c.code >= 0 ? row[c.code] : null);
    let value = c.value >= 0 ? number(row[c.value]) : null;
    if (value != null && indicator.id !== "saldo-pedidos") value = ratio(value);
    const statusSource = c.status >= 0 ? row[c.status] : null;
    if (value == null && statusSource) {
      const status = normalizeText(statusSource);
      if (status.includes("dentro") || status.includes("conforme")) value = 1;
      else if (status.includes("fora") || status.includes("nao conforme")) value = 0;
    }
    // Sem valor numa coluna reconhecida, mantemos a ausência como nula.
    // Nunca inferimos resultado pelo último número da linha: ele pode ser o
    // ciclo, uma meta ou uma quantidade de referência, criando falsos resultados.
    return [record(indicator, {
      storeCode: store.code, store: store.name,
      sourceRow: h + rowOffset + 2,
      cycle: cycleValue,
      periodStart: c.start >= 0 ? excelDate(row[c.start]) : null,
      periodEnd: c.end >= 0 ? excelDate(row[c.end]) : null,
      date: c.date >= 0 ? excelDate(row[c.date]) : null,
      value, target: c.target >= 0 ? ratio(row[c.target]) : null,
      volume: c.volume >= 0 ? number(row[c.volume]) : null,
      numerator: c.numerator >= 0 ? number(row[c.numerator]) : null,
      denominator: c.denominator >= 0 ? number(row[c.denominator]) : null,
      statusSource: statusSource || null,
      raw: {
        ...Object.fromEntries(headers.map((header, index) => [String(header ?? `column_${index + 1}`), row[index]])),
        resultadoGeral: generalByCycle.get(String(cycleValue ?? "")) ?? null,
      },
    })];
  });
}

const resolveSheet = (workbook, indicator) => {
  const sheets = workbook.SheetNames.map((name) => ({ name, normalized: normalizeText(name) }));
  return sheets.find((sheet) => sheet.normalized === indicator.alias)
    ?? sheets.find((sheet) => sheet.normalized.includes(indicator.alias) || indicator.alias.includes(sheet.normalized));
};

const statusFor = (value, target, direction, sourceStatus) => {
  if (value == null) return "unknown";
  if (target != null) {
    const delta = direction === "lower" ? target - value : value - target;
    return delta >= 0 ? "good" : "bad";
  }
  const source = normalizeText(sourceStatus);
  if (source.includes("fora") || source.includes("nao conforme")) return "bad";
  if (source.includes("dentro") || source.includes("conforme")) return "good";
  return "unknown";
};

const invalidDateText = (value) => {
  const match = String(value ?? "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return false;
  const [, day, month, year] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day;
};

const aggregate = (rows, indicator) => {
  const valid = rows.filter((row) => row.value != null);
  const weighted = valid.filter((row) => row.numerator != null && row.denominator);
  let value = null;
  if (weighted.length) {
    const denominator = weighted.reduce((sum, row) => sum + row.denominator, 0);
    value = denominator ? weighted.reduce((sum, row) => sum + row.numerator, 0) / denominator : null;
  } else if (valid[0]?.unit === "count") value = valid.reduce((sum, row) => sum + row.value, 0);
  else if (!valid.length && ZERO_WHEN_ABSENT.has(indicator.id)) value = 0;
  else if (valid.length) {
    const byVolume = valid.filter((row) => row.volume > 0);
    value = byVolume.length
      ? byVolume.reduce((sum, row) => sum + row.value * row.volume, 0) / byVolume.reduce((sum, row) => sum + row.volume, 0)
      : valid.reduce((sum, row) => sum + row.value, 0) / valid.length;
  }
  const targets = valid.map((row) => row.target).filter((item) => item != null);
  const target = targets.length
    ? targets.reduce((sum, item) => sum + item, 0) / targets.length
    : indicator.configuredTarget ?? null;
  const status = value === 0 && !valid.length && indicator.id === "arruamento"
    ? "unknown"
    : statusFor(value, target, indicator.direction, valid.map((row) => row.statusSource).find(Boolean));
  return {
    value, target, count: valid.length, status,
  };
};

function quality(records, workbook, resolvedSheets) {
  const issues = [];
  const issueKeys = new Set();
  const issueGuidance = {
    missing_sheet: { impact: "O indicador não pode ser calculado.", resolution: "Inclua a aba esperada na planilha ou atualize o mapeamento da fonte." },
    invalid_date: { impact: "O registro pode ficar fora do ciclo ou do período filtrado.", resolution: "Corrija a data na planilha e importe novamente." },
    invalid_percent: { impact: "O resultado pode distorcer o ranking e o status da meta.", resolution: "Revise a unidade da coluna: percentual deve estar entre 0% e 100%." },
    missing_store_code: { impact: "A loja pode não ser conciliada com pedidos e outras fontes.", resolution: "Preencha o código oficial da loja na origem." },
    duplicate_grain: { impact: "O resultado pode estar contado mais de uma vez.", resolution: "Remova duplicidades mantendo uma linha por loja, indicador, ciclo e data." },
    corrected_store_identity: { impact: "O sistema normalizou a identificação antes de calcular.", resolution: "Padronize nome e código da loja na planilha para evitar correções automáticas." },
  };
  const add = (severity, code, message, extra = {}) => {
    const key = [severity, code, message, extra.indicator || "", extra.store || "", extra.key || ""].join("|");
    if (issueKeys.has(key)) return;
    issueKeys.add(key);
    const guidance = issueGuidance[code] || { impact: "Pode afetar a confiabilidade do recorte analisado.", resolution: "Verifique o registro indicado na planilha e importe novamente após a correção." };
    issues.push({ severity, code, message, status: "open", impact: guidance.impact, resolution: guidance.resolution, sourceSheet: extra.indicator ? resolvedSheets[extra.indicator] || null : null, ...extra });
  };
  INDICATORS.forEach((indicator) => {
    if (!resolvedSheets[indicator.id]) add("critical", "missing_sheet", `Aba não encontrada para ${indicator.label}`, { indicator: indicator.id });
  });
  const keys = new Map();
  records.forEach((item) => {
    if (item.raw.dataQualityCorrection) add("medium", "corrected_store_identity", item.raw.dataQualityCorrection, { indicator: item.indicator, store: item.store });
    for (const [field, value] of Object.entries(item.raw)) {
      const normalizedField = normalizeText(field);
      if (normalizedField.includes("data") && !normalizedField.includes("dataqualitycorrection") && value != null && value !== "" && (invalidDateText(value) || !excelDate(value))) {
        add("high", "invalid_date", `Data inválida em ${field}: ${String(value)}`, { indicator: item.indicator, store: item.store });
      }
    }
    if (!item.storeCode) add("medium", "missing_store_code", `Loja sem código: ${item.store}`, { indicator: item.indicator });
    if (item.unit === "percent" && item.value != null && (item.value < 0 || item.value > 1.2)) add("high", "invalid_percent", `Percentual fora do intervalo: ${item.value}`, { indicator: item.indicator, store: item.store });
    if (!["recebimento", "retirada", "retirada-cancelados", "entrega-cancelados"].includes(item.indicator)) {
      const key = [item.indicator, item.storeCode || normalizeText(item.store), item.cycle, item.date].join("|");
      const duplicate = keys.get(key) || { count: 0, records: [] };
      duplicate.count += 1;
      duplicate.records.push({ line: item.sourceRow, store: item.store, cycle: item.cycle, date: item.date, value: item.value, indicator: item.indicator });
      keys.set(key, duplicate);
    }
  });
  [...keys.entries()].filter(([, duplicate]) => duplicate.count > 1).slice(0, 50)
    .forEach(([key, duplicate]) => add("medium", "duplicate_grain", `Possível duplicidade (${duplicate.count} registros)`, { key, duplicateRecords: duplicate.records }));
  return {
    workbookSheets: workbook.SheetNames, issues,
    summary: issues.reduce((acc, item) => ({ ...acc, [item.severity]: (acc[item.severity] || 0) + 1 }), {}),
  };
}

function buildModel(records, source, qualityReport) {
  const byIndicator = {};
  const stores = [...new Set(records.map((item) => item.store).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR"));
  const storeCodeByName = new Map(records.filter((item) => item.store && item.storeCode).map((item) => [item.store, String(item.storeCode)]));
  const cycles = [...new Set(records.map((item) => item.cycle).filter((value) => value != null))].sort((a, b) => a - b);
  for (const indicator of INDICATORS) {
    const all = records.filter((item) => item.indicator === indicator.id);
    const cycleKeys = all.map((item) => item.cycle).filter((value) => value != null);
    const latestKey = cycleKeys.length
      ? Math.max(...cycleKeys)
      : all.map((item) => item.date ?? item.periodEnd ?? "").filter(Boolean).sort().at(-1) ?? null;
    const latest = latestKey == null ? all : all.filter((item) => (item.cycle ?? item.date ?? item.periodEnd ?? "") === latestKey);
    const groups = new Map();
    latest.forEach((item) => groups.set(item.store, [...(groups.get(item.store) || []), item]));
    const ranking = stores.map((store) => ({ store, storeCode: storeCodeByName.get(store) ?? null, ...aggregate(groups.get(store) || [], indicator) }))
      .sort((a, b) => a.value == null ? 1 : b.value == null ? -1 : b.value - a.value || a.store.localeCompare(b.store, "pt-BR"));
    const generalByCycle = Object.fromEntries(all
      .filter((item) => item.raw?.resultadoGeral != null && item.cycle != null)
      .map((item) => [String(item.cycle), item.raw.resultadoGeral]));
    const generalKeys = Object.keys(generalByCycle).sort((a, b) => Number(a) - Number(b));
    const latestGeneral = generalByCycle[String(latestKey)]
      ?? generalByCycle[generalKeys.filter((key) => Number(key) <= Number(latestKey)).at(-1)]
      ?? null;
    const current = indicator.id === "retirada"
      ? {
        value: null,
        target: indicator.configuredTarget ?? null,
        count: latest.length,
        status: "unknown",
      }
      : (() => {
        const result = aggregate(latest, indicator);
        const value = latestGeneral ?? result.value;
        return { ...result, value, status: statusFor(value, result.target, indicator.direction, latestGeneral == null ? latest.find((row) => row.statusSource)?.statusSource : null) };
      })();
    const periods = [...new Set(all.map((item) => item.cycle ?? item.date ?? item.periodEnd).filter(Boolean))]
      .sort((a, b) => typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));
    byIndicator[indicator.id] = {
      ...indicator, latestKey, current, ranking, generalByCycle,
      trend: indicator.id === "retirada" ? [] : periods.map((period) => ({ period: String(period), ...aggregate(all.filter((item) => (item.cycle ?? item.date ?? item.periodEnd) === period), indicator) })),
      records: all,
    };
  }
  const matrix = stores.map((store) => ({
    store, storeCode: storeCodeByName.get(store) ?? null,
    indicators: Object.fromEntries(INDICATORS.map((indicator) => {
      const all = byIndicator[indicator.id].records.filter((item) => item.store === store);
      const storeCycles = all.map((item) => item.cycle).filter((value) => value != null);
      const latest = storeCycles.length
        ? Math.max(...storeCycles)
        : all.map((item) => item.date ?? item.periodEnd ?? "").filter(Boolean).sort().at(-1);
      return [indicator.id, aggregate(all.filter((item) => (item.cycle ?? item.date ?? item.periodEnd ?? "") === latest), indicator)];
    })),
  }));
  const alerts = matrix.flatMap((entry) => Object.entries(entry.indicators)
    .filter(([, result]) => result.status === "bad")
    .map(([indicator, result]) => ({ store: entry.store, storeCode: entry.storeCode, indicator, ...result })));
  return {
    source,
    meta: { generatedAt: new Date().toISOString(), storeCount: stores.length, recordCount: records.length },
    filters: { stores, cycles, indicators: INDICATORS.map(({ id, label }) => ({ id, label })) },
    indicators: byIndicator, stores: matrix, alerts, quality: qualityReport,
  };
}

export function parseWorkbook(filePath) {
  const workbook = readWorkbook(filePath, { cellDates: true, cellFormula: true, cellNF: true });
  const records = [];
  const resolvedSheets = {};
  for (const indicator of INDICATORS) {
    const resolved = resolveSheet(workbook, indicator);
    if (!resolved) continue;
    resolvedSheets[indicator.id] = resolved.name;
    const rows = rowsOf(workbook.Sheets[resolved.name], { blankrows: indicator.id === "recebimento" });
    const parsed = indicator.id === "medallia" ? parseMedallia(rows, indicator)
      : indicator.id === "recebimento" ? parseRecebimento(rows, indicator)
        : indicator.id === "retirada" ? parseRetirada(rows, indicator)
          : indicator.id === "trilogo" ? parseTrilogo(rows, indicator)
            : indicator.id === "quebra-estoque" ? parseQuebra(rows, indicator)
            : indicator.id === "saldo-pedidos" ? parseSaldo(rows, indicator)
        : indicator.id.endsWith("cancelados") ? parseCancellation(rows, indicator)
          : parseGeneric(rows, indicator);
    records.push(...parsed);
  }
  // Linhas agregadas podem aparecer como "Geral" em algumas abas. Elas
  // alimentam o resultado oficial do ciclo, mas nunca representam lojas.
  const generalByIndicatorCycle = new Map();
  const activeCycles = new Map();
  const generalRows = new Set();
  records.forEach((item) => {
    if (item.cycle != null) activeCycles.set(item.indicator, item.cycle);
    const cycle = item.cycle ?? activeCycles.get(item.indicator) ?? null;
    if (!isGeneralSummaryStore(item.store)) return;
    generalRows.add(item);
    if (item.value != null && cycle != null) {
      generalByIndicatorCycle.set(`${item.indicator}|${cycle}`, item.value);
      activeCycles.set(item.indicator, cycle);
    }
  });
  const cleanRecords = records.filter((item) => !generalRows.has(item));
  cleanRecords.forEach((item) => {
    const official = item.cycle == null ? null : generalByIndicatorCycle.get(`${item.indicator}|${item.cycle}`);
    if (official != null) item.raw = { ...item.raw, resultadoGeral: official };
  });
  const canonicalStores = new Map([
    ["19826", "Partage"], ["20740", "Madureira"], ["21044", "Alcântara"],
    ["21469", "Juiz de Fora"], ["21740", "Benfica"], ["21483", "Três Rios"],
    ["22552", "Raul Soares"], ["22554", "Além Paraíba"], ["22555", "Manhuaçu"],
    ["22588", "Leopoldina"], ["23318", "Santos Dumont"], ["25195", "Caratinga"],
    ["23441", "Carangola"], ["24064", "Aimorés"],
  ]);
  const codeToName = new Map(canonicalStores);
  const nameToCode = new Map();
  cleanRecords.forEach((item) => {
    if (item.storeCode && !/^\d+$/.test(item.store)) {
      if (!codeToName.has(String(item.storeCode))) codeToName.set(String(item.storeCode), item.store);
      nameToCode.set(normalizeText(item.store), String(item.storeCode));
    }
  });
  for (const [code, name] of canonicalStores) nameToCode.set(normalizeText(name), code);
  cleanRecords.forEach((item) => {
    item.storeCode = canonicalStoreCode(item.storeCode);
    const normalizedStore = normalizeText(item.store);
    if (String(item.storeCode) === "23554" || normalizedStore === "alem paraiba") {
      item.raw.dataQualityCorrection = "Código/nome normalizado para 22554 - Além Paraíba";
      item.storeCode = "22554";
    }
    if (normalizedStore === "leopldina") {
      item.raw.dataQualityCorrection = "Nome normalizado para Leopoldina";
      item.storeCode = "22588";
    }
    if (!item.storeCode && nameToCode.has(normalizeText(item.store))) item.storeCode = nameToCode.get(normalizeText(item.store));
    if (item.storeCode && codeToName.has(String(item.storeCode))) item.store = codeToName.get(String(item.storeCode));
  });
  const stat = fs.statSync(filePath);
  const source = {
    path: path.resolve(filePath), fileName: path.basename(filePath),
    modifiedAt: stat.mtime.toISOString(), size: stat.size, resolvedSheets,
  };
  const model = buildModel(cleanRecords, source, quality(cleanRecords, workbook, resolvedSheets));
  const ordersPath = findOrdersWorkbook();
  let orders = null;
  if (ordersPath && fs.existsSync(ordersPath)) {
    const orderStat = fs.statSync(ordersPath);
    const orderModifiedAt = orderStat.mtime.toISOString();
    if (ordersMemo?.path === path.resolve(ordersPath) && ordersMemo.modifiedAt === orderModifiedAt) orders = ordersMemo.value;
    else {
      try { orders = orderStat.size > 1 * 1024 * 1024 ? parseOrdersLargeWorkbook(ordersPath) : parseOrdersWorkbook(ordersPath); }
      catch (error) {
        try { orders = orderStat.size > 1 * 1024 * 1024 ? parseOrdersWorkbook(ordersPath) : parseOrdersLargeWorkbook(ordersPath); }
        catch (largeError) { orders = { error: largeError.message || error.message, source: { fileName: path.basename(ordersPath), modifiedAt: orderModifiedAt }, period: { start: null, end: null, days: 0 }, stores: [] }; }
      }
      if (orders && !orders.error) ordersMemo = { path: path.resolve(ordersPath), modifiedAt: orderModifiedAt, value: orders };
    }
  }
  if (!orders) {
    const pivotPath = "C:/Users/carlos.saraiva/.codex/attachments/847fa707-dee0-45d1-82ef-a6c88f6eaaf3/pasted-text.txt";
    if (fs.existsSync(pivotPath)) orders = parseOrdersPivotSummary(pivotPath);
  }
  return { ...model, orders };
}

function parseOrdersPivotSummary(filePath) {
  const itemTotals = new Map([
    ["19826", 597837], ["20740", 648201], ["21044", 604254], ["21469", 829231], ["21470", 90756],
    ["21483", 200582], ["22552", 74986], ["22554", 56573], ["22555", 414028], ["22588", 50048],
    ["23318", 57281], ["25195", 223498], ["23441", 125831], ["24064", 42335],
  ]);
  const canonical = new Map([
    ["19826", "Partage"], ["20740", "Madureira"], ["21044", "Alcântara"], ["21469", "Juiz de Fora"],
    ["21470", "Captação Juiz de Fora"], ["21483", "Três Rios"], ["22552", "Raul Soares"], ["22554", "Além Paraíba"],
    ["22555", "Manhuaçu"], ["22588", "Leopoldina"], ["23318", "Santos Dumont"], ["25195", "Caratinga"],
    ["23433", "Caratinga"],
    ["23441", "Carangola"], ["24064", "Aimorés"],
  ]);
  // [entrega, retirada] por motivo. Esta base reconcilia com os 35.247
  // cancelados da tabela dinâmica de pedidos.
  const cancellationReasons = new Map([
    ["19826", { usuario: [1091, 2209], analisePagamento: [135, 8], antifraude: [7, 0], inatividade: [6, 3], estoque: [13, 0], prazoPendencia: [191, 24], recusaExterna: [1, 0] }],
    ["20740", { usuario: [1429, 3966], analisePagamento: [117, 5], antifraude: [10, 2], inatividade: [27, 46], estoque: [178, 0], prazoAnalisePagamento: [1, 0], prazoPendencia: [332, 46], recusaExterna: [1, 0] }],
    ["21044", { usuario: [1032, 3664], analisePagamento: [192, 16], antifraude: [5, 0], inatividade: [12, 21], estoque: [7, 0], prazoAnalisePagamento: [1, 0], prazoPendencia: [205, 64], recusaExterna: [1, 0] }],
    ["21469", { usuario: [2244, 4828], analisePagamento: [287, 11], antifraude: [18, 1], inatividade: [28, 3], estoque: [2, 0], prazoAnalisePagamento: [1, 0], prazoPendencia: [546, 33], recusaExterna: [6, 1] }],
    ["21470", { usuario: [0, 1839], analisePagamento: [0, 4], inatividade: [0, 18], prazoPendencia: [0, 49] }],
    ["21483", { usuario: [512, 930], analisePagamento: [40, 2], antifraude: [2, 0], inatividade: [9, 2], inconsistencia: [6, 0], prazoPendencia: [72, 2], recusaExterna: [1, 0] }],
    ["22552", { usuario: [768, 397], analisePagamento: [9, 2], antifraude: [3, 0], inatividade: [1, 0], prazoPendencia: [31, 4], recusaExterna: [1, 1] }],
    ["22554", { usuario: [0, 548], analisePagamento: [0, 7], inatividade: [0, 17], prazoPendencia: [0, 7] }],
    ["22555", { usuario: [868, 384], analisePagamento: [81, 7], antifraude: [13, 0], inatividade: [20, 7], estoque: [12, 0], prazoPendencia: [294, 25], recusaExterna: [2, 0] }],
    ["22588", { usuario: [0, 285], analisePagamento: [0, 3], inatividade: [0, 2], prazoPendencia: [0, 5] }],
    ["23318", { usuario: [0, 526], analisePagamento: [0, 2], inatividade: [0, 5], prazoPendencia: [0, 6] }],
    ["25195", { usuario: [633, 766], analisePagamento: [38, 1], antifraude: [6, 0], inatividade: [9, 5], inconsistencia: [4, 0], prazoPendencia: [115, 29], recusaExterna: [2, 2] }],
    ["23441", { usuario: [796, 687], analisePagamento: [17, 3], inatividade: [2, 5], inconsistencia: [6, 0], prazoPendencia: [199, 13], recusaExterna: [2, 0] }],
    ["24064", { usuario: [230, 695], analisePagamento: [3, 1], inatividade: [0, 6], prazoPendencia: [32, 32] }],
  ]);
  const fiscalSummaryPath = "C:/Users/carlos.saraiva/.codex/attachments/5b8a8c67-bb07-4f07-b54b-540e98f9e17b/pasted-text.txt";
  const fiscalByStore = fs.existsSync(fiscalSummaryPath) ? parseCancellationFiscalSummary(fiscalSummaryPath) : new Map();
  const statuses = new Set(["aprovado", "cancelado", "entregue", "pendente", "separacao", "transporte"]);
  const resellerRoles = new Set(["bronze", "cobre", "diamante", "diamante gb", "esmeralda gb", "ouro", "platina", "prata", "rubi", "revendedor"]);
  const result = [];
  let current = null;
  let currentStatus = "";
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const cells = line.split("\t");
    const label = String(cells[0] || "").trim();
    const storeMatch = label.match(/^(\d{5})\s+-/);
    if (storeMatch) {
      const code = canonicalStoreCode(storeMatch[1]);
      current = { store: canonical.get(code) || label.replace(/^\d{5}\s+-\s*/, ""), storeCode: code,
        total: 0, retirada: 0, entrega: 0, revendedor: 0, omni: 0, revendedorCategorias: {}, cancelamentoMotivos: cancellationReasons.get(code) || {}, cancelamentoFiscal: fiscalByStore.get(code) || {},
        retiradaCancelados: 0, entregaCancelados: 0, itens: itemTotals.get(code) ?? null,
        mediaRetirada: 0, mediaEntrega: 0, mediaOmni: 0, mediaItens: null };
      const deliveryTotal = Number(cells[10] || 0); const pickupTotal = Number(cells[20] || 0);
      current._deliveryAll = deliveryTotal; current._pickupAll = pickupTotal;
      result.push(current); currentStatus = ""; continue;
    }
    if (!current) continue;
    const normalized = normalizeText(label);
    if (statuses.has(normalized)) {
      currentStatus = normalized;
      if (normalized === "cancelado") {
        current.entregaCancelados = Number(cells[10] || 0);
        current.retiradaCancelados = Number(cells[20] || 0);
      }
      continue;
    }
    if (currentStatus && currentStatus !== "cancelado") {
      const grandTotal = Number(cells[21] || 0);
      if (resellerRoles.has(normalized)) {
        current.revendedor += grandTotal;
        const category = normalized === "diamante gb" ? "diamante" : normalized;
        current.revendedorCategorias[category] = (current.revendedorCategorias[category] || 0) + grandTotal;
      }
      if (normalized === "consumidor final") current.omni += grandTotal;
    }
  }
  for (const item of result) {
    item.entrega = Math.max(0, item._deliveryAll - item.entregaCancelados);
    item.retirada = Math.max(0, item._pickupAll - item.retiradaCancelados);
    item.total = item.entrega + item.retirada;
    item.pctEntrega = item.total ? item.entrega / item.total : 0;
    item.pctRetirada = item.total ? item.retirada / item.total : 0;
    item.mediaEntrega = item.entrega / 254;
    item.mediaRetirada = item.retirada / 254;
    item.mediaOmni = item.omni / 254;
    item.mediaItens = item.itens == null ? null : item.itens / 254;
    delete item._deliveryAll; delete item._pickupAll;
  }
  result.push({ store: "BOTICARIO PRODUTOS DE BELEZA LTDA", storeCode: "21732", total: 0, retirada: 0, entrega: 0,
    revendedor: 0, omni: 0, revendedorCategorias: {}, cancelamentoMotivos: cancellationReasons.get("21732") || {}, cancelamentoFiscal: fiscalByStore.get("21732") || {}, retiradaCancelados: 0, entregaCancelados: 0, itens: 5,
    pctEntrega: 0, pctRetirada: 0, mediaRetirada: 0, mediaEntrega: 0, mediaOmni: 0, mediaItens: 5 / 254 });
  const stat = fs.statSync(filePath);
  return { source: { path: path.resolve(filePath), fileName: "Resumo de pedidos informado", modifiedAt: stat.mtime.toISOString() },
    period: { start: "2026-01-01", end: "2026-09-11", days: 254 }, stores: result.sort((a, b) => b.total - a.total) };
}

function parseCancellationFiscalSummary(filePath) {
  const situations = ["disp faturamento", "nao faturado", "nf cancelada", "nf emitida"];
  const result = new Map();
  let current = null;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const cells = line.split("\t");
    const label = String(cells[0] || "").trim();
    const storeMatch = label.match(/^(\d{5})\s+-/);
    if (storeMatch) {
      current = { code: canonicalStoreCode(storeMatch[1]), values: Object.fromEntries(situations.map((key) => [key, [0, 0]])) };
      result.set(current.code, current.values);
      continue;
    }
    if (!current || !normalizeText(label).startsWith("cancelado")) continue;
    situations.forEach((key, index) => {
      current.values[key][0] += Number(cells[index + 1] || 0);
      current.values[key][1] += Number(cells[index + 6] || 0);
    });
  }
  return result;
}

// A planilha de pedidos é independente da planilha de metas.  Mantemos a
// leitura separada para que ela possa ser substituída diariamente sem mexer
// na estrutura dos indicadores operacionais.
function parseOrdersLargeWorkbook(filePath) {
  const bundledPython = path.resolve(path.dirname(process.execPath), "../../python/python.exe");
  const python = fs.existsSync(bundledPython) ? bundledPython : "python";
  const script = projectFile("server", "parse_orders_large.py");
  const result = spawnSync(python, [script, filePath], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || "Falha ao processar a planilha grande.").trim());
  return JSON.parse(result.stdout);
}

export function parseOrdersWorkbook(filePath) {
  const workbook = readWorkbook(filePath, { cellDates: true });
  const sheetName = workbook.SheetNames.find((name) => normalizeText(name) === "pag") || workbook.SheetNames[0];
  if (!sheetName || !workbook.Sheets[sheetName]) throw new Error("Não foi possível ler a aba Pag. Salve o arquivo novamente como .xlsx pelo Excel antes de importar.");
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null, raw: true });
  if (!rows.length) throw new Error("A aba Pag não contém linhas de dados.");
  const canonical = new Map([
    ["19826", "Partage"], ["20740", "Madureira"], ["21044", "Alcântara"], ["21469", "Juiz de Fora"],
    ["21470", "Benfica"], ["21483", "Três Rios"], ["22552", "Raul Soares"], ["22554", "Além Paraíba"],
    ["22555", "Manhuaçu"], ["22588", "Leopoldina"], ["23318", "Santos Dumont"], ["25195", "Caratinga"],
    ["23441", "Carangola"], ["24064", "Aimorés"],
  ]);
  const buckets = new Map();
  const resellerRoles = new Set(["bronze", "cobre", "diamante", "diamante gb", "esmeralda gb", "ouro", "platina", "prata", "rubi", "revendedor"]);
  const dates = new Set();
  const parseDate = (value) => {
    if (value instanceof Date && !Number.isNaN(value.valueOf())) return value.toISOString().slice(0, 10);
    const match = String(value ?? "").match(/(\d{2})\/(\d{2})\/(\d{4})/);
    return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
  };
  const numeric = (value) => orderNumber(value);
  for (const row of rows) {
    const source = String(row["CanalDistribuicao"] || "");
    const rawCode = source.match(/\b(\d{4,6})\b/)?.[1] || null;
    const code = rawCode ? canonicalStoreCode(rawCode) : null;
    if (!code || !canonical.has(code)) continue;
    const store = canonical.get(code);
    const day = parseDate(row["Data Captação"]);
    if (day) dates.add(day);
    const bucket = buckets.get(code) || { store, storeCode: code, total: 0, retirada: 0, entrega: 0, revendedor: 0, omni: 0, revendedorCategorias: {}, cancelamentoMotivos: {}, cancelamentoFiscal: {}, retiradaCancelados: 0, entregaCancelados: 0, itens: 0 };
    const meio = normalizeText(row.MeioCaptacao);
    const papel = normalizeText(row.Papel);
    const tipo = normalizeText(`${row["Tipo de Entrega"] || ""} ${row["Detalhe Entrega"] || ""}`);
    const isRetirada = tipo.includes("retirada") || tipo.includes("retirar na central de servicos") || tipo.includes("loja");
    const isCancelled = normalizeText(row["SituaçãoComercial"]).includes("cancelado");
    if (isCancelled) {
      if (isRetirada) bucket.retiradaCancelados += 1; else bucket.entregaCancelados += 1;
      const detailEntry = Object.entries(row).find(([key]) => normalizeText(key).includes("detalhe situacao"));
      const detail = normalizeText(detailEntry?.[1]);
      const reason = detail.includes("pelo usuario") ? "usuario"
        : detail.includes("analise do pagamento excedido") ? "prazoAnalisePagamento"
          : detail.includes("analise do pagamento") ? "analisePagamento"
            : detail.includes("antifraude") ? "antifraude"
              : detail.includes("inatividade") ? "inatividade"
                : detail.includes("inconsistencia de estoque") ? "estoque"
                  : detail.includes("inconsistencia") ? "inconsistencia"
                    : detail.includes("pendencia excedido") ? "prazoPendencia"
                      : detail.includes("autorizacao externa") ? "recusaExterna" : "outros";
      const reasonCounts = bucket.cancelamentoMotivos[reason] || [0, 0];
      reasonCounts[isRetirada ? 1 : 0] += 1;
      bucket.cancelamentoMotivos[reason] = reasonCounts;
      const fiscalEntry = Object.entries(row).find(([key]) => normalizeText(key).includes("situacao fiscal"));
      const fiscalKey = normalizeText(fiscalEntry?.[1]);
      if (fiscalKey) {
        const fiscalCounts = bucket.cancelamentoFiscal[fiscalKey] || [0, 0];
        fiscalCounts[isRetirada ? 1 : 0] += 1;
        bucket.cancelamentoFiscal[fiscalKey] = fiscalCounts;
      }
    } else {
      bucket.total += 1;
      bucket.itens += numeric(row.QtdeItens);
      if (isRetirada) bucket.retirada += 1; else bucket.entrega += 1;
      if (papel === "consumidor final") {
        bucket.omni += 1;
      } else {
        bucket.revendedor += 1;
        const category = papel === "diamante gb" ? "diamante" : papel;
        bucket.revendedorCategorias[category] = (bucket.revendedorCategorias[category] || 0) + 1;
      }
    }
    buckets.set(code, bucket);
  }
  const dayCount = Math.max(1, dates.size);
  const stores = [...buckets.values()].map((item) => ({ ...item,
    pctEntrega: item.total ? item.entrega / item.total : 0,
    pctRetirada: item.total ? item.retirada / item.total : 0,
    mediaRetirada: item.retirada / dayCount, mediaEntrega: item.entrega / dayCount,
    mediaOmni: item.omni / dayCount, mediaItens: item.itens / dayCount,
  })).sort((a, b) => b.total - a.total || a.store.localeCompare(b.store, "pt-BR"));
  const stat = fs.statSync(filePath);
  return { source: { path: path.resolve(filePath), fileName: path.basename(filePath), modifiedAt: stat.mtime.toISOString() }, period: { start: [...dates].sort()[0] || null, end: [...dates].sort().at(-1) || null, days: dayCount }, stores };
}

// Algumas exportações do ConsultaPedidos usam tags XML com o prefixo `x:` e
// não informam `dimension` no worksheet. O SheetJS reconhece a aba, mas não
// cria células nesse caso. Este leitor percorre apenas a aba Pag em fluxo,
// sem descompactar os 2+ GB do XML inteiro na memória.
function parseOrdersStreamed(bytes, fileName, options = {}) {
  const canonical = new Map([
    ["19826", "Partage"], ["20740", "Madureira"], ["21044", "Alcântara"], ["21469", "Juiz de Fora"],
    ["21470", "Benfica"], ["21483", "Três Rios"], ["22552", "Raul Soares"], ["22554", "Além Paraíba"],
    ["22555", "Manhuaçu"], ["22588", "Leopoldina"], ["23318", "Santos Dumont"], ["25195", "Caratinga"],
    ["23441", "Carangola"], ["24064", "Aimorés"],
  ]);
  const headers = new Map(); const buckets = new Map(); const daily = new Map(); const dates = new Set(); const records = [];
  let headerReady = false; let carry = ""; let rowCount = 0; let recordLines = [];
  const saveRecord = (record) => { if (options.recordFile) { recordLines.push(`${JSON.stringify(record)}\n`); if (recordLines.length >= 1000) { fs.appendFileSync(options.recordFile, recordLines.join("")); recordLines = []; } } else records.push(record); };
  const decodeXml = (value) => String(value ?? "").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  const colNumber = (letters) => [...String(letters)].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
  const valueOf = (row, ...names) => {
    for (const name of names) { const column = headers.get(normalizeText(name)); if (column && row.has(column)) return row.get(column); }
    return null;
  };
  const numeric = (value) => orderNumber(value);
  const dateValue = (value) => { const text = String(value ?? ""); const br = text.match(/(\d{2})\/(\d{2})\/(\d{4})/); if (br) return `${br[3]}-${br[2]}-${br[1]}`; const iso = text.match(/(\d{4})-(\d{2})-(\d{2})/); return iso ? iso[0] : null; };
  const reasonKey = (value) => { const text = normalizeText(value); return text.includes("pelo usuario") ? "usuario" : text.includes("analise do pagamento excedido") ? "prazoAnalisePagamento" : text.includes("analise do pagamento") ? "analisePagamento" : text.includes("antifraude") ? "antifraude" : text.includes("inatividade") ? "inatividade" : text.includes("inconsistencia de estoque") ? "estoque" : text.includes("inconsistencia") ? "inconsistencia" : text.includes("pendencia excedido") ? "prazoPendencia" : text.includes("autorizacao externa") ? "recusaExterna" : "outros"; };
  const emptyBucket = (code) => ({ store: canonical.get(code), storeCode: code, total: 0, retirada: 0, entrega: 0, revendedor: 0, omni: 0, itens: 0, retiradaCancelados: 0, entregaCancelados: 0, revendedorCategorias: {}, cancelamentoMotivos: {}, cancelamentoFiscal: {} });
  const apply = (bucket, row, pickup, canceled) => {
    if (canceled) {
      const field = pickup ? "retiradaCancelados" : "entregaCancelados"; bucket[field] += 1;
      const reason = reasonKey(valueOf(row, "DetalheSituaçãoComercial", "Detalhe Situacao Comercial")); const pair = bucket.cancelamentoMotivos[reason] || [0, 0]; pair[pickup ? 1 : 0] += 1; bucket.cancelamentoMotivos[reason] = pair;
      const fiscal = normalizeText(valueOf(row, "SituaçãoFiscal", "Situacao Fiscal")); if (fiscal) { const fiscalPair = bucket.cancelamentoFiscal[fiscal] || [0, 0]; fiscalPair[pickup ? 1 : 0] += 1; bucket.cancelamentoFiscal[fiscal] = fiscalPair; }
      return;
    }
    bucket.total += 1; bucket.itens += numeric(valueOf(row, "QtdeItens")); bucket[pickup ? "retirada" : "entrega"] += 1;
    const role = normalizeText(valueOf(row, "Papel")); if (role === "consumidor final") bucket.omni += 1; else { bucket.revendedor += 1; const category = role === "diamante gb" ? "diamante" : role; bucket.revendedorCategorias[category] = (bucket.revendedorCategorias[category] || 0) + 1; }
  };
  const consumeRow = (xml) => {
    const cells = new Map(); const cellPattern = /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c>/g; let match;
    while ((match = cellPattern.exec(xml))) {
      const ref = match[1].match(/\br="([A-Z]+)\d+"/i)?.[1]; if (!ref) continue;
      const body = match[2]; const raw = body.match(/<(?:[A-Za-z_][\w.-]*:)?(?:v|t)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?(?:v|t)>/)?.[1] ?? ""; cells.set(colNumber(ref), decodeXml(raw));
    }
    if (!headerReady) { for (const [column, value] of cells) headers.set(normalizeText(value), column); headerReady = true; return; }
    rowCount += 1;
    const source = String(valueOf(cells, "CanalDistribuicao") ?? ""); const rawCode = source.match(/\b(\d{4,6})\b/)?.[1]; const code = canonicalStoreCode(rawCode); if (!canonical.has(code)) return;
    const day = dateValue(valueOf(cells, "Data Captação")); if (day) dates.add(day);
    const type = normalizeText(`${valueOf(cells, "Tipo de Entrega") || ""} ${valueOf(cells, "Detalhe Entrega") || ""}`); const pickup = type.includes("retirada") || type.includes("retirar na central de servicos") || type.includes("loja");
    const canceled = normalizeText(valueOf(cells, "SituaçãoComercial")).includes("cancelado"); const bucket = buckets.get(code) || emptyBucket(code); apply(bucket, cells, pickup, canceled); buckets.set(code, bucket);
    saveRecord([
      String(valueOf(cells, "CodigoPedido", "Código Pedido") ?? ""), String(valueOf(cells, "NomePessoa", "Pessoa") ?? "Não informado"), source,
      String(valueOf(cells, "Papel") ?? ""), String(valueOf(cells, "Cidade") ?? ""), numeric(valueOf(cells, "ValorPraticado", "ValorPedido", "ValorTotalSemCCR", "ValorLiquido")), day,
      Number(valueOf(cells, "CicloIndicador")) || null, canceled, pickup, canceled ? 0 : numeric(valueOf(cells, "QtdeItens")),
      canceled ? reasonKey(valueOf(cells, "DetalheSituaçãoComercial", "Detalhe Situacao Comercial")) : null,
      canceled ? normalizeText(valueOf(cells, "SituaçãoFiscal", "Situacao Fiscal")) || null : null,
      normalizeText(valueOf(cells, "Papel")) === "consumidor final" ? null : normalizeText(valueOf(cells, "Papel")), canonical.get(code), code,
    ]);
    if (day) { const key = `${code}|${day}`; const dayBucket = daily.get(key) || emptyBucket(code); apply(dayBucket, cells, pickup, canceled); daily.set(key, dayBucket); }
  };
  const consumeXml = (chunk, final = false) => {
    carry += chunk;
    const rowStartPattern = /<(?:[A-Za-z_][\w.-]*:)?row\b/;
    const rowEndPattern = /<\/(?:[A-Za-z_][\w.-]*:)?row>/;
    let endMatch;
    while ((endMatch = carry.match(rowEndPattern))) {
      const end = endMatch.index;
      const endExclusive = end + endMatch[0].length;
      const startMatch = carry.match(rowStartPattern);
      const start = startMatch?.index ?? -1;
      if (start < 0 || start > end) { carry = carry.slice(endExclusive); continue; }
      consumeRow(carry.slice(start, endExclusive)); carry = carry.slice(endExclusive);
    }
    if (final) { const startMatch = carry.match(rowStartPattern); if (startMatch) { const endMatchFinal = carry.match(rowEndPattern); if (endMatchFinal) consumeRow(carry.slice(startMatch.index, endMatchFinal.index + endMatchFinal[0].length)); } }
  };
  const unzip = new Unzip((entry) => { if (entry.name !== "xl/worksheets/sheet1.xml") { entry.ondata = () => {}; entry.start(); return; } const decoder = new TextDecoder(); entry.ondata = (error, data, final) => { if (error) throw error; consumeXml(decoder.decode(data, { stream: !final }), final); }; entry.start(); });
  unzip.register(UnzipInflate);
  const chunkSize = 1024 * 1024; for (let start = 0; start < bytes.length; start += chunkSize) unzip.push(bytes.subarray(start, Math.min(bytes.length, start + chunkSize)), start + chunkSize >= bytes.length);
  if (recordLines.length && options.recordFile) fs.appendFileSync(options.recordFile, recordLines.join(""));
  if (!headerReady || rowCount === 0) throw new Error("A aba Pag não contém linhas de dados.");
  const days = Math.max(1, dates.size); const finalize = (bucket) => ({ ...bucket, pctEntrega: bucket.total ? bucket.entrega / bucket.total : 0, pctRetirada: bucket.total ? bucket.retirada / bucket.total : 0, mediaRetirada: bucket.retirada / days, mediaEntrega: bucket.entrega / days, mediaOmni: bucket.omni / days, mediaItens: bucket.itens / days });
  return { source: { fileName, modifiedAt: new Date().toISOString() }, period: { start: [...dates].sort()[0] || null, end: [...dates].sort().at(-1) || null, days: dates.size }, stores: [...buckets.values()].map(finalize).sort((a, b) => b.total - a.total || a.store.localeCompare(b.store, "pt-BR")), daily: [...daily.entries()].map(([key, bucket]) => ({ ...finalize(bucket), date: key.split("|", 2)[1] })), records, recordFile: options.recordFile || null };
}

// Parser Node usado pela rota online. Ele trabalha diretamente com os bytes
// recebidos pelo Railway, sem depender do Python/local e preserva os detalhes
// necessários para a aba Recorrência.
export function parseOrdersWorkbookBuffer(bytes, fileName = "pedidos-importados.xlsx", options = {}) {
  try { return parseOrdersStreamed(bytes, fileName, options); } catch (streamError) {
    // Arquivos menores/convencionais continuam usando o leitor completo como fallback.
  }
  const workbook = readWorkbookBuffer(bytes, { cellDates: true });
  const sheetName = workbook.SheetNames.find((name) => normalizeText(name) === "pag") || workbook.SheetNames[0];
  if (!sheetName) throw new Error("Não foi possível localizar a aba Pag no arquivo enviado.");
  if (!workbook.Sheets[sheetName]) throw new Error("A aba Pag não contém linhas de dados.");
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: null, raw: true, blankrows: false });
  if (!rows.length) throw new Error("A aba Pag não contém linhas de dados.");
  const headers = (rows.shift() || []).map(normalizeText);
  const find = (...names) => {
    const normalized = names.map(normalizeText);
    return headers.findIndex((header) => normalized.includes(header));
  };
  const c = {
    source: find("CanalDistribuicao"), type: find("Tipo de Entrega"), detailType: find("Detalhe Entrega"),
    cancel: find("SituaçãoComercial"), reason: find("DetalheSituaçãoComercial", "Detalhe Situacao Comercial"),
    fiscal: find("SituaçãoFiscal", "Situacao Fiscal"), role: find("Papel"), items: find("QtdeItens"),
    date: find("Data Captação"), order: find("CodigoPedido", "Código Pedido"), name: find("NomePessoa", "Pessoa"),
    city: find("Cidade"), value: find("ValorPraticado", "ValorPedido", "ValorTotalSemCCR", "ValorLiquido"),
    cycle: find("CicloIndicador"),
  };
  if ([c.source, c.type, c.cancel, c.role, c.items, c.date].some((index) => index < 0)) throw new Error("A aba Pag não possui todas as colunas necessárias.");
  const canonical = new Map([
    ["19826", "Partage"], ["20740", "Madureira"], ["21044", "Alcântara"], ["21469", "Juiz de Fora"],
    ["21470", "Benfica"], ["21483", "Três Rios"], ["22552", "Raul Soares"], ["22554", "Além Paraíba"],
    ["22555", "Manhuaçu"], ["22588", "Leopoldina"], ["23318", "Santos Dumont"], ["25195", "Caratinga"],
    ["23441", "Carangola"], ["24064", "Aimorés"],
  ]);
  const resellerRoles = new Set(["bronze", "cobre", "diamante", "diamante gb", "esmeralda gb", "ouro", "platina", "prata", "rubi", "revendedor"]);
  const numeric = (value) => orderNumber(value);
  const dateValue = (value) => {
    if (value instanceof Date && !Number.isNaN(value.valueOf())) return value.toISOString().slice(0, 10);
    const text = String(value ?? "");
    const br = text.match(/(\d{2})\/(\d{2})\/(\d{4})/);
    if (br) return `${br[3]}-${br[2]}-${br[1]}`;
    const iso = text.match(/(\d{4})-(\d{2})-(\d{2})/);
    return iso ? iso[0] : null;
  };
  const reasonKey = (value) => {
    const text = normalizeText(value);
    return text.includes("pelo usuario") ? "usuario" : text.includes("analise do pagamento excedido") ? "prazoAnalisePagamento" : text.includes("analise do pagamento") ? "analisePagamento" : text.includes("antifraude") ? "antifraude" : text.includes("inatividade") ? "inatividade" : text.includes("inconsistencia de estoque") ? "estoque" : text.includes("inconsistencia") ? "inconsistencia" : text.includes("pendencia excedido") ? "prazoPendencia" : text.includes("autorizacao externa") ? "recusaExterna" : "outros";
  };
  const emptyBucket = (code) => ({ store: canonical.get(code), storeCode: code, total: 0, retirada: 0, entrega: 0, revendedor: 0, omni: 0, revendedorCategorias: {}, cancelamentoMotivos: {}, cancelamentoFiscal: {}, retiradaCancelados: 0, entregaCancelados: 0, itens: 0 });
  const buckets = new Map(); const daily = new Map(); const dates = new Set(); const records = [];
  const apply = (bucket, row, pickup, canceled) => {
    if (canceled) {
      const field = pickup ? "retiradaCancelados" : "entregaCancelados"; bucket[field] += 1;
      const reason = reasonKey(row[c.reason]); const counts = bucket.cancelamentoMotivos[reason] || [0, 0]; counts[pickup ? 1 : 0] += 1; bucket.cancelamentoMotivos[reason] = counts;
      const fiscal = normalizeText(row[c.fiscal]); if (fiscal) { const fiscalCounts = bucket.cancelamentoFiscal[fiscal] || [0, 0]; fiscalCounts[pickup ? 1 : 0] += 1; bucket.cancelamentoFiscal[fiscal] = fiscalCounts; }
      return;
    }
    bucket.total += 1; bucket.itens += numeric(row[c.items]); bucket[pickup ? "retirada" : "entrega"] += 1;
    const role = normalizeText(row[c.role]); if (role === "consumidor final") bucket.omni += 1;
    else { bucket.revendedor += 1; const category = role === "diamante gb" ? "diamante" : role; bucket.revendedorCategorias[category] = (bucket.revendedorCategorias[category] || 0) + 1; }
  };
  for (const row of rows) {
    const source = String(row[c.source] ?? ""); const rawCode = source.match(/\b(\d{4,6})\b/)?.[1]; const code = canonicalStoreCode(rawCode);
    if (!canonical.has(code)) continue;
    const day = dateValue(row[c.date]); if (day) dates.add(day);
    const type = normalizeText(`${row[c.type] || ""} ${c.detailType >= 0 ? row[c.detailType] || "" : ""}`);
    const pickup = type.includes("retirada") || type.includes("retirar na central de servicos") || type.includes("loja");
    const canceled = normalizeText(row[c.cancel]).includes("cancelado");
    const bucket = buckets.get(code) || emptyBucket(code); apply(bucket, row, pickup, canceled); buckets.set(code, bucket);
    const record = { orderCode: c.order >= 0 && row[c.order] != null ? String(row[c.order]) : "", reseller: c.name >= 0 && row[c.name] != null ? String(row[c.name]) : "Não informado", channel: source, role: String(row[c.role] ?? ""), city: c.city >= 0 && row[c.city] != null ? String(row[c.city]) : "", value: numeric(c.value >= 0 ? row[c.value] : 0), date: day, cycle: c.cycle >= 0 ? Number(row[c.cycle]) || null : null, canceled, pickup, items: canceled ? 0 : numeric(row[c.items]), cancellationReason: canceled ? reasonKey(row[c.reason]) : null, fiscalSituation: canceled ? normalizeText(row[c.fiscal]) || null : null, resellerCategory: normalizeText(row[c.role]) === "consumidor final" ? null : normalizeText(row[c.role]) === "diamante gb" ? "diamante" : normalizeText(row[c.role]), store: canonical.get(code), storeCode: code };
    records.push(record);
    if (day) { const dailyKey = `${code}|${day}`; const dailyBucket = daily.get(dailyKey) || emptyBucket(code); apply(dailyBucket, row, pickup, canceled); daily.set(dailyKey, dailyBucket); }
  }
  const days = Math.max(1, dates.size);
  const finalize = (bucket) => ({ ...bucket, pctEntrega: bucket.total ? bucket.entrega / bucket.total : 0, pctRetirada: bucket.total ? bucket.retirada / bucket.total : 0, mediaRetirada: bucket.retirada / days, mediaEntrega: bucket.entrega / days, mediaOmni: bucket.omni / days, mediaItens: bucket.itens / days });
  const stores = [...buckets.values()].map(finalize).sort((a, b) => b.total - a.total || a.store.localeCompare(b.store, "pt-BR"));
  const dailyRows = [...daily.entries()].map(([key, bucket]) => ({ ...finalize(bucket), date: key.split("|", 2)[1] }));
  return { source: { fileName, modifiedAt: new Date().toISOString() }, period: { start: [...dates].sort()[0] || null, end: [...dates].sort().at(-1) || null, days: dates.size }, stores, daily: dailyRows, records };
}

export function findOrdersWorkbook() {
  const candidates = [
    process.env.OPERATIONS_ORDERS_EXCEL_PATH,
    path.resolve("data/pedidos-importados.csv"),
    path.resolve("data/pedidos-importados.xlsx"),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

export function findDefaultWorkbook() {
  const candidates = [
    process.env.OPERATIONS_EXCEL_PATH,
    "C:/Users/carlos.saraiva/OneDrive - Sfera Multifranquias/Novas Premiações.xlsx",
    "C:/Users/carlos.saraiva/Downloads/Novas Premiações.xlsx",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}
