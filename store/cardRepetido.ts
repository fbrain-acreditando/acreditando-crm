/**
 * @fileoverview Estado da janela "card repetido na etapa" (story 2.78, D3)
 *
 * Ponto ÚNICO: o `onError` do `useMoveDeal` (quadro, barra de etapas do card e
 * cockpit) escreve aqui; a janela, montada uma vez no `ProtectedShell`, lê.
 *
 * `janelasMontadas` existe para o `onError` saber se há quem mostre a janela.
 * Sem janela montada ele cai no toast — nunca silêncio.
 *
 * `cardAbertoId` é o card aberto no `DealDetailModal` agora: depois de juntar,
 * se o card que saiu era o aberto, a janela abre o que ficou no lugar (D6).
 */
import { create } from 'zustand';

export interface CardRepetidoPendente {
  /** O card que ela estava movendo (sai, se ela juntar). */
  perdedorId: string;
  /** Nome do lead (ou título do card) para o título da janela. */
  nomeDoLead: string;
  /** Etapa de destino. */
  estagioId: string;
  nomeDoEstagio: string | null;
  /** O card que já está na etapa (fica, se ela juntar). */
  existente: { id: string; title: string; createdAt: string | null };
}

interface CardRepetidoState {
  pendente: CardRepetidoPendente | null;
  janelasMontadas: number;
  cardAbertoId: string | null;
  abrir: (p: CardRepetidoPendente) => void;
  fechar: () => void;
  /** Chamado pela janela ao montar; devolve a função de desmontar. */
  registrarJanela: () => () => void;
  definirCardAberto: (id: string | null) => void;
}

export const useCardRepetido = create<CardRepetidoState>((set) => ({
  pendente: null,
  janelasMontadas: 0,
  cardAbertoId: null,
  abrir: (p) => set({ pendente: p }),
  fechar: () => set({ pendente: null }),
  registrarJanela: () => {
    set((s) => ({ janelasMontadas: s.janelasMontadas + 1 }));
    return () => set((s) => ({ janelasMontadas: Math.max(0, s.janelasMontadas - 1) }));
  },
  definirCardAberto: (id) => set({ cardAbertoId: id }),
}));
