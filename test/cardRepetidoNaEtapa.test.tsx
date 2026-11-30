/**
 * Story 2.78 — o card que volta porque já existe outro na etapa (AC2, AC3, AC4, D6).
 *
 * O `useMoveDeal` real + a janela real (`JanelaCardRepetido`) + o `ToastProvider`
 * real, como o oráculo da 2.37 (`moverCardAvisaQuandoFalha.test.tsx`). Mockados:
 * o `dealsService` (Supabase falso), o roteador do Next e o `fetch` da rota.
 *
 * Nomes de lead fictícios.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, render, renderHook, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from '@/context/ToastContext';
import { useMoveDeal, useMoveDealSimple } from '@/lib/query/hooks/useMoveDeal';
import { ehCardRepetidoNaEtapa } from '@/features/deals/avisoDeMovimentacao';
import { DEALS_VIEW_KEY } from '@/lib/query/queryKeys';
import { JanelaCardRepetido } from '@/features/deals/components/JanelaCardRepetido';
import { useCardRepetido } from '@/store/cardRepetido';
import type { Board, Deal } from '@/types';

const h = vi.hoisted(() => ({
  update: vi.fn(),
  buscar: vi.fn(),
  push: vi.fn(),
  pathname: '/boards',
}));

vi.mock('@/lib/supabase', () => ({
  dealsService: {
    update: (...a: unknown[]) => h.update(...a),
    buscarCardAbertoNaEtapa: (...a: unknown[]) => h.buscar(...a),
  },
}));
vi.mock('@/lib/supabase/boards', () => ({ boardsService: { get: vi.fn() } }));
vi.mock('@/lib/supabase/activities', () => ({ activitiesService: { create: vi.fn(async () => ({})) } }));
vi.mock('@/lib/supabase/contacts', () => ({ contactsService: { update: vi.fn(async () => ({})) } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  usePathname: () => h.pathname,
}));

const PERDEDOR = 'd0000000-0000-4000-8000-000000000001';
const EXISTENTE = 'd0000000-0000-4000-8000-000000000002';
const CONTATO = 'c0000000-0000-4000-8000-00000000000c';
const LEAD_NOVO = 'f0000000-0000-4000-8000-000000000001';
const PROFISSIONAL = 'f0000000-0000-4000-8000-000000000002';

const ERRO_DO_TRIGGER = Object.assign(
  new Error('Já existe um negócio para este contato no estágio "Profissional". Mova o negócio existente.'),
  { code: '23505' }
);

const board = {
  id: 'board-1',
  stages: [
    { id: LEAD_NOVO, name: 'Lead novo', label: 'Lead novo' },
    { id: PROFISSIONAL, name: 'Profissional', label: 'Profissional' },
  ],
} as unknown as Board;

const deal = {
  id: PERDEDOR,
  title: 'Maria Fictícia — LP',
  contactId: CONTATO,
  contactName: 'Maria Fictícia',
  status: LEAD_NOVO,
  isWon: false,
  isLost: false,
} as unknown as Deal;

function montar({ comJanela = true }: { comJanela?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(DEALS_VIEW_KEY, [
    { ...deal },
    { id: EXISTENTE, title: 'Maria Fictícia — WhatsApp', contactId: CONTATO, status: PROFISSIONAL },
  ]);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        {children}
        {comJanela && <JanelaCardRepetido />}
      </ToastProvider>
    </QueryClientProvider>
  );
  const hook = renderHook(() => useMoveDeal(), { wrapper });
  return { ...hook, queryClient };
}

async function moverParaProfissional(result: { current: ReturnType<typeof useMoveDeal> }) {
  await act(async () => {
    result.current.mutate({ dealId: PERDEDOR, targetStageId: PROFISSIONAL, deal, board });
  });
}

/** Erros são `alert`; sucesso é `status` (ToastProvider). */
const textoDosAvisos = () =>
  [...screen.queryAllByRole('alert'), ...screen.queryAllByRole('status')]
    .map((n) => n.textContent ?? '')
    .join(' | ');

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  useCardRepetido.setState({ pendente: null, cardAbertoId: null });
  h.pathname = '/boards';
  h.update.mockResolvedValue({ error: ERRO_DO_TRIGGER });
  h.buscar.mockResolvedValue({
    data: { id: EXISTENTE, title: 'Maria Fictícia — WhatsApp', createdAt: '2026-10-09T15:00:00Z' },
    error: null,
  });
});

describe('AC2 — a janela no lugar do toast genérico', () => {
  it('🎯 abre a janela com a etapa e o título do card existente; o aviso da 2.37 NÃO aparece', async () => {
    const { result } = montar();
    await moverParaProfissional(result);

    const janela = await screen.findByRole('dialog');
    expect(janela.textContent).toContain('Maria Fictícia já tem um card em "Profissional"');
    expect(janela.textContent).toContain('Maria Fictícia — WhatsApp');
    expect(janela.textContent).toContain('criado em 09/10');
    expect(screen.getByRole('button', { name: 'Abrir o card existente' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Juntar os dois cards' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancelar' })).toBeInTheDocument();

    expect(textoDosAvisos()).not.toContain('Não foi possível mover o card');

    // A busca do card existente usou contato, etapa de destino e o card movido.
    expect(h.buscar).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: CONTATO, stageId: PROFISSIONAL, exceptoId: PERDEDOR })
    );
  });
});

describe('AC3 — fallbacks', () => {
  it('card existente não achado ⇒ toast novo, sem "tente de novo", sem janela', async () => {
    h.buscar.mockResolvedValue({ data: null, error: null });
    const { result } = montar();
    await moverParaProfissional(result);

    await waitFor(() => expect(textoDosAvisos()).toContain('Este lead já tem outro card em "Profissional"'));
    expect(textoDosAvisos()).not.toContain('tente de novo');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('busca falhou ⇒ o mesmo toast novo', async () => {
    h.buscar.mockResolvedValue({ data: null, error: new Error('falhou') });
    const { result } = montar();
    await moverParaProfissional(result);
    await waitFor(() => expect(textoDosAvisos()).toContain('Procure o card do lead nessa coluna'));
  });

  it('sem janela montada ⇒ toast novo (nunca silêncio)', async () => {
    const { result } = montar({ comJanela: false });
    await moverParaProfissional(result);
    await waitFor(() => expect(textoDosAvisos()).toContain('Este lead já tem outro card em "Profissional"'));
    expect(useCardRepetido.getState().pendente).toBeNull();
  });

  it('outro erro ⇒ o aviso da 2.37, como hoje, e não procura card', async () => {
    h.update.mockResolvedValue({ error: new Error('violates row-level security policy') });
    const { result } = montar();
    await moverParaProfissional(result);
    await waitFor(() => expect(textoDosAvisos()).toContain('Não foi possível mover o card para "Profissional"'));
    expect(h.buscar).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('o card volta para a coluna de origem no cache (rollback continua)', async () => {
    const { result, queryClient } = montar();
    await moverParaProfissional(result);
    await screen.findByRole('dialog');
    const cache = queryClient.getQueryData(DEALS_VIEW_KEY) as { id: string; status: string }[];
    expect(cache.find((d) => d.id === PERDEDOR)?.status).toBe(LEAD_NOVO);
  });
});

describe('AC4 — abrir o card existente', () => {
  it('🎯 do quadro: abre o DealDetailModal do card existente (?deal=) e fecha a janela', async () => {
    const { result } = montar();
    await moverParaProfissional(result);
    fireEvent.click(await screen.findByRole('button', { name: 'Abrir o card existente' }));
    expect(h.push).toHaveBeenCalledWith(`/boards?deal=${EXISTENTE}`);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a partir do cockpit: a janela também aparece e abre o card existente', async () => {
    h.pathname = `/deals/${PERDEDOR}/cockpit`;
    const { result } = montar();
    await moverParaProfissional(result);
    fireEvent.click(await screen.findByRole('button', { name: 'Abrir o card existente' }));
    expect(h.push).toHaveBeenCalledWith(`/boards?deal=${EXISTENTE}`);
  });

  it('Cancelar fecha sem navegar', async () => {
    const { result } = montar();
    await moverParaProfissional(result);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.push).not.toHaveBeenCalled();
  });
});

describe('D6 — juntar pela janela', () => {
  function respostaDaRota(status: number, corpo: unknown) {
    const fetchFalso = vi.fn(async () => new Response(JSON.stringify(corpo), { status }));
    vi.stubGlobal('fetch', fetchFalso);
    return fetchFalso;
  }

  it('🎯 chama a rota, avisa, tira o card que saiu do quadro e abre o que ficou se o que saiu estava aberto', async () => {
    const fetchFalso = respostaDaRota(200, { ok: true });
    useCardRepetido.setState({ cardAbertoId: PERDEDOR });
    const { result, queryClient } = montar();
    await moverParaProfissional(result);
    fireEvent.click(await screen.findByRole('button', { name: 'Juntar os dois cards' }));

    await waitFor(() =>
      expect(textoDosAvisos()).toContain('Cards juntados. O card de "Profissional" ficou com tudo.')
    );
    expect(fetchFalso).toHaveBeenCalledWith(
      '/api/deals/juntar-repetido',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ perdedorId: PERDEDOR, sobreviventeId: EXISTENTE }) })
    );
    const cache = queryClient.getQueryData(DEALS_VIEW_KEY) as { id: string }[];
    expect(cache.map((d) => d.id)).toEqual([EXISTENTE]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.push).toHaveBeenCalledWith(`/boards?deal=${EXISTENTE}`);
    vi.unstubAllGlobals();
  });

  it('card que saiu não estava aberto ⇒ não navega', async () => {
    respostaDaRota(200, { ok: true });
    const { result } = montar();
    await moverParaProfissional(result);
    fireEvent.click(await screen.findByRole('button', { name: 'Juntar os dois cards' }));
    await waitFor(() => expect(textoDosAvisos()).toContain('Cards juntados'));
    expect(h.push).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('no cockpit do card que saiu ⇒ vai para o cockpit do que ficou', async () => {
    respostaDaRota(200, { ok: true });
    h.pathname = `/deals/${PERDEDOR}/cockpit`;
    const { result } = montar();
    await moverParaProfissional(result);
    fireEvent.click(await screen.findByRole('button', { name: 'Juntar os dois cards' }));
    await waitFor(() => expect(h.push).toHaveBeenCalledWith(`/deals/${EXISTENTE}/cockpit`));
    vi.unstubAllGlobals();
  });

  it('a rota recusou ⇒ mostra o texto da rota e o card continua no quadro', async () => {
    respostaDaRota(409, { error: 'Este card tem uma análise da IA em andamento. Tente juntar daqui a alguns minutos.' });
    const { result, queryClient } = montar();
    await moverParaProfissional(result);
    fireEvent.click(await screen.findByRole('button', { name: 'Juntar os dois cards' }));
    await waitFor(() => expect(textoDosAvisos()).toContain('análise da IA em andamento'));
    const cache = queryClient.getQueryData(DEALS_VIEW_KEY) as { id: string }[];
    expect(cache.map((d) => d.id)).toContain(PERDEDOR);
    vi.unstubAllGlobals();
  });
});

describe('QA M1 — cockpit: um aviso só', () => {
  it('🎯 o moveDeal do cockpit rejeita com o erro reconhecível ⇒ o catch do cockpit pula o 2º aviso; a janela abre', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          {children}
          <JanelaCardRepetido />
        </ToastProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(() => useMoveDealSimple(board), { wrapper });

    let rejeitado: unknown = null;
    await act(async () => {
      try {
        await result.current.moveDeal(deal, PROFISSIONAL);
      } catch (e) {
        rejeitado = e;
      }
    });

    // É exatamente o que o `catch` de `DealCockpitClient.handleStageChange` recebe.
    expect(ehCardRepetidoNaEtapa(rejeitado)).toBe(true);
    await screen.findByRole('dialog');
    expect(textoDosAvisos()).not.toContain('Não foi possível mover');
  });
});

describe('janela fora do hook', () => {
  it('sem pendência, não renderiza nada', () => {
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <JanelaCardRepetido />
        </ToastProvider>
      </QueryClientProvider>
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useCardRepetido.getState().janelasMontadas).toBe(1);
  });
});
