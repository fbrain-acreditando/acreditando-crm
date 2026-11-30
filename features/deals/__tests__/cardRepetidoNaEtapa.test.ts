/**
 * Story 2.78 (AC1, D1/D2/D3/D6) — as regras puras do card repetido na etapa.
 */
import { describe, expect, it } from 'vitest';
import {
    dataCurtaDeBrasilia,
    ehCardRepetidoNaEtapa,
    mensagemDeCardRepetidoSemJanela,
    mensagemDeCardsJuntados,
    tituloDaJanelaDeCardRepetido,
} from '../avisoDeMovimentacao';

const FRASE = 'Já existe um negócio para este contato no estágio "Profissional". Mova o negócio existente.';

describe('AC1 — ehCardRepetidoNaEtapa', () => {
    it('🎯 23505 + frase do trigger ⇒ sim', () => {
        expect(ehCardRepetidoNaEtapa({ code: '23505', message: FRASE })).toBe(true);
        const comoError = Object.assign(new Error(FRASE), { code: '23505' });
        expect(ehCardRepetidoNaEtapa(comoError)).toBe(true);
    });

    it('23505 com outra frase ⇒ não', () => {
        expect(ehCardRepetidoNaEtapa({ code: '23505', message: 'duplicate key value violates unique constraint' })).toBe(false);
        // A frase reembalada antiga ("com este título") também não é o caso.
        expect(
            ehCardRepetidoNaEtapa({ code: '23505', message: 'Já existe um negócio com este título para este contato.' })
        ).toBe(false);
    });

    it('outro código com a frase ⇒ não', () => {
        expect(ehCardRepetidoNaEtapa({ code: 'P0001', message: FRASE })).toBe(false);
    });

    it.each([null, undefined, FRASE, 23505, { message: FRASE }, new Error(FRASE)])('%s ⇒ não', (erro) => {
        expect(ehCardRepetidoNaEtapa(erro)).toBe(false);
    });
});

describe('textos da janela e dos avisos', () => {
    it('sem janela: diz onde procurar e nunca "tente de novo"', () => {
        const m = mensagemDeCardRepetidoSemJanela('Profissional');
        expect(m).toBe('Este lead já tem outro card em "Profissional". Procure o card do lead nessa coluna.');
        expect(m.toLowerCase()).not.toContain('tente de novo');
        expect(mensagemDeCardRepetidoSemJanela(null)).toContain('nessa etapa');
    });

    it('título da janela', () => {
        expect(tituloDaJanelaDeCardRepetido('Maria Fictícia', 'Profissional')).toBe(
            'Maria Fictícia já tem um card em "Profissional"'
        );
        expect(tituloDaJanelaDeCardRepetido('  ', null)).toBe('Este lead já tem um card nessa etapa');
    });

    it('data curta em Brasília', () => {
        expect(dataCurtaDeBrasilia('2026-10-09T02:00:00Z')).toBe('08/10');
        expect(dataCurtaDeBrasilia(null)).toBe('');
        expect(dataCurtaDeBrasilia('não é data')).toBe('');
    });

    it('toast depois de juntar', () => {
        expect(mensagemDeCardsJuntados('Profissional')).toBe('Cards juntados. O card de "Profissional" ficou com tudo.');
    });
});
