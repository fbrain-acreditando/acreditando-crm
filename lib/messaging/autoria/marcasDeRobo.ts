/**
 * Textos que SÓ os avisos automáticos e as campanhas enviam (story 2.80, linha 9).
 *
 * Dono: a definir com o Filipe (D2). Rever a cada campanha nova: campanha fora daqui
 * aparece como "desconhecido", nunca como IA ou pessoa.
 *
 * Regra de escrita: use a frase inteira e própria da empresa. Palavra solta ("feriado",
 * "desculpe a demora") não serve: uma pessoa também escreve. Repositório público: nada de lead.
 */
export const MARCAS_DE_ROBO: readonly RegExp[] = [
  // Avisos de atendimento
  /Fernanda\*? (dará continuidade|já finalizou)/i,
  /^Você prefere falar pelo WhatsApp ou por/i,
  /não temos atendimento comercial/i,
  /para avisar que não estaremos em atendimento/i,
  /Sou a Assistente Virtual do Acreditando e vou seguir/i,
  // Campanhas
  /Aqui é do Acreditando!/i,
  /dia da BLACK ACREDITANDO/i,
];

export function temMarcaDeRobo(texto: string): boolean {
  const t = texto.replace(/\s+/g, ' ').trim();
  return t !== '' && MARCAS_DE_ROBO.some((m) => m.test(t));
}
