/**
 * Story 2.78 (D5) — juntar o card que ela estava movendo ao card do mesmo lead
 * que já está na etapa de destino.
 *
 * Reproduz, para UM par, a regra do `scripts/db/2.62-juntar-cards-do-mesmo-lead.mjs`:
 * linhas filhas mudam de card, etiquetas são unidas, uma nota "Card duplicado
 * juntado a este" e, POR ÚLTIMO, o soft delete do card que sai. A etapa do card
 * que fica nunca é escrita (não dispara n8n nem pontuação da IA).
 *
 * Sem transação de banco: a ordem garante que uma falha no meio deixa os dois
 * cards abertos (nada some) e que repetir a junção termina o trabalho — a nota
 * tem marca própria (`ref. 2.78/<id>`) e não é gravada duas vezes.
 *
 * Dois clientes:
 * - `db`: sessão do usuário (RLS vale) — `deals`, `activities`, `deal_notes`,
 *   `deal_files`, `deal_items` e as filas da IA (só leitura);
 * - `admin`: service role, só onde a RLS barra em silêncio — `deal_activities`
 *   (sem policy de UPDATE) e `audit_logs` (sem policy de INSERT). Sempre depois
 *   da checagem de dono e filtrando `organization_id`.
 */
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export const TITULO_DA_NOTA_DE_JUNCAO = 'Card duplicado juntado a este';
export const ACAO_DO_REGISTRO = 'card_repetido_juntado';

/** Tabelas cujas linhas mudam do card que sai para o card que fica (mesma lista da 2.62). */
export const TABELAS_FILHAS = ['activities', 'deal_notes', 'deal_activities', 'deal_files', 'deal_items'] as const;
type TabelaFilha = (typeof TABELAS_FILHAS)[number];

/** Só estas três têm `organization_id` (deal_notes e deal_files não têm a coluna). */
const FILHAS_COM_ORGANIZACAO: ReadonlySet<TabelaFilha> = new Set(['activities', 'deal_activities', 'deal_items']);
/** Sem policy de UPDATE: com a sessão dela o UPDATE muda 0 linhas em silêncio. */
const FILHAS_PELO_SERVICE_ROLE: ReadonlySet<TabelaFilha> = new Set(['deal_activities']);

/** Filas da IA que travam a junção quando têm item pendente para o card que sai (parada da 2.62). */
export const FILAS_DA_IA = ['ai_pending_evaluations', 'ai_pending_lead_scores', 'ai_pending_stage_advances'] as const;
const STATUS_PENDENTES = ['pending', 'processing'];

export const TEXTOS_DA_JUNCAO = {
  mesmoCard: 'Os dois cards são o mesmo card.',
  naoEncontrado: 'Um dos cards não foi encontrado.',
  contatosDiferentes: 'Os dois cards são de leads diferentes e não podem ser juntados.',
  excluido: 'Um dos cards já foi excluído.',
  fechado: 'Um dos cards está ganho ou perdido e não pode ser juntado.',
  filaDaIa: 'Este card tem uma análise da IA em andamento. Tente juntar daqui a alguns minutos.',
  falhaNoMeio: (o_que: string) =>
    `Não deu para juntar os cards (${o_que}). Nenhum card foi excluído; tente juntar de novo.`,
  leituraNaoConfere: 'A junção foi feita, mas a conferência final não bateu. Avise o suporte.',
  /** QA L3 — o soft delete também passa pelo trigger `check_deal_duplicate`. */
  outroCardNaOrigem: (etapa: string | null) =>
    `Não dá para juntar: este lead tem mais um card aberto em "${etapa || 'outra etapa'}". ` +
    'Abra esse outro card e resolva por ele antes de juntar.',
} as const;

export interface ResultadoDaJuncao {
  status: number;
  corpo: Record<string, unknown>;
}

interface LinhaDeCard {
  id: string;
  title: string | null;
  contact_id: string | null;
  stage_id: string | null;
  tags: string[] | null;
  is_won: boolean | null;
  is_lost: boolean | null;
  deleted_at: string | null;
  created_at: string | null;
}

const COLUNAS_DO_CARD = 'id, title, contact_id, stage_id, tags, is_won, is_lost, deleted_at, created_at';

/** dd/mm/aaaa hh:mm no horário de Brasília (mesmo formato da nota da 2.62). */
export function dataHoraDeBrasilia(iso: string | null | undefined): string {
  if (!iso) return 'não informada';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'não informada';
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

/**
 * QA L5 — id determinístico da nota (md5 no formato uuid), como a 2.62: duas
 * junções simultâneas do mesmo par gravam no MESMO id e a segunda não duplica
 * (`upsert … ignoreDuplicates` = `on conflict do nothing`).
 */
export function idDaNota(perdedorId: string): string {
  const x = createHash('md5').update(`2.78:${perdedorId.toLowerCase()}`).digest('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export function marcaDaNota(perdedorId: string): string {
  return `ref. 2.78/${perdedorId}`;
}

export function textoDaNota(params: {
  perdedor: Pick<LinhaDeCard, 'id' | 'title' | 'created_at'>;
  nomeDaEtapa: string | null;
  agoraIso: string;
}): string {
  const { perdedor, nomeDaEtapa, agoraIso } = params;
  return [
    `Este lead tinha outro card aberto no funil, no mesmo contato. Ele foi juntado a este em ${dataHoraDeBrasilia(agoraIso)}.`,
    '',
    `Título original do card: ${perdedor.title || 'sem título'}`,
    `Etapa em que estava: ${nomeDaEtapa || 'não informada'}`,
    `Criado em: ${dataHoraDeBrasilia(perdedor.created_at)} (horário de Brasília)`,
    `Card juntado: ${perdedor.id.slice(0, 8)} (${marcaDaNota(perdedor.id)})`,
  ].join('\n');
}

/** União sem repetir, na ordem: primeiro as do card que fica. */
export function unirEtiquetas(doQueFica: string[] | null, doQueSai: string[] | null): string[] {
  const resultado = [...(doQueFica ?? [])];
  for (const t of doQueSai ?? []) if (!resultado.includes(t)) resultado.push(t);
  return resultado;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ehUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** QA L3 — erro do trigger "mesmo contato + mesma etapa + card aberto". */
function ehTravaDeCardRepetido(erro: { code?: string; message?: string } | null | undefined): boolean {
  return String(erro?.code ?? '') === '23505' && (erro?.message ?? '').includes('Já existe um negócio para este contato');
}

class TravaNaOrigem extends Error {}

class FalhaNoMeio extends Error {
  constructor(public readonly etapa: string, public readonly detalhe: string) {
    super(`${etapa}: ${detalhe}`);
  }
}

export async function juntarCardRepetido(params: {
  db: SupabaseClient;
  admin: SupabaseClient;
  orgId: string;
  userId: string;
  perdedorId: string;
  sobreviventeId: string;
  agora?: () => Date;
}): Promise<ResultadoDaJuncao> {
  const { db, admin, orgId, userId, perdedorId, sobreviventeId } = params;
  const agora = params.agora ?? (() => new Date());

  // --- Passo 2: os dois cards, na organização dela --------------------------
  if (perdedorId === sobreviventeId) return recusa(TEXTOS_DA_JUNCAO.mesmoCard);

  const { data: lidos, error: erroLeitura } = await db
    .from('deals')
    .select(COLUNAS_DO_CARD)
    .in('id', [perdedorId, sobreviventeId])
    .eq('organization_id', orgId);
  if (erroLeitura) return { status: 500, corpo: { error: 'Não deu para ler os cards. Tente de novo.' } };

  const cards = (lidos ?? []) as LinhaDeCard[];
  const perdedor = cards.find((c) => c.id === perdedorId);
  const sobrevivente = cards.find((c) => c.id === sobreviventeId);
  if (!perdedor || !sobrevivente) return recusa(TEXTOS_DA_JUNCAO.naoEncontrado);
  if (!perdedor.contact_id || perdedor.contact_id !== sobrevivente.contact_id) {
    return recusa(TEXTOS_DA_JUNCAO.contatosDiferentes);
  }
  if (perdedor.deleted_at || sobrevivente.deleted_at) return recusa(TEXTOS_DA_JUNCAO.excluido);
  if (perdedor.is_won || perdedor.is_lost || sobrevivente.is_won || sobrevivente.is_lost) {
    return recusa(TEXTOS_DA_JUNCAO.fechado);
  }

  // --- Passo 3: fila da IA pendente para o card que sai ⇒ para --------------
  for (const fila of FILAS_DA_IA) {
    const { data, error } = await db
      .from(fila)
      .select('id')
      .eq('deal_id', perdedorId)
      .eq('organization_id', orgId)
      .in('status', STATUS_PENDENTES)
      .limit(1);
    if (error) return { status: 500, corpo: { error: 'Não deu para conferir a fila da IA. Tente de novo.' } };
    if ((data ?? []).length > 0) return recusa(TEXTOS_DA_JUNCAO.filaDaIa);
  }

  // --- QA L3: o soft delete do perdedor passa pelo `check_deal_duplicate` (o
  // trigger não olha `deleted_at`). Se o lead tem OUTRO card aberto na etapa de
  // origem do perdedor, a exclusão falharia sempre: recusa antes de escrever.
  const nomeDaEtapaDeOrigem = await nomeDaEtapaDoCard(db, perdedor.stage_id);
  if (perdedor.stage_id) {
    const { data: outros, error } = await db
      .from('deals')
      .select('id')
      .eq('organization_id', orgId)
      .eq('contact_id', perdedor.contact_id)
      .eq('stage_id', perdedor.stage_id)
      .is('deleted_at', null)
      .eq('is_won', false)
      .eq('is_lost', false)
      .neq('id', perdedorId)
      .limit(1);
    if (error) return { status: 500, corpo: { error: 'Não deu para ler os cards. Tente de novo.' } };
    if ((outros ?? []).length > 0) return recusa(TEXTOS_DA_JUNCAO.outroCardNaOrigem(nomeDaEtapaDeOrigem));
  }

  const etapaAntes = sobrevivente.stage_id;
  const linhasMovidas: Record<string, number> = {};
  let etiquetasAdicionadas = 0;
  let notaGravada = false;

  const registrar = (resultado: string, extra: Record<string, unknown> = {}) =>
    registrarNoAudit(admin, {
      orgId,
      userId,
      sobreviventeId,
      detalhes: {
        resultado,
        perdedorId,
        sobreviventeId,
        estagioId: etapaAntes,
        linhasMovidas,
        etiquetasAdicionadas,
        notaGravada,
        ...extra,
      },
    });

  try {
    // --- Passo 4: linhas filhas, conferindo quantas mudaram ------------------
    for (const tabela of TABELAS_FILHAS) {
      const cliente = FILHAS_PELO_SERVICE_ROLE.has(tabela) ? admin : db;
      const comOrg = FILHAS_COM_ORGANIZACAO.has(tabela);

      let contagem = cliente.from(tabela).select('id').eq('deal_id', perdedorId);
      if (comOrg) contagem = contagem.eq('organization_id', orgId);
      const { data: antes, error: erroContagem } = await contagem;
      if (erroContagem) throw new FalhaNoMeio(`ler ${tabela}`, erroContagem.message);
      const esperado = (antes ?? []).length;
      if (esperado === 0) {
        linhasMovidas[tabela] = 0;
        continue;
      }

      let mover = cliente.from(tabela).update({ deal_id: sobreviventeId }).eq('deal_id', perdedorId);
      if (comOrg) mover = mover.eq('organization_id', orgId);
      const { data: movidas, error: erroMover } = await mover.select('id');
      if (erroMover) throw new FalhaNoMeio(`mover ${tabela}`, erroMover.message);
      const quantas = (movidas ?? []).length;
      // RLS que barra UPDATE não dá erro: devolve 0 linhas.
      if (quantas !== esperado) throw new FalhaNoMeio(`mover ${tabela}`, `${quantas} de ${esperado} linhas`);
      linhasMovidas[tabela] = quantas;
    }

    // --- Passo 5: etiquetas (união, sem repetir) -----------------------------
    const unidas = unirEtiquetas(sobrevivente.tags, perdedor.tags);
    etiquetasAdicionadas = unidas.length - (sobrevivente.tags ?? []).length;
    if (etiquetasAdicionadas > 0) {
      const { data, error } = await db
        .from('deals')
        .update({ tags: unidas, updated_at: agora().toISOString() })
        .eq('id', sobreviventeId)
        .eq('organization_id', orgId)
        .select('id');
      if (error) throw new FalhaNoMeio('unir etiquetas', error.message);
      if ((data ?? []).length !== 1) throw new FalhaNoMeio('unir etiquetas', 'card não atualizado');
    }

    // --- Passo 6: a nota (uma só, mesmo repetindo a junção) ------------------
    const marca = marcaDaNota(perdedorId);
    const { data: notas, error: erroNotas } = await db
      .from('activities')
      .select('id, description')
      .eq('deal_id', sobreviventeId)
      .eq('organization_id', orgId)
      .eq('type', 'NOTE')
      .eq('title', TITULO_DA_NOTA_DE_JUNCAO);
    if (erroNotas) throw new FalhaNoMeio('ler notas', erroNotas.message);
    const jaTemNota = ((notas ?? []) as { description: string | null }[]).some((n) =>
      (n.description ?? '').includes(marca)
    );
    if (!jaTemNota) {
      const agoraIso = agora().toISOString();
      const { data, error } = await db
        .from('activities')
        .upsert(
          {
            id: idDaNota(perdedorId),
            organization_id: orgId,
            deal_id: sobreviventeId,
            contact_id: sobrevivente.contact_id,
            type: 'NOTE',
            title: TITULO_DA_NOTA_DE_JUNCAO,
            description: textoDaNota({ perdedor, nomeDaEtapa: nomeDaEtapaDeOrigem, agoraIso }),
            date: agoraIso,
            completed: true,
            owner_id: userId,
          },
          { onConflict: 'id', ignoreDuplicates: true }
        )
        .select('id');
      if (error) throw new FalhaNoMeio('gravar a nota', error.message);
      // 0 linhas = a nota já existia com o mesmo id (junção simultânea): ok.
      notaGravada = (data ?? []).length === 1;
    }

    // --- Passo 7: POR ÚLTIMO, o soft delete do card que sai ------------------
    const agoraIso = agora().toISOString();
    const { data: excluidos, error: erroExcluir } = await db
      .from('deals')
      .update({ deleted_at: agoraIso, updated_at: agoraIso })
      .eq('id', perdedorId)
      .eq('organization_id', orgId)
      .is('deleted_at', null)
      .select('id');
    if (erroExcluir) {
      if (ehTravaDeCardRepetido(erroExcluir)) throw new TravaNaOrigem();
      throw new FalhaNoMeio('excluir o card repetido', erroExcluir.message);
    }
    if ((excluidos ?? []).length !== 1) {
      // QA L5 — outra junção do mesmo par chegou antes: o card já está excluído.
      const { data: jaExcluido } = await db
        .from('deals')
        .select('id, deleted_at')
        .eq('id', perdedorId)
        .eq('organization_id', orgId)
        .maybeSingle();
      if (!(jaExcluido as { deleted_at?: string | null } | null)?.deleted_at) {
        throw new FalhaNoMeio('excluir o card repetido', 'card não atualizado');
      }
    }
  } catch (e) {
    if (e instanceof TravaNaOrigem) {
      await registrar('recusado_outro_card_na_origem', { etapa: 'excluir o card repetido' });
      return recusa(TEXTOS_DA_JUNCAO.outroCardNaOrigem(nomeDaEtapaDeOrigem));
    }
    const falha = e instanceof FalhaNoMeio ? e : new FalhaNoMeio('inesperado', e instanceof Error ? e.message : String(e));
    console.error('[deals/juntar-repetido] falha no meio:', falha.etapa, falha.detalhe);
    await registrar('falha', { etapa: falha.etapa });
    return { status: 500, corpo: { error: TEXTOS_DA_JUNCAO.falhaNoMeio(falha.etapa) } };
  }

  // --- Passo 8: read-back ----------------------------------------------------
  const { data: relidos, error: erroReler } = await db
    .from('deals')
    .select(COLUNAS_DO_CARD)
    .in('id', [perdedorId, sobreviventeId])
    .eq('organization_id', orgId);
  const r = (relidos ?? []) as LinhaDeCard[];
  const perdedorDepois = r.find((c) => c.id === perdedorId);
  const sobreviventeDepois = r.find((c) => c.id === sobreviventeId);
  const confere =
    !erroReler &&
    Boolean(perdedorDepois?.deleted_at) &&
    Boolean(sobreviventeDepois) &&
    !sobreviventeDepois!.deleted_at &&
    !sobreviventeDepois!.is_won &&
    !sobreviventeDepois!.is_lost &&
    sobreviventeDepois!.stage_id === etapaAntes;

  const lido = {
    perdedorExcluido: Boolean(perdedorDepois?.deleted_at),
    sobreviventeAberto: Boolean(sobreviventeDepois && !sobreviventeDepois.deleted_at && !sobreviventeDepois.is_won && !sobreviventeDepois.is_lost),
    sobreviventeNaMesmaEtapa: sobreviventeDepois?.stage_id === etapaAntes,
  };

  // --- Passo 9: registro -----------------------------------------------------
  await registrar(confere ? 'ok' : 'leitura_nao_confere', { lido });

  if (!confere) {
    return { status: 500, corpo: { error: TEXTOS_DA_JUNCAO.leituraNaoConfere, lido } };
  }
  return {
    status: 200,
    corpo: { ok: true, perdedorId, sobreviventeId, linhasMovidas, etiquetasAdicionadas, notaGravada },
  };
}

function recusa(mensagem: string): ResultadoDaJuncao {
  return { status: 409, corpo: { error: mensagem } };
}

async function nomeDaEtapaDoCard(db: SupabaseClient, stageId: string | null): Promise<string | null> {
  if (!stageId) return null;
  try {
    // QA L2 — o mesmo campo da tela (`boards.ts`: `label || name`). Etapa nova
    // grava só `label`; etapa renomeada muda o `label`.
    const { data } = await db.from('board_stages').select('label, name').eq('id', stageId).maybeSingle();
    const linha = data as { label?: string | null; name?: string | null } | null;
    return linha?.label?.trim() || linha?.name?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * `audit_logs` pelo service role (só há policy de SELECT). Sem nome, telefone
 * nem e-mail: só ids, etapa, contagens e resultado. Nunca lança.
 */
async function registrarNoAudit(
  admin: SupabaseClient,
  r: { orgId: string; userId: string; sobreviventeId: string; detalhes: Record<string, unknown> }
): Promise<void> {
  try {
    const { error } = await admin.from('audit_logs').insert({
      user_id: r.userId,
      organization_id: r.orgId,
      action: ACAO_DO_REGISTRO,
      resource_type: 'deal',
      resource_id: r.sobreviventeId,
      severity: r.detalhes.resultado === 'ok' ? 'info' : 'warning',
      details: r.detalhes,
      created_at: new Date().toISOString(),
    });
    if (error) console.error('[deals/juntar-repetido] falha ao gravar audit_logs:', error.message);
  } catch (e) {
    console.error('[deals/juntar-repetido] falha ao gravar audit_logs:', e instanceof Error ? e.message : e);
  }
}
