-- REVERSÃO da 20261203150000_autor_da_mensagem.sql (story 2.80).
--
-- ⛔ NÃO roda junto com a migration. Só com decisão do Filipe.
--
-- Desliga a chave e os 4 agendamentos. MANTÉM as tabelas e os dados já lidos
-- (`mensagem_autoria`, `mensagem_transferencia`, `autoria_*`) e as funções: nada as chama
-- depois disto. Para religar: rodar a migration de novo e `select autoria_ligar(true)`.
-- Idempotente. A última consulta é o read-back: esperado ligada = false e jobs = 0.

begin;

update public.autoria_controle set ligada = false, historico_fase = null where id;

-- Reserva em voo volta para a fila sem gastar tentativa.
update public.mensagem_autoria
   set situacao = 'pendente', processando_desde = null
 where situacao = 'processando';

select cron.unschedule(jobname) from cron.job
 where jobname in ('autor-da-mensagem', 'autor-da-mensagem-historico',
                   'autor-da-mensagem-vigia', 'autor-da-mensagem-vigia-diaria');

commit;

select (select ligada from public.autoria_controle) as ligada,
       (select count(*) from cron.job where jobname like 'autor-da-mensagem%') as jobs,
       to_regclass('public.mensagem_autoria') is not null as tabela_mantida,
       to_regclass('public.mensagem_transferencia') is not null as transferencias_mantidas;
