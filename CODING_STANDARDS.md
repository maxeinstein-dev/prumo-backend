# Padrões de código — backend do Prumo

Este arquivo é lido na **revisão** de um diff, não durante a implementação. Ele guarda só o que pede julgamento. O que
uma ferramenta já barra está listado no fim e não deve ser repetido como achado.

## 1. Dinheiro

- **Todo número de dinheiro que uma tela mostra nasce aqui.** A API devolve o valor pronto; não devolve peças para a
  tela somar.
- **Uma conta só.** Se dois lugares precisam do mesmo número (gasto do mês, renda esperada, dívida do cartão), os dois
  chamam a mesma função, e um teste compara os leitores. Exemplo a seguir: `budgets/budget-spending.ts`. Achado: a
  mesma regra escrita de novo em outro módulo, mesmo que "igual".
- Conta com `Decimal` ou centavos inteiros, nunca com número de ponto flutuante. Rateio (parcelas, divisão) fecha no
  centavo: a soma das partes é o total.
- **Saldo de conta é gravado**, mantido por incremento e decremento. Toda rota que cria, edita, paga, desfaz ou apaga
  um lançamento deixa o saldo coerente nos dois sentidos; o caso de desfazer tem teste.
- O cartão conta pela **compra** (competência) nas telas do app. Onde a conta for pela fatura, o nome do campo diz.

## 2. Datas

- "Hoje" é o dia de São Paulo (`saoPauloToday`, `saoPauloTodayDate`), nunca o dia UTC de agora: entre 21h e meia-noite
  os dois diferem, e o mês vira três horas antes.
- Limite de data contra coluna de data é montado em UTC (`Date.UTC`, `month-filter`), nunca em hora local.
- Mês de referência é um conceito próprio (benefício pago no mês anterior, fatura que vence no mês seguinte): a regra
  diz qual mês usa e por quê.
- Texto com data ou hora para o usuário usa o fuso dele, não o do servidor.

## 3. Contrato da API

- **Compatível com o cliente antigo.** O app no celular pode estar uma versão atrás: campo novo é opcional, campo
  antigo não muda de sentido, rota não some no mesmo PR que cria a substituta.
- Entrada validada por zod no `*.schema.ts`; a rota não confia em nada do corpo.
- Rota de leitura nova: pensar se o `/demo` do frontend precisa responder a ela e avisar na descrição do PR.
- Erro para o usuário sai por `AppError`, com texto em português e inglês; mensagem interna não vaza.

## 4. Quem pode ver o quê

- **Toda consulta filtra pela casa (`householdId`)** que o middleware de autorização validou. Achado grave: busca por
  `id` sem a casa, ou `householdId` vindo do corpo sem passar pelo middleware.
- O que é de uma pessoa dentro da casa (conta, vínculo de emprego, carteira) diz de quem é.

## 5. Onde o código mora

- Por módulo em `src/modules/<módulo>/`: `*.routes.ts` fino (valida, chama, responde), `*.schema.ts`, `*.service.ts`
  para o que escreve, `*.loader.ts` para o que lê e monta resposta de tela, e a regra pura em arquivo próprio, sem
  Prisma, para ser testada sem banco.
- Um módulo usa o outro pela função exportada, não refazendo a consulta do outro.
- Tarefa agendada (`src/jobs/`) pode rodar duas vezes sem duplicar nada e avisa quando falha.

## 6. Banco

- Migração aplicada nunca é editada. Correção é migração nova e aditiva.
- Migração que apaga ou transforma dado é porta de mão única: vem separada, com o caminho de volta descrito no PR.
- Coluna nova entra opcional ou com padrão, para o código antigo continuar rodando durante a subida.

## 7. Captura e dados sensíveis

- Texto de notificação, e-mail, extrato e localização **nunca** vão para log nem para mensagem de erro.
- Cada leitor entende um aplicativo; o que nenhum leitor entende não é guardado.
- A mesma notificação duas vezes vira uma captura só.
- Segredo e conteúdo de `.env*` não aparecem em código, teste, log ou PR.

## 8. Testes

- Testam **comportamento pela interface** do módulo: a função pura exportada ou a rota. Achado: teste que só passa
  porque conhece a ordem das chamadas internas.
- O valor esperado é um exemplo escrito à mão, não recalculado como o código calcula.
- `*.test.ts` não toca em banco. O que precisa de Postgres de verdade é `*.db.test.ts`.
- O teste entra no mesmo PR e falhava antes da mudança; a descrição do PR diz qual.
- Regra de dinheiro nova: depois de verde, sabotar a regra e ver o teste cair.
- **Todos os dados são inventados.** O repositório é público.

## Já barrado por ferramenta (não reportar)

| Regra | Onde |
|---|---|
| "Hoje" pelo dia UTC em código de produção | `utc-today.guard.test.ts` |
| Limite de data montado em hora local | `local-date-bounds.guard.test.ts` |
| Gravar categoria sem a trava da categoria | `categoryLock.guard.test.ts` |
| Nome antigo do projeto | `project-name.test.ts` |
| Tipos | `tsc --noEmit` (CI) |
