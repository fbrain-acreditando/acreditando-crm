/**
 * Postgres de verdade dentro do teste (PGlite) — story 2.83, Q2 do @qa.
 *
 * As funções, os gatilhos e as views saem das MIGRATIONS do repo: mudar o SQL muda o
 * que o teste exercita. As tabelas são um recorte escrito à mão, só com as colunas
 * usadas aqui; não há PostgREST nem RLS. Só dados inventados.
 */
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
const M = 'supabase/migrations/';
const ler = (f: string) => fs.readFileSync(M + f, 'utf8').replace(/\r\n/g, '\n');
const entre = (s: string, a: string, b: string) => { const i = s.indexOf(a); if (i < 0) throw new Error('não achei ' + a); const j = s.indexOf(b, i); if (j < 0) throw new Error('não achei fim ' + b); return s.slice(i, j + b.length); };
export const NOVA = ler('20261218120000_titulo_neutro_do_card.sql');
export const REVERTER = ler('20261218120000_titulo_neutro_do_card_REVERTER.sql');
export const ORG = '00000000-0000-4000-8000-000000000001', CANAL = '00000000-0000-4000-8000-0000000000c1', BU = '00000000-0000-4000-8000-0000000000b1';
export const BOARD = '5f6bded2-0f7c-418d-9598-7ea75d032242', LEAD_NOVO = '82d1a222-eeff-4627-baed-881908dbd702', CONTATO_REAL = '82a1cd0b-bd3d-48ba-af46-c9c7d70e77a9', QUALI = '3b1384fa-5fe2-4725-a8e1-7576a8690637', PERDIDO = '78defbd3-6ca4-4b96-b67a-2268e7e6dce5';

export async function criarBanco({ comNova = true } = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
create role anon; create role authenticated; create role service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
create table contacts (id uuid primary key default gen_random_uuid(), organization_id uuid not null, name text not null, phone text, email text, source text, avatar text, deleted_at timestamptz, merged_into_id uuid, created_at timestamptz default clock_timestamp(), updated_at timestamptz default now());
create table board_stages (id uuid primary key, board_id uuid, name text, label text, "order" int);
create table deals (id uuid primary key default gen_random_uuid(), organization_id uuid, board_id uuid, stage_id uuid, contact_id uuid references contacts(id), title text not null, value numeric, custom_fields jsonb, is_won boolean not null default false, is_lost boolean not null default false, deleted_at timestamptz, created_at timestamptz default clock_timestamp(), updated_at timestamptz default now());
create table messaging_channels (id uuid primary key, organization_id uuid, business_unit_id uuid, provider text, external_identifier text, credentials jsonb, settings jsonb, status text);
create table lead_routing_rules (channel_id uuid, board_id uuid, stage_id uuid, transfer_stage_id uuid, replied_stage_id uuid, enabled boolean);
create table messaging_webhook_events (id uuid primary key default gen_random_uuid(), channel_id uuid, event_type text, external_event_id text, payload jsonb, processed boolean, processed_at timestamptz, error text, created_at timestamptz default clock_timestamp(), unique(channel_id, external_event_id));
create table messaging_contact_aliases (id uuid primary key default gen_random_uuid(), organization_id uuid, channel_id uuid, alias text, phone text, status text, conflicting_phones text[], conversation_id uuid, deal_id uuid, review_reason text, resolved_at timestamptz, last_seen_at timestamptz, unique(channel_id, alias));
create table messaging_conversations (id uuid primary key default gen_random_uuid(), organization_id uuid not null, channel_id uuid not null, business_unit_id uuid not null, contact_id uuid references contacts(id), external_contact_id text not null, external_contact_name text, external_contact_avatar text, status text not null default 'open', priority text default 'normal', assigned_user_id uuid, assigned_at timestamptz, unread_count int not null default 0, message_count int not null default 0, last_message_at timestamptz, last_message_preview text, last_message_direction text, metadata jsonb default '{}', created_at timestamptz not null default clock_timestamp(), updated_at timestamptz not null default now(), constraint messaging_conversations_unique unique (channel_id, external_contact_id));
create table messaging_messages (id uuid primary key default gen_random_uuid(), conversation_id uuid references messaging_conversations(id) on delete cascade, external_id text, direction text, content_type text, content jsonb, status text, sent_at timestamptz, sender_name text, metadata jsonb, created_at timestamptz not null default clock_timestamp(), unique(conversation_id, external_id));
create table activities (id uuid primary key default gen_random_uuid(), organization_id uuid, deal_id uuid, contact_id uuid, type text, title text, description text, date timestamptz, completed boolean);
create table etapa_mudou (deal_id uuid);
create function anota_etapa() returns trigger language plpgsql as $$ begin if new.stage_id is distinct from old.stage_id then insert into etapa_mudou values (new.id); end if; return new; end $$;
create trigger t_etapa after update on deals for each row execute function anota_etapa();
`);
  await db.exec(entre(ler('20260221200002_fix_function_search_path.sql'), 'CREATE OR REPLACE FUNCTION public.check_deal_duplicate()', '$$;'));
  await db.exec('create trigger check_deal_duplicate_trigger before insert or update on deals for each row execute function check_deal_duplicate();');
  await db.exec(ler('20260810150000_propagate_contact_name.sql'));
  await db.exec(ler('20260810153000_rename_lead_rpc.sql'));
  await db.exec(ler('20261103140000_o_mesmo_telefone_com_e_sem_o_nono_digito.sql'));
  await db.exec(entre(ler('20260812210000_metricas_de_atendimento_bloco_b.sql'), 'create or replace view public.v_transferencia_da_conversa', 'group by c.id, c.organization_id;'));
  await db.exec(entre(ler('20260814120000_fila_de_atendimento_bloco_a.sql'), 'create or replace view public.v_fila_de_atendimento', 'order by m.conversation_id, m.created_at desc;'));
  if (comNova) { await db.exec(NOVA); await db.exec(NOVA); } // duas vezes: idempotência
  await db.exec(SEMENTE);
  return db;
}

const SEMENTE = `
insert into board_stages values ('${LEAD_NOVO}','${BOARD}','Lead novo','Lead novo',0),('${CONTATO_REAL}','${BOARD}','Contato Realizado','Contato Realizado',1),('${QUALI}','${BOARD}','Qualificado','Qualificado',2),('${PERDIDO}','${BOARD}','Perdido','Perdido',10);
insert into messaging_channels values ('${CANAL}','${ORG}','${BU}','gptmaker','x','{"webhookSecret":"s"}','{}','connected');
insert into lead_routing_rules values ('${CANAL}','${BOARD}','${LEAD_NOVO}',null,null,true);`;

export type Linha = Record<string, any>;

/** Esvazia tudo e repõe quadro, canal e regra de entrada. */
export async function limpar(db: PGlite): Promise<void> {
  await db.exec(`truncate contacts, deals, messaging_conversations, messaging_messages, messaging_contact_aliases, messaging_webhook_events, activities, etapa_mudou, board_stages, messaging_channels, lead_routing_rules cascade; ${SEMENTE}`);
}

/**
 * Dois cards abertos na mesma etapa só existem porque a junção de contatos desliga o
 * gatilho: imita isso.
 */
export async function semGatilhoDeDuplicado(db: PGlite, f: () => Promise<unknown>): Promise<void> {
  await db.exec('alter table deals disable trigger check_deal_duplicate_trigger');
  await f();
  await db.exec('alter table deals enable trigger check_deal_duplicate_trigger');
}

export type Falha = (tabela: string, op: string) => 'erro' | 'throw' | null;

const coluna = (c: string) => {
  const m = c.match(/^(\w+)->>(\w+)$/);
  return m ? `${m[1]}->>'${m[2]}'` : `"${c}"`;
};

/**
 * Cliente no formato do supabase-js que vira SQL de verdade: só o que o webhook usa.
 * `falha` injeta erro ou exceção; `antes` segura uma chamada (para montar corridas).
 */
export function cliente(db: PGlite, g: { falha?: Falha; antes?: (tabela: string, op: string) => Promise<void> }) {
  const barrar = async (tabela: string, op: string) => {
    await g.antes?.(tabela, op);
    const f = g.falha?.(tabela, op);
    if (f === 'throw') throw new Error(`rede: ${tabela}:${op}`);
    return f ? { data: null, error: { message: 'fora do ar', code: 'XX000' } } : null;
  };
  const rodar = async (sql: string, p: unknown[]) => {
    try {
      return { data: (await db.query<Linha>(sql, p)).rows, error: null };
    } catch (e) {
      const x = e as { message: string; code?: string };
      return { data: null, error: { message: x.message, code: x.code } };
    }
  };

  class Consulta {
    private op = 'select';
    private valores: Linha = {};
    private onde: string[] = [];
    private p: unknown[] = [];
    private ordem: string[] = [];
    private cols = '*';
    private max = '';
    private devolve = false;
    constructor(private tabela: string) {}
    private par(v: unknown) {
      this.p.push(v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v);
      return `$${this.p.length}`;
    }
    private filtro(c: string, op: string, v: unknown) {
      this.onde.push(`${coluna(c)} ${op} ${this.par(v)}`);
      return this;
    }
    select(c = '*') { this.cols = c; this.devolve = true; return this; }
    insert(v: Linha) { this.op = 'insert'; this.valores = v; return this; }
    update(v: Linha) { this.op = 'update'; this.valores = v; return this; }
    eq(c: string, v: unknown) { return this.filtro(c, '=', v); }
    lt(c: string, v: unknown) { return this.filtro(c, '<', v); }
    gte(c: string, v: unknown) { return this.filtro(c, '>=', v); }
    lte(c: string, v: unknown) { return this.filtro(c, '<=', v); }
    is(c: string) { this.onde.push(`${coluna(c)} is null`); return this; }
    in(c: string, vs: unknown[]) { this.onde.push(`${coluna(c)}::text in (${vs.map((v) => this.par(v)).join(',')})`); return this; }
    or(e: string) {
      const ops: Linha = { lt: '<', lte: '<=', like: 'like', eq: '=' };
      this.onde.push(`(${e.split(',').map((x) => {
        const m = x.match(/^([\w>-]+)\.(is|lt|lte|like|eq)\.(.*)$/);
        if (!m) throw new Error(`or() não suportado: ${x}`);
        return m[2] === 'is' ? `${coluna(m[1])} is null` : `${coluna(m[1])} ${ops[m[2]]} ${this.par(m[3].replace(/^"|"$/g, '').replace(/\*/g, '%'))}`;
      }).join(' or ')})`);
      return this;
    }
    order(c: string, o?: { ascending?: boolean }) { this.ordem.push(`"${c}" ${o?.ascending === false ? 'desc' : 'asc'}`); return this; }
    limit(n: number) { this.max = ` limit ${n}`; return this; }
    private async run() {
      const barrado = await barrar(this.tabela, this.op);
      if (barrado) return barrado;
      const chaves = Object.keys(this.valores).filter((k) => this.valores[k] !== undefined);
      let sql: string;
      if (this.op === 'insert') {
        sql = `insert into ${this.tabela} (${chaves.map((k) => `"${k}"`)}) values (${chaves.map((k) => this.par(this.valores[k]))}) returning *`;
      } else {
        // Os valores do SET entram depois dos filtros na lista de parâmetros; a ordem não importa ($n).
        const sets = chaves.map((k) => `"${k}" = ${this.par(this.valores[k])}`).join(', ');
        const where = this.onde.length ? ` where ${this.onde.join(' and ')}` : '';
        sql = this.op === 'update'
          ? `update ${this.tabela} set ${sets}${where} returning *`
          : `select ${this.cols} from ${this.tabela}${where}${this.ordem.length ? ` order by ${this.ordem.join(',')}` : ''}${this.max}`;
      }
      const r = await rodar(sql, this.p);
      return this.op === 'select' || this.devolve || r.error ? r : { data: null, error: null };
    }
    then<A, B>(ok: (v: any) => A, ruim?: (e: unknown) => B) { return this.run().then(ok, ruim); }
    async maybeSingle() { const r = await this.run(); return r.error ? r : { data: r.data?.[0] ?? null, error: null }; }
    async single() {
      const r = await this.run();
      if (r.error) return r;
      return r.data?.length === 1 ? { data: r.data[0], error: null } : { data: null, error: { message: 'not single', code: 'PGRST116' } };
    }
  }

  return {
    from: (t: string) => new Consulta(t),
    rpc: async (fn: string, args: Linha) => {
      const k = Object.keys(args);
      return (await barrar(fn, 'rpc')) ?? rodar(`select * from ${fn}(${k.map((x, i) => `${x} => $${i + 1}`)})`, k.map((x) => args[x]));
    },
  };
}
