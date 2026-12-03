/**
 * Story 2.79 — o painel que separa as contagens. Números inventados para teste.
 *
 * O hook e o React Query são os de verdade: só o banco é simulado. Assim os estados
 * (erro, dado velho, sem organização) são os que o React Query produz na prática.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, fireEvent, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { rpc, auth } = vi.hoisted(() => ({
    rpc: vi.fn(),
    auth: { profile: null as { organization_id: string } | null },
}));

vi.mock('@/lib/supabase', () => ({ supabase: { rpc } }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/lib/query/hooks', async () => ({
    ...(await vi.importActual<object>('@/lib/query/hooks/useMetricasDeAtendimentoQuery')),
}));

import { BlocoBSection } from '../components/BlocoBSection';
import type { PeriodFilter } from '../hooks/useDashboardMetrics';

const GABARITO = {
    totalLeads: 142,
    chegaram: 93,
    euAbordei: 26,
    chegaramAteMim: 27,
    semResposta: 5,
    msgsIa: 1288,
    msgsPessoa: 412,
    funil: [{ estagio: 'Etapa de teste', ordem: 1, leads: 3 }],
    ganhos: 2,
    perdidos: 179,
    coberturaDesde: null as string | null,
    coberturaDealsDesde: null as string | null,
};

const ERRO = 'Não deu para carregar os números. Isso não quer dizer que são zero.';
const ok = (m: Partial<typeof GABARITO> = {}) => ({ data: { ...GABARITO, ...m }, error: null });
const falha = { data: null, error: new Error('falha de teste') };

function montar(period: PeriodFilter = 'this_month') {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tela = render(
        <QueryClientProvider client={client}>
            <BlocoBSection period={period} />
        </QueryClientProvider>
    );
    return { ...tela, client };
}

async function montarComDados(m: Partial<typeof GABARITO> = {}, period?: PeriodFilter) {
    rpc.mockResolvedValue(ok(m));
    const tela = montar(period);
    await screen.findByRole('region', { name: 'Cards criados' });
    return tela;
}

const caixa = (titulo: string) => screen.getByText(titulo).closest('li') as HTMLElement;

beforeEach(() => {
    rpc.mockReset();
    auth.profile = { organization_id: 'org-teste' };
});

describe('AC1 a AC3 — três contagens, nomes e explicações', () => {
    const SECOES: Array<[string, Array<[string, string]>]> = [
        ['Cards criados', [['Leads (cards criados)', '142']]],
        [
            'Conversas do período',
            [
                ['Conversas que o lead começou', '93'],
                ['Conversas que a equipe começou', '26'],
                ['Conversas que a IA transferiu', '27'],
                ['Conversas sem resposta', '5'],
            ],
        ],
        ['Fechados no período', [['Viraram venda', '2'], ['Perdidos', '179']]],
    ];

    it.each(SECOES)('seção "%s": só as caixas dela, cada nome com o seu número', async (nome, pares) => {
        await montarComDados();
        const secao = within(screen.getByRole('region', { name: nome }));
        expect(secao.getAllByRole('listitem')).toHaveLength(pares.length);
        for (const [titulo, valor] of pares) {
            const item = secao.getByText(titulo).closest('li') as HTMLElement;
            expect(within(item).getByText(valor)).toBeTruthy();
            // AC3 — toda caixa tem explicação.
            expect(item.lastElementChild?.textContent?.length).toBeGreaterThan(20);
        }
    });

    it('diz que cards e conversas não se somam e mostra 93 + 26 = 119', async () => {
        const { container } = await montarComDados();
        expect(container.textContent).toContain('Cards e conversas são contagens diferentes: não se somam');
        expect(container.textContent).toContain('93 que o lead começou + 26 que a equipe começou = 119 conversas');
        expect(screen.getByText(/Recortes das conversas: não entram na soma/)).toBeTruthy();
    });

    it('não sobra nome antigo', async () => {
        const { container } = await montarComDados();
        ['Total de Leads', 'Leads que chegaram', 'Leads orgânicos', 'Leads transferidos', 'Ficaram sem resposta'].forEach(
            (t) => expect(container.textContent).not.toContain(t)
        );
    });

    it('explicações obrigatórias: percentual, automática, qualquer época, anúncio', async () => {
        await montarComDados();
        expect(caixa('Conversas sem resposta').textContent).toContain('5,4% das conversas que o lead começou');
        expect(caixa('Conversas que a equipe começou').textContent).toContain('Pode incluir mensagem automática');
        expect(caixa('Viraram venda').textContent).toContain('fechados no período, de qualquer época');
        expect(caixa('Perdidos').textContent).toContain('fechados no período, de qualquer época');
        expect(caixa('Conversas que o lead começou').textContent).toContain('origem do anúncio não é rastreada');
    });

    it('"7 dias mais hoje" aparece só no filtro de 7 dias', async () => {
        const { unmount } = await montarComDados({}, 'last_7_days');
        expect(screen.getByText(/são 7 dias mais hoje/)).toBeTruthy();
        unmount();
        await montarComDados({}, 'this_month');
        expect(screen.queryByText(/são 7 dias mais hoje/)).toBeNull();
    });
});

describe('AC4 e AC7 — o que fica escondido e o que continua', () => {
    it('"Mensagens enviadas" e "Leads por etapa" não aparecem', async () => {
        const { container } = await montarComDados();
        ['Mensagens enviadas', 'Enviadas pela IA', 'Enviadas por uma pessoa', '1288', '412', 'Leads por etapa', 'Etapa de teste'].forEach(
            (t) => expect(container.textContent).not.toContain(t)
        );
    });

    it('os dois avisos de cobertura continuam', async () => {
        const futuro = new Date(Date.now() + 86_400_000).toISOString();
        const { container } = await montarComDados({ coberturaDesde: futuro, coberturaDealsDesde: futuro });
        expect(container.textContent).toContain('começa antes do CRM');
        expect(container.textContent).toContain('"Leads (cards criados)" conta cards');
    });
});

describe('AC5 — erro visível', () => {
    it('erro sem dados: avisa que não é zero e não mostra número', async () => {
        rpc.mockResolvedValue(falha);
        montar();
        expect((await screen.findByRole('alert')).textContent).toContain(ERRO);
        expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    });

    it('resposta nula do banco também não vira zero nem some', async () => {
        rpc.mockResolvedValue({ data: null, error: null });
        montar();
        expect((await screen.findByRole('alert')).textContent).toContain(ERRO);
    });

    it('"Tentar de novo" busca outra vez e mostra os números', async () => {
        rpc.mockResolvedValueOnce(falha).mockResolvedValue(ok());
        montar();
        fireEvent.click(await screen.findByRole('button', { name: 'Tentar de novo' }));
        expect(await screen.findByText('142')).toBeTruthy();
        expect(screen.queryByRole('alert')).toBeNull();
        expect(rpc).toHaveBeenCalledTimes(2);
    });

    it('erro com dados antigos: números com aviso; a nova tentativa tira o aviso', async () => {
        const { client } = await montarComDados();
        expect(screen.queryByRole('alert')).toBeNull();

        rpc.mockResolvedValue(falha);
        await act(async () => {
            await client.refetchQueries();
        });
        expect((await screen.findByRole('alert')).textContent).toContain('podem estar desatualizados');
        expect(screen.getByText('142')).toBeTruthy();

        rpc.mockResolvedValue(ok({ totalLeads: 150 }));
        fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' }));
        expect(await screen.findByText('150')).toBeTruthy();
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });

    it('carregando', () => {
        rpc.mockReturnValue(new Promise(() => {}));
        montar();
        expect(screen.getByRole('status').textContent).toContain('Carregando');
    });

    it('sem organização: "Carregando", e a consulta não sai', () => {
        auth.profile = null;
        montar();
        expect(screen.getByRole('status').textContent).toContain('Carregando');
        expect(rpc).not.toHaveBeenCalled();
    });

    it('vazio: zeros de verdade, sem percentual e sem erro', async () => {
        const { container } = await montarComDados({
            totalLeads: 0, chegaram: 0, euAbordei: 0, chegaramAteMim: 0, semResposta: 0, ganhos: 0, perdidos: 0,
        });
        expect(screen.getByText('Nenhum card foi criado no funil neste período.')).toBeTruthy();
        expect(screen.getAllByText('0')).toHaveLength(7);
        expect(container.textContent).not.toContain('%');
        expect(screen.queryByRole('alert')).toBeNull();
    });
});

describe('AC6 — conferência na tela', () => {
    it('sem problema: nenhum aviso, mesmo com transferidas acima das conversas do lead', async () => {
        await montarComDados({ chegaramAteMim: 94 });
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('com problema: avisa e diz qual', async () => {
        await montarComDados({ semResposta: 94 });
        const alerta = screen.getByRole('alert').textContent;
        expect(alerta).toContain('não fecham');
        expect(alerta).toContain('conversas sem resposta (94) não podem passar');
    });
});
