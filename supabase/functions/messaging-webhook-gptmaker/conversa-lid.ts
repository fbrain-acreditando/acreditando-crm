/**
 * Conversa que chega pelo número oculto (`…@lid`) — story 2.83, D1.
 *
 * O fornecedor só conhece a conversa pela chave que ELE mandou (`contextId`). Nas
 * conversas `@lid` a chave do telefone não existe do lado de lá: as mensagens
 * estão na chave `@lid` e o envio pela do telefone falha (400). Por isso a chave
 * do evento fica, e aqui vivem as duas leituras que a decisão precisa:
 *
 * - `lerSucessora`: para onde aponta o `sucedida_por` deixado pela 2.56 (só para a
 *   transição: o webhook não cria mais esse ponteiro);
 * - `conversaSemChatProprio`: a conversa gravada com a chave do telefone existe de
 *   verdade no fornecedor, ou só no CRM?
 *
 * E uma escrita, `vincularContato`: liga o contato à conversa que nasceu sem nenhum.
 *
 * Nenhuma das três lança. Na dúvida (erro de leitura) a resposta é a que NÃO mexe
 * em nada: sem sucessora, "pode ter chat próprio".
 *
 * @module supabase/functions/messaging-webhook-gptmaker/conversa-lid
 */

interface DbError {
  message?: string;
  code?: string;
}

interface LinhaDaConversa {
  id: string;
  contact_id: string | null;
  metadata: Record<string, unknown> | null;
}

interface ConsultaDeConversa {
  eq(col: string, val: unknown): ConsultaDeConversa;
  maybeSingle(): Promise<{ data: LinhaDaConversa | null; error: DbError | null }>;
  limit(n: number): Promise<{ data: Array<{ id: string }> | null; error: DbError | null }>;
}

export interface ConversaLidClient {
  from(table: string): { select(cols: string): ConsultaDeConversa };
}

interface AtualizacaoDeConversa {
  eq(col: string, val: unknown): AtualizacaoDeConversa;
  is(col: string, val: null): AtualizacaoDeConversa;
  select(cols: string): Promise<{ data: Array<{ id: string }> | null; error: DbError | null }>;
}

export interface VincularContatoClient {
  from(table: string): { update(values: Record<string, unknown>): AtualizacaoDeConversa };
}

const mensagemDe = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A conversa apontada por `sucedida_por`, no mesmo canal. `null` = usar a achada. */
export async function lerSucessora(
  client: ConversaLidClient,
  input: { channelId: string; conversationId: string },
  log: (msg: string) => void = () => {}
): Promise<{ conversationId: string; contactId: string | null } | null> {
  const ler = (id: string) =>
    client
      .from("messaging_conversations")
      .select("id, contact_id, metadata")
      .eq("id", id)
      .eq("channel_id", input.channelId)
      .maybeSingle();

  try {
    const atual = await ler(input.conversationId);
    if (atual.error) {
      log(`[GPTMaker] lid — falha ao ler o ponteiro da conversa ${input.conversationId}: ${atual.error.message ?? "sem detalhe"}`);
      return null;
    }
    const idDaSucessora = atual.data?.metadata?.sucedida_por;
    if (typeof idDaSucessora !== "string" || !idDaSucessora || idDaSucessora === input.conversationId) {
      return null;
    }

    const sucessora = await ler(idDaSucessora);
    if (sucessora.error || !sucessora.data) {
      log(
        `[GPTMaker] lid — sucessora ${idDaSucessora} ${
          sucessora.error ? `não pôde ser lida (${sucessora.error.message ?? "sem detalhe"})` : "não existe"
        }; a mensagem fica na conversa ${input.conversationId}`
      );
      return null;
    }
    return { conversationId: sucessora.data.id, contactId: sucessora.data.contact_id };
  } catch (e) {
    log(`[GPTMaker] lid — erro inesperado ao ler a sucessora: ${mensagemDe(e)}`);
    return null;
  }
}

/**
 * A conversa com chave de TELEFONE não tem chat próprio no fornecedor?
 *
 * `true` só quando as duas coisas são certas:
 * 1. `gptmaker_lid` igual ao do evento OU ausente (conversa pré-gravada pela 2.52);
 * 2. nenhuma mensagem veio do fornecedor por essa chave.
 */
export async function conversaSemChatProprio(
  client: ConversaLidClient,
  input: { conversationId: string; chaveTelefone: string; lid: string },
  log: (msg: string) => void = () => {}
): Promise<boolean> {
  try {
    const { data: conv, error } = await client
      .from("messaging_conversations")
      .select("id, contact_id, metadata")
      .eq("id", input.conversationId)
      .maybeSingle();
    if (error || !conv) {
      log(`[GPTMaker] lid — não deu para conferir a conversa ${input.conversationId}: ${error?.message ?? "não encontrada"}`);
      return false;
    }

    const lidGravado = conv.metadata?.gptmaker_lid;
    if (lidGravado !== undefined && lidGravado !== null && lidGravado !== input.lid) return false;

    const { data: mensagens, error: erroMensagens } = await client
      .from("messaging_messages")
      .select("id")
      .eq("conversation_id", input.conversationId)
      .eq("metadata->>gptmaker_chat_id", input.chaveTelefone)
      .limit(1);
    if (erroMensagens || !mensagens) {
      log(`[GPTMaker] lid — não deu para conferir as mensagens da conversa ${input.conversationId}: ${erroMensagens?.message ?? "sem resposta"}`);
      return false;
    }
    return mensagens.length === 0;
  } catch (e) {
    log(`[GPTMaker] lid — erro inesperado ao conferir a conversa: ${mensagemDe(e)}`);
    return false;
  }
}

/**
 * Liga o contato à conversa que ainda não tem nenhum. A condição "ainda sem contato"
 * vai no próprio `UPDATE`: de duas entregas simultâneas, só uma recebe `true`.
 */
export async function vincularContato(
  client: VincularContatoClient,
  input: { conversationId: string; contactId: string },
  log: (msg: string) => void = () => {}
): Promise<boolean> {
  try {
    const { data, error } = await client
      .from("messaging_conversations")
      .update({ contact_id: input.contactId })
      .eq("id", input.conversationId)
      .is("contact_id", null)
      .select("id");
    if (error) {
      log(`[GPTMaker] lid — falha ao ligar o contato à conversa ${input.conversationId}: ${error.message ?? "sem detalhe"}`);
      return false;
    }
    return !!data && data.length > 0;
  } catch (e) {
    log(`[GPTMaker] lid — erro inesperado ao ligar o contato: ${mensagemDe(e)}`);
    return false;
  }
}
