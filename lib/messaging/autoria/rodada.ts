/**
 * Story 2.80 — uma rodada: reserva, lê, decide e grava. Nada aqui escreve em
 * `messaging_messages`.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { POR_PAGINA, TEMPO_POR_CHAMADA_MS, lerPagina } from './leitor';
import {
  classificar, conversaEhDoCanal, provarPares,
  type Aviso, type ItemDaApi, type Leitura, type Mensagem,
} from './regra';

export type Tipo = 'rotina' | 'historico';

export const LIMITES = {
  conversas: 20,
  juntas: { rotina: 2, historico: 1 },
  paginas: { rotina: 3, historico: 40 },
  rodadaMs: 45_000,
  entreChamadasMs: { rotina: 0, historico: 1_000 },
  tentativas: 5,
  /** Conversas seguidas que falham, sem nenhuma leitura boa, antes de testar o acesso. */
  suspeitas: 3,
} as const;

interface Reserva {
  message_id: string;
  reserva: string;
  tentativas: number;
  organization_id: string;
  conversation_id: string;
  channel_id: string;
  chat_id: string;
  /** Próxima página desta mensagem (histórico). */
  pagina: number;
}

interface Gravacao {
  message_id: string;
  reserva: string;
  acao: 'pronta' | 'tentar' | 'devolver';
  autor?: string;
  fala?: boolean;
  fonte?: string;
  erro?: string;
  pagina?: number;
  /** Espera própria antes de voltar à fila. */
  espera?: boolean;
}

export interface Resumo {
  ok: boolean;
  motivo: string | null;
  conversas: number;
  chamadas: number;
  resolvidas: number;
}

export interface Dependencias {
  buscar?: typeof fetch;
  agora?: () => number;
  esperar?: (ms: number) => Promise<void>;
}

/** Erro de banco vira só o código: a mensagem pode trazer dado. */
class ErroDeBanco extends Error {}

const cheio = (s: unknown): s is string => typeof s === 'string' && s !== '';

/** A hora do aviso é a da API; sem aviso, a da gravação com 1 min de folga. */
function horaDe(m: Mensagem): number {
  const t = m.aviso ? Date.parse(m.aviso.data) : NaN;
  return Number.isFinite(t) ? t : Date.parse(m.criadaEm) - 60_000;
}

interface Canal {
  id: string;
  organization_id: string;
  provider: string;
  apagado: boolean;
  /** A maioria das conversas recentes do canal tem o prefixo cadastrado. */
  confere: boolean;
  token: string;
  canal: unknown;
}

async function lerCanais(db: SupabaseClient, ids: string[], dados: Canal[]): Promise<Map<string, Canal>> {
  const { data, error } = await db.from('messaging_channels').select('id, credentials').in('id', ids);
  if (error) throw new ErroDeBanco(`canal:${error.code ?? 'sem_codigo'}`);
  const cred = new Map((data ?? []).map((c) => [c.id as string, (c.credentials ?? {}) as Record<string, unknown>]));
  return new Map(dados.map((d) => [d.id, {
    ...d, token: cred.get(d.id)?.apiToken as string, canal: cred.get(d.id)?.gptmakerChannelId,
  }]));
}

/** Dá 5 tentativas novas ao que esgotou por não ter sido possível ler. `null` = todas. */
export async function reabrir(db: SupabaseClient, conversa: string | null): Promise<number> {
  const { data, error } = await db.rpc('autoria_reabrir', { p_conversa: conversa });
  if (error) throw new ErroDeBanco(`reabrir:${error.code ?? 'sem_codigo'}`);
  return data as number;
}

export async function rodar(db: SupabaseClient, tipo: Tipo, dep: Dependencias = {}): Promise<Resumo> {
  const agora = dep.agora ?? Date.now;
  const esperar = dep.esperar ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fim = agora() + LIMITES.rodadaMs;
  const resumo: Resumo = { ok: true, motivo: null, conversas: 0, chamadas: 0, resolvidas: 0 };

  async function rpc<T>(nome: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await db.rpc(nome, args);
    if (error) throw new ErroDeBanco(`${nome}:${error.code ?? 'sem_codigo'}`);
    return data as T;
  }

  const { data: ctrl, error: erroCtrl } = await db
    .from('autoria_controle').select('ligada, parada_por, parada_em, pausada_ate, historico_fase').single();
  if (erroCtrl) throw new ErroDeBanco(`controle:${erroCtrl.code ?? 'sem_codigo'}`);
  const fase = tipo === 'historico' ? (ctrl.historico_fase as number | null) : null;
  if (!ctrl.ligada) return { ...resumo, motivo: 'desligada' };
  if (ctrl.pausada_ate && Date.parse(ctrl.pausada_ate) > agora()) return { ...resumo, motivo: 'pausada' };
  if (tipo === 'historico' && fase === null) return { ...resumo, motivo: 'sem_fase' };
  /** Parada (401/403 ou cadastro): UMA chamada de teste por hora. A 1ª leitura boa religa. */
  let teste = false;
  const paradaVista = ctrl.parada_em;
  if (ctrl.parada_por) {
    teste = await rpc<boolean>('autoria_pegar_teste');
    if (!teste) return { ...resumo, motivo: 'parada' };
  }

  const { data: rodada, error: erroRodada } = await db.from('autoria_rodada').insert({ tipo }).select('id').single();
  if (erroRodada) throw new ErroDeBanco(`rodada:${erroRodada.code ?? 'sem_codigo'}`);

  /** Parou a rodada inteira: as outras conversas são devolvidas sem gastar tentativa. */
  let parou: string | null = null;

  async function gravar(itens: Gravacao[]): Promise<void> {
    if (itens.length === 0) return;
    const n = await rpc<number>('autoria_gravar', { p_itens: itens });
    if (itens[0].acao === 'pronta') resumo.resolvidas += n;
  }
  const devolver = (l: Reserva[], mais: { erro?: string; pagina?: number; espera?: boolean } = {}) =>
    gravar(l.map((r) => ({ message_id: r.message_id, reserva: r.reserva, acao: 'devolver' as const, ...mais })));
  const gastar = (l: Reserva[], erro: string, pagina?: number) =>
    gravar(l.map((r) => ({
      message_id: r.message_id, reserva: r.reserva, acao: 'tentar' as const,
      autor: 'desconhecido', fala: true, fonte: '10_nao_foi_possivel_ler', erro, pagina,
    })));

  /** Por canal, as conversas lidas com sucesso nesta rodada. */
  const boas = new Map<string, Set<string>>();
  const leuBem = (canal: string, conversa: string) => boas.set(canal, (boas.get(canal) ?? new Set()).add(conversa));
  /** Conversas que falharam: defeito delas ou falha geral? Decide-se no fim. */
  const suspeitas: { linhas: Reserva[]; erro: string; pagina?: number }[] = [];
  const acessoSuspeito = () => boas.size === 0 && suspeitas.length >= LIMITES.suspeitas;

  async function parar(codigo: string) {
    if (parou !== null) return;
    parou = codigo;
    resumo.ok = false;
    if (!teste) await rpc('autoria_parar', { p_codigo: codigo }); // no teste já está parada
  }
  async function falhaGeral(codigo: string) {
    if (parou !== null) return;
    parou = codigo;
    resumo.ok = false;
    if (!teste) await rpc('autoria_pausar', { p_codigo: codigo });
  }

  /**
   * Se OUTRA conversa do mesmo canal leu bem (agora ou na prova), o defeito é da conversa e
   * gasta tentativa. Senão é falha geral: ninguém gasta, quem foi tentado espera no fim da
   * fila e a leitura pausa.
   */
  async function julgarSuspeitas(canais: Map<string, Canal>): Promise<void> {
    for (const id of new Set(suspeitas.map((s) => s.linhas[0].channel_id))) {
      const minhas = suspeitas.filter((s) => s.linhas[0].channel_id === id);
      const outraLeu = (s: (typeof minhas)[number]) =>
        [...(boas.get(id) ?? [])].some((c) => c !== s.linhas[0].conversation_id);
      if (!minhas.every(outraLeu) && parou === null && !teste && fim - agora() > 0) {
        const chat = await rpc<string | null>('autoria_conversa_de_prova', {
          p_canal: id, p_fora: minhas.map((s) => s.linhas[0].conversation_id),
        });
        const c = canais.get(id)!;
        if (chat && conversaEhDoCanal(chat, c.canal)) {
          if (await rpc<boolean>('autoria_contar_chamada', { p_tipo: tipo, p_teste: false })) {
            resumo.chamadas++;
            const p = await lerPagina(c.token, chat, 1, Math.min(TEMPO_POR_CHAMADA_MS, Math.max(1, fim - agora())), dep.buscar);
            if (p.tipo === 'ok' && p.itens.length > 0) leuBem(id, 'prova');
            else if (p.tipo === 'parar') await parar(p.codigo);
            else if (p.tipo === 'pausa') await falhaGeral(p.codigo);
          } else parou = 'teto_ou_pausa';
        }
      }
      let geral: string | null = null;
      for (const s of minhas) {
        if (outraLeu(s)) await gastar(s.linhas, s.erro, s.pagina);
        else {
          geral ??= s.erro;
          await devolver(s.linhas, { erro: s.erro, pagina: s.pagina, espera: true });
        }
      }
      if (geral !== null) await falhaGeral(`geral_${geral}`);
    }
  }

  async function tratarConversa(
    linhas: Reserva[], token: string, mensagens: Map<string, Mensagem>, avisos: Aviso[],
  ): Promise<void> {
    const { chat_id, organization_id, conversation_id, channel_id } = linhas[0];
    resumo.conversas++;

    // Histórico: a menor página entre as mensagens, para nenhuma pular o que não leu.
    let pagina = fase === null ? 1 : Math.min(...linhas.map((r) => r.pagina));
    const maisAntiga = Math.min(...linhas.map((r) => horaDe(mensagens.get(r.message_id)!)));
    const achados = new Map<string, ItemDaApi>();
    let menor = Infinity;
    let acabou = false;
    let erro: string | null = null;
    let cortada = false;
    /** A própria conversa topou com a falha geral: vai para o fim da fila. */
    let tocou: string | null = null;

    while (pagina <= LIMITES.paginas[tipo] && menor >= maisAntiga && !acabou) {
      if (parou !== null || fim - agora() <= 0 || (teste && resumo.chamadas > 0)) { cortada = true; break; }
      // Conta ANTES de chamar. Sem confirmação do banco, não chama.
      if (!(await rpc<boolean>('autoria_contar_chamada', { p_tipo: tipo, p_teste: teste }))) {
        parou ??= 'teto_ou_pausa';
        cortada = true;
        break;
      }
      resumo.chamadas++;
      const resta = Math.max(1, fim - agora());
      const p = await lerPagina(token, chat_id, pagina, Math.min(TEMPO_POR_CHAMADA_MS, resta), dep.buscar);
      // Tempo que acabou porque a RODADA acabou não é culpa de ninguém.
      if (p.tipo === 'erro' && p.codigo === 'tempo' && resta < TEMPO_POR_CHAMADA_MS) { cortada = true; break; }
      if (p.tipo === 'pausa' || p.tipo === 'parar') {
        cortada = true;
        tocou = p.codigo;
        await (p.tipo === 'parar' ? parar(p.codigo) : falhaGeral(p.codigo));
        break;
      }
      if (p.tipo === 'erro') { erro = p.codigo; break; }
      // A 1ª página sem nada, de uma conversa que existe no CRM, também é suspeita.
      if (pagina === 1 && p.itens.length === 0) { erro = 'vazia'; break; }
      if (p.itens.length > 0) {
        leuBem(channel_id, conversation_id);
        if (teste) {
          await rpc('autoria_religar', { p_vista: paradaVista });
          teste = false;
        }
      }
      for (const i of p.itens) { achados.set(i.id, i); menor = Math.min(menor, i.time); }
      acabou = p.itens.length < POR_PAGINA;
      pagina++;
      if (LIMITES.entreChamadasMs[tipo] > 0) await esperar(LIMITES.entreChamadasMs[tipo]);
    }

    // AC6c — transferências vistas; repetir não duplica.
    const transferencias = [...achados.values()]
      .filter((i) => i.notificacao === 'TRANSFER_HUMAN' || i.notificacao === 'TRANSFER_QUEUE')
      .map((i) => ({
        organization_id, external_id: i.id, conversation_id,
        ocorrida_em: new Date(i.time).toISOString(), tipo: i.notificacao,
      }));
    if (transferencias.length > 0) {
      const { error } = await db.from('mensagem_transferencia')
        .upsert(transferencias, { onConflict: 'organization_id,external_id', ignoreDuplicates: true });
      if (error) throw new ErroDeBanco(`transferencia:${error.code ?? 'sem_codigo'}`);
    }

    const pares = provarPares(avisos, new Set(achados.keys()));
    const prontas: Gravacao[] = [];
    const tentar: Gravacao[] = [];
    const resto: Reserva[] = [];
    for (const linha of linhas) {
      const m = mensagens.get(linha.message_id)!;
      const item = m.ext ? achados.get(m.ext) : undefined;
      let leitura: Leitura | null = null;
      if (item) leitura = { estado: 'achada', item };
      else if (erro === null && menor < horaDe(m)) leitura = { estado: 'naoAchada' };
      else if (erro === null && acabou) leitura = { estado: 'acabou' };
      else if (erro === null && !cortada) leitura = { estado: 'naoAlcancada' };

      if (leitura === null) {
        resto.push(linha); // cortada ou com erro: o destino sai depois do laço
        continue;
      }
      const r = classificar(m, leitura, pares);
      // Marca de robô só vale da 2ª leitura em diante: o nome da pessoa pode demorar a aparecer.
      const cedo = fase === null && r.fonte === '9_marca' && linha.tentativas === 0;
      const ultima = fase !== null || linha.tentativas + 1 >= LIMITES.tentativas;
      const final = (r.definitivo && !cedo) || ultima;
      (final ? prontas : tentar).push({
        message_id: linha.message_id, reserva: linha.reserva, acao: final ? 'pronta' : 'tentar',
        autor: r.autor, fala: r.contaComoFala, fonte: r.fonte,
      });
    }
    await gravar(prontas);
    await gravar(tentar);
    // A página vai junto: parar aqui não perde nada.
    const guarda = fase === null ? {} : { pagina };
    if (resto.length > 0 && erro !== null) suspeitas.push({ linhas: resto, erro, ...guarda });
    else await devolver(resto, tocou === null ? guarda : { ...guarda, erro: tocou, espera: true });
  }

  let reservas: Reserva[] = [];
  /** Conversas em que o banco falhou: vão para o fim da fila. */
  const comErroDeBanco: Reserva[][] = [];
  try {
    reservas = await rpc<Reserva[]>('autoria_reservar', { p_fase: fase, p_conversas: LIMITES.conversas });
    if (reservas.length > 0) {
      const ids = [...new Set(reservas.map((r) => r.channel_id))];
      const canais = await lerCanais(db, ids, await rpc<Canal[]>('autoria_canais', { p_ids: ids }));

      // AC5 — fora do canal é recusada ANTES de qualquer leitura. Mas cadastro errado não
      // condena ninguém: devolve, para e avisa.
      let aceitas: Reserva[] = [];
      const recusadas: Reserva[] = [];
      const apagadas: Reserva[] = [];
      let cadastro: string | null = null;
      for (const r of reservas) {
        const c = canais.get(r.channel_id);
        if (!c || c.provider !== 'gptmaker' || c.organization_id !== r.organization_id) recusadas.push(r);
        else if (c.apagado) apagadas.push(r);
        else if (!cheio(c.token)) cadastro ??= 'token_vazio';
        else if (!c.confere) cadastro ??= 'canal_errado';
        else if (conversaEhDoCanal(r.chat_id, c.canal)) aceitas.push(r);
        else recusadas.push(r);
      }
      await gravar(recusadas.map((r) => ({
        message_id: r.message_id, reserva: r.reserva, acao: 'pronta',
        autor: 'desconhecido', fala: true, fonte: '10_canal_recusado', erro: 'canal',
      })));
      await gastar(apagadas, 'canal_apagado');
      if (cadastro !== null) {
        // A reserva confere na gravação: o que já foi recusado acima não muda.
        await devolver(reservas, { erro: cadastro });
        await parar(cadastro);
        aceitas = [];
      }

      if (aceitas.length > 0) {
        interface Contexto { mensagens: Mensagem[]; avisos: Aviso[] }
        const lerContexto = (l: Reserva[]) => rpc<Contexto>('autoria_contexto', { p_ids: l.map((r) => r.message_id) });
        // Uma conversa com defeito não derruba o lote: se o lote falhar, lê uma a uma.
        let lote: Contexto | null = null;
        try {
          lote = await lerContexto(aceitas);
        } catch (e) {
          if (!(e instanceof ErroDeBanco)) throw e;
        }

        const grupos = new Map<string, Reserva[]>();
        for (const r of aceitas) {
          const k = `${r.conversation_id}|${r.chat_id}`;
          grupos.set(k, [...(grupos.get(k) ?? []), r]);
        }
        const fila = [...grupos.values()];
        const operario = async () => {
          for (let g = fila.shift(); g; g = fila.shift()) {
            try {
              if (parou !== null || acessoSuspeito() || agora() >= fim || (teste && resumo.chamadas > 0)) {
                await devolver(g);
                continue;
              }
              const ctx = lote ?? (await lerContexto(g));
              const mensagens = new Map(ctx.mensagens.map((m) => [m.id, m]));
              const vivas = g.filter((r) => mensagens.has(r.message_id)); // o resto foi apagado
              if (vivas.length > 0) await tratarConversa(vivas, canais.get(g[0].channel_id)!.token, mensagens, ctx.avisos);
            } catch (e) {
              comErroDeBanco.push(g);
              parou ??= 'erro_de_banco'; // a outra conversa para na próxima chamada
              throw e;
            }
          }
        };
        // Espera TODAS terminarem, mesmo se uma falhar: nada fica rodando depois da rodada.
        const juntas = teste ? 1 : LIMITES.juntas[tipo];
        const fins = await Promise.allSettled(Array.from({ length: juntas }, operario));
        const falhou = fins.find((f) => f.status === 'rejected');
        if (falhou) throw (falhou as PromiseRejectedResult).reason;
        await julgarSuspeitas(canais);
      }
    }
    resumo.motivo = parou;
    if (resumo.ok && boas.size > 0) await rpc('autoria_zerar_pausa', { p_vista: ctrl.pausada_ate ?? null });
  } catch (e) {
    resumo.ok = false;
    resumo.motivo = e instanceof ErroDeBanco ? e.message : 'erro_interno';
    // Melhor esforço, sem gastar tentativa: quem foi tentado espera no fim da fila; o resto
    // volta já. Cada passo é isolado, para um defeito não segurar os outros.
    const tentadas = [...comErroDeBanco, ...suspeitas.map((s) => s.linhas)];
    for (const g of tentadas) await devolver(g, { erro: 'banco', espera: true }).catch(() => {});
    await devolver(reservas).catch(() => {});
    if (!teste) await rpc('autoria_pausar', { p_codigo: 'banco' }).catch(() => {});
  }

  await db.from('autoria_rodada').update({
    terminou_em: new Date(agora()).toISOString(), ok: resumo.ok, motivo: resumo.motivo,
    chamadas: resumo.chamadas, resolvidas: resumo.resolvidas,
  }).eq('id', rodada.id);
  return resumo;
}
