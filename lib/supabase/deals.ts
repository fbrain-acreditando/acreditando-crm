/**
 * @fileoverview Serviço Supabase para gerenciamento de deals (negócios/oportunidades).
 * 
 * Este módulo fornece operações CRUD para deals e seus itens,
 * com transformação automática entre o formato do banco e o formato da aplicação.
 * 
 * ## Conceitos de Deal
 * 
 * - Deals são oportunidades de venda em um pipeline/board
 * - `stage_id` define a coluna atual no kanban
 * - `is_won` / `is_lost` indicam se o deal foi fechado
 * - `board_id` é obrigatório e define qual pipeline o deal pertence
 * 
 * @module lib/supabase/deals
 */

import { supabase } from './client';
import { Deal, DealItem, OrganizationId } from '@/types';
import { sanitizeUUID, requireUUID, isValidUUID } from './utils';
import {
  filtroDeCardsParaBusca,
  filtroDeContatosParaBusca,
  LIMITE_DA_BUSCA_NO_BANCO,
  LIMITE_DE_CONTATOS_DA_BUSCA,
} from './buscaDeCards';
import { ehCardRepetidoNaEtapa } from '@/features/deals/avisoDeMovimentacao';

/** Story 2.78 — o card aberto do mesmo lead que já está na etapa de destino. */
export interface CardAbertoNaEtapa {
  id: string;
  title: string;
  createdAt: string | null;
}

// =============================================================================
// Organization inference (client-side, RLS-safe)
// =============================================================================
let cachedOrgId: string | null = null;
let cachedOrgUserId: string | null = null;

async function getCurrentOrganizationId(): Promise<string | null> {
  if (!supabase) return null;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  if (cachedOrgUserId === user.id && cachedOrgId) return cachedOrgId;

  const { data: profile, error } = await supabase
    .from('profiles')
    .select('organization_id')
    .eq('id', user.id)
    .maybeSingle();

  if (error) return null;

  const orgId = sanitizeUUID((profile as any)?.organization_id);
  cachedOrgUserId = user.id;
  cachedOrgId = orgId;
  return orgId;
}

// ============================================
// DEALS SERVICE
// ============================================

/**
 * Representação de deal no banco de dados.
 * 
 * @interface DbDeal
 */
export interface DbDeal {
  /** ID único do deal (UUID). */
  id: string;
  /** ID da organização/tenant. */
  organization_id: string;
  /** Título do deal. */
  title: string;
  /** Valor monetário do deal. */
  value: number;
  /** Probabilidade de fechamento (0-100). */
  probability: number;
  /** Story 2.18 — nota de prioridade: quantos critérios bateram. NULL = sem nota. */
  lead_score?: number | null;
  /** Story 2.18 — denominador: quantos critérios eram conhecíveis. */
  lead_score_known?: number | null;
  /** Story 2.49 — 'n8n' quando a nota veio do fluxo de transferência, via API pública. */
  lead_score_source?: 'auto' | 'manual' | 'n8n' | null;
  lead_score_detail?: Record<string, any> | null;
  /** Status legado (deprecado, usar stage_id). */
  status: string | null;
  /** Prioridade (low, medium, high). */
  priority: string;
  /** ID do board/pipeline. */
  board_id: string | null;
  /** ID do estágio atual no kanban. */
  stage_id: string | null;
  /** ID do contato associado. */
  contact_id: string | null;
  /** ID da empresa CRM associada. */
  client_company_id: string | null;
  /** Resumo gerado por IA. */
  ai_summary: string | null;
  /** Motivo da perda, se aplicável. */
  loss_reason: string | null;
  /**
   * Story 2.67 — onde a pessoa mora, digitado pelo atendimento em QUALQUER
   * etapa. NÃO é o `custom_fields.ondeReside` (que a IA preenche).
   * Substitui a coluna de local da 2.66 (aposentada: o front não lê nem grava).
   */
  lead_location: string | null;
  /**
   * Story 2.67 — observação da perda ATUAL, em qualquer motivo. Regravada a
   * cada perda (texto ou `null`) e editável no card perdido.
   */
  loss_note: string | null;
  /** Tags associadas. */
  tags: string[];
  /** Data da última mudança de estágio. */
  last_stage_change_date: string | null;
  /** Campos customizados. */
  custom_fields: Record<string, any>;
  /** Data de criação. */
  created_at: string;
  /** Data de atualização. */
  updated_at: string;
  /** ID do dono/responsável. */
  owner_id: string | null;
  /** Indica se o deal foi ganho. */
  is_won: boolean;
  /** Indica se o deal foi perdido. */
  is_lost: boolean;
  /** Data de fechamento. */
  closed_at: string | null;
  /** AI-extracted BANT fields (zero config). */
  ai_extracted: Record<string, any> | null;
}

/**
 * Representação de item de deal no banco de dados.
 * 
 * @interface DbDealItem
 */
export interface DbDealItem {
  /** ID único do item. */
  id: string;
  /** ID da organização/tenant. */
  organization_id: string;
  /** ID do deal pai. */
  deal_id: string;
  /** ID do produto do catálogo. */
  product_id: string | null;
  /** Nome do item. */
  name: string;
  /** Quantidade. */
  quantity: number;
  /** Preço unitário. */
  price: number;
  /** Data de criação. */
  created_at: string;
}

/**
 * Transforma deal do formato DB para o formato da aplicação.
 * 
 * @param db - Deal no formato do banco.
 * @param items - Itens do deal no formato do banco.
 * @returns Deal no formato da aplicação.
 */
/**
 * Tipo do deal com items aninhados (retornado por embedded select).
 */
interface DbDealWithItems extends DbDeal {
  deal_items: DbDealItem[];
}

export const transformDeal = (db: DbDeal | DbDealWithItems, items?: DbDealItem[]): Deal => {
  // Usar stage_id como status (UUID do estágio no kanban)
  // is_won e is_lost indicam se o deal foi fechado
  const stageStatus = db.stage_id || db.status || '';

  // Items podem vir aninhados (embedded select) ou como array separado (legado)
  const dealItems = 'deal_items' in db ? db.deal_items : (items || []);
  // Se vier array separado, filtra por deal_id (compatibilidade)
  const filteredItems = 'deal_items' in db
    ? dealItems
    : dealItems.filter(i => i.deal_id === db.id);

  return {
    id: db.id,
    organizationId: db.organization_id,
    title: db.title,
    value: db.value || 0,
    probability: db.probability || 0,
    status: stageStatus,
    isWon: db.is_won ?? false,
    isLost: db.is_lost ?? false,
    closedAt: db.closed_at || undefined,
    priority: (db.priority as Deal['priority']) || 'medium',
    boardId: db.board_id || '',
    contactId: db.contact_id || '',
    clientCompanyId: db.client_company_id || undefined,
    companyId: db.client_company_id || '', // @deprecated - backwards compatibility
    aiSummary: db.ai_summary || undefined,
    lossReason: db.loss_reason || undefined,
    // Story 2.67 — `null` (não informado) vira `undefined`, como o `lossReason`.
    // Os campos calculados `lead_location_busca`/`loss_reason_chave` (C5) NÃO
    // são mapeados: não vêm no `select('*')`, só a lista da 2.68 os pede.
    leadLocation: db.lead_location || undefined,
    lossNote: db.loss_note || undefined,
    tags: db.tags || [],
    lastStageChangeDate: db.last_stage_change_date || undefined,
    customFields: db.custom_fields || {},
    aiExtracted: db.ai_extracted || undefined,
    // Story 2.18 — `?? null` e não `|| null`: `lead_score = 0` é uma nota VÁLIDA
    // ("perguntamos e nenhum critério bateu") e `||` a transformaria em null,
    // que significa "não sabemos nada". São estados opostos.
    leadScore: db.lead_score ?? null,
    leadScoreKnown: db.lead_score_known ?? null,
    leadScoreSource: db.lead_score_source ?? null,
    leadScoreDetail: db.lead_score_detail ?? null,
    createdAt: db.created_at,
    updatedAt: db.updated_at,
    items: filteredItems.map(i => ({
      id: i.id,
      organizationId: i.organization_id,
      productId: i.product_id || '',
      name: i.name,
      quantity: i.quantity,
      price: i.price,
    })),
    owner: { name: 'Sem Dono', avatar: '' }, // Will be enriched later
    ownerId: db.owner_id || undefined,
  };
};

/**
 * Transforma deal do formato da aplicação para o formato DB.
 * 
 * @param deal - Deal parcial no formato da aplicação.
 * @returns Deal parcial no formato do banco.
 */
export const transformDealToDb = (deal: Partial<Deal>): Partial<DbDeal> => {
  const db: Partial<DbDeal> = {};

  if (deal.title !== undefined) db.title = deal.title;
  if (deal.value !== undefined) db.value = deal.value;
  if (deal.probability !== undefined) db.probability = deal.probability;

  // Status = stage_id (UUID do estágio no kanban)
  if (deal.status !== undefined && isValidUUID(deal.status)) {
    db.stage_id = deal.status;
  }

  // Campos de fechamento
  if (deal.isWon !== undefined) db.is_won = deal.isWon;
  if (deal.isLost !== undefined) db.is_lost = deal.isLost;
  if (deal.closedAt !== undefined) db.closed_at = deal.closedAt || null;

  if (deal.priority !== undefined) db.priority = deal.priority;
  if (deal.boardId !== undefined) db.board_id = sanitizeUUID(deal.boardId);
  if (deal.contactId !== undefined) db.contact_id = sanitizeUUID(deal.contactId);
  // Support both new clientCompanyId and deprecated companyId
  if (deal.clientCompanyId !== undefined) db.client_company_id = sanitizeUUID(deal.clientCompanyId);
  else if (deal.companyId !== undefined) db.client_company_id = sanitizeUUID(deal.companyId);
  if (deal.aiSummary !== undefined) db.ai_summary = deal.aiSummary || null;
  if (deal.lossReason !== undefined) db.loss_reason = deal.lossReason || null;
  // Story 2.67 — só entram no UPDATE quando vieram. Reabrir, ganhar ou mudar
  // de etapa NÃO levam as chaves, e por isso não apagam o local nem a
  // observação. Texto vazio vira `null` ("apagar de propósito").
  // ⚠️ Nunca gravar `lead_location_busca` nem `loss_reason_chave`: são campos
  // calculados (funções), não colunas — o PostgREST recusaria o update.
  if (deal.leadLocation !== undefined) db.lead_location = deal.leadLocation || null;
  if (deal.lossNote !== undefined) db.loss_note = deal.lossNote || null;
  if (deal.tags !== undefined) db.tags = deal.tags;
  if (deal.lastStageChangeDate !== undefined) db.last_stage_change_date = deal.lastStageChangeDate || null;
  if (deal.customFields !== undefined) db.custom_fields = deal.customFields;

  // Story 2.18 AC4 — a nota que a pessoa define na mão.
  // `!== undefined` e não truthy: `leadScore: 0` e `leadScore: null` são valores
  // que ela pode querer gravar ("nenhum critério bateu" e "voltar ao automático"),
  // e um teste de verdade descartaria os dois.
  if (deal.leadScore !== undefined) db.lead_score = deal.leadScore;
  if (deal.leadScoreKnown !== undefined) db.lead_score_known = deal.leadScoreKnown;
  if (deal.leadScoreSource !== undefined) db.lead_score_source = deal.leadScoreSource;

  if (deal.ownerId !== undefined) db.owner_id = sanitizeUUID(deal.ownerId);

  return db;
};

/**
 * Serviço de deals do Supabase.
 * 
 * Fornece operações CRUD para a tabela `deals` e `deal_items`.
 * Deals representam oportunidades de venda em diferentes estágios do pipeline.
 * 
 * @example
 * ```typescript
 * // Buscar todos os deals
 * const { data, error } = await dealsService.getAll();
 * 
 * // Criar um novo deal
 * const { data, error } = await dealsService.create(
 *   { title: 'Contrato Anual', value: 50000, boardId: 'board-uuid' },
 *   organizationId
 * );
 * ```
 */
/**
 * Story 2.67 (AC5, C1) — teto de cards que o quadro carrega (os mais novos).
 * Exportado para o aviso do cabeçalho ("O quadro mostra só os 1.000 cards mais
 * recentes…") usar o MESMO número do `.limit`.
 */
export const LIMITE_DEALS_DO_QUADRO = 1000;

/**
 * Story 2.74 (C1) — ordem da carga do `getAll`: por criação (padrão, o de
 * sempre) ou pela última atividade (`updated_at`, só o cache do quadro).
 */
export type OrdemDaCargaDeDeals = 'criacao' | 'atividade';

export const dealsService = {
  /**
   * Busca todos os deals da organização com seus itens.
   *
   * @param options - Opções adicionais, incluindo AbortSignal para cancelar a request
   *   e `ordem` (story 2.74): `'criacao'` (padrão) ou `'atividade'`.
   * @returns Promise com array de deals ou erro.
   */
  async getAll(options?: {
    signal?: AbortSignal;
    ordem?: OrdemDaCargaDeDeals;
  }): Promise<{ data: Deal[] | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      // Embedded select: traz deal_items junto com deals em UMA query
      // Elimina N+1: antes carregava TODOS items e filtrava no cliente
      // Agora o Postgres já retorna os items aninhados por deal
      // Safety limit: cap at 1000 deals for non-paginated access
      let dealsQuery = supabase
        .from('deals')
        .select(`
          *,
          deal_items (*)
        `)
        // Soft delete: excluído não volta para a tela.
        // Tem de ser AQUI, na query — `Deal`/`DealView` não expõem `deletedAt`
        // (transformDeal não mapeia, de propósito), então não há como filtrar depois.
        .is('deleted_at', null);
      if (options?.signal) dealsQuery = dealsQuery.abortSignal(options.signal);

      // Story 2.74 (AC6, D4, C1) — QUAIS 1.000 cards entram.
      //
      // 'atividade' (só o cache do quadro, `dealsViewQueryFn`): os 1.000 com
      // `updated_at` mais recente, desempate pela criação. Por criação, o card de
      // agosto que respondeu à campanha de novembro ficava de fora (um caso real:
      // 2.140º por criação → 61º por `updated_at`; 233 dos 267 "sumidos" entram).
      // ⚠️ Risco conhecido: `updated_at` também muda com robôs (n8n, IA, disparo).
      // Um lote (102 cards numa hora em 13/11) pode empurrar cards para dentro e
      // outros para fora — nenhum fica inalcançável, porque a busca do quadro
      // procura no banco inteiro (`searchForBoard`).
      //
      // 'criacao' (padrão): o comportamento de antes. O `useDeals()` (painel,
      // atividades, contagem, prefetch) filtra por `createdAt` no período — a
      // janela por `updated_at` mudaria esses números. Por isso o padrão não muda.
      const ordenada =
        options?.ordem === 'atividade'
          ? dealsQuery
              .order('updated_at', { ascending: false })
              .order('created_at', { ascending: false })
          : dealsQuery.order('created_at', { ascending: false });
      const { data, error } = await ordenada.limit(LIMITE_DEALS_DO_QUADRO);

      if (error) return { data: null, error };

      const deals = (data || []).map(d => transformDeal(d as DbDealWithItems));
      return { data: deals, error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Devolve o ID do deal MAIS RECENTE de um contato — ou `null` se não houver.
   *
   * Serve à navegação conversa → card. Não existe FK entre `deals` e
   * `messaging_conversations`: o elo é o CONTATO (`deals.contact_id` e
   * `messaging_conversations.contact_id` apontam ambos para `contacts.id`).
   *
   * ⚠️ Um contato pode ter MAIS DE UM deal (não há `UNIQUE` em `contact_id`),
   * então "o deal desta conversa" é uma escolha, não um fato. O critério aqui —
   * mais recente por `created_at`, ignorando deletados — é **o mesmo** usado pela
   * edge function ao religar a extração de campos
   * (`messaging-webhook-gptmaker/index.ts:394-403`). Manter os dois idênticos é
   * deliberado: se divergirem, a extração preenche um deal e a navegação abre
   * outro, e ninguém percebe.
   *
   * @param contactId - ID do contato.
   * @returns Promise com o ID do deal mais recente, `null` se o contato não tem deal, ou erro.
   */
  async getLatestIdByContact(contactId: string): Promise<{ data: string | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }

      const safeContactId = sanitizeUUID(contactId);
      if (!safeContactId) {
        return { data: null, error: new Error('contactId inválido') };
      }

      // Defense-in-depth: filtra por organização além do RLS.
      const orgId = await getCurrentOrganizationId();

      let query = supabase
        .from('deals')
        .select('id')
        .eq('contact_id', safeContactId)
        .is('deleted_at', null);

      if (orgId) query = query.eq('organization_id', orgId);

      const { data, error } = await query
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) return { data: null, error };

      return { data: (data as { id: string } | null)?.id ?? null, error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Story 2.74 (AC2, D2, D3) — procura cards do quadro NO BANCO, em todos os
   * cards (não só nos 1.000 carregados): título, nome do contato e telefone.
   *
   * Duas consultas, porque o PostgREST não junta num `.or()` uma coluna de
   * `deals` com uma de `contacts`:
   * 1. contatos cujo nome ou telefone (8 últimos dígitos) batem;
   * 2. cards do quadro cujo título bate OU cujo contato veio da consulta 1.
   *
   * 🔒 Sempre o cliente do NAVEGADOR (sessão do usuário, RLS), nunca service
   * role. `organization_id` entra também nas duas, como defesa extra (mesmo
   * padrão do `getLatestIdByContact`). O termo passa por `termoSeguroParaBusca`
   * antes de entrar no `.or()`.
   *
   * @returns até 50 cards (os mais recentes por `updated_at`), sem enriquecer
   *   (a camada de query passa por `enriquecerDeals`); `data: []` quando o termo
   *   não vai ao banco. Erro volta em `error`, nunca lança.
   */
  async searchForBoard(
    boardId: string,
    termo: string,
    options?: { signal?: AbortSignal }
  ): Promise<{ data: Deal[] | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const safeBoardId = sanitizeUUID(boardId);
      if (!safeBoardId) return { data: [], error: null };

      const filtroDeContatos = filtroDeContatosParaBusca(termo);
      if (!filtroDeContatos) return { data: [], error: null };

      const orgId = await getCurrentOrganizationId();

      // 1ª consulta — contatos
      let contatosQuery = supabase
        .from('contacts')
        .select('id')
        .is('deleted_at', null);
      if (orgId) contatosQuery = contatosQuery.eq('organization_id', orgId);
      if (options?.signal) contatosQuery = contatosQuery.abortSignal(options.signal);
      const contatos = await contatosQuery
        .or(filtroDeContatos)
        .limit(LIMITE_DE_CONTATOS_DA_BUSCA);
      if (contatos.error) return { data: null, error: contatos.error };

      const idsDeContato = ((contatos.data || []) as Array<{ id: string }>).map(c => c.id);
      const filtroDeCards = filtroDeCardsParaBusca(termo, idsDeContato);
      if (!filtroDeCards) return { data: [], error: null };

      // 2ª consulta — cards
      let cardsQuery = supabase
        .from('deals')
        .select(`
          *,
          deal_items (*)
        `)
        .is('deleted_at', null);
      if (orgId) cardsQuery = cardsQuery.eq('organization_id', orgId);
      cardsQuery = cardsQuery.eq('board_id', safeBoardId);
      if (options?.signal) cardsQuery = cardsQuery.abortSignal(options.signal);
      const { data, error } = await cardsQuery
        .or(filtroDeCards)
        .order('updated_at', { ascending: false })
        .limit(LIMITE_DA_BUSCA_NO_BANCO);
      if (error) return { data: null, error };

      return { data: (data || []).map(d => transformDeal(d as DbDealWithItems)), error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Busca um deal específico pelo ID.
   *
   * @param id - ID do deal.
   * @returns Promise com o deal ou erro.
   */
  async getById(id: string): Promise<{ data: Deal | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const [dealResult, itemsResult] = await Promise.all([
        // `.is('deleted_at', null)`: um deal excluído não abre nem por link direto.
        supabase.from('deals').select('*').eq('id', id).is('deleted_at', null).maybeSingle(),
        supabase.from('deal_items').select('id, organization_id, deal_id, product_id, name, quantity, price, unit, discount, total, created_at, updated_at').eq('deal_id', id),
      ]);

      if (dealResult.error) return { data: null, error: dealResult.error };

      // "Não encontrado" é `data: null`, não erro. Antes do filtro isso quase nunca
      // acontecia; agora acontece sempre que o id é de um excluído — e sem esta
      // guarda o transformDeal receberia null e estouraria dentro do catch,
      // transformando "não existe" em "deu erro".
      if (!dealResult.data) return { data: null, error: null };

      const deal = transformDeal(dealResult.data as DbDeal, (itemsResult.data || []) as DbDealItem[]);
      return { data: deal, error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Cria um novo deal.
   * 
   * Valida que o board_id existe antes de inserir.
   * 
   * @param deal - Dados do deal (sem id e createdAt).
   * @returns Promise com deal criado ou erro.
   * @throws Error se board_id for inválido ou não existir.
   */
  async create(deal: Omit<Deal, 'id' | 'createdAt'> & { stageId?: string }): Promise<{ data: Deal | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      // stageId pode vir separado ou ser o mesmo que status
      const stageId = deal.stageId || deal.status || null;

      // Validação: board_id é OBRIGATÓRIO e deve existir
      let boardId: string;
      try {
        boardId = requireUUID(deal.boardId, 'Board ID');
      } catch (e) {
        return { data: null, error: e as Error };
      }

      // organization_id é obrigatório no banco. Se não vier do caller, inferimos pelo board.
      // (Evita deals com organization_id NULL que somem de ferramentas e quebram isolamento multi-tenant.)
      let organizationId: string | null = sanitizeUUID((deal as any).organizationId);

      // Validação: verifica se o board existe antes de inserir
      const { data: boardExists, error: boardCheckError } = await supabase
        .from('boards')
        .select('id, organization_id')
        .eq('id', boardId)
        .maybeSingle();

      if (boardCheckError || !boardExists) {
        return {
          data: null,
          error: new Error(`Board não encontrado: ${boardId}. Recarregue a página.`)
        };
      }

      if (!organizationId) {
        organizationId = sanitizeUUID((boardExists as any).organization_id);
      }

      if (!organizationId) {
        // Recovery: some boards may have been created without organization_id.
        // Try inferring from current user's profile and repair the board in the background.
        organizationId = await getCurrentOrganizationId();
        if (organizationId) {
          supabase
            .from('boards')
            .update({ organization_id: organizationId })
            .eq('id', boardId)
            // PostgrestBuilder is Promise-like (thenable) but does not expose `.catch` in typings.
            .then(
              () => undefined,
              () => undefined
            );
        }
      }

      if (!organizationId) {
        return {
          data: null,
          error: new Error('Organização não identificada para este deal. Faça logout/login ou recarregue a página e tente novamente.')
        };
      }

      const insertData = {
        organization_id: organizationId,
        title: deal.title,
        value: deal.value || 0,
        probability: deal.probability || 0,
        status: deal.status,
        priority: deal.priority || 'medium',
        board_id: boardId,
        stage_id: sanitizeUUID(stageId),
        contact_id: sanitizeUUID(deal.contactId),
        client_company_id: sanitizeUUID(deal.clientCompanyId || deal.companyId),
        tags: deal.tags || [],
        custom_fields: deal.customFields || {},
        owner_id: sanitizeUUID(deal.ownerId),
        // Importante: deals legados podem ficar com is_won/is_lost = NULL se o schema
        // estiver permissivo ou se defaults não estiverem aplicados. Forçamos valores
        // explícitos para evitar que deals "abertos" sumam de queries que filtram por FALSE.
        is_won: deal.isWon ?? false,
        is_lost: deal.isLost ?? false,
        closed_at: deal.closedAt ?? null,
      };

      const { data, error } = await supabase
        .from('deals')
        .insert(insertData)
        .select()
        .single();

      if (error) {
        // Trata erro de duplicidade do backend
        if (error.code === '23505' || error.message?.includes('unique_violation') || error.message?.includes('Já existe um negócio')) {
          return {
            data: null,
            error: new Error('Já existe um negócio com este título para este contato. Altere o título ou selecione outro contato.')
          };
        }
        return { data: null, error };
      }

      // Create items if any
      if (deal.items && deal.items.length > 0) {
        const itemsToInsert = deal.items.map(item => ({
          deal_id: data.id,
          product_id: item.productId || null,
          name: item.name,
          quantity: item.quantity,
          price: item.price,
        }));

        const { error: itemsError } = await supabase
          .from('deal_items')
          .insert(itemsToInsert);

        if (itemsError) return { data: null, error: itemsError };
      }

      // Fetch items
      const { data: items } = await supabase
        .from('deal_items')
        .select('id, organization_id, deal_id, product_id, name, quantity, price, unit, discount, total, created_at, updated_at')
        .eq('deal_id', data.id);

      return {
        data: transformDeal(data as DbDeal, (items || []) as DbDealItem[]),
        error: null
      };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  async update(id: string, updates: Partial<Deal>): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const dbUpdates = transformDealToDb(updates);
      dbUpdates.updated_at = new Date().toISOString();

      const { error } = await supabase
        .from('deals')
        .update(dbUpdates)
        .eq('id', id);

      if (error) {
        // Story 2.78 — o erro do trigger `check_deal_duplicate` (mesmo contato +
        // mesma etapa + card aberto) sai INTEIRO: `code` 23505 e a frase do banco.
        // Era trocado pela frase abaixo, sem `code` e falando de "título" — e o
        // `onError` do `useMoveDeal` não tinha como reconhecer o caso.
        if (ehCardRepetidoNaEtapa(error)) {
          return { error: error as unknown as Error };
        }
        // Trata erro de duplicidade do backend
        if (error.code === '23505' || error.message?.includes('unique_violation') || error.message?.includes('Já existe um negócio')) {
          return {
            error: new Error('Já existe um negócio com este título para este contato. Altere o título ou selecione outro contato.')
          };
        }
        return { error };
      }

      return { error: null };
    } catch (e) {
      return { error: e as Error };
    }
  },

  /**
   * Story 2.78 (D2) — o card ABERTO do mesmo contato na etapa de destino, que
   * não seja o card que ela estava movendo. Roda sob RLS (cliente do navegador).
   * `data: null` sem erro = não achou (corrida, permissão).
   */
  async buscarCardAbertoNaEtapa(params: {
    contactId: string;
    stageId: string;
    exceptoId: string;
    organizationId?: string | null;
  }): Promise<{ data: CardAbertoNaEtapa | null; error: Error | null }> {
    try {
      if (!supabase) return { data: null, error: new Error('Supabase não configurado') };
      if (!isValidUUID(params.contactId) || !isValidUUID(params.stageId) || !isValidUUID(params.exceptoId)) {
        return { data: null, error: null };
      }
      let consulta = supabase
        .from('deals')
        .select('id, title, created_at')
        .eq('contact_id', params.contactId)
        .eq('stage_id', params.stageId)
        .is('deleted_at', null)
        .eq('is_won', false)
        .eq('is_lost', false)
        .neq('id', params.exceptoId);
      if (params.organizationId && isValidUUID(params.organizationId)) {
        consulta = consulta.eq('organization_id', params.organizationId);
      }
      const { data, error } = await consulta
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (error) return { data: null, error };
      if (!data) return { data: null, error: null };
      const linha = data as { id: string; title: string | null; created_at: string | null };
      return { data: { id: linha.id, title: linha.title ?? '', createdAt: linha.created_at ?? null }, error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  async delete(id: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      // Items are deleted automatically via CASCADE
      const { error } = await supabase
        .from('deals')
        .delete()
        .eq('id', id);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  async deleteByBoardId(boardId: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      // Items are deleted automatically via CASCADE
      const { error } = await supabase
        .from('deals')
        .delete()
        .eq('board_id', boardId);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  async addItem(dealId: string, item: Omit<DealItem, 'id'>): Promise<{ data: DealItem | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const organizationId = await getCurrentOrganizationId();
      const { data, error } = await supabase
        .from('deal_items')
        .insert({
          deal_id: sanitizeUUID(dealId),
          product_id: sanitizeUUID(item.productId),
          name: item.name,
          quantity: item.quantity,
          price: item.price,
          ...(organizationId ? { organization_id: organizationId } : {}),
        })
        .select()
        .single();

      if (error) return { data: null, error };

      // Update deal value
      await this.recalculateDealValue(dealId);

      return {
        data: {
          id: data.id,
          productId: data.product_id || '',
          name: data.name,
          quantity: data.quantity,
          price: data.price,
        },
        error: null,
      };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  async removeItem(dealId: string, itemId: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const { error } = await supabase
        .from('deal_items')
        .delete()
        .eq('id', itemId);

      if (error) return { error };

      // Update deal value
      await this.recalculateDealValue(dealId);

      return { error: null };
    } catch (e) {
      return { error: e as Error };
    }
  },

  async recalculateDealValue(dealId: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const { data: items } = await supabase
        .from('deal_items')
        .select('price, quantity')
        .eq('deal_id', dealId);

      const newValue = (items || []).reduce((sum, i) => sum + (i.price * i.quantity), 0);

      const { error } = await supabase
        .from('deals')
        .update({ value: newValue, updated_at: new Date().toISOString() })
        .eq('id', dealId);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  // Marcar deal como GANHO
  async markAsWon(dealId: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const { error } = await supabase
        .from('deals')
        .update({
          is_won: true,
          is_lost: false,
          closed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', dealId);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  // Marcar deal como PERDIDO
  async markAsLost(dealId: string, lossReason?: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const updates: Record<string, any> = {
        is_lost: true,
        is_won: false,
        closed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      if (lossReason) {
        updates.loss_reason = lossReason;
      }

      const { error } = await supabase
        .from('deals')
        .update(updates)
        .eq('id', dealId);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  // Reabrir deal fechado
  async reopen(dealId: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const { error } = await supabase
        .from('deals')
        .update({
          is_won: false,
          is_lost: false,
          closed_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', dealId);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },
};
