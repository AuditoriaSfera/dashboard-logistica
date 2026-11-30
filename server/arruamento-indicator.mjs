import cyclePeriods from "../config/cycles.json" with { type: "json" };

const normalize = (value) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/^\s*ER\s+/i, "").trim().toLocaleLowerCase("pt-BR");
const asCount = (value) => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;

function portalRecord(snapshot, target) {
  const rows = snapshot.rows;
  const total = rows.length;
  const arranged = rows.filter((row) => row.arruado === true).length;
  const withoutArrangement = total - arranged;
  const value = total ? arranged / total : null;
  const period = cyclePeriods[String(snapshot.cycle)];
  return {
    indicator: "arruamento", indicatorLabel: "Arruamento", direction: "higher",
    storeCode: String(snapshot.code), store: String(snapshot.store), cycle: Number(snapshot.cycle),
    periodStart: period?.start || snapshot.periodStart || null, periodEnd: period?.end || snapshot.periodEnd || null,
    date: null, value, target, unit: "percent", numerator: arranged, denominator: total, volume: total,
    statusSource: null, notes: null, complaints: null,
    raw: {
      "Ciclo": Number(snapshot.cycle), "Loja": String(snapshot.store),
      "Quantidade total de SKU vendidos no período": total,
      "Quantidade produto arruado": arranged,
      "Quantidade produto sem arruamento": withoutArrangement,
      "% arruamento atingido": value,
      "Quantidade vendida no período": rows.reduce((sum, row) => sum + asCount(row.qty), 0),
      "Faturamento": rows.reduce((sum, row) => sum + asCount(row.revenue), 0),
      "Saldo": rows.reduce((sum, row) => sum + asCount(row.stock), 0),
      "Fonte": "Arruamento do Portal de Pedidos",
      "Importado em": snapshot.importedAt || null,
    },
  };
}

function rowIdentity(row) {
  return row.storeCode ? `code:${String(row.storeCode)}|${row.cycle}` : `store:${normalize(row.store)}|${row.cycle}`;
}

function cycleRatio(records, cycle) {
  const rows = records.filter((row) => Number(row.cycle) === cycle && row.value != null);
  if (!rows.length) return null;
  const numerator = rows.reduce((sum, row) => sum + (row.numerator != null ? asCount(row.numerator) : asCount(row.raw?.["Quantidade produto arruado"])), 0);
  const denominator = rows.reduce((sum, row) => sum + (row.denominator != null ? asCount(row.denominator) : asCount(row.raw?.["Quantidade total de SKU vendidos no período"] || row.volume)), 0);
  return denominator ? numerator / denominator : null;
}

export function applyArruamentoPortalToDashboard(snapshot, portalSnapshots) {
  const indicator = snapshot?.indicators?.arruamento;
  if (!indicator || !Array.isArray(indicator.records)) return snapshot;
  const validSnapshots = (portalSnapshots || []).filter((item) => item && Number(item.year) === 2026 && Number.isInteger(Number(item.cycle)) && Array.isArray(item.rows) && item.rows.length && /^\d{5}$/.test(String(item.code)));
  if (!validSnapshots.length) return snapshot;

  const target = indicator.configuredTarget ?? 0.92;
  const replacements = validSnapshots.map((item) => portalRecord(item, target));
  const replacementKeys = new Set(replacements.map(rowIdentity));
  const replacedNames = new Set(replacements.map((row) => `store:${normalize(row.store)}|${row.cycle}`));
  const records = indicator.records.filter((row) => !replacementKeys.has(rowIdentity(row)) && !replacedNames.has(`store:${normalize(row.store)}|${row.cycle}`));
  records.push(...replacements);
  records.sort((a, b) => Number(a.cycle ?? 0) - Number(b.cycle ?? 0) || String(a.store).localeCompare(String(b.store), "pt-BR"));

  const generalByCycle = { ...(indicator.generalByCycle || {}) };
  for (const cycle of new Set(replacements.map((row) => row.cycle))) {
    const value = cycleRatio(records, cycle);
    if (value != null) generalByCycle[String(cycle)] = value;
  }
  const byName = new Map((snapshot.stores || []).map((store) => [normalize(store.store), store]));
  const stores = [...(snapshot.stores || [])];
  for (const record of replacements) {
    const key = normalize(record.store);
    if (!byName.has(key)) {
      const added = { store: record.store, storeCode: record.storeCode, indicators: {} };
      stores.push(added);
      byName.set(key, added);
    } else {
      const existing = byName.get(key);
      if (existing && !existing.storeCode) existing.storeCode = record.storeCode;
    }
  }
  const updatedIndicator = {
    ...indicator,
    records,
    generalByCycle,
    latestKey: Math.max(Number(indicator.latestKey) || 0, ...replacements.map((row) => row.cycle)),
  };
  const indicators = { ...snapshot.indicators, arruamento: updatedIndicator };
  return {
    ...snapshot,
    indicators,
    stores,
    filters: { ...snapshot.filters, stores: stores.map((row) => row.store).sort((a, b) => String(a).localeCompare(String(b), "pt-BR")) },
    meta: { ...snapshot.meta, storeCount: stores.length },
  };
}
