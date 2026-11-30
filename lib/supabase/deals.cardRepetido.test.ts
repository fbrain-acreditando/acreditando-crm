/**
 * Story 2.78 (AC1, D1/D2) — o `dealsService`:
 *   • `update` devolve o erro do trigger `check_deal_duplicate` INTEIRO
 *     (`code` 23505 + a frase do banco), em vez de reembalar numa frase sobre
 *     "título" sem `code`. Os outros 23505 continuam como antes.
 *   • `buscarCardAbertoNaEtapa` filtra contato, etapa, deleted_at, aberto,
 *     o próprio card e a organização.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Chamada = [metodo: string, ...args: unknown[]];
interface Consulta {
  tabela: string;
  chamadas: Chamada[];
}

const h = vi.hoisted(() => ({
  consultas: [] as Consulta[],
  respostas: {} as Record<string, { data: unknown; error: unknown }>,
}));

vi.mock('./client', () => {
  const construtor = (tabela: string) => {
    const consulta: Consulta = { tabela, chamadas: [] };
    h.consultas.push(consulta);
    const proxy: any = new Proxy(
      {},
      {
        get(_alvo, prop: string) {
          if (prop === 'then') {
            const resposta = h.respostas[tabela] ?? { data: null, error: null };
            return (resolve: (v: unknown) => void) => resolve(resposta);
          }
          return (...args: unknown[]) => {
            consulta.chamadas.push([prop, ...args]);
            return proxy;
          };
        },
      }
    );
    return proxy;
  };
  return { supabase: { from: (tabela: string) => construtor(tabela) } };
});

import { dealsService } from './deals';

const DEAL = '55555555-5555-4555-8555-555555555555';
const OUTRO = '55555555-5555-4555-8555-555555555556';
const CONTATO = '44444444-4444-4444-8444-444444444444';
const ETAPA = '33333333-3333-4333-8333-333333333333';
const ORG = '66666666-6666-4666-8666-666666666666';

const FRASE_DO_TRIGGER =
  'Já existe um negócio para este contato no estágio "Profissional". Mova o negócio existente ou use outro contato.';

const argsDe = (c: Consulta, metodo: string) => c.chamadas.filter(([m]) => m === metodo).map(([, ...a]) => a);

beforeEach(() => {
  h.consultas.length = 0;
  h.respostas = {};
});

describe('AC1 — dealsService.update preserva o erro do trigger', () => {
  it('🎯 trigger check_deal_duplicate ⇒ sai com code 23505 e a frase ORIGINAL do banco', async () => {
    h.respostas.deals = { data: null, error: { code: '23505', message: FRASE_DO_TRIGGER, details: null, hint: null } };
    const { error } = await dealsService.update(DEAL, { status: ETAPA });
    expect((error as unknown as { code?: string }).code).toBe('23505');
    expect(error?.message).toBe(FRASE_DO_TRIGGER);
    expect(error?.message).not.toContain('com este título');
  });

  it('outro 23505 (sem a frase do trigger) continua com a mensagem de hoje', async () => {
    h.respostas.deals = {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "deals_meta_leadgen_id_uidx"' },
    };
    const { error } = await dealsService.update(DEAL, { status: ETAPA });
    expect(error?.message).toBe(
      'Já existe um negócio com este título para este contato. Altere o título ou selecione outro contato.'
    );
  });

  it('outros erros saem como vieram', async () => {
    const original = { code: '42501', message: 'permission denied' };
    h.respostas.deals = { data: null, error: original };
    const { error } = await dealsService.update(DEAL, { status: ETAPA });
    expect(error).toBe(original);
  });
});

describe('D2 — dealsService.buscarCardAbertoNaEtapa', () => {
  it('🎯 filtra contato, etapa, deleted_at, aberto, o próprio card e a organização', async () => {
    h.respostas.deals = {
      data: { id: OUTRO, title: 'Lead Fictício — LP', created_at: '2026-10-09T12:00:00Z' },
      error: null,
    };
    const { data, error } = await dealsService.buscarCardAbertoNaEtapa({
      contactId: CONTATO,
      stageId: ETAPA,
      exceptoId: DEAL,
      organizationId: ORG,
    });
    expect(error).toBeNull();
    expect(data).toEqual({ id: OUTRO, title: 'Lead Fictício — LP', createdAt: '2026-10-09T12:00:00Z' });

    const [c] = h.consultas.filter((x) => x.tabela === 'deals');
    expect(argsDe(c, 'is')).toEqual([['deleted_at', null]]);
    expect(argsDe(c, 'eq')).toEqual([
      ['contact_id', CONTATO],
      ['stage_id', ETAPA],
      ['is_won', false],
      ['is_lost', false],
      ['organization_id', ORG],
    ]);
    expect(argsDe(c, 'neq')).toEqual([['id', DEAL]]);
    expect(argsDe(c, 'limit')).toEqual([[1]]);
    expect(c.chamadas.map(([m]) => m)).toContain('maybeSingle');
  });

  it('não achou ⇒ data null, sem erro', async () => {
    h.respostas.deals = { data: null, error: null };
    const r = await dealsService.buscarCardAbertoNaEtapa({ contactId: CONTATO, stageId: ETAPA, exceptoId: DEAL });
    expect(r).toEqual({ data: null, error: null });
  });

  it('id inválido ⇒ não consulta o banco', async () => {
    const r = await dealsService.buscarCardAbertoNaEtapa({ contactId: 'x', stageId: ETAPA, exceptoId: DEAL });
    expect(r).toEqual({ data: null, error: null });
    expect(h.consultas).toHaveLength(0);
  });
});
