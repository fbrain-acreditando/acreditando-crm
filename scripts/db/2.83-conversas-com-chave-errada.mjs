#!/usr/bin/env node
// Story 2.83 — conversas `@lid` que ficaram com a chave do telefone, e títulos com código (D5, AC11, AC12).
//
//   node scripts/db/2.83-conversas-com-chave-errada.mjs                                  -> mede e mostra a lista (não escreve)
//   node scripts/db/2.83-conversas-com-chave-errada.mjs --ensaio                         -> roda tudo em blocos que o Postgres ABORTA
//   node scripts/db/2.83-conversas-com-chave-errada.mjs --eu-autorizo --lista <código>   -> backup + escrita + releitura
//   node scripts/db/2.83-conversas-com-chave-errada.mjs --reverter <backup.json>                 -> mostra a volta (não escreve)
//   node scripts/db/2.83-conversas-com-chave-errada.mjs --reverter <backup.json> --ensaio        -> ensaia a volta
//   node scripts/db/2.83-conversas-com-chave-errada.mjs --reverter <backup.json> --eu-autorizo   -> volta
//
// SÓ DEPOIS da Edge Function nova no ar: a antiga recria as conversas pelo telefone.
// E a volta é ANTES de devolver a Edge antiga.
//
// Regras:
//  - O <código> sai da medição e resume a lista. Se a lista mudou desde o OK do Filipe, o código muda e nada é escrito.
//  - Um bloco `do $$ ... $$` por par: no Postgres ele é atômico, sem depender da camada HTTP.
//  - Não move nem apaga mensagem. Não muda etapa nem contato. Contato cujo nome é o código conta como sem
//    nome: o título fica neutro, e o nome é trocado pelo webhook ou por quem digitar (o trigger não aceita nome vazio).
//  - Não imprime nome, telefone, título nem chave: só o começo dos ids e o motivo. O dado completo fica no backup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REF = 'jmjhtprnxjffaqhdzfmc';
export const DIR_BACKUP_PADRAO = 'C:/Users/filip_mg5w2c4/grupo-acreditando/.dados-leads';
export const SUFIXO_SUCEDIDA = '#sucedida'; // o mesmo de lib/messaging/conversa-sem-telefone.ts (o teste compara)
export const CONTATO_SEM_NOME = 'Contato sem nome'; // idem
export const TITULO_COM_CODIGO = /^([0-9A-Za-z]+-)?[0-9]+@lid - WhatsApp$/; // o mesmo formato do trigger
export const MARCA_ENSAIO = '2.83 ENSAIO OK';
export const MARCA_MUDOU = '2.83 MUDOU';

// ---------------------------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const prefixo = (id) => String(id ?? '').slice(0, 8);
export const lit = (s) => (s === null || s === undefined ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const jsonLit = (o) => `${lit(JSON.stringify(o ?? {}))}::jsonb`;
export function uuidLit(s) {
  if (!UUID_RE.test(String(s))) throw new Error('id inválido para SQL');
  return `'${String(s).toLowerCase()}'::uuid`;
}
const uuidArray = (ids) => (ids.length ? `array[${ids.map(uuidLit).join(',')}]` : 'array[]::uuid[]');
const doc = (linhas) => {
  const v = linhas?.[0]?.doc;
  return typeof v === 'string' ? JSON.parse(v) : v;
};

/** Mesmo número com e sem o 9º dígito ⇒ mesmo texto (regra da 2.63). */
export function telefoneSemNove(t) {
  const d = String(t ?? '').replace(/\D/g, '');
  const m = d.match(/^55(\d{2})9([6-9]\d{7})$/);
  return m ? `55${m[1]}${m[2]}` : d;
}

export function caminhosDoToken(env = process.env) {
  return [
    env.SUPABASE_CRM_MGMT_TOKEN_FILE,
    'C:/Users/filip_mg5w2c4/grupo-acreditando/.credenciais/supabase-crm-mgmt.token',
    path.join(os.homedir(), 'grupo-acreditando', '.credenciais', 'supabase-crm-mgmt.token'),
  ].filter(Boolean);
}

function lerToken(env = process.env) {
  if (env.SUPABASE_CRM_MGMT_TOKEN) return env.SUPABASE_CRM_MGMT_TOKEN.trim();
  const arquivo = caminhosDoToken(env).find((p) => fs.existsSync(p));
  if (!arquivo) throw new Error(`Token não encontrado. Procurei em:\n  ${caminhosDoToken(env).join('\n  ')}`);
  return fs.readFileSync(arquivo, 'utf8').trim();
}

export function criarCliente({ token, fetchImpl = globalThis.fetch, esperar = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const limpar = (s) => String(s).split(token).join('[token]');
  return async function q(sql) {
    for (let tentativa = 1; ; tentativa++) {
      const res = await fetchImpl(`https://api.supabase.com/v1/projects/${REF}/database/query`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: sql }),
      });
      // 429 = recusado antes de chegar ao banco: repetir é seguro. Outro erro nunca é repetido.
      if (res.status === 429 && tentativa <= 5) {
        await esperar((Number(res.headers?.get?.('retry-after')) || 20) * 1000);
        continue;
      }
      const corpo = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${limpar(corpo)}`);
      return corpo ? JSON.parse(corpo) : [];
    }
  };
}

/** Só a primeira linha do erro: DETAIL e CONTEXT trazem valores e o comando (nome, telefone). */
export function erroSemDado(e) {
  const s = String(e?.message ?? e);
  const marca = s.match(/2\.83 MUDOU[^"\\\n]*/);
  if (marca) return marca[0].slice(0, 200);
  return s.split(/\\n|\r|\n|\b(?:DETAIL|CONTEXT|HINT|QUERY|WHERE|LINE \d+)\b/)[0].replace(/\d{6,}/g, '[número]').trim().slice(0, 200);
}

// ---------------------------------------------------------------------------------------------
// Medição
// ---------------------------------------------------------------------------------------------
export const sqlMedicao = () => `/* 2.83:medicao */
with c as (
  select m.* from public.messaging_conversations m
  join public.messaging_channels ch on ch.id = m.channel_id and ch.provider = 'gptmaker'
), alvo as (
  select c.* from c
  where c.external_contact_id like '%@lid'
     or c.external_contact_id like '%${SUFIXO_SUCEDIDA}'
     or c.metadata->>'gptmaker_lid' is not null
     or c.metadata->>'sucedida_por' is not null
     or c.external_contact_name ilike '%@lid%'
     or c.id::text in (select x.metadata->>'sucedida_por' from c x where x.metadata->>'sucedida_por' is not null)
)
select jsonb_build_object(
  'conversas', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id, 'channel_id', a.channel_id, 'contact_id', a.contact_id, 'chave', a.external_contact_id,
      'nome', a.external_contact_name, 'sucedida_por', a.metadata->>'sucedida_por',
      'lid', a.metadata->>'gptmaker_lid', 'chat_id', a.metadata->>'gptmaker_chat_id',
      'chave_anterior', a.metadata->>'chave_anterior',
      'proprias', (select count(*) from public.messaging_messages g
                    where g.conversation_id = a.id and g.metadata->>'gptmaker_chat_id' = a.external_contact_id),
      'transferida', exists (select 1 from public.v_transferencia_da_conversa t where t.conversation_id = a.id)
    ) order by a.id), '[]'::jsonb) from alvo a),
  'apelidos', (select coalesce(jsonb_agg(jsonb_build_object(
      'channel_id', al.channel_id, 'alias', al.alias, 'status', al.status, 'phone', al.phone)), '[]'::jsonb)
    from public.messaging_contact_aliases al),
  'cards', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', d.id, 'titulo', d.title, 'stage_id', d.stage_id, 'nome', k.name) order by d.id), '[]'::jsonb)
    from public.deals d left join public.contacts k on k.id = d.contact_id
    where d.title ilike '%@lid%' and d.deleted_at is null and d.is_won = false and d.is_lost = false),
  'transferidas_total', (select count(*) from public.v_transferencia_da_conversa)
) as doc`;

// ---------------------------------------------------------------------------------------------
// Classificação (pura)
// ---------------------------------------------------------------------------------------------
const CHAVE_TELEFONE = /^([^-]+)-(\d+)$/;

export function classificar(medida) {
  const conversas = medida.conversas ?? [];
  const porChave = new Map(conversas.map((c) => [`${c.channel_id}|${c.chave}`, c]));
  const porId = new Map(conversas.map((c) => [c.id, c]));
  const apelidos = new Map((medida.apelidos ?? []).map((a) => [`${a.channel_id}|${a.alias}`, a]));
  const antigasDe = new Map();
  const pares = [];
  const excecoes = [];

  for (const c of conversas) {
    if (!c.sucedida_por || c.chave.endsWith(SUFIXO_SUCEDIDA)) continue;
    const s = porId.get(c.sucedida_por);
    if (!s || s.id === c.id || !CHAVE_TELEFONE.test(s.chave)) {
      excecoes.push({ tipo: 'conversa', id: c.id, motivo: 'aponta para uma conversa que não existe ou não tem chave de telefone' });
      continue;
    }
    antigasDe.set(s.id, [...(antigasDe.get(s.id) ?? []), c]);
  }

  for (const c of conversas) {
    const m = c.chave.match(CHAVE_TELEFONE);
    const antigas = antigasDe.get(c.id) ?? [];
    if (!m || (!c.lid && !antigas.length)) continue;

    const recusar = (motivo) => excecoes.push({ tipo: 'conversa', id: c.id, motivo });
    if (antigas.length > 1) { recusar('mais de uma conversa antiga aponta para ela'); continue; }
    const antiga = antigas[0] ?? null;
    const lid = c.lid ?? antiga.chave.slice(antiga.chave.indexOf('-') + 1);
    const chaveLid = `${m[1]}-${lid}`;
    const apelido = apelidos.get(`${c.channel_id}|${lid}`);

    if (!/^\d+@lid$/.test(lid)) { recusar('código em formato desconhecido'); continue; }
    if (Number(c.proprias) > 0) { recusar('tem chat próprio no telefone'); continue; }
    if (!apelido || apelido.status !== 'resolved' || !apelido.phone) { recusar('apelido ambíguo ou sem telefone'); continue; }
    if (telefoneSemNove(apelido.phone) !== telefoneSemNove(m[2])) { recusar('telefone do apelido diferente do da conversa'); continue; }
    if (antiga && (antiga.channel_id !== c.channel_id || antiga.chave !== chaveLid)) { recusar('a conversa antiga tem outro código'); continue; }
    if (!antiga && porChave.has(`${c.channel_id}|${chaveLid}`)) { recusar('a chave @lid já é de outra conversa'); continue; }
    if (porChave.has(`${c.channel_id}|${chaveLid}${SUFIXO_SUCEDIDA}`)) { recusar('já existe uma conversa aposentada com esta chave'); continue; }

    pares.push({
      id: c.id,
      antigaId: antiga?.id ?? null,
      channelId: c.channel_id,
      mesmoContato: antiga ? antiga.contact_id === c.contact_id : null,
      lid,
      telefone: apelido.phone,
      chaveTelefone: c.chave,
      chaveLid,
      antes: { chat_id: c.chat_id ?? null, chave_anterior: c.chave_anterior ?? null },
    });
  }

  const nomes = conversas.filter((c) => /@lid/i.test(c.nome ?? '')).map((c) => ({ id: c.id, de: c.nome }));

  const cards = [];
  for (const d of medida.cards ?? []) {
    if (!TITULO_COM_CODIGO.test(d.titulo)) {
      excecoes.push({ tipo: 'card', id: d.id, motivo: 'título em outro formato (pode ter sido escrito por gente)' });
      continue;
    }
    const nome = (d.nome ?? '').trim();
    const usarNome = nome !== '' && !/@lid/i.test(nome);
    cards.push({ id: d.id, stageId: d.stage_id, de: d.titulo, para: `${usarNome ? nome : CONTATO_SEM_NOME} - WhatsApp`, comNome: usarNome });
  }

  return { pares, nomes, cards, excecoes };
}

/** Resumo da lista: muda se qualquer item mudar. É o que liga o OK do Filipe ao que será escrito. */
export function codigoDaLista({ pares, nomes, cards }) {
  return crypto.createHash('sha256').update(JSON.stringify({ pares, nomes, cards })).digest('hex').slice(0, 12);
}

function contarTransferidas(medida, pares) {
  const t = new Map((medida.conversas ?? []).map((c) => [c.id, c.transferida === true]));
  return {
    antigas: pares.filter((p) => p.antigaId && t.get(p.antigaId)).length,
    vivas: pares.filter((p) => t.get(p.id)).length,
    total: Number(medida.transferidas_total),
  };
}

// ---------------------------------------------------------------------------------------------
// SQL de escrita
// ---------------------------------------------------------------------------------------------
const TAG = '$conv283$';
const bloco = (nome, linhas, ensaio) => `/* 2.83:${nome}${ensaio ? ':ensaio' : ''} */
do ${TAG}
declare
  v_n int := 0;
begin
${linhas.join('\n')}${ensaio ? `\n  raise exception '${MARCA_ENSAIO} (%)', v_n;` : ''}
end
${TAG};`;
const exigir = (motivo) => `  if not found then raise exception '${MARCA_MUDOU}: ${motivo}'; end if;`;

export function sqlDoPar(p, { ensaio = false } = {}) {
  const l = [];
  if (p.antigaId) {
    l.push(`  perform 1 from public.messaging_conversations where id = ${uuidLit(p.antigaId)} and channel_id = ${uuidLit(p.channelId)}
    and external_contact_id = ${lit(p.chaveLid)} and metadata->>'sucedida_por' = ${lit(p.id)} for update;`, exigir('a conversa antiga não está mais como na medição'));
  }
  l.push(`  perform 1 from public.messaging_conversations where id = ${uuidLit(p.id)} and channel_id = ${uuidLit(p.channelId)}
    and external_contact_id = ${lit(p.chaveTelefone)} for update;`, exigir('a conversa viva não está mais como na medição'));
  l.push(`  perform 1 from public.messaging_contact_aliases where channel_id = ${uuidLit(p.channelId)} and alias = ${lit(p.lid)}
    and status = 'resolved' and phone = ${lit(p.telefone)};`, exigir('o apelido mudou'));
  l.push(`  if exists (select 1 from public.messaging_messages where conversation_id = ${uuidLit(p.id)}
    and metadata->>'gptmaker_chat_id' = ${lit(p.chaveTelefone)}) then raise exception '${MARCA_MUDOU}: passou a ter chat próprio'; end if;`);
  // A ordem importa: a antiga solta a chave @lid antes de a viva recebê-la (UNIQUE channel_id + external_contact_id).
  if (p.antigaId) {
    l.push(`  update public.messaging_conversations set external_contact_id = ${lit(p.chaveLid + SUFIXO_SUCEDIDA)} where id = ${uuidLit(p.antigaId)};`);
  }
  l.push(`  update public.messaging_conversations set external_contact_id = ${lit(p.chaveLid)},
    metadata = coalesce(metadata, '{}'::jsonb) || ${jsonLit({ gptmaker_chat_id: p.chaveLid, chave_anterior: p.chaveTelefone })}
    where id = ${uuidLit(p.id)};`);
  return bloco(`par:${prefixo(p.id)}`, l, ensaio);
}

export function sqlDosNomes(nomes, { ensaio = false } = {}) {
  return bloco('nomes', [
    `  update public.messaging_conversations set external_contact_name = null
    where id = any(${uuidArray(nomes.map((n) => n.id))}) and external_contact_name ilike '%@lid%';`,
    '  get diagnostics v_n = row_count;',
  ], ensaio);
}

/** Um card por vez dentro do bloco: o que o `check_deal_duplicate` barrar não derruba os outros. */
export function sqlDosCards(cards, { ensaio = false, volta = false } = {}) {
  const l = cards.map((c) => {
    const [de, para] = volta ? [c.para, c.de] : [c.de, c.para];
    return `  begin
    update public.deals set title = ${lit(para)} where id = ${uuidLit(c.id)} and title = ${lit(de)};
    if found then v_n := v_n + 1; end if;
  exception when unique_violation then null;
  end;`;
  });
  return bloco(volta ? 'volta-cards' : 'cards', l, ensaio);
}

export function sqlDaVoltaDoPar(p, { ensaio = false } = {}) {
  const anteriores = {};
  if (p.antes.chat_id !== null) anteriores.gptmaker_chat_id = p.antes.chat_id;
  if (p.antes.chave_anterior !== null) anteriores.chave_anterior = p.antes.chave_anterior;
  // Primeiro a viva solta a chave @lid; depois ela volta para a antiga.
  const l = [
    `  update public.messaging_conversations set external_contact_id = ${lit(p.chaveTelefone)},
    metadata = (metadata - 'gptmaker_chat_id' - 'chave_anterior') || ${jsonLit(anteriores)}
    where id = ${uuidLit(p.id)} and external_contact_id = ${lit(p.chaveLid)}
      and metadata->>'gptmaker_chat_id' = ${lit(p.chaveLid)} and metadata->>'chave_anterior' = ${lit(p.chaveTelefone)};`,
    exigir('a conversa viva não está como o script deixou'),
  ];
  if (p.antigaId) {
    l.push(`  update public.messaging_conversations set external_contact_id = ${lit(p.chaveLid)}
    where id = ${uuidLit(p.antigaId)} and external_contact_id = ${lit(p.chaveLid + SUFIXO_SUCEDIDA)};`,
      exigir('a conversa antiga não está como o script deixou'));
  }
  return bloco(`volta:${prefixo(p.id)}`, l, ensaio);
}

export function sqlDaVoltaDosNomes(nomes, { ensaio = false } = {}) {
  return bloco('volta-nomes', nomes.map((n) => `  update public.messaging_conversations set external_contact_name = ${lit(n.de)} where id = ${uuidLit(n.id)} and external_contact_name is null;`), ensaio);
}

// ---------------------------------------------------------------------------------------------
// Backup e releitura, por id
// ---------------------------------------------------------------------------------------------
const idsDasConversas = ({ pares, nomes }) => [...new Set([...pares.flatMap((p) => [p.id, p.antigaId]), ...nomes.map((n) => n.id)].filter(Boolean))];

const sqlReleitura = (plano) => `/* 2.83:releitura */
select jsonb_build_object(
  'conversas', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'chave', external_contact_id, 'nome', external_contact_name,
      'chat_id', metadata->>'gptmaker_chat_id', 'chave_anterior', metadata->>'chave_anterior')), '[]'::jsonb)
    from public.messaging_conversations where id = any(${uuidArray(idsDasConversas(plano))})),
  'cards', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'titulo', title, 'stage_id', stage_id)), '[]'::jsonb)
    from public.deals where id = any(${uuidArray(plano.cards.map((c) => c.id))}))
) as doc`;

const sqlBackup = (plano) => `/* 2.83:backup */
select jsonb_build_object(
  'messaging_conversations', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.messaging_conversations x where x.id = any(${uuidArray(idsDasConversas(plano))})),
  'deals', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.deals x where x.id = any(${uuidArray(plano.cards.map((c) => c.id))}))
) as doc`;

/** Compara o que está no banco com o pretendido. `volta`: o pretendido é o estado de antes. */
export function conferir(plano, lido, { volta = false } = {}) {
  const conv = new Map((lido.conversas ?? []).map((c) => [c.id, c]));
  const card = new Map((lido.cards ?? []).map((c) => [c.id, c]));
  const erros = [];
  const barrados = [];
  for (const p of plano.pares) {
    const v = conv.get(p.id);
    const quer = volta
      ? { chave: p.chaveTelefone, chat_id: p.antes.chat_id, chave_anterior: p.antes.chave_anterior }
      : { chave: p.chaveLid, chat_id: p.chaveLid, chave_anterior: p.chaveTelefone };
    const bateu = v && v.chave === quer.chave && (v.chat_id ?? null) === quer.chat_id && (v.chave_anterior ?? null) === quer.chave_anterior;
    const antigaOk = !p.antigaId || conv.get(p.antigaId)?.chave === (volta ? p.chaveLid : p.chaveLid + SUFIXO_SUCEDIDA);
    if (!bateu || !antigaOk) erros.push(`conversa ${prefixo(p.id)}: a releitura não mostra o valor pretendido`);
  }
  for (const n of plano.nomes) {
    const lidoNome = conv.get(n.id)?.nome ?? null;
    if (volta ? lidoNome !== n.de : /@lid/i.test(lidoNome ?? '')) erros.push(`conversa ${prefixo(n.id)}: nome ${volta ? 'não voltou' : 'ainda com código'}`);
  }
  for (const c of plano.cards) {
    const v = card.get(c.id);
    const [de, para] = volta ? [c.para, c.de] : [c.de, c.para];
    if (v?.titulo === para) continue;
    if (v?.titulo === de) barrados.push({ tipo: 'card', id: c.id, motivo: 'barrado: há outro card aberto do mesmo contato na mesma etapa' });
    else erros.push(`card ${prefixo(c.id)}: título diferente do pretendido (alguém editou?)`);
  }
  return { erros, barrados };
}

export function checarIgnoradoPeloGit(arquivo, run = execFileSync) {
  let pasta = path.dirname(arquivo);
  while (!fs.existsSync(pasta) && path.dirname(pasta) !== pasta) pasta = path.dirname(pasta);
  try {
    run('git', ['-C', pasta, 'check-ignore', '-q', arquivo], { stdio: 'ignore' });
    return { ok: true, motivo: 'ignorado pelo git' };
  } catch (e) {
    if (e?.status === 128) return { ok: true, motivo: 'fora de repositório git' };
    return { ok: false, motivo: 'o caminho do backup NÃO está ignorado pelo git' };
  }
}

// ---------------------------------------------------------------------------------------------
// Orquestração
// ---------------------------------------------------------------------------------------------
export function lerArgs(argv) {
  const a = { escrever: false, ensaio: false, lista: null, reverter: null, dirBackup: DIR_BACKUP_PADRAO };
  const valor = (i, nome) => {
    if (!argv[i] || argv[i].startsWith('--')) throw new Error(`${nome} exige um valor`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--eu-autorizo') a.escrever = true;
    else if (argv[i] === '--ensaio') a.ensaio = true;
    else if (argv[i] === '--lista') a.lista = valor(++i, '--lista');
    else if (argv[i] === '--reverter') a.reverter = valor(++i, '--reverter');
    else if (argv[i] === '--dir-backup') a.dirBackup = valor(++i, '--dir-backup');
    else throw new Error(`argumento desconhecido: ${argv[i]}`);
  }
  if (a.ensaio && a.escrever) throw new Error('--ensaio e --eu-autorizo são exclusivos');
  if (a.escrever && !a.reverter && !a.lista) throw new Error('--eu-autorizo exige --lista <código> (sai da medição aprovada pelo Filipe)');
  return a;
}

/** Roda um bloco. No ensaio, só o aborto com a marca conta como sucesso. */
async function rodar(q, sql, ensaio) {
  if (!ensaio) return q(sql);
  try {
    await q(sql);
  } catch (e) {
    if (String(e.message).includes(MARCA_ENSAIO)) return null;
    throw e;
  }
  throw new Error('o ensaio não foi abortado pelo Postgres: NÃO CONFIAR, conferir o banco');
}

/** Roda um bloco por par. Só o "mudou desde a medição" vira exceção; outro erro para tudo. */
async function rodarPares(q, pares, montar, ensaio, feitos, excecoes) {
  for (const p of pares) {
    try {
      await rodar(q, montar(p, { ensaio }), ensaio);
      feitos.push(p);
    } catch (e) {
      if (!String(e.message).includes(MARCA_MUDOU)) throw e;
      excecoes.push({ tipo: 'conversa', id: p.id, motivo: erroSemDado(e) });
    }
  }
}

function mostrarExcecoes(excecoes, log) {
  log(`Exceções (não mexe): ${excecoes.length}`);
  for (const e of excecoes) log(`  ${e.tipo} ${prefixo(e.id)} · ${e.motivo}`);
}

function mostrarLista(plano, log) {
  const com = plano.pares.filter((p) => p.antigaId);
  log(`\nConversas a corrigir: ${plano.pares.length} (${com.length} com a antiga, ${com.filter((p) => p.mesmoContato).length} delas do mesmo contato; ${plano.pares.length - com.length} sem a antiga)`);
  for (const p of plano.pares) log(`  viva ${prefixo(p.id)}${p.antigaId ? ` · antiga ${prefixo(p.antigaId)}` : ''}`);
  log(`Nomes de conversa com código: ${plano.nomes.length}`);
  log(`Títulos de card com código: ${plano.cards.length} (${plano.cards.filter((c) => c.comNome).length} passam ao nome do contato, os outros ao texto neutro)`);
  for (const c of plano.cards) log(`  card ${prefixo(c.id)} · ${c.comNome ? 'nome do contato' : 'texto neutro'}`);
  mostrarExcecoes(plano.excecoes, log);
}

export async function executar({ q, args, log = console.log, agora = () => new Date(), checkIgnore = checarIgnoradoPeloGit, scriptPath = fileURLToPath(import.meta.url) }) {
  const modo = args.escrever ? 'ESCRITA' : args.ensaio ? 'ENSAIO (abortado pelo Postgres)' : 'SÓ LEITURA';
  log(`Story 2.83 — ${args.reverter ? 'VOLTA, ' : ''}${modo}`);
  if (args.reverter) return reverter({ q, args, log });

  const antes = doc(await q(sqlMedicao()));
  const plano = classificar(antes);
  const lista = codigoDaLista(plano);
  const t0 = contarTransferidas(antes, plano.pares);
  mostrarLista(plano, log);
  log(`Conversas transferidas: antigas ${t0.antigas}, vivas ${t0.vivas}, total do CRM ${t0.total}`);
  log(`Código da lista: ${lista}`);

  if (!plano.pares.length && !plano.nomes.length && !plano.cards.length) {
    log('\nNada a fazer.');
    return { codigo: 0, plano, lista };
  }
  if (!args.escrever && !args.ensaio) {
    log(`\nNada foi escrito. Depois do OK do Filipe: --eu-autorizo --lista ${lista}`);
    return { codigo: 0, plano, lista };
  }

  let arquivo = null;
  if (args.escrever) {
    if (args.lista !== lista) {
      log('\nPARADO: a lista mudou desde o código informado. Nada foi escrito. Mostrar a lista nova ao Filipe.');
      return { codigo: 2, plano, lista };
    }
    const stamp = agora().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const dir = path.join(args.dirBackup, `2.83-${stamp}`);
    arquivo = path.join(dir, 'backup.json');
    const ig = checkIgnore(arquivo);
    if (!ig.ok) {
      log(`\nPARADO: ${ig.motivo}. Nada foi escrito.`);
      return { codigo: 2, plano, lista };
    }
    const linhas = doc(await q(sqlBackup(plano)));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(arquivo, JSON.stringify({ story: '2.83', criadoEm: agora().toISOString(), lista, plano, linhas }, null, 2), 'utf8');
    fs.copyFileSync(scriptPath, path.join(dir, path.basename(scriptPath))); // quem restaura vai junto do backup
    const relido = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    const nConv = relido.linhas.messaging_conversations.length;
    if (nConv !== idsDasConversas(plano).length || relido.linhas.deals.length !== plano.cards.length || codigoDaLista(relido.plano) !== lista) {
      log('\nPARADO: o backup relido não confere. Nada foi escrito.');
      return { codigo: 3, backup: arquivo };
    }
    log(`\nBackup: ${arquivo} (${nConv} conversas, ${relido.linhas.deals.length} cards)`);
  }

  const op = { ensaio: args.ensaio };
  const feitos = [];
  const excecoes = [...plano.excecoes];
  try {
    await rodarPares(q, plano.pares, sqlDoPar, args.ensaio, feitos, excecoes);
    if (plano.nomes.length) await rodar(q, sqlDosNomes(plano.nomes, op), args.ensaio);
    if (plano.cards.length) await rodar(q, sqlDosCards(plano.cards, op), args.ensaio);
  } catch (e) {
    log(`\nPARADO depois de ${feitos.length} conversa(s): ${erroSemDado(e)}`);
    if (arquivo) log(`O que já foi escrito pode voltar com --reverter "${arquivo}"`);
    return { codigo: 3, plano, feitos: feitos.length, backup: arquivo };
  }

  if (args.ensaio) {
    log(`\nENSAIO: ${feitos.length} de ${plano.pares.length} conversas passaram, mais os nomes e os cards. Nada foi escrito.`);
    mostrarExcecoes(excecoes, log);
    return { codigo: feitos.length === plano.pares.length ? 0 : 5, plano, lista, excecoes };
  }

  const { erros, barrados } = conferir({ ...plano, pares: feitos }, doc(await q(sqlReleitura(plano))));
  excecoes.push(...barrados);
  const depois = doc(await q(sqlMedicao()));
  const resto = classificar(depois);
  const t1 = contarTransferidas(depois, feitos);
  const listados = new Set(excecoes.map((e) => e.id));
  for (const p of resto.pares) if (!listados.has(p.id)) erros.push(`conversa ${prefixo(p.id)}: ainda com a chave errada`);
  for (const n of resto.nomes) erros.push(`conversa ${prefixo(n.id)}: ainda com código no nome`);
  for (const c of resto.cards) if (!listados.has(c.id)) erros.push(`card ${prefixo(c.id)}: ainda com código no título`);

  log(`\nConversas corrigidas: ${feitos.length}`);
  log(`Conversas transferidas, antes -> depois: antigas ${t0.antigas} -> ${t1.antigas}; vivas ${t0.vivas} -> ${t1.vivas}; total do CRM ${t0.total} -> ${t1.total}`);
  mostrarExcecoes(excecoes, log);
  if (erros.length) {
    log('\nRELEITURA REPROVOU — tentado, não confirmado:');
    for (const e of new Set(erros)) log(`  - ${e}`);
    return { codigo: 3, plano, feitos: feitos.length, backup: arquivo, excecoes, erros };
  }
  log('\nFeito e confirmado pela releitura. Esperar 5 minutos (cache) antes do envio de teste.');
  return { codigo: 0, plano, feitos: feitos.length, backup: arquivo, excecoes, transferidas: { antes: t0, depois: t1 } };
}

async function reverter({ q, args, log }) {
  const backup = JSON.parse(fs.readFileSync(args.reverter, 'utf8'));
  if (backup.story !== '2.83' || !backup.plano?.pares) {
    log('PARADO: o arquivo não é um backup da 2.83.');
    return { codigo: 2 };
  }
  const { plano } = backup;
  log(`Backup de ${backup.criadoEm}: ${plano.pares.length} conversas, ${plano.nomes.length} nomes, ${plano.cards.length} cards.`);
  if (!args.escrever && !args.ensaio) {
    log('Nada foi escrito. Para voltar: --reverter <arquivo> --eu-autorizo');
    return { codigo: 0 };
  }

  const op = { ensaio: args.ensaio };
  const voltaram = [];
  const ficaram = [];
  try {
    await rodarPares(q, plano.pares, sqlDaVoltaDoPar, args.ensaio, voltaram, ficaram);
    if (plano.nomes.length) await rodar(q, sqlDaVoltaDosNomes(plano.nomes, op), args.ensaio);
    if (plano.cards.length) await rodar(q, sqlDosCards(plano.cards, { ...op, volta: true }), args.ensaio);
  } catch (e) {
    log(`PARADO depois de ${voltaram.length} conversa(s): ${erroSemDado(e)}`);
    return { codigo: 3, voltaram: voltaram.length };
  }
  if (args.ensaio) {
    log(`ENSAIO DA VOLTA: ${voltaram.length} conversas passaram. Nada foi escrito.`);
    mostrarExcecoes(ficaram, log);
    return { codigo: 0, voltaram: voltaram.length, ficaram };
  }

  // Nome e título que alguém mudou depois do script ficam como estão: são listados, não são erro.
  const lido = doc(await q(sqlReleitura(plano)));
  const soPares = conferir({ pares: voltaram, nomes: [], cards: [] }, lido, { volta: true });
  const resto = conferir({ pares: [], nomes: plano.nomes, cards: plano.cards }, lido, { volta: true });
  log(`Conversas que voltaram: ${voltaram.length}`);
  mostrarExcecoes([...ficaram, ...resto.barrados], log);
  for (const e of resto.erros) log(`  ficou como está — ${e}`);
  if (soPares.erros.length) {
    log('RELEITURA REPROVOU:');
    for (const e of soPares.erros) log(`  - ${e}`);
    return { codigo: 3, voltaram: voltaram.length, ficaram };
  }
  log('Volta confirmada pela releitura.');
  return { codigo: 0, voltaram: voltaram.length, ficaram };
}

async function main() {
  let args;
  try {
    args = lerArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  try {
    const r = await executar({ q: criarCliente({ token: lerToken() }), args });
    process.exit(r.codigo);
  } catch (e) {
    console.error(`ERRO: ${erroSemDado(e)}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url.toLowerCase() === pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase()) {
  await main();
}
