-- Migration: o titulo neutro do card acompanha o nome — story 2.83 (D4, AC2, AC15)
--
-- PROBLEMA
-- A conversa que chega pelo numero oculto (`...@lid`) nao traz nome nem telefone, e
-- o card nascia com o codigo no titulo. Quando o nome aparecia, o trigger da 2.20
-- nao trocava o titulo: com o nome antigo vazio, nenhum dos formatos automaticos
-- batia. E `rename_lead` contava esses cards como "titulo personalizado".
--
-- O QUE MUDA
-- So o corpo de duas funcoes que ja existem. Sem tabela, sem funcao nova, sem
-- mudar trigger. Pode rodar mais de uma vez.
--
-- O texto neutro e gravado pela Edge Function (`CONTATO_SEM_NOME`, em
-- `messaging-webhook-gptmaker/contact.ts`) e pela sincronizacao manual
-- (`lib/messaging/conversa-sem-telefone.ts`). Mudar em um exige mudar nos tres.
--
-- Volta: `20261218120000_titulo_neutro_do_card_REVERTER.sql`.

CREATE OR REPLACE FUNCTION public.propagate_contact_name_change()
RETURNS trigger
LANGUAGE plpgsql
-- DEFINER para que a propagacao nao dependa de o papel do usuario ter UPDATE em
-- deals/messaging_conversations. O alcance e estreito: so linhas do proprio contato.
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_card     uuid;
  -- Nome que e o proprio codigo ("<numero>@lid", de antes da 2.56) vale como vazio.
  v_sem_nome boolean := coalesce(trim(OLD.name), '') = '' OR OLD.name ~ '^[0-9]+@lid$';
BEGIN
  -- Nada mudou no nome: sai sem tocar em nada.
  IF NEW.name IS NOT DISTINCT FROM OLD.name THEN
    RETURN NEW;
  END IF;

  -- `deals.title` e NOT NULL e o titulo automatico e montado a partir do nome.
  -- Renomear para vazio produziria o card " - WhatsApp". Barra na origem.
  IF coalesce(trim(NEW.name), '') = '' THEN
    RAISE EXCEPTION 'O nome do lead nao pode ficar vazio.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- AC4 — formato 1: "{nome} - WhatsApp". O codigo como nome fica para o laco abaixo.
  UPDATE public.deals
     SET title = NEW.name || ' - WhatsApp'
   WHERE contact_id = NEW.id
     AND title = OLD.name || ' - WhatsApp'
     AND OLD.name !~ '^[0-9]+@lid$';

  -- AC4 — formato 2: "Deal - {nome}"
  UPDATE public.deals
     SET title = 'Deal - ' || NEW.name
   WHERE contact_id = NEW.id
     AND title = 'Deal - ' || OLD.name;

  -- Story 2.83 (D4) — formatos 3 e 4: o card nasceu sem nome e sem telefone. So
  -- quando nao havia nome antigo, e sempre pelo titulo INTEIRO:
  --   "Contato sem nome - WhatsApp"          (texto neutro do webhook)
  --   "[<canal>-]<numero>@lid - WhatsApp"    (titulo com codigo, de antes da 2.83)
  -- Um card por vez, cada um no seu bloco: `check_deal_duplicate` recusa qualquer
  -- UPDATE de card quando ha outro aberto na mesma etapa do mesmo contato. Aqui so
  -- esse erro e absorvido: o nome fica salvo e aquele titulo nao muda.
  IF v_sem_nome THEN
    FOR v_card IN
      SELECT d.id
        FROM public.deals d
       WHERE d.contact_id = NEW.id
         AND (d.title = 'Contato sem nome - WhatsApp'
              OR d.title ~ '^([0-9A-Za-z]+-)?[0-9]+@lid - WhatsApp$')
    LOOP
      BEGIN
        UPDATE public.deals
           SET title = NEW.name || ' - WhatsApp'
         WHERE id = v_card;
      EXCEPTION WHEN unique_violation THEN
        NULL;
      END;
    END LOOP;
  END IF;

  -- AC3 — cache de busca da conversa acompanha sempre.
  UPDATE public.messaging_conversations
     SET external_contact_name = NEW.name
   WHERE contact_id = NEW.id;

  RETURN NEW;
END;
$$;

-- O Supabase concede EXECUTE a `anon` e `authenticated` por padrao: o REVOKE tem de
-- ser pelo nome de cada papel (stories 2.6 e 2.69).
REVOKE ALL ON FUNCTION public.propagate_contact_name_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.propagate_contact_name_change() FROM anon;
REVOKE ALL ON FUNCTION public.propagate_contact_name_change() FROM authenticated;

CREATE OR REPLACE FUNCTION public.rename_lead(
  p_contact_id uuid,
  p_new_name   text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old          text;
  v_novo         text := trim(p_new_name);
  v_renomeados   int;
  v_preservados  int;
  v_conversas    int;
  v_automaticos  uuid[];
  v_total        int;
BEGIN
  SELECT name INTO v_old FROM public.contacts WHERE id = p_contact_id;
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'Lead nao encontrado (ou sem permissao para ve-lo).';
  END IF;

  IF coalesce(v_novo, '') = '' THEN
    RAISE EXCEPTION 'O nome do lead nao pode ficar vazio.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_novo = v_old THEN
    RETURN jsonb_build_object(
      'mudou', false, 'nome_antigo', v_old, 'nome_novo', v_novo,
      'cards_renomeados', 0, 'cards_preservados', 0, 'conversas_atualizadas', 0
    );
  END IF;

  -- Os cards de titulo automatico, escolhidos ANTES da escrita, com o nome ANTIGO.
  -- Sem filtro de deleted_at: o trigger tambem nao filtra. Story 2.83: os formatos
  -- sem nome entram com a MESMA regra do trigger `propagate_contact_name_change`.
  SELECT coalesce(array_agg(d.id) FILTER (
           WHERE d.title = v_old || ' - WhatsApp'
              OR d.title = 'Deal - ' || v_old
              OR ((coalesce(trim(v_old), '') = '' OR v_old ~ '^[0-9]+@lid$')
                  AND (d.title = 'Contato sem nome - WhatsApp'
                       OR d.title ~ '^([0-9A-Za-z]+-)?[0-9]+@lid - WhatsApp$'))
         ), '{}'),
         count(*)
    INTO v_automaticos, v_total
    FROM public.deals d
   WHERE d.contact_id = p_contact_id;

  SELECT count(*) INTO v_conversas
    FROM public.messaging_conversations
   WHERE contact_id = p_contact_id;

  -- Esta escrita dispara o trigger, que faz a propagacao de verdade.
  UPDATE public.contacts
     SET name = v_novo, updated_at = now()
   WHERE id = p_contact_id;

  -- Contado DEPOIS: o trigger pode manter um titulo quando outro card aberto na
  -- mesma etapa barra o UPDATE. A tela so diz "renomeado" para o que mudou.
  SELECT count(*) INTO v_renomeados
    FROM public.deals d
   WHERE d.id = ANY (v_automaticos)
     AND d.title IN (v_novo || ' - WhatsApp', 'Deal - ' || v_novo);
  v_preservados := v_total - v_renomeados;

  RETURN jsonb_build_object(
    'mudou', true,
    'nome_antigo', v_old,
    'nome_novo', v_novo,
    'cards_renomeados', v_renomeados,
    'cards_preservados', v_preservados,
    'conversas_atualizadas', v_conversas
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rename_lead(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rename_lead(uuid, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.rename_lead(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rename_lead(uuid, text) TO service_role;
