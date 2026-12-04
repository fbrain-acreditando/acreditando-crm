// Story 2.80 — leitura, limites, falhas e gravação. Banco e API simulados; dados inventados.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { lerItens, lerPagina } from './leitor';
import { rodar, type Tipo } from './rodada';
import REAL from './__fixtures__/api-pagina-real.json';

const TOKEN = 'TOKEN-SECRETO';
const T = Date.parse('2026-11-20T12:00:00.000Z');
type Linha = Record<string, unknown>;

/**
 * Lista de mensagens na ORDEM REAL da API (GET de 04/12/2026): dentro da página, da mais antiga
 * para a mais nova. A página 1 é o bloco mais novo. Ver `__fixtures__/api-pagina-real.json`.
 */
const comoApi = (corpo: unknown) =>
  Array.isArray(corpo) && corpo.every((x) => typeof (x as Linha | null)?.time === 'number')
    ? [...corpo].sort((a, b) => (a as { time: number }).time - (b as { time: number }).time)
    : corpo;
const res = (corpo: unknown, status = 200) => new Response(JSON.stringify(comoApi(corpo)), { status });
const api = (id: string, min: number, x: Linha = {}): Linha => ({
  id, time: T - min * 60_000, role: 'assistant', type: 'TEXT', metadata: {}, ...x,
});
/** Página cheia (50 itens), a partir de `de` minutos atrás. `res` põe na ordem da API. */
const cheia = (de: number, extras: Linha[] = []) =>
  [...Array.from({ length: 50 - extras.length }, (_, i) => api(`x${de}-${i}`, de + i * 0.01)), ...extras]
    .sort((a, b) => (b.time as number) - (a.time as number));

interface Opc {
  controle?: Linha; canal?: Linha; tetos?: boolean[]; avisos?: Linha[];
  confere?: boolean; provider?: string; apagado?: boolean; prova?: string | null; teste?: boolean;
  /** Devolve um erro de banco, ou espera, antes de responder. */
  antes?: (nome: string, args: Linha) => Promise<string | void>;
}

function banco(msgs: Linha[], o: Opc = {}) {
  const eventos: string[] = [];
  const gravados: Linha[] = [];
  const transferencias: Linha[] = [];
  const rodadas: Linha[] = [];
  const tetos = [...(o.tetos ?? [])];
  const hora = (m: Linha) => new Date(T - ((m.min as number) ?? 5) * 60_000).toISOString();
  const reservas = msgs.map((m) => ({
    message_id: m.id, reserva: 'r', tentativas: m.tentativas ?? 0, organization_id: 'org',
    conversation_id: m.conv ?? 'conv', channel_id: 'canal', chat_id: m.chat ?? 'CANALA-1', chat_hash: 'h', pagina: m.pagina ?? 1,
  }));
  const mensagens = msgs.map((m) => ({
    id: m.id, ext: m.id, senderType: null, contentType: 'text', texto: m.texto ?? 'livre', mediaUrl: null,
    iniciadaEm: null, originais: [], criadaEm: hora(m),
    aviso: { contexto: 'c', papel: 'assistant', vazio: m.vazio ?? false, data: hora(m) },
  }));
  const chamadas: [string, Linha][] = [];
  const rpc = async (nome: string, args: Linha) => {
    eventos.push(nome);
    chamadas.push([nome, args]);
    const codigo = await o.antes?.(nome, args);
    if (codigo) return { data: null, error: { code: codigo } };
    if (nome === 'autoria_canais') {
      return {
        data: [{
          id: 'canal', organization_id: o.canal?.organization_id ?? 'org', provider: o.provider ?? 'gptmaker',
          apagado: o.apagado ?? false, confere: o.confere ?? true,
        }],
        error: null,
      };
    }
    if (nome === 'autoria_pegar_teste') return { data: o.teste ?? false, error: null };
    if (nome === 'autoria_conversa_de_prova') return { data: o.prova ?? null, error: null };
    if (nome === 'autoria_reservar') return { data: reservas, error: null };
    if (nome === 'autoria_contexto') return { data: { mensagens, avisos: o.avisos ?? [] }, error: null };
    if (nome === 'autoria_contar_chamada') return { data: tetos.length ? tetos.shift() : true, error: null };
    if (nome === 'autoria_gravar') {
      gravados.push(...(args.p_itens as Linha[]));
      return { data: (args.p_itens as Linha[]).length, error: null };
    }
    return { data: null, error: null };
  };
  const from = (tabela: string) => {
    eventos.push(`tabela:${tabela}`);
    const fim = () => {
      const dados: Record<string, unknown> = {
        autoria_controle: { ligada: true, parada_por: null, pausada_ate: null, historico_fase: null, ...o.controle },
        messaging_channels: [{
          id: 'canal', organization_id: 'org', credentials: { apiToken: TOKEN, gptmakerChannelId: 'CANALA' }, ...o.canal,
        }],
      };
      return { data: tabela in dados ? dados[tabela] : { id: 1 }, error: null };
    };
    const q: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'in', 'is', 'insert']) q[k] = () => q;
    q.update = (x: Linha) => { if (tabela === 'autoria_rodada') rodadas.push(x); return q; };
    q.upsert = (x: Linha | Linha[], opc: Linha) => {
      if (tabela === 'mensagem_transferencia') {
        expect(opc).toMatchObject({ ignoreDuplicates: true });
        transferencias.push(...(x as Linha[]));
      }
      return q;
    };
    q.single = q.maybeSingle = async () => fim();
    q.then = (ok: (v: unknown) => unknown) => Promise.resolve(fim()).then(ok);
    return q;
  };
  return { db: { rpc, from } as unknown as SupabaseClient, eventos, gravados, transferencias, rodadas, chamadas };
}

function buscarDe(b: { eventos: string[] }, f: (pagina: number) => Response | Promise<Response>) {
  return vi.fn(async (url: string | URL | Request) => {
    b.eventos.push('API');
    return f(Number(new URL(String(url)).searchParams.get('page')));
  });
}
const rodarCom = (b: ReturnType<typeof banco>, buscar: unknown, tipo: Tipo = 'rotina', x = {}) =>
  rodar(b.db, tipo, { buscar: buscar as typeof fetch, agora: () => T, esperar: async () => {}, ...x });

afterEach(() => vi.restoreAllMocks());

describe('leitura', () => {
  it('casa por id exato: id parecido não serve', async () => {
    const b = banco([{ id: 'ABC', tentativas: 4 }]);
    await rodarCom(b, buscarDe(b, () => res([api('ABCD', 1, { agentId: 'A' }), api('velha', 90)])));
    expect(b.gravados).toMatchObject([{ autor: 'desconhecido', fonte: '10_nao_achada' }]);
  });
  it('achou: grava pronta com a reserva', async () => {
    const b = banco([{ id: 'm' }]);
    const r = await rodarCom(b, buscarDe(b, () => res([api('m', 5, { agentId: 'A' })])));
    expect(b.gravados).toEqual([{ message_id: 'm', reserva: 'r', acao: 'pronta', autor: 'ia', fala: true, fonte: '4_agente' }]);
    expect(r).toMatchObject({ ok: true, chamadas: 1, resolvidas: 1 });
  });
  const avisos = [
    { ext: 'm', contexto: 'c', papel: 'assistant', data: new Date(T - 300_000).toISOString() },
    { ext: 't', contexto: 'c', papel: 'tool', data: new Date(T - 299_999).toISOString() },
  ];
  it('par: só vale se a leitura passou da hora da mensagem', async () => {
    const b = banco([{ id: 'm', vazio: true }], { avisos });
    await rodarCom(b, buscarDe(b, () => res([api('nova', 1), api('velha', 60)])));
    expect(b.gravados).toMatchObject([{ acao: 'pronta', autor: 'ia', fonte: '2b_par', fala: false }]);
    const c = banco([{ id: 'm', vazio: true }], { avisos });
    await rodarCom(c, buscarDe(c, () => res([api('nova', 1)])));
    expect(c.gravados).toMatchObject([{ acao: 'tentar', autor: 'desconhecido' }]);
  });
  it('3 páginas sem alcançar NÃO é "não achada"', async () => {
    const b = banco([{ id: 'm', vazio: true, min: 500, tentativas: 4 }], { avisos });
    const f = buscarDe(b, (p) => res(cheia(p)));
    await rodarCom(b, f);
    expect(f).toHaveBeenCalledTimes(3);
    expect(b.gravados).toMatchObject([{ autor: 'desconhecido', fonte: '10_nao_alcancada' }]);
  });
  it('erro na 2ª página NÃO é "não achada"; o que achou na 1ª fica', async () => {
    const b = banco([{ id: 'm', vazio: true, min: 500 }, { id: 'n' }], { avisos });
    await rodarCom(b, buscarDe(b, (p) => (p === 1 ? res(cheia(1, [api('n', 1.2, { agentId: 'A' })])) : res({}, 404))));
    expect(b.gravados).toMatchObject([
      { message_id: 'n', acao: 'pronta', autor: 'ia' },
      { message_id: 'm', acao: 'devolver', erro: 'http_404', espera: true },
    ]);
  });
  it('para de paginar quando passa da mensagem mais antiga', async () => {
    const b = banco([{ id: 'm', min: 5 }]);
    const f = buscarDe(b, () => res(cheia(10)));
    await rodarCom(b, f);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('formato estranho é recusado', () => {
    expect(lerItens({ data: [api('a', 1), api('b', 2)] })).toHaveLength(2);
    for (const x of [[{ id: 'a' }], [{ time: 1 }], [null], 'texto', null, { data: 'x' }]) {
      expect(lerItens(x)).toBeNull();
    }
  });
});

describe('ordem real da API (defeito de 04/12/2026)', () => {
  const horas = (l: { time: number }[] | null) => (l ?? []).map((i) => i.time);
  const daMaisNova = (l: number[]) => l.every((t, i) => i === 0 || l[i - 1] >= t);

  it('aceita a página como a API manda e devolve da mais nova para a mais antiga', () => {
    const itens = lerItens(REAL.pagina1);
    expect(itens).toHaveLength(REAL.pagina1.length);
    expect(daMaisNova(horas(itens))).toBe(true);
    expect(itens![0].id).toBe('FIXA-10');
  });
  it('lê todos os campos da resposta real', () => {
    const porId = new Map(lerItens([...REAL.pagina2, ...REAL.pagina1])!.map((i) => [i.id, i]));
    expect(porId.get('FIXA-02')).toMatchObject({ role: 'assistant', type: 'TEXT', agentId: 'AGENTE-FICTICIO', senderName: null });
    expect(porId.get('FIXA-03')).toMatchObject({ agentId: null, senderName: 'Pessoa Inventada' });
    expect(porId.get('FIXA-04')).toMatchObject({ role: 'system', type: 'NOTIFICATION', notificacao: 'TRANSFER_HUMAN' });
    expect(porId.get('FIXA-01')).toMatchObject({ role: 'user', notificacao: null });
  });
  it('hora em texto também serve (a API manda número, mas não quebra se mudar)', () => {
    expect(lerItens([{ id: 'a', time: '2026-11-20T12:00:00.000Z' }])).toMatchObject([{ id: 'a', time: T }]);
  });
  it('qualquer ordem dá o mesmo resultado', () => {
    const certo = lerItens(REAL.pagina1)!.map((i) => i.id);
    for (const l of [[...REAL.pagina1].reverse(), [REAL.pagina1[3], ...REAL.pagina1.filter((_, i) => i !== 3)]]) {
      expect(lerItens(l)!.map((i) => i.id)).toEqual(certo);
    }
  });
  it('lerPagina não chama a ordem real de "formato"', async () => {
    const p = await lerPagina('T', 'CANALA-1', 1, 1000, (async () => new Response(JSON.stringify(REAL.pagina1))) as unknown as typeof fetch);
    expect(p).toMatchObject({ tipo: 'ok' });
  });
  it('rotina: acha a mensagem na 1ª página real', async () => {
    const b = banco([{ id: 'FIXA-09', min: 10 }]);
    await rodarCom(b, buscarDe(b, () => new Response(JSON.stringify(REAL.pagina1))));
    expect(b.gravados).toMatchObject([{ message_id: 'FIXA-09', acao: 'pronta', autor: 'ia', fonte: '4_agente' }]);
  });
  it('histórico: segue para a página 2 e acha a mensagem lá', async () => {
    const b = banco([{ id: 'FIXA-03', min: 58 }], { controle: { historico_fase: 7 } });
    // Página 1 cheia (50), para o leitor seguir; o bloco dela é mais novo que a mensagem.
    const p1 = [...Array.from({ length: 50 - REAL.pagina1.length }, (_, i) => api(`y${i}`, 39 - i * 0.1)), ...REAL.pagina1];
    const f = buscarDe(b, (p) => new Response(JSON.stringify(p === 1 ? comoApi(p1) : REAL.pagina2)));
    await rodarCom(b, f, 'historico');
    expect(f).toHaveBeenCalledTimes(2);
    expect(b.gravados).toMatchObject([{ message_id: 'FIXA-03', acao: 'pronta', autor: 'pessoa', fonte: '5_nome' }]);
    expect(b.transferencias).toMatchObject([{ external_id: 'FIXA-04', tipo: 'TRANSFER_HUMAN' }]);
  });
  it('não achada só depois de passar dela, em qualquer ordem', async () => {
    const b = banco([{ id: 'sumiu', min: 25 }]);
    await rodarCom(b, buscarDe(b, () => new Response(JSON.stringify(REAL.pagina1))));
    expect(b.gravados).toMatchObject([{ message_id: 'sumiu', fonte: '10_nao_achada' }]);
  });
});

describe('tentativas', () => {
  it('sobra tenta até a 5ª; na 5ª vira desconhecido', async () => {
    for (const [tentativas, acao] of [[0, 'tentar'], [3, 'tentar'], [4, 'pronta']] as const) {
      const b = banco([{ id: 'm', tentativas }]);
      await rodarCom(b, buscarDe(b, () => res([api('m', 5)])));
      expect(b.gravados).toMatchObject([{ acao, autor: 'desconhecido', fonte: '10_sobra' }]);
    }
  });
  it('marca de robô espera a 2ª leitura', async () => {
    for (const [tentativas, acao] of [[0, 'tentar'], [1, 'pronta']] as const) {
      const b = banco([{ id: 'm', tentativas, texto: 'Aqui é do Acreditando! Oi' }]);
      await rodarCom(b, buscarDe(b, () => res([api('m', 5)])));
      expect(b.gravados).toMatchObject([{ acao, autor: 'robo' }]);
    }
  });
});

describe('canal', () => {
  it('conversa de outro canal é recusada sem ler', async () => {
    const b = banco([{ id: 'm', chat: 'CANALB-1' }]);
    const f = buscarDe(b, () => res([]));
    await rodarCom(b, f);
    expect(f).not.toHaveBeenCalled();
    expect(b.gravados).toMatchObject([{ acao: 'pronta', autor: 'desconhecido', fonte: '10_canal_recusado' }]);
  });
  it.each([
    { organization_id: 'outra' }, { credentials: { gptmakerChannelId: 'CANALA' } }, { credentials: { apiToken: TOKEN } },
  ])('canal sem org, token ou código não lê (%#)', async (canal) => {
    const b = banco([{ id: 'm' }], { canal });
    const f = buscarDe(b, () => res([]));
    await rodarCom(b, f);
    expect(f).not.toHaveBeenCalled();
  });
  it('usa o chat da mensagem', async () => {
    const b = banco([{ id: 'm', chat: 'CANALA-77' }]);
    const f = buscarDe(b, () => res([]));
    await rodarCom(b, f);
    expect(String(f.mock.calls[0][0])).toContain('/v2/chat/CANALA-77/messages?page=1&pageSize=50');
  });
});

describe('limites e falhas', () => {
  const tres = () => [
    { id: 'a', conv: 'c1', chat: 'CANALA-1' }, { id: 'b', conv: 'c2', chat: 'CANALA-2' }, { id: 'd', conv: 'c3', chat: 'CANALA-3' },
  ];
  it('conta ANTES de chamar; teto cheio não chama e devolve', async () => {
    const b = banco([{ id: 'm' }]);
    await rodarCom(b, buscarDe(b, () => res([api('m', 5, { agentId: 'A' })])));
    expect(b.eventos.filter((e) => e === 'API' || e === 'autoria_contar_chamada')).toEqual(['autoria_contar_chamada', 'API']);
    const c = banco([{ id: 'm' }], { tetos: [false] });
    const f = buscarDe(c, () => res([]));
    const r = await rodarCom(c, f);
    expect(f).not.toHaveBeenCalled();
    expect(c.gravados).toEqual([{ message_id: 'm', reserva: 'r', acao: 'devolver' }]);
    expect(r.motivo).toBe('teto_ou_pausa');
  });
  it.each([[429, 'http_429'], [500, 'geral_http_500'], [503, 'geral_http_503']])('%s em todas: falha geral, pausa uma vez, ninguém gasta', async (s, motivo) => {
    const b = banco(tres());
    const r = await rodarCom(b, buscarDe(b, () => res({}, s)));
    expect(b.eventos.filter((e) => e === 'autoria_pausar')).toHaveLength(1);
    expect(b.eventos).not.toContain('autoria_parar');
    expect(b.eventos).not.toContain('autoria_zerar_pausa');
    expect(b.gravados.map((g) => g.acao)).toEqual(['devolver', 'devolver', 'devolver']);
    expect(r).toMatchObject({ ok: false, motivo });
    expect(b.gravados.some((g) => g.espera === true)).toBe(true);
  });
  it.each([401, 403])('%s para e avisa uma vez', async (s) => {
    const b = banco(tres());
    await rodarCom(b, buscarDe(b, () => res({}, s)));
    expect(b.eventos.filter((e) => e === 'autoria_parar')).toHaveLength(1);
    expect(b.eventos).not.toContain('autoria_pausar');
    expect(b.gravados.every((g) => g.acao === 'devolver')).toBe(true);
  });
  it.each(['TimeoutError', 'TypeError'])('%s pausa e devolve', async (name) => {
    const b = banco([{ id: 'm' }]);
    await rodarCom(b, buscarDe(b, () => { throw Object.assign(new Error('x'), { name }); }));
    expect(b.eventos).toContain('autoria_pausar');
    expect(b.gravados).toMatchObject([{ acao: 'devolver' }]);
  });
  it('para aos 45 s: quem não começou é devolvido', async () => {
    const b = banco(tres());
    let agora = T;
    const f = buscarDe(b, () => { agora += 45_001; return res([api('a', 5, { agentId: 'A' }), api('v', 90)]); });
    await rodarCom(b, f, 'rotina', { agora: () => agora });
    expect(f.mock.calls.length).toBeLessThanOrEqual(2);
    expect(b.gravados.find((g) => g.message_id === 'd')?.acao).toBe('devolver');
  });
  it('no máximo 2 conversas juntas', async () => {
    const b = banco(tres());
    let juntas = 0;
    let maximo = 0;
    await rodarCom(b, buscarDe(b, async () => {
      maximo = Math.max(maximo, ++juntas);
      await new Promise((r) => setTimeout(r, 5));
      juntas--;
      return res([]);
    }));
    expect(maximo).toBe(2);
  });
  it('espera até 6 s por chamada', async () => {
    const s = vi.spyOn(AbortSignal, 'timeout');
    const b = banco([{ id: 'm' }]);
    await rodarCom(b, buscarDe(b, () => res([])));
    expect(s).toHaveBeenCalledWith(6000);
  });
  it.each([
    { ligada: false }, { pausada_ate: new Date(T + 1000).toISOString() },
  ])('chave, parada ou pausa: não reserva nem lê (%#)', async (controle) => {
    const b = banco([{ id: 'm' }], { controle });
    const f = buscarDe(b, () => res([]));
    await rodarCom(b, f);
    expect(f).not.toHaveBeenCalled();
    expect(b.eventos).toEqual(['tabela:autoria_controle']);
  });
  it('não toca em mensagens nem conversas', async () => {
    const b = banco([{ id: 'm' }]);
    await rodarCom(b, buscarDe(b, () => res([api('m', 5, { agentId: 'A' })])));
    expect(b.eventos.filter((e) => /messaging_(messages|conversations)/.test(e))).toEqual([]);
  });
});

describe('transferências (AC6c)', () => {
  it('guarda só id, conversa, hora e tipo', async () => {
    const b = banco([{ id: 'm' }]);
    const n = { role: 'system', type: 'NOTIFICATION' };
    await rodarCom(b, buscarDe(b, () => res([
      api('h', 1, { ...n, agentId: 'A', conversationNotificationType: 'TRANSFER_HUMAN', text: 'segredo' }),
      api('q', 2, { ...n, conversationNotificationType: 'TRANSFER_QUEUE' }),
      api('s', 3, { ...n, conversationNotificationType: 'START_INTERACTION_HUMAN' }),
      api('m', 5, { agentId: 'A' }),
    ])));
    const base = { organization_id: 'org', conversation_id: 'conv' };
    expect(b.transferencias).toEqual([
      { ...base, external_id: 'h', ocorrida_em: new Date(T - 60_000).toISOString(), tipo: 'TRANSFER_HUMAN' },
      { ...base, external_id: 'q', ocorrida_em: new Date(T - 120_000).toISOString(), tipo: 'TRANSFER_QUEUE' },
    ]);
  });
});

describe('histórico (AC8)', () => {
  const controle = { historico_fase: 7 };
  it('lê várias páginas, 1 por segundo, até passar da mais antiga', async () => {
    const b = banco([{ id: 'm', min: 5 }], { controle });
    const esperar = vi.fn(async () => {});
    const ultima = cheia(5.1, [api('m', 5, { metadata: { senderName: 'P' } })]);
    const f = buscarDe(b, (p) => res(p < 5 ? cheia(p) : ultima));
    await rodarCom(b, f, 'historico', { esperar });
    expect(f).toHaveBeenCalledTimes(5);
    expect(esperar.mock.calls).toEqual(Array(5).fill([1000]));
    expect(b.gravados).toMatchObject([{ acao: 'pronta', autor: 'pessoa', fonte: '5_nome' }]);
  });
  it('parou no meio: grava o que achou e devolve o resto com a página', async () => {
    const b = banco([{ id: 'm', min: 500 }, { id: 'n' }], { controle, tetos: [true, true, false] });
    await rodarCom(b, buscarDe(b, (p) => res(cheia(p, p === 1 ? [api('n', 1.3, { agentId: 'A' })] : []))), 'historico');
    expect(b.gravados).toMatchObject([{ message_id: 'n', acao: 'pronta' }, { message_id: 'm', acao: 'devolver', pagina: 3 }]);
  });
  it('retoma da página guardada', async () => {
    const b = banco([{ id: 'm', pagina: 9 }], { controle });
    const f = buscarDe(b, () => res([api('m', 5, { agentId: 'A' })]));
    await rodarCom(b, f, 'historico');
    expect(String(f.mock.calls[0][0])).toContain('page=9&');
  });
  it('para em 40 páginas: desconhecido, "não alcançada"', async () => {
    const b = banco([{ id: 'm', min: 5000 }], { controle });
    const f = buscarDe(b, (p) => res(cheia(p)));
    await rodarCom(b, f, 'historico');
    expect(f).toHaveBeenCalledTimes(40);
    expect(b.gravados).toMatchObject([{ acao: 'pronta', autor: 'desconhecido', fonte: '10_nao_alcancada' }]);
  });
  it('sem fase não faz nada', async () => {
    const b = banco([{ id: 'm' }]);
    expect((await rodarCom(b, buscarDe(b, () => res([])), 'historico')).motivo).toBe('sem_fase');
  });
});

describe('Q1 — cadastro errado não vira desconhecido', () => {
  const definitivas = (b: ReturnType<typeof banco>) => b.gravados.filter((g) => g.acao !== 'devolver');
  const parou = (b: ReturnType<typeof banco>) => b.chamadas.filter(([n]) => n === 'autoria_parar').map(([, a]) => a.p_codigo);
  it.each([
    ['canal_errado', { confere: false }],
    ['canal_errado', { confere: false, canal: { credentials: { apiToken: TOKEN, gptmakerChannelId: 'OUTRO' } } }],
    ['token_vazio', { canal: { credentials: { gptmakerChannelId: 'CANALA' } } }],
  ] as [string, Opc][])('%s: devolve sem gastar, para, falha e não lê (%#)', async (causa, o) => {
    const b = banco([{ id: 'm' }, { id: 'n', conv: 'c2', chat: 'CANALA-2' }], o);
    const f = buscarDe(b, () => res([]));
    const r = await rodarCom(b, f);
    expect(f).not.toHaveBeenCalled();
    expect(definitivas(b)).toEqual([]);
    expect(b.gravados).toHaveLength(2);
    expect(parou(b)).toEqual([causa]);
    expect(r).toMatchObject({ ok: false, motivo: causa });
  });
  it('canal de outro provedor segue recusado; canal apagado gasta tentativa', async () => {
    const b = banco([{ id: 'm' }], { provider: 'evolution' });
    await rodarCom(b, buscarDe(b, () => res([])));
    expect(b.gravados).toMatchObject([{ acao: 'pronta', fonte: '10_canal_recusado' }]);
    const c = banco([{ id: 'm' }], { apagado: true });
    await rodarCom(c, buscarDe(c, () => res([])));
    expect(c.gravados).toMatchObject([{ acao: 'tentar', erro: 'canal_apagado' }]);
    expect(parou(c)).toEqual([]);
  });
  const falhas: [string, () => Response][] = [
    ['http_404', () => res({}, 404)], ['http_400', () => res({}, 400)], ['vazia', () => res([])], ['formato', () => res('x')],
  ];
  it.each(falhas)('token de outra conta (%s em tudo): testa o acesso, devolve, pausa e avisa', async (codigo, resposta) => {
    const b = banco([1, 2, 3, 4, 5, 6].map((i) => ({ id: `m${i}`, conv: `c${i}`, chat: `CANALA-${i}` })), { prova: 'CANALA-99' });
    const f = buscarDe(b, resposta);
    const r = await rodarCom(b, f);
    expect(definitivas(b)).toEqual([]);
    expect(new Set(b.gravados.map((g) => g.message_id)).size).toBe(6);
    expect(f.mock.calls.length).toBeLessThanOrEqual(5);
    expect(b.chamadas.filter(([n]) => n === 'autoria_pausar')).toEqual([['autoria_pausar', { p_codigo: `geral_${codigo}` }]]);
    expect(r.ok).toBe(false);
  });
  it.each(falhas)('conversa apagada (%s) e o resto vivo: só ela gasta tentativa', async (_c, resposta) => {
    const b = banco([{ id: 'x', conv: 'c1', chat: 'CANALA-1' }, { id: 'm', conv: 'c2', chat: 'CANALA-2' }]);
    await rodar(b.db, 'rotina', {
      buscar: (async (u: string) => (u.includes('CANALA-1/') ? resposta() : res([api('m', 5, { agentId: 'A' })]))) as unknown as typeof fetch,
      agora: () => T,
    });
    expect(b.gravados.find((g) => g.message_id === 'x')).toMatchObject({ acao: 'tentar' });
    expect(b.gravados.find((g) => g.message_id === 'm')).toMatchObject({ acao: 'pronta', autor: 'ia' });
    expect(parou(b)).toEqual([]);
  });
  it('conversa apagada sozinha: o teste em outra conversa prova o acesso e ela gasta tentativa', async () => {
    const b = banco([{ id: 'x' }], { prova: 'CANALA-99' });
    await rodar(b.db, 'rotina', {
      buscar: (async (u: string) => (u.includes('CANALA-99/') ? res([api('z', 5)]) : res({}, 404))) as unknown as typeof fetch,
      agora: () => T,
    });
    expect(b.gravados).toMatchObject([{ message_id: 'x', acao: 'tentar', erro: 'http_404' }]);
    expect(parou(b)).toEqual([]);
    expect(b.eventos.filter((e) => e === 'autoria_contar_chamada')).toHaveLength(2);
  });
  it('sem conversa de prova: devolve com erro (fim da fila) e pausa', async () => {
    const b = banco([{ id: 'x' }]);
    await rodarCom(b, buscarDe(b, () => res({}, 404)));
    expect(b.gravados).toMatchObject([{ acao: 'devolver', erro: 'http_404' }]);
    expect(b.eventos).toContain('autoria_pausar');
  });
  it('3 apagadas na frente não barram: o teste passa e elas gastam tentativa', async () => {
    const b = banco([1, 2, 3].map((i) => ({ id: `m${i}`, conv: `c${i}`, chat: `CANALA-${i}` })), { prova: 'CANALA-99' });
    await rodar(b.db, 'rotina', {
      buscar: (async (u: string) => (u.includes('CANALA-99/') ? res([api('z', 5)]) : res({}, 404))) as unknown as typeof fetch,
      agora: () => T,
    });
    expect(b.gravados.map((g) => g.acao)).toEqual(['tentar', 'tentar', 'tentar']);
  });
});

describe('Q5 — uma conversa com defeito não trava as outras', () => {
  const tres = () => ['x', 'm', 'n'].map((id, i) => ({ id, conv: `c${i}`, chat: `CANALA-${i}` }));
  const chamadasDe = (b: ReturnType<typeof banco>, nome: string) => b.chamadas.filter(([n]) => n === nome);
  const so = (ruim: () => Response) => (async (u: string) =>
    (u.includes('CANALA-0/') ? ruim() : res([api(u.includes('CANALA-1/') ? 'm' : 'n', 5, { agentId: 'A' })]))) as unknown as typeof fetch;
  const tempo = () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); };
  const casos: [string, () => Response][] = [['http_500', () => res({}, 500)], ['http_404', () => res({}, 404)], ['vazia', () => res([])], ['tempo', tempo]];
  for (const tipo of ['rotina', 'historico'] as const) {
    const o = { controle: { historico_fase: tipo === 'historico' ? 7 : null } };
    it.each(casos)(`${tipo}: só ela com %s gasta tentativa; as outras são lidas e nada pausa`, async (erro, ruim) => {
      const b = banco(tres(), o);
      const r = await rodarCom(b, so(ruim), tipo);
      expect(b.gravados.find((g) => g.message_id === 'x')).toMatchObject({ acao: 'tentar', erro, autor: 'desconhecido', fonte: '10_nao_foi_possivel_ler' });
      expect(b.gravados.filter((g) => g.acao === 'pronta').map((g) => g.message_id).sort()).toEqual(['m', 'n']);
      expect(chamadasDe(b, 'autoria_pausar')).toEqual([]);
      expect(r.ok).toBe(true);
    });
    it.each(casos)(`${tipo}: todas com %s: ninguém gasta, espera no fim da fila, pausa uma vez`, async (erro, ruim) => {
      const b = banco(tres(), o);
      const r = await rodarCom(b, vi.fn(async () => ruim()), tipo);
      expect(b.gravados).toHaveLength(3);
      expect(b.gravados.every((g) => g.acao === 'devolver' && g.espera === true)).toBe(true);
      expect(chamadasDe(b, 'autoria_pausar')).toEqual([['autoria_pausar', { p_codigo: `geral_${erro}` }]]);
      expect(r).toMatchObject({ ok: false, motivo: `geral_${erro}` });
    });
  }
  it('429: só quem foi tentado espera; os outros voltam na frente', async () => {
    const b = banco(tres(), { controle: { historico_fase: 7 } });
    await rodarCom(b, so(() => res({}, 429)), 'historico');
    expect(b.gravados.find((g) => g.message_id === 'x')).toMatchObject({ acao: 'devolver', espera: true });
    for (const id of ['m', 'n']) expect(b.gravados.find((g) => g.message_id === id)?.espera).toBeUndefined();
  });
  it('a própria leitura boa não vale como prova: precisa ser OUTRA conversa', async () => {
    const b = banco([{ id: 'm', min: 500 }]);
    await rodarCom(b, buscarDe(b, (p) => (p === 1 ? res(cheia(1)) : res({}, 500))));
    expect(b.gravados).toMatchObject([{ acao: 'devolver', espera: true, erro: 'http_500' }]);
    const c = banco([{ id: 'm', min: 500 }], { prova: 'CANALA-99' });
    await rodar(c.db, 'rotina', {
      buscar: (async (u: string) => (u.includes('CANALA-99/') ? res([api('z', 5)]) : u.includes('page=1&') ? res(cheia(1)) : res({}, 500))) as unknown as typeof fetch,
      agora: () => T,
    });
    expect(c.gravados).toMatchObject([{ acao: 'tentar', erro: 'http_500' }]);
  });
  it('tempo que acaba com a rodada não é culpa da conversa', async () => {
    const b = banco([{ id: 'm' }]);
    let agora = T;
    const f = vi.fn(async () => { agora = T + 44_000; return res(cheia(1)); })
      .mockImplementationOnce(async () => { agora = T + 44_000; return res(cheia(1)); })
      .mockImplementationOnce(async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); });
    await rodarCom(b, f, 'rotina', { agora: () => agora });
    expect(b.gravados).toEqual([{ message_id: 'm', reserva: 'r', acao: 'devolver' }]);
    expect(chamadasDe(b, 'autoria_pausar')).toEqual([]);
  });
  it('erro de banco numa: ela espera, as outras voltam já, e pausa', async () => {
    const b = banco(tres(), {
      controle: { historico_fase: 7 },
      antes: async (n, a) => {
        const i = a?.p_itens as Linha[] | undefined;
        if (n === 'autoria_gravar' && i?.[0].message_id === 'x' && i[0].acao !== 'devolver') return 'XX000';
      },
    });
    const f = vi.fn(async (u: string) => res([api(['x', 'm', 'n'][Number(u.match(/CANALA-(\d)/)![1])], 5, { agentId: 'A' })]));
    await rodarCom(b, f, 'historico');
    expect(b.gravados.find((g) => g.message_id === 'x')).toMatchObject({ acao: 'devolver', espera: true, erro: 'banco' });
    for (const id of ['m', 'n']) expect(b.gravados.find((g) => g.message_id === id)).toEqual({ message_id: id, reserva: 'r', acao: 'devolver' });
    expect(chamadasDe(b, 'autoria_pausar')).toEqual([['autoria_pausar', { p_codigo: 'banco' }]]);
  });
  it('contexto que falha no lote é lido conversa a conversa', async () => {
    const b = banco(tres(), { antes: async (n, a) => (n === 'autoria_contexto' && (a.p_ids as string[]).length > 1 ? '22P02' : undefined) });
    await rodarCom(b, so(() => res([api('x', 5, { agentId: 'A' })])));
    expect(b.gravados.map((g) => g.acao)).toEqual(['pronta', 'pronta', 'pronta']);
  });
});

describe('parada: uma chamada de teste por hora', () => {
  const vista = new Date(T - 7_200_000).toISOString();
  const controle = { parada_por: 'http_401', parada_em: vista };
  const varias = () => [1, 2, 3].map((i) => ({ id: `m${i}`, conv: `c${i}`, chat: `CANALA-${i}` }));
  it('sem vez no teste: não reserva nem lê', async () => {
    const b = banco(varias(), { controle });
    const f = buscarDe(b, () => res([]));
    expect((await rodarCom(b, f)).motivo).toBe('parada');
    expect(f).not.toHaveBeenCalled();
    expect(b.eventos).not.toContain('autoria_reservar');
  });
  it.each([401, 404, 429])('teste com %s: 1 chamada só, não gasta, não para nem pausa de novo', async (s) => {
    const b = banco(varias(), { controle, teste: true, prova: 'CANALA-99' });
    const f = buscarDe(b, () => res({}, s));
    await rodarCom(b, f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(b.gravados.every((g) => g.acao === 'devolver')).toBe(true);
    for (const n of ['autoria_parar', 'autoria_pausar', 'autoria_religar']) expect(b.eventos).not.toContain(n);
  });
  it('leitura boa religa só a parada vista e segue', async () => {
    const b = banco(varias(), { controle, teste: true });
    const f = vi.fn(async (u: string) => res([api(`m${u.match(/CANALA-(\d)/)![1]}`, 5, { agentId: 'A' })]));
    await rodarCom(b, f);
    expect(b.chamadas.filter(([n]) => n === 'autoria_religar')).toEqual([['autoria_religar', { p_vista: vista }]]);
    expect(b.gravados.filter((g) => g.acao === 'pronta')).toHaveLength(3);
    expect(b.chamadas.filter(([n]) => n === 'autoria_contar_chamada').map(([, a]) => a.p_teste)).toEqual([true, false, false]);
  });
  it('a pausa e a chave vêm antes do teste', async () => {
    for (const c of [{ ligada: false }, { pausada_ate: new Date(T + 1000).toISOString() }]) {
      const b = banco(varias(), { controle: { ...controle, ...c }, teste: true });
      await rodarCom(b, buscarDe(b, () => res([])));
      expect(b.eventos).toEqual(['tabela:autoria_controle']);
    }
  });
});

describe('Q2 — só leitura boa encerra a pausa', () => {
  const zerou = (b: ReturnType<typeof banco>) => b.chamadas.filter(([n]) => n === 'autoria_zerar_pausa');
  it('sem nada a fazer, teto cheio ou recusada: não zera', async () => {
    for (const b of [banco([]), banco([{ id: 'm' }], { tetos: [false] }), banco([{ id: 'm', chat: 'CANALB-1' }])]) {
      await rodarCom(b, buscarDe(b, () => res([])));
      expect(zerou(b)).toEqual([]);
    }
  });
  it('leu: zera só a pausa que viu ao começar', async () => {
    const vista = new Date(T - 1000).toISOString();
    const b = banco([{ id: 'm' }], { controle: { pausada_ate: vista } });
    await rodarCom(b, buscarDe(b, () => res([api('m', 5, { agentId: 'A' })])));
    expect(zerou(b)).toEqual([['autoria_zerar_pausa', { p_vista: vista }]]);
  });
});

describe('Q3 — mensagem nova no histórico exige busca nova', () => {
  it('uma na página 5 e uma nova: recomeça da 1 e não prova o par sem procurar', async () => {
    const hora = (ms: number) => new Date(T - 300_000 + ms).toISOString();
    const b = banco([{ id: 'velha', min: 400, pagina: 5 }, { id: 'nova', vazio: true, pagina: 1 }], {
      controle: { historico_fase: 7 },
      avisos: [
        { ext: 'nova', contexto: 'c', papel: 'assistant', data: hora(0) },
        { ext: 't', contexto: 'c', papel: 'tool', data: hora(1) },
      ],
    });
    const f = buscarDe(b, (p) => res(p === 1 ? cheia(1, [api('nova', 1.2, { metadata: { senderName: 'P' } })]) : [api('fim', 900)]));
    await rodarCom(b, f, 'historico');
    expect(String(f.mock.calls[0][0])).toContain('page=1&');
    expect(b.gravados.find((g) => g.message_id === 'nova')).toMatchObject({ autor: 'pessoa', fonte: '5_nome' });
  });
});

describe('Q4 — erro de banco', () => {
  it('espera a outra conversa, e devolve sem gastar o que sobrou', async () => {
    let vivas = 0;
    const b = banco([{ id: 'a', conv: 'c1', chat: 'CANALA-1' }, { id: 'b', conv: 'c2', chat: 'CANALA-2' }, { id: 'd', conv: 'c3', chat: 'CANALA-3' }], {
      antes: async (nome, args) => {
        const itens = args?.p_itens as Linha[] | undefined;
        if (nome === 'autoria_gravar' && itens?.[0].message_id === 'a' && itens[0].acao !== 'devolver') return 'XX000';
      },
    });
    const f = vi.fn(async (u: string) => {
      vivas++;
      await new Promise((r) => setTimeout(r, u.includes('CANALA-2/') ? 40 : 1));
      vivas--;
      return res([api(u.includes('CANALA-2/') ? 'b' : 'a', 5, { agentId: 'A' }), api('v', 90)]);
    });
    const r = await rodarCom(b, f);
    expect(vivas).toBe(0);
    const depois = b.eventos.length;
    await new Promise((ok) => setTimeout(ok, 80));
    expect(b.eventos.length).toBe(depois);
    expect(f).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ ok: false, motivo: 'autoria_gravar:XX000' });
    expect(b.gravados.find((g) => g.message_id === 'b')).toMatchObject({ acao: 'pronta' });
    for (const id of ['a', 'd']) {
      expect(b.gravados.filter((g) => g.message_id === id).every((g) => g.acao === 'devolver')).toBe(true);
      expect(b.gravados.some((g) => g.message_id === id)).toBe(true);
    }
  });
});

describe('segredo', () => {
  it('token, telefone e texto nunca vão para log, resumo ou banco', async () => {
    const logs = (['log', 'error', 'warn', 'info'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    const b = banco([{ id: 'm', chat: 'CANALA-5511999990000', texto: 'TEXTO-DO-LEAD' }]);
    const saidas: unknown[] = [];
    const casos = [
      () => res({ erro: TOKEN }, 401), () => res({}, 500), () => res([api('m', 5)]),
      () => { throw new Error(`Bearer ${TOKEN} CANALA-5511999990000`); },
    ];
    for (const f of casos) saidas.push(await rodarCom(b, buscarDe(b, f)));
    const p = await lerPagina(TOKEN, 'CANALA-5511999990000', 1, 6000, (async () => { throw new Error(TOKEN); }) as typeof fetch);
    const tudo = JSON.stringify([saidas, p, b.rodadas, b.gravados, logs.map((l) => l.mock.calls)]);
    for (const s of [TOKEN, '5511999990000', 'TEXTO-DO-LEAD']) expect(tudo).not.toContain(s);
  });
});
