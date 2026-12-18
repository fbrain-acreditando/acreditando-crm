-- REVERSÃO da migration 20261218120000_titulo_neutro_do_card.sql (story 2.83).
--
-- Não é para rodar junto com ela: é o caminho de volta, só com decisão do Filipe.
-- Devolve as duas funções ao corpo da story 2.20, copiado de
-- `20260810150000_propagate_contact_name.sql` e `20260810153000_rename_lead_rpc.sql`.
-- Nenhum dado muda: títulos e nomes já gravados ficam como estão.

CREATE OR REPLACE FUNCTION public.propagate_contact_name_change()
RETURNS trigger
LANGUAGE plpgsql
-- DEFINER para que a propagacao nao dependa de o papel do usuario ter UPDATE em
-- deals/messaging_conversations. O alcance e estreito: so linhas do proprio contato.
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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

  -- AC4 — formato 1: "{nome} - WhatsApp"
  UPDATE public.deals
     SET title = NEW.name || ' - WhatsApp'
   WHERE contact_id = NEW.id
     AND title = OLD.name || ' - WhatsApp';

  -- AC4 — formato 2: "Deal - {nome}"
  UPDATE public.deals
     SET title = 'Deal - ' || NEW.name
   WHERE contact_id = NEW.id
     AND title = 'Deal - ' || OLD.name;

  -- AC3 — cache de busca da conversa acompanha sempre.
  UPDATE public.messaging_conversations
     SET external_contact_name = NEW.name
   WHERE contact_id = NEW.id;

  RETURN NEW;
END;
$$;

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

  -- Contado ANTES da escrita, com o nome ANTIGO — que e o que define se o titulo
  -- ainda e automatico. Sem filtro de deleted_at: o trigger tambem nao filtra, e os
  -- dois numeros TEM de descrever a mesma coisa, senao a tela mente.
  SELECT
    count(*) FILTER (WHERE title = v_old || ' - WhatsApp' OR title = 'Deal - ' || v_old),
    count(*) FILTER (WHERE title <> v_old || ' - WhatsApp' AND title <> 'Deal - ' || v_old)
  INTO v_renomeados, v_preservados
  FROM public.deals
  WHERE contact_id = p_contact_id;

  SELECT count(*) INTO v_conversas
    FROM public.messaging_conversations
   WHERE contact_id = p_contact_id;

  -- Esta escrita dispara o trigger, que faz a propagacao de verdade.
  UPDATE public.contacts
     SET name = v_novo, updated_at = now()
   WHERE id = p_contact_id;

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
