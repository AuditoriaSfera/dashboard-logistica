import { NextResponse } from "next/server";
import { authorize } from "../../../../server/auth.mjs";
import { databaseConfigured, getSql } from "../../../../server/db.mjs";
import { listArruamentoPortalSnapshotsIncludingSources } from "../../../../server/arruamento-portal-snapshots.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const access = await authorize(request);
  if (access.error) return access.error;
  if (!databaseConfigured()) return NextResponse.json({ error: "O banco online ainda não está disponível." }, { status: 503 });
  const admin = access.user.accountType === "admin";
  const snapshots = await listArruamentoPortalSnapshotsIncludingSources(getSql(), access.user.stores, admin);
  const stores = [...new Map(snapshots.map((snapshot: any) => [String(snapshot.code), { code: String(snapshot.code), store: String(snapshot.store), regional: "" }])).values()];
  return NextResponse.json({ snapshots, stores, canImport: false }, { headers: { "Cache-Control": "no-store" } });
}
