/**
 * @fileoverview Bloco B — "como foi o mês" (story 2.19)
 *
 * Os números que a Fernanda apresenta. Cada card carrega **na tela** o que
 * conta (AC1): foi a primeira coisa que ela questionou no painel antigo, e
 * número sem definição não sobrevive a uma reunião.
 *
 * @module features/dashboard/components/BlocoBSection
 */

import React from 'react';
import {
    Inbox,
    Send,
    UserCheck,
    Bot,
    AlertTriangle,
    Trophy,
    XCircle,
    Info,
    Users,
    RefreshCw,
} from 'lucide-react';
import { useMetricasDeAtendimentoQuery } from '@/lib/query/hooks';
import { periodToDateRange } from '@/lib/utils/periodToDateRange';
import {
    percentualSemResposta,
    avisoDeCobertura,
    avisoDeCoberturaDeDeals,
    inconsistenciasDoPainel,
} from '../blocoB';
import type { PeriodFilter } from '../hooks/useDashboardMetrics';
import { SkeletonStatCard } from '@/components/ui/Skeleton';

/**
 * AC7 da story 2.19 — a lista "Leads por etapa do funil" — fora da tela desde
 * 05/10/2026, a pedido do Filipe (decisão de produto, não defeito).
 *
 * Mesmo padrão de `MOSTRAR_BLOCO_A_FILA` e `MOSTRAR_METRICAS_DE_CARTEIRA` em
 * `DashboardPage.tsx`: nada foi apagado. A RPC segue devolvendo `data.funil` e
 * o JSX abaixo segue no arquivo. Ligar de volta é trocar para `true`.
 */
const MOSTRAR_LEADS_POR_ETAPA = false;

/**
 * AC4 da story 2.79 — "Mensagens enviadas" fora da tela desde 03/12/2026.
 *
 * O bloco separa IA e pessoa pela transferência, e a medição derrubou essa regra.
 * `msgsIa` e `msgsPessoa` continuam vindo do banco: "Performance da IA" usa a soma
 * dos dois, e a soma não depende da regra.
 */
const MOSTRAR_MENSAGENS_ENVIADAS = false;

// =============================================================================
// Card
// =============================================================================

function CardComDefinicao({
    icon: Icon,
    titulo,
    valor,
    complemento,
    definicao,
    destaque = 'neutro',
}: {
    icon: React.ElementType;
    titulo: string;
    valor: string | number;
    /** Linha curta logo abaixo do número (ex.: o percentual e a base dele). */
    complemento?: string;
    /** O que este número conta. Obrigatório — é o AC1 da story. */
    definicao: string;
    destaque?: 'neutro' | 'bom' | 'atencao' | 'humano';
}) {
    const cores = {
        neutro: 'text-slate-500 bg-slate-100 dark:bg-slate-500/20',
        bom: 'text-green-500 bg-green-100 dark:bg-green-500/20',
        atencao: 'text-amber-500 bg-amber-100 dark:bg-amber-500/20',
        humano: 'text-primary-500 bg-primary-100 dark:bg-primary-500/20',
    };

    return (
        <li className="glass p-4 rounded-xl border border-slate-200 dark:border-white/5 shadow-sm flex flex-col">
            <div className="flex items-start gap-3">
                <div className={`p-2 rounded-lg shrink-0 ${cores[destaque]}`}>
                    <Icon size={18} aria-hidden="true" />
                </div>
                <div className="min-w-0">
                    <p className="text-sm font-medium text-slate-600 dark:text-slate-300 break-words">
                        {titulo}
                    </p>
                    <p className="text-2xl font-bold text-slate-900 dark:text-white">{valor}</p>
                    {complemento && (
                        <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                            {complemento}
                        </p>
                    )}
                </div>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-3 leading-snug">
                {definicao}
            </p>
        </li>
    );
}

// =============================================================================
// Peças da seção
// =============================================================================

function Aviso({ children, role }: { children: React.ReactNode; role?: 'alert' | 'status' }) {
    return (
        <div
            role={role}
            className="flex items-start gap-2 rounded-lg border border-amber-200 dark:border-amber-900/30 bg-amber-50 dark:bg-amber-900/10 px-3 py-2"
        >
            <Info
                size={16}
                aria-hidden="true"
                className="text-amber-600 dark:text-amber-400 mt-0.5 shrink-0"
            />
            <div className="min-w-0 text-xs text-amber-800 dark:text-amber-300">{children}</div>
        </div>
    );
}

function BotaoTentarDeNovo({ tentando, onClick }: { tentando: boolean; onClick: () => void }) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={tentando}
            className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-700 px-3 py-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 disabled:opacity-60"
        >
            <RefreshCw size={14} aria-hidden="true" />
            {tentando ? 'Tentando…' : 'Tentar de novo'}
        </button>
    );
}

/** Uma das três contagens da tela. Cada uma conta uma coisa diferente (AC1). */
function Grupo({
    titulo,
    explicacao,
    children,
}: {
    titulo: string;
    explicacao: string;
    children: React.ReactNode;
}) {
    const id = React.useId();
    return (
        <section aria-labelledby={id} className="space-y-2">
            <div>
                <h3 id={id} className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                    {titulo}
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400">{explicacao}</p>
            </div>
            {children}
        </section>
    );
}

function Cards({ children }: { children: React.ReactNode }) {
    return (
        <ul role="list" className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {children}
        </ul>
    );
}

// =============================================================================
// Seção
// =============================================================================

export function BlocoBSection({ period }: { period: PeriodFilter }) {
    const { data, isError, isFetching, refetch } = useMetricasDeAtendimentoQuery(period);
    const { start } = periodToDateRange(period);

    const cabecalho = (
        <div>
            <h2 className="text-lg font-bold text-slate-900 dark:text-white font-display flex items-center gap-2">
                <Inbox className="text-primary-500" size={20} aria-hidden="true" />
                Como foi o período
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                Cards e conversas são contagens diferentes: não se somam. Cada número diz embaixo o
                que ele conta.
            </p>
            {period === 'last_7_days' && (
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                    “Últimos 7 dias” são 7 dias mais hoje.
                </p>
            )}
        </div>
    );

    // `data === null`: o banco respondeu sem corpo. Também não é zero.
    if (!data && (isError || data === null)) {
        return (
            <div className="space-y-3">
                {cabecalho}
                <Aviso role="alert">
                    <p>Não deu para carregar os números. Isso não quer dizer que são zero.</p>
                    <BotaoTentarDeNovo tentando={isFetching} onClick={() => void refetch()} />
                </Aviso>
            </div>
        );
    }

    // Sem dado e sem erro: buscando, ou ainda sem organização (a consulta nem começou).
    if (!data) {
        return (
            <div className="space-y-3" aria-busy="true">
                {cabecalho}
                <p role="status" className="text-sm text-slate-600 dark:text-slate-300">
                    Carregando os números…
                </p>
                <div
                    aria-hidden="true"
                    className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4"
                >
                    {Array.from({ length: 4 }).map((_, i) => (
                        <SkeletonStatCard key={i} />
                    ))}
                </div>
            </div>
        );
    }

    const percentual = percentualSemResposta(data.semResposta, data.chegaram);
    const aviso = avisoDeCobertura(data.coberturaDesde, start);
    const avisoDeDeals = avisoDeCoberturaDeDeals(data.coberturaDealsDesde, start);
    const problemas = inconsistenciasDoPainel(data);

    return (
        <div className="space-y-5">
            {cabecalho}

            {isError && (
                <Aviso role="alert">
                    <p>
                        Não deu para atualizar os números. Os que estão abaixo podem estar
                        desatualizados.
                    </p>
                    <BotaoTentarDeNovo tentando={isFetching} onClick={() => void refetch()} />
                </Aviso>
            )}

            {problemas.length > 0 && (
                <Aviso role="alert">
                    <p className="font-semibold">
                        Os números abaixo não fecham. Não use até corrigir e avise o suporte do CRM.
                    </p>
                    <ul className="list-disc pl-4 mt-1">
                        {problemas.map((p) => (
                            <li key={p}>{p}</li>
                        ))}
                    </ul>
                </Aviso>
            )}

            {aviso && (
                <Aviso>
                    <p>{aviso}</p>
                </Aviso>
            )}

            {avisoDeDeals && (
                <Aviso>
                    <p>{avisoDeDeals}</p>
                </Aviso>
            )}

            <Grupo
                titulo="Cards criados"
                explicacao={
                    data.totalLeads === 0
                        ? 'Nenhum card foi criado no funil neste período.'
                        : 'Quantos leads entraram no funil neste período.'
                }
            >
                <Cards>
                    <CardComDefinicao
                        icon={Users}
                        titulo="Leads (cards criados)"
                        valor={data.totalLeads}
                        destaque="humano"
                        definicao="Cards criados no funil dentro do período, contados pela data de criação do card."
                    />
                </Cards>
            </Grupo>

            <Grupo
                titulo="Conversas do período"
                explicacao={`Conversas com a primeira mensagem no período. ${data.chegaram} que o lead começou + ${data.euAbordei} que a equipe começou = ${data.chegaram + data.euAbordei} conversas. Não se somam com os cards.`}
            >
                <Cards>
                    <CardComDefinicao
                        icon={Inbox}
                        titulo="Conversas que o lead começou"
                        valor={data.chegaram}
                        definicao="O lead mandou a primeira mensagem. A origem do anúncio não é rastreada — este número não separa quem veio de anúncio de quem veio sozinho."
                    />
                    <CardComDefinicao
                        icon={Send}
                        titulo="Conversas que a equipe começou"
                        valor={data.euAbordei}
                        destaque="humano"
                        definicao="A primeira mensagem saiu daqui, e não do lead. Pode incluir mensagem automática."
                    />
                </Cards>
                <p className="text-xs font-semibold text-slate-600 dark:text-slate-300 pt-1">
                    Recortes das conversas: não entram na soma
                </p>
                <Cards>
                    <CardComDefinicao
                        icon={UserCheck}
                        titulo="Conversas que a IA transferiu"
                        valor={data.chegaramAteMim}
                        destaque="humano"
                        definicao="A IA do WhatsApp passou o atendimento para a equipe. Não quer dizer que uma pessoa já respondeu."
                    />
                    <CardComDefinicao
                        icon={AlertTriangle}
                        titulo="Conversas sem resposta"
                        valor={data.semResposta}
                        complemento={
                            percentual === null
                                ? undefined
                                : `${percentual.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}% das conversas que o lead começou`
                        }
                        destaque={data.semResposta > 0 ? 'atencao' : 'bom'}
                        definicao="O lead escreveu e não há nenhuma resposta no CRM, nem da IA do WhatsApp."
                    />
                </Cards>
            </Grupo>

            <Grupo
                titulo="Fechados no período"
                explicacao="Conta pelo dia em que o card fechou. Não se somam com os cards criados nem com as conversas."
            >
                <Cards>
                    <CardComDefinicao
                        icon={Trophy}
                        titulo="Viraram venda"
                        valor={data.ganhos}
                        destaque="bom"
                        definicao="Cards marcados como Ganho: fechados no período, de qualquer época."
                    />
                    <CardComDefinicao
                        icon={XCircle}
                        titulo="Perdidos"
                        valor={data.perdidos}
                        definicao="Cards marcados como Perdido: fechados no período, de qualquer época."
                    />
                </Cards>
            </Grupo>

            {/*
              AC5 — mensagens por autor. É ESTIMATIVA, e a tela diz isso.
              A origem (GPT Maker) não marca quem escreveu: medido em 19/08, a
              mensagem da pessoa chega com o mesmo `role: assistant` e o mesmo
              `assistantId` da IA. O corte é a transferência.
              ⚠️ FORA DA TELA desde 03/12/2026 — ver `MOSTRAR_MENSAGENS_ENVIADAS`.
            */}
            {MOSTRAR_MENSAGENS_ENVIADAS && (
            <div className="space-y-2">
                <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                    Mensagens enviadas
                </h3>
                <Cards>
                    <CardComDefinicao
                        icon={Bot}
                        titulo="Enviadas pela IA"
                        valor={data.msgsIa}
                        definicao="Estimativa: mensagens enviadas antes da transferência, ou em conversas que nunca foram transferidas. A plataforma de atendimento não marca o autor de cada mensagem — o corte usado é a transferência."
                    />
                    <CardComDefinicao
                        icon={UserCheck}
                        titulo="Enviadas por uma pessoa"
                        valor={data.msgsPessoa}
                        destaque="humano"
                        definicao="Estimativa: mensagens enviadas depois da transferência. Se a IA mandar algo após transferir, cai aqui — por isso é estimativa, e não medição."
                    />
                </Cards>
            </div>
            )}

            {/*
              AC7 — leads por estágio, no mesmo período dos cards acima.
              ⚠️ FORA DA TELA desde 05/10/2026 — ver `MOSTRAR_LEADS_POR_ETAPA`.
            */}
            {MOSTRAR_LEADS_POR_ETAPA && data.funil.length > 0 && (
                <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                        Leads por etapa do funil
                    </h3>
                    <div className="glass rounded-xl border border-slate-200 dark:border-white/5 shadow-sm divide-y divide-slate-200 dark:divide-white/5">
                        {data.funil.map((etapa) => (
                            <div
                                key={`${etapa.ordem}-${etapa.estagio}`}
                                className="flex items-center justify-between px-4 py-2.5"
                            >
                                <span className="text-sm text-slate-600 dark:text-slate-300 truncate">
                                    {etapa.estagio}
                                </span>
                                <span className="text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                                    {etapa.leads}
                                </span>
                            </div>
                        ))}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                        Cards criados no período, na etapa em que estão hoje.
                    </p>
                </div>
            )}
        </div>
    );
}

export default BlocoBSection;
