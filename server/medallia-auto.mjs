import { applyMedalliaAutomaticSnapshot, validateMedalliaPayload } from "./medallia-data.mjs";
import { databaseConfigured, ensureSchema, getSql, recordIndicatorImport } from "./db.mjs";
import { loadMedalliaOneDriveJson, medalliaOneDriveConfigured } from "./onedrive.mjs";

const TIME_ZONE = "America/Sao_Paulo";
const IMPORT_KEY = "medallia_auto";
const LOCK_ID = 6_821_173;
const MAX_JSON_BYTES = 5 * 1024 * 1024;
let schedulerStarted = false;
let running = null;

function dateParts(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
}

function localDate(date) {
  const parts = dateParts(date);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function localDateTimeToUtc({ year, month, day, hour, minute }) {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = dateParts(new Date(guess));
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    guess += target - represented;
  }
  return new Date(guess);
}

function nextCheck(now = new Date()) {
  const parts = dateParts(now);
  const minutes = parts.hour * 60 + parts.minute;
  let target = { year: parts.year, month: parts.month, day: parts.day, hour: 9, minute: 30 };
  if (minutes >= 9 * 60 + 30 && minutes < 13 * 60) {
    const nextMinute = Math.ceil((minutes + 1) / 15) * 15;
    target.hour = Math.floor(nextMinute / 60);
    target.minute = nextMinute % 60;
  } else if (minutes >= 13 * 60) {
    const tomorrow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    target = { year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1, day: tomorrow.getUTCDate(), hour: 9, minute: 30 };
  }
  return localDateTimeToUtc(target);
}

async function persistImport(incoming, source) {
  const sql = getSql();
  await ensureSchema(sql);
  return sql.begin(async (tx) => {
    const [lock] = await tx`select pg_try_advisory_xact_lock(${LOCK_ID}) as locked`;
    if (!lock?.locked) return { status: "busy" };
    const [autoRow] = await tx`select data from public.dashboard_snapshots where key = ${IMPORT_KEY} for update`;
    const [dashboardRow] = await tx`select data, source_file, source_modified_at from public.dashboard_snapshots where key = 'dashboard' for update`;
    if (!dashboardRow?.data) return { status: "missing-dashboard" };
    const previous = autoRow?.data || null;
    if (previous?.importId === incoming.importId) return { status: "duplicate" };
    if (previous?.collectedAt && new Date(previous.collectedAt).valueOf() >= new Date(incoming.collectedAt).valueOf()) return { status: "stale" };
    if (previous?.latestCycle && incoming.cycle < Number(previous.latestCycle)) return { status: "older-cycle" };

    // No primeiro sincronismo, conserva o histórico fechado vindo da base atual;
    // o ciclo do JSON e os próximos passam a ter o JSON como fonte oficial.
    const historicalRecords = previous?.records || (dashboardRow.data.indicators?.medallia?.records || [])
      .filter((row) => Number(row.cycle) < incoming.cycle);
    const records = [
      ...historicalRecords.filter((row) => Number(row.cycle) !== incoming.cycle),
      ...incoming.records,
    ];
    const nextState = {
      records,
      latestCycle: Math.max(Number(previous?.latestCycle || 0), incoming.cycle),
      importId: incoming.importId,
      collectedAt: incoming.collectedAt,
      periodStart: incoming.periodStart,
      periodEnd: incoming.periodEnd,
      fileName: source.fileName || "medallia-atual.json",
      sourceModifiedAt: source.modifiedAt || null,
      sourceFilePath: process.env.MEDALLIA_ONEDRIVE_FILE_PATH || "Automação Dashboard/medallia-atual.json",
      overall: incoming.overall,
    };
    const dashboard = applyMedalliaAutomaticSnapshot(dashboardRow.data, nextState);
    await tx`
      insert into public.dashboard_snapshots (key, data, source_file, source_modified_at)
      values (${IMPORT_KEY}, ${tx.json(nextState)}, ${nextState.fileName}, ${nextState.sourceModifiedAt})
      on conflict (key) do update set data = excluded.data, source_file = excluded.source_file,
        source_modified_at = excluded.source_modified_at, updated_at = now()`;
    await tx`
      update public.dashboard_snapshots set data = ${tx.json(dashboard)}, updated_at = now()
      where key = 'dashboard'`;
    return { status: "imported", dashboard, state: nextState };
  });
}

export async function runMedalliaAutoSync() {
  if (running) return running;
  running = (async () => {
    if (!databaseConfigured() || !medalliaOneDriveConfigured()) return { status: "not-configured" };
    const file = await loadMedalliaOneDriveJson();
    if (!file?.bytes?.length) return { status: "file-unavailable" };
    if (file.bytes.length > MAX_JSON_BYTES) throw new Error("O JSON do Medallia excede o limite de 5 MB.");
    let payload;
    try { payload = JSON.parse(file.bytes.toString("utf8")); }
    catch { throw new Error("Não foi possível interpretar medallia-atual.json."); }
    const incoming = validateMedalliaPayload(payload);
    if (localDate(new Date(incoming.collectedAt)) !== localDate(new Date())) return { status: "waiting-for-today" };
    const result = await persistImport(incoming, file);
    if (result.status === "missing-dashboard") throw new Error("O snapshot principal do dashboard ainda não existe no banco.");
    if (result.status === "imported") {
      try {
        await recordIndicatorImport(getSql(), {
          fileName: file.fileName || "medallia-atual.json",
          sourceModifiedAt: file.modifiedAt || incoming.collectedAt,
          importedBy: "Integração automática Medallia",
          note: `Atualização automática do Medallia; ciclo ${incoming.cycle}; importação ${incoming.importId}.`,
          snapshot: result.dashboard,
        });
      } catch (error) {
        console.error("[Medallia] Dados atualizados; falha ao registrar o histórico:", error?.code || error?.message || "erro desconhecido");
      }
      console.info(`[Medallia] Importação concluída: ciclo ${incoming.cycle}, ${incoming.records.length} lojas, ${incoming.overall.responses} respostas.`);
    }
    return result;
  })();
  try { return await running; }
  finally { running = null; }
}

export function startMedalliaAutoScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const execute = async () => {
    try {
      const result = await runMedalliaAutoSync();
      if (result.status === "error") console.error("[Medallia] Sincronização não concluída:", result.error);
    } catch (error) {
      console.error("[Medallia] Sincronização não concluída:", error?.code || error?.message || "erro desconhecido");
    }
    const next = nextCheck();
    const timer = setTimeout(execute, Math.max(1_000, next.valueOf() - Date.now()));
    timer.unref?.();
  };
  void execute();
}
