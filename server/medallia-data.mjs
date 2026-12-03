const TARGET = 0.93;
const LABEL = "Medallia";
const STORE_NAMES = new Map([
  ["19826", "Partage"], ["20740", "Madureira"], ["21044", "Alcântara"],
  ["21469", "Juiz de Fora"], ["21483", "Três Rios"], ["22552", "Raul Soares"],
  ["22555", "Manhuaçu"], ["23441", "Carangola"], ["24064", "Aimorés"], ["25195", "Caratinga"],
]);
const CODE_ALIASES = new Map([["23433", "25195"], ["23443", "25195"]]);
const canonicalCode = (value) => CODE_ALIASES.get(String(value ?? "").trim()) || String(value ?? "").trim();
const text = (value) => String(value ?? "").trim();
const normalized = (value) => text(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const toDate = (value) => {
  const raw = text(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const date = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== raw ? null : raw;
};
const percentRatio = (value, field) => {
  if (value == null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100) throw new Error(`Percentual inválido em ${field}.`);
  return number / 100;
};
const nonNegativeInteger = (value, field) => {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(`Quantidade inválida em ${field}.`);
  return number;
};
const stringList = (value, field) => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`Lista inválida em ${field}.`);
  return value.map((item) => item.trim()).filter(Boolean);
};
const resultStatus = (value) => value == null ? "unknown" : value >= TARGET ? "good" : "bad";
const emptyResult = () => ({ value: null, target: TARGET, status: "unknown", count: 0 });

export function validateMedalliaPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("O arquivo do Medallia não contém um objeto JSON válido.");
  const cycle = nonNegativeInteger(payload.ciclo, "ciclo");
  if (!cycle) throw new Error("Ciclo do Medallia ausente ou inválido.");
  const periodStart = toDate(payload.periodo_aplicado?.inicio);
  const periodEnd = toDate(payload.periodo_aplicado?.fim);
  if (!periodStart || !periodEnd || periodStart > periodEnd) throw new Error("Período aplicado do Medallia inválido.");
  const overall = payload.resultado_geral;
  if (normalized(overall?.indicador) !== "satisfacao entrega" || overall?.filtro_loja !== null) {
    throw new Error("O JSON precisa conter o resultado geral de Satisfação Entrega, sem filtro de loja.");
  }
  const overallResponses = nonNegativeInteger(overall.quantidade_respostas, "resultado geral");
  const overallValue = percentRatio(overall.percentual, "resultado geral");
  if ((overallResponses > 0 && overallValue == null) || (overallResponses === 0 && overallValue != null)) {
    throw new Error("Resultado geral e quantidade de respostas são incompatíveis.");
  }
  if (!Array.isArray(payload.lojas)) throw new Error("A lista de lojas do Medallia não foi encontrada.");
  const storesByCode = new Map();
  const rows = payload.lojas.map((store, index) => {
    const code = canonicalCode(store?.codigo);
    if (!STORE_NAMES.has(code)) throw new Error(`Código de loja inesperado no item ${index + 1}.`);
    if (storesByCode.has(code)) throw new Error(`A loja ${code} aparece mais de uma vez no JSON.`);
    const name = text(store.nome).replace(/^ER\s+/i, "");
    if (normalized(name) !== normalized(STORE_NAMES.get(code))) throw new Error(`Nome e código da loja ${code} não correspondem.`);
    const responses = nonNegativeInteger(store.quantidade_respostas, `loja ${code}`);
    const value = percentRatio(store.percentual, `loja ${code}`);
    if ((responses > 0 && value == null) || (responses === 0 && value != null)) throw new Error(`Resultado e respostas incompatíveis para a loja ${code}.`);
    const complaints = stringList(store.avaliacoes_clientes, `avaliações da loja ${code}`).join(" ---- ") || null;
    const observations = stringList(store.observacoes, `observações da loja ${code}`).join("\n") || null;
    const record = {
      indicator: "medallia", indicatorLabel: LABEL, direction: "higher", storeCode: code,
      store: STORE_NAMES.get(code), cycle, periodStart, periodEnd, date: periodEnd,
      value, target: TARGET, unit: "percent", numerator: null, denominator: null,
      volume: responses, sourceRow: null, statusSource: null, notes: observations, complaints,
      raw: { resultadoGeral: overallValue, importacaoId: text(payload.importacao_id) },
    };
    storesByCode.set(code, record);
    return record;
  });
  const expectedCodes = [...STORE_NAMES.keys()].sort();
  const actualCodes = [...storesByCode.keys()].sort();
  if (expectedCodes.length !== actualCodes.length || expectedCodes.some((code, index) => code !== actualCodes[index])) {
    throw new Error("O JSON precisa trazer as dez lojas previstas, inclusive as que ficaram sem respostas.");
  }
  const responseSum = rows.reduce((sum, row) => sum + row.volume, 0);
  if (responseSum !== overallResponses) throw new Error(`As respostas das lojas somam ${responseSum}, mas o resultado geral informa ${overallResponses}.`);
  const importId = text(payload.importacao_id);
  const collectedAt = text(payload.coletado_em);
  const collectedDate = new Date(collectedAt);
  if (!importId || Number.isNaN(collectedDate.valueOf())) throw new Error("Identificador ou data de coleta ausente no JSON.");
  return {
    cycle, periodStart, periodEnd, overall: { responses: overallResponses, value: overallValue },
    records: rows, importId, collectedAt: collectedDate.toISOString(),
  };
}

function aggregate(rows) {
  const valid = rows.filter((row) => row.value != null);
  const responses = valid.reduce((sum, row) => sum + Number(row.volume || 0), 0);
  const value = responses
    ? valid.reduce((sum, row) => sum + row.value * Number(row.volume || 0), 0) / responses
    : valid.length ? valid.reduce((sum, row) => sum + row.value, 0) / valid.length : null;
  return { value, target: TARGET, status: resultStatus(value), count: valid.length };
}

export function applyMedalliaAutomaticSnapshot(dashboard, automatic) {
  if (!dashboard || !automatic?.records?.length) return dashboard;
  const records = automatic.records;
  const cycleNumbers = [...new Set(records.map((row) => Number(row.cycle)).filter(Number.isFinite))].sort((a, b) => a - b);
  const latestCycle = cycleNumbers.at(-1);
  const byCycle = new Map(cycleNumbers.map((cycle) => [cycle, records.filter((row) => Number(row.cycle) === cycle)]));
  const generalByCycle = Object.fromEntries(cycleNumbers.map((cycle) => {
    const rows = byCycle.get(cycle) || [];
    const reported = rows.find((row) => row.raw?.resultadoGeral != null)?.raw.resultadoGeral;
    return [String(cycle), reported ?? aggregate(rows).value];
  }));
  const trend = cycleNumbers.map((cycle) => {
    const summary = aggregate(byCycle.get(cycle) || []);
    const reported = generalByCycle[String(cycle)];
    return { period: String(cycle), ...summary, value: reported, status: resultStatus(reported) };
  });
  const latestRecords = byCycle.get(latestCycle) || [];
  const ranking = latestRecords.map((row) => ({ store: row.store, storeCode: row.storeCode, ...aggregate([row]) }))
    .sort((a, b) => a.value == null ? 1 : b.value == null ? -1 : b.value - a.value || a.store.localeCompare(b.store, "pt-BR"));
  const validLatest = latestRecords.filter((row) => row.value != null);
  const currentValue = generalByCycle[String(latestCycle)] ?? aggregate(latestRecords).value;
  const indicator = {
    ...(dashboard.indicators?.medallia || {}), id: "medallia", label: LABEL, direction: "higher", unit: "percent",
    configuredTarget: TARGET, latestKey: latestCycle,
    current: { value: currentValue, target: TARGET, status: resultStatus(currentValue), count: validLatest.length },
    ranking, generalByCycle, trend, records,
    automaticSource: {
      fileName: automatic.fileName || "medallia-atual.json",
      modifiedAt: automatic.sourceModifiedAt || null,
      collectedAt: automatic.collectedAt || null,
      importId: automatic.importId || null,
    },
  };
  const latestByStore = new Map(latestRecords.map((row) => [row.storeCode, aggregate([row])]));
  const stores = (dashboard.stores || []).map((store) => ({
    ...store,
    indicators: {
      ...(store.indicators || {}),
      medallia: latestByStore.get(canonicalCode(store.storeCode)) || emptyResult(),
    },
  }));
  const existingCodes = new Set(stores.map((store) => canonicalCode(store.storeCode)));
  for (const row of latestRecords) {
    if (!existingCodes.has(row.storeCode)) {
      stores.push({ store: row.store, storeCode: row.storeCode, indicators: { medallia: aggregate([row]) } });
    }
  }
  const nonMedalliaAlerts = (dashboard.alerts || []).filter((alert) => alert.indicator !== "medallia");
  const medalliaAlerts = stores.filter((store) => store.indicators?.medallia?.status === "bad")
    .map((store) => ({ store: store.store, storeCode: store.storeCode, indicator: "medallia", ...store.indicators.medallia }));
  const oldIssues = (dashboard.quality?.issues || []).filter((issue) => issue.indicator !== "medallia");
  const qualitySummary = oldIssues.reduce((summary, issue) => ({ ...summary, [issue.severity]: (summary[issue.severity] || 0) + 1 }), {});
  const oldMedalliaRecords = dashboard.indicators?.medallia?.records?.length || 0;
  const indicatorSources = {
    ...(dashboard.indicatorSources || {}),
    medallia: indicator.automaticSource,
  };
  return {
    ...dashboard,
    indicators: { ...(dashboard.indicators || {}), medallia: indicator },
    stores,
    alerts: [...nonMedalliaAlerts, ...medalliaAlerts],
    filters: {
      ...(dashboard.filters || {}),
      cycles: [...new Set([...(dashboard.filters?.cycles || []), ...cycleNumbers].map(Number).filter(Number.isFinite))].sort((a, b) => a - b),
    },
    indicatorSources,
    meta: {
      ...(dashboard.meta || {}),
      recordCount: Math.max(0, Number(dashboard.meta?.recordCount || 0) - oldMedalliaRecords + records.length),
    },
    quality: dashboard.quality ? { ...dashboard.quality, issues: oldIssues, summary: qualitySummary } : dashboard.quality,
  };
}

export function preserveMedalliaFromDashboard(snapshot, previous) {
  const previousIndicator = previous?.indicators?.medallia;
  if (!previousIndicator) return snapshot;
  const previousStores = new Map((previous.stores || []).map((store) => [canonicalCode(store.storeCode), store.indicators?.medallia]));
  const oldRecordCount = previousIndicator.records?.length || 0;
  const newRecordCount = snapshot.indicators?.medallia?.records?.length || 0;
  const stores = (snapshot.stores || []).map((store) => {
    const medallia = previousStores.get(canonicalCode(store.storeCode));
    return medallia ? { ...store, indicators: { ...(store.indicators || {}), medallia } } : store;
  });
  const nonMedalliaAlerts = (snapshot.alerts || []).filter((alert) => alert.indicator !== "medallia");
  const medalliaAlerts = (previous.alerts || []).filter((alert) => alert.indicator === "medallia");
  const nonMedalliaIssues = (snapshot.quality?.issues || []).filter((issue) => issue.indicator !== "medallia");
  const medalliaIssues = (previous.quality?.issues || []).filter((issue) => issue.indicator === "medallia");
  const issues = [...nonMedalliaIssues, ...medalliaIssues];
  const summary = issues.reduce((result, issue) => ({ ...result, [issue.severity]: (result[issue.severity] || 0) + 1 }), {});
  return {
    ...snapshot,
    indicators: { ...(snapshot.indicators || {}), medallia: previousIndicator },
    stores,
    alerts: [...nonMedalliaAlerts, ...medalliaAlerts],
    filters: {
      ...(snapshot.filters || {}),
      cycles: [...new Set([...(snapshot.filters?.cycles || []), ...(previous.filters?.cycles || [])].map(Number).filter(Number.isFinite))].sort((a, b) => a - b),
    },
    indicatorSources: { ...(snapshot.indicatorSources || {}), ...(previous.indicatorSources?.medallia ? { medallia: previous.indicatorSources.medallia } : {}) },
    meta: {
      ...(snapshot.meta || {}),
      recordCount: Math.max(0, Number(snapshot.meta?.recordCount || 0) - newRecordCount + oldRecordCount),
    },
    quality: snapshot.quality ? { ...snapshot.quality, issues, summary } : snapshot.quality,
  };
}
