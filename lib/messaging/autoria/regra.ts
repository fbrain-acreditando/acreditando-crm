/**
 * Story 2.80 — quem enviou a mensagem. Função pura: sem banco, sem rede.
 *
 * A ordem das linhas É a regra. Falta de sinal vira "desconhecido", nunca IA, pessoa ou robô.
 */
import { temMarcaDeRobo } from './marcasDeRobo';

export type Autor = 'ia' | 'pessoa' | 'robo' | 'desconhecido';

/** Item da API da IA do WhatsApp, só com o que a regra usa. */
export interface ItemDaApi {
  id: string;
  time: number;
  role: string;
  type: string | null;
  agentId: string | null;
  senderName: string | null;
  notificacao: string | null;
}

export interface Original {
  criadaEm: string;
  contentType: string;
  texto: string;
  mediaUrl: string | null;
}

export interface Mensagem {
  id: string;
  /** Id no fornecedor. O casamento é por igualdade exata. */
  ext: string | null;
  senderType: string | null;
  contentType: string;
  criadaEm: string;
  texto: string;
  mediaUrl: string | null;
  /** Preenchido só quando a conversa tem a marca "iniciada pelo CRM". */
  iniciadaEm: string | null;
  aviso: { contexto: string | null; papel: string; data: string; vazio: boolean } | null;
  /** Envios de usuário do CRM, ainda sem id real, a até 2 min na mesma conversa. */
  originais: Original[];
}

/** Aviso do webhook que entra no pareamento: `tool`, ou `assistant` vazio. */
export interface Aviso {
  ext: string;
  contexto: string | null;
  papel: string;
  data: string;
}

/**
 * `achada` só com id exato. `naoAchada` exige leitura sem erro que PASSOU da hora da mensagem.
 * `acabou`: a conversa terminou antes disso. `naoAlcancada`: bateu no limite de páginas.
 */
export type Leitura =
  | { estado: 'achada'; item: ItemDaApi }
  | { estado: 'naoAchada' | 'acabou' | 'naoAlcancada' };

export interface Resultado {
  autor: Autor;
  contaComoFala: boolean;
  fonte: string;
  /** false = ainda pode mudar (o nome pode demorar a aparecer): tentar de novo. */
  definitivo: boolean;
}

const DOIS_MIN = 120_000;
const TRES_MIN = 180_000;
const DOIS_SEGUNDOS = 2_000;

const normal = (s: string) => s.replace(/\s+/g, ' ').trim();
const cheio = (s: string | null) => (s ?? '').trim() !== '';

/**
 * Linha 2(b): cada aviso vazio da IA leva no máximo um `tool` da mesma conversa, de 0 a 2 s
 * depois, pela hora do próprio aviso. Vazio que existe na API não disputa.
 */
export function provarPares(avisos: readonly Aviso[], idsAchados: ReadonlySet<string>): Set<string> {
  const porHora = avisos
    .map((a) => ({ ...a, t: Date.parse(a.data) }))
    .filter((a) => Number.isFinite(a.t) && cheio(a.contexto))
    .sort((a, b) => a.t - b.t || (a.ext < b.ext ? -1 : 1));
  const usados = new Set<string>();
  const provados = new Set<string>();
  for (const vazio of porHora) {
    if (vazio.papel !== 'assistant' || idsAchados.has(vazio.ext)) continue;
    const par = porHora.find(
      (x) =>
        x.papel === 'tool' &&
        !usados.has(x.ext) &&
        x.contexto === vazio.contexto &&
        x.t >= vazio.t &&
        x.t - vazio.t <= DOIS_SEGUNDOS,
    );
    if (par) {
      usados.add(par.ext);
      provados.add(vazio.ext);
    }
  }
  return provados;
}

function ehCopia(m: Mensagem): boolean {
  const t = Date.parse(m.criadaEm);
  return m.originais.some((o) => {
    if (o.contentType !== m.contentType) return false;
    if (Math.abs(Date.parse(o.criadaEm) - t) > DOIS_MIN) return false;
    const texto = normal(m.texto);
    if (m.contentType === 'text') return texto !== '' && texto === normal(o.texto);
    // Mídia: sem endereço igual não há prova de mesmo conteúdo.
    return cheio(m.mediaUrl) && m.mediaUrl === o.mediaUrl;
  });
}

export function classificar(m: Mensagem, leitura: Leitura, paresProvados: ReadonlySet<string>): Resultado {
  const r = (autor: Autor, fonte: string, contaComoFala = true, definitivo = true): Resultado => ({
    autor, contaComoFala, fonte, definitivo,
  });

  // 1
  if (m.senderType === 'user') return r('pessoa', '1_usuario_crm');
  // 2
  if (m.aviso?.papel === 'tool') return r('ia', '2a_ferramenta', false);
  if (
    leitura.estado === 'naoAchada' && m.ext !== null &&
    m.aviso?.papel === 'assistant' && m.aviso.vazio && paresProvados.has(m.ext)
  ) {
    return r('ia', '2b_par', false);
  }

  if (leitura.estado === 'naoAlcancada') return r('desconhecido', '10_nao_alcancada', true, false);
  if (leitura.estado !== 'achada') return r('desconhecido', '10_nao_achada', true, false);

  const item = leitura.item;
  // 3
  if (cheio(item.agentId) && cheio(item.senderName)) return r('desconhecido', '3_conflito');
  // Item que a API diz ser do lead não prova autor nosso (o nome seria o do lead).
  if (item.role !== 'assistant' && item.role !== 'system') return r('desconhecido', '10_papel', true, false);
  // 4
  if (cheio(item.agentId)) return r('ia', item.type === 'NOTIFICATION' ? '4_aviso_do_sistema' : '4_agente');
  if (item.role !== 'assistant') return r('desconhecido', '10_papel', true, false);
  // 5
  if (cheio(item.senderName)) return r('pessoa', '5_nome');
  // 6
  if (item.type === 'CONTACT') return r('pessoa', '6_cartao');
  // 7 — a mensagem sai segundos DEPOIS do clique (medido: 2 a 4 s)
  if (m.iniciadaEm !== null) {
    const depois = Date.parse(m.criadaEm) - Date.parse(m.iniciadaEm);
    if (depois >= 0 && depois <= TRES_MIN) return r('pessoa', '7_iniciar_conversa');
  }
  // 8 — o original já conta como fala; a cópia não soma de novo
  if (ehCopia(m)) return r('pessoa', '8_copia_crm', false);
  // 9
  if (temMarcaDeRobo(m.texto)) return r('robo', '9_marca');
  // 10
  return r('desconhecido', '10_sobra', true, false);
}

/** `<canal>-<telefone>`: só o prefixo exato do canal do Acreditando passa. */
export function conversaEhDoCanal(chatId: string, canal: unknown): boolean {
  return typeof canal === 'string' && canal !== '' && chatId.startsWith(`${canal}-`) && chatId.length > canal.length + 1;
}
