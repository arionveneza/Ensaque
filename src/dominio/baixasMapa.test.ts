import { describe, expect, it } from 'vitest'
import {
  baixaEfetiva, casaBusca, chaveLoteMapa, diaLocal, ehBaixa, intervaloPeriodo, pesoDoAjuste, resumoBaixas,
  rotuloDias, totaisPorLote, type PesoLoteMapa,
} from './baixasMapa'
import type { AjusteEstornavel } from './estornoAjuste'

const aj = (p: Partial<AjusteEstornavel> & Pick<AjusteEstornavel, 'id' | 'delta'>): AjusteEstornavel => ({
  lote: 'SV1',
  tratamento: 'FTZ60',
  motivo: 'Excluído do mapa: Carregado — saiu do galpão',
  armazem: null,
  bloco: null,
  quadra: null,
  criado_em: '2026-10-19T15:00:00Z',
  estornado_em: null,
  estorno_de: null,
  ...p,
})

const peso = (p: Partial<PesoLoteMapa> & Pick<PesoLoteMapa, 'lote' | 'tratamento'>): PesoLoteMapa => ({
  cultivar: 'NEO680 IPRO',
  embalagem: 'BB5M',
  peso_bag_kg: 850,
  ...p,
})

const mapa = (...ps: PesoLoteMapa[]) => new Map(ps.map((p) => [chaveLoteMapa(p), p]))

describe('baixas do mapa — histórico com peso (07/12/2026)', () => {
  it('baixa é saída que não é estorno; a estornada não vale nos totais', () => {
    expect(ehBaixa(aj({ id: '1', delta: -5 }))).toBe(true)
    expect(ehBaixa(aj({ id: '2', delta: 3 }))).toBe(false)
    expect(ehBaixa(aj({ id: '3', delta: -2, estorno_de: 'x' }))).toBe(false)
    expect(baixaEfetiva(aj({ id: '4', delta: -2, estornado_em: '2026-10-20T10:00:00Z' }))).toBe(false)
  })

  it('peso pelo peso do bag da combinação, com o sinal; sem peso = null', () => {
    expect(pesoDoAjuste(-5, { peso_bag_kg: 850 })).toBe(-4250)
    expect(pesoDoAjuste(1.5, { peso_bag_kg: 412.5 })).toBe(618.75)
    expect(pesoDoAjuste(-5, { peso_bag_kg: 0 })).toBeNull()
    expect(pesoDoAjuste(-5, null)).toBeNull()
  })

  it('período: vazio = tudo, um lado aberto, trocado vale invertido', () => {
    expect(intervaloPeriodo('', '')).toEqual({})
    const so = intervaloPeriodo('2026-10-19', '')
    expect(Object.keys(so)).toEqual(['de'])
    expect(new Date(so.de!).getDate()).toBe(19)
    const ate = intervaloPeriodo('', '2026-10-19')
    expect(Object.keys(ate)).toEqual(['ate'])
    expect(new Date(ate.ate!).getDate()).toBe(20)
    expect(intervaloPeriodo('2026-10-25', '2026-10-19')).toEqual(intervaloPeriodo('2026-10-19', '2026-10-25'))
    expect(intervaloPeriodo('19/10/2026', '')).toEqual({})
  })

  it('dias e rótulo', () => {
    expect(diaLocal(new Date(2026, 9, 19, 23, 50).toISOString())).toBe('2026-10-19')
    expect(diaLocal('lixo')).toBe('')
    expect(rotuloDias([])).toBe('—')
    expect(rotuloDias(['2026-10-18', '2026-10-19'])).toBe('18/10, 19/10')
    expect(rotuloDias(['2026-10-18', '2026-10-19', '2026-10-21', '2026-10-25'])).toBe('18/10 a 25/10 (4 dias)')
  })

  it('busca por lote, tratamento, motivo ou cultivar, sem acento', () => {
    const a = aj({ id: '1', delta: -1, motivo: 'CARGA 1217 — Montividiu' })
    expect(casaBusca(a, { cultivar: 'NEO680 IPRO' }, '')).toBe(true)
    expect(casaBusca(a, { cultivar: 'NEO680 IPRO' }, 'neo680')).toBe(true)
    expect(casaBusca(a, null, 'montividíu')).toBe(true)
    expect(casaBusca(a, null, 'sv1')).toBe(true)
    expect(casaBusca(a, null, 'ftz')).toBe(true)
    expect(casaBusca(a, null, 'O790')).toBe(false)
  })

  it('resumo: soma só as baixas efetivas e conta as sem peso à parte', () => {
    const pesos = mapa(peso({ lote: 'SV1', tratamento: 'FTZ60' }))
    const r = resumoBaixas(
      [
        aj({ id: '1', delta: -5 }),
        aj({ id: '2', delta: -2, estornado_em: '2026-10-20T10:00:00Z' }),
        aj({ id: '3', delta: 2, estorno_de: '2' }),
        aj({ id: '4', delta: -3, lote: 'SEMPESO' }),
        aj({ id: '5', delta: 4, motivo: 'achado' }),
      ],
      pesos,
    )
    expect(r).toEqual({
      baixas: 2, bags: 8, kg: 4250, semPeso: 1, estornadas: 1, preLoteBaixas: 0, preLoteBags: 0, preLoteKg: 0,
    })
  })

  it('baixa de pré-lote do Recebimento fica fora dos totais de estoque, com total próprio (15/12/2026)', () => {
    const pesos = mapa(
      peso({ lote: 'SV1', tratamento: 'FTZ60' }),
      peso({ lote: 'PL-0003', tratamento: 'PRÉ-LOTE', embalagem: 'BAGPL', peso_bag_kg: 1000 }),
    )
    const r = resumoBaixas(
      [
        aj({ id: '1', delta: -5 }),
        aj({ id: '2', delta: -12, lote: 'PL-0003', tratamento: 'PRÉ-LOTE', motivo: 'Excluído do mapa: Enviado para beneficiamento' }),
      ],
      pesos,
    )
    expect(r.baixas).toBe(1)
    expect(r.bags).toBe(5)
    expect(r.kg).toBe(4250)
    expect(r.preLoteBaixas).toBe(1)
    expect(r.preLoteBags).toBe(12)
    expect(r.preLoteKg).toBe(12000)
  })

  it('total por lote: bags, peso, nº de baixas, dias; mais recente primeiro', () => {
    const pesos = mapa(
      peso({ lote: 'SV1', tratamento: 'FTZ60', peso_bag_kg: 850 }),
      peso({ lote: 'SV2', tratamento: 'SEM TSI', cultivar: 'O790 IPRO', embalagem: 'BMB', peso_bag_kg: 412.5 }),
    )
    const t = totaisPorLote(
      [
        aj({ id: '1', delta: -5, criado_em: new Date(2026, 9, 18, 10).toISOString() }),
        aj({ id: '2', delta: -3, criado_em: new Date(2026, 9, 19, 14).toISOString() }),
        aj({ id: '3', delta: -2, criado_em: new Date(2026, 9, 19, 16).toISOString(), estornado_em: 'x' }),
        aj({ id: '4', delta: 6, criado_em: new Date(2026, 9, 19, 17).toISOString(), motivo: 'achado' }),
        aj({ id: '5', delta: -1.5, lote: 'SV2', tratamento: 'SEM TSI', criado_em: new Date(2026, 9, 20, 8).toISOString() }),
        aj({ id: '6', delta: -4, lote: 'X', criado_em: new Date(2026, 9, 17, 8).toISOString() }),
      ],
      pesos,
    )
    expect(t.map((x) => x.lote)).toEqual(['SV2', 'SV1', 'X'])
    expect(t[0]).toMatchObject({ cultivar: 'O790 IPRO', embalagem: 'BMB', baixas: 1, bags: 1.5, kg: 618.75, dias: ['2026-10-20'] })
    expect(t[1]).toMatchObject({ baixas: 2, bags: 8, kg: 6800, dias: ['2026-10-18', '2026-10-19'] })
    expect(t[2]).toMatchObject({ cultivar: '', bags: 4, kg: null })
  })
})
