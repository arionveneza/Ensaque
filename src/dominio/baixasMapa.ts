import { intervaloDoDiaLocal, type AjusteEstornavel } from './estornoAjuste'
import { ehPreLote } from './importacao/mapa'

/**
 * Baixas do mapa — histórico inteiro, com peso (07/12/2026, pedido do Arion:
 * "as baixas de estoque, na tela de MAPA, estão mostrando apenas as últimas
 * 50, eu preciso ver todas as baixas" e "nesta lista de baixa, contenha o
 * peso total baixado de cada lote e quantidade de bags, com a data também").
 *
 * O rastro (`mapa_ajustes`) guarda bags, não peso: o peso sai do peso do bag
 * da combinação no mapa HOJE (`lotes_mapa.peso_bag_kg` — a linha zerada pela
 * exclusão continua no banco, com o peso). Baixa = delta negativo que não é
 * estorno; a estornada fica fora dos totais (foi desfeita).
 *
 * Baixa de pré-lote do Recebimento (15/12/2026) não é baixa de estoque do TSI:
 * fica fora de baixas/bags/kg e tem total próprio (`preLote*`).
 */

export interface PesoLoteMapa {
  lote: string
  tratamento: string
  cultivar: string
  embalagem: string
  peso_bag_kg: number
}

export interface TotalLote {
  lote: string
  tratamento: string
  cultivar: string
  embalagem: string
  /** Quantas baixas (lançamentos) entraram. */
  baixas: number
  /** Bags baixados (positivo). */
  bags: number
  /** Peso baixado; null quando a combinação não tem peso do bag no mapa. */
  kg: number | null
  primeira: string
  ultima: string
  /** Dias locais ('AAAA-MM-DD') com baixa, em ordem. */
  dias: string[]
}

export interface ResumoBaixas {
  baixas: number
  bags: number
  kg: number
  /** Baixas cuja combinação não tem peso do bag (ficam fora do kg). */
  semPeso: number
  /** Baixas estornadas no recorte (fora dos totais). */
  estornadas: number
  /** Baixas de pré-lote do Recebimento (fora dos totais acima). */
  preLoteBaixas: number
  preLoteBags: number
  preLoteKg: number
}

const r2 = (v: number) => Math.round(v * 100) / 100

export const chaveLoteMapa = (l: { lote: string; tratamento: string }) => `${l.lote}\u0000${l.tratamento}`

/** Baixa = saiu saldo e não é um estorno (estorno sempre devolve). */
export const ehBaixa = (a: Pick<AjusteEstornavel, 'delta' | 'estorno_de'>): boolean => a.delta < 0 && !a.estorno_de

/** Baixa que vale nos totais: não foi estornada. */
export const baixaEfetiva = (a: Pick<AjusteEstornavel, 'delta' | 'estorno_de' | 'estornado_em'>): boolean =>
  ehBaixa(a) && !a.estornado_em

/** Peso do lançamento (com o sinal do delta); null sem peso do bag. */
export function pesoDoAjuste(delta: number, peso: Pick<PesoLoteMapa, 'peso_bag_kg'> | null | undefined): number | null {
  const p = Number(peso?.peso_bag_kg ?? 0)
  return p > 0 ? r2(delta * p) : null
}

/**
 * Período [de, até] em dias locais → intervalo ISO pro `criado_em`. Vazio nos
 * dois = todo o histórico ({}); um só = aberto do outro lado; trocados valem
 * invertidos; data ilegível é ignorada.
 */
export function intervaloPeriodo(de: string, ate: string): { de?: string; ate?: string } {
  let a = intervaloDoDiaLocal(de)
  let b = intervaloDoDiaLocal(ate)
  if (a && b && de > ate) [a, b] = [intervaloDoDiaLocal(ate), intervaloDoDiaLocal(de)]
  const out: { de?: string; ate?: string } = {}
  if (a) out.de = a.de
  if (b) out.ate = b.ate
  return out
}

/** Dia local 'AAAA-MM-DD' de um instante ISO (fuso do navegador). */
export function diaLocal(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (v: number) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

const ddmm = (dia: string) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}`

/** "19/10" · "18/10, 19/10" · "18/10 a 25/10 (5 dias)". */
export function rotuloDias(dias: string[]): string {
  if (dias.length === 0) return '—'
  if (dias.length <= 3) return dias.map(ddmm).join(', ')
  return `${ddmm(dias[0])} a ${ddmm(dias[dias.length - 1])} (${dias.length} dias)`
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()

/** Casa a busca (lote, cultivar, tratamento ou motivo — sem acento/caixa). */
export function casaBusca(
  a: Pick<AjusteEstornavel, 'lote' | 'tratamento' | 'motivo'>,
  peso: Pick<PesoLoteMapa, 'cultivar'> | null | undefined,
  busca: string,
): boolean {
  const q = norm(busca.trim())
  if (!q) return true
  return [a.lote, a.tratamento, a.motivo, peso?.cultivar ?? ''].some((v) => norm(v ?? '').includes(q))
}

/** Totais das baixas EFETIVAS do recorte — o rodapé e a linha de resumo. */
export function resumoBaixas(ajustes: AjusteEstornavel[], pesos: Map<string, PesoLoteMapa>): ResumoBaixas {
  const r: ResumoBaixas = {
    baixas: 0, bags: 0, kg: 0, semPeso: 0, estornadas: 0, preLoteBaixas: 0, preLoteBags: 0, preLoteKg: 0,
  }
  for (const a of ajustes) {
    if (!ehBaixa(a)) continue
    if (a.estornado_em) {
      r.estornadas++
      continue
    }
    if (ehPreLote(a.tratamento)) {
      r.preLoteBaixas++
      r.preLoteBags += -a.delta
      r.preLoteKg += pesoDoAjuste(-a.delta, pesos.get(chaveLoteMapa(a))) ?? 0
      continue
    }
    r.baixas++
    r.bags += -a.delta
    const kg = pesoDoAjuste(-a.delta, pesos.get(chaveLoteMapa(a)))
    if (kg == null) r.semPeso++
    else r.kg += kg
  }
  return { ...r, bags: r2(r.bags), kg: r2(r.kg), preLoteBags: r2(r.preLoteBags), preLoteKg: r2(r.preLoteKg) }
}

/**
 * Total baixado por lote + tratamento (só baixas efetivas): bags, peso, nº de
 * baixas e os dias. Mais recente primeiro (a mesma leitura da lista).
 */
export function totaisPorLote(ajustes: AjusteEstornavel[], pesos: Map<string, PesoLoteMapa>): TotalLote[] {
  const por = new Map<string, TotalLote & { _dias: Set<string> }>()
  for (const a of ajustes) {
    if (!baixaEfetiva(a)) continue
    const k = chaveLoteMapa(a)
    const p = pesos.get(k)
    let t = por.get(k)
    if (!t) {
      t = {
        lote: a.lote,
        tratamento: a.tratamento,
        cultivar: p?.cultivar ?? '',
        embalagem: p?.embalagem ?? '',
        baixas: 0,
        bags: 0,
        kg: pesoDoAjuste(1, p) == null ? null : 0,
        primeira: a.criado_em,
        ultima: a.criado_em,
        dias: [],
        _dias: new Set(),
      }
      por.set(k, t)
    }
    t.baixas++
    t.bags += -a.delta
    if (t.kg != null) t.kg += pesoDoAjuste(-a.delta, p) ?? 0
    if (a.criado_em < t.primeira) t.primeira = a.criado_em
    if (a.criado_em > t.ultima) t.ultima = a.criado_em
    const d = diaLocal(a.criado_em)
    if (d) t._dias.add(d)
  }
  return [...por.values()]
    .map(({ _dias, ...t }) => ({ ...t, bags: r2(t.bags), kg: t.kg == null ? null : r2(t.kg), dias: [..._dias].sort() }))
    .sort((x, y) => (x.ultima === y.ultima ? x.lote.localeCompare(y.lote) : x.ultima < y.ultima ? 1 : -1))
}
