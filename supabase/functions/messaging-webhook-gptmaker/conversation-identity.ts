/**
 * A decisão de QUAL conversa/contato/card este evento pertence — story 2.56.
 *
 * ## Por que este módulo existe (achado ALTA-1 do @qa, 25/09)
 *
 * A primeira versão da 2.56 pôs a decisão dentro do `ensureConversation` do
 * `index.ts`. Os testes cobriam os módulos puros (`alias-map`, `deal-guard`),
 * mas **a sequência real não era testada por ninguém** — e o `index.ts` está no
 * `exclude` do `tsconfig.json`, ou seja, nem o `tsc` olhava.
 *
 * O estrago possível é o pior desta família: um `throw` na fiação faz o handler
 * cair no `catch`, responder **200** ao fornecedor (para evitar retry storm) e
 * **nunca inserir a mensagem**. Sem retry, sem erro visível. É exatamente o
 * pecado que a story 2.53 documentou: engolir mensagem em silêncio.
 *
 * Então a decisão mudou de lugar. Aqui ela é pura: recebe **portas**
 * (`ConversationPorts`) e devolve o que fazer. O `index.ts` vira o adaptador
 * que liga cada porta ao Supabase — e a sequência passa a ter teste.
 *
 * ## A sequência, na ordem em que acontece (refeita pela story 2.83)
 *
 * 🔑 A chave da conversa é a que o FORNECEDOR mandou (`contextId`), sempre. A 2.56
 * trocava a chave `@lid` pela do telefone, que não existe do lado de lá: o envio
 * falhava. O telefone do apelido serve só para achar ou completar o CONTATO.
 *
 * 0. Story 2.73: chave `public-api-…` é ignorada — nenhuma porta é chamada.
 * 1. `@lid`? Lê o apelido. Só `status = 'resolved'` dá telefone.
 * 2. Procura a conversa pela chave EXATA do evento. Achou e ela tem
 *    `sucedida_por` (legado da 2.56) e o apelido resolveu ⇒ usa a sucessora.
 * 3. Evento `@lid` resolvido e nada achado ⇒ procura pela chave do telefone (nas
 *    duas formas) uma conversa SEM chat próprio no fornecedor, e passa a chave
 *    dela para a `@lid` (`alinharChave`).
 * 4. Evento com chave de telefone ⇒ procura a outra forma do 9º dígito (2.63).
 * 5. Nada achado ⇒ contato, conversa com a chave do evento e card (com a guarda
 *    de card aberto da 2.56).
 * 6. Lid que não resolveu ⇒ marca identidade não confirmada (2.56, D2 = B).
 *
 * Conversa que já existia recebe o telefone e o nome que faltavam no contato
 * (`completarContato`). Conversa `@lid` que existia SEM contato ganha contato e card
 * quando o telefone chega.
 *
 * ## 🔴 Contrato inegociável: NUNCA lança
 *
 * Nenhuma porta pode derrubar esta função. Falha em porta acessória (marcação,
 * sucessão, card) é registrada e a conversa continua. A única coisa que faz a
 * função devolver `conversationId: null` é não conseguir criar a conversa — e
 * aí o chamador ainda grava o que der, nunca descarta o evento.
 *
 * @module supabase/functions/messaging-webhook-gptmaker/conversation-identity
 */

import { MOTIVO_AMBIGUO, MOTIVO_SEM_TELEFONE, type AliasStatus } from "./alias-map.ts";
import { chatIdPorTelefone, isLid } from "./parser.ts";
import { formasDoTelefone, mascararTelefone, outrasFormas } from "./nono-digito.ts";
import type { AlinhamentoResultado } from "./chave-da-conversa.ts";
import { ehChavePublicApi, logDoEventoIgnorado } from "./chave-public-api.ts";
import { CONTATO_SEM_NOME } from "./contact.ts";

export interface IdentityEvent {
  chatId: string;
  lid: string | null;
  contactName: string | null;
  contactPhone: string | null;
}

export interface ConversaEncontrada {
  conversationId: string;
  contactId: string | null;
}

/**
 * As portas. Cada uma é uma operação de banco que o `index.ts` liga ao Supabase.
 *
 * ⚠️ Todas devem **absorver o próprio erro** e devolver um valor — a função
 * orquestradora envolve tudo em try/catch como segunda camada, não como a
 * primeira.
 */
export interface ConversationPorts {
  /** AC2 — o alias resolve para telefone? Só `resolved` devolve telefone. */
  resolverAlias(alias: string): Promise<{ phone: string | null; status: AliasStatus | null }>;
  /** Conversa por `(channel_id, external_contact_id)` — sempre a chave EXATA. */
  acharConversa(chatId: string): Promise<ConversaEncontrada | null>;
  /**
   * Story 2.63, AC3 — a conversa achada pela variante passa a ter a chave do
   * evento (a do fornecedor). Nunca lança; `"ocupada"` = a chave nova já é de
   * outra conversa e nada foi trocado.
   */
  alinharChave(input: {
    conversationId: string;
    chaveNova: string;
    chaveAnterior: string;
  }): Promise<AlinhamentoResultado>;
  /** Contato por telefone (ou criação). `null` quando nem isso deu. */
  resolverContato(input: { phone: string | null; nome: string | null }): Promise<string | null>;
  /**
   * Cria a conversa. `corrida: true` quando outra entrega ganhou — o chamador
   * relê com `acharConversa`.
   */
  criarConversa(input: {
    chatId: string;
    contactId: string | null;
    nome: string | null;
    phone: string | null;
    lid: string | null;
    identidadeNaoConfirmada: boolean;
  }): Promise<{ conversationId: string } | { corrida: true } | { erro: string }>;
  /** Regra de "Entrada de Leads" do canal. `null` = canal não cria card. */
  regraDeEntrada(): Promise<{ boardId: string; stageId: string | null } | null>;
  /** AC3 — cria o card OU reusa o aberto. Devolve o id, ou `null` se não deu. */
  garantirCard(input: {
    contactId: string;
    boardId: string;
    stageId: string | null;
    conversationId: string;
    titulo: string;
  }): Promise<string | null>;
  /** AC4 — grava a marcação de identidade não confirmada. */
  marcarIdentidade(input: {
    alias: string;
    motivo: string;
    conversationId: string;
    dealId: string | null;
  }): Promise<void>;
  /**
   * Story 2.83 — a conversa para onde `sucedida_por` aponta (legado da 2.56).
   * `null` = sem ponteiro, sucessora inexistente ou leitura com erro.
   */
  lerSucessora(conversationId: string): Promise<ConversaEncontrada | null>;
  /**
   * Story 2.83 — a conversa com chave de TELEFONE não tem chat próprio no
   * fornecedor e não é de outro lid? Na dúvida (erro), `false`.
   */
  conversaSemChatProprio(input: {
    conversationId: string;
    chaveTelefone: string;
    lid: string;
  }): Promise<boolean>;
  /**
   * Story 2.83 — liga o contato a uma conversa que não tem nenhum. `false` = outra
   * entrega ligou antes, ou não deu: quem chama não cria card.
   */
  vincularContato(input: { conversationId: string; contactId: string }): Promise<boolean>;
  /** Story 2.83 — telefone (só de apelido `resolved`) e nome que faltavam no contato. */
  completarContato(input: {
    contactId: string;
    telefone: string | null;
    nome: string | null;
    conversaLid: boolean;
  }): Promise<void>;
  log(msg: string): void;
}

export interface IdentityOutcome {
  conversationId: string | null;
  contactId: string | null;
  dealId: string | null;
  /** A chave do evento — é sempre ela (story 2.83). */
  chatIdUsado: string;
  aliasResolvido: boolean;
  /** A conversa já existia? (Nesse caso nada é criado nem marcado.) */
  reusouConversa: boolean;
  identidadeNaoConfirmada: boolean;
  /** A conversa foi achada pela chave do telefone (2.63: outra forma; 2.83: evento `@lid`)? */
  casouPelaVariante: boolean;
  /**
   * Story 2.73 — a chave era `public-api-…` (nota gravada pela API pública da
   * IA do WhatsApp). Nada foi procurado nem criado, e `conversationId` vem
   * `null` DE PROPÓSITO: o chamador não deve tratar isso como falha.
   */
  ignoradoPorChavePublicApi: boolean;
}

/** Título do card. A chave da conversa nunca aparece (story 2.83, D3). */
function titulo(nome: string | null, phone: string | null): string {
  return nome ?? phone ?? CONTATO_SEM_NOME;
}

/**
 * O que já foi conquistado até o ponto em que a execução chegou.
 *
 * 🔴 **Existe por causa de um furo real** — achado ALTA-1b do @qa (26/09), provado
 * com teste: o `catch` de segunda camada montava um resultado **do zero** e, se
 * uma porta ACESSÓRIA explodisse **depois** da conversa já existir no banco
 * (`regraDeEntrada`, `garantirCard`, `marcarIdentidade`), o
 * `conversationId` recém-criado era **descartado**. E `ensureConversation`
 * **lança** quando ele vem `null` ⇒ handler responde 200 ⇒ **mensagem nunca
 * inserida**. Exatamente o desfecho que este módulo foi criado para impedir.
 *
 * Era latente (nenhum adaptador de hoje lança), mas "impossível por construção"
 * não pode depender de os adaptadores se comportarem. Agora o progresso vive
 * aqui, fora do `try`, e o `catch` **devolve o que já foi conquistado**.
 */
interface ProgressoParcial {
  conversationId: string | null;
  contactId: string | null;
  dealId: string | null;
  chatIdUsado: string;
  aliasResolvido: boolean;
  reusouConversa: boolean;
  identidadeNaoConfirmada: boolean;
  casouPelaVariante: boolean;
  ignoradoPorChavePublicApi: boolean;
}

/**
 * Resolve identidade, garante conversa/contato/card e devolve o que aconteceu.
 *
 * **Nunca lança** — e, quando algo quebra no meio, devolve o que **já** existe no
 * banco em vez de zerar o resultado.
 */
export async function garantirIdentidadeDaConversa(
  ports: ConversationPorts,
  event: IdentityEvent
): Promise<IdentityOutcome> {
  const progresso: ProgressoParcial = {
    conversationId: null,
    contactId: null,
    dealId: null,
    chatIdUsado: event.chatId,
    aliasResolvido: false,
    reusouConversa: false,
    identidadeNaoConfirmada: false,
    casouPelaVariante: false,
    ignoradoPorChavePublicApi: false,
  };

  try {
    return await decidir(ports, event, progresso);
  } catch (e) {
    // Segunda camada. Alguma porta quebrou o contrato de não lançar.
    ports.log(
      `[GPTMaker] identidade — erro inesperado após ${
        progresso.conversationId ? `criar/achar a conversa ${progresso.conversationId}` : "nenhum passo"
      } (o evento segue): ${e instanceof Error ? e.message : String(e)}`
    );
    // 🔴 Devolve o PROGRESSO, não um resultado zerado. Se a conversa já existe,
    // a mensagem tem onde entrar — e é isso que impede engolir mensagem.
    return { ...progresso };
  }
}

async function decidir(
  ports: ConversationPorts,
  event: IdentityEvent,
  progresso: ProgressoParcial
): Promise<IdentityOutcome> {
  // ---------------------------------------------------------------------------
  // 0. Story 2.73 — chave `public-api-…` não é conversa de ninguém
  // ---------------------------------------------------------------------------
  // 🔴 Fica ANTES do passo do lid de propósito: a variante `public-api-…@lid`
  // passaria por `resolverAlias` e, sem resolver, por `marcarIdentidade` —
  // gravando um apelido `api-…@lid` falso (8 medidos na limpeza de 10/11).
  // Aqui nenhuma porta é chamada: nem busca, nem contato, nem conversa, nem card.
  if (ehChavePublicApi(event.chatId)) {
    ports.log(logDoEventoIgnorado(event.chatId));
    progresso.ignoradoPorChavePublicApi = true;
    return { ...progresso };
  }

  const chatId = event.chatId;
  const eventoLid = isLid(chatId);

  // ---------------------------------------------------------------------------
  // 1. O apelido do `@lid` — só `resolved` dá telefone (2.56 AC2, 2.83 AC7)
  // ---------------------------------------------------------------------------
  let telefoneDoAlias: string | null = null;
  let statusDoAlias: AliasStatus | null = null;

  if (event.lid) {
    try {
      const lookup = await ports.resolverAlias(event.lid);
      statusDoAlias = lookup.status;
      if (lookup.status === "resolved") telefoneDoAlias = lookup.phone;
    } catch (e) {
      // Sem o apelido a mensagem ainda tem conversa: segue como não resolvido.
      ports.log(`[GPTMaker] alias — erro inesperado ao resolver (segue sem ele): ${textoDoErro(e)}`);
    }
  }

  const aliasResolvido = telefoneDoAlias !== null;
  const precisaMarcar = !!event.lid && !aliasResolvido;
  // Em evento `@lid` o `contactPhone` do payload não é confiável (às vezes ecoa o
  // lid, e o apelido pode estar ambíguo): vale só o telefone do apelido.
  const phone = telefoneDoAlias ?? (eventoLid ? null : event.contactPhone);
  progresso.aliasResolvido = aliasResolvido;

  // Card — passa pela guarda de card aberto (2.56 AC3).
  const garantirCardDe = async (contactId: string, conversationId: string): Promise<void> => {
    const regra = await ports.regraDeEntrada();
    if (!regra) return;
    progresso.dealId = await ports.garantirCard({
      contactId,
      boardId: regra.boardId,
      stageId: regra.stageId,
      conversationId,
      titulo: titulo(event.contactName, phone),
    });
  };

  const reusar = async (conversa: ConversaEncontrada): Promise<IdentityOutcome> => {
    progresso.conversationId = conversa.conversationId;
    progresso.contactId = conversa.contactId;
    progresso.reusouConversa = true;
    const telefone = eventoLid ? telefoneDoAlias : null;
    if (conversa.contactId && (telefone || event.contactName)) {
      await ports.completarContato({
        contactId: conversa.contactId,
        telefone,
        nome: event.contactName,
        conversaLid: eventoLid,
      });
    } else if (!conversa.contactId && telefone) {
      // A conversa já está no `progresso`: falhar daqui em diante não perde a mensagem.
      const contactId = await ports.resolverContato({ phone: telefone, nome: event.contactName });
      if (
        contactId &&
        (await ports.vincularContato({ conversationId: conversa.conversationId, contactId }))
      ) {
        progresso.contactId = contactId;
        await garantirCardDe(contactId, conversa.conversationId);
      }
    }
    return { ...progresso };
  };

  // ---------------------------------------------------------------------------
  // 2. A conversa já existe, pela chave exata do evento?
  // ---------------------------------------------------------------------------
  const existente = await ports.acharConversa(chatId);
  if (existente) {
    // 🔴 Registra ANTES de ler o ponteiro: se a leitura explodir, o `catch` de
    // `garantirIdentidadeDaConversa` ainda devolve a conversa que já existe.
    progresso.conversationId = existente.conversationId;
    progresso.contactId = existente.contactId;
    progresso.reusouConversa = true;

    const sucessora =
      eventoLid && aliasResolvido ? await ports.lerSucessora(existente.conversationId) : null;
    if (sucessora) {
      ports.log(
        `[GPTMaker] lid — conversa ${existente.conversationId} já foi sucedida; a mensagem segue para ${sucessora.conversationId}`
      );
    }
    return await reusar(sucessora ?? existente);
  }

  // ---------------------------------------------------------------------------
  // 3. Evento `@lid`: conversa que só existe no CRM, com a chave do telefone
  // ---------------------------------------------------------------------------
  if (eventoLid && event.lid && telefoneDoAlias) {
    const achada = await acharSemChatProprio(ports, chatId, event.lid, telefoneDoAlias);
    if (achada) {
      progresso.conversationId = achada.conversa.conversationId;
      progresso.contactId = achada.conversa.contactId;
      progresso.reusouConversa = true;
      progresso.casouPelaVariante = true;

      const alinhada = await ports.alinharChave({
        conversationId: achada.conversa.conversationId,
        chaveNova: chatId,
        chaveAnterior: achada.chave,
      });
      // Outra entrega criou a conversa `@lid` neste meio-tempo: é a dela.
      const dona = alinhada === "ocupada" ? await ports.acharConversa(chatId) : null;
      return await reusar(dona ?? achada.conversa);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Story 2.63 — a conversa existe com a OUTRA forma do telefone?
  // ---------------------------------------------------------------------------
  // Só quando a chave é de TELEFONE (nunca `@lid` — 2.63 AC6).
  if (!eventoLid) {
    const pelaVariante = await acharPelaVariante(ports, chatId, phone);
    if (pelaVariante) {
      progresso.conversationId = pelaVariante.conversa.conversationId;
      progresso.contactId = pelaVariante.conversa.contactId;
      progresso.reusouConversa = true;
      progresso.casouPelaVariante = true;

      // 2.63 AC3 — acessório: falhar aqui não desfaz o reuso (a mensagem entra).
      await ports.alinharChave({
        conversationId: pelaVariante.conversa.conversationId,
        chaveNova: chatId,
        chaveAnterior: pelaVariante.chave,
      });
      return await reusar(pelaVariante.conversa);
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Contato + conversa, com a chave do evento
  // ---------------------------------------------------------------------------
  const contactId = await ports.resolverContato({ phone, nome: event.contactName });
  progresso.contactId = contactId;

  const criada = await ports.criarConversa({
    chatId,
    contactId,
    nome: event.contactName,
    phone,
    lid: event.lid,
    identidadeNaoConfirmada: precisaMarcar,
  });

  if ("corrida" in criada) {
    // Outra entrega do mesmo contato ganhou (medido em 137 ms na story 2.6):
    // relê e segue com a dela. Nada é marcado de novo — quem criou já marcou.
    const relida = await ports.acharConversa(chatId);
    if (relida) {
      ports.log(`[GPTMaker] Conversa criada em paralelo, reusando: ${relida.conversationId}`);
      return await reusar(relida);
    }
    ports.log("[GPTMaker] Corrida na criação da conversa, mas a releitura não achou nada");
    return { ...progresso };
  }

  if ("erro" in criada) {
    ports.log(`[GPTMaker] Falha ao criar conversa: ${criada.erro}`);
    return { ...progresso };
  }

  const conversationId = criada.conversationId;
  // 🔴 A conversa EXISTE no banco a partir daqui. Qualquer explosão adiante não
  // pode mais fazer o chamador achar que não há conversa.
  progresso.conversationId = conversationId;
  progresso.identidadeNaoConfirmada = precisaMarcar;

  if (contactId) await garantirCardDe(contactId, conversationId);

  // ---------------------------------------------------------------------------
  // 6. Identidade não confirmada (2.56 AC4 / D2 = B)
  // ---------------------------------------------------------------------------
  if (precisaMarcar && event.lid) {
    await ports.marcarIdentidade({
      alias: event.lid,
      motivo: statusDoAlias === "ambiguous" ? MOTIVO_AMBIGUO : MOTIVO_SEM_TELEFONE,
      conversationId,
      dealId: progresso.dealId,
    });
  }

  return { ...progresso };
}

function textoDoErro(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Story 2.83, D1 passo 2 — evento `@lid` resolvido e nenhuma conversa na chave
 * dele: existe uma com a chave do TELEFONE que só vive no CRM?
 *
 * Cobre a conversa pré-gravada pela 2.52 (o eco da 1ª mensagem chega por `@lid`) e
 * as que a 2.56 deixou com a chave do telefone. Conversa com chat próprio no
 * fornecedor, ou de outro lid, não é tocada.
 *
 * **Nunca lança**: na dúvida devolve `null` e o evento cria a conversa `@lid`.
 */
async function acharSemChatProprio(
  ports: ConversationPorts,
  chatId: string,
  lid: string,
  telefone: string
): Promise<{ conversa: ConversaEncontrada; chave: string } | null> {
  try {
    for (const forma of new Set([telefone, ...formasDoTelefone(telefone)])) {
      const chave = chatIdPorTelefone(chatId, forma);
      if (!chave) continue;
      const conversa = await ports.acharConversa(chave);
      if (!conversa) continue;
      const serve = await ports.conversaSemChatProprio({
        conversationId: conversa.conversationId,
        chaveTelefone: chave,
        lid,
      });
      if (serve) {
        ports.log(
          `[GPTMaker] lid — conversa ${conversa.conversationId} (${mascararTelefone(forma)}) não tem chat próprio; passa à chave do evento`
        );
        return { conversa, chave };
      }
    }
    return null;
  } catch (e) {
    ports.log(`[GPTMaker] lid — falha ao procurar pelo telefone (segue e cria a conversa): ${textoDoErro(e)}`);
    return null;
  }
}

/**
 * Story 2.63, AC2 — procura a conversa pela OUTRA forma do telefone.
 *
 * - A variante sai do **telefone**, nunca do rabo do `chatId` (R1 do @po).
 * - Só vale se a chave efetiva É a chave de telefone (`<canal>-<dígitos do
 *   telefone>`). Se não for (ex.: chave de `@lid` com telefone ao lado), não
 *   procura — não se inventa casamento.
 * - **Nunca lança**: erro aqui é absorvido e o evento segue pelo caminho de hoje
 *   (cria conversa). Duplicar é aborrecimento; perder mensagem não é aceitável.
 */
async function acharPelaVariante(
  ports: ConversationPorts,
  chatId: string,
  phone: string | null
): Promise<{ conversa: ConversaEncontrada; chave: string } | null> {
  try {
    if (!phone || chatIdPorTelefone(chatId, phone) !== chatId) return null;

    for (const forma of outrasFormas(phone)) {
      const chave = chatIdPorTelefone(chatId, forma);
      if (!chave || chave === chatId) continue;
      const conversa = await ports.acharConversa(chave);
      if (conversa) {
        ports.log(`[GPTMaker] 9º dígito — conversa achada pela variante ${mascararTelefone(forma)}`);
        return { conversa, chave };
      }
    }
    return null;
  } catch (e) {
    ports.log(
      `[GPTMaker] 9º dígito — falha na busca pela variante (segue pelo caminho de hoje): ${
        e instanceof Error ? e.message : String(e)
      }`
    );
    return null;
  }
}
