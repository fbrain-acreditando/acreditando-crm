// @vitest-environment node
/**
 * Story 2.83 — AC13 (recusa na conversa aposentada, no envio e no reenvio), AC1 (a
 * sincronização não grava código) e AC15 (a migration). As rotas rodam de verdade
 * contra o Supabase em memória. Dados inventados.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSupabase } from './helpers/fakeSupabase';

const h = vi.hoisted(() => ({
  db: null as unknown,
  depois: [] as Array<() => Promise<void>>,
  enviar: null as unknown as (...a: unknown[]) => unknown,
  chats: [] as unknown[],
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1', app_metadata: { organization_id: 'org-1' } } }, error: null }) },
    from: (t: string) => (h.db as FakeSupabase).from(t),
  }),
}));
vi.mock('@/lib/supabase/staticAdminClient', () => ({ createStaticAdminClient: () => h.db }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (fn: () => Promise<void>) => h.depois.push(fn),
}));
vi.mock('@/lib/messaging', () => ({
  getChannelRouter: () => ({ sendMessage: (...a: unknown[]) => h.enviar(...a) }),
  transformMessage: (m: unknown) => m,
}));
vi.mock('@/lib/messaging/providers/whatsapp/gptmaker.provider', () => ({
  GptMakerWhatsAppProvider: class {
    initialize = async () => {};
    listChats = async () => h.chats;
    fetchChatMessages = async () => [];
  },
}));

import { POST as ENVIAR } from '@/app/api/messaging/messages/route';
import { POST as REENVIAR } from '@/app/api/messaging/messages/[messageId]/retry/route';
import { POST as SINCRONIZAR } from '@/app/api/messaging/channels/[id]/gptmaker/sync/route';
import { invalidateConversationCache } from '@/lib/messaging/conversation-cache';
import {
  CONTATO_SEM_NOME,
  SUFIXO_SUCEDIDA,
  TEXTO_CONVERSA_SUCEDIDA,
  ehConversaAposentada,
  nomeVisivel,
} from '@/lib/messaging/conversa-sem-telefone';
import { CONTATO_SEM_NOME as DA_EDGE } from '../supabase/functions/messaging-webhook-gptmaker/contact';

const LID = 'PFX-150439900001486@lid';
const CANAL = { id: 'canal-1', channel_type: 'whatsapp', provider: 'gptmaker', organization_id: 'org-1' };
let db: FakeSupabase;

beforeEach(() => {
  db = new FakeSupabase();
  h.db = db;
  h.depois = [];
  h.enviar = vi.fn(async () => ({ success: true, externalMessageId: 'ext' }));
  db.tabelas.profiles = [{ id: 'user-1', organization_id: 'org-1', role: 'admin' }];
  invalidateConversationCache('conv');
});

const conversa = (chave: string, metadata: Record<string, unknown> = {}) => ({
  id: 'conv', organization_id: 'org-1', channel_id: 'canal-1', external_contact_id: chave, metadata, channel: CANAL,
});
const pedir = (body: unknown) =>
  ENVIAR(new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(body) }) as never);

describe('AC13 — envio', () => {
  it('aposentada ⇒ 409 com o texto, nada gravado, nada enviado (inclusive com a conversa em cache)', async () => {
    db.tabelas.messaging_conversations = [conversa(LID + SUFIXO_SUCEDIDA)];
    for (let i = 0; i < 2; i++) {
      const res = await pedir({ conversationId: 'conv', content: { type: 'text', text: 'oi' } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        code: 'CONVERSA_SUCEDIDA',
        message: 'Esta conversa continua em outra. Abra a conversa deste lead pelo card com telefone.',
      });
    }
    expect(db.escritas).toEqual([]);
    expect(h.depois).toEqual([]);
    expect(h.enviar).not.toHaveBeenCalled();
  });

  it('antes do script, a antiga com `sucedida_por` continua enviando pela chave @lid', async () => {
    db.tabelas.messaging_conversations = [conversa(LID, { sucedida_por: 'conv-viva' })];
    const res = await pedir({ conversationId: 'conv', content: { type: 'text', text: 'oi' } });
    expect(res.status).toBe(200);
    await h.depois[0]();
    expect(h.enviar).toHaveBeenCalledWith('canal-1', expect.objectContaining({ to: LID }));
    expect(db.tabelas.messaging_messages[0].status).toBe('sent');
  });
});

describe('AC13 — reenvio', () => {
  const reenviar = () => REENVIAR({} as never, { params: Promise.resolve({ messageId: 'm1' }) });

  it.each([
    ['aposentada', LID + SUFIXO_SUCEDIDA, 409, 'failed', 0],
    ['antiga com ponteiro', LID, 200, 'sent', 1],
  ])('%s', async (_n, chave, status, estado, envios) => {
    db.tabelas.messaging_messages = [
      { id: 'm1', status: 'failed', error_message: 'antes', content: { type: 'text', text: 'oi' }, conversation: conversa(chave, { sucedida_por: 'v' }) },
    ];
    const res = await reenviar();
    expect(res.status).toBe(status);
    expect(db.tabelas.messaging_messages[0].status).toBe(estado);
    expect(h.enviar).toHaveBeenCalledTimes(envios);
    if (status === 409) {
      expect((await res.json()).message).toBe(TEXTO_CONVERSA_SUCEDIDA);
      expect(db.escritas).toEqual([]);
    }
  });
});

describe('AC1 — sincronização manual', () => {
  it('chat `@lid` sem nome e sem telefone: título neutro, conversa sem nome, contato sem telefone inventado', async () => {
    const codigo = '150439900001486@lid';
    h.chats = [{ id: LID, name: codigo, recipient: codigo, whatsappPhone: codigo }];
    db.tabelas.messaging_channels = [
      { id: 'canal-1', organization_id: 'org-1', provider: 'gptmaker', business_unit_id: 'bu', credentials: {}, deleted_at: null },
    ];
    db.tabelas.lead_routing_rules = [{ channel_id: 'canal-1', board_id: 'b', stage_id: 's', enabled: true }];

    const res = await SINCRONIZAR(
      new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ skipWebhooks: true, createDeals: true }) }),
      { params: Promise.resolve({ id: 'canal-1' }) }
    );

    expect((await res.json()).errors).toEqual([]);
    expect(db.tabelas.contacts[0]).toMatchObject({ name: '', phone: null });
    expect(db.tabelas.messaging_conversations[0]).toMatchObject({ external_contact_id: LID, external_contact_name: null });
    expect(db.tabelas.deals[0].title).toBe('Contato sem nome - WhatsApp');
  });
});

describe('textos e chave', () => {
  it('só a chave terminada em #sucedida é aposentada', () => {
    expect(ehConversaAposentada(`${LID}#sucedida`)).toBe(true);
    expect(ehConversaAposentada(LID)).toBe(false);
    expect(ehConversaAposentada('PFX-#sucedida-5511900000000')).toBe(false);
    expect(ehConversaAposentada(null)).toBe(false);
  });

  it('a tela nunca mostra o código como nome', () => {
    expect(nomeVisivel('150439900001486@lid', 'Lead A')).toBe('Lead A');
    expect(nomeVisivel('150439900001486@lid', null)).toBe(CONTATO_SEM_NOME);
    expect(nomeVisivel('', undefined)).toBe(CONTATO_SEM_NOME);
    expect(nomeVisivel('Ana 1504@lid', 'x')).toBe('Ana 1504@lid');
  });

  it('o texto neutro é o mesmo na Edge, no app e nas duas funções do banco', () => {
    expect(DA_EDGE).toBe(CONTATO_SEM_NOME);
    const sql = readFileSync('supabase/migrations/20261218120000_titulo_neutro_do_card.sql', 'utf8');
    expect(sql.split(`title = '${CONTATO_SEM_NOME} - WhatsApp'`)).toHaveLength(3);
  });
});

// O comportamento das funções foi provado em Postgres (ver a story); aqui fica o
// que o `aplicar-migracao.mjs` e a 2.69 exigem do arquivo.
describe('AC15 — migration e REVERTER', () => {
  const codigo = (nome: string) =>
    readFileSync(`supabase/migrations/${nome}`, 'utf8').replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '');
  const corpos = (sql: string) =>
    [...sql.matchAll(/CREATE OR REPLACE FUNCTION public\.(\w+)[\s\S]*?\$\$;/g)].map((m) => [m[1], m[0].replace(/\s+/g, ' ')]);

  it.each(['20261218120000_titulo_neutro_do_card.sql', '20261218120000_titulo_neutro_do_card_REVERTER.sql'])(
    '%s: só recria as 2 funções e repete o REVOKE de anon pelo nome',
    (nome) => {
      const sql = codigo(nome);
      expect(sql).not.toMatch(/(^|[^a-z])(drop|truncate|alter|delete)([^a-z0-9]|$)/i);
      expect(corpos(sql).map(([n]) => n)).toEqual(['propagate_contact_name_change', 'rename_lead']);
      const fora = sql.replace(/CREATE OR REPLACE FUNCTION[\s\S]*?\$\$;/g, '').split(';').map((c) => c.trim()).filter(Boolean);
      for (const c of fora) expect(c).toMatch(/^(REVOKE ALL|GRANT EXECUTE) ON FUNCTION public\.(propagate_contact_name_change\(\)|rename_lead\(uuid, text\)) /);
      expect(fora.filter((c) => c.endsWith('FROM anon'))).toHaveLength(2);
    }
  );

  it('o REVERTER devolve exatamente os corpos da 2.20', () => {
    const originais = [
      ...corpos(codigo('20260810150000_propagate_contact_name.sql')),
      ...corpos(codigo('20260810153000_rename_lead_rpc.sql')),
    ];
    expect(corpos(codigo('20261218120000_titulo_neutro_do_card_REVERTER.sql'))).toEqual(originais);
  });
});
