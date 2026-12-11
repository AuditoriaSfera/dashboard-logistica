import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createIndicatorHistorySnapshot, createOrdersHistorySnapshot } from "./import-history.mjs";

// O driver é carregado em tempo de execução (e não importado estaticamente) de propósito: o empacotador do
// vinext usa a condição "workerd" e embutiria a variante do Cloudflare (importa cloudflare:sockets), que
// quebra no Node do Railway com ERR_UNSUPPORTED_ESM_URL_SCHEME. Não troque por `import postgres from "postgres"`.
const nodeRequire = createRequire(path.join(process.cwd(), "package.json"));
const loadPostgres = () => {
  const loaded = nodeRequire("postgres");
  return loaded.default ?? loaded;
};

// Conexão com o Postgres (Railway). Só existe quando DATABASE_URL está definida; sem ela o sistema
// continua usando arquivos locais (data/*.json), como antes.
// No Railway use a referência ${{Postgres.DATABASE_URL}} (rede interna). O pooler do Supabase (porta 6543) também funciona.
const TEXT_ARRAY = 1009;
const SNAPSHOT_KEY = "dashboard";
const ORDERS_KEY = "orders";
const BATCH = 500;

let cached = null;

export function databaseConfigured(environment = process.env) {
  return Boolean(environment.DATABASE_URL);
}

// Rede interna do Railway (*.railway.internal) aceita SSL ou não, conforme a imagem do Postgres: "prefer" tenta
// criptografar e cai para texto puro. Qualquer outro host exige SSL. DATABASE_SSL=disable|require força o modo.
function sslMode(url, environment) {
  if (environment.DATABASE_SSL === "disable") return false;
  if (environment.DATABASE_SSL === "require") return "require";
  try { if (new URL(url).hostname.endsWith(".railway.internal")) return "prefer"; } catch { /* URL inválida: o driver reclama */ }
  return "require";
}

export function getSql(environment = process.env) {
  const url = environment.DATABASE_URL;
  if (!url) return null;
  if (cached?.url === url) return cached.sql;
  if (cached) cached.sql.end({ timeout: 1 }).catch(() => {});
  const sql = loadPostgres()(url, {
    ssl: sslMode(url, environment),
    prepare: false, // exigido pelo pooler em modo transaction
    max: 5,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  });
  cached = { url, sql };
  return sql;
}

export async function closeSql() {
  if (!cached) return;
  const { sql } = cached;
  cached = null;
  await sql.end({ timeout: 5 });
}

// ───────────── Migrações automáticas ─────────────
// Todo arquivo db/migrations/NNN_*.sql roda uma única vez, em ordem, na primeira conexão (registro em
// schema_migrations). Assim um Postgres vazio (ex.: o do Railway) fica pronto sozinho, sem ninguém rodar SQL.
// Regras: o SQL deve ser idempotente e portável (sem nomes de papel do Supabase, sem prefixo de schema).
// Scripts que dependem de segredos ou de papéis específicos ficam em db/manual/ e nunca rodam automaticamente.
const MIGRATIONS_LOCK = 727002;
const RETRY_AFTER_MS = 30_000;
const schemaState = new Map(); // schema -> { promise, failedAt }

function migrationFiles() {
  const directory = path.join(process.cwd(), "db", "migrations");
  return fs.readdirSync(directory).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()
    .map((name) => ({ name, sql: fs.readFileSync(path.join(directory, name), "utf8") }));
}

async function applyMigrations(sql, schema) {
  const files = migrationFiles();
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${MIGRATIONS_LOCK})`;
    await tx.unsafe(`set local search_path to "${schema}"`);
    // "create table if not exists" já exige permissão de criação, mesmo com a tabela presente (papéis restritos falham).
    const [{ present }] = await tx`select to_regclass('schema_migrations') is not null as present`;
    if (!present) await tx.unsafe("create table schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    const applied = new Set((await tx`select name from schema_migrations`).map((row) => row.name));
    if (!applied.size) {
      // Banco criado antes deste executor (Supabase): o esquema inicial já existe, só registra.
      const [{ exists }] = await tx`select to_regclass('access_users') is not null as exists`;
      if (exists && files[0]) {
        await tx`insert into schema_migrations (name) values (${files[0].name}) on conflict do nothing`;
        applied.add(files[0].name);
      }
    }
    for (const file of files) {
      if (applied.has(file.name)) continue;
      await tx.unsafe(file.sql);
      await tx`insert into schema_migrations (name) values (${file.name})`;
      console.log(`[banco] Migração aplicada: ${file.name}`);
    }
  });
}

/** Garante o esquema atualizado (uma vez por processo). Falhas são repetidas após 30 s, sem martelar o banco. */
export function ensureSchema(sql, schema = "public") {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error("Nome de schema inválido.");
  const state = schemaState.get(schema);
  if (state && !(state.failedAt && Date.now() - state.failedAt > RETRY_AFTER_MS)) return state.promise;
  const entry = { promise: null, failedAt: 0 };
  entry.promise = applyMigrations(sql, schema).catch((error) => {
    entry.failedAt = Date.now();
    console.error("[banco] Falha ao preparar o esquema:", error?.code || error?.message);
    throw error;
  });
  schemaState.set(schema, entry);
  return entry.promise;
}

export function resetSchemaStateForTests() { schemaState.clear(); }

/** Diagnóstico sem dados sensíveis (usado por /api/health): migrações aplicadas, snapshots e planilha guardada. */
export async function databaseStatus(sql) {
  const started = Date.now();
  await ensureSchema(sql);
  const migrations = (await sql`select name from public.schema_migrations order by name`).map((row) => row.name);
  const snapshots = await sql`select key, source_file, source_modified_at, updated_at from public.dashboard_snapshots order by key`;
  const [{ records }] = await sql`select count(*)::int as records from public.order_records`;
  const [workbook] = await sql`select file_name, updated_at, octet_length(content)::int as bytes from public.source_workbooks where key = 'operations'`;
  return {
    latencyMs: Date.now() - started,
    migrations,
    snapshots: snapshots.map((row) => ({ key: row.key, sourceFile: row.source_file, sourceModifiedAt: row.source_modified_at?.toISOString?.() ?? null, updatedAt: row.updated_at?.toISOString?.() ?? null })),
    orderRecords: records,
    storedWorkbook: workbook ? { fileName: workbook.file_name, bytes: workbook.bytes, updatedAt: workbook.updated_at?.toISOString?.() ?? null } : null,
  };
}

// A single canonical workbook lets the online refresh button reread the last
// uploaded source without requiring the administrator to upload it again.
export async function saveSourceWorkbook(sql, { fileName, bytes }) {
  await ensureSchema(sql);
  await sql`
    insert into public.source_workbooks (key, file_name, content)
    values ('operations', ${fileName}, ${bytes})
    on conflict (key) do update set file_name = excluded.file_name, content = excluded.content, updated_at = now()`;
}

export async function loadSourceWorkbook(sql) {
  await ensureSchema(sql);
  const [row] = await sql`select file_name, content from public.source_workbooks where key = 'operations'`;
  return row?.content ? { fileName: row.file_name, bytes: Buffer.from(row.content) } : null;
}

const arruamentoStoreKey = (store) => String(store ?? "").trim().toLocaleLowerCase("pt-BR");

export async function saveArruamentoWorkbook(sql, { store, storeCode, cycle, fileName, bytes }) {
  await ensureSchema(sql);
  const storeKey = arruamentoStoreKey(store);
  if (!storeKey) throw new Error("Informe a loja da planilha de arruamento.");
  await sql`
    insert into public.arruamento_workbooks (store_key, store, store_code, cycle, file_name, content)
    values (${storeKey}, ${store}, ${storeCode}, ${Number(cycle) || 0}, ${fileName}, ${bytes})
    on conflict (store_key, cycle) do update set store = excluded.store, store_code = excluded.store_code,
      file_name = excluded.file_name, content = excluded.content, updated_at = now()`;
}

export async function loadArruamentoWorkbookMeta(sql, store, cycle) {
  await ensureSchema(sql);
  const storeKey = arruamentoStoreKey(store);
  const [row] = await sql`
    select store, store_code, cycle, file_name, octet_length(content)::int as bytes, updated_at
    from public.arruamento_workbooks where store_key = ${storeKey} and cycle = ${Number(cycle) || 0}`;
  return row ? { store: row.store, storeCode: row.store_code, cycle: row.cycle, fileName: row.file_name, bytes: row.bytes, updatedAt: row.updated_at?.toISOString?.() ?? null } : null;
}

export async function loadArruamentoWorkbook(sql, store, cycle) {
  await ensureSchema(sql);
  const storeKey = arruamentoStoreKey(store);
  const [row] = await sql`
    select store, store_code, cycle, file_name, content, updated_at
    from public.arruamento_workbooks where store_key = ${storeKey} and cycle = ${Number(cycle) || 0}`;
  return row?.content ? { store: row.store, storeCode: row.store_code, cycle: row.cycle, fileName: row.file_name, bytes: Buffer.from(row.content), updatedAt: row.updated_at?.toISOString?.() ?? null } : null;
}

const arruamentoSourceTypes = new Set(["addresses", "sales"]);
export async function listArruamentoPortalSources(sql, stores, admin = false) {
  await ensureSchema(sql);
  const allowedKeys = (stores || []).map(arruamentoStoreKey).filter(Boolean);
  const rows = admin
    ? await sql`select store, store_code, year, cycle, source_type, file_name, octet_length(content)::int as bytes, updated_at from public.arruamento_portal_workbooks order by store, year desc, cycle desc, source_type`
    : allowedKeys.length
      ? await sql`select store, store_code, year, cycle, source_type, file_name, octet_length(content)::int as bytes, updated_at from public.arruamento_portal_workbooks where store_key = any(${allowedKeys}) order by store, year desc, cycle desc, source_type`
      : [];
  const history = admin
    ? await sql`select store, store_code, year, cycle, source_type, file_name, bytes, imported_at from public.arruamento_portal_import_history order by imported_at desc limit 500`
    : allowedKeys.length
      ? await sql`select store, store_code, year, cycle, source_type, file_name, bytes, imported_at from public.arruamento_portal_import_history where store_key = any(${allowedKeys}) order by imported_at desc limit 500`
      : [];
  return {
    sources: rows.map((row) => ({ ...row, updatedAt: row.updated_at?.toISOString?.() ?? null, updated_at: undefined })),
    history: history.map((row) => ({ ...row, importedAt: row.imported_at?.toISOString?.() ?? null, imported_at: undefined })),
  };
}

export async function loadArruamentoPortalSource(sql, store, year, cycle, sourceType) {
  await ensureSchema(sql);
  if (!arruamentoSourceTypes.has(sourceType)) return null;
  const [row] = await sql`select store, store_code, year, cycle, source_type, file_name, content, updated_at from public.arruamento_portal_workbooks where store_key = ${arruamentoStoreKey(store)} and year = ${Number(year) || 2026} and cycle = ${Number(cycle) || 0} and source_type = ${sourceType}`;
  return row?.content ? { ...row, bytes: Buffer.from(row.content), updatedAt: row.updated_at?.toISOString?.() ?? null } : null;
}

export async function saveArruamentoPortalSource(sql, { store, storeCode, year, cycle, sourceType, fileName, bytes }) {
  await ensureSchema(sql);
  if (!arruamentoSourceTypes.has(sourceType)) throw new Error("Tipo de planilha de arruamento inválido.");
  const storeKey = arruamentoStoreKey(store);
  if (!storeKey) throw new Error("Informe a loja da planilha de arruamento.");
  await sql.begin(async (tx) => {
    const changed = await tx`insert into public.arruamento_portal_workbooks (store_key, store, store_code, year, cycle, source_type, file_name, content)
      values (${storeKey}, ${store}, ${storeCode}, ${Number(year) || 2026}, ${Number(cycle)}, ${sourceType}, ${fileName}, ${bytes})
      on conflict (store_key, year, cycle, source_type) do update set store = excluded.store, store_code = excluded.store_code,
        file_name = excluded.file_name, content = excluded.content, updated_at = now()
      where public.arruamento_portal_workbooks.content is distinct from excluded.content returning source_type`;
    if (changed.length) await tx`insert into public.arruamento_portal_import_history (store_key, store, store_code, year, cycle, source_type, file_name, bytes)
      values (${storeKey}, ${store}, ${storeCode}, ${Number(year) || 2026}, ${Number(cycle)}, ${sourceType}, ${fileName}, ${bytes.length})`;
  });
}

export async function loadArruamentoPortalSnapshot(sql, store, year, cycle) {
  await ensureSchema(sql);
  const [row] = await sql`select snapshot from public.arruamento_portal_snapshots
    where store_key = ${arruamentoStoreKey(store)} and year = ${Number(year)} and cycle = ${Number(cycle)}`;
  return row?.snapshot ?? null;
}

export async function saveArruamentoPortalSnapshot(sql, snapshot) {
  await ensureSchema(sql);
  const storeKey = arruamentoStoreKey(snapshot?.store);
  const storeCode = String(snapshot?.code ?? "");
  if (!storeKey || !/^\d{5}$/.test(storeCode)) throw new Error("Snapshot de Arruamento sem loja válida.");
  await sql`insert into public.arruamento_portal_snapshots (store_key, store, store_code, year, cycle, snapshot)
    values (${storeKey}, ${snapshot.store}, ${storeCode}, ${Number(snapshot.year)}, ${Number(snapshot.cycle)}, ${JSON.stringify(snapshot)}::jsonb)
    on conflict (store_key, year, cycle) do update set store = excluded.store, store_code = excluded.store_code,
      snapshot = excluded.snapshot, updated_at = now()
    where public.arruamento_portal_snapshots.snapshot is distinct from excluded.snapshot`;
}

export async function listArruamentoPortalSnapshots(sql, stores, admin = false) {
  await ensureSchema(sql);
  const allowedKeys = (stores || []).map(arruamentoStoreKey).filter(Boolean);
  const rows = admin
    ? await sql`select snapshot from public.arruamento_portal_snapshots order by year desc, cycle desc, store`
    : allowedKeys.length
      ? await sql`select snapshot from public.arruamento_portal_snapshots where store_key = any(${allowedKeys}) order by year desc, cycle desc, store`
      : [];
  return rows.map((row) => row.snapshot).filter(Boolean);
}

export async function deleteArruamentoPortalSources(sql, { store, year, cycle }) {
  await ensureSchema(sql);
  const storeKey = arruamentoStoreKey(store);
  if (!storeKey) throw new Error("Informe a loja da planilha de Arruamento.");
  await sql`delete from public.arruamento_portal_workbooks
    where store_key = ${storeKey} and year = ${Number(year) || 2026} and cycle = ${Number(cycle)}`;
  await sql`delete from public.arruamento_portal_snapshots
    where store_key = ${storeKey} and year = ${Number(year) || 2026} and cycle = ${Number(cycle)}`;
}

// ───────────── Acesso (usuários, sessões, tentativas de login) ─────────────

const ACCESS_LOCK = 727001;

function rowToUser(row) {
  const user = {
    id: row.id, name: row.name, email: row.email, accountType: row.account_type,
    stores: [...(row.stores || [])], status: row.status, active: row.active,
    mustChangePassword: row.must_change_password, passwordHash: row.password_hash,
  };
  if (row.phone != null) user.phone = row.phone;
  if (row.company != null) user.company = row.company;
  if (row.requested_at != null) user.requestedAt = row.requested_at;
  return user;
}

export async function loadAccessStore(tx) {
  const users = await tx`select * from public.access_users order by created_at, id`;
  const sessions = await tx`select token_hash, user_id, expires_at from public.access_sessions`;
  const attempts = await tx`select key, count, expires_at from public.access_login_attempts`;
  const [meta] = await tx`select value from public.access_meta where key = 'resetRequests'`;
  return {
    version: 2,
    users: users.map(rowToUser),
    sessions: sessions.map((row) => ({ tokenHash: row.token_hash, userId: row.user_id, expiresAt: Number(row.expires_at) })),
    loginAttempts: Object.fromEntries(attempts.map((row) => [row.key, { count: Number(row.count), expiresAt: Number(row.expires_at) }])),
    resetRequests: Array.isArray(meta?.value) ? meta.value : [],
  };
}

export async function saveAccessStore(tx, store) {
  const userIds = store.users.map((user) => user.id);
  // Remove primeiro (cascade apaga as sessões do usuário) e depois grava o estado atual.
  await tx`delete from public.access_users where not (id = any(${tx.array(userIds, TEXT_ARRAY)}))`;
  for (const user of store.users) {
    await tx`
      insert into public.access_users (id, name, email, account_type, stores, status, active, must_change_password, password_hash, phone, company, requested_at)
      values (${user.id}, ${user.name}, ${user.email}, ${user.accountType}, ${tx.array(user.stores, TEXT_ARRAY)}, ${user.status}, ${user.active}, ${user.mustChangePassword}, ${user.passwordHash}, ${user.phone ?? null}, ${user.company ?? null}, ${user.requestedAt ?? null})
      on conflict (id) do update set
        name = excluded.name, email = excluded.email, account_type = excluded.account_type, stores = excluded.stores,
        status = excluded.status, active = excluded.active, must_change_password = excluded.must_change_password,
        password_hash = excluded.password_hash, phone = excluded.phone, company = excluded.company,
        requested_at = excluded.requested_at, updated_at = now()`;
  }
  const hashes = store.sessions.map((session) => session.tokenHash);
  await tx`delete from public.access_sessions where not (token_hash = any(${tx.array(hashes, TEXT_ARRAY)}))`;
  for (const session of store.sessions) {
    await tx`
      insert into public.access_sessions (token_hash, user_id, expires_at)
      values (${session.tokenHash}, ${session.userId}, ${session.expiresAt})
      on conflict (token_hash) do update set expires_at = excluded.expires_at`;
  }
  const keys = Object.keys(store.loginAttempts);
  await tx`delete from public.access_login_attempts where not (key = any(${tx.array(keys, TEXT_ARRAY)}))`;
  for (const [key, attempt] of Object.entries(store.loginAttempts)) {
    await tx`
      insert into public.access_login_attempts (key, count, expires_at) values (${key}, ${attempt.count}, ${attempt.expiresAt})
      on conflict (key) do update set count = excluded.count, expires_at = excluded.expires_at`;
  }
  await tx`
    insert into public.access_meta (key, value) values ('resetRequests', ${tx.json(store.resetRequests || [])})
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
}

/**
 * Executa `work(tx, helpers)` numa transação com lock global do módulo de acesso (equivalente ao
 * arquivo .lock). `work` devolve { value, thrown }: um erro de negócio (ex.: login inválido) precisa
 * confirmar a transação (contadores de tentativa) e só depois ser relançado.
 */
export async function withAccessTransaction(sql, work) {
  await ensureSchema(sql);
  const outcome = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${ACCESS_LOCK})`;
    return work(tx);
  });
  if (outcome.thrown) throw outcome.thrown;
  return outcome.value;
}

// ───────────── Dados do dashboard (snapshot e pedidos) ─────────────

const withoutRecords = (orders) => (orders ? (({ records, ...summary }) => summary)(orders) : orders);

export async function saveSnapshotToDatabase(sql, { snapshot, orders }) {
  await ensureSchema(sql);
  const { orders: _ignored, ...dashboard } = snapshot;
  const sourceFile = dashboard.source?.fileName ?? null;
  const modifiedAt = dashboard.source?.modifiedAt ?? null;
  await sql`
    insert into public.dashboard_snapshots (key, data, source_file, source_modified_at)
    values (${SNAPSHOT_KEY}, ${sql.json(dashboard)}, ${sourceFile}, ${modifiedAt})
    on conflict (key) do update set data = excluded.data, source_file = excluded.source_file,
      source_modified_at = excluded.source_modified_at, updated_at = now()`;
  const summary = withoutRecords(orders ?? snapshot.orders);
  if (summary) {
    await sql`
      insert into public.dashboard_snapshots (key, data, source_file, source_modified_at)
      values (${ORDERS_KEY}, ${sql.json(summary)}, ${summary.source?.fileName ?? null}, ${summary.source?.modifiedAt ?? null})
      on conflict (key) do update set data = excluded.data, source_file = excluded.source_file,
        source_modified_at = excluded.source_modified_at, updated_at = now()`;
  }
}

export async function saveOrdersSnapshotToDatabase(sql, orders) {
  await ensureSchema(sql);
  const summary = withoutRecords(orders);
  await sql`
    insert into public.dashboard_snapshots (key, data, source_file, source_modified_at)
    values (${ORDERS_KEY}, ${sql.json(summary)}, ${summary?.source?.fileName ?? null}, ${summary?.source?.modifiedAt ?? null})
    on conflict (key) do update set data = excluded.data, source_file = excluded.source_file,
      source_modified_at = excluded.source_modified_at, updated_at = now()`;
}

const ORDER_FIELDS = ["orderCode", "reseller", "channel", "role", "city", "value", "date", "cycle", "canceled", "pickup", "items", "cancellationReason", "fiscalSituation", "resellerCategory", "store", "storeCode"];
const orderField = (record, name) => Array.isArray(record) ? record[ORDER_FIELDS.indexOf(name)] : record?.[name];
const recordKey = (record) => String(orderField(record, "orderCode") || `${orderField(record, "storeCode") || orderField(record, "store") || ""}|${orderField(record, "date") || ""}|${orderField(record, "reseller") || ""}|${orderField(record, "value") || 0}`);

export async function saveOrderRecords(sql, records) {
  await ensureSchema(sql);
  let saved = 0;
  for (let start = 0; start < records.length; start += BATCH) {
    const rows = records.slice(start, start + BATCH).map((record) => ({
      record_key: recordKey(record),
      order_code: orderField(record, "orderCode") ? String(orderField(record, "orderCode")) : null,
      reseller: String(orderField(record, "reseller") ?? ""),
      channel: String(orderField(record, "channel") ?? ""),
      role: String(orderField(record, "role") ?? ""),
      city: String(orderField(record, "city") ?? ""),
      store: orderField(record, "store") ?? null,
      store_code: orderField(record, "storeCode") ?? null,
      cycle: orderField(record, "cycle") ?? null,
      value: Number(orderField(record, "value")) || 0,
      order_date: /^\d{4}-\d{2}-\d{2}/.test(String(orderField(record, "date") ?? "")) ? String(orderField(record, "date")).slice(0, 10) : null,
      canceled: Boolean(orderField(record, "canceled")),
    }));
    // Mesma chave dentro do lote não pode aparecer duas vezes no upsert.
    const unique = [...new Map(rows.map((row) => [row.record_key, row])).values()];
    await sql`
      insert into public.order_records ${sql(unique, "record_key", "order_code", "reseller", "channel", "role", "city", "store", "store_code", "cycle", "value", "order_date", "canceled")}
      on conflict (record_key) do update set reseller = excluded.reseller, channel = excluded.channel, role = excluded.role,
        city = excluded.city, store = excluded.store, store_code = excluded.store_code, cycle = excluded.cycle,
        value = excluded.value, order_date = excluded.order_date, canceled = excluded.canceled, imported_at = now()`;
    saved += unique.length;
  }
  return saved;
}

export async function clearOrderRecords(sql) {
  await ensureSchema(sql);
  const [result] = await sql`delete from public.order_records`;
  return Number(result?.count ?? 0);
}

export async function recordIndicatorImport(sql, { fileName, sourceModifiedAt, importedBy, note, snapshot }) {
  await ensureSchema(sql);
  const [row] = await sql`
    insert into public.import_history (source_type, file_name, source_modified_at, imported_by, note, snapshot)
    values ('indicators', ${fileName}, ${sourceModifiedAt || null}, ${importedBy || null}, ${note || null}, ${sql.json(createIndicatorHistorySnapshot(snapshot))})
    returning id, imported_at`;
  return { id: String(row.id), importedAt: row.imported_at?.toISOString?.() ?? String(row.imported_at) };
}

export async function logOrderImport(sql, { fileName, recordCount, importedBy, note, snapshot, sourceModifiedAt }) {
  await ensureSchema(sql);
  const compactSnapshot = snapshot ? createOrdersHistorySnapshot(snapshot) : null;
  return sql.begin(async (tx) => {
    const [row] = await tx`
      insert into public.order_imports (file_name, record_count, imported_by, note)
      values (${fileName}, ${recordCount ?? null}, ${importedBy || null}, ${note || null})
      returning id, imported_at`;
    await tx`
      insert into public.import_history (source_type, file_name, imported_at, source_modified_at, imported_by, record_count, note, snapshot)
      values ('orders', ${fileName}, ${row.imported_at}, ${sourceModifiedAt || null}, ${importedBy || null}, ${recordCount ?? null}, ${note || null}, ${compactSnapshot ? tx.json(compactSnapshot) : null})`;
    return { id: String(row.id), importedAt: row.imported_at?.toISOString?.() ?? String(row.imported_at) };
  });
}

export async function ensureImportHistoryBaselines(sql) {
  await ensureSchema(sql);
  const existing = new Set((await sql`select source_type from public.import_history where is_baseline`).map((row) => row.source_type));
  if (existing.size === 2) return;
  const rows = await sql`
    select key, data, source_file, source_modified_at, updated_at
    from public.dashboard_snapshots where key in (${SNAPSHOT_KEY}, ${ORDERS_KEY})`;
  const dashboard = rows.find((row) => row.key === SNAPSHOT_KEY);
  const orders = rows.find((row) => row.key === ORDERS_KEY);
  if (!existing.has("indicators") && dashboard?.data) {
    const importedAt = dashboard.data.source?.uploadedAt || dashboard.updated_at?.toISOString?.() || new Date().toISOString();
    await sql`
      insert into public.import_history (source_type, file_name, imported_at, source_modified_at, note, snapshot, is_baseline)
      values ('indicators', ${dashboard.source_file || dashboard.data.source?.fileName || "Novas Premiações.xlsx"}, ${importedAt}, ${dashboard.source_modified_at || null}, 'Marco inicial: estado de indicadores disponível quando o histórico foi ativado.', ${sql.json(createIndicatorHistorySnapshot(dashboard.data))}, true)
      on conflict do nothing`;
  }
  if (!existing.has("orders") && orders?.data) {
    const importedAt = orders.data.source?.lastImportAt || orders.updated_at?.toISOString?.() || new Date().toISOString();
    await sql`
      insert into public.import_history (source_type, file_name, imported_at, source_modified_at, note, snapshot, is_baseline)
      values ('orders', ${orders.source_file || orders.data.source?.fileName || "ConsultaPedidos.xlsx"}, ${importedAt}, ${orders.source_modified_at || null}, 'Marco inicial: estado de pedidos disponível quando o histórico foi ativado; diferenças anteriores não são reconstruídas.', ${sql.json(createOrdersHistorySnapshot(orders.data))}, true)
      on conflict do nothing`;
  }
}

export async function loadImportHistory(sql, limit = 1000) {
  await ensureImportHistoryBaselines(sql);
  const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 1000));
  const rows = await sql`
    select id, source_type, file_name, imported_at, source_modified_at, imported_by, record_count, note, snapshot, is_baseline
    from public.import_history where source_type = 'indicators' order by imported_at desc, id desc limit ${safeLimit}`;
  return rows.map((row) => ({
    id: String(row.id), sourceType: row.source_type, fileName: row.file_name,
    importedAt: row.imported_at?.toISOString?.() ?? String(row.imported_at),
    sourceModifiedAt: row.source_modified_at?.toISOString?.() ?? null,
    importedBy: row.imported_by ?? null, recordCount: row.record_count == null ? null : Number(row.record_count),
    note: row.note ?? null, snapshot: row.snapshot ?? null, isBaseline: Boolean(row.is_baseline),
  }));
}

/** @param {{ actor?: object, action: string, entityType?: string | null, entityId?: string | null, metadata?: object, request?: Request | null }} input */
export async function logAuditEvent(sql, { actor, action, entityType, entityId, metadata, request }) {
  await ensureSchema(sql);
  const actorUser = actor || {};
  const ipAddress = request?.headers?.get("x-forwarded-for")?.split(",")[0]?.trim() || request?.headers?.get("x-real-ip") || null;
  const userAgent = request?.headers?.get("user-agent") || null;
  await sql`
    insert into public.audit_events
      (actor_user_id, actor_name, actor_email, action, entity_type, entity_id, metadata, ip_address, user_agent)
    values
      (${actorUser.id || null}, ${actorUser.name || null}, ${actorUser.email || null}, ${action}, ${entityType || null}, ${entityId || null}, ${sql.json(metadata || {})}, ${ipAddress}, ${userAgent})`;
}

export async function loadAuditEvents(sql, limit = 200) {
  await ensureSchema(sql);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 200));
  const rows = await sql`
    select id, created_at, actor_user_id, actor_name, actor_email, action, entity_type, entity_id, metadata
    from public.audit_events order by created_at desc limit ${safeLimit}`;
  return rows.map((row) => ({
    id: String(row.id), createdAt: row.created_at?.toISOString?.() ?? String(row.created_at),
    actorUserId: row.actor_user_id, actorName: row.actor_name, actorEmail: row.actor_email,
    action: row.action, entityType: row.entity_type, entityId: row.entity_id,
    metadata: row.metadata || {},
  }));
}

export async function loadLatestLoginEvents(sql) {
  await ensureSchema(sql);
  const rows = await sql`
    select * from (
      select distinct on (actor_user_id)
        id, created_at, actor_user_id, actor_name, actor_email, action, entity_type, entity_id, metadata
      from public.audit_events
      where action = 'session-start' and actor_user_id is not null
      order by actor_user_id, created_at desc
    ) latest
    order by created_at desc`;
  return rows.map((row) => ({
    id: String(row.id), createdAt: row.created_at?.toISOString?.() ?? String(row.created_at),
    actorUserId: row.actor_user_id, actorName: row.actor_name, actorEmail: row.actor_email,
    action: row.action, entityType: row.entity_type, entityId: row.entity_id,
    metadata: row.metadata || {},
  }));
}

/** Grava o resultado completo de um refresh/importação (snapshot + resumo + registros detalhados). */
export async function syncDashboardToDatabase(sql, snapshot) {
  await saveSnapshotToDatabase(sql, { snapshot, orders: snapshot.orders });
  const records = snapshot.orders?.records || [];
  return records.length ? saveOrderRecords(sql, records) : 0;
}

/** Último snapshot salvo no banco, no mesmo formato de data/dashboard-snapshot.json (orders sem registros). */
export async function loadDashboardFromDatabase(sql) {
  await ensureSchema(sql);
  const rows = await sql`select key, data from public.dashboard_snapshots where key in (${SNAPSHOT_KEY}, ${ORDERS_KEY})`;
  const dashboard = rows.find((row) => row.key === SNAPSHOT_KEY)?.data;
  if (!dashboard) return null;
  const orders = rows.find((row) => row.key === ORDERS_KEY)?.data;
  return orders ? { ...dashboard, orders } : dashboard;
}

export async function loadMedalliaAutomaticSnapshot(sql) {
  if (!sql) return null;
  await ensureSchema(sql);
  const [row] = await sql`select data from public.dashboard_snapshots where key = 'medallia_auto'`;
  return row?.data || null;
}

export async function loadOrderRecordsFromDatabase(sql) {
  await ensureSchema(sql);
  const [summary] = await sql`select data from public.dashboard_snapshots where key = ${ORDERS_KEY}`;
  const rows = await sql`
    select order_code, reseller, channel, role, city, store, store_code, cycle, value, order_date, canceled
    from public.order_records order by order_date desc nulls last, record_key`;
  return {
    records: rows.map((row) => ({
      orderCode: row.order_code || "", reseller: row.reseller, channel: row.channel, role: row.role, city: row.city,
      store: row.store ?? undefined, storeCode: row.store_code ?? undefined, cycle: row.cycle, value: Number(row.value),
      date: row.order_date ? (row.order_date instanceof Date ? row.order_date.toISOString().slice(0, 10) : String(row.order_date).slice(0, 10)) : null,
      canceled: row.canceled,
    })),
    source: summary?.data?.source ?? null,
    period: summary?.data?.period ?? null,
  };
}
