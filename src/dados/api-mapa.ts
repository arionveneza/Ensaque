/**
 * Dados da aba Mapa e Montagem de Carga (28/08/2026).
 *
 * A unidade é a COMBINAÇÃO lote + tratamento ('SEM TSI' = semente branca):
 * o mesmo lote existe branco e tratado ao mesmo tempo, em endereços
 * diferentes — o endereçamento físico do Arion provou (28/08/2026).
 *
 * `lotes_mapa` é outra vista do estoque, separada de `lotes_semente` de
 * propósito: TODO lote do SAP do depósito VEN_GER, com substituição total a
 * cada upload — o que não vem na carga é apagado (lote zerado some do
 * mapa), e os endereços (lote_enderecos) sobrevivem enquanto a combinação
 * existir, porque a gravação é upsert pela chave composta.
 */

import type { PesoLoteMapa } from '@/dominio/baixasMapa'
import { supabase } from '@/lib/supabase'
import { ARMAZENS_GALPAO } from '@/dominio/endereco'
import type { EnriquecimentoTratado, LoteMapaConvertido } from '@/dominio/importacao/mapa'

const erro = (contexto: string, e: { message: string } | null) => {
  if (e) throw new Error(`${contexto}: ${e.message}`)
}

export interface EnderecoLote {
  id: string
  armazem: string
  bloco: string
  /** Nem sempre é número (CORREDOR, SILO). Número maior = frente do bloco. */
  quadra: string
  /** Opcional — o endereçamento físico não controla bags por endereço. */
  bags: number | null
}

export interface LoteMapaLinha {
  lote: string
  /** 'SEM TSI' = semente branca. */
  tratamento: string
  cultivar: string
  embalagem: string
  pms: number | null
  peso_bag_kg: number
  bags: number
  destinacao: string | null
  classificacao: string | null
  peneira: string | null
  categoria: string | null
  /** Estava na lista do SAP do último inventário aplicado e ninguém contou. */
  nao_encontrado_inventario_em: string | null
  /** Marcado como DESCARTE à mão no mapa (03/11/2026) — quando e por quê. */
  descarte_em?: string | null
  descarte_motivo?: string | null
  lote_enderecos: EnderecoLote[]
}

/**
 * Todas as combinações do mapa, com endereços. Devolve null quando a tabela
 * ainda não existe no formato novo (migração mapa-lote-tratamento.sql
 * pendente) — a tela avisa em vez de quebrar.
 */
export async function listarLotesMapa(): Promise<LoteMapaLinha[] | null> {
  // bags > 0: carga CARREGADA zera o lote no mapa (gatilho) — a linha fica
  // no banco pro desfazer devolver, mas some da tela.
  // PAGINADO: o PostgREST corta em 1.000 linhas EM SILÊNCIO, e um limit()
  // maior não passa do teto do servidor — o mapa tinha 980 combinações com
  // saldo em 27/09/2026. Ordem estável (cultivar, lote, tratamento) pra
  // nenhuma linha pular ou repetir entre as páginas.
  // nível 2 = com a marca do inventário E o descarte (mapa-descarte.sql);
  // 1 = só a marca; 0 = nenhuma das duas (janelas pré-migração)
  const colunas = (nivel: number) =>
    `lote, tratamento, cultivar, embalagem, pms, peso_bag_kg, bags, destinacao, classificacao, peneira, categoria, ${nivel >= 1 ? 'nao_encontrado_inventario_em, ' : ''}${nivel >= 2 ? 'descarte_em, descarte_motivo, ' : ''}lote_enderecos ( id, armazem, bloco, quadra, bags )`
  const pagina = (de: number, nivel: number) =>
    supabase
      .from('lotes_mapa')
      .select(colunas(nivel))
      .gt('bags', 0)
      .order('cultivar')
      .order('lote')
      .order('tratamento')
      .range(de, de + 999)
  let nivel = 2
  const linhas: object[] = []
  for (let de = 0; ; de += 1000) {
    let r = await pagina(de, nivel)
    while (r.error?.code === '42703' && nivel > 0) {
      // coluna nova que o banco ainda não tem: mapa-descarte.sql (nível 2) ou
      // inventario-mapa-ajuste-reserva.sql (nível 1) pendente
      nivel--
      r = await pagina(de, nivel)
    }
    if (r.error) {
      // null SÓ na janela pré-migração (tabela ausente); erro transitório
      // (rede) propaga — devolver null fazia a tela operar com mapa vazio e
      // salvar carga apagando lotes (varredura de 30/08/2026)
      if (['42P01', 'PGRST200', 'PGRST205'].includes(r.error.code ?? '')) return null
      throw new Error(`carregar o mapa: ${r.error.message}`)
    }
    const bloco = (r.data ?? []) as object[]
    linhas.push(...bloco)
    if (bloco.length < 1000) break
  }
  return linhas.map((l) => ({
    nao_encontrado_inventario_em: null,
    descarte_em: null,
    descarte_motivo: null,
    ...l,
  })) as unknown as LoteMapaLinha[]
}

/**
 * Marca a combinação como DESCARTE (03/11/2026): destinação vira DESCARTE,
 * com motivo, e o upload do SAP/inventário não tira. RPC marcar_descarte_mapa
 * (migração mapa-descarte.sql; ação mapa/ajustar).
 */
export async function marcarDescarteMapa(lote: string, tratamento: string, motivo: string): Promise<void> {
  const { error } = await supabase.rpc('marcar_descarte_mapa', {
    p_lote: lote,
    p_tratamento: tratamento,
    p_motivo: motivo,
  })
  erro('marcar como descarte — a migração mapa-descarte.sql já rodou?', error)
}

/** Tira do descarte: volta à destinação de antes (ou fica sem). */
export async function desmarcarDescarteMapa(lote: string, tratamento: string, motivo: string): Promise<void> {
  const { error } = await supabase.rpc('desmarcar_descarte_mapa', {
    p_lote: lote,
    p_tratamento: tratamento,
    p_motivo: motivo,
  })
  erro('tirar do descarte — a migração mapa-descarte.sql já rodou?', error)
}

/**
 * Upload do SAP no modelo alimentado pela produção (30/08/2026):
 * - semente BRANCA segue com substituição total (upsert + delete do que não
 *   veio — combinação que zerou no SAP some; endereços de quem continua
 *   sobrevivem pelo upsert);
 * - lote TRATADO não é criado nem apagado pelo upload (quem cria é a ordem
 *   de produção em "Qualidade apontada"; quem baixa é a carga CARREGADA) —
 *   o upload só ENRIQUECE destinação/classe pela RPC, casando número base
 *   + tratamento.
 */
export async function importarLotesMapa(
  brancos: LoteMapaConvertido[],
  enriquecimentos: EnriquecimentoTratado[],
): Promise<{ gravados: number; enriquecidos: number }> {
  // substituição total NO SERVIDOR, por conjunto — o delete por timestamp
  // do cliente perdia/preservava lote errado quando um gatilho tocava a
  // linha durante o upload (varredura de 30/08/2026)
  const sub = await supabase.rpc('substituir_brancas_mapa', { p_lotes: brancos })
  if (sub.error) {
    throw new Error(
      `gravar lotes do mapa: ${sub.error.message} — a migração varredura-mapa-2026-08-30.sql já rodou?`,
    )
  }

  const rpc = await supabase.rpc('enriquecer_tratados', { p_itens: enriquecimentos })
  if (rpc.error) {
    throw new Error(
      `carimbar destinação dos tratados: ${rpc.error.message} — a migração mapa-alimentado-pela-producao.sql já rodou?`,
    )
  }
  return { gravados: (sub.data as number) ?? brancos.length, enriquecidos: (rpc.data as number) ?? 0 }
}

/**
 * Lote AVULSO no mapa (31/08/2026): entrada manual pra o que não veio de
 * upload nem de ordem (lote antigo, correção, chegada fora do fluxo).
 * ATENÇÃO à semântica: branca avulsa que não estiver na planilha SOME no
 * próximo upload do SAP (substituição total); tratada persiste.
 */
export async function criarLoteMapa(l: {
  lote: string
  tratamento: string
  cultivar: string
  embalagem: string
  pms: number | null
  peso_bag_kg: number
  bags: number
  destinacao: string | null
  classificacao: string | null
}): Promise<void> {
  const { error } = await supabase.from('lotes_mapa').insert({
    ...l,
    peneira: null,
    categoria: null,
    atualizado_em: new Date().toISOString(),
  })
  if (error) {
    if (error.code === '23505') {
      throw new Error(`A combinação ${l.lote} · ${l.tratamento} já existe no mapa.`)
    }
    throw new Error(`criar lote no mapa: ${error.message}`)
  }
}

/** Substitui os endereços de UMA combinação lote + tratamento. */
export async function salvarEnderecos(
  lote: string,
  tratamento: string,
  enderecos: { armazem: string; bloco: string; quadra: string; bags: number | null }[],
  usuarioId: string,
): Promise<void> {
  const del = await supabase
    .from('lote_enderecos')
    .delete()
    .eq('lote', lote)
    .eq('tratamento', tratamento)
  erro('limpar endereços do lote', del.error)
  // o mesmo endereço em duas linhas vira uma só (índice único por
  // combinação + endereço desde 04/10/2026): soma os bags; desconhecido em
  // qualquer uma das duas continua desconhecido
  const porEndereco = new Map<string, (typeof enderecos)[number]>()
  for (const e of enderecos) {
    const k = `${e.armazem}|${e.bloco}|${e.quadra}`
    const ja = porEndereco.get(k)
    porEndereco.set(
      k,
      ja ? { ...ja, bags: ja.bags != null && e.bags != null ? ja.bags + e.bags : null } : e,
    )
  }
  if (porEndereco.size > 0) {
    const ins = await supabase.from('lote_enderecos').insert(
      [...porEndereco.values()].map((e) => ({ ...e, lote, tratamento, criado_por: usuarioId })),
    )
    erro('gravar endereços do lote', ins.error)
  }
}

/**
 * SOMA um endereço à combinação (não substitui, diferente de
 * salvarEnderecos): usado pelo endereçamento embutido na conferência de
 * quantidade produzida (08/09/2026) — a ordem pode ser a segunda do mesmo
 * lote+tratamento e os endereços anteriores devem sobreviver. Endereço
 * igual já existente: bags somam (desconhecido continua desconhecido,
 * mesma regra do moverEndereco).
 */
export async function somarEndereco(
  lote: string,
  tratamento: string,
  endereco: { armazem: string; bloco: string; quadra: string },
  bags: number | null,
  usuarioId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('lote_enderecos')
    .select('id, bags')
    .eq('lote', lote)
    .eq('tratamento', tratamento)
    .eq('armazem', endereco.armazem)
    .eq('bloco', endereco.bloco)
    .eq('quadra', endereco.quadra)
    .limit(1)
  erro('consultar endereço do lote', error)
  const existente = (data ?? [])[0] as { id: string; bags: number | null } | undefined
  if (existente) {
    const novo = existente.bags != null && bags != null ? existente.bags + bags : null
    const upd = await supabase.from('lote_enderecos').update({ bags: novo }).eq('id', existente.id)
    erro('somar no endereço do lote', upd.error)
  } else {
    const ins = await supabase
      .from('lote_enderecos')
      .insert({ ...endereco, lote, tratamento, bags, criado_por: usuarioId })
    erro('endereçar o lote', ins.error)
  }
}

/**
 * Ajuste MANUAL de saldo do mapa (08/09/2026): ± quantidade numa
 * combinação, com motivo obrigatório e endereço opcional — rastro em
 * mapa_ajustes. Devolve o novo saldo.
 */
export async function ajustarSaldoMapa(a: {
  lote: string
  tratamento: string
  delta: number
  motivo: string
  armazem: string | null
  bloco: string | null
  quadra: string | null
}): Promise<number> {
  const { data, error } = await supabase.rpc('ajustar_saldo_mapa', {
    p_lote: a.lote,
    p_tratamento: a.tratamento,
    p_delta: a.delta,
    p_motivo: a.motivo,
    p_armazem: a.armazem,
    p_bloco: a.bloco,
    p_quadra: a.quadra,
  })
  erro('ajustar o estoque — a migração inventario-mapa-ajuste-reserva.sql já rodou?', error)
  return (data as number) ?? 0
}

/**
 * Exclui a combinação do mapa (04/10/2026): saldo a zero, endereços apagados
 * e rastro no histórico de ajustes, com motivo — RPC excluir_lote_mapa
 * (migração mapa-excluir-lote.sql).
 */
export async function excluirLoteMapa(lote: string, tratamento: string, motivo: string): Promise<void> {
  const { error } = await supabase.rpc('excluir_lote_mapa', {
    p_lote: lote,
    p_tratamento: tratamento,
    p_motivo: motivo,
  })
  erro('excluir o lote do mapa — a migração mapa-excluir-lote.sql já rodou?', error)
}

export interface ResumoEsvaziar {
  combinacoes: number
  zerados: number
  bags_retirados: number
  /** Pré-lotes do Recebimento endereçados no armazém, que não saem (15/12/2026). */
  pre_lotes_mantidos?: number
}

/**
 * Esvazia um armazém do mapa (13/10/2026, pedido do Arion: "deletar todos os
 * lotes de um armazém"): tira todos os endereços daquele armazém e desconta
 * dos lotes o que estava lá — lote que só estava lá fica zerado. Rastro em
 * mapa_ajustes por combinação. RPC esvaziar_armazem_mapa.
 */
export async function esvaziarArmazemMapa(armazem: string, motivo: string): Promise<ResumoEsvaziar> {
  const { data, error } = await supabase.rpc('esvaziar_armazem_mapa', {
    p_armazem: armazem,
    p_motivo: motivo,
  })
  erro('esvaziar o armazém — a migração inventario-por-armazem.sql já rodou?', error)
  return data as ResumoEsvaziar
}

export interface AjusteMapa {
  id: string
  lote: string
  tratamento: string
  delta: number
  motivo: string
  armazem: string | null
  bloco: string | null
  quadra: string | null
  saldo_depois: number
  criado_em: string
  criado_por: string | null
  /** Estorno de baixas (20/10/2026): carimbo da linha ORIGINAL quando foi estornada. */
  estornado_em: string | null
  /** Na linha de ESTORNO: o ajuste original que ela desfaz. */
  estorno_de: string | null
}

export interface OpcoesAjustes {
  /** Intervalo [de, ate) ISO de `criado_em` — o filtro de período do histórico. */
  de?: string
  ate?: string
}

/** Rastro dos armazéns TSI Entrada/Saída (14/10/2026): o que cada ordem moveu. */
export interface MovimentoTsi {
  id: string
  ordem_id: string | null
  lote: string
  tratamento: string
  sentido: 'entrada' | 'estorno' | 'consumo' | 'saida' | 'enderecado' | 'desfeito'
  de_armazem: string | null
  de_bloco: string | null
  de_quadra: string | null
  para_armazem: string | null
  para_bloco: string | null
  para_quadra: string | null
  bags: number
  ts: string
}

export async function listarMovimentosTsi(limite = 300): Promise<MovimentoTsi[]> {
  const { data, error } = await supabase
    .from('mapa_movimentos_tsi')
    .select('id, ordem_id, lote, tratamento, sentido, de_armazem, de_bloco, de_quadra, para_armazem, para_bloco, para_quadra, bags, ts')
    .order('ts', { ascending: false })
    .limit(limite)
  if (error) {
    // janela pré-migração: tabela ainda não existe — a tela esconde o rastro
    if (['42P01', 'PGRST200', 'PGRST205'].includes(error.code ?? '')) return []
    throw new Error(`listar movimentos TSI: ${error.message}`)
  }
  return (data ?? []) as unknown as MovimentoTsi[]
}

/**
 * Histórico INTEIRO de ajustes/baixas do mapa no período (07/12/2026, pedido
 * do Arion: "estão mostrando apenas as últimas 50, eu preciso ver todas as
 * baixas"). Paginado: o PostgREST corta em 1.000 linhas em silêncio (2.304
 * ajustes de 04/10 a 07/12/2026). Mais recente primeiro, `id` desempata pra
 * nenhuma linha pular ou repetir entre as páginas.
 */
export async function listarAjustesMapa(opcoes: OpcoesAjustes = {}): Promise<AjusteMapa[]> {
  const pagina = (ini: number) => {
    let q = supabase
      .from('mapa_ajustes')
      .select('id, lote, tratamento, delta, motivo, armazem, bloco, quadra, saldo_depois, criado_em, criado_por, estornado_em, estorno_de')
    if (opcoes.de) q = q.gte('criado_em', opcoes.de)
    if (opcoes.ate) q = q.lt('criado_em', opcoes.ate)
    return q.order('criado_em', { ascending: false }).order('id').range(ini, ini + 999)
  }
  const linhas: AjusteMapa[] = []
  for (let ini = 0; ; ini += 1000) {
    const { data, error } = await pagina(ini)
    if (error) {
      // janela pré-migração: tabela ainda não existe — a tela esconde o cartão
      if (['42P01', 'PGRST200', 'PGRST205'].includes(error.code ?? '')) return []
      throw new Error(`listar ajustes de estoque: ${error.message}`)
    }
    const bloco = (data ?? []) as unknown as AjusteMapa[]
    linhas.push(...bloco)
    if (bloco.length < 1000) break
  }
  return linhas
}

/**
 * Cultivar, embalagem e peso do bag de TODAS as combinações do mapa, inclusive
 * as zeradas (07/12/2026): o histórico de baixas mostra o peso baixado, e o
 * lote excluído/carregado fica com bags 0 — o `listarLotesMapa` não o traz.
 */
export async function listarPesosMapa(): Promise<PesoLoteMapa[]> {
  const linhas: PesoLoteMapa[] = []
  for (let ini = 0; ; ini += 1000) {
    const { data, error } = await supabase
      .from('lotes_mapa')
      .select('lote, tratamento, cultivar, embalagem, peso_bag_kg')
      .order('lote')
      .order('tratamento')
      .range(ini, ini + 999)
    if (error) {
      if (['42P01', 'PGRST200', 'PGRST205'].includes(error.code ?? '')) return []
      throw new Error(`pesos do mapa: ${error.message}`)
    }
    const bloco = (data ?? []) as unknown as PesoLoteMapa[]
    linhas.push(...bloco)
    if (bloco.length < 1000) break
  }
  return linhas
}

/**
 * Estorna uma baixa do mapa (20/10/2026): soma o delta de volta na combinação,
 * devolve ao endereço informado (opcional — sem ele só o saldo volta) e grava
 * a linha de estorno apontando pra original. RPC estornar_ajuste_mapa
 * (migração mapa-estorno-ajuste.sql). Devolve o novo saldo.
 */
export async function estornarAjusteMapa(
  id: string,
  motivo: string,
  endereco: { armazem: string; bloco: string; quadra: string } | null,
): Promise<number> {
  const { data, error } = await supabase.rpc('estornar_ajuste_mapa', {
    p_ajuste: id,
    p_motivo: motivo,
    p_armazem: endereco?.armazem ?? null,
    p_bloco: endereco?.bloco ?? null,
    p_quadra: endereco?.quadra ?? null,
  })
  erro('estornar a baixa — a migração mapa-estorno-ajuste.sql já rodou?', error)
  return (data as number) ?? 0
}

export interface EnderecoContadoLinha {
  armazem: string
  bloco: string
  quadra: string
  bags: number | null
  /** Quando foi contado (ISO). */
  em: string
}

/**
 * Último lançamento de inventário da combinação ANTES de um instante — a
 * sugestão de endereço de volta pro estorno de uma exclusão (que apagou os
 * endereços sem guardar onde estavam). Só armazém A–E; null se nunca contada.
 */
export async function ultimoEnderecoContado(
  lote: string,
  tratamento: string,
  antesDe: string,
): Promise<EnderecoContadoLinha | null> {
  const { data, error } = await supabase
    .from('inventario_itens')
    .select('armazem, bloco, quadra, bags, criado_em')
    .eq('lote', lote)
    .eq('tratamento', tratamento)
    .lt('criado_em', antesDe)
    .in('armazem', [...ARMAZENS_GALPAO])
    .order('criado_em', { ascending: false })
    .limit(1)
  erro('buscar o último endereço contado', error)
  const r = (data ?? [])[0] as
    | { armazem: string; bloco: string; quadra: string; bags: number | null; criado_em: string }
    | undefined
  return r ? { armazem: r.armazem, bloco: r.bloco, quadra: r.quadra, bags: r.bags, em: r.criado_em } : null
}

export interface DestinoEndereco {
  armazem: string
  bloco: string
  quadra: string
}

/**
 * Movimenta um endereço — o lote INTEIRO daquele endereço (bagsAMover null)
 * ou uma parte (bagsAMover > 0). Regras (28/08/2026):
 *
 * - mover tudo: se o destino já tem um endereço da MESMA combinação, funde
 *   (bags somam quando ambos são conhecidos; qualquer desconhecido vira
 *   desconhecido) e apaga a origem; senão, só troca o endereço da linha.
 * - mover parcial: a origem perde X bags (se a contagem dela é conhecida;
 *   zerou, apaga a linha — se é desconhecida, continua desconhecida) e o
 *   destino ganha X (fundindo com endereço existente da combinação, mesma
 *   regra de soma).
 */
export async function moverEndereco(params: {
  origem: EnderecoLote
  lote: string
  tratamento: string
  bagsAMover: number | null
  destino: DestinoEndereco
  enderecosDaCombinacao: EnderecoLote[]
  usuarioId: string
}): Promise<void> {
  const { origem, lote, tratamento, bagsAMover, destino, enderecosDaCombinacao, usuarioId } = params
  const destinoExistente = enderecosDaCombinacao.find(
    (e) =>
      e.id !== origem.id &&
      e.armazem === destino.armazem &&
      e.bloco === destino.bloco &&
      e.quadra === destino.quadra,
  )

  const atualizar = async (id: string, campos: Record<string, unknown>) => {
    const { data, error } = await supabase
      .from('lote_enderecos')
      .update(campos)
      .eq('id', id)
      .select('id')
    erro('mover endereço', error)
    // 0 linhas = o endereço mudou por baixo (outro usuário) — sem isto os
    // bags sumiam em silêncio (varredura de 30/08/2026)
    if ((data ?? []).length === 0) {
      throw new Error('o endereço mudou por baixo — recarregue e tente de novo')
    }
  }
  const apagar = async (id: string) => {
    const { data, error } = await supabase
      .from('lote_enderecos')
      .delete()
      .eq('id', id)
      .select('id')
    erro('mover endereço (limpar origem)', error)
    if ((data ?? []).length === 0) {
      throw new Error('o endereço mudou por baixo — recarregue e tente de novo')
    }
  }
  const inserir = async (campos: Record<string, unknown>) => {
    const { error } = await supabase
      .from('lote_enderecos')
      .insert({ lote, tratamento, criado_por: usuarioId, ...campos })
    erro('mover endereço (criar destino)', error)
  }

  const movendoTudo =
    bagsAMover == null || (origem.bags != null && bagsAMover >= origem.bags)

  if (movendoTudo) {
    if (destinoExistente) {
      const bags =
        destinoExistente.bags != null && origem.bags != null
          ? destinoExistente.bags + origem.bags
          : null
      await atualizar(destinoExistente.id, { bags })
      await apagar(origem.id)
    } else {
      await atualizar(origem.id, { ...destino })
    }
    return
  }

  // parcial
  if (origem.bags != null) {
    const resto = origem.bags - bagsAMover
    if (resto > 0) await atualizar(origem.id, { bags: resto })
    else await apagar(origem.id)
  }
  // origem com contagem desconhecida continua desconhecida — não inventamos número
  if (destinoExistente) {
    const bags = destinoExistente.bags != null ? destinoExistente.bags + bagsAMover : null
    await atualizar(destinoExistente.id, { bags })
  } else {
    await inserir({ ...destino, bags: bagsAMover })
  }
}

/**
 * A carga leva VÁRIOS produtos (decisão do Arion, 28/08/2026): primeiro se
 * monta a ordem de carregamento com cada produto (cultivar + tratamento +
 * bags pedidos) e depois se escolhem os lotes, produto a produto. O
 * cabeçalho não tem mais combinação única — migração carga-por-produto.sql.
 */
export interface NovaCargaMontada {
  numero: string
  peso_total_kg: number
  /** Placa/cliente/tara: saem na ordem de carregamento impressa (28/08/2026). */
  placa: string | null
  cliente: string | null
  tara_kg: number | null
  /** Tipo de veículo (id de VEICULOS_CARGA) — desenha o croqui (29/08/2026). */
  veiculo: string | null
}

export interface ItemCargaMontada {
  lote_id: string
  bags: number
  peso_kg: number
  /** Foto da destinação do SAP no momento — o aviso fica registrado. */
  destinacao: string | null
}

export interface ProdutoCargaMontada {
  cultivar: string
  /** 'SEM TSI' = semente branca. */
  tratamento: string
  /** Quanto foi PEDIDO — os lotes escolhidos podem ainda não cobrir tudo. */
  bags_solicitados: number
  itens: ItemCargaMontada[]
}

/**
 * Toda gravação passa pela RPC salvar_carga_montada (transacional, migração
 * carga-por-produto.sql): criar/editar em requisições separadas deixava
 * carga órfã ou apagava os lotes salvos quando uma falhava no meio (achado
 * da revisão de 28/08/2026). SECURITY INVOKER — a RLS vale pra quem chama.
 */
async function salvarViaRpc(
  id: string | null,
  carga: NovaCargaMontada,
  produtos: ProdutoCargaMontada[],
  usuarioId: string | null,
): Promise<string> {
  const { data, error } = await supabase.rpc('salvar_carga_montada', {
    p_id: id,
    p_carga: carga,
    p_produtos: produtos,
    p_usuario: usuarioId,
  })
  erro('salvar carga montada — a migração carga-por-produto.sql já rodou?', error)
  return data as string
}

export async function criarCargaMontada(
  carga: NovaCargaMontada,
  produtos: ProdutoCargaMontada[],
  usuarioId: string,
): Promise<string> {
  return salvarViaRpc(null, carga, produtos, usuarioId)
}

/** Edita uma carga salva: atualiza o cabeçalho e SUBSTITUI produtos e lotes. */
export async function atualizarCargaMontada(
  id: string,
  carga: NovaCargaMontada,
  produtos: ProdutoCargaMontada[],
): Promise<void> {
  await salvarViaRpc(id, carga, produtos, null)
}

export async function excluirCargaMontada(id: string): Promise<void> {
  const { error } = await supabase.from('cargas_montadas').delete().eq('id', id)
  erro('excluir carga montada', error)
}

export interface ProdutoCargaLinha {
  id: string
  cultivar: string
  tratamento: string
  bags_solicitados: number
  carga_montada_itens: { lote_id: string; bags: number; peso_kg: number; destinacao: string | null }[]
}

export interface CargaMontadaLinha extends NovaCargaMontada {
  id: string
  criada_em: string
  /** Caminhão saiu — a carga não desconta mais o saldo dos lotes. */
  carregada_em: string | null
  /** Ciclo encerrado (depois de carregada). */
  finalizada_em: string | null
  /** Caminhos no bucket `cargas` — foto da carga pronta e da placa. */
  fotos: string[]
  carga_montada_produtos: ProdutoCargaLinha[]
}

// ================================================================
// Fotos da carga/placa — bucket `cargas`, mesma receita da Qualidade
// (upload na seleção; ver `src/componentes/SeletorFotos.tsx`)
// ================================================================

const BUCKET_FOTOS = 'cargas'

export async function enviarFotoCarga(cargaId: string, dataUrl: string): Promise<string> {
  const blob = await (await fetch(dataUrl)).blob()
  const caminho = `${cargaId}/${Date.now()}.jpg`
  const { error } = await supabase.storage
    .from(BUCKET_FOTOS)
    .upload(caminho, blob, { contentType: 'image/jpeg', upsert: false })
  if (error) {
    throw new Error(`enviar foto: ${error.message} — a migração carga-fotos.sql já rodou?`)
  }
  return caminho
}

/** O bucket é privado: a imagem só abre por link assinado, que expira. */
export async function urlFotoCarga(caminho: string): Promise<string | null> {
  const { data, error } = await supabase.storage
    .from(BUCKET_FOTOS)
    .createSignedUrl(caminho, 3600)
  if (error) return null
  return data?.signedUrl ?? null
}

/** Best-effort: falhar aqui só deixa um arquivo órfão no bucket privado. */
export async function removerFotoCarga(caminho: string): Promise<void> {
  await supabase.storage.from(BUCKET_FOTOS).remove([caminho])
}

/**
 * Grava a lista de caminhos na carga via RPC dedicada (varredura de
 * 30/08/2026): só a coluna fotos, com a permissão certa (quem monta OU
 * quem endereça) — o UPDATE direto exigia policy irrestrita pra Logística.
 */
export async function salvarFotosCarga(id: string, fotos: string[]): Promise<void> {
  const { error } = await supabase.rpc('salvar_fotos_carga', { p_id: id, p_fotos: fotos })
  erro('gravar fotos da carga — a migração varredura-mapa-2026-08-30.sql já rodou?', error)
}

/** Bags de um lote já alocados numa carga salva — trava o loteamento duplo. */
export interface LoteComprometido {
  carga_id: string
  /** Tratamento do PRODUTO da carga (o item não guarda tratamento). */
  tratamento: string
  lote_id: string
  bags: number
}

/**
 * Tudo que as cargas salvas já tomaram de cada lote (29/08/2026): o mesmo
 * lote pode estar em várias cargas, e a soma não pode passar do saldo do
 * SAP. Sem limite de linhas de propósito — a lista de cargas recentes
 * corta em 20, mas o comprometimento precisa enxergar todas.
 */
export async function listarLotesComprometidos(): Promise<LoteComprometido[]> {
  // carga CARREGADA não desconta mais: o caminhão saiu e o próximo upload
  // do SAP já reflete a saída — contar de novo dobrava (29/08/2026)
  let r = await supabase
    .from('carga_montada_produtos')
    .select('carga_id, tratamento, carga_montada_itens ( lote_id, bags ), cargas_montadas!inner ( carregada_em )')
    .is('cargas_montadas.carregada_em', null)
    .limit(10000)
  if (r.error?.code === '42703' || r.error?.code === 'PGRST200') {
    // antes da migração carga-carregada-finalizada.sql a coluna não existe
    r = (await supabase
      .from('carga_montada_produtos')
      .select('carga_id, tratamento, carga_montada_itens ( lote_id, bags )')
      .limit(10000)) as unknown as typeof r
  }
  // erro transitório PROPAGA — devolver [] desligava a trava de saldo em
  // silêncio e deixava lotear o mesmo lote duas vezes (varredura 30/08)
  if (r.error) throw new Error(`carregar comprometimento dos lotes: ${r.error.message}`)
  const linhas = (r.data ?? []) as unknown as {
    carga_id: string
    tratamento: string
    carga_montada_itens: { lote_id: string; bags: number }[]
  }[]
  return linhas.flatMap((p) =>
    (p.carga_montada_itens ?? []).map((i) => ({
      carga_id: p.carga_id,
      tratamento: p.tratamento,
      lote_id: i.lote_id,
      bags: i.bags,
    })),
  )
}

/**
 * Marcos do ciclo da carga (29/08/2026): CARREGADA quando o caminhão sai
 * (sai da conta de saldo dos lotes) e FINALIZADA encerrando o ciclo.
 * Ambos com data e autor, e desfazíveis (misclick no chão de fábrica).
 */
export type MarcoCarga = 'carregada' | 'finalizada'

export async function marcarCargaMontada(
  id: string,
  marco: MarcoCarga,
  usuarioId: string | null,
): Promise<void> {
  const campos =
    marco === 'carregada'
      ? { carregada_em: new Date().toISOString(), carregada_por: usuarioId }
      : { finalizada_em: new Date().toISOString(), finalizada_por: usuarioId }
  const { error } = await supabase.from('cargas_montadas').update(campos).eq('id', id)
  erro(
    `marcar carga como ${marco} — a migração carga-carregada-finalizada.sql já rodou?`,
    error,
  )
}

export async function desmarcarCargaMontada(id: string, marco: MarcoCarga): Promise<void> {
  const campos =
    marco === 'carregada'
      ? { carregada_em: null, carregada_por: null }
      : { finalizada_em: null, finalizada_por: null }
  const { error } = await supabase.from('cargas_montadas').update(campos).eq('id', id)
  erro(`desfazer ${marco}`, error)
}

/** Peso de semente já comprometido por ordens de PRODUÇÃO, por lote. */
export interface ConsumoOrdens {
  /** lotes_semente.id = o próprio nº do lote (bate com lotes_mapa.lote). */
  lote_id: string
  peso_kg: number
}

/**
 * Ordens de produção com lote selecionado RESERVAM a semente branca que o
 * mapa ainda mostra (pedido do Arion, 29/08 e 07/09/2026). A régua vai até
 * o APONTAMENTO ('Finalizada'): desse ponto em diante o PRÓPRIO MAPA já
 * foi debitado pelo gatilho (inventario-mapa-ajuste-reserva.sql) — contar
 * de novo dobraria. ESPELHO da trava server-side em salvar_carga_montada
 * (mudou um, mude o outro). peso_kg vem da v_ordens (bags × peso do bag DA
 * ORDEM); a conversão pra bags DO LOTE é no front, dividindo pelo
 * peso_bag_kg do lote no mapa.
 */
export async function listarConsumoOrdens(): Promise<ConsumoOrdens[]> {
  const { data, error } = await supabase
    .from('v_ordens')
    .select('lote_id, peso_kg, status')
    .not('status', 'in', '("Finalizada","Qualidade apontada","Apontada","Excluida")')
    .limit(10000)
  if (error) {
    // [] só quando a view não existe; o resto propaga (senão a trava de
    // consumo de ordens desligava em silêncio — varredura 30/08/2026)
    if (['42P01', '42703', 'PGRST205'].includes(error.code ?? '')) return []
    throw new Error(`carregar consumo das ordens: ${error.message}`)
  }
  const porLote = new Map<string, number>()
  for (const o of (data ?? []) as { lote_id: string | null; peso_kg: number | null }[]) {
    if (!o.lote_id) continue
    porLote.set(o.lote_id, (porLote.get(o.lote_id) ?? 0) + (o.peso_kg ?? 0))
  }
  return [...porLote.entries()].map(([lote_id, peso_kg]) => ({ lote_id, peso_kg }))
}

const SELECT_PRODUTOS_CARGA =
  'carga_montada_produtos ( id, cultivar, tratamento, bags_solicitados, carga_montada_itens ( lote_id, bags, peso_kg, destinacao ) )'

/**
 * Tudo que foi CARREGADO (relatório da expedição, 30/08/2026): cargas com
 * carregada_em no período — sem o corte de 20 da lista de recentes.
 * `desdeIso` null = desde sempre.
 */
export async function listarCargasCarregadas(
  desdeIso: string | null,
): Promise<CargaMontadaLinha[]> {
  let q = supabase
    .from('cargas_montadas')
    .select(
      `id, numero, placa, cliente, tara_kg, peso_total_kg, veiculo, criada_em, carregada_em, finalizada_em, fotos, ${SELECT_PRODUTOS_CARGA}`,
    )
    .not('carregada_em', 'is', null)
    .order('carregada_em', { ascending: false })
    .limit(500)
  if (desdeIso) q = q.gte('carregada_em', desdeIso)
  const { data, error } = await q
  if (error) return []
  return (data ?? []) as unknown as CargaMontadaLinha[]
}

export async function listarCargasMontadas(limite = 100): Promise<CargaMontadaLinha[]> {
  // itens penduram no PRODUTO (produto_id) — o embed aninhado usa essa FK
  let r = await supabase
    .from('cargas_montadas')
    .select(
      `id, numero, placa, cliente, tara_kg, peso_total_kg, veiculo, criada_em, carregada_em, finalizada_em, fotos, ${SELECT_PRODUTOS_CARGA}`,
    )
    .order('criada_em', { ascending: false })
    .limit(limite)
  if (r.error?.code === '42703') {
    // janela pré-migração (carga-veiculo.sql / carga-carregada-finalizada.sql)
    r = (await supabase
      .from('cargas_montadas')
      .select(`id, numero, placa, cliente, tara_kg, peso_total_kg, criada_em, ${SELECT_PRODUTOS_CARGA}`)
      .order('criada_em', { ascending: false })
      .limit(limite)) as unknown as typeof r
  }
  if (r.error) {
    // só a janela pré-migração vira lista vazia (tabela/relacionamento ainda
    // não existem); o resto é erro de verdade e a tela mostra — devolver []
    // pra queda de rede fazia a Balança ver "nenhuma carga" e remontar uma
    // carga que já existia (achado da revisão de 28/08/2026)
    if (['42P01', 'PGRST200', 'PGRST205'].includes(r.error.code ?? '')) return []
    erro('listar cargas montadas', r.error)
  }
  return (r.data ?? []).map((c) => ({
    carregada_em: null,
    finalizada_em: null,
    veiculo: null,
    fotos: [],
    ...(c as object),
  })) as unknown as CargaMontadaLinha[]
}
