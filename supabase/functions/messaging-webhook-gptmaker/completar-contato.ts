/**
 * Telefone e nome que chegam DEPOIS, no mesmo contato — story 2.83, D2 e D3.
 *
 * Antes, conversa já existente saía sem olhar o contato: o telefone que aparecia
 * depois criava outro contato, outra conversa e outro card.
 *
 * ## Regras
 *
 * - Telefone: só em contato sem telefone, e só se nenhum outro contato vivo tiver o
 *   número (exato ou na outra forma do 9º dígito). Existe outro ⇒ não grava, só
 *   registra: gravar deixaria dois contatos com o mesmo número.
 * - Nome: só preenche nome vazio, nome que é o próprio código (`<número>@lid`, de
 *   antes da 2.56) ou, em conversa `@lid`, nome igual ao próprio telefone. Sem nome no evento, o telefone do contato vira o nome.
 * - São DOIS `UPDATE`s, o telefone primeiro: se a troca do nome falhar (ela mexe
 *   no título do card pelo trigger), o telefone fica.
 * - Os `UPDATE`s filtram pelo valor LIDO: quem editou no meio do caminho ganha.
 *
 * ⚠️ Nunca lança: a mensagem já tem onde entrar.
 *
 * @module supabase/functions/messaging-webhook-gptmaker/completar-contato
 */

import { formasDoTelefone, mascararTelefone } from "./nono-digito.ts";

interface DbError {
  message?: string;
  code?: string;
}

interface LinhaDoContato {
  id: string;
  name: string | null;
  phone: string | null;
  deleted_at: string | null;
  merged_into_id: string | null;
}

interface ConsultaDeContato {
  eq(col: string, val: unknown): ConsultaDeContato;
  in(col: string, vals: string[]): ConsultaDeContato;
  is(col: string, val: null): ConsultaDeContato;
  limit(n: number): Promise<{ data: Array<{ id: string }> | null; error: DbError | null }>;
  maybeSingle(): Promise<{ data: LinhaDoContato | null; error: DbError | null }>;
}

interface AtualizacaoDeContato {
  eq(col: string, val: unknown): AtualizacaoDeContato;
  is(col: string, val: null): AtualizacaoDeContato;
  select(cols: string): Promise<{ data: Array<{ id: string }> | null; error: DbError | null }>;
}

export interface CompletarContatoClient {
  from(table: string): {
    select(cols: string): ConsultaDeContato;
    update(values: Record<string, unknown>): AtualizacaoDeContato;
  };
}

export interface CompletarContatoInput {
  organizationId: string;
  contactId: string;
  /** Telefone do apelido `resolved`. `null` quando não há telefone confiável. */
  telefone: string | null;
  nome: string | null;
  /** A conversa tem chave `@lid`? */
  conversaLid: boolean;
}

export interface CompletarContatoOutcome {
  telefone: "gravado" | "nada-a-fazer" | "de-outro-contato" | "falhou";
  nomeGravado: boolean;
}

const mensagemDe = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** O nome inteiro é o código do WhatsApp? Vale como vazio (o trigger usa a mesma regra). */
const NOME_E_CODIGO = /^[0-9]+@lid$/;

function ehOProprioTelefone(nome: string, telefone: string | null): boolean {
  if (!telefone || !/^\+?[\d\s().-]+$/.test(nome)) return false;
  return nome.replace(/\D/g, "") === telefone.replace(/\D/g, "");
}

export async function completarContato(
  client: CompletarContatoClient,
  input: CompletarContatoInput,
  log: (msg: string) => void = () => {}
): Promise<CompletarContatoOutcome> {
  const r: CompletarContatoOutcome = { telefone: "nada-a-fazer", nomeGravado: false };
  let contato: LinhaDoContato;

  try {
    const { data, error } = await client
      .from("contacts")
      .select("id, name, phone, deleted_at, merged_into_id")
      .eq("id", input.contactId)
      .eq("organization_id", input.organizationId)
      .maybeSingle();
    if (error) {
      log(`[GPTMaker] contato ${input.contactId} — falha ao ler (a mensagem segue): ${error.message ?? "sem detalhe"}`);
      return r;
    }
    // Contato apagado ou já juntado a outro não recebe dado novo.
    if (!data || data.deleted_at || data.merged_into_id) return r;
    contato = data;
  } catch (e) {
    log(`[GPTMaker] contato ${input.contactId} — erro inesperado ao ler (a mensagem segue): ${mensagemDe(e)}`);
    return r;
  }

  let telefoneDoContato = (contato.phone ?? "").trim() || null;

  if (input.telefone && !telefoneDoContato) {
    r.telefone = await gravarTelefone(client, input, input.telefone, contato.phone, log);
    if (r.telefone === "gravado") telefoneDoContato = input.telefone;
  }

  r.nomeGravado = await gravarNome(client, input, contato, telefoneDoContato, log);
  return r;
}

async function gravarTelefone(
  client: CompletarContatoClient,
  input: CompletarContatoInput,
  telefone: string,
  valorLido: string | null,
  log: (msg: string) => void
): Promise<CompletarContatoOutcome["telefone"]> {
  try {
    const formas = formasDoTelefone(telefone);
    if (formas.length === 0) return "nada-a-fazer";

    const { data: outros, error } = await client
      .from("contacts")
      .select("id")
      .eq("organization_id", input.organizationId)
      .in("phone", formas)
      .is("deleted_at", null)
      .is("merged_into_id", null)
      .limit(1);
    if (error || !outros) {
      log(`[GPTMaker] contato ${input.contactId} — falha ao procurar o telefone (não gravado): ${error?.message ?? "sem resposta"}`);
      return "falhou";
    }
    if (outros.length > 0) {
      // Texto fixo: é por ele que se conta a fila da story 2.84 (AC17).
      log(
        `[GPTMaker] telefone-de-outro-contato — ${mascararTelefone(telefone)} já é do contato ${outros[0].id}; não gravado no contato ${input.contactId}`
      );
      return "de-outro-contato";
    }

    const update = client
      .from("contacts")
      .update({ phone: telefone })
      .eq("id", input.contactId)
      .eq("organization_id", input.organizationId);
    // "Ainda vazio": vazio no banco é NULL ou "".
    const { data, error: erroUpdate } = await (
      valorLido === null ? update.is("phone", null) : update.eq("phone", valorLido)
    ).select("id");

    if (erroUpdate) {
      log(`[GPTMaker] contato ${input.contactId} — falha ao gravar o telefone: ${erroUpdate.message ?? "sem detalhe"}`);
      return "falhou";
    }
    // Zero linhas: outra entrega gravou antes.
    if (!data || data.length === 0) return "nada-a-fazer";
    log(`[GPTMaker] telefone ${mascararTelefone(telefone)} gravado no contato ${input.contactId}`);
    return "gravado";
  } catch (e) {
    log(`[GPTMaker] contato ${input.contactId} — erro inesperado ao gravar o telefone: ${mensagemDe(e)}`);
    return "falhou";
  }
}

async function gravarNome(
  client: CompletarContatoClient,
  input: CompletarContatoInput,
  contato: LinhaDoContato,
  telefoneDoContato: string | null,
  log: (msg: string) => void
): Promise<boolean> {
  const nomeLido = contato.name ?? "";
  const nomeAtual = nomeLido.trim();
  const podeTrocar =
    nomeAtual === "" ||
    NOME_E_CODIGO.test(nomeLido) ||
    (input.conversaLid && ehOProprioTelefone(nomeAtual, telefoneDoContato));
  const nomeNovo = (input.nome ?? "").trim() || (input.conversaLid ? telefoneDoContato : null);
  if (!podeTrocar || !nomeNovo || nomeNovo === nomeAtual) return false;

  try {
    const { data, error } = await client
      .from("contacts")
      .update({ name: nomeNovo })
      .eq("id", input.contactId)
      .eq("organization_id", input.organizationId)
      .eq("name", nomeLido)
      .select("id");
    if (error) {
      log(`[GPTMaker] contato ${input.contactId} — falha ao gravar o nome: ${error.message ?? "sem detalhe"}`);
      return false;
    }
    const ok = !!data && data.length > 0;
    if (ok) log(`[GPTMaker] nome preenchido no contato ${input.contactId}`);
    return ok;
  } catch (e) {
    log(`[GPTMaker] contato ${input.contactId} — erro inesperado ao gravar o nome: ${mensagemDe(e)}`);
    return false;
  }
}
