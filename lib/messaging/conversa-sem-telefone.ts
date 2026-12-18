/**
 * @fileoverview Textos e regras da conversa que chega sem telefone — story 2.83.
 *
 * Sem I/O e sem dependência: serve às rotas e às telas.
 *
 * @module lib/messaging/conversa-sem-telefone
 */

/**
 * Nome mostrado quando não há nome nem telefone. Em título de card é gravado como
 * `Contato sem nome - WhatsApp`, e o trigger `propagate_contact_name_change`
 * compara com esse texto inteiro. O mesmo valor vive em `contact.ts` da Edge
 * Function (o Deno não importa `@/`); o teste compara os dois.
 */
export const CONTATO_SEM_NOME = 'Contato sem nome';

/**
 * O nome que a tela mostra: o primeiro que existir e não for o próprio código do
 * WhatsApp (`<número>@lid`, gravado como nome antes da 2.56).
 */
export function nomeVisivel(...nomes: Array<string | null | undefined>): string {
  return nomes.find((n) => n && !/^[0-9]+@lid$/.test(n)) || CONTATO_SEM_NOME;
}

/**
 * Marca da chave aposentada pelo script da 2.83 (`<chave>#sucedida`): a conversa
 * continua em outra e fica só para leitura.
 *
 * ⚠️ O critério é a CHAVE, nunca `metadata.sucedida_por`: antes do script, a
 * conversa com o ponteiro é a única do par que consegue enviar.
 */
export const SUFIXO_SUCEDIDA = '#sucedida';

export const CODIGO_CONVERSA_SUCEDIDA = 'CONVERSA_SUCEDIDA';

export const TEXTO_CONVERSA_SUCEDIDA =
  'Esta conversa continua em outra. Abra a conversa deste lead pelo card com telefone.';

export function ehConversaAposentada(chave: string | null | undefined): boolean {
  return typeof chave === 'string' && chave.endsWith(SUFIXO_SUCEDIDA);
}
