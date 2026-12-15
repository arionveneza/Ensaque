import { supabase } from '@/lib/supabase'
import type { ClasseAgronomica, TipoParada, UnidadeDose } from '@/dominio/tipos'
import { diaDeProducao, duracaoParadaMaquinaS } from '@/dominio/calculos'
import type {
  PedidoConvertido, PedidoFilial, EstoquePaConvertido, LoteConvertido,
} from '@/dominio/importacao/simpleagro'
import { STATUS_APONTADA_APOS_SALDO } from '@/dominio/estoqueFuturo'
import { EMBALAGEM_PRE_LOTE } from '@/dominio/importacao/mapa'

/** Consultas e comandos das telas de Programação, Lotes, Ordens, Qualidade, Indicadores e Cadastros. */

function erro(contexto: string, e: { message: string } | null) {
  if (e) throw new Error(`${contexto}: ${e.message}`)
}

// ================================================================
// Visão de ordens (view v_ordens, com status derivado e pesos)
// ================================================================

export interface OrdemVisao {
  id: string
  numero: string
  cultivar: string
  receita_id: string
  receita_nome: string
  embalagem: string
  bags: number
  lote_id: string
  cliente: string | null
  observacao: string | null
  /** Destinação da produção — o lote tratado herda no mapa (31/08/2026). */
  destinacao: string | null
  /** Endereço de onde buscar o lote para esta ordem. */
  armazem: string | null
  bloco: string | null
  quadra: string | null
  prioridade: 'Normal' | 'Urgente'
  maquina_id: string | null
  data_prog: string | null
  /** Data prevista do caminhão (12/09/2026) — informativa. */
  data_expedicao: string | null
  seq: number | null
  /** Posição na faixa "Prioridades do dia" da célula (16/09/2026); nula = não priorizada. */
  prioridade_dia: number | null
  turno_id: number | null
  status: string
  status_efetivo: string
  peso_kg: number
  peso_t: number
  /** kg a tratar (lote em saco, 12/10/2026) — quando preenchido, é o peso_kg. */
  peso_semente_kg?: number | null
  peso_bag_kg: number
  agrotis_num: string | null
  /** Informado pela produção ao confirmar a finalização. */
  bags_produzidos: number | null
  /** Primeiro dia em que a ordem foi programada — não muda depois. */
  data_prog_original?: string | null
  /** Quantas vezes mudou de dia. */
  reprogramacoes?: number | null
  reprogramada_em?: string | null
  /**
   * Liberação DESTA ordem pela logística — por ordem, não pelo lote
   * inteiro (10/08/2026). Null = aguardando; uma ordem nova do mesmo
   * lote de outra já liberada nasce null, nunca herda a liberação dela.
   */
  lote_liberado_em: string | null
  lote_liberado_por: string | null
  /**
   * PCP confirmou a ordem programada (11/08/2026). Null = programada mas
   * ainda em rascunho — invisível para a Logística baixar o lote.
   */
  confirmada_em: string | null
  confirmada_por: string | null
  /**
   * Produção que NÃO vira estoque vendável (ex.: bags pra reensaque na
   * sacaria, 24/08/2026): fora de ordens_abertas no balanço; baixa do lote
   * e execução normais. Editável em qualquer status exceto Apontada.
   */
  fora_balanco: boolean
}

/**
 * Ordens programadas em dias que JÁ PASSARAM e nunca tocadas pela produção
 * — a faixa "Atrasadas" da Programação (03/09/2026). Busca própria, fora
 * da janela da semana: atrasada não pode sumir por navegação (o susto do
 * Arion: 13 ordens de 27/08 "sumiram" quando a semana virou).
 */
export async function listarOrdensAtrasadas(hoje: string): Promise<OrdemVisao[]> {
  const { data, error } = await supabase
    .from('v_ordens')
    .select('*')
    .eq('status', 'Programada') // status CRU: nada que a produção já tocou
    .not('maquina_id', 'is', null)
    .not('data_prog', 'is', null)
    .lt('data_prog', hoje)
    .order('data_prog')
    .limit(500)
  erro('ordens atrasadas', error)
  return (data ?? []) as OrdemVisao[]
}

export async function listarOrdens(de?: string, ate?: string): Promise<OrdemVisao[]> {
  // ordem excluída é só registro (25/08/2026) — não entra em nenhuma tela
  // de trabalho do dia a dia, só fica gravada no banco
  let q = supabase.from('v_ordens').select('*').neq('status', 'Excluida')
  if (de) q = q.gte('data_prog', de)
  if (ate) q = q.lte('data_prog', ate)
  const { data, error } = await q.order('data_prog').order('maquina_id').order('seq')
  erro('ordens', error)
  return (data ?? []) as OrdemVisao[]
}

export interface OrdemResumoReceita {
  id: string
  numero: string
  status_efetivo: string
  peso_kg: number
}

/**
 * Todas as ordens da mesma receita, com só o essencial pra somar tonelagem —
 * usada pela tela de preparo (ModalOrdem) quando a receita tem mais de 5
 * produtos e precisa de calda: a quantidade de cada produto passa a
 * considerar a soma de várias ordens, não só a que está aberta.
 */
export async function listarOrdensDaReceita(receitaId: string): Promise<OrdemResumoReceita[]> {
  const { data, error } = await supabase
    .from('v_ordens')
    .select('id, numero, status_efetivo, peso_kg')
    .eq('receita_id', receitaId)
  erro('ordens da receita', error)
  return (data ?? []) as OrdemResumoReceita[]
}

/** Ordens aguardando a Logística baixar o lote — contador da lateral. */
export async function contarLogisticaPendente(): Promise<number> {
  const { count, error } = await supabase
    .from('v_ordens')
    .select('id', { count: 'exact', head: true })
    .in('status_efetivo', ['Aguardando lote', 'Pronto para produzir'])
    .is('lote_liberado_em', null)
  erro('contar logistica pendente', error)
  return count ?? 0
}

/** Ordens em produção/parada/finalizada — ainda pedem atenção da Qualidade. */
export async function contarQualidadePendente(): Promise<number> {
  const { count, error } = await supabase
    .from('v_ordens')
    .select('id', { count: 'exact', head: true })
    .in('status_efetivo', ['Em producao', 'Parada', 'Finalizada'])
  erro('contar qualidade pendente', error)
  return count ?? 0
}

/** Ordens sem máquina (pool) — não têm data_prog, então ficam fora do filtro por período. */
export async function listarPool(): Promise<OrdemVisao[]> {
  const { data, error } = await supabase
    .from('v_ordens')
    .select('*')
    .is('maquina_id', null)
    .neq('status', 'Excluida')
    .order('numero')
  erro('pool de ordens', error)
  return (data ?? []) as OrdemVisao[]
}

export interface NovaOrdem {
  numero: string
  cultivar: string
  receita_id: string
  embalagem: string
  bags: number
  lote_id: string
  cliente?: string | null
  observacao?: string | null
  /**
   * Destinação da produção (COMIGO, Multiplicação, GDM…) — obrigatória no
   * FORMULÁRIO (31/08/2026); opcional aqui porque a importação por planilha
   * não traz o campo. O lote tratado herda no mapa quando a ordem é apontada.
   */
  destinacao?: string | null
  /** Endereço de onde buscar o lote: armazém, bloco e quadra. */
  armazem?: string | null
  bloco?: string | null
  quadra?: string | null
  prioridade?: 'Normal' | 'Urgente'
  /**
   * Quem marcou/desmarcou urgente e quando — o formulário grava junto com
   * a prioridade (12/09/2026), igual ao botão "marcar urgente" da lista.
   */
  prioridade_por?: string | null
  prioridade_em?: string | null
  maquina_id?: string | null
  data_prog?: string | null
  seq?: number | null
  /** Produção que não vira estoque (sacaria): fora do balanço de demanda. */
  fora_balanco?: boolean
  /**
   * Data prevista do caminhão desta produção (12/09/2026). Opcional e
   * informativa: aparece na lista, no detalhe, na folha impressa e no .xlsx.
   * Não é a data programada (`data_prog`, que é quando a máquina roda).
   */
  data_expedicao?: string | null
  /**
   * kg de semente a tratar quando o lote está em saco (12/10/2026): sacos ×
   * peso do saco. Nulo = bags × peso do bag da ordem (como sempre).
   */
  peso_semente_kg?: number | null
}

/**
 * Números provisórios (P1, P2...) pra quando o PCP "programa" direto do
 * painel de Demanda: gera várias ordens de uma vez, uma por lote escolhido,
 * sem ter um nº de ordem de verdade pra cada uma ainda. Únicos em todo o
 * sistema (não só na combinação cultivar/receita/embalagem) pra não confundir
 * "qual P1 é esse" quando aparecem em telas diferentes. O nº real de cada
 * ordem pode ser corrigido depois (editar, enquanto virgem).
 */
export async function proximosNumerosProvisorios(qtd: number): Promise<string[]> {
  const { data, error } = await supabase.from('ordens').select('numero').like('numero', 'P%')
  erro('numeros provisorios', error)
  let max = 0
  for (const { numero } of data ?? []) {
    const m = /^P(\d+)$/.exec(numero)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return Array.from({ length: qtd }, (_, i) => `P${max + i + 1}`)
}

export async function criarOrdem(o: NovaOrdem): Promise<void> {
  const { error } = await supabase.from('ordens').insert({ ...o, origem: 'digitacao' })
  if (error) {
    // 23505 = violação de unicidade da chave anti-duplicidade
    if (error.code === '23505') {
      throw new Error(
        `Já existe ordem com ${o.numero} + ${o.cultivar} + esta receita + ${o.embalagem}.`,
      )
    }
    throw new Error(`criar ordem: ${error.message}`)
  }
}

export interface ResultadoLote {
  criadas: number
  jaExistiam: { numero: string; motivo: string }[]
}

/**
 * Cria ordens vindas de planilha. Insere uma a uma de propósito: em lote,
 * uma única duplicata derrubaria o insert inteiro e o operador não saberia
 * qual linha causou o problema.
 */
export async function criarOrdensEmLote(lista: NovaOrdem[]): Promise<ResultadoLote> {
  let criadas = 0
  const jaExistiam: { numero: string; motivo: string }[] = []
  for (const o of lista) {
    const { error } = await supabase.from('ordens').insert({ ...o, origem: 'importacao' })
    if (!error) {
      criadas++
      continue
    }
    jaExistiam.push({
      numero: o.numero,
      motivo:
        error.code === '23505'
          ? 'já existe ordem com este número, cultivar, tratamento e embalagem'
          : error.message,
    })
  }
  return { criadas, jaExistiam }
}

/**
 * Edição de ordem que a produção ainda não tocou (a Programação também usa,
 * para máquina/dia/seq). A matriz de status decide QUANDO pode e o trigger
 * de imutabilidade no banco garante mesmo se alguém contornar a tela.
 */
export async function atualizarOrdem(id: string, campos: Partial<NovaOrdem>): Promise<void> {
  const { error } = await supabase.from('ordens').update(campos).eq('id', id)
  if (error?.code === '23505') {
    throw new Error(
      `Já existe ordem com ${campos.numero ?? ''} + ${campos.cultivar ?? ''} + esta receita + ${campos.embalagem ?? ''}.`,
    )
  }
  erro('atualizar ordem', error)
}

/**
 * Excluir vira STATUS, não DELETE (25/08/2026): a ordem some das telas de
 * trabalho, mas a linha fica — registro de que foi programada e depois
 * excluída, sem gerar saldo/ocupação. Mesma exigência de sempre (ordem
 * virgem, sem história de produção/qualidade/conferência), aplicada pela
 * RPC `excluir_ordem` no banco.
 */
export async function excluirOrdem(id: string): Promise<void> {
  const { error } = await supabase.rpc('excluir_ordem', { p_ordem: id })
  erro('excluir ordem', error)
}

/**
 * Marca/desmarca a produção da ordem como fora do estoque (sacaria).
 * Editável em qualquer status exceto Apontada (o front esconde o botão lá;
 * depois de apontada a ordem já saiu do balanço sozinha). RLS + o catch-all
 * de fn_ordens_por_acao exigem ordens/editar.
 */
export async function definirForaBalanco(id: string, valor: boolean): Promise<void> {
  const { data, error } = await supabase
    .from('ordens')
    .update({ fora_balanco: valor })
    .eq('id', id)
    .select('id')
  erro('marcar fora do estoque', error)
  if ((data ?? []).length === 0) {
    throw new Error('marcar fora do estoque: o banco não alterou nenhuma linha — seu perfil não tem a ação Editar ordens')
  }
}

export async function definirPrioridade(
  id: string,
  prioridade: 'Normal' | 'Urgente',
  usuarioId: string,
): Promise<void> {
  const { error } = await supabase
    .from('ordens')
    .update({
      prioridade,
      prioridade_por: usuarioId,
      prioridade_em: new Date().toISOString(),
    })
    .eq('id', id)
  erro('definir prioridade', error)
}

/**
 * Regrava a faixa "Prioridades do dia" de uma célula (máquina × dia) inteira,
 * na ordem recebida — RPC atômica; posição = índice + 1. Lista vazia limpa.
 */
export async function definirPrioridadesDia(
  maquinaId: string,
  dia: string,
  ordemIds: string[],
): Promise<void> {
  const { error } = await supabase.rpc('definir_prioridades_dia', {
    p_maquina: maquinaId,
    p_dia: dia,
    p_ordens: ordemIds,
  })
  erro('definir prioridades do dia', error)
}

/** Move/reordena uma ordem no quadro. */
export async function reprogramar(
  id: string,
  maquinaId: string | null,
  dia: string | null,
  seq: number | null,
): Promise<void> {
  const { error } = await supabase
    .from('ordens')
    .update({ maquina_id: maquinaId, data_prog: dia, seq })
    .eq('id', id)
  erro('reprogramar ordem', error)
}

export async function aplicarAtribuicoes(
  lista: { ordemId: string; maquinaId: string; dia: string; seq: number }[],
): Promise<void> {
  for (const a of lista) {
    await reprogramar(a.ordemId, a.maquinaId, a.dia, a.seq)
  }
}

/**
 * PCP confirma a ordem programada — só a partir daqui ela aparece para a
 * Logística baixar o lote (decisão de 11/08/2026). Dar máquina/dia não
 * bastava: a ordem ficava visível para baixa sem revisão nenhuma do PCP.
 * Requer supabase/confirmar-ordem-programada.sql aplicado.
 */
export async function confirmarOrdem(id: string, usuarioId: string): Promise<void> {
  const { error } = await supabase
    .from('ordens')
    .update({ confirmada_em: new Date().toISOString(), confirmada_por: usuarioId })
    .eq('id', id)
  erro('confirmar ordem', error)
}

// ================================================================
// Calendário — turnos de cada dia
// ================================================================

/** Uma exceção do calendário. Dia sem linha aqui roda os dois turnos. */
export interface DiaProducao {
  data: string
  turno1: boolean
  turno2: boolean
  observacao: string | null
}

/**
 * Só as exceções, no período pedido.
 *
 * Duas tolerâncias de propósito: devolve lista vazia se a tabela ainda não
 * existir (o front vai ao ar antes do SQL, e a Programação não pode depender
 * disso para abrir) e entende o formato antigo, em que a coluna guardava a
 * QUANTIDADE de turnos em vez de quais — assim a tela funciona na janela
 * entre publicar o front e rodar a migração.
 */
export async function listarDiasProducao(de: string, ate: string): Promise<DiaProducao[]> {
  const { data, error } = await supabase
    .from('dias_producao')
    .select('*')
    .gte('data', de)
    .lte('data', ate)
  if (error) {
    if (error.code === '42P01' || error.message.includes('dias_producao')) return []
    erro('calendário de turnos', error)
  }
  return (data ?? []).map((d: Record<string, unknown>) => ({
    data: d.data as string,
    turno1: 'turno1' in d ? Boolean(d.turno1) : Number(d.turnos ?? 2) >= 1,
    turno2: 'turno2' in d ? Boolean(d.turno2) : Number(d.turnos ?? 2) >= 2,
    observacao: (d.observacao as string) ?? null,
  }))
}

/**
 * Define quais turnos um dia roda. Rodar os dois é o padrão, então marcar
 * um dia assim APAGA a exceção em vez de gravá-la — o calendário guarda só
 * o que foge da regra e não vira um registro por dia do ano.
 */
export async function definirTurnosDoDia(
  data: string,
  turno1: boolean,
  turno2: boolean,
  usuarioId: string,
  observacao?: string | null,
): Promise<void> {
  if (turno1 && turno2 && !observacao) {
    const { error } = await supabase.from('dias_producao').delete().eq('data', data)
    erro('limpar turnos do dia', error)
    return
  }
  const { error } = await supabase.from('dias_producao').upsert(
    {
      data,
      turno1,
      turno2,
      observacao: observacao ?? null,
      alterado_em: new Date().toISOString(),
      alterado_por: usuarioId,
    },
    { onConflict: 'data' },
  )
  erro('definir turnos do dia', error)
}

/** Histórico de mudanças de dia/máquina de uma ordem. */
export interface ReprogramacaoLinha {
  id: string
  ordem_id: string
  de_dia: string | null
  para_dia: string | null
  de_maquina: string | null
  para_maquina: string | null
  ts: string
}

export async function listarReprogramacoes(ordemId?: string): Promise<ReprogramacaoLinha[]> {
  let q = supabase
    .from('ordem_reprogramacoes')
    .select('id, ordem_id, de_dia, para_dia, de_maquina, para_maquina, ts')
    .order('ts', { ascending: false })
  if (ordemId) q = q.eq('ordem_id', ordemId)
  const { data, error } = await q.limit(500)
  if (error) {
    if (error.code === '42P01' || error.message.includes('ordem_reprogramacoes')) return []
    erro('histórico de reprogramação', error)
  }
  return (data ?? []) as ReprogramacaoLinha[]
}

// ================================================================
// Lotes de semente
// ================================================================

export interface LoteSementeLinha {
  id: string
  cultivar: string
  /** Como veio da origem. 'SEM TSI' = semente crua, ainda a tratar. */
  tratamento: string | null
  pms: number | null
  peso_bag_kg: number
  bags_disp: number | null
  status: 'Em estoque' | 'Baixado'
  devolver: boolean
  /** Quem baixou e quando — o banco grava desde a primeira baixa, mas a
   *  tela nunca mostrava; "quem baixou este lote?" só tinha resposta via SQL. */
  baixado_por: string | null
  baixado_em: string | null
  /** Fora do SAP: cadastro manual ou lote AVULSO criado na ordem (12/10/2026). */
  origem_manual?: boolean
  criado_em?: string | null
}

/**
 * Todos os lotes de semente, PAGINADO: o PostgREST devolve no máximo 1.000
 * linhas por consulta e corta o resto em silêncio. Com 1.019 lotes (27/09/2026)
 * os últimos em ordem de número — O790, NEO802, NEO791, O820, NEO680 — sumiam
 * de toda seleção de lote (Nova ordem, Programar pela demanda).
 */
export async function listarLotes(): Promise<LoteSementeLinha[]> {
  const todos: LoteSementeLinha[] = []
  for (let de = 0; ; de += 1000) {
    const { data, error } = await supabase
      .from('lotes_semente')
      .select('id, cultivar, tratamento, pms, peso_bag_kg, bags_disp, status, devolver, baixado_por, baixado_em, origem_manual, criado_em')
      .order('id')
      .range(de, de + 999)
    erro('lotes de semente', error)
    const bloco = (data ?? []) as LoteSementeLinha[]
    todos.push(...bloco)
    if (bloco.length < 1000) break
  }
  return todos
}

/**
 * Cadastro manual de lote — o caminho normal é o upload de Saldos.
 * `origem_manual` marca o lote como fora do SAP/SimpleAgro: a próxima
 * importação de Saldos zera quem sumiu da planilha, mas nunca mexe
 * neste (migração lotes-semente-zerar-ausentes.sql, 11/09/2026).
 */
export async function criarLote(l: {
  id: string
  cultivar: string
  tratamento: string | null
  pms: number | null
  peso_bag_kg: number
  bags_disp: number
}): Promise<void> {
  const { error } = await supabase
    .from('lotes_semente')
    .insert({ ...l, status: 'Em estoque', origem_manual: true })
  if (error) {
    if (error.code === '23505') throw new Error(`O lote ${l.id} já está cadastrado.`)
    throw new Error(`criar lote: ${error.message}`)
  }
}

/**
 * A baixa muda o status E registra o movimento — duas escritas que precisam
 * valer juntas. Antes eram duas chamadas: quando o RLS recusava a segunda,
 * sobrava lote Baixado sem movimento (baixa fantasma que liberava produção
 * sem separação física). A RPC roda as duas numa transação só; quem decide
 * quem pode é a matriz da Administração, via `tem_acao()` no banco.
 *
 * Libera POR ORDEM (10/08/2026), não o lote inteiro: uma viagem ao depósito
 * continua liberando várias ordens de uma vez (isso é físico), mas só as
 * que estão abertas E ainda sem liberação NESTE momento — a RPC calcula
 * bags/peso sozinha a partir delas, então não recebe mais esses valores
 * como parâmetro (evita divergir do que o front somou no clique).
 * Requer supabase/liberacao-lote-por-ordem.sql aplicado.
 */
export async function baixarLote(loteId: string): Promise<void> {
  const { error } = await supabase.rpc('baixar_lote', { p_lote: loteId })
  erro('baixar lote', error)
}

/**
 * Estorno é POR ORDEM (10/08/2026): desfaz a liberação de uma ordem
 * específica, sem afetar outras ordens do mesmo lote que também estejam
 * liberadas. O trigger do banco recusa se esta ordem já foi iniciada.
 * Também recalcula `lotes_semente.status`: só volta a 'Em estoque' se,
 * depois deste estorno, nenhuma outra ordem do lote continuar liberada.
 */
export async function estornarLiberacao(ordemId: string): Promise<void> {
  const { error } = await supabase.rpc('estornar_liberacao', { p_ordem: ordemId })
  erro('estornar liberação', error)
}

/**
 * Devolve ao estoque um lote 'Baixado' que ficou sem NENHUMA ordem
 * dependente (órfão) — caso raro em que não há ordem para o estorno por
 * ordem agir. Ex.: a última ordem que dependia dele foi excluída depois
 * de liberada.
 */
export async function devolverLoteOrfao(loteId: string): Promise<void> {
  const { error } = await supabase.rpc('devolver_lote_orfao', { p_lote: loteId })
  erro('devolver lote órfão', error)
}

export interface MovimentoLote {
  id: string
  lote_id: string
  bags: number
  peso_t: number | null
  estorno: boolean
  ts: string
  usuario_id: string | null
}

export async function listarMovimentos(desde: string): Promise<MovimentoLote[]> {
  const { data, error } = await supabase
    .from('lote_movimentos')
    .select('id, lote_id, bags, peso_t, estorno, ts, usuario_id')
    .gte('ts', desde)
    .order('ts', { ascending: false })
  erro('movimentos de lote', error)
  return (data ?? []) as MovimentoLote[]
}

// ================================================================
// Expedição: carregamentos agendados (montagem de carga)
// ================================================================

export interface CarregamentoBanco {
  id: string
  carga: number
  status: string
  data: string | null
  pedido: string | null
  cliente: string | null
  cultivar: string
  tratamento: string
  embalagem: string
  bags: number
  transportadora: string | null
  motorista: string | null
  placa: string | null
  importado_em: string
}

/**
 * Devolve vazio se a tabela ainda não existir: o front vai ao ar antes do
 * SQL, e a tela precisa abrir para mostrar o aviso de "rode o script".
 */
export async function listarCarregamentos(): Promise<CarregamentoBanco[]> {
  const { data, error } = await supabase
    .from('carregamentos')
    .select('*')
    .order('data', { ascending: true, nullsFirst: false })
  if (error) {
    if (error.code === '42P01' || error.message.includes('carregamentos')) return []
    erro('carregamentos', error)
  }
  return (data ?? []) as CarregamentoBanco[]
}

/**
 * Substituição total, como pedidos e saldos: o arquivo é a foto do dia, e
 * misturar duas fotos duplicaria os agendamentos que aparecem nas duas.
 */
export async function substituirCarregamentos(
  linhas: Omit<CarregamentoBanco, 'id' | 'importado_em'>[],
  usuarioId: string,
): Promise<void> {
  const del = await supabase.from('carregamentos').delete().gte('carga', 0)
  erro('limpar carregamentos anteriores', del.error)
  if (linhas.length === 0) return
  const { error } = await supabase
    .from('carregamentos')
    .insert(linhas.map((l) => ({ ...l, importado_por: usuarioId })))
  erro('gravar carregamentos', error)
}

// ================================================================
// Expedição: pedidos agendados (substituiu a montagem de carga, 12/09/2026)
// ================================================================

/** Espelho de tsi.agendamentos — um item de pedido agendado (migração agendamentos.sql). */
export interface AgendamentoBanco {
  id: string
  identificador: string
  pedido: string | null
  /** FILIAL do relatório de agendados (vazia hoje); a Expedição cruza com pedidos_filial. */
  filial: string | null
  tipo_venda: string
  cooperado: boolean
  /** Idem para VENDA MULTIPLICADOR (migração agendamento-multiplicador.sql). */
  multiplicador: boolean
  cliente: string | null
  cidade: string | null
  estado: string | null
  cultivar: string
  categoria: string | null
  /** 'SEM TSI' = semente branca. */
  tratamento: string
  embalagem: string
  qtd_pedido: number
  /** QTD AGENDADA — a que vale. */
  bags: number
  status_entrega: string
  carga: string | null
  status_carga: string | null
  data: string | null
  observacao: string | null
  importado_em: string
}

/** Vazio se a tabela ainda não existir: o front vai ao ar antes do SQL. */
export async function listarAgendamentos(): Promise<AgendamentoBanco[]> {
  const { data, error } = await supabase
    .from('agendamentos')
    .select('*')
    .order('data', { ascending: true, nullsFirst: true })
  if (error) {
    if (error.code === '42P01' || error.message.includes('agendamentos')) return []
    erro('agendamentos', error)
  }
  return (data ?? []) as AgendamentoBanco[]
}

/** Substituição total: o relatório é a foto do dia; misturar duas fotos duplica. */
export async function substituirAgendamentos(
  linhas: Omit<AgendamentoBanco, 'id' | 'importado_em'>[],
  usuarioId: string,
): Promise<void> {
  // o PostgREST exige um filtro no delete — este casa com todas as linhas
  const del = await supabase.from('agendamentos').delete().not('id', 'is', null)
  erro('limpar agendamentos anteriores — a migração agendamentos.sql já rodou?', del.error)
  for (let i = 0; i < linhas.length; i += 500) {
    const { error } = await supabase
      .from('agendamentos')
      .insert(linhas.slice(i, i + 500).map((l) => ({ ...l, importado_por: usuarioId })))
    erro('gravar agendamentos', error)
  }
}

// ================================================================
// Demanda: pedidos e estoque de produto acabado
// ================================================================

export interface BalancoLinha {
  cultivar: string
  tratamento: string
  embalagem: string
  pedido_aprovado: number
  pedido_pendente: number
  estoque_pa: number
  ordens_abertas: number
  saldo: number
  receita_cadastrada: boolean
  /** Parcela do pedido aprovado que é VENDA COOPERADO — ausente até a migração pedido-cooperado.sql rodar. */
  pedido_cooperado?: number
  /** Idem para o pedido aguardando liberação financeira — a maior parte do cooperado vive aqui. */
  pedido_cooperado_pendente?: number
  /** Idem para VENDA MULTIPLICADOR — ausente até a migração pedido-multiplicador.sql rodar. */
  pedido_multiplicador?: number
  pedido_multiplicador_pendente?: number
  /**
   * Quanto já foi faturado — ausente até a migração pedido-faturado.sql
   * rodar. Independente de `pedido_aprovado`/`pedido_pendente`: `Saldo a
   * Faturar` já vem líquido do faturado, então isto é a ÚNICA fonte de
   * "quanto já saiu" no sistema (pedido do Arion, 21/09/2026).
   */
  faturado?: number
  faturado_cooperado?: number
  faturado_multiplicador?: number
  /**
   * Bags de ordens abertas em status `Aguardando lote`/`Pronto para
   * produzir`/`Qualidade apontada` — subconjunto de `ordens_abertas`
   * (nunca `Não programada`/`Programada`, que ainda podem mudar de
   * dia/máquina sem custo, nem `Em produção`/`Parada`/`Finalizada`, ainda
   * em curso). Base do "Estoque futuro" (pedido do Arion, 22/09/2026) —
   * ausente até a migração estoque-futuro.sql rodar.
   */
  planejado_confirmado?: number
}

/** Estoque de produto acabado (tratado) da carga vigente, linha a linha. */
export interface EstoquePaLinha {
  cultivar: string
  tratamento: string
  embalagem: string
  bags: number
}

export async function listarEstoquePa(): Promise<EstoquePaLinha[]> {
  // SÓ a carga vigente: estoque_pa guarda o histórico de TODAS as cargas
  // (substituição total é por carga nova, não delete), e sem este filtro o
  // estoque saía multiplicado pelo nº de uploads — achado do Arion,
  // 27/08/2026: NEO700 I2X · V&P mostrava 732 bg quando o SAP tem 122
  // (6 cargas × 122). Mesma regra da v_balanco_demanda (ult_est).
  const ult = await supabase
    .from('cargas_demanda')
    .select('id')
    .eq('tipo', 'estoque')
    .order('criada_em', { ascending: false })
    .limit(1)
    .maybeSingle()
  erro('carga vigente de estoque', ult.error)
  if (!ult.data) return []
  const { data, error } = await supabase
    .from('estoque_pa')
    .select('cultivar, tratamento, embalagem, bags')
    .eq('carga_id', (ult.data as { id: string }).id)
  erro('estoque de produto acabado', error)
  return (data ?? []) as EstoquePaLinha[]
}

export async function listarBalanco(): Promise<BalancoLinha[]> {
  const { data, error } = await supabase
    .from('v_balanco_demanda')
    .select('*')
    .order('cultivar')
  erro('balanço de demanda', error)
  return (data ?? []) as BalancoLinha[]
}

/**
 * Filial de cada pedido da carga de pedidos MAIS RECENTE (mesma regra
 * `ult_ped` da v_balanco_demanda): número do pedido → filial normalizada
 * (null = '0'/vazia no relatório). Vazio se nunca importaram o Pedidos
 * Analítico ou se a migração pedidos-filial.sql ainda não rodou.
 */
export async function listarPedidosFilial(): Promise<Map<string, string | null>> {
  const mapa = new Map<string, string | null>()
  const carga = await supabase
    .from('cargas_demanda')
    .select('id')
    .eq('tipo', 'pedidos')
    .order('criada_em', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (carga.error || !carga.data) return mapa
  const cargaId = (carga.data as { id: string }).id
  // PostgREST pagina em 1000: uma carga real tem ~500 pedidos, mas não se aposta
  for (let de = 0; ; de += 1000) {
    const { data, error } = await supabase
      .from('pedidos_filial')
      .select('numero_pedido, filial')
      .eq('carga_id', cargaId)
      .range(de, de + 999)
    if (error) {
      if (error.code === '42P01' || error.message.includes('pedidos_filial')) return mapa
      erro('filial dos pedidos', error)
    }
    const lote = (data ?? []) as { numero_pedido: string; filial: string | null }[]
    for (const l of lote) mapa.set(l.numero_pedido, l.filial)
    if (lote.length < 1000) break
  }
  return mapa
}

/** Carga é substituição total: cada upload cria uma carga nova que passa a valer. */
export async function importarPedidos(
  linhas: PedidoConvertido[],
  usuarioId: string,
  pedidosFilial: PedidoFilial[] = [],
): Promise<number> {
  const carga = await supabase
    .from('cargas_demanda')
    .insert({ tipo: 'pedidos', origem: 'upload', criada_por: usuarioId })
    .select('id')
    .single()
  erro('criar carga de pedidos', carga.error)

  const cargaId = (carga.data as { id: string }).id
  const registros = linhas.map((l) => ({
    carga_id: cargaId,
    cultivar: l.cultivar,
    tratamento: l.tratamento,
    embalagem: l.embalagem,
    bags: l.bags,
    aprovado: l.aprovado,
    cooperado: l.cooperado,
    multiplicador: l.multiplicador,
    faturado: l.faturado,
  }))
  // as colunas `cooperado`/`multiplicador`/`faturado` nasceram depois
  // (migrações pedido-cooperado.sql / pedido-multiplicador.sql /
  // pedido-faturado.sql): na janela entre publicar o front e rodar o SQL,
  // importa sem a marcação em vez de travar a carga do dia inteira
  let comCooperado = true
  let comMultiplicador = true
  let comFaturado = true
  for (let i = 0; i < registros.length; i += 500) {
    const fatia = registros.slice(i, i + 500)
    const monta = () =>
      fatia.map((l) => {
        const { cooperado, multiplicador, faturado, ...resto } = l
        return {
          ...resto,
          ...(comCooperado ? { cooperado } : {}),
          ...(comMultiplicador ? { multiplicador } : {}),
          ...(comFaturado ? { faturado } : {}),
        }
      })
    let { error } = await supabase.from('pedidos_venda').insert(monta())
    if (error && comCooperado && error.message.includes('cooperado')) {
      comCooperado = false
      ;({ error } = await supabase.from('pedidos_venda').insert(monta()))
    }
    if (error && comMultiplicador && error.message.includes('multiplicador')) {
      comMultiplicador = false
      ;({ error } = await supabase.from('pedidos_venda').insert(monta()))
    }
    if (error && comFaturado && error.message.includes('faturado')) {
      comFaturado = false
      ;({ error } = await supabase.from('pedidos_venda').insert(monta()))
    }
    erro('inserir pedidos', error)
  }
  // filial por pedido, na MESMA carga (tabela própria, fora da agregação).
  // Tabela ausente (migração pedidos-filial.sql ainda não rodou) não trava a
  // carga do dia — só a Expedição fica sem o cruzamento
  const filiais = pedidosFilial.map((p) => ({
    carga_id: cargaId,
    numero_pedido: p.numero,
    filial: p.filial,
  }))
  for (let i = 0; i < filiais.length; i += 500) {
    const { error } = await supabase.from('pedidos_filial').insert(filiais.slice(i, i + 500))
    if (error && (error.code === '42P01' || error.message.includes('pedidos_filial'))) break
    erro('gravar filial dos pedidos', error)
  }
  return registros.length
}

export async function importarEstoquePa(
  linhas: EstoquePaConvertido[],
  usuarioId: string,
): Promise<number> {
  const carga = await supabase
    .from('cargas_demanda')
    .insert({ tipo: 'estoque', origem: 'upload', criada_por: usuarioId })
    .select('id')
    .single()
  erro('criar carga de estoque', carga.error)

  const cargaId = (carga.data as { id: string }).id
  const registros = linhas.map((l) => ({
    carga_id: cargaId,
    cultivar: l.cultivar,
    tratamento: l.tratamento,
    embalagem: l.embalagem,
    bags: l.bags,
  }))
  for (let i = 0; i < registros.length; i += 500) {
    const { error } = await supabase.from('estoque_pa').insert(registros.slice(i, i + 500))
    erro('inserir estoque', error)
  }
  return registros.length
}

/** Um item do estoque de químicos do SAP (carga vigente, agregado por item). */
export interface EstoqueQuimicoLinha {
  codigo_sap: string
  nome: string
  unidade: string
  quantidade: number
  lotes: number
}

/** Grava a foto do estoque de químicos (armazém VEN_GER, agregada por item). */
export async function importarEstoqueQuimicos(
  itens: EstoqueQuimicoLinha[],
  usuarioId: string,
): Promise<number> {
  const carga = await supabase
    .from('cargas_demanda')
    .insert({ tipo: 'quimicos', origem: 'upload', criada_por: usuarioId })
    .select('id')
    .single()
  if (carga.error) {
    throw new Error(
      `criar carga de químicos: ${carga.error.message} — a migração estoque-quimicos.sql já rodou?`,
    )
  }
  const cargaId = (carga.data as { id: string }).id
  const registros = itens.map((i) => ({ carga_id: cargaId, ...i }))
  for (let i = 0; i < registros.length; i += 500) {
    const { error } = await supabase.from('estoque_quimicos').insert(registros.slice(i, i + 500))
    erro('inserir estoque de químicos', error)
  }
  return registros.length
}

/**
 * Estoque de químicos da carga VIGENTE (a última tipo 'quimicos' — mesma
 * lição do estoque PA: a tabela guarda o histórico e somar tudo multiplica
 * o saldo). Devolve null se nenhuma carga foi importada ainda — inclusive
 * quando a tabela nem existe (migração pendente), pra aba MRP seguir de pé.
 */
export async function listarEstoqueQuimicos(): Promise<
  { itens: EstoqueQuimicoLinha[]; criadaEm: string } | null
> {
  const ult = await supabase
    .from('cargas_demanda')
    .select('id, criada_em')
    .eq('tipo', 'quimicos')
    .order('criada_em', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (ult.error || !ult.data) return null
  const carga = ult.data as { id: string; criada_em: string }
  const { data, error } = await supabase
    .from('estoque_quimicos')
    .select('codigo_sap, nome, unidade, quantidade, lotes')
    .eq('carga_id', carga.id)
  if (error) return null
  return { itens: (data ?? []) as EstoqueQuimicoLinha[], criadaEm: carga.criada_em }
}

/**
 * Item em ordem de carregamento ainda não faturado (relatório montagem carga
 * vs lotes da SimpleAgro) — o "A carregar" do Estoque futuro (24/09/2026).
 */
export interface MontagemItemLinha {
  numero_carga: string
  status_carga: string
  data_carga: string | null
  pedido: string
  cultivar: string
  categoria: string
  tratamento: string
  embalagem: string
  bags: number
  bags_loteados: number
  lotes: number
}

/**
 * Grava a foto do que está a carregar (substituição total = carga nova), numa
 * transação só (RPC `importar_montagem_carga`): carga e itens entram juntos
 * ou nada entra — antes a carga era criada primeiro e quem lesse no meio
 * pegava uma vigente com 0 itens. Lista vazia é válida: "nada a carregar"
 * (tudo faturado) é uma foto legítima, e é a única forma de zerar a coluna.
 */
export async function importarMontagemCarga(
  itens: MontagemItemLinha[],
  usuarioId: string,
): Promise<number> {
  const { data, error } = await supabase
    .rpc('importar_montagem_carga', { p_itens: itens, p_usuario: usuarioId })
    .single()
  if (error) {
    throw new Error(
      `gravar montagem de carga: ${error.message} — a migração montagem-carga-a-carregar.sql já rodou?`,
    )
  }
  return Number((data as { itens: number }).itens)
}

/** Erro do PostgREST que significa "a tabela/coluna não existe ainda" (migração pendente). */
const migracaoPendente = (e: { code?: string; message: string }) =>
  e.code === '42P01' || e.code === '42703' || /does not exist|schema cache/i.test(e.message)

/**
 * Itens da carga VIGENTE da montagem (a última tipo 'montagem'). Null SÓ
 * quando nada foi importado ainda (ou a migração está pendente). Qualquer
 * outra falha — rede, timeout, JWT — LANÇA: devolver null aqui fazia a tela
 * trocar uma montagem boa por "nunca importado" e o estoque futuro subir em
 * silêncio (achado da revisão adversarial, 24/09/2026).
 */
export async function listarMontagemCarga(): Promise<
  { itens: MontagemItemLinha[]; criadaEm: string } | null
> {
  const ult = await supabase
    .from('cargas_demanda')
    .select('id, criada_em')
    .eq('tipo', 'montagem')
    .order('criada_em', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (ult.error) {
    if (migracaoPendente(ult.error)) return null
    erro('ler a carga da montagem', ult.error)
  }
  if (!ult.data) return null
  const carga = ult.data as { id: string; criada_em: string }
  const itens: MontagemItemLinha[] = []
  // paginado: o PostgREST corta em 1.000 linhas por resposta
  for (let de = 0; ; de += 1000) {
    const { data, error } = await supabase
      .from('montagem_carga_itens')
      .select(
        'numero_carga, status_carga, data_carga, pedido, cultivar, categoria, tratamento, embalagem, bags, bags_loteados, lotes',
      )
      .eq('carga_id', carga.id)
      .order('id')
      .range(de, de + 999)
    if (error) {
      if (migracaoPendente(error)) return null
      erro('ler os itens da montagem', error)
    }
    const bloco = (data ?? []) as MontagemItemLinha[]
    itens.push(...bloco.map((b) => ({ ...b, bags: Number(b.bags), bags_loteados: Number(b.bags_loteados) })))
    if (bloco.length < 1000) break
  }
  return { itens, criadaEm: carga.criada_em }
}

/** Ordem que pode entrar no planejado do Estoque futuro. */
export interface OrdemEstoqueFuturo {
  numero: string
  /** status_efetivo da v_ordens, ou STATUS_APONTADA_APOS_SALDO. */
  status: string
  cultivar: string
  tratamento: string
  embalagem: string
  bags: number
}

/**
 * Ordens candidatas ao planejado do Estoque futuro, cada uma com o seu status
 * — a tela escolhe quais status contam (seletor, 24/09/2026: "às vezes a
 * ordem em Qualidade apontada já foi lançada no SAP e o estoque dá
 * problema"). Duas leituras:
 * - todas as ABERTAS (status cru fora de Apontada/Excluida — a v_ordens
 *   nunca emite Excluida no status_efetivo, então o filtro é no cru);
 * - as APONTADAS no AGROTIS depois do último upload do saldo do SAP: saíram
 *   das abertas e o saldo vigente ainda não as tem (154 bg no dia 24/09).
 *   Sem saldo importado, não há "depois" — ficam de fora.
 * Fora do balanço (sacaria) não entra. Consulta própria, não a lista geral da
 * tela: essa não pagina e cortaria no limite de linhas do PostgREST.
 */
export async function listarOrdensEstoqueFuturo(saldoCriadoEm: string | null): Promise<OrdemEstoqueFuturo[]> {
  const campos = 'numero, status_efetivo, cultivar, receita_nome, embalagem, bags'
  type Linha = { numero: string; status_efetivo: string; cultivar: string; receita_nome: string; embalagem: string; bags: number }
  const [abertas, apontadas] = await Promise.all([
    supabase
      .from('v_ordens')
      .select(campos)
      .not('status', 'in', '("Apontada","Excluida")')
      .eq('fora_balanco', false)
      .limit(5000),
    saldoCriadoEm
      ? supabase
          .from('v_ordens')
          .select(campos)
          .eq('status', 'Apontada')
          .eq('fora_balanco', false)
          .gt('agrotis_em', saldoCriadoEm)
          .limit(5000)
      : Promise.resolve({ data: [] as Linha[], error: null }),
  ])
  erro('ler ordens abertas do estoque futuro', abertas.error)
  erro('ler ordens apontadas depois do saldo', apontadas.error)
  const mapear = (o: Linha, status: string): OrdemEstoqueFuturo => ({
    numero: o.numero,
    status,
    cultivar: o.cultivar,
    tratamento: o.receita_nome,
    embalagem: o.embalagem,
    bags: Number(o.bags),
  })
  return [
    ...((abertas.data ?? []) as Linha[]).map((o) => mapear(o, o.status_efetivo)),
    ...((apontadas.data ?? []) as Linha[]).map((o) => mapear(o, STATUS_APONTADA_APOS_SALDO)),
  ]
}

/**
 * Quando foi a última carga de um tipo (`criada_em`), ou null se nunca houve.
 * O Estoque futuro compara a hora do saldo do SAP com a da montagem: carga
 * faturada entre os dois uploads é descontada duas vezes (montagem mais
 * velha) ou nenhuma (saldo mais velho).
 */
export async function dataUltimaCarga(
  tipo: 'pedidos' | 'estoque' | 'quimicos' | 'montagem',
): Promise<string | null> {
  const { data, error } = await supabase
    .from('cargas_demanda')
    .select('criada_em')
    .eq('tipo', tipo)
    .order('criada_em', { ascending: false })
    .limit(1)
    .maybeSingle()
  erro(`ler a última carga de ${tipo}`, error)
  return (data as { criada_em: string } | null)?.criada_em ?? null
}

export interface ResumoImportacaoLotes {
  importados: number
  /**
   * Lote que sumiu da planilha nova (saldo foi renumerado no SAP — o
   * caso real: 262013 virou 262013-1 — ou zerou de verdade) teve o
   * saldo mostrado zerado (a linha e o histórico continuam intactos).
   */
  zerados: number
  /** Lote avulso/manual que o SAP passou a trazer e virou lote do SAP (12/10/2026). */
  assumidos?: number
}

/**
 * Lotes vindos do relatório de Saldos: upsert de quem veio na planilha
 * E zera o saldo de quem NÃO veio — substituição total do saldo
 * mostrado, sem apagar linha (ordens/movimentos têm FK pro id do
 * lote). RPC transacional; lote de origem manual (Cadastros ▸ criar
 * lote) nunca é zerado (achado do Arion, 11/09/2026: saldo fantasma
 * do lote que já tinha virado outro número no SAP).
 */
export async function importarLotes(linhas: LoteConvertido[]): Promise<ResumoImportacaoLotes> {
  const registros = linhas.map((l) => ({
    id: l.id,
    cultivar: l.cultivar,
    tratamento: l.tratamento || null,
    pms: l.pms || null,
    peso_bag_kg: l.pesoBagKg,
    bags_disp: l.bags,
    peneira: l.peneira,
    categoria: l.categoria,
  }))
  const { data, error } = await supabase.rpc('importar_lotes_semente', { p_lotes: registros })
  erro('importar lotes — a migração lotes-semente-zerar-ausentes.sql já rodou?', error)
  return data as ResumoImportacaoLotes
}

// ================================================================
// Qualidade em 2 etapas, conferência de estoque e encerramento
// ================================================================

/** Um item do checklist — informativo, nunca bloqueia. */
export interface ChecklistQualidade {
  id: string
  ordem_id: string
  etapa: 'processo' | 'final'
  /** De onde saiu a amostra em processo: bowl da máquina ou bag ensacado. */
  origem: 'BOWL' | 'BAG' | null
  recobrimento: number
  umidade_ok: boolean
  po_ok: boolean
  observacao: string | null
  inspetor_id: string | null
  ts: string
  /** Caminhos no bucket `qualidade` — até 3, só na etapa final. */
  fotos: string[]
}

export interface DadosChecklist {
  /** Obrigatória na etapa em processo; a final não usa. */
  origem?: 'BOWL' | 'BAG'
  recobrimento: number
  umidadeOk: boolean
  poOk: boolean
  observacao: string | null
  /**
   * Caminhos já enviados ao Storage (não dataURL): o upload acontece na
   * SELEÇÃO da foto (`SeletorFotos`), não aqui. Guardar a dataURL inteira
   * no rascunho (localStorage) estourava a cota em silêncio — o
   * `localStorage.setItem` falhava, o catch engolia o erro, e a foto
   * desaparecia sem aviso no próximo reload (o que o Android faz sempre
   * que a câmera abre). O caminho é texto curto: cabe folgado.
   */
  fotos?: string[]
}

export async function listarChecksQualidade(): Promise<ChecklistQualidade[]> {
  const { data, error } = await supabase
    .from('qualidade_checks')
    .select('id, ordem_id, etapa, origem, recobrimento, umidade_ok, po_ok, observacao, inspetor_id, ts, fotos')
    .order('ts', { ascending: false })
  if (error) {
    // a coluna `fotos` nasceu depois: sem ela a tela inteira deixaria de abrir
    if (error.message.includes('fotos')) {
      const r = await supabase
        .from('qualidade_checks')
        .select('id, ordem_id, etapa, origem, recobrimento, umidade_ok, po_ok, observacao, inspetor_id, ts')
        .order('ts', { ascending: false })
      erro('checklists de qualidade', r.error)
      return ((r.data ?? []) as ChecklistQualidade[]).map((c) => ({ ...c, fotos: [] }))
    }
    erro('checklists de qualidade', error)
  }
  return ((data ?? []) as ChecklistQualidade[]).map((c) => ({ ...c, fotos: c.fotos ?? [] }))
}

const BUCKET_FOTOS = 'qualidade'

/**
 * Sobe as fotos (dataURLs já reduzidas na seleção) e devolve os caminhos.
 * Chamada uma foto por vez, no instante da seleção (`SeletorFotos`) — não
 * no envio do checklist.
 */
export async function enviarFotosQualidade(ordemId: string, fotos: string[]): Promise<string[]> {
  const caminhos: string[] = []
  for (const [i, dataUrl] of fotos.entries()) {
    const blob = await (await fetch(dataUrl)).blob()
    // sem o índice, duas fotos do mesmo segundo se sobrescreveriam
    const caminho = `${ordemId}/${Date.now()}-${i}.jpg`
    const { error } = await supabase.storage
      .from(BUCKET_FOTOS)
      .upload(caminho, blob, { contentType: 'image/jpeg', upsert: false })
    if (error) throw new Error(`enviar foto ${i + 1}: ${error.message}`)
    caminhos.push(caminho)
  }
  return caminhos
}

/** O bucket é privado: a imagem só abre por link assinado, que expira. */
export async function urlFotoQualidade(caminho: string): Promise<string | null> {
  const { data, error } = await supabase.storage
    .from(BUCKET_FOTOS)
    .createSignedUrl(caminho, 3600)
  if (error) return null
  return data?.signedUrl ?? null
}

/** Remove uma foto já enviada (ex.: o inspetor tirou de novo). Best-effort: falhar aqui só deixa um arquivo órfão no bucket privado, sem consequência. */
export async function removerFotoQualidade(caminho: string): Promise<void> {
  await supabase.storage.from(BUCKET_FOTOS).remove([caminho])
}

/** Reexportado por compatibilidade — a implementação mora em `@/lib/imagem` (compartilhada com o checklist de veículo). */
export { fotoParaDataUrl } from '@/lib/imagem'

/** Em processo: vários por ordem, cada verificação vira um registro com hora. */
export async function registrarCheckProcesso(
  ordemId: string,
  d: DadosChecklist,
  inspetorId: string,
): Promise<void> {
  if (!d.origem) throw new Error('Informe a origem da amostra: BOWL ou BAG.')
  const { error } = await supabase.from('qualidade_checks').insert({
    ordem_id: ordemId,
    etapa: 'processo',
    origem: d.origem,
    recobrimento: d.recobrimento,
    umidade_ok: d.umidadeOk,
    po_ok: d.poOk,
    observacao: d.observacao,
    inspetor_id: inspetorId,
  })
  erro('registrar verificação em processo', error)
}

/**
 * Final: um por ordem; grava o check e muda o status para 'Qualidade
 * apontada'. Vai por RPC porque o perfil Qualidade não tem UPDATE em
 * `ordens` — feito no cliente, o flip falharia em silêncio.
 */
export async function apontarQualidadeFinal(
  ordemId: string,
  d: DadosChecklist,
): Promise<void> {
  // as fotos já subiram na seleção (SeletorFotos) — `d.fotos` aqui são
  // caminhos, não dataURLs; nada para enviar de novo
  const { error } = await supabase.rpc('apontar_qualidade_final', {
    p_ordem: ordemId,
    p_recobrimento: d.recobrimento,
    p_umidade_ok: d.umidadeOk,
    p_po_ok: d.poOk,
    p_obs: d.observacao,
    p_fotos: d.fotos ?? [],
  })
  erro('apontar qualidade final', error)
}

/** Conferência física da logística — uma por ordem, recontagem sobrescreve. */
export interface ConferenciaLinha {
  ordem_id: string
  bags_contados: number
  observacao: string | null
  ts: string
  /** Conferida com ENDEREÇAR (07/10/2026): falta dizer onde o lote está. */
  enderecar_depois?: boolean
  enderecado_em?: string | null
  conferido_por?: string | null
}

/**
 * Conferência de UMA ordem (19/09/2026): a Programação abre o detalhe de
 * uma por vez — não precisa da tabela inteira, que cresce com a safra.
 */
export async function conferenciaDaOrdem(ordemId: string): Promise<ConferenciaLinha | null> {
  const { data, error } = await supabase
    .from('ordem_conferencias')
    .select('ordem_id, bags_contados, observacao, ts')
    .eq('ordem_id', ordemId)
    .maybeSingle()
  erro('conferência da ordem', error)
  return (data ?? null) as ConferenciaLinha | null
}

export async function listarConferencias(): Promise<ConferenciaLinha[]> {
  // paginada (07/10/2026): 572 conferências hoje, e o PostgREST corta em 1.000
  return todasAsPaginas<ConferenciaLinha>(
    (i, f) =>
      supabase
        .from('ordem_conferencias')
        .select('ordem_id, bags_contados, observacao, ts, enderecar_depois, enderecado_em, conferido_por')
        .order('ordem_id')
        .range(i, f),
    'conferências de estoque',
  )
}

/**
 * Ordens conferidas com ENDEREÇAR e ainda sem endereço (07/10/2026) — o
 * cartão "A endereçar" da Logística. Busca as ordens pelo id (não depende
 * da lista geral de ordens da tela).
 */
export async function listarAEnderecar(): Promise<{ conferencia: ConferenciaLinha; ordem: OrdemVisao }[]> {
  const { data, error } = await supabase
    .from('ordem_conferencias')
    .select('ordem_id, bags_contados, observacao, ts, enderecar_depois, enderecado_em, conferido_por')
    .eq('enderecar_depois', true)
    .is('enderecado_em', null)
    .order('ts')
  erro('conferências a endereçar', error)
  const confs = (data ?? []) as ConferenciaLinha[]
  if (confs.length === 0) return []
  const o = await supabase
    .from('v_ordens')
    .select('*')
    .in('id', confs.map((c) => c.ordem_id))
  erro('ordens a endereçar', o.error)
  const porId = new Map(((o.data ?? []) as OrdemVisao[]).map((x) => [x.id, x]))
  return confs.flatMap((c) => {
    const ordem = porId.get(c.ordem_id)
    return ordem ? [{ conferencia: c, ordem }] : []
  })
}

/**
 * Endereça a pendência numa transação (RPC enderecar_conferencia): soma os
 * bags contados no endereço do mapa e dá baixa. Endereço nulo só dá baixa
 * ("já endereçado pelo Mapa").
 */
export async function enderecarConferencia(
  ordemId: string,
  endereco: { armazem: string; bloco: string; quadra: string } | null,
): Promise<void> {
  const { error } = await supabase.rpc('enderecar_conferencia', {
    p_ordem: ordemId,
    p_armazem: endereco?.armazem ?? null,
    p_bloco: endereco?.bloco ?? null,
    p_quadra: endereco?.quadra ?? null,
  })
  erro('endereçar a ordem conferida', error)
}

/**
 * Conferência + endereço numa transação (14/10/2026, armazéns TSI): grava a
 * conferência e, com endereço, tira o produzido do TSI SAÍDA e põe no
 * armazém contado (RPC conferir_e_enderecar). Substitui o par
 * registrarConferencia + somarEndereco na tela Logística — eram duas
 * escritas e a segunda podia falhar com a primeira já gravada.
 */
export async function conferirEEnderecar(
  ordemId: string,
  bagsContados: number,
  observacao: string | null,
  endereco: { armazem: string; bloco: string; quadra: string } | null,
  enderecarDepois: boolean,
): Promise<void> {
  if (!Number.isFinite(bagsContados) || bagsContados < 0)
    throw new Error('Informe a quantidade de bags contados (0 ou mais).')
  const { error } = await supabase.rpc('conferir_e_enderecar', {
    p_ordem: ordemId,
    p_bags: Math.round(bagsContados),
    p_obs: observacao,
    p_armazem: endereco?.armazem ?? null,
    p_bloco: endereco?.bloco ?? null,
    p_quadra: endereco?.quadra ?? null,
    p_enderecar_depois: enderecarDepois,
  })
  erro('registrar conferência — a migração armazens-tsi-entrada-saida.sql já rodou?', error)
}

export async function registrarConferencia(
  ordemId: string,
  bagsContados: number,
  observacao: string | null,
  usuarioId: string,
  /** ENDEREÇAR (07/10/2026): confere sem endereço; vai pro cartão "A endereçar". */
  enderecarDepois = false,
): Promise<void> {
  if (!Number.isFinite(bagsContados) || bagsContados < 0)
    throw new Error('Informe a quantidade de bags contados (0 ou mais).')
  const { error } = await supabase.from('ordem_conferencias').upsert(
    {
      ordem_id: ordemId,
      bags_contados: Math.round(bagsContados),
      observacao,
      conferido_por: usuarioId,
      ts: new Date().toISOString(),
      enderecar_depois: enderecarDepois,
    },
    { onConflict: 'ordem_id' },
  )
  erro('registrar conferência', error)
}

/** Visão geral: cada ordem com o resumo das etapas (v_ordem_etapas). */
export interface OrdemEtapasLinha extends OrdemVisao {
  checks_processo: number
  tem_qualidade_final: boolean
  conferida: boolean
  bags_contados: number | null
}

/** Tanques das ordens, para o PCP digitar os pesos finais na tela AGROTIS. */
export interface TanqueLinha {
  id: string
  ordem_id: string
  tanque: number
  peso_inicial: number | null
  peso_final: number | null
}

export async function listarTanquesDeOrdens(ordemIds: string[]): Promise<TanqueLinha[]> {
  if (ordemIds.length === 0) return []
  const { data, error } = await supabase
    .from('ordem_tanques')
    .select('id, ordem_id, tanque, peso_inicial, peso_final')
    .in('ordem_id', ordemIds)
    .order('tanque')
  erro('tanques das ordens', error)
  return (data ?? []) as TanqueLinha[]
}

export async function listarOrdensEtapas(): Promise<OrdemEtapasLinha[]> {
  const { data, error } = await supabase
    .from('v_ordem_etapas')
    .select('*')
    .neq('status', 'Excluida')
    .order('data_prog')
    .order('maquina_id')
    .order('seq')
  erro('etapas das ordens', error)
  return (data ?? []) as OrdemEtapasLinha[]
}

/** Encerramento: o PCP lança no AGROTIS e registra o número aqui. */
export async function apontarAgrotis(
  ordemId: string,
  numero: string,
  usuarioId: string,
): Promise<void> {
  if (!numero.trim()) throw new Error('O nº do lançamento no AGROTIS é obrigatório.')
  const { error } = await supabase
    .from('ordens')
    .update({
      agrotis_num: numero.trim(),
      agrotis_por: usuarioId,
      agrotis_em: new Date().toISOString(),
      status: 'Apontada',
    })
    .eq('id', ordemId)
  erro('apontar no AGROTIS', error)
}

// ================================================================
// Indicadores
// ================================================================

export interface TempoOrdem {
  ordem_id: string
  numero: string
  maquina_id: string
  data_prog: string | null
  turno_id: number | null
  /** Horário real do apontamento de início; `fim` fica null enquanto roda. */
  ini: string
  fim: string | null
  peso_t: number
  bruto_s: number
  paradas_s: number
  paradas_plan_s: number
  paradas_nplan_s: number
  liquido_s: number
  planejado_s: number
}

/**
 * Lê todas as páginas de uma consulta: o PostgREST devolve no máximo 1.000
 * linhas e corta em SILÊNCIO (lição dos lotes, 27/09/2026). Com o filtro de
 * datas livre nos Indicadores (07/10/2026) um período longo passa disso —
 * 574 ordens com tempo e 498 paradas no total em 07/10. A consulta precisa
 * de ordem estável, senão uma linha pula ou repete entre as páginas.
 */
async function todasAsPaginas<T>(
  pagina: (de: number, ate: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
  contexto: string,
): Promise<T[]> {
  const todos: T[] = []
  for (let de = 0; ; de += 1000) {
    const { data, error } = await pagina(de, de + 999)
    erro(contexto, error)
    const bloco = (data ?? []) as T[]
    todos.push(...bloco)
    if (bloco.length < 1000) break
  }
  return todos
}

/**
 * Ordens que ainda pesam no estoque de químico do SAP (12/10/2026): toda ordem
 * não apontada — o SAP baixa o químico no lançamento AGROTIS. O MRP soma o
 * químico delas pelo peso real (`peso_kg`: bags × peso do bag do lote, ou os
 * kg a tratar do lote em saco). Paginada: não pode cortar em 1.000.
 */
export async function listarOrdensMrp(): Promise<
  { numero: string; receita_id: string; peso_kg: number; status: string }[]
> {
  const linhas = await todasAsPaginas<{
    id: string; numero: string; receita_id: string; peso_kg: number; status_efetivo: string
  }>(
    (i, f) =>
      supabase
        .from('v_ordens')
        .select('id, numero, receita_id, peso_kg, status_efetivo')
        .not('status', 'in', '("Apontada","Excluida")')
        .order('id')
        .range(i, f),
    'ordens abertas do MRP',
  )
  return linhas.map((o) => ({
    numero: o.numero, receita_id: o.receita_id, peso_kg: Number(o.peso_kg), status: o.status_efetivo,
  }))
}

export async function listarTempos(de: string, ate: string): Promise<TempoOrdem[]> {
  return todasAsPaginas<TempoOrdem>(
    (i, f) =>
      supabase
        .from('v_ordem_tempos')
        .select('*')
        .gte('data_prog', de)
        .lte('data_prog', ate)
        .order('data_prog')
        .order('ordem_id')
        .range(i, f),
    'tempos por ordem',
  )
}

/** Nomes para os relatórios (quem inspecionou, quem conferiu). */
export async function listarNomesUsuarios(): Promise<Record<string, string>> {
  const { data, error } = await supabase.from('usuarios').select('id, nome')
  erro('nomes de usuários', error)
  return Object.fromEntries(
    ((data ?? []) as { id: string; nome: string }[]).map((u) => [u.id, u.nome]),
  )
}

/** Uma parada individual, para o relatório por dia/ordem/turno. */
export interface ParadaLinha {
  /** De qual ordem — o relatório de horários põe a parada embaixo dela (07/10/2026). */
  ordem_id: string
  inicio: string
  fim: string | null
  segundos: number
  motivo: string
  tipo: TipoParada
  ordem_numero: string
  maquina_id: string
  data_prog: string | null
  turno_id: number | null
}

export async function listarParadasPeriodo(de: string, ate: string): Promise<ParadaLinha[]> {
  const data = await todasAsPaginas<{
    ordem_id: string
    inicio: string
    fim: string | null
    motivos_parada: { descricao: string; tipo: TipoParada } | null
    ordens: { numero: string; maquina_id: string; data_prog: string | null; turno_id: number | null }
  }>(
    (i, f) =>
      supabase
        .from('ordem_paradas')
        .select('id, ordem_id, inicio, fim, motivos_parada ( descricao, tipo ), ordens!inner ( numero, maquina_id, data_prog, turno_id )')
        .gte('ordens.data_prog', de)
        .lte('ordens.data_prog', ate)
        .order('inicio')
        .order('id')
        .range(i, f),
    'paradas do período',
  )

  return data.map((p) => ({
    ordem_id: p.ordem_id,
    inicio: p.inicio,
    fim: p.fim,
    segundos:
      ((p.fim ? new Date(p.fim).getTime() : Date.now()) - new Date(p.inicio).getTime()) / 1000,
    motivo: p.motivos_parada?.descricao ?? '?',
    tipo: p.motivos_parada?.tipo ?? 'Nao planejada',
    ordem_numero: p.ordens.numero,
    maquina_id: p.ordens.maquina_id,
    data_prog: p.ordens.data_prog,
    turno_id: p.ordens.turno_id,
  }))
}

/**
 * Parada de MÁQUINA — a que acontece sem ordem nenhuma rodando (12/09/2026).
 * O dia é o DIA DE PRODUÇÃO em que ela começou, não a data do carimbo: uma
 * parada das 23h pertence ao dia que começou às 07:30.
 */
export interface ParadaMaquinaLinha {
  inicio: string
  fim: string | null
  segundos: number
  motivo: string
  tipo: TipoParada
  maquina_id: string
  dia: string
  observacao: string | null
}

/** Dia ISO deslocado em `k` dias — só para folgar a janela da consulta. */
const maisDias = (iso: string, k: number): string => {
  const [a, m, d] = iso.split('-').map(Number)
  const x = new Date(a, m - 1, d + k)
  return [
    x.getFullYear(),
    String(x.getMonth() + 1).padStart(2, '0'),
    String(x.getDate()).padStart(2, '0'),
  ].join('-')
}

export async function listarParadasMaquina(
  de: string,
  ate: string,
): Promise<ParadaMaquinaLinha[]> {
  // busca com folga de um dia em cada ponta e recorta pelo dia de produção
  // depois: a parada da madrugada do dia seguinte ainda é do dia anterior
  const { data, error } = await supabase
    .from('maquina_paradas')
    .select('inicio, fim, observacao, maquina_id, motivos_parada ( descricao, tipo )')
    .gte('inicio', `${maisDias(de, -1)}T00:00:00`)
    .lte('inicio', `${maisDias(ate, 1)}T23:59:59`)
    .order('inicio')
  erro('paradas de máquina', error)

  const agora = Date.now()
  return ((data ?? []) as unknown as {
    inicio: string
    fim: string | null
    observacao: string | null
    maquina_id: string
    motivos_parada: { descricao: string; tipo: TipoParada } | null
  }[])
    .map((p) => {
      const inicioMs = new Date(p.inicio).getTime()
      return {
        inicio: p.inicio,
        fim: p.fim,
        segundos: duracaoParadaMaquinaS(
          { motivoId: '', inicio: inicioMs, fim: p.fim ? new Date(p.fim).getTime() : null },
          agora,
        ),
        motivo: p.motivos_parada?.descricao ?? '?',
        tipo: p.motivos_parada?.tipo ?? 'Nao planejada',
        maquina_id: p.maquina_id,
        dia: diaDeProducao(new Date(p.inicio)),
        observacao: p.observacao,
      }
    })
    .filter((p) => p.dia >= de && p.dia <= ate)
}

export interface ParadaDetalhe {
  motivo: string
  tipo: TipoParada
  ocorrencias: number
  segundos: number
  /** Parada de máquina ociosa: não pertence a nenhuma ordem. */
  semOrdem: boolean
}

/**
 * Pareto de paradas no período, separando planejada de não planejada.
 *
 * Junta os dois eixos: as paradas DA ORDEM e as paradas de MÁQUINA (sem
 * ordem, 12/09/2026). A chave inclui `semOrdem` de propósito — um mesmo
 * motivo pode acontecer nos dois contextos e somá-los apagaria a diferença
 * entre "faltou lote no meio da ordem" e "a máquina nunca chegou a começar".
 */
export async function paretoParadas(de: string, ate: string): Promise<ParadaDetalhe[]> {
  const [data, maquina] = await Promise.all([
    todasAsPaginas<unknown>(
      (i, f) =>
        supabase
          .from('ordem_paradas')
          .select('id, inicio, fim, motivos_parada ( descricao, tipo ), ordens!inner ( data_prog )')
          .gte('ordens.data_prog', de)
          .lte('ordens.data_prog', ate)
          .order('id')
          .range(i, f),
      'paradas do período',
    ),
    listarParadasMaquina(de, ate),
  ])

  const acc = new Map<string, ParadaDetalhe>()
  const soma = (motivo: string, tipo: TipoParada, segundos: number, semOrdem: boolean) => {
    const chave = `${motivo}|${semOrdem}`
    const atual = acc.get(chave)
    if (atual) {
      atual.ocorrencias++
      atual.segundos += segundos
    } else {
      acc.set(chave, { motivo, tipo, ocorrencias: 1, segundos, semOrdem })
    }
  }

  for (const p of data as {
    inicio: string
    fim: string | null
    motivos_parada: { descricao: string; tipo: TipoParada }
  }[]) {
    const m = p.motivos_parada
    if (!m) continue
    const dur =
      ((p.fim ? new Date(p.fim).getTime() : Date.now()) - new Date(p.inicio).getTime()) / 1000
    soma(m.descricao, m.tipo, dur, false)
  }
  for (const p of maquina) soma(p.motivo, p.tipo, p.segundos, true)

  return [...acc.values()].sort((a, b) => b.segundos - a.segundos)
}

// ================================================================
// Cadastros
// ================================================================

export interface ReceitaCompleta {
  id: string
  nome: string
  ativa: boolean
  receita_itens: {
    produto_id: string
    dose: number
    produtos_quimicos: {
      codigo: string
      nome: string
      unidade: UnidadeDose
      densidade: number | null
    }
  }[]
}

export async function listarReceitas(): Promise<ReceitaCompleta[]> {
  const { data, error } = await supabase
    .from('receitas')
    .select(
      'id, nome, ativa, receita_itens ( produto_id, dose, produtos_quimicos ( codigo, nome, unidade, densidade ) )',
    )
    .order('nome')
  erro('receitas', error)
  return (data ?? []) as unknown as ReceitaCompleta[]
}

/**
 * Itens de UMA receita com os princípios ativos de cada produto — base da
 * ficha de químicos impressa (11/09/2026). Consulta única, feita no clique
 * de imprimir; `produto_principios` já existe desde principios-ativos-e-
 * direcao.sql, não precisa de migração.
 */
export interface ItemReceitaComPrincipios {
  produto_id: string
  dose: number
  produtos_quimicos: {
    codigo: string
    nome: string
    unidade: UnidadeDose
    densidade: number | null
    produto_principios: {
      nome: string
      concentracao: number | null
      unidade_conc: 'g/L' | 'g/kg' | '%'
      classe: ClasseAgronomica
    }[]
  } | null
}

export async function itensReceitaComPrincipios(receitaId: string): Promise<ItemReceitaComPrincipios[]> {
  const { data, error } = await supabase
    .from('receita_itens')
    .select(
      'produto_id, dose, produtos_quimicos ( codigo, nome, unidade, densidade, produto_principios ( nome, concentracao, unidade_conc, classe ) )',
    )
    .eq('receita_id', receitaId)
  erro('itens da receita (ficha de químicos)', error)
  return (data ?? []) as unknown as ItemReceitaComPrincipios[]
}

export interface EmbalagemLinha {
  codigo: string
  codigo_ext: string | null
  descricao: string
  /** Nulos numa embalagem de peso fixo (saco de 10/20 kg). */
  sementes: number | null
  fator_peso: number | null
  /** Preenchido = embalagem por peso, fora dos ERPs; vence o pms × fator. */
  peso_fixo_kg: number | null
}

export async function listarEmbalagens(): Promise<EmbalagemLinha[]> {
  // BAGPL é só do pré-lote do Recebimento no mapa (15/12/2026): nenhuma tela do TSI a oferece
  const { data, error } = await supabase
    .from('embalagens')
    .select('*')
    .neq('codigo', EMBALAGEM_PRE_LOTE)
    .order('codigo')
  erro('embalagens', error)
  return (data ?? []) as EmbalagemLinha[]
}

export interface TurnoLinha {
  id: number
  nome: string
  inicio: string
  fim: string
  horas: number
}

export async function listarTurnos(): Promise<TurnoLinha[]> {
  const { data, error } = await supabase.from('turnos').select('*').order('id')
  erro('turnos', error)
  return (data ?? []) as TurnoLinha[]
}
