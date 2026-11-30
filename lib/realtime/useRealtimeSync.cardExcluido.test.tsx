/**
 * Story 2.78 (QA H1) — o soft delete chega pelo Realtime como UPDATE de `deals`.
 *
 * O hook real (`useRealtimeSync`) com um canal falso: o teste entrega o evento
 * como o Supabase entregaria e relê o `DEALS_VIEW_KEY`.
 *
 * Oráculo: com a regra antiga, o card ausente era "criado em outra aba" e
 * voltava ao quadro; o card presente só era mesclado (o `transformDeal` não
 * mapeia `deleted_at`) e continuava visível.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DealView } from '@/types';

type Ouvinte = (payload: Record<string, unknown>) => void;

const h = vi.hoisted(() => ({ ouvintes: {} as Record<string, (p: Record<string, unknown>) => void> }));

vi.mock('@/lib/supabase', () => {
  const canal = {
    on: (_tipo: string, filtro: { table: string }, cb: Ouvinte) => {
      h.ouvintes[filtro.table] = cb;
      return canal;
    },
    subscribe: () => canal,
  };
  return { supabase: { channel: () => canal, removeChannel: () => undefined } };
});

import { useRealtimeSync } from './useRealtimeSync';
import { aplicarUpdateDeDealNoQuadro } from './normalizeDealRow';
import { DEALS_VIEW_KEY, queryKeys } from '@/lib/query/queryKeys';

const PERDEDOR = 'd0000000-0000-4000-8000-000000000001';
const SOBREVIVENTE = 'd0000000-0000-4000-8000-000000000002';

function card(id: string, extra: Partial<DealView> = {}): DealView {
  return {
    id,
    title: 'Lead Fictício',
    status: 'stage-1',
    isWon: false,
    isLost: false,
    contactName: 'Lead Fictício',
    updatedAt: '2026-11-30T15:00:00.000Z',
    ...extra,
  } as unknown as DealView;
}

function linhaDoBanco(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    organization_id: 'org-1',
    title: 'Lead Fictício',
    stage_id: 'stage-1',
    is_won: false,
    is_lost: false,
    deleted_at: null,
    created_at: '2026-10-09T15:00:00.000Z',
    updated_at: '2026-11-30T15:05:00.000Z',
    ...extra,
  };
}

function montar(cache: DealView[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(DEALS_VIEW_KEY, cache);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  renderHook(() => useRealtimeSync(['deals']), { wrapper });
  const entregar = (linha: Record<string, unknown>) =>
    act(() => {
      h.ouvintes.deals({ eventType: 'UPDATE', schema: 'public', table: 'deals', new: linha, old: { id: linha.id } });
    });
  const ids = () => (queryClient.getQueryData(DEALS_VIEW_KEY) as DealView[]).map((d) => d.id);
  return { queryClient, entregar, ids };
}

beforeEach(() => {
  h.ouvintes = {};
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('H1 — UPDATE com deleted_at no Realtime', () => {
  it('🎯 corrida: a janela já tirou o card, depois chega o UPDATE com deleted_at ⇒ o card continua FORA', () => {
    const { queryClient, entregar, ids } = montar([card(PERDEDOR), card(SOBREVIVENTE)]);

    // A janela tira o card (D6) antes de o evento chegar.
    queryClient.setQueryData<DealView[]>(DEALS_VIEW_KEY, (old) => old!.filter((d) => d.id !== PERDEDOR));
    entregar(linhaDoBanco(PERDEDOR, { deleted_at: '2026-11-30T15:05:00.000Z' }));

    expect(ids()).toEqual([SOBREVIVENTE]);
  });

  it('🎯 outra aba / outra atendente: card presente + UPDATE com deleted_at ⇒ some do quadro', () => {
    const { queryClient, entregar, ids } = montar([card(PERDEDOR), card(SOBREVIVENTE)]);
    queryClient.setQueryData(queryKeys.deals.detail(PERDEDOR), card(PERDEDOR));

    entregar(linhaDoBanco(PERDEDOR, { deleted_at: '2026-11-30T15:05:00.000Z' }));

    expect(ids()).toEqual([SOBREVIVENTE]);
    expect(queryClient.getQueryData(queryKeys.deals.detail(PERDEDOR))).toBeUndefined();
  });

  it('exclusão com updated_at mais antigo que o cache também tira o card (exclusão não volta)', () => {
    const { entregar, ids } = montar([card(PERDEDOR, { updatedAt: '2026-11-30T16:00:00.000Z' })]);
    entregar(linhaDoBanco(PERDEDOR, { deleted_at: '2026-11-30T15:05:00.000Z' }));
    expect(ids()).toEqual([]);
  });

  it('UPDATE comum continua: mescla o presente e insere o ausente (comportamento da 2.29)', () => {
    const { queryClient, entregar, ids } = montar([card(SOBREVIVENTE)]);
    entregar(linhaDoBanco(SOBREVIVENTE, { title: 'Título novo' }));
    entregar(linhaDoBanco(PERDEDOR));
    expect(ids()).toEqual([SOBREVIVENTE, PERDEDOR]);
    const cache = queryClient.getQueryData(DEALS_VIEW_KEY) as DealView[];
    expect(cache[0].title).toBe('Título novo');
    expect(cache[0].contactName).toBe('Lead Fictício');
  });
});

describe('aplicarUpdateDeDealNoQuadro (regra pura)', () => {
  it('excluído e ausente ⇒ devolve o mesmo array (nada muda)', () => {
    const cache = [card(SOBREVIVENTE)];
    expect(aplicarUpdateDeDealNoQuadro(cache, linhaDoBanco(PERDEDOR, { deleted_at: '2026-11-30T15:05:00Z' }))).toBe(cache);
  });

  it('linha mais velha que o cache, sem exclusão ⇒ descartada', () => {
    const cache = [card(PERDEDOR, { updatedAt: '2026-11-30T16:00:00.000Z', title: 'Atual' })];
    const r = aplicarUpdateDeDealNoQuadro(cache, linhaDoBanco(PERDEDOR, { title: 'Velho' }));
    expect(r[0].title).toBe('Atual');
  });
});
