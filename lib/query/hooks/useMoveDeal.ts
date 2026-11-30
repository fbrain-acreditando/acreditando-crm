/**
 * Unified hook for moving deals between stages
 * 
 * This is the SINGLE SOURCE OF TRUTH for deal movement logic.
 * Use this hook everywhere instead of calling updateDeal/updateDealStatus directly.
 * 
 * Features:
 * - Detects won/lost stages via linkedLifecycleStage
 * - Creates activity history entries
 * - Updates contact lifecycle stage (LinkedStage automation)
 * - Creates deal in next board (NextBoard automation)
 * - Optimistic updates for instant UI feedback
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { queryKeys, DEALS_VIEW_KEY } from '../queryKeys';
import { dealsService } from '@/lib/supabase';
import { boardsService } from '@/lib/supabase/boards'; // Added
import { activitiesService } from '@/lib/supabase/activities';
import { contactsService } from '@/lib/supabase/contacts';
import { useOptionalToast } from '@/context/ToastContext';
import {
  deveAvisarDeFalha,
  ehCardRepetidoNaEtapa,
  mensagemDeCardRepetidoSemJanela,
  mensagemDeFalhaAoMover,
  nomeDoEstagioDestino,
  resumoTecnico,
} from '@/features/deals/avisoDeMovimentacao';
import { useCardRepetido } from '@/store/cardRepetido';
import type { Deal, DealView, Board, Activity } from '@/types';
import { preservaVendaAoArquivar } from '@/features/deals/arquivamentoDeCard';

interface MoveDealParams {
  dealId: string;
  targetStageId: string;
  lossReason?: string;
  /**
   * Story 2.67 — onde a pessoa mora, digitado na janela de perda. Vai no MESMO
   * update da mudança de coluna (nunca numa 2ª escrita). Truthy: ausente ou
   * vazio ⇒ a chave não entra no update e o local já gravado fica como está
   * (o local é da pessoa; apagar é só pelo card).
   */
  leadLocation?: string;
  /**
   * Story 2.67 (S9) — observação da perda. É da PERDA: toda perda grava
   * `lossNote` (o texto, ou `null` quando vazio), para a observação de uma
   * perda antiga não aparecer ao lado de um motivo novo. Fora da perda, ignorada.
   */
  lossNote?: string;
  // Context needed for automations
  deal: Deal | DealView;
  board: Board;
  lifecycleStages?: { id: string; name: string }[];
  explicitWin?: boolean;
  explicitLost?: boolean;
}

interface MoveDealResult {
  dealId: string;
  newStatus: string;
  isWon?: boolean;
  isLost?: boolean;
}

// Context type for optimistic updates
interface MoveDealContext {
  previousDeals: DealView[] | undefined;
}

/**
 * Hook React `useMoveDeal` que encapsula uma lógica reutilizável.
 * @returns {UseMutationResult<MoveDealResult, Error, MoveDealParams, MoveDealContext>} Retorna um valor do tipo `UseMutationResult<MoveDealResult, Error, MoveDealParams, MoveDealContext>`.
 */
export const useMoveDeal = () => {
  const queryClient = useQueryClient();
  // `useOptionalToast` (e não `useToast`) de propósito: este hook é exercitado em
  // teste sem ToastProvider, e um erro "must be used within a ToastProvider"
  // DENTRO do tratamento de falha trocaria o card silencioso por tela branca.
  const { showToast } = useOptionalToast();

  return useMutation<MoveDealResult, Error, MoveDealParams, MoveDealContext>({
    mutationFn: async ({ dealId, targetStageId, lossReason, leadLocation, lossNote, deal, board, lifecycleStages, explicitWin, explicitLost }) => {
      const targetStage = board.stages.find(s => s.id === targetStageId);

      // Determine isWon/isLost based on params OR linkedLifecycleStage
      let isWon: boolean | undefined;
      let isLost: boolean | undefined;
      let closedAt: string | null | undefined;

      if (explicitWin) {
        isWon = true;
        isLost = false;
        closedAt = new Date().toISOString();
      } else if (explicitLost) {
        isLost = true;
        isWon = false;
        closedAt = new Date().toISOString();
      } else if (
        // Prefer explicit won/lost stages when configured on the board.
        // Fallback to lifecycle hints ONLY when the board doesn't define won/lost IDs.
        (
          board.wonStageId
            ? targetStageId === board.wonStageId
            : (board.linkedLifecycleStage !== 'CUSTOMER' && targetStage?.linkedLifecycleStage === 'CUSTOMER')
        )
      ) {
        isWon = true;
        isLost = false;
        closedAt = new Date().toISOString();
      } else if (
        (board.lostStageId ? targetStageId === board.lostStageId : targetStage?.linkedLifecycleStage === 'OTHER')
      ) {
        isLost = true;
        isWon = false;
        closedAt = new Date().toISOString();
      } else if (preservaVendaAoArquivar(targetStage)) {
        // ARQUIVAR ≠ REABRIR (story 2.40).
        //
        // `Clientes`, `Profissional` e `Projeto Social` não são etapa de funil,
        // são CATEGORIA. Mover uma venda ganha para lá é dizer "esta pessoa
        // agora é cliente" — não é reabrir a negociação. O ramo de baixo apagava
        // `is_won` e `closed_at` nesses casos, e já mordeu 4 vezes (lote de
        // 13/08 11:53). Aqui o card muda de coluna e a venda fica de pé:
        // deixamos `isWon`/`isLost`/`closedAt` como `undefined`, que o objeto de
        // updates abaixo não inclui.
      } else {
        // Moving to a regular stage - reopen if was closed
        if (deal.isWon || deal.isLost) {
          isWon = false;
          isLost = false;
          closedAt = null;
        }
      }

      // Story 2.67 (S9) — é perda quando o card fica perdido E veio um motivo
      // (o modal sempre manda um: até o "Pular" grava "Não informado").
      const ehPerda = isLost === true && Boolean(lossReason);

      // Build updates object
      const updates: Partial<Deal> = {
        status: targetStageId,
        lastStageChangeDate: new Date().toISOString(),
        ...(lossReason && { lossReason }),
        // Story 2.67 — truthy, como o `lossReason`: texto vazio não apaga o local
        // anterior (apagar é só pela edição no card, AC3).
        ...(leadLocation && { leadLocation }),
        // Story 2.67 (S9) — a observação é regravada em TODA perda; vazia = null.
        ...(ehPerda && { lossNote: lossNote || null }),
        ...(isWon !== undefined && { isWon }),
        ...(isLost !== undefined && { isLost }),
        ...(closedAt !== undefined && { closedAt: closedAt as string }),
      };

      // 1. Update the deal
      // #region agent log
      if (process.env.NODE_ENV !== 'production') {
        const logData = {
          dealId: dealId.slice(0, 8),
          targetStageId: targetStageId.slice(0, 8),
          updates: { status: targetStageId.slice(0, 8), isWon, isLost },
        };
        console.log(`[useMoveDeal] 📤 Sending update to server`, logData);
      }
      // #endregion
      
      const { error: dealError } = await dealsService.update(dealId, updates);
      if (dealError) {
        // #region agent log
        if (process.env.NODE_ENV !== 'production') {
          const logData = { dealId: dealId.slice(0, 8), error: String(dealError) };
          console.log(`[useMoveDeal] ❌ Server update failed`, logData);
        }
        // #endregion
        throw dealError;
      }
      
      // #region agent log
      if (process.env.NODE_ENV !== 'production') {
        const logData = { dealId: dealId.slice(0, 8), targetStageId: targetStageId.slice(0, 8) };
        console.log(`[useMoveDeal] ✅ Server update confirmed`, logData);
      }
      // #endregion

      // 2. Create activity "Moveu para X" (fire and forget - don't block UI)
      const stageLabel = targetStage?.label || targetStageId;
      activitiesService.create({
        dealId,
        dealTitle: deal.title,
        type: 'STATUS_CHANGE',
        title: `Moveu para ${stageLabel}`,
        // Story 2.67 — histórico; a fonte de verdade são as colunas.
        description: lossReason
          ? [
              `Motivo da perda: ${lossReason}`,
              leadLocation ? `Onde mora: ${leadLocation}` : '',
              ehPerda && lossNote ? `Observação: ${lossNote}` : '',
            ].filter(Boolean).join(' · ')
          : undefined,
        date: new Date().toISOString(),
        completed: true,
        user: { name: 'Sistema', avatar: '' },
      } as Omit<Activity, 'id' | 'createdAt'>).catch(console.error);

      // 3. LinkedStage: Update contact stage when moving to linked column
      if (targetStage?.linkedLifecycleStage && deal.contactId) {
        const lifecycleStageName =
          lifecycleStages?.find(ls => ls.id === targetStage.linkedLifecycleStage)?.name ||
          targetStage.linkedLifecycleStage;

        contactsService.update(deal.contactId, {
          stage: targetStage.linkedLifecycleStage
        }).catch(console.error);

        activitiesService.create({
          dealId,
          dealTitle: deal.title,
          type: 'STATUS_CHANGE',
          title: `Contato promovido para ${lifecycleStageName}`,
          description: `Automático via LinkedStage da etapa "${targetStage.label}"`,
          date: new Date().toISOString(),
          completed: true,
          user: { name: 'Sistema', avatar: '' },
        } as Omit<Activity, 'id' | 'createdAt'>).catch(console.error);
      }

      // 4. NextBoard Automation (async, don't block)
      const isSuccessStage =
        isWon ||
        targetStage?.linkedLifecycleStage === 'MQL' ||
        targetStage?.linkedLifecycleStage === 'SALES_QUALIFIED';

      if (isSuccessStage && board.nextBoardId) {
        (async () => {
          try {
            const targetBoard = await boardsService.get(board.nextBoardId!);
            if (targetBoard && targetBoard.stages.length > 0) {
              const entryStageId = targetBoard.stages[0].id;

              const { error: copyError } = await dealsService.create({
                title: deal.title,
                value: deal.value,
                contactId: deal.contactId,
                boardId: targetBoard.id,
                // Status/stage devem refletir o board de destino (não o stage do board anterior)
                status: entryStageId,
                priority: deal.priority,
                // Compat: DealView/Deal ainda pode ter companyId legado
                clientCompanyId: deal.clientCompanyId ?? deal.companyId,
                ownerId: deal.ownerId,
                owner: deal.owner || { name: 'Unknown', avatar: '' },
                items: deal.items || [],
                tags: deal.tags || [],
                // Rastreabilidade (ajuda também a prevenir duplicidade no futuro)
                customFields: {
                  originDealId: deal.id,
                  originBoardId: board.id,
                  originAutomation: 'NEXT_BOARD',
                },
                updatedAt: new Date().toISOString(),
                isWon: false,
                isLost: false,
                probability: 0,
              });

              if (!copyError) {
                // O deal criado pela automação NÃO tem update otimista — sem esta
                // reconciliação (targeted) ele só apareceria no board de destino após F5.
                queryClient.invalidateQueries({ queryKey: queryKeys.deals.all });
                await activitiesService.create({
                  dealId,
                  dealTitle: deal.title,
                  type: 'STATUS_CHANGE',
                  title: `Enviado para ${targetBoard.name}`,
                  description: `Automação: Ao ganhar neste board, criou carta em "${targetBoard.name}"`,
                  date: new Date().toISOString(),
                  completed: true,
                  user: { name: 'Sistema', avatar: '' },
                } as Omit<Activity, 'id' | 'createdAt'>);
                queryClient.invalidateQueries({ queryKey: queryKeys.activities.all });
              }
            }
          } catch (err) {
            console.error('[Automation] Failed to move to next board:', err);
          }
        })();
      }

      return { dealId, newStatus: targetStageId, isWon, isLost };
    },

    // Optimistic update: update UI instantly before server responds
    onMutate: async ({ dealId, targetStageId, deal, explicitWin, explicitLost, board, lossReason, leadLocation, lossNote }) => {
      // #region agent log
      if (process.env.NODE_ENV !== 'production') {
        const logData = {
          dealId: dealId.slice(0, 8),
          targetStageId: targetStageId.slice(0, 8),
          currentStatus: deal.status?.slice(0, 8) || 'null',
        };
        console.log(`[useMoveDeal] 🚀 Starting optimistic update`, logData);
      }
      // #endregion
      
      // Cancel any outgoing refetches
      await queryClient.cancelQueries({ queryKey: queryKeys.deals.all });

      // Snapshot previous state - usa DEALS_VIEW_KEY (única fonte de verdade)
      const previousDeals = queryClient.getQueryData<DealView[]>(DEALS_VIEW_KEY);

      // Determine new status
      const targetStage = board.stages.find(s => s.id === targetStageId);
      const isWon =
        explicitWin
        || (
          board.wonStageId
            ? targetStageId === board.wonStageId
            : (board.linkedLifecycleStage !== 'CUSTOMER' && targetStage?.linkedLifecycleStage === 'CUSTOMER')
        );
      const isLost =
        explicitLost
        || (board.lostStageId ? targetStageId === board.lostStageId : targetStage?.linkedLifecycleStage === 'OTHER');

      // Story 2.67 — o card mostra local e observação sem F5. A observação
      // segue a mesma regra do servidor (S9): toda perda a substitui.
      const extrasDaPerda: Partial<Deal> = {
        ...(leadLocation && { leadLocation }),
        ...(isLost && lossReason && { lossNote: lossNote || undefined }),
      };

      // Optimistically update APENAS DEALS_VIEW_KEY (única fonte de verdade)
      queryClient.setQueryData<DealView[]>(DEALS_VIEW_KEY, (old) => {
        if (!old) return old;
        
        const dealInCache = old.find(d => d.id === dealId);
        // #region agent log
        if (process.env.NODE_ENV !== 'production') {
          const logData = {
            cacheSize: old.length,
            dealFound: !!dealInCache,
            currentStatus: dealInCache?.status?.slice(0, 8) || 'null',
          };
          console.log(`[useMoveDeal] 📊 Processing DEALS_VIEW_KEY cache`, logData);
        }
        // #endregion
        
        return old.map(d => {
          if (d.id === dealId) {
            const newDeal = {
              ...d,
              status: targetStageId,
              lastStageChangeDate: new Date().toISOString(),
              isWon: isWon ?? d.isWon,
              isLost: isLost ?? d.isLost,
              ...extrasDaPerda,
              updatedAt: new Date().toISOString(),
            };
            // #region agent log
            if (process.env.NODE_ENV !== 'production') {
              const logData = {
                dealId: dealId.slice(0, 8),
                oldStatus: d.status?.slice(0, 8) || 'null',
                newStatus: targetStageId.slice(0, 8),
                updatedAt: newDeal.updatedAt,
              };
              console.log(`[useMoveDeal] ✅ Optimistic update applied`, logData);
            }
            // #endregion
            return newDeal;
          }
          return d;
        });
      });

      // Também atualizar o detail cache se existir
      queryClient.setQueryData<Deal>(queryKeys.deals.detail(dealId), (old) => {
        if (!old) return old;
        return {
          ...old,
          status: targetStageId,
          lastStageChangeDate: new Date().toISOString(),
          isWon: isWon ?? old.isWon,
          isLost: isLost ?? old.isLost,
          ...extrasDaPerda,
          updatedAt: new Date().toISOString(),
        };
      });

      return { previousDeals };
    },

    // Rollback on error — E O AVISO (story 2.37)
    //
    // 🛑 Até 13/08 este bloco recebia o erro como `_err` e o DESCARTAVA: o card
    // voltava para a coluna de origem e nada era dito. A Fernanda moveu um card
    // às 14:58, saiu para apresentar a um casal, e só ~1h30 depois viu o card
    // fora do lugar — refez o trabalho e, ao refazer, SOBRESCREVEU o motivo da
    // perda (`vaquinha` -> `pedido de ajuda`).
    //
    // 📌 Era a pendência nº 3 do CRM, registrada em 12/08 como "próxima
    // armadilha da mesma família". Mordeu no dia seguinte. Silêncio em
    // tratamento de erro não é neutro: transforma falha do sistema em
    // desconfiança da gravação.
    onError: (erro, variables, context) => {
      if (context?.previousDeals) {
        queryClient.setQueryData(DEALS_VIEW_KEY, context.previousDeals);
      }

      // O detalhe técnico continua existindo — só não vai para a tela dela.
      console.error('[useMoveDeal] falha ao mover card:', resumoTecnico(erro));

      // Abortar por navegação/desmontagem não é falha de gravação: avisar aí
      // ensinaria a ignorar o aviso.
      if (deveAvisarDeFalha(erro)) {
        const nomeDoEstagio = nomeDoEstagioDestino(variables?.board, variables?.targetStageId);

        // Story 2.78 — o banco recusou porque o lead JÁ TEM um card aberto nesta
        // etapa. "Tente de novo" nunca funciona aqui: em vez do aviso da 2.37,
        // a janela que oferece abrir o card existente ou juntar os dois.
        if (ehCardRepetidoNaEtapa(erro)) {
          return avisarCardRepetido(variables, nomeDoEstagio, showToast);
        }

        showToast(mensagemDeFalhaAoMover(nomeDoEstagio), 'error');
      }
    },

    // Only refetch deals on success (not contacts, not activities)
    // NOTE: We DON'T invalidate here to avoid race condition with Realtime.
    // The Realtime UPDATE event will handle synchronization.
    // Invalidating here causes the deal to "jump back" because:
    // 1. Optimistic update moves deal visually
    // 2. Server confirms update
    // 3. onSettled invalidates → refetch (may get stale data if timing is off)
    // 4. Realtime UPDATE arrives → invalidates again → refetch (may overwrite with old data)
    // By skipping invalidation here, we let Realtime handle sync naturally.
    onSettled: () => {
      // #region agent log
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[useMoveDeal] ⏸️ onSettled called (skipping invalidation, waiting for Realtime)`);
      }
      // #endregion
      // Let Realtime handle synchronization - it will invalidate when the UPDATE event arrives
    },
  });
};

/**
 * Story 2.78 (D2/D3) — acha o card que já está na etapa e abre a janela.
 *
 * Não achou (corrida, permissão), falhou a busca ou não há janela montada ⇒
 * toast que diz onde procurar. Nunca silêncio e nunca "tente de novo".
 */
async function avisarCardRepetido(
  variables: MoveDealParams | undefined,
  nomeDoEstagio: string | null,
  showToast: (mensagem: string, tipo?: 'success' | 'error' | 'info' | 'warning') => void
): Promise<void> {
  const semJanela = () => showToast(mensagemDeCardRepetidoSemJanela(nomeDoEstagio), 'error');
  const deal = variables?.deal;
  if (!variables || !deal?.contactId) return semJanela();

  try {
    const { data: existente, error } = await dealsService.buscarCardAbertoNaEtapa({
      contactId: deal.contactId,
      stageId: variables.targetStageId,
      exceptoId: variables.dealId,
      organizationId: deal.organizationId ?? null,
    });
    const estado = useCardRepetido.getState();
    if (error || !existente || estado.janelasMontadas === 0) return semJanela();

    const contactName = (deal as Partial<DealView>).contactName;
    estado.abrir({
      perdedorId: variables.dealId,
      nomeDoLead: contactName?.trim() || deal.title || '',
      estagioId: variables.targetStageId,
      nomeDoEstagio,
      existente,
    });
  } catch (e) {
    console.error('[useMoveDeal] falha ao procurar o card repetido:', resumoTecnico(e));
    semJanela();
  }
}

/**
 * Hook React `useMoveDealSimple` que encapsula uma lógica reutilizável.
 *
 * @param {Board | null} board - Parâmetro `board`.
 * @param {{ id: string; name: string; }[] | undefined} lifecycleStages - Parâmetro `lifecycleStages`.
 * @returns {{ moveDeal: (deal: Deal | DealView, targetStageId: string, lossReason?: string | undefined, explicitWin?: boolean | undefined, explicitLost?: boolean | undefined) => Promise<...>; isMoving: boolean; error: Error | null; }} Retorna um valor do tipo `{ moveDeal: (deal: Deal | DealView, targetStageId: string, lossReason?: string | undefined, explicitWin?: boolean | undefined, explicitLost?: boolean | undefined) => Promise<...>; isMoving: boolean; error: Error | null; }`.
 */
export const useMoveDealSimple = (
  board: Board | null,
  lifecycleStages?: { id: string; name: string }[]
) => {
  const moveDealMutation = useMoveDeal();

  const moveDeal = async (
    deal: Deal | DealView,
    targetStageId: string,
    lossReason?: string,
    explicitWin?: boolean,
    explicitLost?: boolean,
    // Story 2.66/2.67 — 6º e 7º parâmetros OPCIONAIS, no fim, para não quebrar
    // as chamadas posicionais que já existem (5 ou 6 argumentos).
    leadLocation?: string,
    lossNote?: string
  ) => {
    if (!board) {
      console.error('[useMoveDealSimple] No board provided');
      return;
    }

    return moveDealMutation.mutateAsync({
      dealId: deal.id,
      targetStageId,
      lossReason,
      // Só entram quando vieram: chamada antiga (5 argumentos) gera o mesmo objeto.
      ...(leadLocation !== undefined && { leadLocation }),
      ...(lossNote !== undefined && { lossNote }),
      deal,
      board,
      lifecycleStages,
      explicitWin,
      explicitLost,
    });
  };

  return {
    moveDeal,
    isMoving: moveDealMutation.isPending,
    error: moveDealMutation.error,
  };
};
