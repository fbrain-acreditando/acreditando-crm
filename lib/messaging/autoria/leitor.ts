/**
 * Story 2.80 — lê páginas da conversa na IA do WhatsApp. O token só entra no cabeçalho:
 * nunca em log, erro ou retorno.
 */
import { GPTMAKER_API_BASE } from '@/lib/messaging/providers/whatsapp/gptmaker.provider';
import type { ItemDaApi } from './regra';

export const POR_PAGINA = 50;
export const TEMPO_POR_CHAMADA_MS = 6_000;

export type Pagina =
  | { tipo: 'ok'; itens: ItemDaApi[] }
  /** 429 ou rede: falha geral. Pausa, sem gastar tentativa. */
  | { tipo: 'pausa'; codigo: string }
  /** 401/403: para tudo. */
  | { tipo: 'parar'; codigo: string }
  /** 5xx, tempo, 404, formato: pode ser só desta conversa. Quem decide é a rodada. */
  | { tipo: 'erro'; codigo: string };

const texto = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function lerItens(corpo: unknown): ItemDaApi[] | null {
  const lista = Array.isArray(corpo) ? corpo : (corpo as { data?: unknown } | null)?.data;
  if (!Array.isArray(lista)) return null;
  const itens: ItemDaApi[] = [];
  for (const bruto of lista as Array<Record<string, unknown> | null>) {
    const id = texto(bruto?.id);
    const t = bruto?.time;
    const time = typeof t === 'number' ? t : typeof t === 'string' ? Date.parse(t) : NaN;
    // Item sem id ou hora: a página não serve para provar "não achada".
    if (!bruto || !id || !Number.isFinite(time)) return null;
    const meta = (bruto.metadata ?? {}) as Record<string, unknown>;
    itens.push({
      id, time,
      role: texto(bruto.role) ?? '',
      type: texto(bruto.type),
      agentId: texto(bruto.agentId),
      senderName: texto(meta.senderName),
      notificacao: texto(bruto.conversationNotificationType),
    });
  }
  // A API manda cada página da mais ANTIGA para a mais nova, às vezes com uma inversão de
  // menos de 2 s (GET de 04/12/2026). A página 1 é o bloco mais novo. Recusar a ordem parou
  // toda a leitura em produção. Ordenamos por hora, da mais nova para a mais antiga; a rodada
  // só usa o id e o menor horário, então a ordem não muda o resultado.
  itens.sort((x, y) => y.time - x.time);
  return itens;
}

export async function lerPagina(
  token: string, chatId: string, pagina: number, tempoMs: number, buscar: typeof fetch = fetch,
): Promise<Pagina> {
  let corpo: string;
  try {
    const res = await buscar(
      `${GPTMAKER_API_BASE}/v2/chat/${encodeURIComponent(chatId)}/messages?page=${pagina}&pageSize=${POR_PAGINA}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(tempoMs) },
    );
    const codigo = `http_${res.status}`;
    if (res.status === 401 || res.status === 403) return { tipo: 'parar', codigo };
    if (res.status === 429) return { tipo: 'pausa', codigo };
    if (!res.ok) return { tipo: 'erro', codigo };
    corpo = await res.text();
  } catch (e) {
    // Só o código: a mensagem do erro pode trazer a URL (telefone).
    return (e as Error)?.name === 'TimeoutError' ? { tipo: 'erro', codigo: 'tempo' } : { tipo: 'pausa', codigo: 'rede' };
  }
  try {
    const itens = lerItens(JSON.parse(corpo));
    return itens ? { tipo: 'ok', itens } : { tipo: 'erro', codigo: 'formato' };
  } catch {
    return { tipo: 'erro', codigo: 'formato' };
  }
}
