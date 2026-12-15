# TSI — Sistema de Controle de Tratamento Industrial de Sementes

> **Contexto para o Claude Code.** Este projeto substitui a planilha `TSI 2025` (75 abas) por uma
> aplicação web multiusuário. Todas as regras abaixo foram validadas com a operação da Sementes Veneza
> e existem implementadas em `docs/prototipo-referencia.html` — um protótipo funcional em HTML/JS puro
> com 82 testes passando. **Use o protótipo como especificação executável**: quando houver dúvida de
> comportamento, abra-o e verifique.

## Stack alvo

- **Front-end**: React + TypeScript + Vite, Tailwind CSS, shadcn/ui, Recharts (gráficos), Framer Motion (transições leves)
- **Back-end**: Supabase (PostgreSQL + Auth + RLS + Realtime)
- **Deploy**: Vercel (front) + Supabase Cloud
- **Uso**: tablets no chão de fábrica (operação) e desktop (PCP/gestão). Layout responsivo obrigatório.

## Domínio em uma frase

Três máquinas (TSI 1, TSI 2 e, desde 19/09/2026, TSI 3 (DM), para volumes menores) tratam
sementes de soja com receitas químicas. O PCP programa ordens por
dia e máquina; a logística baixa os lotes de semente; a produção aponta início/paradas/fim e os pesos de
balança dos tanques; a qualidade avalia; o PCP encerra lançando no AGROTIS.

---

## 1. Entidades e regras de negócio

### Máquinas e capacidade
- 3 máquinas: **TSI 1**, **TSI 2** e **TSI 3 (DM)** (19/09/2026, pedido do Arion: "iremos
  produzir volumes menores nesta máquina" — DM = Difusão de Mercado; decisão dele: mesmo
  requisito das outras, 5 tanques, mesmos turnos, 12 t/h de partida ajustável em Cadastros).
  Cada uma com **5 tanques**. A lista de máquinas é a tabela `maquinas` (id sem espaço,
  `TSI3`; nome livre), lida em toda tela — **nada no código assume duas** desde a varredura
  de 19/09 (64 agentes): migração `maquina-tsi3.sql` (insert idempotente); Cadastros ▸ Máquinas
  ganhou **"Nova máquina"** (id/nome/capacidade/tanques/setup — antes máquina nova só
  entrava por SQL): grava por **INSERT** (`criarMaquina`; a PK barra id repetido — o upsert
  de `salvarMaquina` sobrescreveria em silêncio), com `confirm()` mostrando o id já
  normalizado porque **o id é definitivo** (a linha não o edita), nome repetido é recusado
  (o importador aceita o nome) e a mesma guarda de setup em branco da edição. **Excluir**
  na linha só funciona para máquina **sem história** — as FKs de `ordens` e
  `maquina_paradas` barram (23503) — é o desfazer da criação errada; não existe
  "desativar". Os cartões da Execução, do Painel TV e do quadro do dia
  passam a 3 colunas com 3+ máquinas (em 2 colunas o 3º caía sozinho e o cronômetro da TV
  perdia metade da altura) — na Execução o cartão foi **compactado** (nome 2xl, cronômetro
  3xl, capacidade em duas linhas curtas, recuos menores) e as 3 colunas valem já do tablet
  (`md`), pedido dele: "diminua os cards para que fiquem um ao lado do outro"; no Painel TV
  só de `xl` (1280 px): o cronômetro herói text-7xl mono tem ~330 px e não cabe em coluna
  de 1024. A ajuda da planilha de ordens lista as máquinas do cadastro e o importador
  aceita o **nome** além do id (`nomesMaquinas`, pares — nome que casa com duas máquinas é
  erro da linha, "ambígua no cadastro", nunca a primeira da lista). A trava do
  **Rebalancear** passou a exigir que a **diferença entre as duas máquinas encolha**, com
  as horas reais das duas filas depois da movida (setup incluído, `horasOrigemSem`) — a
  original ("metade da diferença") só fechava com capacidades iguais (máquina lenta vazia
  recusava a ordem que equilibraria; lenta cheia era esvaziada num clique), e a primeira
  correção, estimando o alívio da origem só pela produção, invertia o quadro por até um
  setup por movida e recusava a única ordem de uma máquina lenta estourada (achados da
  revisão adversarial, 254 mil casos aleatórios). Passar do ponto é permitido quando
  aproxima as duas; máquina com t/h zero fica fora do par. O Rebalancear segue
  tratando UM par por clique (a mais cheia → a mais vazia); com 3 máquinas a do meio entra no
  clique seguinte. **Máquina nova não chega por realtime**: `maquinas` está fora da
  publicação — recarregar o Painel TV e os tablets da Execução que ficam abertos o dia
  inteiro. **Fora de escopo, de propósito** (a TSI 3 tem 5 tanques e os mesmos turnos):
  seletor de tanque do ModalOrdem fixo em `[1..5]` e CHECK `tanque between 0 and 5` no SQL
  (`maquinas.qtd_tanques` é só informativo, e o campo diz isso), horas/turnos por máquina
  (`dias_producao` é por dia), coluna `ativa` ignorada pelo front (leitura e escrita), seq
  das movidas do Rebalancear só acrescenta ao fim (`base + n`, sem renumerar a célula).
- Capacidade **12 t/h por máquina** (configurável).
- **Recurso único**: uma máquina roda **uma ordem por vez**. Ordem `Parada` também ocupa a máquina.

### Turnos (2) — NÃO são programados
- Turno 1: 07:30–17:30 (10h) · Turno 2: 17:30–03:00 (9h30).
- **O turno não entra na programação.** É *derivado* do horário real do apontamento de início:
  início até 17:30 → T1; depois → T2.
- **Dia de produção** = 07:30 até 03:00 do dia seguinte. O turno 2 cruza a meia-noite e pertence
  ao dia que começou.
- Capacidade/dia por máquina = 12 t/h × 19,5 h = **234 t** — nominal. **A Programação conta
  em HORAS e cobra setup entre ordens** (13/09/2026, ver §3 Ocupação): cada máquina tem no
  cadastro `setup_mesmo_min` (padrão 20 — a ordem seguinte tem o MESMO tratamento, mesmo
  com outro cultivar) e `setup_troca_min` (padrão 40 — o tratamento muda, envolve limpeza);
  sem setup antes da primeira ordem do dia (migração `setup-por-maquina.sql`).
- **Quais turnos cada dia roda é do calendário** (decisão de 06/08/2026): nem todo dia tem os
  dois, e importa saber **qual** — só 1º são 10 h (120 t), só 2º são 9h30 (114 t). A tabela
  `dias_producao` (`turno1`/`turno2` booleanos) guarda **só a exceção**: dia sem linha roda os
  dois (234 t). Nenhum dos dois = sem produção, e o dia não recebe programação. Sem isso um
  sábado de um turno só aparecia com metade da ocupação real e a programação automática
  enfiava ordem que não caberia. Editável na linha **Turnos** do plano semanal; o cadastro de
  máquinas mostra a capacidade de cada turno e a do dia.

### Embalagens
| Código app | Código comercial (SimpleAgro) | Sementes | Peso do bag |
|---|---|---|---|
| BG5M | BB5M | 5.000.000 | PMS × 5 |
| MEIOBAG | BMB | 2.500.000 | PMS × 2,5 |
| SC10 | — | — | **10 kg fixo** |
| SC20 | — | — | **20 kg fixo** |

- **Dois modos de embalagem** (decisão de 24/08/2026): por SEMENTES (peso do bag = PMS ×
  fator, varia por lote) ou por PESO FIXO (`embalagens.peso_fixo_kg`, mesmo peso em qualquer
  lote — o PMS só muda quantas sementes cabem no saco). CHECK `embalagem_modo_valido` exige
  exatamente um dos modos. Precedência do peso do bag da ordem, idêntica no front
  (`pesoBagDaOrdemKg`) e no banco (`v_ordens`/`baixar_lote`, migração
  `embalagem-peso-fixo.sql`): `peso_fixo_kg → pms × fator_peso → peso_bag_kg do lote`.
- **SC10/SC20 vivem FORA dos ERPs** (decisão do Arion, 24/08/2026): pedido e saldo dessas
  embalagens não existem no SAP nem na SimpleAgro — nenhum importador as conhece
  (`EMBALAGEM_DEPARA` segue só BB5M/BMB) e o painel Demanda × Estoque × Planejado as isenta
  (mesmo padrão do SEM TSI: "sem pedido" seria alarme falso permanente). A baixa do lote
  generaliza sozinha: 1 saco de 10 kg consome `10 ÷ peso_bag_do_lote` bags do lote.
- Cadastro: a aba Embalagens cria embalagem nova (por sementes ou por peso fixo) e valida os
  modos — antes era só edição, sem validação nenhuma.

### Lotes de semente
- Vêm da planilha de **Saldos** da SimpleAgro (upload) — ver §4.
- **Peso do bag = PMS × 5** (BB5M) ou **PMS × 2,5** (BMB). Ex.: PMS 171 → 855 kg/bag.
- Status: `Em estoque` → `Baixado` (logística) → volta a `Em estoque` só por estorno.
  Serve só à Expedição (saldo de semente branca SEM TSI) — não decide se uma ordem pode produzir.
- **A liberação para produção é por ORDEM, não por lote** (decisão de 10/08/2026): o clique em
  "Baixar" continua sendo **um só por lote** (é uma viagem física ao depósito, que libera várias
  ordens de uma vez), mas o sistema carimba **cada ordem aberta daquele lote individualmente**
  (`ordens.lote_liberado_em`/`lote_liberado_por`). Uma ordem nova, criada depois — mesmo do
  mesmo lote, mesmo já `Baixado` para outras — **nasce sempre aguardando**; não existe saldo
  agregado do lote para herdar, nem quando uma ordem liberada é cancelada. Sem isso, uma ordem
  cancelada "doava" sua liberação para a próxima ordem do mesmo lote sem ação nenhuma da
  logística.
- **O estorno é por ORDEM** (decisão de 10/08/2026): desfaz a liberação de **uma** ordem
  específica, sem tocar nas outras do mesmo lote — se um lote tem 3 ordens liberadas e só 1
  foi por engano, estorna-se só ela. `lotes_semente.status` só volta a `Em estoque` quando,
  depois do estorno, **nenhuma** outra ordem do lote continuar liberada. Caso raro — lote
  `Baixado` sem **nenhuma** ordem dependente (ex.: a única ordem que dependia dele foi
  excluída depois de liberada) — não tem ordem para o estorno agir; a tela "Baixados sem
  ordem — devolver" cobre só esse caso, devolvendo o lote direto.
- **Lote AVULSO — fora do SAP, criado na própria ordem** (12/10/2026, pedido do Arion:
  "preciso, na tela de ordem de produção, poder criar ordens com lotes que não estão no SAP;
  colocar todas as informações de forma avulsa, mas de maneira que não gere confusão com o
  sistema atual"). No formulário Nova/Editar ordem, embaixo do lote, o link **"+ lote fora do
  SAP (avulso)"** abre um quadro (`FormLoteAvulso`, `src/componentes/LoteAvulso.tsx`): nº do
  lote, cultivar (com sugestão dos nomes que o sistema já usa — lotes + pedidos), embalagem do
  lote (BB5M ×5 · BMB ×2,5 · SC200MS ×0,2), PMS, peso do bag (em branco = PMS × fator) e bags no
  lote; "Criar lote avulso e usar nesta ordem" grava pelo `criarLote` de sempre
  (`origem_manual = true`, semente branca `SEM TSI`) e já escolhe o lote na ordem. Regras puras
  em `src/dominio/loteAvulso.ts` (`validarLoteAvulso`, testada): nº que já existe é recusado,
  dizendo se é do SAP ou avulso ("escolha ele na lista"); cultivar fora dos nomes conhecidos só
  AVISA (grafia diferente quebra o balanço — "751 CE" ≠ "NEO751 CE"); o PMS é sempre gravado,
  derivado do peso quando não vem (sem ele, ordem MEIOBAG do lote usaria o peso do bag inteiro);
  peso digitado que diverge mais de 5% de PMS × fator avisa. **Para não confundir com o SAP**:
  (1) etiqueta azul **"avulso"** (`TagLoteAvulso`, tooltip com a data) em toda tela onde o lote
  aparece — select do formulário e do Programar ("· AVULSO (fora do SAP)"), lista de Ordens
  (coluna e sub-linha do tablet), cartões e tabela da Logística, Cadastros ▸ Lotes — e uma linha
  explicativa no formulário quando o lote escolhido é avulso; (2) a **Expedição ignora** lote
  `origem_manual` no saldo de semente branca ("atende" é estoque do SAP); (3) o upload do SAP
  nunca zera lote avulso, e **quando o SAP trouxer o mesmo número ele passa a ser lote do SAP**
  (`importar_lotes_semente` grava `origem_manual = false` no conflito; antes o lote manual
  ficava manual pra sempre e nunca mais era zerado) — as ordens continuam no mesmo id; a
  mensagem da importação diz quantos "agora vieram do SAP". Migração `lote-avulso.sql`
  (aplicada; base da função: `lotes-semente-zerar-ausentes.sql`, a única definição) também pôs
  `criado_por`/`criado_em` em `lotes_semente` (só linha nova; a carga antiga fica sem data).
  Conferido numa transação desfeita: o upload assumiu o avulso e não tocou outro lote manual.
  Os 2 lotes do 751 cadastrados em 09/10 já são `origem_manual` e aparecem como avulsos.
- **Lote em SACO: a ordem trata em KG de semente** (12/10/2026, pedido do Arion: "eu cadastro o
  lote em sacaria de 200k com peso de 38,8 kg, quero tratar isso e jogar em BAG ou mostrar
  quantos kgs tratar, pra gerar a receita certa"; decisão dele, entre "tratar tudo em kg", "só
  BAG inteiro" e "escolher na hora": **tratar tudo, em kg**). `ordens.bags` é inteiro e 35 sacos
  de 200 mil sementes são 1,4 BAG: a DM1210 (2 BAGs) mandava receita para 1.910 kg com 1.337 kg
  de semente, a DM1211 (1 BAG) para 970 kg com 582. Coluna nova **`ordens.peso_semente_kg`**
  (migração `ordem-kg-semente.sql`, aplicada): nula = como sempre (bags × peso do bag da ordem);
  preenchida = sacos × peso do saco, e é ESSE o peso de receita, ficha, tempo planejado,
  ocupação, baixa do lote e branca consumida no mapa — `bags` fica só como as **embalagens que
  saem** (as cheias + a parcial). No banco: `v_ordens.peso_kg/peso_t` = `coalesce(peso_semente_kg,
  bags × peso)` (+ a coluna no fim; `v_ordem_tempos`, `v_ordem_etapas` e a trava de
  `salvar_carga_montada` leem dela), `baixar_lote` e `fn_lote_tratado_no_mapa` pelos mesmos kg,
  `fn_ordem_imutavel` trava a coluna depois de iniciar — as quatro recriadas sobre a definição
  VIVA do banco (varredura de `pg_views`/`pg_proc` por `fator_peso`/`peso_bag`), com
  `security_invoker` reaplicado e a soma de `peso_kg` das 753 ordens conferida igual antes e
  depois. No front: `pesoOrdemKg` (adaptadores — Execução, detalhe, folha, Painel) usa os kg;
  ensaque do bag **cheio** = peso do bag × 1,005 + químico por kg × peso do bag
  (`ensaquePorBagKg(…, pesoSementeKg)`; ordem normal dá o mesmo de antes); detalhe mostra
  "Semente a tratar (lote em saco)". Domínio puro `src/dominio/loteEmSaco.ts` (testado):
  `loteEmSaco` = fator do lote (peso ÷ PMS) < 1, ou peso < 100 kg sem PMS; `contaSacos(sacos,
  peso do saco, peso do bag da ordem)` → kg, BAGs equivalentes, cheias, parcial (folga de 0,005
  para 75 × 28,04 fechar 3 BAGs sem parcial fantasma). **Formulário**: lote em saco ganha o campo
  obrigatório **"Sacos do lote a tratar"** (+ "todos"), "Qtd emb" vira "Embalagens que saem" e
  acompanha os sacos, "Peso resultante" diz "1.337 kg de semente a tratar = 1,40 BG5M de 955 kg →
  1 cheia + 1 com 382 kg"; a lista de lotes mostra "38,2 kg/saco". **Programar pela demanda**:
  na linha de lote em saco o número digitado é SACOS (dica embaixo com a conta), a ordem sai com
  os kg e conta no alvo pelo equivalente. **As ordens DM1210 e DM1211 (Programadas) ficaram como
  estavam**: o gatilho `fn_ordens_por_acao` exige a ação Editar, e o caminho é o PCP abrir
  Editar — o formulário agora exige os sacos. A DM 25 (75 sacos = 3 BAGs exatos) já estava
  certa. Importação de ordens por planilha não conhece sacos (segue em bags).

### Produtos químicos e receitas
- Cada químico tem **unidade de dose** (`ml/kg` ou `g/kg`) e **densidade em g/ml** (só para ml/kg).
- **A receita é definida por dose. A balança confere por peso.**
  - `ml/kg` → peso de balança (kg) = dose × peso_semente_kg × densidade / 1000
  - `g/kg`  → peso de balança (kg) = dose × peso_semente_kg / 1000
  - volume (L) = dose × peso_semente_kg / 1000 (informativo, só ml/kg)
- Nome da receita = **código do comercial** (FTZ60, V&P, DER + LMT, FTZ ELITE…) — língua única
  entre comercial e produção, sem tabela de-para.
- **Famílias de tratamento** (19/09/2026, pedido do Arion: "V&P e suas derivações, onde V&P é
  a base; Dermacor; Standak; FTZ60; FTZ Elite"): `src/dominio/tratamentos.ts` —
  `familiaDoTratamento(nome)` reconhece a família pelo COMEÇO do nome normalizado
  (`FAMILIAS_TSI`: V&P/VEP, DER/DERMACOR, STDK/STANDAK, FTZ ELITE, FTZ60 — cobre "FTZ 60 S" e
  "STANDAK TOP"); fora delas, o primeiro segmento antes do "+" é a família (FTZ80, SEM TSI).
  Família nova = uma linha em `FAMILIAS_TSI`. `compararTratamentos` = família → **menos itens
  na receita primeiro** (a base antes das derivações: "o FTZ60 + RCoMoNi + Lli tem mais itens
  que o FTZ60, então deveria vir depois") → nome. É a ordem da **Otimizar sequência**
  (`otimizarSequencia(fila, itensPorReceita)`: entre famílias, **a de base com menos itens
  primeiro** — FTZ60 (5) antes de FTZ ELITE (6), empate pela que tem mais ordens —, dentro da
  família por itens, dentro da receita por cultivar; sem `receitaNome` cada receita é a própria
  família e o resultado é o de antes) e da coluna Tratamento da lista do quadro do dia. A
  Programação carrega `listarReceitas()` uma vez para contar os itens. **Com famílias, a
  fronteira urgente → normal NÃO reordena nada** (achados do Arion no quadro de 19/09: tudo
  urgente e uma FTZ60 normal no fim — a regra antiga colava a FTZ60 urgente na fronteira
  DEPOIS de + ARV/+ VIC, e depois a família FTZ60 inteira depois da FTZ ELITE, para economizar
  uma troca; "por que o FTZ ELITE está antes do FTZ60?"); só sem `receitaNome` a receita comum
  encosta na fronteira como antes.
- **A receita NÃO define o tanque** (decisão de 06/08/2026): ela é só **produto + dose**. A
  distribuição varia de ordem para ordem, então quem informa o destino de cada produto é o
  **operador**, ao preparar a ordem, antes dos pesos (tabela `ordem_produtos`).
- **Mistura em tanque**: só existem 5 tanques. Receita com mais de 5 produtos obriga o operador
  a juntar produtos num tanque. O planejado do tanque é a **soma** dos pesos dos produtos que
  ele colocou lá, e o Real vs Planejado compara contra essa soma.
- **Transferidor (destino 0)**: pó secante (grafite) nunca vai em tanque — o operador escolhe
  "Transferidor" em vez de T1–T5. Tem **pesagem (peso inicial/final) igual aos tanques**.
- **Reabastecimento durante a ordem** (decisão de 07/08/2026): o produto acaba no meio e o
  operador completa o tanque. O consumo real deixa de ser `inicial − final` e passa a ser
  **`inicial + Σ abastecimentos − final`** — 100 kg de início, mais 100 durante, 50 sobrando
  = 150 consumidos, não 50. Cada carga vira uma linha em `ordem_tanque_abastecimentos`, com
  hora e autor: o total é derivável, mas *quantas vezes precisou completar* não — e é isso
  que denuncia tanque pequeno demais para a receita. Só com a ordem `Em produção`/`Parada`.
- **Lote de químico está FORA do escopo** (decisão de 05/08/2026): não há cadastro de lote de
  químico, escolha na ordem nem trava no início. O cadastro de **produtos** químicos (com
  densidade) continua — é dele que sai o peso de balança.

### Peso de ensaque
`ensaque_por_bag = peso_do_bag_DA_ORDEM × 1,005 + (peso_químico_total_da_ordem ÷ bags_da_ordem)`

O ×1,005 é a **margem de meio por cento sobre o peso do bag** (decisão de 05/08/2026);
a margem não incide sobre a parcela de químico.

- **O peso do bag que entra em TODA conta é o da embalagem DA ORDEM** (decisão de
  13/08/2026): `pms × fator_peso(ordens.embalagem)`, com fallback no `peso_bag_kg` do lote
  quando o PMS é nulo. O `lotes_semente.peso_bag_kg` é congelado na importação com o fator
  da embalagem ORIGINAL do lote — usar ele numa ordem MEIOBAG de lote big bag dobrava peso
  de semente, químico, ensaque, tempo planejado e ocupação. Vale no front
  (`pesoBagDaOrdemKg`, calculos.ts), na `v_ordens` (`peso_bag_ordem_kg`, `peso_kg`,
  `peso_t` — migração `peso-por-embalagem-da-ordem.sql`) **e em `baixar_lote`**
  (`peso-por-embalagem-na-baixa-do-lote.sql`): 1 bag MEIOBAG consome **meio** bag do lote
  (2,5 milhões de sementes num lote de 5 milhões), não um bag inteiro — a primeira
  migração corrigiu a ordem e deixou a baixa de propósito ("a logística move os bags
  físicos do lote"), mas a conta da baixa nunca foi por bag físico do lote: é
  `soma(ordens.bags) × peso do lote`, e `ordens.bags` é contagem na embalagem DA ORDEM.
  `ordens.bags` cru (sem peso) continua valendo como contador informativo no relatório de
  baixas — só o `peso_t` gravado em `lote_movimentos` passou a ser por ordem.

- **Receita SEM PRODUTO é permitida** (decisão de 13/08/2026): é a receita de ensaque sem
  tratamento (ex.: `SEM TSI`) — a ordem roda sem tanque, sem pesagem e com químico zero; o
  "Confirmar início" dispensa a exigência de tanque montado nesse caso. O banco nunca
  impediu (as validações são todas `count de pendência > 0`); as travas eram só do front.

---

## 2. Ciclo de vida da ordem (matriz de permissões)

Status: `Não programada` → `Programada` → `Aguardando lote` → `Pronto para produzir` →
`Em produção` ⇄ `Parada` → `Finalizada` → `Qualidade apontada` → `Apontada`

`Programada`, `Aguardando lote` e `Pronto para produzir` são **derivados**. `Programada`
(decisão de 11/08/2026): dar máquina/dia a uma ordem não a expõe direto para a Logística
baixar o lote — programar é rápido, muitas vezes só reserva um horário, e a Logística não
devia agir sem o PCP ter revisado e confirmado de propósito (nem impressa, nada). Fica
`Programada` até o PCP clicar "confirmar" (botão próprio na tela de Ordens); só a partir daí
segue para `Aguardando lote`/`Pronto para produzir`, que é quando aparece para a Logística
(`ordens.confirmada_em`). `Aguardando lote`/`Pronto para produzir` continuam olhando a
liberação da **própria ordem** (`lote_liberado_em` nulo/preenchido), por ordem, não pelo
status do lote (§1, Lotes de semente) — e `baixar_lote` só libera ordem confirmada: uma
`Programada` do mesmo lote não é arrastada por baixo dos panos no clique de outra.

| Status | Editar | Excluir | Iniciar | Priorizar | Qualidade | Estorno do lote | Renumerar | Confirmar |
|---|---|---|---|---|---|---|---|---|
| Não programada | ✔ | ✔ | — | ✔ | — | ✔ | — | — |
| Programada | ✔ | ✔ | — | ✔ | — | ✔ | — | ✔ (só PCP) |
| Aguardando lote / Pronto para produzir | ✔ | ✔ | ✔ (só Pronto) | ✔ | — | ✔ | — | — |
| Em produção / Parada | ✖ | ✖ | ✖ | ✖ | ✖ | **✖** | ✔ (só PCP) | — |
| Finalizada / Qualidade apontada | ✖ | ✖ | ✖ | ✖ | ✔ | **✖** | ✔ (só PCP) | — |
| Apontada | ✖ | ✖ | ✖ | ✖ | ✖ | **✖** | **✖** | — |

**Regra de ouro:** antes de iniciar, tudo é editável; depois que a produção toca a ordem, ela é
registro histórico. Estorno de lote é bloqueado se **qualquer** ordem daquele lote já foi iniciada.

**Renumerar é a única exceção à regra de ouro** (decisão de 11/08/2026): o **nº da ordem** pode
ser corrigido em qualquer status já tocado pela produção — não entra em nenhum cálculo (tempo,
consumo, peso), então corrigi-lo não distorce nada, diferente dos outros campos. Ação exclusiva
de quem tem `ordens/editar` (PCP/Gestor) — a tela de Ordens mostra um botão "renumerar" separado
do "editar" para esses status; os demais campos continuam travados pelo trigger de imutabilidade.
**Trava de novo em `Apontada`**: nesse ponto o número já foi lançado no AGROTIS (ERP externo), e
corrigir aqui divergiria de lá sem ninguém saber — bloqueado tanto na tela quanto no próprio
trigger `fn_ordem_imutavel` (que nunca checava a coluna `numero`; era permissivo por omissão em
TODOS os status tocados, não só nos 4 que a tela libera de propósito).

**Excluir exige ordem virgem** (decisão de 05/08/2026): além do status, o banco recusa excluir
ordem com **qualquer história** — evento de produção, parada, teste de qualidade ou conferência
(trigger `tg_ordem_sem_historia`). Sem isso, o Cancelar início "lavava" o status e uma ordem
com testes de qualidade voltava a ser excluível em cascata, sem rastro. Tanques montados/pesos
digitados sem confirmação **não** bloqueiam (preparação é descartável); auditoria também não.

**Chave anti-duplicidade da ordem:** `nº ordem + cultivar + tratamento + embalagem`.

**Urgente e expedição prevista no formulário da ordem** (12/09/2026, pedido do Arion).
Urgente já existia (`prioridade`, ação `ordens/priorizar`), mas era um clique à parte
depois de criar; agora é caixa no formulário — só aparece com a ação, e no UPDATE as
colunas de prioridade só entram no payload quando mudam, porque o gatilho
`fn_ordens_por_acao` cobra Priorizar por elas (mandá-las iguais já contaria como toque).
`ordens.data_expedicao` (migração `ordem-data-expedicao.sql`) é a **data prevista do
caminhão**, opcional e informativa — NÃO é `data_prog` (quando a máquina roda). Fica fora
da lista `ignorar` do `fn_ordens_por_acao` (mudar exige `ordens/editar`, como cliente) e
fora do `fn_ordem_imutavel` porque não entra em cálculo nenhum — mas hoje só é editável
pelo formulário, enquanto a ordem não foi iniciada (`MATRIZ_STATUS.editar`); corrigir a
data do caminhão em ordem já rodada ficou como próximo passo (item no menu de ações, ao
lado do renumerar). Aparece na lista (coluna **Destaque**, numa vaga fixa DEPOIS da
etiqueta urgente — a vaga da etiqueta existe em toda linha, vazia quando normal, para o
"exp." nunca mudar de coluna: pedido do Arion de 19/09/2026, "mantenha o expedição sempre
no mesmo local, mesmo quando não tenha o card de urgente" — e na sub-linha do tablet), no
detalhe, na folha impressa, no .xlsx e na folha do quadro. A
`v_ordens` enumera colunas: coluna nova entra **no fim** do `select` (é a única forma que
`create or replace view` aceita). **Recriar view = repetir `alter view … set
(security_invoker = true)` e conferir no fim**: `create or replace view` zera as
reloptions, a view volta a rodar como `postgres` (bypassrls) e a chave anon lê a produção
inteira por ela — aconteceu com a primeira versão de `ordem-data-expedicao.sql` por cerca
de uma hora em 12/09/2026, pego pela revisão adversarial e contido no banco na hora.
**Datas de célula do Excel saem em UTC**: `dataIso` da importação de ordens usa
`toISOString().slice(0,10)`, nunca `getDate()` local (em UTC-3 gravava o dia anterior). A planilha de ordens ganhou as colunas opcionais
**Expedição** (mesmos formatos do Dia; ilegível é erro da linha) e **Urgente** (SIM/X/1/
URGENTE marcam; vazio/NÃO/NORMAL não) — a urgência pela planilha obedece à mesma ação
Priorizar da caixa do formulário: sem ela, a coluna é ignorada. **Programada depois do
caminhão** (`data_prog > data_expedicao`) ganha marca vermelha na lista de Ordens e a
etiqueta "após a expedição" no cartão da Programação — é o erro que a data existe para
evitar, e a Programação é onde o PCP escolhe o dia.

**Programar em lote pela demanda leva os mesmos campos do formulário** (12/09/2026):
o `ModalProgramarDemanda` (Programar → fila → lotes) ganhou um bloco "para todas as ordens
desta leva" — destinação (obrigatória, como no formulário), expedição prevista, máquina e
dia, e urgente (só com Priorizar) — aplicado a cada ordem criada; antes tudo nascia no pool
e o PCP abria ordem por ordem pra ajustar. **Destinação aparece embaixo do status** na
lista de Ordens e na tela Etapas, sempre pelo componente `Destinacao`
(`src/componentes/Destinacao.tsx`: pastilha neutra da largura da etiqueta de status,
traço apagado quando vazia). **Filtro de status nasce com tudo marcado menos Apontada**
(`ehFiltroStatusPadrao` evita listar isso no título da impressão). No cartão Bags por lote
a coluna SAP tem três vagas fixas (número · veredito `w-80` · ação); no painel de demanda,
quatro (situação · aguardando · na fila · Programar) — caixa de tamanho fixo em toda linha
é o padrão visual que o Arion pediu, e vale para os próximos cartões.
**Observação de processo embaixo do número, em qualquer status** (01/10/2026, pedido do
Arion: "quero ver as observações das ordens, mas em ordens finalizadas eu não consigo").
`ordens.observacao` ("SEM GRAFITE", "SEM CLASSIFICACAO") só aparecia no formulário de
edição — que a matriz de status tira assim que a produção toca a ordem — e na faixa
amarela do detalhe (`ModalOrdem`); na lista, nada. Com 468 Apontadas (53 com observação)
e o filtro de status escondendo Apontada por padrão, a observação sumia da vista.
Componente `ObservacaoOrdem` (`src/componentes/ObservacaoOrdem.tsx`: linha âmbar "obs: …"
cortada em `max-w-56`, texto inteiro no `title`; nada quando vazia), na célula do número
das três listas que mostram ordem concluída — Ordens, grade da Execução e lista do quadro
do dia (`ProgramacaoLista`, teste jsdom cobre a Finalizada). Só leitura: editar observação
em ordem já rodada continua fora (mesma pendência da `data_expedicao` — item no menu de
ações, ao lado do renumerar; a coluna não está no `fn_ordem_imutavel`, mas o
`fn_ordens_por_acao` cobra `ordens/editar` por ela).
**Aba "Em estoque · coop./mult. × outros"** (21/09/2026). Pedido original do Arion ("tem
como colocar uma aba com o total a faturar de cada produto onde o tipo de pedido é
cooperado ou multiplicador?") virou uma 1ª versão agregada por produto que ele achou
vazia demais ("ficou só com o que tem saldo de estoque? não entendi") — na prática quase
toda a demanda cooperado/multiplicador estava em `_pendente` (aguardando aprovação
financeira), não em `pedido_cooperado`/`pedido_multiplicador` (aprovado), então a coluna
Total saía "—" na maioria das linhas; nada a ver com estoque. Ele reformulou o pedido:
"para os itens que tenho em estoque, quanto destes itens são de pedidos de cooperantes
ou multiplicador, com saldo a entregar, e ao mesmo tempo saber quanto do item tenho a
faturar e em estoque de outros tipos de pedidos" — **desta vez o corte é mesmo por
estoque**, de propósito. O painel Demanda × Estoque × Planejado ganhou um toggle
Balanço/aba nova (mesmo estilo dos chips de situação, `abaDemanda`, estado local — não
sobrevive à recarga, diferente do filtro/ordenação que já usa `useRascunho`, porque o
padrão "abrir sempre no Balanço" é aceitável aqui). A aba filtra `balanco` por
`estoque_pa > 0` e mantém a granularidade de `v_balanco_demanda` (cultivar + tratamento
+ **embalagem**, igual à tabela Balanço — NÃO agregada por produto como a 1ª versão:
estoque é físico, por embalagem, agregar misturaria bags diferentes), mostrando por
linha: Estoque · A faturar coop./mult. (`pedido_cooperado + pedido_multiplicador`,
aprovado) · A faturar outros (`pedido_aprovado` menos essa parcela), com rodapé somando
as três. **"A faturar"/"saldo a entregar" = só o pedido APROVADO** — aguardando
aprovação financeira fica de fora (não é saldo confirmado, não faz sentido chamar de "a
entregar"); isso não mudou da 1ª versão, só o filtro por estoque que faltava. Item com
estoque e pedido aprovado zerado nos dois lados entra mesmo assim, com "—"/"—" (estoque
livre, informação válida). Cores herdadas do resto da tela: âmbar para coop./mult.
Ordenação fixa por coop./mult. desc, depois estoque desc (sem coluna clicável — é um
recorte para conferência rápida, não mais um grid a organizar). **Coluna Aguardando ·
coop./mult.** (21/09/2026, pedido do Arion depois de confirmar "a faturar coop./mult. é
só do que está aprovado?" — "coloque também o saldo que está aguardando"): mesma regra
de sempre, aprovado e aguardando nunca se somam num total só — coluna própria
(`aguardandoCoopMult = pedido_cooperado_pendente + pedido_multiplicador_pendente`),
cor neutra (`text-stone-400`, igual "Aguardando" da aba Balanço), entre "A faturar ·
coop./mult." e "A faturar · outros", com total no rodapé.
**Coluna #Faturado na aba Balanço — quanto já foi faturado** (21/09/2026, pedido do
Arion: "e preciso saber agora quanto ja faturou de cooperado e multiplicador"). Até aqui
o Pedidos Analítico Resumido NUNCA trouxe essa informação: `Saldo a Faturar`, a única
coluna usada, já vem **líquida do faturado** (§4) — não existia no sistema nenhum
número de "quanto já saiu". Achado no arquivo real
(`docs/dados-exemplo/pedidos-simpleagro-2026-07-28.xlsx`, no range de colunas **BE–BW**
que o Arion apontou de cabeça): `Quantidade` (BE) é o pedido ORIGINAL, e `Quantidade =
Quantidade Faturada (BK) + Saldo a Faturar (BW)` é identidade EXATA em toda linha
conferida (inclusive uma com saldo negativo por reajuste, 3 = 15 + (−12)). Uso a coluna
**`QTD Faturada - Devolvida`** (BO) — a mesma coisa, já líquida de devolução, porque é o
número que a própria SimpleAgro já calcula. **Nunca usar coluna com sufixo "SC"** (sacas):
é outra unidade — `Quantidade SC` soma 549.525 contra 22.007 de `Quantidade` no arquivo
inteiro, ~25× maior; `Saldo a Faturar` está na escala de `Quantidade`, não de `Quantidade
SC`. Faturamento **não é gated por `aprovado`**: o arquivo real tem linha com Status
Financeiro "Não Aprovado" e faturado > 0 — é um fato independente da aprovação do saldo
residual.
- **Achado na mesma investigação, mais sério**: TODA linha com faturado > 0 no arquivo
  de referência tinha `Saldo a Faturar` zero ou negativo (pedido 100% entregue, ou
  reajustado pra baixo depois de faturado) — e o importador SEMPRE descartou por
  inteiro qualquer linha com `bags (Saldo a Faturar) <= 0` (`resumo.saldoZero`), porque
  pra demanda/balanço uma linha sem saldo residual não tem o que fazer. Isso significa
  que, sem tratamento especial, **um produto 100% já faturado nunca apareceria com
  faturado nenhum** — exatamente o caso que mais importa mostrar. Corrigido SEM tocar
  no balanço: quando `bags <= 0` mas `faturado > 0`, a linha ainda resolve
  cultivar/embalagem/aprovado/cooperado/multiplicador e entra em `agregado` com
  **`bags: 0`** — soma só o faturado (na mesma chave de uma linha-irmã com saldo, se
  houver). `pedido_aprovado`/`totalAprovado`/`totalPendente`/`saldo` ficam bit-a-bit
  iguais a antes (somar 0 não muda nada); só `linhas.length` cresce (294 no arquivo de
  referência, antes 288 — 6 combinações que só existiam por causa de faturado).
  `resumo.saldoZero` continua contando a linha (não tem saldo mesmo); `resumo.aproveitadas`
  NÃO conta (não é uma linha de demanda).
- **Migração `pedido-faturado.sql`** (aplicada): `pedidos_venda.faturado` (numeric,
  default 0) e `v_balanco_demanda` ganha `faturado`/`faturado_cooperado`/
  `faturado_multiplicador` no FIM do select — base usada foi
  `balanco-demanda-corrige-regressao.sql` (a versão MAIS RECENTE, conferida por `grep -rl
  v_balanco_demanda supabase/`, não a tematicamente mais parecida — é a regra que essa
  mesma view já ensinou a duras penas em 20/09). `importarPedidos` grava com a mesma rede
  de segurança do cooperado/multiplicador (tenta de novo sem a coluna se a migração ainda
  não rodou). **Carga antiga não tem faturado** — confirmado ao vivo (302 linhas, todas
  zero): só populam a partir do PRÓXIMO upload do Pedidos Analítico.
- Na tela: coluna **#Faturado** entre #Pedido e #Aguardando, mesmo desenho visual do
  #Pedido (número total + sublinhas âmbar "N coop."/azul "N mult." quando > 0),
  ordenável pelo cabeçalho como as demais.
**Aba "Estoque futuro"** (22/09/2026, pedido do Arion: "preciso de um estoque futuro, o que
tenho no SAP e o que eu tenho planejado a produzir. Mas apenas o que já esta com ordem em
status aguardando lote, pronta pra produzir, qualidade apontada" — "apenas" foi lido ao pé
da letra: nada de `Não programada`/`Programada` (ainda não é compromisso — o PCP reprograma
sem custo) nem `Em produção`/`Parada`/`Finalizada` (produção em curso, número ainda pode
mudar até a conferência de qualidade); `Qualidade apontada` entra porque já produziu e já
passou na qualidade, só falta o AGROTIS pra virar estoque de verdade. Terceira aba do
mesmo toggle (Balanço · Em estoque · **Estoque futuro**). Mostra Estoque (SAP) · Planejado
(confirmado) · Estoque futuro (soma), por cultivar+tratamento+embalagem (como Em estoque —
não colapsa por produto), ordenado por estoque futuro desc; entra quem tem estoque OU
planejado (não os dois zerados).
`v_balanco_demanda` ganha `planejado_confirmado` (migração `estoque-futuro.sql`, base a
versão mais recente — `pedido-faturado.sql` — pela regra de sempre). **Aguardando lote/
Pronto para produzir são status DERIVADOS**: nunca ficam na coluna `ordens.status` (o enum
`status_ordem` nem tem esses dois valores — só existem em `v_ordens.status_efetivo`,
calculado de `maquina_id`/`confirmada_em`/`lote_liberado_em`). Em vez de juntar com
`v_ordens` — que tem um bug antigo já conhecido (achado em "Ordens sem caminhão", 19/09:
`status_efetivo` nunca emite `'Excluida'`, porque `create or replace view` de uma migração
posterior perdeu esse valor da lista de pass-through; os chamadores se defendem olhando o
status cru também, mas a view em si nunca foi corrigida) — a CTE `abe` de
`v_balanco_demanda` replica a MESMA lógica direto em cima de `ordens` cru, com a mesma
exclusão de Excluida que ela já tinha (`where o.status not in ('Apontada','Excluida')`):
`status = 'Qualidade apontada' or (status not in ('Em producao','Parada','Finalizada') and
maquina_id is not null and confirmada_em is not null)` — a segunda condição cobre Aguardando
lote OU Pronto pra produzir juntas, de propósito (ele quer as duas), sem checar
`lote_liberado_em`. `planejado_confirmado` é subconjunto de `ordens_abertas` por construção
(mesma origem, um `FILTER` a mais) — a migração confere isso como invariante
(`planejado_confirmado <= ordens_abertas` em toda linha, contra o banco de verdade).
**Revisto em 24/09/2026 — o planejado cobre a ordem confirmada do começo ao fim** (achado do
Arion: "o planejado não está contando todas as ordens planejadas"). Conferido no banco, dois
buracos: (1) a regra ao pé da letra tirava Em produção/Parada/Finalizada, então a ordem
**sumia do estoque futuro enquanto era produzida** e voltava na Qualidade apontada (a 154856,
26 bg, Parada, não contava); (2) ordem **apontada no AGROTIS depois do último saldo do SAP**
sai do planejado e só entra no estoque no próximo upload — no meio, sumia dos dois lados (19
ordens, 154 bg, no dia 24/09). Migração `estoque-futuro-ordem-em-producao.sql` (base
`estoque-futuro.sql`, security_invoker reaplicado e conferido): `planejado` = `status in
('Em producao','Parada','Finalizada','Qualidade apontada') or (maquina_id e confirmada_em
preenchidos)` — fica fora só Não programada e Programada sem confirmação; conferência nova
compara a soma da view com as ordens cruas. As apontadas depois do saldo entram pelo **front**
(`listarApontadasAposSaldo(saldoCriadoEm)` em `v_ordens`: `status = 'Apontada'`, fora do
balanço excluídas, `agrotis_em` > `criada_em` da última carga `estoque`), somadas ao planejado
em `calcularEstoqueFuturo` (`apontadasPosSaldo`; SEM TSI e embalagem sem de-para fora) — na
view elas criariam linhas no Balanço, que tem a regra própria "apontada sai e volta no próximo
upload". Um arquivo exportado antes do upload não tem como conter apontamento posterior, então
não há dupla contagem. A célula do Planejado diz "N apontado(s) após o saldo" com os nºs das
ordens no tooltip, a legenda da aba soma o total e o export ganhou a coluna. **O Balanço
continua com o buraco (2)** de propósito — pedido era do Estoque futuro; lá a ordem apontada
depois do saldo some das ordens abertas e o "falta produzir" fica maior até o próximo upload.
**Seletor "Status no planejado"** (24/09/2026, pedido do Arion: "às vezes as ordens com status
qualidade apontada já foram lançadas no SAP e o estoque dá problema" — contar de novo dobra o
estoque). O planejado do Estoque futuro passou a ser **ordem a ordem** no front: `planejado_confirmado`
da view é soma pronta e não separa status. `listarOrdensEstoqueFuturo(saldoCriadoEm)` (consulta
PRÓPRIA — a lista geral `listarOrdens` não pagina e cortaria no limite de linhas do PostgREST):
todas as abertas (status cru fora de Apontada/Excluida, fora do balanço excluídas) com o
`status_efetivo`, mais as apontadas depois do último saldo com o status sintético
**`STATUS_APONTADA_APOS_SALDO`** ("Apontada após o saldo" — ela também pode já estar no SAP se o
AGROTIS sincronizou antes do clique no app, por isso é desmarcável). `calcularEstoqueFuturo(…, {
ordens, statusPlanejado })` soma só os status marcados; com `ordens` o `planejado_confirmado` é
ignorado (sem ela, cai nele — fallback). **`STATUS_PLANEJADO_PADRAO`** = Aguardando lote → Qualidade
apontada + Apontada após o saldo (a mesma regra de antes); Não programada e Programada ficam
desmarcadas mas selecionáveis. Seleção guardada no navegador (`useRascunho('ordens-futuro-status')`
— escolha de trabalho, não pode voltar ao padrão a cada recarga do realtime), botão "status
padrão" quando difere; **vazio = nenhum** (planejado zera e a tela avisa em vermelho), não
"todos" como nos filtros — aqui "todos" incluiria as não confirmadas. Linha "Ordens por status"
mostra bags e nº de ordens de cada status, riscado o que está desmarcado, pra ver o peso de cada
um; o tooltip do Planejado lista as ordens (nº · status · bags) e o export ganhou a coluna
"Ordens no planejado" com os status marcados no título.
**Exportar .xlsx do painel** (22/09/2026, pedido do Arion: "eu quero um relatório do
estoque futuro etc"): um botão só, ao lado de "Ocultar", que exporta a **aba ATIVA**
(`exportarDemanda()` olha `abaDemanda`) — Balanço, Em estoque ou Estoque futuro viram
planilha pelo mesmo botão, sem triplicar a interface; o nome do arquivo muda conforme a
aba (`balanco-demanda`/`estoque-coop-mult`/`estoque-futuro`). Reaproveita as listas já
memoizadas de cada aba (`linhas`/`estoqueTipoPedido`/`estoqueFuturo`) — nenhuma consulta
nova. A planilha do Balanço leva as colunas coop./mult. de Pedido e Faturado separadas
(não só o total), porque numa exportação — ao contrário da tela — não tem onde mostrar a
sublinha âmbar/azul.
**"A carregar" no Estoque futuro** (24/09/2026, pedido do Arion: "o saldo futuro será composto
por ((estoque + planejado) − A carregar)"). Fonte: relatório **"montagem carga vs lotes"** da
SimpleAgro, subido no MESMO botão "Carregar planilha" da Carga diária (detectado por
`ehRelatorioMontagemVsLotes` — exige Carga, Status Carga, Data Carga, Produto, Tratamento,
Embalagem, Qtd Agendada, **Lote** e **Quantidade Lote**, o que o separa do relatório de
pedidos agendados da Expedição). Conversor puro `src/dominio/importacao/montagemCarga.ts`.
**O ponto que ele marcou como o mais importante**: o relatório tem UMA LINHA POR LOTE e repete
a `Qtd Agendada` do item em todas (3 lotes de um item de 35 = três linhas com 35 — somar dá
105); somar `Quantidade Lote` também erra (35 agendados com só 5 loteados daria 5). **Vale a
Qtd Agendada, uma vez por item**, com lote, lote parcial ou nenhum. Não há coluna de "item" e
a MESMA carga+pedido+produto pode ter vários itens (carga 910: itens de 2, 10 e 23; carga 877:
dois itens de 1), então o item sai da ESTRUTURA, conferida em 41 exportações reais no formato
atual: item sem lote é uma linha só, e os lotes de um item nunca passam da Qtd Agendada
quando são dois ou mais. **As linhas de um item NÃO vêm sempre coladas** (achado da revisão
adversarial: a SimpleAgro não agrupa por carga, e em 4 de 42 exportações uma carga aparece
em blocos separados — no export de 01/09 a carga 755 tem os lotes nas linhas 18, 22 e 23
com a carga 753 no meio; a 1ª versão, que só continuava o item na linha seguinte, contava
45 duas vezes). Regra final: agrupar pela chave completa (carga, pedido, produto, categoria,
tratamento, embalagem, Qtd Agendada) no arquivo inteiro, na ordem da primeira aparição, e
partir cada grupo em itens — linha sem lote é item próprio; linhas com lote se somam ao item
enquanto Σ Quantidade Lote ≤ agendado, e a que passaria abre item novo (o mesmo lote em dois
endereços do mesmo item continua um item). Conferido nas 42 exportações contra o gabarito
(o mesmo grupo num export anterior, ainda sem lote): 147 grupos, 0 divergências. Cabeçalho
com Lote/Quantidade Lote **repetidos** (cópia editada à mão) é recusado — pareava o 1º Lote
com a quantidade do 2º par. Linhas em branco/sem carga e sem produto (anotação à mão) vão
para `linhasIgnoradas`/`linhasOrfasComLote`, e a prévia fecha a conta: itens + lotes
repetidos + sem quantidade + ignoradas = linhas. No arquivo de 24/09: 83 linhas → 73
itens, **707 bags** (a soma ingênua da coluna U dava 1.023). **Status fora** (lista dele):
Faturado Fiscal, Faturado Transporte e Finalizado — a nota já saiu e o SAP já baixou;
**Faturado Qualidade fica** (nas exportações ele vem ANTES do Faturado Fiscal: carga 856
passou por Faturado Qualidade → Em carga → Faturado Fiscal). Tabela `montagem_carga_itens`
(migração `montagem-carga-a-carregar.sql`, aplicada: tipo `'montagem'` em `cargas_demanda`,
mesmo desenho foto-por-carga de pedidos/estoque/químicos, RLS ordens/criar) guarda um
registro por item, só dos status que ficam, **sem cliente, motorista, CPF, telefone, placa
nem lote** — a conta não precisa. Gravação pela RPC transacional
**`importar_montagem_carga(p_itens jsonb, p_usuario)`** (security invoker, carga + itens na
mesma transação — pelo cliente, quem lia entre o insert da carga e o dos itens pegava uma
vigente com 0 itens). **Lista vazia é válida e importável** (com `confirm`): relatório só
com faturados = "nada a carregar", e importar é a ÚNICA forma de zerar a coluna — com o
botão travado a carga de ontem seguia vigente descontando o que o SAP já tinha baixado.
**`listarMontagemCarga` lança em erro de rede/timeout** e devolve null só sem carga (ou
migração pendente, `migracaoPendente`): a 1ª versão devolvia null em qualquer erro e a tela
trocava a montagem boa por "nunca importado", zerando o A carregar em silêncio. Por isso a
Ordens lê a montagem em `recarregarMontagem()` à parte (nunca rejeita; falha mantém a
anterior e mostra `montagemErro`), junto com `dataUltimaCarga('estoque')`.
**Realtime da Ordens estava morto desde sempre** (mesmo achado): `pedidos_venda` nunca
esteve na publicação `supabase_realtime`, e uma tabela fora derruba o canal inteiro — outro
PCP só via a importação nova depois de F5. A migração põe `pedidos_venda`, `receitas` e
`estoque_quimicos` (as duas últimas o MRP assina) na publicação e a conferência lista TODA
tabela que Ordens/MRP assinam.
Cálculo puro `src/dominio/estoqueFuturo.ts` (`calcularEstoqueFuturo`): casa balanço e
montagem pela `chaveProduto` da Expedição ("FTZ60 S" = "FTZ 60 S", embalagem estrita),
junta linhas do balanço de mesma chave normalizada, e produto que só existe na montagem
aparece com futuro negativo. **"Cargas até"** (`<input type="date">`, vazio = todas as
datas) é cumulativo pela Data Carga — "ver como estará a situação neste dia"; item SEM data
entra sempre (prazo desconhecido é demanda, a mesma leitura da Expedição). Semente branca
(SEM TSI) e embalagem sem de-para ficam fora da conta, contadas na legenda, cada bag num
balde só. A tabela ganhou #A carregar (com as cargas no tooltip e "carga N"/"N cargas"
embaixo), estoque futuro negativo em vermelho, cabeçalhos ordenáveis (padrão: quem vai
faltar primeiro) e o export leva a coluna A carregar, a lista de cargas e a data no nome do
arquivo. Datas de carga saem com o ano quando não é o corrente (`diaCurtoComAno`): a carga
888 veio com **2027** digitado na SimpleAgro e, só com dd/mm, parecia uma carga de setembro
vencida — com qualquer "Cargas até" de 2026 ela cai em "depois do dia, fora", e a legenda
diz isso. O painel aparece com balanço vazio se houver montagem (`semDados`), e o Exportar
desabilita pela aba ativa. **O planejado NÃO é cortado pela data** (toda ordem confirmada
conta, como antes). **Saldo do SAP e montagem precisam ser do mesmo dia**: a aba mostra as
duas horas lado a lado e avisa quando são de dias diferentes, com a direção do erro —
montagem mais velha = carga faturada entre os dois já saiu do SAP e ainda está no A carregar
(desconto em dobro); saldo mais velho = já saiu do A carregar e ainda conta no estoque
(falta desconto).
**Busca no lote do `ModalProgramarDemanda`** (20/09/2026, pedido do Arion: "tenho que olhar
lote a lote para encontrar o correto"): o `<select>` de lote desse modal listava TODOS os
`lotesDoCultivar` sem filtro — o formulário "Nova ordem"/"Editar ordem" já tinha esse filtro
de texto (comentário de origem: "com centenas de lotes o select puro não dá"), só faltava
aqui. Filtro **por LINHA** (`LinhaLote.busca`), não um só pra leva inteira — cada linha desta
tela pode estar atrás de um lote diferente, igual já acontece com a `destinacao` por linha;
o lote já escolhido nunca some da própria lista mesmo se não bater com o texto digitado
(mesma trava do formulário irmão).

### Fluxo de execução em duas etapas (crítico — não simplificar)
1. **Iniciar** apenas *abre* a ordem para preparação. **Não** inicia o cronômetro.
2. Operador escolhe o **tanque de cada produto** (T1–T5 ou Transferidor) e informa o **peso
   inicial de cada tanque** — ambos obrigatórios. O tanque só existe depois que algum produto
   é destinado a ele.
3. **Confirmar início** → grava o evento, define o turno, ocupa a máquina.
4. Durante a produção o **peso final está travado**.
5. **Finalizar** apenas *libera* a pesagem final. **Não** finaliza.
6. **Confirmar finalização** exige a **quantidade produzida (bags)** — campo em branco,
   sem pré-preenchimento (vai para `ordens.bags_produzidos`). Peso final é **opcional**
   aqui (decisão de 05/08/2026): o operador anota na **folha impressa da ordem** e o
   **PCP digita na tela AGROTIS** — o lançamento exige todos os pesos (trigger).

Fechar a janela em qualquer etapa **não** muda o estado. `Cancelar início` descarta apontamentos
(com auditoria) e libera a máquina — usado quando o operador inicia a ordem errada. Se a ordem
já tem **testes de qualidade em processo**, o aviso diz quantos e eles são **apagados junto**
(decisão de 05/08/2026) — teste órfão em ordem "nunca produzida" seria corrupção de dado.
`Voltar para produção` desfaz um Finalizar clicado por engano: fecha a pesagem final e
descarta os pesos finais já digitados — a produção continuou, então serão pesados de novo
(decisão de 05/08/2026 — antes a única saída era o Cancelar início).

### Qualidade em 2 etapas + conferência (decisão de 05/08/2026)
O **checklist substituiu** o Aprovado/Reprovado + amostra. Campos, iguais nas duas etapas:
**qualidade geral do tratamento** (nota 1–5; a coluna no banco chama `recobrimento`, nome
histórico) · umidade do tratamento (OK/Fora do padrão) · desprendimento de pó (OK/Fora do
padrão) · observação. Em processo tem ainda a **origem da amostra (BOWL/BAG)**.
**Apenas informativos — nunca bloqueiam.**
- **Em processo**: com a ordem `Em produção`/`Parada`. Vários registros por ordem, com hora
  (histórico). Não muda status.
- **Final**: com a ordem `Finalizada`. Um registro por ordem → status `Qualidade apontada`.
  Aceita **até 3 fotos** (decisão de 07/08/2026), guardadas no bucket privado `qualidade` do
  Storage — a linha do teste só guarda o caminho. As imagens são reduzidas a 1600 px no
  navegador antes de subir: foto de tablet tem vários MB e travaria o envio na rede do galpão.
- **Ver os testes de uma ordem concluída**: a linha da tela Qualidade expande e mostra os
  testes em processo, o final e as fotos. Antes só o relatório `.xlsx` mostrava isso, e
  conferir uma reclamação exigia baixar a planilha inteira.
- **Conferência de estoque (Logística)**: para ordens finalizadas, a logística informa a
  **quantidade produzida que contou** — campo em branco, obrigatório, sem pré-preenchimento
  (contagem cega, decisão de 05/08/2026). A divergência compara com o **produzido** declarado
  pela produção (fallback: esperado). **É pré-requisito do AGROTIS** (trigger no banco).
- **Visão geral (tela Etapas)**: régua por ordem — Produção → Q. processo → Q. final →
  Conferência → AGROTIS.

### Encerramento (AGROTIS — tela própria)
Após a **qualidade final** e a **conferência de estoque**, o **PCP** lança a ordem no AGROTIS e
registra o **nº do lançamento** (obrigatório) → status `Apontada`, registro definitivo. Gancho
natural para integração futura. **Desde 14/10/2026 a conferência de estoque NÃO é mais pré-requisito**
(armazéns TSI Entrada/TSI Saída, §6d): basta a qualidade final e os pesos finais; a Logística confere
e endereça depois, tirando o produzido do TSI Saída.

---

## 3. Cálculos

### Tempos (por ordem)
```
bruto      = fim − início
paradas    = Σ (fim − início) de cada parada
líquido    = bruto − paradas
lead time  = fim − liberação/programação
disp. bruta        = líquido ÷ bruto                        (toda parada é perda)
disp. operacional  = líquido ÷ (bruto − paradas planejadas) (só perda real)
rendimento = toneladas ÷ líquido
planejado  = peso_t ÷ capacidade_th × 3600 (segundos)
```

**Motivos de parada têm tipo `Planejada` ou `Não planejada`.** Setup/troca de receita, limpeza,
refeição e manutenção preventiva são planejadas; quebra, falta de lote/químico/embalagem,
entupimento e queda de energia são não planejadas. Sem essa classificação o setup penalizaria a
disponibilidade como se fosse falha.

### Parada de MÁQUINA — o tempo que não pertence a ordem nenhuma
(12/09/2026, pedido do Arion: "não conseguimos mensurar o tempo que a máquina para por
aguardar semente".) Toda parada era de ordem — `ordem_paradas.ordem_id` é `not null` e
`registrar_parada` exige ordem `Em producao` —, então máquina ociosa não tinha onde
registrar nada e a hora perdida não existia. Tabela própria `maquina_paradas`
(migração `parada-de-maquina.sql`), **nunca** `ordem_paradas` afrouxada: afrouxar
contaminaria `v_ordem_tempos`, disponibilidade e OEE, todos ancorados na ordem por
`!inner`. **Parada de máquina não entra em `temposOrdem`, disponibilidade nem OEE** — é
outro eixo, máquina × dia, então não há dupla contagem.
- **Na Execução**, com a máquina livre e **nenhuma ordem `Pronto para produzir`**: botão
  **Aguardando semente** (um clique, motivo próprio semeado pela migração) e um
  **"outro motivo"** que abre o `ModalMotivoParada` — o mesmo seletor do detalhe da ordem,
  extraído para `src/componentes/ModalMotivoParada.tsx`. Com ordem pronta na fila o botão
  some: aí a semente está no galpão e o caminho é Iniciar. O cartão fica âmbar com o
  cronômetro, e o Painel TV mostra o mesmo.
- **Motivo separado do "Falta de lote de semente"** que já existia: aquele é parada NO MEIO
  da ordem (a semente acabou), este é ANTES dela (a semente não chegou).
- **Fecha sozinha** no `confirmar_inicio` da primeira ordem daquela máquina — exigir um
  "Encerrar" antes seria mais um toque para esquecer, e a parada esquecida correria por
  cima da produção. O botão Encerrar continua existindo.
- **Uma aberta por máquina**, por índice único parcial no banco, não por regra de tela.
- **Duração cortada no fim do dia de produção** (`duracaoParadaMaquinaS`): parada esquecida
  aberta no fim do expediente renderia a madrugada inteira e inflaria justamente o motivo
  que se quer medir. A tela avisa quando a parada é de um dia anterior.
- **Onde aparece**: coluna própria "Parado sem ordem" no relatório por dia (fora de
  planejada/não planejada, senão o total do dia deixa de bater com a soma das ordens);
  barra âmbar no Pareto, com a chave incluindo o contexto porque o mesmo motivo pode
  existir nos dois; e o cartão **Aproveitamento da máquina** (`aproveitamentoMaquina`),
  que é o indicador que faltava — a disponibilidade e o OEE medem a ORDEM, e um dia inteiro
  sem produzir saía com 100%. Aqui o denominador são as horas do turno
  (`horasDoDia` × `HORAS_TURNOS`, que saiu de `Programacao.tsx` para o domínio), e o resto
  do dia aparece como *parado sem ordem* (alguém nomeou) ou *ocioso* (ninguém nomeou).
- **Duas armadilhas do aproveitamento, achadas com dado real na conferência:** (1) a ordem
  não respeita a virada — a 141498 começou 03/09 às 20:34 e terminou 04/09 às 16:47, e a
  `v_ordem_tempos` joga as 20 h inteiras no `data_prog`, o que dava 28 h de produção num
  turno de 10 h; `sobreposicaoNoDiaS` reparte o intervalo pelas janelas de 07:30–03:00 que
  ele cruza, e o cartão soma a partir daí, não pelo dia programado (o vão das 03:00 às
  07:30 não pertence a dia nenhum e não é contado em lugar algum, de propósito). (2) O
  percentual **passa de 100% e isso é informação, não erro**: 03/09 sai com 153% e 175%
  porque o calendário marca só o 1º turno e a máquina rodou até a madrugada — ou é hora
  extra, ou a linha Turnos do plano semanal está desatualizada. Prender no teto de 100%
  apagava exatamente esse aviso. O ocioso continua com piso em zero, senão o dia não fecha.

**Realtime estava morto na Execução** (achado junto, 12/09/2026): a tela assina `ordens`,
`ordem_eventos`, `ordem_paradas` e `ordem_tanques`, e **nenhuma das quatro** estava na
publicação `supabase_realtime` (`lotes_semente` também não) — e, como o próprio
`realtime-completo.sql` documenta, uma tabela inválida derruba o canal INTEIRO, em
silêncio: Execução, Painel TV e Expedição só atualizavam ao voltar o foco da aba. A
migração `parada-de-maquina.sql` acrescenta as cinco mais a tabela nova. **Tabela nova que
alguma tela assine precisa entrar na publicação na mesma migração.**

### Ocupação (em horas, com setup — 13/09/2026)
```
horas_do_dia   = Σ das horas dos turnos que o dia roda (2 → 19,5 · 1 → 10 · 0 → 0)
horas_da_fila  = Σ (peso_t ÷ capacidade_th)  +  Σ setup(anterior, atual) ÷ 60
setup(anterior, atual) = 0 se não há anterior · setup_mesmo_min se receita igual · setup_troca_min se muda
ocupação = horas_da_fila ÷ horas_do_dia            (a fila NA ORDEM DA SEQUÊNCIA gravada)
```
Pedido do Arion: "hoje consideramos só a capacidade nominal; cada ordem diferente deve
considerar 20 min de setup, e 40 quando muda o tratamento, porque envolve limpeza". Com ~5
ordens/dia na TSI 1 isso é 6 a 13% de capacidade que a conta em toneladas prometia e não
existia. Toda a lógica de `src/dominio/programacao.ts` passou para horas: `resumoHorasFila`
(produção, setup, trocas, horas), `melhorSlot`/`autoProgramar` ("cabe" = a ordem entra NO
FIM da fila e paga o setup contra a última), `rebalancearDia` (custo de cada movida é o que
ela vale no destino), `reprogramarCascata` (a "anterior" acompanha a fila; a iniciada do dia
é a primeira anterior), `checklistDoDia` (percentual em horas; a mensagem diz "X h em Y h,
sendo N min de setup"). Alerta >85% (âmbar) e >100% (vermelho, com opção de rebalancear); dia
de 0 turnos com ordem programada é **bloqueio**; máquina com t/h zero é bloqueio próprio, não
"Infinity%". A célula da semana mostra "% · t · h", o título do dia "X t · Y h de Z h · P%
(N min de setup)" e o tooltip conta ordens/trocas/setup.
- **Onde o setup NÃO entra** (decisão do Arion): `tempoPlanejadoS`, `v_ordem_tempos.planejado_s`,
  OEE/performance e o cartão Aproveitamento — o setup real já é apontado como parada
  Planejada ("Setup / troca de receita", "Limpeza de maquina"); somá-lo ao planejado contaria
  duas vezes e inflaria a performance. Execução e Painel TV mostram só a linha informativa
  "+ setup previsto N min" (`setupPrevistoDaOrdem`: a ordem de maior seq abaixo, no mesmo dia
  e máquina), sem somar à barra nem ao "estourou".
- **Tela e domínio ordenam a fila IGUAL**: seq, e no empate o número da ordem
  (`OrdemProgramavel.numero`, `filaDa`). Ordem criada já com máquina e dia nasce com seq
  nulo; se cada lado desempatasse de um jeito, a célula mostraria um setup e o checklist
  outro. Pelo mesmo motivo "Programar automaticamente" renumera a célula inteira (fila atual
  + novas no fim), como o Encaixar já fazia — "maior seq + 1" punha a nova na frente das
  sem seq, e o setup gravado não era o precificado.
- **A ordem iniciada entra na carga** (`iniciada: true`, nunca candidata a mover): antes só
  as mexíveis iam para checklist/Encaixar/Rebalancear, e a Em produção sumia da conta —
  horas livres que a máquina não tinha. Iniciada não conta como "lote não baixado".
- **Cartão "Programado por tratamento"** (mesmo pedido): toneladas, bags e ordens por
  tratamento na semana à vista ou só no dia selecionado (`toneladasPorTratamento`); só ordens
  com máquina e dia, Apontada fora (já virou estoque) — por isso o total pode não bater com a
  soma das células quando há Apontada na semana.

### Reprogramação em cascata
Empurra para a frente o que não foi feito, a partir de um dia escolhido. Duas regras valem mais
que compactar bem (decisão de 06/08/2026):
- **Nada anda para trás** — uma ordem só entra na fila no dia dela ou depois; a cascata nunca
  puxa ordem da semana que vem para amanhã só porque sobrou espaço.
- **A fila não fura** — quando uma ordem não cabe no dia, as seguintes esperam junto; não se
  procura uma menor para preencher o buraco. Sequência é compromisso, não jogo de encaixe.

Ordem já iniciada não se move e continua ocupando capacidade e numeração do dia dela; dia sem
turno não recebe nada e devolve o que tinha para a fila. Ordem maior que um dia inteiro é
alocada mesmo assim, sinalizada — senão travaria a cascata para sempre. **Sempre com prévia
antes de gravar**: mexe em dezenas de ordens de uma vez.

### Histórico de reprogramação
Mudar o dia de uma ordem **não apaga de onde ela veio** (decisão de 06/08/2026 — antes
apagava). `ordens.data_prog_original` guarda o primeiro dia programado e nunca muda;
`reprogramacoes` conta quantas vezes o dia mudou; a tabela `ordem_reprogramacoes` registra
cada movimento (de/para dia, de/para máquina, quem e quando), inclusive as mudanças que são só
de máquina. Tudo por gatilho no banco — não dá para reprogramar por fora e escapar do
registro. Aparece no relatório de ordens (colunas *Dia original* e *Reprogramada*) e na marca
`↷n` ao lado do número da ordem.

### Balanço de demanda (por cultivar + tratamento + embalagem)
```
saldo = pedidos_APROVADOS − estoque_PA − ordens_abertas
```
- `ordens_abertas` = todas com status ≠ `Apontada` **e não marcadas `fora_balanco`** (ordem
  apontada sai do balanço e reaparece no estoque do próximo upload).
- **Ordem "fora do estoque"** (`ordens.fora_balanco`, decisão de 24/08/2026): produção que
  não vira estoque vendável — ex.: bags BG5M pra reensaque na **sacaria**. Sai do balanço e
  da conta de produção futura da Expedição; baixa do lote, execução, tempos e qualidade
  seguem normais. Marcável no formulário da ordem e alternável **em qualquer status exceto
  `Apontada`** (botão "sem estoque"/"volta ao estoque" na tela Ordens, ação de
  `ordens/editar`; tag roxa "sem estoque" na lista). Os gatilhos de imutabilidade e de
  coluna-por-ação ficaram intactos de propósito: a coluna fora das listas deles já dá
  exatamente esse comportamento (migração `ordem-fora-do-estoque.sql`).
- Avisos **fortes, nunca bloqueantes** (decisão do PCP): sem pedido de venda · estoque já cobre ·
  já planejado · excede o saldo · **estoque parado** (mesmo cultivar+tratamento em embalagem sem pedido).
- **Pedido aguardando aprovação é programável** (12/09/2026, pedido do Arion: "só consigo
  programar o que tem FALTA; o saldo com pedido aguardando não tem botão"). O pendente
  continua **fora do `saldo`** (não vira falta nem alarme), mas o alvo do botão Programar é
  `bagsProgramaveis = max(0, saldo + pendente)` — o firme que falta mais o pendente que
  estoque e ordens não cobrem (uma sobra do firme abate o pendente antes). A parcela
  pendente aparece como "+N aguardando" ao lado da situação, no popover ("faltam X do
  aprovado e mais N aguardando"), no placar "Aguardando aprovação" e no chip de filtro (por
  valor, não por situação: linha com falta firme E pendente também entra). Situação nova
  **`aguardando`** só quando não há pedido firme, estoque nem ordem — antes essa linha saía
  "coberto", em verde, o que era falso. Cooperado pendente entra no atalho do popover
  quando o alvo inclui pendente.
- **"Vai sobrar" e "sem pedido" descontam o aguardando, e não se sobrepõem** (02/10/2026,
  achado do Arion: "a contagem no card vai sobrar e sem pedido parece que está calculando
  errado"). Dois defeitos em `resumoBalanco`/`situacaoDemanda` (`src/dominio/balanco.ts`):
  (1) o chip "Vai sobrar" contava toda linha com `saldo < 0` — incluindo as sem pedido —,
  mas o filtro do chip mostra só a situação `sobra`: 39 no chip, 10 na lista, e o mesmo bag
  entrava nos dois totais ("de propósito", dizia o comentário antigo — confundia); (2) a
  sobra era `-saldo`, só contra o APROVADO, então estoque reservado a pedido aguardando
  aprovação virava "sem pedido"/"vai sobrar" (761 I2X · V&P: 54 em estoque e 30 aguardando
  saía com 54 sem pedido; O820 IPRO · DER + LMT: 26 aprovado, 34 aguardando, 37 em estoque
  saía com 11 vai sobrar). Agora `bagsSobrando = max(0, −(saldo + pendente))` — o que nem o
  aprovado nem o aguardando levam —; sem aprovado com tudo coberto pelo aguardando vira
  `aguardando`; com aprovado e o aguardando absorvendo o excesso vira `coberto`; e o resumo
  separa por situação (`sobra` soma em "vai sobrar", `sem-pedido` em "sem pedido"), o mesmo
  critério do filtro, então o número do chip é o número de linhas ao clicar. O `saldo` e a
  falta não mudaram (o pendente continua sem gerar falta). No dia: vai sobrar 39 → 5 combos
  (433 → 37 bg), sem pedido 29 → 14 (301 → 102 bg).
- Pedido de venda com código de tratamento **sem receita cadastrada** entra no balanço (a demanda
  existe), mas **não permite criar ordem** — a combinação é marcada "receita não cadastrada".
- **VENDA MULTIPLICADOR destacada, igual VENDA COOPERADO** (20/09/2026, pedido do Arion: "o
  tipo de venda cooperado fica destacado, temos que destacar também o tipo de venda
  multiplicador"). Mesmo desenho ponta a ponta do `pedido-cooperado.sql`
  (migração `pedido-multiplicador.sql`, aplicada): coluna `pedidos_venda.multiplicador`
  (mesma regra por "inclui" na coluna L `Tipo Venda` — `normaliza(...).includes('MULTIPLICADOR')`,
  case/acento não importam), `v_balanco_demanda` ganha `pedido_multiplicador`/
  `pedido_multiplicador_pendente` no FIM do select (`create or replace view` só aceita
  coluna nova ali) — **reaplicar `security_invoker = true` depois de recriar a view é
  obrigatório** (é a mesma view do incidente de 12/09/2026). O importador
  (`converterPedidos`) separa cooperado e multiplicador da mesma combinação em linhas
  PRÓPRIAS na chave de agregação (`cooperado ? 'C' : 'N'` mais `multiplicador ? 'M' :
  'X'`) — sem isso, uma linha cooperado e uma multiplicador do mesmo cultivar+tratamento+
  embalagem se fundiriam numa só e uma das marcações se perderia. `importarPedidos`
  grava com a mesma rede de segurança do cooperado: se a coluna `multiplicador` ainda
  não existir no banco (janela entre publicar o front e rodar a migração), tenta de novo
  sem ela em vez de travar a carga do dia inteira. Na tela de Ordens, o painel Demanda ×
  Estoque × Planejado mostra "N mult." em azul (`text-sky-600`) do lado do "N coop."
  (âmbar) já existente, nas colunas #Pedido e #Aguardando — mesmo texto de tooltip,
  cor diferente pra distinguir os dois de relance.
  **Regressão da própria migração, corrigida no mesmo dia** (achado do Arion: "muito
  material apontado está entrando como programado" — caso real O790 IPRO · V&P + RF +
  Lli, `ordens_abertas` contando 54 que já eram estoque). A migração acima recriou o
  CTE `abe` copiando SÓ de `pedido-cooperado.sql` (24/08) — sem notar que DUAS
  migrações POSTERIORES já tinham corrigido esse mesmo CTE: `ordem-fora-do-estoque.sql`
  (`and not o.fora_balanco`) e `exclusao-vira-status.sql` (`status not in
  ('Apontada','Excluida')`). `create or replace view` reescreve a definição INTEIRA —
  recriar a partir da migração "mais parecida" em vez da MAIS RECENTE reverte
  silenciosamente qualquer correção no meio do caminho. Corrigido por
  `balanco-demanda-corrige-regressao.sql` (aplicada), que restaura o filtro completo
  (`status not in ('Apontada','Excluida') and not o.fora_balanco`) mantendo as colunas
  de multiplicador. **Regra pra próxima vez**: antes de `create or replace view` numa
  view já existente, `grep -rl nome_da_view supabase/` e usar a versão do arquivo com a
  data MAIS RECENTE como base — nunca a do arquivo tematicamente mais parecido.

---

## 4. Integrações (hoje upload, amanhã API)

### Pedidos de venda — SimpleAgro, relatório "Pedidos Analítico Resumido"
`https://sementesveneza.painel.simpleagro.com.br:3333/sales/relatorios/pedidos-analitico-resumido`

Regras de conversão (validadas contra arquivo real de 1.196 linhas):
- **Coluna `Status Pedido`** (E no arquivo de referência; a letra varia por export, o importador
  acha pelo nome): só pedido firme — `Aprovado` ou `Integrado` (aprovado já sincronizado no ERP).
  Decisão do PCP em 05/08/2026; no arquivo de referência só existe `Integrado`.
- **Coluna H `Status Financeiro`**: `Aprovado` entra no balanço; `Não Aprovado` é importado como
  *aguardando aprovação* (visível, fora do cálculo).
- **Coluna BW `Saldo a Faturar`** = quantidade em bags (já líquida do faturado).
- **Coluna AT `Tratamento`** = código da receita. `SEM TSI` → **excluir** (não gera trabalho de TSI).
- **Coluna AU `Embalagem`**: BB5M→BG5M, BMB→MEIOBAG.
- **Coluna AL `Produto`** vem duplicado ("761 I2X - 761 I2X") → usar o trecho antes do " - ".
- **Coluna BO `QTD Faturada - Devolvida`** = quanto já foi faturado, líquido de devolução,
  na MESMA unidade de `Saldo a Faturar` (21/09/2026 — ver §6, "Coluna #Faturado"). NUNCA
  usar coluna com sufixo "SC" (sacas, outra unidade — ~25× maior no arquivo real).
- Saldo ≤ 0 → excluir **da demanda**, mas não do faturado: linha com saldo zerado/negativo
  e faturado > 0 ainda entra, só que com bags=0 (produto 100% entregue continua tendo
  faturado pra mostrar). Agregar por combinação somando BW (bags) e BO (faturado) juntos.
- **Resultado esperado do arquivo de referência**: 1.018 bags aprovados, 4.674 aguardando,
  247 combinações, 22 códigos sem receita cadastrada, 98 bags já faturados (294 linhas
  contando as só-faturado).

### Estoque e lotes — SimpleAgro, tela "Saldos"
`https://sementesveneza.painel.simpleagro.com.br:3333/work/saldos` (escolher safra → Ir → Exportar)

Colunas: C cultivar · F lote · G lote tratamento · H PMS · K saldo (bags) · A nome do produto (embalagem no fim).
- **Cultivar truncado na origem**: em alguns produtos a coluna CULTIVAR perde o começo do nome
  (`O700 I2X` quando o nome do produto diz `SS NEO700 I2X BB5M`) — e os pedidos usam o nome
  completo, então o balanço nunca casaria. Regra validada na carga de 28/07 (126 linhas, 2
  cultivares, 0 falso positivo): quando o miolo do nome do produto TERMINA com a coluna, o
  miolo vence. A prévia mostra cada correção.
**Um arquivo, dois destinos:**
- linhas **com embalagem** + tratamento `SEM TSI` → **lotes de semente** (peso/bag = PMS × fator),
  agregando o mesmo lote em vários endereços;
- linhas **com embalagem** + tratamento real → **estoque PA** (para o balanço);
- **PRE-LOTE / granel (sem embalagem)** → ignorar (matéria-prima em kg).
- Saldo negativo → ignorar e **reportar** (o arquivo de referência tem 4 casos, −27 bags).
- **Resultado esperado**: 753 lotes · 16.865 bags · 0 estoque PA tratado.

**A coluna PMS do export do SAP não é confiável — "Peso Bruto" é a rede** (12/09/2026).
O `SAP.xlsx` (o "Saldo do SAP" da aba Ordens, e o mesmo arquivo do Mapa e do Inventário)
manda a coluna `PMS (g)` em **formatos misturados na mesma planilha**: texto ("205.0"),
número, **célula formatada como DATA** e vazia. O leitor de xlsx devolve a data como
`Date`, e `parseFloat` disso era `NaN` → PMS 0 → **peso do bag zero**, e com ele tempo
planejado, ocupação, químico e ensaque da ordem (achado do Arion: 6 lotes com saldo sem
peso na carga de 10/09, ordens P73 e P77 com 0 t). Duas defesas, ambas em cima do próprio
arquivo: (1) `numPms` desfaz a conversão de data — o serial do Excel **é** o PMS
(19/07/1900 = dia 201 = PMS 201,0, conferido contra o lote-base em texto no mesmo
arquivo); data de verdade daria serial de 5 dígitos e cai na trava dos 1.000 g. (2)
`converterSaldoSap` (e `converterMapaSap`) caem em **`Peso Bruto` ÷ fator da embalagem**
quando o PMS continua ilegível — inclui o número fora de escala (1208880 com Peso Bruto
604,44 = PMS 120,888), que a trava zera de propósito. **PMS legível sempre manda**; a
coluna Peso Bruto bate com PMS × fator em 100% das 1.137 linhas do export de 10/09 que
têm as duas. O resumo ganhou `pmsRecuperado` e a prévia da importação diz quantos lotes
vieram por essa rede (vale pedir o acerto da coluna no SAP) — o aviso vermelho de
`semPms` agora só sobra pra quem não tem **nem** PMS **nem** Peso Bruto. Correção dos 6
lotes já gravados: `supabase/lotes-pms-do-peso-bruto.sql` (aplicada).
**"640 I2X" = "O640 I2X" = "NEO640 I2X" — toda grafia do 640 é o mesmo cultivar** (14/10/2026,
pedido do Arion: "padronize, o 640 I2X, NEO 640, tudo que houver 640 é o mesmo cultivar e devem
aparecer para seleção na ordem de produção"). O SAP passou a exportar a coluna CULTIVAR como
"O640 I2X" (truncada, como o "O700 I2X" = NEO700 de 20/08) e os pedidos, as ordens e o mapa
usam "640 I2X": os 7 lotes com saldo entraram como "O640 I2X", o "Programar pela demanda" (que
casa lote × cultivar por texto, `lotesDoCultivar`) não mostrava lote nenhum pro 640, e o balanço
abria duas linhas (uma com o pedido, outra com o estoque). **Nome canônico = o dos pedidos**:
`CULTIVAR_DEPARA` ganhou `O640 I2X`/`NEO640 I2X` → `640 I2X`, e `normalizaCultivar` passou a
colar o prefixo ao número ("NEO 750 IPRO" → "NEO750 IPRO", grafia à mão do mapa). Pra CASAR
(não pra gravar) existe `chaveCultivar`/`mesmoCultivar` (`simpleagro.ts`, testadas): número +
sufixo sem o prefixo de marca e sem espaço — "640 I2X", "O640 I2X", "NEO640 I2X" e "NEO 640
I2X" são iguais, "NEO680 IPRO" = "680 IPRO"; sufixo diferente ("O720 I2" × "O720 I2X",
"NEO821" × "NEO821 I2X") continua diferente. Usada no `lotesDoCultivar` do Programar pela
demanda e na análise de demanda do formulário da ordem (linha do balanço e ordens abertas do
mesmo cultivar); o formulário Nova ordem lista todos os lotes com busca por texto e não
precisou mudar. Migração `cultivar-640-padroniza.sql` (aplicada): 7 lotes com saldo e 20 linhas
de estoque PA "O640 I2X" → "640 I2X", e as grafias à mão do mapa e do inventário ABERTO
("NEO 750 IPRO", "NEO 821 I2X"/"NEO821" → "NEO821 I2X", "O720 i2x"/"O720 I2" → "O720 I2X",
"O790" → "O790 IPRO", "76KA72 CE- STINE 76KA72" → "76KA72"); inventário fechado é registro (o
gatilho barra) e ficou como estava — só exibe o nome. A `v_balanco_demanda` agrupa pelo texto
gravado, então a padronização precisa valer NO BANCO: o de-para do importador cuida dos
próximos uploads, a migração do que já estava.
**Upload do SAP sem PMS não apaga mais o peso que o lote já tinha** (14/10/2026, achado do
Arion: "o lote final CB024 está sem o peso"). O MS19K05B3CB024 (71KA72, 15 bg) entrou em 12/10
com PMS 118 — a ordem FAZENDA VENEZA01 foi pro mapa com 590 kg/bag — e o upload de 13/10 trouxe
a coluna PMS vazia e sem Peso Bruto pra ele: `importar_lotes_semente` fazia `pms = excluded.pms`
no conflito e **sobrescreveu o peso bom por vazio** (ordem a 0 t, ficha a 0 kg). Mais 11 lotes
com saldo perderam o peso assim, inclusive os NEO751 CE 26B65C0162/0163 que eram manuais com
770/950 kg (o "SAP assume o lote avulso" de 12/10 passava o peso digitado por cima). Migração
`lotes-peso-nao-some-no-upload.sql` (aplicada; base: definição viva): no conflito, `pms =
coalesce(nullif(excluded.pms, 0), lotes_semente.pms)` e o peso só troca quando vem > 0 — SAP
com valor continua mandando, vazio mantém; lote NOVO sem PMS continua nascendo sem peso (a
prévia do upload já avisa `semPms`). A migração devolveu o peso de 9 lotes pelo que o **mapa**
ainda guardava (a combinação tratada copia pms/peso do lote no dia do apontamento; a branca com
peso dá pms = peso ÷ fator): CB024 118/590, 0162 154/770, 0163 190/950, 0167 191/955, CB189
144,8/724, 26B95C0001 126,4/632, 61526763P1128/P1133/P2122 161,8/809 · 161,2/806 · 201/1005;
ficaram sem fonte 26B65C0168, 6152676391123 e SV0022036062020-1-1. **Cadastros ▸ Lotes ganhou
"corrigir peso"** (`LinhaLote`, ação de quem edita cadastros): célula "sem peso" em vermelho,
linha inline com PMS + embalagem do lote (BG5M ×5 · MEIOBAG ×2,5 · SC200MS ×0,2) e o peso
calculado, grava por `atualizarPesoLote` (update direto em `lotes_semente`, mesma policy do
upload). Teste no banco (desfeito): restauro → upload com o lote sem PMS mantém 118/590 →
upload com 120/600 troca → lote novo sem PMS nasce 0.
**SC200MS entra como lote de semente branca, contado em SACOS** (09/10/2026, pedido do Arion:
"os lotes do cultivar 799 e 751 não estão aparecendo para montagem de ordem de produção"). O
SAP traz o NEO799 I2X também em **SC200MS** (saco de 200 mil sementes; lote 26B98C0007, 75
sacos, PMS 140,2, CULTIVAR vazio — sai da descrição) e o importador só conhecia BB5M/BMB: a
linha caía em `granel`. `EMBALAGEM_SO_LOTE_BRANCO` (`sap.ts`, fator 0,2) vale **só para a branca
do `converterSaldoSap`** — fora do `EMBALAGEM_DEPARA` de propósito, senão viraria embalagem de
pedido, estoque PA, mapa e inventário, onde o app não tem SC200MS; tratado em SC200MS continua
granel. Decisão dele entre "converter em 3 bags de 5M" e "75 sacos de 28 kg": **75 sacos de 28
kg**, como o BMB entra em meio-bags — a baixa da ordem é por peso; a lista de lotes do
"Programar" passou a mostrar o kg da unidade ("75 disp. · 28 kg") porque o campo de bags da
ordem aceita até 75. Peso do saco com 2 casas (`pesoDoBag`: inteiro só com fator ≥ 1 — 28,04
arredondado a 28 erraria a baixa em até 1,8%). **O 751 não existe no SAP** (nenhuma linha
NEO751 CE em 22 exports, de 14/09 a 08/10, em nenhum depósito): os 2 lotes do Mapa
(26B65C0162, 4 bg, 770 kg; 26B65C0163, 5 bg, 950 kg — lançados à mão em 07/10) viraram **lote
manual** (`origem_manual`, o upload não zera) com PMS = peso ÷ 5. `supabase/lotes-799-751.sql`
(aplicado) também antecipou o 26B98C0007 (não manual: o próximo upload, já com o código novo,
cuida dele — subir o SAP numa aba velha, sem F5, zeraria esse lote).
**Sub-lote sem saldo não entra**: o SAP desdobra o lote em `-1`, `-2`, `-3`, e o
importador pula linha com Qtd em Estoque 0 — é por isso que só o sufixo com bags existe
em `lotes_semente` (o `-1` "sumido" não é bug).
**CULTIVAR vazio no SAP → sai da descrição do item** (27/09/2026, achado do Arion: "o 640 I2X
não aparece para fazer ordem de produção"). Desde 11/09 o SAP exporta alguns itens com a
coluna CULTIVAR vazia — "SS 640 I2X BB5M (R)", "SS NEO680 IPRO BMB TSI (R)", "SS NEO700 I2X
BB5M TSI (R)", "SS CG7191 I2X BB5M (R)", "SS NEO799 I2X SC200MS (R)" — e os três conversores
desse arquivo (`converterSaldoSap`, `converterLotesMapa`, `converterEstoqueInventario`) só
liam a coluna: o lote entrava com cultivar em branco e sumia da seleção de lote do cultivar
dele (o 640 I2X ficou assim de 11/09 a 25/09; o export de 26/09 voltou a trazer a coluna).
`cultivarDaLinhaSap`/`cultivarDaDescricaoSap` (`sap.ts`): a coluna preenchida SEMPRE manda;
vazia, a descrição "SS <cultivar> <embalagem> [TSI] [(R)]" perde o parêntese, o TSI e o código
de embalagem do fim e o "SS" do começo. Conferido em 23.787 linhas de todos os exports com as
duas colunas: mesma resposta em todas as reais (a única diferença é O700 × NEO700, que
`normalizaCultivar` já trata). A prévia do saldo do SAP em Ordens avisa quantas linhas vieram
assim (`resumo.cultivarDaDescricao`) — vale pedir o acerto do cadastro do item no SAP.
Junto: (1) **`listarLotes` e `listarLotesMapa` paginados** — o PostgREST devolve no máximo
1.000 linhas e corta em silêncio, e `limit(10000)` não passa do teto do servidor: com 1.019
lotes, os 19 últimos por número (O790, NEO802, NEO791, O820, NEO680) sumiam de toda seleção de
lote; o Mapa estava com 980 combinações com saldo. (2) A tela de Ordens **recarrega os lotes**
no `recarregar` (tempo real de `lotes_semente` e depois de importar) — eram lidos só ao abrir,
e a seleção de lote seguia com a lista velha até um F5. (3) **O Mapa não recebe o upload do
SAP desde 28/08** (última substituição em massa da branca: 515 lotes naquele dia; depois só
entradas manuais, com cultivar digitado errado em 20 lotes). Sincronizar tudo em 27/09
traria +60 lotes, apagaria 196 (194 com endereço, 13 em carga montada aberta) e mudaria 126
saldos — **decisão do Arion: só os lotes do 640 I2X** (`supabase/mapa-lotes-640-i2x.sql`,
aplicado: +7 lotes, 2 "NEO640 I2X" corrigidos, SV001302656300 → SV0013026563000 com o
endereço; conferido 10 lotes · 72 bg = SAP). O resto do Mapa segue como estava; a
sincronização geral continua pendente de decisão.

### Montagem carga vs lotes — SimpleAgro (24/09/2026)
`relatorio-montagem-carga-vs-lotes.xlsx`, subido no "Carregar planilha" da tela Ordens. Vira o
**A carregar** do Estoque futuro (regras completas na nota "A carregar", §2/§6 Ordens):
**Qtd Agendada uma vez por item** (a coluna se repete em cada linha de lote), nunca a soma da
`Quantidade Lote`; fora os status Faturado Fiscal, Faturado Transporte e Finalizado; colunas
pelo nome.

### Planilha do Google "Produção 2026" — leitura direta do navegador (18/09/2026)
Primeira origem que o app lê **sem upload e sem servidor no meio**: o Google manda cabeçalhos
CORS no export de planilha pública, então a tela busca o CSV direto. Duas requisições, as duas
medidas em produção: (1) `export?format=csv&range=A1:CZ12` (~3 KB) só pro cabeçalho, que dá o
mapa **nome da coluna → letra**; (2) `gviz/tq?tq=select <letras> where <lote> is not null`
(~89 KB) pros dados. O CSV inteiro tem 971 KB — peso demais pro tablet do galpão —, e o gviz
sozinho não serve pro passo 1 porque come as linhas do topo e desalinha o cabeçalho. Filtrar o
saldo no servidor economizaria 2 KB em 89 e obrigaria a buscar de novo pra conferir lote
zerado: não vale, a tela esconde o zerado por conta própria. Se um dia a planilha deixar de ser
pública, o caminho é uma Edge Function de proxy — a rede está isolada em
`src/dados/planilhaEnderecamento.ts` justamente por isso.

### SAP Business One — Service Layer: **laboratório no app, integração de produção pendente** 🟡
A integração de produção (job que alimenta o app) **ainda não existe** — os dados seguem
vindo do upload das planilhas da SimpleAgro. O que existe desde 09/08/2026 é a aba
**"SAP (teste)"** (Edge Function `sap-teste`), um laboratório de LEITURA em homologação
visível só para o Arion (`src/telas/SapTeste.tsx`, gate por e-mail em `src/App.tsx` +
`src/lib/sapTeste.ts`). O diagnóstico de 09/08/2026 destravou o caminho técnico:

- **Basic Auth por requisição funciona** em produção (`SBOVENPRD`) — dispensa o fluxo
  Login+sessão, que está quebrado no ambiente hospedado (a sessão emitida não é reconhecida
  por nenhum nó). Se reimplementar, usar Basic Auth, não Login+sessão.
- **Mapeamento de campos confirmado com dado real**: PMS em `U_AGRT_PMS` (×5 = peso do bag,
  confirmado 176,40 × 5 = 882), tratamento em `U_LoteTSI` (texto livre — normalizar),
  item tratado tem sufixo `TSI` no `ItemName`, saldo total por item em
  `Items.QuantityOnStock` (55 insumos/defensivos listados).
- **Homologação tem endpoint próprio de Service Layer** (descoberto 09/08/2026):
  `https://sap-sementesvenezahom-sl.skyinone.net:50000/b1s/v1` — o SL de produção não a
  atende (HANAs separados). Lá o pipeline completo foi validado: criar e executar a
  consulta `TSI_SALDOS` devolveu **saldo por lote real** (PMS, tratamento, safra, bags por
  depósito). **Desenvolver sempre contra a homolog.**
- **Em produção só falta** replicar a autorização de `SQLQueries` (`code -6006`, assunto
  "Service Layer SQL Query" das Autorizações Gerais — mesma config que a homolog já tem)
  para liberar o saldo por lote de semente lá.

Ver `docs/integracao-sap.md` para o histórico completo. Reimplementar no app só com pedido
explícito do Arion — e sempre somente leitura em produção.

Ambiente **B1 sobre HANA**, hospedado pela Agrotis/AutoSky:

| Item | Valor |
|---|---|
| Endpoint | `https://sap-sementesveneza-sl.skyinone.net:50000/b1s/v1` |
| Base de **homologação** | `SBOVENHOM` |
| Base de **produção** | `SBOVENPRD` |
| Credenciais | usuário/senha fornecidos por e-mail — **nunca comitar** (ver §4.1) |
| Certificado | provavelmente autoassinado (navegador exige "Avançado → Continuar") |

**Regra de trabalho, se um dia voltar:** desenvolver e testar **sempre contra `SBOVENHOM`**.
`SBOVENPRD` só no job final e **somente leitura** — nenhum POST/PATCH/DELETE em produção.

### Recebimento de sementes — mesmo banco, login único, pré-lote no mapa (15/12/2026)

O sistema de recebimento de sementes (repositório `arionveneza/Recebimento`, JavaScript
puro, publicado no Worker `recebimento`, endereço `sistemas.veneza.app.br`) mora **neste
mesmo banco**, nos schemas `recebimento` e `recebimento_app` (script
`banco/008-recebimento-no-banco-do-tsi.sql` de lá, que não mexeu em nada do `tsi`).
- **Login único:** o mesmo `auth.users`. O acesso ao TSI continua sendo `tsi.usuarios`; o do
  Recebimento é `recebimento.usuario`. A página de entrada (`sistemas.veneza.app.br`) mostra
  um cartão por sistema e abre o TSI já logado, passando uma sessão própria no endereço
  (`#access_token=…&refresh_token=…`), que o supabase-js daqui lê sozinho
  (`detectSessionInUrl`). Não mudar esse comportamento do cliente sem combinar com o
  Recebimento.
- **Pré-lote no mapa** (`supabase/pre-lote-do-recebimento.sql`, decisões do Arion): quando a
  ordem de retirada do Recebimento é concluída, o pré-lote (`PL-0003`, nome da Agrotis) entra
  em `lotes_mapa` com `tratamento = 'PRÉ-LOTE'` (`PRE_LOTE` em
  `src/dominio/importacao/mapa.ts`), embalagem `BAGPL` (1.000 kg fixo, escondida de
  `listarEmbalagens`), sem endereço ("Sem localização"). Só o Recebimento cria a linha (gatilho
  `tg_pre_lote_so_pelo_recebimento` exige `tsi.pre_lote_do_recebimento = '1'`).
  - Não é branca nem tratada: **fora** do resumo do estoque vivo (total próprio), da montagem de
    carga (gatilho em `carga_montada_produtos`), do inventário (gatilho em `inventario_itens`;
    `inserir_mapa_no_inventario`, `substituir_armazem_pelo_inventario` e
    `esvaziar_armazem_mapa` não o tocam) e dos totais de baixas (total próprio).
  - A Logística endereça e dá baixa com o Excluir de sempre (motivo "Enviado para
    beneficiamento"). Etiqueta roxa "pré-lote" no mapa.
  - **Nunca** guardar pré-lote como `SEM TSI`: o upload do SAP apaga toda branca fora da
    planilha. E o pré-lote fica fora de toda função que corta `-\d+` do lote (inventário,
    "Novo lote"), senão `PL-0003` vira `PL`.
  - Função nova que some estoque do mapa tem de tirar `tratamento = 'PRÉ-LOTE'`.
- Os perfis do Recebimento leem o mapa (só leitura) por uma função `security definer` do
  schema `recebimento`, não pelas políticas daqui.

---

### 4.1 Segredos — regra dura
Credenciais **nunca** entram no repositório, no CLAUDE.md, em prints ou em chat. Sempre:
- desenvolvimento local → `.env.local` (já no `.gitignore`)
- job de sincronização → **Supabase Secrets** / variáveis de ambiente do servidor
- rotação: se um segredo aparecer em qualquer lugar versionado, trocar imediatamente com a Agrotis.

```
# .env.local (exemplo — preencher com os valores reais)
SAP_SL_URL=https://sap-sementesveneza-sl.skyinone.net:50000/b1s/v1
SAP_COMPANY_DB=SBOVENHOM
SAP_USER=
SAP_PASSWORD=
```

## 5. Perfis e permissões

| Perfil | Telas | Ações exclusivas |
|---|---|---|
| **PCP** | Ordens, Programação, Lotes, Execução, Qualidade, Indicadores, Cadastros | criar/editar/excluir ordem, priorizar, programar, apontar AGROTIS |
| **Logística** | Programação, Lotes, Indicadores | baixar/estornar lote |
| **Produção** | Programação, Execução, Indicadores | iniciar/parar/retomar/finalizar, pesos de tanque |
| **Qualidade** | Execução, Qualidade, Indicadores | apontar qualidade visual e amostra |
| **Gestor** | todas | todas |
| **Balança** | Veículos, Mapa (ver), **Pesagem** | chamar motorista, checklist de veículo, **registrar pesagem** (etapas 1 e 2) |

Recurso `enderecamento` (18/09/2026): só `ver` — **PCP, Logística e Gestor**. A tela
só lê uma planilha de fora; não existe ação de escrita, e por isso também não existe migração
SQL (a `tem_acao` do banco só serve a policy de tabela, e aqui não há tabela).

Recurso `pesagem` (14/09/2026): `ver` (Balança, PCP, Logística, Direção, Gestor) ·
`registrar` (**só Balança**, e Gestor) · `administrar` (tipos de veículo, tolerâncias, correção
de bruto — **só Gestor**). Decisão do Arion: "só Balança registra; Gestor administra".

Recurso `gerencial` (07/10/2026): `ver` (PCP, Direção, Gestor) · `editar` (lançar o
carregamento do dia — **PCP** e Gestor). Decisão do Arion: "quem preenche tudo é o PCP".

No protótipo os perfis são fixos no código. **No sistema real**: Supabase Auth com usuários
nominais (apontamento registra a pessoa, não o perfil) e uma **tela de administração** onde o gestor
define quais telas/ações cada perfil acessa. RLS no banco espelhando a matriz.

---

## 6. Telas (ver protótipo)

1. **Ordens** — inclusão por digitação e importação (Excel), filtros (busca livre, dia, status, máquina,
   cultivar, tratamento, lote), agrupamento dia→máquina com subtotais, coluna Seq, painel
   Demanda × Estoque × Planejado, upload diário, atalhos para a SimpleAgro, impressão e export .xlsx.
2. **Programação & Ocupação** — plano semanal navegável (máquina × dia, % ocupação, linha de
   **turnos do dia**), quadro do dia com 1 célula por máquina, arrastar-e-soltar (sobre outra
   ordem para posicionar na sequência; sobre uma célula da semana para trocar de dia/máquina;
   sobre o pool para desprogramar), botão **mover** com selects para tablet — arrastar não
   funciona em tela de toque —, ▲▼, **Programar automaticamente** (urgentes → lote baixado →
   agrupa cultivar+tratamento), **Encaixar**, **Rebalancear**, **Otimizar sequência**,
   **Reprogramar cascata**, **Checklist do dia**.
   A fila é exibida **só pela sequência gravada** — urgência é etiqueta, não reordena sozinha,
   senão arrastar uma ordem normal para o topo parecia não funcionar. Cartão **Programado por
   tratamento** (semana/dia) e ocupação **em horas com setup** (§3) desde 13/09/2026.
   **Faixa "Prioridades do dia"** (16/09/2026, pedido do Arion: "várias urgentes, e a produção
   não consegue priorizar entre elas"): acima da fila de cada máquina no quadro do dia, uma
   lista curta e ORDENADA (P1, P2, P3…) montada por arraste (ou botão "prioridade" no cartão
   da ordem, para tablet), com ▲▼ e ✕. Tabela própria `ordem_prioridades_dia` (migração
   `prioridades-do-dia.sql`; coluna em `ordens` esbarraria no `fn_ordens_por_acao`), escrita
   SÓ pela RPC `definir_prioridades_dia(maquina, dia, uuid[])`, que regrava a faixa inteira
   de uma vez (exige `programacao/editar`). **A prioridade é da célula, mas ACOMPANHA a ordem
   quando ela muda de máquina/dia** (revisto 20/09/2026 — ver abaixo); só cai de vez quando a
   ordem conclui. A ordem continua na fila com o seu `seq` (a faixa é destaque, não tira da
   fila); `v_ordens.prioridade_dia` expõe a posição. Soltar uma ordem DA faixa na fila da MESMA
   célula só a tira da faixa — não mexe no seq. Solta no pool, desprograma (some da faixa: não
   há célula pra levar).
   No cartão da fila, a marca `P1`/`P2` fica na **coluna da direita, numa vaga fixa colada ao
   status** (19/09/2026, pedido do Arion: "coloque ao lado direito do card, para não perder o
   padrão") — à esquerda do número ela empurrava o texto só nas linhas priorizadas.
   **A prioridade acompanha o move** (20/09/2026, pedido do Arion: "quando eu mudo a máquina ou
   dia, a prioridade da ordem some e eu preciso colocar novamente"). Até aqui o gatilho
   `fn_prioridade_dia_cai` APAGAVA a linha de `ordem_prioridades_dia` sempre que
   `maquina_id`/`data_prog` mudava — regra de 16/09, "a prioridade é da célula". Perguntado se
   isso deveria valer só no arraste manual, sempre (inclusive na Reprogramação em cascata, que
   move dezenas de ordens de uma vez) ou continuar caindo, a decisão dele foi **sempre,
   inclusive na cascata**. Migração `prioridade-dia-acompanha-move.sql`: o gatilho, em vez de
   apagar, MOVE a mesma linha (mesma PK `ordem_id`) pro FIM da fila da célula nova — nunca na
   frente do que já estava lá, então uma reprogramação em massa não empurra a ordem movida por
   cima de prioridades que o PCP já tinha organizado no dia de destino. Só cai de vez quando a
   ordem vai pro pool (sem célula pra levar) ou conclui — igual a antes. `reprogramar`/
   `aplicarAtribuicoes` (`api-gestao.ts`) fazem UM `update` por ordem, sequencial, mesmo na
   cascata — nunca em lote —, então mesmo várias ordens priorizadas convergindo pro mesmo dia
   novo entram uma de cada vez, sem corrida. A célula de ORIGEM pode abrir um buraco na
   numeração ao perder um membro (P1, P3 sem o P2) — só visível no selo pequeno da fila normal
   (`P{ord.prioridade_dia}`, valor cru; a faixa em si numera pelo índice do array, sempre
   densa, e não é afetada): `fn_prioridade_dia_renumerar(maquina, dia)` reordena 1..n a célula
   de origem depois de qualquer saída (movida ou concluída) — verificada contra dado real numa
   transação com rollback (sem tocar nada de verdade): 1,3,7 vira 1,2,3 preservando a ordem
   relativa, e tirar o do meio fecha o buraco de novo. Puramente no banco — nenhuma linha de
   front mudou, porque a tela já lê `prioridade_dia` de `v_ordens`/realtime sem supor que ele
   só pode desaparecer, nunca mudar de valor.
   Armadilha do arraste: o Chrome não dispara `dragend` quando o nó de origem some do DOM
   (realtime remonta a faixa), então TODO `onDragStart` zera `arrastandoDaFaixa`.
   **Quadro do dia em LISTA por máquina** (19/09/2026, pedido do Arion: "a tela de
   programação está ruim de olhar, tem como colocar uma visão em lista, por máquina? onde eu
   possa classificar por cultivar, tratamento e tonelada? […] Quase como um Excel"). O quadro
   **abre sempre em lista** (`modoQuadro`, sem persistir — decisão dele): uma `Tabela` por
   máquina com as ordens do dia selecionado, o MESMO recorte dos cartões — Seq (a posição de
   exibição que o cartão mostra, `posicoesDeExibicao`, calculada da fila padrão e nunca do
   índice da tabela ordenada), nº (clicável → `ModalOrdem`; a Programação passou a guardar
   `motivos`/`produtos` do `carregarCadastros` que já buscava e descartava, e busca embalagens
   + a conferência **da ordem** — `conferenciaDaOrdem`, uma linha — só no clique), cultivar,
   tratamento, emb./lote (`hidden lg:table-cell`, sub-linha no tablet), bags, peso, expedição
   (vermelha quando `data_prog > data_expedicao`), urgente/normal em coluna própria, status
   com a vaga fixa `w-8` do P{n}, e os botões prioridade/mover dos cartões (`alternarNaFaixa`;
   o `PainelMover` abre numa linha extra). Os cartões ficam atrás do botão "cartões" — único
   lugar com arrastar, ▲▼ e a faixa Prioridades do dia. **Ordenar pelo cabeçalho é só visão**
   (`ordenarQuadroDoDia` em `src/dominio/quadroDoDia.ts` sobre `src/dominio/ordenacao.ts`:
   pt-BR numérico, empate pelo nº sempre asc; ciclo asc→desc→padrão; **as já produzidas
   (Finalizada/Qualidade apontada/Apontada) NÃO entram na ordenação** — ficam no fim, na ordem
   da fila, com fundo verde ("quando classificar, não mexer nas ordens que já foram
   produzidas"); Tratamento ordena por família e nº de itens (§1 Famílias); **por máquina** — a 1ª
   versão tinha um estado só e "quando eu classifico uma, a de baixo classifica também";
   Expedição com sem-data sempre no fim, Status na ordem do ciclo de vida): o `seq` gravado
   não muda. **A lista tem as mesmas ações do cartão** (2ª rodada, pedido dele: "as mesmas
   funcionalidades do card e uma alteração em um sempre refletir no outro" — refletem porque
   os dois leem a mesma fila): prioridade, mover, **urgente** (botão novo nos DOIS modos,
   `definirPrioridade`, ação `ordens/priorizar`) e **▲▼** (`trocarComVizinho` — o mesmo
   helper do cartão; na lista as setas ficam travadas com ordenação por coluna ativa ou
   filtro, pela mesma ambiguidade das setas com filtro nos cartões). **Otimizar sequência**
   zera a ordenação da máquina antes de gravar: numa tabela ordenada por cultivar o novo seq
   não aparecia — "o botão parece que não funciona". `exibicaoDoDia` (rodando → pronto →
   aguardando → programada → concluídas; status desconhecido cai em programada, nunca some)
   e `grupoMovel` saíram do JSX do cartão para o domínio e valem nos dois modos. Total (bags · t) no `<tfoot>` — `Tabela` ganhou `rodape`, porque `children` cai
   dentro do `<tbody>`. Linhas do painel de mover e do total somam colSpan 12 em `lg` e 10
   abaixo (`<td hidden lg:table-cell colSpan=2>`, como em Ordens) — um `colSpan` único cria
   coluna-fantasma no tablet. As tabelas por máquina usam **`larguraFixa`** com largura em
   toda coluna de conteúdo previsível (Cultivar e Tratamento ficam com o que sobra): são
   tabelas SEPARADAS empilhadas, e sem `table-fixed` Bags/Peso da TSI 1 não caíam embaixo dos
   da TSI 2 — o mesmo achado de 26/08/2026 da Logística, pego pela revisão adversarial.
   Teste jsdom `ProgramacaoLista.test.tsx` é a conferência estrutural (a tela exige login e o
   preview não a vê montada); o componente puro foi montado no dev server com dados falsos
   para conferir 1280/1024/768 px.
   **3ª rodada (19/09/2026)**: (a) **"Otimizar sem status"** — "hoje a otimização leva o status
   em consideração": não leva (o seq é otimizado igual), mas a lista por status separa uma
   FTZ60 aguardando lote de uma FTZ60 pronta mesmo com seq vizinho, e a sequência otimizada não
   aparece de ponta a ponta. O botão faz a mesma otimização e põe a lista da máquina **pela
   sequência** (`filaSemStatus` na tela, `filaSemStatus()` no domínio: ativas por seq,
   produzidas no fim); a lista tem o toggle "Ordem da fila: por status | pela sequência", e
   nesse modo as setas ▲▼ trocam com o vizinho real da fila (todas as não iniciadas), não só
   do mesmo status. (b) Coluna **Tempo** (`tempoPlanejadoS` = peso ÷ t/h, sem setup, "1h25")
   por ordem e no total. (c) O resumo da máquina ganhou **legenda por número** — Programado ·
   Setup previsto · Dia · Ocupação — e **"Falta produzir"** (`ocupacaoCelula(...).falta`:
   toneladas, horas com setup e nº de ordens **não finalizadas** — finalizada é a que a
   produção já informou a quantidade produzida), em destaque âmbar; o cartão usa o mesmo
   resumo.
   **Coluna Setup na lista** (20/09/2026, pedido do Arion: "coloque o tempo de setup de cada
   ordem, aqueles 20 e 40 minutos que falamos"). Ao lado de Tempo, reaproveita
   `setupPrevistoDaOrdem` — o mesmo cálculo de Execução/Painel TV: olha o anterior real da
   MESMA máquina/dia pela sequência GRAVADA em `fila`, nunca pela linha vizinha na tabela
   quando ordenada por cabeçalho (cultivar, tratamento…) — "20 min" quando o tratamento
   anterior é igual, "40 min" quando troca, "—" na primeira ordem do dia da máquina (sem
   anterior). Só na lista, como a coluna Tempo (a mesma regra de "por ordem, não nos
   cartões"). Informativo, igual já era em Execução/Painel: não soma ao Tempo nem ao
   planejado — o setup real é apontado como parada Planejada. Total no rodapé soma só as
   ordens visíveis (respeita o filtro de status). **"Por status" confunde a leitura**
   (achado do Arion no mesmo dia, com print: "para 2 tratamentos iguais... temos setup de
   40 min p cada ordem" — parecia errado). Não é: o cálculo sempre olha o vizinho REAL na
   sequência gravada (igual Execução/Painel), nunca a linha vizinha na TELA — e "por
   status" (o modo padrão) agrupa por status, então a vizinha visual quase nunca é a
   vizinha real (o mesmo problema que já valia pras setas ▲▼ nesse modo). Conferido no
   banco: zero receitas com nome duplicado e zero pares realmente vizinhos na fila com
   nome igual e `receita_id` diferente nos últimos 14 dias — o cálculo bate. Aviso de
   texto abaixo do toggle, só quando `porStatus`, apontando pra "pela sequência".
   **"Otimizar sequência" colidia com ordem já iniciada** (20/09/2026, achado do Arion
   junto com o anterior — "o botão não funciona, continua mostrando ordens de mesmo
   tratamento com setup de 40"). Esse era um bug de verdade, não confusão de tela:
   `otimizarSequencia` (`src/dominio/programacao.ts`) renumerava a fila inteira de 1 a n
   do zero, mas o chamador (`otimizar()`, Programacao.tsx) já filtrava a `iniciada` ANTES
   de passar a fila pra função — ela ficava fora da renumeração, mas seguia gravada no
   banco com o seq ANTIGO. Se a iniciada estava na posição 6 e a renumeração das outras
   também passava pelo 6, colidiam — duas ordens na mesma posição, e cada uma passava a
   calcular o setup contra a intrusa errada, não contra a vizinha real de mesmo
   tratamento (achado direto em produção, TSI1/20-09: `ordem_reprogramacoes` mostrou uma
   cascata limpa às 10h15, depois um "mover" manual às 10h35 pousando a 150067 em cima da
   149768 sem checar colisão, e uma renumeração posterior — sem rastro na tabela, porque
   o gatilho só loga mudança de dia/máquina, não de seq puro — que empilhou mais três
   nas mesmas posições da 149836/149791/149768/149813). Corrigido nas DUAS pontas:
   `otimizar()` passa a fila INTEIRA (com a iniciada) pra `otimizarSequencia`, que separa
   movível de iniciada internamente, calcula os números já ocupados pela iniciada e pula
   esses valores ao numerar as demais (`proximaLivre`) — a iniciada nunca sai como
   atribuição (seq dela intocado), mas o número que ela ocupa não é mais reusado. Vale
   também pra "Otimizar sem status" (mesma função). **Não auditado ainda**: se o mesmo
   "renumera do zero sem olhar quem já está na célula" existe em Encaixar/Programar
   automaticamente/Rebalancear — é o próximo lugar a checar se a colisão aparecer de novo
   fora do Otimizar sequência.
   **Cartão "Ordens sem caminhão até X"** (19/09/2026, pedido do Arion: "uma maneira de ver
   quais ordens estão programadas mas não irão atender nenhuma agenda dentro de um dia que eu
   vou escolher em um calendário"; decisão dele: **= não há agendamento desse produto com data
   até X**). É o COMPLEMENTO da fila da Expedição — lá se pergunta "que caminhão fica sem
   produto", aqui "que ordem não tem caminhão" — e por isso mora em domínio próprio,
   `src/dominio/ordensSemAgenda.ts` (puro, testado), não na fila. **Entra** a ordem com
   máquina E dia ≤ X (o corte é obrigatório: sem ele toda ordem futura viraria ruído), não
   concluída (`ehConcluida`), não excluída e no balanço (`fora_balanco` é sacaria); Em
   produção/Parada/Aguardando lote/Pronto entram, o pool fica de fora, as atrasadas entram
   (a tela passa janela + atrasadas e o domínio deduplica por id). **Tem caminhão** = existe
   agendamento do mesmo `chaveProduto` (exportada de `expedicao.ts`: cultivar normalizado +
   `normalizaTratamento` + embalagem ESTRITA; SEM TSI só pelo cultivar) com `data ≤ X` **ou
   sem data** (prazo desconhecido é demanda, nunca "nunca" — a mesma leitura da fila). Não se
   confere quantidade: ordem de 40 bags com caminhão de 2 "tem caminhão"; falta/sobra é da
   Expedição. `proximaAgenda`/`agendadoDepois` = o primeiro caminhão do produto depois de X.
   Na tela, `<input type="date">` no cartão (vazio = fim da semana à vista, `dias[6]`; botão
   "fim da semana" volta), agendamentos em **estado, efeito e `useRealtime(['agendamentos'])`
   PRÓPRIOS** — fora do `recarregar` da semana, que já faz 4 consultas por navegação; falha de
   leitura vira aviso ("não sei"), nunca "todas sem caminhão"; tabela com nº clicável
   (`abrirOrdem`), máquina, dia (vermelho se atrasada), cultivar, tratamento, emb., bags,
   status e "Próxima agenda" (Tag "nenhuma"); legenda avisa quando X passa de `janela.ate`
   (ordens além da janela não estão carregadas). Sem gate de permissão: a RLS de
   `agendamentos` já deixa qualquer perfil logado ler. **Achados da revisão adversarial**
   (mesmo dia): (1) **SC10/SC20 saem da conta** — embalagem de peso fixo vive fora dos ERPs
   (§1), nenhum agendamento jamais casaria e a ordem seria "sem caminhão" para sempre, o
   mesmo alarme falso que o painel de demanda isenta: `ordensSemAgenda(…, { foraDosErps })`
   devolve essas ordens em `foraDosErps` (fora de `avaliadas`), a tela carrega
   `listarEmbalagens()` junto das receitas para saber quais são de peso fixo e mostra uma
   nota com elas; (2) **`ordensAntesDaJanela`**: a janela da Programação começa 14 dias antes
   da semana à vista, então com a semana 3+ à frente as ordens entre hoje e `janela.de` não
   estavam em lista nenhuma (nem em `atrasadas`, que só traz `data_prog < hoje`) e o cartão
   dizia "todas têm caminhão" calado — `recarregar` e o efeito inicial buscam
   `listarOrdens(hoje, janela.de − 1)` quando `janela.de > hoje`; (3) **"Próxima agenda" com
   os bags DA data** (`bagsNaProximaAgenda`), não a soma de tudo que vem depois — a soma
   ("+N depois") fica ao lado, em cinza: é a mesma leitura errada do "faltam 6 e 23" da
   Expedição; (4) `listarAgendamentos` devolve `[]` para qualquer erro cuja mensagem cite a
   tabela, então o título só mostra a contagem quando há agendamento carregado. **Rodada 2**
   (mesmo dia): (5) `entraNaAvaliacao` só olhava `status_efetivo`, e a `v_ordens` NUNCA emite
   `Excluida` nele — a excluída sai da view como Programada/Aguardando/Pronto; a guarda real
   está nos filtros das consultas (`listarOrdens` faz `.neq('status', 'Excluida')`), então
   `OrdemAvaliavel` ganhou `status?` (o CRU) e a checagem passou a olhar os dois — cinto e
   suspensório para um chamador futuro que não filtre; (6) **`embalagensOk`**: entre a
   resposta das ordens/agendamentos e a de `listarEmbalagens()` (ou se ela falhar), o Set de
   fora-dos-ERPs ficava vazio e a ordem em SC10/SC20 aparecia como "sem caminhão" por um
   instante — ou pra sempre, se a leitura falhar. O cartão espera as duas ("Carregando
   agendamentos e embalagens…") e avisa se `embalagensOk === false`; (7)
   `ordensAntesDaJanela` cobria só `[hoje, janela.de)`, mas uma ordem **já iniciada** com
   `data_prog < hoje` (a que cruza a virada às 03:00 e continua rodando) não é "atrasada"
   (status cru ≠ Programada) e ficava fora de toda fonte com a semana 2+ à frente — a janela
   passou a `[hoje − 14, janela.de)`, o mesmo horizonte para trás que a semana atual já
   enxerga.
   **Marca sutil no quadro do dia** (20/09/2026, pedido do Arion: "hoje tenho que ficar
   comparando manualmente" entre este cartão e a fila da máquina). `Programacao.tsx` calcula
   `semCaminhaoIds` (`Set` dos ids em `semAgenda.semAgenda`) e passa para os DOIS modos —
   `ListaMaquinaDia` (prop nova) e os cartões (fila normal e faixa de prioridades) — que
   mostram um pontinho âmbar ao lado do nº da ordem, com dica "Sem caminhão agendado até
   dd/mm" no hover; **nunca troca a linha nem desabilita nada**: prioridade, mover, urgente
   e ▲▼ continuam exatamente iguais, é só um sinal a mais pra olhar antes de decidir. Só
   acende com resposta CONFIÁVEL — agendamentos **e** embalagens carregados (`agendamentosOk
   && embalagensOk`, além de `agendamentos.length > 0`) — senão SC10/SC20 entrariam em
   `semAgenda` por engano (a exceção da nota acima) e a marca mentiria; enquanto qualquer um
   dos dois falta, o Set fica vazio e nada acende. A marca é a MESMA fila que o cartão já
   filtra por `entraNaAvaliacao`/`ateAgendaEfetivo`, então uma ordem só acende nos dias em
   que está de fato "sem caminhão até X" — navegar a semana e trocar `diaSel` não precisa de
   nenhum recorte a mais. **Padronização visual** (20/09/2026, pedido do Arion): a etiqueta
   "urgente" fica À ESQUERDA do número (padrão da coluna Ordem nas outras telas) e o Status
   ganha `min-w-36 text-center`, a mesma largura fixa da etiqueta de status usada nos cartões
   e na lista do quadro do dia — sem isso "Programada" e "Pronto para produzir" tinham
   larguras diferentes e a coluna ficava serrilhada.
3. **Lotes a baixar** — cards por lote com bags a baixar, lotes críticos (travam ordem urgente),
   mini-tabela de ordens dependentes, seção "baixados sem ordem — devolver", relatório de baixas
   (dia/semana/mês) com export.
   **Prioridades do dia na Logística** (02/10/2026, pedido do Arion: "na aba Logística, colocar
   quando a ordem for prioridade, para que também tenham a visão"). A tela (`Lotes.tsx`) só
   mostrava "urgente"; a posição P1, P2… da faixa Prioridades do dia já vinha em
   `OrdemVisao.prioridade_dia` (de `v_ordens`) e não aparecia. Agora: selo âmbar `P{n}` (mesmo
   desenho do quadro do dia, componente local `SeloPrioridade`) ao lado do nº nas tabelas de
   ordens a liberar e liberadas; no cabeçalho do cartão do lote, um selo por ordem a liberar
   priorizada com a máquina ("P1 · TSI 1"), no mesmo grupo empurrado à direita da etiqueta de
   urgência; aviso no topo listando os lotes que seguram prioridades; a lista de ordens do
   cartão abre sozinha também quando há prioridade (antes só no crítico); e a ordem dos
   cartões passou a ser crítico → menor P → volume (`prioridadeMin` no agregado). Só ordens a
   LIBERAR contam para cabeçalho/aviso/ordenação — a já liberada mostra o selo na linha, mas
   não move o lote. Ordem só Programada (sem confirmação) continua fora da Logística, mesmo
   priorizada.
   **ENDEREÇAR na conferência** (07/10/2026, pedido do Arion: "às vezes os operadores não
   endereçam, e aí não tem como eu lançar as ordens na rotina AGROTIS; tem como criar um
   endereço chamado ENDEREÇAR?"). A conferência de ordem TRATADA exigia armazém/bloco/quadra, e
   sem conferência o AGROTIS não lança. O seletor de armazém da conferência ganhou a opção
   **ENDEREÇAR** (`SeletorArmazem` com `extras`; só ali — Inventário e Mapa continuam A–E):
   some bloco/quadra, o botão vira "Conferir · endereçar depois", a conferência grava normal com
   `ordem_conferencias.enderecar_depois` (só com bags > 0) e nada vai pro `lote_enderecos`.
   **ENDEREÇAR não é endereço do mapa** de propósito — o CHECK A–E/1–44/1–20 continua, e um
   armazém falso apareceria na grade, nos filtros, no inventário e na ordem de carregamento; a
   pendência mora na conferência. Cartão **"A endereçar (N)"** abaixo da conferência
   (`listarAEnderecar`, que busca as ordens pelo id — não depende da lista geral, que inclui
   Apontada): nº, cultivar, tratamento, lote, bags contados, quem conferiu e há quantos dias
   (âmbar a partir de 2), com armazém/bloco/quadra e **Endereçar**, ou **"já endereçado"** (com
   `confirm`) quando alguém já endereçou pelo Mapa. Os dois passam pela RPC
   **`enderecar_conferencia(ordem, armazem, bloco, quadra)`** (migração
   `conferencia-enderecar-depois.sql`, aplicada; SECURITY INVOKER — valem as policies de hoje):
   soma os bags contados no endereço (mesma conta do `somarEndereco`, `on conflict` no índice
   único, o gatilho normaliza "06" → "6" antes do teste) e carimba `enderecado_em/por` na MESMA
   transação; `for update` + `enderecado_em is null` recusam o segundo clique (não soma duas
   vezes); armazém nulo só dá baixa. Conferido numa transação desfeita contra o banco. O lote
   tratado segue entrando no mapa na Finalizada — sem endereço nenhum, também aparece em "Sem
   localização". Junto: `listarConferencias` passou a paginar (572 conferências em 07/10; o
   PostgREST corta em 1.000).
4. **Execução** — cards por máquina (ordem atual, tempo planejado, decorrido, paradas, parada atual),
   **faixa de prioridades do dia** (16/09/2026: a lista da máquina mostra P1/P2/P3 no topo,
   em âmbar, antes das "demais ordens" por sequência; com a máquina livre o cartão aponta a
   P1 e diz se já pode iniciar — revisita a decisão de 06/08 de não apontar a próxima: sem
   faixa marcada segue sem apontar; o Painel TV mostra a P1 na máquina livre),
   grade completa agrupada por dia→máquina, botões de apontamento, coluna Lote sempre visível.
5. **Qualidade** — visual (Aprovado / Aprovado com observação / Reprovado) + retirada de amostra (S/N).
6. **Indicadores** — produção por máquina e turno, relatório por ordem (planejado vs realizado bruto e
   líquido), produção por período (dia/semana/mês/geral) com tempo parado, Pareto de paradas
   separando planejada de não planejada, export .xlsx. Dois relatórios **por dia** que respondem
   perguntas diferentes (11/08/2026): "Programado × finalizado" usa `data_prog` — o dia ATUAL da
   ordem — então reprogramar apaga o programado de onde ela saiu, como se nunca tivesse sido a
   intenção. "Planejado (antes de reprogramar) × executado" usa `data_prog_original` — carimbado
   na primeira vez que a ordem ganha um dia e nunca muda — para as duas pontas (planejado e
   executado): mostra quanto do que foi combinado para aquele dia saiu, não importa quando saiu de
   fato. Divergência entre os dois é reprogramação mascarando atraso.
   **Filtro de datas livre e relatório de horários** (07/10/2026, pedido do Arion: "um relatório
   com horário de início e fim de cada ordem e as paradas" e "colocar um filtro de data — hoje
   consigo ver apenas semana, mês e hoje"). O período virou `{de, ate}` com dois `<input
   type="date">` no cabeçalho; os botões Hoje/7 dias/30 dias/Geral só preenchem de/até e ficam
   acesos quando batem; datas trocadas valem invertidas; "de" vazio = desde sempre, "até" vazio =
   hoje. Todo limite superior que era `hoje` passou a `ate` (consultas, recortes por dia,
   aproveitamento, nome do export). Cartão novo **"Horários das ordens e paradas"** (antes de
   "Paradas no período"): linha do tempo por **máquina × dia de produção do INÍCIO real**
   (`horariosPorDiaEMaquina`, `src/dominio/horariosProducao.ts`, puro e testado) — a ordem com
   início, fim, bruto, paradas e líquido, as paradas DELA recuadas embaixo, e as paradas de máquina
   sem ordem (âmbar) intercaladas no horário; `horaNoDia` mostra "01:20 (08/10)" quando o relógio
   já virou. Abre recolhido com mais de 60 ordens; export .xlsx com uma linha por ordem e por
   parada (Linha = Ordem / Parada da ordem / Parada sem ordem). `ParadaLinha` ganhou `ordem_id`
   (casar parada com ordem pelo número erraria — o nº não é único). **`listarTempos`,
   `listarParadasPeriodo` e `paretoParadas` passaram a paginar** (`todasAsPaginas`, ordem estável):
   com o período livre um intervalo longo passa das 1.000 linhas que o PostgREST corta em silêncio
   (574 ordens com tempo e 498 paradas no total em 07/10).
6b. **Expedição** (07/08/2026; refeita em 12/09/2026) — upload do relatório **pedidos
   agendados** da SimpleAgro (`converterAgendados`, substituiu a "montagem de carga";
   substituição total na tabela `agendamentos`, migração `agendamentos.sql`; a tabela
   `carregamentos` ficou como histórico). Colunas pelo **nome normalizado** (a letra varia):
   `QTD AGENDADA` é a quantidade que vale (pode ser menor que `QTD PEDIDO` — agendamento
   parcial), `DATA AGENDADA` vem como Date **com hora** e o dia sai dos componentes UTC que o
   `read-excel-file` produz (`dia()` — `getDate()` local erraria), `TIPO VENDA` define
   `cooperado` pela mesma regra do import de pedidos (`normaliza(...).includes('COOPERADO')`),
   `TRATAMENTO` é código composto (`FTZ60 + VIC`) normalizado por `normalizaTratamento` (caixa,
   acento, espaço em volta do `+`, e — desde 19/09/2026 — o espaço entre letra e número:
   "FTZ60 S" e "FTZ 60 S" são o mesmo tratamento) nos dois lados do cruzamento. **`FTZ60 S` ×
   `FTZ 60 S`** (achado do Arion: "são a mesma coisa para todos os fins dentro do APP" — o
   saldo do SAP trazia uma grafia, o relatório de agendados a outra, e a Expedição achava "sem
   estoque" comparando as duas como produtos diferentes). `normalizaTratamento` fecha só a
   lacuna entre a LETRA e o dígito que vem logo depois — o espaço do OUTRO lado do número
   continua ("FTZ60 S" não vira "FTZ60S": são produtos diferentes) — e a chave de agrupamento
   de `saldosExpedicao` passou a usar o tratamento NORMALIZADO, não o cru: sem isso, as duas
   grafias viravam **duas linhas** na tela em vez de uma, cada uma vendo só a fatia do estoque
   que bateu com a sua própria grafia (o mesmo bug, um nível acima). Como a mesma função
   também é a base de `chaveProduto` (Expedição §"Cargas" e Programação §"Ordens sem
   caminhão"), o fix vale nas duas telas sem tocar nelas. **Toda linha com quantidade
   entra, inclusive "Aguardando Estoque"** — é a demanda que precisa de estoque (status visível
   e filtrável) — **exceto STATUS ENTREGA = FINALIZADO/Finalizada ou STATUS CARGA = Finalizado**
   (15/09/2026: 182 linhas, 3.759 bags, tinham a carga finalizada com a entrega ainda
   "Aprovado" e inflavam a falta), que fica fora na
   importação (caminhão já saiu; o upload seguinte de saldos já desconta — contar de novo
   dobraria a falta; `resumo.finalizados`, pedido do Arion 12/09/2026). A tabela consolidada
   mostra o `#Agendado` de cada produto repartido em **COOPERADO × OUTRAS VENDAS**
   (`agendadoPorTipo`). **Base de estoque = o upload do SAP da aba Ordens**: `SEM TSI` cruza com os
   **lotes de semente** por cultivar (o cultivar vira **uma linha só** somando as embalagens —
   o pool de lotes é um), tratamento real cruza com **estoque PA + TODAS as ordens abertas** —
   a data programada **não corta a conta**, porque produção se adianta (decisão do PCP,
   07/08/2026). O aviso vem da **fila em ordem de data**: caminhão a caminhão, a demanda
   acumulada é comparada com o garantido até aquele dia — estoque, ordens **já iniciadas**
   (inclusive a adiantada com data futura) e ordens programadas até a data; promessa vencida
   e ordem sem dia não garantem; caminhão sem data entra primeiro e só vê estoque + iniciadas.
   O pior buraco vira o âmbar **"adiantar ≥ X bg"**; vermelho "faltam X" é falta mesmo
   adiantando; **"Atende" é reservado a estoque físico** — coberta só por produção futura fica
   em **"aguardando produção"** (azul). **A mesma fila aloca cada caminhão**
   (`SaldoExpedicao.caminhoes`, `coberto`/`descoberto`; `Σ descoberto ≥ deficitPrazo`, igual
   quando o buraco não encolhe entre caminhões; SEM TSI: `Σ descoberto = max(0, −saldo)`) — e a
   visão **por tipo de venda** (VENDA COOPERADO × OUTRAS, `resumoPorTipoVenda`) **só detalha: a
   consolidada manda**, nenhum bag é contado duas vezes, cooperado no fim da fila absorve o
   descoberto como a data manda (decisão do Arion, 12/09/2026). Cada lado lista **os
   produtos** que agendou (`LadoTipoVenda.produtos`: agendado, coberto e falta só nos caminhões
   do grupo; em falta primeiro — 19/09/2026, "mostra a quantidade do cooperado ou multiplicador,
   mas não quais são os produtos"). Embalagem sem de-para não vira
   falta falsa: ganha etiqueta própria. O cartão de pedidos de venda saiu da Expedição (o
   painel Demanda × Estoque da aba Ordens já cobre). **Quando vai faltar** (16/09/2026, pedido
   do Arion: "escolho 16 a 18 e vejo a falta total, mas não quanto falta em cada data" — e, na
   1ª versão por dia, "ficou horrível, o dia e os itens separados; quero ver o ITEM e depois a
   data em que vai faltar"): cartão acima da consolidada, uma linha por PRODUTO com falta e,
   na linha, uma pastilha por DATA em que falta ("16/09 · faltam 13 de 43"), na cor da
   situação da linha consolidada (`faltaPorProduto`). É a MESMA fila agregada por produto ×
   dia do caminhão; nenhum bag contado duas vezes — a soma das datas é o descoberto do
   produto; dia que não aparece não tem falta. **Cada célula diz "faltam X de Y"**
   (19/09/2026): a grade mostrava só o descoberto e o Arion leu "6 e 23" como o pedido do
   dia — o pedido era 24 e 58 (NEO680 IPRO · FTZ60, 18 e 21/09), e "faltam 23" na consolidada
   pareceu vir de fora do período. `FaltaPorProduto.agendado` traz o agendado do produto no
   recorte (todas as datas) e `FaltaNaData.agendado` o do dia; a coluna Total sai "29 de 82".
   Os dois "falta" continuam com sentidos distintos e a legenda diz: 29 é a soma por dia (parte
   se resolve adiantando a produção de 19/09 para 18/09), 23 é o que falta mesmo adiantando.
   **Ordenar por** maior falta (padrão) · cultivar · tratamento (19/09/2026, pedido do Arion:
   "coloque uma forma de classificar por tratamento, cultivar"): chips no cabeçalho do cartão,
   `ordenarFaltaPorProduto` (puro, testado) com comparação numérica pt-BR e empate resolvido
   pelas outras chaves — a conta não muda, só a ordem das linhas; agrupado por tratamento, a
   célula do produto inverte as linhas (tratamento em cima, cultivar · emb. embaixo), porque a
   chave da ordenação é o que o olho percorre. Recurso `expedicao` (ver/importar): PCP
   e Logística importam, Direção vê.
   **Recorte por CARGA** (19/09/2026, pedido do Arion: "selecionar as cargas e ver a demanda
   daquelas cargas apenas, não o geral — que aí eu consigo dar prioridade nos materiais não
   produzidos"; decisões dele: seleciona pelo número da carga, e o estoque **continua
   reservado para as cargas anteriores**). A regra que estrutura tudo: **a seleção NÃO entra
   em `filtrados`**. Todo filtro da tela é aplicado ANTES da fila e quem sai devolve o
   estoque que consumia — se a carga entrasse ali, marcar a 822 mostraria o estoque inteiro
   livre para ela, ignorando as cargas de ontem. Então a fila roda com o período inteiro e a
   seleção só recorta o que se soma, pelo mesmo mecanismo do "por tipo de venda":
   `recorteDaSelecao(saldos, incluir, cargaDe)` e `faltaPorProduto(saldos, incluir?)` recebem
   um predicado sobre `c.caminhao`; `resumoDoGrupo` virou o motor comum dos dois recortes.
   Três coisas que a crítica do desenho achou e entraram junto: (1) **desempate estável na
   mesma data** — `alocarFila` ordenava só por data e, no empate, quem levava o estoque era
   a ordem em que o Postgres devolveu as linhas (invisível somado por produto, veredito quando
   se olha uma carga, e trocava de dono a cada reimportação); a tela passa
   `carga|identificador` como chave, o padrão vazio preserva o de sempre; (2)
   **`AlocacaoCaminhao.cobertoEstoque`** separa o coberto por estoque físico do coberto por
   ordem que ainda não rodou — "coberto" pela produção programada é justamente o que precisa ir
   para a máquina, e sumia da lista; a coluna **A produzir** = pedem − tem hoje; (3)
   `SaldoExpedicao.producao` guarda as ordens abertas da combinação (já eram calculadas e
   se perdiam) para a coluna "Já programado · para quando" e **Sem ordem** (a produzir −
   programado: o que abrir hoje). O cartão "Cargas selecionadas · o que a máquina precisa
   entregar" ordena por Sem ordem, depois pelo caminhão mais próximo; mostra para onde o
   estoque foi antes da seleção (`ItemRecorte.antes`: outras cargas × linhas sem carga, o que
   a fila serviu antes do PRIMEIRO caminhão da seleção — explicação, nunca conta); SEM TSI sai
   marcado "lote de semente" porque semente branca não passa pela máquina; a situação do
   PRODUTO inteiro fica numa coluna rotulada, nunca tinge a linha (mentiria nas duas pontas).
   Seletor em lista com busca (32 cargas viram parede em chip), montado sobre `filtrados`
   — carga marcada que os filtros tiraram aparece como aviso, não como recorte vazio. A
   **carga saiu da busca livre**: buscar "822" filtrava ANTES da fila e dava a resposta oposta
   do recorte, na mesma tela. Dado de 17/09: 647 linhas vivas, só 104 com carga (32 cargas),
   543 sem carga = 82% dos bags — continuam na fila e o cartão do recorte diz isso. Achado de
   passagem: `soTransferencia` não entrava em `temFiltro`/`limparFiltros` (o botão "Limpar
   filtros" não aparecia); corrigido junto com `cargaSel`.
   **A ordem que cobre a linha aparece com nº e status** (19/09/2026, pedido do Arion: "não dá
   pra colocar o status da ordem?"). Caso real: a Expedição dizia "aguardando produção — 2 bg a
   produzir" para O790 IPRO · FTZ ELITE, e ele não achava a ordem; era a **148734**, 19 bags,
   já com **Qualidade apontada** — os bags existiam, mas o saldo do SAP (subido às 09:10 do
   mesmo dia) ainda não os trazia, porque a ordem não tinha sido apontada no AGROTIS. "Atende"
   é reservado a estoque físico no SAP (regra de 07/08), então tudo que só tem ordem cai em
   "aguardando produção", mesmo produzido. Agora `ProducaoPrevista` leva `numero` e
   `status` (só exibição), `SaldoExpedicao.producao` é `OrdemPrevista[]` com os dois, e a
   tela lista as ordens embaixo da etiqueta na consolidada (`OrdensDaLinha`: nº · status ·
   bags · dia), nos avisos de texto (`ordensCurto`) e na coluna "Já programado" do recorte por
   carga. `bagsProduzidosSemApontar` soma as ordens em `STATUS_PRODUZIDO` (Finalizada,
   Qualidade apontada); quando cobrem o que falta, a etiqueta vira **"produzido · falta
   apontar"** em vez de "aguardando produção", e o aviso diz o caminho: apontar no AGROTIS e
   subir o saldo do SAP de novo.
   **Cartão "Cargas · o que dá para atender"** (19/09/2026, pedido do Arion: "do volume que
   possui número de ordem de carregamento, quais têm todos os materiais produzidos
   (planejados, aguardando produção etc.) e qual não tem nada planejado — quais cargas consigo
   atender na totalidade, quais já estão com todo material planejado e quais falta planejar";
   decisão dele: **planejado = qualquer ordem aberta do produto**, mesmo sem dia ou depois do
   caminhão). A fila ganhou o **terceiro nível** `AlocacaoCaminhao.cobertoPlanejado` = estoque
   + Σ TODAS as ordens abertas do produto, repartido na mesma ordem (`alocarFila` recebe
   `producaoTotal`; SEM TSI passa 0 e o nível vira o próprio `cobertoEstoque`); por construção
   `cobertoEstoque ≤ coberto ≤ cobertoPlanejado ≤ bags`. `classificarCargas(saldos, cargas,
   cargaDe)` lê os três níveis carga a carga — **nada é recalculado**, o estoque e as ordens
   continuam reservados às cargas anteriores (mesma mecânica do "por tipo de venda"):
   `atende` (estoque físico cobre a carga inteira — "atende" continua reservado a estoque no
   SAP), `planejada` (estoque + qualquer ordem aberta cobre; **`foraDoPrazo`** quando o
   garantido até a data, `coberto`, não fecha: ordem sem dia, atrasada ou depois do caminhão;
   caminhão sem data só conta iniciada) ou `falta-planejar` (sobra `semOrdem` no tratado ou
   `semLote` na branca), com `produtos: ProdutoDaCarga[]` em falta primeiro. `cargas` e
   `saldos` precisam vir do MESMO `filtrados`: `carga.bags` é o denominador, e carga que a fila
   não conhece conta como sem nada. Comparações com `arred2` (0,3 + 0,6 fecha com 0,9).
   **O que a revisão adversarial acrescentou** (mesmo dia): (1) **embalagem sem de-para fica
   FORA da conta** — `classificarCargas(…, { hoje, embalagemConhecida })`; tratado em embalagem
   que o app não conhece nunca casa estoque nem ordem, então `ProdutoDaCarga.semDePara` tira
   os bags do denominador (`falta` 0, `CargaClassificada.bagsSemDePara`) e a carga só de
   embalagem desconhecida sai como 4ª situação **`sem-de-para`** — a 1ª versão a punha em
   "falta planejar · N bg sem ordem", contra a regra "sem de-para não vira falta falsa"; (2)
   **a situação é da PARTE da carga que passou pelos filtros**: `cargas` e `saldos` vêm de
   `filtrados`, então filtro de cultivar/tratamento/tipo/status corta a carga e "atende agora"
   valia só para a fatia — a linha ganha etiqueta **"parte da carga"** (`bagsTotaisPorCarga`,
   de `agendamentos` sem filtro, mostra "X de Y" na tabela e no seletor) e a legenda avisa
   quando há filtro de produto ativo (`temFiltroDeProduto`); (3) **`ordensForaDoPrazo`**: a
   célula "O que falta" listava TODAS as ordens do produto sob "dependem de ordem fora do
   prazo", inclusive a que já rodava — agora o domínio parte `ordens` em `ordensNoPrazo` ×
   `ordensForaDoPrazo` pela MESMA régua da fila (`iniciada`, ou programada de `hoje` até
   `ateQuando`, a data do PRIMEIRO caminhão da carga para o produto — a mais exigente; com o
   último como régua, uma ordem entre dois caminhões saía "no prazo" e a lista ficava vazia
   numa carga `foraDoPrazo`) e a tela lista só as fora do prazo, com dia; (4) **`caminhaoSemData`**: carga sem data nenhuma só conta ordem
   iniciada, e o `foraDoPrazo` é da data do agendamento, não da ordem — a etiqueta diz
   "caminhão sem data"; (5) `ProdutoDaCarga.embalagem` sai das linhas DA CARGA, não da
   união do cultivar no período (`s.embalagem` da consolidada é "BG5M + MEIOBAG"); (6) chip
   condicional ("ordem fora do prazo", "sem de-para") que some com o contador zerado deixava
   a lista vazia sem chip aceso — `filtroEfetivo` cai em "todas". **Rodada 2** (mesmo dia,
   achados mais finos): (7) **`ateQuando` é por CAMINHÃO DESCOBERTO, não por carga**: um
   produto pedido em duas datas da mesma carga tinha UMA régua (a mais cedo), e uma ordem
   que servia ao 2º caminhão — coberto integralmente por estoque no 1º — saía "fora do
   prazo" apontando o caminhão errado; agora `ateQuando` é a data do primeiro caminhão que
   `s.caminhoes` (na ordem da fila) não cobre inteiro, e só ele entra na régua de
   `ordensNoPrazo`/`ordensForaDoPrazo` — carga sem caminhão descoberto não aponta ordem
   nenhuma; (8) **carga mista (um produto com data, outro sem)**: `caminhaoSemData` virou
   flag POR PRODUTO (não por carga) — o produto sem data tinha `ateQuando` null e toda ordem
   não iniciada virava "fora do prazo" citando uma ordem que roda amanhã, sem culpa
   nenhuma; a carga agora carrega **dois** motivos independentes, `ordemForaDoPrazo` e
   `caminhaoSemData` (uma carga pode ter os dois, cada produto pelo seu); (9)
   `recorteDaSelecao` ganhou o mesmo `embalagemConhecida` do cartão — sem ele, a mesma
   carga saía "atende agora" no cartão novo e "40 bg sem ordem aberta" ao clicar
   "recortar" (o botão leva à mesma tela): `ItemRecorte.semDePara` zera
   aProduzir/semOrdem/descoberto e soma em `Recorte.bagsSemDePara`; (10) o teste do ramo
   SEM TSI usava uma ordem distratora com receita FTZ60 (nunca casaria de propósito nem
   sem a proteção) — corrigido para `SEM TSI`, que é o caso real (existe receita SEM
   TSI/sem produto) que uma regressão somaria.
   **Efeito colateral corrigido de propósito**: `ItemRecorte.semOrdem` era `aProduzir −
   programado` com o programado do produto INTEIRO — duas cargas do mesmo produto achavam que
   a mesma ordem era de cada uma (15 de ordem para duas cargas de 10 dava "0 sem ordem" nas
   duas); agora é `agendado − planejado` (Σ `cobertoPlanejado` da seleção, campo novo
   `ItemRecorte.planejado`) e bate com o cartão novo; `programado`/`ordens` continuam
   informando o produto inteiro. Na tela: cartão entre Filtros e "Recorte por carga", chips
   exclusivos (todas · atendem agora · tudo planejado · falta planejar · ordem fora do prazo)
   com o total de bags sem ordem/sem lote, `Tabela` Carga · Data(s) · Cliente · Bags ("X de
   Y" quando o período corta a carga, total por `cargasAgendadas(agendamentos)`) · Situação
   (Tag + "ordem fora do prazo") · Produtos (`ProdutosDaCarga` desde 28/09/2026 — ver
   abaixo; até ali `FaltaDaCarga`, só a falta) · Status carga · botão **recortar** (marca
   só aquela carga no recorte, fecha o painel); o seletor de cargas mostra a situação ao lado
   de cada linha (`TagSituacaoCarga`).
   **A linha da carga mostra também o que já está em ordem** (28/09/2026, pedido do Arion:
   "por que a carga 950 aparece na tela de expedição só o que falta produzir e não o que
   está planejado tbm?"). A coluna "O que falta" listava só produto com falta; o coberto por
   ordem sumia da linha e só aparecia no recorte — na 950, o NEO700 I2X (11 bg nas ordens
   158135/158159) e 2 bg do 76KA72 (ordem 158284) não apareciam, só os 71KA72 sem ordem.
   Agora a coluna "Produtos · estoque / em ordem / falta" (`ProdutosDaCarga`) dá, por
   produto, **N em estoque · N em ordem · N sem ordem** (SEM TSI: "sem lote"), com as ordens
   embaixo (`OrdensDaLinha`: nº · status · bags · dia). Os três números saem direto dos
   níveis da fila, sem conta nova: em estoque = `estoque`, em ordem = `planejado − estoque`,
   falta = `bags − planejado` — somam os bags do produto na carga. A parte em ordem que não
   está garantida até o caminhão (`planejado − garantido`) sai em âmbar, "fora do prazo do
   caminhão de dd/mm" (ou "o agendamento não tem data, só ordem iniciada garante"), e aí a
   lista embaixo é só `ordensForaDoPrazo`. Produto que o estoque cobre inteiro vira uma
   linha de resumo no fim ("+ N produto(s) inteiro(s) em estoque"; com até 3 e nada mais na
   carga, com os nomes), pra carga grande não virar parede; embalagem sem de-para continua
   etiquetada e fora da conta. As ordens listadas são as do PRODUTO — a fila decide quanto
   delas é desta carga, e uma ordem pode servir a duas cargas (mesma leitura do recorte).
   **Filial do pedido e transferência de saldo** (13/09/2026, pedido do Arion: "para pedido
   de outra filial é necessário solicitar a transferência de saldo em estoque"). O relatório
   de agendados tem coluna FILIAL, mas ela vem **vazia** (289/289 em 10/09); a filial só existe
   no Pedidos Analítico (col. B `Filial`, col. D `Número Pedido`), e o `NUMERO` dos agendados
   casa com o Número Pedido em 289/289. Então `converterPedidos` devolve, além do agregado,
   `pedidosFilial` (distinct por número, de TODAS as linhas — a filial é fato do pedido, vale
   mesmo para linha que o balanço descarta), gravado em **`pedidos_filial`** na MESMA carga
   (migração `pedidos-filial.sql`; tabela própria porque pôr o número na chave de
   `pedidos_venda` explodiria o balanço). A Expedição lê a carga de pedidos mais recente
   (`listarPedidosFilial`, mesma regra `ult_ped`) e cruza pelo número; a FILIAL do próprio
   relatório de agendados (`agendamentos.filial`) é fonte secundária, se um dia vier
   preenchida. **Filial casa = `FILIAL_CASA` = SEMENTES VENEZA LTDA, a matriz** (decisão do
   Arion); `normalizaFilial` colapsa os espaços em volta do hífen (o mesmo arquivo traz
   "LTDA - CHAPADAO DO SUL" e "LTDA-TUPACIGUARA"), `'0'`/vazia = "não informada";
   `transferenciaDe` só afirma `precisa` com filial conhecida e ≠ matriz. Na tela: coluna
   **Filial** (nome curto: o que vem depois do hífen, MATRIZ para a casa), etiqueta âmbar
   **"transferência · TUPACIGUARA"** na coluna das etiquetas e na sub-linha do tablet, chip
   **"Precisa transferência (N)"**, resumo por filial no cartão Por tipo de venda, e aviso
   (na tela e na importação de agendados) enquanto o Pedidos Analítico não foi importado —
   **a filial só aparece depois de reimportar o Pedidos Analítico na aba Ordens** (a carga
   anterior não tem `pedidos_filial`).
   **VENDA MULTIPLICADOR como terceiro grupo, com as cargas de cada lado** (20/09/2026,
   pedido do Arion: "na área de cooperado e multiplicador, colocar as cargas que tem este
   tipo de venda também"). O cartão "Por tipo de venda" tinha só COOPERADO × OUTRAS; agora
   são três colunas (`lg:grid-cols-3`) — COOPERADO (roxo) · MULTIPLICADOR (`cor="info"`,
   azul — mesma cor do "N mult." da tela Ordens) · OUTRAS (o resto, nem cooperado nem
   multiplicador). Mesmo desenho do cooperado, ponta a ponta: coluna
   `agendamentos.multiplicador` (migração `agendamento-multiplicador.sql` — SEM view aqui,
   `listarAgendamentos` lê a tabela direto, então não tem o risco do `security_invoker`),
   `converterAgendados` marca por "inclui" na coluna TIPO VENDA
   (`normaliza(...).includes('MULTIPLICADOR')`), e como o import de agendados **não agrega**
   linhas (cada linha do relatório vira seu próprio registro — diferente do import de
   pedidos, que funde por chave), não precisou de nenhuma mudança de chave: só adicionar o
   campo. `resumoPorTipoVenda(saldos, ehCooperado, ehMultiplicador)` ganhou o 2º predicado
   (breaking change assumido — só tem os dois call sites da própria tela) e devolve
   `{ cooperado, multiplicador, outras }`; "outras" = nem um nem outro. **Cargas do
   grupo** (`LadoTipoVenda.cargas: { carga, agendado }[]`, dentro de `resumoDoGrupo` — o
   motor comum dos três lados e do recorte por carga): soma os bags por número de carga
   **só nos caminhões que o grupo já inclui** (mesmo mecanismo dos produtos — a fila
   decidiu, aqui só soma), maior primeiro; caminhão sem número de carga entra no total do
   grupo mas não vira uma linha de carga (não é "uma carga" pra listar). Exige
   `resumoDoGrupo`/`resumoPorTipoVenda` aceitarem `T extends CarregamentoLinha & { carga?:
   string | null }` — mudança aditiva, os outros usos (recorte por carga) já passavam
   objetos com `carga`. Na tela, dentro de cada `PainelLado`: bloco "Cargas (N)" com um
   chip por carga ("822 · 40 bg"), só informativo — não filtra nem leva ao recorte.
   **Cultivar e Tratamento em colunas separadas, e ordenar por cultivar/tratamento no
   consolidado** (21/09/2026, pedido do Arion). **"Quando vai faltar"**: a célula "Produto"
   misturava cultivar (linha de cima) e tratamento (embaixo, trocando de lugar conforme o
   chip "Ordenar por" ativo — código removido) numa coluna só; virou **Cultivar** e
   **Tratamento** como colunas fixas e sempre nessa ordem, independente do chip escolhido
   (que continua só mudando a ordem das LINHAS, como antes). SEM TSI agora sai como
   `<Tag cor="neutro">`, igual já era em "Estoque × agendado" — antes era texto solto. O
   rodapé "Total do dia" ganhou `colSpan={2}` pra cobrir as duas colunas novas e continuar
   alinhado com as datas. **"Estoque × agendado"**: não tinha NENHUM jeito de reordenar
   (sempre a ordem que `saldosExpedicao` devolve) — ganhou os mesmos chips "Ordenar por"
   (padrão · cultivar · tratamento), motor novo `ordenarSaldos` (`src/dominio/expedicao.ts`,
   testado) espelhando `ordenarFaltaPorProduto` ponta a ponta (mesmos comparadores, mesmo
   desempate por embalagem) — função PRÓPRIA, não generalizada em cima da outra, porque
   `FaltaPorProduto` e `SaldoExpedicao` têm formatos diferentes. 'padrão' devolve a lista
   recebida sem tocar (nem uma cópia) — as outras duas sempre devolvem lista nova.
   **Fonte menor em "Quando vai faltar" e filtros de Cultivar/Tratamento/Embalagem em
   múltipla escolha** (21/09/2026, pedido do Arion, com prints das duas telas). A tabela
   "Quando vai faltar · todas as datas" passou de `text-sm` para `text-xs` (uma pastilha por
   data por produto — com muitas datas a linha ficava larga demais para a tela). Os três
   `<select>` de Cultivar/Tratamento/Embalagem no cartão Filtros eram single-choice; viraram
   **`SeletorMultiplo`** — o dropdown com busca, teclado (↑↓/Espaço/Enter/Backspace/Escape) e
   chips removíveis que a tela de Ordens já usava no filtro de Status e no painel de Demanda
   (Cultivar/Tratamento). Em vez de duplicar, o componente saiu de `Ordens.tsx` (~170 linhas,
   era local ali) para **`src/componentes/ui.tsx`**, exportado, e as duas telas passaram a
   importar de lá — Ordens sem nenhuma mudança de comportamento. `fCultivar`/`fTratamento`/
   `fEmbalagem` viraram `string[]` (era `string`), o filtro passou a `.includes()`, e
   `temFiltroDeProduto`/`temFiltro` — que testavam `!!fCultivar` — ganharam `.length > 0`
   explícito: array vazio é *truthy* em JS, então o `!!` teria marcado "tem filtro" o tempo
   todo assim que os estados viraram array (pego antes de rodar, não em produção). `compacto=
   {false}` (mesma altura do `CAMPO` da barra de filtros) para casar com os campos De/Até/
   Cliente ao lado — o padrão `compacto=true` é só para a densidade do painel de Demanda em
   Ordens. O botão já mostra o rótulo e a contagem ("Cultivar (2) ▾"), então a label visível
   separada que envolvia cada `<select>` foi removida.
   **Filtro "Status carga"** (28/09/2026, pedido do Arion: "estão aparecendo cargas com faturado
   transporte, faturado fiscal etc. — fica estranho ver uma carga que já saiu"). Linha de chips
   nova nos Filtros, abaixo de "Status entrega", com um chip por status da carga presente
   (`grupoStatusCarga`: o status; "(sem status)" com carga e sem status; **"Sem carga"** para a
   linha sem caminhão montado — a maior parte da demanda), na ordem do ciclo da carga
   (`ordenarStatusCarga`). **Nasce sem as cargas já faturadas** (`statusCargaPadrao` — Faturado
   Fiscal, Faturado Transporte e Finalizado, a mesma régua `statusJaFaturado` do "A carregar" do
   Estoque futuro; o Faturado Qualidade vem ANTES do fiscal e fica). Não é só visual: o filtro
   entra em `filtrados`, ANTES da fila, de propósito — a nota saiu e o saldo do SAP já desconta,
   então a carga faturada que ficava na fila consumia estoque que não existe mais e **dobrava a
   falta** do produto (no dia 28/09: 7 linhas, 4 cargas, 109 bg). O "Finalizado" já saía na
   importação (15/09); os dois faturados passaram a sair aqui, reversível pelo chip. "Limpar
   filtros" volta ao padrão (não a "todos"), e aparece quando a seleção difere dele; o aviso ao
   lado dos chips diz quantas linhas/cargas/bags estão fora agora. Não entra em
   `temFiltroDeProduto` (tira a carga inteira; se um dia uma carga tiver linhas com status
   diferentes, o "X de Y" da lista de cargas já mostra o corte).
6c. **Mapa e Montagem de Carga** (28/08/2026) — TODO lote do SAP (semente branca E
   tratada) do depósito `VEN_GER`, em tabela própria (`lotes_mapa`) SEPARADA de
   `lotes_semente` de propósito: a base de produção assume semente branca. **A unidade é
   a COMBINAÇÃO lote + tratamento** (PK composta; `SEM TSI` = branca — migração
   `mapa-lote-tratamento.sql`, que substituiu a `mapa-montagem-carga.sql` do mesmo dia):
   o endereçamento físico do Arion provou que o MESMO lote existe branco e tratado ao
   mesmo tempo, em endereços diferentes (SV0891056060482 tinha 5 tratamentos, um por
   lugar). **O mapa é alimentado pela PRODUÇÃO** (decisão de 30/08/2026 — a integração
   SAP em tempo real ficou de fora): ordem que vira `Qualidade apontada` põe a combinação
   (lote base + tratamento da receita) no mapa com os **bags apontados pela produção**
   (gatilho `tg_lote_tratado_no_mapa`, SECURITY DEFINER; receita SEM TSI não cria);
   carga marcada **Carregada desconta** os bags do mapa (desfazer devolve; linha zerada
   fica no banco e some da tela). O upload do SAP.xlsx mudou de papel: **substituição
   total SÓ da semente branca**; pro tratado ele apenas CARIMBA destinação/classe (RPC
   `enriquecer_tratados`), casando pelo **número BASE + tratamento** — os sufixos
   -1/-2/-3 do SAP morrem na entrada (`loteBase`), destinações divergentes de sub-lotes
   viram "A / B" (migração `mapa-alimentado-pela-producao.sql`, que também fundiu os
   tratados sufixados pré-existentes preservando endereços). A **Logística endereça**
   (`lote_enderecos`: Armazém + Bloco + **Quadra em TEXTO** — nem sempre é número:
   CORREDOR, SILO — e **bags opcional**, o físico não controla quantidade por endereço;
   uma combinação pode ter VÁRIOS endereços); fila "Sem localização" mostra quem chegou
   sem endereço. **Mapa esquemático** sem planta: por armazém, cada bloco é uma coluna de
   quadras — número MAIOR = frente = acesso fácil, quadra de texto vai pro fim; filtros
   cultivar/tratamento/embalagem + **Destinação e Classe (A–D) com multiseleção** acendem
   os lotes (verde) e apagam o resto; chip azul = tratado, vermelho = com **Destinação**
   no SAP. **Montagem de carga (Balança) é POR PRODUTO, em duas OPERAÇÕES separadas,
   cada uma com o seu Salvar** (decisão de 29/08/2026, depois de duas tentativas de
   wizard): (1) **Montagem** — nº + placa/cliente/tara opcionais e CADA produto da carga
   (cultivar + tratamento + quantidade, os três obrigatórios; um caminhão leva vários),
   SEM lote nenhum na tela; Salvar grava a carga **"aguardando lotear"** (tag amarela,
   status derivado: produto sem lote) e limpa o formulário. (2) **Lotear** — botão na
   lista de cargas pendentes; abre cartão próprio com busca e lista de lotes por produto
   (acesso mais fácil primeiro; aviso forte em lote com Destinação); "Salvar lotes"
   grava — todos os produtos loteados viram **"loteada"** (verde), sobrou produto sem
   lote continua pendente. Gravação TRANSACIONAL via RPC `salvar_carga_montada` em
   `cargas_montadas` → `carga_montada_produtos` → `carga_montada_itens` (migração
   `carga-por-produto.sql`; itens sem FK pro lote — o registro sobrevive ao lote zerar).
   A carga salva tem **Lotear (se pendente) / Imprimir / Editar / Excluir** — Editar mexe
   só em cabeçalho/produtos e preserva os lotes. A **ordem impressa** agrupa por produto:
   "lotes a definir" quando pendente, e lotes com endereço
   ATUAL (onde buscar), DESTINAÇÃO em vermelho, pesos por lote e total, e o quadro de
   pesagem — peso da carga, TARA (valor ou campo em branco pra anotar) e peso bruto
   (tara + carga). Recurso `mapa` (30/08/2026): ver (todos) · importar
   (PCP/Logística/Gestor) · enderecar (Logística/Gestor) · montar_carga — montagem E
   loteamento — (**PCP/Gestor**; a Balança perdeu a ação e só vê). Fotos da carga: quem
   monta OU quem endereça. A consulta
   em tempo real ao SAP foi DESCARTADA por ora (30/08/2026): o tratado entra pela
   produção e o upload segue cobrindo branca + destinação/classe.
   **Reset do mapa (03/10/2026)** — pedido do Arion: "eu preciso apagar todos os lotes do
   mapa, iremos fazer inventário e endereçar os lotes novamente". O mapa estava 67% acima do
   SAP (16.829 × 10.087 bags em 02/10): a carga feita pela SimpleAgro nunca dá baixa no mapa
   (a montagem de carga do app não é usada — 10 cargas, a última de 08/09) e 379 combinações
   zeradas no SAP seguiam com endereço. `supabase/mapa-reset-2026-10-03.sql` (aplicada) copiou
   `lotes_mapa` (1.159 linhas, 16.956 bags) e `lote_enderecos` (1.320) para o schema
   **`arquivo`** (`arquivo.lotes_mapa_20261003`, `arquivo.lote_enderecos_20261003` — fora da
   API: sem `usage` para anon/authenticated, conferido) e apagou as duas tabelas numa
   transação, com a cópia conferida antes do delete; o desfazer está no cabeçalho do arquivo.
   Ficaram intactos `ordem_mapa_lancado` (ordem já lançada não entra de novo), cargas montadas
   e inventários. **Como o mapa se reconstrói hoje, e a lacuna**: o upload do SAP na aba Mapa
   recria só a BRANCA (`substituir_brancas_mapa`); o tratado entra só pela produção (gatilho na
   Finalizada) ou pelo "Novo lote" manual; e o `aplicar_inventario_no_mapa` vigente só grava
   endereço em combinação que JÁ existe — o resto vai para `sem_mapa` (conferido no
   `pg_proc`: não há `insert into lotes_mapa`). Com o mapa vazio, aplicar o inventário deixa
   todo o tratado de fora: o "aplicar" precisa passar a criar a combinação contada antes de o
   inventário novo ser aplicado (a `inventario_saldos` não tem peso do bag/PMS — vem do SAP ou
   de `lotes_semente`). **Cargas montadas antigas também saíram** (mesmo dia, "delete cargas
   antigas"): as 9 nunca carregadas já tinham sido excluídas pela tela; a última (30/08,
   carregada, 3 itens) foi copiada para `arquivo.cargas_montadas_20261003` (+ produtos e
   itens) e apagada por `supabase/mapa-reset-cargas-2026-10-03.sql` — desfazer a Carregada
   dela devolveria bags ao mapa novo. Pendências conhecidas: o cartão Pendências do Mapa segue
   mostrando o inventário de 05/09 até o próximo ser aplicado; o inventário de 12/09 está
   aberto e vazio. Desenhos da
   estratégia nova (baixa do carregado no tablet, saída da branca para a TSI, conferência com o
   SAP) ficaram no scratchpad da sessão de 02/10 — o Arion decidiu: quantidade pelo app em
   tempo real, operador dá baixa no tablet na hora do carregamento, SAP só confere divergência.

6d. **Inventário** (04/09/2026) — contagem física de sementes (branca e tratada) × estoque
   do SAP, **FORA do mapa** de propósito: nenhum saldo é ajustado, a tela só responde "bate
   ou não bate". Fluxo do Arion: o **PCP cria o inventário e INSERE o estoque do SAP** nele
   (upload da MESMA planilha do mapa; `converterEstoqueInventario` — toda linha COM
   quantidade, branca E tratada, só VEN_GER, agregada por lote BASE + tratamento +
   **embalagem**, porque bag de BB5M e de BMB não somam juntos) — a lista fica congelada em
   `inventario_saldos` (substituição total via RPC `substituir_saldos_inventario`). O
   **operador (Logística/Produção) conta contra a lista**: lança **endereço
   (Armazém/Bloco/Quadra, como no mapa) + quantidade** — um lançamento por endereço, a
   conferência SOMA; cada lançamento tem **editar e excluir**. **Contagem CEGA**: a
   quantidade do SAP não aparece na contagem, só na conferência (mesma regra da conferência
   de estoque). Achado fora da lista → lançamento manual completo (`fora_da_lista`;
   cultivar SÓ dos da planilha inserida, tratamento do cadastro de receitas + SEM TSI,
   embalagem do cadastro). Conferência por combinação: bate / sobra / falta / não contado /
   fora do SAP (tolerância 0,01 bg; bags 0 = "contei e está vazio", ≠ não contado), chips
   de filtro, acuracidade das contadas, export CSV. **Fechar congela** a comparação no
   servidor (`fechar_inventario` → `inventario_resultados`, com lock; inventário fechado é
   registro — gatilho trava itens e saldos; **reabrir** apaga o congelado e libera).
   Recurso `inventario`: ver (PCP/Logística/Produção/Direção) · **abrir** (criar, inserir
   SAP, fechar, reabrir, excluir — PCP/Gestor) · **contar** (Logística/Produção/PCP/
   Gestor). Migração `inventario.sql`.
   **Aplicar no mapa** (08/09/2026, migração `inventario-mapa-ajuste-reserva.sql`): botão
   em inventário FECHADO (ação `abrir`, uma vez só — aplicado NÃO reabre) que grava **SÓ
   ENDEREÇOS**: os lançamentos contados SUBSTITUEM `lote_enderecos` da combinação (com
   quantidade por endereço; contagem 0 não vira endereço); **o saldo continua o do SAP**
   (sobra/falta é ajuste no SAP via CSV da conferência, e depois Ajuste de estoque no
   mapa). Contada sem linha no mapa não cria nada (relatado). NÃO CONTADA nunca é mexida:
   ganha `lotes_mapa.nao_encontrado_inventario_em` e aparece no cartão **"Não encontrados
   no inventário"** do Mapa — sai ao ser endereçada (gatilho `tg_endereco_achado`), contada
   numa aplicação futura, ou zerada por ajuste. **Ajuste de estoque** (ação
   `mapa/ajustar` — PCP/Logística/Gestor): ± bags numa combinação com motivo obrigatório e
   endereço opcional, rastro em `mapa_ajustes` (RPC `ajustar_saldo_mapa`, DEFINER; saldo
   nunca fica negativo), cartão recolhível com o histórico. **Reserva contínua**: ordem
   de produção com lote selecionado segura a branca do mapa até o APONTAMENTO —
   `listarConsumoOrdens` (front) e a trava server de `salvar_carga_montada` usam a MESMA
   régua (status not in Finalizada/QA/Apontada/Excluida — mudou um, mude o outro); a trava
   da carga recusa cargas + ordens > saldo da branca. **Entrada do tratado no mapa
   ANTECIPOU** de `Qualidade apontada` pra **`Finalizada`** (apontamento da quantidade
   produzida): gatilho `tg_lote_tratado_no_mapa` recriado com desfazer SIMÉTRICO no
   "Voltar para produção" (sem clamp; usa valores VELHOS da ordem) e idempotência pela
   tabela `ordem_mapa_lancado` (backfill na migração) — tabela PRÓPRIA porque coluna em
   `ordens` esbarrava no fn_ordens_por_acao, que exige a ação Editar pra coluna fora das
   listas dele (achado de 09/09/2026). O lote tratado nasce "Sem
   localização" e a **Logística o endereça na própria conferência de quantidade
   produzida** (tela Logística: armazém A–E obrigatório + bloco/quadra; SOMA ao endereço
   existente — `somarEndereco`; ordem SEM TSI não pede endereço). Formulário de ordem
   ganhou aviso (nunca bloqueante) quando a branca do lote não tem saldo LIVRE no mapa.
   **Pendências do inventário no Mapa** (10/09/2026, especificação final — substituiu 3
   cartões que confundiam): UM cartão, sempre CONTADO × SAP (a foto congelada), uma linha
   por lote+tratamento+embalagem — falta/sobra (vermelho), fora do SAP (azul→preto na
   grade), não contado (âmbar, aguardando contagem E endereçamento) — e a Logística
   resolve TUDO por **RECONTAGEM inline** (RPC `recontar_inventario`, quantas vezes
   precisar; linha que bater sai sozinha; rastro da 1ª contagem em
   bags_primeira_contagem). Até conferir, **o saldo que vale no mapa é o do SAP**. A
   recontagem também existe na conferência da tela Inventário; o Ajuste de estoque fica
   no botão do topo (etapa pós-acerto no SAP).
   **O MAPA exibe SÓ o confirmado no físico** (regra final do Arion, 10/09/2026): a
   combinação marcada `nao_encontrado_inventario_em` fica FORA da grade, do "Sem
   localização", das datalists de filtro e do loteamento de carga (`visiveis` em
   `Mapa.tsx` — `todos` completo continua valendo pra Pendências, cuja coluna Contar
   precisa achar a linha, e pro Ajuste de estoque, ferramenta de correção que enxerga
   tudo) — não contado **entra no mapa conforme for contado** (o Contar do cartão de
   Pendências limpa a marca e endereça num ato só). O título do cartão de saldo do SAP
   soma "· N aguardando contagem" quando há marcados. Divergente de quantidade
   (falta/sobra) CONTINUA visível no mapa, com borda vermelha — só o não contado some.
   **Contar não pode apagar endereço de outra embalagem** (fix de 11/09/2026, migração
   `inventario-recontagem-embalagem.sql`): `lote_enderecos` é por lote+tratamento (sem
   embalagem), mas um mesmo lote+tratamento pode ter DUAS pendências (uma por
   embalagem — BB5M e MEIOBAG não somam). A recontagem endereça com `somarEndereco`
   (soma), nunca `salvarEnderecos` (substitui) — usar substitui apagava o endereço que
   a contagem da OUTRA embalagem tinha acabado de gravar. Pelo mesmo motivo, "achada"
   só limpa `nao_encontrado_inventario_em` quando NENHUMA outra embalagem da mesma
   combinação, no inventário aplicado, continuar sem contagem — vale tanto no
   `recontar_inventario` quanto no gatilho `fn_endereco_achado` (dispara em qualquer
   insert em `lote_enderecos`, então precisa da mesma guarda). O botão solto
   "Endereçar" nas linhas não-contado da Pendências foi removido — endereçar sem
   contar furava a regra "só entra no mapa o que foi contado" (o gatilho limpava a
   marca mesmo sem `recontar_inventario` ter rodado); quem quer trazer a combinação
   pro mapa usa o **Contar**, único caminho que registra a contagem E o endereço.
   A grade ficou só com vermelho (divergente) e preto (fora do SAP) — o "?" âmbar do não
   contado saiu da grade e da legenda, porque a combinação não aparece mais lá.
   **Recontagem de falta/sobra/fora do SAP oferece revisar o endereço** (11/09/2026):
   essas situações já tinham contagem e endereço antes, e uma combinação pode ter MAIS
   de um endereço físico — corrigir só o número, sem revisar onde está, deixava a
   informação velha. Depois de gravar a recontagem, abre (sem obrigar — dá pra fechar
   sem mudar nada) o MESMO modal de endereçamento usado em "Sem localização"/grade,
   pré-carregado com a lista atual da combinação, pra revisar/editar. Não-contado
   continua com o fluxo obrigatório de sempre (armazém junto da quantidade, um ato só,
   por já não ter endereço nenhum).
   Novo lote de produção segue igual: apontou quantidade → "Sem localização" →
   endereçado → mapa (botão Novo lote continua pra compra de terceiros); consumo e
   reserva de ordens/cargas seguem sobre a tabela `lotes_mapa` cheia, sem mudança.
   **Inventário de implantação — cada contagem entra no mapa na hora** (04/10/2026, pedido
   do Arion: "eu fiz o inventário de 1 lote e não apareceu no mapa"). O mapa foi zerado em
   03/10 (`mapa-reset-2026-10-03.sql`, cópia no schema `arquivo`) para ser remontado pela
   contagem, mas o lançamento só vivia em `inventario_itens` e o "Aplicar no mapa" só
   ENDEREÇA combinação que já existe — com o mapa vazio, nada aparecia. Migração
   `inventario-implantacao-mapa.sql` (aplicada): `inventarios.alimenta_mapa` (marcado por
   padrão ao criar; desmarcado = só compara com o SAP, como antes; não muda depois que há
   contagem) e gatilho em `inventario_itens` (SECURITY DEFINER) que mexe em `lotes_mapa` +
   `lote_enderecos` por DELTA — lançar soma, editar troca, excluir tira. **Exceção: a 1ª
   contagem de uma combinação no inventário SOBRESCREVE saldo e endereços** — o lote que a
   produção pôs no mapa ontem, "sem localização", é o mesmo que o operador conta hoje, e somar
   dobraria; a marca fica em `inventario_mapa_assumido` (sobrevive à exclusão do lançamento,
   então apagar e relançar não sobrescreve de novo o que produção/carga mexeram no meio).
   Lote que não está no mapa NASCE com pms/peso/destinação/classe/peneira/categoria da lista
   do SAP do inventário (`inventario_saldos` ganhou essas colunas; o conversor
   `converterEstoqueInventario` já manda, `pmsEPeso` com a mesma rede do Peso Bruto), senão do
   lote de semente. Inventário que alimenta o mapa não tem "Aplicar no mapa" (a RPC recusa),
   e o cartão "Pendências do inventário" do Mapa some quando existe um desses depois do último
   aplicado (as pendências de 05/09 falavam de lotes que já não estão no mapa). Excluir o
   inventário NÃO tira do mapa o que já entrou. O inventário de 03/10 foi reaberto e ligado
   na migração; o lote já contado entrou em A · 1 · 5.
   **Endereço com regra fixa** (mesmo pedido): armazém **A–E**, bloco **1–44**, quadra
   **1–20**, quadra 1 = parede (número maior = frente, como a grade). `src/dominio/endereco.ts`
   (`normalizaEndereco`/`problemaEndereco`, número puro sem zero à esquerda: "06E"/"1A" viram
   "6"/"1") e `SeletorBloco`/`SeletorQuadra` em `ui.tsx` — listas, não texto livre, e os três
   obrigatórios em toda tela que endereça: contagem e lançamento manual do Inventário,
   conferência da Logística, Endereçar/Mover/Ajuste/Contar das pendências no Mapa (o ajuste
   segue opcional, mas começado tem de estar completo). No banco, gatilho que normaliza +
   CHECK em `lote_enderecos` e `inventario_itens` (NOT VALID: o inventário de 05/09 tem
   "06E"), e índice único `(lote, tratamento, armazem, bloco, quadra)` — `salvarEnderecos`
   funde linhas repetidas. CORREDOR/SILO deixaram de valer.
   **A produção punha o tratado no mapa com o sufixo do SAP** (achado na mesma conferência):
   `fn_lote_tratado_no_mapa` gravava `ordens.lote_id` ("SV0013026563000-1") enquanto
   importador, inventário e conferência da Logística usam o número BASE — o lote contado
   aparecia duas vezes, e a branca consumida nunca saía do mapa (a branca também é por base).
   O gatilho passou a usar o base (mesma migração) e o único tratado com sufixo foi fundido.
   **Ainda em aberto**: o upload do SAP no Mapa (`substituir_brancas_mapa`) continua
   SUBSTITUINDO toda a semente branca — durante a implantação, subir o SAP lá sobrescreve o
   saldo contado e apaga a branca contada que não está no SAP. Pela decisão de 03/10 ("o SAP só
   confere divergência") esse upload deve virar conferência; não mexido ainda.
   **Bloco/quadra digitados, com a lista filtrando** (mesmo dia, 2ª rodada — "tem que correr a
   lista, dá pra colocar a opção de digitar e filtrar"): `SeletorBloco`/`SeletorQuadra` deixaram
   de ser `<select>` e viraram campo numérico (`inputMode="numeric"`) com lista filtrada pelo
   começo do número ("1" → 1 e 10–19), Enter/seta/toque escolhem, fora da faixa fica vermelho
   ("só de 1 a 44") e "06" vira "6" ao sair do campo. A lista abre em `position: fixed` (z-70)
   — dentro da lista rolável do inventário e dos modais um `absolute` ficava cortado — e sobe
   quando falta espaço embaixo (teclado do tablet). Mesma troca em toda tela, já que todas usam
   os dois componentes. Conferido com página de teste no dev server (a tela real exige login).
   **Ajustar e Excluir no próprio lote do Mapa** ("não tem como fazer o ajuste no mapa, não
   consigo por exemplo excluir um lote"): o Ajuste de estoque só existia no topo do cartão do
   SAP, com busca; agora o modal da POSIÇÃO tem, por lote, **Ajustar** (abre o ajuste já com o
   lote e o endereço daquela posição) e **Excluir**, e a lista "Sem localização" e o próprio
   ajuste ("excluir do mapa") também. Excluir = RPC `excluir_lote_mapa` (migração
   `mapa-excluir-lote.sql`, aplicada; ação `mapa/ajustar`): saldo a zero, TODOS os endereços
   apagados, rastro em `mapa_ajustes` ("Excluído do mapa: motivo", delta = −saldo), motivo
   obrigatório com três atalhos (carregado · enviado para tratamento · lançado por engano). A
   linha fica com bags 0 (some da tela, como a carga carregada). Não mexe no inventário — lote
   contado errado se corrige excluindo o lançamento lá. Na mesma migração o
   `ajustar_saldo_mapa` passou a apagar os endereços quando o saldo ZERA: o Arion zerou dois
   lotes pelo Ajuste e o endereço A·1·5 ficou para trás (limpo na migração). **Achado junto**:
   com o inventário de 03/10 excluído, o Mapa voltou a usar o de 05/09 como referência e o
   Ajuste preencheu "Inventário 05/09/2026: contado 5, sistema 10" num lote do mapa novo —
   `ultimoInventarioAplicado` agora ignora inventário aplicado antes do reset
   (`MAPA_ZERADO_EM = '2026-10-03'`), o que também some com o cartão Pendências antigo.
   **Descarte e observações no lançamento fora da lista** (mesmo dia, pedido do Arion: "quando
   não estiver na lista do SAP e o operador clicar em Não está na lista, abrir uma caixa para
   ele informar que é DESCARTE e também um campo de OBSERVAÇÕES"). `inventario_itens.descarte`
   (boolean, default false) e `.observacao` (migração `inventario-descarte.sql`, aplicada); no
   formulário manual, caixa grande "É DESCARTE" (fica vermelha marcada) e textarea Observações
   (até 500 caracteres) — o lançamento da lista não tem os dois e não mexe neles. **No mapa o
   descarte entra como qualquer contagem** (ocupa lugar no galpão e a Logística precisa achá-lo
   para tirar), **com destinação `DESCARTE`**: o mapa já pinta de vermelho e avisa forte no
   loteamento todo lote com destinação, então ninguém carrega descarte por engano. Desmarcar ou
   excluir o ÚLTIMO lançamento de descarte da combinação no inventário devolve a destinação do
   SAP (ou nenhuma) — `inventario_mapa_tira`/`_poe` recriadas sobre a base de
   `inventario-implantacao-mapa.sql`, conferidas numa transação desfeita (marca, segundo
   endereço, desmarca, remarca, exclui). Na tela: etiqueta "descarte" e "obs: …" nos
   lançamentos e na conferência (por combinação, juntando os lançamentos), e o CSV ganhou as
   colunas Descarte e Observações.
   **Inventário POR ARMAZÉM e "Esvaziar armazém" no Mapa** (13/10/2026, pedido do Arion:
   "preciso habilitar o inventário por armazém e também a opção de deletar todos os lotes de
   um armazém"; decisões dele: a referência do inventário de um armazém é **o que o mapa tem
   naquele armazém** — não o SAP, que não diz o armazém —, e o esvaziar fica no Mapa, no
   cabeçalho do armazém). Migração `inventario-por-armazem.sql` (aplicada):
   `inventarios.armazem` (A–E; nulo = galpão inteiro, como sempre; CHECK exige `alimenta_mapa`;
   não muda depois que há contagem — `fn_inventario_alimenta_fixo` recriada cobrindo as duas
   colunas). Na criação, "Abrangência: Galpão inteiro (lista do SAP) | Só o armazém X (lista do
   mapa)" — com armazém, a caixa "cada contagem entra no mapa" fica marcada e travada. **A
   lista vem do mapa**: `inserir_mapa_no_inventario(p_id)` (DEFINER, `inventario/abrir`) grava
   em `inventario_saldos` uma linha por combinação endereçada no armazém com os bags que o mapa
   tem LÁ (soma dos endereços; se algum endereço de lá está sem quantidade, saldo − bags
   conhecidos fora) e pms/peso/destinação da `lotes_mapa`; só lote com saldo > 0. O upload do
   SAP é RECUSADO nesse inventário (`substituir_saldos_inventario`, base viva). **A contagem só
   aceita o armazém do inventário** (gatilho `tg_inventario_item_armazem`); nos formulários o
   armazém vem travado (`ArmazemFixo`). **A 1ª contagem só substitui os endereços daquele
   armazém** (`inventario_mapa_poe`, base VIVA = a de `inventario-descarte.sql`): o saldo vira
   (o que o mapa tem nos OUTROS armazéns) + contado — soma dos endereços de fora; se algum
   está sem quantidade, saldo − bags conhecidos daqui. Antes ela apagava TODOS os endereços e o
   saldo virava só o contado: um lote em A e E contado no inventário de E perdia o A
   (conferido numa transação desfeita: NEO791MGA2002, A=26 E=4 saldo 30, contado 7 no E →
   saldo 33, A intacto). Galpão inteiro continua como era. Conferência: "Fora do SAP" vira
   "Fora do mapa" e a coluna SAP vira Mapa (`referencia` do `ConferenciaCartao`); fechar/
   reabrir/recontar não mudaram. **Esvaziar armazém** — botão vermelho no cabeçalho de cada
   armazém da grade do Mapa (ação `mapa/ajustar`), modal com motivo obrigatório (3 atalhos) e
   confirmação digitando a letra: RPC `esvaziar_armazem_mapa(armazem, motivo)` trava cada
   combinação com endereço lá (`for update` SEM `group by` — os totais saem numa consulta à
   parte, o Postgres recusa os dois juntos), apaga os endereços do armazém e o saldo vira: 0 se
   não há endereço em outro armazém (só estava lá, ou o resto nem tem endereço); a soma dos
   endereços de fora quando todos têm quantidade; senão saldo − o que se sabia que estava aqui.
   Rastro em `mapa_ajustes` por combinação ("Armazém X esvaziado: motivo", `armazem` = X). Não
   mexe no inventário — pra recontar, criar um inventário "só o armazém X" depois. Teste no
   banco (desfeito): B com 129 combinações, 907,5 bg endereçados → 108 zeradas, 860,5 bg
   retirados, SV1351046560436 21 → 12 (os 12 conhecidos fora). **Endereço órfão de lote
   zerado**: 38 combinações com saldo 0 ainda tinham endereço (`inventario_mapa_tira` só apaga
   o endereço quando a quantidade bate; sem quantidade ficava) — a migração limpa, como a
   `mapa-excluir-lote.sql` fez; era por isso que a lista do E vinha com 187 das 207
   combinações que os endereços sugeriam.
   **"Armazém X inventário" — a contagem fica guardada e SUBSTITUI o armazém no fim** (13/10/2026,
   pedido do Arion, uma hora depois do item acima: "preciso de um armazém de inventário, por
   exemplo, criar o armazém A inventário, B inventário etc. Depois de inventariado, vamos
   substituir o armazém A pelo armazém A inventário e assim vai"). Inverte a regra de cima: o
   inventário de um armazém **NÃO alimenta o mapa** enquanto conta (CHECK virou `armazem is null
   or not alimenta_mapa`; o inventário do A criado às 14:00, ainda sem contagem, foi virado na
   migração `armazem-de-inventario.sql`, aplicada — o CHECK antigo cai ANTES do update, senão
   ele barra a própria correção). A lista continua vindo do mapa do armazém
   (`inserir_mapa_no_inventario`), a contagem só aceita aquele armazém e a conferência compara
   contado × mapa — mas o mapa real fica intocado até o PCP mandar substituir. **O Mapa mostra
   cada inventário de armazém não aplicado como uma grade própria** ("ARMAZÉM A INVENTÁRIO",
   borda âmbar tracejada, etiqueta em contagem/fechado, bags e lotes contados) logo abaixo das
   grades reais: `alocacoesDaContagem` (`src/dominio/inventario.ts`, testada) soma os
   lançamentos por lote × endereço, contagem zero não ocupa quadra, descarte sai como destinação
   DESCARTE (vermelho); `MapaGrade` ganhou `rotulo`/`semLegenda`; leitura em
   `recarregarInventariosArmazem`, à parte do `recarregar` (falha não derruba a grade real), com
   realtime em `inventarios`/`inventario_itens` (as duas já estavam na publicação). **Substituir**
   = RPC `substituir_armazem_pelo_inventario(p_id)` (DEFINER; exige `inventario/abrir` E
   `mapa/ajustar`; só com o inventário FECHADO; recusa inventário do galpão e `alimenta_mapa`):
   (a) tira do mapa o que estava no armazém com a MESMA régua do `esvaziar_armazem_mapa` (lote
   só de lá zera; o que o mapa sabe que está em outro armazém fica); (b) zera
   `inventario_mapa_assumido` do inventário e chama `inventario_mapa_poe(item)` lançamento a
   lançamento — o ramo "1ª contagem de um armazém" já faz saldo = fora + contado, endereços só
   deste armazém, lote fora da lista nasce no mapa, descarte marca; (c) rastro em `mapa_ajustes`
   com o delta LÍQUIDO por combinação que mudou ("Armazém X substituído pelo inventário
   «título»", mais "(lote novo no mapa)" pras criadas); carimba `aplicado_em/por`.
   **Repetível**: Reabrir, corrigir, Fechar e Substituir de novo refaz o armazém inteiro — e
   achado junto: a `inventario-reabrir-aplicado.sql` (10/09, reabrir limpa `aplicado_em/por`)
   NUNCA tinha chegado ao banco — a definição viva ainda recusava inventário aplicado, enquanto
   o front já mostrava "Reabrir pra corrigir"; esta migração aplica aquela versão, pro galpão e
   pro armazém (o aviso do Reabrir fala em Substituir quando é de armazém). Botão nos dois lugares —
   cartão "Substituir o armazém X do mapa por este inventário" no detalhe do Inventário (no
   lugar do "Aplicar no mapa", que agora recusa inventário de armazém) e no cabeçalho da grade
   do Mapa (travado enquanto o inventário está aberto) — os dois com a letra do armazém digitada
   pra confirmar. Teste no banco (desfeito): C com 132 combinações/1.611,5 bg; contado 5 do
   4260084 (saldo 4, A=1, C=4) e um lote novo fora da lista → 132 retiradas, 2 contadas, 1
   criada; o 4260084 ficou saldo 6 com A=1 intacto e C 40·19=5; lote só do C não contado zerou
   sem endereço; 133 ajustes, delta −1.508; substituir de novo deu o mesmo; a contagem antes de
   substituir não mexeu no mapa. `substituir_saldos_inventario` segue recusando SAP no
   inventário de armazém; o "Esvaziar armazém" continua pra quem quer zerar sem contar.
   **Lista do SAP também no inventário de armazém** (13/10/2026, pedido do Arion: "pra cada
   armazém possibilitar a inserção da lista de lotes do SAP, como já era realizado antes"). O
   inventário de armazém nasceu só com a lista do mapa daquele armazém (`inserir_mapa_no_inventario`)
   e o upload do SAP era recusado; agora os DOIS cartões aparecem no inventário de armazém e **a
   última lista inserida é a referência** — `inventarios.lista_origem` ('sap' | 'mapa' | nulo,
   migração `inventario-lista-sap-por-armazem.sql`, aplicada; as duas RPCs marcam a origem ao
   gravar, base nas definições vivas; backfill: galpão com lista = 'sap', armazém com lista =
   'mapa'). A lista do SAP é do galpão inteiro (o SAP não sabe o armazém) — a contagem continua
   presa ao armazém (`tg_inventario_item_armazem`), guardada no inventário até o Substituir, e a
   conferência compara com a origem que está valendo (`ConferenciaCartao.referencia` lê
   `lista_origem`, não mais `armazem`; "Fora do mapa" × "Fora do SAP"). Por isso o cartão
   **Substituir** deixou de contar "não contadas" pela lista — com a lista do SAP isso seria o
   galpão inteiro — e passou a ler o MAPA: "N de M lotes que o mapa tem no armazém X não foram
   contados: saem dele" (`listarLotesMapa` filtrado por endereço no armazém, chave lote base +
   tratamento, a mesma da RPC). Lote fora da lista que nasce no mapa pela substituição pega
   pms/peso da `inventario_saldos` — com a lista do SAP vem o PMS do SAP (conferido no teste:
   ZZ1 nasceu com pms 170). Teste no banco (desfeito): SAP aceito no inventário do D (2 linhas,
   origem sap), lançamento em outro armazém recusado, mapa intocado na contagem, inserir mapa
   depois (131 linhas, origem mapa, lançamento preservado), SAP de novo (origem sap), fechar +
   substituir OK; inserir mapa no galpão continua recusado.
   **Relatório dos armazéns × SAP** (13/10/2026, pedido do Arion: "preciso de um relatório dos 5
   armazéns para cruzar com o relatório do SAP e verificar as divergências"). Botão no cabeçalho
   da tela Inventário, abre no lugar do detalhe (`src/telas/InventarioRelatorioArmazens.tsx`;
   domínio puro `conferenciaArmazens`/`resumoConferenciaArmazens`/`inventarioPorArmazem` em
   `src/dominio/inventario.ts`, testados). **Nada é gravado** — é só ver e exportar. Junta a
   contagem dos inventários de armazém — **um por armazém, o mais recente COM lançamento**
   (`inventarioPorArmazem`: o "Inventário armazém A" criado vazio às 14:00 não pode esconder o
   "INVENTARIO A" contado; trocável num `<select>` por armazém, com etiqueta em contagem/
   fechado/substituído e os bags contados) — e compara o TOTAL de cada lote base + tratamento +
   embalagem com a **lista do SAP**, que não sabe o armazém: por padrão a do inventário mais
   recente que já tem a planilha (`lista_origem = 'sap'`), ou o export de saldo do SAP subido ali
   (`converterEstoqueInventario`, só na memória). Reusa `compararInventario` (mesma régua de
   bate/sobra/falta/não contado/fora do SAP) acrescentando `porArmazem` (bags de cada armazém na
   combinação) e `descarte`. Tabela: Cultivar · Lote · Trat. · Emb. · A B C D E · Contado · SAP ·
   Dif. · Situação, chips por situação (padrão **Divergentes**), busca, cartões de resumo (bags por
   situação, contado × SAP), rodapé com os totais do filtro e export .xlsx com as mesmas colunas.
   Avisos que mudam a leitura: armazém **sem inventário escolhido** (o que está lá vira "não
   contado"/"falta" contra o SAP) e inventário **ainda em contagem**. Armadilha achada no
   harness: o contador de "carregando…" ficava preso em 1 no StrictMode (o efeito roda, limpa e
   roda de novo; o `finally` com guard de `vivo` só decrementava uma vez) — decrementa sempre.
   **Modo "Só a contagem (lista dos inventários)"** (mesmo dia, pedido do Arion: "eu quero uma
   lista apenas dos inventários, sem a comparação com o SAP"): toggle no topo do relatório
   (`modo`); a mesma tabela sem a lista do SAP — a comparação roda com `saldos = []`, então
   toda linha é "fora do SAP" e some junto com os chips/situação —, colunas Cultivar · Lote ·
   Trat. · Emb. · A–E · Total · Descarte, resumo "N bags em M lotes · A: x · B: y", e export
   `contagem-armazens-<data>.xlsx` com as mesmas colunas. "Contagem × SAP" continua o padrão.
   **Armazéns "TSI Entrada" e "TSI Saída" — o AGROTIS não espera mais a conferência** (14/10/2026,
   pedido do Arion: "crie um armazém chamado TSI Entrada e TSI Saída; todo lote branco a ser
   tratado será enviado ao TSI Entrada, e todo lote apontado como produzido automaticamente vai
   para o TSI Saída, permitindo que o PCP lance as ordens no AGROTIS mesmo sem a conferência da
   Logística — hoje a conferência é um gargalo"; decisões dele: a branca vai pro TSI Entrada **na
   Baixa** da Logística, **só os bags das ordens liberadas**; a conferência **continua** (contar +
   endereçar = tirar do TSI Saída) mas **não trava o AGROTIS**; lote em TSI Saída **pode** ser
   loteado em carga). Migração `armazens-tsi-entrada-saida.sql` (aplicada; bases nas definições
   VIVAS). São endereços do SISTEMA em `lote_enderecos`: `armazem` `TSI ENTRADA`/`TSI SAIDA` com
   bloco e quadra `'0'` (o CHECK aceita só assim; o normalizador deixa o '0' passar), ninguém
   digita — `armazemValido`/`normalizaEndereco` seguem A–E, `ARMAZENS_TSI`/`ehArmazemTsi`/
   `rotuloArmazem`/`rotuloEndereco` em `src/dominio/endereco.ts` (testados), `enderecoLote` do
   `ui.tsx` mostra "TSI Saída". **Fluxo**: (1) `baixar_lote` — pra cada ordem liberada, os bags DO
   LOTE que ela vai consumir (`kg ÷ peso_bag_kg` do lote, a conta do consumo) saem do(s) endereço(s)
   A–E da branca (do maior pro menor, só os com quantidade; endereço sem contagem fica e o rateio da
   tela ajusta) e entram no `TSI ENTRADA` — `lotes_mapa.bags` não muda, a branca só mudou de lugar;
   (2) `estornar_liberacao` devolve pelo rastro ao endereço de origem; (3) `fn_lote_tratado_no_mapa`
   na Finalizada: o tratado nasce com endereço `TSI SAIDA` (na unidade da linha do mapa — embalagem
   diferente converte pelo peso, como o saldo) e a branca consumida sai do `TSI ENTRADA` (sobra fica
   lá pra Logística devolver); o "Voltar para produção" espelha; (4) `fn_valida_agrotis` exige só os
   pesos finais; (5) conferência = RPC **`conferir_e_enderecar`** (DEFINER, `lotes/conferir`):
   grava `ordem_conferencias` e, com endereço, soma os bags contados no A–E e tira `bags_produzidos`
   do `TSI SAIDA` numa transação só (antes eram duas escritas no front, `registrarConferencia` +
   `somarEndereco`, e a segunda podia falhar); `enderecar_conferencia` (A endereçar) faz o mesmo e
   virou DEFINER com a checagem explícita; (6) `fn_endereco_achado` ignora endereço TSI. Helper
   `mapa_tsi_somar(lote, trat, tsi, delta)` (só o dono executa): soma/subtrai e apaga a linha quando
   zera; FK pro mapa — combinação que não está lá não ganha TSI. Rastro em **`mapa_movimentos_tsi`**
   (sentidos entrada/estorno/consumo/saida/enderecado/desfeito, origem/destino, bags, ordem;
   leitura `mapa/ver`, escrita só pelas funções). **Backfill**: 21 combinações tratadas com saldo e
   sem endereço (81 bg) viraram `TSI SAIDA`; a branca das ordens liberadas antes da migração não
   foi movida (a Logística já levou; o rastro começa aqui). **Telas**: Mapa com dois cartões acima
   de "Sem localização" — "TSI Entrada — branca liberada pra tratar" (Devolver ao armazém) e "TSI
   Saída — produzido, aguardando endereçamento" (Endereçar), os dois pelo `ModalMover` de sempre
   (origem TSI, destino A–E), fora da grade (`alocGalpao`/`alocTsi`), sem "Esvaziar"; AGROTIS lista
   como pronta toda `Qualidade apontada` (etiqueta "sem conferência da Logística · em TSI Saída"
   quando falta); Etapas: a régua mantém a coluna Conferência, mas o AGROTIS só espera a q. final
   (`etapasDaOrdem`, testes ajustados); Logística: o conferir chama a RPC nova (um clique, uma
   transação). Inventário/relatório A–E não mudam — endereço TSI conta como "fora" do armazém, que
   é o correto. Teste no banco (desfeito): baixa moveu 2 bg de E pro TSI Entrada e o estorno
   devolveu; ordem 174343 finalizada com 17 → TSI Saída 17, TSI Entrada 20→3, branca 21→4; AGROTIS
   passou sem conferência; conferir pôs 17 em A 1 1 e zerou o TSI Saída; CHECK recusa TSI com bloco
   1. O "Voltar para produção" não foi exercitado no teste (o gatilho `fn_ordens_por_acao` barra o
   status fora do fluxo) — a lógica é o espelho exato da entrada.
   **Sobra que arredonda pra 0,00 travava a Finalizada** (16/10/2026, achado do Arion: "a
   produção não está conseguindo finalizar as produções, dá erro" — "violates check constraint
   lote_enderecos_bags_check" ao confirmar a 176532, MEIOBAG de 1 bag do SV1131036260726-4).
   `lote_enderecos.bags` é `numeric(10,2)` com CHECK `bags > 0`: a baixa pôs 412,5 ÷ 413 = 0,9988
   bag no TSI Entrada (gravado 1,00) e o consumo na Finalizada tirou os mesmos 0,9988 — sobrou
   0,0012, acima do 0,0001 que o `mapa_tsi_somar` usava como "zerou", mas 0,00 na coluna, e o
   UPDATE caía no CHECK. Migração `tsi-bags-arredonda.sql` (aplicada; bases vivas):
   `mapa_tsi_somar` e o desconto do endereço A–E em `baixar_lote` **arredondam na escala da coluna
   (2 casas) ANTES de comparar com zero** — sobra que vira 0,00 apaga a linha, delta que vira 0,00
   não cria. Teste no banco (desfeito): a chamada que falhava passou a apagar a linha; +0,004 não
   cria, +0,006 vira 0,01; endereço E com 1,00 menos 0,9988 apaga. A 176532 voltou a Programada
   (Cancelar início) com a liberação intacta — é só iniciar e finalizar de novo.
   **Relatório de estoque VIVO do mapa** (19/10/2026, pedido do Arion: "preciso que seja possível
   extrair um relatório de estoque vivo do mapa"). Botão **"Estoque vivo (.xlsx · N)"** no cabeçalho
   da tela Mapa (quem vê o mapa exporta; nada é gravado): uma linha por combinação lote +
   tratamento com saldo em `lotes_mapa` — Cultivar · Lote · Tratamento · Embalagem · PMS · Peso do
   bag · Saldo (bags) · Peso (kg) · Armazém A–E · TSI Entrada · TSI Saída · Sem endereço ·
   Endereços ("A 3 Q05: 10 · TSI Entrada: 15", "~" quando é rateio) · Destinação · Classificação ·
   Peneira · Categoria · Situação ("aguardando contagem (fora da grade)" pra combinação marcada no
   inventário — entra na planilha sinalizada, embora fique fora da grade — e "endereço sem contagem
   (rateado)"). **A repartição por armazém usa as MESMAS alocações da grade** (`alocar` do Mapa:
   contagem explícita vale, o resto rateia entre os endereços sem contagem), então a planilha bate
   com a tela posição a posição; "Sem endereço" = saldo − o que os endereços explicam. Com filtro
   ativo no mapa (cultivar/tratamento/embalagem/destinação/classe/lote) exporta só o que casa, com
   `-filtrado` no nome e a contagem no botão. Domínio puro `estoqueVivo(lotes, alocacoes)` em
   `src/dominio/estoqueVivo.ts` (testado: repartição, rateio com "~", arredondamento em 2 casas,
   endereço que soma mais que o saldo não fica negativo, ordem cultivar → branca antes do tratado →
   lote, marcada entra sinalizada). O cartão "Saldo do SAP" ganhou a linha **"Estoque vivo: N bags
   (X t) em M combinações — branca · tratada · A … E · TSI Entrada · TSI Saída · sem endereço"**, os
   mesmos totais da planilha. É a foto do mapa AGORA — não é o inventário (contagem congelada) nem
   o SAP; pra cruzar com o SAP continua o relatório dos armazéns da tela Inventário.
   **Estorno de baixas do mapa — ajustes e exclusões** (20/10/2026, pedido do Arion: "foram
   realizadas diversas baixas de estoque direto no mapa do dia 19/10, precisamos de uma forma de
   realizar o estorno destas baixas, pois foram executadas de maneira incorreta. O saldo excluído do
   lote com tratamento e quantidade de BIGBAGS deve ser retornado"). Achado no banco: 19/10 teve
   **52 linhas em `mapa_ajustes`, −333 bags** — 31 exclusões "Excluído do mapa: Carregado — saiu do
   galpão" (Eduardo/Francisco, a baixa do carregado no tablet) e 21 ajustes com OC/CARGA; a exclusão
   zera a linha de `lotes_mapa` (não apaga) e APAGA os endereços sem guardar onde estavam, e 3
   combinações já estavam NEGATIVAS por consumo de ordem depois da exclusão. **O rastro é a única
   fonte do desfazer.** Decisões dele: o saldo volta **pro endereço de origem quando se sabe** (o do
   próprio ajuste; na exclusão, o último contado no inventário antes dela — 29 das 31 têm, nas
   contagens de 18/10 —, mostrado pra confirmar/trocar; sem nenhum, "Sem localização"); **quem
   estorna é quem ajusta** (`mapa/ajustar`); **ele escolhe na tela** o que estornar. Migração
   `mapa-estorno-ajuste.sql` (aplicada): `mapa_ajustes.estorno_de` (na linha de estorno, aponta pra
   original), `estornado_em/por` (na original); RPC **`estornar_ajuste_mapa(ajuste, motivo, armazém,
   bloco, quadra)`** (DEFINER): trava a linha, recusa já estornada / estorno de estorno / motivo vazio
   / combinação que sumiu do mapa / saldo que ficaria negativo (estorno de ajuste POSITIVO); soma
   `−delta` em `lotes_mapa`; endereço só A–E completo (mesma régua do `ajustar_saldo_mapa`, arredondando
   em 2 casas — rastro de "esvaziado" só tem a letra e aí só o saldo muda; nunca TSI); grava a linha de
   estorno ("Estorno de dd/mm HH:MM (motivo original): motivo") e carimba a original. Teste no banco
   (desfeito, dados reais de 19/10): 4260083 · FTZ ELITE −5 → saldo 5 em B 22 Q3; estornar de novo e
   estornar o estorno recusam; SV0311035760277 −21 com saldo −12 → 9; +3 com saldo 0 recusa.
   **Tela**: o cartão "Ajustes de estoque" do Mapa ganhou **Dia** (`<input type="date">`, vazio = 50
   últimos; com dia, todos do dia — `listarAjustesMapa({de, ate})`, `intervaloDoDiaLocal`), chips
   Todos · Exclusões · Ajustes · Estornos (`filtrarAjustes`), coluna **Quem** (`listarNomesUsuarios`),
   coluna **Estorno** (etiqueta "estornado dd/mm" / "estorno", ou checkbox + botão **Estornar** nas
   estornáveis — `podeEstornar`), "Selecionar as visíveis" e **"Estornar selecionados (N)"**.
   `ModalEstornarAjustes`: lista as linhas com o **endereço de volta sugerido** (`enderecoSugerido`:
   o do ajuste, senão `ultimoEnderecoContado` em `inventario_itens`, senão "Sem localização"), motivo
   (prefill "Baixa lançada por engano"); com UMA linha, armazém/bloco/quadra editáveis (pré-preenchidos
   com a sugestão; vazio = só o saldo); com várias, a sugestão vale como está. Uma RPC por linha, em
   sequência — falha no meio para, diz quantas entraram e recarrega. Domínio puro
   `src/dominio/estornoAjuste.ts` (testado). O dia do filtro fica num ref porque `recarregar` roda do
   realtime com o closure velho. Inventário, cargas e `mapa_movimentos_tsi` não mudam no estorno.
   **"Armazém TSI" dentro do mapa, sem bloco nem quadra** (21/10/2026, pedido do Arion: "criar um
   mapa para o TSI, como se fossem os outros armazéns, sem quadra, bloco etc. — só precisamos saber o
   que temos lá dentro"). Os dois cartões soltos de 14/10 ("TSI Entrada — branca liberada pra
   tratar" e "TSI Saída — produzido, aguardando endereçamento", acima de "Sem localização") saíram
   e viraram o **ARMAZÉM TSI** no cartão "Mapa (visão superior)", logo depois do E, com a mesma
   moldura dos armazéns A–E (cabeçalho com bags, lotes e "N encontrado(s)" com filtro) — no lugar da
   grade bloco × quadra, a lista do que está dentro em duas partes, **Entrada · branca a tratar** e
   **Saída · produzido a endereçar**, cada uma com total (Lote · Cultivar · Tratamento · Emb. · Bags,
   destinação em vermelho, larguras fixas pra as duas tabelas alinharem). Por linha: **Devolver ao
   armazém** / **Endereçar** (o `ModalMover` de sempre, como nos cartões antigos) e **detalhes**, que
   abre o `ModalPosicao` só daquele lote (`Posicao.lote` = `chaveDe`; título "Armazém TSI · Entrada/
   Saída") com Mover, Endereços, Ajustar, Excluir e mandar pra carga. Respeita o filtro do mapa como a
   grade (casa = verde, o resto apaga). Componente `ArmazemTsi` em `Mapa.tsx`; nada no banco mudou.
   No dia: Entrada 5 lotes / 65,5 bg, Saída 71 lotes / 336 bg. **Achado junto, corrigido**: o editor
   de endereços (`ModalEnderecos`) punha a linha TSI do lote como linha editável, o
   `normalizaEndereco` (só A–E) a recusava e o **Salvar travava** em todo lote que estava no TSI e no
   galpão ao mesmo tempo (2 combinações hoje); agora a linha TSI aparece como informação ("No TSI:
   TSI Saída 7 bg — fica como está") e volta junto no Salvar (o `salvarEnderecos` substitui tudo).
   Ninguém endereça NO TSI pela tela — continua sendo só o banco (baixa, apontamento, conferência).
   **Marcar lote como DESCARTE direto no mapa** (03/11/2026, pedido do Arion: "preciso marcar
   alguns lotes como descarte, no mapa, como podemos fazer?"). Antes, o único caminho era o
   lançamento "fora da lista" do inventário com "É DESCARTE" (havia 10 lotes assim). Agora quem
   ajusta o mapa (`mapa/ajustar`: PCP, Logística, Gestor) tem o botão **Descarte** no cabeçalho do
   cartão "Saldo do SAP" (busca por lote/cultivar/tratamento, escolhe **vários** lotes, motivo com
   atalhos) e, no detalhe de cada lote (`ModalPosicao`, inclusive o do Armazém TSI), **Descarte** /
   **Tirar do descarte**. A marca é a destinação `DESCARTE` — a mesma do inventário —, então o que
   já reagia a destinação vale sem mudar nada (vermelho no detalhe, aviso forte no loteamento de
   carga, filtro "Destinação", estoque vivo, snapshot da carga); o saldo não muda. Linha "descarte
   desde dd/mm · motivo" no detalhe e "· descarte N bags em M lotes" no resumo do estoque vivo.
   Migração `mapa-descarte.sql` (bases VIVAS): `lotes_mapa.descarte_em/por/motivo` e
   `destinacao_antes_descarte`; rastro `mapa_descartes` (marcar/desmarcar, motivo, destinação
   anterior, bags; leitura `mapa/ver`, escrita só pelas RPCs); RPCs DEFINER
   `marcar_descarte_mapa`/`desmarcar_descarte_mapa` (recusam motivo vazio, combinação inexistente,
   marcar o já marcado e desmarcar o que não é descarte). **Três funções apagariam a marca e foram
   protegidas**: `enriquecer_tratados` e `substituir_brancas_mapa` (upload do SAP regravava a
   destinação — agora a do SAP vai pra `destinacao_antes_descarte`) e `inventario_mapa_tira` (tirar
   o último descarte da contagem devolvia a destinação do SAP — agora não mexe em `descarte_em`
   preenchido). Desmarcar volta à destinação de antes (ou à última do SAP); descarte vindo do
   inventário/SAP desmarcado fica sem destinação. Front robusto à janela pré-migração:
   `listarLotesMapa` cai de nível (descarte → marca do inventário → nenhuma) em erro 42703.
   Domínio puro `src/dominio/descarte.ts` (`ehDescarte` — qualquer grafia, inclusive o "Descarte"
   do SAP —, `candidatosDescarte`, `resumoDescarte`; testado). Teste no banco (desfeito): marcar
   COMIGO → DESCARTE com "antes" guardado; upload de brancas com destinação nova manteve DESCARTE e
   guardou a nova; desmarcar voltou à nova; tratado + `enriquecer_tratados` idem; descarte do
   inventário desmarcado ficou sem destinação; recusas conferidas; 5 linhas de rastro.
   Aplicada em 03/11 com autorização explícita do Arion: a CLI do Supabase (3.0) passou a pedir
   `--yes` pra qualquer escrita em produção e o modo automático barra sem a liberação dele. No dia:
   11 lotes com destinação descarte (10 do inventário + 1 "Descarte" do SAP), nenhum marcado à mão.
   **Histórico INTEIRO de baixas, com peso e total por lote** (07/12/2026, pedido do Arion: "as
   baixas de estoque, na tela de MAPA, estão mostrando apenas as últimas 50, eu preciso ver todas as
   baixas" e "nesta lista de baixa, contenha o peso total baixado de cada lote e quantidade de bags,
   com a data também"). O cartão virou **"Baixas e ajustes de estoque"**: `listarAjustesMapa`
   paginado (2.304 linhas de 04/10 a 07/12 — o PostgREST corta em 1.000), sem o corte de 50; o
   filtro de um dia virou **De/Até** (vazio = todo o histórico; trocados valem invertidos; botões
   Hoje e Todo o histórico), **busca** (lote, cultivar, tratamento ou motivo, sem acento) e chip
   novo **Baixas** (delta < 0 que não é estorno — `filtrarAjustes`). Cada lançamento ganhou
   **Cultivar** e **Peso (kg)** = bags × `peso_bag_kg` da combinação no mapa HOJE (o rastro só
   guarda bags; a linha zerada pela exclusão continua no banco com o peso — `listarPesosMapa` lê
   TODAS as combinações, inclusive as de bags 0, que o `listarLotesMapa` não traz). Visão **"Total
   por lote"**: por lote + tratamento, nº de baixas, bags baixados, peso baixado, os dias ("18/10 a
   25/10 (5 dias)") e a última baixa, mais recente primeiro, com total no rodapé. A linha de resumo
   e os totais contam só baixa **efetiva** (a estornada sai, e é contada à parte; lote sem peso do
   bag fica fora do kg e é contado). A tela desenha 300 linhas por vez ("Mostrar mais"/"Mostrar
   todos" — os totais já contam todas) e **Exportar .xlsx** leva a visão da tela (cada lançamento
   com Data/Hora/Quem/Peso do bag/Peso, ou o total por lote). O histórico **saiu do recarregar a
   cada evento do mapa**: tem realtime próprio em `mapa_ajustes` (agrupado em 1,5 s) e as ações da
   tela recarregam junto (`recarregar(comAjustes = true)`; o realtime do mapa chama
   `recarregar(false)`). Domínio puro `src/dominio/baixasMapa.ts` (testado). No dia: 2.032 baixas
   efetivas, 22.043,5 bags, 14.690,6 t em 1.109 combinações; 29 baixas sem peso do bag.

6e. **Pesagem — checklist de carregamento com conferência de peso** (14/09/2026, especificação
   funcional do Arion; substitui a planilha `Checklist_Carregamento_Pesagem.xlsx` com as MESMAS
   regras, para três operadores da balança ao mesmo tempo). Tela própria, recurso `pesagem`,
   **totalmente separada da montagem de carga do Mapa** (decisão do Arion — `cargas_montadas`
   tem placa/tara/peso, mas não se cruza nem pré-preenche). Tabelas `tipos_veiculo` (nome +
   PBT máximo legal em kg, 7 tipos semeados: Rodotrem 74.000 · Bitrem 57.000 · LS Simples
   41.500 · LS Trucada 48.500 · LS 4 Eixos 58.500 · Truck 23.000 · Bitruck 29.000),
   `parametros_pesagem` (linha única: tolerância legal 5% — Lei 7.408/85 — e tolerância da
   ordem 0,5%) e **`pesagens`** (não `carregamentos`: esse nome já é a foto legada da
   SimpleAgro). Migração `pesagem.sql`. Tudo em kg inteiros.
   **Duas etapas por veículo** (domínio puro `src/dominio/pesagem.ts`, mesma fórmula na
   função SQL `calc_pesagem` usada pela view `v_pesagens` e conferida na migração com os 6
   casos de aceite da especificação — mudou uma, mude a outra):
   (1) **Pré-conferência**, antes de carregar: `tara + ordem ≤ PBT` → SIM, senão NÃO com
   "Excede PBT em X kg" — **sem tolerância** (a tolerância legal é margem de balança, não de
   planejamento). (2) **Pesagem final**: `líquido = bruto − tara`; legislação OK (≤ PBT) ·
   ATENÇÃO (≤ PBT × 1,05) · EXCESSO; × ordem OK (|dif| ≤ 0,5%) · ACIMA · ABAIXO; **Liberado?**
   = SIM se legislação ∈ {OK, ATENÇÃO} e ordem OK, NÃO caso contrário, PENDENTE sem bruto.
   ATENÇÃO libera (está dentro da tolerância legal) mas fica visível. Comparações com EPS no
   TS (74.000 × 1,05 e 175 ÷ 35.000 não são exatos em ponto flutuante); no SQL é `numeric`.
   **O que fica congelado na linha**: `pbt_max_kg_aplicado` no INSERT (trocar o tipo antes de
   pesar recongela; depois de pesado nunca muda) e as duas tolerâncias na **primeira**
   gravação do bruto — mudar PBT ou tolerância vale só para o futuro, o histórico não muda de
   status. **Pré-conferência NÃO não bloqueia a pesagem** (decisão do Arion: "permitir com
   justificativa"): o gatilho exige observação preenchida e carimba
   `excesso_autorizado_em/por`; a linha mostra "excesso autorizado". Etapa 1 continua
   editável ("ajustar") enquanto não pesada — é o caminho para reduzir a ordem. Bruto já
   gravado só muda com `administrar` (carimba `corrigido_em/por`; `pesado_em/por` guardam a
   1ª pesagem). **Excluir** (pedido do Arion, mesmo dia; migração `pesagem-excluir.sql`):
   quem registra exclui só carregamento ainda não pesado (erro da etapa 1); pesado, só o
   administrador — com confirmação e a versão lida. **Filtro de data nasce vazio = todas as
   datas** (pedido dele: "quando não tem data, mostrar todos").
   **Concorrência otimista** (novidade no app): `pesagens.versao` inteira, incrementada pelo
   gatilho; o cliente grava com `.eq('versao', v)` lida na abertura do modal e zero linhas
   vira "alterado por outro operador — a lista foi atualizada" (`atualizarComVersao` em
   `api-pesagem.ts`). Inteiro, não `atualizado_em`: o PostgREST devolve microssegundos e
   `Date` trunca em ms. A tela lê a TABELA (realtime não emite evento de view) e calcula pelo
   domínio; `v_pesagens` (security_invoker) fica para relatório/BI. Realtime nas três tabelas.
   Tela: resumo do período (contadores da §4.5 da especificação), filtros (data padrão hoje,
   placa, ordem, tipo, chips Liberado?), lista com etiquetas coloridas e PENDENTE em âmbar
   (caminhão no pátio) na frente, modal Etapa 1 com prévia ao vivo e rascunho, modal Etapa 2
   com prévia e justificativa, cartão Parâmetros (Gestor), export .xlsx com todas as colunas.
   **Peso da ordem virou OPCIONAL** (21/09/2026, pedido do Arion: "não permite salvar sem o
   peso da ordem, passe a permitir" — nem sempre esse peso está à mão na balança). A tara
   continua obrigatória (define a capacidade líquida do veículo, sozinha). Sem tratamento
   isso quebraria dois lugares, achados ANTES de mexer: (1) `status_ordem` caía no mesmo
   balde de "ainda não pesou" que `AGUARDANDO`, então um caminhão pesado sem peso da ordem
   ficava **PENDENTE pra sempre**, sem botão nenhum pra resolver; (2) o `CASE` de
   `status_ordem` em `calc_pesagem` comparava `NULL` com `<=`/`>` (sempre "desconhecido" em
   SQL, nunca `FALSE`) e caía pelo `ELSE` em `'DIVERGENTE_ABAIXO'` por engano —
   `v_pesagens` reportaria "não liberado, abaixo da ordem" pra quem só não informou o peso.
   **Novo status `SEM_ORDEM`** (`StatusOrdem`, igual dos dois lados — TS e `calc_pesagem`,
   SQL) cobre exatamente isso: nunca é OK nem divergente, é só "não dá pra comparar".
   **Decisão do Arion sobre o Liberado**: sem peso da ordem, ele sai **só pela legislação**
   (`liberado = SIM` quando `statusLegislacao` é OK/ATENÇÃO e `statusOrdem` é OK **ou**
   `SEM_ORDEM`) — o caminhão não fica refém de um dado que ninguém preencheu, mas a
   legislação (PBT/tolerância) continua barrando normalmente. `peso_ordem_kg` vira
   `number | null` em toda a cadeia (`PesagemBase`, `PesagemLinha`, `Etapa1`) e a coluna no
   banco perde o `not null` (migração `pesagem-ordem-opcional.sql` — o `check (peso_ordem_kg
   > 0)` não precisou mudar: `NULL` nunca viola um CHECK, só `FALSE` viola). Pré-conferência
   (etapa 1) continua `INCOMPLETO` sem o peso da ordem — não dá pra saber se cabe no
   veículo sem ele —, só a mensagem passou a distinguir "falta a tara" de "falta a ordem"
   em vez de sempre pedir as duas. `resumoPesagens` ganhou `ordemSemInfo` (não conta como
   `ordemDivergente` — informação ausente não é problema) e o cartão "× Ordem" mostra
   "· N sem ordem" só quando > 0.
6f. **Endereçamento planilha** (18/09/2026, pedido do Arion: "a planilha é dinâmica, tem como
   colocar uma aba dentro do app com o nome 'ENDEREÇAMENTO PLANILHA' e ir atualizando conforme
   ela atualiza ou um botão pra atualizar?"). Espelho de **leitura** da aba `Lote PA` da
   planilha Google "Produção 2026", onde a operação anota à mão em que armazém/bloco/quadra
   cada lote está. **Não é o Mapa** e não grava nada — nem no TSI nem na planilha; a tela avisa
   isso em destaque, porque duas verdades no mesmo sistema é o risco humano caro aqui.
   **Atualiza só pelo botão** (decisão dele), com uma exceção: sem foto guardada, busca uma vez
   ao abrir, senão a tela nasceria vazia. A última foto fica em `localStorage`
   (`tsi.enderecamento.foto`, `src/lib/fotoEnderecamento.ts`, molde do `ajusteFicha`): abre
   instantânea, e **falha de busca nunca apaga a foto anterior** — o erro vai em cima, a lista
   antiga fica embaixo com a hora dela.
   **A regra do "mais fácil" é do Arion e o galpão confirma**: dentro do MESMO bloco, quadra de
   número MAIOR fica junto do portão (a aba "MO AZ A" da planilha desenha os blocos 41D e 42D
   cercando o PORTÃO 08 pelas quadras 8 e 9). É a mesma regra da grade do Mapa. **Posição** =
   1 + nº de linhas do bloco com quadra estritamente maior, então empate divide a posição e a
   seguinte pula (4,3,3,2,1 → 1º,2º,2º,4º,5º); **bags na frente** = soma dos bags em quadras
   maiores, fora os do próprio lote (ele não é obstáculo de si mesmo) e fora os empatados (esses
   estão do lado, não na frente). Quadra não numérica ou endereço incompleto fica **sem posição**
   e vai pro fim — nunca aparece como 1º.
   **A unidade é a LINHA (lote + tratamento + endereço), não o lote**: 123 lotes estão em mais de
   um lugar ao mesmo tempo. Linha idêntica repetida soma os bags e vira item do cartão
   "Problemas na planilha", junto com endereço incompleto e quadra ilegível — o cartão vira lista
   de tarefa pra operação corrigir lá na planilha.
   **Coluna pelo NOME, nunca pela letra** (mesma lição da SimpleAgro, §4), e a linha do cabeçalho
   é DESCOBERTA, não fixa — hoje é a 5ª. Nome repetido: vence a **primeira** ocorrência, e
   **exato ganha de normalizado**, porque `AZ` aparece 3× e `SALDO` colide com um `saldo`
   minúsculo das colunas auxiliares de fórmula; sem essa precedência, renomear a coluna de dado
   fazia a auxiliar assumir o lugar em silêncio. **O filtro é lote + saldo, NUNCA data**: exigir
   data escondeu 3 lotes com saldo do primeiro relatório entregue (`SV0321026260777`,
   `SV0271046760629`, `11149P1630`). Bloco passa por `normalizaBloco` (`5D` e `05D`
   são o mesmo bloco). Domínio puro em `src/dominio/enderecamento.ts` e
   `src/dominio/importacao/planilhaEnderecamento.ts`; parser de CSV próprio em
   `src/dominio/importacao/csv.ts` (o primeiro do projeto — todo o resto é .xlsx).
6g. **Relatório gerencial** (07/10/2026, pedido do Arion: "um relatório gerencial, onde vou
   inserir data, quantidade de veículos carregados, bags carregados, veículos descarregados e
   veículos que sobraram no pátio; o sistema deverá ir somando pra saber o acumulado da semana em
   bags e veículos carregados. E também um relatório gerencial simples de produção, planejado vs
   executado. Cuidado ao passar a programação cascata pra não deixar o dia 100%"). Tela
   `src/telas/Gerencial.tsx` (menu "Gerencial", depois de Indicadores), domínio puro
   `src/dominio/gerencial.ts`, dados `src/dados/api-gerencial.ts`, migração `gerencial.sql`
   (aplicada). **Semana de segunda a domingo** (`semanaDe`), navegável (anterior/próxima/esta
   semana/escolher um dia).
   **Carregamento** — tabela `relatorio_carregamento` (uma linha por dia, PK `dia`; os quatro
   números são opcionais — vazio = não informado, ≠ zero; carimbo de quem/quando por gatilho;
   realtime). O PCP digita na própria linha do dia e salva na linha (Enter também); dia futuro
   fica travado. **Acumulado da semana** (`carregamentoDaSemana`) soma só veículos e bags
   CARREGADOS, de segunda até o dia; descarregados somam só no total da semana, e pátio é foto
   do fim do dia — não soma, o rodapé mostra o último informado.
   **Produção · planejado × executado** — sem coluna nova: sai de `ordens`, `v_ordem_tempos`
   (fim real) e `ordem_reprogramacoes`. O problema que ele apontou: "se eu empurrar as ordens
   não feitas pra frente, o total planejado do dia vai ser sempre igual ao executado" — a
   cascata reescreve `data_prog`. Regra (`noPlanoDoDia`): a ordem está no plano do dia se não
   tinha terminado quando ele começou (07:30) e está programada pra ele, OU **saiu dele pra um
   dia seguinte (ou pro pool) depois das 07:30 daquele dia** — o histórico da mudança mostra.
   A empurrada conta nos dois dias (coluna "Empurrado p/ frente" no de origem). Adiantada (foi
   pra um dia ANTERIOR) não conta no de onde saiu. **Congelar o plano às 07:30 foi descartado**
   com dado real: a maioria das ordens nasce no próprio dia em que roda (30/09: 17 de 22; 02/10:
   18 de 18), então o "plano das 07:30" saía quase vazio. **Executado** = terminou no dia de
   produção (07:30–03:00, `diaDeProducao(fim)`), inclusive adiantada; tonelada produzida =
   `peso_t × bags_produzidos ÷ bags`. **Do planejado** = das ordens do plano, as que terminaram
   no próprio dia → **aderência** (do planejado ÷ planejado); "executado ÷ planejado" fica ao
   lado. Dia que ainda não começou não tem %. **Semana** (`producaoDaSemana`): cada ordem conta
   UMA vez (a empurrada de segunda pra terça está no plano dos dois dias); entra também a
   programada pra um dia da semana e adiantada dentro dela (`noPlanoDaSemana`). Conferido com
   o banco: 03/10 tinha 199,3 t no plano e 104,4 t programadas hoje (110,7 t empurradas), 89 t
   executadas; 06/10, 179 t planejadas × 154,8 t programadas hoje = 154,8 t executadas — o
   "100%" que a cascata mostrava. Export .xlsx dos dois cartões.
   **Alterou o recurso**: `tem_acao` recriada (base `pesagem.sql`) com `gerencial`.
7. **Cadastros** — máquinas, turnos, embalagens, químicos (com densidade), receitas (dose · densidade ·
   volume · peso de balança), motivos de parada, lotes.

**Navegação sobrevive à recarga** (12/09/2026 — "as telas ficam atualizando e abrem em
outra página"): a vista ativa vai pro **hash da URL** (`#expedicao`, `#painel`, `#chamada`)
e pro `localStorage` `tsi.tela` (`src/lib/telaAtiva.ts`) — F5 e aba descartada pelo tablet
voltam pela URL; o atalho da tela inicial (URL limpa) volta pelo storage; sem nada, Execução.
Só a AÇÃO do usuário grava (clique no menu, abrir/fechar painel), nunca a montagem, porque o
supabase-js usa o mesmo hash no link de recuperação de senha e o limpa na inicialização; só
id de vista conhecido é aceito. **Renovar o token não remonta o app**: `AuthProvider` guarda
o id do usuário carregado e, no mesmo usuário (TOKEN_REFRESHED, foco), reatualiza perfil e
matriz em silêncio — antes cada renovação passava pelo "Carregando…" e desmontava a tela
inteira (filtros, modal, inventário em contagem). Leitura silenciosa que falha mantém o que
já tinha (matriz virando `[]` tirava tela do menu e o App trocava de tela sozinho). **Chunk
velho depois de deploy** (`vite:preloadError` em `main.tsx`) recarrega sozinho, na mesma
tela, no máximo 1× a cada 30 s.

---

## 7. Pendências de especificação (decidir com o cliente)

- **Qualidade reprovada**: hoje é só um carimbo. Retrabalho? Bloqueio do lote? Nova ordem?
- **Estoque de químicos**: RESOLVIDO na aba MRP (27/08/2026) — upload do export do SAP
  (Quimicos.xlsx, uma linha por lote; só o armazém `VEN_GER` entra), foto por carga em
  `estoque_quimicos` (migração `estoque-quimicos.sql`; quem lê usa SÓ a carga vigente,
  lição do bug do estoque PA multiplicado). O cruzamento com a necessidade é por NOME
  em 3 níveis (`cruzarEstoqueQuimico`) — o código do item no SAP NÃO bate com o do app
  (INS00004 lá é RIZOLIQ, aqui era KELMAX). Líquido compara em L, pó em kg; colunas
  "Em estoque"/"Falta comprar" (firme e com aguardando) na tabela de necessidade.
  Segue em aberto só o alerta pró-ativo contra a programação da semana.
  **Auditoria do MRP** (12/10/2026, pergunta do Arion: "os cálculos de MRP estão corretos?").
  A fórmula por produto estava certa (dose × kg de semente; ml/100 kg → L, g/100 kg → kg; os 20
  produtos casaram com o estoque, nenhum em ml sem densidade), mas o **"falta comprar" saía
  menor**: o balanço TIRA as ordens abertas do "falta produzir" e o MRP só olhava o falta
  produzir — o químico das ordens já criadas sumia, embora ainda esteja no estoque do SAP.
  Decisão dele: entra o químico de **TODA ordem não apontada** (o SAP baixa o químico no
  lançamento AGROTIS; até a Qualidade apontada o SAP ainda conta o que a ordem gastou), pelo
  peso REAL da ordem (`v_ordens.peso_kg`, com lote e kg a tratar; `listarOrdensMrp`, paginada) —
  inclusive fora do estoque (sacaria gasta químico igual). `calcularMrp(…, { ordens, pms })`:
  `NecessidadeProduto.totalKgOrdens/totalLOrdens/ordens[]`, `necessidadeNativa` ganhou `ordens`
  (total = ordens + firme + aguardando) e o `cruzarEstoqueQuimico` compara **ordens + firme**
  (e + aguardando) com o estoque. Em 12/10, com 15 ordens abertas (71,4 t): Kelmax 1.230,6 →
  1.255 L a comprar, Fortenza 107,6 → 132,3, Victrato 139,8 → 152 — na safra o furo era de
  centenas de ordens. **Peso do bag da demanda sem lote** (2ª decisão dele): era a referência
  fixa 850/425 kg, e a média real das ordens desde agosto era 812 kg o BAG e 388 o meio bag;
  agora `pmsReferencia(lotes)` = PMS médio dos lotes brancos em estoque **do cultivar**,
  ponderado pelas sementes (Σ kg ÷ Σ kg/PMS — por bag misturaria saco de 200 mil com bag de 5
  mi), × fator da embalagem (`pesoBagDaDemanda`: peso fixo → cultivar → média dos lotes →
  850/425); a tabela de demanda mostra o "Bag (kg)" usado, com "*" quando não veio do
  cultivar (em 12/10: 181 combinações pelo cultivar, 9 pela média). **Embalagens do mesmo
  produto no SAP somam**: "DISCO BLACK L 1906 1000L" e "DISCO BLACK L1905 500 L" (1.500 L)
  ficavam fora porque o nome exato vencia — o nível 1 do casamento passou a aceitar o exato
  mais o nome seguido de sufixo SÓ de embalagem (`SUFIXO_EMBALAGEM`: "L 1906 1000L", "500 L",
  "1000L BRA", "12X1L"); "F PLUS"/"(inativo)" continuam nos níveis seguintes. Tela: cartão
  "Ordens abertas", colunas "Ordens abertas · Falta produzir · Aguardando · Total", o
  "detalhar" lista as ordens (azul) antes das combinações, e o export ganhou a coluna.
  Conferido montando a tela com os dados reais num harness local.
- **Etiquetas**: a planilha antiga tinha ~15 abas de etiquetas; ficaram fora do escopo —
  EXCETO a **etiqueta DM** (25/08/2026): menu "Etiqueta DM ▾" no detalhe da ordem
  (`imprimirEtiquetaDm` em `exportar.ts`), tamanho físico 97 × 63 mm, com
  peneira/categoria vindas do saldo do SAP (`lotes_semente.peneira/categoria`, migração
  `lote-peneira-categoria.sql`), germinação 80% e pureza 99% fixos, logo em texto por
  enquanto. A DM reparte a produção em pacotes variados, então o menu tem um item por
  embalagem do cadastro e **só o peso muda** entre eles (peso fixo do cadastro, ou PMS do
  lote × fator — ex.: PMS 210 → BAG 1.050 kg, MEIO BAG 525 kg, SC10 10 kg); os demais
  campos são sempre os da ordem. Formato por sementes desabilita sem PMS no lote.
  **Ficha de químicos** (11/09/2026): formulário PRÉ-IMPRESSO da Veneza (papel 212 × 320
  mm, com logos, cabeçalhos verdes, grade e precauções já no papel) — o app imprime **só o
  texto** nas células (menu "Ficha de químicos ▾" no detalhe da ordem, `ModalOrdem.tsx`;
  `imprimirFichaQuimicos` em `exportar.ts`, `@page 212mm 320mm`, divs absolutas em mm;
  domínio puro em `src/dominio/fichaQuimicos.ts`). Células de 9 mm de altura × 48 mm
  (seções de 4 colunas) e 65 mm (OUTROS, 3 colunas); linhas no papel: Inseticida 2 ·
  Fungicida 2 · Nematicida 1 · Inoculante 1 · Outros 5 (`CAPACIDADE_FICHA`; a coluna
  DOSAGEM fica 1 cm à direita da grade uniforme, `deslocDosagem`). Dados vêm
  da receita + `produto_principios` (princípio ativo, concentração, classe — já existiam
  no cadastro de químicos): **uma linha por produto POR CLASSE** (produto fungicida +
  inseticida sai nas duas seções, princípios da mesma classe juntam com " + ");
  **dosagem sempre por 100 kg de semente**; Biologico/Outros e o que estoura a seção vão
  pra OUTROS PRODUTOS com a classe na coluna INFORMAÇÕES; **BIOLÓGICOS: = SIM quando há
  princípio de classe Biologico OU Inoculante** (decisão do Arion, 12/09/2026: só o
  Rizoliq marca SIM e continua na seção INOCULANTE; nematicida biológico como Lumialza
  fica Nematicida e não marca); produto sem princípio cadastrado sai em OUTROS sem
  informação e a tela avisa antes de imprimir. Carga inicial dos princípios em
  `supabase/seed-principios-ativos.sql` (planilha "Descrição" da Veneza + rótulos onde
  ela falhava; Grafite, Pó secante, Kelmax e Disco Black ficam sem princípio de
  propósito).
  Posições (`FICHA_QUIMICOS_LAYOUT`) começaram como estimativa pela foto — o item "Teste
  de alinhamento" imprime a grade suposta + régua de 10 mm numa ficha real e o desvio
  relatado vira ajuste SÓ nessa constante. Imprimir em 100%, sem margens.
  **Ajuste fino por impressora** (12/09/2026, depois de 9 rodadas de "sobe 3 / desce 5"
  com deploy no meio): o menu da ficha tem o painel "Ajuste fino desta impressora" — ▲▼
  de 1 mm por seção (Receita, Biológicos, Inseticida, Fungicida, Nematicida, Inoculante,
  Outros) e um horizontal geral, limite ±30 mm, salvo em `localStorage`
  (`tsi.ficha.ajuste`, `src/lib/ajusteFicha.ts`) — é da impressora ligada àquele
  computador, não do sistema; cada posto tem o seu e "Voltar ao padrão" zera.
  `aplicarAjusteFicha` (domínio, testada) soma o ajuste ao layout padrão na hora de
  imprimir; o teste de alinhamento imprime também quais ajustes estão ativos. Quem está
  na frente da impressora acerta sozinho, sem publicar nada. Se o desvio variar de folha
  pra folha com o mesmo ajuste, é papel/bandeja — a saída definitiva é o app imprimir a
  ficha inteira em papel branco (proposto, não decidido).
  **Etiqueta do lote na ficha** (17/09/2026, pedido do Arion: "imprimir a etiqueta do
  lote na ficha; vou fazer o upload da etiqueta em PDF, e ela deve ficar no espaço acima
  e à esquerda destinado à etiqueta"). O PDF é o do SimpleAgro (JasperReports): página
  de 207 × 283 pt com `/Rotate 90` = etiqueta deitada de **99,8 × 73 mm** (QR, cultivar,
  lote, categoria, safra, peneira, peso, germinação, produtor). No menu "Ficha de
  químicos ▾" há o bloco **Etiqueta do lote (PDF)**: escolhe o arquivo, o app rasteriza a
  1ª página **no navegador** com `pdfjs-dist` (chunk carregado só ali, 300 dpi —
  `src/lib/etiquetaPdf.ts`) e mostra a prévia; "girar" roda 90° (o pdf.js já aplica o
  `/Rotate` da página, então o padrão sai legível; `rotacaoSugeridaEtiqueta` só gira
  página que ainda sair de pé). A imagem entra na ficha como `<img>` absoluta no
  **tamanho real do PDF** (`FICHA_QUIMICOS_LAYOUT.etiqueta = {left 10, top 14}`, canto
  do espaço reservado no cabeçalho, que vai de 0 a 90 mm — estimativa, como as outras
  posições nasceram), e o teste de alinhamento desenha a guia da etiqueta mesmo sem PDF
  (100 × 73 mm supostos). O ajuste fino ganhou **Etiqueta do lote (vertical)** e
  **(horizontal)**, além do x geral que ela também acompanha (`AJUSTES_HORIZONTAIS` diz
  quais chaves são ◂▸). O arquivo fica **só na memória do detalhe da ordem** — nada sobe
  pro Storage, fechar o modal esquece; com etiqueta o `abrirParaImpressao` espera a
  imagem decodificar antes do `print()`.
  **Papel novo, DEITADO** (25/09/2026, foto do Arion: "a orientação da ficha de TSI mudou").
  O formulário virou paisagem (320 × 212 mm): logos e o quadro da etiqueta à esquerda,
  tabela à direita, **sem campo de receita** (só "BIOLÓGICO:" na 1ª linha da tabela), linhas
  de dados de ~6,9 mm (OUTROS ~5,5) e outra capacidade — Inseticida 2 · Fungicida 2 ·
  **Nematicida 2 · Inoculante 2 · Outros 3** (o antigo: 2·2·1·1·5). Medido na FOTO: correção
  de perspectiva pelos 4 cantos da folha (homografia) e as linhas da grade achadas pelos
  pixels (±2 mm); conferido desenhando as células do layout sobre a foto endireitada — bateu.
  Os dois papéis ficam: `ModeloFicha` = 'paisagem' (padrão) | 'retrato', e o layout saiu de
  `exportar.ts` para o domínio (`LAYOUTS_FICHA`, tipo `LayoutFicha`: página, capacidade,
  altura e top por seção, colunas com left/largura próprios — o papel novo não tem grade
  uniforme, DOSAGEM é mais estreita —, receita nula, biológicos, etiqueta, posição da nota do
  teste). O antigo continua bit a bit como calibrado em 12/09 (teste garante).
  `montarFichaQuimicos(receita, itens, capacidade)` recebe a capacidade do papel;
  `imprimirFichaQuimicos(…, { modelo })`; a fonte da quebra em 2 linhas agora sai da altura
  da célula (5,5 mm pede ~6,8 pt). Menu "Ficha de químicos ▾" ganhou o seletor **Papel:
  Nova (deitada) | Antiga (em pé)**, salvo no computador (`tsi.ficha.modelo`), e o **ajuste
  fino é POR PAPEL** — o antigo segue em `tsi.ficha.ajuste` (ninguém perde a calibração) e o
  novo em `tsi.ficha.ajuste.paisagem`; o painel esconde a linha "Receita" no papel novo
  (`linhasAjusteDoModelo`). Teste `src/lib/fichaImpressao.test.ts` gera o HTML dos dois papéis
  com uma janela falsa. **Falta calibrar na ficha real** (Teste de alinhamento + Ajuste fino),
  como o antigo nasceu; e o nome do tratamento deixou de sair na ficha porque o papel novo
  não tem onde — se precisarem, decidir o lugar.
  **Disco Black na mesma linha do Fluidus F047** (07/10/2026, pedido do Arion: "colocar o
  DISCO BLACK ao lado do Fluidus 047, pois só há espaço para 3 produtos em Outros Produtos").
  Os dois vão juntos em quase toda receita, sem princípio ativo, e com Kelmax + Premax a receita
  passava das 3 linhas de OUTROS do papel deitado — um produto ficava fora da ficha
  (`naoCouberam`; ex.: FTZ60 + RCoMoNi + Lli). `JUNTOS_EM_OUTROS` (`fichaQuimicos.ts`, hoje só
  `['FLUIDUS', 'DISCO BLACK']`, casando pelo nome sem acento/caixa) funde o par numa linha:
  produto "FLUIDUS F047 PO SECANTE + DISCO BLACK", dosagem "700 g/100 kg + 150 mL/100 kg",
  sempre o Fluidus primeiro, nos dois papéis e mesmo quando caberia. `montarFichaQuimicos`
  passou a juntar os candidatos a OUTROS, fundir os pares e SÓ DEPOIS cortar na capacidade.
  O aviso de "sem princípio" continua com os dois. Conferido no HTML gerado: a célula de 49 mm
  leva o nome numa linha a 6,7 pt (a regra de quebra da `exportar.ts`) e a dosagem cabe em 63 mm.
  **Letras menores** (mesmo dia: "diminua um pouco as letras, tem algumas fontes grandes"): toda
  célula de uma linha só saía em 10,5 pt — grande nas linhas de 6,9 e 5,5 mm do papel deitado, e
  destoando da linha juntada (6,7 pt). `fonteCelulaFicha` (domínio, testada) faz a letra seguir a
  altura da linha, ~1,24 pt por mm até 10,5: **8,5 pt nas seções, 6,8 em OUTROS, 10,1 no
  BIOLÓGICO**; a conta de quantas letras cabem antes de quebrar acompanha a fonte, e a quebra
  continua com a fonte que faz 2 linhas caberem (8 pt no máximo). O papel antigo (linhas de 9 mm)
  ficou igual: 10,5 pt e 8 na quebra. Conferido no HTML gerado: as 27 células de uma receita cheia
  (FTZ ELITE + RCoMoNi + Lli) cabem.
  **Ajuste fino na horizontal POR COLUNA** (mesmo dia: "coloque o ajuste fino pra direita e
  esquerda também" e, logo depois, "com as letras menores, as dosagens ficaram na coluna de
  informações e não de dosagem utilizada"). A posição não mudou — a letra menor deixou de invadir
  a coluna certa: a sobreposição do layout na foto do papel (25/09) bate com a grade, então o
  deslocamento é da impressão (o papel deitado nunca foi calibrado na ficha real). `AjusteFicha`
  ganhou `xProduto/xPrincipio/xConcentracao/xDosagem` (seções) e
  `xOutrosProduto/xOutrosInformacoes/xOutrosDosagem` (OUTROS), somados ao `x` geral em
  `aplicarAjusteFicha`; ajuste salvo antes delas vira 0 nelas (`normalizarAjusteFicha`). O painel
  (`AjusteFicha.tsx`) agrupa as linhas com subtítulo (`LINHAS_AJUSTE_FICHA[].grupo`): Etiqueta do
  lote · Pra cima e pra baixo · Pra esquerda e pra direita (por coluna). O caminho é imprimir o
  Teste de alinhamento em 100% (a régua de 10 mm mostra se é deslocamento ou escala de "ajustar à
  página") e acertar coluna a coluna.
- **Capacidade variável**: 12 t/h é global. Pode variar por receita/embalagem?
- **Horário previsto por ordem** (cascata a partir da sequência) — sugerido, não feito.
  O **painel modo TV** FOI feito (09/08/2026): botão "Painel TV" no cabeçalho, tela cheia,
  aberto a quem vê a Execução (`src/telas/Painel.tsx`). A aba **SAP (teste)** também existe —
  restrita por e-mail (fora da matriz de perfis), mesma lista da Edge Function `sap-teste`.

## 8. Dados de exemplo do protótipo (substituir na carga real)

Produtos, doses e **densidades** dos químicos são **fictícios plausíveis** — trocar pelas fichas
técnicas (FISPQ) reais. Densidade errada desloca todo o planejado de balança.
