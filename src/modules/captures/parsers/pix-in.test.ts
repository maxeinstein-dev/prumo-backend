import { describe, expect, it } from 'vitest';
import { parseCapture } from './index.js';

// Invented data only, in the mold of the received-money notifications seen on the phone in 12/2026 (values and names
// changed): the Mercado Pago one carries the amount in the title and the sender in the text.
const MP = 'com.mercadopago.wallet';
const NU = 'com.nu.production';
const mpText = (name: string, via = 'Pix') => `O valor que ${name} te transferiu via ${via} já está rendendo.`;

describe('Mercado Pago: money received by Pix or TED', () => {
  it('reads a Pix received as income, the amount from the title and the sender as the description', () => {
    expect(parseCapture({ package: MP, title: 'Você recebeu R$ 1.234,56', text: mpText('Fulana de Tal') })).toEqual({
      kind: 'PIX_IN', type: 'INCOME', amountCents: 123456, amount: 1234.56, method: 'PIX',
      merchant: 'Fulana de Tal', description: 'Fulana de Tal',
    });
  });

  it('reads a TED received the same way, as a transfer', () => {
    expect(parseCapture({ package: MP, title: 'Você recebeu R$ 77,10', text: mpText('EMPRESA FICTICIA LTDA', 'TED') })).toEqual({
      kind: 'PIX_IN', type: 'INCOME', amountCents: 7710, amount: 77.1, method: 'TRANSFER',
      merchant: 'EMPRESA FICTICIA LTDA', description: 'EMPRESA FICTICIA LTDA',
    });
  });

  it('reads the amount with a decimal point too, and any spacing after R$', () => {
    expect(parseCapture({ package: MP, title: 'Você recebeu R$ 1,234.56', text: mpText('Fulana de Tal') })).toMatchObject({ amountCents: 123456 });
    expect(parseCapture({ package: MP, title: 'Você recebeu R$15', text: mpText('Fulana de Tal') })).toMatchObject({ amountCents: 1500 });
  });

  it('does not understand it without a readable amount in the title, nor the title alone with another text', () => {
    expect(parseCapture({ package: MP, title: null, text: mpText('Fulana de Tal') })).toBeNull();
    expect(parseCapture({ package: MP, title: 'Você recebeu R$ 1.0', text: mpText('Fulana de Tal') })).toBeNull();
    expect(parseCapture({ package: MP, title: 'Você recebeu R$ 10,00', text: 'Confira os detalhes no app.' })).toBeNull();
  });

  it('never dismisses the TED text as a notice, even when the title is missing (it used to be dismissed)', () => {
    expect(parseCapture({ package: MP, title: null, text: mpText('EMPRESA FICTICIA LTDA', 'TED') })).toBeNull();
    expect(parseCapture({ package: MP, title: 'Mercado Pago', text: 'O valor que EMPRESA FICTICIA LTDA te transferiu já está rendendo.' })).toBeNull();
    expect(parseCapture({ package: MP, title: null, text: 'Oferta limitada: conheça o cartão.' })).toMatchObject({ kind: 'IGNORE' });
  });

  it('keeps reading the own Pix deposit as before', () => {
    expect(parseCapture({ package: MP, title: 'Você recebeu R$ 10,00', text: 'Você depositou R$ 10,00 via Pix e o valor já está rendendo na sua conta.' }))
      .toMatchObject({ kind: 'PIX_IN', warning: 'POSSIBLE_OWN_TRANSFER', description: 'Depósito via Pix' });
  });
});

describe('Nubank: transfer received from someone', () => {
  it('reads it as income of the Nubank account, the sender as the description', () => {
    expect(parseCapture({ package: NU, title: 'Transferência recebida', text: 'Você recebeu uma transferência de R$ 1.234,56 de Fulana de Tal.' })).toEqual({
      kind: 'PIX_IN', type: 'INCOME', amountCents: 123456, amount: 1234.56, method: 'TRANSFER',
      merchant: 'Fulana de Tal', description: 'Fulana de Tal',
    });
  });

  it('reads it without the final dot and without a title', () => {
    expect(parseCapture({ package: NU, title: null, text: 'Você recebeu uma transferência de R$ 15,00 de Fulano Ficticio' }))
      .toMatchObject({ kind: 'PIX_IN', amountCents: 1500, description: 'Fulano Ficticio' });
  });

  it('keeps reading the own transfer ("Recebemos sua transferência") as before', () => {
    expect(parseCapture({ package: NU, title: null, text: 'Recebemos sua transferência de R$ 10,00.' }))
      .toMatchObject({ kind: 'PIX_IN', warning: 'POSSIBLE_OWN_TRANSFER' });
  });
});
