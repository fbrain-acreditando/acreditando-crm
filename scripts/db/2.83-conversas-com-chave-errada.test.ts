// @vitest-environment node
/**
 * Story 2.83, AC11 e AC12 — o script do passivo, sem rede. O SQL de verdade foi
 * provado em Postgres (ver a story); aqui ficam a classificação, a ordem dos
 * comandos e as travas. Dados inventados.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as app from '../../lib/messaging/conversa-sem-telefone';
import * as S from './2.83-conversas-com-chave-errada.mjs';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CANAL = id(900);
const LID = '150439900001486@lid';
const TEL = '5511987651486';
const K_LID = `PFX-${LID}`;
const K_TEL = `PFX-${TEL}`;

const conv = (n: number, chave: string, o: Record<string, unknown> = {}) => ({
  id: id(n), channel_id: CANAL, contact_id: id(n + 100), chave, nome: null, sucedida_por: null, lid: null,
  chat_id: chave, chave_anterior: null, proprias: 0, transferida: false, ...o,
});
const apelido = (o: Record<string, unknown> = {}) => ({ channel_id: CANAL, alias: LID, status: 'resolved', phone: `+${TEL}`, ...o });
const card = (n: number, titulo: string, nome: string | null = null) => ({ id: id(n), titulo, stage_id: id(800), nome });
const medida = (o: Record<string, unknown> = {}) => ({ conversas: [], apelidos: [apelido()], cards: [], transferidas_total: 0, ...o });

const par = () => [conv(1, K_LID, { sucedida_por: id(2) }), conv(2, K_TEL, { lid: LID })];

describe('classificar', () => {
  it('par com a antiga e conversa sem a antiga', () => {
    const r = S.classificar(medida({ conversas: par() }));
    expect(r.excecoes).toEqual([]);
    expect(r.pares).toEqual([
      expect.objectContaining({ id: id(2), antigaId: id(1), chaveLid: K_LID, chaveTelefone: K_TEL, mesmoContato: false }),
    ]);
    expect(S.classificar(medida({ conversas: [conv(2, K_TEL, { lid: LID })] })).pares).toEqual([
      expect.objectContaining({ id: id(2), antigaId: null, chaveLid: K_LID }),
    ]);
  });

  it('o telefone do apelido na outra forma do 9º dígito é o mesmo número', () => {
    expect(S.classificar(medida({ conversas: par(), apelidos: [apelido({ phone: '+551187651486' })] })).pares).toHaveLength(1);
  });

  it.each([
    ['chat próprio', [conv(2, K_TEL, { lid: LID, proprias: 1 })], apelido(), /chat próprio/],
    ['apelido ambíguo', par(), apelido({ status: 'ambiguous' }), /apelido/],
    ['apelido divergente', par(), apelido({ phone: '+5511900000000' }), /diferente/],
    ['chave ocupada', [conv(1, K_LID), conv(2, K_TEL, { lid: LID })], apelido(), /já é de outra/],
    ['duas antigas', [...par(), conv(3, 'PFX-999@lid', { sucedida_por: id(2) })], apelido(), /mais de uma/],
    ['antiga de outro código', [conv(1, 'PFX-999@lid', { sucedida_por: id(2) }), conv(2, K_TEL, { lid: LID })], apelido(), /outro código/],
    ['ponteiro para quem não existe', [conv(1, K_LID, { sucedida_por: id(77) })], apelido(), /não existe/],
  ])('não mexe e lista: %s', (_n, conversas, al, motivo) => {
    const r = S.classificar(medida({ conversas, apelidos: [al] }));
    expect(r.pares).toEqual([]);
    expect(r.excecoes).toHaveLength(1);
    expect(r.excecoes[0].motivo).toMatch(motivo);
  });

  it('já corrigidas não voltam para a lista', () => {
    const r = S.classificar(medida({
      conversas: [conv(1, `${K_LID}#sucedida`, { sucedida_por: id(2) }), conv(2, K_LID, { lid: LID, chave_anterior: K_TEL })],
    }));
    expect([r.pares, r.excecoes]).toEqual([[], []]);
  });

  it('títulos: nome do contato, neutro sem nome ou com código no nome, e o de gente fica', () => {
    const cod = `${K_LID} - WhatsApp`;
    const r = S.classificar(medida({ cards: [card(1, cod, 'Lead A'), card(2, cod, ''), card(3, cod, LID), card(4, `ver ${cod}`, 'Lead B'), card(5, `${LID} - WhatsApp`, LID), card(6, `Ana ${LID} - WhatsApp`, '')] }));
    expect(r.cards.map((c: { para: string }) => c.para)).toEqual([
      'Lead A - WhatsApp', 'Contato sem nome - WhatsApp', 'Contato sem nome - WhatsApp', 'Contato sem nome - WhatsApp',
    ]);
    expect(r.excecoes.map((e: { id: string }) => e.id)).toEqual([id(4), id(6)]);
  });
});

describe('SQL', () => {
  const p = () => S.classificar(medida({ conversas: par() })).pares[0];

  it('ida: aposenta a antiga ANTES de dar a chave @lid à viva, no mesmo bloco', () => {
    const sql: string = S.sqlDoPar(p());
    const aposenta = sql.indexOf(`external_contact_id = '${K_LID}#sucedida' where`);
    const entrega = sql.indexOf(`set external_contact_id = '${K_LID}',`);
    expect(aposenta).toBeGreaterThan(0);
    expect(entrega).toBeGreaterThan(aposenta);
    expect(sql.match(/\bdo \$/g)).toHaveLength(1);
    expect(sql).not.toMatch(/update public\.messaging_messages|delete|contact_id = null/i);
  });

  it('volta: a viva solta a chave ANTES de a antiga recebê-la', () => {
    const sql: string = S.sqlDaVoltaDoPar(p());
    expect(sql.indexOf(`set external_contact_id = '${K_TEL}'`)).toBeLessThan(sql.indexOf(`set external_contact_id = '${K_LID}'\n`));
  });

  it('o ensaio aborta no Postgres; a execução não', () => {
    expect(S.sqlDoPar(p(), { ensaio: true })).toContain(`raise exception '${S.MARCA_ENSAIO}`);
    expect(S.sqlDoPar(p())).not.toContain(S.MARCA_ENSAIO);
  });

  it('aspas no nome são escapadas', () => {
    expect(S.sqlDosCards([{ id: id(1), de: 'x', para: "D'Ávila - WhatsApp" }])).toContain("'D''Ávila - WhatsApp'");
  });
});

describe('execução', () => {
  const montar = (doc: unknown) => {
    const sqls: string[] = [];
    const saida: string[] = [];
    const q = async (sql: string) => {
      sqls.push(sql);
      if (sql.includes(':ensaio')) throw new Error(`HTTP 400: ${S.MARCA_ENSAIO} (0)`);
      return [{ doc }];
    };
    const rodar = (argv: string[]) =>
      S.executar({ q, args: S.lerArgs(argv), log: (s: string) => saida.push(s), checkIgnore: () => ({ ok: true }) });
    return { sqls, saida, rodar };
  };
  const doc = medida({ conversas: par(), cards: [card(5, `${K_LID} - WhatsApp`, 'Lead A')] });

  it('padrão: só lê', async () => {
    const m = montar(doc);
    const r = await m.rodar([]);
    expect(r.codigo).toBe(0);
    expect(m.sqls).toHaveLength(1);
    expect(m.sqls[0]).toContain('2.83:medicao');
    expect(m.saida.join('\n')).not.toMatch(/Lead A|5511|1504/);
  });

  it('--ensaio: todo bloco leva o aborto', async () => {
    const m = montar(doc);
    expect((await m.rodar(['--ensaio'])).codigo).toBe(0);
    expect(m.sqls.slice(1).every((s) => s.includes(S.MARCA_ENSAIO))).toBe(true);
  });

  it('--eu-autorizo exige o código, e código de outra lista para sem escrever', async () => {
    expect(() => S.lerArgs(['--eu-autorizo'])).toThrow(/--lista/);
    expect(() => S.lerArgs(['--ensaio', '--eu-autorizo', '--lista', 'x'])).toThrow(/exclusivos/);
    const m = montar(doc);
    expect((await m.rodar(['--eu-autorizo', '--lista', 'velho'])).codigo).toBe(2);
    expect(m.sqls).toHaveLength(1);
  });

  it('o código muda quando a lista muda', () => {
    const a = S.classificar(doc);
    expect(S.codigoDaLista(a)).toBe(S.codigoDaLista(S.classificar(doc)));
    expect(S.codigoDaLista({ ...a, cards: [] })).not.toBe(S.codigoDaLista(a));
  });

  it('backup fora do .gitignore ⇒ para antes de escrever', async () => {
    const sqls: string[] = [];
    const plano = S.classificar(doc);
    const r = await S.executar({
      q: async (s: string) => { sqls.push(s); return [{ doc }]; },
      args: S.lerArgs(['--eu-autorizo', '--lista', S.codigoDaLista(plano)]),
      log: () => {},
      checkIgnore: () => ({ ok: false, motivo: 'x' }),
    });
    expect([r.codigo, sqls.length]).toEqual([2, 1]);
  });

  it('arquivo que não é backup da 2.83 ⇒ a volta para', async () => {
    const arq = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's283-')), 'b.json');
    fs.writeFileSync(arq, '{"story":"2.62"}');
    const m = montar(doc);
    expect((await m.rodar(['--reverter', arq, '--eu-autorizo'])).codigo).toBe(2);
    expect(m.sqls).toEqual([]);
  });

  it('o erro mostrado não traz a chave', () => {
    const e = new Error(`duplicate key DETAIL: Key (channel_id, external_contact_id)=(${CANAL}, ${K_TEL}) already exists`);
    expect(S.erroSemDado(e)).not.toContain(TEL);
  });

  it.each(['\n', '\\n'])('Q4: corta DETAIL e CONTEXT, com quebra %j', (nl) => {
    const e = new Error(`HTTP 400: {"message":"ERROR:  P0001: motivo${nl}DETAIL: x 'Lead A'${nl}CONTEXT: SQL statement \\"update deals set title = 'Lead A - WhatsApp'\\""}`);
    expect(S.erroSemDado(e)).toContain('P0001: motivo');
    expect(S.erroSemDado(e)).not.toMatch(/Lead|CONTEXT|DETAIL/);
  });
});

it('sufixo e texto neutro são os mesmos do app', () => {
  expect([S.SUFIXO_SUCEDIDA, S.CONTATO_SEM_NOME]).toEqual([app.SUFIXO_SUCEDIDA, app.CONTATO_SEM_NOME]);
});
