/**
 * Juntar o card repetido na etapa — story 2.78 (D5).
 *
 * POST /api/deals/juntar-repetido  `{ perdedorId, sobreviventeId }`
 *
 * Fica o card que já está na etapa (`sobreviventeId`); sai o card que ela
 * estava movendo (`perdedorId`, soft delete). A regra mora em
 * `lib/deals/juntarCardRepetido.ts`.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createStaticAdminClient } from '@/lib/supabase/staticAdminClient';
import { isAllowedOrigin } from '@/lib/security/sameOrigin';
import { ehUuid, juntarCardRepetido } from '@/lib/deals/juntarCardRepetido';

export async function POST(req: Request) {
  if (!isAllowedOrigin(req)) return NextResponse.json(
      { error: 'O pedido foi recusado por segurança. Recarregue a página e tente de novo.' },
      { status: 403 }
    );

  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Sua sessão expirou. Entre de novo no CRM.' }, { status: 401 });

    const { data: profile } = await supabase
      .from('profiles')
      .select('organization_id')
      .eq('id', user.id)
      .maybeSingle();
    const orgId = (profile as { organization_id?: string | null } | null)?.organization_id;
    if (!orgId) return NextResponse.json({ error: 'Não encontramos o seu perfil. Entre de novo no CRM.' }, { status: 404 });

    let corpo: Record<string, unknown> | null = null;
    try {
      corpo = (await req.json()) as Record<string, unknown>;
    } catch {
      corpo = null;
    }
    const perdedorId = corpo?.perdedorId;
    const sobreviventeId = corpo?.sobreviventeId;
    if (!ehUuid(perdedorId) || !ehUuid(sobreviventeId)) {
      return NextResponse.json({ error: 'Cards inválidos.' }, { status: 422 });
    }

    const resultado = await juntarCardRepetido({
      db: supabase,
      admin: createStaticAdminClient(),
      orgId,
      userId: user.id,
      perdedorId,
      sobreviventeId,
    });
    return NextResponse.json(resultado.corpo, { status: resultado.status });
  } catch (e) {
    console.error('[deals/juntar-repetido]', e instanceof Error ? e.message : 'erro desconhecido');
    return NextResponse.json({ error: 'Não deu para juntar os cards agora. Nada foi apagado.' }, { status: 500 });
  }
}
