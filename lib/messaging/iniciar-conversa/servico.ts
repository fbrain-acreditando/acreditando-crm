/**
 * @fileoverview Iniciar conversa no WhatsApp a partir do card — story 2.52.
 *
 * Desenho (AC4, decidido na v3/v4.1):
 * 1. **Pré-grava** a conversa ANTES do disparo, com as mesmas colunas que o webhook
 *    grava (`ensureConversation`/`criarConversa`, `messaging-webhook-gptmaker/index.ts`).
 *    O eco do envio acha a conversa pela chave (ou pela variante da 2.63) e nunca cria
 *    contato nem card.
 * 2. Áudio sobe DEPOIS do INSERT, no caminho de `media/upload` (V16).
 * 3. Falha no disparo ⇒ desfaz a própria pré-gravação (DELETE ⇒ senão marca
 *    `inicio_falhou` ⇒ senão registra `erro_sem_desfazer`) e apaga o arquivo.
 * 4. A mensagem enviada **não** é gravada aqui: ela chega pelo eco (Dev Notes 2.53).
 * 5. Depois do sucesso, `confirmarHumano` passa a conversa para a Fernanda
 *    (`startHuman` + leitura do `humanTalk`) com prazo pelo relógio (AC4.5).
 *
 * Toda leitura/escrita é com service role e **sempre** filtra `organization_id`
 * (a rota já validou usuário e organização).
 *
 * @module lib/messaging/iniciar-conversa/servico
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { SendMessageParams, SendMessageResult } from '@/lib/messaging/types';
import { ehConversaAposentada } from '@/lib/messaging/conversa-sem-telefone';
import {
  chavesDaConversa,
  mascararDigitos,
  mascararTelefone,
  normalizarTelefoneWhatsApp,
  numeroComNonoDigito,
} from './telefone';
import {
  ACAO_ASSUMIR,
  ACAO_HUMANO,
  ACAO_INICIAR,
  LIMITE_DIARIO,
  TEXTO_LIMITE_ATINGIDO,
  TEXTO_SEM_WHATSAPP,
  ehRecusaDoWhatsApp,
  inicioDoDiaEmSaoPaulo,
  motivoResumido,
  tentarAteConfirmar,
  type ConteudoDaPrimeiraMensagem,
} from './regras';
import { agoraMs, esperar } from './relogio';

// =============================================================================
// Tipos
// =============================================================================

/** O que a rota precisa do provider (o `GptMakerWhatsAppProvider` cumpre). */
export interface ProvedorDeInicio {
  sendMessage(params: SendMessageParams): Promise<SendMessageResult>;
  startHuman(chatId: string): Promise<{ success: boolean; error?: string }>;
  lerChatHumano(telefone: string, chatId: string): Promise<{ achou: boolean; humanTalk: boolean }>;
}

export interface CanalDoInicio {
  id: string;
  organization_id: string;
  business_unit_id: string;
  provider: string;
  channel_type: string;
  external_identifier: string | null;
  credentials: Record<string, unknown> | null;
}

export type CriarProvedor = (canal: CanalDoInicio) => Promise<ProvedorDeInicio>;

type Metadata = Record<string, unknown>;

export interface RespostaDoServico {
  status: number;
  corpo: Record<string, unknown>;
}

export const BUCKET_DE_MIDIA = 'messaging-media';

// =============================================================================
// Registro (AC7) e teto (AC3)
// =============================================================================

interface Registro {
  acao: string;
  orgId: string;
  userId: string;
  conversationId?: string | null;
  resultado: string;
  severidade?: 'info' | 'warning' | 'error';
  detalhes?: Record<string, unknown>;
}

/** Grava em `audit_logs`. Nunca lança: o registro não pode derrubar o envio. */
export async function registrar(db: SupabaseClient, r: Registro): Promise<void> {
  try {
    const { error } = await db.from('audit_logs').insert({
      user_id: r.userId,
      organization_id: r.orgId,
      action: r.acao,
      resource_type: 'messaging_conversation',
      resource_id: r.conversationId ?? null,
      severity: r.severidade ?? 'info',
      details: { resultado: r.resultado, ...(r.detalhes ?? {}) },
      created_at: new Date(agoraMs()).toISOString(),
    });
    if (error) console.error('[iniciar-conversa] falha ao gravar audit_logs:', error.message);
  } catch (e) {
    console.error('[iniciar-conversa] falha ao gravar audit_logs:', e instanceof Error ? e.message : e);
  }
}

/**
 * Conversas iniciadas pelo CRM hoje (dia de Brasília) pela organização — QA 2.52,
 * achados 1 e 2.
 *
 * Conta as CONVERSAS pré-gravadas (`iniciada_pelo_crm` e `iniciada_em` de hoje),
 * não o registro de sucesso em `audit_logs`: a pré-gravação é a RESERVA da vaga.
 * Falha ao gravar o registro não libera o teto, e uma conversa em disparo (até
 * 15 s) já ocupa a vaga. Saem da conta só as desfeitas: apagadas, ou marcadas
 * `inicio_falhou` (o reaproveitamento remove a marca e ela volta a contar).
 *
 * `iniciada_em` é sempre ISO UTC (`toISOString`) ⇒ a comparação de texto com o
 * início do dia, também em ISO UTC, é cronológica.
 */
export async function contarIniciadasHoje(db: SupabaseClient, orgId: string): Promise<number> {
  const desde = inicioDoDiaEmSaoPaulo(new Date(agoraMs()));
  const { count, error } = await db
    .from('messaging_conversations')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', orgId)
    .eq('metadata->>iniciada_pelo_crm', 'true')
    .gte('metadata->>iniciada_em', desde)
    .is('metadata->inicio_falhou', null);
  if (error) throw new Error(`Falha ao contar conversas iniciadas hoje: ${error.message}`);
  return count ?? 0;
}

/**
 * Story 2.77 (QA LOW-4) — o corpo do erro do fornecedor para o registro: telefone
 * também FORMATADO (`+55 11 98765-4321`) vira máscara, e só os primeiros 120
 * caracteres ficam (o código e o início da mensagem bastam para diagnosticar).
 */
export function erroBrutoParaRegistro(erro: string): string {
  const semTelefone = erro.replace(/\+?\d[\d\s().-]{8,}\d/g, (trecho) => {
    const digitos = trecho.replace(/\D/g, '');
    return digitos.length >= 10 ? mascararTelefone(digitos) : trecho;
  });
  return mascararDigitos(semTelefone).slice(0, 120);
}

// =============================================================================
// Peças
// =============================================================================

async function contarMensagens(db: SupabaseClient, conversationId: string): Promise<number | null> {
  const { count, error } = await db
    .from('messaging_messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId);
  if (error) return null;
  return count ?? 0;
}

/**
 * O canal WhatsApp conectado da organização. Com um só (produção hoje), é ele. Com
 * mais de um, desempata pela regra de entrada de leads do quadro do card; sem
 * desempate, não escolhe (o navegador nunca escolhe o canal).
 */
async function escolherCanal(
  db: SupabaseClient,
  orgId: string,
  boardId: string | null
): Promise<CanalDoInicio | null | 'ambiguo'> {
  const { data, error } = await db
    .from('messaging_channels')
    .select('id, organization_id, business_unit_id, provider, channel_type, external_identifier, credentials, status')
    .eq('organization_id', orgId)
    .eq('provider', 'gptmaker')
    .eq('channel_type', 'whatsapp')
    .eq('status', 'connected')
    .is('deleted_at', null);
  if (error) throw new Error(`Falha ao ler canais: ${error.message}`);
  const canais = (data ?? []) as CanalDoInicio[];
  if (canais.length === 0) return null;
  if (canais.length === 1) return canais[0];
  if (!boardId) return 'ambiguo';

  const { data: regras } = await db
    .from('lead_routing_rules')
    .select('channel_id')
    .eq('organization_id', orgId)
    .eq('board_id', boardId)
    .eq('enabled', true);
  const ids = new Set(((regras ?? []) as Array<{ channel_id: string }>).map((r) => r.channel_id));
  const doQuadro = canais.filter((c) => ids.has(c.id));
  return doQuadro.length === 1 ? doQuadro[0] : 'ambiguo';
}

/**
 * A linha da conversa pré-gravada — as MESMAS colunas do `criarConversa` do webhook
 * (C1 do @po), mais o marcador de origem e a atribuição (v4.1).
 */
export function montarLinhaDaConversa(p: {
  orgId: string;
  canal: CanalDoInicio;
  chave: string;
  digitos: string;
  contato: { id: string; name: string | null };
  userId: string;
  iniciadaEm: string;
}): Record<string, unknown> {
  const telefone = `+${p.digitos}`;
  return {
    organization_id: p.orgId,
    channel_id: p.canal.id,
    // ⚠️ Do CANAL, nunca do quadro: é a coluna da RLS de leitura para quem não é admin.
    business_unit_id: p.canal.business_unit_id,
    external_contact_id: p.chave,
    external_contact_name: p.contato.name || telefone,
    contact_id: p.contato.id,
    status: 'open',
    priority: 'normal',
    assigned_user_id: p.userId,
    assigned_at: p.iniciadaEm,
    metadata: {
      gptmaker_chat_id: p.chave,
      // Mesmo formato do webhook (`normalizePhone` do parser): `+` e dígitos.
      gptmaker_phone: telefone,
      source: 'gptmaker',
      ai_paused: true,
      iniciada_pelo_crm: true,
      iniciada_por: p.userId,
      iniciada_em: p.iniciadaEm,
      humano_pedido: true,
    },
  };
}

function ehDuplicada(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return err.code === '23505' || /duplicate/i.test(err.message ?? '');
}

type Desfeito = 'apagada' | 'marcada' | 'erro_sem_desfazer' | 'mensagem_saiu';

/**
 * AC4.3 — desfaz a pré-gravação da própria rota.
 *
 * QA 2.52, achado 3 — o DELETE é condicionado NO PRÓPRIO COMANDO a
 * `message_count = 0`. O contador é mantido pelo trigger de `messaging_messages`
 * (`20260403120000_fix_reaction_message_trigger.sql`), na MESMA transação do
 * INSERT da mensagem: se o eco chegar entre a contagem e o DELETE, o Postgres
 * reavalia a linha travada, vê `message_count = 1` e não apaga (o CASCADE não leva
 * a mensagem). Sem RPC e sem migration.
 * ⚠️ Limitação: reação não incrementa o contador; um eco que fosse só reação não
 * protegeria — não acontece numa conversa recém-criada (o 1º eco é a mensagem).
 * Apagou 0 linhas ⇒ reconta: há mensagem ⇒ a conversa é real; não há ⇒ marca.
 */
async function desfazer(
  db: SupabaseClient,
  orgId: string,
  conversationId: string,
  metadataGravado: Metadata,
  caminhoDoAudio: string | null
): Promise<Desfeito> {
  const mensagens = await contarMensagens(db, conversationId);

  // O eco chegou apesar do erro: a mensagem saiu, a conversa é real.
  if (mensagens !== null && mensagens > 0) return 'mensagem_saiu';

  let resultado: Desfeito;
  const apagou =
    mensagens === 0
      ? await db
          .from('messaging_conversations')
          .delete()
          .eq('id', conversationId)
          .eq('organization_id', orgId)
          .eq('message_count', 0)
          .select('id')
      : { data: null, error: { message: 'contagem de mensagens indisponível' } };

  if (!apagou.error && (apagou.data?.length ?? 0) === 0) {
    // Nada apagado: o eco chegou no meio? Reconta antes de mexer em qualquer coisa.
    const depois = await contarMensagens(db, conversationId);
    if (depois !== null && depois > 0) return 'mensagem_saiu';
  }

  if (!apagou.error && (apagou.data?.length ?? 0) > 0) {
    resultado = 'apagada';
  } else {
    const { error } = await db
      .from('messaging_conversations')
      .update({
        metadata: {
          ...metadataGravado,
          inicio_falhou: true,
          inicio_falhou_em: new Date(agoraMs()).toISOString(),
        },
      })
      .eq('id', conversationId)
      .eq('organization_id', orgId);
    resultado = error ? 'erro_sem_desfazer' : 'marcada';
  }

  if (caminhoDoAudio) {
    const { error } = await db.storage.from(BUCKET_DE_MIDIA).remove([caminhoDoAudio]);
    if (error) console.error('[iniciar-conversa] falha ao apagar o áudio:', error.message);
  }
  return resultado;
}

// =============================================================================
// POST /start
// =============================================================================

export async function iniciarConversa(args: {
  db: SupabaseClient;
  orgId: string;
  userId: string;
  dealId: string;
  conteudo: ConteudoDaPrimeiraMensagem;
  criarProvedor: CriarProvedor;
  novoId?: () => string;
}): Promise<RespostaDoServico & { confirmarHumano?: { conversationId: string; canal: CanalDoInicio } }> {
  const { db, orgId, userId, dealId, conteudo } = args;
  const novoId = args.novoId ?? (() => crypto.randomUUID());

  // ---- 1. Card e contato (do banco, nunca do corpo) ---------------------------
  const { data: deal, error: dealError } = await db
    .from('deals')
    .select('id, organization_id, contact_id, board_id, stage_id')
    .eq('id', dealId)
    .eq('organization_id', orgId)
    .is('deleted_at', null)
    .maybeSingle();
  if (dealError) return { status: 500, corpo: { error: 'Falha ao ler o negócio.' } };
  if (!deal) return { status: 404, corpo: { error: 'Negócio não encontrado.' } };
  if (!deal.contact_id) return { status: 422, corpo: { error: 'Este negócio não tem contato.' } };

  const { data: contato } = await db
    .from('contacts')
    .select('id, name, phone')
    .eq('id', deal.contact_id)
    .eq('organization_id', orgId)
    .is('deleted_at', null)
    .maybeSingle();
  if (!contato) return { status: 422, corpo: { error: 'Contato não encontrado.' } };
  if (!contato.phone) return { status: 422, corpo: { error: 'Contato sem telefone' } };

  const digitos = normalizarTelefoneWhatsApp(contato.phone);
  if (!digitos) {
    return { status: 422, corpo: { error: 'O telefone do contato não está num formato que o WhatsApp aceita.' } };
  }
  const telefoneMascarado = mascararTelefone(digitos);
  const base = { deal_id: deal.id, contact_id: contato.id, telefone: telefoneMascarado };

  // ---- 2. Canal ---------------------------------------------------------------
  const canal = await escolherCanal(db, orgId, deal.board_id ?? null);
  if (canal === null) return { status: 422, corpo: { error: 'Nenhum canal de WhatsApp conectado.' } };
  if (canal === 'ambiguo') {
    return { status: 422, corpo: { error: 'Não deu para saber por qual WhatsApp enviar para este card.' } };
  }
  const canalDoFornecedor = String((canal.credentials ?? {}).gptmakerChannelId ?? '');
  if (!canalDoFornecedor) return { status: 422, corpo: { error: 'Canal de WhatsApp sem configuração.' } };

  const chaves = chavesDaConversa(canalDoFornecedor, digitos);

  // ---- 3. Já tem conversa? (pelo contato OU pela chave nas duas formas) -------
  const [porContato, porChave] = await Promise.all([
    db
      .from('messaging_conversations')
      .select('id, metadata, external_contact_id')
      .eq('organization_id', orgId)
      .eq('channel_id', canal.id)
      .eq('contact_id', contato.id),
    db
      .from('messaging_conversations')
      .select('id, metadata, external_contact_id')
      .eq('organization_id', orgId)
      .eq('channel_id', canal.id)
      .in('external_contact_id', chaves),
  ]);
  if (porContato.error || porChave.error) {
    return { status: 500, corpo: { error: 'Falha ao procurar conversa existente.' } };
  }
  const encontradas = new Map<string, { id: string; metadata: Metadata | null; external_contact_id: string }>();
  for (const c of [...(porContato.data ?? []), ...(porChave.data ?? [])]) encontradas.set(c.id, c);
  const lista = [...encontradas.values()];

  let reaproveitar: (typeof lista)[number] | null = null;
  if (lista.length === 1 && lista[0].metadata?.inicio_falhou === true) {
    const n = await contarMensagens(db, lista[0].id);
    if (n === 0) reaproveitar = lista[0];
  }
  if (lista.length > 0 && !reaproveitar) {
    // Story 2.83 — a aposentada é só leitura: havendo outra, abre a outra.
    const abertas = lista.filter((c) => !ehConversaAposentada(c.external_contact_id));
    const candidatas = abertas.length > 0 ? abertas : lista;
    const existente = candidatas.find((c) => c.metadata?.inicio_falhou !== true) ?? candidatas[0];
    await registrar(db, {
      acao: ACAO_INICIAR, orgId, userId, conversationId: existente.id,
      resultado: 'ja_tem_conversa', detalhes: base,
    });
    return { status: 409, corpo: { error: 'Este lead já tem conversa.', conversationId: existente.id } };
  }

  // ---- 4. Teto do dia (AC3) ---------------------------------------------------
  let usadas: number;
  try {
    usadas = await contarIniciadasHoje(db, orgId);
  } catch {
    return { status: 500, corpo: { error: 'Falha ao conferir o limite do dia.' } };
  }
  if (usadas >= LIMITE_DIARIO) {
    await registrar(db, {
      acao: ACAO_INICIAR, orgId, userId, resultado: 'limite_diario', severidade: 'warning', detalhes: base,
    });
    return { status: 429, corpo: { error: TEXTO_LIMITE_ATINGIDO, usadasHoje: usadas, limite: LIMITE_DIARIO } };
  }

  // ---- 5. Pré-grava (ou reaproveita) a conversa -------------------------------
  const iniciadaEm = new Date(agoraMs()).toISOString();
  let conversationId: string;
  let metadataGravado: Metadata;

  if (reaproveitar) {
    const anterior = { ...(reaproveitar.metadata ?? {}) };
    for (const k of ['inicio_falhou', 'inicio_falhou_em', 'humano_falhou', 'humano_confirmado_em', 'assumido_em']) {
      delete anterior[k];
    }
    metadataGravado = {
      ...anterior,
      iniciada_pelo_crm: true,
      iniciada_por: userId,
      iniciada_em: iniciadaEm,
      humano_pedido: true,
    };
    // UPDATE condicional: só quem recebe a linha de volta dispara (C2).
    const { data, error } = await db
      .from('messaging_conversations')
      .update({ metadata: metadataGravado, assigned_user_id: userId, assigned_at: iniciadaEm })
      .eq('id', reaproveitar.id)
      .eq('organization_id', orgId)
      .eq('metadata->>inicio_falhou', 'true')
      .select('id');
    if (error) return { status: 500, corpo: { error: 'Falha ao preparar a conversa.' } };
    if (!data || data.length === 0) {
      return { status: 409, corpo: { error: 'Este lead já tem conversa.', conversationId: reaproveitar.id } };
    }
    conversationId = reaproveitar.id;
  } else {
    const linha = montarLinhaDaConversa({
      orgId, canal, chave: chaves[0], digitos,
      contato: { id: contato.id, name: contato.name ?? null }, userId, iniciadaEm,
    });
    metadataGravado = linha.metadata as Metadata;
    const { data, error } = await db.from('messaging_conversations').insert(linha).select('id').single();
    if (error || !data) {
      if (ehDuplicada(error)) {
        // Outra conversa ganhou a corrida: abre a dela, sem disparo.
        const { data: vencedora } = await db
          .from('messaging_conversations')
          .select('id')
          .eq('organization_id', orgId)
          .eq('channel_id', canal.id)
          .in('external_contact_id', chaves)
          .limit(1)
          .maybeSingle();
        return { status: 409, corpo: { error: 'Este lead já tem conversa.', conversationId: vencedora?.id ?? null } };
      }
      return { status: 500, corpo: { error: 'Falha ao preparar a conversa.' } };
    }
    conversationId = data.id as string;
  }

  // ---- 5b. A pré-gravação é a reserva da vaga: reconta COM ela (QA, achado 2) --
  // Dois cliques simultâneos com 19 no dia passam juntos pela contagem do passo 4;
  // aqui cada um já se enxerga na conta. Passou de 20 ⇒ desfaz a própria reserva e
  // não dispara. Na corrida, os dois podem desistir (erra para o lado seguro: o
  // teto nunca é ultrapassado).
  let usadasComEsta: number | null;
  try {
    usadasComEsta = await contarIniciadasHoje(db, orgId);
  } catch {
    usadasComEsta = null;
  }
  if (usadasComEsta === null || usadasComEsta > LIMITE_DIARIO) {
    const desfeito = await desfazer(db, orgId, conversationId, metadataGravado, null);
    if (usadasComEsta === null) {
      return { status: 500, corpo: { error: 'Falha ao conferir o limite do dia.' } };
    }
    await registrar(db, {
      acao: ACAO_INICIAR, orgId, userId, conversationId, resultado: 'limite_diario', severidade: 'warning',
      detalhes: { ...base, etapa: 'reserva', desfeito },
    });
    return { status: 429, corpo: { error: TEXTO_LIMITE_ATINGIDO, usadasHoje: LIMITE_DIARIO, limite: LIMITE_DIARIO } };
  }

  // ---- 6. Áudio: sobe DEPOIS do INSERT (V16) ----------------------------------
  let caminhoDoAudio: string | null = null;
  let conteudoDoEnvio: SendMessageParams['content'];
  if (conteudo.tipo === 'audio') {
    caminhoDoAudio = `${orgId}/${conversationId}/${novoId()}.${conteudo.extensao}`;
    const bytes = Buffer.from(await conteudo.arquivo.arrayBuffer());
    const { error: upErr } = await db.storage
      .from(BUCKET_DE_MIDIA)
      .upload(caminhoDoAudio, bytes, { contentType: conteudo.mime, upsert: false });
    if (upErr) {
      console.error('[iniciar-conversa] falha ao subir o áudio:', mascararDigitos(upErr.message));
      const desfeito = await desfazer(db, orgId, conversationId, metadataGravado, null);
      await registrar(db, {
        acao: ACAO_INICIAR, orgId, userId, conversationId, resultado: desfeito === 'erro_sem_desfazer' ? 'erro_sem_desfazer' : 'erro_envio',
        severidade: 'error', detalhes: { ...base, etapa: 'upload_audio', desfeito },
      });
      return { status: 502, corpo: { error: 'Não foi possível iniciar a conversa: falha ao guardar o áudio' } };
    }
    const { data: pub } = db.storage.from(BUCKET_DE_MIDIA).getPublicUrl(caminhoDoAudio);
    conteudoDoEnvio = {
      type: 'audio',
      mediaUrl: pub.publicUrl,
      mimeType: conteudo.mime,
      fileSize: conteudo.arquivo.size,
    };
  } else {
    conteudoDoEnvio = { type: 'text', text: conteudo.texto };
  }

  // ---- 7. Dispara (telefone ⇒ `start-conversation`) ---------------------------
  let provedor: ProvedorDeInicio | null = null;
  let erroAoCriarProvedor = 'erro';
  try {
    provedor = await args.criarProvedor(canal);
  } catch (e) {
    erroAoCriarProvedor = e instanceof Error ? e.message : 'erro';
  }
  const disparar = async (para: string): Promise<SendMessageResult> => {
    if (!provedor) {
      return { success: false, error: { code: 'EXCEPTION', message: erroAoCriarProvedor, retryable: false } };
    }
    try {
      return await provedor.sendMessage({ conversationId, to: para, content: conteudoDoEnvio });
    } catch (e) {
      return {
        success: false,
        error: { code: 'EXCEPTION', message: e instanceof Error ? e.message : 'erro', retryable: false },
      };
    }
  };
  // QA 2.52, achado 4: o erro do fornecedor pode trazer telefone/chatId.
  const erroDe = (r: SendMessageResult) => mascararDigitos(r.error?.message ?? 'erro desconhecido');

  // Story 2.77 (D4) — cada envio feito, com o telefone mascarado.
  const tentativas: Array<{ telefone: string; erro?: string }> = [];
  let resultado = await disparar(digitos);
  tentativas.push({
    telefone: telefoneMascarado,
    ...(resultado.success ? {} : { erro: motivoResumido(erroDe(resultado)) }),
  });

  // ---- 7b. Story 2.77 (D1/D2) — recusou e tem 8 dígitos depois do DDD ⇒ com o 9 --
  let comNonoDigito = false;
  let retentativaBarrada = false;
  const com9 = numeroComNonoDigito(digitos);
  if (!resultado.success && com9 && ehRecusaDoWhatsApp(resultado.error?.message)) {
    // O eco chegou apesar do erro? Então a mensagem saiu: não manda de novo.
    const mensagens = await contarMensagens(db, conversationId);
    // QA LOW-3: contagem indisponível ⇒ não retenta E não afirma "sem WhatsApp".
    if (mensagens === null) retentativaBarrada = true;
    if (mensagens === 0) {
      // A mesma conversa pré-gravada passa a ter a chave do número com o 9
      // (o eco chega com o número que saiu; o passo 3 já procurou as duas formas).
      const novaChave = `${canalDoFornecedor}-${com9}`;
      const metadataCom9: Metadata = {
        ...metadataGravado,
        gptmaker_chat_id: novaChave,
        gptmaker_phone: `+${com9}`,
      };
      const { data: atualizada, error: erroUpdate } = await db
        .from('messaging_conversations')
        .update({ external_contact_id: novaChave, metadata: metadataCom9 })
        .eq('id', conversationId)
        .eq('organization_id', orgId)
        .select('id');
      if (!erroUpdate && (atualizada?.length ?? 0) > 0) {
        metadataGravado = metadataCom9;
        resultado = await disparar(com9);
        tentativas.push({
          telefone: mascararTelefone(com9),
          ...(resultado.success ? {} : { erro: motivoResumido(erroDe(resultado)) }),
        });
        comNonoDigito = resultado.success;
      } else {
        // AC6: sem a chave nova não dispara — falha com o motivo do 1º erro.
        retentativaBarrada = true;
      }
    }
  }

  if (!resultado.success) {
    const erroTecnico = erroDe(resultado);
    console.error('[iniciar-conversa] envio falhou:', erroTecnico);
    const desfeito = await desfazer(db, orgId, conversationId, metadataGravado, caminhoDoAudio);

    if (desfeito !== 'mensagem_saiu') {
      // D3 — recusa final do WhatsApp ⇒ o número não tem WhatsApp.
      const semWhatsapp = !retentativaBarrada && ehRecusaDoWhatsApp(resultado.error?.message);
      const motivo = semWhatsapp ? TEXTO_SEM_WHATSAPP : motivoResumido(erroTecnico);
      await registrar(db, {
        acao: ACAO_INICIAR, orgId, userId, conversationId,
        resultado: desfeito === 'erro_sem_desfazer' ? 'erro_sem_desfazer' : 'erro_envio',
        severidade: 'error',
        detalhes: {
          ...base,
          tipo: conteudo.tipo,
          desfeito,
          erro: motivoResumido(erroTecnico),
          tentativas,
          erro_bruto: erroBrutoParaRegistro(erroTecnico),
          ...(semWhatsapp ? { sem_whatsapp: true } : {}),
        },
      });
      return { status: 502, corpo: { error: `Não foi possível iniciar a conversa: ${motivo}` } };
    }
    // O eco chegou apesar do erro: a mensagem saiu ⇒ segue como sucesso (AC4.3).
  }

  await registrar(db, {
    acao: ACAO_INICIAR, orgId, userId, conversationId, resultado: 'sucesso',
    detalhes: {
      ...base,
      tipo: conteudo.tipo,
      tentativas,
      ...(comNonoDigito ? { com_nono_digito: true } : {}),
      ...(resultado.success ? {} : { erro_do_fornecedor_com_eco: true }),
    },
  });

  return {
    status: 200,
    corpo: { conversationId, usadasHoje: usadasComEsta, limite: LIMITE_DIARIO },
    confirmarHumano: { conversationId, canal },
  };
}

// =============================================================================
// Passar para o humano (AC4.5 e AC4.6)
// =============================================================================

/** Um ciclo: relê a chave (a 2.63 pode ter alinhado), `startHuman`, lê o chat. */
async function umCiclo(
  db: SupabaseClient,
  provedor: ProvedorDeInicio,
  orgId: string,
  conversationId: string
): Promise<boolean> {
  const { data: conv } = await db
    .from('messaging_conversations')
    .select('external_contact_id')
    .eq('id', conversationId)
    .eq('organization_id', orgId)
    .maybeSingle();
  const chatId = conv?.external_contact_id as string | undefined;
  if (!chatId || !chatId.includes('-')) return false;

  const inicio = await provedor.startHuman(chatId);
  if (!inicio.success) return false;

  const telefone = chatId.slice(chatId.indexOf('-') + 1);
  const lido = await provedor.lerChatHumano(telefone, chatId);
  return lido.achou && lido.humanTalk;
}

/** Relê o metadata e grava a mesclagem (nunca sobrescreve o que o webhook pôs). */
async function mesclarMetadata(
  db: SupabaseClient,
  orgId: string,
  conversationId: string,
  mudar: (m: Metadata) => Metadata
): Promise<boolean> {
  const { data } = await db
    .from('messaging_conversations')
    .select('metadata')
    .eq('id', conversationId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (!data) return false;
  const { error } = await db
    .from('messaging_conversations')
    .update({ metadata: mudar({ ...((data.metadata as Metadata) ?? {}) }) })
    .eq('id', conversationId)
    .eq('organization_id', orgId);
  return !error;
}

/** AC4.5 — roda em `after()`, com o relógio da requisição (`inicioMs`). */
export async function confirmarHumano(args: {
  db: SupabaseClient;
  orgId: string;
  userId: string;
  conversationId: string;
  canal: CanalDoInicio;
  criarProvedor: CriarProvedor;
  inicioMs: number;
}): Promise<{ confirmado: boolean; ciclos: number }> {
  const { db, orgId, conversationId } = args;
  let provedor: ProvedorDeInicio | null = null;
  try {
    provedor = await args.criarProvedor(args.canal);
  } catch (e) {
    console.error('[iniciar-conversa] provider indisponível:', mascararDigitos(e instanceof Error ? e.message : String(e)));
  }

  const r = provedor
    ? await tentarAteConfirmar({
        inicioMs: args.inicioMs,
        agoraMs,
        esperar,
        tentar: () => umCiclo(db, provedor!, orgId, conversationId),
      })
    : { confirmado: false, ciclos: 0 };

  const quando = new Date(agoraMs()).toISOString();
  await mesclarMetadata(db, orgId, conversationId, (m) => {
    if (r.confirmado) {
      delete m.humano_falhou;
      return { ...m, humano_confirmado_em: quando };
    }
    return { ...m, humano_falhou: true };
  });

  await registrar(db, {
    acao: ACAO_HUMANO, orgId, userId: args.userId, conversationId,
    resultado: r.confirmado ? 'confirmado' : 'humano_falhou',
    severidade: r.confirmado ? 'info' : 'warning',
    detalhes: { ciclos: r.ciclos },
  });
  return r;
}

/** AC4.6 — botão "Assumir conversa": UM ciclo dentro da requisição. */
export async function assumirConversa(args: {
  db: SupabaseClient;
  orgId: string;
  userId: string;
  conversationId: string;
  criarProvedor: CriarProvedor;
}): Promise<RespostaDoServico> {
  const { db, orgId, userId, conversationId } = args;

  const { data: conv, error } = await db
    .from('messaging_conversations')
    .select('id, channel_id, metadata')
    .eq('id', conversationId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) return { status: 500, corpo: { error: 'Falha ao ler a conversa.' } };
  if (!conv) return { status: 404, corpo: { error: 'Conversa não encontrada.' } };
  if ((conv.metadata as Metadata | null)?.iniciada_pelo_crm !== true) {
    return { status: 422, corpo: { error: 'Só vale para conversa iniciada pelo CRM.' } };
  }

  const { data: canal } = await db
    .from('messaging_channels')
    .select('id, organization_id, business_unit_id, provider, channel_type, external_identifier, credentials')
    .eq('id', conv.channel_id)
    .eq('organization_id', orgId)
    .is('deleted_at', null)
    .maybeSingle();
  if (!canal || canal.provider !== 'gptmaker') {
    return { status: 422, corpo: { error: 'Canal de WhatsApp indisponível.' } };
  }

  // `assumido_em` a cada clique: é o marco da janela do AC4.7.
  const assumidoEm = new Date(agoraMs()).toISOString();
  await mesclarMetadata(db, orgId, conversationId, (m) => ({ ...m, assumido_em: assumidoEm }));

  let confirmado = false;
  try {
    const provedor = await args.criarProvedor(canal as CanalDoInicio);
    confirmado = await umCiclo(db, provedor, orgId, conversationId);
  } catch (e) {
    console.error('[assumir-conversa] ciclo falhou:', mascararDigitos(e instanceof Error ? e.message : String(e)));
  }

  if (confirmado) {
    const quando = new Date(agoraMs()).toISOString();
    await mesclarMetadata(db, orgId, conversationId, (m) => {
      delete m.humano_falhou;
      return { ...m, humano_confirmado_em: quando };
    });
  }

  await registrar(db, {
    acao: ACAO_ASSUMIR, orgId, userId, conversationId,
    resultado: confirmado ? 'confirmado' : 'nao_confirmado',
    severidade: confirmado ? 'info' : 'warning',
  });

  return { status: 200, corpo: { confirmado } };
}
