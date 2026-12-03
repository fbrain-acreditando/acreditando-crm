-- Story 2.80 — quem enviou cada mensagem: IA, pessoa, robô ou desconhecido.
--
-- Só ADICIONA: 4 tabelas, funções e 4 agendamentos. Não altera `messaging_messages`
-- (nem `sender_type`, nem `metadata`), não cria gatilho e não entra no tempo real.
--
-- 🔌 Nasce DESLIGADA (`autoria_controle.ligada = false`): sem ligar, os agendamentos
--    acordam, veem a chave e saem sem chamar a Vercel.
-- 🔑 Nenhum segredo aqui. O segredo é lido do cofre na hora (`cron_secret_stage_eval`).
-- 🔁 Idempotente. Reversão: `20261203150000_autor_da_mensagem_REVERTER.sql`.
--
-- As funções têm `search_path` vazio e todo nome qualificado. Só `service_role` executa.

-- ============================================================================
-- 1. Tabelas
-- ============================================================================
create table if not exists public.mensagem_autoria (
  message_id        uuid primary key references public.messaging_messages(id) on delete cascade,
  organization_id   uuid not null references public.organizations(id) on delete cascade,
  autor             text check (autor in ('ia', 'pessoa', 'robo', 'desconhecido')),
  conta_como_fala   boolean,
  fonte             text,
  versao_regra      smallint not null default 1,
  situacao          text not null default 'pendente'
                    check (situacao in ('pendente', 'processando', 'pronta', 'esgotada')),
  tentativas        smallint not null default 0,
  proxima_em        timestamptz not null default now(),
  processando_desde timestamptz,
  resolvida_em      timestamptz,
  ultimo_erro       text,
  -- NULL = rotina de 5 min; 7/30/90 = fase do histórico que registrou a linha.
  fase              smallint check (fase in (7, 30, 90)),
  -- AC8 — próxima página a ler PARA ESTA mensagem. Mensagem nova começa na 1 e a conversa
  -- recomeça da menor: nenhuma é dada como "não achada" sem procurar em tudo.
  proxima_pagina    smallint not null default 1,
  -- Autor vazio SÓ enquanto pendente. Resolvida sem autor não existe.
  constraint mensagem_autoria_autor_chk
    check ((situacao in ('pendente', 'processando')) = (autor is null)),
  constraint mensagem_autoria_fala_chk
    check (autor is null or (conta_como_fala is not null and fonte is not null))
);
comment on table public.mensagem_autoria is
  'Story 2.80 — quem enviou cada saída. Sem texto, nome ou telefone. Autor vazio = ainda '
  'pendente, e quem lê trata como desconhecido (nunca como IA).';

create index if not exists idx_mensagem_autoria_fila
  on public.mensagem_autoria (proxima_em) where situacao = 'pendente';
create index if not exists idx_mensagem_autoria_presas
  on public.mensagem_autoria (processando_desde) where situacao = 'processando';
create index if not exists idx_mensagem_autoria_org on public.mensagem_autoria (organization_id);

-- AC6c — transferências vistas na API. `conversation_id` e não o chat: o chat tem telefone.
create table if not exists public.mensagem_transferencia (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  external_id     text not null,
  conversation_id uuid not null references public.messaging_conversations(id) on delete cascade,
  ocorrida_em     timestamptz not null,
  tipo            text not null check (tipo in ('TRANSFER_HUMAN', 'TRANSFER_QUEUE')),
  lida_em         timestamptz not null default now(),
  primary key (organization_id, external_id)
);
create index if not exists idx_mensagem_transferencia_conversa
  on public.mensagem_transferencia (conversation_id, ocorrida_em);

-- Uma linha só: chave geral, pausa, teto do dia e fase do histórico.
create table if not exists public.autoria_controle (
  id               boolean primary key default true check (id),
  ligada           boolean not null default false,
  rotina_desde     timestamptz,
  pausada_ate      timestamptz,
  falhas_seguidas  smallint not null default 0,
  parada_por       text,
  parada_em        timestamptz,
  testada_em       timestamptz,
  -- Impressão do cadastro dos canais quando parou: mudou, retoma sozinha.
  parada_config    text,
  dia              date not null default ((now() at time zone 'America/Sao_Paulo')::date),
  chamadas         integer not null default 0,
  historico_fase   smallint check (historico_fase in (7, 30, 90)),
  historico_desde  timestamptz
);
insert into public.autoria_controle (id) values (true) on conflict do nothing;

create table if not exists public.autoria_rodada (
  id          bigint generated always as identity primary key,
  tipo        text not null check (tipo in ('rotina', 'historico')),
  comecou_em  timestamptz not null default now(),
  terminou_em timestamptz,
  ok          boolean,
  motivo      text,
  chamadas    integer not null default 0,
  resolvidas  integer not null default 0
);
create index if not exists idx_autoria_rodada_boa
  on public.autoria_rodada (terminou_em desc) where ok;

-- ============================================================================
-- 2. Segurança das tabelas
-- ============================================================================
alter table public.mensagem_autoria       enable row level security;
alter table public.mensagem_transferencia enable row level security;
alter table public.autoria_controle       enable row level security;
alter table public.autoria_rodada         enable row level security;

revoke all on public.mensagem_autoria, public.mensagem_transferencia, public.autoria_controle,
              public.autoria_rodada
  from public, anon, authenticated;
grant select on public.mensagem_autoria, public.mensagem_transferencia to authenticated;
grant all on public.mensagem_autoria, public.mensagem_transferencia, public.autoria_controle,
             public.autoria_rodada
  to service_role;

do $$
declare t text;
begin
  foreach t in array array['mensagem_autoria', 'mensagem_transferencia'] loop
    if not exists (select 1 from pg_catalog.pg_policies
                    where schemaname = 'public' and tablename = t and policyname = t || '_le_a_propria_org') then
      execute format(
        'create policy %I on public.%I for select to authenticated using ('
        '  organization_id = (select p.organization_id from public.profiles p where p.id = (select auth.uid())))',
        t || '_le_a_propria_org', t);
    end if;
  end loop;
end $$;

-- ============================================================================
-- 3. Registrar o que falta
-- ============================================================================
-- Linha 1 da regra não precisa da API. Saída sem os ids do fornecedor não tem como ser
-- conferida: desconhecido, já resolvida.
create or replace function public.autoria_registrar(p_de timestamptz, p_ate timestamptz, p_fase smallint default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  insert into public.mensagem_autoria
    (message_id, organization_id, autor, conta_como_fala, fonte, situacao, resolvida_em, fase)
  select m.id, c.organization_id, r.autor, r.fala, r.fonte,
         case when r.autor is null then 'pendente' when r.autor = 'pessoa' then 'pronta' else 'esgotada' end,
         case when r.autor is null then null else now() end,
         p_fase
    from public.messaging_messages m
    join public.messaging_conversations c on c.id = m.conversation_id
    cross join lateral (
      select case when m.sender_type = 'user' then 'pessoa'
                  when s.sem_id then 'desconhecido' end as autor,
             case when m.sender_type = 'user' or s.sem_id then true end as fala,
             case when m.sender_type = 'user' then '1_usuario_crm'
                  when s.sem_id then '10_sem_dados' end as fonte
        from (select coalesce(m.metadata->>'gptmaker_chat_id', '') = ''
                  or coalesce(m.metadata->>'gptmaker_message_id', '') = '' as sem_id) s
    ) r
   where m.direction = 'outbound'
     and m.created_at >= greatest(p_de, '2026-02-01 00:00:00-03'::timestamptz)
     and m.created_at < least(p_ate, now() - interval '2 minutes')
     and not exists (select 1 from public.mensagem_autoria a where a.message_id = m.id)
  on conflict (message_id) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ============================================================================
-- 4. Reservar, ler o contexto e gravar
-- ============================================================================
-- Depois da tentativa n: espera 5 min, 30 min, 6 h, 24 h. A quinta esgota.
create or replace function public.autoria_espera(p_tentativas integer)
returns interval language sql immutable set search_path = '' as $$
  select case p_tentativas when 1 then interval '5 minutes' when 2 then interval '30 minutes'
                           when 3 then interval '6 hours' else interval '24 hours' end
$$;

-- Item preso há 15 min volta para a fila E gasta 1 tentativa (lição da 2.43).
create or replace function public.autoria_soltar_presos()
returns integer language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  update public.mensagem_autoria a
     set tentativas = a.tentativas + 1,
         situacao = case when a.tentativas + 1 >= 5 then 'esgotada' else 'pendente' end,
         autor = case when a.tentativas + 1 >= 5 then 'desconhecido' end,
         conta_como_fala = case when a.tentativas + 1 >= 5 then true end,
         fonte = case when a.tentativas + 1 >= 5 then '10_nao_foi_possivel_ler' end,
         resolvida_em = case when a.tentativas + 1 >= 5 then now() end,
         proxima_em = now() + public.autoria_espera(a.tentativas + 1),
         processando_desde = null,
         ultimo_erro = 'preso'
   where a.situacao = 'processando' and a.processando_desde < now() - interval '15 minutes';
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- Devolve UM jsonb, e não linhas: a API do Supabase corta listas em 1.000 linhas, e o que
-- fosse cortado ficaria preso.
create or replace function public.autoria_reservar(p_fase smallint default null, p_conversas integer default 20)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  perform public.autoria_soltar_presos();
  -- Quem já falhou vai DEPOIS de quem ainda não foi tentado, pela conversa inteira.
  -- No histórico, a fase atual também drena o que foi reaberto nas anteriores.
  with pendentes as (
    select a.message_id, a.organization_id, m.conversation_id,
           m.metadata->>'gptmaker_chat_id' as chat, a.proxima_em,
           bool_or(a.ultimo_erro is not null)
             over (partition by m.conversation_id, m.metadata->>'gptmaker_chat_id') as ja_falhou
      from public.mensagem_autoria a
      join public.messaging_messages m on m.id = a.message_id
     where a.situacao = 'pendente' and (case when p_fase is null then a.fase is null else a.fase <= p_fase end)
  ), devidas as (
    select * from pendentes where proxima_em <= now()
  ), conversas as (
    select d.conversation_id, d.chat,
           row_number() over (order by bool_or(d.ja_falhou), min(d.proxima_em), d.chat) as ordem
      from devidas d
     group by 1, 2 order by bool_or(d.ja_falhou), min(d.proxima_em), d.chat limit greatest(1, least(p_conversas, 20))
  ), pegas as (
    -- `situacao = 'pendente'` é reavaliada depois da espera pela trava: duas rodadas
    -- juntas nunca levam a mesma linha.
    update public.mensagem_autoria a
       set situacao = 'processando', processando_desde = clock_timestamp()
      from devidas d join conversas k on k.conversation_id = d.conversation_id and k.chat = d.chat
     where a.message_id = d.message_id and a.situacao = 'pendente'
    returning a.message_id, a.processando_desde, a.tentativas, a.organization_id, a.proxima_pagina, d.conversation_id, d.chat, k.ordem
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'message_id', p.message_id, 'reserva', p.processando_desde, 'tentativas', p.tentativas,
           'organization_id', p.organization_id, 'conversation_id', p.conversation_id,
           'channel_id', c.channel_id, 'chat_id', p.chat,
           'pagina', p.proxima_pagina) order by p.ordem), '[]'::jsonb) -- a rodada segue esta ordem
    into v
    from pegas p join public.messaging_conversations c on c.id = p.conversation_id;
  return v;
end $$;

-- Tudo que a regra precisa do banco. O texto vai só para a memória do servidor.
create or replace function public.autoria_contexto(p_ids uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
  with alvo as (
    select m.id, m.conversation_id, m.sender_type, m.content_type, m.created_at, m.content,
           m.metadata->>'gptmaker_message_id' as ext, c.channel_id,
           case when c.metadata->>'iniciada_pelo_crm' = 'true' then c.metadata->>'iniciada_em' end as iniciada_em
      from public.messaging_messages m
      join public.messaging_conversations c on c.id = m.conversation_id
     where m.id = any(p_ids)
  ), janela as (
    select min(created_at) - interval '15 minutes' as de, max(created_at) + interval '15 minutes' as ate from alvo
  ), ev as (
    select e.channel_id, e.payload->>'messageId' as ext, e.payload->>'contextId' as ctx,
           e.payload->>'role' as papel, e.payload->>'date' as data,
           coalesce(btrim(e.payload->>'message'), '') = ''
             and jsonb_array_length(case when jsonb_typeof(e.payload->'images')    = 'array' then e.payload->'images'    else '[]' end) = 0
             and jsonb_array_length(case when jsonb_typeof(e.payload->'audios')    = 'array' then e.payload->'audios'    else '[]' end) = 0
             and jsonb_array_length(case when jsonb_typeof(e.payload->'videos')    = 'array' then e.payload->'videos'    else '[]' end) = 0
             and jsonb_array_length(case when jsonb_typeof(e.payload->'documents') = 'array' then e.payload->'documents' else '[]' end) = 0
             as vazio
      from public.messaging_webhook_events e, janela j
     where e.created_at between j.de and j.ate
       and e.channel_id in (select channel_id from alvo)
       and e.payload->>'messageId' is not null
       and not (e.payload ? 'summary')
       and e.payload->>'role' in ('assistant', 'tool', 'system')
  ), proprio as (
    select distinct on (a.id) a.id, e.ctx, e.papel, e.data, e.vazio
      from alvo a join ev e on e.ext = a.ext and e.channel_id = a.channel_id
     order by a.id, (e.papel = 'tool') desc, e.data
  )
  select jsonb_build_object(
    'mensagens', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'ext', a.ext, 'senderType', a.sender_type, 'contentType', a.content_type,
        'criadaEm', a.created_at, 'texto', coalesce(a.content->>'text', a.content->>'caption', ''),
        'mediaUrl', a.content->>'mediaUrl', 'iniciadaEm', a.iniciada_em,
        'aviso', case when p.id is null then null else
          jsonb_build_object('contexto', p.ctx, 'papel', p.papel, 'data', p.data, 'vazio', p.vazio) end,
        'originais', coalesce((select jsonb_agg(jsonb_build_object(
            'criadaEm', o.created_at, 'contentType', o.content_type,
            'texto', coalesce(o.content->>'text', o.content->>'caption', ''), 'mediaUrl', o.content->>'mediaUrl'))
          from public.messaging_messages o
         where o.conversation_id = a.conversation_id and o.direction = 'outbound' and o.sender_type = 'user'
           and o.id <> a.id
           and o.created_at between a.created_at - interval '2 minutes' and a.created_at + interval '2 minutes'
           -- Já carimbado com o id real: o eco dele é ele mesmo, não há cópia solta.
           and coalesce(o.metadata->>'gptmaker_message_id', '') = ''), '[]'::jsonb)
      )) from alvo a left join proprio p on p.id = a.id), '[]'::jsonb),
    'avisos', coalesce((select jsonb_agg(distinct jsonb_build_object(
        'ext', e.ext, 'contexto', e.ctx, 'papel', e.papel, 'data', e.data))
      from ev e
     where e.ctx in (select ctx from proprio where vazio and papel = 'assistant')
       and (e.papel = 'tool' or (e.papel = 'assistant' and e.vazio))), '[]'::jsonb))
$$;

-- O cadastro do canal bate com as conversas? Olha as 50 últimas saídas do canal: se a maioria
-- não tem o prefixo cadastrado, o errado é o cadastro, e não a conversa.
create or replace function public.autoria_canais(p_ids uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', k.id, 'organization_id', k.organization_id, 'provider', k.provider,
           'apagado', k.deleted_at is not null, 'confere', coalesce(u.confere, false))), '[]'::jsonb)
    from public.messaging_channels k
    cross join lateral (
      select count(*) filter (where starts_with(x.chat, coalesce(nullif(k.credentials->>'gptmakerChannelId', ''), '?') || '-')) * 2
             > count(*) as confere
        from (select m.metadata->>'gptmaker_chat_id' as chat
                from public.messaging_messages m
                join public.messaging_conversations c on c.id = m.conversation_id
               where c.channel_id = k.id and m.direction = 'outbound'
                 and coalesce(m.metadata->>'gptmaker_chat_id', '') <> ''
               order by m.created_at desc limit 50) x
    ) u
   where k.id = any(p_ids)
$$;

-- Uma conversa do canal já lida com sucesso, fora das que falharam: serve de prova de que o
-- acesso funciona. Só vale mensagem ACHADA na API (linhas 4 a 9); conversa recusada não serve.
create or replace function public.autoria_conversa_de_prova(p_canal uuid, p_fora uuid[])
returns text language sql stable security definer set search_path = '' as $$
  select m.metadata->>'gptmaker_chat_id'
    from public.mensagem_autoria a
    join public.messaging_messages m on m.id = a.message_id
    join public.messaging_conversations c on c.id = m.conversation_id
   where c.channel_id = p_canal and not (c.id = any(p_fora))
     and a.situacao = 'pronta' and a.fonte ~ '^[4-9]_'
     and not exists (select 1 from public.mensagem_autoria x
                       join public.messaging_messages y on y.id = x.message_id
                      where y.conversation_id = c.id and x.fonte = '10_canal_recusado')
   order by a.resolvida_em desc limit 1
$$;

-- `reserva` é a senha da reserva: quem perdeu a vez não grava por cima.
-- acao: 'pronta' (autor decidido) · 'tentar' (gasta tentativa) · 'devolver' (não gasta).
-- Devolvida COM erro vai para o fim da fila: as mesmas conversas não barram as outras. Com
-- `espera`, só volta em 30 min (o máximo aceito é 1 h).
create or replace function public.autoria_gravar(p_itens jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  update public.mensagem_autoria a
     set situacao = x.sit,
         autor = case x.sit when 'pendente' then null else x.autor end,
         conta_como_fala = case x.sit when 'pendente' then null else x.fala end,
         fonte = case x.sit when 'pendente' then null else x.fonte end,
         resolvida_em = case x.sit when 'pendente' then null else now() end,
         tentativas = x.tent,
         proxima_em = case when x.acao = 'tentar' then now() + public.autoria_espera(x.tent)
                           when x.espera then now() + interval '30 minutes'
                           when x.erro is not null then now() else a.proxima_em end,
         proxima_pagina = greatest(a.proxima_pagina, coalesce(x.pagina, 1)),
         processando_desde = null,
         ultimo_erro = x.erro
    from (
      select i.message_id, i.reserva, i.acao, i.autor, i.fala, i.fonte, i.erro, i.pagina, i.espera,
             b.tentativas + case when i.acao = 'devolver' then 0 else 1 end as tent,
             case when i.acao = 'pronta' and i.autor = 'desconhecido' then 'esgotada'
                  when i.acao = 'pronta' then 'pronta'
                  when i.acao = 'tentar' and b.tentativas + 1 >= 5 then 'esgotada'
                  else 'pendente' end as sit
        from jsonb_to_recordset(p_itens) as i(message_id uuid, reserva timestamptz, acao text,
             autor text, fala boolean, fonte text, erro text, pagina smallint, espera boolean)
        join public.mensagem_autoria b on b.message_id = i.message_id
    ) x
   where a.message_id = x.message_id and a.situacao = 'processando' and a.processando_desde = x.reserva;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ============================================================================
-- 5. Teto do dia, pausa e parada
-- ============================================================================
-- Conta ANTES de chamar, numa linha travada. O histórico para em 1.000 para sobrar
-- espaço à rotina. Sem resposta do banco, o servidor não chama.
create or replace function public.autoria_contar_chamada(p_tipo text, p_teste boolean default false)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;
begin
  update public.autoria_controle c
     set chamadas = case when c.dia = v_hoje then c.chamadas + 1 else 1 end, dia = v_hoje
   where c.ligada and (c.parada_por is null or p_teste)
     and (c.pausada_ate is null or c.pausada_ate <= now())
     and (c.dia <> v_hoje or c.chamadas < case when p_tipo = 'historico' then 1000 else 1500 end);
  return found;
end $$;

create or replace function public.autoria_avisar(p_titulo text, p_mensagem text, p_org uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.system_notifications (organization_id, type, title, message, severity)
  select o.id, 'AUTOR_DA_MENSAGEM', p_titulo, p_mensagem, 'high'
    from public.organizations o
   where (p_org is null or o.id = p_org)
     and exists (select 1 from public.mensagem_autoria a where a.organization_id = o.id)
     -- não repete o mesmo aviso em menos de 6 h
     and not exists (select 1 from public.system_notifications n
                      where n.organization_id = o.id and n.type = 'AUTOR_DA_MENSAGEM'
                        and n.title = p_titulo and n.created_at > now() - interval '6 hours');
end $$;

-- 429/5xx/tempo: pausa de 5, 15 e 60 min. Só uma leitura boa zera.
create or replace function public.autoria_pausar(p_codigo text default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.autoria_controle c
     set falhas_seguidas = least(c.falhas_seguidas + 1, 3),
         pausada_ate = now() + case c.falhas_seguidas when 0 then interval '5 minutes'
                                 when 1 then interval '15 minutes' else interval '60 minutes' end
   where c.id;
  -- Nenhuma conversa lida e sem ser 5xx/429/rede/banco: pode ser token de outra conta. Avisa já.
  if p_codigo in ('geral_http_404', 'geral_http_400', 'geral_vazia', 'geral_formato') then
    perform public.autoria_avisar('Leitura de autor com falha geral: ' || p_codigo,
      'Nenhuma conversa foi lida. Conferir o token e o código do canal no cadastro. A leitura tenta de novo sozinha e nada se perde.');
  end if;
end $$;

-- `p_vista` é a pausa que a rodada viu ao começar: pausa criada por outra no meio não é apagada.
create or replace function public.autoria_zerar_pausa(p_vista timestamptz)
returns void language sql security definer set search_path = '' as $$
  update public.autoria_controle set falhas_seguidas = 0, pausada_ate = null
   where falhas_seguidas > 0 and pausada_ate is not distinct from p_vista
$$;

create or replace function public.autoria_config_atual()
returns text language sql stable security definer set search_path = '' as $$
  select md5(coalesce(string_agg(k.id::text || k.credentials::text, '|' order by k.id), ''))
    from public.messaging_channels k where k.provider = 'gptmaker' and k.deleted_at is null
$$;

-- 401/403 ou cadastro errado: para tudo e avisa UMA vez. Volta sozinha: ver `autoria_pegar_teste`.
create or replace function public.autoria_parar(p_codigo text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_antes text;
begin
  select parada_por into v_antes from public.autoria_controle where id for update;
  update public.autoria_controle set parada_por = left(p_codigo, 20), parada_em = clock_timestamp(),
         testada_em = now(), parada_config = public.autoria_config_atual() where id;
  if v_antes is distinct from left(p_codigo, 20) then
    perform public.autoria_avisar('Leitura de autor parada: ' || left(p_codigo, 20),
      'Conferir o token e o código do canal no cadastro. Depois de corrigir, a leitura volta sozinha e nada se perde.');
  end if;
end $$;

-- Parada: um teste por hora, ou na hora em que o cadastro muda. Só uma rodada leva.
create or replace function public.autoria_pegar_teste()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.autoria_controle c
     set testada_em = now(), parada_config = public.autoria_config_atual()
   where c.ligada and c.parada_por is not null
     and (c.parada_config is distinct from public.autoria_config_atual()
          or coalesce(c.testada_em, '-infinity') <= now() - interval '60 minutes');
  return found;
end $$;

-- Só religa a parada que o teste viu: uma parada mais nova não é apagada.
create or replace function public.autoria_religar(p_vista timestamptz)
returns void language sql security definer set search_path = '' as $$
  update public.autoria_controle set parada_por = null
   where parada_em is not distinct from p_vista
$$;

-- Cinco tentativas novas para o que esgotou por não ter sido possível ler. Chamada pela rota
-- com senha. Sem conversa = todas.
create or replace function public.autoria_reabrir(p_conversa uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  update public.mensagem_autoria a
     set situacao = 'pendente', autor = null, conta_como_fala = null, fonte = null, resolvida_em = null,
         tentativas = 0, proxima_em = now(), proxima_pagina = 1, ultimo_erro = null
    from public.messaging_messages m
   where m.id = a.message_id and a.situacao = 'esgotada' and a.fonte = '10_nao_foi_possivel_ler'
     and (p_conversa is null or m.conversation_id = p_conversa);
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function public.autoria_ligar(p_ligada boolean)
returns void language sql security definer set search_path = '' as $$
  update public.autoria_controle
     set ligada = p_ligada,
         rotina_desde = case when p_ligada then coalesce(rotina_desde, now()) else rotina_desde end,
         parada_por = case when p_ligada then null else parada_por end,
         pausada_ate = null, falhas_seguidas = 0
   where id
$$;

-- ============================================================================
-- 6. Histórico: 7 → 30 → 90 dias
-- ============================================================================
create or replace function public.autoria_iniciar_historico(p_fase smallint)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_ant smallint; v_desde timestamptz; v_tot bigint; v_pend bigint; v_desc bigint; v_n integer;
begin
  if p_fase is null or p_fase not in (7, 30, 90) then raise exception 'fase deve ser 7, 30 ou 90'; end if;
  select rotina_desde into v_desde from public.autoria_controle;
  if v_desde is null then raise exception 'ligue a rotina antes do histórico'; end if;
  v_ant := case p_fase when 30 then 7 when 90 then 30 end;
  if v_ant is not null then
    select count(*), count(*) filter (where autor is null), count(*) filter (where autor = 'desconhecido')
      into v_tot, v_pend, v_desc from public.mensagem_autoria where fase = v_ant;
    if v_tot = 0 or v_pend > 0 or v_desc > v_tot * 0.05 then
      raise exception 'fase % não passou: % linhas, % pendentes, % desconhecidas', v_ant, v_tot, v_pend, v_desc;
    end if;
  end if;
  v_n := public.autoria_registrar(v_desde - make_interval(days => p_fase), v_desde, p_fase);
  update public.autoria_controle set historico_fase = p_fase, historico_desde = now() where id;
  return v_n;
end $$;

-- ============================================================================
-- 7. Disparo (pg_cron → pg_net → Vercel)
-- ============================================================================
create or replace function public.autoria_disparar(p_tipo text)
returns text language plpgsql security definer set search_path = '' as $$
declare c public.autoria_controle%rowtype; v_fase smallint; v_segredo text; v_hora integer; v_hoje date;
begin
  select * into c from public.autoria_controle;
  if c.ligada is not true then return 'desligada'; end if;
  if c.parada_por is not null then
    if c.parada_config is not distinct from public.autoria_config_atual()
       and c.testada_em > now() - interval '60 minutes' then return 'parada'; end if;
  end if;
  if c.pausada_ate > now() then return 'pausada'; end if;

  if p_tipo = 'rotina' then
    perform public.autoria_registrar(greatest(c.rotina_desde, now() - interval '48 hours'), now());
  elsif p_tipo = 'historico' then
    v_fase := c.historico_fase;
    if v_fase is null then return 'sem fase'; end if;
    v_hora := extract(hour from now() at time zone 'America/Sao_Paulo');
    if v_hora between 6 and 21 then return 'fora da noite'; end if;
  else
    raise exception 'tipo desconhecido';
  end if;

  if not exists (
    select 1 from public.mensagem_autoria a
     where (case when v_fase is null then a.fase is null else a.fase <= v_fase end)
       and ((a.situacao = 'pendente' and a.proxima_em <= now())
         or (a.situacao = 'processando' and a.processando_desde < now() - interval '15 minutes'))
  ) then return 'sem pendência'; end if;

  v_hoje := (now() at time zone 'America/Sao_Paulo')::date;
  if c.dia = v_hoje and c.chamadas >= (case when p_tipo = 'historico' then 1000 else 1500 end) then
    return 'teto do dia';
  end if;

  select decrypted_secret into v_segredo from vault.decrypted_secrets where name = 'cron_secret_stage_eval';
  if coalesce(v_segredo, '') = '' then
    perform public.autoria_avisar('Leitura de autor sem senha', 'O segredo do agendamento não está no cofre.');
    return 'sem segredo';
  end if;

  perform net.http_post(
    url := 'https://acreditando-crm-sandy.vercel.app/api/cron/autor-da-mensagem',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_segredo),
    body := jsonb_build_object('tipo', p_tipo),
    timeout_milliseconds := 60000);
  return 'chamada';
end $$;

-- ============================================================================
-- 8. Medição e vigia (AC10, AC12)
-- ============================================================================
-- Por dia de São Paulo. Saída sem linha conta como pendente.
create or replace function public.autoria_medicao(p_org uuid, p_de timestamptz, p_ate timestamptz)
returns jsonb language sql stable security definer set search_path = '' as $$
  with s as (
    select m.id, (m.created_at at time zone 'America/Sao_Paulo')::date as dia, m.created_at, c.contact_id, a.autor,
           case when a.autor is null then 'pendente'
                when a.autor <> 'desconhecido' then null
                when a.fonte = '3_conflito' then 'conflito'
                when a.fonte in ('10_nao_achada', '10_nao_alcancada', '10_nao_foi_possivel_ler', '10_sem_dados', '10_canal_recusado')
                  then substr(a.fonte, 4)
                else 'sobra' end as motivo
      from public.messaging_messages m
      join public.messaging_conversations c on c.id = m.conversation_id
      left join public.mensagem_autoria a on a.message_id = m.id
     where c.organization_id = p_org and m.direction = 'outbound'
       and m.created_at >= p_de and m.created_at < p_ate
  ), d as (
    select dia, count(*) as saidas,
           count(*) filter (where autor = 'ia') as ia, count(*) filter (where autor = 'pessoa') as pessoa,
           count(*) filter (where autor = 'robo') as robo, count(*) filter (where autor = 'desconhecido') as desconhecido,
           count(*) filter (where motivo = 'pendente') as pendente, count(*) filter (where motivo = 'sobra') as sobra,
           count(*) filter (where motivo = 'conflito') as conflito, count(*) filter (where motivo = 'nao_achada') as nao_achada,
           count(*) filter (where motivo = 'nao_alcancada') as nao_alcancada,
           count(*) filter (where motivo in ('sem_dados', 'canal_recusado', 'nao_foi_possivel_ler')) as sem_leitura,
           round(100.0 * count(*) filter (where autor in ('ia', 'pessoa', 'robo')) / count(*), 1) as cobertura
      from s group by dia
  )
  select jsonb_build_object(
    'dias', coalesce((select jsonb_agg(to_jsonb(d) order by d.dia) from d), '[]'::jsonb),
    'periodo', (select jsonb_build_object(
       'saidas', count(*), 'ia', count(*) filter (where autor = 'ia'), 'pessoa', count(*) filter (where autor = 'pessoa'),
       'robo', count(*) filter (where autor = 'robo'), 'desconhecido', count(*) filter (where autor = 'desconhecido'),
       'pendente', count(*) filter (where motivo = 'pendente'),
       'motivos', (select coalesce(jsonb_object_agg(q.motivo, q.n), '{}'::jsonb)
                     from (select motivo, count(*) as n from s where motivo is not null group by motivo) q),
       -- A regra "o que sobra" chamaria estes de robô; aqui são desconhecidos.
       'robo_se_sobra_fosse_robo', count(*) filter (where autor = 'robo' or motivo = 'sobra'),
       'cobertura', round(100.0 * count(*) filter (where autor in ('ia', 'pessoa', 'robo')) / nullif(count(*), 0), 1)) from s),
    -- Cards criados no período com saída desconhecida ou pendente a partir de 15 min antes do card.
    'cards_atingidos', (select count(distinct k.id) from public.deals k
       join s on s.contact_id = k.contact_id and s.created_at >= k.created_at - interval '15 minutes'
       where k.organization_id = p_org and k.deleted_at is null and k.created_at >= p_de and k.created_at < p_ate
         and s.motivo is not null))
$$;

create or replace function public.autoria_vigia(p_diaria boolean default false)
returns void language plpgsql security definer set search_path = '' as $$
declare c public.autoria_controle%rowtype; v_hoje timestamptz; o record;
begin
  select * into c from public.autoria_controle;
  if c.ligada is not true then return; end if;

  perform public.autoria_soltar_presos();
  if exists (select 1 from public.mensagem_autoria a
               join public.messaging_messages m on m.id = a.message_id
              where a.fase is null and a.situacao in ('pendente', 'processando')
                and (a.proxima_em < now() - interval '30 minutes'
                  or (a.ultimo_erro is not null and m.created_at < now() - interval '1 hour')))
     and not exists (select 1 from public.autoria_rodada r where r.tipo = 'rotina' and r.ok
                      and r.motivo is null and r.chamadas > 0 and r.terminou_em > now() - interval '30 minutes') then
    perform public.autoria_avisar('Leitura de autor atrasada', 'Há mensagens esperando e nenhuma rodada boa em 30 minutos.');
  end if;
  -- As tentativas acabam em cerca de 31 h: pendente além disso só com falha que se repete.
  if exists (select 1 from public.mensagem_autoria a
               join public.messaging_messages m on m.id = a.message_id
              where a.fase is null and a.situacao = 'pendente' and a.ultimo_erro is not null
                and m.created_at < now() - interval '2 days') then
    perform public.autoria_avisar('Leitura de autor: conversa sem leitura', 'Há conversa que falha há mais de 2 dias e segue pendente.');
  end if;
  if c.historico_fase is not null and c.historico_desde < now() - interval '26 hours'
     and exists (select 1 from public.mensagem_autoria a
                  where a.fase <= c.historico_fase and a.situacao in ('pendente', 'processando'))
     and (not exists (select 1 from public.autoria_rodada r where r.tipo = 'historico' and r.ok
                       and r.motivo is null and r.chamadas > 0 and r.terminou_em > now() - interval '26 hours')
       or (c.historico_desde < now() - interval '2 days' and exists (
             select 1 from public.mensagem_autoria a where a.fase <= c.historico_fase
                and a.situacao = 'pendente' and a.ultimo_erro is not null))) then
    perform public.autoria_avisar('Histórico de autor atrasado', 'O histórico tem conversas esperando e não avança.');
  end if;
  if exists (select 1 from public.mensagem_autoria a
              where a.situacao = 'esgotada' and a.fonte = '10_nao_foi_possivel_ler'
                and a.resolvida_em > now() - interval '30 minutes') then
    perform public.autoria_avisar('Leitura de autor: conversa esgotada',
      'Uma conversa não pôde ser lida em 5 tentativas. Dá para reabrir pela rota com senha.');
  end if;

  if not p_diaria then return; end if;

  -- Rede de segurança: registra de novo o que escapou nos últimos 7 dias.
  perform public.autoria_registrar(greatest(c.rotina_desde, now() - interval '7 days'), now());

  v_hoje := date_trunc('day', now() at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo';
  for o in
    select k.organization_id as org,
           round(100.0 * count(*) filter (where a.autor in ('ia', 'pessoa', 'robo')) / count(*), 1) as cobertura
      from public.messaging_messages m
      join public.messaging_conversations k on k.id = m.conversation_id
      left join public.mensagem_autoria a on a.message_id = m.id
     where m.direction = 'outbound' and m.created_at >= greatest(v_hoje - interval '1 day', c.rotina_desde)
       and m.created_at < v_hoje
     group by 1
  loop
    if o.cobertura < 95 then
      perform public.autoria_avisar('Autor das mensagens abaixo de 95%',
        'Ontem só ' || o.cobertura || '% das saídas têm autor conhecido.', o.org);
    end if;
  end loop;
end $$;

-- ============================================================================
-- 9. Permissões das funções
-- ============================================================================
revoke all on function public.autoria_registrar(timestamptz, timestamptz, smallint) from public, anon, authenticated;
revoke all on function public.autoria_espera(integer) from public, anon, authenticated;
revoke all on function public.autoria_soltar_presos() from public, anon, authenticated;
revoke all on function public.autoria_reservar(smallint, integer) from public, anon, authenticated;
revoke all on function public.autoria_contexto(uuid[]) from public, anon, authenticated;
revoke all on function public.autoria_gravar(jsonb) from public, anon, authenticated;
revoke all on function public.autoria_contar_chamada(text, boolean) from public, anon, authenticated;
revoke all on function public.autoria_avisar(text, text, uuid) from public, anon, authenticated;
revoke all on function public.autoria_pausar(text) from public, anon, authenticated;
revoke all on function public.autoria_pegar_teste() from public, anon, authenticated;
revoke all on function public.autoria_religar(timestamptz) from public, anon, authenticated;
revoke all on function public.autoria_reabrir(uuid) from public, anon, authenticated;
revoke all on function public.autoria_zerar_pausa(timestamptz) from public, anon, authenticated;
revoke all on function public.autoria_config_atual() from public, anon, authenticated;
revoke all on function public.autoria_canais(uuid[]) from public, anon, authenticated;
revoke all on function public.autoria_conversa_de_prova(uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.autoria_parar(text) from public, anon, authenticated;
revoke all on function public.autoria_ligar(boolean) from public, anon, authenticated;
revoke all on function public.autoria_iniciar_historico(smallint) from public, anon, authenticated;
revoke all on function public.autoria_disparar(text) from public, anon, authenticated;
revoke all on function public.autoria_medicao(uuid, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.autoria_vigia(boolean) from public, anon, authenticated;

grant execute on function public.autoria_registrar(timestamptz, timestamptz, smallint) to service_role;
grant execute on function public.autoria_espera(integer) to service_role;
grant execute on function public.autoria_soltar_presos() to service_role;
grant execute on function public.autoria_reservar(smallint, integer) to service_role;
grant execute on function public.autoria_contexto(uuid[]) to service_role;
grant execute on function public.autoria_gravar(jsonb) to service_role;
grant execute on function public.autoria_contar_chamada(text, boolean) to service_role;
grant execute on function public.autoria_avisar(text, text, uuid) to service_role;
grant execute on function public.autoria_pausar(text) to service_role;
grant execute on function public.autoria_pegar_teste() to service_role;
grant execute on function public.autoria_religar(timestamptz) to service_role;
grant execute on function public.autoria_reabrir(uuid) to service_role;
grant execute on function public.autoria_zerar_pausa(timestamptz) to service_role;
grant execute on function public.autoria_config_atual() to service_role;
grant execute on function public.autoria_canais(uuid[]) to service_role;
grant execute on function public.autoria_conversa_de_prova(uuid, uuid[]) to service_role;
grant execute on function public.autoria_parar(text) to service_role;
grant execute on function public.autoria_ligar(boolean) to service_role;
grant execute on function public.autoria_iniciar_historico(smallint) to service_role;
grant execute on function public.autoria_disparar(text) to service_role;
grant execute on function public.autoria_medicao(uuid, timestamptz, timestamptz) to service_role;
grant execute on function public.autoria_vigia(boolean) to service_role;

-- ============================================================================
-- 10. Agendamentos (UTC). Reagendar com o mesmo nome substitui, não duplica.
-- ============================================================================
select cron.schedule('autor-da-mensagem', '3-58/5 * * * *', $c$select public.autoria_disparar('rotina')$c$);
-- 01h–08h UTC = 22h–05h de Brasília; a função confere a hora de novo.
select cron.schedule('autor-da-mensagem-historico', '1-56/5 1-8 * * *', $c$select public.autoria_disparar('historico')$c$);
select cron.schedule('autor-da-mensagem-vigia', '9-54/15 * * * *', $c$select public.autoria_vigia(false)$c$);
select cron.schedule('autor-da-mensagem-vigia-diaria', '23 9 * * *', $c$select public.autoria_vigia(true)$c$);
