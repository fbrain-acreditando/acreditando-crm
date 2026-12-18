// @vitest-environment node
/**
 * Story 2.83 — o `index.ts` REAL da Edge Function contra Postgres (Q2 do @qa).
 *
 * O `index.ts` fica fora do `tsc` e só liga portas: um engano ali responde 200 e
 * perde a mensagem. Aqui o handler recebe o evento por HTTP e o teste relê o banco.
 * Os eventos copiam a forma real (`parser.test.ts`); os dados são inventados.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOARD, BU, CANAL, LEAD_NOVO, ORG, cliente, criarBanco, limpar, type Falha, type Linha } from './banco';

const g = vi.hoisted(() => ({ db: null as unknown, falha: undefined as unknown, antes: undefined as unknown }));
vi.mock('npm:@supabase/supabase-js@2', () => ({
  createClient: () =>
    cliente(g.db as PGlite, {
      falha: (t, o) => (g.falha as Falha | undefined)?.(t, o) ?? null,
      antes: async (t, o) => (g.antes as ((t: string, o: string) => Promise<void>) | undefined)?.(t, o),
    }),
}));

let db: PGlite;
let handler: (r: Request) => Promise<Response>;

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  db = await criarBanco();
  g.db = db;
  const env: Linha = { SUPABASE_URL: 'http://x', SUPABASE_SERVICE_ROLE_KEY: 'x' };
  vi.stubGlobal('Deno', { env: { get: (k: string) => env[k] }, serve: (h: typeof handler) => { handler = h; } });
  // Fora do `tsc` (tsconfig): o caminho vai numa variável para o editor não reclamar.
  const edge = '../../supabase/functions/messaging-webhook-gptmaker/index.ts';
  await import(/* @vite-ignore */ edge);
});
afterAll(async () => {
  await db?.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(async () => {
  g.falha = g.antes = undefined;
  await limpar(db);
});

const PFX = '3E14B107AAAA';
const LID = '150439900001486@lid';
const T13 = '5511987651486';
const T12 = '551187651486';
const K_LID = `${PFX}-${LID}`;
const K_TEL = `${PFX}-${T13}`;
let seq = 0;

const msg = (o: Linha = {}) => ({
  date: new Date(Date.UTC(2026, 11, 18, 12, 0, ++seq)).toISOString().replace('Z', '+00:00'), role: 'user', audios: [], images: [],
  channel: 'WHATSAPP', message: `texto ${seq}`, contextId: K_LID, documents: [], messageId: `MSG${seq}`, assistantId: 'A',
  contactName: LID, contactPhone: LID, ...o,
});
const inicio = () => ({
  name: LID, agentId: 'A', channel: 'WHATSAPP', protocol: ++seq, channelId: PFX, contextId: K_LID, recipient: LID, interactionId: `INT${seq}`,
});
const enviar = async (corpo: Linha, evento = 'onNewMessage') => {
  const r = await handler(new Request(`http://x/functions/v1/w/${CANAL}?key=s&event=${evento}`, { method: 'POST', body: JSON.stringify(corpo) }));
  return { status: r.status, ...((await r.json()) as Linha) };
};
const iniciar = () => enviar(inicio(), 'onFirstInteraction');

const um = async (s: string, p: unknown[] = []): Promise<Linha> => (await db.query<Linha>(s, p)).rows[0];
const contar = async (t: string, w = 'true') => Number((await um(`select count(*) c from ${t} where ${w}`)).c);
const total = async () => ({
  contatos: await contar('contacts'), conversas: await contar('messaging_conversations'),
  cards: await contar('deals'), mensagens: await contar('messaging_messages'),
});
const conv = (k: string) => um('select * from messaging_conversations where external_contact_id = $1', [k]);
const contato = (name = '', phone: string | null = null) =>
  um(`insert into contacts(organization_id,name,phone) values('${ORG}',$1,$2) returning *`, [name, phone]);
const conversa = (k: string, contactId: string | null, meta: Linha = {}) =>
  um(`insert into messaging_conversations(organization_id,channel_id,business_unit_id,external_contact_id,contact_id,metadata)
      values('${ORG}','${CANAL}','${BU}',$1,$2,$3) returning *`, [k, contactId, JSON.stringify(meta)]);
const card = (c: string, t: string) =>
  um(`insert into deals(organization_id,board_id,stage_id,contact_id,title) values('${ORG}','${BOARD}','${LEAD_NOVO}',$1,$2) returning *`, [c, t]);

describe('o mesmo card', () => {
  it('AC1, AC4, AC2: nasce neutro; telefone e nome entram no mesmo contato, conversa e card', async () => {
    expect((await iniciar()).status).toBe(200);
    await enviar(msg({ role: 'assistant' }));
    expect(await total()).toEqual({ contatos: 1, conversas: 1, cards: 1, mensagens: 1 });
    const antes = [await um('select * from contacts'), await conv(K_LID), await um('select * from deals')];
    expect(antes[0]).toMatchObject({ name: '', phone: null });
    expect(antes[1].external_contact_name).toBeNull();
    expect(antes[2].title).toBe('Contato sem nome - WhatsApp');

    await enviar(msg({ contactPhone: T13 }));
    expect(await total()).toEqual({ contatos: 1, conversas: 1, cards: 1, mensagens: 2 });
    const depois = [await um('select * from contacts'), await conv(K_LID), await um('select * from deals')];
    expect(depois.map((x) => x.id)).toEqual(antes.map((x) => x.id));
    expect(depois[0]).toMatchObject({ name: `+${T13}`, phone: `+${T13}` });
    expect(depois[1]).toMatchObject({ external_contact_name: `+${T13}`, metadata: { gptmaker_chat_id: K_LID } });
    expect(depois[2].title).toBe(`+${T13} - WhatsApp`);

    await enviar(msg({ contactPhone: T13, contactName: 'Lead A' }));
    await enviar(msg({ contactPhone: T13, contactName: 'Outro Nome' }));
    expect((await um('select name from contacts')).name).toBe('Lead A');
    expect((await um('select title from deals')).title).toBe('Lead A - WhatsApp');
    expect(await contar('etapa_mudou')).toBe(0);
  });

  it.each([[T13], [T12]])('AC5: outro contato já tem o número (%s) ⇒ nada é juntado e a mensagem entra', async (tel) => {
    await iniciar();
    const outro = await contato('Lead D', `+${tel}`);
    await enviar(msg({ contactPhone: T13 }));
    expect(await total()).toEqual({ contatos: 2, conversas: 1, cards: 1, mensagens: 1 });
    expect(await um('select name, phone from contacts where id <> $1', [outro.id])).toEqual({ name: '', phone: null });
  });

  it('Q1: contato antigo que se chama pelo código recebe nome e título', async () => {
    const k = await contato(LID);
    await conversa(K_LID, k.id);
    await card(k.id, `${LID} - WhatsApp`);
    await enviar(msg({ contactPhone: T13 }));
    expect(await um('select name, phone from contacts')).toEqual({ name: `+${T13}`, phone: `+${T13}` });
    expect((await um('select title from deals')).title).toBe(`+${T13} - WhatsApp`);
    await enviar(msg({ contactPhone: T13, contactName: 'Lead A' }));
    expect((await um('select title from deals')).title).toBe('Lead A - WhatsApp');
  });

  it('Q3: conversa sem contato ganha contato e card quando o telefone chega', async () => {
    const c = await conversa(K_LID, null);
    await enviar(msg());
    expect(await total()).toEqual({ contatos: 0, conversas: 1, cards: 0, mensagens: 1 });
    await enviar(msg({ contactPhone: T13 }));
    await enviar(msg({ contactPhone: T13 }));
    expect(await total()).toEqual({ contatos: 1, conversas: 1, cards: 1, mensagens: 3 });
    const d = await um('select d.*, k.phone from deals d join contacts k on k.id = d.contact_id');
    expect(d).toMatchObject({ title: `+${T13} - WhatsApp`, phone: `+${T13}` });
    expect(await conv(K_LID)).toMatchObject({ id: c.id, contact_id: d.contact_id, metadata: { deal_id: d.id } });
  });

  it('Q3: o telefone é de um contato com card aberto ⇒ usa os dois, sem criar', async () => {
    const k = await contato('Lead H', `+${T12}`);
    await card(k.id, 'Lead H - WhatsApp');
    await conversa(K_LID, null);
    await Promise.all([enviar(msg({ contactPhone: T13 })), enviar(msg({ contactPhone: T13 }))]);
    expect(await total()).toEqual({ contatos: 1, conversas: 1, cards: 1, mensagens: 2 });
    expect((await conv(K_LID)).contact_id).toBe(k.id);
  });
});

describe('Q3 — a conversa ganha outro contato no instante do vínculo', () => {
  it('⇒ fica o contato que chegou antes, sem card novo, e a mensagem entra', async () => {
    const c = await conversa(K_LID, null);
    const outro = await contato('Lead I', '+5511911113333');
    let vezes = 0;
    g.antes = async (t: string, op: string) => {
      if (t !== 'messaging_conversations' || op !== 'update' || ++vezes > 1) return;
      expect((await conv(K_LID)).contact_id).toBeNull(); // é mesmo o UPDATE do vínculo
      await db.query('update messaging_conversations set contact_id = $2 where id = $1', [c.id, outro.id]);
    };
    expect((await enviar(msg({ contactPhone: T13 }))).status).toBe(200);
    expect(vezes).toBeGreaterThan(0);
    expect((await conv(K_LID)).contact_id).toBe(outro.id);
    expect(await total()).toMatchObject({ conversas: 1, cards: 0, mensagens: 1 });
  });
});

describe('a chave', () => {
  it('AC3: a pré-gravada pela 2.52 recebe o eco @lid e passa à chave dele', async () => {
    const k = await contato('Lead B', `+${T13}`);
    const c = await conversa(`${PFX}-${T12}`, k.id, { gptmaker_chat_id: `${PFX}-${T12}`, iniciada_pelo_crm: true });
    await card(k.id, 'Lead B - WhatsApp');
    await enviar(msg({ role: 'assistant', contactPhone: T13 }));
    expect(await total()).toEqual({ contatos: 1, conversas: 1, cards: 1, mensagens: 1 });
    expect(await conv(K_LID)).toMatchObject({
      id: c.id, metadata: { gptmaker_chat_id: K_LID, chave_anterior: `${PFX}-${T12}`, iniciada_pelo_crm: true },
    });
  });

  it('AC3, AC6: com mensagem própria do telefone não é tocada; o chat novo usa o mesmo contato e card', async () => {
    const k = await contato('Lead C', `+${T13}`);
    await conversa(K_TEL, k.id);
    await card(k.id, 'Lead C - WhatsApp');
    await enviar(msg({ contextId: K_TEL, contactPhone: T13, contactName: 'Lead C' }));
    await enviar(msg({ contactPhone: T13 }));
    expect(await total()).toEqual({ contatos: 1, conversas: 2, cards: 1, mensagens: 2 });
    expect([(await conv(K_LID)).contact_id, (await conv(K_TEL)).contact_id]).toEqual([k.id, k.id]);
  });

  it('AC7: apelido ambíguo não grava telefone; public-api não cria nada', async () => {
    await db.query(`insert into messaging_contact_aliases(organization_id,channel_id,alias,phone,status) values('${ORG}','${CANAL}','${LID}','+5511911112222','ambiguous')`);
    await iniciar();
    await enviar(msg({ contactPhone: T13 }));
    expect((await um('select phone from contacts')).phone).toBeNull();
    const antes = await total();
    expect((await enviar(msg({ contextId: `public-api-WS-${K_LID}`, contactPhone: T13 }))).ignored).toBe('public-api');
    expect(await total()).toEqual(antes);
  });

  it('AC10: antes do script segue o ponteiro; ambíguo fica na própria; depois, acha pela chave', async () => {
    const viva = await conversa(K_TEL, (await contato('Lead E', `+${T13}`)).id, { gptmaker_lid: LID });
    const antiga = await conversa(K_LID, (await contato()).id, { sucedida_por: viva.id });
    const em = (id: string) => contar('messaging_messages', `conversation_id = '${id}'`);
    await enviar(msg({ contactPhone: T13 }));
    expect([await em(viva.id), await em(antiga.id)]).toEqual([1, 0]);
    await db.query("update messaging_contact_aliases set status = 'ambiguous'");
    await enviar(msg());
    expect([await em(viva.id), await em(antiga.id)]).toEqual([1, 1]);
    await db.query("update messaging_contact_aliases set status = 'resolved'");
    await db.query('update messaging_conversations set external_contact_id = $2 where id = $1', [antiga.id, `${K_LID}#sucedida`]);
    await db.query('update messaging_conversations set external_contact_id = $2 where id = $1', [viva.id, K_LID]);
    await enviar(msg());
    expect([await em(viva.id), await em(antiga.id), await contar('messaging_conversations')]).toEqual([2, 1, 2]);
  });
});

describe('AC9 — repetição e simultaneidade', () => {
  it('o mesmo evento duas vezes', async () => {
    const m = msg({ contactPhone: T13 });
    await enviar(m);
    expect((await enviar(m)).duplicate).toBe(true);
    expect(await total()).toEqual({ contatos: 1, conversas: 1, cards: 1, mensagens: 1 });
  });

  it('duas entregas chegam juntas ao INSERT da conversa ⇒ uma conversa, um card, duas mensagens', async () => {
    let chegaram = 0;
    let soltar = () => {};
    const juntas = new Promise<void>((r) => (soltar = r));
    g.antes = async (t: string, op: string) => {
      if (t !== 'messaging_conversations' || op !== 'insert') return;
      if (++chegaram === 2) soltar();
      await juntas;
    };
    const r = await Promise.all([enviar(msg({ contactPhone: T13 })), enviar(msg({ contactPhone: T13, role: 'assistant' }))]);
    expect(r.map((x) => x.ok)).toEqual([true, true]);
    expect(chegaram).toBe(2);
    expect(await total()).toMatchObject({ conversas: 1, cards: 1, mensagens: 2 });
  });
});

/** Cada leitura e escrita do caminho falha uma vez: a mensagem entra e a resposta é 200. */
describe('AC8 — nenhuma falha perde a mensagem', () => {
  const portas: Array<[string, string]> = [
    ['contacts', 'select'], ['contacts', 'update'], ['messaging_conversations', 'select'], ['messaging_conversations', 'update'],
    ['messaging_messages', 'select'], ['messaging_contact_aliases', 'select'], ['messaging_contact_aliases', 'update'],
    ['deals', 'select'], ['deals', 'insert'], ['find_or_create_contact_por_variantes', 'rpc'],
  ];
  it.each([
    ['conversa existente', 10, () => iniciar()],
    ['pré-gravada', 10, async () => conversa(K_TEL, (await contato('Lead G', `+${T13}`)).id, { gptmaker_lid: LID })],
    ['sucedida', 10, async () => {
      const v = await conversa(K_TEL, (await contato('Lead G', `+${T13}`)).id, { gptmaker_lid: LID });
      await conversa(K_LID, (await contato()).id, { sucedida_por: v.id });
    }],
    ['sem contato (Q3)', 10, () => conversa(K_LID, null)],
  ] as Array<[string, number, () => Promise<unknown>]>)('%s', async (_n, minimo, preparar) => {
    let injetadas = 0;
    for (const modo of ['erro', 'throw'] as const) {
      for (const [tabela, op] of portas) {
        for (let qual = 1; qual <= 6; qual++) {
          g.falha = undefined;
          await limpar(db);
          await preparar();
          let i = 0;
          g.falha = (t: string, o: string) => (t === tabela && o === op && ++i === qual ? modo : null);
          const r = await enviar(msg({ contactPhone: T13 }));
          if (i < qual) break;
          injetadas++;
          expect([`${tabela}:${op} #${qual} ${modo}`, r.status, await contar('messaging_messages')]).toEqual([`${tabela}:${op} #${qual} ${modo}`, 200, 1]);
        }
      }
    }
    expect(injetadas).toBeGreaterThanOrEqual(minimo);
  });
});
