// @vitest-environment node
/**
 * Story 2.83 — a migration, o REVERTER e o script do passivo contra Postgres (Q2 do
 * @qa). Dados inventados.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as S from '../../scripts/db/2.83-conversas-com-chave-errada.mjs';
import { BOARD, BU, CANAL, CONTATO_REAL, LEAD_NOVO, ORG, QUALI, REVERTER, criarBanco, limpar, semGatilhoDeDuplicado, type Linha } from './banco';

const P = '3E14AAAA';
const CODIGO = '150439900001111@lid';
const COD = `${P}-${CODIGO} - WhatsApp`;
const NEUTRO = 'Contato sem nome - WhatsApp';

let db: PGlite;
let original: PGlite;
beforeAll(async () => {
  [db, original] = await Promise.all([criarBanco(), criarBanco({ comNova: false })]);
});
afterAll(async () => {
  await Promise.all([db?.close(), original?.close()]);
});
beforeEach(() => limpar(db));

const todos = async (s: string, p: unknown[] = [], b = db): Promise<Linha[]> => (await b.query<Linha>(s, p)).rows;
const um = async (s: string, p: unknown[] = [], b = db) => (await todos(s, p, b))[0];
const contato = async (name: string, phone: string | null = null, b = db): Promise<string> =>
  (await um(`insert into contacts(organization_id,name,phone) values('${ORG}',$1,$2) returning id`, [name, phone], b)).id;
const card = async (c: string | null, t: string, etapa = LEAD_NOVO, perdido = false, b = db): Promise<string> =>
  (await um(`insert into deals(organization_id,board_id,stage_id,contact_id,title,is_lost) values('${ORG}','${BOARD}','${etapa}',$1,$2,$3) returning id`, [c, t, perdido], b)).id;
const conversa = async (k: string, c: string | null, meta: Linha = {}, nome: string | null = null): Promise<string> =>
  (await um(`insert into messaging_conversations(organization_id,channel_id,business_unit_id,external_contact_id,external_contact_name,contact_id,metadata)
    values('${ORG}','${CANAL}','${BU}',$1,$2,$3,$4) returning id`, [k, nome, c, JSON.stringify(meta)])).id;
const titulo = async (d: string, b = db) => (await um('select title from deals where id = $1', [d], b)).title;
const renomear = async (c: string, nome: string) => (await um('select rename_lead($1,$2) r', [c, nome])).r;

describe('migration — trigger e rename_lead (aplicada duas vezes)', () => {
  it.each([
    ['sem nome: neutro', '', NEUTRO, 'Lead A - WhatsApp'],
    ['sem nome: código com o canal', '', COD, 'Lead A - WhatsApp'],
    ['nome é o código: título com o código', CODIGO, `${CODIGO} - WhatsApp`, 'Lead A - WhatsApp'],
    ['nome é o código: código com o canal', CODIGO, COD, 'Lead A - WhatsApp'],
    ['nome é o código: neutro', CODIGO, NEUTRO, 'Lead A - WhatsApp'],
    ['nome comum: título automático', 'Antigo', 'Antigo - WhatsApp', 'Lead A - WhatsApp'],
    ['nome comum: "Deal - "', 'Antigo', 'Deal - Antigo', 'Deal - Lead A'],
    ['nome comum: neutro não é dele', 'Antigo', NEUTRO, null],
    ['nome comum: código não é dele', 'Antigo', COD, null],
    ['nome com código no meio', `Ana ${CODIGO}`, COD, null],
    ['título de gente', '', 'Orçamento da Maria', null],
    ['título de gente com o código no meio', '', `ver ${COD}`, null],
    ['título com texto depois', '', `${COD} 2`, null],
    ['título com quebra de linha', '', `${COD}\n`, null],
  ])('%s', async (_n, nome, antes, depois) => {
    const c = await contato(nome);
    const d = await card(c, antes);
    const r = await renomear(c, 'Lead A');
    expect(await titulo(d)).toBe(depois ?? antes);
    expect([r.cards_renomeados, r.cards_preservados]).toEqual(depois ? [1, 0] : [0, 1]);
    expect((await um('select name from contacts')).name).toBe('Lead A');
  });

  it.each([['vazio', ''], ['código', CODIGO]])('AC2: 2 cards na mesma etapa, nome antigo %s ⇒ o nome é salvo, o 3º card muda', async (_n, nome) => {
    const c = await contato(nome);
    let livre = '';
    await semGatilhoDeDuplicado(db, async () => {
      await card(c, NEUTRO);
      await card(c, nome ? `${nome} - WhatsApp` : COD);
      livre = await card(c, NEUTRO, QUALI);
    });
    expect(await renomear(c, 'Lead Z')).toMatchObject({ cards_renomeados: 1, cards_preservados: 2 });
    expect((await um('select name from contacts')).name).toBe('Lead Z');
    expect(await titulo(livre)).toBe('Lead Z - WhatsApp');
    expect(await todos('select * from etapa_mudou')).toEqual([]);
  });

  it('só `unique_violation` é absorvido: outro erro sobe e nada é salvo', async () => {
    const c = await contato('');
    await card(c, NEUTRO);
    await db.exec(`create function quebra() returns trigger language plpgsql as $$ begin raise exception 'outro erro'; end $$;
      create trigger zz_quebra before update on deals for each row execute function quebra();`);
    try {
      await expect(renomear(c, 'Lead A')).rejects.toThrow('outro erro');
    } finally {
      await db.exec('drop trigger zz_quebra on deals; drop function quebra();');
    }
    expect((await um('select name from contacts')).name).toBe('');
  });

  it('AC15: permissões, e o REVERTER devolve os corpos da 2.20', async () => {
    const corpos = (b: PGlite) => todos("select proname, prosrc from pg_proc where proname in ('rename_lead','propagate_contact_name_change') order by 1", [], b);
    const permissoes = (b: PGlite) => todos(`select r.rolname, has_function_privilege(r.rolname,'public.rename_lead(uuid,text)','execute') renomear,
      has_function_privilege(r.rolname,'public.propagate_contact_name_change()','execute') gatilho
      from pg_roles r where rolname in ('anon','authenticated') order by 1`, [], b);
    const fechadas = [{ rolname: 'anon', renomear: false, gatilho: false }, { rolname: 'authenticated', renomear: true, gatilho: false }];
    expect(await permissoes(db)).toEqual(fechadas);
    const da220 = await corpos(original);
    expect(await corpos(db)).not.toEqual(da220);

    const outro = await criarBanco();
    await outro.exec(REVERTER);
    await outro.exec(REVERTER);
    expect(await corpos(outro)).toEqual(da220);
    expect(await permissoes(outro)).toEqual(fechadas);
    await outro.close();
  });

  it('contraprova: sem a migration o código ficava no título', async () => {
    const c = await contato('', null, original);
    const d = await card(c, COD, LEAD_NOVO, false, original);
    await original.query("update contacts set name = 'Lead A' where id = $1", [c]);
    expect(await titulo(d, original)).toBe(COD);
  });
});

// =============================================================================
// Script
// =============================================================================
const lid = (n: string) => `1504399000${n}@lid`;
const tel = (n: string) => `55119876${n}`;
const kLid = (n: string) => `${P}-${lid(n)}`;
const kTel = (n: string) => `${P}-${tel(n)}`;
const apelido = (n: string, status = 'resolved', phone = `+${tel(n)}`) =>
  db.query(`insert into messaging_contact_aliases(organization_id,channel_id,alias,phone,status) values('${ORG}','${CANAL}',$1,$2,$3)`, [lid(n), phone, status]);
// Hora explícita, um segundo depois da anterior: o relógio do PGlite só tem milissegundos,
// as mensagens empatavam em `created_at` e a fila escolhia qualquer uma como a última.
let segundo = 0;
const mensagem = (c: string, k: string | null, direcao = 'inbound') =>
  db.query('insert into messaging_messages(conversation_id,external_id,direction,metadata,created_at) values($1,gen_random_uuid()::text,$2,$3,$4)', [
    c, direcao, JSON.stringify(k ? { gptmaker_chat_id: k } : {}), new Date(Date.UTC(2026, 11, 1, 12, 0, ++segundo)).toISOString(),
  ]);
const q = async (sql: string) => (await db.exec(sql)).at(-1)?.rows ?? [];
const foto = async () => JSON.stringify([
  await todos('select id,external_contact_id,external_contact_name,contact_id,metadata from messaging_conversations order by id'),
  await todos('select id,title,stage_id,contact_id,deleted_at from deals order by id'),
  await todos('select * from messaging_messages order by id'),
  await todos('select id,name,phone from contacts order by id'),
]);
const saida: string[] = [];
const rodarCom = (consulta: typeof q, ...argv: string[]) =>
  S.executar({
    q: consulta,
    args: S.lerArgs([...argv, '--dir-backup', fs.mkdtempSync(path.join(os.tmpdir(), 's283-'))]),
    log: (s: string) => saida.push(s),
    checkIgnore: () => ({ ok: true }),
  }) as Promise<Linha>;
const rodar = (...argv: string[]) => rodarCom(q, ...argv);
/** O `q` de sempre, mas algo muda no banco logo antes da n-ésima consulta com a marca. */
const mudandoAntesDe = (marca: string, n: number, mudar: () => Promise<unknown>): typeof q => {
  let vezes = 0;
  return async (sql) => {
    if (sql.includes(marca) && ++vezes === n) await mudar();
    return q(sql);
  };
};
const chaves = async (id: string) => {
  const r = await um('select external_contact_id k, metadata m from messaging_conversations where id = $1', [id]);
  return [r.k, r.m.gptmaker_chat_id ?? null, r.m.chave_anterior ?? null];
};

/** Um par transferido, um par do mesmo contato, uma sem antiga, as exceções e os cards. */
async function montarPassivo() {
  const x: Linha = {};
  x.contatoLid = await contato('');
  x.contatoTel = await contato('Lead Um', `+${tel('50001')}`);
  await apelido('50001');
  x.v1 = await conversa(kTel('50001'), x.contatoTel, { gptmaker_lid: lid('50001'), gptmaker_chat_id: kTel('50001'), deal_id: 'x' });
  x.a1 = await conversa(kLid('50001'), x.contatoLid, { gptmaker_chat_id: kLid('50001'), sucedida_por: x.v1 }, kLid('50001'));
  await mensagem(x.a1, kLid('50001'), 'outbound');
  await mensagem(x.v1, null, 'outbound'); // envio do CRM que falhou
  await mensagem(x.v1, kLid('50001'));
  await db.query(`insert into messaging_webhook_events(channel_id,external_event_id,payload) values('${CANAL}','t',$1)`, [JSON.stringify({ summary: null, contextId: kLid('50001') })]);
  // mesmo contato, viva sem `gptmaker_lid`, número sem o 9 e chave anterior da 2.63
  const dois = await contato('Lead Dois', `+${tel('50002')}`);
  await apelido('50002');
  x.semNove = `${P}-${tel('50002').replace('55119', '5511')}`;
  x.v2 = await conversa(x.semNove, dois, { gptmaker_chat_id: x.semNove, chave_anterior: 'velha' });
  x.a2 = await conversa(kLid('50002'), dois, { sucedida_por: x.v2 });
  await apelido('50003');
  x.v3 = await conversa(kTel('50003'), null, { gptmaker_lid: lid('50003') });
  // exceções
  await apelido('50004');
  await mensagem(await conversa(kTel('50004'), null, { gptmaker_lid: lid('50004') }), kTel('50004'));
  await apelido('50005', 'ambiguous');
  await conversa(kTel('50005'), null, { gptmaker_lid: lid('50005') });
  await apelido('50006', 'resolved', '+5511900000000');
  await conversa(kTel('50006'), null, { gptmaker_lid: lid('50006') });
  await apelido('50007');
  await conversa(kTel('50007'), null, { gptmaker_lid: lid('50007') });
  await conversa(kLid('50007'), null);
  // cards
  x.comNome = await card(x.contatoTel, COD);
  x.neutro = await card(x.contatoLid, COD);
  x.nomeCodigo = await card(await contato(CODIGO), `${CODIGO} - WhatsApp`);
  x.deGente = await card(await contato(''), 'paciente 1504@lid ligar');
  x.perdido = await card(await contato(''), COD, LEAD_NOVO, true);
  const aspas = await contato("D'Ávila");
  await semGatilhoDeDuplicado(db, async () => {
    x.barrado = await card(aspas, COD, CONTATO_REAL);
    await card(aspas, 'outro', CONTATO_REAL);
  });
  x.comAspas = await card(aspas, COD, QUALI);
  return x;
}

describe('script — ida e volta', () => {
  it('mede, ensaia, escreve, confere e volta ao estado inicial', async () => {
    const x = await montarPassivo();
    const inicio = await foto();
    const mensagens = JSON.stringify(await todos('select * from messaging_messages order by id'));
    const fila = () => todos('select conversation_id c, direcao_da_ultima d from v_fila_de_atendimento');

    const seco = await rodar();
    expect([seco.plano.pares.length, seco.plano.nomes.length, seco.plano.cards.length, seco.plano.excecoes.length]).toEqual([3, 1, 5, 5]);
    expect((await rodar('--ensaio')).codigo).toBe(0);
    expect((await rodar('--eu-autorizo', '--lista', 'errado')).codigo).toBe(2);
    expect(await foto()).toBe(inicio);
    expect(await fila()).toEqual([{ c: x.a1, d: 'outbound' }]);

    const ida = await rodar('--eu-autorizo', '--lista', seco.lista);
    expect([ida.codigo, ida.feitos, ida.excecoes.length]).toEqual([0, 3, 6]);
    expect(await chaves(x.v1)).toEqual([kLid('50001'), kLid('50001'), kTel('50001')]);
    expect(await chaves(x.a1)).toEqual([`${kLid('50001')}#sucedida`, kLid('50001'), null]);
    expect(await chaves(x.v2)).toEqual([kLid('50002'), kLid('50002'), x.semNove]);
    expect(await chaves(x.v3)).toEqual([kLid('50003'), kLid('50003'), kTel('50003')]);
    expect((await um('select metadata m from messaging_conversations where id = $1', [x.v1])).m.deal_id).toBe('x');
    expect(await Promise.all([x.comNome, x.neutro, x.nomeCodigo, x.deGente, x.perdido, x.barrado, x.comAspas].map((d) => titulo(d)))).toEqual([
      'Lead Um - WhatsApp', NEUTRO, NEUTRO, 'paciente 1504@lid ligar', COD, COD, "D'Ávila - WhatsApp",
    ]);
    expect(JSON.stringify(await todos('select * from messaging_messages order by id'))).toBe(mensagens);
    expect(await todos('select * from etapa_mudou')).toEqual([]);
    // D5: a transferência e a fila acompanham a chave.
    expect(ida.transferidas).toEqual({ antes: { antigas: 1, vivas: 0, total: 1 }, depois: { antigas: 0, vivas: 1, total: 1 } });
    expect(await fila()).toEqual([{ c: x.v1, d: 'inbound' }]);
    expect((await rodar()).plano).toMatchObject({ pares: [], nomes: [], cards: [{ id: x.barrado }] });
    expect(saida.join('\n').replace(/a chave @lid já é|código da lista.*|--lista.*|backup.*/gi, '')).not.toMatch(/Lead|Ávila|@lid|\d{9,}/);

    const depois = await foto();
    await rodar('--reverter', ida.backup);
    expect((await rodar('--reverter', ida.backup, '--ensaio')).codigo).toBe(0);
    expect(await foto()).toBe(depois);
    expect(await rodar('--reverter', ida.backup, '--eu-autorizo')).toMatchObject({ codigo: 0, voltaram: 3, ficaram: [] });
    expect(await foto()).toBe(inicio);
  });

  it('a volta só mexe no que ainda está como o script deixou', async () => {
    const x = await montarPassivo();
    const ida = await rodar('--eu-autorizo', '--lista', (await rodar()).lista);
    await db.query("update deals set title = 'Escrito por gente' where id = $1", [x.neutro]);
    await db.query("update messaging_conversations set external_contact_id = 'outra' where id = $1", [x.v3]);
    await db.query("update messaging_conversations set external_contact_id = 'mexida' where id = $1", [x.a2]);
    await db.query(`update messaging_conversations set metadata = metadata || '{"chave_anterior":"nova"}' where id = $1`, [x.v1]);
    await db.query("update messaging_conversations set external_contact_name = 'Lead Um' where id = $1", [x.a1]);
    const antes = [await chaves(x.v1), await chaves(x.v2), await chaves(x.v3)];

    const volta = await rodar('--reverter', ida.backup, '--eu-autorizo');

    expect([volta.voltaram, volta.ficaram.length]).toEqual([0, 3]);
    expect([await chaves(x.v1), await chaves(x.v2), await chaves(x.v3)]).toEqual(antes);
    expect(await titulo(x.neutro)).toBe('Escrito por gente');
    expect((await um('select external_contact_name n from messaging_conversations where id = $1', [x.a1])).n).toBe('Lead Um');
  });

  it('Q1: nome digitado depois do script chega ao card que ficou neutro', async () => {
    const x = await montarPassivo();
    await rodar('--eu-autorizo', '--lista', (await rodar()).lista);
    const c = (await um('select contact_id from deals where id = $1', [x.nomeCodigo])).contact_id;
    await renomear(c, 'Lead A');
    expect(await titulo(x.nomeCodigo)).toBe('Lead A - WhatsApp');
  });
});

describe('script — a releitura reprova quando o banco não está como o pretendido', () => {
  const gravar = (tabela: string, coluna: string, id: string, valor: string) =>
    db.query(`update ${tabela} set ${coluna} = $2 where id = $1`, [id, valor]);
  const RELEITURA = ['2.83:releitura', 1] as const;
  const MEDICAO_FINAL = ['2.83:medicao', 2] as const;

  it.each([
    ['chave_anterior da viva', RELEITURA, 'v1', /^conversa \S+ a releitura não mostra/,
      (id: string) => db.query(`update messaging_conversations set metadata = metadata || '{"chave_anterior":"outra"}' where id = $1`, [id])],
    ['chave da antiga', RELEITURA, 'a1', /^conversa \S+ a releitura não mostra/, (id: string) => gravar('messaging_conversations', 'external_contact_id', id, 'mexida')],
    ['título do card', RELEITURA, 'neutro', /^card \S+ título diferente/, (id: string) => gravar('deals', 'title', id, 'Escrito por gente')],
    ['chave do telefone de volta', MEDICAO_FINAL, 'v3', /ainda com a chave errada$/, (id: string) => gravar('messaging_conversations', 'external_contact_id', id, kTel('50003'))],
    ['código de volta no nome', MEDICAO_FINAL, 'a1', /ainda com código no nome$/, (id: string) => gravar('messaging_conversations', 'external_contact_name', id, kLid('50001'))],
    ['código de volta no título', MEDICAO_FINAL, 'neutro', /ainda com código no título$/, (id: string) => gravar('deals', 'title', id, COD)],
  ])('%s ⇒ código 3 e diz qual', async (_n, [marca, n], qual, erro, mudar) => {
    const x = await montarPassivo();
    const { lista } = await rodar();
    const r = await rodarCom(mudandoAntesDe(marca, n, () => mudar(x[qual])), '--eu-autorizo', '--lista', lista);
    expect(r.codigo).toBe(3);
    expect(r.erros).toEqual([expect.stringMatching(erro)]);
  });

  it('na volta também', async () => {
    const x = await montarPassivo();
    const ida = await rodar('--eu-autorizo', '--lista', (await rodar()).lista);
    const mudar = () => gravar('messaging_conversations', 'external_contact_id', x.v3, 'mexida');
    const volta = await rodarCom(mudandoAntesDe(...RELEITURA, mudar), '--reverter', ida.backup, '--eu-autorizo');
    expect(volta).toMatchObject({ codigo: 3, voltaram: 3 });
  });
});

describe('script — o mundo mudou entre a medição e a escrita', () => {
  it.each([
    ['a viva passou a ter chat próprio', (x: Linha) => mensagem(x.v1, kTel('50001')), /chat próprio/],
    ['a viva mudou de chave', (x: Linha) => db.query("update messaging_conversations set external_contact_id = 'nova' where id = $1", [x.v1]), /viva/],
    ['a antiga mudou de chave', (x: Linha) => db.query("update messaging_conversations set external_contact_id = 'nova' where id = $1", [x.a1]), /antiga/],
    ['a antiga aponta para outra', (x: Linha) => db.query(`update messaging_conversations set metadata = jsonb_build_object('sucedida_por', $2::text) where id = $1`, [x.a1, x.v3]), /antiga/],
    ['o apelido ficou ambíguo', () => db.query("update messaging_contact_aliases set status = 'ambiguous' where alias = $1", [lid('50001')]), /apelido/],
    ['o apelido mudou de telefone', () => db.query("update messaging_contact_aliases set phone = '+5511900000000' where alias = $1", [lid('50001')]), /apelido/],
  ])('%s ⇒ recusa e nada do par muda', async (_n, mudar, motivo) => {
    const x = await montarPassivo();
    const par = (await rodar()).plano.pares.find((p: Linha) => p.antigaId === x.a1);
    await mudar(x);
    const antes = await foto();
    await expect(q(S.sqlDoPar(par))).rejects.toThrow(motivo);
    expect(await foto()).toBe(antes);
  });

  it('card editado e nome trocado no meio ⇒ ficam como a pessoa deixou', async () => {
    const x = await montarPassivo();
    const { plano } = await rodar();
    await db.query("update deals set title = 'Escrito por gente' where id = $1", [x.neutro]);
    await db.query("update messaging_conversations set external_contact_name = 'Lead Um' where id = $1", [x.a1]);
    await q(S.sqlDosCards(plano.cards));
    await q(S.sqlDosNomes(plano.nomes));
    expect(await titulo(x.neutro)).toBe('Escrito por gente');
    expect((await um('select external_contact_name n from messaging_conversations where id = $1', [x.a1])).n).toBe('Lead Um');
  });

  it('contraprova da ordem: a chave @lid não cabe nas duas ao mesmo tempo', async () => {
    const x = await montarPassivo();
    await expect(db.query('update messaging_conversations set external_contact_id = $2 where id = $1', [x.v1, kLid('50001')])).rejects.toMatchObject({ code: '23505' });
  });
});
