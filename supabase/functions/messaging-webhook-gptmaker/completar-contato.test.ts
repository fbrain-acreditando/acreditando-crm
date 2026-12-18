/**
 * Story 2.83 — telefone e nome no mesmo contato (D2, D3), e as leituras da conversa
 * `@lid` (D1). Banco em memória; dados inventados.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeSupabase } from '../../../test/helpers/fakeSupabase';
import { completarContato, type CompletarContatoClient, type CompletarContatoInput } from './completar-contato';
import { conversaSemChatProprio, lerSucessora, type ConversaLidClient } from './conversa-lid';

const ORG = 'org-ficticia';
const T13 = '+5511987651486';
const T12 = '+551187651486';
const CANAL = 'canal-1';
const LID = '150439900001486@lid';
const CHAVE_TEL = 'PFX-5511987651486';

let db: FakeSupabase;
let logs: string[];

beforeEach(() => {
  db = new FakeSupabase();
  db.tabelas.messaging_conversations = [];
  db.tabelas.messaging_messages = [];
  logs = [];
});

const contato = (o: Record<string, unknown> = {}) => {
  const c = { id: 'c-lid', organization_id: ORG, name: '', phone: null, deleted_at: null, merged_into_id: null, ...o };
  db.tabelas.contacts.push(c);
  return c;
};
const completar = (o: Partial<CompletarContatoInput> = {}) =>
  completarContato(
    db as unknown as CompletarContatoClient,
    { organizationId: ORG, contactId: 'c-lid', telefone: T13, nome: null, conversaLid: true, ...o },
    (m) => logs.push(m)
  );

describe('AC4 — telefone no mesmo contato', () => {
  it.each([null, ''])('contato sem telefone (%j) recebe o telefone, e ele vira o nome vazio', async (phone) => {
    const c = contato({ phone });

    expect(await completar()).toEqual({ telefone: 'gravado', nomeGravado: true });
    expect(c).toMatchObject({ phone: T13, name: T13 });
    // Dois UPDATEs, o telefone primeiro.
    expect(db.escritas.map((e) => e.payload)).toEqual([{ phone: T13 }, { name: T13 }]);
  });

  it('contato que se chama pelo código: o telefone vira o nome', async () => {
    const c = contato({ name: LID });
    expect(await completar()).toEqual({ telefone: 'gravado', nomeGravado: true });
    expect(c).toMatchObject({ phone: T13, name: T13 });
  });

  it('o nome falha (título barrado pelo banco) ⇒ o telefone fica', async () => {
    const c = contato();
    db.antesDaProxima('contacts', 'update', () => {
      db.antesDaProxima('contacts', 'update', () => db.falharProxima('contacts', 'update', { code: '23505', message: 'barrado' }));
    });

    expect(await completar({ nome: 'Lead A' })).toEqual({ telefone: 'gravado', nomeGravado: false });
    expect(c).toMatchObject({ phone: T13, name: '' });
  });

  it('já tem telefone ⇒ não troca', async () => {
    const c = contato({ phone: '+5511900000000', name: 'Lead A' });
    expect((await completar()).telefone).toBe('nada-a-fazer');
    expect(c.phone).toBe('+5511900000000');
    expect(db.escritas).toEqual([]);
  });

  it('alguém gravou entre a leitura e o UPDATE ⇒ não sobrescreve', async () => {
    const c = contato({ name: 'Lead A' });
    db.antesDaProxima('contacts', 'update', () => {
      c.phone = '+5511911112222' as never;
    });
    expect((await completar()).telefone).toBe('nada-a-fazer');
    expect(c.phone).toBe('+5511911112222');
  });
});

describe('AC5 — outro contato já tem o número', () => {
  it.each([
    ['exato', T13, T13],
    ['sem o 9 no outro', T13, T12],
    ['com o 9 no outro', T12, T13],
  ])('%s ⇒ não grava telefone nem telefone como nome, e registra', async (_n, doEvento, doOutro) => {
    const c = contato();
    contato({ id: 'c-tel', phone: doOutro, name: 'Lead D' });

    expect(await completar({ telefone: doEvento })).toEqual({ telefone: 'de-outro-contato', nomeGravado: false });
    expect(c).toMatchObject({ phone: null, name: '' });
    expect(db.escritas).toEqual([]);
    expect(logs.join()).toContain('telefone-de-outro-contato');
    expect(logs.join()).not.toContain(doEvento.slice(1));
  });

  it.each([{ deleted_at: '2026-01-01' }, { merged_into_id: 'x' }, { organization_id: 'outra' }])(
    'contato morto ou de outra organização não conta: %j',
    async (o) => {
      contato();
      contato({ id: 'c-tel', phone: T13, ...o });
      expect((await completar()).telefone).toBe('gravado');
    }
  );
});

describe('AC2 — nome que chega depois', () => {
  it.each([
    ['vazio, conversa @lid', { name: '' }, true, 'Lead A'],
    ['vazio, conversa de telefone', { name: ' ', phone: T13 }, false, 'Lead A'],
    ['igual ao telefone, conversa @lid', { name: T13, phone: T13 }, true, 'Lead A'],
    ['telefone com máscara, conversa @lid', { name: '+55 (11) 98765-1486', phone: T13 }, true, 'Lead A'],
    ['igual ao telefone, conversa de telefone', { name: T13, phone: T13 }, false, T13],
    ['o próprio código, conversa @lid', { name: LID, phone: T13 }, true, 'Lead A'],
    ['o próprio código, conversa de telefone', { name: LID, phone: T13 }, false, 'Lead A'],
    ['código com texto em volta', { name: `Ana ${LID}`, phone: T13 }, true, `Ana ${LID}`],
    ['código com o canal', { name: `PFX-${LID}`, phone: T13 }, true, `PFX-${LID}`],
    ['nome de gente', { name: 'Nome escrito à mão', phone: T13 }, true, 'Nome escrito à mão'],
    ['outro número no nome', { name: '+5511911112222', phone: T13 }, true, '+5511911112222'],
  ])('%s', async (_n, o, conversaLid, esperado) => {
    const c = contato(o);
    await completar({ telefone: null, nome: 'Lead A', conversaLid });
    expect(c.name).toBe(esperado);
  });

  it('alguém escreveu o nome no meio ⇒ fica o de quem escreveu', async () => {
    const c = contato({ phone: T13 });
    db.antesDaProxima('contacts', 'update', () => {
      c.name = 'Nome escrito à mão';
    });
    expect((await completar({ telefone: null, nome: 'Lead A' })).nomeGravado).toBe(false);
    expect(c.name).toBe('Nome escrito à mão');
  });

  it.each([{ deleted_at: '2026-01-01' }, { merged_into_id: 'x' }, { organization_id: 'outra' }])(
    'contato apagado, juntado ou de outra organização não é tocado: %j',
    async (o) => {
      contato(o);
      await completar({ nome: 'Lead A' });
      expect(db.escritas).toEqual([]);
    }
  );
});

describe('AC8 — erro ou exceção nunca sobe', () => {
  it.each(['select', 'update'])('erro em %s', async (op) => {
    contato();
    db.falharProxima('contacts', op, { message: 'fora' });
    await expect(completar({ nome: 'Lead A' })).resolves.toBeDefined();
  });

  it('falha ao procurar o número ⇒ não grava o telefone', async () => {
    const c = contato();
    let leituras = 0;
    const from = db.from.bind(db);
    db.from = (t: string) => {
      if (++leituras === 2) db.falharProxima('contacts', 'select', { message: 'fora' });
      return from(t);
    };
    expect((await completar()).telefone).toBe('falhou');
    expect(c.phone).toBeNull();
  });

  it('o cliente lança ⇒ as três funções respondem sem lançar', async () => {
    const quebrado = { from() { throw new Error('rede'); } };
    await expect(
      completarContato(quebrado as never, { organizationId: ORG, contactId: 'x', telefone: T13, nome: 'A', conversaLid: true })
    ).resolves.toEqual({ telefone: 'nada-a-fazer', nomeGravado: false });
    await expect(lerSucessora(quebrado as never, { channelId: CANAL, conversationId: 'x' })).resolves.toBeNull();
    await expect(
      conversaSemChatProprio(quebrado as never, { conversationId: 'x', chaveTelefone: CHAVE_TEL, lid: LID })
    ).resolves.toBe(false);
  });
});

describe('AC10 — `lerSucessora`', () => {
  const ler = () => lerSucessora(db as unknown as ConversaLidClient, { channelId: CANAL, conversationId: 'antiga' });
  const conversa = (id: string, o: Record<string, unknown> = {}) =>
    db.tabelas.messaging_conversations.push({ id, channel_id: CANAL, contact_id: `c-${id}`, metadata: {}, ...o });

  it('segue o ponteiro', async () => {
    conversa('antiga', { metadata: { sucedida_por: 'viva' } });
    conversa('viva');
    expect(await ler()).toEqual({ conversationId: 'viva', contactId: 'c-viva' });
  });

  it.each([
    ['sem ponteiro', {}, {}],
    ['para ela mesma', { sucedida_por: 'antiga' }, {}],
    ['para quem não existe', { sucedida_por: 'sumiu' }, {}],
    ['para outro canal', { sucedida_por: 'viva' }, { channel_id: 'outro' }],
  ])('%s ⇒ null', async (_n, metadata, viva) => {
    conversa('antiga', { metadata });
    conversa('viva', viva);
    expect(await ler()).toBeNull();
  });
});

describe('AC3 — `conversaSemChatProprio`', () => {
  const conferir = () =>
    conversaSemChatProprio(db as unknown as ConversaLidClient, { conversationId: 'conv', chaveTelefone: CHAVE_TEL, lid: LID });
  const montar = (metadata: Record<string, unknown> | null, mensagens: Array<Record<string, unknown> | null> = []) => {
    db.tabelas.messaging_conversations.push({ id: 'conv', channel_id: CANAL, contact_id: 'c', metadata });
    db.tabelas.messaging_messages = mensagens.map((m, i) => ({ id: `m${i}`, conversation_id: 'conv', metadata: m }));
  };

  it.each([
    ['pré-gravada pela 2.52, vazia', { iniciada_pelo_crm: true }, [], true],
    ['só envio do CRM que não saiu', {}, [{}], true],
    ['mensagens que vieram pela chave @lid', { gptmaker_lid: LID }, [{ gptmaker_chat_id: `PFX-${LID}` }], true],
    ['mensagem própria do telefone', { gptmaker_lid: LID }, [{ gptmaker_chat_id: CHAVE_TEL }], false],
    ['de outro código', { gptmaker_lid: '999@lid' }, [], false],
  ])('%s', async (_n, metadata, mensagens, esperado) => {
    montar(metadata, mensagens);
    expect(await conferir()).toBe(esperado);
  });

  it.each(['messaging_conversations', 'messaging_messages'])('erro ao ler %s ⇒ não aproveita', async (tabela) => {
    montar({});
    db.falharProxima(tabela, 'select', { message: 'fora' });
    expect(await conferir()).toBe(false);
  });
});
