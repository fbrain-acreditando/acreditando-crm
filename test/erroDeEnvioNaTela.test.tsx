/**
 * Story 2.83, AC13 — a recusa da conversa aposentada aparece na tela com o texto do
 * D5. O app troca os outros erros de envio por uma mensagem genérica.
 */
import React from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: null, loading: false }) }));

import { queryClient } from '@/lib/query';
import { useRetryMessage, useSendMessage } from '@/lib/query/hooks/useMessagingMessagesQuery';
import { useNotificationStore } from '@/lib/stores';
import { CODIGO_CONVERSA_SUCEDIDA, TEXTO_CONVERSA_SUCEDIDA } from '@/lib/messaging/conversa-sem-telefone';

const addNotification = vi.fn();
const original = useNotificationStore.getState().addNotification;

beforeEach(() => {
  addNotification.mockClear();
  useNotificationStore.setState({ addNotification } as never);
});
afterEach(() => {
  useNotificationStore.setState({ addNotification: original });
  vi.unstubAllGlobals();
});

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
const responder = (corpo: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(corpo), { status: 409 })));
const RECUSA = { code: CODIGO_CONVERSA_SUCEDIDA, message: TEXTO_CONVERSA_SUCEDIDA };

it('envio recusado ⇒ mostra o texto que aponta o outro card', async () => {
  responder(RECUSA);
  const { result } = renderHook(() => useSendMessage(), { wrapper });
  await act(() => result.current.mutateAsync({ conversationId: 'c', content: { type: 'text', text: 'oi' } }).catch(() => undefined));
  expect(addNotification).toHaveBeenCalledWith(expect.objectContaining({ message: TEXTO_CONVERSA_SUCEDIDA }));
});

it('reenvio recusado ⇒ o mesmo texto', async () => {
  responder(RECUSA);
  const { result } = renderHook(() => useRetryMessage(), { wrapper });
  await act(() => result.current.mutateAsync('m').catch(() => undefined));
  expect(addNotification).toHaveBeenCalledWith(expect.objectContaining({ message: TEXTO_CONVERSA_SUCEDIDA }));
});

it('outro erro continua genérico', async () => {
  responder({ message: 'detalhe interno' });
  const { result } = renderHook(() => useSendMessage(), { wrapper });
  await act(() => result.current.mutateAsync({ conversationId: 'c', content: { type: 'text', text: 'oi' } }).catch(() => undefined));
  expect(addNotification).toHaveBeenCalledTimes(1);
  expect(addNotification.mock.calls[0][0].message).not.toContain('detalhe interno');
});
