"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, BarChart3, Building2, ChevronRight, CircleGauge, ClipboardList, Database,
  Download, FileSpreadsheet, History, LayoutDashboard, ListChecks, Menu, RefreshCw, Settings, Store, Trophy, Upload, UserCircle, Users, X,
} from "lucide-react";
import {
  Bar, BarChart, CartesianGrid, Line, LineChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis, ReferenceLine, LabelList,
} from "recharts";
import cyclePeriodsSource from "../config/cycles.json";
import * as XLSX from "xlsx";
import { AccessUser, authRequest } from "./auth-client";
import { AuthScreen, PasswordChangeScreen, CadastroView } from "./access-components";
import { ImportHistoryView, type ImportHistoryEntry } from "./import-history-view";
import { BacklogPortal } from "./backlog-portal";
import { ReceivingView } from "./receiving-view";
import { NextStepsView } from "./next-steps-view";
import { indicatorParticipation } from "./indicator-participation";

// O serviço auxiliar só existe no ambiente local. Fora do computador de
// desenvolvimento, as atualizações devem usar as rotas same-origin do app.
const API = typeof window !== "undefined" && ["localhost", "127.0.0.1"].includes(window.location.hostname)
  ? process.env.NEXT_PUBLIC_OPERATIONS_API_URL || "http://127.0.0.1:8788"
  : "";
const STATUS = {
  good: { icon: "✓", label: "Dentro da meta", className: "good" },
  warning: { icon: "▲", label: "Atenção", className: "warning" },
  bad: { icon: "×", label: "Fora da meta", className: "bad" },
  unknown: { icon: "○", label: "Sem informação", className: "unknown" },
} as const;

type StatusKey = keyof typeof STATUS;
type Result = { value: number | null; target: number | null; status: StatusKey; count: number; hasData?: boolean; lateCount?: number; totalCount?: number; participates?: boolean };
type RecordItem = {
  store: string; storeCode: string | null; cycle: number | null; date: string | null;
  periodStart?: string | null; periodEnd?: string | null;
  value: number | null; target: number | null; volume: number | null;
  numerator?: number | null; denominator?: number | null; statusSource?: string | null;
  notes?: string | null; complaints?: string | null; raw?: Record<string, unknown>;
};
type Indicator = {
  id: string; label: string; direction: "higher" | "lower"; latestKey: string | number | null;
  configuredTarget?: number | null;
  generalByCycle?: Record<string, number>;
  current: Result; ranking: Array<Result & { store: string; storeCode?: string | null }>;
  placementRanking?: Array<Result & { store: string; storeCode?: string | null }>;
  trend: Array<Result & { period: string }>; records: RecordItem[];
};
type DashboardData = {
  source: { fileName: string; modifiedAt: string; resolvedSheets: Record<string, string> };
  meta: { storeCount: number; recordCount: number; loadedAt: string };
  filters: { stores: string[]; cycles: number[]; indicators: Array<{ id: string; label: string }> };
  indicators: Record<string, Indicator>;
  stores: Array<{ store: string; storeCode: string | null; indicators: Record<string, Result> }>;
  alerts: Array<Result & { store: string; storeCode?: string | null; indicator: string }>;
  quality: { workbookSheets?: string[]; issues: Array<{ severity: string; code: string; message: string; indicator?: string; store?: string; sourceSheet?: string | null; sourceRow?: number | null; duplicateRecords?: Array<{ line?: number | null; store?: string; cycle?: number | null; date?: string | null; value?: number | null }>; impact?: string; resolution?: string; status?: string }>; summary: Record<string, number> };
  orders?: { error?: string; source: { fileName: string; modifiedAt: string; lastImportAt?: string }; period: { start: string | null; end: string | null; days: number }; stores: Array<{ store: string; storeCode: string; total: number; retirada: number; entrega: number; revendedor: number; omni: number; revendedorCategorias?: Record<string, number>; cancelamentoMotivos?: Record<string, [number, number]>; cancelamentoFiscal?: Record<string, [number, number]>; pctEntrega: number; pctRetirada: number; retiradaCancelados: number; entregaCancelados: number; itens: number; mediaRetirada: number; mediaEntrega: number; mediaOmni: number; mediaItens: number }>; daily?: Array<{ date: string; store: string; storeCode: string; total: number; retirada: number; entrega: number; revendedor: number; omni: number; retiradaCancelados: number; entregaCancelados: number; itens: number; revendedorCategorias?: Record<string, number>; cancelamentoMotivos?: Record<string, [number, number]>; cancelamentoFiscal?: Record<string, [number, number]> }>; records?: OrderRecord[] } | null;
};

type OrderRecord = {
  orderCode: string;
  reseller: string;
  channel: string;
  role: string;
  city: string;
  store?: string;
  cycle?: number | null;
  value: number;
  date: string | null;
  canceled?: boolean;
};
type AuditEvent = { id: string; createdAt: string; actorName?: string | null; actorEmail?: string | null; action: string; entityType?: string | null; entityId?: string | null; metadata: Record<string, unknown> };

const percent = new Intl.NumberFormat("pt-BR", { style: "percent", maximumFractionDigits: 2 });
// Contagens de pedidos/itens são sempre inteiras; a média diária continua
// usando sua própria formatação decimal quando necessário.
const integer = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const shortDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const COUNT_INDICATORS = new Set(["retirada", "trilogo"]);
const ZERO_WHEN_ABSENT = new Set(["retirada", "trilogo"]);
const INFORMATIONAL_INDICATORS = new Set<string>();
const DETAILED_INDICATORS = new Set(["arruamento", "recebimento", "retirada", "trilogo", "quebra-estoque"]);
const EXCLUSIVE_INDICATORS = new Set(["saldo-pedidos", "retirada-cancelados", "entrega-cancelados"]);
const CYCLE_PERIODS = cyclePeriodsSource as Record<string, { start: string; end: string }>;
const cycleOptions = Object.keys(CYCLE_PERIODS).sort((a, b) => Number(a) - Number(b));
function cyclesInAnalysisRange(cycle: string, startDate: string, endDate: string) {
  if (cycle) return 1;
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const yesterdayIso = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
  const firstCycleDate = Object.values(CYCLE_PERIODS).map((period) => period.start).sort()[0] || "";
  const rangeStart = startDate || firstCycleDate;
  const rangeEnd = endDate || yesterdayIso;
  if (!rangeStart || !rangeEnd || rangeStart > rangeEnd) return 1;
  return Math.max(1, Object.values(CYCLE_PERIODS).filter((period) => period.start <= rangeEnd && period.end >= rangeStart).length);
}
const RJ_STORE_CODES = new Set(["19826", "20740", "21044", "21483"]);
function shiftIsoDate(day: string, amount: number) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}
function easterSundayIso(year: number) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), date = (h + l - 7 * m + 114) % 31 + 1;
  return new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10);
}
function isOperationalHoliday(day: string, storeCode: string) {
  const year = Number(day.slice(0, 4));
  const fixed = new Set(["01-01", "04-21", "05-01", "09-07", "10-12", "11-02", "11-15", "11-20", "12-25"]);
  const easter = easterSundayIso(year);
  return fixed.has(day.slice(5)) || day === shiftIsoDate(easter, -2)
    || (RJ_STORE_CODES.has(storeCode) && (day.endsWith("-04-23") || day === shiftIsoDate(easter, -47) || day === shiftIsoDate(easter, 60)));
}
function indicatorMaturityEnd(indicatorId: string, cycle: string, storeCodes: Array<string | null | undefined>, lastDate?: string) {
  if (indicatorId !== "retirada" && indicatorId !== "recebimento") return null;
  const period = CYCLE_PERIODS[cycle];
  if (!period) return null;
  const baseDate = lastDate && lastDate < period.end ? lastDate : period.end;
  const qualifyingDays = indicatorId === "retirada" ? 4 : 3;
  const codes = [...new Set(storeCodes.filter((code): code is string => Boolean(code)))];
  if (!codes.length) codes.push("");
  return codes.reduce((latest, storeCode) => {
    let date = baseDate, elapsed = 0;
    for (let days = 0; days < 21 && elapsed < qualifyingDays; days += 1) {
      date = shiftIsoDate(date, 1);
      const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
      const weekend = indicatorId === "retirada" ? weekday === 0 || weekday === 6 : weekday === 0;
      if (!weekend && !isOperationalHoliday(date, storeCode)) elapsed += 1;
    }
    return date > latest ? date : latest;
  }, baseDate);
}
function saoPauloToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function maturityCycleForRange(cycle: string, startDate: string, endDate: string) {
  if (cycle) return cycle;
  if (!startDate && !endDate) return "";
  const firstCycleDate = Object.values(CYCLE_PERIODS).map((period) => period.start).sort()[0] || "";
  const rangeStart = startDate || firstCycleDate, rangeEnd = endDate || saoPauloToday();
  const matches = Object.entries(CYCLE_PERIODS).filter(([, period]) => period.start <= rangeEnd && period.end >= rangeStart);
  return matches.length === 1 ? matches[0][0] : "";
}
function indicatorMaturityEndForRange(indicatorId: string, cycle: string, startDate: string, endDate: string, storeCodes: Array<string | null | undefined>) {
  const maturityCycle = maturityCycleForRange(cycle, startDate, endDate);
  if (!maturityCycle) return null;
  return indicatorMaturityEnd(indicatorId, maturityCycle, storeCodes, endDate);
}
function isMaturityPending(indicatorId: string, maturityEnd: string | null, today = saoPauloToday()) {
  if (!maturityEnd) return false;
  // A apuração de Retirada fecha no próprio dia em que o backlog limite é
  // importado; Recebimento mantém a janela até o fim do último dia previsto.
  return indicatorId === "retirada" ? today < maturityEnd : today <= maturityEnd;
}
function isCycleMaturityPending(indicatorId: string, cycle: string, startDate: string, endDate: string, storeCodes: Array<string | null | undefined>) {
  const maturityEnd = indicatorMaturityEndForRange(indicatorId, cycle, startDate, endDate, storeCodes);
  return isMaturityPending(indicatorId, maturityEnd);
}
const isMetaStatusHiddenByMaturity = (indicatorId: string) =>
  indicatorId !== "retirada" && indicatorId !== "recebimento";
const isInformational = (id: string) => INFORMATIONAL_INDICATORS.has(id);
const isWithdrawal = (id: string) => id === "retirada";
const countUnit = (id: string) => id === "trilogo" ? "chamados" : "dias com atraso";
const trendUnit = (id: string) => COUNT_INDICATORS.has(id) ? "quantidade do total" : "percentual do total (%)";
const trendTitle = (indicator: Pick<Indicator, "id" | "label">) => `Evolução ${indicator.label} p/${trendUnit(indicator.id)}`;
const formatValue = (value: number | null, id?: string) => value == null ? "—" : id && COUNT_INDICATORS.has(id) ? integer.format(value) : percent.format(value);
const formatResult = (result: Result | null | undefined, id?: string) => {
  if (result?.participates === false) return "Não participa";
  if (!result) return id && ZERO_WHEN_ABSENT.has(id) ? formatValue(0, id) : "Sem Resultado";
  if (!resultHasData(result)) return id && ZERO_WHEN_ABSENT.has(id) ? formatValue(result.value ?? 0, id) : "Sem Resultado";
  if (id === "recebimento" && result.totalCount != null) return `${integer.format(result.totalCount)} NFs / ${integer.format(result.lateCount ?? 0)} atrasadas`;
  return formatValue(result.value, id);
};
const resultHasData = (result: Result | null | undefined) => result?.participates === false ? false : result?.hasData ?? Boolean(result && (result.count > 0 || result.value != null));
const formatDay = (value: string | null | undefined) => {
  if (!value) return null;
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" }).format(new Date(`${day}T00:00:00`));
};
const dateOnly = (value: unknown) => {
  const text = String(value ?? "").trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const br = text.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return br ? `${br[3]}-${br[2]}-${br[1]}` : null;
};
const auditActionLabel: Record<string, string> = {
  "session-start": "Entrou no dashboard", "session-end": "Saiu do dashboard",
  "view-open": "Entrou no menu", "view-close": "Saiu do menu", "orders-import": "Importou pedidos", "arruamento-import": "Importou arruamento",
  "dashboard-import": "Importou dashboard", "dashboard-refresh": "Atualizou dashboard",
  "retirada-overdue-include": "Reativou pedido na Retirada", "retirada-overdue-exclude": "Excluiu atraso do indicador Retirada",
};
const auditEntityLabel: Record<string, string> = {
  session: "Acesso ao dashboard", "dashboard-view": "Menu/indicador", orders: "Pedidos", "arruamento-workbook": "Planilha de arruamento", dashboard: "Dashboard",
  "retirada-overdue-event": "Pedido atrasado da Retirada",
};
const auditViewLabel = (view: string, indicatorId: string, indicators: Array<{ id: string; label: string }>) => {
  if (view === "indicator") return indicators.find((item) => item.id === indicatorId)?.label || "Indicador";
  if (view === "store") return "Visão 360° por loja";
  return ({ overview: "Visão Geral", "next-steps": "Próximos passos", stores: "360° Por Loja", ranking: "Ranking", performance: "Pedidos", recurrence: "Recorrência", quality: "Qualidade dos dados", cadastro: "Usuários", profile: "Meu perfil", settings: "Configurações", audit: "Auditoria", history: "Histórico" } as Record<string, string>)[view] || view;
};
function auditDetails(event: AuditEvent) {
  const metadata = event.metadata || {};
  const parts: string[] = [];
  if (event.action === "view-open") parts.push(`Menu/indicador: ${String(metadata.view || "não informado")}`);
  if (event.action === "view-close") parts.push(`Menu/indicador: ${String(metadata.view || "não informado")}`);
  if (event.action === "session-start") parts.push("Login realizado");
  if (event.action === "session-end") parts.push("Logout registrado");
  if (metadata.fileName) parts.push(`Arquivo: ${String(metadata.fileName)}`);
  if (metadata.store) parts.push(`Loja: ${String(metadata.store)}`);
  if (metadata.cycle) parts.push(`Ciclo: ${String(metadata.cycle)}`);
  if (metadata.imported != null) parts.push(`Novos: ${String(metadata.imported)}`);
  if (metadata.ignoredDuplicates != null) parts.push(`Duplicados ignorados: ${String(metadata.ignoredDuplicates)}`);
  if (metadata.orderCode) parts.push(`Pedido: ${String(metadata.orderCode)}`);
  if (typeof metadata.countsInIndicator === "boolean") parts.push(metadata.countsInIndicator ? "Incluído no indicador" : "Atrasado, fora do indicador");
  if (metadata.reason) parts.push(`Motivo: ${String(metadata.reason)}`);
  if (metadata.replacedHistory) parts.push("Histórico anterior substituído");
  if (metadata.durationSeconds != null) {
    const seconds = Math.max(0, Number(metadata.durationSeconds));
    parts.push(`Duração: ${seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}min` : `${Math.floor(seconds / 60)}min`}`);
  }
  return parts.join(" · ") || "Atividade registrada";
}
function auditDuration(seconds: number) {
  const value = Math.max(0, Math.round(seconds));
  if (value < 60) return `${value}s`;
  return `${Math.floor(value / 60)}min${value % 60 ? ` ${value % 60}s` : ""}`;
}
const platformPeriodLabel = (indicator: Indicator, selectedCycle: string) => {
  if (indicator.id !== "plataforma-logistica" || !indicator.records.length) return null;
  const periodRows = selectedCycle ? indicator.records.filter((row) => Number(row.cycle) === Number(selectedCycle)) : indicator.records;
  const rows = periodRows.length ? periodRows : indicator.records;
  const starts = rows.map((row) => row.periodStart || row.date).filter((value): value is string => Boolean(value)).sort();
  const ends = rows.map((row) => row.periodEnd || row.date).filter((value): value is string => Boolean(value)).sort();
  const start = formatDay(starts[0]);
  const end = formatDay(ends.at(-1));
  return start && end ? `${start} a ${end}` : null;
};
function ResultValue({ result, id }: { result: Result | null | undefined; id: string }) {
  if (id === "recebimento" && resultHasData(result) && result?.totalCount != null) return <span className="receiving-value"><span>{formatValue(result.value, id)}</span><small>{integer.format(result.totalCount)} NFs / {integer.format(result.lateCount ?? 0)} atrasadas</small></span>;
  return <>{formatResult(result, id)}</>;
}
const formatTarget = (id: string, value: number | null) => isWithdrawal(id) ? "3 Pedidos" : id === "trilogo" ? `${integer.format(value ?? 2)} Chamados` : formatValue(value, id);
const normalizeText = (value: unknown) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const csvCell = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
function downloadCsv(fileName: string, headers: string[], rows: unknown[][]) {
  const csv = [headers, ...rows].map((row) => row.map(csvCell).join(";")).join("\r\n");
  const blob = new Blob([`\ufeff${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url; link.download = fileName; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportIndicatorExcel(indicator: Indicator, filters: { cycle: string; startDate: string; endDate: string; stores: string[]; status: string }, sourceFile: string) {
  const ranking = indicator.ranking.filter((row) => !filters.status || row.status === filters.status);
  const allowedStores = new Set(ranking.map((row) => row.store));
  const records = indicator.records.filter((row) => allowedStores.has(row.store));
  const summaryRows = ranking.map((row) => ({
    Indicador: indicator.label, Loja: row.store, Código: row.storeCode || "", Resultado: row.participates === false ? "Não participa" : resultHasData(row) ? row.value : ZERO_WHEN_ABSENT.has(indicator.id) ? 0 : "Sem Resultado", Meta: row.participates === false ? "Não se aplica" : row.target,
    Status: row.participates === false ? "Não participa" : resultHasData(row) ? STATUS[row.status]?.label || row.status : ZERO_WHEN_ABSENT.has(indicator.id) ? STATUS[row.status]?.label || row.status : "Sem Resultado", Registros: row.count,
  }));
  const recordRows = records.map((row) => ({
    Indicador: indicator.label, Loja: row.store, Código: row.storeCode || "", Ciclo: row.cycle ?? "", Data: row.date || "",
    "Período inicial": row.periodStart || "", "Período final": row.periodEnd || "", Resultado: row.value == null ? "Sem Resultado" : row.value, Meta: row.target,
    Volume: row.volume, Numerador: row.numerator, Denominador: row.denominator, "Status na fonte": row.statusSource || "", Observações: row.notes || "",
  }));
  const filterRows = [
    { Filtro: "Indicador", Valor: indicator.label }, { Filtro: "Ciclo", Valor: filters.cycle || "Todos os ciclos" },
    { Filtro: "Data inicial", Valor: filters.startDate || "Todo o período" }, { Filtro: "Data final", Valor: filters.endDate || "Todo o período" },
    { Filtro: "Lojas", Valor: filters.stores.length ? filters.stores.join(", ") : "Todas as lojas" },
    { Filtro: "Status", Valor: filters.status ? STATUS[filters.status as StatusKey]?.label || filters.status : "Todos" },
    { Filtro: "Fonte", Valor: sourceFile }, { Filtro: "Exportado em", Valor: new Date().toLocaleString("pt-BR") },
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(summaryRows), "Resumo");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(recordRows), "Registros");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(filterRows), "Filtros aplicados");
  XLSX.writeFile(workbook, `${normalizeText(indicator.label).replace(/\s+/g, "-")}-filtrado.xlsx`);
}
const matchesStores = (selected: string[] | string, store: string) => {
  const values = Array.isArray(selected) ? selected : selected ? [selected] : [];
  return values.length === 0 || values.includes(store);
};
const statusFor = (value: number | null, target: number | null, direction: "higher" | "lower", sourceStatus = ""): StatusKey => {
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
const aggregateRows = (rows: RecordItem[], indicator: Pick<Indicator, "id" | "direction" | "configuredTarget">): Result => {
  const valid = rows.filter((row) => row.value != null);
  const weighted = valid.filter((row) => row.numerator != null && Number(row.denominator) > 0);
  let value: number | null = null;
  if (weighted.length) {
    const denominator = weighted.reduce((sum, row) => sum + Number(row.denominator), 0);
    value = denominator ? weighted.reduce((sum, row) => sum + Number(row.numerator), 0) / denominator : null;
  } else if (COUNT_INDICATORS.has(indicator.id)) {
    value = valid.length ? valid.reduce((sum, row) => sum + Number(row.value), 0) : ZERO_WHEN_ABSENT.has(indicator.id) ? 0 : null;
  } else if (valid.length) {
    const byVolume = valid.filter((row) => Number(row.volume) > 0);
    value = byVolume.length
      ? byVolume.reduce((sum, row) => sum + Number(row.value) * Number(row.volume), 0) / byVolume.reduce((sum, row) => sum + Number(row.volume), 0)
      : valid.reduce((sum, row) => sum + Number(row.value), 0) / valid.length;
  }
  const targets = valid.map((row) => row.target).filter((target): target is number => target != null);
  const target = targets.length
    ? targets.reduce((sum, item) => sum + item, 0) / targets.length
    : indicator.configuredTarget ?? null;
  const statuses = valid.map((row) => row.statusSource).filter(Boolean).join(" | ");
  const lateCount = indicator.id === "recebimento" ? valid.filter((row) => row.value === 0).length : undefined;
  const totalCount = indicator.id === "recebimento" ? valid.length : undefined;
  return { value, target, count: valid.length, hasData: valid.length > 0 || ZERO_WHEN_ABSENT.has(indicator.id), lateCount, totalCount, status: statusFor(value, target, indicator.direction, statuses) };
};
const sourceGeneralValue = (
  indicator: Pick<Indicator, "id" | "direction" | "configuredTarget" | "generalByCycle">,
  rows: RecordItem[],
): number | null => {
  if (!indicator.generalByCycle) return null;
  const cycles = [...new Set(rows.map((row) => row.cycle).filter((cycle): cycle is number => cycle != null))]
    .map(String)
    .filter((cycle) => indicator.generalByCycle?.[cycle] != null);
  if (!cycles.length) return null;
  // O Resultado Geral da fonte é o valor oficial do ciclo. A consolidação
  // histórica deve usar esses valores, nunca a média das linhas das lojas.
  const cycleValues = cycles.map((cycle) => Number(indicator.generalByCycle?.[cycle]));
  if (!cycleValues.length) return null;
  const total = cycleValues.reduce((sum, value) => sum + value, 0);
  return COUNT_INDICATORS.has(indicator.id) ? total : total / cycleValues.length;
};
const periodOf = (row: RecordItem) => row.cycle != null ? String(row.cycle) : row.date || "";
const recomputeIndicator = (
  indicator: Pick<Indicator, "id" | "label" | "direction" | "configuredTarget" | "generalByCycle" | "records">, store: string[], cycle: string, startDate: string, endDate: string,
  allStores: Array<{ store: string; storeCode: string | null }>,
): Indicator => {
  const recordDate = (row: RecordItem) => dateOnly(row.date || row.periodEnd || row.periodStart);
  const cyclePeriod = cycle ? CYCLE_PERIODS[cycle] : null;
  // Para Trilogo o próprio ciclo da planilha já é a competência definida
  // pela abertura; não reaplicamos o intervalo visual do ciclo sobre ele.
  const cycleUsesSourceColumn = COUNT_INDICATORS.has(indicator.id) || indicator.id === "recebimento";
  const cycleStart = cycleUsesSourceColumn ? "" : cyclePeriod?.start;
  const cycleEnd = cycleUsesSourceColumn ? "" : cyclePeriod?.end;
  const effectiveStart = [startDate, cycleStart].filter(Boolean).sort().at(-1) || "";
  const effectiveEnd = [endDate, cycleEnd].filter(Boolean).sort().at(0) || "";
  const recordsForPeriod = indicator.records.filter((row) => {
    const date = recordDate(row);
    const rowCyclePeriod = row.cycle != null ? CYCLE_PERIODS[String(row.cycle)] : null;
    let matchesCycle = true;
    if (cycle) {
      // Quando a linha traz o ciclo, ele é a competência oficial. Isso evita
      // perder lojas quando a planilha possui datas de início inconsistentes.
      if (row.cycle != null) matchesCycle = String(row.cycle) === cycle;
      else if (date) matchesCycle = date >= cyclePeriod!.start && date <= cyclePeriod!.end;
      else matchesCycle = row.cycle != null && String(row.cycle) === cycle;
    }
    const dateForStart = date || rowCyclePeriod?.end || "";
    const dateForEnd = date || rowCyclePeriod?.start || "";
    const cycleDateStart = cycle && row.cycle == null ? cycleStart : "";
    const cycleDateEnd = cycle && row.cycle == null ? cycleEnd : "";
    const rowStart = [startDate, cycleDateStart].filter(Boolean).sort().at(-1) || "";
    const rowEnd = [endDate, cycleDateEnd].filter(Boolean).sort().at(0) || "";
    return matchesCycle
      && (!rowStart || Boolean(dateForStart) && dateForStart >= rowStart)
      && (!rowEnd || Boolean(dateForEnd) && dateForEnd <= rowEnd);
  });
  const records = recordsForPeriod.filter((row) => matchesStores(store, row.store)
    && indicatorParticipation(indicator.id, row.store, row.storeCode));
  const hasDateFilter = Boolean(effectiveStart || effectiveEnd);
  const cycleRows = records.filter((row) => row.cycle != null);
  const allCycles = !cycle && !startDate && !endDate;
  const latestKey = cyclePeriod
    ? `Ciclo ${cycle}`
    : hasDateFilter
    ? `${startDate || "início"} a ${endDate || "fim"}`
    : allCycles
    ? "Todos os ciclos"
    : cycleRows.length
    ? Math.max(...cycleRows.map((row) => Number(row.cycle)))
    : records.map((row) => row.date || "").sort().at(-1) || null;
    // Retirada é uma apuração acumulada por ciclo. Sem nenhum filtro
    // explícito, a tabela deve exibir todos os ciclos disponíveis; quando o
    // usuário escolhe ciclo ou período, o recorte continua sendo respeitado.
    const latestRows = allCycles || cycle || hasDateFilter
      ? records
      : records.filter((row) => row.cycle != null ? row.cycle === latestKey : row.date === latestKey);
  const latestRowsForPlacement = allCycles || cycle || hasDateFilter
      ? recordsForPeriod
      : recordsForPeriod.filter((row) => row.cycle != null ? row.cycle === latestKey : row.date === latestKey);
  // A escolha de ciclo define o recorte atual, mas não deve apagar o
  // histórico. A evolução continua usando os ciclos mais recentes; filtros
  // de data explícitos ainda limitam a janela histórica.
  const historyRecords = indicator.records.filter((row) => {
    const date = recordDate(row);
    return matchesStores(store, row.store) && indicatorParticipation(indicator.id, row.store, row.storeCode)
      && (!startDate || (date !== null && date >= startDate))
      && (!endDate || (date !== null && date <= endDate));
  });
  const grouped = new Map<string, RecordItem[]>();
  historyRecords.forEach((row) => { const key = periodOf(row); if (key) grouped.set(key, [...(grouped.get(key) || []), row]); });
  const trendPeriods = indicator.id === "arruamento"
    ? cycleOptions
    : [...grouped.keys()].sort((a, b) => Number.isFinite(Number(a)) && Number.isFinite(Number(b)) ? Number(a) - Number(b) : a.localeCompare(b));
  const trend = trendPeriods.map((period) => ({ period, ...aggregateRows(grouped.get(period) || [], indicator) }));
  const byStore = new Map<string, RecordItem[]>();
  latestRows.forEach((row) => { if (row.store) byStore.set(row.store, [...(byStore.get(row.store) || []), row]); });
  const ranking = allStores.map(({ store: name, storeCode }) => {
    const result = aggregateRows(byStore.get(name) || [], indicator);
    return indicatorParticipation(indicator.id, name, storeCode)
      ? { store: name, storeCode, ...result, participates: true }
      : { store: name, storeCode, ...result, value: null, status: "unknown" as StatusKey, hasData: false, participates: false };
  })
    .filter((row) => matchesStores(store, row.store))
    .sort((a, b) => a.value == null ? 1 : b.value == null ? -1 : b.value - a.value || a.store.localeCompare(b.store, "pt-BR"));
  const allByStoreForPlacement = new Map<string, RecordItem[]>();
  latestRowsForPlacement.forEach((row) => { if (row.store) allByStoreForPlacement.set(row.store, [...(allByStoreForPlacement.get(row.store) || []), row]); });
  const placementRanking = allStores.map(({ store: name, storeCode }) => {
    const result = aggregateRows(allByStoreForPlacement.get(name) || [], indicator);
    return indicatorParticipation(indicator.id, name, storeCode)
      ? { store: name, storeCode, ...result, participates: true }
      : { store: name, storeCode, ...result, value: null, status: "unknown" as StatusKey, hasData: false, participates: false };
  });
  const aggregateRowsForCurrent = indicator.id === "pec-omni" && !store.length
    ? latestRows.filter((row) => row.value != null && Number(row.value) > 0)
    : latestRows;
  const aggregate = aggregateRows(aggregateRowsForCurrent, indicator);
  const generalCycle = cycle || String(latestRows.map((row) => row.cycle).filter((value): value is number => value != null).sort((a, b) => a - b).at(-1) ?? "");
  const generalKeys = Object.keys(indicator.generalByCycle || {}).sort((a, b) => Number(a) - Number(b));
  // O Resultado Geral da fonte representa todas as lojas. Com loja(s)
  // selecionada(s), o dashboard precisa calcular apenas o recorte filtrado.
  const sourceValue = store.length ? null : sourceGeneralValue(indicator, latestRows);
  const exactCycleValue = !store.length && cycle ? indicator.generalByCycle?.[cycle] ?? null : null;
  const hasData = aggregate.count > 0 || ZERO_WHEN_ABSENT.has(indicator.id) || sourceValue != null || exactCycleValue != null;
  // Um filtro de ciclo precisa usar somente o ciclo escolhido. Se ele não
  // tiver dados, nunca reaproveitamos o resultado geral de um ciclo anterior.
  const generalValue = !hasData || store.length
    ? null
    : sourceValue ?? exactCycleValue ?? (cycle ? null : indicator.generalByCycle?.[generalCycle]
      ?? indicator.generalByCycle?.[generalKeys.filter((key) => Number(key) <= Number(generalCycle)).at(-1) || ""]
      ?? null);
  const generalAggregate = !hasData
    ? { ...aggregate, value: 0, status: "unknown" as StatusKey, hasData: false }
    : generalValue == null
      ? aggregate
      : { ...aggregate, value: generalValue, status: statusFor(generalValue, aggregate.target, indicator.direction), hasData: true };
  const selectedWithdrawal = store.length === 1 ? ranking.find((row) => row.store === store[0]) : null;
  const selectedStoreResult = store.length === 1 ? ranking.find((row) => row.store === store[0]) : null;
  const current = selectedStoreResult
    ? selectedStoreResult
    : isWithdrawal(indicator.id)
    ? store.length === 1
      ? selectedWithdrawal?.hasData
        ? { ...selectedWithdrawal, hasData: true }
        : { ...aggregate, value: ZERO_WHEN_ABSENT.has(indicator.id) ? 0 : null, status: ZERO_WHEN_ABSENT.has(indicator.id) ? statusFor(0, aggregate.target, indicator.direction) : "unknown" as StatusKey, hasData: ZERO_WHEN_ABSENT.has(indicator.id) }
      : hasData
        ? { ...aggregate, status: "unknown" as StatusKey, hasData: true }
        : { ...aggregate, value: null, status: "unknown" as StatusKey, hasData: false }
    : generalAggregate;
  return { ...indicator, latestKey, records, current, trend, ranking, placementRanking };
};
const deltaText = (value: number | null, target: number | null, direction: string, id: string) => {
  if (value == null || target == null) return "Meta não definida";
  const delta = direction === "lower" ? target - value : value - target;
  if (COUNT_INDICATORS.has(id)) return delta >= 0 ? "Dentro do limite" : `${integer.format(Math.abs(delta))} acima do limite`;
  return `${delta >= 0 ? "+" : ""}${(delta * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} p.p.`;
};

function Badge({ status, informational = false }: { status: StatusKey; informational?: boolean }) {
  if (informational) return <span className="badge unknown"><span aria-hidden>○</span>Apenas visualização</span>;
  const item = STATUS[status] || STATUS.unknown;
  return <span className={`badge ${item.className}`}><span aria-hidden>{item.icon}</span>{item.label}</span>;
}

function storePlacementPosition(indicator: Indicator, store: string) {
  const rows = (indicator.placementRanking || indicator.ranking).filter((row) => row.participates !== false && row.value != null)
    .slice().sort((a, b) => {
      const delta = Number(a.value) - Number(b.value);
      return (indicator.direction === "lower" ? delta : -delta) || a.store.localeCompare(b.store, "pt-BR");
    });
  const selected = rows.find((row) => row.store === store);
  if (!selected) return null;
  const bestRows = rows.filter((row) => row.status === "good");
  const worstRows = rows.filter((row) => row.status === "bad").sort((a, b) => {
    const delta = Number(a.value) - Number(b.value);
    return (indicator.direction === "lower" ? -delta : delta) || a.store.localeCompare(b.store, "pt-BR");
  });
  const index = rows.indexOf(selected);
  return {
    rank: index + 1,
    total: rows.length,
    bottomRank: rows.length - index,
    status: selected.status,
    bestRank: selected.status === "good" ? bestRows.findIndex((row) => row.store === store) + 1 : null,
    worstRank: selected.status === "bad" ? worstRows.findIndex((row) => row.store === store) + 1 : null,
  };
}

function storePlacement(indicator: Indicator, store: string, hideMetaStatus = false) {
  const position = storePlacementPosition(indicator, store);
  if (!position) return null;
  if (!hideMetaStatus && position.status === "good") {
    return { label: `${position.bestRank}ª melhor`, kind: "best" as const };
  }
  if (!hideMetaStatus && position.status === "bad") {
    return { label: `${position.worstRank}ª pior`, kind: "worst" as const };
  }
  if (!hideMetaStatus && position.status === "unknown") {
    return { label: `${position.rank}ª posição`, kind: "neutral" as const };
  }
  return position.rank <= 7
    ? { label: `${position.rank}ª melhor`, kind: "best" as const }
    : { label: `${position.bottomRank}ª pior`, kind: "worst" as const };
}

function StorePlacement({ indicator, store, hideMetaStatus = false }: { indicator: Indicator; store: string; hideMetaStatus?: boolean }) {
  const placement = storePlacement(indicator, store, hideMetaStatus);
  return placement ? <small className={`store-placement ${placement.kind}`}>{placement.label}</small> : null;
}

function medalliaComplaintCount(value: string | null | undefined) {
  if (!value?.trim()) return 0;
  return value.split(/\s*(?:-{3,}|\r?\n|;\s*(?=["“]))\s*/)
    .map((complaint) => complaint.replace(/^[\s"“'–—-]+|[\s"”'–—-]+$/g, "").trim())
    .filter(Boolean).length;
}

type StoreAttentionIssue = {
  indicator: Indicator;
  rank: number;
  total: number;
  bottomRank: number;
  cycles: Array<{ cycle: string; result: Result }>;
};
type StoreAttentionEntry = { store: string; storeCode: string | null; issues: StoreAttentionIssue[] };

function cycleForRecord(row: RecordItem) {
  if (row.cycle != null) return String(row.cycle);
  const date = dateOnly(row.date || row.periodEnd || row.periodStart);
  if (!date) return "";
  return Object.entries(CYCLE_PERIODS).find(([, period]) => date >= period.start && date <= period.end)?.[0] || "";
}

function metaDifference(indicator: Indicator, result: Result) {
  if (result.value == null || result.target == null || result.status === "unknown") return "Meta não disponível para este ciclo.";
  const difference = indicator.direction === "lower" ? result.target - result.value : result.value - result.target;
  const count = Math.abs(Math.round(difference));
  const amount = COUNT_INDICATORS.has(indicator.id)
    ? `${integer.format(count)} ${indicator.id === "retirada" ? count === 1 ? "pedido" : "pedidos" : count === 1 ? "chamado" : "chamados"}`
    : `${(Math.abs(difference) * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} p.p.`;
  return difference < 0 ? `faltaram ${amount} para atingir a meta` : `meta atingida com folga de ${amount}`;
}

function attentionMessage(entry: StoreAttentionEntry, period: string) {
  const failures = entry.issues.flatMap((issue) => issue.cycles
    .filter(({ result }) => result.status === "bad")
    .map(({ cycle: cycleName, result }) => `• ${issue.indicator.label}, ciclo ${cycleName}: resultado ${formatValue(result.value, issue.indicator.id)}; meta ${formatTarget(issue.indicator.id, result.target)} (${metaDifference(issue.indicator, result)}).`));
  if (!failures.length) return `Olá, supervisor(a) da loja ${entry.store}. No período ${period}, não foram identificadas metas descumpridas. A unidade aparece em posições de atenção no comparativo; por favor, acompanhe os indicadores. Obrigado(a).`;
  return `Olá, supervisor(a) da loja ${entry.store}. No período ${period}, estes resultados não atingiram a meta:\n${failures.join("\n")}\nPor favor, verifique os pontos e nos informe as ações previstas. Obrigado(a).`;
}

function RankingAttentionList({ entries, period }: { entries: StoreAttentionEntry[]; period: string }) {
  const [copiedStore, setCopiedStore] = useState("");
  const copyMessage = async (entry: StoreAttentionEntry) => {
    try {
      await navigator.clipboard.writeText(attentionMessage(entry, period));
      setCopiedStore(entry.store);
      window.setTimeout(() => setCopiedStore((value) => value === entry.store ? "" : value), 2200);
    } catch { setCopiedStore(""); }
  };
  return <article className="panel attention ranking-priority-card"><div className="section-title"><div><h2>Lojas que merecem atenção</h2><p>Ordenadas pela quantidade de indicadores entre as piores posições; empates pelo pior posicionamento individual.</p></div><span className="table-hint">{entries.length} loja(s)</span></div>{entries.length ? <div className="attention-store-list">{entries.map((entry, index) => {
    const message = attentionMessage(entry, period);
    const failures = entry.issues.flatMap((issue) => issue.cycles
      .filter(({ result }) => result.status === "bad")
      .map(({ cycle: cycleName, result }) => ({ issue, cycle: cycleName, result })));
    return <details className="attention-store" key={entry.store}><summary><span className="attention-rank">{index + 1}</span><span className="attention-store-name"><strong>{entry.store}</strong><small>{entry.storeCode || "Código não informado"}</small></span><span className="attention-count">{entry.issues.length} indicador(es) nas piores posições</span><span className="attention-worst">Pior colocação: {entry.issues[0]?.bottomRank}ª pior</span></summary><div className="attention-details"><div className="attention-indicators"><h3>Metas não atingidas</h3>{failures.length ? failures.map(({ issue, cycle: cycleName, result }, failureIndex) => <div className="attention-failure" key={`${issue.indicator.id}-${cycleName}-${failureIndex}`}><strong>{issue.indicator.label} · Ciclo {cycleName}</strong><span>Resultado: {formatValue(result.value, issue.indicator.id)} · Meta: {formatTarget(issue.indicator.id, result.target)} · {metaDifference(issue.indicator, result)}</span></div>) : <p className="muted">Nenhuma meta descumprida neste período.</p>}</div><div className="attention-message"><label htmlFor={`whatsapp-message-${index}`}>Mensagem direta para o supervisor</label><textarea id={`whatsapp-message-${index}`} readOnly value={message} rows={5} /><div className="attention-message-actions"><button type="button" onClick={() => void copyMessage(entry)}>{copiedStore === entry.store ? "Copiada" : "Copiar"}</button><a href={`https://wa.me/?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer">WhatsApp</a></div></div></div></details>;
  })}</div> : <p className="muted">Nenhuma loja está fora das 7 melhores posições neste período.</p>}</article>;
}

function KpiCard({ indicator, onOpen, storeSelected = false, storeName, hideMetaStatus = false, maturityEnd = null }: { indicator: Indicator; onOpen: () => void; storeSelected?: boolean; storeName?: string; hideMetaStatus?: boolean; maturityEnd?: string | null }) {
  const statusOnly = isWithdrawal(indicator.id);
  const combinedCount = COUNT_INDICATORS.has(indicator.id) && !storeSelected;
  const participates = indicator.current.participates !== false;
  const hasData = resultHasData(indicator.current);
  return (
    <button className="kpi-card" onClick={onOpen}>
      <span className="kpi-label">{indicator.label}</span>
      <strong>{!hasData ? formatResult(indicator.current, indicator.id) : hideMetaStatus || !statusOnly || !storeSelected ? <>{formatResult(indicator.current, indicator.id)}{combinedCount ? ` ${countUnit(indicator.id)}` : ""}</> : STATUS[indicator.current.status].label}</strong>
      {maturityEnd && <span className="kpi-delta">Apuração até {formatDay(maturityEnd)}</span>}
      {!hasData && participates && <span className="kpi-delta">Sem Resultado neste período</span>}
      {storeName && participates && <StorePlacement indicator={indicator} store={storeName} hideMetaStatus={hideMetaStatus} />}
      {combinedCount && hasData && <span className="kpi-delta">Soma das lojas no período selecionado</span>}
      {!hideMetaStatus && hasData && !combinedCount && <><span className="kpi-meta">{isInformational(indicator.id) ? "Sem meta • apenas visualização" : `Meta: ${formatTarget(indicator.id, indicator.current.target)}`}</span><span className="kpi-delta">{statusOnly ? "Resultado exibido por loja" : isInformational(indicator.id) ? "Indicador informativo" : deltaText(indicator.current.value, indicator.current.target, indicator.direction, indicator.id)}</span>{(!statusOnly || storeSelected) && <Badge status={indicator.current.status} informational={isInformational(indicator.id)} />}</>}
      <ChevronRight className="kpi-arrow" size={17} />
    </button>
  );
}

function AvailableDatePicker({ value, onChange, dates, placeholder }: { value: string; onChange: (value: string) => void; dates: string[]; placeholder: string }) {
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => (value || dates[0] || new Date().toISOString().slice(0, 10)).slice(0, 7));
  const months = [...new Set(dates.map((date) => date.slice(0, 7)))].sort();
  const lastAllowedDate = dates.at(-1) || "2026-01-01";
  const first = new Date(`${month}-01T00:00:00`);
  const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const offset = (first.getDay() + 6) % 7;
  const monthLabelText = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" }).format(first);
  const monthLabel = monthLabelText.charAt(0).toUpperCase() + monthLabelText.slice(1);
  const label = value ? new Date(`${value}T00:00:00`).toLocaleDateString("pt-BR") : placeholder;
  const shiftMonth = (delta: number) => { const index = months.indexOf(month); const next = months[index + delta]; if (next) setMonth(next); };
  const monthIndex = months.indexOf(month);
  return <div className="date-picker"><button type="button" className={`date-picker-trigger ${value ? "has-value" : ""}`} onClick={(event) => { event.preventDefault(); setMonth((value || dates[0] || "2026-01-01").slice(0, 7)); setOpen((current) => !current); }}>{label}<span aria-hidden>▣</span></button>{open && <div className="date-picker-menu calendar-menu"><button type="button" className="date-picker-clear" onClick={() => { onChange(""); setOpen(false); }}>Todas as datas</button><div className="calendar-head"><button type="button" disabled={monthIndex <= 0} onClick={() => shiftMonth(-1)}>‹</button><strong>{monthLabel}</strong><button type="button" disabled={monthIndex < 0 || monthIndex >= months.length - 1} onClick={() => shiftMonth(1)}>›</button></div><div className="calendar-weekdays">{["seg", "ter", "qua", "qui", "sex", "sáb", "dom"].map((day) => <span key={day}>{day}</span>)}</div><div className="calendar-grid">{Array.from({ length: offset + days }, (_, index) => { if (index < offset) return <span className="calendar-empty" key={`empty-${index}`} />; const day = index - offset + 1; const date = `${month}-${String(day).padStart(2, "0")}`; const enabled = date <= lastAllowedDate; return <button type="button" key={date} disabled={!enabled} className={date === value ? "selected" : ""} onClick={() => { onChange(date); setOpen(false); }}>{day}</button>; })}</div></div>}</div>;
}

function MultiSelectPopover({ options, selected, onChange, placeholder }: { options: Array<{ value: string; label: string }>; selected: string[]; onChange: (values: string[]) => void; placeholder: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>(selected);
  const [query, setQuery] = useState("");
  useEffect(() => { if (!open) setDraft(selected); }, [selected, open]);
  const toggle = (value: string) => setDraft((current) => current.includes(value) ? current.filter((item) => item !== value) : [...current, value]);
  const visibleOptions = options.filter((option) => !query || normalizeText(option.label).includes(normalizeText(query)));
  return <div className="multi-select"><button type="button" className={`multi-select-trigger ${selected.length ? "has-value" : ""}`} onClick={() => { setDraft(selected); setQuery(""); setOpen((current) => !current); }}>{selected.length ? `${selected.length} selecionada(s)` : placeholder}<span aria-hidden>▾</span></button>{open && <div className="multi-select-menu"><input className="multi-select-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Digite para buscar…" autoFocus /><div className="multi-select-options">{visibleOptions.map((option) => <label key={option.value}><input type="checkbox" checked={draft.includes(option.value)} onChange={() => toggle(option.value)} /><span>{option.label}</span></label>)}{!visibleOptions.length && <span className="multi-select-empty">Nenhuma opção encontrada.</span>}</div><div className="multi-select-actions"><button type="button" onClick={() => setDraft([])}>Limpar</button><button type="button" className="primary-button" onClick={() => { onChange(draft); setOpen(false); }}>Concluído</button></div></div>}</div>;
}

function Filters({
  data, store, setStore, cycle, setCycle, startDate, setStartDate, endDate, setEndDate,
  indicator, setIndicator, status, setStatus, hideMetaStatus = false,
}: {
  data: DashboardData; store: string[]; setStore: (v: string[]) => void;
  cycle: string; setCycle: (v: string) => void; indicator: string; setIndicator: (v: string) => void;
  startDate: string; setStartDate: (v: string) => void; endDate: string; setEndDate: (v: string) => void;
  status: string; setStatus: (v: string) => void;
  hideMetaStatus?: boolean;
}) {
  const sourceDates = Object.values(data.indicators).filter((item) => !EXCLUSIVE_INDICATORS.has(item.id)).flatMap((item) => item.records.map((row) => dateOnly(row.date || row.periodEnd || row.periodStart))).filter((value): value is string => Boolean(value));
  const cycleDates = Object.values(CYCLE_PERIODS).flatMap((period) => [period.start, period.end]);
  const availableDates = [...sourceDates, ...cycleDates].sort();
  const officialCycleDates = Object.values(CYCLE_PERIODS).sort((a, b) => a.start.localeCompare(b.start));
  const firstAvailableDate = officialCycleDates[0]?.start || availableDates[0] || "2025-12-26";
  const lastDate = [sourceDates.sort().at(-1), officialCycleDates.at(-1)?.end].filter(Boolean).sort().at(-1) || new Date().toISOString().slice(0, 10);
  const uniqueDates: string[] = [];
  for (let cursor = new Date(`${firstAvailableDate}T00:00:00`); cursor <= new Date(`${lastDate}T00:00:00`); cursor.setDate(cursor.getDate() + 1)) uniqueDates.push(cursor.toISOString().slice(0, 10));
  const setAvailableDate = (value: string, setter: (value: string) => void) => { if (!value || uniqueDates.includes(value)) setter(value); };
  return (
    <section className="filter-bar" aria-label="Filtros globais">
      <label>Ciclo<select value={cycle} onChange={(e) => setCycle(e.target.value)}><option value="">Todos</option>{cycleOptions.map((value) => <option key={value} value={value}>Ciclo {value}</option>)}</select></label>
      <label>Data inicial<AvailableDatePicker value={startDate} onChange={(value) => setAvailableDate(value, setStartDate)} dates={uniqueDates} placeholder="dd/mm/aaaa" /></label>
      <label>Data final<AvailableDatePicker value={endDate} onChange={(value) => setAvailableDate(value, setEndDate)} dates={uniqueDates} placeholder="dd/mm/aaaa" /></label>
      <label>Loja<MultiSelectPopover selected={store} onChange={setStore} placeholder="Todas as lojas" options={data.filters.stores.map((value) => { const code = data.stores.find((item) => item.store === value)?.storeCode; return { value, label: code ? `${code} • ${value}` : value }; })} /></label>
      <label>Indicador<select value={EXCLUSIVE_INDICATORS.has(indicator) ? "" : indicator} onChange={(e) => setIndicator(e.target.value)}><option value="">Todos</option>{data.filters.indicators.filter((item) => !EXCLUSIVE_INDICATORS.has(item.id)).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      {!hideMetaStatus && <label>Status<select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Todos</option><option value="good">Dentro da meta</option><option value="warning">Atenção</option><option value="bad">Fora da meta</option><option value="unknown">Sem informação</option></select></label>}
      <button className="clear" onClick={() => { setStore([]); setCycle(""); setStartDate(""); setEndDate(""); setIndicator(""); setStatus(""); }}>Limpar filtros</button>
    </section>
  );
}

function Trend({ indicator, selectedCycle = "", hideMetaStatus = false }: { indicator: Indicator; selectedCycle?: string; hideMetaStatus?: boolean }) {
  const isCount = COUNT_INDICATORS.has(indicator.id);
  const showTarget = !hideMetaStatus && !new Set(["retirada", "arruamento", "trilogo", "quebra-estoque"]).has(indicator.id);
  const rows = indicator.trend.map((item) => {
    // Quando a planilha fornece um Resultado Geral por ciclo (ex.: NPS
    // Total), ele é a fonte oficial da evolução; não usamos a média das
    // lojas para representar esse ponto histórico.
    const generalValue = indicator.generalByCycle?.[String(item.period)];
    const value = generalValue ?? item.value;
    return {
    ...item, value, status: statusFor(value, item.target, indicator.direction),
    chartValue: value == null ? null : isCount ? value : value * 100,
    chartTarget: !showTarget || item.target == null ? null : isCount ? item.target : item.target * 100,
    };
  });
  const latest = rows.at(-1);
  const previous = rows.at(-2);
  const selected = selectedCycle ? rows.find((row) => row.period === selectedCycle) : null;
  const streak = rows.slice().reverse().reduce((count, row) => count === 0 && row.status === "bad" ? 1 : count > 0 && row.status === "bad" ? count + 1 : count, 0);
  if (rows.length < 2) return <div className="empty-chart">Histórico insuficiente para uma curva de evolução confiável.</div>;
  return (
    <>
      <div className="trend-compare" aria-label={hideMetaStatus ? "Resultados por ciclo" : "Comparação com a meta"}>
        <div><span>Último ciclo</span><strong><ResultValue result={latest} id={indicator.id} /></strong></div>
        <div><span>Ciclo anterior</span><strong><ResultValue result={previous} id={indicator.id} /></strong></div>
        {showTarget && <div><span>Meta</span><strong>{formatTarget(indicator.id, latest?.target ?? indicator.configuredTarget ?? null)}</strong></div>}
        {hideMetaStatus ? selected && <div><span>Ciclo {selectedCycle}</span><strong><ResultValue result={selected} id={indicator.id} /></strong></div> : <div><span>{selected ? `Ciclo ${selectedCycle}` : "Ciclos fora da meta"}</span><strong>{selected ? <ResultValue result={selected} id={indicator.id} /> : `${streak} consecutivo${streak === 1 ? "" : "s"}`}</strong></div>}
      </div>
      <div className="chart" role="img" aria-label={`Evolução de ${indicator.label}`}>
        <ResponsiveContainer width="100%" height={280}>
          <LineChart data={rows} margin={{ top: 12, right: 12, left: -10, bottom: 4 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e7e9ed" />
            <XAxis dataKey="period" tick={{ fontSize: 11 }} tickFormatter={(v) => Number.isFinite(Number(v)) ? `Ciclo ${v}` : String(v).slice(0, 10)} />
            <YAxis tick={{ fontSize: 11 }} tickFormatter={(v) => isCount ? integer.format(Number(v)) : `${v}%`} />
            <Tooltip labelFormatter={(label) => Number.isFinite(Number(label)) ? `Ciclo ${label}` : label} formatter={(v) => [isCount ? integer.format(Number(v)) : `${Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`, "Resultado"]} />
            <Line type="monotone" dataKey="chartValue" stroke="#3157d5" strokeWidth={2.5} dot={(props: { cx?: number; cy?: number; payload?: { status?: StatusKey } }) => { const color = hideMetaStatus ? "#64748b" : props.payload?.status === "good" ? "#16845b" : props.payload?.status === "bad" ? "#dc3545" : props.payload?.status === "warning" ? "#d97706" : "#64748b"; return <circle cx={props.cx} cy={props.cy} r={5} fill={color} stroke="#fff" strokeWidth={2} />; }} activeDot={{ r: 6 }} connectNulls><LabelList dataKey="chartValue" position="top" offset={8} formatter={(value) => isCount ? integer.format(Number(value)) : `${Number(value).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`} /></Line>
            {rows.some((row) => row.chartTarget != null) && <Line type="monotone" dataKey="chartTarget" stroke="#2e3645" strokeDasharray="6 5" dot={false} />}
            {selected && <ReferenceLine x={selectedCycle} stroke="#f59e0b" strokeDasharray="4 4" label={{ value: `Ciclo ${selectedCycle}`, position: "insideTopRight", fill: "#b45309", fontSize: 11 }} />}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}

function StoreComparisonChart({ indicator, currentUser, hideMetaStatus = false }: { indicator: Indicator; currentUser: AccessUser; hideMetaStatus?: boolean }) {
  const isCount = COUNT_INDICATORS.has(indicator.id);
  const maxPercent = indicator.id === "quebra-estoque" ? 5 : 100;
  const authorizedRows = currentUser.accountType === "admin" ? indicator.ranking : indicator.ranking.filter((row) => currentUser.stores.some((store) => normalizeText(store) === normalizeText(row.store) || normalizeText(store) === normalizeText(row.storeCode || "")));
  const rows = authorizedRows.filter((row) => row.value != null).slice().reverse().map((row) => ({ ...row, chartValue: isCount ? Number(row.value) : Number(row.value) * 100, chartTarget: hideMetaStatus || row.target == null ? null : isCount ? Number(row.target) : Number(row.target) * 100 }));
  if (!rows.length) return null;
  const target = rows.find((row) => row.chartTarget != null)?.chartTarget;
  if (rows.length === 1) {
    const row = rows[0];
    const scaleMax = isCount ? Math.max(row.chartValue, row.chartTarget || 0, 1) * 1.2 : maxPercent;
    const fill = Math.max(0, Math.min(100, row.chartValue / scaleMax * 100));
    const targetPosition = row.chartTarget == null ? null : Math.max(0, Math.min(100, row.chartTarget / scaleMax * 100));
    const tone = hideMetaStatus ? "neutral" : row.status === "good" ? "good" : row.status === "bad" ? "bad" : row.status === "warning" ? "warning" : "neutral";
    const unit = indicator.id === "trilogo" ? " chamados" : isCount ? " pedidos" : "";
    return <section className={`panel store-comparison store-result-panel ${tone}`} aria-label={`Resultado de ${row.store} no indicador ${indicator.label}`}><div className="store-result-heading"><div><h2>{currentUser.accountType === "admin" ? "Resultado da loja" : "Resultado da sua loja"}</h2><p>{row.store} · {indicator.label}</p></div>{!hideMetaStatus && <Badge status={row.status} informational={isInformational(indicator.id)} />}</div><div className="store-result-values"><div><span>Resultado no período</span><strong>{formatValue(row.value, indicator.id)}{unit}</strong></div>{row.chartTarget != null && <div><span>Meta</span><strong>{formatTarget(indicator.id, row.target)}</strong></div>}</div><div className="store-result-scale" role="img" aria-label={row.chartTarget == null ? `Resultado ${formatValue(row.value, indicator.id)}` : `Resultado ${formatValue(row.value, indicator.id)} e meta ${formatTarget(indicator.id, row.target)}`}><div className="store-result-track"><span className="store-result-fill" style={{ width: `${fill}%` }} />{targetPosition != null && <span className="store-result-target" style={{ left: `${targetPosition}%` }} />}</div><div className="store-result-axis"><span>0</span><span>{isCount ? integer.format(scaleMax) : `${scaleMax}%`}</span></div></div>{targetPosition != null && <p className="store-result-note">A marca indica a meta; a barra mostra o resultado da loja.</p>}</section>;
  }
  return <section className="panel store-comparison"><h2>Resultado por loja — {indicator.label}</h2><p className="muted">Comparação do resultado atual por loja.</p><div className="chart chart-scroll"><div className="chart-inner"><ResponsiveContainer width="100%" height={340}><BarChart data={rows} margin={{ top: 16, right: 20, left: 8, bottom: 58 }}><CartesianGrid vertical={false} stroke="#e7e9ed" /><XAxis dataKey="store" tick={{ fontSize: 10 }} angle={-35} textAnchor="end" interval={0} /><YAxis domain={isCount ? [0, "auto"] : [0, maxPercent]} unit={isCount ? "" : "%"} tick={{ fontSize: 11 }} /><Tooltip formatter={(value) => [isCount ? integer.format(Number(value)) : `${Number(value).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`, "Resultado"]} /><Bar dataKey="chartValue" fill="#3157d5" radius={[5, 5, 0, 0]}><LabelList dataKey="chartValue" position="top" formatter={(value) => isCount ? integer.format(Number(value)) : `${Number(value).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`} /></Bar>{target != null && <ReferenceLine y={target} stroke="#2e3645" strokeDasharray="6 5" label={{ value: `Meta ${isCount ? integer.format(target) : `${Number(target).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`}`, position: "insideTopRight", fill: "#2e3645", fontSize: 11 }} />}</BarChart></ResponsiveContainer></div></div></section>;
}

function Ranking({ indicator, onStore, showMedalliaDetails = false, hideMetaStatus = false, showPlacement = false }: { indicator: Indicator; onStore: (store: string) => void; showMedalliaDetails?: boolean; hideMetaStatus?: boolean; showPlacement?: boolean }) {
  const rows = showPlacement
    ? indicator.ranking.slice().sort((a, b) => a.value == null ? 1 : b.value == null ? -1 : (indicator.direction === "lower" ? Number(a.value) - Number(b.value) : Number(b.value) - Number(a.value)) || a.store.localeCompare(b.store, "pt-BR"))
    : indicator.ranking;
  return (
    <div className={`ranking ${indicator.id === "recebimento" ? "receiving-ranking" : ""} ${indicator.id === "medallia" && showMedalliaDetails ? "medallia-ranking" : ""}`}>
      {rows.map((row, index) => (
        <button key={row.store} onClick={() => onStore(row.store)}>
          <span className="rank">{row.participates === false ? "—" : index + 1}</span><span className="store-name">{row.store}<small>{row.storeCode || "Código não informado"}</small>{indicator.id === "medallia" && showMedalliaDetails && row.participates !== false && <><small className="ranking-detail">{integer.format(indicator.records.filter((item) => item.store === row.store).reduce((sum, item) => sum + Number(item.volume || 0), 0))} respostas</small>{indicator.records.filter((item) => item.store === row.store && item.complaints).map((item, complaintIndex) => <small className="ranking-complaint" key={complaintIndex}>{item.complaints}</small>)}</>}</span>
          <strong><ResultValue result={row} id={indicator.id} /></strong>{showPlacement && resultHasData(row) && <StorePlacement indicator={indicator} store={row.store} hideMetaStatus={hideMetaStatus} />}{!hideMetaStatus && resultHasData(row) && <Badge status={row.status} informational={isInformational(indicator.id)} />}
        </button>
      ))}
      {!rows.length && <p className="muted">Nenhuma loja disponível neste recorte.</p>}
    </div>
  );
}

function RankingCharts({ indicator }: { indicator: Indicator }) {
  const rows = indicator.ranking.filter((row) => row.value != null);
  const statusData = [
    { name: "Dentro", value: rows.filter((row) => row.status === "good").length },
    { name: "Fora", value: rows.filter((row) => row.status === "bad").length },
    { name: "Atenção", value: rows.filter((row) => row.status === "warning").length },
  ];
  const isCount = COUNT_INDICATORS.has(indicator.id);
  const valueData = rows.slice().sort((a, b) => Number(b.value) - Number(a.value)).slice(0, 6).map((row) => ({ name: row.store.split(" ")[0], value: isCount ? Number(row.value) : Number(row.value) * 100 }));
  return <div className="ranking-charts"><div className="mini-chart"><h3>Distribuição por situação</h3><ResponsiveContainer width="100%" height="100%"><BarChart data={statusData} margin={{ top: 18, right: 16, left: -16, bottom: 8 }}><CartesianGrid vertical={false} stroke="#edf0f4" /><XAxis dataKey="name" tick={{ fontSize: 11 }} /><YAxis allowDecimals={false} tick={{ fontSize: 11 }} /><Tooltip /><Bar dataKey="value" fill="#3157d5" radius={[4, 4, 0, 0]}><LabelList dataKey="value" position="top" /></Bar></BarChart></ResponsiveContainer></div><div className="mini-chart"><h3>Melhores resultados</h3><ResponsiveContainer width="100%" height="100%"><BarChart data={valueData} layout="vertical" margin={{ top: 8, right: 32, left: 46, bottom: 8 }}><CartesianGrid horizontal={false} stroke="#edf0f4" /><XAxis type="number" hide /><YAxis type="category" dataKey="name" tick={{ fontSize: 11 }} width={48} /><Tooltip formatter={(value) => [isCount ? integer.format(Number(value)) : `${Number(value).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`, "Resultado"]} /><Bar dataKey="value" fill="#4e9f77" radius={[0, 4, 4, 0]}><LabelList dataKey="value" position="right" formatter={(value) => isCount ? integer.format(Number(value)) : `${Number(value).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`} /></Bar></BarChart></ResponsiveContainer></div></div>;
}

function ArruamentoWorkbookAction({ store, storeCode, cycle, currentUser }: { store: string; storeCode?: string | null; cycle: string; currentUser: AccessUser }) {
  type WorkbookMeta = { exists: boolean; cycle?: number | null; fileName?: string; updatedAt?: string | null; error?: string };
  const canAccess = currentUser.accountType === "admin" || currentUser.stores.some((item) => normalizeText(item) === normalizeText(store));
  const [meta, setMeta] = useState<WorkbookMeta | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (!canAccess) return;
    let active = true;
    fetch(`/api/arruamento?store=${encodeURIComponent(store)}&cycle=${encodeURIComponent(cycle)}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => { if (active) setMeta(body as WorkbookMeta); })
      .catch(() => { if (active) setMeta({ exists: false }); });
    return () => { active = false; };
  }, [canAccess, store, cycle]);
  if (!canAccess) return null;
  const upload = async (file: File) => {
    setBusy(true); setMessage("");
    try {
      const form = new FormData(); form.append("workbook", file);
      const response = await fetch(`/api/arruamento?store=${encodeURIComponent(store)}&storeCode=${encodeURIComponent(storeCode || "")}&cycle=${encodeURIComponent(cycle)}`, { method: "POST", body: form });
      const body = await response.json().catch(() => null) as WorkbookMeta | null;
      if (!response.ok) throw new Error(body?.error || "Não foi possível importar a planilha.");
      setMeta({ exists: true, fileName: body?.fileName }); setMessage("Atualizada");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Falha ao importar a planilha."); }
    finally { setBusy(false); }
  };
  return <div className="arruamento-workbook-action">
    {!cycle ? <span className="arruamento-empty"><FileSpreadsheet size={14} />Selecione o ciclo</span> : <>
    {currentUser.accountType === "admin" && <label className="arruamento-upload-button" title={`Importar planilha de ${store}`}><Upload size={14} /><span>{busy ? "Importando…" : "Importar"}</span><input type="file" accept=".xlsx,.xls,.xlsm,.csv" disabled={busy} onChange={(event) => { const file = event.target.files?.[0]; event.currentTarget.value = ""; if (file) void upload(file); }} /></label>}
    {meta?.exists ? <a className="arruamento-open-button" href={`/api/arruamento?store=${encodeURIComponent(store)}&cycle=${encodeURIComponent(cycle)}&download=1`}><Download size={14} />Abrir</a> : <span className="arruamento-empty"><FileSpreadsheet size={14} />Não enviada</span>}
    </>}
    {message && <small className={message === "Atualizada" ? "arruamento-success" : "arruamento-error"}>{message}</small>}
  </div>;
}

function IndicatorDetailTable({ indicator, onStore, currentUser, cycle, hideMetaStatus = false }: { indicator: Indicator; onStore: (store: string) => void; currentUser: AccessUser; cycle: string; hideMetaStatus?: boolean }) {
  const rows = indicator.ranking;
  const workbookCycle = cycle || (indicator.id === "arruamento" && typeof indicator.latestKey === "number" ? String(indicator.latestKey) : "");
  const receivingDateKeys = indicator.id === "recebimento"
    ? indicator.records.map((item) => String(item.date || item.periodEnd || item.periodStart || "").slice(0, 10)).filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)).sort()
    : [];
  const receivingDays = receivingDateKeys.length
    ? Math.max(1, Math.round((new Date(`${receivingDateKeys.at(-1)}T00:00:00`).getTime() - new Date(`${receivingDateKeys[0]}T00:00:00`).getTime()) / 86400000) + 1)
    : 7;
  const receivingWeeks = Math.max(1, receivingDays / 7);
  const weeklyVolume = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });
  const detail = (row: (typeof rows)[number]): { primary: string; secondary: string; late?: string; volumes?: string; weeklyVolumes?: string; sold?: string; occurrences?: string; issueBreakdown?: string; skuTotal?: string; arranged?: string; withoutArrangement?: string; overdueOrders?: string[]; label?: string } => {
    let records = indicator.records.filter((item) => item.store === row.store);
    if (indicator.id === "recebimento") {
      // `indicator.records` já chega recortado pelo ciclo/data global. Não
      // restringimos novamente ao último ciclo, pois “Todos” deve somar todas
      // as linhas da planilha.
      const matchedVolumes = records.map((item) => Number(item.raw?.receivingVolumes)).filter((value) => Number.isFinite(value));
      const volumeTotal = matchedVolumes.reduce((sum, value) => sum + value, 0);
      const late = records.filter((item) => item.value === 0).length;
      return { primary: integer.format(records.length), secondary: "", late: integer.format(late), volumes: matchedVolumes.length ? integer.format(volumeTotal) : "—", weeklyVolumes: matchedVolumes.length ? `${weeklyVolume.format(volumeTotal / receivingWeeks)}/semana` : "—" };
    }
    if (indicator.id === "arruamento") {
      const numberFrom = (value: unknown, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
      const source = records.map((item) => item.raw || {});
      return {
        primary: "", secondary: "",
        skuTotal: integer.format(source.reduce((sum, raw, index) => sum + numberFrom(raw["Quantidade total de SKU vendidos no período"], records[index]?.volume || 0), 0)),
        arranged: integer.format(source.reduce((sum, raw) => sum + numberFrom(raw["Quantidade produto arruado"]), 0)),
        withoutArrangement: integer.format(source.reduce((sum, raw) => sum + numberFrom(raw["Quantidade produto sem arruamento"]), 0)),
      };
    }
    if (indicator.id === "recebimento") {
      const late = records.filter((item) => item.value === 0).length;
      return { primary: integer.format(records.length), secondary: "", late: integer.format(late), label: "Recebimentos" };
    }
    if (indicator.id === "retirada") {
      const pedidos = records.reduce((sum, item) => {
        const entries = String(item.notes || "").split(",").map((value) => value.trim()).filter(Boolean);
        return sum + (entries.length || 0);
      }, 0);
      return { primary: integer.format(pedidos), secondary: "", label: "Pedidos" };
    }
    if (indicator.id === "trilogo") {
      const open = records.filter((item) => normalizeText(item.statusSource).includes("aberto")).length;
      return { primary: integer.format(records.length), secondary: open ? `${integer.format(open)} em aberto` : "Status conforme planilha", label: "Chamados" };
    }
    if (indicator.id === "quebra-estoque") {
      const broken = records.reduce((sum, item) => sum + Number(item.raw?.brokenItems || 0), 0);
      const sold = records.reduce((sum, item) => sum + Number(item.raw?.soldItems || 0), 0);
      return { primary: integer.format(broken), secondary: "", sold: integer.format(sold), label: "Itens quebrados" };
    }
    const notes = records.filter((item) => item.notes).length;
    return { primary: integer.format(records.length), secondary: notes ? `${integer.format(notes)} observações` : "Sem observações", label: "Registros" };
  };
  const columns = indicator.id === "arruamento"
      ? ["Loja / código", "SKUs vendidos", "Produtos arruados", "Sem arrumamento", "Resultado", ...(!hideMetaStatus ? ["Situação"] : []), "Conferência"]
    : indicator.id === "recebimento"
      ? ["Loja / código", "Recebimentos", "Volumes", "Atrasados", "Resultado", ...(!hideMetaStatus ? ["Situação"] : [])]
    : indicator.id === "retirada"
      ? ["Loja / código", "Pedidos", "Resultado", ...(!hideMetaStatus ? ["Situação"] : [])]
      : indicator.id === "quebra-estoque"
        ? ["Loja / código", "Itens quebrados", "Itens vendidos", "Índice", ...(!hideMetaStatus ? ["Situação"] : [])]
        : indicator.id === "trilogo"
          ? ["Loja / código", "Chamados", "Resultado", ...(!hideMetaStatus ? ["Situação"] : [])]
          : ["Loja / código", "Registros", "Resultado", ...(!hideMetaStatus ? ["Situação"] : [])];
  return <div className="indicator-detail-table-wrap"><table className="indicator-detail-table"><thead><tr>{columns.map((column) => <th key={column}>{column}</th>)}</tr></thead><tbody>{rows.map((row) => { const item = detail(row); const receiving = indicator.id === "recebimento"; const stockBreak = indicator.id === "quebra-estoque"; const arrangement = indicator.id === "arruamento"; const hasResult = resultHasData(row); if (row.participates === false) return <tr key={row.store}><th><button onClick={() => onStore(row.store)}><span>{row.store}</span><small>{row.storeCode || "Código não informado"}</small></button></th><td colSpan={columns.length - 1}><span className="matrix-no-result">Não participa deste indicador</span></td></tr>; return <tr key={row.store}><th><button onClick={() => onStore(row.store)}><span>{row.store}</span><small>{row.storeCode || "Código não informado"}</small></button></th>{arrangement ? <><td><strong>{item.skuTotal}</strong></td><td><strong>{item.arranged}</strong></td><td><strong>{item.withoutArrangement}</strong></td></> : <td><strong>{item.primary}</strong>{item.secondary && <small>{item.secondary}</small>}</td>}{receiving && <td><strong>{item.volumes}</strong><small>{item.weeklyVolumes ? `Média ${item.weeklyVolumes}` : ""}</small></td>}{receiving && <td><strong>{item.late}</strong></td>}{stockBreak && <td><strong>{item.sold}</strong></td>}<td><strong>{hasResult ? formatResult(row, indicator.id) : "Sem Resultado"}</strong>{hasResult && <StorePlacement indicator={indicator} store={row.store} hideMetaStatus={hideMetaStatus} />}{!hideMetaStatus && hasResult && <small>{row.target == null ? "Sem meta" : `Meta: ${formatTarget(indicator.id, row.target)}`}</small>}</td>{!hideMetaStatus && hasResult && <td><Badge status={row.status} informational={isInformational(indicator.id)} /></td>}{arrangement && <td><ArruamentoWorkbookAction store={row.store} storeCode={row.storeCode} cycle={workbookCycle} currentUser={currentUser} /></td>}</tr>; })}</tbody></table>{!rows.length && <p className="muted">Nenhuma loja disponível neste recorte.</p>}</div>;
}

function indicatorScopeInfo(indicator: Indicator, cycle: string, startDate: string, endDate: string) {
  const todayIso = saoPauloToday();
  const yesterdayIso = shiftIsoDate(todayIso, -1);
  const cyclePeriod = cycle ? CYCLE_PERIODS[cycle] : null;
  const activePeriod = cyclePeriod || (!startDate && !endDate
    ? Object.values(CYCLE_PERIODS).find((period) => period.start <= todayIso && period.end >= todayIso)
    : null);
  const cycleInProgress = Boolean(activePeriod && activePeriod.end > yesterdayIso && activePeriod.start <= todayIso);
  const activeCycle = !cycle && !startDate && !endDate
    ? Object.entries(CYCLE_PERIODS).find(([, period]) => period.start <= todayIso && period.end >= todayIso)?.[0] || ""
    : "";
  const maturityCycle = maturityCycleForRange(cycle, startDate, endDate) || activeCycle;
  const maturityEnd = maturityCycle
    ? indicatorMaturityEnd(indicator.id, maturityCycle, indicator.ranking.map((row) => row.storeCode), endDate)
    : null;
  const maturityPending = isMaturityPending(indicator.id, maturityEnd, todayIso);
  const maturityMessage = maturityPending
    ? (indicator.id === "retirada" || indicator.id === "recebimento"
      ? `Apuração parcial de ${indicator.label} — a situação da meta considera os dados disponíveis e pode mudar até ${formatDay(maturityEnd)}.`
      : Boolean(CYCLE_PERIODS[maturityCycle] && CYCLE_PERIODS[maturityCycle].end >= todayIso)
        ? `Apuração de ${indicator.label} em andamento — após o encerramento do ciclo, aguarde até ${formatDay(maturityEnd)} para avaliar a meta.`
        : `Prorrogação da apuração de ${indicator.label} — aguarde até ${formatDay(maturityEnd)} para avaliar a meta.`)
    : "";
  const firstCycleStart = Object.values(CYCLE_PERIODS).map((period) => period.start).sort()[0] || "";
  const sourceDates = indicator.records.map((row) => dateOnly(row.date || row.periodEnd || row.periodStart)).filter((value): value is string => Boolean(value));
  const sourceStart = sourceDates.sort()[0] || "";
  const effectiveStart = [cyclePeriod?.start || (!startDate && !endDate ? firstCycleStart : sourceStart), startDate]
    .filter(Boolean).sort().at(-1) || "";
  const defaultEnd = cyclePeriod
    ? (cyclePeriod.end < todayIso || cyclePeriod.start > yesterdayIso ? cyclePeriod.end : yesterdayIso)
    : (!startDate && !endDate ? yesterdayIso : sourceDates.sort().at(-1) || yesterdayIso);
  const effectiveEnd = [defaultEnd, endDate].filter(Boolean).sort()[0] || defaultEnd;
  const relevantDates = indicator.records.filter((row) => {
    const rowDate = dateOnly(row.date || row.periodEnd || row.periodStart);
    const belongsToCycle = !cycle || (row.cycle != null ? String(row.cycle) === cycle : Boolean(cyclePeriod && rowDate && rowDate >= cyclePeriod.start && rowDate <= cyclePeriod.end));
    return belongsToCycle && Boolean(rowDate) && rowDate! <= effectiveEnd && (!startDate || rowDate! >= startDate);
  }).map((row) => dateOnly(row.date || row.periodEnd || row.periodStart)).filter((value): value is string => Boolean(value));
  const latestSourceDate = relevantDates.sort().at(-1) || "";
  const expectedEnd = activePeriod?.end || "";
  const range = effectiveStart && effectiveEnd ? `${formatDay(effectiveStart)} a ${formatDay(effectiveEnd)}` : effectiveStart ? `${formatDay(effectiveStart)} a sem dados` : "período disponível";
  return {
    label: `${cycle ? `Ciclo ${cycle}` : "Todos os ciclos"} · ${range}`,
    partial: (cycleInProgress && !endDate) || maturityPending,
    partialMessage: maturityPending
      ? maturityMessage
      : cycle ? "Resultado parcial — o ciclo ainda está em andamento." : "Período acumulado até ontem — o ciclo atual ainda está em andamento.",
    endDate: effectiveEnd,
    latestSourceDate,
    expectedEnd,
    maturityEnd: maturityPending ? maturityEnd : null,
  };
}

function RankingSummary({ indicator, cycle = "", startDate = "", endDate = "", multiCycle = false }: { indicator: Indicator; cycle?: string; startDate?: string; endDate?: string; multiCycle?: boolean }) {
  const scope = indicatorScopeInfo(indicator, cycle, startDate, endDate);
  const periodNote = <>
    <p className="ranking-period">Período do resultado: <strong>{scope.label}</strong></p>
    {scope.partial && <p className="ranking-period ranking-period-partial" role="status"><strong>{scope.partialMessage}</strong> O período exibido vai até {formatDay(scope.endDate)}. O dado mais recente recebido é de {formatDay(scope.latestSourceDate) || "data não informada"}; essa data não define o fim do período. {scope.expectedEnd && <>Encerramento oficial do ciclo: {formatDay(scope.expectedEnd)}.</>} {scope.maturityEnd && <>A meta só será fechada após {formatDay(scope.maturityEnd)}, para considerar os pedidos e recebimentos do fim do ciclo.</>}</p>}
  </>;
  if (indicator.id === "recebimento") {
    const receivedNfs = indicator.records.length;
    const lateNfs = indicator.records.filter((item) => item.value === 0).length;
    return <>{periodNote}<p className="ranking-summary">Resultado geral: <strong>{integer.format(receivedNfs)} NFs recebidas · {integer.format(lateNfs)} em atraso</strong></p></>;
  }
  const overall = isWithdrawal(indicator.id) ? "Apuração por loja" : formatResult(indicator.current, indicator.id);
  const complaints = multiCycle && indicator.id === "medallia"
    ? indicator.records.reduce((sum, row) => sum + medalliaComplaintCount(row.complaints), 0)
    : null;
  return <>{periodNote}<p className="ranking-summary">Resultado geral: <strong>{overall}</strong>{complaints != null && <> · Reclamações no período: <strong>{integer.format(complaints)}</strong></>}</p></>;
}

function MedalliaTable({ indicator, hideMetaStatus = false }: { indicator: Indicator; hideMetaStatus?: boolean }) {
  return <div className="medallia-table-wrap"><table className="medallia-table"><thead><tr><th>Loja</th><th>Respostas</th><th>Resultado</th><th>{hideMetaStatus ? "Reclamações no período" : "Reclamações"}</th></tr></thead><tbody>{indicator.ranking.map((row) => {
    const records = indicator.records.filter((item) => item.store === row.store);
    const responses = records.reduce((sum, item) => sum + Number(item.volume || 0), 0);
    const complaints = records.filter((item) => item.complaints).map((item) => item.complaints).join(" • ");
    const complaintCount = records.reduce((sum, item) => sum + medalliaComplaintCount(item.complaints), 0);
    return <tr key={row.store}><th><span>{row.store}</span><small>{row.storeCode || "Código não informado"}</small></th><td>{row.participates === false ? "—" : integer.format(responses)}</td><td><div className="medallia-result-line"><strong>{formatResult(row, "medallia")}</strong>{resultHasData(row) && !hideMetaStatus && <Badge status={row.status} />}{resultHasData(row) && <StorePlacement indicator={indicator} store={row.store} hideMetaStatus={hideMetaStatus} />}</div></td><td className={hideMetaStatus ? "medallia-complaint-count" : "medallia-table-complaint"}>{row.participates === false ? "—" : hideMetaStatus ? integer.format(complaintCount) : complaints || "—"}</td></tr>;
  })}</tbody></table></div>;
}

function Matrix({ data, onStore, hideMetaStatus = false, pendingIndicators = new Set<string>() }: { data: DashboardData; onStore: (store: string) => void; hideMetaStatus?: boolean; pendingIndicators?: Set<string> }) {
  const visible = data.filters.indicators.slice(0, 9);
  return (
    <div className="table-wrap">
      <table className="matrix">
        <thead><tr><th>Loja</th>{visible.map((item) => <th key={item.id}>{item.label.replace("Plataforma ", "")}</th>)}</tr></thead>
        <tbody>{data.stores.map((entry) => (
          <tr key={entry.store}>
            <th><button onClick={() => onStore(entry.store)}>{entry.store}<small>{entry.storeCode || "Código não informado"}</small></button></th>
            {visible.map((item) => {
              const result = entry.indicators[item.id] || { status: "unknown" as StatusKey, value: null, target: null };
              if (result.participates === false) return <td key={item.id}><span className="matrix-no-result">Não participa</span></td>;
              if (!resultHasData(result)) return <td key={item.id}><span className="matrix-no-result">{formatResult(result, item.id)}</span></td>;
              if (hideMetaStatus || pendingIndicators.has(item.id)) return <td key={item.id}><strong className="matrix-result">{formatResult(result, item.id)}</strong><StorePlacement indicator={data.indicators[item.id]} store={entry.store} hideMetaStatus={hideMetaStatus || pendingIndicators.has(item.id)} /></td>;
              const meta = STATUS[result.status] || STATUS.unknown;
              const label = isInformational(item.id) ? "Apenas visualização" : meta.label;
              const targetLabel = isInformational(item.id) ? "Sem meta" : `Meta: ${formatTarget(item.id, result.target)}`;
              const title = `${label} • Resultado: ${formatResult(result, item.id)} • ${targetLabel}`;
              return <td key={item.id}><span className={`matrix-dot ${meta.className}`} title={title}>{meta.icon}<span className="sr-only">{label}</span></span><StorePlacement indicator={data.indicators[item.id]} store={entry.store} hideMetaStatus={hideMetaStatus || pendingIndicators.has(item.id)} /></td>;
            })}
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

function OrdersView({ data, selectedStore, cycle, startDate, endDate, onImported }: { data: DashboardData; selectedStore: string[]; cycle: string; startDate: string; endDate: string; onImported: () => Promise<void> }) {
  const orders = data.orders;
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const fields = ["Quantidade de pedidos de retirada", "Quantidade de pedidos de entrega", "Quantidade de pedidos de revendedor", "Quantidade de pedidos de OMNI", "% de pedidos de entrega", "% de pedidos de retirada", "Quantidade de itens por loja", "Média de pedidos de retirada por dia", "Média de pedidos de entrega por dia", "Média de pedidos de OMNI por dia", "Média de itens por dia"];
  const resellerCategories = [
    ["bronze", "Bronze"], ["cobre", "Cobre"], ["diamante", "Diamante"],
    ["esmeralda gb", "Esmeralda GB"], ["ouro", "Ouro"], ["platina", "Platina"], ["prata", "Prata"],
    ["rubi", "Rubi"], ["revendedor", "Revendedor"],
  ] as const;
  const importFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setUploading(true); setUploadError("");
    try {
      const form = new FormData();
      form.append("workbook", file, file.name);
      const response = await fetch(`${API}/api/orders/upload`, { method: "POST", body: form });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error || "Não foi possível importar o arquivo.");
      await onImported();
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "Falha ao importar a planilha.");
    } finally {
      setUploading(false); event.target.value = "";
    }
  };
  if (!orders || orders.error || !orders.stores.length) return <><section className="page-head"><div><span className="eyebrow">Pedidos</span><h1>Indicadores de pedidos</h1><p>Importe a planilha atualizada para preencher automaticamente este menu.</p>{(uploadError || orders?.error) && <p className="error-text">{uploadError || orders?.error}</p>}</div><label className="refresh upload-button"><input type="file" accept=".xlsx,.xls,.csv" onChange={importFile} disabled={uploading} />{uploading ? "Importando…" : "Importar planilha"}</label></section><section className="kpi-grid order-kpi-grid">{fields.map((label) => <article className="kpi-card order-kpi" key={label}><span className="kpi-label">{label}</span><strong>—</strong><span className="kpi-meta">Aguardando importação</span></article>)}</section></>;

  const periodStart = orders.period.start?.slice(0, 10) || "";
  const periodEnd = orders.period.end?.slice(0, 10) || "";
  const cyclePeriod = cycle ? CYCLE_PERIODS[cycle] : null;
  // O ciclo usa exatamente o mesmo período do filtro global. Datas manuais,
  // quando combinadas com o ciclo, estreitam o intervalo (interseção).
  const filterStart = [startDate, cyclePeriod?.start].filter(Boolean).sort().at(-1) || "";
  const filterEnd = [endDate, cyclePeriod?.end].filter(Boolean).sort().at(0) || "";
  const outsidePeriod = Boolean((filterStart && periodEnd && filterStart > periodEnd) || (filterEnd && periodStart && filterEnd < periodStart) || (filterStart && filterEnd && filterStart > filterEnd));
  const inRange = (date: string) => (!filterStart || date >= filterStart) && (!filterEnd || date <= filterEnd);
  const selectedDaily = !outsidePeriod && orders.daily?.length
    ? orders.daily.filter((item) => inRange(item.date) && matchesStores(selectedStore, item.store))
    : [];
  // Sem filtro de data, o resumo deve usar o agregado por loja persistido.
  // A série diária é usada somente quando o usuário escolhe um intervalo.
  const useDailyRows = Boolean(orders.daily?.length && (filterStart || filterEnd));
  const rows = useDailyRows
    ? [...selectedDaily.reduce((map, item) => {
        const current = map.get(item.storeCode) || { ...item, total: 0, retirada: 0, entrega: 0, revendedor: 0, omni: 0, retiradaCancelados: 0, entregaCancelados: 0, itens: 0 };
        current.total += item.total; current.retirada += item.retirada; current.entrega += item.entrega; current.revendedor += item.revendedor; current.omni += item.omni; current.retiradaCancelados += item.retiradaCancelados; current.entregaCancelados += item.entregaCancelados; current.itens += item.itens;
        for (const [key, value] of Object.entries(item.revendedorCategorias || {})) current.revendedorCategorias = { ...(current.revendedorCategorias || {}), [key]: (current.revendedorCategorias?.[key] || 0) + Number(value) };
        for (const [key, value] of Object.entries(item.cancelamentoMotivos || {})) { const pair = value as [number, number]; const prev = current.cancelamentoMotivos?.[key] || [0, 0]; current.cancelamentoMotivos = { ...(current.cancelamentoMotivos || {}), [key]: [prev[0] + pair[0], prev[1] + pair[1]] }; }
        for (const [key, value] of Object.entries(item.cancelamentoFiscal || {})) { const pair = value as [number, number]; const prev = current.cancelamentoFiscal?.[key] || [0, 0]; current.cancelamentoFiscal = { ...(current.cancelamentoFiscal || {}), [key]: [prev[0] + pair[0], prev[1] + pair[1]] }; }
        map.set(item.storeCode, current); return map;
      }, new Map<string, any>()).values()].map((item) => ({ ...item, pctEntrega: item.total ? item.entrega / item.total : 0, pctRetirada: item.total ? item.retirada / item.total : 0 }))
    : (outsidePeriod ? [] : (selectedStore.length ? orders.stores.filter((item) => selectedStore.includes(item.store)) : orders.stores));
  const totals = rows.reduce((a, r) => ({ total: a.total + r.total, retirada: a.retirada + r.retirada, entrega: a.entrega + r.entrega, revendedor: a.revendedor + r.revendedor, omni: a.omni + r.omni, retiradaCancelados: a.retiradaCancelados + r.retiradaCancelados, entregaCancelados: a.entregaCancelados + r.entregaCancelados, itens: a.itens + r.itens }), { total: 0, retirada: 0, entrega: 0, revendedor: 0, omni: 0, retiradaCancelados: 0, entregaCancelados: 0, itens: 0 });
  const resellerBreakdown = resellerCategories.map(([key, label]) => ({
    key, label, value: rows.reduce((sum, row) => sum + (row.revendedorCategorias?.[key] || 0), 0),
  }));
  const days = Math.max(1, orders.daily?.length && (filterStart || filterEnd) ? new Set(selectedDaily.map((item) => item.date)).size : orders.period.days);
  const scope = selectedStore.length ? selectedStore.join(", ") : "Todas as lojas";
  const orderTotal = totals.retirada + totals.entrega;
  // Os dados legados podem conter meios pedidos nas séries diárias. Para a
  // apresentação, arredondamos uma parte e calculamos a outra pelo total,
  // evitando que a soma visual dos cards fique diferente do total.
  const displayOrderTotal = Math.round(orderTotal);
  const displayRetirada = Math.round(totals.retirada);
  const displayEntrega = displayOrderTotal - displayRetirada;
  const MetricCard = ({ title, value, average, share }: { title: string; value: number; average: number; share?: number }) => <article className="order-group-card"><h3>{title}</h3><strong>{integer.format(value)}</strong><div className="order-card-stats compact">{share != null && <span><small>Participação no total</small><b>{percent.format(share)}</b></span>}<span><small>Média por dia</small><b>{average.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</b></span></div><p>{scope}</p></article>;

  const exportRows = rows.filter((r) => r.storeCode !== "21732");
  return <>
    <section className="page-head"><div><span className="eyebrow">Pedidos</span><h1>Indicadores de pedidos</h1>{orders.source.lastImportAt && <p>Última importação: {new Date(orders.source.lastImportAt).toLocaleString("pt-BR")}</p>}{uploadError && <p className="error-text" role="alert">{uploadError}</p>}</div><div className="page-head-actions"><button className="refresh" type="button" onClick={() => downloadCsv("pedidos-filtrados.csv", ["Loja", "Código", "Total", "Retirada", "Entrega", "Revendedor", "OMNI", "% entrega", "% retirada", "Itens"], exportRows.map((r) => [r.store, r.storeCode, r.total, r.retirada, r.entrega, r.revendedor, r.omni, r.pctEntrega, r.pctRetirada, r.itens]))}><Download size={16} />Exportar resultados</button><label className="refresh upload-button"><input type="file" accept=".xlsx,.xls,.csv" onChange={importFile} disabled={uploading} />{uploading ? "Importando…" : "Importar planilha"}</label></div></section>
    <section className="order-section"><h2>Tipo de entrega</h2><div className="order-groups order-three"><MetricCard title="Pedidos de retirada" value={displayRetirada} share={orderTotal ? totals.retirada / orderTotal : 0} average={displayRetirada / days} /><MetricCard title="Pedidos de entrega" value={displayEntrega} share={orderTotal ? totals.entrega / orderTotal : 0} average={displayEntrega / days} /><article className="order-group-card order-total-card"><h3>Total de pedidos</h3><strong>{integer.format(displayOrderTotal)}</strong><div className="order-card-stats compact"><span><small>Média por dia</small><b>{(displayOrderTotal / days).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</b></span></div><p>Retirada + entrega · {scope}</p></article></div></section>
    <section className="order-section"><h2>Perfil do pedido</h2><div className="order-groups profile-groups"><article className="order-group-card omni-card"><h3>Pedidos de OMNI</h3><strong>{integer.format(totals.omni)}</strong><div className="order-card-stats compact"><span><small>Participação no total</small><b>{percent.format(orderTotal ? totals.omni / orderTotal : 0)}</b></span><span><small>Média por dia</small><b>{(totals.omni / days).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</b></span></div><div className="items-inline"><h4>Itens</h4><strong>{integer.format(totals.itens)}</strong><div className="order-card-stats compact"><span><small>Média por loja</small><b>{(totals.itens / Math.max(1, rows.length)).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</b></span><span><small>Média por dia</small><b>{(totals.itens / days).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</b></span></div></div><p>{scope}</p></article><article className="order-group-card reseller-card"><h3>Pedidos de revendedor</h3><strong>{integer.format(totals.revendedor)}</strong><div className="order-card-stats compact"><span><small>Participação no total</small><b>{percent.format(orderTotal ? totals.revendedor / orderTotal : 0)}</b></span><span><small>Média por dia</small><b>{(totals.revendedor / days).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</b></span></div><div className="reseller-breakdown"><h4>Participação por categoria</h4><div>{resellerBreakdown.map((category) => <span key={category.key}><small>{category.label}</small><b>{integer.format(category.value)}</b><em>{percent.format(totals.revendedor ? category.value / totals.revendedor : 0)}</em></span>)}</div></div><p>{scope}</p></article></div></section>
    <section className="panel orders-results-panel"><div className="section-title"><div><h2>Resultados por loja</h2><p>Comparativo detalhado, ordenado pelo total de pedidos.</p></div><span className="table-hint">Deslize para ver todas as colunas</span></div><div className="table-wrap orders-table-wrap"><table className="orders-table"><thead><tr className="group-row"><th rowSpan={2}>Loja / código</th><th colSpan={5}>Pedidos por canal</th><th colSpan={2}>Participação</th><th rowSpan={2}>Itens</th></tr><tr><th>Total</th><th>Retirada</th><th>Entrega</th><th>Revendedor</th><th>OMNI</th><th>% entrega</th><th>% retirada</th></tr></thead><tbody>{exportRows.map((r) => <tr key={r.store}><th className="store-cell"><strong>{r.store}</strong><small>{r.storeCode || "—"}</small></th><td className="emphasis-cell">{integer.format(r.total)}</td><td>{integer.format(r.retirada)}</td><td>{integer.format(r.entrega)}</td><td>{integer.format(r.revendedor)}</td><td>{integer.format(r.omni)}</td><td className="percent-cell">{percent.format(r.pctEntrega)}</td><td className="percent-cell">{percent.format(r.pctRetirada)}</td><td>{integer.format(r.itens)}</td></tr>)}</tbody></table></div></section>
  </>;
}

function OrderRecurrenceView({ data, records, loading, error, selectedStore, cycle, startDate, endDate }: { data: DashboardData; records: OrderRecord[]; loading: boolean; error: string; selectedStore: string[]; cycle: string; startDate: string; endDate: string }) {
  const [city, setCity] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [countOrder, setCountOrder] = useState<"desc" | "asc">("desc");
  const [valueOrder, setValueOrder] = useState<"none" | "desc" | "asc">("none");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const pageSize = 100;
  const cities = useMemo(() => [...new Set(records.map((item) => item.city).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR")), [records]);
  const cyclePeriod = cycle ? CYCLE_PERIODS[cycle] : null;
  const effectiveStart = [startDate, cyclePeriod?.start].filter(Boolean).sort().at(-1) || "";
  const effectiveEnd = [endDate, cyclePeriod?.end].filter(Boolean).sort().at(0) || "";
  const inRange = (date: string | null) => (!effectiveStart || Boolean(date) && date! >= effectiveStart) && (!effectiveEnd || Boolean(date) && date! <= effectiveEnd);
  const filtered = useMemo(() => records.filter((item) => !item.canceled && matchesStores(selectedStore, item.store || "") && (!cycle || (item.cycle != null ? String(item.cycle) === cycle : inRange(item.date))) && inRange(item.date) && matchesStores(city, item.city) && (!name || normalizeText(item.reseller).includes(normalizeText(name)))), [records, selectedStore, cycle, effectiveStart, effectiveEnd, city, name]);
  const ranking = useMemo(() => {
    const groups = new Map<string, { reseller: string; channel: string; role: string; city: string; totalValue: number; count: number; orders: OrderRecord[] }>();
    for (const item of filtered) {
      const current = groups.get(item.reseller) || { reseller: item.reseller, channel: item.channel || "—", role: item.role || "—", city: item.city || "—", totalValue: 0, count: 0, orders: [] };
      current.totalValue += Number(item.value || 0); current.count += 1; current.orders.push(item); groups.set(item.reseller, current);
    }
    return [...groups.values()].sort((a, b) => {
      if (valueOrder !== "none") return valueOrder === "desc" ? b.totalValue - a.totalValue || b.count - a.count : a.totalValue - b.totalValue || a.count - b.count;
      return countOrder === "desc" ? b.count - a.count || b.totalValue - a.totalValue : a.count - b.count || a.totalValue - b.totalValue;
    });
  }, [filtered, countOrder, valueOrder]);
  const visibleRanking = ranking.slice(page * pageSize, (page + 1) * pageSize);
  const pageCount = Math.max(1, Math.ceil(ranking.length / pageSize));
  useEffect(() => { setPage(0); setExpanded(null); }, [selectedStore, cycle, startDate, endDate, city, name, countOrder, valueOrder]);
  const totalValue = filtered.reduce((sum, item) => sum + Number(item.value || 0), 0);
  const period = effectiveStart || effectiveEnd ? `${formatDay(effectiveStart) || "início"} a ${formatDay(effectiveEnd) || "fim"}` : "Toda a planilha acumulada";
  const exportRanking = () => downloadCsv("recorrencia-filtrada.csv", ["Revendedor", "Canal", "Papel", "Cidade", "Valor total", "Pedidos"], ranking.map((person) => [person.reseller, person.channel, person.role, person.city, person.totalValue, person.count]));
  return <>
    <section className="page-head"><div><span className="eyebrow">Pedidos</span><h1>Recorrência de pedidos</h1><p>Ranking de revendedores no período selecionado. Cada importação semanal é somada ao histórico anterior.</p></div><span className="data-chip">{cycle ? `Ciclo ${cycle} · ` : ""}{selectedStore.length ? selectedStore.join(", ") : "Todas as lojas"} · {period}</span></section>
    <section className="panel recurrence-filters"><div className="section-title"><div><h2>Filtros da recorrência</h2><p>Sem filtro de data, o ranking considera toda a planilha acumulada.</p></div><span className="table-hint">Cancelados não entram na contagem</span></div><div className="recurrence-filter-grid"><label>Revendedor<input value={name} onChange={(event) => setName(event.target.value)} placeholder="Buscar por nome" /></label><label>Cidade<MultiSelectPopover selected={city} onChange={setCity} placeholder="Todas as cidades" options={cities.map((item) => ({ value: item, label: item }))} /></label><label>Pedidos<select value={countOrder} onChange={(event) => setCountOrder(event.target.value as "desc" | "asc")}><option value="desc">Mais pedidos primeiro</option><option value="asc">Menos pedidos primeiro</option></select></label><label>Valor gasto<select value={valueOrder} onChange={(event) => setValueOrder(event.target.value as "none" | "desc" | "asc")}><option value="none">Sem ordenar por valor</option><option value="desc">Mais caro primeiro</option><option value="asc">Mais barato primeiro</option></select></label></div></section>
    <section className="summary-grid three recurrence-summary"><article><span>Pessoas no ranking</span><strong>{integer.format(ranking.length)}</strong><small>Após filtros</small></article><article><span>Pedidos no período</span><strong>{integer.format(filtered.length)}</strong><small>Importações acumuladas</small></article><article><span>Valor total</span><strong>{totalValue.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</strong><small>Pedidos não cancelados</small></article></section>
    <section className="panel recurrence-panel"><div className="section-title"><div><h2>Ranking de recorrência</h2><p>Selecione uma pessoa para abrir os pedidos individualmente.</p></div><div className="section-title-actions"><button className="refresh" type="button" onClick={exportRanking} disabled={!ranking.length}><Download size={16} />Exportar resultados</button><span className="table-hint">{loading ? "Carregando pedidos…" : `${integer.format(ranking.length)} resultados`}</span></div></div>{loading ? <div className="recurrence-empty"><RefreshCw className="spin" size={24} /><strong>Carregando pedidos detalhados</strong><p>A planilha foi importada; preparando o ranking.</p></div> : error ? <div className="recurrence-empty"><Database size={24} /><strong>Não foi possível carregar os pedidos</strong><p>{error}</p></div> : !records.length ? <div className="recurrence-empty"><Users size={24} /><strong>Importe a primeira planilha semanal</strong><p>Quando a planilha de pedidos for importada, os novos registros serão adicionados ao histórico e aparecerão neste ranking.</p></div> : !ranking.length ? <p className="muted">Nenhum pedido encontrado para os filtros selecionados.</p> : <><div className="table-wrap recurrence-table-wrap"><table className="recurrence-table"><thead><tr><th>Revendedor</th><th>Canal de distribuição</th><th>Papel</th><th>Cidade</th><th>Total gasto</th><th>Pedidos</th><th aria-label="Detalhes" /></tr></thead><tbody>{visibleRanking.map((person) => <><tr key={person.reseller} className={expanded === person.reseller ? "is-expanded" : ""} onClick={() => setExpanded(expanded === person.reseller ? null : person.reseller)}><th><strong>{person.reseller}</strong></th><td>{person.channel}</td><td>{person.role}</td><td>{person.city}</td><td className="emphasis-cell">{person.totalValue.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</td><td className="emphasis-cell">{integer.format(person.count)}</td><td><ChevronRight size={16} className={expanded === person.reseller ? "rotate-90" : ""} /></td></tr>{expanded === person.reseller && <tr className="recurrence-details-row"><td colSpan={7}><div className="recurrence-details"><strong>Pedidos de {person.reseller}</strong><table><thead><tr><th>Código do pedido</th><th>Data de captação</th><th>Valor</th></tr></thead><tbody>{person.orders.map((order) => <tr key={`${person.reseller}-${order.orderCode}-${order.date}`}><td>{order.orderCode}</td><td>{formatDay(order.date) || "—"}</td><td>{Number(order.value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</td></tr>)}</tbody></table></div></td></tr>}</>)}</tbody></table></div><div className="recurrence-pagination"><button type="button" disabled={page === 0} onClick={() => setPage((current) => Math.max(0, current - 1))}>Anterior</button><span>Página {page + 1} de {pageCount}</span><button type="button" disabled={page >= pageCount - 1} onClick={() => setPage((current) => Math.min(pageCount - 1, current + 1))}>Próxima</button></div></>}</section>
  </>;
}

function AuditView({ events, loading, error, onReload }: { events: AuditEvent[]; loading: boolean; error: string; onReload: () => void }) {
  const visibleEvents = events.filter((event) => event.action !== "session-heartbeat");
  const sessions = visibleEvents.filter((event) => event.action === "session-start");
  const views = visibleEvents.filter((event) => event.action === "view-open");
  const menuTime = visibleEvents.filter((event) => event.action === "view-close").reduce((total, event) => total + Number(event.metadata?.durationSeconds || 0), 0);
  return <>
    <section className="page-head"><div><span className="eyebrow">Governança</span><h1>Auditoria de atividades</h1><p>Registro das alterações relevantes feitas no dashboard e no banco.</p></div><button className="refresh" type="button" onClick={onReload} disabled={loading}><RefreshCw className={loading ? "spin" : ""} size={16} />{loading ? "Atualizando…" : "Atualizar auditoria"}</button></section>
    {error && <p className="error-text" role="alert">{error}</p>}
    <section className="summary-grid three audit-summary"><article><span>Entradas registradas</span><strong>{sessions.length}</strong><small>Login/sessão iniciada</small></article><article><span>Menus consultados</span><strong>{views.length}</strong><small>Entradas em menus</small></article><article><span>Tempo registrado em menus</span><strong>{auditDuration(menuTime)}</strong><small>Somente ao sair de cada menu</small></article></section>
    <section className="panel audit-panel"><div className="section-title"><div><h2>Últimas atividades</h2><p>Somente administradores visualizam esta área.</p></div><span className="table-hint">{visibleEvents.length} eventos</span></div>{loading ? <p className="muted">Carregando registros…</p> : !visibleEvents.length ? <p className="muted">Nenhum evento registrado ainda.</p> : <div className="table-wrap"><table className="audit-table"><thead><tr><th>Data e hora</th><th>Usuário</th><th>Ação</th><th>O que foi acessado</th><th>Resumo</th></tr></thead><tbody>{visibleEvents.map((event) => <tr key={event.id}><td>{shortDate.format(new Date(event.createdAt))}</td><td><strong>{event.actorName || "Sistema"}</strong><small>{event.actorEmail || "—"}</small></td><td><span className="audit-action">{auditActionLabel[event.action] || event.action}</span></td><td>{auditEntityLabel[event.entityType || ""] || "Atividade"}</td><td>{auditDetails(event)}</td></tr>)}</tbody></table></div>}</section>
  </>;
}

function ProfileView({ user, stores }: { user: AccessUser; stores: Array<{ store: string; storeCode: string | null }> }) {
  const allowedStores = user.accountType === "admin" ? stores : stores.filter((item) => user.stores.includes(item.store));
  const statusLabel = { pending: "Aguardando aprovação", approved: "Aprovado", rejected: "Recusado", inactive: "Inativo" }[user.status];
  return <><section className="page-head"><div><span className="eyebrow">Conta</span><h1>Meu perfil</h1><p>Confira suas informações cadastrais e permissões de acesso.</p></div><UserCircle size={34} /></section><section className="profile-grid"><article className="panel profile-card"><div className="profile-avatar">{user.name.trim().charAt(0).toUpperCase()}</div><div><h2>{user.name}</h2><p>{user.email}</p><span className={`access-status ${user.status}`}>{statusLabel}</span></div></article><article className="panel profile-details"><h2>Informações cadastrais</h2><dl><div><dt>Nome completo</dt><dd>{user.name}</dd></div><div><dt>E-mail</dt><dd>{user.email}</dd></div><div><dt>Telefone</dt><dd>{user.phone || "Não informado"}</dd></div><div><dt>Empresa</dt><dd>{user.company || "Não informado"}</dd></div><div><dt>Tipo de conta</dt><dd>{user.accountType === "admin" ? "Administrador" : "Usuário da Unidade"}</dd></div><div><dt>Cadastro realizado em</dt><dd>{user.requestedAt ? new Date(user.requestedAt).toLocaleString("pt-BR") : "Não informado"}</dd></div></dl></article><article className="panel profile-stores"><h2>Lojas/unidades com acesso</h2>{user.accountType === "admin" ? <p className="profile-all-stores">Administrador: acesso a todas as lojas.</p> : allowedStores.length ? <div className="profile-store-list">{allowedStores.map((item) => <div key={item.store}><strong>{item.store}</strong><small>Código {item.storeCode || "—"}</small></div>)}</div> : <p className="muted">Nenhuma loja vinculada.</p>}</article></section></>;
}


export default function Home() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [recurrenceRecords, setRecurrenceRecords] = useState<OrderRecord[]>([]);
  const [recurrenceLoading, setRecurrenceLoading] = useState(false);
  const [recurrenceError, setRecurrenceError] = useState("");
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState("");
  const [importHistory, setImportHistory] = useState<ImportHistoryEntry[]>([]);
  const [importHistoryLoading, setImportHistoryLoading] = useState(false);
  const [importHistoryError, setImportHistoryError] = useState("");
  const [importHistoryWarning, setImportHistoryWarning] = useState("");
  const [error, setError] = useState("");
  const [sourceWarning, setSourceWarning] = useState("");
  // X-Data-Source (rota /api/dashboard): avisa quando o banco está configurado mas os dados vieram dos arquivos antigos.
  const watchDataSource = (response: Response) => {
    const origin = response.headers.get("x-data-source");
    setSourceWarning(origin === "file-fallback" ? "Atenção: o banco de dados está indisponível e estes são dados antigos de reserva. Avise o administrador (diagnóstico em /api/health)." : origin === "file-empty" ? "O banco de dados ainda está vazio: use Atualizar dados para importar a planilha e gravar a versão atual." : "");
  };
  const [refreshing, setRefreshing] = useState(false);
  const [view, setView] = useState("overview");
  const [menuOpen, setMenuOpen] = useState(false);
  const [portalMenusOpen, setPortalMenusOpen] = useState(false);
  const [portalType, setPortalType] = useState("address");
  const [portalState, setPortalState] = useState("");
  const [portalSection, setPortalSection] = useState("orders");
  const [store, setStore] = useState<string[]>([]);
  const [cycle, setCycle] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [indicatorFilter, setIndicatorFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [activeIndicator, setActiveIndicator] = useState("");
  const [activeStore, setActiveStore] = useState("");
  const [currentUser, setCurrentUser] = useState<AccessUser | null>(null);
  useEffect(() => {
    if (currentUser && currentUser.accountType !== "admin" && ["performance", "recurrence", "quality", "cadastro", "settings", "audit", "history"].includes(view)) setView("overview");
  }, [currentUser, view]);
  const [authError, setAuthError] = useState("");
  const [authReady, setAuthReady] = useState(false);
  const sessionRevision = useRef(0);
  const sessionTransition = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const auditSessionId = useRef<string | null>(null);
  const auditSessionStartedAt = useRef<number | null>(null);
  const auditView = useRef<string | null>(null);
  const auditViewStartedAt = useRef<number | null>(null);
  const [overviewRotation, setOverviewRotation] = useState(0);
  const [rotationPulse, setRotationPulse] = useState(false);
  const refreshWorkbookInput = useRef<HTMLInputElement>(null);
  const lastOverviewInteraction = useRef(Date.now());

  const sendAuditEvent = useCallback((action: string, metadata: Record<string, unknown> = {}, keepalive = false, durationSeconds?: number) => {
    if (!currentUser) return;
    void fetch("/api/audit", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", keepalive, body: JSON.stringify({ action, ...metadata, sessionId: auditSessionId.current, durationSeconds: durationSeconds ?? (auditSessionStartedAt.current ? (Date.now() - auditSessionStartedAt.current) / 1000 : undefined) }) }).catch(() => {});
  }, [currentUser?.id]);

  const closeAuditView = useCallback((keepalive = false) => {
    if (!auditView.current) return;
    const view = auditView.current;
    const duration = auditViewStartedAt.current ? Math.max(0, (Date.now() - auditViewStartedAt.current) / 1000) : 0;
    sendAuditEvent("view-close", { view }, keepalive, duration);
    auditView.current = null;
    auditViewStartedAt.current = null;
  }, [sendAuditEvent]);

  useEffect(() => {
    if (!currentUser) return;
    auditSessionId.current = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    auditSessionStartedAt.current = Date.now();
    sendAuditEvent("session-start");
    const end = () => { closeAuditView(true); sendAuditEvent("session-end", {}, true); };
    window.addEventListener("beforeunload", end);
    return () => { window.removeEventListener("beforeunload", end); closeAuditView(); sendAuditEvent("session-end"); auditSessionId.current = null; auditSessionStartedAt.current = null; };
  }, [currentUser?.id, sendAuditEvent, closeAuditView]);

  useEffect(() => {
    if (!currentUser || !auditSessionId.current) return;
    const readableView = auditViewLabel(view, activeIndicator, data?.filters.indicators || []);
    if (auditView.current === readableView) return;
    closeAuditView();
    auditView.current = readableView;
    auditViewStartedAt.current = Date.now();
    sendAuditEvent("view-open", { view: readableView });
  }, [view, activeIndicator, data?.filters.indicators, currentUser?.id, sendAuditEvent, closeAuditView]);

  useEffect(() => {
    if (view !== "overview") return;
    const markInteraction = () => { lastOverviewInteraction.current = Date.now(); };
    const events = ["pointerdown", "keydown", "scroll", "touchstart"] as const;
    events.forEach((event) => window.addEventListener(event, markInteraction, { passive: true }));
    const timer = window.setInterval(() => {
      if (Date.now() - lastOverviewInteraction.current < 10000) return;
      setOverviewRotation((current) => current + 1);
      setRotationPulse(true);
      window.setTimeout(() => setRotationPulse(false), 650);
      lastOverviewInteraction.current = Date.now();
    }, 1000);
    return () => { window.clearInterval(timer); events.forEach((event) => window.removeEventListener(event, markInteraction)); };
  }, [view]);

  const refreshSession = useCallback(async () => {
    if (sessionTransition.current) return;
    const revision = ++sessionRevision.current;
    try {
      const body = await authRequest<{ user: AccessUser | null }>();
      if (revision !== sessionRevision.current) return;
      setCurrentUser(body.user);
      setAuthError("");
    } catch (caught) {
      if (revision !== sessionRevision.current) return;
      setCurrentUser(null);
      setAuthError(caught instanceof Error ? caught.message : "Não foi possível verificar o acesso.");
    } finally { if (revision === sessionRevision.current) setAuthReady(true); }
  }, []);
  const acceptSession = useCallback((user: AccessUser) => {
    ++sessionRevision.current;
    setCurrentUser(user); setAuthError(""); setView("overview");
  }, []);
  useEffect(() => { void refreshSession(); }, [refreshSession]);
  useEffect(() => {
    if (!currentUser) return;
    const recheck = () => { if (document.visibilityState === "visible") void refreshSession(); };
    const interval = window.setInterval(recheck, 30000);
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => { window.clearInterval(interval); window.removeEventListener("focus", recheck); document.removeEventListener("visibilitychange", recheck); };
  }, [currentUser?.id, refreshSession]);
  const logout = async () => {
    if (sessionTransition.current) return;
    sessionTransition.current = true;
    setSigningOut(true);
    const revision = ++sessionRevision.current;
    try {
      sendAuditEvent("session-end", {}, true);
      await authRequest({ action: "logout" });
      if (revision !== sessionRevision.current) return;
      setCurrentUser(null); setData(null); setRecurrenceRecords([]); setView("overview"); setAuthError("");
    } catch (caught) {
      if (revision !== sessionRevision.current) return;
      setAuthError(caught instanceof Error ? caught.message : "Não foi possível sair. Tente novamente.");
    } finally { sessionTransition.current = false; setSigningOut(false); }
  };

  const load = useCallback(async (manual = false) => {
    setRefreshing(true); setError("");
    try {
      const response = await fetch(`${API}/api/${manual ? "refresh" : "dashboard"}`, { method: manual ? "POST" : "GET", cache: "no-store" });
      const body = (await response.json()) as DashboardData & { error?: string };
      if (manual && !API && response.status === 400 && body.error?.includes("planilha-base")) {
        refreshWorkbookInput.current?.click();
        return;
      }
      if (!response.ok) throw new Error(body.error || "Não foi possível carregar os dados.");
      watchDataSource(response);
      setData(body);
      setRecurrenceRecords([]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Falha ao carregar a API local.");
    } finally { setRefreshing(false); }
  }, []);

  const loadAudit = useCallback(async () => {
    if (currentUser?.accountType !== "admin") return;
    setAuditLoading(true); setAuditError("");
    try {
      const response = await fetch("/api/audit?limit=200", { cache: "no-store" });
      const body = await response.json() as { events?: AuditEvent[]; error?: string };
      if (!response.ok) throw new Error(body.error || "Não foi possível carregar a auditoria.");
      setAuditEvents(Array.isArray(body.events) ? body.events : []);
    } catch (caught) { setAuditError(caught instanceof Error ? caught.message : "Falha ao carregar a auditoria."); }
    finally { setAuditLoading(false); }
  }, [currentUser?.accountType]);

  const loadImportHistory = useCallback(async () => {
    if (currentUser?.accountType !== "admin") return;
    setImportHistoryLoading(true); setImportHistoryError(""); setImportHistoryWarning("");
    try {
      const response = await fetch("/api/import-history?limit=1000", { cache: "no-store" });
      const body = await response.json() as { imports?: ImportHistoryEntry[]; warning?: string; error?: string };
      if (!response.ok) throw new Error(body.error || "Não foi possível carregar o histórico de importações.");
      setImportHistory(Array.isArray(body.imports) ? body.imports : []);
      setImportHistoryWarning(body.warning || "");
    } catch (caught) {
      setImportHistoryError(caught instanceof Error ? caught.message : "Falha ao carregar o histórico de importações.");
    } finally { setImportHistoryLoading(false); }
  }, [currentUser?.accountType]);

  const uploadWorkbook = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setRefreshing(true); setError("");
    try {
      const form = new FormData();
      form.set("workbook", file);
      const upload = await fetch("/api/refresh", { method: "POST", body: form, cache: "no-store" });
      const uploadBody = await upload.json().catch(() => ({})) as { error?: string };
      if (!upload.ok) throw new Error(uploadBody.error || "Não foi possível atualizar a planilha.");
      const response = await fetch("/api/dashboard", { cache: "no-store" });
      const body = await response.json() as DashboardData & { error?: string };
      if (!response.ok) throw new Error(body.error || "Planilha atualizada, mas não foi possível recarregar os indicadores.");
      watchDataSource(response);
      setData(body);
      setRecurrenceRecords([]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Falha ao atualizar a planilha.");
    } finally {
      setRefreshing(false);
      event.target.value = "";
    }
  };

  useEffect(() => {
    // A leitura inicial sincroniza a interface com a API local do Excel.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (currentUser && !currentUser.mustChangePassword) void load();
  }, [load, currentUser?.id, currentUser?.mustChangePassword]);

  useEffect(() => {
    const refreshDashboard = () => {
      if (currentUser && !currentUser.mustChangePassword) void load();
    };
    window.addEventListener("sfera-dashboard-refresh", refreshDashboard);
    return () => window.removeEventListener("sfera-dashboard-refresh", refreshDashboard);
  }, [load, currentUser?.id, currentUser?.mustChangePassword]);

  useEffect(() => {
    if (!currentUser || currentUser.mustChangePassword) return;
    const saoPauloDate = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    let checkedDate = saoPauloDate();
    const checkDate = () => {
      const currentDate = saoPauloDate();
      if (currentDate === checkedDate) return;
      checkedDate = currentDate;
      if (document.visibilityState === "visible") void load(false);
    };
    const timer = window.setInterval(checkDate, 60_000);
    window.addEventListener("focus", checkDate);
    document.addEventListener("visibilitychange", checkDate);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", checkDate); document.removeEventListener("visibilitychange", checkDate); };
  }, [currentUser?.id, currentUser?.mustChangePassword, load]);

  useEffect(() => {
    if (view !== "recurrence" || !data || recurrenceRecords.length) return;
    let cancelled = false;
    setRecurrenceLoading(true);
    setRecurrenceError("");
    fetch(`${API}/api/orders/records`, { cache: "no-store" })
      .then(async (response) => {
        const body = (await response.json()) as { error?: string; records?: OrderRecord[] };
        if (!response.ok) throw new Error(body.error || "Não foi possível carregar os pedidos detalhados.");
        if (!cancelled) setRecurrenceRecords(Array.isArray(body.records) ? body.records : []);
      })
      .catch((caught) => { if (!cancelled) setRecurrenceError(caught instanceof Error ? caught.message : "Falha ao carregar os pedidos detalhados."); })
      .finally(() => { if (!cancelled) setRecurrenceLoading(false); });
    return () => { cancelled = true; };
  }, [view, data, recurrenceRecords.length]);

  useEffect(() => { if (view === "audit") void loadAudit(); }, [view, loadAudit]);
  useEffect(() => { if (view === "history") void loadImportHistory(); }, [view, loadImportHistory]);

  const workingData = useMemo(() => {
    if (!data) return null;
    const allStoreEntries = data.stores.map(({ store: name, storeCode }) => ({ store: name, storeCode }));
    const storeEntries = (store.length ? data.stores.filter((item) => store.includes(item.store)) : data.stores)
      .map(({ store: name, storeCode }) => ({ store: name, storeCode }));
    const indicators = Object.fromEntries(Object.values(data.indicators).map((item) => {
      const recomputed = recomputeIndicator(item, store, cycle, startDate, endDate, allStoreEntries);
      return [recomputed.id, recomputed];
    }));
    const stores = storeEntries.map(({ store: name, storeCode }) => ({
      store: name, storeCode,
      indicators: Object.fromEntries(Object.values(indicators).map((item) => [
        item.id,
        item.ranking.find((row) => row.store === name) || { value: null, target: item.current.target, status: "unknown" as StatusKey, count: 0 },
      ])),
    }));
  const alerts = Object.values(indicators).flatMap((item) => item.ranking
      .filter((row) => row.status === "bad")
      .map((row) => ({ ...row, indicator: item.id })));
    return { ...data, indicators, stores, alerts };
  }, [data, store, cycle, startDate, endDate]);

  const filteredIndicators = useMemo(() => {
    if (!workingData) return [];
    return Object.values(workingData.indicators).filter((item) => !EXCLUSIVE_INDICATORS.has(item.id)).filter((item) => !indicatorFilter || item.id === indicatorFilter);
  }, [workingData, indicatorFilter]);
  const isMaturityPending = (id: string) => isCycleMaturityPending(id, cycle, startDate, endDate, workingData?.indicators[id]?.ranking.map((row) => row.storeCode) || []);
  const hidesMetaForMaturity = (id: string) => isMetaStatusHiddenByMaturity(id) && isMaturityPending(id);
  const hideMetaForIndicator = (indicator: Indicator) => hideMetaStatus || hidesMetaForMaturity(indicator.id);
  const attentionEntries = useMemo<StoreAttentionEntry[]>(() => {
    if (!workingData) return [];
    return workingData.stores.map((storeEntry) => {
      const issues = filteredIndicators.flatMap((indicator) => {
        const position = storePlacementPosition(indicator, storeEntry.store);
        if (!position || position.rank <= 7) return [];
        const recordsByCycle = new Map<string, RecordItem[]>();
        indicator.records.filter((row) => row.store === storeEntry.store).forEach((row) => {
          const cycleName = cycleForRecord(row) || "Sem ciclo";
          recordsByCycle.set(cycleName, [...(recordsByCycle.get(cycleName) || []), row]);
        });
        const cycles = [...recordsByCycle.entries()].filter(([cycleName]) => cycleName === "Sem ciclo" || !isMetaStatusHiddenByMaturity(indicator.id) || !isCycleMaturityPending(indicator.id, cycleName, startDate, endDate, indicator.ranking.map((row) => row.storeCode))).map(([cycleName, rows]) => ({
          cycle: cycleName,
          result: aggregateRows(rows, indicator),
        })).sort((a, b) => {
          const aCycle = Number(a.cycle); const bCycle = Number(b.cycle);
          return Number.isFinite(aCycle) && Number.isFinite(bCycle) ? aCycle - bCycle : a.cycle.localeCompare(b.cycle, "pt-BR");
        });
        return [{ indicator, rank: position.rank, total: position.total, bottomRank: position.bottomRank, cycles }];
      }).sort((a, b) => b.rank - a.rank || a.indicator.label.localeCompare(b.indicator.label, "pt-BR"));
      return { store: storeEntry.store, storeCode: storeEntry.storeCode, issues };
    }).filter((entry) => entry.issues.length > 0)
      .sort((a, b) => b.issues.length - a.issues.length
        || (b.issues[0]?.rank || 0) - (a.issues[0]?.rank || 0)
        || a.store.localeCompare(b.store, "pt-BR"));
  }, [workingData, filteredIndicators]);
  const attentionPeriod = cycle ? `Ciclo ${cycle}` : startDate || endDate
    ? `${formatDay(startDate) || "início do período"} a ${formatDay(endDate) || "fim do período"}`
    : "todos os ciclos disponíveis";
  const presentationData = useMemo(() => workingData ? {
    ...workingData,
    filters: { ...workingData.filters, indicators: workingData.filters.indicators.filter((item) => !EXCLUSIVE_INDICATORS.has(item.id)).filter((item) => !indicatorFilter || item.id === indicatorFilter) },
  } : null, [workingData, indicatorFilter]);

  const openIndicator = (id: string) => { setActiveIndicator(id); setView("indicator"); setMenuOpen(false); };
  const openNextStepIndicator = (id: string, storeName: string) => { setStore([storeName]); setActiveIndicator(id); setView("indicator"); setMenuOpen(false); };
  const openStore = (name: string) => { setActiveStore(name); setView("store"); setMenuOpen(false); };
  const chosen = workingData?.indicators[activeIndicator] || filteredIndicators[0];
  const storeRow = workingData?.stores.find((item) => item.store === activeStore);
  const hideMetaStatus = cyclesInAnalysisRange(cycle, startDate, endDate) >= 2;
  const chosenHideMetaStatus = chosen ? hideMetaForIndicator(chosen) : hideMetaStatus;
  const chosenCombinedCount = Boolean(chosen && COUNT_INDICATORS.has(chosen.id) && store.length !== 1);
  const hideFilterStatus = hideMetaStatus || Boolean(indicatorFilter && hidesMetaForMaturity(indicatorFilter));
  useEffect(() => {
    if (hideFilterStatus && statusFilter) setStatusFilter("");
  }, [hideFilterStatus, statusFilter]);
  const currentStatuses = workingData ? Object.entries(workingData.indicators).filter(([id]) => !EXCLUSIVE_INDICATORS.has(id) && !hidesMetaForMaturity(id)).map(([, item]) => item.current.status) : [];
  const good = currentStatuses.filter((item) => item === "good").length;
  const bad = currentStatuses.filter((item) => item === "bad").length;
  const exclusiveQualityTerms = ["saldo de pedidos", "retirada cancelados", "entrega cancelados"];
  const isExclusiveQualityLabel = (value: string | null | undefined) => exclusiveQualityTerms.some((term) => normalizeText(value).includes(normalizeText(term)));
  const visibleQualityIssues = (data?.quality.issues || []).filter((item) => !EXCLUSIVE_INDICATORS.has(item.indicator || "") && !isExclusiveQualityLabel(item.indicator) && !isExclusiveQualityLabel(item.sourceSheet) && !isExclusiveQualityLabel(item.message) && !isExclusiveQualityLabel(item.impact) && !isExclusiveQualityLabel(item.resolution));
  const visibleQualitySheets = (data?.quality.workbookSheets || []).filter((sheet) => !isExclusiveQualityLabel(sheet));
  const visibleQualitySummary = visibleQualityIssues.reduce<Record<string, number>>((summary, item) => ({ ...summary, [item.severity]: (summary[item.severity] || 0) + 1 }), {});
  const rotationEntries = useMemo(() => {
    if (!workingData) return [] as Array<{ kind: "store-summary"; store: DashboardData["stores"][number] }>;
    const entries: Array<{ kind: "store-summary"; store: DashboardData["stores"][number] }> = [];
    for (const storeRow of workingData.stores) entries.push({ kind: "store-summary", store: storeRow });
    return entries;
  }, [workingData]);
  const rotationTotal = rotationEntries.length;
  const rotationPosition = rotationTotal ? overviewRotation % rotationTotal : 0;
  const rotationEntry = rotationEntries[rotationPosition];
  const evolutionIndicators = filteredIndicators;
  const evolutionPosition = evolutionIndicators.length ? overviewRotation % evolutionIndicators.length : 0;
  const evolutionIndicator = evolutionIndicators[evolutionPosition] || null;
    const nav = [
    ["overview", "Visão Geral", LayoutDashboard], ["next-steps", "Próximos passos", ListChecks], ["backlog", "Portal de Pedidos", FileSpreadsheet], ["receiving", "Recebimento", ClipboardList], ["stores", "360° Por Loja", Store],
    ["ranking", "Ranking", Trophy], ["performance", "Pedidos", CircleGauge], ["recurrence", "Recorrência", Users],
    ["quality", "Qualidade dos dados", Database], ["cadastro", "Usuários", Users], ["profile", "Meu perfil", UserCircle], ["settings", "Configurações", Settings], ["audit", "Auditoria", ClipboardList], ["history", "Histórico", History],
  ] as const;
    const restrictedViews = new Set(["performance", "recurrence", "quality", "cadastro", "settings", "audit", "history"]);
  const selectPortalMenu = (kind: "view" | "type" | "state", value: string) => {
    if (kind === "view") setPortalSection(value);
    if (kind === "type") setPortalType(value);
    if (kind === "state") setPortalState(value);
    window.dispatchEvent(new CustomEvent("sfera-backlog-navigate", { detail: { kind, value } }));
    setView("backlog");
    setMenuOpen(false);
  };

  if (!authReady) return <main className="fatal"><RefreshCw className="spin" size={36} /><h1>Preparando acesso</h1></main>;
  if (authError && !currentUser) return <main className="fatal"><h1>Não foi possível verificar o acesso</h1><p>{authError}</p><button onClick={() => void refreshSession()}>Tentar novamente</button></main>;
  if (!currentUser) return <AuthScreen onLogin={acceptSession} />;
  if (currentUser.mustChangePassword) return <PasswordChangeScreen user={currentUser} onComplete={acceptSession} onLogout={logout} sessionError={authError} />;
  if (!data && error) return <main className="fatal"><Database size={42} /><h1>Fonte de dados indisponível</h1><p>{error}</p><code>{API}</code><button onClick={() => load()}>Tentar novamente</button></main>;
  if (!data || !workingData) return <main className="fatal"><RefreshCw className="spin" size={36} /><h1>Preparando a operação</h1><p>Lendo e normalizando as 11 abas do Excel.</p></main>;

  return (
    <div className="app-shell">
      <aside className={`sidebar ${menuOpen ? "open" : ""}`}>
        <div className="brand"><img className="sidebar-logo" src="/dashboard-mark-transparent.png" alt="Sfera Operações" /><div><small>Performance de lojas</small></div><button className="close-menu" onClick={() => setMenuOpen(false)}><X /></button></div>
        <nav>{nav.filter(([id]) => currentUser.accountType === "admin" || !restrictedViews.has(id)).map(([id, label, Icon]) => id === "backlog" ? <div className={`portal-nav-group${view === "backlog" ? " selected" : ""}`} key={id}>
          <div className="portal-nav-heading"><button className={`portal-nav-main${view === "backlog" ? " active" : ""}`} onClick={() => { setView("backlog"); setPortalSection("orders"); setPortalType("address"); setPortalState(""); setPortalMenusOpen(true); setMenuOpen(false); }}><Icon size={18} />{label}</button><button className="portal-nav-toggle" aria-label={portalMenusOpen ? "Ocultar menus do Portal de Pedidos" : "Expandir menus do Portal de Pedidos"} aria-expanded={portalMenusOpen} onClick={() => setPortalMenusOpen((open) => !open)}><ChevronRight size={16} /></button></div>
          {portalMenusOpen && <div className="portal-nav-submenus">
            <span>Tipo de pedido</span>
            {[["all", "Todos os pedidos"], ["address", "Pedidos de entrega"], ["pickup", "Retirada na Central"], ["omni", "Pedidos Omnichannel"]].map(([value, text]) => <button key={value} className={portalType === value ? "active" : ""} onClick={() => selectPortalMenu("type", value)}>{text}</button>)}
            <span>Estados</span>
            {[["", "Todos os estados"], ["RJ", "Rio de Janeiro"], ["MG", "Minas Gerais"]].map(([value, text]) => <button key={value || "all-states"} className={portalState === value ? "active" : ""} onClick={() => selectPortalMenu("state", value)}>{text}</button>)}
            <span>Operação</span>
{[["orders", "Pedidos não faturados"], ["dashboard", "Backlog diário"], ["arruamento", "Arruamento"], ["counted", "Retirada contabilizada"], ...(currentUser.accountType === "admin" ? [["messages", "Mensagens para supervisores"], ["import", "Importar planilha"]] : []), ["directory", "Lojas e responsáveis"], ["comparisons", "Comparações de backlog"], ["history", "Histórico de relatórios"]].map(([value, text]) => <button key={value} className={portalSection === value ? "active" : ""} onClick={() => selectPortalMenu("view", value)}>{text}</button>)}
          </div>}
        </div> : <button key={id} className={view === id ? "active" : ""} onClick={() => { setView(id); setMenuOpen(false); }}><Icon size={18} />{label}</button>)}</nav>
        <div className="nav-group"><span>Indicadores</span>{data.filters.indicators.map((item) => <button key={item.id} className={view === "indicator" && activeIndicator === item.id ? "active" : ""} onClick={() => openIndicator(item.id)}><BarChart3 size={16} />{item.label}</button>)}</div>
        <div className="source-mini"><Database size={16} /><div><strong>Fonte conectada</strong><small>{data.source.fileName}</small></div></div>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <button className="menu-button" onClick={() => setMenuOpen(true)}><Menu /></button>
          <div><p>Dashboard de Operações</p><span>Última atualização: {shortDate.format(new Date(data.source.modifiedAt))}</span></div><img className="topbar-logo" src="/dashboard-logo.png" alt="Sfera Operações" />
          <div className="topbar-actions">{currentUser.accountType === "admin" && <input ref={refreshWorkbookInput} type="file" accept=".xlsx,.xls,.xlsm" hidden onChange={uploadWorkbook} />}<button className="refresh" onClick={() => currentUser.accountType === "admin" ? refreshWorkbookInput.current?.click() : void load(false)} disabled={refreshing} title={currentUser.accountType === "admin" ? "Selecione a nova versão da planilha operacional" : undefined}><RefreshCw className={refreshing ? "spin" : ""} size={17} />{refreshing ? "Atualizando…" : "Atualizar dados"}</button><button className="refresh logout-button" onClick={() => void logout()} disabled={signingOut}>{signingOut ? "Saindo…" : "Sair"}</button></div>
        </header>
        {error && <p className="error-text" role="alert">{error}</p>}
        {sourceWarning && <p className="error-text" role="status">{sourceWarning}</p>}

        {view !== "history" && view !== "backlog" && view !== "receiving" && <Filters data={data} store={store} setStore={setStore} cycle={cycle} setCycle={setCycle} startDate={startDate} setStartDate={setStartDate} endDate={endDate} setEndDate={setEndDate} indicator={indicatorFilter} setIndicator={setIndicatorFilter} status={statusFilter} setStatus={setStatusFilter} hideMetaStatus={hideFilterStatus} />}

        <div className="content">
          {view === "backlog" && <BacklogPortal userId={currentUser.id} initialView={portalSection} xlsx={XLSX} isAdmin={currentUser.accountType === "admin"} />}
          {view === "receiving" && <ReceivingView onUpdated={() => void load(false)} isAdmin={currentUser.accountType === "admin"} />}
          {view === "next-steps" && <NextStepsView
            userId={currentUser.id}
            userName={currentUser.name}
            stores={workingData.stores}
            indicators={filteredIndicators}
            period={attentionPeriod}
            metaHidden={hideMetaStatus}
            pendingIndicators={filteredIndicators.filter((item) => hidesMetaForMaturity(item.id)).map((item) => item.id)}
            onOpenIndicator={openNextStepIndicator}
          />}
          {authError && <p className="auth-message access-error" role="alert">{authError}</p>}
          {view === "overview" && <>
            <section className="page-head"><div><span className="eyebrow">Visão executiva</span><h1>Visão Geral da Operação</h1><p>{hideMetaStatus ? "Resultados consolidados das lojas no período selecionado." : "O que está saudável, onde agir e quais lojas exigem atenção."}</p></div><span className="data-chip">{filteredIndicators.reduce((sum, item) => sum + item.records.length, 0).toLocaleString("pt-BR")} registros no recorte</span></section>
            {rotationEntry && <section className={`panel overview-rotation-card${rotationPulse ? " rotation-pulse" : ""}`}><div className="section-title"><div><h2>Resumo rotativo</h2><p>Visão 360° de cada loja, com todos os indicadores.</p></div><span className="rotation-timer">Troca após 10s sem interação</span></div><div className="rotation-store-card"><div className="rotation-heading"><span>Visão 360° da loja</span><strong>{rotationEntry.store.store}</strong><small>{rotationEntry.store.storeCode || "—"}</small></div><div className="rotation-store-metrics">{filteredIndicators.map((metric) => { const result = rotationEntry.store.indicators[metric.id]; return <div key={metric.id}><span>{metric.label}</span><strong><ResultValue result={result} id={metric.id} /></strong>{resultHasData(result) && <StorePlacement indicator={workingData.indicators[metric.id]} store={rotationEntry.store.store} hideMetaStatus={hideMetaForIndicator(workingData.indicators[metric.id])} />}{resultHasData(result) && !hideMetaForIndicator(workingData.indicators[metric.id]) && <Badge status={result?.status || "unknown"} informational={isInformational(metric.id)} />}</div>; })}</div></div><div className="rotation-dots" aria-label="Navegação do resumo rotativo"><button type="button" onClick={() => { lastOverviewInteraction.current = Date.now(); setOverviewRotation((rotationPosition - 1 + rotationTotal) % rotationTotal); }}>‹</button><span>{rotationPosition + 1} / {rotationTotal}</span><button type="button" onClick={() => { lastOverviewInteraction.current = Date.now(); setOverviewRotation((rotationPosition + 1) % rotationTotal); }}>›</button></div></section>}
            <section className="summary-grid">
              <article><Building2 /><span>Lojas analisadas</span><strong>{workingData.stores.length}</strong></article>
              {hideMetaStatus ? <article><BarChart3 /><span>Ciclos no período</span><strong>{cyclesInAnalysisRange(cycle, startDate, endDate)}</strong></article> : <><article><CircleGauge /><span>Indicadores dentro</span><strong>{good}</strong></article><article><AlertTriangle /><span>Indicadores fora</span><strong>{bad}</strong></article></>}
            </section>
            <section><div className="section-title"><div><h2>Indicadores principais</h2><p>Resultado do período e dos filtros selecionados.</p></div></div><div className="kpi-grid">{filteredIndicators.filter((item) => hideMetaStatus || hidesMetaForMaturity(item.id) || !statusFilter || item.current.status === statusFilter).map((item) => <KpiCard key={item.id} indicator={item} storeSelected={store.length === 1} storeName={store.length === 1 ? store[0] : undefined} hideMetaStatus={hideMetaForIndicator(item)} maturityEnd={isMaturityPending(item.id) ? indicatorMaturityEndForRange(item.id, cycle, startDate, endDate, item.ranking.map((row) => row.storeCode)) : null} onOpen={() => openIndicator(item.id)} />)}</div></section>
            <section className="two-col overview-evolution">
              <article className={`panel${rotationPulse ? " rotation-pulse" : ""}`}><div className="section-title"><div><h2>{evolutionIndicator ? trendTitle(evolutionIndicator) : "Evolução dos indicadores"}</h2><p>{evolutionIndicator ? `Valores exibidos em ${trendUnit(evolutionIndicator.id)}.` : "Nenhum indicador disponível neste recorte."}</p></div><div className="overview-chart-controls"><span className="rotation-timer">Troca após 10s</span>{evolutionIndicators.length > 1 && <div className="rotation-dots" aria-label="Navegação da evolução dos indicadores"><button type="button" aria-label="Indicador anterior" onClick={() => { lastOverviewInteraction.current = Date.now(); setOverviewRotation((current) => current - 1); }}>‹</button><span>{evolutionPosition + 1} / {evolutionIndicators.length}</span><button type="button" aria-label="Próximo indicador" onClick={() => { lastOverviewInteraction.current = Date.now(); setOverviewRotation((current) => current + 1); }}>›</button></div>}</div></div>{evolutionIndicator && <Trend key={evolutionIndicator.id} indicator={evolutionIndicator} selectedCycle={cycle} hideMetaStatus={hideMetaForIndicator(evolutionIndicator)} />}</article>
            </section>
            {currentUser.accountType === "admin" && <section className="panel"><div className="section-title"><div><h2>Mapa de performance</h2><p>Clique em uma loja para abrir a visão 360°.</p></div></div><Matrix data={presentationData || workingData} onStore={openStore} hideMetaStatus={hideMetaStatus} pendingIndicators={new Set(filteredIndicators.filter((item) => hidesMetaForMaturity(item.id)).map((item) => item.id))} /></section>}
          </>}

          {view === "indicator" && chosen && <>
            <section className="page-head"><div><span className="eyebrow">Indicador</span><h1>{chosen.label}</h1><p>{chosen.current.participates === false ? "Indicador não aplicável à loja selecionada." : chosenCombinedCount ? "Total somado das lojas no período selecionado; a meta continua sendo avaliada por loja." : chosenHideMetaStatus ? "Resultado consolidado do período selecionado." : "Meta, evolução, ranking e registros normalizados."}</p></div><div className="page-head-actions"><button className="refresh" type="button" onClick={() => exportIndicatorExcel(chosen, { cycle, startDate, endDate, stores: store, status: chosenHideMetaStatus ? "" : statusFilter }, data.source.fileName)}><Download size={16} />Exportar Excel</button>{!chosenHideMetaStatus && !chosenCombinedCount && chosen.current.participates !== false && (!isWithdrawal(chosen.id) || store.length > 0) && <Badge status={chosen.current.status} informational={isInformational(chosen.id)} />}</div></section>
            {chosen.current.participates === false
              ? <section className="summary-grid"><article><span>Participação</span><strong>Não participa</strong></article></section>
              : <section className={`summary-grid ${chosenHideMetaStatus || chosenCombinedCount ? "" : "three"}`}><article><span>{chosenHideMetaStatus ? "Resultado do período" : chosenCombinedCount ? store.length > 1 ? "Total das lojas selecionadas" : "Resultado geral" : isWithdrawal(chosen.id) ? "Situação" : "Resultado geral"}</span><strong>{!resultHasData(chosen.current) ? <ResultValue result={chosen.current} id={chosen.id} /> : chosenCombinedCount ? <><ResultValue result={chosen.current} id={chosen.id} /> {countUnit(chosen.id)}</> : isWithdrawal(chosen.id) && !chosenHideMetaStatus ? store.length === 1 ? <><ResultValue result={chosen.current} id={chosen.id} /> pedidos em atraso</> : "\u00a0" : <ResultValue result={chosen.current} id={chosen.id} />}</strong></article>{!chosenHideMetaStatus && !chosenCombinedCount && <><article><span>Meta</span><strong>{isInformational(chosen.id) ? "Apenas visualização" : formatTarget(chosen.id, chosen.current.target)}</strong></article><article><span>{isWithdrawal(chosen.id) ? "Apuração" : "Diferença"}</span><strong>{!resultHasData(chosen.current) ? "Sem Resultado" : isWithdrawal(chosen.id) ? chosen.label : isInformational(chosen.id) ? "Não se aplica" : deltaText(chosen.current.value, chosen.current.target, chosen.direction, chosen.id)}</strong></article></>}</section>}
              {chosen.current.participates === false
                ? <section className="panel no-indicator-data" role="status"><strong>{store.length ? `${store.join(", ")} não participa deste indicador.` : "A loja não participa deste indicador."}</strong><p>Este indicador e sua meta não se aplicam a esta loja.</p></section>
                : !resultHasData(chosen.current)
               ? <section className="panel no-indicator-data" role="status"><strong>Sem Resultado de {chosen.label} {cycle ? `no ciclo ${cycle}` : "no período selecionado"}.</strong><p>Não há informação desse indicador para as lojas e datas selecionadas.</p></section>
               : isWithdrawal(chosen.id)
                   ? <><section className="panel"><h2>{chosen.label}</h2><RankingSummary indicator={chosen} cycle={cycle} startDate={startDate} endDate={endDate} /><IndicatorDetailTable indicator={chosen} onStore={openStore} currentUser={currentUser} cycle={cycle} hideMetaStatus={chosenHideMetaStatus} /></section><StoreComparisonChart indicator={chosen} currentUser={currentUser} hideMetaStatus={chosenHideMetaStatus} /><section className="panel"><h2>{trendTitle(chosen)}</h2><Trend indicator={chosen} selectedCycle={cycle} hideMetaStatus={chosenHideMetaStatus} /></section></>
                : chosen.id === "medallia"
                   ? <><section className="panel medallia-list-panel"><h2>{chosen.label}</h2><RankingSummary indicator={chosen} cycle={cycle} startDate={startDate} endDate={endDate} multiCycle={chosenHideMetaStatus} /><MedalliaTable indicator={chosen} hideMetaStatus={chosenHideMetaStatus} /></section><StoreComparisonChart indicator={chosen} currentUser={currentUser} hideMetaStatus={chosenHideMetaStatus} /><section className="panel"><h2>{trendTitle(chosen)}</h2><Trend indicator={chosen} selectedCycle={cycle} hideMetaStatus={chosenHideMetaStatus} /></section></>
                   : <><section className="panel"><h2>{chosen.label}</h2><RankingSummary indicator={chosen} cycle={cycle} startDate={startDate} endDate={endDate} />{DETAILED_INDICATORS.has(chosen.id) ? <IndicatorDetailTable indicator={chosen} onStore={openStore} currentUser={currentUser} cycle={cycle} hideMetaStatus={chosenHideMetaStatus} /> : <Ranking indicator={chosen} onStore={openStore} showMedalliaDetails={Boolean(cycle)} hideMetaStatus={chosenHideMetaStatus} showPlacement />}</section><StoreComparisonChart indicator={chosen} currentUser={currentUser} hideMetaStatus={chosenHideMetaStatus} /><section className="panel"><h2>{trendTitle(chosen)}</h2><Trend indicator={chosen} selectedCycle={cycle} hideMetaStatus={chosenHideMetaStatus} /></section></>}
             {resultHasData(chosen.current) && chosen.id === "medallia" && !chosenHideMetaStatus && !cycle && <section className="panel"><h2>Principais reclamações</h2><div className="complaints">{chosen.records.filter((item) => item.complaints).slice(-12).map((item, index) => <button key={index} onClick={() => openStore(item.store)}><strong>{item.store} <small>{item.storeCode}</small></strong><span>{item.complaints}</span></button>)}</div></section>}
            {resultHasData(chosen.current) && chosen.id.endsWith("cancelados") && <section className="panel"><h2>Saldo Total por loja</h2><p className="muted">{chosenHideMetaStatus ? "Percentual direto da planilha no período selecionado." : "Percentual direto da planilha — abaixo de 2% é melhor."}</p><div className="chart"><ResponsiveContainer width="100%" height={360}><BarChart data={chosen.ranking.slice().reverse().map((item) => ({ ...item, valuePct: (item.value || 0) * 100 }))} layout="vertical"><CartesianGrid horizontal={false} stroke="#e7e9ed" /><XAxis type="number" unit="%" domain={[0, 100]} /><YAxis dataKey="store" type="category" width={110} tick={{ fontSize: 11 }} /><Tooltip formatter={(value) => [`${Number(value).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`, "Saldo Total"]} />{!chosenHideMetaStatus && <ReferenceLine x={2} stroke="#f59e0b" strokeDasharray="4 4" label={{ value: "Meta 2%", position: "insideTopRight", fill: "#b45309", fontSize: 11 }} />}<Bar dataKey="valuePct" fill="#3157d5" radius={[0, 5, 5, 0]} /></BarChart></ResponsiveContainer></div></section>}
          </>}

          {view === "store" && storeRow && <>
            <section className="page-head"><div><span className="eyebrow">Visão 360° da Loja</span><h1 className="store-title">{storeRow.store} <small>{storeRow.storeCode}</small></h1><p>Indicadores disponíveis no período selecionado.</p></div><button className="back" onClick={() => setView("overview")}>Voltar à visão geral</button></section>
            <div className="kpi-grid">{(presentationData || workingData).filters.indicators.map((item) => {
              const result = storeRow.indicators[item.id]; const source = workingData.indicators[item.id];
              return <button className="kpi-card" key={item.id} onClick={() => openIndicator(item.id)}><span className="kpi-label">{item.label}</span><strong><ResultValue result={result} id={item.id} /></strong>{resultHasData(result) && <StorePlacement indicator={workingData.indicators[item.id]} store={storeRow.store} hideMetaStatus={hideMetaForIndicator(workingData.indicators[item.id])} />}{resultHasData(result) && !hideMetaForIndicator(workingData.indicators[item.id]) && <><span className="kpi-meta">{isInformational(item.id) ? "Sem meta • apenas visualização" : `Meta: ${formatTarget(item.id, result?.target ?? null)}`}</span><Badge status={result?.status || "unknown"} informational={isInformational(item.id)} /></>}<ChevronRight className="kpi-arrow" size={17} />{source?.records.some((r) => r.store === storeRow.store && r.complaints) && <span className="has-note">Possui reclamações registradas</span>}</button>;
            })}</div>
          </>}

            {view === "stores" && <><section className="page-head"><div><span className="eyebrow">Lojas</span><h1>Visão 360° por loja</h1><p>Selecione uma unidade para detalhar sua operação.</p></div></section><div className="store-grid">{workingData.stores.map((item) => <button key={item.store} onClick={() => openStore(item.store)}><Store /><strong>{item.store}</strong><small className="store-code">{item.storeCode}</small><span>{hideMetaStatus ? `${Object.entries(item.indicators).filter(([id, result]) => !EXCLUSIVE_INDICATORS.has(id) && result.value != null).length} resultados no período` : `${Object.entries(item.indicators).filter(([id, result]) => !EXCLUSIVE_INDICATORS.has(id) && !hidesMetaForMaturity(id) && result.status === "bad").length} pontos de atenção`}</span><ChevronRight /></button>)}</div></>}

          {view === "ranking" && <><section className="page-head"><div><span className="eyebrow">Benchmark interno</span><h1>Ranking de Lojas</h1><p>{hideMetaStatus ? "Resultados consolidados no período selecionado." : "Melhores e piores resultados por indicador."}</p></div></section><RankingAttentionList entries={attentionEntries} period={attentionPeriod} /><div className="indicator-panels">{filteredIndicators.map((item) => <article className="panel" key={item.id}><h2>{item.label}</h2><Ranking indicator={item} onStore={openStore} hideMetaStatus={hideMetaForIndicator(item)} /></article>)}</div></>}

          {view === "performance" && <OrdersView data={data} selectedStore={store} cycle={cycle} startDate={startDate} endDate={endDate} onImported={() => load(true)} />}

          {view === "recurrence" && (
            <OrderRecurrenceView
              data={data}
              records={recurrenceRecords}
              loading={recurrenceLoading}
              error={recurrenceError}
              selectedStore={store}
              cycle={cycle}
              startDate={startDate}
              endDate={endDate}
            />
          )}

          {view === "quality" && <><section className="page-head"><div><span className="eyebrow">Governança</span><h1>Qualidade dos Dados</h1><p>Diagnóstico claro da fonte: o que está errado, onde está, impacto, correção e status.</p></div><span className="data-chip">Fonte: {data.source.fileName}</span></section><section className="summary-grid four"><article><span>Críticos</span><strong>{visibleQualitySummary.critical || 0}</strong><small>Impedem cálculo confiável</small></article><article><span>Altos</span><strong>{visibleQualitySummary.high || 0}</strong><small>Podem distorcer resultados</small></article><article><span>Médios</span><strong>{visibleQualitySummary.medium || 0}</strong><small>Exigem correção planejada</small></article><article><span>Em aberto</span><strong>{visibleQualityIssues.filter((item) => item.status !== "resolved").length}</strong><small>Problemas ainda não resolvidos</small></article></section><section className="panel quality-source"><div className="section-title"><div><h2>Origem analisada</h2><p>Abas encontradas no último processamento.</p></div><span className="table-hint">{visibleQualitySheets.length} abas</span></div><div className="quality-sheet-list">{visibleQualitySheets.map((sheet) => <span key={sheet}>{sheet}</span>)}</div></section><section className="panel quality-issues"><div className="section-title"><div><h2>Diagnóstico dos problemas</h2><p>Cada ocorrência informa o local, impacto, correção sugerida e status.</p></div><span className="table-hint">{visibleQualityIssues.length} ocorrências</span></div>{visibleQualityIssues.length ? <div className="quality-issue-list">{visibleQualityIssues.slice(0, 200).map((item, index) => <article className="quality-issue" key={`${item.code}-${item.message}-${index}`}><div className="quality-issue-head"><span className={`severity ${item.severity}`}>{item.severity}</span><span className={`quality-status ${item.status === "resolved" ? "resolved" : "open"}`}>{item.status === "resolved" ? "Resolvido" : "Em aberto"}</span><strong>{item.message}</strong></div><dl><div><dt>Problema</dt><dd>{item.code}</dd></div><div><dt>Aba / origem</dt><dd>{item.sourceSheet || (item.indicator ? data.indicators[item.indicator]?.label : "Planilha / estrutura")}</dd></div><div><dt>Impacto</dt><dd>{item.impact || "Pode afetar a confiabilidade do recorte."}</dd></div><div><dt>Como resolver</dt><dd>{item.resolution || "Verificar o registro na planilha e importar novamente."}</dd></div>{item.store && <div><dt>Loja afetada</dt><dd>{item.store}</dd></div>}</dl>{item.duplicateRecords?.length ? <div className="quality-evidence"><h4>Registros encontrados</h4><div className="table-wrap"><table><thead><tr><th>Linha</th><th>Loja</th><th>Ciclo</th><th>Data</th><th>Valor</th></tr></thead><tbody>{item.duplicateRecords.map((record, recordIndex) => <tr key={recordIndex}><td>{record.line || "—"}</td><td>{record.store || "—"}</td><td>{record.cycle || "—"}</td><td>{formatDay(record.date) || "—"}</td><td>{record.value == null ? "—" : formatValue(record.value, item.indicator)}</td></tr>)}</tbody></table></div></div> : null}</article>)}</div> : <div className="quality-empty"><strong>Nenhum problema identificado</strong><p>A última leitura não encontrou inconsistências registradas.</p></div>}</section></>}

          {view === "audit" && currentUser.accountType === "admin" && <AuditView events={auditEvents} loading={auditLoading} error={auditError} onReload={() => void loadAudit()} />}

          {view === "history" && currentUser.accountType === "admin" && <ImportHistoryView imports={importHistory} loading={importHistoryLoading} error={importHistoryError} warning={importHistoryWarning} onReload={() => void loadImportHistory()} />}

          {view === "cadastro" && currentUser.accountType === "admin" && <CadastroView stores={data.stores.map(({ store, storeCode }) => ({ store, storeCode }))} currentUser={currentUser} onSessionChange={refreshSession} />}

          {view === "profile" && <ProfileView user={currentUser} stores={data.stores.map(({ store, storeCode }) => ({ store, storeCode }))} />}

          {view === "settings" && <><section className="page-head"><div><span className="eyebrow">Configuração</span><h1>Metas e Score Operacional</h1><p>Metas operacionais aprovadas e arquitetura pronta para pesos configuráveis.</p></div></section><section className="panel settings-note"><Settings /><div><h2>Metas aplicadas</h2><p>PEC / OMNI 99%, Medallia 93%, Plataforma Logística 93%, Recebimento 100% no prazo, Arruamento 92%, Retirada até 3 pedidos, Chamados Sfera até 2 chamados e Quebra de Estoque até 1%. O Score Operacional permanece desativado até que a liderança aprove os pesos.</p></div></section></>}
        </div>
      </main>
      {menuOpen && <button aria-label="Fechar menu" className="scrim" onClick={() => setMenuOpen(false)} />}
    </div>
  );
}


