// Story 2.80 — a regra, linha por linha. Dados inventados.
import { describe, expect, it } from 'vitest';
import { classificar, conversaEhDoCanal, provarPares, type Aviso, type ItemDaApi, type Leitura, type Mensagem } from './regra';
import { temMarcaDeRobo } from './marcasDeRobo';

const T = Date.parse('2026-11-20T12:00:00.000Z');
const iso = (ms: number) => new Date(T + ms).toISOString();
const msg = (x: Partial<Mensagem> = {}): Mensagem => ({
  id: 'u1', ext: 'E1', senderType: null, contentType: 'text', criadaEm: iso(0), texto: 'texto livre',
  mediaUrl: null, iniciadaEm: null, aviso: { contexto: 'c', papel: 'assistant', data: iso(0), vazio: false }, originais: [], ...x,
});
const item = (x: Partial<ItemDaApi> = {}): ItemDaApi => ({
  id: 'E1', time: T, role: 'assistant', type: 'TEXT', agentId: null, senderName: null, notificacao: null, ...x,
});
const achada = (x: Partial<ItemDaApi> = {}): Leitura => ({ estado: 'achada', item: item(x) });
const NAO: Leitura = { estado: 'naoAchada' };
const nada = new Set<string>();
const VAZIO = { contexto: 'c', papel: 'assistant', data: iso(0), vazio: true };
const MARCA = 'Oi! Aqui é do Acreditando! Temos novidades.';
const orig = (x = {}) => ({ criadaEm: iso(0), contentType: 'text', texto: 'texto livre', mediaUrl: null, ...x });

describe('a regra, linha por linha', () => {
  it('1 — usuário no CRM é pessoa', () => {
    expect(classificar(msg({ senderType: 'user' }), NAO, nada)).toMatchObject({ autor: 'pessoa', fonte: '1_usuario_crm', contaComoFala: true });
  });
  it('2a — role tool é IA e não é fala', () => {
    const m = msg({ aviso: { ...VAZIO, papel: 'tool', vazio: false } });
    expect(classificar(m, NAO, nada)).toMatchObject({ autor: 'ia', fonte: '2a_ferramenta', contaComoFala: false });
  });
  it('2b — vazio com par e não achado é IA e não é fala', () => {
    expect(classificar(msg({ aviso: VAZIO }), NAO, new Set(['E1']))).toMatchObject({ autor: 'ia', fonte: '2b_par', contaComoFala: false });
  });
  it('2b — vazio sozinho é desconhecido', () => {
    expect(classificar(msg({ aviso: VAZIO }), NAO, nada)).toMatchObject({ autor: 'desconhecido', fonte: '10_nao_achada' });
  });
  it.each(['acabou', 'naoAlcancada'] as const)('2b — sem leitura completa (%s) o par não vale', (estado) => {
    expect(classificar(msg({ aviso: VAZIO }), { estado }, new Set(['E1'])).autor).toBe('desconhecido');
  });
  it('2b — vazio achado na API segue as linhas seguintes', () => {
    expect(classificar(msg({ aviso: VAZIO }), achada({ senderName: 'Pessoa' }), new Set(['E1'])).fonte).toBe('5_nome');
  });
  it('2b — com texto, o par não vale', () => {
    expect(classificar(msg(), NAO, new Set(['E1'])).autor).toBe('desconhecido');
  });
  it('3 — agente e nome juntos: desconhecido e definitivo', () => {
    expect(classificar(msg(), achada({ agentId: 'A', senderName: 'P' }), nada)).toMatchObject({ autor: 'desconhecido', fonte: '3_conflito', definitivo: true });
  });
  it('4 — agente é IA', () => {
    expect(classificar(msg({ texto: MARCA }), achada({ agentId: 'A' }), nada)).toMatchObject({ autor: 'ia', fonte: '4_agente', contaComoFala: true });
  });
  it('5 — nome é pessoa, antes da marca de robô', () => {
    expect(classificar(msg({ texto: MARCA }), achada({ senderName: 'P' }), nada)).toMatchObject({ autor: 'pessoa', fonte: '5_nome' });
  });
  it.each(['user', ''])('nome num item de papel "%s" não prova pessoa', (role) => {
    expect(classificar(msg(), achada({ role, senderName: 'Lead' }), nada).autor).toBe('desconhecido');
  });
  it('agente num item de papel "user" não prova IA', () => {
    expect(classificar(msg(), achada({ role: 'user', agentId: 'A' }), nada).fonte).toBe('10_papel');
  });
  it('aviso do sistema sem agente não prova pessoa', () => {
    expect(classificar(msg(), achada({ role: 'system', senderName: 'P' }), nada).autor).toBe('desconhecido');
  });
  it('6 — cartão é pessoa', () => {
    expect(classificar(msg(), achada({ type: 'CONTACT' }), nada)).toMatchObject({ autor: 'pessoa', fonte: '6_cartao' });
  });
  it.each([[0, true], [180_000, true], [180_001, false], [-1, false]])('7 — %s ms depois de "Iniciar conversa": %s', (ms, vale) => {
    const r = classificar(msg({ iniciadaEm: iso(-ms), texto: MARCA }), achada(), nada);
    expect(r.fonte).toBe(vale ? '7_iniciar_conversa' : '9_marca');
  });
  it.each([
    [orig({ criadaEm: iso(-120_000) }), true],
    [orig({ criadaEm: iso(-120_001) }), false],
    [orig({ texto: 'texto livre mais' }), false],
    [orig({ contentType: 'image' }), false],
  ])('8 — cópia só até 2 min e mesmo conteúdo (%#)', (o, vale) => {
    const r = classificar(msg({ originais: [o] }), achada(), nada);
    expect(r).toMatchObject(vale
      ? { autor: 'pessoa', fonte: '8_copia_crm', contaComoFala: false }
      : { autor: 'desconhecido', fonte: '10_sobra' });
  });
  it('8 — mídia só com o mesmo endereço', () => {
    const m = (a: string | null, b: string | null) => classificar(
      msg({ contentType: 'audio', texto: '', mediaUrl: a, originais: [orig({ contentType: 'audio', texto: '', mediaUrl: b })] }),
      achada(), nada).autor;
    expect([m('x', 'x'), m('x', 'y'), m(null, null)]).toEqual(['pessoa', 'desconhecido', 'desconhecido']);
  });
  it('9 — marca conhecida é robô', () => {
    expect(classificar(msg({ texto: MARCA }), achada(), nada)).toMatchObject({ autor: 'robo', fonte: '9_marca', contaComoFala: true });
  });
  it('10 — o resto é desconhecido e tenta de novo', () => {
    expect(classificar(msg(), achada(), nada)).toMatchObject({ autor: 'desconhecido', fonte: '10_sobra', contaComoFala: true, definitivo: false });
  });
  it.each(['naoAchada', 'acabou', 'naoAlcancada'] as const)('10 — não achada (%s) nunca usa marca, cópia ou hora', (estado) => {
    const m = msg({ texto: MARCA, iniciadaEm: iso(-1000), originais: [orig({ texto: MARCA })] });
    expect(classificar(m, { estado }, nada).autor).toBe('desconhecido');
  });
  it('campo em branco não é sinal', () => {
    expect(classificar(msg(), achada({ agentId: ' ', senderName: ' ' }), nada).fonte).toBe('10_sobra');
  });
});

describe('par do aviso vazio', () => {
  const av = (ext: string, papel: string, ms: number, contexto = 'c'): Aviso => ({ ext, papel, contexto, data: iso(ms) });
  const p = (l: Aviso[], achados: string[] = []) => [...provarPares(l, new Set(achados))];
  it('a 1 ms e a 2 s vale; a mais de 2 s, não', () => {
    expect(p([av('v', 'assistant', 0), av('t', 'tool', 1)])).toEqual(['v']);
    expect(p([av('v', 'assistant', 0), av('t', 'tool', 2000)])).toEqual(['v']);
    expect(p([av('v', 'assistant', 0), av('t', 'tool', 2001)])).toEqual([]);
  });
  it('tool antes do vazio, ou de outra conversa, não vale', () => {
    expect(p([av('v', 'assistant', 1), av('t', 'tool', 0)])).toEqual([]);
    expect(p([av('v', 'assistant', 0), av('t', 'tool', 1, 'outra')])).toEqual([]);
  });
  it('dois vazios para um tool: só um ganha', () => {
    expect(p([av('v1', 'assistant', 0), av('v2', 'assistant', 1), av('t', 'tool', 2)])).toEqual(['v1']);
  });
  it('vazio achado na API não ganha nem gasta o par', () => {
    expect(p([av('v1', 'assistant', 0), av('v2', 'assistant', 1), av('t', 'tool', 2)], ['v1'])).toEqual(['v2']);
  });
  it('vazio sozinho e hora inválida não provam', () => {
    expect(p([av('v', 'assistant', 0)])).toEqual([]);
    expect(p([av('v', 'assistant', 0), { ...av('t', 'tool', 1), data: 'x' }])).toEqual([]);
  });
});

describe('marcas e canal', () => {
  it('palavra solta não é marca', () => {
    for (const t of ['', 'Amanhã é feriado, tá?', 'Desculpe a demora!', 'Há um tempo você veio aqui']) {
      expect(temMarcaDeRobo(t)).toBe(false);
    }
  });
  it('só o prefixo exato do canal passa', () => {
    expect(conversaEhDoCanal('CANALA-1', 'CANALA')).toBe(true);
    const ruins: [string, unknown][] = [
      ['CANALB-1', 'CANALA'], ['CANALAX-1', 'CANALA'], ['CANALA-', 'CANALA'], ['public-api-1', 'CANALA'], ['-1', ''], ['x-1', undefined],
    ];
    for (const [c, k] of ruins) expect(conversaEhDoCanal(c, k)).toBe(false);
  });
});
