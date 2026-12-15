import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import readXlsxFile from 'read-excel-file/browser'
import * as m from '@/dados/api-mapa'
import type {
  CargaMontadaLinha, ConsumoOrdens, EnderecoLote, LoteComprometido, LoteMapaLinha,
  ProdutoCargaLinha,
} from '@/dados/api-mapa'
import {
  converterLotesMapa, DEPOSITO_MAPA, ehPreLote, ehRelatorioMapa, loteBase, SEM_TSI,
  type ResultadoLotesMapa,
} from '@/dominio/importacao/mapa'
import type { Linha } from '@/dominio/importacao/simpleagro'
import { useAuth } from '@/auth/AuthProvider'
import {
  listarInventarios, listarItensInventario, listarResultadosInventario, recontarInventario,
  substituirArmazemPeloInventario, ultimoInventarioAplicado,
  type InventarioLinha, type ItemInventario, type ResultadoInventario,
} from '@/dados/api-inventario'
import { alocacoesDaContagem } from '@/dominio/inventario'
import { situacaoDe } from '@/dominio/inventario'
import { useRealtime } from '@/dados/useRealtime'
import { useRascunho, type Rascunho } from '@/lib/useRascunho'
import {
  abrirJanelaImpressao, exportarXlsx, imprimirCroquiCarga, imprimirOrdemCarregamento, type ColunaExport,
} from '@/lib/exportar'
import { estoqueVivo } from '@/dominio/estoqueVivo'
import {
  MOTIVOS_DESCARTE, MOTIVO_TIRAR_DESCARTE, candidatosDescarte, ehDescarte, resumoDescarte,
} from '@/dominio/descarte'
import {
  MOTIVO_ESTORNO_PADRAO, bagsDeVolta, ehEstorno, enderecoSugerido, filtrarAjustes,
  podeEstornar, rotuloSugestao, type SugestaoEndereco, type TipoAjuste,
} from '@/dominio/estornoAjuste'
import {
  casaBusca, chaveLoteMapa, diaLocal, intervaloPeriodo, pesoDoAjuste, resumoBaixas, rotuloDias,
  totaisPorLote, type PesoLoteMapa,
} from '@/dominio/baixasMapa'
import { listarNomesUsuarios } from '@/dados/api-gestao'
import { VEICULOS_CARGA, veiculoDe } from '@/dominio/croqui'
import { SeletorFotos } from '@/componentes/SeletorFotos'
import {
  Aviso, Botao, Cartao, Erro, Pagina, SeletorArmazem, SeletorBloco, SeletorQuadra, Tabela, Tag,
  Vazio, dataHoraCurta,
  enderecoLote, exportarCsv, inteiro, n, somaDias,
} from '@/componentes/ui'
import {
  ARMAZENS_GALPAO, TSI_ENTRADA, TSI_SAIDA, ehArmazemTsi, normalizaEndereco, problemaEndereco,
  rotuloArmazem, rotuloEndereco,
} from '@/dominio/endereco'

/**
 * Mapa e Montagem de Carga (28/08/2026).
 *
 * A unidade é a COMBINAÇÃO lote + tratamento ('SEM TSI' = semente branca).
 * O mapa é uma GRADE por armazém (blocos nas colunas, quadras nas linhas,
 * quadra maior no topo = frente = acesso fácil), no formato do painel que a
 * operação já usava. Clicar numa posição abre os lotes que estão ali, com
 * a Destinação do SAP (ou "livre") e as ações de mover/endereçar.
 *
 * Os bags de um lote em vários endereços são RATEADOS: contagem por
 * endereço quando existe; o que falta divide igual entre os endereços sem
 * contagem (marcado ~ estimado) — sem isso o lote inteiro aparecia somado
 * em cada lugar e o total do armazém dobrava (achado do Arion, 28/08/2026).
 */

const rotuloTratamento = (t: string) =>
  t === SEM_TSI ? 'SEM TSI (branca)' : ehPreLote(t) ? 'PRÉ-LOTE (Recebimento)' : t
/** Cor da etiqueta do tipo: branca neutra, pré-lote do Recebimento roxo, tratado azul. */
const corTratamento = (t: string) => (t === SEM_TSI ? 'neutro' : ehPreLote(t) ? 'roxo' : 'info')
const chaveDe = (l: { lote: string; tratamento: string }) => `${l.lote}|${l.tratamento}`

const ehNumero = (q: string) => /^\d+$/.test(q)
/** Quadra numérica ordena da maior pra menor (frente primeiro); texto (CORREDOR, SILO) vai pro fim. */
const ordenaQuadras = (a: string, b: string): number => {
  const na = ehNumero(a) ? Number(a) : null
  const nb = ehNumero(b) ? Number(b) : null
  if (na != null && nb != null) return nb - na
  if (na != null) return -1
  if (nb != null) return 1
  return a.localeCompare(b)
}
const rotuloQuadra = (q: string) => (ehNumero(q) ? `QD${q.padStart(2, '0')}` : q)

const INPUT =
  'rounded-lg border border-stone-300 px-3 py-2 text-sm dark:border-stone-700 dark:bg-stone-800'

/** Quantidade recontada: inteiro ou até 2 casas — milhar recusado (1.000 ≠ 1). */
const parseBagsReconta = (t: string): number | null => {
  const s = t.trim()
  if (!/^\d+([.,]\d{1,2})?$/.test(s)) return null
  return Number(s.replace(',', '.'))
}

/** Um lote alocado num endereço, com os bags RATEADOS daquele lugar. */
interface Alocacao {
  lote: LoteMapaLinha
  endereco: EnderecoLote
  bags: number
  /** true quando o rateio dividiu o total entre endereços sem contagem. */
  estimado: boolean
}

/**
 * Rateia os bags do lote entre os endereços dele: contagem explícita vale;
 * o restante divide igual entre os endereços sem contagem. Um lote em 2
 * barracões aparece com a parte de cada um — nunca o total nos dois.
 */
function alocar(lotes: LoteMapaLinha[]): Alocacao[] {
  const out: Alocacao[] = []
  for (const l of lotes) {
    const es = l.lote_enderecos
    if (es.length === 0) continue
    const somaConhecida = es.reduce((s, e) => s + (e.bags ?? 0), 0)
    const desconhecidos = es.filter((e) => e.bags == null)
    const restante = Math.max(0, l.bags - somaConhecida)
    const porDesconhecido = desconhecidos.length > 0 ? restante / desconhecidos.length : 0
    // contagem por endereço maior que o SALDO do lote (carga saiu, upload
    // baixou, endereço ficou): reduz proporcionalmente e marca ~estimado —
    // sem isso o mapa mostrava bags que já foram embora (varredura 30/08)
    const escala = somaConhecida > l.bags && somaConhecida > 0 ? l.bags / somaConhecida : 1
    for (const e of es) {
      if (e.bags != null) {
        out.push({ lote: l, endereco: e, bags: e.bags * escala, estimado: escala < 1 })
      } else {
        out.push({ lote: l, endereco: e, bags: porDesconhecido, estimado: desconhecidos.length > 1 })
      }
    }
  }
  return out
}

interface ItemCargaForm {
  loteId: string
  bags: string
}

/** Um produto da carga em montagem: a combinação pedida e os lotes escolhidos. */
interface ProdutoCargaForm {
  /** Chave estável de React — o produto não tem id antes de salvar. */
  chave: string
  cultivar: string
  tratamento: string
  bags: string
  itens: ItemCargaForm[]
}

/** Rascunho da MONTAGEM (1ª etapa) — editandoId preenchido = editando carga salva. */
interface CargaForm {
  numero: string
  placa: string
  cliente: string
  tara: string
  /** Tipo de veículo (id de VEICULOS_CARGA) — desenha o croqui. */
  veiculo: string
  produtos: ProdutoCargaForm[]
  editandoId: string
}

const CARGA_VAZIA: CargaForm = {
  numero: '', placa: '', cliente: '', tara: '', veiculo: '', produtos: [], editandoId: '',
}

/**
 * Rascunho do LOTEAMENTO (2ª etapa, 29/08/2026) — etapa separada, com o
 * próprio Salvar: a montagem grava a carga "aguardando lotear" e o Lotear
 * abre a carga salva pra escolher os lotes. cargaId vazio = nada aberto.
 */
interface LotearForm {
  cargaId: string
  produtos: ProdutoCargaForm[]
}

const LOTEAR_VAZIO: LotearForm = { cargaId: '', produtos: [] }

const novaChave = (): string =>
  globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)

const produtoVazio = (): ProdutoCargaForm => ({
  chave: novaChave(), cultivar: '', tratamento: '', bags: '', itens: [],
})

/**
 * Migra o rascunho da carga do formato antigo (uma combinação no topo, no ar
 * em 28/08/2026) pro novo (produtos[]): sem isso o merge do useRascunho
 * devolvia produtos vazio e os lotes já escolhidos sumiam da tela em
 * silêncio. Roda uma vez, no import da tela.
 */
function migraRascunhoCargaAntigo() {
  try {
    const bruto = localStorage.getItem('tsi.rascunho.mapa.carga')
    if (!bruto) return
    const v = JSON.parse(bruto) as Record<string, unknown>
    if (!v || typeof v !== 'object' || 'produtos' in v) return
    if (!('itens' in v) && !('cultivar' in v)) return
    const temConteudo =
      (typeof v.cultivar === 'string' && v.cultivar) ||
      (Array.isArray(v.itens) && v.itens.length > 0)
    const novo: CargaForm = {
      numero: typeof v.numero === 'string' ? v.numero : '',
      placa: typeof v.placa === 'string' ? v.placa : '',
      cliente: typeof v.cliente === 'string' ? v.cliente : '',
      tara: typeof v.tara === 'string' ? v.tara : '',
      veiculo: '',
      editandoId: typeof v.editandoId === 'string' ? v.editandoId : '',
      produtos: temConteudo
        ? [{
            chave: novaChave(),
            cultivar: typeof v.cultivar === 'string' ? v.cultivar : '',
            tratamento: typeof v.tratamento === 'string' ? v.tratamento : '',
            bags: typeof v.bags === 'string' ? v.bags : '',
            itens: Array.isArray(v.itens) ? (v.itens as ItemCargaForm[]) : [],
          }]
        : [],
    }
    localStorage.setItem('tsi.rascunho.mapa.carga', JSON.stringify(novo))
  } catch {
    /* sem storage não há rascunho a migrar */
  }
}
migraRascunhoCargaAntigo()

interface Posicao {
  armazem: string
  bloco: string
  quadra: string
  /** Só este lote (chaveDe) — o "detalhes" de uma linha do Armazém TSI. */
  lote?: string
}

/**
 * Colunas do "Estoque vivo (.xlsx)" (19/10/2026): uma linha por combinação
 * lote + tratamento, o saldo repartido por armazém pelos mesmos rateios da
 * grade — ver src/dominio/estoqueVivo.ts.
 */
const COLUNAS_ESTOQUE_VIVO: ColunaExport[] = [
  { titulo: 'Cultivar', largura: 16 },
  { titulo: 'Lote', largura: 20 },
  { titulo: 'Tratamento', largura: 24 },
  { titulo: 'Embalagem', largura: 10 },
  { titulo: 'PMS (g)', tipo: 'numero', casas: 1, largura: 9 },
  { titulo: 'Peso do bag (kg)', tipo: 'numero', casas: 1, largura: 14 },
  { titulo: 'Saldo (bags)', tipo: 'numero', casas: 2, largura: 12 },
  { titulo: 'Peso (kg)', tipo: 'numero', casas: 0, largura: 11 },
  ...ARMAZENS_GALPAO.map((a) => ({ titulo: `Armazém ${a}`, tipo: 'numero' as const, casas: 2, largura: 11 })),
  { titulo: 'TSI Entrada', tipo: 'numero', casas: 2, largura: 11 },
  { titulo: 'TSI Saída', tipo: 'numero', casas: 2, largura: 11 },
  { titulo: 'Sem endereço', tipo: 'numero', casas: 2, largura: 12 },
  { titulo: 'Endereços', largura: 44 },
  { titulo: 'Destinação', largura: 14 },
  { titulo: 'Classificação', largura: 13 },
  { titulo: 'Peneira', largura: 9 },
  { titulo: 'Categoria', largura: 10 },
  { titulo: 'Situação', largura: 34 },
]
const ouVazio = (v: number) => (v > 0 ? v : null)

/** Chips do histórico de ajustes (estorno de baixas, 20/10/2026). */
const ROTULO_TIPO_AJUSTE: Record<TipoAjuste, string> = {
  todos: 'Todos',
  baixas: 'Baixas',
  exclusoes: 'Exclusões',
  ajustes: 'Ajustes',
  estornos: 'Estornos',
}
const chipCls = (ativo: boolean) =>
  `rounded-full border px-3 py-1 text-xs font-medium ${
    ativo
      ? 'border-stone-800 bg-stone-800 text-white dark:border-stone-200 dark:bg-stone-200 dark:text-stone-900'
      : 'border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800'
  }`
/** Quantas linhas o histórico desenha de cada vez (o resto vem no "mostrar mais"). */
const PASSO_HISTORICO = 300
const diaLocalHoje = () => diaLocal(new Date().toISOString())
const dataBr = (iso: string) => new Date(iso).toLocaleDateString('pt-BR')
const horaBr = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
const COLUNAS_HISTORICO: ColunaExport[] = [
  { titulo: 'Data', largura: 11 },
  { titulo: 'Hora', largura: 7 },
  { titulo: 'Quem', largura: 20 },
  { titulo: 'Lote', largura: 20 },
  { titulo: 'Cultivar', largura: 16 },
  { titulo: 'Tratamento', largura: 22 },
  { titulo: 'Embalagem', largura: 10 },
  { titulo: 'Bags', tipo: 'numero', casas: 2, largura: 9 },
  { titulo: 'Peso do bag (kg)', tipo: 'numero', casas: 2, largura: 10 },
  { titulo: 'Peso (kg)', tipo: 'numero', casas: 2, largura: 12 },
  { titulo: 'Saldo depois (bags)', tipo: 'numero', casas: 2, largura: 10 },
  { titulo: 'Endereço', largura: 14 },
  { titulo: 'Motivo', largura: 40 },
  { titulo: 'Estorno', largura: 22 },
]
const COLUNAS_TOTAL_LOTE: ColunaExport[] = [
  { titulo: 'Lote', largura: 20 },
  { titulo: 'Cultivar', largura: 16 },
  { titulo: 'Tratamento', largura: 22 },
  { titulo: 'Embalagem', largura: 10 },
  { titulo: 'Baixas', tipo: 'numero', largura: 8 },
  { titulo: 'Bags baixados', tipo: 'numero', casas: 2, largura: 10 },
  { titulo: 'Peso baixado (kg)', tipo: 'numero', casas: 2, largura: 13 },
  { titulo: 'Primeira baixa', largura: 16 },
  { titulo: 'Última baixa', largura: 16 },
  { titulo: 'Dias', largura: 30 },
]
/** Bags inteiros sem casa; meio bag com as casas que tiver. */
const fmtBags = (v: number) => n(v, Number.isInteger(v) ? 0 : 2)

/** Letra da classificação de qualidade ("Classe C" → "C"). */
const letraClasse = (classificacao: string | null): string | null => {
  const m = (classificacao ?? '').trim().match(/([A-Z])$/i)
  return m ? m[1].toUpperCase() : null
}

/** Valor especial do filtro de destinação pros lotes livres. */
const LIVRE = '(livre)'

const enderecoDe = (l: LoteMapaLinha) =>
  l.lote_enderecos
    .slice()
    .sort((a, b) => ordenaQuadras(a.quadra, b.quadra))
    .map((e) => `${e.armazem} ${e.bloco}${ehNumero(e.quadra) ? `-Q${e.quadra}` : ` ${e.quadra}`}`)
    .join(' · ')

/** Nota de acesso do lote: quadra numérica maior = frente; sem endereço por último. */
const maiorQuadra = (l: LoteMapaLinha): number => {
  const numericas = l.lote_enderecos
    .map((e) => (ehNumero(e.quadra) ? Number(e.quadra) : null))
    .filter((q): q is number => q != null)
  if (numericas.length > 0) return Math.max(...numericas)
  return l.lote_enderecos.length > 0 ? -1 : -2
}

/**
 * Quantos bags estão NA FRENTE do lote (quadras numéricas maiores do mesmo
 * armazém+bloco, rateado), no melhor endereço dele — é o material que
 * precisa sair da frente do box pra alcançar o lote. null = sem endereço
 * numérico, não dá pra ranquear. O próprio lote na frente não conta.
 */
function bagsNaFrenteDe(l: LoteMapaLinha, alocacoes: Alocacao[]): number | null {
  const custos = l.lote_enderecos
    .filter((e) => ehNumero(e.quadra))
    .map((e) =>
      alocacoes
        .filter(
          (a) =>
            a.endereco.armazem === e.armazem &&
            a.endereco.bloco === e.bloco &&
            ehNumero(a.endereco.quadra) &&
            Number(a.endereco.quadra) > Number(e.quadra) &&
            !(a.lote.lote === l.lote && a.lote.tratamento === l.tratamento),
        )
        .reduce((s, a) => s + a.bags, 0),
    )
  if (custos.length === 0) return null
  return Math.round(Math.min(...custos))
}

export default function Mapa() {
  const { usuario, permitido } = useAuth()
  const podeImportar = permitido('mapa', 'importar')
  const podeEnderecar = permitido('mapa', 'enderecar')
  const podeMontar = permitido('mapa', 'montar_carga')
  const podeAjustar = permitido('mapa', 'ajustar')
  // recontagem das pendências do inventário: quem conta, reconta
  const podeRecontar = permitido('inventario', 'contar')
  // fotos da carga: quem monta (PCP/Gestor) E quem está no pátio
  // endereçando (Logística) — decisão de 30/08/2026
  const podeFotografar = podeMontar || podeEnderecar

  const [lotes, setLotes] = useState<LoteMapaLinha[] | null>([])
  const [cargas, setCargas] = useState<CargaMontadaLinha[]>([])
  const [comprometidos, setComprometidos] = useState<LoteComprometido[]>([])
  const [consumoOrdens, setConsumoOrdens] = useState<ConsumoOrdens[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erro, setErro] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [previa, setPrevia] = useState<ResultadoLotesMapa | null>(null)
  const [importando, setImportando] = useState(false)
  const [enderecando, setEnderecando] = useState<LoteMapaLinha | null>(null)
  const [posicao, setPosicao] = useState<Posicao | null>(null)
  const [movendo, setMovendo] = useState<Alocacao | null>(null)
  const [fotosDe, setFotosDe] = useState<string | null>(null)
  const [novoLote, setNovoLote] = useState(false)
  const [ajustando, setAjustando] = useState(false)
  // ajuste aberto a partir de um lote do mapa (posição): já vem com o lote e
  // o endereço daquela posição (04/10/2026)
  const [ajusteInicial, setAjusteInicial] = useState<AjusteInicial | undefined>(undefined)
  const [excluindo, setExcluindo] = useState<LoteMapaLinha | null>(null)
  // descarte no mapa (03/11/2026): marcar vários de uma vez (cabeçalho) ou um
  // pelo detalhe do lote; desmarcar é sempre um
  const [descartando, setDescartando] = useState<{ lotes: LoteMapaLinha[]; acao: 'marcar' | 'desmarcar' } | null>(null)
  // esvaziar um armazém inteiro (13/10/2026): o que a grade mostra naquele armazém
  const [esvaziando, setEsvaziando] = useState<{ armazem: string; bags: number; combinacoes: number } | null>(null)
  // "armazém X inventário" (13/10/2026): inventários de um armazém ainda não
  // aplicados, com a contagem — viram grades próprias ao lado das reais
  const [inventariosArmazem, setInventariosArmazem] = useState<{ inv: InventarioLinha; itens: ItemInventario[] }[]>([])
  const [substituindo, setSubstituindo] = useState<{ inv: InventarioLinha; bags: number } | null>(null)
  // prefill do modal de ajuste quando vem do cartão de divergências
  const [ajustes, setAjustes] = useState<m.AjusteMapa[]>([])
  // estorno de baixas (20/10/2026, pedido do Arion: "precisamos de uma forma
  // de realizar o estorno destas baixas"): o histórico ganha filtro por dia e
  // tipo, quem fez, seleção múltipla e o modal. O dia fica num ref porque
  // `recarregar` roda de dentro do realtime com o closure velho.
  // Histórico INTEIRO (07/12/2026, pedido do Arion: "estão mostrando apenas
  // as últimas 50, eu preciso ver todas as baixas" e "contenha o peso total
  // baixado de cada lote e quantidade de bags, com a data"): período De/Até
  // (vazio = tudo), busca, peso por lançamento e a visão "total por lote".
  // O período fica num ref porque o realtime chama com o closure velho.
  const [deAjustes, setDeAjustes] = useState('')
  const [ateAjustes, setAteAjustes] = useState('')
  const periodoAjustesRef = useRef<{ de?: string; ate?: string }>({})
  const [buscaAjustes, setBuscaAjustes] = useState('')
  const [tipoAjustes, setTipoAjustes] = useState<TipoAjuste>('todos')
  const [visaoAjustes, setVisaoAjustes] = useState<'linhas' | 'lote'>('linhas')
  const [limiteAjustes, setLimiteAjustes] = useState(PASSO_HISTORICO)
  const [pesosMapa, setPesosMapa] = useState<Map<string, PesoLoteMapa>>(() => new Map())
  const [nomes, setNomes] = useState<Record<string, string>>({})
  const [selAjustes, setSelAjustes] = useState<Set<string>>(() => new Set())
  const [estornando, setEstornando] = useState<m.AjusteMapa[] | null>(null)
  const ajustesBusca = useMemo(
    () => ajustes.filter((a) => casaBusca(a, pesosMapa.get(chaveLoteMapa(a)), buscaAjustes)),
    [ajustes, pesosMapa, buscaAjustes],
  )
  const ajustesVisiveis = useMemo(() => filtrarAjustes(ajustesBusca, tipoAjustes), [ajustesBusca, tipoAjustes])
  const estornaveis = useMemo(() => ajustesVisiveis.filter(podeEstornar), [ajustesVisiveis])
  const resumoAjustes = useMemo(() => resumoBaixas(ajustesVisiveis, pesosMapa), [ajustesVisiveis, pesosMapa])
  const totaisLote = useMemo(() => totaisPorLote(ajustesVisiveis, pesosMapa), [ajustesVisiveis, pesosMapa])
  const periodoAtivo = !!(deAjustes || ateAjustes)
  // último inventário APLICADO — referência do cartão de pendências
  const [divInv, setDivInv] = useState<{
    titulo: string
    aplicado_em: string
    resultados: ResultadoInventario[]
  } | null>(null)

  // recarregável: a recontagem no cartão de pendências atualiza a foto
  const carregarDivInv = async () => {
    try {
      const inv = await ultimoInventarioAplicado()
      if (!inv) return
      const resultados = await listarResultadosInventario(inv.id)
      setDivInv({ titulo: inv.titulo, aplicado_em: inv.aplicado_em, resultados })
    } catch {
      // o cartão de pendências é cortesia — sem dados, sem cartão
    }
  }
  useEffect(() => {
    void carregarDivInv()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // recontagem inline no cartão de pendências; no NÃO CONTADO, contar e
  // endereçar é um ato só (pedido do Arion, 10/09/2026)
  const [recontandoPend, setRecontandoPend] = useState<string | null>(null)
  const [valorRecontaPend, setValorRecontaPend] = useState('')
  const [recontaArmazem, setRecontaArmazem] = useState('')
  const [recontaBloco, setRecontaBloco] = useState('')
  const [recontaQuadra, setRecontaQuadra] = useState('')
  const limparReconta = () => {
    setRecontandoPend(null)
    setValorRecontaPend('')
    setRecontaArmazem('')
    setRecontaBloco('')
    setRecontaQuadra('')
  }
  const recontarPendencia = async (
    resultadoId: string,
    bags: number,
    enderecar: { lote: string; tratamento: string } | null,
    /**
     * falta/sobra/fora do SAP JÁ tinham contagem e endereço antes — a
     * recontagem só corrigia o número, sem revisar onde está (pedido do
     * Arion, 11/09/2026: pode haver mais de um endereço pra combinação).
     * Reaproveita o MESMO modal de endereçamento (lista, não campo único)
     * usado em "Sem localização"/grade — abre pra revisão depois de
     * gravar, sem obrigar (o operador pode fechar sem mudar nada).
     */
    confirmarEndereco: LoteMapaLinha | null,
  ) => {
    try {
      await recontarInventario(resultadoId, bags)
      // não contado que foi contado COM endereço: SOMA o endereço (nunca
      // substitui) — o lote+tratamento no mapa não distingue embalagem,
      // e um mesmo lote+tratamento pode ter uma pendência por embalagem
      // (BB5M e MEIOBAG não somam); usar salvarEnderecos aqui apagaria o
      // endereço que a contagem de OUTRA embalagem acabou de gravar
      // (11/09/2026 — achado ao validar a tela com o Arion).
      const enderecoReconta = normalizaEndereco({
        armazem: recontaArmazem, bloco: recontaBloco, quadra: recontaQuadra,
      })
      if (enderecar && bags > 0 && enderecoReconta) {
        try {
          await m.somarEndereco(
            enderecar.lote,
            enderecar.tratamento,
            enderecoReconta,
            bags,
            usuario?.id ?? '',
          )
        } catch (e) {
          throw new Error(
            `Recontagem gravada, mas o endereçamento falhou: ${
              e instanceof Error ? e.message : String(e)
            } — a combinação aparece em "Sem localização" pra endereçar de novo.`,
          )
        }
      }
      limparReconta()
      setMsg(
        confirmarEndereco
          ? 'Recontagem gravada — confira o endereço da combinação.'
          : 'Recontagem gravada no inventário — a linha some quando bater com o SAP.',
      )
      await carregarDivInv()
      await recarregar()
      if (confirmarEndereco) setEnderecando(confirmarEndereco)
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
      await carregarDivInv()
      await recarregar()
    }
  }

  // -------- relatório do que foi carregado --------
  const [periodoCarregadas, setPeriodoCarregadas] =
    useState<'dia' | 'semana' | 'mes' | 'tudo'>('semana')
  const [carregadas, setCarregadas] = useState<CargaMontadaLinha[]>([])
  const desdeCarregadas = useMemo(() => {
    if (periodoCarregadas === 'tudo') return null
    // data LOCAL — toISOString é UTC e o "Hoje" virava ontem depois das 21h
    // no fuso de Goiás (varredura de 30/08/2026)
    const d = new Date()
    const hoje = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    return periodoCarregadas === 'dia'
      ? hoje
      : somaDias(hoje, periodoCarregadas === 'semana' ? -7 : -30)
  }, [periodoCarregadas])
  useEffect(() => {
    let vivo = true
    m.listarCargasCarregadas(desdeCarregadas).then((c) => {
      if (vivo) setCarregadas(c)
    })
    return () => {
      vivo = false
    }
    // `cargas` na dependência: marcar/desfazer carregada recarrega o relatório
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desdeCarregadas, cargas])

  // o histórico inteiro (milhares de linhas) e o peso de todas as combinações
  // NÃO recarregam a cada evento do mapa: têm realtime próprio em
  // mapa_ajustes, e as ações da tela (ajustar, excluir, estornar) recarregam
  // junto pelo recarregar() de sempre
  const recarregarAjustes = () =>
    Promise.all([m.listarAjustesMapa(periodoAjustesRef.current), m.listarPesosMapa()])
      .then(([aj, ps]) => {
        setAjustes(aj)
        setPesosMapa(new Map(ps.map((p) => [chaveLoteMapa(p), p])))
      })
      .catch((x) => setErro(x instanceof Error ? x.message : String(x)))

  const recarregar = (comAjustes = true) =>
    Promise.all([
      m.listarLotesMapa(),
      m.listarCargasMontadas(),
      m.listarLotesComprometidos(),
      m.listarConsumoOrdens(),
      comAjustes ? recarregarAjustes() : null,
    ])
      .then(([l, c, cp, co]) => {
        setLotes(l)
        setCargas(c)
        setComprometidos(cp)
        setConsumoOrdens(co)
      })
      .catch((x) => setErro(x instanceof Error ? x.message : String(x)))

  useEffect(() => {
    // o histórico entra pelo efeito do período, logo abaixo
    recarregar(false).finally(() => setCarregando(false))
    // quem fez cada ajuste (coluna Quem do histórico) — falha vira "—"
    listarNomesUsuarios().then(setNomes).catch(() => {})
  }, [])
  // trocar o período do histórico recarrega só os ajustes e zera a seleção
  useEffect(() => {
    periodoAjustesRef.current = intervaloPeriodo(deAjustes, ateAjustes)
    setSelAjustes(new Set())
    void recarregarAjustes()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deAjustes, ateAjustes])
  // filtro novo volta a desenhar do começo
  useEffect(() => setLimiteAjustes(PASSO_HISTORICO), [deAjustes, ateAjustes, buscaAjustes, tipoAjustes, visaoAjustes])
  useRealtime(['mapa_ajustes'], () => void recarregarAjustes(), { agruparMs: 1500 })
  // as tabelas filhas também: o cabeçalho da carga quase não carrega dado
  // exibido — sem os eventos de produtos/itens, outro tablet recarregava no
  // meio da gravação e ficava com a carga vazia até um F5 (revisão 28/08/2026)
  useRealtime(
    ['lotes_mapa', 'lote_enderecos', 'cargas_montadas', 'carga_montada_produtos', 'carga_montada_itens'],
    () => void recarregar(false),
  )

  // inventários de armazém em curso (não aplicados) e a contagem de cada um —
  // à parte do recarregar do mapa: falha aqui não derruba a grade real
  const recarregarInventariosArmazem = async () => {
    try {
      const lista = (await listarInventarios()) ?? []
      const abertos = lista.filter((i) => i.armazem && !i.aplicado_em)
      const itens = await Promise.all(abertos.map((i) => listarItensInventario(i.id)))
      setInventariosArmazem(abertos.map((inv, k) => ({ inv, itens: itens[k] })))
    } catch {
      // cortesia: sem os inventários ao alcance, só as grades reais
    }
  }
  useEffect(() => {
    void recarregarInventariosArmazem()
  }, [])
  useRealtime(['inventarios', 'inventario_itens'], () => void recarregarInventariosArmazem())

  // rascunhos moram AQUI (não nos cartões) de propósito: o "editar" e o
  // "lotear" das cargas salvas escrevem neles de fora (28–29/08/2026)
  const rascunhoCarga = useRascunho<CargaForm>('mapa.carga', CARGA_VAZIA)
  const rascunhoLotear = useRascunho<LotearForm>('mapa.lotear', LOTEAR_VAZIO)

  // -------- filtros do mapa --------
  const [fCultivar, setFCultivar] = useState('')
  const [fTratamento, setFTratamento] = useState('')
  const [fEmbalagem, setFEmbalagem] = useState('')
  const [fDestinacao, setFDestinacao] = useState<string[]>([])
  const [fClasse, setFClasse] = useState<string[]>([])
  const [busca, setBusca] = useState('')
  const filtroAtivo = !!(
    fCultivar || fTratamento || fEmbalagem || busca.trim() ||
    fDestinacao.length > 0 || fClasse.length > 0
  )

  const casaFiltro = (l: LoteMapaLinha): boolean => {
    if (fCultivar && l.cultivar !== fCultivar) return false
    if (fTratamento && l.tratamento !== fTratamento) return false
    if (fEmbalagem && l.embalagem !== fEmbalagem) return false
    if (fDestinacao.length > 0) {
      const alvo = l.destinacao ?? LIVRE
      if (!fDestinacao.includes(alvo)) return false
    }
    if (fClasse.length > 0) {
      const letra = letraClasse(l.classificacao)
      if (!letra || !fClasse.includes(letra)) return false
    }
    if (busca.trim() && !l.lote.toLowerCase().includes(busca.trim().toLowerCase())) return false
    return true
  }

  const todos = useMemo(() => lotes ?? [], [lotes])
  /**
   * O MAPA exibe SÓ o confirmado no físico (regra do Arion, 10/09/2026):
   * combinação marcada como não contada fica fora da grade, das listas e
   * do loteamento até alguém contá-la no cartão de Pendências (o Contar
   * limpa a marca e endereça). `todos` (cheio) fica pra resolução interna
   * (Pendências, Ajuste de estoque); saldo e travas de consumo seguem no
   * servidor sobre a tabela cheia — nada de consumo muda.
   */
  const visiveis = useMemo(
    () => todos.filter((l) => !l.nao_encontrado_inventario_em),
    [todos],
  )
  const aguardandoContagem = todos.length - visiveis.length
  const cultivares = useMemo(() => [...new Set(visiveis.map((l) => l.cultivar))].sort(), [visiveis])
  const tratamentos = useMemo(
    () => [...new Set(visiveis.map((l) => l.tratamento).filter((t) => t !== SEM_TSI))].sort(),
    [visiveis],
  )
  const destinacoes = useMemo(
    () => [LIVRE, ...[...new Set(visiveis.map((l) => l.destinacao).filter((d): d is string => !!d))].sort()],
    [visiveis],
  )
  const classes = useMemo(() => {
    // A–D sempre aparecem (pedido do Arion, 28/08/2026); letras extras do dado entram junto
    const doDado = visiveis.map((l) => letraClasse(l.classificacao)).filter((c): c is string => !!c)
    return [...new Set(['A', 'B', 'C', 'D', ...doDado])].sort()
  }, [visiveis])
  const semEndereco = visiveis.filter((l) => l.lote_enderecos.length === 0)
  const aloc = useMemo(() => alocar(visiveis), [visiveis])
  // armazéns do SISTEMA (14/10/2026): TSI Entrada (branca liberada pra uma
  // ordem) e TSI Saída (produzido, aguardando endereçamento) ficam FORA da
  // grade, em cartões próprios — ninguém endereça neles, só o banco grava
  const alocGalpao = useMemo(() => aloc.filter((a) => !ehArmazemTsi(a.endereco.armazem)), [aloc])
  const alocTsi = useMemo(() => aloc.filter((a) => ehArmazemTsi(a.endereco.armazem)), [aloc])
  // estoque VIVO do mapa (19/10/2026, pedido do Arion: "preciso que seja
  // possível extrair um relatório de estoque vivo do mapa"): a foto de TODAS
  // as combinações com saldo (as aguardando contagem entram sinalizadas),
  // repartida pelos mesmos rateios da grade — é o que o botão do cabeçalho
  // exporta; com filtro ativo, só as combinações que casam
  const vivo = useMemo(() => estoqueVivo(todos, alocar(todos)), [todos])
  const descarteResumo = useMemo(() => resumoDescarte(todos), [todos])
  const nEstoqueVivo = filtroAtivo ? todos.filter(casaFiltro).length : todos.length
  const exportarEstoqueVivo = () => {
    let linhas = vivo.linhas
    if (filtroAtivo) {
      const ok = new Set(todos.filter(casaFiltro).map((l) => `${l.lote}\u0000${l.tratamento}`))
      linhas = linhas.filter((r) => ok.has(`${r.lote}\u0000${r.tratamento}`))
    }
    return exportarXlsx(
      `estoque-vivo-mapa-${new Date().toISOString().slice(0, 10)}${filtroAtivo ? '-filtrado' : ''}`,
      COLUNAS_ESTOQUE_VIVO,
      linhas.map((r) => [
        r.cultivar,
        r.lote,
        r.tratamento,
        r.embalagem,
        r.pms,
        r.pesoBagKg || null,
        r.saldo,
        r.kg,
        ...ARMAZENS_GALPAO.map((a) => ouVazio(r.porArmazem[a] ?? 0)),
        ouVazio(r.tsiEntrada),
        ouVazio(r.tsiSaida),
        ouVazio(r.semEndereco),
        r.enderecos,
        r.destinacao,
        r.classificacao,
        r.peneira,
        r.categoria,
        [
          ehPreLote(r.tratamento) ? 'pré-lote do Recebimento (fora do estoque)' : '',
          r.aguardandoContagem ? 'aguardando contagem (fora da grade)' : '',
          r.estimado ? 'endereço sem contagem (rateado)' : '',
        ].filter(Boolean).join(' · '),
      ]),
    ).catch((e) => setErro((e as Error).message))
  }

  // histórico de baixas (07/12/2026): a planilha da visão que está na tela
  const exportarHistorico = () => {
    const periodo = `${deAjustes || 'inicio'}-a-${ateAjustes || diaLocalHoje()}`
    const sufixo = buscaAjustes.trim() || tipoAjustes !== 'todos' ? '-filtrado' : ''
    if (visaoAjustes === 'lote') {
      return exportarXlsx(
        `baixas-mapa-por-lote-${periodo}${sufixo}`,
        COLUNAS_TOTAL_LOTE,
        totaisLote.map((t) => [
          t.lote,
          t.cultivar || null,
          t.tratamento,
          t.embalagem || null,
          t.baixas,
          t.bags,
          t.kg,
          `${dataBr(t.primeira)} ${horaBr(t.primeira)}`,
          `${dataBr(t.ultima)} ${horaBr(t.ultima)}`,
          rotuloDias(t.dias),
        ]),
      ).catch((e) => setErro((e as Error).message))
    }
    return exportarXlsx(
      `baixas-mapa-${periodo}${sufixo}`,
      COLUNAS_HISTORICO,
      ajustesVisiveis.map((a) => {
        const p = pesosMapa.get(chaveLoteMapa(a))
        return [
          dataBr(a.criado_em),
          horaBr(a.criado_em),
          nomes[a.criado_por ?? ''] ?? null,
          a.lote,
          p?.cultivar || null,
          a.tratamento,
          p?.embalagem || null,
          a.delta,
          p && p.peso_bag_kg > 0 ? p.peso_bag_kg : null,
          pesoDoAjuste(a.delta, p),
          a.saldo_depois,
          enderecoLote(a),
          a.motivo,
          ehEstorno(a)
            ? 'estorno'
            : a.estornado_em
              ? `estornado ${dataBr(a.estornado_em)} ${horaBr(a.estornado_em)}`
              : '',
        ]
      }),
    ).catch((e) => setErro((e as Error).message))
  }

  /**
   * Reserva da combinação (08/09/2026): cargas ativas + (na branca) ordens
   * com lote selecionado ainda não apontadas — espelho do saldoDe do
   * loteamento e da trava server-side de salvar_carga_montada.
   */
  const reservaDe = (l: LoteMapaLinha) => {
    const emCargas = comprometidos
      .filter((c) => c.lote_id === l.lote && c.tratamento === l.tratamento)
      .reduce((s, c) => s + c.bags, 0)
    const emOrdens =
      l.tratamento === SEM_TSI && l.peso_bag_kg > 0
        ? (consumoOrdens.find((x) => x.lote_id === l.lote)?.peso_kg ?? 0) / l.peso_bag_kg
        : 0
    return { emCargas, emOrdens, livre: Math.max(0, l.bags - emCargas - emOrdens) }
  }

  /** Contado do último inventário aplicado, por combinação — vai pro modal
   *  de Ajuste, que trabalha EM CIMA DO CONTADO (pedido do Arion, 10/09). */
  const contadoInventarioPor = useMemo(() => {
    const por = new Map<string, number>()
    if (!divInv) return por
    for (const r of divInv.resultados) {
      if (r.bags_contados == null) continue
      const k = `${r.lote}|${r.tratamento}`
      por.set(k, (por.get(k) ?? 0) + r.bags_contados)
    }
    return por
  }, [divInv])

  /**
   * PENDÊNCIAS do inventário (10/09/2026, especificação final do Arion):
   * uma linha por RESULTADO (lote+tratamento+embalagem), sempre CONTADO ×
   * SAP (a foto congelada) — o operador da Logística resolve RECONTANDO no
   * físico e informando o novo valor; linha que passa a bater sai sozinha.
   * Até os valores serem conferidos, o saldo que vale no mapa é o do SAP.
   */
  const pendenciasInventario = useMemo(() => {
    if (!divInv) return []
    const PESO: Record<string, number> = { falta: 0, sobra: 0, fora_do_sap: 1, nao_contado: 2 }
    return divInv.resultados
      .map((r) => {
        const situacao = situacaoDe(r.bags_contados, r.bags_sistema)
        const loteMapa =
          todos.find((l) => l.lote === r.lote && l.tratamento === r.tratamento) ?? null
        return {
          resultadoId: r.id,
          lote: r.lote,
          tratamento: r.tratamento,
          embalagem: r.embalagem,
          cultivar: r.cultivar ?? loteMapa?.cultivar ?? null,
          contado: r.bags_contados,
          sap: r.bags_sistema,
          dif:
            r.bags_contados != null && r.bags_sistema != null
              ? Math.round((r.bags_contados - r.bags_sistema) * 100) / 100
              : null,
          situacao,
          recontadoEm: r.recontado_em,
          primeira: r.bags_primeira_contagem,
          loteMapa,
        }
      })
      .filter((p) => p.situacao !== 'bate')
      .sort(
        (a, b) =>
          (PESO[a.situacao] ?? 9) - (PESO[b.situacao] ?? 9) ||
          Math.abs(b.dif ?? 0) - Math.abs(a.dif ?? 0) ||
          a.lote.localeCompare(b.lote),
      )
  }, [divInv, todos])

  /** Combinações (lote|tratamento) pra pintar a GRADE: vermelho = saldo
   *  divergente do SAP · azul = contado que não está no SAP. */
  const gradeDivergentes = useMemo(
    () =>
      new Set(
        pendenciasInventario
          .filter((p) => p.situacao === 'sobra' || p.situacao === 'falta')
          .map((p) => `${p.lote}|${p.tratamento}`),
      ),
    [pendenciasInventario],
  )
  const gradeForaDoSap = useMemo(
    () =>
      new Set(
        pendenciasInventario
          .filter((p) => p.situacao === 'fora_do_sap')
          .map((p) => `${p.lote}|${p.tratamento}`),
      ),
    [pendenciasInventario],
  )

  /** "livre X" sob os bags, só quando há reserva — com o racha no title. */
  const celulaLivre = (l: LoteMapaLinha) => {
    const r = reservaDe(l)
    if (r.emCargas + r.emOrdens <= 0.01) return null
    return (
      <span
        className="block text-xs font-normal text-sky-700 dark:text-sky-400"
        title={`${inteiro(l.bags)} no mapa − ${inteiro(Math.round(r.emCargas))} em cargas − ${inteiro(Math.round(r.emOrdens))} reservados por ordens de produção`}
      >
        livre {inteiro(Math.floor(r.livre))}
      </span>
    )
  }

  /** Posições (armazém+bloco+quadra) com MAIS DE UM lote — conferência física. */
  const posicoesLotadas = useMemo(() => {
    const porPos = new Map<string, { armazem: string; bloco: string; quadra: string; alocacoes: Alocacao[] }>()
    for (const a of aloc) {
      const k = `${a.endereco.armazem}|${a.endereco.bloco}|${a.endereco.quadra}`
      const p = porPos.get(k)
      if (p) p.alocacoes.push(a)
      else {
        porPos.set(k, {
          armazem: a.endereco.armazem,
          bloco: a.endereco.bloco,
          quadra: a.endereco.quadra,
          alocacoes: [a],
        })
      }
    }
    return [...porPos.values()]
      .filter((p) => p.alocacoes.length > 1)
      .sort(
        (a, b) =>
          a.armazem.localeCompare(b.armazem) ||
          a.bloco.localeCompare(b.bloco, undefined, { numeric: true }) ||
          ordenaQuadras(a.quadra, b.quadra),
      )
  }, [aloc])

  /** Reabre uma carga salva pra edição do CABEÇALHO e dos produtos (1ª etapa). */
  function editarCarga(c: CargaMontadaLinha) {
    const r = rascunhoCarga.valor
    const temConteudo = r.editandoId !== c.id && (r.numero.trim() || r.produtos.length > 0)
    if (temConteudo) {
      const nome = r.editandoId ? `a edição da carga ${r.numero}` : 'a carga em montagem'
      if (!confirm(`Editar a ${c.numero} descarta ${nome} (não salva). Continuar?`)) return
    }
    rascunhoCarga.substituir({
      numero: c.numero,
      placa: c.placa ?? '',
      cliente: c.cliente ?? '',
      tara: c.tara_kg != null ? String(c.tara_kg) : '',
      veiculo: c.veiculo ?? '',
      produtos: c.carga_montada_produtos.map((p) => ({
        chave: novaChave(),
        cultivar: p.cultivar,
        tratamento: p.tratamento,
        bags: String(p.bags_solicitados || ''),
        itens: p.carga_montada_itens.map((i) => ({ loteId: i.lote_id, bags: String(i.bags) })),
      })),
      editandoId: c.id,
    })
    setMsg(`Editando a carga ${c.numero} — salve na Montagem de carga abaixo.`)
  }

  /** Abre a 2ª etapa: escolher os lotes de uma carga JÁ SALVA. */
  function lotearCarga(c: CargaMontadaLinha) {
    if (lotes === null) {
      setErro('O mapa não carregou — recarregue a página antes de lotear.')
      return
    }
    // lotear da MESMA carga já aberto: preserva as escolhas não salvas
    if (rascunhoLotear.valor.cargaId === c.id) {
      setMsg(`O lotear da carga ${c.numero} já está aberto, logo abaixo dela na lista.`)
      return
    }
    if (loteando && loteando.id !== c.id) {
      if (
        !confirm(
          `Abrir o lotear da carga ${c.numero} descarta as escolhas NÃO SALVAS da ${loteando.numero}. Continuar?`,
        )
      ) {
        return
      }
    }
    rascunhoLotear.substituir({
      cargaId: c.id,
      produtos: c.carga_montada_produtos.map((p) => ({
        chave: p.id,
        cultivar: p.cultivar,
        tratamento: p.tratamento,
        bags: String(p.bags_solicitados || ''),
        itens: p.carga_montada_itens.map((i) => ({ loteId: i.lote_id, bags: String(i.bags) })),
      })),
    })
    setMsg(`Loteando a carga ${c.numero} — escolha os lotes e salve.`)
  }

  // derivado do rascunho: sobrevive a F5, e some sozinho se a carga sumir
  const loteando = cargas.find((c) => c.id === rascunhoLotear.valor.cargaId) ?? null

  /** Quanto FALTA do pedido do produto da combinação do lote na carga (0 = completo). */
  const faltaNaCarga = (l: LoteMapaLinha, c: CargaMontadaLinha): number => {
    // com o lotear da própria carga aberto, o rascunho (não salvo) é a verdade
    if (rascunhoLotear.valor.cargaId === c.id) {
      const p = rascunhoLotear.valor.produtos.find(
        (x) => x.cultivar === l.cultivar && x.tratamento === l.tratamento,
      )
      if (!p) return 0
      return Math.max(
        0,
        (Number(p.bags) || 0) - p.itens.reduce((s, i) => s + (Number(i.bags) || 0), 0),
      )
    }
    const p = c.carga_montada_produtos.find(
      (x) => x.cultivar === l.cultivar && x.tratamento === l.tratamento,
    )
    if (!p) return 0
    return Math.max(
      0,
      p.bags_solicitados - p.carga_montada_itens.reduce((s, i) => s + i.bags, 0),
    )
  }

  /**
   * Cargas ATIVAS que ainda PRECISAM da combinação do lote — destinos do
   * "+ carga" do mapa. Pedido completo fica de fora: nunca se loteia além
   * do que a carga pede (30/08/2026).
   */
  const cargasParaLote = (l: LoteMapaLinha) =>
    cargas.filter(
      (c) => !c.carregada_em && !c.finalizada_em && faltaNaCarga(l, c) > 0,
    )

  /**
   * Manda o lote direto do mapa pro LOTEAR de uma carga pendente (30/08/2026
   * — o "+ Carga" antigo, adaptado às operações separadas): abre o lotear da
   * carga com o lote já no produto da combinação. Lotear da MESMA carga já
   * aberto acumula sem perder as escolhas não salvas.
   */
  function enviarLoteParaCarga(
    l: LoteMapaLinha,
    c: CargaMontadaLinha,
    bagsEscolhidos: number | null,
  ) {
    const draft = rascunhoLotear.valor
    const mesmaCarga = draft.cargaId === c.id
    if (!mesmaCarga && loteando && loteando.id !== c.id) {
      if (
        !confirm(
          `Abrir o lotear da carga ${c.numero} descarta as escolhas NÃO SALVAS da ${loteando.numero}. Continuar?`,
        )
      ) {
        return
      }
    }
    const produtosBase: ProdutoCargaForm[] = mesmaCarga
      ? draft.produtos
      : c.carga_montada_produtos.map((p) => ({
          chave: p.id,
          cultivar: p.cultivar,
          tratamento: p.tratamento,
          bags: String(p.bags_solicitados || ''),
          itens: p.carga_montada_itens.map((i) => ({ loteId: i.lote_id, bags: String(i.bags) })),
        }))
    const alvo = produtosBase.find(
      (p) => p.cultivar === l.cultivar && p.tratamento === l.tratamento,
    )
    if (!alvo) return
    if (alvo.itens.some((i) => i.loteId === l.lote)) {
      setMsg(`${l.lote} já está na carga ${c.numero}.`)
      return
    }
    const jaEmLotes = alvo.itens.reduce((s, i) => s + (Number(i.bags) || 0), 0)
    const restante = Math.max(0, (Number(alvo.bags) || 0) - jaEmLotes)
    // NUNCA além do PEDIDO do produto (regra do Arion, 30/08/2026): a
    // quantidade escolhida vale, capada no que falta do pedido e no saldo
    if (restante <= 0) {
      setMsg(
        `O produto ${l.cultivar} · ${rotuloTratamento(l.tratamento)} da carga ${c.numero} já está com o pedido completo — abra Ajustar lotes se quiser trocar de lote.`,
      )
      return
    }
    const pedidos = bagsEscolhidos && bagsEscolhidos > 0 ? bagsEscolhidos : restante
    const qtd = Math.floor(Math.min(pedidos, restante, l.bags))
    if (qtd <= 0) {
      setMsg(`${l.lote}: saldo fracionário insuficiente pra 1 bag inteiro.`)
      return
    }
    rascunhoLotear.substituir({
      cargaId: c.id,
      produtos: produtosBase.map((p) =>
        p.chave === alvo.chave
          ? { ...p, itens: [...p.itens, { loteId: l.lote, bags: String(qtd) }] }
          : p,
      ),
    })
    setMsg(
      `${l.lote}: ${inteiro(qtd)} bg adicionados ao lotear da carga ${c.numero}${qtd < pedidos ? ' (limitado ao que falta do pedido)' : ''} — confira e salve.`,
    )
  }

  // derivado: modal de fotos aberto (recarregar atualiza a carga por baixo)
  const cargaFotos = cargas.find((c) => c.id === fotosDe) ?? null

  /** Grava a lista de fotos da carga (chamado a cada foto pelo SeletorFotos). */
  async function mudarFotosCarga(c: CargaMontadaLinha, fotos: string[]) {
    try {
      await m.salvarFotosCarga(c.id, fotos)
      await recarregar()
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    }
  }

  /** Imprime o croqui de carregamento (réplica do formulário de papel). */
  async function imprimirCroqui(c: CargaMontadaLinha) {
    const v = veiculoDe(c.veiculo)
    if (!v) {
      setErro(
        `A carga ${c.numero} não tem o veículo definido — abra Editar e escolha o tipo (o croqui é desenhado por veículo).`,
      )
      return
    }
    const lotesDistintos = new Set(
      c.carga_montada_produtos.flatMap((p) => p.carga_montada_itens.map((i) => i.lote_id)),
    ).size
    // a janela abre AINDA no clique — window.open depois do await caía no
    // bloqueador de pop-up em rede lenta (varredura de 30/08/2026)
    const janela = abrirJanelaImpressao()
    if (!janela) return
    // as fotos anexadas saem no quadro "Foto carga/placa" (30/08/2026)
    const fotos = (
      await Promise.all(c.fotos.slice(0, 4).map((caminho) => m.urlFotoCarga(caminho)))
    ).filter((u): u is string => !!u)
    imprimirCroquiCarga({
      numero: c.numero,
      veiculo: v,
      data: new Date().toLocaleDateString('pt-BR'),
      lotesNaCarga: lotesDistintos,
      totalBags: Math.round(
        c.carga_montada_produtos.reduce(
          (s, p) => s + p.carga_montada_itens.reduce((si, i) => si + i.bags, 0),
          0,
        ),
      ),
      fotos,
    }, janela)
  }

  /** Carregada (caminhão saiu → sai da conta de saldo) e Finalizada (encerra). */
  async function marcarCarga(c: CargaMontadaLinha, marco: m.MarcoCarga) {
    try {
      await m.marcarCargaMontada(c.id, marco, usuario?.id ?? null)
      if (marco === 'carregada' && rascunhoLotear.valor.cargaId === c.id) {
        rascunhoLotear.limpar()
      }
      // uma EDIÇÃO aberta da carga marcada vira bomba-relógio (salvar
      // regravaria itens de carga já debitada) — invalida o rascunho
      if (marco === 'carregada' && rascunhoCarga.valor.editandoId === c.id) {
        rascunhoCarga.limpar()
      }
      setMsg(
        marco === 'carregada'
          ? `Carga ${c.numero} carregada — os lotes dela não descontam mais o saldo.`
          : `Carga ${c.numero} finalizada.`,
      )
      await recarregar()
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    }
  }

  /** Desfaz o ÚLTIMO marco (misclick): finalizada → carregada → loteada. */
  async function desfazerMarca(c: CargaMontadaLinha) {
    try {
      const marco: m.MarcoCarga = c.finalizada_em ? 'finalizada' : 'carregada'
      await m.desmarcarCargaMontada(c.id, marco)
      setMsg(`Carga ${c.numero}: ${marco} desfeita.`)
      await recarregar()
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    }
  }

  async function excluirCarga(c: CargaMontadaLinha) {
    if (!confirm(`Excluir a ordem de carregamento ${c.numero}?`)) return
    try {
      await m.excluirCargaMontada(c.id)
      if (rascunhoLotear.valor.cargaId === c.id) rascunhoLotear.limpar()
      if (rascunhoCarga.valor.editandoId === c.id) rascunhoCarga.limpar()
      setMsg(`Carga ${c.numero} excluída.`)
      await recarregar()
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    }
  }

  /** Imprime a folha da ordem de carregamento, com o endereço ATUAL de cada lote. */
  function imprimirCarga(c: CargaMontadaLinha) {
    const itensDe = (p: ProdutoCargaLinha) =>
      p.carga_montada_itens.map((i) => {
        const lote = todos.find((l) => l.lote === i.lote_id && l.tratamento === p.tratamento)
        return {
          lote: i.lote_id,
          endereco: lote ? enderecoDe(lote) : '',
          bags: i.bags,
          pesoBagKg: lote?.peso_bag_kg ?? (i.bags > 0 ? Math.round(i.peso_kg / i.bags) : null),
          pesoKg: i.peso_kg,
          destinacao: i.destinacao,
        }
      })
    imprimirOrdemCarregamento({
      numero: c.numero,
      cliente: c.cliente,
      placa: c.placa,
      data: dataHoraCurta(c.criada_em),
      produtos: c.carga_montada_produtos.map((p) => ({
        cultivar: p.cultivar,
        tratamento: rotuloTratamento(p.tratamento),
        bagsSolicitados: p.bags_solicitados,
        itens: itensDe(p),
      })),
      totalBags: c.carga_montada_produtos.reduce(
        (s, p) => s + p.carga_montada_itens.reduce((si, i) => si + i.bags, 0),
        0,
      ),
      pesoTotalKg: c.peso_total_kg,
      taraKg: c.tara_kg,
    })
  }

  /**
   * Linhas de uma carga na tabela: uma por LOTE, com o produto e a carga
   * fundidos por rowSpan — o resumo tudo-numa-célula ficava ilegível com
   * mais de um produto (pedido do Arion, 29/08/2026).
   */
  function linhasDaCarga(c: CargaMontadaLinha): ReactNode[] {
    const produtos = c.carga_montada_produtos
    const totalLinhas = Math.max(
      1,
      produtos.reduce((s, p) => s + Math.max(1, p.carga_montada_itens.length), 0),
    )
    const totalBags = produtos.reduce(
      (s, p) => s + p.carga_montada_itens.reduce((si, i) => si + i.bags, 0),
      0,
    )
    // ciclo: aguardando lotear → loteada → carregada → finalizada
    const pendente =
      produtos.length === 0 || produtos.some((p) => p.carga_montada_itens.length === 0)
    const finalizada = !!c.finalizada_em
    const carregada = !!c.carregada_em
    // ativa = ainda em montagem/loteamento (editável)
    const ativa = !carregada && !finalizada
    const celulaCarga = (
      <td rowSpan={totalLinhas} className="px-2 py-1.5 align-top">
        <span className="font-medium">{c.numero}</span>
        <span className="block text-xs text-stone-500">
          {inteiro(totalBags)} bg · {inteiro(c.peso_total_kg)} kg
        </span>
        <span className="mt-1 block">
          {finalizada
            ? <Tag cor="neutro">finalizada</Tag>
            : carregada
              ? <Tag cor="info">carregada</Tag>
              : pendente
                ? <Tag cor="alerta">aguardando lotear</Tag>
                : <Tag cor="ok">loteada</Tag>}
        </span>
      </td>
    )
    const celulasFinais = (
      <>
        <td rowSpan={totalLinhas} className="px-2 py-1.5 align-top text-xs text-stone-500">
          {[c.placa, c.cliente].filter(Boolean).join(' · ') || '—'}
        </td>
        <td rowSpan={totalLinhas} className="px-2 py-1.5 align-top text-xs text-stone-500">
          {dataHoraCurta(c.criada_em)}
        </td>
        <td rowSpan={totalLinhas} className="px-2 py-1.5 align-top">
          {/* só Editar à mostra; o resto vive no menu Opções (pedido do Arion, 30/08/2026) */}
          <div className="flex items-start justify-end gap-1.5 whitespace-nowrap">
            {podeMontar && ativa && <Botao onClick={() => editarCarga(c)}>Editar</Botao>}
            <MenuOpcoes
              itens={[
                ...(podeMontar && ativa
                  ? [{ rotulo: pendente ? 'Lotear' : 'Ajustar lotes', onClick: () => lotearCarga(c) }]
                  : []),
                ...(podeMontar && ativa && !pendente
                  ? [{ rotulo: 'Marcar carregada', onClick: () => void marcarCarga(c, 'carregada') }]
                  : []),
                ...(podeMontar && carregada && !finalizada
                  ? [{ rotulo: 'Marcar finalizada', onClick: () => void marcarCarga(c, 'finalizada') }]
                  : []),
                { rotulo: 'Imprimir ordem', onClick: () => imprimirCarga(c) },
                { rotulo: 'Imprimir croqui', onClick: () => void imprimirCroqui(c) },
                { rotulo: `Fotos (${c.fotos.length})`, onClick: () => setFotosDe(c.id) },
                ...(podeMontar && !ativa
                  ? [{ rotulo: finalizada ? 'Desfazer finalizada' : 'Desfazer carregada', onClick: () => void desfazerMarca(c) }]
                  : []),
                ...(podeMontar && ativa
                  ? [{ rotulo: 'Excluir', perigo: true, onClick: () => void excluirCarga(c) }]
                  : []),
              ]}
            />
          </div>
        </td>
      </>
    )

    // o painel de lotear abre AQUI, logo abaixo da carga referenciada
    // (pedido do Arion, 29/08/2026 — antes abria acima da lista inteira)
    const linhaLotear =
      podeMontar && ativa && lotes !== null && loteando?.id === c.id ? (
        <tr key={`${c.id}-lotear`}>
          <td colSpan={8} className="bg-stone-50 p-3 dark:bg-stone-900/40">
            <LotearCarga
              carga={loteando}
              lotes={visiveis}
              alocacoes={aloc}
              comprometidos={comprometidos}
              consumoOrdens={consumoOrdens}
              rascunho={rascunhoLotear}
              onFechar={() => rascunhoLotear.limpar()}
              onSalva={(texto) => {
                setMsg(texto)
                void recarregar()
              }}
            />
          </td>
        </tr>
      ) : null

    if (produtos.length === 0) {
      return [
        <tr key={c.id} className="border-t-2 border-stone-200 dark:border-stone-700">
          {celulaCarga}
          <td colSpan={4} className="px-2 py-1.5 text-xs italic text-stone-400">
            sem produtos
          </td>
          {celulasFinais}
        </tr>,
        linhaLotear,
      ]
    }

    const linhas: ReactNode[] = []
    let primeira = true
    for (const p of produtos) {
      const itens: (typeof p.carga_montada_itens[number] | null)[] =
        p.carga_montada_itens.length > 0 ? p.carga_montada_itens : [null]
      itens.forEach((i, idx) => {
        linhas.push(
          <tr
            key={`${c.id}-${p.id}-${i ? i.lote_id : 'vazio'}-${idx}`}
            className={
              primeira
                ? 'border-t-2 border-stone-200 dark:border-stone-700'
                : 'border-t border-stone-100 dark:border-stone-800/60'
            }
          >
            {primeira && celulaCarga}
            {idx === 0 && (
              <td rowSpan={itens.length} className="px-2 py-1.5 align-top">
                {p.cultivar} · {rotuloTratamento(p.tratamento)}
                <span className="block text-xs text-stone-500">
                  pedido {inteiro(p.bags_solicitados)} bg
                </span>
              </td>
            )}
            {i ? (
              <>
                <td className="px-2 py-1.5 text-xs">
                  {i.lote_id}
                  {i.destinacao && (
                    <span className="ml-1.5">
                      <Tag cor="perigo">{i.destinacao}</Tag>
                    </span>
                  )}
                </td>
                <td className="num-tabular px-2 py-1.5 text-right">{inteiro(i.bags)}</td>
                <td className="num-tabular px-2 py-1.5 text-right">{inteiro(i.peso_kg)}</td>
              </>
            ) : (
              <td colSpan={3} className="px-2 py-1.5 text-xs italic text-stone-400">
                lotes a definir
              </td>
            )}
            {primeira && celulasFinais}
          </tr>,
        )
        primeira = false
      })
    }
    linhas.push(linhaLotear)
    return linhas
  }

  // -------- upload --------
  async function lerPlanilha(ev: ChangeEvent<HTMLInputElement>) {
    const arquivo = ev.target.files?.[0]
    ev.target.value = ''
    if (!arquivo) return
    setErro(null)
    setMsg(null)
    setPrevia(null)
    try {
      const bruto = (await readXlsxFile(arquivo)) as unknown
      const arr = bruto as { data?: Linha[] }[]
      const linhas =
        Array.isArray(arr) && arr.length > 0 && !Array.isArray(arr[0]) && Array.isArray(arr[0]?.data)
          ? (arr[0].data as Linha[])
          : (bruto as Linha[])
      if (!ehRelatorioMapa(linhas)) {
        throw new Error(
          'Não parece o export de saldo do SAP com Destinação — esperava as colunas "Nº do Lote", "Destinação" e "Depósito".',
        )
      }
      setPrevia(converterLotesMapa(linhas))
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    }
  }

  async function confirmarImportacao() {
    if (!previa) return
    setImportando(true)
    setErro(null)
    try {
      const { gravados, enriquecidos } = await m.importarLotesMapa(
        previa.lotes,
        previa.enriquecimentos,
      )
      setPrevia(null)
      setMsg(
        `${gravados} lote(s) brancos gravados (quem zerou no SAP saiu do mapa) · destinação/classe carimbadas em ${enriquecidos} tratado(s).`,
      )
      await recarregar()
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    } finally {
      setImportando(false)
    }
  }

  if (carregando) return <p className="p-8 text-sm text-stone-500">Carregando mapa…</p>

  const naPosicao = posicao
    ? aloc.filter(
        (a) =>
          a.endereco.armazem === posicao.armazem &&
          a.endereco.bloco === posicao.bloco &&
          a.endereco.quadra === posicao.quadra &&
          (!posicao.lote || chaveDe(a.lote) === posicao.lote),
      )
    : []

  return (
    <Pagina
      titulo="Mapa e Montagem de Carga"
      descricao={`Todo lote do SAP no depósito ${DEPOSITO_MAPA} — semente branca e tratada, por lote + tratamento. A Logística endereça e movimenta (inteiro ou parcial); a Balança monta a carga, e o sistema avisa lote com Destinação e soma o peso.`}
      acoes={
        todos.length > 0 ? (
          <Botao
            variante="primario"
            onClick={() => void exportarEstoqueVivo()}
            titulo={
              filtroAtivo
                ? 'Planilha só das combinações que casam com o filtro do mapa (cultivar, tratamento, embalagem, destinação, classe, lote)'
                : 'Planilha com tudo que o mapa tem agora: uma linha por lote + tratamento, saldo repartido por armazém (A–E, TSI Entrada, TSI Saída) e o que está sem endereço'
            }
          >
            Estoque vivo (.xlsx · {inteiro(nEstoqueVivo)})
          </Botao>
        ) : undefined
      }
    >
      {erro && <Erro>{erro}</Erro>}
      {msg && (
        <div className="mb-4">
          <Aviso gravidade="ok">{msg}</Aviso>
        </div>
      )}

      {lotes === null && (
        <div className="mb-5">
          <Aviso gravidade="bloqueio">
            O banco ainda não está no formato novo do mapa — rode a migração{' '}
            <code>supabase/mapa-lote-tratamento.sql</code> no SQL Editor e recarregue.
          </Aviso>
        </div>
      )}

      {/* -------- carga do SAP -------- */}
      <Cartao
        titulo={`Saldo do SAP (${visiveis.length} lotes no mapa${
          aguardandoContagem > 0 ? ` · ${aguardandoContagem} aguardando contagem` : ''
        })`}
        acoes={
          podeImportar || podeAjustar ? (
            <div className="flex flex-wrap items-center gap-2">
              {podeAjustar && (
                <Botao
                  onClick={() => {
                    setAjusteInicial(undefined)
                    setAjustando(true)
                  }}
                  titulo="± quantidade numa combinação, com motivo e endereço — fica registrado"
                >
                  Ajuste de estoque
                </Botao>
              )}
              {podeAjustar && (
                <Botao
                  onClick={() => setDescartando({ lotes: [], acao: 'marcar' })}
                  titulo="Marcar um ou vários lotes como DESCARTE (fica vermelho e avisa no loteamento), com motivo"
                >
                  Descarte
                </Botao>
              )}
              {podeImportar && <Botao onClick={() => setNovoLote(true)}>Novo lote</Botao>}
              {podeImportar && (
                <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-stone-300 px-3 py-2 text-sm font-medium hover:bg-stone-100 sm:py-1.5 dark:border-stone-700 dark:hover:bg-stone-800">
                  Carregar planilha (.xlsx)
                  <input type="file" accept=".xlsx,.xls" className="hidden" onChange={lerPlanilha} />
                </label>
              )}
            </div>
          ) : undefined
        }
        className="mb-5"
      >
        {previa ? (
          <>
            <Aviso gravidade="alerta">
              <b>Prévia — nada foi gravado ainda.</b> {previa.brancos} lote(s) de semente
              BRANCA do {DEPOSITO_MAPA} ({inteiro(previa.totalBags)} bags) — substituição
              total: branca que não veio some (endereços de quem continua são
              preservados). {previa.tratados} combinação(ões) TRATADA(s) só carimbam
              destinação/classe ({previa.comDestinacao} com destinação) — lote tratado
              entra no mapa pela ordem de produção, não pelo upload. Fora:{' '}
              {previa.outrosDepositos} de outros depósitos, {previa.zerados} zeradas,{' '}
              {previa.granel} granel.
            </Aviso>
            <div className="mt-3 flex gap-2">
              <Botao variante="primario" disabled={importando} onClick={confirmarImportacao}>
                {importando ? 'gravando…' : `Confirmar importação (${previa.lotes.length})`}
              </Botao>
              <Botao onClick={() => setPrevia(null)}>Cancelar</Botao>
            </div>
          </>
        ) : (
          <>
          <p className="text-sm text-stone-500 dark:text-stone-400">
            {todos.length === 0
              ? `Nenhum lote no mapa ainda. Suba o export de saldo do SAP (com as colunas Destinação e Depósito) — só o ${DEPOSITO_MAPA} entra.`
              : `${semEndereco.length} combinação(ões) aguardando localização · ${visiveis.filter((l) => l.destinacao).length} com destinação no SAP${
                  aguardandoContagem > 0
                    ? ` · ${aguardandoContagem} aguardando contagem no inventário`
                    : ''
                }. Suba a planilha de novo pra atualizar o saldo.`}
          </p>
          {todos.length > 0 && (
            <p
              className="mt-2 text-sm text-stone-600 dark:text-stone-300"
              title="A foto do mapa agora — é o que o botão 'Estoque vivo (.xlsx)' do cabeçalho exporta, linha a linha"
            >
              <b>Estoque vivo:</b> {n(vivo.resumo.bags, 0)} bags ({n(vivo.resumo.kg / 1000, 1)} t) em{' '}
              {inteiro(vivo.resumo.combinacoes)} combinações — branca {n(vivo.resumo.branca, 0)} · tratada{' '}
              {n(vivo.resumo.tratada, 0)} ·{' '}
              {ARMAZENS_GALPAO.map((a) => `${a} ${n(vivo.resumo.porArmazem[a], 0)}`).join(' · ')} · TSI
              Entrada {n(vivo.resumo.tsiEntrada, 0)} · TSI Saída {n(vivo.resumo.tsiSaida, 0)} · sem
              endereço {n(vivo.resumo.semEndereco, 0)}
              {vivo.resumo.aguardandoContagem > 0
                ? ` · ${inteiro(vivo.resumo.aguardandoContagem)} aguardando contagem`
                : ''}
              {vivo.resumo.preLote > 0 && (
                <span className="text-violet-700 dark:text-violet-400">
                  {' '}· fora do estoque: pré-lote do Recebimento {n(vivo.resumo.preLote, 0)} bags em{' '}
                  {inteiro(vivo.resumo.preLoteCombinacoes)} pré-lote(s)
                </span>
              )}
              {descarteResumo.lotes > 0 && (
                <span className="text-red-700 dark:text-red-400">
                  {' '}· descarte {n(descarteResumo.bags, 0)} bags em {inteiro(descarteResumo.lotes)} lote(s)
                </span>
              )}
            </p>
          )}
          </>
        )}
      </Cartao>

      {/* -------- fila de endereçamento (recolhida por padrão) -------- */}
      {semEndereco.length > 0 && (
        <CartaoRecolhivel
          titulo="Sem localização"
          ocorrencias={semEndereco.length}
          resumo="Combinações ainda sem endereço físico — clique em Mostrar pra ver a lista e endereçar."
        >
          <p className="mb-3 text-sm text-stone-500 dark:text-stone-400">
            Combinações ainda sem endereço físico — a Logística informa armazém,
            bloco e quadra (pode dividir em mais de um endereço).
          </p>
          <Tabela cabecalho={['Lote', 'Cultivar', 'Tratamento', 'Emb.', '#Bags', 'Destinação', '']}>
            {semEndereco.map((l) => (
              <tr key={chaveDe(l)} className="border-t border-stone-100 dark:border-stone-800/60">
                <td className="px-2 py-1.5 font-medium">{l.lote}</td>
                <td className="px-2 py-1.5">{l.cultivar}</td>
                <td className="px-2 py-1.5">
                  {l.tratamento === SEM_TSI
                    ? <span className="text-stone-400">branca</span>
                    : ehPreLote(l.tratamento)
                      ? <Tag cor="roxo">pré-lote</Tag>
                      : l.tratamento}
                </td>
                <td className="px-2 py-1.5">{l.embalagem}</td>
                <td className="num-tabular px-2 py-1.5 text-right">
                  {inteiro(l.bags)}
                  {celulaLivre(l)}
                </td>
                <td className="px-2 py-1.5">
                  {l.destinacao
                    ? <Tag cor="perigo">{l.destinacao}</Tag>
                    : <Tag cor="ok">livre</Tag>}
                </td>
                <td className="px-2 py-1.5 text-right">
                  <div className="flex justify-end gap-1.5">
                    {podeEnderecar && <Botao onClick={() => setEnderecando(l)}>Endereçar</Botao>}
                    {podeAjustar && (
                      <Botao variante="perigo" onClick={() => setExcluindo(l)}>
                        Excluir
                      </Botao>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </Tabela>
        </CartaoRecolhivel>
      )}

      {/* -------- PENDÊNCIAS do inventário (10/09/2026): contado × SAP,
          resolvidas por RECONTAGEM da Logística; até conferir, o saldo que
          vale no mapa é o do SAP -------- */}
      {divInv && pendenciasInventario.length > 0 && (
        <CartaoRecolhivel
          titulo="Pendências do inventário"
          ocorrencias={pendenciasInventario.length}
          resumo={`Contagem do ${divInv.titulo} × SAP — recontar no físico e informar o novo valor; a linha que bater sai sozinha.`}
        >
          <div className="mb-3 space-y-1.5 text-sm text-stone-600 dark:text-stone-300">
            <p>
              <Tag cor="perigo">falta / sobra</Tag> contado diferente do SAP — recontar até
              confirmar; confirmado, é acerto no SAP.
            </p>
            <p>
              <Tag cor="info">fora do SAP</Tag> contado no físico, mas não existe no SAP —
              recontar; confirmado, dar entrada no SAP.
            </p>
            <p>
              <Tag cor="alerta">não contado</Tag> o SAP diz que existe e ninguém contou —
              fica FORA do mapa até ser contado; o <b>Contar</b> pede a quantidade E onde
              está: conta e endereça num ato só, e a combinação aparece no mapa.
            </p>
            <p className="text-xs text-stone-500 dark:text-stone-400">
              Até os valores serem conferidos, o saldo que vale no mapa é o do SAP. A
              recontagem grava o novo valor NO INVENTÁRIO (com rastro da 1ª contagem) e
              pode ser feita quantas vezes for preciso.
            </p>
          </div>
          <Tabela cabecalho={['Situação', 'Cultivar', 'Lote', 'Tratamento', 'Emb.', '#Contado', '#SAP', '']}>
            {pendenciasInventario.map((p) => {
              const chave = `${p.lote}|${p.tratamento}|${p.embalagem}`
              return (
                <tr key={chave} className="border-t border-stone-100 dark:border-stone-800/60">
                  <td className="px-2 py-1.5">
                    {p.situacao === 'fora_do_sap' ? (
                      <Tag cor="info">fora do SAP</Tag>
                    ) : p.situacao === 'nao_contado' ? (
                      <Tag cor="alerta">não contado</Tag>
                    ) : (
                      <Tag cor="perigo">
                        {p.situacao === 'sobra' ? 'sobra +' : 'falta −'}
                        {n(Math.abs(p.dif ?? 0), (p.dif ?? 0) % 1 === 0 ? 0 : 2)}
                      </Tag>
                    )}
                    {p.recontadoEm && (
                      <span
                        title={`1ª contagem: ${p.primeira != null ? inteiro(p.primeira) : 'não contado'} · recontado em ${dataHoraCurta(p.recontadoEm)}`}
                      >
                        <Tag cor="alerta" className="ml-1">recontado</Tag>
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-1.5">{p.cultivar ?? '—'}</td>
                  <td
                    className="px-2 py-1.5 font-medium"
                    title={p.loteMapa ? enderecoDe(p.loteMapa) || 'sem endereço' : 'sem saldo no mapa'}
                  >
                    {p.lote}
                  </td>
                  <td className="px-2 py-1.5">
                    {p.tratamento === SEM_TSI ? <span className="text-stone-400">branca</span> : p.tratamento}
                  </td>
                  <td className="px-2 py-1.5 text-xs">{p.embalagem}</td>
                  <td className="num-tabular px-2 py-1.5 text-right">
                    {p.contado != null ? inteiro(p.contado) : '—'}
                  </td>
                  <td className="num-tabular px-2 py-1.5 text-right">
                    {p.sap != null ? inteiro(p.sap) : '—'}
                  </td>
                  <td className="px-2 py-1.5">
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      {podeRecontar && (() => {
                        // no NÃO CONTADO com linha no mapa, contar exige dizer
                        // ONDE: endereço junto da quantidade, um ato só
                        const pedeEndereco = p.situacao === 'nao_contado' && !!p.loteMapa
                        const bags = parseBagsReconta(valorRecontaPend)
                        const faltaEnd = problemaEndereco({
                          armazem: recontaArmazem, bloco: recontaBloco, quadra: recontaQuadra,
                        })
                        const okValido =
                          bags != null && (!pedeEndereco || bags === 0 || faltaEnd == null)
                        return recontandoPend === chave ? (
                          <>
                            {pedeEndereco && (
                              <>
                                <span className="w-20">
                                  <SeletorArmazem
                                    valor={recontaArmazem}
                                    aoMudar={setRecontaArmazem}
                                    className="w-full rounded-md border border-stone-300 px-1.5 py-1 text-xs dark:border-stone-700 dark:bg-stone-800"
                                  />
                                </span>
                                <span className="w-16" title="Bloco (1 a 44)">
                                  <SeletorBloco
                                    valor={recontaBloco}
                                    aoMudar={setRecontaBloco}
                                    className="w-full rounded-md border border-stone-300 px-1.5 py-1 text-xs dark:border-stone-700 dark:bg-stone-800"
                                  />
                                </span>
                                <span className="w-16">
                                  <SeletorQuadra
                                    valor={recontaQuadra}
                                    aoMudar={setRecontaQuadra}
                                    className="w-full rounded-md border border-stone-300 px-1.5 py-1 text-xs dark:border-stone-700 dark:bg-stone-800"
                                  />
                                </span>
                              </>
                            )}
                            <input
                              value={valorRecontaPend}
                              onChange={(e) => setValorRecontaPend(e.target.value)}
                              inputMode="decimal"
                              placeholder="bags"
                              autoFocus={!pedeEndereco}
                              className="w-20 rounded-md border border-stone-300 px-2 py-1 text-right text-xs dark:border-stone-700 dark:bg-stone-800"
                            />
                            <Botao
                              variante="primario"
                              disabled={!okValido}
                              titulo={
                                pedeEndereco && bags != null && bags > 0 && faltaEnd
                                  ? `Contou? Diga também ONDE está — ${faltaEnd}`
                                  : undefined
                              }
                              onClick={() => {
                                if (bags == null || !okValido) return
                                void recontarPendencia(
                                  p.resultadoId,
                                  bags,
                                  pedeEndereco ? { lote: p.lote, tratamento: p.tratamento } : null,
                                  !pedeEndereco && p.loteMapa ? p.loteMapa : null,
                                )
                              }}
                            >
                              OK
                            </Botao>
                            <button
                              onClick={limparReconta}
                              className="rounded px-1.5 py-1 text-stone-400 hover:text-red-600"
                            >
                              ×
                            </button>
                          </>
                        ) : (
                          <Botao
                            titulo={
                              pedeEndereco
                                ? 'Contar agora: informe quantidade E onde está (endereça junto)'
                                : 'Recontou no físico? Informe o novo valor do inventário'
                            }
                            onClick={() => {
                              limparReconta()
                              setRecontandoPend(chave)
                            }}
                          >
                            {p.situacao === 'nao_contado' ? 'Contar' : 'Recontar'}
                          </Botao>
                        )
                      })()}
                    </div>
                  </td>
                </tr>
              )
            })}
          </Tabela>
        </CartaoRecolhivel>
      )}

      {/* -------- quadras com mais de um lote (conferência) -------- */}
      {posicoesLotadas.length > 0 && (
        <CartaoRecolhivel
          titulo="Quadras com mais de um lote"
          ocorrencias={posicoesLotadas.length}
          resumo="Posições dividindo espaço entre lotes — clique em Mostrar pra conferir e, se for o caso, movimentar."
        >
          <Tabela cabecalho={['Armazém', 'Bloco', 'Quadra', '#Lotes', 'Lotes na posição', '']}>
            {posicoesLotadas.map((p) => (
              <tr
                key={`${p.armazem}|${p.bloco}|${p.quadra}`}
                className="border-t border-stone-100 dark:border-stone-800/60"
              >
                <td className="px-2 py-1.5 font-medium">{p.armazem}</td>
                <td className="px-2 py-1.5">{p.bloco}</td>
                <td className="px-2 py-1.5">{rotuloQuadra(p.quadra)}</td>
                <td className="num-tabular px-2 py-1.5 text-right font-bold text-red-600 dark:text-red-400">
                  {p.alocacoes.length}
                </td>
                <td className="px-2 py-1.5 text-xs text-stone-500 dark:text-stone-400">
                  {p.alocacoes
                    .map(
                      (a) =>
                        `${a.lote.lote} · ${rotuloTratamento(a.lote.tratamento)} (${a.estimado ? '~' : ''}${inteiro(Math.round(a.bags))} bg)`,
                    )
                    .join('  ·  ')}
                </td>
                <td className="px-2 py-1.5 text-right">
                  <Botao
                    onClick={() => setPosicao({ armazem: p.armazem, bloco: p.bloco, quadra: p.quadra })}
                  >
                    Ver posição
                  </Botao>
                </td>
              </tr>
            ))}
          </Tabela>
        </CartaoRecolhivel>
      )}

      {/* -------- mapa em grade -------- */}
      <Cartao titulo="Mapa (visão superior)" className="mb-5">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <select value={fCultivar} onChange={(e) => setFCultivar(e.target.value)} className={INPUT}>
            <option value="">todos os cultivares</option>
            {cultivares.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select value={fTratamento} onChange={(e) => setFTratamento(e.target.value)} className={INPUT}>
            <option value="">todos os tratamentos</option>
            <option value={SEM_TSI}>SEM TSI (branca)</option>
            {tratamentos.map((t) => <option key={t} value={t}>{rotuloTratamento(t)}</option>)}
          </select>
          <select value={fEmbalagem} onChange={(e) => setFEmbalagem(e.target.value)} className={INPUT}>
            <option value="">todas as embalagens</option>
            <option value="BG5M">BG5M</option>
            <option value="MEIOBAG">MEIOBAG</option>
          </select>
          <FiltroMulti
            rotulo="destinação"
            opcoes={destinacoes}
            selecionadas={fDestinacao}
            onMudar={setFDestinacao}
          />
          <FiltroMulti
            rotulo="classe"
            opcoes={classes}
            selecionadas={fClasse}
            onMudar={setFClasse}
          />
          <input
            value={busca}
            onChange={(e) => setBusca(e.target.value)}
            placeholder="buscar lote…"
            className={INPUT}
          />
          {filtroAtivo && (
            <button
              type="button"
              onClick={() => {
                setFCultivar(''); setFTratamento(''); setFEmbalagem('')
                setFDestinacao([]); setFClasse([]); setBusca('')
              }}
              className="rounded-md border border-stone-300 px-3 py-1.5 text-xs text-stone-600 underline hover:bg-stone-100 dark:border-stone-700 dark:text-stone-300 dark:hover:bg-stone-800"
            >
              Limpar filtros
            </button>
          )}
        </div>

        <MapaGrade
          alocacoes={alocGalpao}
          casaFiltro={casaFiltro}
          filtroAtivo={filtroAtivo}
          gradeDivergentes={gradeDivergentes}
          gradeForaDoSap={gradeForaDoSap}
          onPosicao={setPosicao}
          onEsvaziar={
            podeAjustar
              ? (armazem, bags, combinacoes) => setEsvaziando({ armazem, bags, combinacoes })
              : undefined
          }
        />

        {/* Armazém TSI (21/10/2026): o que está dentro do TSI, como os outros
            armazéns, mas sem bloco/quadra — só a lista */}
        <ArmazemTsi
          itens={alocTsi}
          casaFiltro={casaFiltro}
          filtroAtivo={filtroAtivo}
          podeMover={podeEnderecar}
          onMover={(a) => setMovendo(a)}
          onDetalhes={(a) =>
            setPosicao({
              armazem: a.endereco.armazem,
              bloco: a.endereco.bloco,
              quadra: a.endereco.quadra,
              lote: chaveDe(a.lote),
            })
          }
        />

        {/* "armazém X inventário" (13/10/2026): a contagem de cada inventário de
            armazém ainda não aplicado, desenhada como o mapa — ao lado da grade
            real, até o PCP substituir o armazém por ela */}
        {inventariosArmazem.map(({ inv, itens }) => {
          const alocs = alocacoesDaContagem(itens)
          const bags = alocs.reduce((s, a) => s + a.bags, 0)
          const fechado = inv.fechado_em != null
          const alocacoes: Alocacao[] = alocs.map((a, k) => ({
            lote: {
              lote: a.lote, tratamento: a.tratamento, cultivar: a.cultivar ?? '', embalagem: a.embalagem,
              pms: null, peso_bag_kg: 0, bags: a.bagsCombinacao, destinacao: a.descarte ? 'DESCARTE' : null,
              classificacao: null, peneira: null, categoria: null, nao_encontrado_inventario_em: null,
              lote_enderecos: [],
            },
            endereco: { id: `inv-${k}`, armazem: a.armazem, bloco: a.bloco, quadra: a.quadra, bags: a.bags },
            bags: a.bags,
            estimado: false,
          }))
          return (
            <div key={inv.id} className="mt-5 rounded-lg border-2 border-dashed border-amber-400 p-2 dark:border-amber-700">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
                <p className="text-sm">
                  <b>ARMAZÉM {inv.armazem} INVENTÁRIO</b>
                  <span className="ml-2 text-stone-600 dark:text-stone-300">
                    {inv.titulo} · <Tag cor={fechado ? 'ok' : 'alerta'}>{fechado ? 'fechado' : 'em contagem'}</Tag>
                    {' '}· <span className="num-tabular font-semibold">{inteiro(Math.round(bags))} bags</span> contados
                    em {inteiro(new Set(alocs.map((a) => `${a.lote}|${a.tratamento}`)).size)} lote(s)
                  </span>
                </p>
                {podeAjustar && permitido('inventario', 'abrir') && (
                  <Botao
                    variante="perigo"
                    disabled={!fechado || alocs.length === 0}
                    titulo={
                      !fechado
                        ? 'Feche o inventário na tela Inventário antes de substituir'
                        : `Troca tudo que o mapa tem no armazém ${inv.armazem} por esta contagem`
                    }
                    onClick={() => setSubstituindo({ inv, bags })}
                  >
                    Substituir o armazém {inv.armazem} por este inventário
                  </Botao>
                )}
              </div>
              {alocacoes.length === 0 ? (
                <p className="px-1 pb-1 text-sm text-stone-500 dark:text-stone-400">
                  Nenhum lançamento com quantidade ainda — a grade aparece conforme a contagem avança.
                </p>
              ) : (
                <MapaGrade
                  alocacoes={alocacoes}
                  casaFiltro={casaFiltro}
                  filtroAtivo={filtroAtivo}
                  gradeDivergentes={new Set()}
                  gradeForaDoSap={new Set()}
                  onPosicao={() => {}}
                  rotulo="INVENTÁRIO"
                  semLegenda
                />
              )}
            </div>
          )
        })}
      </Cartao>

      {/* -------- 1ª etapa: montagem de carga (some se o mapa não carregou) -------- */}
      {podeMontar && lotes !== null && (
        <MontagemCarga
          lotes={visiveis}
          usuarioId={usuario?.id ?? ''}
          rascunho={rascunhoCarga}
          cargaEditando={
            cargas.find((c) => c.id === rascunhoCarga.valor.editandoId) ?? null
          }
          onSalva={(texto) => {
            setMsg(texto)
            void recarregar()
          }}
        />
      )}

      {/* -------- cargas recentes: 1 linha por produto, 1 por lote (28/08/2026) -------- */}
      <Cartao titulo={`Cargas montadas (${cargas.length} recentes)`}>
        {cargas.length === 0 ? (
          <Vazio>Nenhuma carga montada ainda.</Vazio>
        ) : (
          <Tabela cabecalho={['Ordem', 'Produto', 'Lote', '#Bags', '#Peso (kg)', 'Placa · Cliente', 'Quando', '']}>
            {cargas.flatMap((c) => linhasDaCarga(c))}
          </Tabela>
        )}
      </Cartao>

      {/* -------- modais -------- */}
      {posicao && (
        <ModalPosicao
          posicao={posicao}
          alocacoes={naPosicao}
          podeEnderecar={podeEnderecar}
          podeAjustar={podeAjustar}
          podeMontar={podeMontar}
          cargasParaLote={cargasParaLote}
          faltaNaCarga={faltaNaCarga}
          onFechar={() => setPosicao(null)}
          onAjustar={(a) => {
            setAjusteInicial({
              lote: a.lote.lote,
              tratamento: a.lote.tratamento,
              endereco: { armazem: a.endereco.armazem, bloco: a.endereco.bloco, quadra: a.endereco.quadra },
            })
            setAjustando(true)
            setPosicao(null)
          }}
          onExcluir={(l) => {
            setExcluindo(l)
            setPosicao(null)
          }}
          onMover={(a) => {
            setMovendo(a)
            setPosicao(null)
          }}
          onEnderecar={(l) => {
            setEnderecando(l)
            setPosicao(null)
          }}
          onEnviarParaCarga={(l, c, bags) => {
            enviarLoteParaCarga(l, c, bags)
            setPosicao(null)
          }}
          onDescarte={(l, acao) => {
            setDescartando({ lotes: [l], acao })
            setPosicao(null)
          }}
        />
      )}

      {movendo && usuario && (
        <ModalMover
          alocacao={movendo}
          onFechar={() => setMovendo(null)}
          onMover={async (bagsAMover, destino) => {
            try {
              await m.moverEndereco({
                origem: movendo.endereco,
                lote: movendo.lote.lote,
                tratamento: movendo.lote.tratamento,
                bagsAMover,
                destino,
                enderecosDaCombinacao: movendo.lote.lote_enderecos,
                usuarioId: usuario.id,
              })
              setMovendo(null)
              setMsg(
                `${movendo.lote.lote} movido pra ${destino.armazem} ${destino.bloco} ${rotuloQuadra(destino.quadra)}.`,
              )
              await recarregar()
            } catch (e) {
              setErro(e instanceof Error ? e.message : String(e))
            }
          }}
        />
      )}

      {/* -------- relatório: tudo que foi carregado -------- */}
      <CartaoRecolhivel
        titulo="Carregadas"
        ocorrencias={carregadas.length}
        resumo="Tudo que já saiu carregado — clique em Mostrar pra ver por período e exportar."
        destaque={false}
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {(['dia', 'semana', 'mes', 'tudo'] as const).map((p) => (
            <Botao
              key={p}
              variante={periodoCarregadas === p ? 'primario' : 'normal'}
              onClick={() => setPeriodoCarregadas(p)}
            >
              {p === 'dia' ? 'Hoje' : p === 'semana' ? '7 dias' : p === 'mes' ? '30 dias' : 'Tudo'}
            </Botao>
          ))}
          <div className="ml-auto">
            <Botao
              disabled={carregadas.length === 0}
              onClick={() =>
                exportarCsv(`carregadas-${periodoCarregadas}`, [
                  ['Carregada em', 'Ordem', 'Produtos', 'Lotes', 'Bags', 'Peso (kg)', 'Placa', 'Cliente', 'Veículo', 'Situação'],
                  ...carregadas.map((c) => [
                    c.carregada_em ? new Date(c.carregada_em).toLocaleString('pt-BR') : '',
                    c.numero,
                    c.carga_montada_produtos
                      .map((p) => `${p.cultivar} · ${rotuloTratamento(p.tratamento)} × ${inteiro(p.bags_solicitados)}`)
                      .join(' + '),
                    c.carga_montada_produtos
                      .flatMap((p) => p.carga_montada_itens)
                      .map((i) => `${i.lote_id} (${inteiro(i.bags)})`)
                      .join(' · '),
                    Math.round(
                      c.carga_montada_produtos.reduce(
                        (s, p) => s + p.carga_montada_itens.reduce((si, i) => si + i.bags, 0),
                        0,
                      ),
                    ),
                    c.peso_total_kg,
                    c.placa ?? '',
                    c.cliente ?? '',
                    veiculoDe(c.veiculo)?.nome ?? '',
                    c.finalizada_em ? 'Finalizada' : 'Carregada',
                  ]),
                ])
              }
            >
              Exportar
            </Botao>
          </div>
        </div>

        {carregadas.length === 0 ? (
          <Vazio>Nada carregado no período.</Vazio>
        ) : (
          <>
            <Tabela cabecalho={['Carregada em', 'Ordem', 'Produtos', 'Lotes', '#Bags', '#Peso (kg)', 'Placa · Cliente', 'Veículo', 'Situação']}>
              {carregadas.map((c) => {
                const bags = c.carga_montada_produtos.reduce(
                  (s, p) => s + p.carga_montada_itens.reduce((si, i) => si + i.bags, 0),
                  0,
                )
                return (
                  <tr key={c.id} className="border-t border-stone-100 dark:border-stone-800/60">
                    <td className="px-2 py-1.5 text-xs text-stone-500">
                      {c.carregada_em ? dataHoraCurta(c.carregada_em) : '—'}
                    </td>
                    <td className="px-2 py-1.5 font-medium">{c.numero}</td>
                    <td className="px-2 py-1.5 text-xs">
                      {c.carga_montada_produtos
                        .map((p) => `${p.cultivar} · ${rotuloTratamento(p.tratamento)} × ${inteiro(p.bags_solicitados)}`)
                        .join(' + ')}
                    </td>
                    <td className="px-2 py-1.5 text-xs text-stone-500">
                      {c.carga_montada_produtos
                        .flatMap((p) => p.carga_montada_itens)
                        .map((i) => `${i.lote_id} (${inteiro(i.bags)})`)
                        .join(' · ')}
                    </td>
                    <td className="num-tabular px-2 py-1.5 text-right">{inteiro(bags)}</td>
                    <td className="num-tabular px-2 py-1.5 text-right">{inteiro(c.peso_total_kg)}</td>
                    <td className="px-2 py-1.5 text-xs text-stone-500">
                      {[c.placa, c.cliente].filter(Boolean).join(' · ') || '—'}
                    </td>
                    <td className="px-2 py-1.5 text-xs">{veiculoDe(c.veiculo)?.nome ?? '—'}</td>
                    <td className="px-2 py-1.5">
                      {c.finalizada_em
                        ? <Tag cor="neutro">finalizada</Tag>
                        : <Tag cor="info">carregada</Tag>}
                    </td>
                  </tr>
                )
              })}
            </Tabela>
            <p className="mt-3 text-sm font-medium text-stone-600 dark:text-stone-300">
              Total do período: <b>{carregadas.length} carga(s)</b> ·{' '}
              <b>
                {inteiro(
                  carregadas.reduce(
                    (s, c) =>
                      s +
                      c.carga_montada_produtos.reduce(
                        (sp, p) => sp + p.carga_montada_itens.reduce((si, i) => si + i.bags, 0),
                        0,
                      ),
                    0,
                  ),
                )}{' '}
                bags
              </b>{' '}
              ·{' '}
              <b>{inteiro(carregadas.reduce((s, c) => s + c.peso_total_kg, 0))} kg</b>
            </p>
          </>
        )}
      </CartaoRecolhivel>

      {/* -------- rastro dos ajustes manuais de saldo (08/09/2026) + estorno (20/10/2026) +
                   histórico inteiro com peso e total por lote (07/12/2026) -------- */}
      {(ajustes.length > 0 || periodoAtivo) && (
        <CartaoRecolhivel
          titulo="Baixas e ajustes de estoque"
          ocorrencias={ajustesVisiveis.length}
          resumo="Todo o rastro dos ajustes manuais de saldo — quem fez, quantos bags, quanto pesou, quando e por quê. Escolha o período, veja o total por lote e exporte. Baixa errada se desfaz aqui: marque e estorne."
          destaque={false}
        >
          <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <label className="flex items-center gap-1.5">
              <span className="text-xs text-stone-500">De</span>
              <input
                type="date"
                value={deAjustes}
                onChange={(e) => setDeAjustes(e.target.value)}
                className={INPUT}
                title="Vazio = desde o primeiro ajuste"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="text-xs text-stone-500">Até</span>
              <input
                type="date"
                value={ateAjustes}
                onChange={(e) => setAteAjustes(e.target.value)}
                className={INPUT}
                title="Vazio = até agora"
              />
            </label>
            <Botao
              onClick={() => {
                const hoje = diaLocalHoje()
                setDeAjustes(hoje)
                setAteAjustes(hoje)
              }}
            >
              Hoje
            </Botao>
            {periodoAtivo && (
              <Botao
                onClick={() => {
                  setDeAjustes('')
                  setAteAjustes('')
                }}
              >
                Todo o histórico
              </Botao>
            )}
            <input
              type="search"
              value={buscaAjustes}
              onChange={(e) => setBuscaAjustes(e.target.value)}
              placeholder="Buscar lote, cultivar, tratamento ou motivo"
              className={`${INPUT} w-72`}
            />
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            {(Object.keys(ROTULO_TIPO_AJUSTE) as TipoAjuste[]).map((t) => (
              <button key={t} type="button" onClick={() => setTipoAjustes(t)} className={chipCls(tipoAjustes === t)}>
                {ROTULO_TIPO_AJUSTE[t]} ({inteiro(filtrarAjustes(ajustesBusca, t).length)})
              </button>
            ))}
            <span className="mx-1 h-5 w-px bg-stone-200 dark:bg-stone-700" />
            <button type="button" onClick={() => setVisaoAjustes('linhas')} className={chipCls(visaoAjustes === 'linhas')}>
              Cada lançamento
            </button>
            <button type="button" onClick={() => setVisaoAjustes('lote')} className={chipCls(visaoAjustes === 'lote')}>
              Total por lote ({inteiro(totaisLote.length)})
            </button>
            <Botao
              onClick={exportarHistorico}
              disabled={visaoAjustes === 'lote' ? totaisLote.length === 0 : ajustesVisiveis.length === 0}
              titulo="Planilha da visão que está na tela, com o período e a busca"
            >
              Exportar .xlsx
            </Botao>
            {podeAjustar && visaoAjustes === 'linhas' && estornaveis.length > 0 && (
              <>
                <Botao
                  onClick={() =>
                    setSelAjustes(
                      selAjustes.size === estornaveis.length ? new Set() : new Set(estornaveis.map((a) => a.id)),
                    )
                  }
                >
                  {selAjustes.size === estornaveis.length
                    ? 'Limpar seleção'
                    : `Selecionar as visíveis (${inteiro(estornaveis.length)})`}
                </Botao>
                <Botao
                  variante="primario"
                  disabled={selAjustes.size === 0}
                  onClick={() => setEstornando(estornaveis.filter((a) => selAjustes.has(a.id)))}
                  titulo="Devolve o saldo das baixas marcadas ao mapa, uma a uma, com rastro"
                >
                  Estornar selecionados ({inteiro(selAjustes.size)})
                </Botao>
              </>
            )}
          </div>
          <p className="mb-2 text-sm">
            <b>{inteiro(resumoAjustes.baixas)}</b> baixa(s) · <b>{fmtBags(resumoAjustes.bags)}</b> bags ·{' '}
            <b>{inteiro(resumoAjustes.kg)} kg</b> ({n(resumoAjustes.kg / 1000, 1)} t) baixados
            {periodoAtivo ? ' no período' : ' em todo o histórico'}
            {buscaAjustes.trim() ? ' com a busca' : ''}
            <span className="text-stone-500">
              {resumoAjustes.estornadas > 0 && ` · ${inteiro(resumoAjustes.estornadas)} estornada(s) fora da conta`}
              {resumoAjustes.semPeso > 0 && ` · ${inteiro(resumoAjustes.semPeso)} sem peso do bag no mapa (fora do kg)`}
              {resumoAjustes.preLoteBaixas > 0 &&
                ` · ${inteiro(resumoAjustes.preLoteBaixas)} baixa(s) de pré-lote do Recebimento fora da conta (${fmtBags(resumoAjustes.preLoteBags)} bags, ${inteiro(resumoAjustes.preLoteKg)} kg)`}
              {' · peso = bags × peso do bag do lote no mapa'}
            </span>
          </p>
          {visaoAjustes === 'lote' ? (
            totaisLote.length === 0 ? (
              <Vazio>Nenhuma baixa nesse filtro.</Vazio>
            ) : (
              <Tabela
                cabecalho={['Lote', 'Cultivar', 'Tratamento', 'Emb.', '#Baixas', '#Bags baixados', '#Peso baixado (kg)', 'Data(s)', 'Última baixa']}
                rodape={
                  <tr className="border-t-2 border-stone-300 font-semibold dark:border-stone-700">
                    <td className="px-2 py-1.5" colSpan={4}>Total · {inteiro(totaisLote.length)} lote(s)</td>
                    <td className="num-tabular px-2 py-1.5 text-right">{inteiro(resumoAjustes.baixas)}</td>
                    <td className="num-tabular px-2 py-1.5 text-right">{fmtBags(resumoAjustes.bags)}</td>
                    <td className="num-tabular px-2 py-1.5 text-right">{inteiro(resumoAjustes.kg)}</td>
                    <td className="px-2 py-1.5" colSpan={2} />
                  </tr>
                }
              >
                {totaisLote.slice(0, limiteAjustes).map((t) => (
                  <tr key={chaveLoteMapa(t)} className="border-t border-stone-100 dark:border-stone-800/60">
                    <td className="px-2 py-1.5 font-medium">{t.lote}</td>
                    <td className="px-2 py-1.5">{t.cultivar || '—'}</td>
                    <td className="px-2 py-1.5">{rotuloTratamento(t.tratamento)}</td>
                    <td className="px-2 py-1.5 text-xs">{t.embalagem || '—'}</td>
                    <td className="num-tabular px-2 py-1.5 text-right">{inteiro(t.baixas)}</td>
                    <td className="num-tabular px-2 py-1.5 text-right font-medium text-red-600 dark:text-red-400">
                      {fmtBags(t.bags)}
                    </td>
                    <td className="num-tabular px-2 py-1.5 text-right font-medium">
                      {t.kg == null ? <span className="text-stone-400" title="Lote sem peso do bag no mapa">—</span> : inteiro(t.kg)}
                    </td>
                    <td className="px-2 py-1.5 text-xs">{rotuloDias(t.dias)}</td>
                    <td className="px-2 py-1.5 text-xs text-stone-500">{dataHoraCurta(t.ultima)}</td>
                  </tr>
                ))}
              </Tabela>
            )
          ) : ajustesVisiveis.length === 0 ? (
            <Vazio>{periodoAtivo ? 'Nenhum ajuste nesse período.' : 'Nenhum ajuste nesse filtro.'}</Vazio>
          ) : (
            <Tabela
              cabecalho={[
                ...(podeAjustar ? [''] : []),
                'Quando', 'Quem', 'Lote', 'Cultivar', 'Tratamento', '#Bags', '#Peso (kg)', '#Saldo depois', 'Endereço', 'Motivo', 'Estorno',
              ]}
            >
              {ajustesVisiveis.slice(0, limiteAjustes).map((a) => {
                const ok = podeEstornar(a)
                const p = pesosMapa.get(chaveLoteMapa(a))
                const kg = pesoDoAjuste(a.delta, p)
                return (
                  <tr
                    key={a.id}
                    className={`border-t border-stone-100 dark:border-stone-800/60 ${a.estornado_em ? 'opacity-60' : ''}`}
                  >
                    {podeAjustar && (
                      <td className="px-2 py-1.5">
                        {ok && (
                          <input
                            type="checkbox"
                            checked={selAjustes.has(a.id)}
                            onChange={(e) =>
                              setSelAjustes((atual) => {
                                const novo = new Set(atual)
                                if (e.target.checked) novo.add(a.id)
                                else novo.delete(a.id)
                                return novo
                              })
                            }
                            aria-label={`selecionar ${a.lote} · ${a.tratamento}`}
                          />
                        )}
                      </td>
                    )}
                    <td className="whitespace-nowrap px-2 py-1.5 text-xs text-stone-500">{dataHoraCurta(a.criado_em)}</td>
                    <td className="px-2 py-1.5 text-xs">{nomes[a.criado_por ?? ''] ?? '—'}</td>
                    <td className="px-2 py-1.5 font-medium">{a.lote}</td>
                    <td className="px-2 py-1.5 text-xs">{p?.cultivar || '—'}</td>
                    <td className="px-2 py-1.5">{rotuloTratamento(a.tratamento)}</td>
                    <td
                      className={`num-tabular px-2 py-1.5 text-right font-medium ${
                        a.delta > 0 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      {a.delta > 0 ? '+' : ''}{fmtBags(a.delta)}
                    </td>
                    <td className="num-tabular px-2 py-1.5 text-right">
                      {kg == null ? (
                        <span className="text-stone-400" title="Lote sem peso do bag no mapa">—</span>
                      ) : (
                        <>{kg > 0 ? '+' : ''}{inteiro(kg)}</>
                      )}
                    </td>
                    <td className="num-tabular px-2 py-1.5 text-right">{fmtBags(a.saldo_depois)}</td>
                    <td className="px-2 py-1.5 text-xs">{enderecoLote(a)}</td>
                    <td className="px-2 py-1.5 text-xs text-stone-500">{a.motivo}</td>
                    <td className="px-2 py-1.5 text-xs">
                      {ehEstorno(a) ? (
                        <Tag cor="info">estorno</Tag>
                      ) : a.estornado_em ? (
                        <Tag cor="neutro">estornado {dataHoraCurta(a.estornado_em)}</Tag>
                      ) : podeAjustar ? (
                        <Botao onClick={() => setEstornando([a])} titulo="Devolve este saldo ao mapa">
                          Estornar
                        </Botao>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </Tabela>
          )}
          {(() => {
            const total = visaoAjustes === 'lote' ? totaisLote.length : ajustesVisiveis.length
            if (total <= limiteAjustes) return null
            return (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-stone-500">
                Mostrando {inteiro(limiteAjustes)} de {inteiro(total)} {visaoAjustes === 'lote' ? 'lotes' : 'lançamentos'} (os totais acima já contam todos).
                <Botao onClick={() => setLimiteAjustes((v) => v + PASSO_HISTORICO)}>
                  Mostrar mais {inteiro(Math.min(PASSO_HISTORICO, total - limiteAjustes))}
                </Botao>
                <Botao onClick={() => setLimiteAjustes(total)}>Mostrar todos</Botao>
              </div>
            )
          })()}
        </CartaoRecolhivel>
      )}

      {estornando && (
        <ModalEstornarAjustes
          ajustes={estornando}
          onFechar={() => setEstornando(null)}
          onEstornar={async (itens, motivo) => {
            // uma RPC por linha, em sequência (transação por linha): falha no
            // meio para ali — o que já entrou fica, e o histórico mostra
            let feitos = 0
            try {
              for (const it of itens) {
                await m.estornarAjusteMapa(it.ajuste.id, motivo, it.endereco)
                feitos++
              }
            } catch (e) {
              await recarregar()
              const texto = e instanceof Error ? e.message : String(e)
              throw new Error(
                feitos > 0
                  ? `${feitos} de ${itens.length} estornado(s) antes do erro em ${itens[feitos].ajuste.lote}: ${texto}`
                  : texto,
              )
            }
            setEstornando(null)
            setSelAjustes(new Set())
            setMsg(
              `${feitos} estorno(s) gravado(s): ${fmtBags(bagsDeVolta(itens.map((i) => i.ajuste)))} bags de volta ao mapa.`,
            )
            await recarregar()
          }}
        />
      )}

      {ajustando && (
        <ModalAjusteEstoque
          lotes={todos}
          contadoInventario={contadoInventarioPor}
          inventarioTitulo={divInv?.titulo ?? null}
          inicial={ajusteInicial}
          onFechar={() => setAjustando(false)}
          onExcluir={(l) => {
            setAjustando(false)
            setExcluindo(l)
          }}
          onSalvar={async (a) => {
            const novo = await m.ajustarSaldoMapa(a)
            setAjustando(false)
            setMsg(
              `Ajuste gravado: ${a.lote} · ${rotuloTratamento(a.tratamento)} ` +
                `${a.delta > 0 ? '+' : ''}${n(a.delta, 0)} bg → saldo ${inteiro(novo)} bg.`,
            )
            await recarregar()
          }}
        />
      )}

      {descartando && (
        <ModalDescarte
          todos={visiveis}
          inicial={descartando.lotes}
          acao={descartando.acao}
          onFechar={() => setDescartando(null)}
          onGravar={async (escolhidos, motivo) => {
            // uma RPC por lote, em sequência (transação por lote): falha no meio
            // para ali — o que já entrou fica marcado
            let feitos = 0
            try {
              for (const l of escolhidos) {
                if (descartando.acao === 'marcar') await m.marcarDescarteMapa(l.lote, l.tratamento, motivo)
                else await m.desmarcarDescarteMapa(l.lote, l.tratamento, motivo)
                feitos++
              }
            } catch (e) {
              await recarregar()
              const texto = e instanceof Error ? e.message : String(e)
              throw new Error(
                feitos > 0
                  ? `${feitos} de ${escolhidos.length} gravado(s) antes do erro em ${escolhidos[feitos].lote}: ${texto}`
                  : texto,
              )
            }
            setDescartando(null)
            setMsg(
              descartando.acao === 'marcar'
                ? `${feitos} lote(s) marcado(s) como DESCARTE (${n(escolhidos.reduce((t, l) => t + l.bags, 0), 0)} bags).`
                : `${escolhidos.map((l) => l.lote).join(', ')} saiu do descarte.`,
            )
            await recarregar()
          }}
        />
      )}

      {excluindo && (
        <ModalExcluirLote
          lote={excluindo}
          onFechar={() => setExcluindo(null)}
          onExcluir={async (motivo) => {
            await m.excluirLoteMapa(excluindo.lote, excluindo.tratamento, motivo)
            setExcluindo(null)
            setMsg(`${excluindo.lote} · ${rotuloTratamento(excluindo.tratamento)} saiu do mapa (${inteiro(excluindo.bags)} bg).`)
            await recarregar()
          }}
        />
      )}

      {substituindo && (
        <ModalSubstituirArmazem
          inv={substituindo.inv}
          bags={substituindo.bags}
          onFechar={() => setSubstituindo(null)}
          onSubstituir={async () => {
            const r = await substituirArmazemPeloInventario(substituindo.inv.id)
            setSubstituindo(null)
            setMsg(
              `Armazém ${substituindo.inv.armazem} substituído pelo inventário "${substituindo.inv.titulo}": ${inteiro(r.contadas)} lote(s) contado(s) no lugar de ${inteiro(r.retiradas)} que o mapa tinha lá` +
                (r.criadas > 0 ? ` · ${inteiro(r.criadas)} lote(s) novo(s)` : '') +
                ` · ${inteiro(Math.round(r.bags_antes))} → ${inteiro(Math.round(r.bags_depois))} bags no armazém.`,
            )
            await recarregar()
            await recarregarInventariosArmazem()
          }}
        />
      )}

      {esvaziando && (
        <ModalEsvaziarArmazem
          armazem={esvaziando.armazem}
          bags={esvaziando.bags}
          combinacoes={esvaziando.combinacoes}
          onFechar={() => setEsvaziando(null)}
          onEsvaziar={async (motivo) => {
            const r = await m.esvaziarArmazemMapa(esvaziando.armazem, motivo)
            setEsvaziando(null)
            setMsg(
              `Armazém ${esvaziando.armazem} esvaziado: ${inteiro(r.combinacoes)} lote(s) saíram dele, ${inteiro(Math.round(r.bags_retirados))} bg retirados do mapa (${inteiro(r.zerados)} lote(s) zerado(s)).` +
                (r.pre_lotes_mantidos
                  ? ` ${inteiro(r.pre_lotes_mantidos)} pré-lote(s) do Recebimento continuam no lugar: eles só saem pela baixa (Excluir).`
                  : ''),
            )
            await recarregar()
          }}
        />
      )}

      {novoLote && (
        <ModalNovoLote
          tratamentosExistentes={tratamentos}
          onFechar={() => setNovoLote(false)}
          onSalvar={async (l) => {
            try {
              await m.criarLoteMapa(l)
              setNovoLote(false)
              setMsg(
                `${l.lote} · ${rotuloTratamento(l.tratamento)} entrou no mapa — aguardando endereçamento.`,
              )
              await recarregar()
            } catch (e) {
              throw e instanceof Error ? e : new Error(String(e))
            }
          }}
        />
      )}

      {cargaFotos && (
        <ModalFotosCarga
          carga={cargaFotos}
          podeEditar={podeFotografar}
          onMudar={(fotos) => void mudarFotosCarga(cargaFotos, fotos)}
          onFechar={() => setFotosDe(null)}
        />
      )}

      {enderecando && usuario && (
        <ModalEnderecos
          lote={enderecando}
          onFechar={() => setEnderecando(null)}
          onSalvar={async (enderecos) => {
            try {
              await m.salvarEnderecos(enderecando.lote, enderecando.tratamento, enderecos, usuario.id)
              setEnderecando(null)
              await recarregar()
              // pode ter chegado aqui vindo da confirmação pós-recontagem
              // (11/09/2026) — mantém a Pendências em sincronia também
              await carregarDivInv()
            } catch (e) {
              setErro(e instanceof Error ? e.message : String(e))
            }
          }}
        />
      )}
    </Pagina>
  )
}

/**
 * Cartão recolhível (30/08/2026): listas de conferência (Sem localização,
 * quadras com 2+ lotes) nascem MINIMIZADAS — só o título com a contagem em
 * vermelho — e abrem sob demanda; senão a tela virava rolagem sem fim.
 */
function CartaoRecolhivel({
  titulo, ocorrencias, resumo, children, destaque = true,
}: {
  titulo: string
  /** Contagem ao lado do título. */
  ocorrencias: number
  /** Uma linha explicando o que tem dentro, visível quando minimizado. */
  resumo: string
  children: ReactNode
  /** true = contagem em VERMELHO (pendência); false = neutra (histórico). */
  destaque?: boolean
}) {
  const [aberto, setAberto] = useState(false)
  return (
    <Cartao
      titulo={
        <span>
          {titulo}{' '}
          <span
            className={
              ocorrencias > 0 && destaque
                ? 'font-bold text-red-600 dark:text-red-400'
                : 'font-semibold text-stone-500 dark:text-stone-400'
            }
          >
            ({inteiro(ocorrencias)})
          </span>
        </span>
      }
      acoes={<Botao onClick={() => setAberto((v) => !v)}>{aberto ? 'Minimizar' : 'Mostrar'}</Botao>}
      className="mb-5"
    >
      {aberto ? children : (
        <p className="text-sm text-stone-500 dark:text-stone-400">{resumo}</p>
      )}
    </Cartao>
  )
}

/**
 * Menu "Opções ▾" das ações da carga (30/08/2026) — a linha só mostra o
 * Editar; o resto vive aqui. Posição FIXA calculada do botão, porque a
 * tabela rola em overflow e um dropdown absoluto ficaria cortado.
 */
function MenuOpcoes({
  itens,
}: {
  itens: { rotulo: string; perigo?: boolean; onClick: () => void }[]
}) {
  const [pos, setPos] = useState<{ top?: number; bottom?: number; right: number } | null>(null)
  const caixa = useRef<HTMLSpanElement>(null)
  if (itens.length === 0) return null
  return (
    <span ref={caixa} className="inline-block">
      <Botao
        onClick={() => {
          if (pos) {
            setPos(null)
            return
          }
          const r = caixa.current?.getBoundingClientRect()
          if (!r) return
          const right = Math.max(8, window.innerWidth - r.right)
          // sem espaço abaixo (carga no fim da página), o menu abre PRA CIMA
          const altura = itens.length * 37 + 10
          if (r.bottom + 4 + altura <= window.innerHeight - 8) {
            setPos({ top: r.bottom + 4, right })
          } else {
            setPos({ bottom: Math.max(8, window.innerHeight - r.top + 4), right })
          }
        }}
      >
        Opções ▾
      </Botao>
      {pos && (
        <>
          <button
            type="button"
            aria-label="fechar opções"
            onClick={() => setPos(null)}
            className="fixed inset-0 z-40 cursor-default"
          />
          <div
            className="fixed z-50 max-h-[70vh] w-48 overflow-y-auto rounded-lg border border-stone-200 bg-white py-1 shadow-lg dark:border-stone-700 dark:bg-stone-900"
            style={{ top: pos.top, bottom: pos.bottom, right: pos.right }}
          >
            {itens.map((i) => (
              <button
                key={i.rotulo}
                type="button"
                onClick={() => {
                  setPos(null)
                  i.onClick()
                }}
                className={`block w-full px-3 py-2 text-left text-sm hover:bg-stone-100 dark:hover:bg-stone-800 ${
                  i.perigo ? 'text-red-600 dark:text-red-400' : ''
                }`}
              >
                {i.rotulo}
              </button>
            ))}
          </div>
        </>
      )}
    </span>
  )
}

/**
 * Lote AVULSO no mapa (31/08/2026): entrada manual pro que não veio de
 * upload nem de ordem de produção — lote antigo, correção, chegada fora do
 * fluxo. Cai direto na fila "Sem localização". Branca avulsa que não
 * estiver na planilha SOME no próximo upload do SAP (substituição total).
 */
function ModalNovoLote({
  tratamentosExistentes, onFechar, onSalvar,
}: {
  tratamentosExistentes: string[]
  onFechar: () => void
  onSalvar: (l: {
    lote: string
    tratamento: string
    cultivar: string
    embalagem: string
    pms: number | null
    peso_bag_kg: number
    bags: number
    destinacao: string | null
    classificacao: string | null
  }) => Promise<void>
}) {
  const [lote, setLote] = useState('')
  const [tratamento, setTratamento] = useState(SEM_TSI)
  const [cultivar, setCultivar] = useState('')
  const [embalagem, setEmbalagem] = useState('BG5M')
  const [pms, setPms] = useState('')
  const [pesoBag, setPesoBag] = useState('')
  const [bags, setBags] = useState('')
  const [destinacao, setDestinacao] = useState('')
  const [classificacao, setClassificacao] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  const fator = embalagem === 'MEIOBAG' ? 2.5 : 5
  const pesoCalculado =
    Number(pesoBag) > 0 ? Number(pesoBag) : Number(pms) > 0 ? Number(pms) * fator : 0
  const valido =
    lote.trim() !== '' && cultivar.trim() !== '' && tratamento.trim() !== '' &&
    Number(bags) > 0 && pesoCalculado > 0

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">Novo lote no mapa (avulso)</h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          Pro que não veio do upload nem de ordem de produção. O lote cai na fila
          “Sem localização” pra Logística endereçar.
        </p>

        {erro && <div className="mt-3"><Erro>{erro}</Erro></div>}

        <div className="mt-4 flex flex-wrap gap-2">
          <input
            value={lote}
            onChange={(e) => setLote(e.target.value)}
            placeholder="nº do lote *"
            className={`${INPUT} w-56`}
          />
          <input
            value={cultivar}
            onChange={(e) => setCultivar(e.target.value)}
            placeholder="cultivar *"
            className={`${INPUT} w-48`}
          />
          <input
            value={tratamento}
            onChange={(e) => setTratamento(e.target.value)}
            list="tratamentos-mapa"
            placeholder="tratamento * (SEM TSI = branca)"
            className={`${INPUT} w-64`}
          />
          <datalist id="tratamentos-mapa">
            <option value={SEM_TSI} />
            {tratamentosExistentes.map((t) => <option key={t} value={t} />)}
          </datalist>
          <select value={embalagem} onChange={(e) => setEmbalagem(e.target.value)} className={INPUT}>
            <option value="BG5M">BG5M</option>
            <option value="MEIOBAG">MEIOBAG</option>
          </select>
          <input
            type="number"
            min={1}
            value={bags}
            onChange={(e) => setBags(e.target.value)}
            placeholder="bags *"
            className={`${INPUT} w-28`}
          />
          <input
            type="number"
            min={0}
            value={pms}
            onChange={(e) => setPms(e.target.value)}
            placeholder="PMS (g)"
            className={`${INPUT} w-28`}
          />
          <input
            type="number"
            min={0}
            value={pesoBag}
            onChange={(e) => setPesoBag(e.target.value)}
            placeholder="peso do bag (kg)"
            className={`${INPUT} w-40`}
          />
          <input
            value={destinacao}
            onChange={(e) => setDestinacao(e.target.value)}
            placeholder="destinação (opc.)"
            className={`${INPUT} w-44`}
          />
          <input
            value={classificacao}
            onChange={(e) => setClassificacao(e.target.value)}
            placeholder="classe (opc., ex. Classe A)"
            className={`${INPUT} w-52`}
          />
        </div>

        <p className="mt-2 text-xs text-stone-500 dark:text-stone-400">
          Peso do bag: informe o PMS (calcula {embalagem === 'MEIOBAG' ? 'PMS × 2,5' : 'PMS × 5'})
          ou o peso direto — um dos dois é obrigatório.
          {pesoCalculado > 0 && (
            <> Vai gravar <b>{inteiro(pesoCalculado)} kg/bag</b>.</>
          )}
        </p>
        {tratamento.trim().toUpperCase() === SEM_TSI && (
          <div className="mt-3">
            <Aviso gravidade="alerta">
              Semente BRANCA avulsa: se este lote não vier na próxima planilha do SAP,
              ele SOME no upload (substituição total da branca). Tratado avulso permanece.
            </Aviso>
          </div>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="primario"
            disabled={salvando || !valido}
            onClick={async () => {
              setSalvando(true)
              setErro(null)
              try {
                await onSalvar({
                  // número BASE, maiúsculo — mesmo invariante do upload
                  lote: loteBase(lote.trim().toUpperCase()),
                  tratamento:
                    tratamento.trim().toUpperCase() === SEM_TSI ? SEM_TSI : tratamento.trim(),
                  cultivar: cultivar.trim(),
                  embalagem,
                  pms: Number(pms) > 0 ? Number(pms) : null,
                  peso_bag_kg: Math.round(pesoCalculado * 1000) / 1000,
                  bags: Number(bags),
                  destinacao: destinacao.trim() || null,
                  classificacao: classificacao.trim() || null,
                })
              } catch (e) {
                setErro(e instanceof Error ? e.message : String(e))
              } finally {
                setSalvando(false)
              }
            }}
          >
            {salvando ? 'gravando…' : 'Gravar lote'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/**
 * Fotos da carga/placa (30/08/2026) — o quadro do croqui de papel, digital:
 * a Balança fotografa a carga pronta e a placa pelo tablet; quem só vê o
 * mapa enxerga a galeria. Mesma receita das fotos da Qualidade.
 */
function ModalFotosCarga({
  carga, podeEditar, onMudar, onFechar,
}: {
  carga: CargaMontadaLinha
  /** PCP/Gestor (montar) e Logística (enderecar) fotografam; o resto vê. */
  podeEditar: boolean
  onMudar: (fotos: string[]) => void
  onFechar: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">Fotos da carga {carga.numero}</h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          Foto da carga pronta e da placa — o registro digital do quadro
          “Foto carga/placa” do croqui.
        </p>

        {podeEditar ? (
          <SeletorFotos
            max={4}
            titulo="Fotos (até 4)"
            fotos={carga.fotos}
            onMudar={onMudar}
            enviar={(dataUrl) => m.enviarFotoCarga(carga.id, dataUrl)}
            remover={(caminho) => m.removerFotoCarga(caminho)}
            urlAssinada={(caminho) => m.urlFotoCarga(caminho)}
          />
        ) : (
          <GaleriaFotosCarga fotos={carga.fotos} />
        )}

        <div className="mt-4 flex justify-end">
          <Botao onClick={onFechar}>Fechar</Botao>
        </div>
      </div>
    </div>
  )
}

/** Galeria só-leitura (PCP/Direção): miniaturas por URL assinada. */
function GaleriaFotosCarga({ fotos }: { fotos: string[] }) {
  const [urls, setUrls] = useState<Record<string, string | null>>({})
  useEffect(() => {
    let vivo = true
    Promise.all(fotos.map(async (c) => [c, await m.urlFotoCarga(c)] as const)).then((pares) => {
      if (vivo) setUrls(Object.fromEntries(pares))
    })
    return () => {
      vivo = false
    }
  }, [fotos])
  if (fotos.length === 0) {
    return <p className="mt-3 text-sm text-stone-500 dark:text-stone-400">Sem fotos ainda.</p>
  }
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {fotos.map((c) =>
        urls[c] ? (
          <a key={c} href={urls[c]!} target="_blank" rel="noreferrer">
            <img
              src={urls[c]!}
              alt="Foto da carga"
              className="h-28 w-28 rounded-md border border-stone-200 object-cover dark:border-stone-700"
            />
          </a>
        ) : (
          <div
            key={c}
            className="h-28 w-28 animate-pulse rounded-md bg-stone-200 dark:bg-stone-800"
          />
        ),
      )}
    </div>
  )
}

/** Dropdown de multiseleção com checkboxes — destinação e classe (28/08/2026). */
function FiltroMulti({
  rotulo, opcoes, selecionadas, onMudar,
}: {
  rotulo: string
  opcoes: string[]
  selecionadas: string[]
  onMudar: (v: string[]) => void
}) {
  const [aberto, setAberto] = useState(false)
  const alternar = (o: string) =>
    onMudar(selecionadas.includes(o) ? selecionadas.filter((s) => s !== o) : [...selecionadas, o])
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setAberto((v) => !v)}
        className={`${INPUT} ${selecionadas.length > 0 ? 'font-medium' : 'text-stone-500 dark:text-stone-400'}`}
      >
        {selecionadas.length > 0 ? `${rotulo} (${selecionadas.length})` : `toda ${rotulo}`} ▾
      </button>
      {aberto && (
        <>
          <button
            type="button"
            aria-label="fechar"
            onClick={() => setAberto(false)}
            className="fixed inset-0 z-10 cursor-default"
          />
          <div className="absolute z-20 mt-1 max-h-64 min-w-48 overflow-y-auto rounded-lg border border-stone-300 bg-white p-1.5 shadow-lg dark:border-stone-700 dark:bg-stone-900">
            {opcoes.map((o) => (
              <label
                key={o}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-stone-100 dark:hover:bg-stone-800"
              >
                <input
                  type="checkbox"
                  checked={selecionadas.includes(o)}
                  onChange={() => alternar(o)}
                />
                {o}
              </label>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/**
 * Grade por armazém no formato do painel antigo: BLOCOS nas colunas,
 * QUADRAS nas linhas (maior no topo = frente). Cada célula soma os bags
 * rateados da posição; clicar abre o detalhe com os lotes dali.
 */
function MapaGrade({
  alocacoes, casaFiltro, filtroAtivo, gradeDivergentes, gradeForaDoSap, onPosicao, onEsvaziar, rotulo, semLegenda,
}: {
  alocacoes: Alocacao[]
  casaFiltro: (l: LoteMapaLinha) => boolean
  filtroAtivo: boolean
  /** Marcas do inventário (10/09/2026): combinações lote|tratamento. */
  gradeDivergentes: Set<string>
  gradeForaDoSap: Set<string>
  onPosicao: (p: Posicao) => void
  /** Esvaziar o armazém inteiro (13/10/2026) — só com a ação mapa/ajustar. */
  onEsvaziar?: (armazem: string, bags: number, combinacoes: number) => void
  /** Sufixo do cabeçalho ("INVENTÁRIO" na grade do armazém de inventário). */
  rotulo?: string
  semLegenda?: boolean
}) {
  const porArmazem = useMemo(() => {
    const arm = new Map<string, Alocacao[]>()
    for (const a of alocacoes) {
      const lista = arm.get(a.endereco.armazem) ?? []
      lista.push(a)
      arm.set(a.endereco.armazem, lista)
    }
    return [...arm.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [alocacoes])

  if (porArmazem.length === 0) {
    return <Vazio>Nenhum lote endereçado ainda — o mapa aparece conforme a Logística endereça.</Vazio>
  }

  return (
    <div className="space-y-6">
      {!semLegenda && (<>
      {/* legenda VISUAL das bordas (pedido do Arion, 10/09/2026) — cada
          amostra usa exatamente o estilo da célula correspondente */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-stone-200 px-3 py-2 text-xs text-stone-600 dark:border-stone-800 dark:text-stone-300">
        <span className="font-semibold uppercase tracking-wide text-stone-500">Legenda</span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-4 w-7 rounded-md bg-sky-200/70 ring-2 ring-red-500 dark:bg-sky-950/70" />
          saldo divergente do SAP — recontar
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-4 w-7 rounded-md bg-sky-200/70 ring-2 ring-black dark:bg-sky-950/70 dark:ring-white" />
          contado, mas não está no SAP
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-4 w-7 rounded-md bg-green-200 ring-2 ring-green-600 dark:bg-green-900" />
          casa com o filtro ativo
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-4 w-7 rounded-md bg-sky-400/70 dark:bg-sky-900/80" />
          sem pendência (cor = volume de bags)
        </span>
      </div>

      </>)}

      {porArmazem.map(([armazem, itens]) => {
        const blocos = [...new Set(itens.map((a) => a.endereco.bloco))].sort((a, b) =>
          a.localeCompare(b, undefined, { numeric: true }),
        )
        const quadras = [...new Set(itens.map((a) => a.endereco.quadra))].sort(ordenaQuadras)
        const celulas = new Map<string, Alocacao[]>()
        for (const a of itens) {
          const k = `${a.endereco.bloco}|${a.endereco.quadra}`
          const lista = celulas.get(k) ?? []
          lista.push(a)
          celulas.set(k, lista)
        }
        const maxCelula = Math.max(
          1,
          ...[...celulas.values()].map((cs) => cs.reduce((s, c) => s + c.bags, 0)),
        )
        const totalBags = itens.reduce((s, a) => s + a.bags, 0)
        const combinacoes = new Set(itens.map((a) => chaveDe(a.lote))).size
        const posicoesEncontradas = filtroAtivo
          ? [...celulas.values()].filter((cs) => cs.some((c) => casaFiltro(c.lote))).length
          : 0

        return (
          <div key={armazem} className="overflow-hidden rounded-lg border border-stone-300 dark:border-stone-700">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-300 bg-stone-100 px-3 py-2 dark:border-stone-700 dark:bg-stone-800">
              <p className="text-sm font-bold tracking-wide">
                ARMAZÉM {armazem}
                {rotulo && <span className="ml-2 rounded bg-amber-200 px-1.5 py-0.5 text-[10px] text-amber-900 dark:bg-amber-900 dark:text-amber-100">{rotulo}</span>}
              </p>
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-600 dark:text-stone-300">
                <span className="num-tabular font-semibold">{inteiro(Math.round(totalBags))} bags</span>
                {filtroAtivo && (
                  <span className="font-medium text-green-700 dark:text-green-400">
                    {posicoesEncontradas} posição(ões) encontrada(s)
                  </span>
                )}
                {onEsvaziar && (
                  <button
                    type="button"
                    onClick={() => onEsvaziar(armazem, totalBags, combinacoes)}
                    title="Tira do mapa todos os lotes deste armazém (os outros armazéns ficam) — fica registrado nos ajustes"
                    className="rounded-md border border-red-300 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/40"
                  >
                    Esvaziar armazém
                  </button>
                )}
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-center text-xs">
                <thead>
                  <tr className="border-b border-stone-200 dark:border-stone-800">
                    <th className="sticky left-0 bg-white px-2 py-1.5 text-left font-medium text-stone-500 dark:bg-stone-900">
                      QD ↓ / BL →
                    </th>
                    {blocos.map((b) => (
                      <th key={b} className="min-w-20 px-2 py-1.5 font-semibold">{b}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {quadras.map((q) => (
                    <tr key={q} className="border-b border-stone-100 last:border-b-0 dark:border-stone-800/60">
                      <td className="sticky left-0 bg-white px-2 py-2 text-left font-semibold text-stone-500 dark:bg-stone-900">
                        {rotuloQuadra(q)}
                      </td>
                      {blocos.map((b) => {
                        const cs = celulas.get(`${b}|${q}`)
                        if (!cs) {
                          return (
                            <td key={b} className="px-1 py-1">
                              <span className="text-stone-300 dark:text-stone-700">—</span>
                            </td>
                          )
                        }
                        const bags = cs.reduce((s, c) => s + c.bags, 0)
                        const casa = cs.some((c) => casaFiltro(c.lote))
                        const apagada = filtroAtivo && !casa
                        // marcas do inventário na grade (pedido do Arion,
                        // 10/09/2026): VERMELHO = saldo divergente do SAP ·
                        // PRETO = contado que não está no SAP. Não contado
                        // não aparece mais aqui — fica fora do mapa até ser
                        // contado (regra de exibição, 10/09/2026).
                        const divergente =
                          !apagada && cs.some((c) => gradeDivergentes.has(chaveDe(c.lote)))
                        const foraSap =
                          !apagada && !divergente &&
                          cs.some((c) => gradeForaDoSap.has(chaveDe(c.lote)))
                        const intensidade = bags / maxCelula
                        const cor = apagada
                          ? 'bg-stone-100 text-stone-300 dark:bg-stone-800/40 dark:text-stone-600'
                          : filtroAtivo && casa
                            ? 'bg-green-200 text-green-950 ring-2 ring-green-600 dark:bg-green-900 dark:text-green-100'
                            : intensidade > 0.66
                              ? 'bg-sky-600/80 text-white dark:bg-sky-800'
                              : intensidade > 0.33
                                ? 'bg-sky-400/70 text-sky-950 dark:bg-sky-900/80 dark:text-sky-100'
                                : 'bg-sky-200/70 text-sky-950 dark:bg-sky-950/70 dark:text-sky-200'
                        return (
                          <td key={b} className="px-1 py-1">
                            <button
                              type="button"
                              onClick={() => onPosicao({ armazem, bloco: b, quadra: q })}
                              title={
                                divergente
                                  ? 'Tem lote com saldo DIVERGENTE do SAP (contado ≠ SAP) — recontar'
                                  : foraSap
                                    ? 'Tem lote contado que NÃO está no SAP — recontar/acertar SAP'
                                    : undefined
                              }
                              className={`w-full min-w-16 rounded-md px-1.5 py-1.5 transition-transform hover:scale-105 ${cor} ${
                                filtroAtivo && casa
                                  ? ''
                                  : divergente
                                    ? 'ring-2 ring-red-500'
                                    : foraSap
                                      ? 'ring-2 ring-black dark:ring-white'
                                      : ''
                              }`}
                            >
                              <span className="num-tabular block text-sm font-bold">
                                {inteiro(Math.round(bags))} b
                              </span>
                              <span className="block text-[10px] opacity-80">
                                {cs.length} lote(s)
                              </span>
                            </button>
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      })}
      {!semLegenda && (
        <p className="text-xs text-stone-500">
          Quadra maior no topo = frente do bloco (acesso mais fácil); CORREDOR/SILO no fim.
          Clique numa posição pra ver os lotes dali — com a destinação do SAP (ou livre) e as
          ações de mover e endereçar. As bordas da legenda acima se resolvem recontando no
          cartão "Pendências do inventário".
        </p>
      )}
    </div>
  )
}

/**
 * Ajuste MANUAL de saldo do mapa (08/09/2026): ± quantidade numa
 * combinação, motivo obrigatório e endereço opcional — usado quando a
 * divergência do inventário foi resolvida no SAP. Rastro em mapa_ajustes.
 */
/** Ajuste aberto já com o lote (e, vindo de uma posição, o endereço dela). */
interface AjusteInicial {
  lote: string
  tratamento: string
  delta?: number
  motivo?: string
  endereco?: { armazem: string; bloco: string; quadra: string }
}

function ModalAjusteEstoque({
  lotes, contadoInventario, inventarioTitulo, inicial, onFechar, onSalvar, onExcluir,
}: {
  lotes: LoteMapaLinha[]
  /** Contado do último inventário aplicado por "lote|tratamento" — o ajuste
   *  trabalha EM CIMA DO CONTADO (pedido do Arion, 10/09/2026). */
  contadoInventario?: Map<string, number>
  inventarioTitulo?: string | null
  /** Prefill: cartão de divergências do inventário (10/09/2026) ou lote do mapa. */
  inicial?: AjusteInicial
  onFechar: () => void
  /** Zerar e tirar do mapa (04/10/2026) — abre a confirmação com motivo. */
  onExcluir?: (l: LoteMapaLinha) => void
  onSalvar: (a: {
    lote: string
    tratamento: string
    delta: number
    motivo: string
    armazem: string | null
    bloco: string | null
    quadra: string | null
  }) => Promise<void>
}) {
  const [busca, setBusca] = useState('')
  const [sel, setSel] = useState<LoteMapaLinha | null>(
    inicial
      ? lotes.find((l) => l.lote === inicial.lote && l.tratamento === inicial.tratamento) ?? null
      : null,
  )
  const [sinal, setSinal] = useState<1 | -1>((inicial?.delta ?? 0) < 0 ? -1 : 1)
  const [qtd, setQtd] = useState(
    inicial?.delta ? String(Math.round(Math.abs(inicial.delta) * 100) / 100).replace('.', ',') : '',
  )
  const [motivo, setMotivo] = useState(inicial?.motivo ?? '')
  const [armazem, setArmazem] = useState(inicial?.endereco?.armazem ?? '')
  const [bloco, setBloco] = useState(inicial?.endereco?.bloco ?? '')
  const [quadra, setQuadra] = useState(inicial?.endereco?.quadra ?? '')
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  // guarda síncrona anti-clique-duplo: o estado só muda no re-render e dois
  // cliques no mesmo instante gravariam DOIS ajustes (lição do lançamento
  // gêmeo do inventário, 09/09/2026)
  const gravandoRef = useRef(false)

  const candidatos = useMemo(() => {
    const q = busca.trim().toLowerCase()
    const base = q
      ? lotes.filter((l) =>
          [l.lote, l.cultivar, l.tratamento].some((v) => v.toLowerCase().includes(q)),
        )
      : lotes
    return base.slice(0, 20)
  }, [lotes, busca])

  const qtdNum = Number(qtd.trim().replace(',', '.'))
  const qtdOk = /^\d+([.,]\d{1,2})?$/.test(qtd.trim()) && qtdNum > 0
  const delta = sinal * qtdNum
  const novoSaldo = sel && qtdOk ? Math.round((sel.bags + delta) * 100) / 100 : null
  // endereço é opcional; começado, tem de estar completo e na regra
  const enderecoAjuste = normalizaEndereco({ armazem, bloco, quadra })
  const enderecoIncompleto = !!(armazem || bloco || quadra) && enderecoAjuste == null
  const valido =
    !!sel && qtdOk && motivo.trim() !== '' && (novoSaldo ?? -1) >= 0 && !enderecoIncompleto

  // o contado do último inventário aplicado é a referência do ajuste
  const contadoSel = sel ? contadoInventario?.get(`${sel.lote}|${sel.tratamento}`) : undefined
  const deltaContado =
    sel && contadoSel != null ? Math.round((contadoSel - sel.bags) * 100) / 100 : null

  /**
   * Escolher a combinação já PREENCHE o ajuste pra bater com o contado do
   * inventário (10/09/2026: "não entendi a tela" — os campos vazios
   * obrigavam a fazer a conta de cabeça). Sem contagem, fica manual.
   */
  const selecionar = (l: LoteMapaLinha) => {
    setSel(l)
    const contado = contadoInventario?.get(`${l.lote}|${l.tratamento}`)
    if (contado != null) {
      const d = Math.round((contado - l.bags) * 100) / 100
      if (Math.abs(d) > 0.01) {
        setSinal(d < 0 ? -1 : 1)
        setQtd(String(Math.abs(d)).replace('.', ','))
        setMotivo(
          `${inventarioTitulo ?? 'Inventário'}: contado ${inteiro(contado)}, sistema ${inteiro(l.bags)}`,
        )
        return
      }
    }
    setQtd('')
    setMotivo('')
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">Ajuste de estoque</h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          Acrescenta ou subtrai bags de uma combinação do mapa — pra quando a divergência do
          inventário foi resolvida no SAP. Fica registrado (quem, quando, quanto, motivo).
        </p>

        {erro && <div className="mt-3"><Erro>{erro}</Erro></div>}

        {!sel ? (
          <>
            <input
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              placeholder="Buscar lote, cultivar ou tratamento…"
              className={`${INPUT} mt-4 w-full`}
              autoFocus
            />
            <ul className="mt-2 max-h-72 divide-y divide-stone-100 overflow-y-auto rounded-lg border border-stone-200 dark:divide-stone-800/60 dark:border-stone-800">
              {candidatos.map((l) => (
                <li key={chaveDe(l)}>
                  <button
                    onClick={() => selecionar(l)}
                    className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left text-sm hover:bg-stone-50 dark:hover:bg-stone-800/60"
                  >
                    <span className="font-medium">{l.cultivar}</span>
                    <span className="font-mono text-xs">{l.lote}</span>
                    <Tag cor={corTratamento(l.tratamento)}>
                      {rotuloTratamento(l.tratamento)}
                    </Tag>
                    <span className="ml-auto text-xs text-stone-500">{inteiro(l.bags)} bg</span>
                  </button>
                </li>
              ))}
              {candidatos.length === 0 && (
                <li className="px-3 py-4 text-center text-sm text-stone-500">
                  Nada no mapa com essa busca.
                </li>
              )}
            </ul>
          </>
        ) : (
          <>
            <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 px-3 py-2 text-sm dark:border-stone-800">
              <span className="font-medium">{sel.cultivar}</span>
              <span className="font-mono text-xs">{sel.lote}</span>
              <Tag cor={corTratamento(sel.tratamento)}>
                {rotuloTratamento(sel.tratamento)}
              </Tag>
              <span className="text-xs text-stone-500">saldo atual {inteiro(sel.bags)} bg</span>
              <span className="ml-auto flex items-center gap-3">
                {onExcluir && sel.bags > 0 && (
                  <button
                    onClick={() => onExcluir(sel)}
                    className="text-xs font-medium text-red-700 underline-offset-2 hover:underline dark:text-red-400"
                  >
                    excluir do mapa
                  </button>
                )}
                <button
                  onClick={() => setSel(null)}
                  className="text-xs text-stone-500 underline-offset-2 hover:underline"
                >
                  trocar
                </button>
              </span>
            </div>

            {contadoSel != null && sel && (
              <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-stone-600 dark:text-stone-300">
                Contado no {inventarioTitulo ?? 'último inventário'}:{' '}
                <b>{inteiro(contadoSel)} bg</b>
                {Math.abs(deltaContado ?? 0) <= 0.01 ? (
                  <Tag cor="ok">já bate com o mapa</Tag>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      const d = deltaContado!
                      setSinal(d < 0 ? -1 : 1)
                      setQtd(String(Math.abs(d)).replace('.', ','))
                      if (!motivo.trim()) {
                        setMotivo(
                          `${inventarioTitulo ?? 'Inventário'}: contado ${inteiro(contadoSel)}, sistema ${inteiro(sel.bags)}`,
                        )
                      }
                    }}
                    className="rounded-md border border-green-700 px-2 py-1 font-medium text-green-800 hover:bg-green-50 dark:border-green-600 dark:text-green-300 dark:hover:bg-green-950/40"
                  >
                    usar o contado como novo saldo ({(deltaContado ?? 0) > 0 ? '+' : ''}
                    {n(deltaContado ?? 0, (deltaContado ?? 0) % 1 === 0 ? 0 : 2)} bg)
                  </button>
                )}
              </p>
            )}

            <div className="mt-3 flex flex-wrap items-end gap-2">
              <div className="flex gap-1">
                {([1, -1] as const).map((s) => (
                  <button
                    key={s}
                    onClick={() => setSinal(s)}
                    className={`rounded-md border px-3 py-2 text-sm font-medium ${
                      sinal === s
                        ? s === 1
                          ? 'border-green-600 bg-green-600 text-white'
                          : 'border-red-500 bg-red-500 text-white'
                        : 'border-stone-300 dark:border-stone-700'
                    }`}
                  >
                    {s === 1 ? 'Acrescentar' : 'Subtrair'}
                  </button>
                ))}
              </div>
              <input
                value={qtd}
                onChange={(e) => setQtd(e.target.value)}
                inputMode="decimal"
                placeholder="bags *"
                title="Inteiro ou com vírgula (até 2 casas)"
                className={`${INPUT} w-28`}
              />
              <input
                value={motivo}
                onChange={(e) => setMotivo(e.target.value)}
                placeholder="motivo * (ex.: divergência do inventário acertada no SAP)"
                className={`${INPUT} min-w-64 flex-1`}
              />
            </div>

            <p className="mt-2 text-xs font-medium">
              {novoSaldo != null && (
                novoSaldo >= 0 ? (
                  <span className="text-stone-600 dark:text-stone-300">
                    {inteiro(sel.bags)} bg → <b>{n(novoSaldo, novoSaldo % 1 === 0 ? 0 : 2)} bg</b>
                    {contadoSel != null && Math.abs(novoSaldo - contadoSel) <= 0.01 && (
                      <span className="ml-1 text-green-700 dark:text-green-400">
                        = o contado do inventário ✓
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-red-600 dark:text-red-400">
                    O ajuste deixaria o saldo negativo ({n(novoSaldo, 2)} bg).
                  </span>
                )
              )}
            </p>

            <p className="mt-3 text-xs font-medium uppercase tracking-wide text-stone-500">
              Endereço do ajuste (opcional — preenchido, o ± entra naquele lugar)
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <div className="w-28">
                <SeletorArmazem valor={armazem} aoMudar={setArmazem} />
              </div>
              <div className="w-24" title="Bloco (1 a 44)">
                <SeletorBloco valor={bloco} aoMudar={setBloco} />
              </div>
              <div className="w-28">
                <SeletorQuadra valor={quadra} aoMudar={setQuadra} />
              </div>
              {enderecoIncompleto && (
                <span className="text-xs text-amber-700 dark:text-amber-400">
                  Endereço incompleto: {problemaEndereco({ armazem, bloco, quadra })}
                </span>
              )}
            </div>
          </>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="primario"
            disabled={!valido || salvando}
            onClick={() => {
              if (!sel || !valido || gravandoRef.current) return
              gravandoRef.current = true
              setSalvando(true)
              setErro(null)
              onSalvar({
                lote: sel.lote,
                tratamento: sel.tratamento,
                delta,
                motivo: motivo.trim(),
                armazem: enderecoAjuste?.armazem ?? null,
                bloco: enderecoAjuste?.bloco ?? null,
                quadra: enderecoAjuste?.quadra ?? null,
              }).catch((e) => {
                setErro(e instanceof Error ? e.message : String(e))
                gravandoRef.current = false
                setSalvando(false)
              })
            }}
          >
            {salvando ? 'Gravando…' : 'Gravar ajuste'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/** Detalhe de uma posição: os lotes que estão ali, destinação/livre, mover, + carga. */
function ModalPosicao({
  posicao, alocacoes, podeEnderecar, podeAjustar, podeMontar, cargasParaLote, faltaNaCarga,
  onFechar, onMover, onEnderecar, onAjustar, onExcluir, onEnviarParaCarga, onDescarte,
}: {
  posicao: Posicao
  alocacoes: Alocacao[]
  podeEnderecar: boolean
  podeAjustar: boolean
  podeMontar: boolean
  cargasParaLote: (l: LoteMapaLinha) => CargaMontadaLinha[]
  faltaNaCarga: (l: LoteMapaLinha, c: CargaMontadaLinha) => number
  onFechar: () => void
  onMover: (a: Alocacao) => void
  onEnderecar: (l: LoteMapaLinha) => void
  onAjustar: (a: Alocacao) => void
  onExcluir: (l: LoteMapaLinha) => void
  onEnviarParaCarga: (l: LoteMapaLinha, c: CargaMontadaLinha, bags: number | null) => void
  /** Marcar/tirar do descarte (03/11/2026) — com a ação mapa/ajustar. */
  onDescarte?: (l: LoteMapaLinha, acao: 'marcar' | 'desmarcar') => void
}) {
  // bags a enviar por linha — nasce com o que há NESTA posição (rateado)
  const [bagsEnvio, setBagsEnvio] = useState<Record<string, string>>({})
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">
          {ehArmazemTsi(posicao.armazem)
            ? `Armazém TSI · ${posicao.armazem === TSI_ENTRADA ? 'Entrada (branca a tratar)' : 'Saída (produzido a endereçar)'}`
            : `Armazém ${posicao.armazem} · Bloco ${posicao.bloco} · ${rotuloQuadra(posicao.quadra)}`}
        </h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          {alocacoes.length} lote(s) nesta posição ·{' '}
          {inteiro(Math.round(alocacoes.reduce((s, a) => s + a.bags, 0)))} bags
        </p>

        <div className="mt-4 space-y-2">
          {alocacoes.map((a) => (
            <div
              key={`${chaveDe(a.lote)}-${a.endereco.id}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-stone-200 px-3 py-2 text-sm dark:border-stone-700"
            >
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium">
                  {a.lote.lote}
                  {a.lote.destinacao
                    ? <Tag cor="perigo">{a.lote.destinacao}</Tag>
                    : <Tag cor="ok">livre</Tag>}
                  {a.lote.nao_encontrado_inventario_em && (
                    <Tag cor="alerta">? não encontrado no inventário</Tag>
                  )}
                </p>
                <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">
                  {a.lote.cultivar} · {rotuloTratamento(a.lote.tratamento)} · {a.lote.embalagem} ·{' '}
                  <b>
                    {a.estimado ? '~' : ''}
                    {inteiro(Math.round(a.bags))} bg aqui
                  </b>{' '}
                  ({inteiro(a.lote.bags)} no lote{a.lote.lote_enderecos.length > 1 ? `, em ${a.lote.lote_enderecos.length} locais` : ''})
                  {a.estimado && ' · estimado — sem contagem por endereço'}
                </p>
                {a.lote.descarte_em && (
                  <p className="mt-0.5 text-xs text-red-700 dark:text-red-400">
                    descarte desde {dataHoraCurta(a.lote.descarte_em)}
                    {a.lote.descarte_motivo ? ` · ${a.lote.descarte_motivo}` : ''}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                {/* manda o lote pro lotear de uma carga pendente da combinação;
                    a quantidade nasce com o que há NESTA posição e é editável */}
                {podeMontar && cargasParaLote(a.lote).length > 0 && (() => {
                  const chaveEnvio = `${chaveDe(a.lote)}|${a.endereco.id}`
                  const valor = bagsEnvio[chaveEnvio] ?? String(Math.max(1, Math.round(a.bags)))
                  return (
                    <>
                      <label className="flex items-center gap-1 text-xs text-stone-500 dark:text-stone-400">
                        enviar
                        <input
                          type="number"
                          min={1}
                          value={valor}
                          onChange={(e) =>
                            setBagsEnvio((m) => ({ ...m, [chaveEnvio]: e.target.value }))
                          }
                          className={`${INPUT} w-20 py-1 text-right`}
                        />
                        bg
                      </label>
                      {cargasParaLote(a.lote).map((c) => (
                        <Botao
                          key={c.id}
                          variante="primario"
                          onClick={() => onEnviarParaCarga(a.lote, c, Number(valor) || null)}
                        >
                          + carga {c.numero}{c.cliente ? ` · ${c.cliente}` : ''} (falta{' '}
                          {inteiro(faltaNaCarga(a.lote, c))})
                        </Botao>
                      ))}
                    </>
                  )
                })()}
                {podeEnderecar && (
                  <>
                    <Botao onClick={() => onMover(a)}>Mover</Botao>
                    <Botao onClick={() => onEnderecar(a.lote)}>Endereços</Botao>
                  </>
                )}
                {podeAjustar && (
                  <>
                    <Botao
                      onClick={() => onAjustar(a)}
                      titulo="Acrescentar ou subtrair bags deste lote (neste endereço), com motivo"
                    >
                      Ajustar
                    </Botao>
                    <Botao
                      variante="perigo"
                      onClick={() => onExcluir(a.lote)}
                      titulo="Zera o lote e tira de todos os endereços, com motivo"
                    >
                      Excluir
                    </Botao>
                  </>
                )}
                {podeAjustar && onDescarte && (
                  ehDescarte(a.lote.destinacao) ? (
                    <Botao
                      onClick={() => onDescarte(a.lote, 'desmarcar')}
                      titulo="Volta à destinação que o lote tinha antes do descarte"
                    >
                      Tirar do descarte
                    </Botao>
                  ) : (
                    <Botao
                      variante="perigo"
                      onClick={() => onDescarte(a.lote, 'marcar')}
                      titulo="Destinação vira DESCARTE: vermelho no mapa e aviso forte no loteamento de carga"
                    >
                      Descarte
                    </Botao>
                  )
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-4 flex justify-end">
          <Botao onClick={onFechar}>Fechar</Botao>
        </div>
      </div>
    </div>
  )
}

/** Motivos de um toque para a exclusão — o campo continua editável. */
const MOTIVOS_EXCLUSAO = ['Carregado — saiu do galpão', 'Enviado para tratamento', 'Lançado por engano']
/** Pré-lote do Recebimento sai do mapa quando vai para o beneficiamento. */
const MOTIVOS_EXCLUSAO_PRE_LOTE = ['Enviado para beneficiamento', 'Lançado por engano']

/**
 * Excluir um lote do mapa (04/10/2026, pedido do Arion: "não consigo por
 * exemplo excluir um lote"): zera o saldo, tira TODOS os endereços e deixa o
 * rastro no histórico de ajustes (RPC excluir_lote_mapa).
 */
/**
 * Estorno de baixas do mapa (20/10/2026): devolve o saldo das linhas escolhidas
 * do histórico, uma RPC por linha. O endereço de volta é SUGERIDO — o do
 * próprio ajuste quando ele tem um completo, senão o último contado no
 * inventário antes da baixa (a exclusão apagou os endereços sem guardar onde
 * estavam) — e, com UMA linha, dá pra confirmar, trocar ou limpar; com várias
 * a sugestão vale como está (pra mudar a de uma, estorne ela sozinha).
 */
function ModalEstornarAjustes({
  ajustes, onFechar, onEstornar,
}: {
  ajustes: m.AjusteMapa[]
  onFechar: () => void
  onEstornar: (
    itens: { ajuste: m.AjusteMapa; endereco: { armazem: string; bloco: string; quadra: string } | null }[],
    motivo: string,
  ) => Promise<void>
}) {
  const unico = ajustes.length === 1 ? ajustes[0] : null
  const [motivo, setMotivo] = useState(MOTIVO_ESTORNO_PADRAO)
  // null = ainda buscando no inventário
  const [sugestoes, setSugestoes] = useState<Record<string, SugestaoEndereco | null> | null>(null)
  const [armazem, setArmazem] = useState('')
  const [bloco, setBloco] = useState('')
  const [quadra, setQuadra] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const gravandoRef = useRef(false)

  useEffect(() => {
    let vivo = true
    Promise.all(
      ajustes.map(async (a) => {
        const propria = enderecoSugerido(a, null)
        if (propria) return [a.id, propria] as const
        const contado = await m.ultimoEnderecoContado(a.lote, a.tratamento, a.criado_em).catch(() => null)
        return [a.id, enderecoSugerido(a, contado)] as const
      }),
    ).then((pares) => {
      if (!vivo) return
      const mapa: Record<string, SugestaoEndereco | null> = Object.fromEntries(pares)
      setSugestoes(mapa)
      if (unico) {
        const sug = mapa[unico.id]
        if (sug) {
          setArmazem(sug.armazem)
          setBloco(sug.bloco)
          setQuadra(sug.quadra)
        }
      }
    })
    return () => {
      vivo = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ajustes])

  const total = bagsDeVolta(ajustes)
  const enderecoDigitado = armazem.trim() || bloco.trim() || quadra.trim()
  const problema = unico && enderecoDigitado ? problemaEndereco({ armazem, bloco, quadra }) : null

  const gravar = () => {
    if (!motivo.trim() || gravandoRef.current || sugestoes === null || problema) return
    gravandoRef.current = true
    setSalvando(true)
    setErro(null)
    const itens = ajustes.map((a) => {
      if (unico) {
        const end = enderecoDigitado ? normalizaEndereco({ armazem, bloco, quadra }) : null
        return { ajuste: a, endereco: end ? { armazem: end.armazem, bloco: end.bloco, quadra: end.quadra } : null }
      }
      const sug = sugestoes[a.id]
      return { ajuste: a, endereco: sug ? { armazem: sug.armazem, bloco: sug.bloco, quadra: sug.quadra } : null }
    })
    onEstornar(itens, motivo.trim()).catch((e) => {
      setErro(e instanceof Error ? e.message : String(e))
      gravandoRef.current = false
      setSalvando(false)
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">
          {unico
            ? `Estornar baixa — ${unico.lote} · ${rotuloTratamento(unico.tratamento)}`
            : `Estornar ${inteiro(ajustes.length)} baixas`}
        </h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          O saldo volta pra combinação (<b>{fmtBags(total)} bg</b> no total) e cada linha vira um
          estorno no histórico, apontando pra baixa original — que não pode ser estornada de novo.
          Inventário, cargas e TSI não mudam.
        </p>

        <div className="mt-3">
          <Tabela cabecalho={['Quando', 'Lote', 'Tratamento', { texto: '#Volta', className: 'text-right' }, 'Endereço de volta', 'Motivo original']}>
            {ajustes.map((a) => {
              const sug = sugestoes ? sugestoes[a.id] : undefined
              return (
                <tr key={a.id} className="border-t border-stone-100 dark:border-stone-800/60">
                  <td className="px-2 py-1.5 text-xs text-stone-500">{dataHoraCurta(a.criado_em)}</td>
                  <td className="px-2 py-1.5 font-medium">{a.lote}</td>
                  <td className="px-2 py-1.5">{rotuloTratamento(a.tratamento)}</td>
                  <td className="num-tabular px-2 py-1.5 text-right font-medium text-green-700 dark:text-green-400">
                    {-a.delta > 0 ? '+' : ''}{fmtBags(-a.delta)}
                  </td>
                  <td className="px-2 py-1.5 text-xs">
                    {sugestoes === null ? (
                      'carregando…'
                    ) : (
                      <>
                        {rotuloSugestao(sug ?? null)}
                        {sug?.origem === 'inventario' && sug.em ? (
                          <span className="text-stone-500"> (inventário {dataHoraCurta(sug.em)})</span>
                        ) : sug?.origem === 'ajuste' ? (
                          <span className="text-stone-500"> (do ajuste)</span>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td className="px-2 py-1.5 text-xs text-stone-500">{a.motivo}</td>
                </tr>
              )
            })}
          </Tabela>
        </div>

        {unico ? (
          <div className="mt-3">
            <p className="text-xs text-stone-500 dark:text-stone-400">
              Endereço de volta — confirme, troque ou deixe em branco (vai pra "Sem localização"):
            </p>
            <div className="mt-1 flex flex-wrap items-end gap-2">
              <div className="w-28"><SeletorArmazem valor={armazem} aoMudar={setArmazem} /></div>
              <div className="w-24" title="Bloco (1 a 44)"><SeletorBloco valor={bloco} aoMudar={setBloco} /></div>
              <div className="w-28"><SeletorQuadra valor={quadra} aoMudar={setQuadra} /></div>
              {enderecoDigitado && (
                <Botao
                  onClick={() => {
                    setArmazem('')
                    setBloco('')
                    setQuadra('')
                  }}
                >
                  limpar
                </Botao>
              )}
            </div>
            {problema && <p className="mt-1 text-xs text-red-600">{problema}</p>}
          </div>
        ) : (
          <p className="mt-2 text-xs text-stone-500 dark:text-stone-400">
            Com várias linhas o endereço sugerido vale como está — pra trocar o de uma, estorne ela sozinha.
          </p>
        )}

        <input
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
          placeholder="motivo do estorno * (obrigatório)"
          className={`${INPUT} mt-3 w-full`}
        />

        {erro && <div className="mt-3"><Erro>{erro}</Erro></div>}

        <div className="mt-5 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="primario"
            disabled={!motivo.trim() || salvando || sugestoes === null || !!problema}
            onClick={gravar}
          >
            {salvando
              ? 'Estornando…'
              : ajustes.length > 1 ? `Estornar ${inteiro(ajustes.length)} baixas` : 'Estornar baixa'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/**
 * Descarte no mapa (03/11/2026, pedido do Arion: "preciso marcar alguns lotes
 * como descarte"). Marcar: escolhe um ou vários lotes (busca por lote,
 * cultivar ou tratamento) e o motivo; a destinação vira DESCARTE — vermelho no
 * detalhe, aviso forte no loteamento de carga, filtro "Destinação" — e o
 * saldo não muda. Tirar: volta à destinação de antes (ou fica sem, quando o
 * descarte veio do inventário/SAP). Uma RPC por lote, com rastro.
 */
function ModalDescarte({
  todos, inicial, acao, onFechar, onGravar,
}: {
  todos: LoteMapaLinha[]
  inicial: LoteMapaLinha[]
  acao: 'marcar' | 'desmarcar'
  onFechar: () => void
  onGravar: (escolhidos: LoteMapaLinha[], motivo: string) => Promise<void>
}) {
  const marcar = acao === 'marcar'
  const [escolhidos, setEscolhidos] = useState<LoteMapaLinha[]>(inicial)
  const [busca, setBusca] = useState('')
  const [motivo, setMotivo] = useState(marcar ? '' : MOTIVO_TIRAR_DESCARTE)
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const gravandoRef = useRef(false)
  const candidatos = useMemo(
    () => (marcar ? candidatosDescarte(todos, busca, escolhidos, 15) : []),
    [marcar, todos, busca, escolhidos],
  )
  const totalBags = escolhidos.reduce((t, l) => t + l.bags, 0)

  const gravar = () => {
    if (!motivo.trim() || escolhidos.length === 0 || gravandoRef.current) return
    gravandoRef.current = true
    setSalvando(true)
    setErro(null)
    onGravar(escolhidos, motivo.trim()).catch((e) => {
      setErro(e instanceof Error ? e.message : String(e))
      gravandoRef.current = false
      setSalvando(false)
    })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">
          {marcar ? 'Marcar como DESCARTE' : `Tirar do descarte — ${escolhidos[0]?.lote ?? ''}`}
        </h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          {marcar
            ? 'A destinação do lote vira DESCARTE: fica em vermelho no mapa, o loteamento de carga avisa forte e o filtro "Destinação" acha todos. O saldo não muda — o lote continua no mapa até sair. O upload do SAP e o inventário não tiram a marca.'
            : escolhidos[0]?.descarte_em
              ? 'O lote volta à destinação que tinha antes do descarte (ou à última que o SAP mandou).'
              : 'Este descarte veio do inventário ou do SAP: o lote fica sem destinação (o próximo upload do SAP devolve a dele, se houver).'}
        </p>

        {marcar && (
          <div className="mt-4">
            <input
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              placeholder="buscar lote, cultivar ou tratamento…"
              className={`${INPUT} w-full`}
              autoFocus={inicial.length === 0}
            />
            {candidatos.length > 0 && (
              <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                {candidatos.map((l) => (
                  <button
                    key={chaveDe(l)}
                    type="button"
                    onClick={() => setEscolhidos((atual) => [...atual, l])}
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-stone-200 px-3 py-1.5 text-left text-sm hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800"
                  >
                    <span>
                      <b>{l.lote}</b> · {l.cultivar} · {rotuloTratamento(l.tratamento)} · {l.embalagem}
                      {l.destinacao && <span className="ml-1.5 text-xs text-stone-500">({l.destinacao})</span>}
                    </span>
                    <span className="num-tabular shrink-0 text-xs text-stone-500">{fmtBags(l.bags)} bg · + escolher</span>
                  </button>
                ))}
              </div>
            )}
            {busca.trim() && candidatos.length === 0 && (
              <p className="mt-2 text-xs text-stone-500">Nenhum lote com saldo (fora do descarte) casa com a busca.</p>
            )}
          </div>
        )}

        <div className="mt-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-stone-500">
            {marcar ? `Escolhidos (${inteiro(escolhidos.length)} lote(s) · ${fmtBags(totalBags)} bags)` : 'Lote'}
          </p>
          {escolhidos.length === 0 ? (
            <p className="mt-1 text-sm text-stone-400">Nenhum ainda — busque acima e clique no lote.</p>
          ) : (
            <div className="mt-1 space-y-1">
              {escolhidos.map((l) => (
                <div
                  key={chaveDe(l)}
                  className="flex items-center justify-between gap-2 rounded-md bg-red-50 px-3 py-1.5 text-sm dark:bg-red-950/40"
                >
                  <span>
                    <b>{l.lote}</b> · {l.cultivar} · {rotuloTratamento(l.tratamento)} · {l.embalagem} ·{' '}
                    <span className="num-tabular">{fmtBags(l.bags)} bg</span>
                    {!marcar && l.descarte_motivo && (
                      <span className="ml-1.5 text-xs text-stone-500">(motivo do descarte: {l.descarte_motivo})</span>
                    )}
                  </span>
                  {marcar && (
                    <button
                      type="button"
                      onClick={() => setEscolhidos((atual) => atual.filter((x) => chaveDe(x) !== chaveDe(l)))}
                      title="Tirar da lista"
                      className="px-1 text-lg leading-none text-stone-400 hover:text-red-600"
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {marcar && (
          <div className="mt-4 flex flex-wrap gap-1.5">
            {MOTIVOS_DESCARTE.map((mt) => (
              <button
                key={mt}
                type="button"
                onClick={() => setMotivo(mt)}
                className={`rounded-full border px-3 py-1.5 text-xs font-medium ${
                  motivo === mt
                    ? 'border-red-500 bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-300'
                    : 'border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800'
                }`}
              >
                {mt}
              </button>
            ))}
          </div>
        )}
        <input
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
          placeholder="motivo * (obrigatório)"
          className={`${INPUT} mt-2 w-full`}
        />

        {erro && <div className="mt-3"><Erro>{erro}</Erro></div>}

        <div className="mt-5 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante={marcar ? 'perigo' : 'primario'}
            disabled={!motivo.trim() || escolhidos.length === 0 || salvando}
            onClick={gravar}
          >
            {salvando
              ? 'Gravando…'
              : marcar
                ? `Marcar ${inteiro(escolhidos.length)} lote(s) como descarte`
                : 'Tirar do descarte'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

function ModalExcluirLote({
  lote, onFechar, onExcluir,
}: {
  lote: LoteMapaLinha
  onFechar: () => void
  onExcluir: (motivo: string) => Promise<void>
}) {
  const [motivo, setMotivo] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const gravandoRef = useRef(false)
  const enderecos = lote.lote_enderecos
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">
          Excluir do mapa — {lote.lote} · {rotuloTratamento(lote.tratamento)}
        </h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          {lote.cultivar} · {lote.embalagem} · <b>{inteiro(lote.bags)} bg</b>
          {enderecos.length > 0
            ? ` em ${enderecos.length} endereço(s): ${enderecos
                .map((e) => `${e.armazem} · ${e.bloco} · ${e.quadra}${e.bags != null ? ` (${inteiro(e.bags)} bg)` : ''}`)
                .join(', ')}`
            : ' · sem localização'}
        </p>
        <p className="mt-2 text-sm">
          O saldo vai a zero e o lote sai de todos os endereços. Fica registrado no histórico
          de ajustes (quem, quando e por quê).
        </p>
        {ehPreLote(lote.tratamento) ? (
          <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
            Pré-lote do Recebimento: a baixa é quando ele vai para o beneficiamento.
          </p>
        ) : (
          <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
            Se o lote foi contado errado no inventário, exclua o lançamento lá — ele sai do mapa
            junto e a contagem fica certa.
          </p>
        )}

        {erro && <div className="mt-3"><Erro>{erro}</Erro></div>}

        <div className="mt-4 flex flex-wrap gap-1.5">
          {(ehPreLote(lote.tratamento) ? MOTIVOS_EXCLUSAO_PRE_LOTE : MOTIVOS_EXCLUSAO).map((mt) => (
            <button
              key={mt}
              type="button"
              onClick={() => setMotivo(mt)}
              className={`rounded-full border px-3 py-1.5 text-xs font-medium ${
                motivo === mt
                  ? 'border-red-500 bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-300'
                  : 'border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800'
              }`}
            >
              {mt}
            </button>
          ))}
        </div>
        <input
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
          placeholder="motivo * (obrigatório)"
          className={`${INPUT} mt-2 w-full`}
        />

        <div className="mt-5 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="perigo"
            disabled={!motivo.trim() || salvando}
            onClick={() => {
              if (!motivo.trim() || gravandoRef.current) return
              gravandoRef.current = true
              setSalvando(true)
              setErro(null)
              onExcluir(motivo.trim()).catch((e) => {
                setErro(e instanceof Error ? e.message : String(e))
                gravandoRef.current = false
                setSalvando(false)
              })
            }}
          >
            {salvando ? 'Excluindo…' : 'Excluir do mapa'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/**
 * Substituir o armazém real pelo "armazém X inventário" (13/10/2026):
 * confirmação pela letra; o motivo é o próprio inventário. RPC
 * substituir_armazem_pelo_inventario — só com o inventário fechado.
 */
function ModalSubstituirArmazem({
  inv, bags, onFechar, onSubstituir,
}: {
  inv: InventarioLinha
  bags: number
  onFechar: () => void
  onSubstituir: () => Promise<void>
}) {
  const [confirmacao, setConfirmacao] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const gravandoRef = useRef(false)
  const armazem = inv.armazem ?? ''
  const confirmado = confirmacao.trim().toUpperCase() === armazem
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold text-red-700 dark:text-red-400">
          Substituir o armazém {armazem} pelo inventário
        </h3>
        <p className="mt-1 text-sm text-stone-600 dark:text-stone-300">
          <b>{inv.titulo}</b> · {inteiro(Math.round(bags))} bags contados
        </p>
        <p className="mt-2 text-sm">
          Tudo que o mapa tem hoje no armazém {armazem} — endereços e saldos — é trocado pela
          contagem deste inventário. Lote que estava no armazém e não foi contado sai dele (fica
          zerado se só estava lá; o que o mapa sabe que está em outro armazém continua). Cada lote
          fica no histórico de Ajustes com a diferença.
        </p>
        <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
          Dá pra repetir: na tela Inventário, Reabrir, corrigir, Fechar e Substituir de novo refaz
          o armazém inteiro.
        </p>

        {erro && <div className="mt-3"><Erro>{erro}</Erro></div>}

        <label className="mt-3 block text-sm">
          Para confirmar, digite a letra do armazém: <b>{armazem}</b>
          <input
            value={confirmacao}
            onChange={(e) => setConfirmacao(e.target.value)}
            maxLength={1}
            autoCapitalize="characters"
            className={`${INPUT} mt-1 w-24 text-center font-bold uppercase`}
          />
        </label>

        <div className="mt-5 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="perigo"
            disabled={!confirmado || salvando}
            onClick={() => {
              if (!confirmado || gravandoRef.current) return
              gravandoRef.current = true
              setSalvando(true)
              setErro(null)
              onSubstituir().catch((e) => {
                setErro(e instanceof Error ? e.message : String(e))
                gravandoRef.current = false
                setSalvando(false)
              })
            }}
          >
            {salvando ? 'Substituindo…' : `Substituir o armazém ${armazem}`}
          </Botao>
        </div>
      </div>
    </div>
  )
}

const MOTIVOS_ESVAZIAR = ['Recontagem do armazém', 'Armazém carregado — saiu tudo', 'Lançado por engano']

/**
 * Esvaziar um armazém (13/10/2026, pedido do Arion: "deletar todos os lotes
 * de um armazém"): tira todos os endereços daquele armazém e desconta dos
 * lotes o que estava lá — lote que só estava lá fica zerado; o que o mapa
 * sabe que está em outro armazém fica. Confirmação digitando a letra, motivo
 * obrigatório, rastro em Ajustes (RPC esvaziar_armazem_mapa).
 */
function ModalEsvaziarArmazem({
  armazem, bags, combinacoes, onFechar, onEsvaziar,
}: {
  armazem: string
  bags: number
  combinacoes: number
  onFechar: () => void
  onEsvaziar: (motivo: string) => Promise<void>
}) {
  const [motivo, setMotivo] = useState('')
  const [confirmacao, setConfirmacao] = useState('')
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const gravandoRef = useRef(false)
  const confirmado = confirmacao.trim().toUpperCase() === armazem
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold text-red-700 dark:text-red-400">
          Esvaziar o armazém {armazem}
        </h3>
        <p className="mt-1 text-sm text-stone-600 dark:text-stone-300">
          <b>{inteiro(combinacoes)} lote(s)</b> e <b>{inteiro(Math.round(bags))} bags</b> estão
          endereçados neste armazém agora.
        </p>
        <p className="mt-2 text-sm">
          Todos os endereços do armazém {armazem} saem do mapa e o saldo de cada lote perde o
          que estava aqui. Lote que só estava neste armazém fica <b>zerado</b>; o que o mapa sabe
          que está em outro armazém continua lá. Cada lote fica registrado no histórico de
          ajustes (quem, quando e por quê).
        </p>
        <p className="mt-2 text-sm text-stone-600 dark:text-stone-300">
          Pré-lote do Recebimento não sai: ele fica fora do inventário e só sai do mapa pela
          baixa dele (Excluir).
        </p>
        <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">
          O inventário não muda: os lançamentos continuam como registro. Para recontar este
          armazém, crie um inventário “só o armazém {armazem}” depois de esvaziar.
        </p>

        {erro && <div className="mt-3"><Erro>{erro}</Erro></div>}

        <div className="mt-4 flex flex-wrap gap-1.5">
          {MOTIVOS_ESVAZIAR.map((mt) => (
            <button
              key={mt}
              type="button"
              onClick={() => setMotivo(mt)}
              className={`rounded-full border px-3 py-1.5 text-xs font-medium ${
                motivo === mt
                  ? 'border-red-500 bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-300'
                  : 'border-stone-300 hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800'
              }`}
            >
              {mt}
            </button>
          ))}
        </div>
        <input
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
          placeholder="motivo * (obrigatório)"
          className={`${INPUT} mt-2 w-full`}
        />
        <label className="mt-3 block text-sm">
          Para confirmar, digite a letra do armazém: <b>{armazem}</b>
          <input
            value={confirmacao}
            onChange={(e) => setConfirmacao(e.target.value)}
            maxLength={1}
            autoCapitalize="characters"
            className={`${INPUT} mt-1 w-24 text-center font-bold uppercase`}
          />
        </label>

        <div className="mt-5 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="perigo"
            disabled={!motivo.trim() || !confirmado || salvando}
            onClick={() => {
              if (!motivo.trim() || !confirmado || gravandoRef.current) return
              gravandoRef.current = true
              setSalvando(true)
              setErro(null)
              onEsvaziar(motivo.trim()).catch((e) => {
                setErro(e instanceof Error ? e.message : String(e))
                gravandoRef.current = false
                setSalvando(false)
              })
            }}
          >
            {salvando ? 'Esvaziando…' : `Esvaziar o armazém ${armazem}`}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/** Movimentação: o lote inteiro daquele endereço, ou uma parte. */
/**
 * Armazém TSI (21/10/2026, pedido do Arion: "criar um mapa para o TSI, como se
 * fossem os outros armazéns, sem quadra, bloco etc. — só precisamos saber o
 * que temos lá dentro"). Mesma moldura dos armazéns A–E, mas no lugar da grade
 * bloco × quadra uma lista do que está dentro, em duas partes: a ENTRADA (a
 * branca que a Logística baixou pra uma ordem e a produção ainda não consumiu)
 * e a SAÍDA (o produzido que ainda não foi endereçado). Ninguém endereça no
 * TSI — o banco põe e tira (baixa, apontamento, conferência); daqui só se
 * tira (Mover pra A–E) ou abre o detalhe do lote (ajustar, excluir, carga).
 * Respeita o filtro do mapa como a grade: o que casa acende, o resto apaga.
 */
function ArmazemTsi({
  itens, casaFiltro, filtroAtivo, podeMover, onMover, onDetalhes,
}: {
  itens: Alocacao[]
  casaFiltro: (l: LoteMapaLinha) => boolean
  filtroAtivo: boolean
  podeMover: boolean
  onMover: (a: Alocacao) => void
  onDetalhes: (a: Alocacao) => void
}) {
  const ordenar = (lista: Alocacao[]) =>
    lista.slice().sort((a, b) =>
      a.lote.cultivar.localeCompare(b.lote.cultivar, 'pt-BR', { numeric: true }) ||
      a.lote.tratamento.localeCompare(b.lote.tratamento, 'pt-BR', { numeric: true }) ||
      a.lote.lote.localeCompare(b.lote.lote, 'pt-BR', { numeric: true }),
    )
  const entrada = ordenar(itens.filter((a) => a.endereco.armazem === TSI_ENTRADA))
  const saida = ordenar(itens.filter((a) => a.endereco.armazem === TSI_SAIDA))
  const soma = (lista: Alocacao[]) => lista.reduce((t, a) => t + a.bags, 0)
  const total = soma(itens)
  const encontrados = filtroAtivo ? itens.filter((a) => casaFiltro(a.lote)).length : 0

  const parte = (titulo: string, explica: string, acao: string, lista: Alocacao[]) => (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-stone-200 bg-stone-50 px-3 py-1.5 dark:border-stone-800 dark:bg-stone-900/60">
        <p className="text-xs font-semibold uppercase tracking-wide text-stone-600 dark:text-stone-300">
          {titulo}{' '}
          <span className="num-tabular font-bold normal-case text-stone-800 dark:text-stone-100">
            · {fmtBags(soma(lista))} bags em {inteiro(lista.length)} lote(s)
          </span>
        </p>
        <p className="text-xs text-stone-500 dark:text-stone-400">{explica}</p>
      </div>
      {lista.length === 0 ? (
        <p className="px-3 py-2 text-sm text-stone-400 dark:text-stone-500">Vazio.</p>
      ) : (
        <Tabela
          larguraFixa
          cabecalho={[
            // larguras fixas: Entrada e Saída são duas tabelas empilhadas e as
            // colunas precisam cair uma embaixo da outra (Tratamento leva o resto)
            { texto: 'Lote', className: 'w-56' },
            { texto: 'Cultivar', className: 'w-36' },
            'Tratamento',
            { texto: 'Emb.', className: 'w-24' },
            { texto: '#Bags', className: 'w-20 text-right' },
            { texto: '', className: 'w-72' },
          ]}
        >
          {lista.map((a) => {
            const casa = casaFiltro(a.lote)
            const apagada = filtroAtivo && !casa
            return (
              <tr
                key={a.endereco.id}
                className={`border-t border-stone-100 dark:border-stone-800/60 ${
                  apagada
                    ? 'opacity-40'
                    : filtroAtivo && casa
                      ? 'bg-green-100 dark:bg-green-950/50'
                      : ''
                }`}
              >
                <td className="px-2 py-1.5">
                  <span className="font-medium">{a.lote.lote}</span>
                  {a.lote.destinacao && (
                    <span className="ml-1.5"><Tag cor="perigo">{a.lote.destinacao}</Tag></span>
                  )}
                </td>
                <td className="px-2 py-1.5">{a.lote.cultivar}</td>
                <td className="truncate px-2 py-1.5" title={a.lote.tratamento}>{rotuloTratamento(a.lote.tratamento)}</td>
                <td className="px-2 py-1.5">{a.lote.embalagem}</td>
                <td className="num-tabular px-2 py-1.5 text-right font-semibold">{fmtBags(a.bags)}</td>
                <td className="px-2 py-1.5 text-right">
                  <span className="inline-flex flex-wrap justify-end gap-1.5">
                    {podeMover && <Botao onClick={() => onMover(a)}>{acao}</Botao>}
                    <Botao onClick={() => onDetalhes(a)} titulo="Ajustar, excluir, mandar pra carga…">
                      detalhes
                    </Botao>
                  </span>
                </td>
              </tr>
            )
          })}
        </Tabela>
      )}
    </div>
  )

  return (
    <div className="mt-6 overflow-hidden rounded-lg border border-stone-300 dark:border-stone-700">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-300 bg-stone-100 px-3 py-2 dark:border-stone-700 dark:bg-stone-800">
        <p className="text-sm font-bold tracking-wide">
          ARMAZÉM TSI
          <span className="ml-2 text-xs font-normal text-stone-500 dark:text-stone-400">
            sem bloco nem quadra — o sistema põe e tira sozinho
          </span>
        </p>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-600 dark:text-stone-300">
          <span className="num-tabular font-semibold">{fmtBags(total)} bags</span>
          <span>{inteiro(new Set(itens.map((a) => chaveDe(a.lote))).size)} lote(s)</span>
          {filtroAtivo && (
            <span className="font-medium text-green-700 dark:text-green-400">
              {inteiro(encontrados)} encontrado(s)
            </span>
          )}
        </p>
      </div>
      {itens.length === 0 ? (
        <p className="px-3 py-3 text-sm text-stone-500 dark:text-stone-400">
          Nada no TSI agora. A branca entra quando a Logística baixa o lote pra uma ordem; o
          produzido entra quando a produção aponta a quantidade.
        </p>
      ) : (
        <div className="divide-y divide-stone-200 dark:divide-stone-800">
          {parte(
            'Entrada · branca a tratar',
            'Baixada pra uma ordem e ainda não consumida — sobrou depois do apontamento? Devolva ao armazém.',
            'Devolver ao armazém',
            entrada,
          )}
          {parte(
            'Saída · produzido a endereçar',
            'Apontado pela produção — sai daqui na conferência da Logística ou pelo Endereçar.',
            'Endereçar',
            saida,
          )}
        </div>
      )}
    </div>
  )
}

function ModalMover({
  alocacao: a, onFechar, onMover,
}: {
  alocacao: Alocacao
  onFechar: () => void
  onMover: (bagsAMover: number | null, destino: { armazem: string; bloco: string; quadra: string }) => Promise<void>
}) {
  const [bags, setBags] = useState('')
  const [armazem, setArmazem] = useState(a.endereco.armazem)
  const [bloco, setBloco] = useState('')
  const [quadra, setQuadra] = useState('')
  const [salvando, setSalvando] = useState(false)

  const bagsNum = Number(bags) || 0
  const parcial = bags.trim() !== '' && bagsNum > 0
  const destino = normalizaEndereco({ armazem, bloco, quadra })
  const valido = destino != null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-lg rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">
          Mover — {a.lote.lote} · {rotuloTratamento(a.lote.tratamento)}
        </h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          De <b>{rotuloEndereco(a.endereco)}</b>
          {' '}({a.estimado ? '~' : ''}{inteiro(Math.round(a.bags))} bg aqui). Deixe a
          quantidade em branco pra mover TUDO deste endereço.
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <input
            type="number"
            min={1}
            value={bags}
            onChange={(e) => setBags(e.target.value)}
            placeholder="bags (vazio = tudo)"
            className={`${INPUT} w-40`}
          />
          <span className="text-sm text-stone-400">→</span>
          <div className="w-24" title="Armazém (A a E)">
            <SeletorArmazem valor={armazem} aoMudar={setArmazem} />
          </div>
          <div className="w-24" title="Bloco (1 a 44)">
            <SeletorBloco valor={bloco} aoMudar={setBloco} />
          </div>
          <div className="w-28">
            <SeletorQuadra valor={quadra} aoMudar={setQuadra} />
          </div>
        </div>

        {parcial && a.endereco.bags == null && (
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
            Este endereço não tem contagem própria — o destino ganha {inteiro(bagsNum)} bg e
            a origem continua sem contagem (o rateio ajusta o resto).
          </p>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="primario"
            disabled={salvando || !valido}
            onClick={async () => {
              setSalvando(true)
              try {
                if (!destino) return
                await onMover(parcial ? bagsNum : null, destino)
              } finally {
                setSalvando(false)
              }
            }}
          >
            {salvando ? 'movendo…' : parcial ? `Mover ${inteiro(bagsNum)} bags` : 'Mover tudo'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/** Endereços de uma combinação lote + tratamento: substituição total. */
function ModalEnderecos({
  lote, onFechar, onSalvar,
}: {
  lote: LoteMapaLinha
  onFechar: () => void
  onSalvar: (enderecos: { armazem: string; bloco: string; quadra: string; bags: number | null }[]) => Promise<void>
}) {
  // endereço do TSI (21/10/2026) não se edita aqui — fica como está e volta
  // junto no Salvar; sai pelo Mover ou pela conferência
  const doTsi = lote.lote_enderecos.filter((e) => ehArmazemTsi(e.armazem))
  const doGalpao = lote.lote_enderecos.filter((e) => !ehArmazemTsi(e.armazem))
  const [linhas, setLinhas] = useState<{ armazem: string; bloco: string; quadra: string; bags: string }[]>(
    doGalpao.length > 0
      ? doGalpao.map((e) => ({
          armazem: e.armazem, bloco: e.bloco, quadra: e.quadra, bags: e.bags != null ? String(e.bags) : '',
        }))
      : [{ armazem: '', bloco: '', quadra: '', bags: '' }],
  )
  const [salvando, setSalvando] = useState(false)

  // linha em branco é ignorada; linha começada e fora da regra trava o Salvar
  // — salvar sem ela apagaria o endereço que o operador achou que gravou
  const preenchida = (l: (typeof linhas)[number]) =>
    !!(l.armazem.trim() || l.bloco.trim() || l.quadra.trim())
  const validas = linhas.filter((l) => normalizaEndereco(l) != null)
  const incompleta = linhas.find((l) => preenchida(l) && normalizaEndereco(l) == null)

  const atualizar = (i: number, campo: keyof (typeof linhas)[number], valor: string) =>
    setLinhas((ls) => ls.map((l, idx) => (idx === i ? { ...l, [campo]: valor } : l)))

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-lg bg-white p-5 dark:bg-stone-900">
        <h3 className="text-base font-semibold">
          Endereçar — {lote.lote} · {lote.cultivar} · {rotuloTratamento(lote.tratamento)}
        </h3>
        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
          {inteiro(lote.bags)} bags no mapa. Armazém A a E, bloco 1 a 44, quadra 1 a 20 — a
          quadra 1 é a da parede; quanto maior a quadra, mais fácil o acesso. Bags por
          endereço é opcional. Pode dividir em mais de um endereço.
        </p>

        {doTsi.length > 0 && (
          <p className="mt-3 rounded-md bg-stone-100 px-3 py-2 text-xs text-stone-600 dark:bg-stone-800 dark:text-stone-300">
            No TSI:{' '}
            {doTsi.map((e) => `${rotuloArmazem(e.armazem)} ${e.bags != null ? fmtBags(e.bags) : '?'} bg`).join(' · ')}
            {' '}— fica como está (sai pelo Mover ou pela conferência da Logística).
          </p>
        )}

        <div className="mt-4 space-y-2">
          {linhas.map((l, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <div className="w-24" title="Armazém (A a E)">
                <SeletorArmazem valor={l.armazem} aoMudar={(v) => atualizar(i, 'armazem', v)} />
              </div>
              <div className="w-24" title="Bloco (1 a 44)">
                <SeletorBloco valor={l.bloco} aoMudar={(v) => atualizar(i, 'bloco', v)} />
              </div>
              <div className="w-28">
                <SeletorQuadra valor={l.quadra} aoMudar={(v) => atualizar(i, 'quadra', v)} />
              </div>
              <input type="number" min={1} value={l.bags} onChange={(e) => atualizar(i, 'bags', e.target.value)} placeholder="bags (opc.)" className={`${INPUT} w-28`} />
              {linhas.length > 1 && (
                <button
                  type="button"
                  onClick={() => setLinhas((ls) => ls.filter((_, idx) => idx !== i))}
                  title="Remover"
                  className="px-1 text-lg leading-none text-stone-400 hover:text-red-600"
                >
                  ×
                </button>
              )}
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={() => setLinhas((ls) => [...ls, { armazem: ls[0]?.armazem ?? '', bloco: '', quadra: '', bags: '' }])}
          className="mt-2 text-sm text-green-800 underline dark:text-green-400"
        >
          + adicionar endereço
        </button>
        {incompleta && (
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
            Endereço incompleto: {problemaEndereco(incompleta)} — complete ou remova a linha.
          </p>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <Botao onClick={onFechar}>Cancelar</Botao>
          <Botao
            variante="primario"
            disabled={salvando || validas.length === 0 || !!incompleta}
            onClick={async () => {
              setSalvando(true)
              try {
                await onSalvar([
                  ...validas.map((l) => ({
                    ...normalizaEndereco(l)!,
                    bags: Number(l.bags) > 0 ? Number(l.bags) : null,
                  })),
                  ...doTsi.map((e) => ({ armazem: e.armazem, bloco: e.bloco, quadra: e.quadra, bags: e.bags })),
                ])
              } finally {
                setSalvando(false)
              }
            }}
          >
            {salvando ? 'salvando…' : 'Salvar endereços'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/**
 * 1ª etapa — MONTAGEM da carga, com o próprio Salvar (pedido do Arion,
 * 29/08/2026): cabeçalho + cada produto (cultivar, tratamento e quantidade
 * obrigatórios), SEM lote nenhum. Salvar grava a carga "aguardando lotear";
 * os lotes são a 2ª etapa (LotearCarga), aberta pelo botão Lotear da lista.
 * Ao editar, os lotes já loteados são carregados invisíveis e preservados.
 */
function MontagemCarga({
  lotes, usuarioId, rascunho, cargaEditando, onSalva,
}: {
  lotes: LoteMapaLinha[]
  usuarioId: string
  rascunho: Rascunho<CargaForm>
  /** A carga de editandoId como está HOJE no banco — null se sumiu. */
  cargaEditando: CargaMontadaLinha | null
  onSalva: (msg: string) => void
}) {
  const { numero, placa, cliente, tara, veiculo, produtos, editandoId } = rascunho.valor
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const definir = rascunho.definir
  const veiculoSel = veiculoDe(veiculo)
  // edição virou inválida por baixo (carga excluída/carregada em outro
  // tablet): salvar regravaria itens de carga já debitada — trava tudo
  const edicaoInvalida =
    !!editandoId &&
    (!cargaEditando || !!cargaEditando.carregada_em || !!cargaEditando.finalizada_em)

  const cultivares = useMemo(() => [...new Set(lotes.map((l) => l.cultivar))].sort(), [lotes])

  const mudarProduto = (chave: string, patch: Partial<ProdutoCargaForm>) =>
    definir({ produtos: produtos.map((p) => (p.chave === chave ? { ...p, ...patch } : p)) })
  const removerProduto = (chave: string) =>
    definir({ produtos: produtos.filter((p) => p.chave !== chave) })

  // produtos com cultivar + tratamento definidos — os que contam pra salvar
  const completos = produtos.filter((p) => p.cultivar && p.tratamento)
  // meio-preenchido não pode ser descartado em silêncio: bloqueia o salvar
  const incompletos = produtos.filter((p) => !p.cultivar || !p.tratamento)
  // quantidade é OBRIGATÓRIA no produto (pedido do Arion, 29/08/2026)
  const semQuantidade = completos.filter((p) => !(Number(p.bags) > 0))
  const duplicados = completos.filter((p, idx) =>
    completos.some(
      (o, oidx) => oidx < idx && o.cultivar === p.cultivar && o.tratamento === p.tratamento,
    ),
  )
  const totalPedido = completos.reduce((s, p) => s + (Number(p.bags) || 0), 0)
  const bloqueado =
    duplicados.length > 0 || incompletos.length > 0 || semQuantidade.length > 0 || edicaoInvalida

  async function salvar() {
    if (!numero.trim() || completos.length === 0 || bloqueado) return
    setSalvando(true)
    setErro(null)
    // EDIÇÃO preserva os itens ATUAIS do banco (não a foto congelada no
    // rascunho): sem isso, um loteamento feito depois de abrir o Editar era
    // revertido em silêncio no salvar (varredura de 30/08/2026). Produto
    // que trocou de combinação perde os lotes de propósito.
    const itensAtuaisDe = (p: ProdutoCargaForm) => {
      const salvo = cargaEditando?.carga_montada_produtos.find(
        (x) => x.cultivar === p.cultivar && x.tratamento === p.tratamento,
      )
      return (salvo?.carga_montada_itens ?? []).map((i) => ({
        lote_id: i.lote_id,
        bags: i.bags,
        peso_kg: i.peso_kg,
        destinacao: i.destinacao,
      }))
    }
    const produtosGravar = completos.map((p) => {
      const itens = editandoId ? itensAtuaisDe(p) : []
      return {
        cultivar: p.cultivar,
        tratamento: p.tratamento,
        bags_solicitados: Number(p.bags) || 0,
        itens,
      }
    })
    const totalPesoKg = produtosGravar.reduce(
      (s, p) => s + p.itens.reduce((si, i) => si + i.peso_kg, 0),
      0,
    )
    const carga = {
      numero: numero.trim(),
      peso_total_kg: Math.round(totalPesoKg * 100) / 100,
      placa: placa.trim() ? placa.trim().toUpperCase() : null,
      cliente: cliente.trim() || null,
      tara_kg: Number(tara) > 0 ? Number(tara) : null,
      veiculo: veiculo || null,
    }
    try {
      if (editandoId) await m.atualizarCargaMontada(editandoId, carga, produtosGravar)
      else await m.criarCargaMontada(carga, produtosGravar, usuarioId)
      const pendentes = produtosGravar.filter((x) => x.itens.length === 0).length
      const texto = editandoId
        ? `Carga ${carga.numero} atualizada.`
        : pendentes > 0
          ? `Carga ${carga.numero} gravada — aguardando lotear.`
          : `Carga ${carga.numero} gravada.`
      rascunho.limpar()
      onSalva(texto)
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    } finally {
      setSalvando(false)
    }
  }

  return (
    <Cartao titulo="Montagem de carga" className="mb-5">
      {erro && <Erro>{erro}</Erro>}
      {editandoId && (
        <div className="mb-3">
          <Aviso gravidade="alerta">
            Editando a carga <b>{numero}</b> — salvar SUBSTITUI a carga salva.{' '}
            <button type="button" onClick={() => rascunho.limpar()} className="underline">
              cancelar edição
            </button>
          </Aviso>
        </div>
      )}
      {/* etapa 1: o cabeçalho da ordem de carregamento */}
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={numero}
          onChange={(e) => definir({ numero: e.target.value })}
          placeholder="nº da ordem de carregamento"
          className={`${INPUT} w-56`}
        />
        <input
          value={placa}
          onChange={(e) => definir({ placa: e.target.value })}
          placeholder="placa do veículo (opc.)"
          className={`${INPUT} w-44`}
        />
        <input
          value={cliente}
          onChange={(e) => definir({ cliente: e.target.value })}
          placeholder="cliente (opc.)"
          className={`${INPUT} w-56`}
        />
        <input
          type="number"
          min={0}
          value={tara}
          onChange={(e) => definir({ tara: e.target.value })}
          placeholder="tara do veículo (kg, opc.)"
          className={`${INPUT} w-48`}
        />
        <select
          value={veiculo}
          onChange={(e) => definir({ veiculo: e.target.value })}
          className={INPUT}
        >
          <option value="">veículo (pro croqui)…</option>
          {VEICULOS_CARGA.map((v) => (
            <option key={v.id} value={v.id}>{v.nome} — {v.capacidadeBags} bg</option>
          ))}
        </select>
      </div>

      {/* a carga inteira — todos os produtos, nenhum lote nesta etapa */}
      <p className="mt-4 mb-1 text-xs font-semibold uppercase tracking-wide text-stone-500">
        Produtos da carga ({completos.length})
      </p>
      {produtos.length === 0 && (
        <p className="mb-1 text-sm text-stone-500 dark:text-stone-400">
          Monte a carga — cultivar, tratamento e quantidade de cada produto — e salve.
          A carga fica <b>aguardando lotear</b>; os lotes são escolhidos depois, pelo
          botão Lotear da lista de cargas.
        </p>
      )}
      <div className="space-y-2">
        {produtos.map((p) => (
          <ProdutoLinha
            key={p.chave}
            produto={p}
            lotes={lotes}
            cultivares={cultivares}
            duplicado={duplicados.includes(p)}
            onMudar={(patch) => mudarProduto(p.chave, patch)}
            onRemover={() => removerProduto(p.chave)}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={() => definir({ produtos: [...produtos, produtoVazio()] })}
        className="mt-2 text-sm text-green-800 underline dark:text-green-400"
      >
        + adicionar produto
      </button>

      {duplicados.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="bloqueio">
            Produto repetido na carga:{' '}
            {duplicados.map((p) => `${p.cultivar} · ${rotuloTratamento(p.tratamento)}`).join(' · ')}
            {' '}— junte as quantidades numa linha só.
          </Aviso>
        </div>
      )}
      {produtos.length > 0 && incompletos.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="alerta">
            {incompletos.length} produto(s) sem cultivar ou tratamento — complete ou
            remova (×) antes de salvar.
          </Aviso>
        </div>
      )}
      {semQuantidade.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="alerta">
            A quantidade de bags é obrigatória — falta em:{' '}
            {semQuantidade
              .map((p) => `${p.cultivar} · ${rotuloTratamento(p.tratamento)}`)
              .join(' · ')}
          </Aviso>
        </div>
      )}
      {edicaoInvalida && (
        <div className="mt-3">
          <Aviso gravidade="bloqueio">
            A carga em edição foi {cargaEditando ? 'marcada como carregada/finalizada' : 'excluída'}{' '}
            por outro usuário — salvar aqui corromperia o saldo do mapa.{' '}
            <button type="button" onClick={() => rascunho.limpar()} className="underline">
              cancelar edição
            </button>
          </Aviso>
        </div>
      )}
      {veiculoSel && totalPedido > veiculoSel.capacidadeBags && (
        <div className="mt-3">
          <Aviso gravidade="alerta">
            A carga pede <b>{inteiro(totalPedido)} bags</b> — acima da capacidade do{' '}
            {veiculoSel.nome} ({veiculoSel.capacidadeBags} bg). Aviso apenas; não bloqueia.
          </Aviso>
        </div>
      )}

      {produtos.length > 0 && (
        <div className="mt-4">
          <p className="text-sm font-medium text-stone-600 dark:text-stone-300">
            Total pedido: <b>{inteiro(totalPedido)} bags</b>
          </p>
          <div className="mt-3 flex gap-2">
            <Botao
              variante="primario"
              disabled={salvando || !numero.trim() || completos.length === 0 || bloqueado}
              onClick={salvar}
            >
              {salvando ? 'gravando…' : editandoId ? 'Salvar alterações' : 'Salvar carga'}
            </Botao>
            <Botao onClick={() => rascunho.limpar()}>Limpar</Botao>
          </div>
        </div>
      )}
    </Cartao>
  )
}

/**
 * 2ª etapa — LOTEAR uma carga já salva, com o próprio Salvar (29/08/2026):
 * escolhe os lotes produto a produto e grava. Sobrou produto sem lote, a
 * carga continua "aguardando lotear" e o botão Lotear permanece na lista.
 */
function LotearCarga({
  carga, lotes, alocacoes, comprometidos, consumoOrdens, rascunho, onFechar, onSalva,
}: {
  carga: CargaMontadaLinha
  lotes: LoteMapaLinha[]
  alocacoes: Alocacao[]
  comprometidos: LoteComprometido[]
  consumoOrdens: ConsumoOrdens[]
  rascunho: Rascunho<LotearForm>
  onFechar: () => void
  onSalva: (msg: string) => void
}) {
  const { produtos } = rascunho.valor
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  // acordeão: só a lista de UM produto aberta por vez — 10 produtos com as
  // listas todas abertas viravam rolagem sem fim (pedido do Arion, 29/08/2026)
  const [aberto, setAberto] = useState<string | null>(
    produtos.length === 1 ? produtos[0].chave : null,
  )

  const mudarProduto = (chave: string, patch: Partial<ProdutoCargaForm>) =>
    rascunho.definir({
      produtos: produtos.map((p) => (p.chave === chave ? { ...p, ...patch } : p)),
    })

  const loteDe = (p: ProdutoCargaForm, loteId: string) =>
    lotes.find((l) => l.lote === loteId && l.tratamento === p.tratamento)
  const selecionadosDe = (p: ProdutoCargaForm) =>
    p.itens
      .map((i) => ({ ...i, lote: loteDe(p, i.loteId) }))
      .filter((i): i is ItemCargaForm & { lote: LoteMapaLinha } => i.lote != null)

  /** Bags do lote já tomados por OUTRAS cargas salvas — o saldo não pode ser loteado 2×. */
  const usadoFora = (tratamento: string, loteId: string) =>
    comprometidos
      .filter(
        (x) => x.carga_id !== carga.id && x.tratamento === tratamento && x.lote_id === loteId,
      )
      .reduce((s, x) => s + x.bags, 0)

  /**
   * Saldo real do lote: o do SAP menos outras cargas E menos as ordens de
   * produção abertas (só semente branca — ordem consome lote SEM TSI; o
   * peso da ordem vira bags DO LOTE dividindo pelo peso do bag dele).
   */
  const saldoDe = (p: ProdutoCargaForm, l: LoteMapaLinha) => {
    const emCargas = usadoFora(p.tratamento, l.lote)
    const emOrdens =
      p.tratamento === SEM_TSI && l.peso_bag_kg > 0
        ? (consumoOrdens.find((x) => x.lote_id === l.lote)?.peso_kg ?? 0) / l.peso_bag_kg
        : 0
    return {
      emCargas,
      emOrdens,
      disponivel: Math.max(0, l.bags - emCargas - emOrdens),
    }
  }

  const todosSelecionados = produtos.flatMap((p) =>
    selecionadosDe(p).map((i) => ({ ...i, disponivel: saldoDe(p, i.lote).disponivel })),
  )
  // bags vazio/0 derrubaria o check (bags > 0) do banco — travar antes
  const itensInvalidos = todosSelecionados.filter((i) => !(Number(i.bags) > 0))
  // mais do que o saldo menos o que já está em outras cargas: travado
  const excedidos = todosSelecionados.filter((i) => Number(i.bags) > i.disponivel)
  const semQuantidade = produtos.filter((p) => !(Number(p.bags) > 0))
  // não se loteia MAIS que o pedido do produto (regra do Arion, 30/08/2026)
  const pedidoExcedido = produtos
    .map((p) => ({
      p,
      soma: selecionadosDe(p).reduce((s, i) => s + (Number(i.bags) || 0), 0),
      pedido: Number(p.bags) || 0,
    }))
    .filter((x) => x.pedido > 0 && x.soma > x.pedido)
  const comDestinacao = todosSelecionados.filter((i) => i.lote.destinacao)
  // lote suspeito: o último inventário aplicado não o encontrou no físico
  const naoEncontradosSel = todosSelecionados.filter(
    (i) => i.lote.nao_encontrado_inventario_em,
  )
  const foraDoMapa = produtos.flatMap((p) =>
    p.itens
      .filter((i) => !loteDe(p, i.loteId))
      .map((i) => ({ chaveProduto: p.chave, loteId: i.loteId })),
  )
  const totalBags = todosSelecionados.reduce((s, i) => s + (Number(i.bags) || 0), 0)
  const totalPesoKg = todosSelecionados.reduce(
    (s, i) => s + (Number(i.bags) || 0) * i.lote.peso_bag_kg,
    0,
  )
  const bloqueado =
    itensInvalidos.length > 0 ||
    semQuantidade.length > 0 ||
    excedidos.length > 0 ||
    pedidoExcedido.length > 0 ||
    // lote fora do mapa seria DROPADO em silêncio no salvar — trava até
    // o usuário remover o item de propósito (varredura de 30/08/2026)
    foraDoMapa.length > 0

  async function salvar() {
    if (bloqueado) return
    setSalvando(true)
    setErro(null)
    const produtosGravar = produtos.map((p) => {
      const sel = selecionadosDe(p)
      return {
        cultivar: p.cultivar,
        tratamento: p.tratamento,
        bags_solicitados: Number(p.bags) || 0,
        itens: sel.map((i) => ({
          lote_id: i.loteId,
          bags: Number(i.bags) || 0,
          peso_kg: Math.round((Number(i.bags) || 0) * i.lote.peso_bag_kg * 100) / 100,
          destinacao: i.lote.destinacao,
        })),
      }
    })
    try {
      await m.atualizarCargaMontada(
        carga.id,
        {
          numero: carga.numero,
          peso_total_kg: Math.round(totalPesoKg * 100) / 100,
          placa: carga.placa,
          cliente: carga.cliente,
          tara_kg: carga.tara_kg,
          veiculo: carga.veiculo,
        },
        produtosGravar,
      )
      const pendentes = produtosGravar.filter((x) => x.itens.length === 0).length
      rascunho.limpar()
      onSalva(
        pendentes > 0
          ? `Carga ${carga.numero} salva — ${pendentes} produto(s) ainda sem lote.`
          : `Carga ${carga.numero} loteada.`,
      )
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e))
    } finally {
      setSalvando(false)
    }
  }

  return (
    <div className="rounded-lg border-2 border-green-700/40 bg-white p-4 dark:border-green-500/30 dark:bg-stone-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">Lotear carga {carga.numero}</h3>
        <Botao onClick={onFechar}>Fechar sem salvar</Botao>
      </div>
      <p className="mt-1 mb-3 text-sm text-stone-500 dark:text-stone-400">
        {[carga.placa, carga.cliente].filter(Boolean).join(' · ') || 'sem placa/cliente'} ·
        escolha os lotes de cada produto e salve — produto pode ficar pra depois (a carga
        continua aguardando lotear).
      </p>

      {erro && <Erro>{erro}</Erro>}

      <div className="space-y-3">
        {produtos.map((p) => (
          <ProdutoLotes
            key={p.chave}
            produto={p}
            lotes={lotes}
            alocacoes={alocacoes}
            selecionados={selecionadosDe(p)}
            saldoDe={(l) => saldoDe(p, l)}
            aberto={aberto === p.chave}
            onAlternar={() => setAberto((a) => (a === p.chave ? null : p.chave))}
            onMudar={(patch) => mudarProduto(p.chave, patch)}
          />
        ))}
      </div>

      {semQuantidade.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="alerta">
            A quantidade pedida é obrigatória — falta em:{' '}
            {semQuantidade
              .map((p) => `${p.cultivar} · ${rotuloTratamento(p.tratamento)}`)
              .join(' · ')}
          </Aviso>
        </div>
      )}
      {excedidos.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="bloqueio">
            Mais bags que o disponível do lote (o saldo desconta o que JÁ está em outras
            cargas):{' '}
            {excedidos
              .map((i) => `${i.loteId} (${inteiro(Number(i.bags))} > ${inteiro(i.disponivel)} disp.)`)
              .join(' · ')}
          </Aviso>
        </div>
      )}
      {pedidoExcedido.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="bloqueio">
            Mais bags que o PEDIDO do produto:{' '}
            {pedidoExcedido
              .map(
                (x) =>
                  `${x.p.cultivar} · ${rotuloTratamento(x.p.tratamento)} (${inteiro(x.soma)} > ${inteiro(x.pedido)})`,
              )
              .join(' · ')}
            {' '}— ajuste as quantidades pra salvar.
          </Aviso>
        </div>
      )}
      {comDestinacao.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="bloqueio">
            <b>Atenção:</b> lote(s) com DESTINAÇÃO no SAP selecionado(s):{' '}
            {comDestinacao.map((i) => `${i.loteId} → ${i.lote.destinacao}`).join(' · ')}
          </Aviso>
        </div>
      )}
      {naoEncontradosSel.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="alerta">
            <b>Lote(s) que o inventário NÃO ENCONTROU no físico:</b>{' '}
            {[...new Set(naoEncontradosSel.map((i) => i.loteId))].join(' · ')} — confirme no
            galpão antes de mandar o caminhão atrás.
          </Aviso>
        </div>
      )}
      {foraDoMapa.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="bloqueio">
            Lote(s) que saíram do saldo do SAP — o salvar está travado pra nada sumir em
            silêncio. Remova de propósito:{' '}
            {foraDoMapa.map((f) => (
              <button
                key={`${f.chaveProduto}-${f.loteId}`}
                type="button"
                onClick={() => {
                  const p = produtos.find((x) => x.chave === f.chaveProduto)
                  if (p) {
                    mudarProduto(p.chave, {
                      itens: p.itens.filter((i) => i.loteId !== f.loteId),
                    })
                  }
                }}
                className="mr-2 underline"
              >
                remover {f.loteId}
              </button>
            ))}
          </Aviso>
        </div>
      )}
      {itensInvalidos.length > 0 && (
        <div className="mt-3">
          <Aviso gravidade="alerta">
            Lote(s) com bags em branco ou zero:{' '}
            {itensInvalidos.map((i) => i.loteId).join(' · ')} — informe a quantidade ou
            remova o lote.
          </Aviso>
        </div>
      )}

      <div className="mt-4">
        <p className="text-sm font-medium text-stone-600 dark:text-stone-300">
          Total da carga: <b>{inteiro(totalBags)} bags</b> ·{' '}
          <b>{inteiro(totalPesoKg)} kg</b> ({n(totalPesoKg / 1000, 1)} t)
        </p>
        <div className="mt-3 flex gap-2">
          <Botao variante="primario" disabled={salvando || bloqueado} onClick={salvar}>
            {salvando ? 'gravando…' : 'Salvar lotes'}
          </Botao>
        </div>
      </div>
    </div>
  )
}

/**
 * 1ª etapa — uma LINHA de produto: cultivar + tratamento + quantidade,
 * todos obrigatórios. Nenhum lote aqui: a carga inteira é montada antes, e
 * os lotes vêm todos juntos na 2ª etapa (pedido do Arion, 29/08/2026).
 */
function ProdutoLinha({
  produto: p, lotes, cultivares, duplicado, onMudar, onRemover,
}: {
  produto: ProdutoCargaForm
  lotes: LoteMapaLinha[]
  cultivares: string[]
  duplicado: boolean
  onMudar: (patch: Partial<ProdutoCargaForm>) => void
  onRemover: () => void
}) {
  const tratamentosDoCultivar = useMemo(
    () =>
      [...new Set(
        lotes
          .filter((l) => !p.cultivar || l.cultivar === p.cultivar)
          .map((l) => l.tratamento)
          .filter((t) => t !== SEM_TSI && !ehPreLote(t)),
      )].sort(),
    [lotes, p.cultivar],
  )

  return (
    <div
      className={`flex flex-wrap items-center gap-2 rounded-lg border p-2.5 ${duplicado ? 'border-red-400 dark:border-red-700' : 'border-stone-200 dark:border-stone-700'}`}
    >
      {/* trocar cultivar/tratamento descarta os lotes já escolhidos na 2ª etapa */}
      <select
        value={p.cultivar}
        onChange={(e) => onMudar({ cultivar: e.target.value, tratamento: '', itens: [] })}
        className={INPUT}
      >
        <option value="">cultivar…</option>
        {cultivares.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
      <select
        value={p.tratamento}
        onChange={(e) => onMudar({ tratamento: e.target.value, itens: [] })}
        className={INPUT}
      >
        <option value="">tratamento…</option>
        <option value={SEM_TSI}>SEM TSI (branca)</option>
        {tratamentosDoCultivar.map((t) => <option key={t} value={t}>{t}</option>)}
      </select>
      <input
        type="number"
        min={1}
        value={p.bags}
        onChange={(e) => onMudar({ bags: e.target.value })}
        placeholder="bags *"
        className={`${INPUT} w-24 ${
          p.cultivar && p.tratamento && !(Number(p.bags) > 0)
            ? 'border-red-400 dark:border-red-700'
            : ''
        }`}
      />
      {p.itens.length > 0 && (
        <span className="text-xs text-stone-500 dark:text-stone-400">
          {p.itens.length} lote(s) escolhido(s)
        </span>
      )}
      <button
        type="button"
        onClick={onRemover}
        title="Remover produto"
        className="ml-auto px-1 text-lg leading-none text-stone-400 hover:text-red-600"
      >
        ×
      </button>
    </div>
  )
}

/**
 * 2ª etapa — os lotes de UM produto, RECOLHIDO por padrão (acordeão): com
 * vários produtos, as listas todas abertas viravam rolagem sem fim. Os
 * candidatos saem ordenados pelo que tem MENOS material na frente do box
 * (menos remoção pra alcançar), com a classe do lote e o saldo já
 * descontando o que outras cargas tomaram (29/08/2026).
 */
function ProdutoLotes({
  produto: p, lotes, alocacoes, selecionados, saldoDe, aberto, onAlternar, onMudar,
}: {
  produto: ProdutoCargaForm
  lotes: LoteMapaLinha[]
  alocacoes: Alocacao[]
  selecionados: (ItemCargaForm & { lote: LoteMapaLinha })[]
  saldoDe: (l: LoteMapaLinha) => { disponivel: number; emCargas: number; emOrdens: number }
  aberto: boolean
  onAlternar: () => void
  onMudar: (patch: Partial<ProdutoCargaForm>) => void
}) {
  const [buscaLote, setBuscaLote] = useState('')

  const candidatos = useMemo(() => {
    if (!p.cultivar || !p.tratamento) return []
    return lotes
      .filter((l) => l.cultivar === p.cultivar && l.tratamento === p.tratamento && l.bags > 0)
      .map((l) => ({
        lote: l,
        frente: bagsNaFrenteDe(l, alocacoes),
        ...saldoDe(l),
      }))
      .sort((a, b) => {
        // esgotado (cargas + ordens) vai pro fim; depois, menos material na
        // frente primeiro; sem endereço numérico não ranqueia (fim)
        if (a.disponivel > 0 !== b.disponivel > 0) return a.disponivel > 0 ? -1 : 1
        if ((a.frente == null) !== (b.frente == null)) return a.frente == null ? 1 : -1
        if (a.frente != null && b.frente != null && a.frente !== b.frente) {
          return a.frente - b.frente
        }
        return maiorQuadra(b.lote) - maiorQuadra(a.lote)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotes, alocacoes, p.cultivar, p.tratamento, selecionados.length])

  const filtrados = useMemo(() => {
    const b = buscaLote.trim().toLowerCase()
    if (!b) return candidatos
    return candidatos.filter(
      (c) =>
        c.lote.lote.toLowerCase().includes(b) ||
        enderecoDe(c.lote).toLowerCase().includes(b) ||
        (c.lote.classificacao ?? '').toLowerCase().includes(b),
    )
  }, [candidatos, buscaLote])

  const solicitados = Number(p.bags) || 0
  const bagsDoProduto = selecionados.reduce((s, i) => s + (Number(i.bags) || 0), 0)
  const pesoDoProduto = selecionados.reduce(
    (s, i) => s + (Number(i.bags) || 0) * i.lote.peso_bag_kg,
    0,
  )
  const completo = solicitados > 0 && bagsDoProduto >= solicitados
  const excedeu = solicitados > 0 && bagsDoProduto > solicitados

  const adicionar = (l: LoteMapaLinha, disponivel: number) => {
    if (p.itens.some((i) => i.loteId === l.lote) || disponivel <= 0) return
    // nunca além do PEDIDO: pedido completo não recebe mais lote (30/08/2026)
    const restante = Math.max(0, solicitados - bagsDoProduto)
    if (restante <= 0) return
    // piso inteiro: saldo fracionário (consumo de ordens MEIOBAG) sugeria
    // 9,53 bags — a folha mandaria buscar bag que não existe (varredura)
    const sugestao = Math.floor(Math.min(restante, disponivel))
    if (sugestao <= 0) return
    onMudar({ itens: [...p.itens, { loteId: l.lote, bags: String(sugestao) }] })
  }
  const atualizarBags = (loteId: string, v: string) =>
    onMudar({ itens: p.itens.map((i) => (i.loteId === loteId ? { ...i, bags: v } : i)) })
  const remover = (loteId: string) =>
    onMudar({ itens: p.itens.filter((i) => i.loteId !== loteId) })

  return (
    <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-700">
      {/* cabeçalho sempre visível; a lista abre pelo botão (acordeão) */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="text-sm font-semibold">
          {p.cultivar} · {rotuloTratamento(p.tratamento)}
        </p>
        <label className="flex items-center gap-1.5 text-xs text-stone-500 dark:text-stone-400">
          pedido
          <input
            type="number"
            min={1}
            value={p.bags}
            onChange={(e) => onMudar({ bags: e.target.value })}
            className={`${INPUT} w-20 py-1 ${!(Number(p.bags) > 0) ? 'border-red-400 dark:border-red-700' : ''}`}
          />
          bg
        </label>
        <span
          className={`text-sm ${
            excedeu
              ? 'font-medium text-red-700 dark:text-red-400'
              : completo
                ? 'font-medium text-green-700 dark:text-green-400'
                : 'text-stone-500 dark:text-stone-400'
          }`}
        >
          {excedeu ? '⚠ ' : completo ? '✓ ' : ''}
          {inteiro(bagsDoProduto)}
          {solicitados > 0 ? ` de ${inteiro(solicitados)}` : ''} bg em lotes ·{' '}
          {inteiro(pesoDoProduto)} kg
        </span>
        <div className="ml-auto">
          <Botao variante={aberto || completo ? 'normal' : 'primario'} onClick={onAlternar}>
            {aberto ? 'Fechar lotes' : selecionados.length > 0 ? 'Ajustar lotes' : 'Escolher lotes'}
          </Botao>
        </div>
      </div>

      {/* recolhido: só o resumo do que já foi escolhido */}
      {!aberto && selecionados.length > 0 && (
        <p className="mt-2 text-xs text-stone-500 dark:text-stone-400">
          {selecionados
            .map((i) => `${i.loteId} (${inteiro(Number(i.bags) || 0)} bg)`)
            .join(' · ')}
        </p>
      )}

      {aberto && (
        <>
          <div className="mt-3 mb-1 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-stone-500">
              Lotes disponíveis ({filtrados.length}
              {buscaLote.trim() ? ` de ${candidatos.length}` : ''}) — menos material na
              frente primeiro
            </p>
            <input
              value={buscaLote}
              onChange={(e) => setBuscaLote(e.target.value)}
              placeholder="buscar lote, endereço ou classe…"
              className={`${INPUT} w-64 py-1.5`}
            />
          </div>
          {candidatos.length === 0 ? (
            <Vazio>Nenhum lote de {p.cultivar} · {rotuloTratamento(p.tratamento)} no mapa.</Vazio>
          ) : filtrados.length === 0 ? (
            <p className="rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-500 dark:border-stone-700 dark:text-stone-400">
              Nenhum lote casa com “{buscaLote.trim()}”.
            </p>
          ) : (
            <div className="max-h-72 overflow-y-auto rounded-lg border border-stone-200 dark:border-stone-700">
              {filtrados.map((c) => {
                const l = c.lote
                const jaSelecionado = p.itens.some((i) => i.loteId === l.lote)
                const esgotado = c.disponivel <= 0
                const pedidoCompleto = completo && !jaSelecionado
                const detalhes = [
                  c.emCargas > 0 ? `${inteiro(c.emCargas)} em outras cargas` : null,
                  c.emOrdens > 0 ? `${inteiro(c.emOrdens)} em ordens de produção` : null,
                ].filter(Boolean)
                return (
                  <button
                    key={chaveDe(l)}
                    type="button"
                    disabled={jaSelecionado || esgotado || pedidoCompleto}
                    onClick={() => adicionar(l, c.disponivel)}
                    className={`flex w-full items-center justify-between gap-2 border-b border-stone-100 px-3 py-1.5 text-left text-xs last:border-b-0 dark:border-stone-800/60 ${
                      jaSelecionado || esgotado || pedidoCompleto
                        ? 'opacity-40'
                        : l.destinacao
                          ? 'bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/50'
                          : 'hover:bg-stone-100 dark:hover:bg-stone-800'
                    }`}
                  >
                    <span className="min-w-0">
                      <span className="font-medium">{l.lote}</span> ·{' '}
                      <b>{inteiro(c.disponivel)} bg disp.</b>
                      {detalhes.length > 0 && (
                        <span className="text-stone-500"> ({detalhes.join(' · ')})</span>
                      )}
                      {l.classificacao && (
                        <span className="ml-1.5">
                          <Tag cor="neutro">{l.classificacao}</Tag>
                        </span>
                      )}
                      <span className="block text-[10px] text-stone-500 dark:text-stone-400">
                        {enderecoDe(l) || 'sem endereço'}
                        {c.frente != null &&
                          ` · ${c.frente === 0 ? 'nada na frente' : `~${inteiro(c.frente)} bg na frente`}`}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {l.destinacao
                        ? <Tag cor="perigo">{l.destinacao}</Tag>
                        : <Tag cor="ok">livre</Tag>}
                      <span className={jaSelecionado || esgotado || pedidoCompleto ? 'text-stone-400' : 'font-medium text-green-800 dark:text-green-400'}>
                        {jaSelecionado
                          ? 'na carga'
                          : esgotado
                            ? 'esgotado'
                            : pedidoCompleto
                              ? 'pedido completo'
                              : '+ adicionar'}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          {selecionados.length > 0 && (
            <div className="mt-3">
              <Tabela cabecalho={['Lote', 'Classe', 'Endereço', '#Bags', '#Peso (kg)', 'Destinação', '']}>
                {selecionados.map((i) => {
                  const { disponivel } = saldoDe(i.lote)
                  const excede = Number(i.bags) > disponivel
                  return (
                    <tr key={i.loteId} className="border-t border-stone-100 dark:border-stone-800/60">
                      <td className="px-2 py-1.5 font-medium">{i.loteId}</td>
                      <td className="px-2 py-1.5 text-xs text-stone-500">
                        {i.lote.classificacao || '—'}
                      </td>
                      <td className="px-2 py-1.5 text-xs text-stone-500">
                        {enderecoDe(i.lote) || '—'}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        <input
                          type="number"
                          min={1}
                          max={disponivel}
                          value={i.bags}
                          onChange={(e) => atualizarBags(i.loteId, e.target.value)}
                          className={`${INPUT} w-20 py-1 text-right ${excede ? 'border-red-400 dark:border-red-700' : ''}`}
                        />
                        <span className="block text-[10px] text-stone-400">
                          de {inteiro(disponivel)} disp.
                        </span>
                      </td>
                      <td className="num-tabular px-2 py-1.5 text-right">
                        {inteiro((Number(i.bags) || 0) * i.lote.peso_bag_kg)}
                      </td>
                      <td className="px-2 py-1.5">
                        {i.lote.destinacao
                          ? <Tag cor="perigo">{i.lote.destinacao}</Tag>
                          : <Tag cor="ok">livre</Tag>}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        <button
                          type="button"
                          onClick={() => remover(i.loteId)}
                          className="text-xs text-stone-400 underline hover:text-red-600"
                        >
                          remover
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </Tabela>
            </div>
          )}
        </>
      )}
    </div>
  )
}
