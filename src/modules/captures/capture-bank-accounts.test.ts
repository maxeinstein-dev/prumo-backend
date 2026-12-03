import { describe, expect, it } from 'vitest';
import { effectiveAccountRules } from './capture-bank-accounts.js';

// Invented accounts and ids only.
const NU_CARD = { id: 'nu-card', name: 'Nubank Cartão', type: 'CREDIT' };
const NU_CHK = { id: 'nu-chk', name: 'Nubank', type: 'CHECKING' };
const MP = { id: 'mp', name: 'Mercado Pago', type: 'CHECKING' };
const OTHER = { id: 'other', name: 'Banco X', type: 'CHECKING' };
const NU = 'com.nu.production';
const MPP = 'com.mercadopago.wallet';
const GM = 'com.google.android.gm';
const accountFor = (rules: ReturnType<typeof effectiveAccountRules>, pkg: string, kind: string) => rules.find((r) => r.package === pkg && r.kind === kind)?.accountId ?? null;

describe('effectiveAccountRules: the account of a capture from the bank app, with little or no setup', () => {
  it('with no rule, every Nubank card purchase (any card ending) and card refund goes to the Nubank card; its Pix to the Nubank account', () => {
    const rules = effectiveAccountRules([], [NU_CARD, NU_CHK, MP, OTHER]);
    expect(accountFor(rules, NU, 'CARD_PURCHASE')).toBe('nu-card');
    expect(accountFor(rules, NU, 'REFUND')).toBe('nu-card');
    expect(accountFor(rules, NU, 'PIX_OUT')).toBe('nu-chk');
    expect(accountFor(rules, NU, 'PIX_IN')).toBe('nu-chk');
  });

  it('with no rule, Mercado Pago Pix sent or received (app or e-mail) and its refunds go to the Mercado Pago account', () => {
    const rules = effectiveAccountRules([], [NU_CARD, NU_CHK, MP]);
    expect(accountFor(rules, MPP, 'PIX_OUT')).toBe('mp');
    expect(accountFor(rules, MPP, 'PIX_IN')).toBe('mp');
    expect(accountFor(rules, MPP, 'REFUND')).toBe('mp');
    expect(accountFor(rules, GM, 'PIX_OUT')).toBe('mp');
  });

  it('a Google Pay Pix (e-mail) goes to the Nubank card, the card the user pays with there (decided 03/12/2026)', () => {
    expect(accountFor(effectiveAccountRules([], [NU_CARD, NU_CHK, MP]), GM, 'WALLET_PIX_OUT')).toBe('nu-card');
    expect(accountFor(effectiveAccountRules([{ package: NU, kind: 'CARD_PURCHASE', accountId: 'card-b' }], []), GM, 'WALLET_PIX_OUT')).toBe('card-b');
  });

  it('one rule set for a kind covers the whole side of that bank', () => {
    const rules = effectiveAccountRules(
      [{ package: NU, kind: 'CARD_PURCHASE', accountId: 'card-b' }, { package: NU, kind: 'PIX_OUT', accountId: 'chk-b' }],
      [NU_CARD, NU_CHK],
    );
    expect(accountFor(rules, NU, 'CARD_PURCHASE')).toBe('card-b');
    expect(accountFor(rules, NU, 'REFUND')).toBe('card-b');
    expect(accountFor(rules, NU, 'PIX_IN')).toBe('chk-b');
  });

  it('a rule of the Mercado Pago app also serves its e-mails', () => {
    expect(accountFor(effectiveAccountRules([{ package: MPP, kind: 'PIX_IN', accountId: 'mp-b' }], []), GM, 'PIX_OUT')).toBe('mp-b');
  });

  it('a rule the user set is never overridden', () => {
    const rules = effectiveAccountRules([{ package: NU, kind: 'PIX_IN', accountId: 'savings' }], [NU_CHK]);
    expect(accountFor(rules, NU, 'PIX_IN')).toBe('savings');
    expect(accountFor(rules, NU, 'PIX_OUT')).toBe('savings');
  });

  it('a guess by name needs exactly one account of the right type: two Nubank cards, or none, give nothing', () => {
    const two = effectiveAccountRules([], [NU_CARD, { id: 'nu-card-2', name: 'Cartão Nubank PJ', type: 'CREDIT' }, NU_CHK]);
    expect(accountFor(two, NU, 'CARD_PURCHASE')).toBeNull();
    expect(accountFor(two, NU, 'PIX_OUT')).toBe('nu-chk');
    expect(accountFor(effectiveAccountRules([], [OTHER]), NU, 'PIX_OUT')).toBeNull();
  });

  it('an account side never guesses a card or an investment account', () => {
    const rules = effectiveAccountRules([], [{ id: 'mp-card', name: 'Mercado Pago', type: 'CREDIT' }, { id: 'mp-inv', name: 'Mercado Pago Cofrinho', type: 'INVESTMENT' }]);
    expect(accountFor(rules, MPP, 'PIX_OUT')).toBeNull();
  });
});
