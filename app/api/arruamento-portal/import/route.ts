import { NextResponse } from "next/server";
import { authorize } from "../../../../server/auth.mjs";
import { databaseConfigured, getSql, logAuditEvent, saveArruamentoPortalSnapshot, saveArruamentoPortalSource } from "../../../../server/db.mjs";
import cyclePeriodsSource from "../../../../config/cycles.json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cyclePeriods = cyclePeriodsSource as Record<string, { start: string; end: string }>;
const MAX_BYTES = 50 * 1024 * 1024;
const csvCell = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
const csv = (columns: string[], rows: unknown[][]) => Buffer.from(`\ufeff${[columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}`, "utf8");

function validSnapshot(snapshot: any) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.parserVersion !== 3) return false;
  if (typeof snapshot.store !== "string" || !snapshot.store.trim() || !/^\d{5}$/.test(String(snapshot.code))) return false;
  if (!Number.isInteger(snapshot.year) || snapshot.year < 2020 || snapshot.year > 2100 || !Number.isInteger(snapshot.cycle) || snapshot.cycle < 1 || snapshot.cycle > 30) return false;
  if (!Number.isFinite(Date.parse(snapshot.importedAt)) || !Array.isArray(snapshot.rows) || !snapshot.rows.length || snapshot.rows.length > 40000 || !Number(snapshot.checks?.matchedSkus)) return false;
  const seen = new Set<string>();
  return snapshot.rows.every((row: any) => {
    const sku = String(row?.sku ?? "").trim();
    if (!sku || sku.length > 80 || seen.has(sku) || typeof row.arruado !== "boolean" || !Number.isFinite(Number(row.stock)) || !Array.isArray(row.locations)) return false;
    if (row.locations.some((location: unknown) => typeof location !== "string" || location.length > 500)) return false;
    seen.add(sku);
    return true;
  });
}

export async function POST(request: Request) {
  const access = await authorize(request);
  if (access.error) return access.error;
  if (access.user.accountType !== "admin") return NextResponse.json({ error: "Somente administradores podem importar planilhas de Arruamento." }, { status: 403 });
  if (!databaseConfigured()) return NextResponse.json({ error: "O banco online está indisponível para salvar a importação." }, { status: 503 });
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_BYTES) return NextResponse.json({ error: "O resultado excede o limite de 50 MB." }, { status: 413 });
  const raw = await request.text();
  if (!raw || Buffer.byteLength(raw, "utf8") > MAX_BYTES) return NextResponse.json({ error: "O resultado está vazio ou excede o limite de 50 MB." }, { status: 413 });
  let snapshot: any;
  try { snapshot = JSON.parse(raw); } catch { return NextResponse.json({ error: "Não foi possível ler o resultado das planilhas." }, { status: 400 }); }
  if (!validSnapshot(snapshot)) return NextResponse.json({ error: "O resultado do cruzamento não passou na validação. Confira as planilhas e tente novamente." }, { status: 422 });
  const period = String(snapshot.year) === "2026" ? cyclePeriods[String(snapshot.cycle)] : null;
  if (!period || snapshot.periodStart !== period.start || snapshot.periodEnd !== period.end) return NextResponse.json({ error: "As datas do ciclo não correspondem ao calendário oficial." }, { status: 422 });

  const sql = getSql();
  const previous = await sql`select snapshot from public.arruamento_portal_snapshots where store_code = ${String(snapshot.code)} and year = ${Number(snapshot.year)} and cycle = ${Number(snapshot.cycle)} limit 1`;
  const salesRows = snapshot.rows.map((row: any) => [row.sku, row.desc, row.category, row.curve, row.qty, row.revenue, row.stock]);
  const addressRows = snapshot.rows.map((row: any) => [row.sku, row.desc, row.category, (Array.isArray(row.locations) ? row.locations : []).join("; ")]);
  const suffix = `${snapshot.code}_C${snapshot.cycle}_${snapshot.year}`;
  await saveArruamentoPortalSnapshot(sql, snapshot);
  await saveArruamentoPortalSource(sql, { store: snapshot.store, storeCode: String(snapshot.code), year: snapshot.year, cycle: snapshot.cycle, sourceType: "addresses", fileName: `Portal_Arruamento_${suffix}_enderecos.csv`, bytes: csv(["SKU", "Produto", "Categoria", "Endereço"], addressRows) });
  await saveArruamentoPortalSource(sql, { store: snapshot.store, storeCode: String(snapshot.code), year: snapshot.year, cycle: snapshot.cycle, sourceType: "sales", fileName: `Portal_Arruamento_${suffix}_curva_abc.csv`, bytes: csv(["SKU", "Produto", "Categoria", "Curva ABC", "Quantidade vendida", "Faturamento", "Saldo"], salesRows) });
  await logAuditEvent(sql, { actor: access.user, action: "arruamento-portal-import", entityType: "arruamento-portal-snapshot", entityId: `${snapshot.code}:${snapshot.year}:${snapshot.cycle}`, request, metadata: { store: snapshot.store, storeCode: String(snapshot.code), cycle: Number(snapshot.cycle), rows: snapshot.rows.length, replaced: previous.length > 0 } });
  return NextResponse.json({ ok: true, store: snapshot.store, storeCode: String(snapshot.code), year: Number(snapshot.year), cycle: Number(snapshot.cycle), rows: snapshot.rows.length, replaced: previous.length > 0 }, { headers: { "Cache-Control": "no-store" } });
}
