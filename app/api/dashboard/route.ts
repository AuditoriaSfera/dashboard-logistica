import { NextResponse } from "next/server";
import { authorize } from "../../../server/auth.mjs";
import fs from "node:fs";
import path from "node:path";
import { databaseConfigured, getSql, loadDashboardFromDatabase, loadMedalliaAutomaticSnapshot } from "../../../server/db.mjs";
import { applyReceivingRegisterToDashboard, listReceivingInvoices } from "../../../server/receiving.mjs";
import { applyRetiradaOverdueEvents, listRetiradaOverdueEvents, recordNewlyOverdueOrders } from "../../../server/retirada-overdue.mjs";
import { loadBacklog } from "../../../server/backlog.mjs";
import { applyArruamentoPortalToDashboard } from "../../../server/arruamento-indicator.mjs";
import { listArruamentoPortalSnapshotsIncludingSources } from "../../../server/arruamento-portal-snapshots.mjs";
import { applyMedalliaAutomaticSnapshot } from "../../../server/medallia-data.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function dataDirectory() {
  return process.env.ACCESS_DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(process.cwd(), "data");
}

function readSnapshot() {
  const storedSnapshot = path.join(dataDirectory(), "dashboard-snapshot.json");
  const bundledSnapshot = path.join(process.cwd(), "data", "dashboard-snapshot.json");
  const snapshotPath = fs.existsSync(storedSnapshot) ? storedSnapshot : bundledSnapshot;
  const ordersPath = path.join(dataDirectory(), "pedidos-cumulativos.json");
  if (!fs.existsSync(snapshotPath)) throw new Error("Snapshot de dados não encontrado no servidor.");
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  if (fs.existsSync(ordersPath)) {
    const orders = JSON.parse(fs.readFileSync(ordersPath, "utf8"));
    if (orders) {
      const summary = { ...orders };
      delete summary.records;
      snapshot.orders = summary;
    } else snapshot.orders = orders;
  }
  return snapshot;
}

const normalizeStore = (value: unknown) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
function scopeForUser(snapshot: any, user: { accountType: string; stores: string[] }) {
  if (user.accountType === "admin") return snapshot;
  const allowed = new Set((user.stores || []).map(normalizeStore));
  const inScope = (value: unknown) => allowed.has(normalizeStore(value));
  const indicators = Object.fromEntries(Object.entries(snapshot.indicators || {}).map(([id, indicator]: [string, any]) => [id, {
    ...indicator,
    records: (indicator.records || []).filter((row: any) => inScope(row.store)),
    ranking: (indicator.ranking || []).filter((row: any) => inScope(row.store)),
    trend: [],
    generalByCycle: {},
    current: { ...indicator.current, value: null, status: "unknown", count: 0 },
  }]));
  const stores = (snapshot.stores || []).filter((row: any) => inScope(row.store));
  return {
    ...snapshot,
    stores,
    indicators,
    alerts: (snapshot.alerts || []).filter((row: any) => inScope(row.store)),
    filters: { ...snapshot.filters, stores: stores.map((row: any) => row.store) },
    meta: { ...snapshot.meta, storeCount: stores.length },
    orders: null,
    quality: { issues: [], summary: {} },
  };
}

// Banco primeiro: sobrevive a deploys. Sem banco, vazio ou indisponível, usa os arquivos e AVISA a origem
// (cabeçalho X-Data-Source) para a falha do banco não ficar escondida atrás de dados antigos.
//   database      = dados do PostgreSQL
//   file          = banco não configurado (modo arquivo)
//   file-empty    = banco configurado, mas ainda sem snapshot (falta importar a planilha)
//   file-fallback = banco configurado, porém indisponível (ERRO: veja /api/health)
async function readSnapshotPreferringDatabase(): Promise<{ snapshot: unknown; source: string }> {
  if (!databaseConfigured()) return { snapshot: readSnapshot(), source: "file" };
  try {
    const fromDatabase = await loadDashboardFromDatabase(getSql());
    if (fromDatabase) return { snapshot: fromDatabase, source: "database" };
    return { snapshot: readSnapshot(), source: "file-empty" };
  } catch (error) {
    console.error("[dados] Banco indisponível, usando arquivos:", (error as { code?: string })?.code || (error as Error)?.message);
    return { snapshot: readSnapshot(), source: "file-fallback" };
  }
}

export async function GET(request: Request) {
  const access = await authorize(request);
  if (access.error) return access.error;
  try {
    const { snapshot: rawSnapshot, source } = await readSnapshotPreferringDatabase();
    const automaticMedallia = source === "database" ? await loadMedalliaAutomaticSnapshot(getSql()) : null;
    const withAutomaticMedallia = automaticMedallia ? applyMedalliaAutomaticSnapshot(rawSnapshot, automaticMedallia) : rawSnapshot;
    if (source !== "file-fallback") {
      const backlog = await loadBacklog();
      await recordNewlyOverdueOrders(backlog);
    }
    const sql = source === "database" ? getSql() : null;
    const withArruamento = sql
      ? applyArruamentoPortalToDashboard(withAutomaticMedallia, await listArruamentoPortalSnapshotsIncludingSources(sql, access.user.stores, access.user.accountType === "admin"))
      : withAutomaticMedallia;
    const withReceiving = sql ? applyReceivingRegisterToDashboard(withArruamento, await listReceivingInvoices(sql)) : withArruamento;
    const overdueEvents = source === "file-fallback" ? [] : await listRetiradaOverdueEvents();
    const snapshot = applyRetiradaOverdueEvents(withReceiving, overdueEvents);
    return NextResponse.json(scopeForUser(snapshot, access.user), { headers: { "x-data-source": source, "cache-control": "no-store" } });
  }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Falha ao carregar os dados." }, { status: 503 }); }
}

export async function POST(request: Request) {
  return GET(request);
}
