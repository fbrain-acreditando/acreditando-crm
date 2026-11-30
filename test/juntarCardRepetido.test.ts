// @vitest-environment node
/**
 * Story 2.78 — rota `POST /api/deals/juntar-repetido` (AC5–AC8).
 *
 * Roda contra o Supabase em memória (`test/helpers/fakeSupabase`), que guarda as
 * linhas e aplica o trigger `check_deal_duplicate`. Os testes RELEEM o estado e
 * afirmam valores (Rule 7). Cada escrita é etiquetada com o cliente que a fez
 * (`sessao` = sessão do usuário, RLS vale; `admin` = service role), para provar
 * que `deal_activities` e `audit_logs` vão pelo service role e o resto não.
 *
 * Nomes de lead fictícios.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSupabase } from './helpers/fakeSupabase';

const h = vi.hoisted(() => ({
  user: null as { id: string } | null,
  db: null as unknown,
  escritas: [] as string[],
}));

/** Cliente que anota `<cliente>:<tabela>:<operação>` em cada escrita. */
function etiquetado(nome: string) {
  return {
    from(tabela: string) {
      const q = (h.db as FakeSupabase).from(tabela) as unknown as Record<string, unknown>;
      return new Proxy(q, {
        get(alvo, prop: string) {
          const v = alvo[prop];
          if (['insert', 'update', 'upsert', 'delete'].includes(prop)) {
            return (...args: unknown[]) => {
              h.escritas.push(`${nome}:${tabela}:${prop}`);
              return (v as (...a: unknown[]) => unknown).apply(alvo, args);
            };
          }
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(alvo) : v;
        },
      });
    },
  };
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
    from: (t: string) => etiquetado('sessao').from(t),
  }),
}));
vi.mock('@/lib/supabase/staticAdminClient', () => ({
  createStaticAdminClient: () => etiquetado('admin'),
}));

import { POST } from '@/app/api/deals/juntar-repetido/route';
import { TITULO_DA_NOTA_DE_JUNCAO, TEXTOS_DA_JUNCAO, idDaNota } from '@/lib/deals/juntarCardRepetido';

const ORG = '0b5c3f9e-1111-4111-8111-000000000001';
const OUTRA_ORG = '0b5c3f9e-1111-4111-8111-000000000002';
const USER = 'a0000000-0000-4000-8000-00000000000a';
const CONTATO = 'c0000000-0000-4000-8000-00000000000c';
const OUTRO_CONTATO = 'c0000000-0000-4000-8000-0000000000cc';
const PERDEDOR = 'd0000000-0000-4000-8000-000000000001';
const SOBREVIVENTE = 'd0000000-0000-4000-8000-000000000002';
const ETAPA_LEAD_NOVO = 'f0000000-0000-4000-8000-000000000001';
const ETAPA_PROFISSIONAL = 'f0000000-0000-4000-8000-000000000002';

let db: FakeSupabase;

function card(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    organization_id: ORG,
    contact_id: CONTATO,
    stage_id: ETAPA_LEAD_NOVO,
    title: 'Lead Fictício — WhatsApp',
    tags: [] as string[],
    is_won: false,
    is_lost: false,
    deleted_at: null,
    created_at: '2026-10-09T15:00:00.000Z',
    updated_at: '2026-10-09T15:00:00.000Z',
    ...extra,
  };
}

function montarBanco() {
  db = new FakeSupabase();
  h.db = db;
  h.user = { id: USER };
  h.escritas = [];
  db.tabelas.profiles = [{ id: USER, organization_id: ORG }];
  db.tabelas.board_stages = [
    { id: ETAPA_LEAD_NOVO, name: 'Lead novo' },
    { id: ETAPA_PROFISSIONAL, name: 'Profissional' },
  ];
  db.tabelas.deals = [
    card(PERDEDOR, { title: 'Lead Fictício — LP', tags: ['lp', 'quente'], created_at: '2026-11-30T15:41:00.000Z' }),
    card(SOBREVIVENTE, { stage_id: ETAPA_PROFISSIONAL, tags: ['quente'] }),
  ];
  db.tabelas.activities = [
    { id: 'a1', organization_id: ORG, deal_id: PERDEDOR, type: 'NOTE', title: 'nota antiga', description: 'x' },
    { id: 'a2', organization_id: ORG, deal_id: PERDEDOR, type: 'CALL', title: 'ligação', description: '' },
  ];
  db.tabelas.deal_notes = [{ id: 'n1', deal_id: PERDEDOR, content: 'nota' }];
  db.tabelas.deal_activities = [{ id: 'da1', organization_id: ORG, deal_id: PERDEDOR }];
  db.tabelas.deal_files = [{ id: 'f1', deal_id: PERDEDOR, file_name: 'exame.pdf' }];
  db.tabelas.deal_items = [{ id: 'i1', organization_id: ORG, deal_id: PERDEDOR, name: 'Avaliação' }];
  db.tabelas.ai_pending_evaluations = [];
  db.tabelas.ai_pending_lead_scores = [];
  db.tabelas.ai_pending_stage_advances = [];
  db.tabelas.audit_logs = [];
}

const pedir = (corpo: unknown = { perdedorId: PERDEDOR, sobreviventeId: SOBREVIVENTE }) =>
  new Request('http://localhost/api/deals/juntar-repetido', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(corpo),
  });

const deal = (id: string) => db.tabelas.deals.find((d) => d.id === id)!;
const notasDeJuncao = () =>
  db.tabelas.activities.filter((a) => a.deal_id === SOBREVIVENTE && a.title === TITULO_DA_NOTA_DE_JUNCAO);

beforeEach(() => {
  montarBanco();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('AC5 — caminho feliz', () => {
  it('move as 5 tabelas filhas, une etiquetas, grava 1 nota, exclui o perdedor POR ÚLTIMO e relê', async () => {
    const r = await POST(pedir());
    const corpo = await r.json();

    expect(r.status).toBe(200);
    expect(corpo.ok).toBe(true);
    expect(corpo.linhasMovidas).toEqual({
      activities: 2,
      deal_notes: 1,
      deal_activities: 1,
      deal_files: 1,
      deal_items: 1,
    });

    // Releitura do estado: nada ficou no card que saiu.
    for (const t of ['activities', 'deal_notes', 'deal_activities', 'deal_files', 'deal_items']) {
      expect(db.tabelas[t].filter((l) => l.deal_id === PERDEDOR)).toHaveLength(0);
    }
    expect(deal(SOBREVIVENTE).tags).toEqual(['quente', 'lp']);
    expect(deal(PERDEDOR).deleted_at).toBeTruthy();
    expect(deal(SOBREVIVENTE).deleted_at).toBeNull();
    // A etapa do card que fica não muda — e nem é escrita.
    expect(deal(SOBREVIVENTE).stage_id).toBe(ETAPA_PROFISSIONAL);
    const escritasEmDeals = db.escritas.filter((e) => e.tabela === 'deals');
    expect(escritasEmDeals.every((e) => !('stage_id' in (e.payload ?? {})))).toBe(true);

    // A nota.
    const notas = notasDeJuncao();
    expect(notas).toHaveLength(1);
    expect(notas[0]).toMatchObject({
      type: 'NOTE',
      completed: true,
      owner_id: USER,
      organization_id: ORG,
      contact_id: CONTATO,
    });
    expect(notas[0].date).toBeTruthy();
    expect(notas[0].description).toContain('Título original do card: Lead Fictício — LP');
    expect(notas[0].description).toContain('Etapa em que estava: Lead novo');
    expect(notas[0].description).toContain('30/11/2026 12:41');
    expect(notas[0].description).toContain(`ref. 2.78/${PERDEDOR}`);

    // Ordem: o soft delete do perdedor é a última escrita antes do registro.
    const semAudit = h.escritas.filter((e) => !e.includes('audit_logs'));
    expect(semAudit[semAudit.length - 1]).toBe('sessao:deals:update');
    const ultimoDeals = db.escritas.filter((e) => e.tabela === 'deals').pop();
    expect(ultimoDeals?.payload).toHaveProperty('deleted_at');
    expect(h.escritas[h.escritas.length - 1]).toBe('admin:audit_logs:insert');

    // deal_activities pelo service role (sem policy de UPDATE); o resto pela sessão.
    expect(h.escritas).toContain('admin:deal_activities:update');
    expect(h.escritas).not.toContain('sessao:deal_activities:update');
    for (const t of ['activities', 'deal_notes', 'deal_files', 'deal_items']) {
      expect(h.escritas).toContain(`sessao:${t}:update`);
      expect(h.escritas).not.toContain(`admin:${t}:update`);
    }
  });

  it('deal_activities pelo service role só muda as linhas da organização dela', async () => {
    db.tabelas.deal_activities.push({ id: 'da-outra', organization_id: OUTRA_ORG, deal_id: PERDEDOR });
    await POST(pedir());
    expect(db.tabelas.deal_activities.find((l) => l.id === 'da-outra')?.deal_id).toBe(PERDEDOR);
    expect(db.tabelas.deal_activities.find((l) => l.id === 'da1')?.deal_id).toBe(SOBREVIVENTE);
  });
});

describe('AC6 — recusas sem nenhuma escrita', () => {
  const semEscrita = () => {
    expect(h.escritas).toEqual([]);
    expect(db.escritas).toEqual([]);
  };

  it('401 sem sessão, com texto em português (QA L4)', async () => {
    h.user = null;
    const r = await POST(pedir());
    expect(r.status).toBe(401);
    expect((await r.json()).error).toBe('Sua sessão expirou. Entre de novo no CRM.');
    semEscrita();
  });

  it('403 de outra origem, com texto em português (QA L4)', async () => {
    const r = await POST(
      new Request('http://localhost/api/deals/juntar-repetido', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://outro-site.example', host: 'localhost' },
        body: JSON.stringify({ perdedorId: PERDEDOR, sobreviventeId: SOBREVIVENTE }),
      })
    );
    expect(r.status).toBe(403);
    const texto = (await r.json()).error as string;
    expect(texto).toContain('recusado por segurança');
    expect(texto).not.toMatch(/forbidden/i);
    semEscrita();
  });

  it('🎯 QA L3 — o lead tem OUTRO card aberto na etapa de origem ⇒ 409 claro, nada escrito', async () => {
    db.tabelas.deals.push(card('d0000000-0000-4000-8000-000000000003', { title: 'Lead Fictício — outro' }));
    const r = await POST(pedir());
    expect(r.status).toBe(409);
    const texto = (await r.json()).error as string;
    expect(texto).toBe(TEXTOS_DA_JUNCAO.outroCardNaOrigem('Lead novo'));
    expect(texto).toContain('mais um card aberto em "Lead novo"');
    expect(texto.toLowerCase()).not.toContain('tente');
    semEscrita();
  });

  it('409 quando um dos cards é de outra organização', async () => {
    deal(SOBREVIVENTE).organization_id = OUTRA_ORG;
    const r = await POST(pedir());
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe(TEXTOS_DA_JUNCAO.naoEncontrado);
    semEscrita();
  });

  it('409 quando os contatos são diferentes', async () => {
    deal(SOBREVIVENTE).contact_id = OUTRO_CONTATO;
    const r = await POST(pedir());
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe(TEXTOS_DA_JUNCAO.contatosDiferentes);
    semEscrita();
  });

  it('409 quando é o mesmo card', async () => {
    const r = await POST(pedir({ perdedorId: PERDEDOR, sobreviventeId: PERDEDOR }));
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe(TEXTOS_DA_JUNCAO.mesmoCard);
    semEscrita();
  });

  it('409 quando um dos cards já foi excluído', async () => {
    deal(PERDEDOR).deleted_at = '2026-11-30T16:00:00.000Z';
    const r = await POST(pedir());
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe(TEXTOS_DA_JUNCAO.excluido);
    semEscrita();
  });

  it.each([
    ['perdedor ganho', PERDEDOR, { is_won: true }],
    ['sobrevivente perdido', SOBREVIVENTE, { is_lost: true }],
  ])('409 quando o %s', async (_n, id, campos) => {
    Object.assign(deal(id as string), campos);
    const r = await POST(pedir());
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe(TEXTOS_DA_JUNCAO.fechado);
    semEscrita();
  });

  it.each(['ai_pending_evaluations', 'ai_pending_lead_scores', 'ai_pending_stage_advances'])(
    '409 com item pendente em %s para o card que sai',
    async (fila) => {
      db.tabelas[fila].push({ id: 'q1', organization_id: ORG, deal_id: PERDEDOR, status: 'processing' });
      const r = await POST(pedir());
      expect(r.status).toBe(409);
      expect((await r.json()).error).toBe(TEXTOS_DA_JUNCAO.filaDaIa);
      semEscrita();
    }
  );

  it('item já concluído na fila da IA não trava', async () => {
    db.tabelas.ai_pending_lead_scores.push({ id: 'q1', organization_id: ORG, deal_id: PERDEDOR, status: 'completed' });
    const r = await POST(pedir());
    expect(r.status).toBe(200);
  });

  it('422 com ids inválidos', async () => {
    const r = await POST(pedir({ perdedorId: 'x', sobreviventeId: SOBREVIVENTE }));
    expect(r.status).toBe(422);
    semEscrita();
  });
});

describe('AC7 — falha no meio', () => {
  it('erro ao mover uma tabela filha ⇒ 500, perdedor NÃO excluído; repetir termina a junção', async () => {
    db.falharProxima('deal_files', 'update', { message: 'falha simulada' });
    const r1 = await POST(pedir());
    expect(r1.status).toBe(500);
    expect((await r1.json()).error).toContain('Nenhum card foi excluído');
    expect(deal(PERDEDOR).deleted_at).toBeNull();
    expect(notasDeJuncao()).toHaveLength(0);

    const r2 = await POST(pedir());
    expect(r2.status).toBe(200);
    expect(deal(PERDEDOR).deleted_at).toBeTruthy();
    expect(db.tabelas.deal_files.filter((l) => l.deal_id === PERDEDOR)).toHaveLength(0);
    expect(notasDeJuncao()).toHaveLength(1);
  });

  it('UPDATE que muda 0 linhas em silêncio (RLS) é falha, não sucesso', async () => {
    // Antes do UPDATE de deal_activities, as linhas "somem" para quem atualiza.
    db.antesDaProxima('deal_activities', 'update', () => {
      for (const l of db.tabelas.deal_activities) l.deal_id = 'escondida';
    });
    const r = await POST(pedir());
    expect(r.status).toBe(500);
    expect(deal(PERDEDOR).deleted_at).toBeNull();
  });

  it('falha no soft delete depois da nota ⇒ repetir não grava a nota de novo', async () => {
    db.falharProxima('deals', 'update', { message: 'falha simulada' }); // 1º update de deals = etiquetas
    const r1 = await POST(pedir());
    expect(r1.status).toBe(500);

    // Agora as etiquetas passam e a falha cai no soft delete (depois da nota).
    deal(SOBREVIVENTE).tags = ['quente', 'lp'];
    db.falharProxima('deals', 'update', { message: 'falha simulada' });
    const r2 = await POST(pedir());
    expect(r2.status).toBe(500);
    expect(deal(PERDEDOR).deleted_at).toBeNull();
    expect(notasDeJuncao()).toHaveLength(1);

    const r3 = await POST(pedir());
    expect(r3.status).toBe(200);
    expect(notasDeJuncao()).toHaveLength(1);
    expect(deal(PERDEDOR).deleted_at).toBeTruthy();
  });
});

describe('QA rodada 1 — L2, L3 (corrida), L5', () => {
  it('🎯 L2 — a nota usa o `label` da etapa (o que a tela mostra), com o `name` de reserva', async () => {
    db.tabelas.board_stages[0] = { id: ETAPA_LEAD_NOVO, name: 'Lead novo', label: 'Novos contatos' };
    await POST(pedir());
    expect(notasDeJuncao()[0].description).toContain('Etapa em que estava: Novos contatos');
  });

  it('🎯 L3 — a trava dispara só na exclusão (corrida) ⇒ 409 claro, sem "tente de novo"', async () => {
    deal(PERDEDOR).tags = ['quente']; // sem etiqueta nova: o 1º update de deals é a exclusão
    db.antesDaProxima('deals', 'update', () => {
      db.tabelas.deals.push(card('d0000000-0000-4000-8000-000000000003', { title: 'Lead Fictício — outro' }));
    });
    const r = await POST(pedir());
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe(TEXTOS_DA_JUNCAO.outroCardNaOrigem('Lead novo'));
    expect(deal(PERDEDOR).deleted_at).toBeNull();
    expect(db.tabelas.audit_logs.at(-1)?.details.resultado).toBe('recusado_outro_card_na_origem');
  });

  it('🎯 L5 — junção simultânea: a nota tem id fixo e não duplica; o card já excluído pela outra termina em 200', async () => {
    db.antesDaProxima('activities', 'upsert', () => {
      // A outra junção gravou a nota (mesmo id) entre a leitura e a gravação desta.
      db.tabelas.activities.push({
        id: idDaNota(PERDEDOR),
        organization_id: ORG,
        deal_id: SOBREVIVENTE,
        type: 'NOTE',
        title: TITULO_DA_NOTA_DE_JUNCAO,
        description: `… (ref. 2.78/${PERDEDOR})`,
      });
    });
    db.antesDaProxima('deals', 'update', () => undefined); // etiquetas
    db.antesDaProxima('deals', 'update', () => {
      deal(PERDEDOR).deleted_at = '2026-11-30T15:05:00.000Z'; // a outra junção excluiu antes
    });
    const r = await POST(pedir());
    expect(r.status).toBe(200);
    expect(notasDeJuncao()).toHaveLength(1);
    expect(notasDeJuncao()[0].id).toBe(idDaNota(PERDEDOR));
  });

  it('o id da nota é determinístico por card que sai', () => {
    expect(idDaNota(PERDEDOR)).toBe(idDaNota(PERDEDOR.toUpperCase()));
    expect(idDaNota(PERDEDOR)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(idDaNota(PERDEDOR)).not.toBe(idDaNota(SOBREVIVENTE));
  });
});

describe('AC8 — registro em audit_logs', () => {
  it('grava card_repetido_juntado pelo service role, sem nome, telefone ou e-mail', async () => {
    db.tabelas.contacts.push({
      id: CONTATO,
      organization_id: ORG,
      name: 'Lead Fictício',
      phone: '+5511900000000',
      email: 'ficticio@example.com',
    });
    await POST(pedir());

    expect(h.escritas).toContain('admin:audit_logs:insert');
    expect(h.escritas).not.toContain('sessao:audit_logs:insert');
    const logs = db.tabelas.audit_logs;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: 'card_repetido_juntado',
      organization_id: ORG,
      user_id: USER,
      resource_id: SOBREVIVENTE,
    });
    expect(logs[0].details).toMatchObject({
      resultado: 'ok',
      perdedorId: PERDEDOR,
      sobreviventeId: SOBREVIVENTE,
      estagioId: ETAPA_PROFISSIONAL,
    });
    const texto = JSON.stringify(logs[0].details);
    expect(texto).not.toContain('Lead Fictício');
    expect(texto).not.toContain('5511900000000');
    expect(texto).not.toContain('@example.com');
  });
});
