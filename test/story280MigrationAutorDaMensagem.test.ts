// Story 2.80 — trava o que a migration não pode fazer. O ensaio em Postgres local fica fora do repo.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ler = (f: string) =>
  readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8').replace(/\r/g, '').replace(/--[^\n]*/g, '');
const sql = ler('20261203150000_autor_da_mensagem.sql');
const rev = ler('20261203150000_autor_da_mensagem_REVERTER.sql');
const funcoes = [...sql.matchAll(/create or replace function public\.(\w+)\([^$]*?\$\$/g)];

describe('migration 2.80', () => {
  it('só adiciona e não toca nas mensagens nem no tempo real', () => {
    expect(sql).not.toMatch(/\b(drop|truncate)\b/i);
    expect(sql).not.toMatch(/(update|insert into|delete from|alter table)\s+public\.messaging_/i);
    expect(sql).not.toMatch(/create trigger|publication/i);
  });
  it('toda função tem search_path fixo, REVOKE e GRANT', () => {
    expect(funcoes.length).toBe(22);
    for (const [cab, nome] of funcoes) {
      expect(cab, nome).toContain("set search_path = ''");
      expect(sql, nome).toMatch(new RegExp(`revoke all on function public\\.${nome}\\([^;]*from public, anon, authenticated;`));
      expect(sql, nome).toMatch(new RegExp(`grant execute on function public\\.${nome}\\([^;]*to service_role;`));
    }
  });
  it('toda tabela tem RLS e tudo nasce desligado', () => {
    const tabelas = [...sql.matchAll(/create table if not exists public\.(\w+)/g)].map((m) => m[1]);
    expect(tabelas).toHaveLength(4);
    for (const t of tabelas) expect(sql).toMatch(new RegExp(`alter table public\\.${t}\\s+enable row level security`));
    expect(sql).toMatch(/ligada\s+boolean not null default false/);
  });
  it('segredo só do cofre', () => {
    expect(sql).toContain("where name = 'cron_secret_stage_eval'");
    expect(sql).not.toMatch(/eyJ[\w-]{10,}|sbp_|Bearer [A-Za-z0-9]{8,}/);
  });
  it('reversão desliga os 4 agendamentos e mantém os dados', () => {
    const jobs = [...sql.matchAll(/cron\.schedule\('([\w-]+)'/g)].map((m) => m[1]);
    expect(jobs).toHaveLength(4);
    for (const j of jobs) expect(rev).toContain(`'${j}'`);
    expect(rev).toContain('set ligada = false');
    expect(rev).not.toMatch(/\b(drop|truncate|delete)\b/i);
  });
  it('a conversa de teste nunca é uma recusada ou nunca lida', () => {
    const f = /function public\.autoria_conversa_de_prova\([\s\S]*?\$\$([\s\S]*?)\$\$/.exec(sql)![1];
    expect(f).toContain("a.situacao = 'pronta' and a.fonte ~ '^[4-9]_'");
    expect(f).toMatch(/not exists[\s\S]*x\.fonte = '10_canal_recusado'/);
  });
});
