import { NextResponse } from "next/server";
import { authorize } from "../../../../server/auth.mjs";
import { databaseConfigured, getSql, logAuditEvent } from "../../../../server/db.mjs";
import { updateRetiradaOverdueIndicatorCount } from "../../../../server/retirada-overdue.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store, private", Vary: "Cookie" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });

function sameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const url = new URL(request.url);
  const allowed = new Set([url.origin]);
  if (request.headers.get("x-forwarded-proto") === "https") allowed.add(`https://${url.host}`);
  if (process.env.RAILWAY_PUBLIC_DOMAIN) {
    try {
      const publicUrl = /^https?:\/\//i.test(process.env.RAILWAY_PUBLIC_DOMAIN)
        ? process.env.RAILWAY_PUBLIC_DOMAIN
        : `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
      allowed.add(new URL(publicUrl).origin);
    } catch { /* Configuração inválida não autoriza uma origem. */ }
  }
  if (process.env.ACCESS_APP_ORIGIN) {
    try { allowed.add(new URL(process.env.ACCESS_APP_ORIGIN).origin); } catch { /* Ignora configuração inválida. */ }
  }
  return Boolean(origin && allowed.has(origin) && request.headers.get("sec-fetch-site") !== "cross-site");
}

export async function POST(request: Request) {
  const access = await authorize(request);
  if (access.error) return access.error;
  if (access.user.accountType !== "admin") return json({ error: "Somente administradores podem alterar a contagem do indicador." }, 403);
  if (!sameOrigin(request)
    || request.headers.get("x-sfera-retirada-exception") !== "update"
    || !/^application\/json(?:;|$)/i.test(request.headers.get("content-type") || "")) {
    return json({ error: "Origem da solicitação não permitida." }, 403);
  }
  if (Number(request.headers.get("content-length") || 0) > 4096) return json({ error: "Solicitação muito grande." }, 413);
  let body: any;
  try { body = await request.json(); }
  catch { return json({ error: "Envie uma solicitação válida." }, 400); }
  const eventId = String(body?.eventId ?? "").trim();
  const countsInIndicator = body?.countsInIndicator;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(eventId)
    || typeof countsInIndicator !== "boolean") {
    return json({ error: "Pedido ou opção de contagem inválida." }, 400);
  }
  try {
    const event = await updateRetiradaOverdueIndicatorCount(eventId, countsInIndicator);
    if (!event) return json({ error: "O pedido contabilizado não foi encontrado." }, 404);
    if (databaseConfigured()) {
      await logAuditEvent(getSql(), {
        actor: access.user, action: countsInIndicator ? "retirada-overdue-include" : "retirada-overdue-exclude",
        entityType: "retirada-overdue-event", entityId: eventId, request,
        metadata: { orderCode: event.orderCode, storeCode: event.storeCode, countsInIndicator, reason: event.indicatorExclusionReason },
      });
    }
    return json({ ok: true, event });
  } catch (error) {
    console.error("[retirada] Falha ao atualizar exceção:", error instanceof Error ? error.message : "erro desconhecido");
    return json({ error: "Não foi possível atualizar a contagem desse pedido." }, 503);
  }
}
