"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, BookOpen, Check, Circle, Clock3, ListChecks, Target } from "lucide-react";

type Result = { value: number | null; target: number | null; status: "good" | "warning" | "bad" | "unknown"; count: number; hasData?: boolean };
type Indicator = { id: string; label: string; direction: "higher" | "lower"; configuredTarget?: number | null; current: Result };
type Store = { store: string; storeCode: string | null; indicators: Record<string, Result> };
type Progress = "pending" | "in-progress" | "done";

type Props = {
  userId: string;
  userName: string;
  stores: Store[];
  indicators: Indicator[];
  period: string;
  metaHidden: boolean;
  pendingIndicators: string[];
  onOpenIndicator: (indicatorId: string, storeName: string) => void;
};

const countedIndicators = new Set(["retirada", "trilogo"]);
const integer = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat("pt-BR", { style: "percent", maximumFractionDigits: 2 });
const guide: Record<string, { measure: string; calculation: string; action: string; source: string }> = {
  "pec-omni": { measure: "Percentual do resultado de PEC / OMNI registrado para a loja.", calculation: "O dashboard consolida o percentual importado para o ciclo ou período selecionado. Meta: pelo menos 99%.", action: "Consulte os registros do indicador e trate as pendências identificadas conforme a rotina da operação.", source: "Planilha de premiações · aba PEC - OMNI." },
  medallia: { measure: "Avaliação da experiência dos clientes na Medallia.", calculation: "O resultado é calculado a partir das respostas válidas do recorte. A leitura da meta considera o mínimo de respostas definido para a loja. Meta: pelo menos 93%.", action: "Leia as manifestações e encaminhe os temas recorrentes pelo processo da loja.", source: "Planilha de premiações · aba Medallia." },
  "plataforma-logistica": { measure: "Resultado percentual de Plataforma Logística no período de análise.", calculation: "O período segue as datas do ciclo e a data final válida da planilha de premiações. Meta: pelo menos 93%.", action: "Confira os registros do período e resolva as pendências operacionais que estiverem sob responsabilidade da loja.", source: "Planilha de premiações · aba Plataforma Logística." },
  recebimento: { measure: "Percentual de notas fiscais que tiveram a entrada registrada dentro do prazo.", calculation: "Cada NF é avaliada individualmente. O prazo é de 2 dias a partir do dia seguinte ao recebimento; sábado conta, domingo e feriados cadastrados não. NFs sem entrada permanecem abertas até o prazo terminar. Meta: 100%.", action: "Cadastre cada NF recebida e acompanhe as que estão em aberto. Registre a entrada assim que ela for confirmada.", source: "Menu Recebimento do dashboard para os registros novos; a planilha mantém o histórico anterior ao início desse fluxo." },
  arruamento: { measure: "Cobertura de produtos com arruamento registrado.", calculation: "O indicador usa a base importada no Portal de Pedidos, organizada por loja e ciclo. Meta: pelo menos 92%.", action: "Revise produtos sem endereço e atualize a planilha do ciclo no menu Arruamento.", source: "Portal de Pedidos · menu Arruamento, sincronizado com o indicador." },
  retirada: { measure: "Dias em que a loja teve pedidos de retirada em atraso; a quantidade de pedidos é mostrada separadamente.", calculation: "Cada pedido único entra uma vez em Pedidos. Resultado aumenta uma vez por loja, ciclo e dia com atrasos, mesmo que haja vários pedidos nesse dia. Meta: no máximo 3 dias com atrasos.", action: "Acompanhe os pedidos de retirada no backlog e providencie faturamento ou cancelamento antes do prazo vencer.", source: "Histórico anterior pela planilha de premiações; apuração nova pela página Retirada contabilizada do Portal de Pedidos." },
  trilogo: { measure: "Quantidade de chamados Sfera associados à loja.", calculation: "O total é contado no ciclo ou período selecionado. Meta: no máximo 2 chamados.", action: "Acompanhe os chamados pendentes e atualize o andamento pelos canais de atendimento usados pela equipe.", source: "Planilha de premiações · aba Chamados Sfera." },
  "quebra-estoque": { measure: "Percentual de quebra de estoque no período.", calculation: "O dashboard apresenta o percentual importado para o ciclo ou período selecionado. Meta: no máximo 1%.", action: "Confira as ocorrências e revise saldo e reposição dos produtos afetados.", source: "Planilha de premiações · aba Quebra de estoque." },
  "saldo-pedidos": { measure: "Resultado percentual do indicador Saldo de Pedidos.", calculation: "O dashboard consolida o percentual registrado na planilha para o recorte selecionado. Meta: 100%.", action: "Abra os detalhes do indicador e confira quais registros precisam de regularização.", source: "Planilha de premiações · aba Saldo de pedidos." },
  "retirada-cancelados": { measure: "Percentual de pedidos de retirada cancelados.", calculation: "O resultado é o percentual importado para o ciclo ou período. Meta: no máximo 2%.", action: "Revise os cancelamentos e confirme os dados do pedido antes de concluir o atendimento.", source: "Planilha de premiações · aba Retirada cancelados." },
  "entrega-cancelados": { measure: "Percentual de pedidos de entrega cancelados.", calculation: "O resultado é o percentual importado para o ciclo ou período. Meta: no máximo 2%.", action: "Revise os cancelamentos e confirme os dados do pedido antes de concluir o atendimento.", source: "Planilha de premiações · aba Entrega Cancelados." },
};

function metricValue(id: string, value: number | null | undefined) {
  if (value == null) return "Sem resultado";
  return countedIndicators.has(id) ? integer.format(value) : percent.format(value);
}

function targetLabel(indicator: Indicator, target: number | null) {
  if (target == null) return "Meta não definida";
  const amount = metricValue(indicator.id, target);
  return indicator.direction === "lower" ? `Meta: até ${amount}` : `Meta: ${amount} ou mais`;
}

function progressLabel(status: Progress) {
  if (status === "in-progress") return "Em andamento";
  if (status === "done") return "Concluída";
  return "Pendente";
}

function progressNext(status: Progress): Progress {
  if (status === "pending") return "in-progress";
  if (status === "in-progress") return "done";
  return "pending";
}

export function NextStepsView({ userId, userName, stores, indicators, period, metaHidden, pendingIndicators, onOpenIndicator }: Props) {
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const storageKey = `sfera-next-steps:${userId}`;
  const pendingSet = useMemo(() => new Set(pendingIndicators), [pendingIndicators]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      setProgress(saved ? JSON.parse(saved) as Record<string, Progress> : {});
    } catch { setProgress({}); }
  }, [storageKey]);

  const tasks = useMemo(() => stores.flatMap((store) => indicators.map((indicator) => {
    const result = store.indicators[indicator.id];
    if (!result) return null;
    const key = `${store.store}|${period}|${indicator.id}`;
    const paused = metaHidden || pendingSet.has(indicator.id);
    const hasData = result.hasData ?? (result.count > 0 && result.value != null);
    let kind: "priority" | "missing" | "waiting" | "range" | "maintain";
    if (metaHidden && hasData) kind = "range";
    else if (pendingSet.has(indicator.id) && hasData) kind = "waiting";
    else if (!hasData || result.status === "unknown") kind = "missing";
    else if (result.status === "bad" || result.status === "warning") kind = "priority";
    else kind = "maintain";
    const gap = result.target == null || result.value == null ? 0 : Math.abs(result.value - result.target) / Math.max(Math.abs(result.target), 0.01);
    return { key, store, indicator, result, kind, gap, progress: progress[key] || "pending" as Progress };
  }).filter((task): task is NonNullable<typeof task> => Boolean(task))).sort((a, b) => {
    const rank = { priority: 0, missing: 1, waiting: 2, range: 2, maintain: 3 };
    return rank[a.kind] - rank[b.kind] || b.gap - a.gap || a.store.store.localeCompare(b.store.store, "pt-BR") || a.indicator.label.localeCompare(b.indicator.label, "pt-BR");
  }), [stores, indicators, period, metaHidden, pendingSet, progress]);

  const priorityCount = tasks.filter((task) => task.kind === "priority").length;
  const missingCount = tasks.filter((task) => task.kind === "missing").length;
  const maintainCount = tasks.filter((task) => task.kind === "maintain").length;
  const changeProgress = (key: string, current: Progress) => {
    const next = { ...progress, [key]: progressNext(current) };
    setProgress(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* O progresso continua nesta sessão. */ }
  };

  const taskDescription = (task: (typeof tasks)[number]) => {
    if (task.kind === "range") return "Este recorte inclui mais de um ciclo. Selecione apenas um ciclo para avaliar a meta.";
    if (task.kind === "waiting") return "O ciclo ainda está no prazo de prorrogação. Acompanhe os registros; a meta será avaliada após o fechamento.";
    if (task.kind === "missing") return "Não há dados suficientes neste recorte. Confirme se o registro ou a importação do período foi feito.";
    const definition = guide[task.indicator.id];
    if (task.kind === "maintain") return "O resultado está dentro da meta. Mantenha esta rotina e acompanhe a próxima atualização.";
    return definition?.action || "Abra os detalhes do indicador para localizar os registros que precisam de atenção.";
  };
  const actionTasks = tasks.filter((task) => task.kind !== "maintain");
  const maintainTasks = tasks.filter((task) => task.kind === "maintain");
  const taskCard = (task: (typeof tasks)[number]) => {
    const statusText = task.kind === "waiting" ? "Aguardando fechamento" : task.kind === "range" ? "Escolha um ciclo" : task.kind === "missing" ? "Sem informação" : task.kind === "maintain" ? "Dentro da meta" : "Prioridade";
    return <article className={`next-step-card ${task.kind}`} key={task.key}>
      <div className="next-step-card-main">
        <div className="next-step-card-title"><span className={`next-step-state ${task.kind}`}>{statusText}</span><strong>{task.indicator.label}</strong><small>{task.store.store}{task.store.storeCode ? ` · ${task.store.storeCode}` : ""}</small></div>
        <div className="next-step-metrics"><span><small>Resultado</small><b>{metricValue(task.indicator.id, task.result.value)}</b></span><span><small>Referência</small><b>{task.kind === "waiting" ? "Aguardando fechamento" : task.kind === "range" ? "Selecione um ciclo" : targetLabel(task.indicator, task.result.target)}</b></span></div>
        <p>{taskDescription(task)}</p>
      </div>
      <div className="next-step-card-actions"><button className="next-step-open" type="button" onClick={() => onOpenIndicator(task.indicator.id, task.store.store)}>Ver detalhes <ArrowUpRight size={15} /></button>{task.kind !== "waiting" && task.kind !== "range" && task.kind !== "missing" && <button className={`next-step-progress ${task.progress}`} type="button" onClick={() => changeProgress(task.key, task.progress)} aria-label={`Acompanhamento: ${progressLabel(task.progress)}. Avançar status`} title="Clique para avançar: Pendente → Em andamento → Concluída"><Circle size={14} />{progressLabel(task.progress)}</button>}</div>
    </article>;
  };

  return <div className="next-steps-page">
    <section className="page-head next-steps-heading">
      <div><span className="eyebrow">Orientação da operação</span><h1>Próximos passos</h1><p>Olá, {userName.split(" ")[0]}. Veja onde agir e como acompanhar o resultado {stores.length === 1 ? `da loja ${stores[0].store}` : "das lojas disponíveis na sua conta"}.</p></div>
      <span className="data-chip">Período: {period}</span>
    </section>

    {metaHidden && <section className="next-steps-notice" role="status"><Clock3 size={18} /><div><strong>A meta não pode ser avaliada neste recorte</strong><p>Os filtros abrangem mais de um ciclo. Selecione apenas um ciclo para receber prioridades baseadas na meta. As explicações dos indicadores continuam disponíveis abaixo.</p></div></section>}
    {!metaHidden && pendingSet.size > 0 && <section className="next-steps-notice" role="status"><Clock3 size={18} /><div><strong>Há indicadores aguardando o fechamento da prorrogação</strong><p>Os resultados desses ciclos ainda podem mudar. Eles aparecem como acompanhamento, sem classificação de dentro ou fora da meta.</p></div></section>}

    <section className="summary-grid three next-steps-summary">
      <article><Target /><span>Ações prioritárias</span><strong>{priorityCount}</strong><small>Indicadores fora da meta ou em atenção</small></article>
      <article><BookOpen /><span>Conferir informações</span><strong>{missingCount}</strong><small>Indicadores sem dados neste período</small></article>
      <article><Check /><span>Dentro da meta</span><strong>{metaHidden ? "—" : maintainCount}</strong><small>{metaHidden ? "Escolha um ciclo para avaliar" : "Rotinas para manter"}</small></article>
    </section>

    <section className="panel next-steps-actions">
      <div className="section-title"><div><h2>O que fazer agora</h2><p>As ações consideram os filtros atuais e somente as lojas disponíveis para esta conta.</p></div><span className="table-hint">{actionTasks.length} ação(ões)</span></div>
      {!actionTasks.length ? <div className="next-steps-empty"><ListChecks size={24} /><strong>{tasks.length ? "Nenhuma prioridade em aberto" : "Nenhum indicador disponível neste recorte"}</strong><p>{tasks.length ? "A loja está dentro das metas disponíveis ou aguardando o fechamento do ciclo." : "Limpe ou ajuste os filtros para carregar os resultados da loja."}</p></div> : <div className="next-steps-task-list">{actionTasks.map(taskCard)}</div>}
      {maintainTasks.length > 0 && <details className="next-step-maintain"><summary>Boas práticas para manter <span>{maintainTasks.length}</span></summary><div className="next-steps-task-list">{maintainTasks.map(taskCard)}</div></details>}
      <p className="next-step-footnote">O acompanhamento é salvo neste navegador para cada usuário e período.</p>
    </section>

    <section className="panel next-steps-guide">
      <div className="section-title"><div><h2>Como funcionam os indicadores</h2><p>Abra um item para ver o que é medido, a meta e onde os dados são registrados.</p></div><BookOpen size={19} /></div>
      <div className="indicator-guide-list">{indicators.map((indicator) => {
        const definition = guide[indicator.id] || { measure: "Resultado registrado para este indicador.", calculation: "O valor é consolidado no ciclo ou período selecionado conforme a regra da planilha de premiações.", action: "Consulte os detalhes e siga a rotina definida pela liderança da loja.", source: "Planilha de premiações." };
        const target = indicator.current.target ?? indicator.configuredTarget ?? null;
        return <details className="indicator-guide-item" key={indicator.id}><summary><span><strong>{indicator.label}</strong><small>{targetLabel(indicator, target)}</small></span><ArrowUpRight size={15} /></summary><div className="indicator-guide-content"><p><strong>O que mede</strong>{definition.measure}</p><p><strong>Como é calculado</strong>{definition.calculation}</p><p><strong>Como agir</strong>{definition.action}</p><p><strong>Origem dos dados</strong>{definition.source}</p><button type="button" className="next-step-open" onClick={() => { const store = stores[0]?.store; if (store) onOpenIndicator(indicator.id, store); }}>Abrir indicador <ArrowUpRight size={15} /></button></div></details>;
      })}</div>
      <p className="next-step-footnote">A prorrogação adia a classificação final do ciclo quando há registros que ainda podem ser regularizados. Em recortes com mais de um ciclo, a meta por ciclo não é exibida.</p>
    </section>
  </div>;
}
