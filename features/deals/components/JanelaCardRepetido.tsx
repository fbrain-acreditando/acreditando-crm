'use client';

/**
 * Story 2.78 (D3/D6) — a janela "este lead já tem um card nesta etapa".
 *
 * Montada UMA vez no `ProtectedShell`, por isso aparece igual no arrastar do
 * quadro, na barra de etapas do card e no cockpit: os três passam pelo mesmo
 * `onError` do `useMoveDeal`, que escreve no estado `useCardRepetido`.
 *
 * - **Abrir o card existente**: `/boards?deal=<id>` (story 2.27/2.74) — abre o
 *   `DealDetailModal` desse card, inclusive no lugar de outro card aberto.
 * - **Juntar os dois cards**: `POST /api/deals/juntar-repetido`. Fica o card
 *   que já está na etapa; sai o que ela estava movendo.
 */
import React, { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/components/ui/Modal';
import { useOptionalToast } from '@/context/ToastContext';
import { queryKeys, DEALS_VIEW_KEY } from '@/lib/query/queryKeys';
import { useCardRepetido } from '@/store/cardRepetido';
import {
  dataCurtaDeBrasilia,
  mensagemDeCardsJuntados,
  tituloDaJanelaDeCardRepetido,
} from '@/features/deals/avisoDeMovimentacao';
import type { DealView } from '@/types';

/** Texto quando a rota não respondeu com uma explicação própria. */
export const ERRO_GENERICO_AO_JUNTAR = 'Não deu para juntar os cards agora. Nada foi apagado.';

export function JanelaCardRepetido() {
  const pendente = useCardRepetido((s) => s.pendente);
  const fechar = useCardRepetido((s) => s.fechar);
  const registrarJanela = useCardRepetido((s) => s.registrarJanela);
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const { showToast } = useOptionalToast();
  const [juntando, setJuntando] = useState(false);

  useEffect(() => registrarJanela(), [registrarJanela]);

  if (!pendente) return null;

  const { existente, perdedorId, nomeDoEstagio } = pendente;
  const criadoEm = dataCurtaDeBrasilia(existente.createdAt);

  const abrirExistente = () => {
    fechar();
    router.push(`/boards?deal=${encodeURIComponent(existente.id)}`);
  };

  const juntar = async () => {
    if (juntando) return;
    setJuntando(true);
    try {
      const resposta = await fetch('/api/deals/juntar-repetido', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ perdedorId, sobreviventeId: existente.id }),
      });
      const corpo = (await resposta.json().catch(() => null)) as { error?: string } | null;
      if (!resposta.ok) {
        showToast(corpo?.error || ERRO_GENERICO_AO_JUNTAR, 'error');
        return;
      }

      // O card que saiu some do quadro sem recarregar (soft delete).
      queryClient.setQueryData<DealView[]>(DEALS_VIEW_KEY, (old) =>
        old ? old.filter((d) => d.id !== perdedorId) : old
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.deals.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.activities.all });

      showToast(mensagemDeCardsJuntados(nomeDoEstagio), 'success');
      fechar();

      // D6 — se o card que saiu estava aberto, abre o que ficou no lugar.
      const cardAbertoId = useCardRepetido.getState().cardAbertoId;
      if (pathname?.startsWith(`/deals/${perdedorId}`)) {
        router.push(`/deals/${encodeURIComponent(existente.id)}/cockpit`);
      } else if (cardAbertoId === perdedorId) {
        router.push(`/boards?deal=${encodeURIComponent(existente.id)}`);
      }
    } catch {
      showToast(ERRO_GENERICO_AO_JUNTAR, 'error');
    } finally {
      setJuntando(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={fechar}
      title={tituloDaJanelaDeCardRepetido(pendente.nomeDoLead, nomeDoEstagio)}
      size="md"
    >
      <div className="space-y-4">
        <p className="text-sm text-slate-700 dark:text-slate-300">
          <span className="font-semibold">“{existente.title || 'Card sem título'}”</span>
          {criadoEm ? `, criado em ${criadoEm}.` : '.'}
        </p>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Não dá para ter dois cards abertos do mesmo lead na mesma etapa. Abra o card que já está lá
          ou junte os dois: o card que você estava movendo sai, e notas, atividades, arquivos,
          produtos e etiquetas passam para o card que já está na etapa.
        </p>
        <div className="flex flex-col sm:flex-row gap-2 pt-2">
          <button
            type="button"
            onClick={abrirExistente}
            disabled={juntando}
            className="flex-1 px-4 py-2.5 rounded-lg text-sm font-medium text-slate-700 dark:text-slate-200
                       border border-slate-200 dark:border-white/10 hover:bg-slate-100 dark:hover:bg-white/5
                       disabled:opacity-50 transition-colors focus-visible-ring"
          >
            Abrir o card existente
          </button>
          <button
            type="button"
            onClick={juntar}
            disabled={juntando}
            className="flex-1 px-4 py-2.5 rounded-lg text-sm font-bold text-white bg-primary-600
                       hover:bg-primary-500 disabled:opacity-50 disabled:cursor-not-allowed transition-all
                       focus-visible-ring"
          >
            {juntando ? 'Juntando…' : 'Juntar os dois cards'}
          </button>
          <button
            type="button"
            onClick={fechar}
            disabled={juntando}
            className="px-4 py-2.5 rounded-lg text-sm font-medium text-slate-600 dark:text-slate-400
                       hover:bg-slate-100 dark:hover:bg-white/5 disabled:opacity-50 transition-colors
                       focus-visible-ring"
          >
            Cancelar
          </button>
        </div>
      </div>
    </Modal>
  );
}

export default JanelaCardRepetido;
