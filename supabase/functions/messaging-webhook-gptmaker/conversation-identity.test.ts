/**
 * Testes da SEQUÊNCIA de identidade — story 2.56, achado ALTA-1 do @qa (25/09).
 *
 * Os testes anteriores cobriam os módulos puros (`alias-map`, `deal-guard`); a
 * decisão real vivia no `index.ts`, que **não é checado pelo `tsc`** (está no
 * `exclude`) e **não tinha teste nenhum**. Um `throw` ali faz o handler cair no
 * catch, responder **200** ao fornecedor e nunca inserir a mensagem — sem retry,
 * sem erro visível. É o pecado da 2.53.
 *
 * Aqui a sequência inteira é exercitada com portas falsas que **registram a
 * ordem das chamadas**: se alguém resolver o alias DEPOIS de procurar a conversa,
 * o teste quebra.
 */

import { describe, it, expect } from 'vitest';
import {
  garantirIdentidadeDaConversa,
  type ConversationPorts,
  type ConversaEncontrada,
} from './conversation-identity';
import { MOTIVO_AMBIGUO, MOTIVO_SEM_TELEFONE, type AliasStatus } from './alias-map';
import { CONTATO_SEM_NOME, resolveContactId, type ContactResolverClient } from './contact';
import { encontrarCardAberto, type DealGuardClient } from './deal-guard';

const LID = '150439953756312@lid';
const CHAT_LID = '3E14B107-150439953756312@lid';
const CHAT_TEL = '3E14B107-5511951342931';
const TELEFONE = '+5511951342931';
const BOARD = '5f6bded2-0f7c-418d-9598-7ea75d032242';

interface Cenario {
  alias?: { phone: string | null; status: AliasStatus | null };
  conversas?: Record<string, ConversaEncontrada>;
  contato?: string | null;
  regra?: { boardId: string; stageId: string | null } | null;
  card?: string | null;
  criarFalha?: 'corrida' | 'erro';
  /** Porta que deve LANÇAR — o teste do contrato "nunca lança". */
  explode?: keyof ConversationPorts;
  /** Story 2.63 — `acharConversa` lança SÓ para estas chaves. */
  explodeNaChave?: string[];
  /** Story 2.63 — resultado do alinhamento da chave (padrão: "alinhada"). */
  alinhamento?: 'alinhada' | 'ocupada' | 'nada-a-fazer' | 'falhou';
  /** Story 2.83 — `sucedida_por` gravado: id da antiga ⇒ sucessora. */
  sucessoras?: Record<string, ConversaEncontrada>;
  /** Story 2.83 — a conversa do telefone não tem chat próprio? (padrão: sim, não tem) */
  semChatProprio?: boolean;
  /** Story 2.83 — resultado de ligar o contato (padrão: ligou). */
  vinculou?: boolean;
}

function montar(c: Cenario = {}) {
  const chamadas: string[] = [];
  const conversas: Record<string, ConversaEncontrada> = { ...(c.conversas ?? {}) };
  const marcacoes: Array<Record<string, unknown>> = [];
  const completados: Array<Record<string, unknown>> = [];
  const conferidas: Array<Record<string, unknown>> = [];
  const vinculos: Array<Record<string, unknown>> = [];
  const conversasCriadas: Array<Record<string, unknown>> = [];
  const cardsPedidos: Array<Record<string, unknown>> = [];
  const alinhamentos: Array<{ conversationId: string; chaveNova: string; chaveAnterior: string }> = [];
  const chavesProcuradas: string[] = [];
  let proximaConversa = 1;

  function registrar(nome: keyof ConversationPorts) {
    chamadas.push(nome);
    if (c.explode === nome) throw new Error(`porta ${nome} explodiu`);
  }

  const ports: ConversationPorts = {
    log: () => {},

    async resolverAlias() {
      registrar('resolverAlias');
      return c.alias ?? { phone: null, status: null };
    },

    async acharConversa(chatId) {
      registrar('acharConversa');
      chavesProcuradas.push(chatId);
      if (c.explodeNaChave?.includes(chatId)) throw new Error(`busca por ${chatId} explodiu`);
      return conversas[chatId] ?? null;
    },

    async alinharChave(input) {
      registrar('alinharChave');
      alinhamentos.push(input);
      const r = c.alinhamento ?? 'alinhada';
      if (r === 'alinhada') {
        // Simula o UPDATE: a conversa passa a responder pela chave nova.
        const conv = conversas[input.chaveAnterior];
        delete conversas[input.chaveAnterior];
        conversas[input.chaveNova] = conv;
      }
      return r;
    },

    async resolverContato(input) {
      registrar('resolverContato');
      chamadas.push(`contato:phone=${input.phone ?? 'null'}`);
      return c.contato === undefined ? 'contato-1' : c.contato;
    },

    async criarConversa(input) {
      registrar('criarConversa');
      conversasCriadas.push(input as unknown as Record<string, unknown>);
      if (c.criarFalha === 'erro') return { erro: 'banco fora do ar' };
      if (c.criarFalha === 'corrida') return { corrida: true as const };
      const id = `conv-nova-${proximaConversa++}`;
      conversas[input.chatId] = { conversationId: id, contactId: input.contactId };
      return { conversationId: id };
    },

    async regraDeEntrada() {
      registrar('regraDeEntrada');
      return c.regra === undefined ? { boardId: BOARD, stageId: null } : c.regra;
    },

    async garantirCard(input) {
      registrar('garantirCard');
      cardsPedidos.push(input as unknown as Record<string, unknown>);
      return c.card === undefined ? 'deal-1' : c.card;
    },

    async marcarIdentidade(input) {
      registrar('marcarIdentidade');
      marcacoes.push(input as unknown as Record<string, unknown>);
    },

    async lerSucessora(conversationId) {
      registrar('lerSucessora');
      return c.sucessoras?.[conversationId] ?? null;
    },

    async conversaSemChatProprio(input) {
      registrar('conversaSemChatProprio');
      conferidas.push(input);
      return c.semChatProprio ?? true;
    },

    async vincularContato(input) {
      registrar('vincularContato');
      vinculos.push(input);
      return c.vinculou ?? true;
    },

    async completarContato(input) {
      registrar('completarContato');
      completados.push(input);
    },
  };

  return {
    ports,
    chamadas,
    marcacoes,
    completados,
    conferidas,
    vinculos,
    conversasCriadas,
    cardsPedidos,
    conversas,
    alinhamentos,
    chavesProcuradas,
  };
}

const EVENTO_LID = {
  chatId: CHAT_LID,
  lid: LID,
  contactName: null,
  contactPhone: null,
};

const EVENTO_TELEFONE = {
  chatId: CHAT_TEL,
  lid: null,
  contactName: 'Bruno Nascimento Motta',
  contactPhone: TELEFONE,
};

// =============================================================================
// AC2 — a ordem importa
// =============================================================================

// 📌 Reescrito pela story 2.83 (D1). A 2.56 exigia que a conversa fosse procurada e
// criada pela chave do TELEFONE. Essa chave não existe no fornecedor (0 de 261) e o
// envio por ela falha (4 de 4). Vale a chave que o evento trouxe; o telefone do
// apelido serve para achar o contato.
describe('AC2 (2.83) — a chave é a do evento; o telefone do apelido acha o contato', () => {
  it('procura primeiro pela chave do evento e só depois pela do telefone', async () => {
    const cen = montar({
      alias: { phone: TELEFONE, status: 'resolved' },
      conversas: { [CHAT_TEL]: { conversationId: 'conv-telefone', contactId: 'contato-1' } },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-telefone');
    expect(r.chatIdUsado).toBe(CHAT_LID);
    expect(r.aliasResolvido).toBe(true);
    expect(r.reusouConversa).toBe(true);
    expect(cen.chamadas[0]).toBe('resolverAlias');
    expect(cen.chavesProcuradas).toEqual([CHAT_LID, CHAT_TEL]);
    // A conversa passou à chave que funciona no fornecedor.
    expect(cen.alinhamentos).toEqual([
      { conversationId: 'conv-telefone', chaveNova: CHAT_LID, chaveAnterior: CHAT_TEL },
    ]);
    expect(cen.conversas[CHAT_LID]?.conversationId).toBe('conv-telefone');
  });

  it('alias conhecido: nenhum contato novo e nenhum card novo (AC7 item 6)', async () => {
    const { ports, chamadas } = montar({
      alias: { phone: TELEFONE, status: 'resolved' },
      conversas: { [CHAT_TEL]: { conversationId: 'conv-telefone', contactId: 'contato-1' } },
    });

    await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(chamadas).not.toContain('resolverContato');
    expect(chamadas).not.toContain('garantirCard');
    expect(chamadas).not.toContain('criarConversa');
  });

  it('alias conhecido SEM conversa: cria UMA, com a chave do evento, no contato do telefone', async () => {
    const { ports, conversasCriadas, chamadas } = montar({
      alias: { phone: TELEFONE, status: 'resolved' },
    });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(conversasCriadas).toHaveLength(1);
    expect(conversasCriadas[0]).toMatchObject({ chatId: CHAT_LID, phone: TELEFONE, lid: LID });
    // O contato é resolvido com o telefone do alias, não com `null`.
    expect(chamadas).toContain(`contato:phone=${TELEFONE}`);
    expect(r.identidadeNaoConfirmada).toBe(false);
    expect(chamadas).not.toContain('marcarIdentidade');
  });

  it('AC5-2: alias AMBÍGUO não reconcilia — segue pelo lid e marca', async () => {
    const { ports, marcacoes, conversasCriadas } = montar({
      alias: { phone: null, status: 'ambiguous' },
    });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.aliasResolvido).toBe(false);
    expect(conversasCriadas[0].chatId).toBe(CHAT_LID);
    expect(marcacoes[0].motivo).toBe(MOTIVO_AMBIGUO);
  });

  it('AC5-4: evento SEM lid nem consulta o mapa de alias', async () => {
    const { ports, chamadas } = montar({
      conversas: { [CHAT_TEL]: { conversationId: 'conv-normal', contactId: 'contato-1' } },
    });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_TELEFONE);

    expect(chamadas).not.toContain('resolverAlias');
    expect(chamadas).not.toContain('marcarIdentidade');
    expect(r.conversationId).toBe('conv-normal');
  });
});

// =============================================================================
// AC4 — o caso Bruno
// =============================================================================

describe('AC4 / D2 = B — o que não resolve nasce MARCADO', () => {
  it('caso Bruno: grava a conversa, CRIA o card e marca com os ids', async () => {
    const { ports, marcacoes, conversasCriadas, cardsPedidos } = montar();

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-nova-1');
    expect(r.dealId).toBe('deal-1');
    expect(r.identidadeNaoConfirmada).toBe(true);
    // A conversa nasce com a etiqueta no metadata…
    expect(conversasCriadas[0].identidadeNaoConfirmada).toBe(true);
    // …e a marcação é DADO gravado, com motivo, conversa e card.
    expect(marcacoes).toEqual([
      {
        alias: LID,
        motivo: MOTIVO_SEM_TELEFONE,
        conversationId: 'conv-nova-1',
        dealId: 'deal-1',
      },
    ]);
    expect(cardsPedidos).toHaveLength(1);
  });

  it('a marcação vem DEPOIS do card — senão o dealId iria nulo', async () => {
    const { ports, chamadas } = montar();

    await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(chamadas.indexOf('garantirCard')).toBeLessThan(chamadas.indexOf('marcarIdentidade'));
  });

  it('canal sem regra de entrada: marca assim mesmo, com dealId null', async () => {
    const { ports, marcacoes } = montar({ regra: null });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.dealId).toBeNull();
    expect(marcacoes[0].dealId).toBeNull();
  });

  it('conversa `@lid` que JÁ existia não é remarcada (D3 = não mexer no passado)', async () => {
    const { ports, chamadas } = montar({
      conversas: { [CHAT_LID]: { conversationId: 'conv-antiga', contactId: 'contato-1' } },
    });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.reusouConversa).toBe(true);
    expect(chamadas).not.toContain('marcarIdentidade');
  });
});

// =============================================================================
// MÉDIA-2 (reescrita pela 2.83) — o ponteiro `sucedida_por` só é LIDO
// =============================================================================
// A 2.56 exigia criar o ponteiro porque a conversa `@lid` emudecia quando a chave
// mudava. A chave não muda mais, então ninguém emudece e nada é criado. O ponteiro
// antigo continua valendo até o script da 2.83 corrigir as chaves (AC10).

describe('AC10 (2.83) — transição: segue o ponteiro que já existe', () => {
  const comPonteiro = {
    conversas: { [CHAT_LID]: { conversationId: 'conv-antiga', contactId: 'contato-lid' } },
    sucessoras: { 'conv-antiga': { conversationId: 'conv-viva', contactId: 'contato-tel' } },
  };

  it('apelido resolved ⇒ a mensagem entra na sucessora', async () => {
    const cen = montar({ ...comPonteiro, alias: { phone: TELEFONE, status: 'resolved' } });

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r).toMatchObject({ conversationId: 'conv-viva', contactId: 'contato-tel', reusouConversa: true });
    expect(cen.conversasCriadas).toEqual([]);
    expect(cen.alinhamentos).toEqual([]);
    expect(cen.completados).toEqual([
      { contactId: 'contato-tel', telefone: TELEFONE, nome: null, conversaLid: true },
    ]);
  });

  it.each([
    ['ambíguo', 'ambiguous' as const],
    ['sem telefone', 'unresolved' as const],
    ['nunca visto', null],
  ])('apelido %s ⇒ fica na própria conversa e nem lê o ponteiro', async (_n, status) => {
    const cen = montar({ ...comPonteiro, alias: { phone: null, status } });

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-antiga');
    expect(cen.chamadas).not.toContain('lerSucessora');
  });

  it('sucessora inexistente ou não lida (null) ⇒ usa a achada', async () => {
    const cen = montar({
      conversas: comPonteiro.conversas,
      alias: { phone: TELEFONE, status: 'resolved' },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-antiga');
  });

  it('depois do script: a viva tem a chave do evento e é achada direto', async () => {
    const cen = montar({
      alias: { phone: TELEFONE, status: 'resolved' },
      conversas: {
        [CHAT_LID]: { conversationId: 'conv-viva', contactId: 'contato-tel' },
        [`${CHAT_LID}#sucedida`]: { conversationId: 'conv-antiga', contactId: 'contato-lid' },
      },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-viva');
    expect(cen.chavesProcuradas).toEqual([CHAT_LID]);
  });
});

// =============================================================================
// AC5 — o contrato que impede engolir mensagem
// =============================================================================

describe('AC5 — a decisão NUNCA lança', () => {
  const portas: Array<keyof ConversationPorts> = [
    'resolverAlias',
    'acharConversa',
    'resolverContato',
    'criarConversa',
    'regraDeEntrada',
    'garantirCard',
    'marcarIdentidade',
    'lerSucessora',
    'conversaSemChatProprio',
    'alinharChave',
    'completarContato',
  ];

  for (const porta of portas) {
    it(`porta "${porta}" explodindo não derruba a decisão`, async () => {
      const { ports } = montar({
        explode: porta,
        alias: { phone: TELEFONE, status: 'resolved' },
        conversas: { [CHAT_LID]: { conversationId: 'conv-antiga', contactId: 'contato-1' } },
      });

      // Se isto lançar, o handler do webhook responde 200 sem inserir a
      // mensagem — e ninguém fica sabendo. É o desfecho proibido.
      await expect(garantirIdentidadeDaConversa(ports, EVENTO_LID)).resolves.toBeDefined();
    });
  }

  /**
   * 🔴 ACHADO ALTA-1b do @qa (26/09) — este é o teste que faltava.
   *
   * `resolves.toBeDefined()` acima **não prova o que importa**: o objeto sempre
   * volta definido. O desfecho proibido é mais sutil — a conversa **já existe no
   * banco** e o resultado vem com `conversationId: null`, porque o `catch` de
   * segunda camada montava o retorno do zero. E `ensureConversation` **lança**
   * quando isso acontece ⇒ handler responde 200 ⇒ **mensagem nunca inserida**.
   *
   * O @qa provou o furo com um teste temporário: `regraDeEntrada`, `garantirCard`
   * e `marcarIdentidade` explodindo devolviam `null` no lugar de `'conv-nova-1'`.
   * Estes testes são a versão permanente dele — um por porta ACESSÓRIA, isto é,
   * as que rodam **depois** de a conversa existir.
   */
  const portasAcessorias: Array<keyof ConversationPorts> = [
    'regraDeEntrada',
    'garantirCard',
    'marcarIdentidade',
  ];

  for (const porta of portasAcessorias) {
    it(`porta acessória "${porta}" explodindo PRESERVA a conversa já criada`, async () => {
      const { ports } = montar({ explode: porta });

      const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

      // A conversa foi criada ANTES da explosão. Devolver `null` aqui faz o
      // chamador lançar e a mensagem nunca ser inserida.
      expect(r.conversationId).toBe('conv-nova-1');
      expect(r.contactId).toBe('contato-1');
      expect(r.chatIdUsado).toBe(CHAT_LID);
    });
  }

  // Story 2.83, AC8 — as portas novas, uma a uma, com a conversa em que a mensagem
  // tem de entrar. (Substitui o teste de `marcarSucessao`, porta que deixou de existir.)
  it.each([
    ['lerSucessora', { [CHAT_LID]: 'conv-lid' }, 'conv-lid'],
    ['completarContato', { [CHAT_LID]: 'conv-lid' }, 'conv-lid'],
    ['alinharChave', { [CHAT_TEL]: 'conv-tel' }, 'conv-tel'],
    // Não deu para conferir ⇒ não aproveita e cria a conversa do evento.
    ['conversaSemChatProprio', { [CHAT_TEL]: 'conv-tel' }, 'conv-nova-1'],
  ] as Array<[keyof ConversationPorts, Record<string, string>, string]>)(
    '2.83 AC8: `%s` explodindo não perde a mensagem',
    async (porta, existentes, esperada) => {
      const cen = montar({
        explode: porta,
        alias: { phone: TELEFONE, status: 'resolved' },
        conversas: Object.fromEntries(
          Object.entries(existentes).map(([k, id]) => [k, { conversationId: id, contactId: 'contato-1' }])
        ),
      });

      const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

      expect(cen.chamadas).toContain(porta);
      expect(r.conversationId).toBe(esperada);
    }
  );

  it('2.83 AC8: `resolverAlias` explodindo segue como não resolvido', async () => {
    const cen = montar({ explode: 'resolverAlias' });

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r).toMatchObject({ conversationId: 'conv-nova-1', aliasResolvido: false, identidadeNaoConfirmada: true });
  });

  it('`garantirCard` explodindo preserva também a marcação de identidade', async () => {
    const { ports } = montar({ explode: 'garantirCard' });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-nova-1');
    // A conversa nasceu com a etiqueta no metadata; o resultado tem de dizer isso.
    expect(r.identidadeNaoConfirmada).toBe(true);
    // O card não saiu — e isso é aceitável: card a menos, mensagem nenhuma perdida.
    expect(r.dealId).toBeNull();
  });

  it('porta que explode ANTES da conversa existir devolve null — e aí é correto', async () => {
    // `resolverContato` roda antes da criação: não há conversa para preservar.
    const { ports } = montar({ explode: 'resolverContato' });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.conversationId).toBeNull();
  });

  it('corrida na criação: relê e segue com a conversa da vencedora', async () => {
    const cen = montar({ criarFalha: 'corrida' });
    // A vencedora gravou a conversa enquanto perdíamos a corrida.
    cen.conversas[CHAT_LID] = { conversationId: 'conv-da-vencedora', contactId: 'contato-1' };

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-da-vencedora');
    expect(r.reusouConversa).toBe(true);
    // Quem criou já marcou — marcar de novo duplicaria trabalho e ids.
    expect(cen.chamadas).not.toContain('marcarIdentidade');
  });

  it('falha ao criar conversa devolve conversationId null, sem lançar', async () => {
    const { ports } = montar({ criarFalha: 'erro' });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.conversationId).toBeNull();
  });

  it('contato irresolvível não impede a conversa (perder contato < perder mensagem)', async () => {
    const { ports, conversasCriadas } = montar({ contato: null });

    const r = await garantirIdentidadeDaConversa(ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-nova-1');
    expect(r.contactId).toBeNull();
    expect(conversasCriadas[0].contactId).toBeNull();
    // Sem contato não há card — e é assim que já era.
    expect(r.dealId).toBeNull();
  });
});

// =============================================================================
// Story 2.63 — o mesmo telefone com e sem o 9º dígito
// =============================================================================
// ⚠️ Telefones fictícios (o repositório é público).

const PFX = 'CANAL9';
const T13 = '+5511987654321';
const T12 = '+551187654321';
const CHAVE13 = `${PFX}-5511987654321`;
const CHAVE12 = `${PFX}-551187654321`;
const LID_9 = '123456789012345@lid';
const CHAVE_LID_9 = `${PFX}-${LID_9}`;

const evento = (chatId: string, phone: string | null, lid: string | null = null) => ({
  chatId,
  lid,
  contactName: 'Lead Fictício',
  contactPhone: phone,
});

describe('2.63 AC2 — conversa: exata primeiro, variante depois', () => {
  it('evento com 12 dígitos, conversa gravada com 13 ⇒ reusa a de 13', async () => {
    const cen = montar({ conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'contato-lp' } } });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE12, T12));

    expect(r.conversationId).toBe('conv-13');
    expect(r.contactId).toBe('contato-lp');
    expect(r.reusouConversa).toBe(true);
    expect(r.casouPelaVariante).toBe(true);
    expect(cen.conversasCriadas).toHaveLength(0);
    expect(cen.chamadas).not.toContain('resolverContato');
    // A exata foi procurada ANTES da variante.
    expect(cen.chavesProcuradas).toEqual([CHAVE12, CHAVE13]);
  });

  it('evento com 13 dígitos, conversa gravada com 12 ⇒ reusa a de 12', async () => {
    const cen = montar({ conversas: { [CHAVE12]: { conversationId: 'conv-12', contactId: 'contato-wa' } } });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE13, T13));

    expect(r.conversationId).toBe('conv-12');
    expect(r.casouPelaVariante).toBe(true);
    expect(cen.conversasCriadas).toHaveLength(0);
  });

  it('as duas existem ⇒ reusa a EXATA e nem procura a variante', async () => {
    const cen = montar({
      conversas: {
        [CHAVE13]: { conversationId: 'conv-13', contactId: 'c13' },
        [CHAVE12]: { conversationId: 'conv-12', contactId: 'c12' },
      },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE12, T12));

    expect(r.conversationId).toBe('conv-12');
    expect(r.casouPelaVariante).toBe(false);
    expect(cen.chavesProcuradas).toEqual([CHAVE12]);
    expect(cen.alinhamentos).toHaveLength(0);
  });

  // 📌 Reescrito pela 2.83 (D1): a 2.63 exigia `chaveNova` = chave do TELEFONE de 12
  // dígitos. O fornecedor usa a `@lid`, então é ela que a conversa recebe.
  it('@lid resolvido para telefone de 12, conversa de 13 ⇒ reusa a de 13 e passa à chave @lid', async () => {
    const cen = montar({
      alias: { phone: T12, status: 'resolved' },
      conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'contato-lp' } },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE_LID_9, null, LID_9));

    expect(r.conversationId).toBe('conv-13');
    expect(r.aliasResolvido).toBe(true);
    expect(r.casouPelaVariante).toBe(true);
    expect(cen.alinhamentos).toEqual([
      { conversationId: 'conv-13', chaveNova: CHAVE_LID_9, chaveAnterior: CHAVE13 },
    ]);
    expect(cen.conferidas).toEqual([{ conversationId: 'conv-13', chaveTelefone: CHAVE13, lid: LID_9 }]);
    expect(cen.chavesProcuradas).toEqual([CHAVE_LID_9, CHAVE12, CHAVE13]);
  });
});

describe('2.63 AC3 — casou pela variante ⇒ alinha a chave', () => {
  it('pede o alinhamento com a chave do EVENTO e guarda a anterior', async () => {
    const cen = montar({ conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'c' } } });

    await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE12, T12));

    expect(cen.alinhamentos).toEqual([{ conversationId: 'conv-13', chaveNova: CHAVE12, chaveAnterior: CHAVE13 }]);
    // Depois de alinhada, a próxima mensagem acha pela EXATA.
    expect(cen.conversas[CHAVE12]?.conversationId).toBe('conv-13');
  });

  it('chave ocupada ⇒ não troca, mas a conversa é reusada e a mensagem entra', async () => {
    const cen = montar({
      alinhamento: 'ocupada',
      conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'c' } },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE12, T12));

    expect(r.conversationId).toBe('conv-13');
    expect(cen.conversasCriadas).toHaveLength(0);
  });

  it('`alinharChave` explodindo PRESERVA a conversa achada pela variante', async () => {
    const cen = montar({
      explode: 'alinharChave',
      conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'c' } },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE12, T12));

    expect(r.conversationId).toBe('conv-13');
    expect(r.casouPelaVariante).toBe(true);
  });

  it('AC7: o reuso pela variante escreve log identificável, com telefone mascarado', async () => {
    const logs: string[] = [];
    const cen = montar({ conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'c' } } });
    cen.ports.log = (m) => logs.push(m);

    await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE12, T12));

    expect(logs).toContain('[GPTMaker] 9º dígito — conversa achada pela variante 5511*****4321');
  });
});

describe('2.63 AC6 — caminhos que NÃO mudam', () => {
  it('@lid NÃO resolvido: nenhuma variante, identidade continua não confirmada', async () => {
    const cen = montar({ alias: { phone: null, status: null } });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE_LID_9, null, LID_9));

    expect(cen.chavesProcuradas).toEqual([CHAVE_LID_9]);
    expect(r.casouPelaVariante).toBe(false);
    expect(r.identidadeNaoConfirmada).toBe(true);
    expect(cen.marcacoes).toHaveLength(1);
  });

  it('@lid não resolvido com telefone ao lado: a chave é de lid ⇒ não procura variante', async () => {
    const cen = montar({
      alias: { phone: null, status: null },
      conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'c' } },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE_LID_9, T12, LID_9));

    expect(r.conversationId).not.toBe('conv-13');
    expect(cen.chavesProcuradas).toEqual([CHAVE_LID_9]);
  });

  it('telefone fixo: só a busca exata', async () => {
    const cen = montar();

    await garantirIdentidadeDaConversa(cen.ports, evento(`${PFX}-551132215555`, '+551132215555'));

    expect(cen.chavesProcuradas).toEqual([`${PFX}-551132215555`]);
  });

  it('QA-1: 9 + 3 NÃO casa com o número de 12 com cara de fixo (outra pessoa)', async () => {
    const chave13 = `${PFX}-5511933456789`;
    const chaveFixo = `${PFX}-551133456789`;
    const cen = montar({ conversas: { [chaveFixo]: { conversationId: 'conv-do-fixo', contactId: 'outra-pessoa' } } });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(chave13, '+5511933456789'));

    expect(r.conversationId).toBe('conv-nova-1');
    expect(r.casouPelaVariante).toBe(false);
    expect(cen.chavesProcuradas).toEqual([chave13]);
  });

  it('número estrangeiro: só a busca exata', async () => {
    const cen = montar();

    await garantirIdentidadeDaConversa(cen.ports, evento(`${PFX}-14155552671`, '+14155552671'));

    expect(cen.chavesProcuradas).toEqual([`${PFX}-14155552671`]);
  });

  it('chave que não é do telefone do evento ⇒ não procura variante (não inventa casamento)', async () => {
    const cen = montar({ conversas: { [CHAVE13]: { conversationId: 'conv-13', contactId: 'c' } } });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(`${PFX}-5511900000000`, T12));

    expect(r.conversationId).toBe('conv-nova-1');
    expect(cen.chavesProcuradas).toEqual([`${PFX}-5511900000000`]);
  });

  it('"nunca lança": erro na busca da VARIANTE ⇒ segue pelo caminho de hoje (cria)', async () => {
    const cen = montar({ explodeNaChave: [CHAVE13] });

    const r = await garantirIdentidadeDaConversa(cen.ports, evento(CHAVE12, T12));

    expect(r.conversationId).toBe('conv-nova-1');
    expect(r.casouPelaVariante).toBe(false);
    expect(cen.conversasCriadas).toHaveLength(1);
    expect(cen.conversasCriadas[0].chatId).toBe(CHAVE12);
  });
});

// =============================================================================
// 2.63 AC4 + AC5 — sequência com o contato da LP (13) e a 1ª mensagem do
// WhatsApp (12). Peças REAIS: `resolveContactId` (contact.ts) e
// `encontrarCardAberto` (deal-guard.ts). O duplo do banco modela a função SQL
// `find_or_create_contact_por_variantes` (exato → variante → cria) com as
// próprias expressões regulares da migration — não com `nono-digito.ts`.
// =============================================================================

interface ContatoLinha {
  id: string;
  phone: string | null;
  deleted_at: string | null;
  merged_into_id: string | null;
}
interface DealLinha {
  id: string;
  contact_id: string;
  board_id: string;
  stage_id: string;
  organization_id: string;
  deleted_at: string | null;
  created_at: string;
}

const ORG_9 = 'org-ficticia';
const LEAD_NOVO_9 = '82d1a222-eeff-4627-baed-881908dbd702';

function bancoFake(contatos: ContatoLinha[], deals: DealLinha[]) {
  let seq = 0;
  const vivo = (c: ContatoLinha, phone: string) =>
    c.phone === phone && c.deleted_at === null && c.merged_into_id === null;

  /** Modelo da função SQL da migration 20261103140000. */
  const rpcClient: ContactResolverClient = {
    async rpc(fn, args) {
      if (fn !== 'find_or_create_contact_por_variantes') {
        return { data: null, error: { message: `função desconhecida: ${fn}` } };
      }
      const phone = (args.p_phone as string | null) ?? null;
      if (!phone) {
        const id = `contato-novo-${++seq}`;
        contatos.push({ id, phone: null, deleted_at: null, merged_into_id: null });
        return { data: [{ contact_id: id, casou_por: 'criado', telefone_casado: null }], error: null };
      }
      let variante: string | null = null;
      const m13 = phone.match(/^\+55(\d{2})9(\d{8})$/);
      const m12 = phone.match(/^\+55(\d{2})([6-9]\d{7})$/);
      if (m13) variante = `+55${m13[1]}${m13[2]}`;
      else if (m12) variante = `+55${m12[1]}9${m12[2]}`;

      const exato = contatos.find((c) => vivo(c, phone));
      if (exato) return { data: [{ contact_id: exato.id, casou_por: 'exato', telefone_casado: phone }], error: null };
      if (variante) {
        const pelaVariante = contatos.find((c) => vivo(c, variante!));
        if (pelaVariante) {
          return {
            data: [{ contact_id: pelaVariante.id, casou_por: 'variante', telefone_casado: variante }],
            error: null,
          };
        }
      }
      const id = `contato-novo-${++seq}`;
      contatos.push({ id, phone, deleted_at: null, merged_into_id: null });
      return { data: [{ contact_id: id, casou_por: 'criado', telefone_casado: phone }], error: null };
    },
    from() {
      throw new Error('insert direto não deveria acontecer neste teste');
    },
  };

  const dealClient = {
    from() {
      return {
        select() {
          const eqs: Array<[string, unknown]> = [];
          const nulos: string[] = [];
          const q = {
            eq(c: string, v: unknown) {
              eqs.push([c, v]);
              return q;
            },
            is(c: string) {
              nulos.push(c);
              return q;
            },
            order() {
              return q;
            },
            async limit(n: number) {
              const r = deals
                .filter((d) => eqs.every(([c, v]) => (d as unknown as Record<string, unknown>)[c] === v))
                .filter((d) => nulos.every((c) => (d as unknown as Record<string, unknown>)[c] === null))
                .slice(0, n);
              return { data: r.map((d) => ({ id: d.id, stage_id: d.stage_id })), error: null };
            },
          };
          return q;
        },
        update() {
          throw new Error('não usado');
        },
      };
    },
  } as unknown as DealGuardClient;

  return { rpcClient, dealClient, contatos, deals };
}

function portasDeSequencia(banco: ReturnType<typeof bancoFake>, logs: string[]) {
  const conversas: Record<string, ConversaEncontrada> = {};
  const criadas: Array<{ chatId: string; contactId: string | null }> = [];
  const ports: ConversationPorts = {
    log: (m) => logs.push(m),
    async resolverAlias() {
      return { phone: null, status: null };
    },
    async acharConversa(chatId) {
      return conversas[chatId] ?? null;
    },
    async alinharChave() {
      return 'alinhada';
    },
    async resolverContato(input) {
      const r = await resolveContactId(
        banco.rpcClient,
        { organizationId: ORG_9, phone: input.phone, name: input.nome ?? '' },
        (m) => logs.push(m)
      );
      return r.contactId;
    },
    async criarConversa(input) {
      const id = `conv-${criadas.length + 1}`;
      criadas.push({ chatId: input.chatId, contactId: input.contactId });
      conversas[input.chatId] = { conversationId: id, contactId: input.contactId };
      return { conversationId: id };
    },
    async regraDeEntrada() {
      return { boardId: BOARD, stageId: LEAD_NOVO_9 };
    },
    async garantirCard(input) {
      const guarda = await encontrarCardAberto(banco.dealClient, {
        organizationId: ORG_9,
        contactId: input.contactId,
        boardId: input.boardId,
      });
      if (guarda.temCardAberto) return guarda.dealId;
      const id = `deal-novo-${banco.deals.length + 1}`;
      banco.deals.push({
        id,
        contact_id: input.contactId,
        board_id: input.boardId,
        stage_id: input.stageId ?? LEAD_NOVO_9,
        organization_id: ORG_9,
        deleted_at: null,
        created_at: '2026-11-03T00:00:00Z',
      });
      return id;
    },
    async marcarIdentidade() {},
    async lerSucessora() {
      return null;
    },
    async conversaSemChatProprio() {
      return false;
    },
    async completarContato() {},
    async vincularContato() {
      return false;
    },
  };
  return { ports, criadas };
}

describe('2.63 AC4/AC5 — contato e card: o reuso pela variante leva a guarda junto', () => {
  it('contato da LP (13) com card em "Lead novo" + 1ª mensagem do WhatsApp (12) ⇒ 0 contatos e 0 cards novos', async () => {
    const banco = bancoFake(
      [{ id: 'contato-lp', phone: T13, deleted_at: null, merged_into_id: null }],
      [
        {
          id: 'deal-lp',
          contact_id: 'contato-lp',
          board_id: BOARD,
          stage_id: LEAD_NOVO_9,
          organization_id: ORG_9,
          deleted_at: null,
          created_at: '2026-11-01T00:00:00Z',
        },
      ]
    );
    const logs: string[] = [];
    const { ports, criadas } = portasDeSequencia(banco, logs);

    const r = await garantirIdentidadeDaConversa(ports, evento(CHAVE12, T12));

    // Conversa NOVA (não havia nenhuma), ligada ao contato da LP.
    expect(criadas).toEqual([{ chatId: CHAVE12, contactId: 'contato-lp' }]);
    expect(r.contactId).toBe('contato-lp');
    // 0 contatos novos; o telefone do contato existente NÃO foi alterado.
    expect(banco.contatos).toEqual([{ id: 'contato-lp', phone: T13, deleted_at: null, merged_into_id: null }]);
    // 0 cards novos; o card continua na mesma etapa.
    expect(r.dealId).toBe('deal-lp');
    expect(banco.deals).toHaveLength(1);
    expect(banco.deals[0].stage_id).toBe(LEAD_NOVO_9);
    // AC7 — o reuso do contato também deixa rastro, mascarado.
    expect(logs).toContain(
      '[GPTMaker] 9º dígito — contato achado pela variante 5511*****4321 (evento com 5511****4321)'
    );
  });

  it('o inverso: contato do WhatsApp (12) + evento com 13 ⇒ reusa o de 12', async () => {
    const banco = bancoFake([{ id: 'contato-wa', phone: T12, deleted_at: null, merged_into_id: null }], []);
    const { ports } = portasDeSequencia(banco, []);

    const r = await garantirIdentidadeDaConversa(ports, evento(CHAVE13, T13));

    expect(r.contactId).toBe('contato-wa');
    expect(banco.contatos).toHaveLength(1);
  });

  it('nenhuma forma existe ⇒ 1 contato novo, com o telefone COMO VEIO', async () => {
    const banco = bancoFake([], []);
    const { ports } = portasDeSequencia(banco, []);

    const r = await garantirIdentidadeDaConversa(ports, evento(CHAVE12, T12));

    expect(banco.contatos).toHaveLength(1);
    expect(banco.contatos[0].phone).toBe(T12);
    expect(r.contactId).toBe(banco.contatos[0].id);
    expect(banco.deals).toHaveLength(1);
  });

  it('contato da variante MESCLADO não é reusado ⇒ cria (mesmos filtros de hoje)', async () => {
    const banco = bancoFake(
      [{ id: 'contato-morto', phone: T13, deleted_at: null, merged_into_id: 'outro' }],
      []
    );
    const { ports } = portasDeSequencia(banco, []);

    const r = await garantirIdentidadeDaConversa(ports, evento(CHAVE12, T12));

    expect(r.contactId).not.toBe('contato-morto');
    expect(banco.contatos).toHaveLength(2);
  });
});

// =============================================================================
// Story 2.73 — chave `public-api-…`: nenhuma porta é chamada
// =============================================================================
//
// A nota gravada pela API pública da IA do WhatsApp (`add-message`) voltava com
// a chave `public-api-{workspace}-{canal}-{telefone}` e criava contato + conversa
// + card falsos em "Lead novo" (160 em 10/11). Na variante `@lid`, ainda gravava
// um apelido `api-…@lid` (8 apagados na limpeza). Estrutura medida no banco;
// telefones e lids fictícios.

const WS_273 = '3E12E22DF12D30FBB326262F356E288B';
const CANAL_273 = '3E14B10711E1C0FE16B42EC236EAE1D6';
const TEL_273 = '5511900001486'; // fictício
const LID_273 = '150439900001486@lid'; // fictício
const PUBLIC_TEL_273 = `public-api-${WS_273}-${CANAL_273}-${TEL_273}`;
const PUBLIC_LID_273 = `public-api-${WS_273}-${CANAL_273}-${LID_273}`;
const REAL_TEL_273 = `${CANAL_273}-${TEL_273}`;

/** O que o parser de hoje produz para cada variante (ver `parser.ts`). */
const EVENTOS_PUBLIC_API: Array<{ nome: string; evento: Parameters<typeof garantirIdentidadeDaConversa>[1] }> = [
  {
    nome: 'chave de telefone, sem nome e sem telefone (o caso medido)',
    evento: { chatId: PUBLIC_TEL_273, lid: null, contactName: null, contactPhone: null },
  },
  {
    nome: 'chave de telefone COM nome e telefone no evento',
    evento: { chatId: PUBLIC_TEL_273, lid: null, contactName: 'Cliente Fictício', contactPhone: `+${TEL_273}` },
  },
  {
    // `recipientFromContextId` corta no 1º hífen ⇒ o lid vira `api-…@lid`.
    nome: 'variante @lid (lid = "api-…@lid", como o parser extrai)',
    evento: {
      chatId: PUBLIC_LID_273,
      lid: `api-${WS_273}-${CANAL_273}-${LID_273}`,
      contactName: null,
      contactPhone: null,
    },
  },
  {
    nome: 'variante @lid COM telefone no evento',
    evento: {
      chatId: PUBLIC_LID_273,
      lid: `api-${WS_273}-${CANAL_273}-${LID_273}`,
      contactName: null,
      contactPhone: `+${TEL_273}`,
    },
  },
  {
    nome: 'malformada (AC6): "public-api-"',
    evento: { chatId: 'public-api-', lid: null, contactName: null, contactPhone: null },
  },
  {
    nome: 'malformada (AC6): "public-api-ABC"',
    evento: { chatId: 'public-api-ABC', lid: null, contactName: null, contactPhone: null },
  },
];

describe('2.73 AC2 — chave public-api-… nunca cria contato, conversa, card nem apelido', () => {
  for (const caso of EVENTOS_PUBLIC_API) {
    it(caso.nome, async () => {
      const m = montar({ alias: { phone: `+${TEL_273}`, status: 'resolved' } });
      const logs: string[] = [];
      m.ports.log = (msg) => logs.push(msg);

      const r = await garantirIdentidadeDaConversa(m.ports, caso.evento);

      // 🔴 Nenhuma porta: nem busca, nem alias, nem contato, nem conversa, nem card.
      expect(m.chamadas).toEqual([]);
      expect(m.conversasCriadas).toEqual([]);
      expect(m.cardsPedidos).toEqual([]);
      expect(m.marcacoes).toEqual([]);
      expect(m.completados).toEqual([]);
      expect(m.chavesProcuradas).toEqual([]);

      expect(r.ignoradoPorChavePublicApi).toBe(true);
      expect(r.conversationId).toBeNull();
      expect(r.contactId).toBeNull();
      expect(r.dealId).toBeNull();
      expect(r.reusouConversa).toBe(false);
      expect(r.chatIdUsado).toBe(caso.evento.chatId);

      // AC4 — o rastro sai no log, com telefone mascarado.
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/^\[GPTMaker\] public-api — evento ignorado/);
      expect(logs[0]).not.toContain(TEL_273);
      expect(logs[0]).not.toContain('150439900001486');
    });
  }

  it('o log da chave completa aponta a conversa real com os 4 últimos dígitos', async () => {
    const m = montar();
    const logs: string[] = [];
    m.ports.log = (msg) => logs.push(msg);

    await garantirIdentidadeDaConversa(m.ports, EVENTOS_PUBLIC_API[0].evento);

    expect(logs).toEqual([
      `[GPTMaker] public-api — evento ignorado (conversa real ${CANAL_273}-…1486)`,
    ]);
  });
});

describe('2.73 AC3 — também não toca a conversa real', () => {
  it('conversa {canal}-{telefone} existe ⇒ não é procurada nem devolvida', async () => {
    const m = montar({
      conversas: { [REAL_TEL_273]: { conversationId: 'conv-real', contactId: 'contato-real' } },
    });

    const r = await garantirIdentidadeDaConversa(m.ports, EVENTOS_PUBLIC_API[1].evento);

    // Sem conversa devolvida, o chamador não insere mensagem, não muda prévia e
    // não move card.
    expect(r.conversationId).toBeNull();
    expect(r.ignoradoPorChavePublicApi).toBe(true);
    expect(m.chavesProcuradas).toEqual([]);
    expect(m.conversas[REAL_TEL_273]).toEqual({ conversationId: 'conv-real', contactId: 'contato-real' });
    expect(m.alinhamentos).toEqual([]);
  });
});

describe('2.73 AC5 — o fluxo normal não muda', () => {
  it('chave {canal}-{telefone} nova ⇒ cria contato, conversa e card como hoje', async () => {
    const m = montar();

    const r = await garantirIdentidadeDaConversa(m.ports, {
      chatId: REAL_TEL_273,
      lid: null,
      contactName: 'Cliente Fictício',
      contactPhone: `+${TEL_273}`,
    });

    expect(r.ignoradoPorChavePublicApi).toBe(false);
    expect(r.conversationId).toBe('conv-nova-1');
    expect(r.dealId).toBe('deal-1');
    expect(m.conversasCriadas).toHaveLength(1);
    expect(m.conversasCriadas[0]).toMatchObject({ chatId: REAL_TEL_273, phone: `+${TEL_273}` });
    expect(m.cardsPedidos).toHaveLength(1);
    expect(m.cardsPedidos[0]).toMatchObject({ titulo: 'Cliente Fictício' });
  });

  it('chave {canal}-{n}@lid sem alias ⇒ cria conversa e card e marca identidade como hoje', async () => {
    const m = montar();

    const r = await garantirIdentidadeDaConversa(m.ports, {
      chatId: `${CANAL_273}-${LID_273}`,
      lid: LID_273,
      contactName: null,
      contactPhone: null,
    });

    expect(r.ignoradoPorChavePublicApi).toBe(false);
    expect(r.conversationId).toBe('conv-nova-1');
    expect(r.identidadeNaoConfirmada).toBe(true);
    expect(m.chamadas[0]).toBe('resolverAlias');
    expect(m.marcacoes).toHaveLength(1);
    expect(m.marcacoes[0]).toMatchObject({ alias: LID_273, motivo: MOTIVO_SEM_TELEFONE });
  });

  it('busca pela variante do 9º dígito continua igual (12 no evento, 13 gravada)', async () => {
    const chave13 = `${CANAL_273}-5511987651486`;
    const chave12 = `${CANAL_273}-551187651486`;
    const m = montar({ conversas: { [chave13]: { conversationId: 'conv-13', contactId: 'c-13' } } });

    const r = await garantirIdentidadeDaConversa(m.ports, {
      chatId: chave12,
      lid: null,
      contactName: null,
      contactPhone: '+551187651486',
    });

    expect(r.ignoradoPorChavePublicApi).toBe(false);
    expect(r.conversationId).toBe('conv-13');
    expect(r.casouPelaVariante).toBe(true);
    expect(m.chavesProcuradas).toEqual([chave12, chave13]);
  });
});

// =============================================================================
// Story 2.83 — telefone no mesmo card, título e chave
// =============================================================================

describe('2.83 AC1 — título sem código', () => {
  it('sem nome e sem telefone ⇒ texto neutro no card e nada que pareça nome na conversa', async () => {
    const cen = montar();

    await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(cen.cardsPedidos[0].titulo).toBe(CONTATO_SEM_NOME);
    expect(cen.conversasCriadas[0]).toMatchObject({ chatId: CHAT_LID, nome: null, phone: null });
  });

  it('com telefone do apelido ⇒ o telefone; com nome ⇒ o nome', async () => {
    const tel = montar({ alias: { phone: TELEFONE, status: 'resolved' } });
    await garantirIdentidadeDaConversa(tel.ports, EVENTO_LID);
    expect(tel.cardsPedidos[0].titulo).toBe(TELEFONE);

    const nome = montar();
    await garantirIdentidadeDaConversa(nome.ports, { ...EVENTO_LID, contactName: 'Lead A' });
    expect(nome.cardsPedidos[0].titulo).toBe('Lead A');
  });
});

describe('2.83 AC4 e AC2 — conversa existente completa o próprio contato', () => {
  const conversas = { [CHAT_LID]: { conversationId: 'conv-lid', contactId: 'contato-lid' } };

  it('telefone novo ⇒ mesmos ids, nada criado', async () => {
    const cen = montar({ conversas, alias: { phone: TELEFONE, status: 'resolved' } });

    const r = await garantirIdentidadeDaConversa(cen.ports, { ...EVENTO_LID, contactPhone: TELEFONE });

    expect(r).toMatchObject({ conversationId: 'conv-lid', contactId: 'contato-lid', dealId: null });
    expect(cen.completados).toEqual([
      { contactId: 'contato-lid', telefone: TELEFONE, nome: null, conversaLid: true },
    ]);
    for (const p of ['resolverContato', 'criarConversa', 'garantirCard', 'alinharChave']) {
      expect(cen.chamadas).not.toContain(p);
    }
  });

  it('nome que chega depois também vai, inclusive em conversa com chave de telefone', async () => {
    const cen = montar({ conversas: { [CHAT_TEL]: { conversationId: 'conv-tel', contactId: 'c' } } });

    await garantirIdentidadeDaConversa(cen.ports, EVENTO_TELEFONE);

    expect(cen.completados).toEqual([
      { contactId: 'c', telefone: null, nome: EVENTO_TELEFONE.contactName, conversaLid: false },
    ]);
  });

  it('nada a completar ⇒ não chama a porta', async () => {
    const semDado = montar({ conversas });
    await garantirIdentidadeDaConversa(semDado.ports, EVENTO_LID);
    expect(semDado.completados).toEqual([]);
  });
});

describe('2.83 Q3 — conversa @lid que existia sem contato', () => {
  const conversas = { [CHAT_LID]: { conversationId: 'conv-lid', contactId: null } };
  const alias = { phone: TELEFONE, status: 'resolved' as const };

  it('telefone chega ⇒ contato e card pelo caminho normal, na mesma conversa', async () => {
    const cen = montar({ conversas, alias });

    const r = await garantirIdentidadeDaConversa(cen.ports, { ...EVENTO_LID, contactName: 'Lead A' });

    expect(r).toMatchObject({ conversationId: 'conv-lid', contactId: 'contato-1', dealId: 'deal-1' });
    expect(cen.chamadas).toContain(`contato:phone=${TELEFONE}`);
    expect(cen.vinculos).toEqual([{ conversationId: 'conv-lid', contactId: 'contato-1' }]);
    expect(cen.cardsPedidos).toEqual([
      expect.objectContaining({ contactId: 'contato-1', conversationId: 'conv-lid', titulo: 'Lead A' }),
    ]);
    expect(cen.conversasCriadas).toEqual([]);
  });

  it.each([
    ['outra entrega ligou antes', { vinculou: false }],
    ['o contato não foi resolvido', { contato: null }],
  ])('%s ⇒ nenhum card, e a conversa segue', async (_n, o) => {
    const cen = montar({ conversas, alias, ...o });
    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);
    expect(r).toMatchObject({ conversationId: 'conv-lid', contactId: null, dealId: null });
    expect(cen.cardsPedidos).toEqual([]);
  });

  it('sem telefone confiável ⇒ continua sem contato, mesmo com nome', async () => {
    const cen = montar({ conversas, alias: { phone: TELEFONE, status: 'ambiguous' } });
    await garantirIdentidadeDaConversa(cen.ports, { ...EVENTO_LID, contactName: 'Lead A' });
    expect(cen.chamadas).toEqual(['resolverAlias', 'acharConversa']);
  });

  it.each(['resolverContato', 'vincularContato', 'regraDeEntrada', 'garantirCard'] as const)(
    '`%s` explodindo ⇒ a mensagem entra na conversa',
    async (explode) => {
      const cen = montar({ conversas, alias, explode });
      const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);
      expect(cen.chamadas).toContain(explode);
      expect(r.conversationId).toBe('conv-lid');
    }
  );
});

describe('2.83 AC3 e AC6 — conversa do telefone com chat próprio não é tocada', () => {
  it('cria a conversa @lid no contato do telefone', async () => {
    const cen = montar({
      alias: { phone: TELEFONE, status: 'resolved' },
      semChatProprio: false,
      conversas: { [CHAT_TEL]: { conversationId: 'conv-tel', contactId: 'contato-1' } },
    });

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r).toMatchObject({ conversationId: 'conv-nova-1', contactId: 'contato-1', dealId: 'deal-1' });
    expect(cen.alinhamentos).toEqual([]);
    expect(cen.conversas[CHAT_TEL].conversationId).toBe('conv-tel');
    expect(cen.conversasCriadas[0].chatId).toBe(CHAT_LID);
  });

  it('chave @lid ocupada por outra entrega ⇒ usa a conversa que ficou com ela', async () => {
    const cen = montar({
      alias: { phone: TELEFONE, status: 'resolved' },
      alinhamento: 'ocupada',
      conversas: { [CHAT_TEL]: { conversationId: 'conv-tel', contactId: 'contato-1' } },
    });
    const alinhar = cen.ports.alinharChave;
    cen.ports.alinharChave = async (i) => {
      cen.conversas[CHAT_LID] = { conversationId: 'conv-da-outra', contactId: 'contato-1' };
      return alinhar(i);
    };

    const r = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(r.conversationId).toBe('conv-da-outra');
  });
});

describe('2.83 AC7 — só `resolved` dá telefone', () => {
  it.each(['ambiguous', 'unresolved'] as const)(
    'apelido %s, mesmo com telefone na linha e no evento ⇒ nenhum telefone, nenhuma troca de chave',
    async (status) => {
      const cen = montar({
        alias: { phone: TELEFONE, status },
        conversas: { [CHAT_TEL]: { conversationId: 'conv-tel', contactId: 'c' } },
      });

      await garantirIdentidadeDaConversa(cen.ports, { ...EVENTO_LID, contactPhone: TELEFONE });

      expect(cen.chamadas).toContain('contato:phone=null');
      expect(cen.conversasCriadas[0]).toMatchObject({ chatId: CHAT_LID, phone: null });
      expect(cen.chavesProcuradas).toEqual([CHAT_LID]);
      expect(cen.alinhamentos).toEqual([]);
    }
  );
});

describe('2.83 AC9 — repetição e simultaneidade', () => {
  it('o mesmo evento duas vezes ⇒ uma conversa e um card', async () => {
    const cen = montar({ alias: { phone: TELEFONE, status: 'resolved' } });

    const a = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);
    const b = await garantirIdentidadeDaConversa(cen.ports, EVENTO_LID);

    expect(b.conversationId).toBe(a.conversationId);
    expect(cen.conversasCriadas).toHaveLength(1);
    expect(cen.cardsPedidos).toHaveLength(1);
  });

  it('dois eventos ao mesmo tempo ⇒ a perdedora usa a conversa da vencedora e não cria card', async () => {
    const cen = montar();
    // A chave única do banco: o segundo INSERT da mesma chave perde.
    const criar = cen.ports.criarConversa;
    cen.ports.criarConversa = async (i) => {
      if (cen.conversas[i.chatId]) return { corrida: true as const };
      return criar(i);
    };

    const [a, b] = await Promise.all([
      garantirIdentidadeDaConversa(cen.ports, EVENTO_LID),
      garantirIdentidadeDaConversa(cen.ports, EVENTO_LID),
    ]);

    expect(a.conversationId).toBe('conv-nova-1');
    expect(b.conversationId).toBe('conv-nova-1');
    expect(cen.cardsPedidos).toHaveLength(1);
  });
});
