/**
 * POST /api/cron/autor-da-mensagem — story 2.80.
 *
 * Chamada pelo `pg_cron` (via `pg_net`) só quando há pendência. Sem a senha certa responde
 * 401 antes de tocar no banco ou na API. Nada de segredo, telefone ou texto em log.
 *
 * `{"tipo":"reabrir","conversa":"todas"}` (ou o id da conversa) dá 5 tentativas novas ao que
 * esgotou por não ter sido possível ler.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createStaticAdminClient } from '@/lib/supabase/staticAdminClient';
import { reabrir, rodar } from '@/lib/messaging/autoria/rodada';

export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function senhaConfere(recebida: string | null): boolean {
  const segredo = process.env.CRON_SECRET;
  if (!segredo || !recebida) return false;
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(recebida), h(`Bearer ${segredo}`));
}

export async function POST(request: Request) {
  if (!senhaConfere(request.headers.get('authorization'))) return json({ error: 'Unauthorized' }, 401);

  const corpo = (await request.json().catch(() => null)) as { tipo?: unknown; conversa?: unknown } | null;
  const tipo = corpo?.tipo;
  if (tipo === 'reabrir') {
    const c = corpo?.conversa;
    if (c !== 'todas' && !(typeof c === 'string' && UUID.test(c))) return json({ error: 'conversa inválida' }, 400);
    try {
      return json({ reabertas: await reabrir(createStaticAdminClient(), c === 'todas' ? null : c) });
    } catch (e) {
      console.error('[autor-da-mensagem] reabrir falhou', (e as Error)?.name ?? 'Erro');
      return json({ error: 'Internal server error' }, 500);
    }
  }
  if (tipo !== 'rotina' && tipo !== 'historico') return json({ error: 'tipo inválido' }, 400);

  try {
    return json(await rodar(createStaticAdminClient(), tipo));
  } catch (e) {
    // Só o nome da classe: a mensagem pode trazer dado.
    console.error('[autor-da-mensagem] falhou', (e as Error)?.name ?? 'Erro');
    return json({ error: 'Internal server error' }, 500);
  }
}
