# Guia para IAs e desenvolvedores — Dashboard Logística

Leia este arquivo ANTES de alterar, commitar ou publicar. Ele existe para que qualquer IA/pessoa consiga
publicar sem quebrar o Railway e **sem precisar pedir o log de erro do Railway ao usuário**.

## Como o deploy funciona

- Repositório: `https://github.com/AuditoriaSfera/dashboard-logistica`, branch **`main`**.
- O Railway (conta diferente da conta de quem desenvolve) está conectado ao GitHub e **publica sozinho a cada
  push na `main`** (~1–2 min). Não existe outro caminho: não há acesso à CLI/painel do Railway, não use
  `railway up`, não tente logar no Railway.
- URL de produção: `https://dashboard-logistica-production.up.railway.app/`
- Não há `Dockerfile`/`railway.json`: o Railway detecta Node + pnpm pelo `package.json`/`pnpm-lock.yaml`
  e roda `npm run build` (`vinext build`) e `npm start` (`vinext start`).
- Em produção roda **somente** o app vinext (`app/` + `app/api/*`). O `server/index.mjs` (Express, porta 8788,
  lê o Excel) é **apenas local/desenvolvimento** — nada que dependa dele funciona online.

## Antes de TODO push (obrigatório)

```bash
pnpm install --frozen-lockfile   # se mexeu em dependências, atualize e commite o pnpm-lock.yaml
npm run verify                   # tsc --noEmit + testes + build de produção
```

Só faça push se `npm run verify` passar. O `vinext build` **não checa tipos**, então um build verde sozinho não
garante nada — por isso o `tsc` faz parte do `verify`. Os testes de `parser` são ignorados (skip) quando a planilha
`Novas Premiações.xlsx` não existe na máquina; isso é esperado.

## Como commitar e publicar

1. Trabalhe direto na `main` (é o fluxo atual) ou em branch e faça merge — o que importa é o que chega na `main`.
2. Mensagem no padrão já usado: `fix: ...`, `feat: ...` (português ou inglês, uma linha objetiva + corpo se precisar).
3. `git pull --rebase origin main` antes do push (outras IAs/pessoas também publicam; evite sobrescrever).
4. `git push origin main`. **Nunca** use `--force` na `main`.
5. Um push = um deploy. Evite sequência de pushes pequenos em poucos segundos: o Railway cancela o deploy anterior
   (aparece como `in_progress` → `inactive`, não é erro).

## Confirmar que o deploy deu certo SEM acesso ao Railway

O Railway reporta cada deploy ao GitHub. Consulte pela API pública (sem token):

```bash
# estados do deploy mais recente: esperado  in_progress > success
curl -s "https://api.github.com/repos/AuditoriaSfera/dashboard-logistica/deployments?per_page=1"
# pegue o "id" e depois:
curl -s "https://api.github.com/repos/AuditoriaSfera/dashboard-logistica/deployments/<ID>/statuses"
```

- `success` = publicado. `failure`/`error` ou ficar só em `in_progress` por mais de ~5 min = build quebrou.
- Se quebrou, **reproduza localmente** com `npm run verify` (o build do Railway é o mesmo `vinext build`); o erro
  quase sempre aparece lá. Corrija e publique de novo — não peça o log ao usuário.
- Teste o site no ar: `GET /` deve dar 200 (tela de login) e `GET /api/auth` deve dar 200 com `{"user":null}`.
  `503` em `/api/auth` = problema de armazenamento de usuários (veja a seção abaixo).

## Regras que já causaram falha (não repetir)

- **pnpm**: mantenha `pnpm-workspace.yaml` com `packages: ['.']` e apenas `onlyBuiltDependencies`
  (esbuild, sharp, unrs-resolver, workerd). Chaves inválidas como `allowBuilds` já derrubaram o build.
- **Lockfile**: toda mudança em `package.json` exige `pnpm-lock.yaml` atualizado e commitado
  (o Railway instala com `--frozen-lockfile`; divergência = build falha).
- **Node**: `engines.node >= 22.13.0`. Não use APIs mais novas que isso.
- **Caracteres especiais / encoding**: todos os arquivos em **UTF-8 sem BOM**. Nomes de arquivo enviados em
  cabeçalho HTTP (ex.: `X-File-Name`) devem passar por `encodeURIComponent` (travessão “–”, aspas curvas e
  emojis derrubam o `fetch` com "Cannot convert argument to a ByteString"). Não grave dados com acento via
  `Out-File`/`Set-Content` do PowerShell 5 sem `-Encoding utf8`. O parser Python (`server/parse_orders_large.py`)
  e o Windows já tiveram texto acentuado corrompido — valide acentos (ç, ã, é) após importar planilhas.
- **Caminhos**: nada de caminho absoluto de máquina (`C:\Users\...`) em código que roda no Railway (Linux).
  Use `process.cwd()`/`import.meta.url`. Caminhos do Carlos só existem no fluxo local (`INICIAR_DASHBOARD.cmd`).
- **Arquivos do projeto dentro de `server/*.mjs`**: o vinext empacota o código e `import.meta.url` deixa de apontar para
  `server/`. Nunca leia `config/`, `data/` ou `server/*.py` com `new URL("../x", import.meta.url)`; use `projectFile()`
  de `server/parser.mjs` (raiz do projeto, ou `process.cwd()` no Railway). Isso já derrubou `POST /api/refresh` com
  HTTP 500 de corpo vazio (a tela mostrava só "Não foi possível atualizar a planilha").
- **`XLSX.readFile` não funciona empacotado** ("Cannot access file ..."): use `readWorkbook()` do parser (`XLSX.read` com buffer).
- Rota nova que importa `server/*.mjs` com dependência pesada: teste **o build de produção** (`vinext start`), não só o `tsc`.
- **Tipos**: `npx tsc --noEmit` deve ficar com **0 erros**. Props novas precisam ser declaradas e passadas
  (já houve `onStore` usado sem ser recebido → erro só ao clicar numa loja).
- **ESLint**: existem 8 erros antigos de regras do React 19 (`set-state-in-effect` etc.). Não bloqueiam o deploy;
  não os "conserte" de passagem em um commit de outra natureza.

## Banco de dados (PostgreSQL do Railway) — persistência definitiva

O disco do Railway é apagado a cada deploy, então **tudo que precisa durar fica no Postgres** (serviço PostgreSQL
criado no próprio projeto do Railway; os mesmos dados também funcionam em qualquer outro Postgres, ex.: Supabase).

- O sistema usa o banco **somente se a variável `DATABASE_URL` existir**. No Railway ela é uma **referência** ao
  serviço do banco (`${{Postgres.DATABASE_URL}}`, rede interna `*.railway.internal`) — ninguém precisa copiar senha.
  Sem a variável tudo cai nos arquivos de `data/`, como antes. Remover `DATABASE_URL` é o "botão de emergência".
- **Migrações automáticas**: todo `db/migrations/NNN_*.sql` roda uma única vez, em ordem, na primeira conexão
  (`ensureSchema` em `server/db.mjs`, registro na tabela `schema_migrations`). Um Postgres vazio fica pronto sozinho.
  Para mudar o esquema: **crie um novo arquivo** `db/migrations/00N_*.sql` (nunca edite um já publicado). O SQL precisa
  ser idempotente e portável: sem prefixo de schema, sem nomes de papel do Supabase (veja `003_*.sql` como exemplo).
  Scripts que dependem de segredo/papel específico ficam em `db/manual/` e nunca rodam sozinhos.
- Tabelas: `access_users`, `access_sessions`, `access_login_attempts`, `access_meta` (usuários e sessões),
  `dashboard_snapshots` (chaves `dashboard` e `orders`), `order_records` (pedidos detalhados), `order_imports`
  (histórico), `source_workbooks` (planilha canônica do upload online), `schema_migrations`.
- Código: `server/db.mjs` concentra todas as consultas. Leitura: `app/api/dashboard` e `app/api/orders/records` leem
  do banco primeiro e usam arquivos como fallback. Escrita: `app/api/refresh` (upload online) e `server/index.mjs`
  (Express local) gravam no banco depois de processar a planilha.
- SSL: host `*.railway.internal` usa `prefer`; qualquer outro host exige SSL. `DATABASE_SSL=disable|require` força o modo.
- **Não troque o carregamento do driver** em `server/db.mjs` por `import postgres from "postgres"`: o empacotador do
  vinext embute a variante Cloudflare e o servidor passa a falhar com `ERR_UNSUPPORTED_ESM_URL_SCHEME`
  (já aconteceu). O driver é carregado com `createRequire` em tempo de execução. Sempre use `prepare: false` (pooler).
- Comandos: `DATABASE_URL=... npm run db:check` (diagnóstico: conexão e contagem das tabelas) e
  `DATABASE_URL=... npm run db:seed` (recarrega o banco a partir de `data/*.json`). Para rodar de fora do Railway use
  a URL **pública** do serviço (`DATABASE_PUBLIC_URL`), nunca a interna.
- **Nunca** commite senha/URL de banco (repositório público). Nunca rode SQL destrutivo em produção
  (`delete`/`truncate`/`drop`) sem o usuário pedir.
- Um projeto Supabase (`dashboard-logistica`, ref `uutkextcrllwypmdkcgb`) foi usado nos testes e **não é o banco de
  produção**; está parado e pode ser apagado.

## Dados online (`data/`)

- Com `DATABASE_URL`, o site lê os dados do **banco**; os JSON de `data/` viram só o fallback/semente.
- `.gitignore` ignora `/data/*`, **exceto** `.gitkeep`; os dois JSON abaixo estão versionados à força:
  - `data/dashboard-snapshot.json` (~4,5 MB) e `data/pedidos-cumulativos.json` (~3,3 MB).
- Atualização de dados: pelo upload online (`/api/refresh`, grava no banco) ou localmente (Express + planilha, que
  também grava no banco quando `DATABASE_URL` está definida). Não precisa mais commitar JSON para atualizar o site.
  Se for atualizar o fallback versionado: `git add -f data/dashboard-snapshot.json data/pedidos-cumulativos.json`.
- **Nunca** commite `data/access-users.json`, `data/auth-backups/`, `*.lock`, `.env*` nem planilhas `.xlsx/.csv`
  de pedidos (contêm hash de senhas / dados pessoais). O repositório é **público**.

## Autenticação e usuários (`server/auth.mjs`)

- **Com `DATABASE_URL`: usuários e sessões ficam no banco** e sobrevivem a deploys (modo normal). O administrador
  inicial (`admin@sfera.local`, senha temporária `TEMP_PASSWORD`, troca obrigatória) só é criado se a tabela
  `access_users` estiver vazia. `ACCESS_STORAGE=file` força arquivo mesmo com `DATABASE_URL`.
- Sem `DATABASE_URL`, usuários ficam em `access-users.json`. Ordem de escolha do diretório: `ACCESS_DATA_DIR` →
  `RAILWAY_VOLUME_MOUNT_PATH` → (Railway sem volume) disco do container em **modo temporário**.
- Sem banco e sem volume, a cada deploy as contas são recriadas (só `admin@sfera.local` com a senha
  temporária, troca obrigatória no 1º acesso). É esperado, não é bug.
- **Não reintroduza** o bloqueio "Configure um volume persistente" como padrão: ele já deixou o site inteiro fora
  do ar (503 em `/api/auth`). Quem quiser o bloqueio rígido define `ACCESS_REQUIRE_VOLUME=true` no Railway.
- Quando o dono do Railway criar um Volume, o sistema passa a usá-lo sozinho (sem mudança de código).
  Para uma instalação nova com volume vazio é preciso `ACCESS_ALLOW_INITIAL_SETUP=true` uma única vez.
- O login valida `Origin`; domínio público vem de `RAILWAY_PUBLIC_DOMAIN` (ou `ACCESS_APP_ORIGIN`).

## Diagnóstico: o banco está funcionando? (`/api/health`)

Endpoint **público e sem dados sensíveis** (`app/api/health/route.ts`). Abra
`https://dashboard-logistica-production.up.railway.app/api/health` e leia:

| Campo | Significado |
|---|---|
| `database.configured` | `false` = a variável `DATABASE_URL` **não chegou** ao serviço (sistema em modo arquivo). |
| `database.connected` | `false` (HTTP 503) = variável existe mas a conexão falhou; `database.error` traz só o código (ex.: `CONNECT_TIMEOUT`, `28P01` senha errada). |
| `database.migrations` | Migrações aplicadas. Vazio/ausente = banco novo ou falha ao criar tabelas (veja os logs `[banco]`). |
| `database.snapshots` | `[]` = banco vazio: falta o administrador enviar a planilha em **Atualizar dados**. |
| `database.storedWorkbook` | Planilha-base guardada no banco (o botão Atualizar reutiliza). `null` = ainda não enviada. |
| `dataSource` | `database` ✔, `files (banco ainda vazio...)`, `files (DATABASE_URL não configurada)` ou `files (FALLBACK: banco indisponível)` ✘. |
| `commit`, `onedriveConfigured` | Versão publicada e se as variáveis `ONEDRIVE_*` existem. |

Além disso `GET /api/dashboard` responde o cabeçalho `X-Data-Source` (`database`, `file`, `file-empty`,
`file-fallback`) e a tela mostra um aviso quando o banco está configurado mas os dados vieram dos arquivos
antigos — o fallback **nunca** deve mascarar uma falha do banco silenciosamente.

**"Última atualização: 25/09/2026"** = o dashboard ainda mostra o snapshot antigo versionado em `data/`. Só muda
depois que um administrador envia a planilha (Atualizar dados). O banco vazio sozinho não atualiza nada.

## Fluxos de atualização de dados

1. **Planilha de indicadores (online)**: administrador clica em **Atualizar dados** → `POST /api/refresh`.
   Ordem da fonte: arquivo enviado → OneDrive (se `ONEDRIVE_*` configuradas) → arquivo do disco → planilha guardada
   no banco (`source_workbooks`). Sem nenhuma, devolve 400 "Nenhuma planilha-base..." e a tela abre o seletor de arquivo.
   A primeira vez **sempre** exige enviar o Excel (ou configurar o OneDrive).
2. **OneDrive** (`server/onedrive.mjs`): variáveis `ONEDRIVE_TENANT_ID`, `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_CLIENT_SECRET`,
   `ONEDRIVE_DRIVE_ID` e `ONEDRIVE_ITEM_ID` (ou `ONEDRIVE_FILE_PATH`) no Railway; app registrado no Azure com permissão
   de aplicação somente leitura (Graph `Files.Read.All`/`Sites.Read.All`). Não testado sem credenciais.
3. **Medallia automático**: o processo iniciado por `npm start` consulta a cada 15 min, entre 09:30 e 13:00
   (`America/Sao_Paulo`), o JSON em `MEDALLIA_ONEDRIVE_FILE_PATH` (padrão `Automação Dashboard/medallia-atual.json`).
   Usa as credenciais Graph `ONEDRIVE_TENANT_ID`, `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_CLIENT_SECRET` e
   `ONEDRIVE_DRIVE_ID`, compartilhadas com a integração OneDrive, sem reutilizar `ONEDRIVE_FILE_PATH` do Excel.
   A integração grava o estado sob a chave `medallia_auto` e aplica o resultado no snapshot principal; no primeiro
   sincronismo conserva ciclos históricos anteriores, e os ciclos importados pelo JSON deixam de ser sobrescritos
   pelo Excel. Exige `DATABASE_URL` e consentimento do Microsoft Graph para leitura do arquivo.
4. **Pedidos**: a importação usa o leitor em **Python** (`server/parse_orders_large.py`) e só existe no servidor local
   (`INICIAR_DASHBOARD.cmd`). Online, `POST /api/orders/upload` responde 501 explicando isso. Para publicar pedidos:
   rode o servidor local com `DATABASE_URL` apontando para a **URL pública** do Postgres do Railway
   (`DATABASE_PUBLIC_URL`); o import grava resumo, registros e histórico no banco e o site online passa a exibi-los.

## Checklist de teste completo (rode antes de entregar mudanças grandes)

Simule o Railway localmente (produção + banco + disco do container descartável) e confirme, nesta ordem:
`/api/health` → login admin (senha temporária) + troca de senha → `/api/dashboard` sem login = 401 → com login =
200 com `X-Data-Source` → Atualizar **sem** planilha = 400 amigável → upload da planilha real =
200 `persisted:true` → dashboard passa a `database` → **reinicie o servidor com o disco vazio** → sessão, dados e
Atualizar (reusando a planilha do banco) continuam funcionando → com `DATABASE_URL` errada, `/api/health` = 503.
Navegue pela tela usando um host que **não** seja `localhost` (ex.: `http://dashboard.localhost:4022`): em `localhost`
e `127.0.0.1` a página usa a API local `127.0.0.1:8788` por desenho e mostra "Fonte de dados indisponível".
A planilha real fica no OneDrive da equipe (`Meta Logística/2026/Novas Premiações.xlsx`); use uma **cópia**.

## Atalhos

| Tarefa | Comando |
|---|---|
| Validar tudo | `npm run verify` |
| Só tipos | `npx tsc --noEmit` |
| Só testes | `npm test` |
| Diagnóstico do banco | `DATABASE_URL=... npm run db:check` |
| Recarregar banco a partir de `data/*.json` | `DATABASE_URL=... npm run db:seed` |
| Rodar produção local simulando Railway | `RAILWAY_PROJECT_ID=x NODE_ENV=production npx vinext start -p 4010` |
| Dev local completo | `INICIAR_DASHBOARD.cmd` (API 8788 + web 3000) |
