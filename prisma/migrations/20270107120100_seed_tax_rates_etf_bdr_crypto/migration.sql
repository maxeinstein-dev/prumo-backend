-- P43 L4: the rates in force on 10/12/2026 for the sale of an ETF, a BDR and a coin (specs/planos/P43-outros-tipos-de-investimento.md).
-- Estimates only, never a payment slip. Rows of the dated table: a change of law is a new row, not a code change.
INSERT INTO "investment_tax_rates" ("id", "rule", "product", "min_days", "max_days", "rate_pct", "monthly_exemption", "valid_from", "valid_to", "note") VALUES
(gen_random_uuid(), 'ETF_SALE', NULL, NULL, NULL, 15, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 2: ganho na venda de cota de ETF de renda variável, operação comum, 15%, sem a isenção de R$ 20 mil das ações'),
(gen_random_uuid(), 'BDR_SALE', NULL, NULL, NULL, 15, NULL, '2005-01-01', NULL, 'Tratado como o ETF (renda variável, operação comum, 15%, sem a isenção de R$ 20 mil); sem regra própria mais clara: a confirmar'),
(gen_random_uuid(), 'CRYPTO_SALE', NULL, NULL, NULL, 15, 35000.0, '2005-01-01', NULL, 'Lei 9.250/1995, art. 22, I e Lei 13.259/2016: criptoativos, isento até R$ 35 mil de vendas no mês; acima, 15% do ganho na faixa até R$ 5 milhões (faixas maiores fora); vigência em 2026 a confirmar na Receita Federal');
