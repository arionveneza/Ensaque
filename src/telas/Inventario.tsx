/**
 * Inventário de sementes (04/09/2026) — contagem física × estoque do SAP.
 *
 * FORA do mapa, de propósito (pedido do Arion): nenhum saldo é ajustado —
 * a tela só responde "bate ou não bate?". O fluxo:
 *
 * 1. O PCP cria o inventário e INSERE o estoque do SAP nele (upload da
 *    mesma planilha do mapa) — a lista fica congelada no inventário.
 * 2. O operador (Logística/Produção) conta contra a lista: acha o lote e
 *    lança ENDEREÇO (Armazém/Bloco/Quadra) + QUANTIDADE — um lançamento
 *    por endereço; a conferência soma. Contagem CEGA: a quantidade do SAP
 *    não aparece aqui, só na conferência.
 * 3. Achou algo fora da lista → lançamento manual completo (cultivar SÓ da
 *    planilha do SAP; tratamento do cadastro de receitas; embalagem do
 *    cadastro) — vira "Fora do SAP".
 * 4. Fechar congela a comparação no servidor (inventario_resultados);
 *    reabrir descongela.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import readXlsxFile from 'read-excel-file/browser'
import { useAuth } from '@/auth/AuthProvider'
import * as api from '@/dados/api-inventario'
import { listarEmbalagens, listarReceitas } from '@/dados/api-gestao'
import { useRealtime } from '@/dados/useRealtime'
import {
  SEM_TSI, converterEstoqueInventario, ehPreLote, ehRelatorioMapa,
  type ResultadoEstoqueInventario,
} from '@/dominio/importacao/mapa'
import type { Linha } from '@/dominio/importacao/simpleagro'
import {
  ROTULO_SITUACAO, chaveInventario, compararInventario, loteBaseMaiusculo,
  planoAplicacao,
  type LinhaInventario, type SituacaoInventario,
} from '@/dominio/inventario'
import { listarLotesMapa } from '@/dados/api-mapa'
import { RelatorioArmazens } from '@/telas/InventarioRelatorioArmazens'
import { normalizaEndereco, problemaEndereco } from '@/dominio/endereco'
import {
  Aviso, Botao, Cartao, Erro, Pagina, SeletorArmazem, SeletorBloco, SeletorQuadra, Tabela,
  Tag, Vazio, dataHoraCurta, enderecoLote, exportarCsv, inteiro,
} from '@/componentes/ui'

const INPUT =
  'w-full rounded-md border border-stone-300 px-2 py-2 text-sm sm:py-1.5 dark:border-stone-700 dark:bg-stone-800'

const ROTULO_CAMPO = 'mb-1 block text-xs font-medium text-stone-500 dark:text-stone-400'

const fmtBg = (v: number | null): string =>
  v == null ? '—' : v.toLocaleString('pt-BR', { maximumFractionDigits: 2 })

/**
 * Quantidade digitada: inteiro ou até 2 casas com vírgula/ponto. Formato de
 * milhar é RECUSADO de propósito — Number('1.000'.replace(',','.')) viraria
 * 1 bag em silêncio (varredura de 04/09/2026); null = inválido.
 */
const parseBags = (texto: string): number | null => {
  const t = texto.trim()
  if (!/^\d+([.,]\d{1,2})?$/.test(t)) return null
  return Number(t.replace(',', '.'))
}

const fmtDif = (v: number): string =>
  `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}`

const COR_SITUACAO: Record<SituacaoInventario, 'ok' | 'alerta' | 'perigo' | 'info'> = {
  bate: 'ok',
  sobra: 'perigo',
  falta: 'perigo',
  nao_contado: 'alerta',
  fora_do_sap: 'info',
}

const ORDEM_CHIPS: SituacaoInventario[] = [
  'falta', 'sobra', 'fora_do_sap', 'nao_contado', 'bate',
]

/** Cor do número nos cartões-resumo da conferência. */
const COR_NUMERO: Record<SituacaoInventario, string> = {
  bate: 'text-green-700 dark:text-green-400',
  sobra: 'text-red-600 dark:text-red-400',
  falta: 'text-red-600 dark:text-red-400',
  nao_contado: 'text-amber-600 dark:text-amber-400',
  fora_do_sap: 'text-sky-600 dark:text-sky-400',
}

const tituloSugerido = (armazem = ''): string => {
  const d = new Date()
  const p2 = (v: number) => String(v).padStart(2, '0')
  return `Inventário${armazem ? ` armazém ${armazem}` : ''} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`
}

/** Armazéns do galpão — o inventário de UM armazém (13/10/2026) escolhe daqui. */
const ARMAZENS_INVENTARIO = ['A', 'B', 'C', 'D', 'E']

export default function Inventario() {
  const { permitido } = useAuth()
  const podeAbrir = permitido('inventario', 'abrir')
  const podeLancar = permitido('inventario', 'contar') || podeAbrir

  const [erro, setErro] = useState('')
  const [carregando, setCarregando] = useState(true)
  // null = migração inventario.sql pendente
  const [invs, setInvs] = useState<api.InventarioLinha[] | null>([])
  const [selId, setSelId] = useState<string | null>(null)
  // relatório dos armazéns × SAP (13/10/2026) no lugar do detalhe
  const [relatorio, setRelatorio] = useState(false)
  const [saldos, setSaldos] = useState<api.SaldoInventarioLinha[]>([])
  const [itens, setItens] = useState<api.ItemInventario[]>([])
  const [resultados, setResultados] = useState<api.ResultadoInventario[]>([])
  const [tratamentos, setTratamentos] = useState<string[]>([SEM_TSI])
  // fallback fixo: se o cadastro não carregar, o form manual segue utilizável
  const [embalagens, setEmbalagens] = useState<string[]>(['BG5M', 'MEIOBAG', 'SC10', 'SC20'])

  const sel = invs?.find((i) => i.id === selId) ?? null
  // espelho síncrono do selId: descarta resposta de fetch que chegou DEPOIS
  // de trocar de inventário (varredura de 04/09/2026 — o inventário B novo
  // aparecia com a contagem do A)
  const selIdRef = useRef(selId)
  selIdRef.current = selId

  const recarregar = useCallback(async () => {
    try {
      const lista = await api.listarInventarios()
      setInvs(lista)
      setErro('')
    } catch (e) {
      setErro((e as Error).message)
    } finally {
      setCarregando(false)
    }
  }, [])

  // cadastros pro lançamento manual: tratamento vem das receitas, embalagem
  // do cadastro (pedido do Arion, 04/09/2026)
  useEffect(() => {
    void recarregar()
    void (async () => {
      try {
        const [receitas, embs] = await Promise.all([listarReceitas(), listarEmbalagens()])
        setTratamentos([
          SEM_TSI,
          ...receitas.map((r) => r.nome.toUpperCase()).filter((n) => n !== SEM_TSI).sort(),
        ])
        setEmbalagens(embs.map((e) => e.codigo))
      } catch {
        // sem cadastro ao alcance o form manual segue com SEM TSI e texto livre
      }
    })()
  }, [recarregar])
  useRealtime(['inventarios', 'inventario_saldos', 'inventario_itens'], recarregar)

  const fechado = sel?.fechado_em != null
  const recarregarSelecionado = useCallback(async () => {
    const id = selId
    if (!id) return
    try {
      const [ls, li, lr] = await Promise.all([
        api.listarSaldosInventario(id),
        api.listarItensInventario(id),
        fechado ? api.listarResultadosInventario(id) : Promise.resolve([]),
      ])
      // o usuário trocou de inventário no meio do fetch — resposta velha fora
      if (selIdRef.current !== id) return
      setSaldos(ls)
      setItens(li)
      setResultados(lr)
    } catch (e) {
      if (selIdRef.current === id) setErro((e as Error).message)
    }
  }, [selId, fechado])

  useEffect(() => {
    setSaldos([])
    setItens([])
    setResultados([])
    void recarregarSelecionado()
  }, [recarregarSelecionado])
  useRealtime(['inventario_saldos', 'inventario_itens'], recarregarSelecionado, {
    ativo: !!selId,
  })

  // devolve se DEU CERTO: os formulários só limpam/fecham com true — limpar
  // antes da resposta perdia o que foi digitado quando o servidor recusava
  // (varredura de 04/09/2026)
  const [msg, setMsg] = useState('')

  const acao = async (fn: () => Promise<void>): Promise<boolean> => {
    try {
      setErro('')
      setMsg('')
      await fn()
      await recarregar()
      await recarregarSelecionado()
      return true
    } catch (e) {
      setErro((e as Error).message)
      return false
    }
  }

  if (carregando) {
    return (
      <Pagina titulo="Inventário">
        <p className="text-sm text-stone-500">Carregando…</p>
      </Pagina>
    )
  }

  if (invs === null) {
    return (
      <Pagina titulo="Inventário">
        <Aviso gravidade="bloqueio">
          A migração <code>supabase/inventario.sql</code> ainda não rodou no banco — rode-a no
          SQL Editor do Supabase para liberar o inventário.
        </Aviso>
      </Pagina>
    )
  }

  return (
    <Pagina
      titulo="Inventário"
      descricao="Contagem física × estoque do SAP — o PCP insere a lista, o operador conta por endereço, e a conferência mostra o que bate. Nenhum saldo é ajustado."
      acoes={
        <Botao
          variante={relatorio ? 'primario' : 'normal'}
          titulo="Junta a contagem dos inventários de armazém e compara com a lista do SAP"
          onClick={() => setRelatorio(true)}
        >
          Relatório dos armazéns × SAP
        </Botao>
      }
    >
      {erro && <Erro>{erro}</Erro>}
      {msg && (
        <div className="mb-4">
          <Aviso gravidade="ok">{msg}</Aviso>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <ListaInventarios
          invs={invs}
          selId={selId}
          onSelecionar={(id) => {
            setSelId(id)
            setRelatorio(false)
          }}
          podeAbrir={podeAbrir}
          onCriar={(titulo, alimentaMapa, armazem) =>
            acao(async () => {
              const id = await api.criarInventario(titulo, alimentaMapa, armazem)
              setSelId(id)
            })
          }
        />

        {relatorio ? (
          <RelatorioArmazens invs={invs} onFechar={() => setRelatorio(false)} />
        ) : !sel ? (
          <Vazio>
            {invs.length === 0
              ? podeAbrir
                ? 'Nenhum inventário ainda — crie o primeiro ao lado e insira o estoque do SAP.'
                : 'Nenhum inventário ainda — peça ao PCP para criar um.'
              : 'Escolha um inventário ao lado.'}
          </Vazio>
        ) : (
          <DetalheInventario
            key={sel.id}
            inv={sel}
            saldos={saldos}
            itens={itens}
            resultados={resultados}
            tratamentos={tratamentos}
            embalagens={embalagens}
            podeAbrir={podeAbrir}
            podeLancar={podeLancar}
            onAcao={acao}
            onMsg={setMsg}
            aoExcluir={() => setSelId(null)}
          />
        )}
      </div>
    </Pagina>
  )
}

function ListaInventarios({
  invs, selId, onSelecionar, podeAbrir, onCriar,
}: {
  invs: api.InventarioLinha[]
  selId: string | null
  onSelecionar: (id: string) => void
  podeAbrir: boolean
  onCriar: (titulo: string, alimentaMapa: boolean, armazem: string | null) => void
}) {
  const [titulo, setTitulo] = useState('')
  // padrão desde 04/10/2026: a contagem monta o mapa (implantação). Só
  // comparar com o SAP, sem mexer no mapa, continua possível desmarcando.
  const [alimentaMapa, setAlimentaMapa] = useState(true)
  // "armazém X inventário" (13/10/2026): a lista vem do mapa e a contagem
  // fica guardada no inventário até o PCP substituir o armazém real — por
  // isso NUNCA alimenta o mapa na hora
  const [armazem, setArmazem] = useState('')
  const alimenta = armazem ? false : alimentaMapa
  return (
    <Cartao titulo="Inventários" semPadding className="self-start">
      {podeAbrir && (
        <form
          className="flex flex-col gap-2 border-b border-stone-200 p-3 dark:border-stone-800"
          onSubmit={(e) => {
            e.preventDefault()
            onCriar(titulo.trim() || tituloSugerido(armazem), alimenta, armazem || null)
            setTitulo('')
          }}
        >
          <div className="flex gap-2">
            <input
              value={titulo}
              onChange={(e) => setTitulo(e.target.value)}
              placeholder={tituloSugerido(armazem)}
              className={INPUT}
            />
            <Botao tipo="submit" variante="primario">Novo</Botao>
          </div>
          <label className="text-xs text-stone-600 dark:text-stone-300">
            <span className="mb-1 block font-medium">Abrangência</span>
            <select value={armazem} onChange={(e) => setArmazem(e.target.value)} className={INPUT}>
              <option value="">Galpão inteiro (lista do SAP)</option>
              {ARMAZENS_INVENTARIO.map((a) => (
                <option key={a} value={a}>Armazém {a} inventário</option>
              ))}
            </select>
          </label>
          <label className="flex items-start gap-2 text-xs text-stone-600 dark:text-stone-300">
            <input
              type="checkbox"
              checked={alimenta}
              disabled={!!armazem}
              onChange={(e) => setAlimentaMapa(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              <b>Cada contagem entra no mapa</b> na hora, com o endereço
              {armazem
                ? ` — não aqui: no armazém ${armazem} inventário a contagem fica guardada e só entra no mapa quando você substituir o armazém ${armazem} por ela`
                : ' — desmarque para só comparar com o SAP'}
            </span>
          </label>
        </form>
      )}
      {invs.length === 0 ? (
        <p className="p-4 text-sm text-stone-500">Nenhum inventário criado.</p>
      ) : (
        <ul className="divide-y divide-stone-100 dark:divide-stone-800/60">
          {invs.map((i) => (
            <li key={i.id}>
              <button
                onClick={() => onSelecionar(i.id)}
                className={`flex w-full flex-col gap-1 px-3 py-2.5 text-left text-sm transition-colors ${
                  selId === i.id
                    ? 'bg-green-50 dark:bg-green-950/40'
                    : 'hover:bg-stone-50 dark:hover:bg-stone-800/60'
                }`}
              >
                <span className="font-medium">{i.titulo}</span>
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500 dark:text-stone-400">
                  {dataHoraCurta(i.criado_em)}
                  <Tag cor={i.fechado_em ? 'ok' : 'alerta'}>
                    {i.fechado_em ? 'fechado' : 'em contagem'}
                  </Tag>
                  {i.armazem && <Tag cor="roxo">armazém {i.armazem} inventário</Tag>}
                  {i.alimenta_mapa && <Tag cor="info">monta o mapa</Tag>}
                  <span>
                    {inteiro(i.inventario_saldos?.[0]?.count ?? 0)} {i.lista_origem === 'mapa' ? 'do mapa' : 'do SAP'} ·{' '}
                    {inteiro(i.inventario_itens?.[0]?.count ?? 0)} lançados
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Cartao>
  )
}

function DetalheInventario({
  inv, saldos, itens, resultados, tratamentos, embalagens, podeAbrir, podeLancar,
  onAcao, onMsg, aoExcluir,
}: {
  inv: api.InventarioLinha
  saldos: api.SaldoInventarioLinha[]
  itens: api.ItemInventario[]
  resultados: api.ResultadoInventario[]
  tratamentos: string[]
  embalagens: string[]
  podeAbrir: boolean
  podeLancar: boolean
  onAcao: (fn: () => Promise<void>) => Promise<boolean>
  onMsg: (m: string) => void
  aoExcluir: () => void
}) {
  const aberto = inv.fechado_em == null
  const aplicado = inv.aplicado_em != null

  /**
   * Aberto: comparação AO VIVO (contagem × lista do SAP). Fechado: a foto
   * congelada em inventario_resultados, reapresentada pelo MESMO
   * cruzamento — um caminho de código só.
   */
  const linhas = useMemo<LinhaInventario[]>(() => {
    if (aberto) return compararInventario(itens, saldos)
    return compararInventario(
      resultados
        .filter((r) => r.bags_contados != null)
        .map((r) => ({
          lote: r.lote, tratamento: r.tratamento, embalagem: r.embalagem,
          cultivar: r.cultivar, bags: r.bags_contados!,
        })),
      resultados
        .filter((r) => r.bags_sistema != null)
        .map((r) => ({
          lote: r.lote, tratamento: r.tratamento, embalagem: r.embalagem,
          cultivar: r.cultivar, bags: r.bags_sistema!,
        })),
    )
  }, [aberto, itens, saldos, resultados])

  // descarte/observações vivem no lançamento; a conferência é por
  // combinação, então junta aqui (vale aberto ou fechado — os lançamentos
  // continuam lidos)
  const extrasPorCombinacao = useMemo(() => {
    const m = new Map<string, ExtrasCombinacao>()
    for (const i of itens) {
      if (!i.descarte && !i.observacao) continue
      const k = chaveInventario(i.lote, i.tratamento, i.embalagem)
      const ex = m.get(k) ?? { descarte: false, observacoes: [] }
      if (i.descarte) ex.descarte = true
      if (i.observacao && !ex.observacoes.includes(i.observacao)) ex.observacoes.push(i.observacao)
      m.set(k, ex)
    }
    return m
  }, [itens])

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Cartao
        titulo={
          <span className="flex items-center gap-2">
            {inv.titulo}
            <Tag cor={aberto ? 'alerta' : 'ok'}>{aberto ? 'em contagem' : 'fechado'}</Tag>
            {inv.armazem && <Tag cor="roxo">armazém {inv.armazem} inventário</Tag>}
            {inv.alimenta_mapa && <Tag cor="info">cada contagem entra no mapa</Tag>}
            {aplicado && <Tag cor="info">aplicado no mapa</Tag>}
          </span>
        }
        acoes={
          podeAbrir ? (
            <>
              {aberto ? (
                <Botao
                  variante="primario"
                  disabled={itens.length === 0}
                  titulo="Congela a comparação com a lista e a contagem de agora — vira registro"
                  onClick={() =>
                    onAcao(async () => {
                      if (
                        !confirm(
                          'Fechar o inventário congela a comparação deste momento como registro. Fechar?',
                        )
                      )
                        return
                      await api.fecharInventario(inv.id)
                    })
                  }
                >
                  Fechar inventário
                </Botao>
              ) : (
                // reabrir vale TAMBÉM pra aplicado (10/09/2026): contagem
                // errada precisa ser corrigível — corrige, fecha e aplica
                // de novo (a re-aplicação substitui endereços e marcas)
                <Botao
                  titulo="Apaga o resultado congelado e libera a contagem pra correção"
                  onClick={() =>
                    onAcao(async () => {
                      const aviso = aplicado
                        ? inv.armazem
                          ? `Reabrir este inventário, que JÁ SUBSTITUIU o armazém ${inv.armazem} no mapa, apaga a conferência congelada e o carimbo.\n\nDepois de corrigir a contagem: Fechar e Substituir o armazém ${inv.armazem} de novo — ele é refeito inteiro pela contagem corrigida.\n\nReabrir?`
                          : 'Reabrir este inventário APLICADO apaga a conferência congelada e o carimbo de aplicado.\n\nDepois de corrigir a contagem: Fechar e Aplicar de novo — os endereços do mapa serão regravados pela contagem corrigida.\n\nReabrir?'
                        : 'Reabrir apaga o resultado congelado. Reabrir?'
                      if (!confirm(aviso)) return
                      await api.reabrirInventario(inv.id)
                    })
                  }
                >
                  Reabrir{aplicado ? ' pra corrigir' : ''}
                </Botao>
              )}
              <Botao
                variante="perigo"
                onClick={() =>
                  onAcao(async () => {
                    if (
                      !confirm(
                        `Excluir "${inv.titulo}" apaga a lista do SAP e a contagem inteira (${itens.length} lançamento(s)).${
                          inv.alimenta_mapa
                            ? '\n\nO que já entrou no mapa continua lá — para tirar um lote do mapa, exclua o lançamento dele antes.'
                            : ''
                        }\n\nExcluir?`,
                      )
                    )
                      return
                    await api.excluirInventario(inv.id)
                    aoExcluir()
                  })
                }
              >
                Excluir
              </Botao>
            </>
          ) : undefined
        }
      >
        <p className="text-xs text-stone-500 dark:text-stone-400">
          Criado em {dataHoraCurta(inv.criado_em)}
          {inv.fechado_em && ` · fechado em ${dataHoraCurta(inv.fechado_em)}`}
          {inv.aplicado_em && ` · endereços aplicados no mapa em ${dataHoraCurta(inv.aplicado_em)}`}
          {inv.alimenta_mapa &&
            ' · cada lançamento já entra no mapa (saldo e endereço); editar ou excluir o lançamento corrige o mapa junto'}
          {inv.armazem
            ? ` · ${
                saldos.length === 0
                  ? 'ainda sem lista'
                  : `${inv.lista_origem === 'sap' ? 'lista do SAP' : `lista do mapa do armazém ${inv.armazem}`} com ${inteiro(saldos.length)} combinação(ões)`
              } — a contagem só aceita o armazém ${inv.armazem} e fica guardada aqui (o Mapa mostra como "armazém ${inv.armazem} inventário"); ela só entra no mapa quando você fechar e substituir o armazém ${inv.armazem} por este inventário`
            : ` · lista do SAP com ${inteiro(saldos.length)} combinação(ões)`}
        </p>
      </Cartao>

      {!aberto && podeAbrir && !aplicado && !inv.alimenta_mapa && (
        inv.armazem ? (
          <SubstituirArmazemCartao inv={inv} armazem={inv.armazem} itens={itens} onAcao={onAcao} onMsg={onMsg} />
        ) : (
          <AplicarMapaCartao inv={inv} resultados={resultados} itens={itens} onAcao={onAcao} onMsg={onMsg} />
        )
      )}
      {!aberto && aplicado && inv.armazem && (
        <Aviso gravidade="ok">
          O armazém {inv.armazem} do mapa já foi substituído por este inventário
          {inv.aplicado_em ? ` em ${dataHoraCurta(inv.aplicado_em)}` : ''}. Para corrigir: Reabrir,
          ajustar a contagem, Fechar e Substituir de novo — o armazém é refeito inteiro.
        </Aviso>
      )}

      {/* armazém: lista do mapa OU planilha do SAP, "como já era realizado antes"
          (13/10/2026) — a última inserida é a referência (inv.lista_origem) */}
      {aberto && podeAbrir && inv.armazem && (
        <ListaDoMapaCartao inv={inv} armazem={inv.armazem} saldos={saldos} onAcao={onAcao} />
      )}
      {aberto && podeAbrir && <EstoqueSapCartao inv={inv} saldos={saldos} onAcao={onAcao} />}

      {aberto && podeLancar && (
        <ContagemCartao
          inv={inv}
          saldos={saldos}
          itens={itens}
          tratamentos={tratamentos}
          embalagens={embalagens}
          podeAbrir={podeAbrir}
          onAcao={onAcao}
          armazemFixo={inv.armazem}
        />
      )}

      <ConferenciaCartao
        inv={inv}
        linhas={linhas}
        aberto={aberto}
        referencia={inv.lista_origem === 'mapa' ? 'mapa' : 'SAP'}
        extras={extrasPorCombinacao}
        recontagem={
          !aberto
            ? {
                podeRecontar: podeLancar,
                de: new Map(
                  resultados.map((r) => [
                    `${r.lote}|${r.tratamento}|${r.embalagem}`,
                    {
                      id: r.id,
                      recontadoEm: r.recontado_em,
                      primeira: r.bags_primeira_contagem,
                    },
                  ]),
                ),
                onRecontar: (id, bags) =>
                  void onAcao(async () => {
                    await api.recontarInventario(id, bags)
                  }),
              }
            : undefined
        }
      />
    </div>
  )
}

// ================================================================
// Aplicar ENDEREÇOS no mapa (08/09/2026) — o saldo continua o do SAP;
// sobra/falta é ajuste no SAP e, depois, Ajuste de estoque no mapa.
// ================================================================

function AplicarMapaCartao({
  inv, resultados, itens, onAcao, onMsg,
}: {
  inv: api.InventarioLinha
  resultados: api.ResultadoInventario[]
  itens: api.ItemInventario[]
  onAcao: (fn: () => Promise<void>) => Promise<boolean>
  onMsg: (m: string) => void
}) {
  // só (lote, tratamento) do mapa — o suficiente pra prévia
  const [mapa, setMapa] = useState<{ lote: string; tratamento: string }[] | null>(null)
  const [erroLocal, setErroLocal] = useState('')
  const [aplicando, setAplicando] = useState(false)

  useEffect(() => {
    let vivo = true
    listarLotesMapa()
      .then((ls) => {
        // pré-lote do Recebimento fica fora do inventário (15/12/2026)
        if (vivo) {
          setMapa((ls ?? []).filter((l) => !ehPreLote(l.tratamento)).map((l) => ({ lote: l.lote, tratamento: l.tratamento })))
        }
      })
      .catch((e) => {
        if (vivo) setErroLocal((e as Error).message)
      })
    return () => {
      vivo = false
    }
  }, [])

  const plano = useMemo(
    () => (mapa ? planoAplicacao(resultados, itens, mapa) : null),
    [resultados, itens, mapa],
  )
  const totalEnderecos = plano
    ? plano.enderecar.reduce((s, c) => s + c.enderecos.length, 0)
    : 0

  return (
    <Cartao
      titulo="Aplicar endereços no mapa"
      acoes={
        <Botao
          variante="primario"
          disabled={!plano || aplicando || plano.enderecar.length + plano.naoEncontrados.length === 0}
          onClick={() => {
            if (!plano) return
            if (
              !confirm(
                `Aplicar os endereços do inventário no mapa?\n\n` +
                  `· ${plano.enderecar.length} combinação(ões) terão os endereços SUBSTITUÍDOS pelos contados\n` +
                  `· ${plano.naoEncontrados.length} entram na lista "Não encontrados no inventário"\n\n` +
                  `Nenhum saldo muda. Depois de aplicar, o inventário não reabre mais.`,
              )
            )
              return
            setAplicando(true)
            void onAcao(async () => {
              const r = await api.aplicarInventarioNoMapa(inv.id)
              onMsg(
                `Inventário aplicado no mapa: endereços substituídos em ${inteiro(r.enderecados)} combinação(ões)` +
                  ` · ${inteiro(r.nao_encontrados)} marcada(s) como não encontrada(s)` +
                  (r.sem_mapa.length > 0
                    ? ` · ${r.sem_mapa.length} contada(s) fora do mapa (resolver pelo Ajuste de estoque)`
                    : '') +
                  '.',
              )
            }).finally(() => setAplicando(false))
          }}
        >
          {aplicando ? 'Aplicando…' : 'Aplicar no mapa'}
        </Botao>
      }
    >
      {erroLocal && <Erro>{erroLocal}</Erro>}
      {!plano ? (
        <p className="text-sm text-stone-500">Carregando a prévia…</p>
      ) : (
        <>
          <ul className="space-y-1 text-sm">
            <li>
              <b>{inteiro(plano.enderecar.length)}</b> combinação(ões) contada(s) terão os
              endereços do mapa <b>substituídos</b> pelos da contagem —{' '}
              {inteiro(totalEnderecos)} endereço(s), cada um com a quantidade contada.
            </li>
            <li>
              <b>{inteiro(plano.naoEncontrados.length)}</b> combinação(ões) da lista do SAP não
              foram contadas: entram na lista <b>"Não encontrados no inventário"</b> do Mapa —
              saldo e endereços delas ficam intactos.
            </li>
            {plano.semMapa.length > 0 && (
              <li className="text-sky-700 dark:text-sky-400">
                <b>{inteiro(plano.semMapa.length)}</b> contada(s) não existem no mapa (fora do
                SAP): nada muda por aqui — depois do ajuste no SAP, use o{' '}
                <b>Ajuste de estoque</b> do Mapa. (
                {plano.semMapa.slice(0, 5).map((c) => `${c.lote} · ${c.tratamento}`).join(', ')}
                {plano.semMapa.length > 5 ? '…' : ''})
              </li>
            )}
          </ul>
          <div className="mt-3">
            <Aviso>
              O <b>saldo não muda</b> — sobra e falta são ajuste no SAP (exporte o CSV da
              conferência). Aplicado, o inventário vira registro definitivo e não reabre.
            </Aviso>
          </div>
        </>
      )}
    </Cartao>
  )
}

// ================================================================
// Substituir o armazém real pelo "armazém X inventário" (13/10/2026)
// ================================================================

function SubstituirArmazemCartao({
  inv, armazem, itens, onAcao, onMsg,
}: {
  inv: api.InventarioLinha
  armazem: string
  itens: api.ItemInventario[]
  onAcao: (fn: () => Promise<void>) => Promise<boolean>
  onMsg: (m: string) => void
}) {
  const [letra, setLetra] = useState('')
  const [substituindo, setSubstituindo] = useState(false)
  // o que SAI do armazém é o que o MAPA tem lá e não foi contado — não a lista
  // do inventário, que pode ser a do SAP (galpão inteiro; 13/10/2026)
  const [noMapa, setNoMapa] = useState<{ lote: string; tratamento: string }[] | null>(null)
  const [erroMapa, setErroMapa] = useState(false)
  useEffect(() => {
    let vivo = true
    listarLotesMapa()
      .then((ls) => {
        if (!vivo) return
        setNoMapa(
          (ls ?? [])
            // pré-lote do Recebimento não é contado e não sai (15/12/2026)
            .filter((l) => !ehPreLote(l.tratamento) && l.lote_enderecos.some((e) => e.armazem === armazem))
            .map((l) => ({ lote: l.lote, tratamento: l.tratamento })),
        )
      })
      .catch(() => {
        if (vivo) setErroMapa(true)
      })
    return () => {
      vivo = false
    }
  }, [armazem])
  const chaveLT = (lote: string, tratamento: string) =>
    `${loteBaseMaiusculo(lote)}|${tratamento.trim().toUpperCase()}`
  const contadas = new Set(itens.filter((i) => i.bags > 0).map((i) => chaveLT(i.lote, i.tratamento)))
  const bagsContados = itens.reduce((s, i) => s + i.bags, 0)
  const naoContadas = (noMapa ?? []).filter((l) => !contadas.has(chaveLT(l.lote, l.tratamento)))
  const foraDaLista = itens.filter((i) => i.fora_da_lista && i.bags > 0).length
  const confirmado = letra.trim().toUpperCase() === armazem
  return (
    <Cartao
      titulo={`Substituir o armazém ${armazem} do mapa por este inventário`}
      acoes={
        <Botao
          variante="perigo"
          disabled={!confirmado || substituindo}
          onClick={() => {
            setSubstituindo(true)
            void onAcao(async () => {
              const r = await api.substituirArmazemPeloInventario(inv.id)
              onMsg(
                `Armazém ${armazem} substituído: ${inteiro(r.contadas)} lote(s) contado(s) no lugar de ${inteiro(r.retiradas)} que o mapa tinha lá` +
                  (r.criadas > 0 ? ` · ${inteiro(r.criadas)} lote(s) novo(s) no mapa` : '') +
                  ` · ${fmtBg(r.bags_antes)} → ${fmtBg(r.bags_depois)} bags no armazém.`,
              )
            }).finally(() => setSubstituindo(false))
          }}
        >
          {substituindo ? 'Substituindo…' : `Substituir o armazém ${armazem}`}
        </Botao>
      }
    >
      <ul className="space-y-1 text-sm">
        <li>
          <b>{inteiro(contadas.size)}</b> combinação(ões) contada(s), <b>{fmtBg(bagsContados)} bags</b>
          {foraDaLista > 0 && <> — {inteiro(foraDaLista)} lançamento(s) fora da lista viram lote novo no mapa</>}.
        </li>
        <li>
          {noMapa === null ? (
            erroMapa ? 'Não consegui ler o mapa pra dizer quantos lotes saem do armazém.' : 'Lendo o mapa…'
          ) : (
            <>
              <b>{inteiro(naoContadas.length)}</b> de {inteiro(noMapa.length)} lote(s) que o mapa tem no
              armazém {armazem} <b>não foram contados</b>: saem dele — lote que só estava nele fica
              zerado; o que o mapa sabe que está em outro armazém continua lá.
            </>
          )}
        </li>
      </ul>
      <div className="mt-3">
        <Aviso>
          Tudo que o mapa tem hoje no armazém {armazem} é trocado pela contagem deste inventário —
          endereços e saldos. Cada lote fica no histórico de Ajustes com a diferença. Dá pra repetir:
          Reabrir, corrigir, Fechar e Substituir de novo refaz o armazém inteiro.
        </Aviso>
      </div>
      <label className="mt-3 block text-sm">
        Para confirmar, digite a letra do armazém: <b>{armazem}</b>
        <input
          value={letra}
          onChange={(e) => setLetra(e.target.value)}
          maxLength={1}
          autoCapitalize="characters"
          className={`${INPUT} mt-1 w-24 text-center font-bold uppercase`}
          style={{ width: '6rem' }}
        />
      </label>
    </Cartao>
  )
}

// ================================================================
// Lista do MAPA do armazém (13/10/2026, ação `abrir`): inventário de um
// armazém só — a referência é o que o mapa tem lá, não o SAP
// ================================================================

function ListaDoMapaCartao({
  inv, armazem, saldos, onAcao,
}: {
  inv: api.InventarioLinha
  armazem: string
  saldos: api.SaldoInventarioLinha[]
  onAcao: (fn: () => Promise<void>) => Promise<boolean>
}) {
  const [gravando, setGravando] = useState(false)
  const itensExistem = (inv.inventario_itens?.[0]?.count ?? 0) > 0
  const totalBags = saldos.reduce((s, x) => s + x.bags, 0)
  const doMapa = inv.lista_origem === 'mapa'
  return (
    <Cartao
      titulo={`Lista do mapa — armazém ${armazem}`}
      acoes={
        <Botao
          variante="primario"
          disabled={gravando}
          onClick={() => {
            if (
              saldos.length > 0 &&
              !confirm(
                `Inserir substitui a lista atual (${doMapa ? 'do mapa' : 'do SAP'}, ${inteiro(saldos.length)} combinação(ões)) pelo que o mapa tem AGORA no armazém ${armazem}.${
                  itensExistem ? ' Os lançamentos já feitos continuam.' : ''
                }\n\nContinuar?`,
              )
            )
              return
            setGravando(true)
            void onAcao(async () => {
              await api.inserirMapaNoInventario(inv.id)
            }).finally(() => setGravando(false))
          }}
        >
          {gravando ? 'Inserindo…' : doMapa && saldos.length > 0 ? 'Inserir o mapa de novo' : `Inserir o mapa do armazém ${armazem}`}
        </Botao>
      }
    >
      {saldos.length === 0 ? (
        <p className="text-sm text-stone-500 dark:text-stone-400">
          Nenhuma lista inserida ainda. Clique em <b>Inserir o mapa do armazém {armazem}</b>: a
          lista vira uma linha por lote endereçado nesse armazém, com os bags que o mapa tem lá —
          ou suba a <b>planilha do SAP</b> no cartão abaixo, como no inventário do galpão. A última
          lista inserida é a referência da contagem. Achado que não está na lista entra por “Não
          está na lista”.
        </p>
      ) : doMapa ? (
        <p className="text-sm text-stone-500 dark:text-stone-400">
          Lista inserida: <b>{inteiro(saldos.length)}</b> combinação(ões) lote + tratamento +
          embalagem, <b>{fmtBg(totalBags)} bags</b> que o mapa tinha no armazém {armazem} na
          hora de inserir. Inserir de novo <b>substitui</b> a lista inteira.
        </p>
      ) : (
        <p className="text-sm text-stone-500 dark:text-stone-400">
          A lista atual veio do <b>SAP</b> ({inteiro(saldos.length)} combinação(ões)). Inserir o
          mapa <b>troca</b> pela lista do que o mapa tem no armazém {armazem}.
        </p>
      )}
    </Cartao>
  )
}

// ================================================================
// Estoque do SAP (ação `abrir`): upload da mesma planilha do mapa
// ================================================================

function EstoqueSapCartao({
  inv, saldos, onAcao,
}: {
  inv: api.InventarioLinha
  saldos: api.SaldoInventarioLinha[]
  onAcao: (fn: () => Promise<void>) => Promise<boolean>
}) {
  const [previa, setPrevia] = useState<ResultadoEstoqueInventario | null>(null)
  const [erroLocal, setErroLocal] = useState('')
  const [gravando, setGravando] = useState(false)
  const itensExistem = (inv.inventario_itens?.[0]?.count ?? 0) > 0

  async function lerPlanilha(ev: ChangeEvent<HTMLInputElement>) {
    const arquivo = ev.target.files?.[0]
    ev.target.value = ''
    if (!arquivo) return
    setErroLocal('')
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
          'Não parece o export de saldo do SAP — esperava as colunas "Nº do Lote", "Qtd em Estoque", "Destinação" e "Depósito" (a mesma planilha do Mapa).',
        )
      }
      setPrevia(converterEstoqueInventario(linhas))
    } catch (e) {
      setErroLocal(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <Cartao
      titulo="Estoque do SAP (a referência da contagem)"
      acoes={
        <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-stone-300 px-3 py-2 text-sm font-medium hover:bg-stone-100 sm:py-1.5 dark:border-stone-700 dark:hover:bg-stone-800">
          Inserir planilha do SAP (.xlsx)
          <input type="file" accept=".xlsx,.xls" className="hidden" onChange={lerPlanilha} />
        </label>
      }
    >
      {erroLocal && <Erro>{erroLocal}</Erro>}
      {previa ? (
        <>
          <Aviso gravidade="alerta">
            <b>Prévia — nada foi gravado ainda.</b> {inteiro(previa.saldos.length)} combinação(ões)
            do VEN_GER ({inteiro(previa.brancos)} branca(s) + {inteiro(previa.tratados)} tratada(s),{' '}
            {fmtBg(previa.totalBags)} bags)
            {saldos.length > 0 && (
              <> — <b>substitui</b> a lista atual de {inteiro(saldos.length)} combinação(ões)</>
            )}
            . Fora: {inteiro(previa.outrosDepositos)} de outros depósitos, {inteiro(previa.zerados)}{' '}
            zerados, {inteiro(previa.granel)} granel/pré-lote
            {previa.negativos > 0 && (
              <>
                {' '}
                e <b className="text-red-700 dark:text-red-400">{inteiro(previa.negativos)} com
                saldo NEGATIVO no SAP</b> (anomalia — confira lá)
              </>
            )}
            .
          </Aviso>
          {itensExistem && (
            <div className="mt-2">
              <Aviso>
                Já existem lançamentos de contagem neste inventário — eles NÃO são apagados;
                combinação lançada que sair da lista nova passa a aparecer como “Fora do SAP”
                na conferência.
              </Aviso>
            </div>
          )}
          <div className="mt-3 flex gap-2">
            <Botao
              variante="primario"
              disabled={gravando}
              onClick={() => {
                setGravando(true)
                void onAcao(async () => {
                  await api.substituirSaldosInventario(inv.id, previa.saldos)
                  setPrevia(null)
                }).finally(() => setGravando(false))
              }}
            >
              {gravando ? 'Gravando…' : 'Confirmar e gravar a lista'}
            </Botao>
            <Botao onClick={() => setPrevia(null)}>Cancelar</Botao>
          </div>
        </>
      ) : saldos.length === 0 ? (
        <p className="text-sm text-stone-500 dark:text-stone-400">
          Nenhuma lista inserida ainda — suba o export de saldo do SAP (a mesma planilha do
          Mapa). A contagem só começa depois disso.
        </p>
      ) : inv.lista_origem === 'mapa' ? (
        <p className="text-sm text-stone-500 dark:text-stone-400">
          A lista atual veio do <b>mapa do armazém {inv.armazem}</b> ({inteiro(saldos.length)}{' '}
          combinação(ões)). Subir a planilha do SAP <b>troca</b> pela lista do SAP — o galpão
          inteiro, porque o SAP não sabe o armazém; a contagem continua só no armazém {inv.armazem}.
        </p>
      ) : (
        <p className="text-sm text-stone-500 dark:text-stone-400">
          Lista inserida: <b>{inteiro(saldos.length)}</b> combinação(ões) lote + tratamento +
          embalagem. Subir a planilha de novo <b>substitui</b> a lista inteira.
        </p>
      )}
    </Cartao>
  )
}

// ================================================================
// Contagem (ação `contar`): lançamentos por endereço, contagem cega
// ================================================================

interface FormLancamento {
  lote: string
  tratamento: string
  cultivar: string
  embalagem: string
  armazem: string
  bloco: string
  quadra: string
  bags: string
  observacao: string
}

const FORM_VAZIO: FormLancamento = {
  lote: '', tratamento: SEM_TSI, cultivar: '', embalagem: '',
  armazem: '', bloco: '', quadra: '', bags: '', observacao: '',
}

function ContagemCartao({
  inv, saldos, itens, tratamentos, embalagens, podeAbrir, onAcao, armazemFixo,
}: {
  inv: api.InventarioLinha
  saldos: api.SaldoInventarioLinha[]
  itens: api.ItemInventario[]
  tratamentos: string[]
  embalagens: string[]
  podeAbrir: boolean
  onAcao: (fn: () => Promise<void>) => Promise<boolean>
  /** Inventário de um armazém (13/10/2026): todo lançamento é dele. */
  armazemFixo?: string | null
}) {
  const [busca, setBusca] = useState('')
  // combinação da lista escolhida pra lançar (chave), ou 'manual'
  const [lancandoEm, setLancandoEm] = useState<string | null>(null)
  const [editando, setEditando] = useState<api.ItemInventario | null>(null)
  // recolhida por padrão: com o galpão andando a lista passa fácil de cem
  // linhas e enterrava o formulário de contagem (pedido do Arion, 05/09/2026)
  const [mostrarLancamentos, setMostrarLancamentos] = useState(false)
  // último armazém + bloco gravados: o operador anda o bloco contando lote
  // a lote, e escolher os dois de novo a cada lote atrasava (04/10/2026).
  // A quadra fica em branco de propósito — muda quase sempre.
  const [ultimoEndereco, setUltimoEndereco] = useState<{ armazem: string; bloco: string } | null>(null)

  const lancamentosPor = useMemo(() => {
    const c = new Map<string, number>()
    for (const i of itens) {
      const chave = chaveInventario(i.lote, i.tratamento, i.embalagem)
      c.set(chave, (c.get(chave) ?? 0) + 1)
    }
    return c
  }, [itens])

  // cultivares do lançamento manual: SÓ os da planilha do SAP inserida
  // (pedido do Arion, 04/09/2026)
  const cultivares = useMemo(
    () => [...new Set(saldos.map((s) => s.cultivar).filter(Boolean))].sort(),
    [saldos],
  )

  const visiveis = useMemo(() => {
    const q = busca.trim().toLowerCase()
    if (!q) return saldos
    return saldos.filter((s) =>
      [s.cultivar, s.lote, s.tratamento, s.embalagem].some((v) =>
        v.toLowerCase().includes(q),
      ),
    )
  }, [saldos, busca])

  if (saldos.length === 0) {
    return (
      <Cartao titulo="Contagem">
        <Aviso>
          {armazemFixo
            ? `A lista do armazém ${armazemFixo} ainda não foi inserida neste inventário`
            : 'A lista do SAP ainda não foi inserida neste inventário'}
          {podeAbrir
            ? armazemFixo
              ? ' — clique em "Inserir o mapa do armazém" no cartão acima.'
              : ' — suba a planilha no cartão acima.'
            : ' — peça ao PCP para inserir.'}{' '}
          A contagem começa depois disso.
        </Aviso>
      </Cartao>
    )
  }

  const salvarLancamento = async (
    item: api.NovoItemInventario,
    idEdicao: string | null,
  ): Promise<boolean> => {
    const ok = await onAcao(async () => {
      if (idEdicao) await api.atualizarItemInventario(idEdicao, item)
      else await api.adicionarItemInventario(inv.id, item)
    })
    if (ok) {
      setEditando(null)
      if (item.armazem && item.bloco) setUltimoEndereco({ armazem: item.armazem, bloco: item.bloco })
    }
    return ok
  }

  return (
    <Cartao titulo={`Contagem — ${itens.length} lançamento(s)`}>
      <p className="mb-3 text-xs text-stone-500 dark:text-stone-400">
        Ache a combinação na lista e lance <b>endereço + quantidade</b> — um lançamento por
        endereço; a conferência soma. Contagem cega: a quantidade da lista não aparece aqui.
        {armazemFixo && (
          <>
            {' '}
            <b>Armazém {armazemFixo} inventário</b>: o armazém já vem fixo em cada lançamento, e a
            contagem fica guardada aqui — entra no mapa só quando o armazém for substituído.
          </>
        )}
        {inv.alimenta_mapa && (
          <>
            {' '}
            <b>Cada lançamento já entra no mapa</b>, no endereço informado.
          </>
        )}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <input
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
          placeholder="Buscar cultivar, lote, tratamento…"
          className={`${INPUT} max-w-sm`}
        />
        <Botao
          onClick={() => {
            setEditando(null)
            setLancandoEm(lancandoEm === 'manual' ? null : 'manual')
          }}
          titulo="Achou no galpão algo que não está na lista do SAP"
        >
          Não está na lista
        </Botao>
      </div>

      {lancandoEm === 'manual' && !editando && (
        <div className="mt-3">
          <FormLancamentoManual
            tratamentos={tratamentos}
            cultivares={cultivares}
            embalagens={embalagens}
            enderecoInicial={ultimoEndereco}
            armazemFixo={armazemFixo}
            aoSalvar={async (item) => {
              const ok = await salvarLancamento(item, null)
              if (ok) setLancandoEm(null)
              return ok
            }}
            aoCancelar={() => setLancandoEm(null)}
          />
        </div>
      )}

      <div className="mt-3 max-h-80 overflow-y-auto rounded-lg border border-stone-200 dark:border-stone-800">
        <ul className="divide-y divide-stone-100 dark:divide-stone-800/60">
          {visiveis.map((s) => {
            const chave = chaveInventario(s.lote, s.tratamento, s.embalagem)
            const qtd = lancamentosPor.get(chave) ?? 0
            const abertoAqui = lancandoEm === chave
            return (
              <li key={s.id}>
                <button
                  onClick={() => {
                    setEditando(null)
                    setLancandoEm(abertoAqui ? null : chave)
                  }}
                  className={`flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left text-sm transition-colors ${
                    abertoAqui
                      ? 'bg-green-50 dark:bg-green-950/40'
                      : 'hover:bg-stone-50 dark:hover:bg-stone-800/60'
                  }`}
                >
                  <span className="font-medium">{s.cultivar}</span>
                  <span className="font-mono text-xs">{s.lote}</span>
                  <Tag cor={s.tratamento === SEM_TSI ? 'neutro' : 'info'}>{s.tratamento}</Tag>
                  <span className="text-xs text-stone-500">{s.embalagem}</span>
                  {qtd > 0 && (
                    <Tag cor="ok" className="ml-auto">✓ {qtd} lançamento(s)</Tag>
                  )}
                </button>
                {abertoAqui && !editando && (
                  <div className="border-t border-stone-100 bg-stone-50/60 px-3 py-3 dark:border-stone-800/60 dark:bg-stone-800/30">
                    <FormEnderecoQuantidade
                      enderecoInicial={ultimoEndereco}
                      armazemFixo={armazemFixo}
                      aoSalvar={(campos) =>
                        salvarLancamento(
                          {
                            lote: loteBaseMaiusculo(s.lote),
                            tratamento: s.tratamento.trim().toUpperCase(),
                            cultivar: s.cultivar,
                            embalagem: s.embalagem.trim().toUpperCase(),
                            fora_da_lista: false,
                            ...campos,
                          },
                          null,
                        )
                      }
                    />
                  </div>
                )}
              </li>
            )
          })}
          {visiveis.length === 0 && (
            <li className="px-3 py-4 text-center text-sm text-stone-500">
              Nada na lista com essa busca — se achou no galpão, use “Não está na lista”.
            </li>
          )}
        </ul>
      </div>

      {editando && (
        <div className="mt-3">
          {editando.fora_da_lista ? (
            // key: trocar de item em edição REMONTA o formulário — sem isso
            // ele mantinha os valores do item anterior e salvava no novo id
            // (varredura de 04/09/2026)
            <FormLancamentoManual
              key={editando.id}
              titulo={`Editando lançamento fora da lista — ${editando.lote}`}
              tratamentos={tratamentos}
              cultivares={cultivares}
              embalagens={embalagens}
              inicial={editando}
              armazemFixo={armazemFixo}
              aoSalvar={(item) => salvarLancamento(item, editando.id)}
              aoCancelar={() => setEditando(null)}
            />
          ) : (
            <Cartao
              titulo={`Editando lançamento — ${editando.cultivar ?? ''} · ${editando.lote} · ${editando.tratamento}`}
            >
              <FormEnderecoQuantidade
                key={editando.id}
                inicial={editando}
                armazemFixo={armazemFixo}
                rotuloSalvar="Salvar alterações"
                aoCancelar={() => setEditando(null)}
                aoSalvar={(campos) =>
                  salvarLancamento(
                    {
                      lote: editando.lote,
                      tratamento: editando.tratamento,
                      cultivar: editando.cultivar,
                      embalagem: editando.embalagem,
                      fora_da_lista: false,
                      ...campos,
                    },
                    editando.id,
                  )
                }
              />
            </Cartao>
          )}
        </div>
      )}

      {itens.length > 0 && (
        <div className="mt-4">
          <button
            onClick={() => setMostrarLancamentos((v) => !v)}
            className="flex w-full items-center justify-between rounded-lg border border-stone-200 px-3 py-2.5 text-sm font-medium hover:bg-stone-50 dark:border-stone-800 dark:hover:bg-stone-800/60"
          >
            <span>
              Lançamentos já feitos{' '}
              <span className="text-stone-500 dark:text-stone-400">({itens.length})</span>
            </span>
            <span className="text-xs text-stone-500 dark:text-stone-400">
              {mostrarLancamentos ? '▴ esconder' : '▾ mostrar'}
            </span>
          </button>
          {mostrarLancamentos && (
            <div className="mt-2">
              <Tabela cabecalho={['Lote', 'Tratamento', 'Emb.', 'Endereço', '#Bags', 'Hora', '']}>
            {itens.map((i) => (
              <tr key={i.id} className="border-t border-stone-100 dark:border-stone-800/60">
                <td className="px-2 py-1.5 font-mono text-xs">
                  {i.lote}
                  {i.fora_da_lista && (
                    <Tag cor="info" className="ml-1.5">fora da lista</Tag>
                  )}
                  {i.descarte && <Tag cor="perigo" className="ml-1.5">descarte</Tag>}
                  {i.observacao && (
                    <span
                      className="mt-0.5 block max-w-64 truncate font-sans text-amber-700 dark:text-amber-400"
                      title={i.observacao}
                    >
                      obs: {i.observacao}
                    </span>
                  )}
                </td>
                <td className="px-2 py-1.5">{i.tratamento}</td>
                <td className="px-2 py-1.5 text-xs">{i.embalagem}</td>
                <td className="px-2 py-1.5 text-xs">{enderecoLote(i)}</td>
                <td className="px-2 py-1.5 text-right">{fmtBg(i.bags)}</td>
                <td className="px-2 py-1.5 text-xs text-stone-500">{dataHoraCurta(i.criado_em)}</td>
                <td className="px-2 py-1.5">
                  {/* botões com borda e alvo de dedo — o link discreto passou
                      batido duas vezes no tablet (05/09/2026) */}
                  <div className="flex justify-end gap-1.5">
                    <button
                      onClick={() => {
                        setLancandoEm(null)
                        setEditando(i)
                      }}
                      title="Editar este lançamento"
                      className="rounded-md border border-stone-300 px-2.5 py-1.5 text-xs font-medium whitespace-nowrap hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800"
                    >
                      Editar
                    </button>
                    <button
                      onClick={() =>
                        onAcao(async () => {
                          if (!confirm(`Excluir o lançamento de ${i.lote} (${fmtBg(i.bags)} bg)?`)) return
                          await api.removerItemInventario(i.id)
                          if (editando?.id === i.id) setEditando(null)
                        })
                      }
                      title="Excluir este lançamento"
                      className="rounded-md border border-red-300 px-2.5 py-1.5 text-xs font-medium whitespace-nowrap text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/40"
                    >
                      Excluir
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </Tabela>
            </div>
          )}
        </div>
      )}
    </Cartao>
  )
}

/** Endereço (Armazém/Bloco/Quadra, como no mapa) + quantidade. */
function FormEnderecoQuantidade({
  inicial, enderecoInicial, armazemFixo, rotuloSalvar = 'Adicionar', aoSalvar, aoCancelar,
}: {
  inicial?: { armazem: string | null; bloco: string | null; quadra: string | null; bags: number }
  /** Lançamento novo: armazém e bloco do último lançamento gravado. */
  enderecoInicial?: { armazem: string; bloco: string } | null
  /** Inventário de um armazém (13/10/2026): o armazém não se escolhe. */
  armazemFixo?: string | null
  rotuloSalvar?: string
  aoSalvar: (campos: {
    armazem: string | null
    bloco: string | null
    quadra: string | null
    bags: number
  }) => Promise<boolean>
  aoCancelar?: () => void
}) {
  const [armazem, setArmazem] = useState(
    armazemFixo ?? inicial?.armazem ?? enderecoInicial?.armazem ?? '',
  )
  const [bloco, setBloco] = useState(inicial?.bloco ?? enderecoInicial?.bloco ?? '')
  const [quadra, setQuadra] = useState(inicial?.quadra ?? '')
  const [bags, setBags] = useState(inicial ? String(inicial.bags).replace('.', ',') : '')
  const [salvando, setSalvando] = useState(false)
  // guarda SÍNCRONA contra clique/Enter duplo: o estado `salvando` só muda
  // no re-render, e dois submits no mesmo instante passavam os dois — foi
  // assim que nasceu o lançamento gêmeo do inventário de 05/09 (09/09/2026)
  const enviandoRef = useRef(false)

  const bagsNum = parseBags(bags)
  // endereço completo e na regra (armazém A–E, bloco 1–44, quadra 1–20)
  const endereco = normalizaEndereco({ armazem, bloco, quadra })
  const falta = problemaEndereco({ armazem, bloco, quadra }) ?? (bagsNum == null ? 'informe os bags' : null)
  const valido = endereco != null && bagsNum != null

  return (
    <form
      className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_110px_auto]"
      onSubmit={(e) => {
        e.preventDefault()
        if (!valido || enviandoRef.current) return
        enviandoRef.current = true
        setSalvando(true)
        void (async () => {
          // limpa SÓ depois do servidor confirmar — limpar antes perdia a
          // digitação quando a gravação era recusada (varredura 04/09/2026)
          const ok = await aoSalvar({ ...endereco!, bags: bagsNum! })
          enviandoRef.current = false
          setSalvando(false)
          if (ok && !inicial) {
            setQuadra('')
            setBags('')
          }
        })()
      }}
    >
      <div>
        <label className={ROTULO_CAMPO}>Armazém *</label>
        {armazemFixo ? (
          <ArmazemFixo armazem={armazemFixo} />
        ) : (
          <SeletorArmazem valor={armazem} aoMudar={setArmazem} />
        )}
      </div>
      <div>
        <label className={ROTULO_CAMPO}>Bloco * (1–44)</label>
        <SeletorBloco valor={bloco} aoMudar={setBloco} />
      </div>
      <div>
        <label className={ROTULO_CAMPO}>Quadra * (1 = parede)</label>
        <SeletorQuadra valor={quadra} aoMudar={setQuadra} />
      </div>
      <div>
        <label className={ROTULO_CAMPO}>Bags *</label>
        <input
          value={bags}
          onChange={(e) => setBags(e.target.value)}
          inputMode="decimal"
          placeholder="0"
          title="Inteiro ou com vírgula (até 2 casas) — sem ponto de milhar"
          className={INPUT}
        />
      </div>
      <div className="flex items-end gap-2">
        <Botao
          tipo="submit"
          variante="primario"
          disabled={!valido || salvando}
          titulo={falta ? `Falta: ${falta}` : undefined}
        >
          {salvando ? 'Gravando…' : rotuloSalvar}
        </Botao>
        {aoCancelar && <Botao onClick={aoCancelar}>Cancelar</Botao>}
      </div>
      {falta && (quadra || bags) && (
        <p className="text-xs text-amber-700 sm:col-span-5 dark:text-amber-400">Falta: {falta}</p>
      )}
    </form>
  )
}

/** Armazém travado do inventário de um armazém (13/10/2026) — no lugar do seletor. */
function ArmazemFixo({ armazem }: { armazem: string }) {
  return (
    <div
      className="rounded-md border border-violet-300 bg-violet-50 px-2 py-2 text-sm font-semibold text-violet-900 sm:py-1.5 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-200"
      title="Inventário de um armazém só: todo lançamento é dele"
    >
      {armazem}
    </div>
  )
}

/** Lançamento manual completo — achado no galpão fora da lista. */
function FormLancamentoManual({
  titulo = 'Fora da lista — lançamento manual',
  tratamentos, cultivares, embalagens, inicial, enderecoInicial, armazemFixo, aoSalvar, aoCancelar,
}: {
  titulo?: string
  tratamentos: string[]
  cultivares: string[]
  embalagens: string[]
  inicial?: api.ItemInventario
  enderecoInicial?: { armazem: string; bloco: string } | null
  /** Inventário de um armazém (13/10/2026): o armazém não se escolhe. */
  armazemFixo?: string | null
  aoSalvar: (item: api.NovoItemInventario) => Promise<boolean>
  aoCancelar: () => void
}) {
  const [f, setF] = useState<FormLancamento>(
    inicial
      ? {
          lote: inicial.lote,
          tratamento: inicial.tratamento,
          cultivar: inicial.cultivar ?? '',
          embalagem: inicial.embalagem,
          armazem: armazemFixo ?? inicial.armazem ?? '',
          bloco: inicial.bloco ?? '',
          quadra: inicial.quadra ?? '',
          bags: String(inicial.bags).replace('.', ','),
          observacao: inicial.observacao ?? '',
        }
      : {
          ...FORM_VAZIO,
          embalagem: embalagens[0] ?? '',
          armazem: armazemFixo ?? enderecoInicial?.armazem ?? '',
          bloco: enderecoInicial?.bloco ?? '',
        },
  )
  // descarte e observações (04/10/2026, pedido do Arion): o que aparece no
  // galpão fora da lista do SAP muitas vezes é descarte — marcado, entra no
  // mapa com destinação DESCARTE (vermelho, ninguém carrega por engano)
  const [descarte, setDescarte] = useState(inicial?.descarte ?? false)
  const [salvando, setSalvando] = useState(false)
  const muda = (campo: keyof FormLancamento) => (v: string) =>
    setF((atual) => ({ ...atual, [campo]: v }))
  // guarda síncrona anti-clique-duplo (mesma lição do lançamento gêmeo)
  const enviandoRef = useRef(false)

  const bagsNum = parseBags(f.bags)
  const endereco = normalizaEndereco(f)
  const valido =
    f.lote.trim() !== '' && f.tratamento.trim() !== '' && f.cultivar.trim() !== '' &&
    f.embalagem.trim() !== '' && endereco != null && bagsNum != null
  const faltaEndereco = problemaEndereco(f)

  return (
    <Cartao titulo={titulo}>
      <form
        className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (!valido || enviandoRef.current) return
          enviandoRef.current = true
          setSalvando(true)
          // quem fecha o cartão no sucesso é o dono (aoSalvar devolve ok);
          // em erro o formulário fica como está, sem perder a digitação
          void aoSalvar({
            lote: loteBaseMaiusculo(f.lote),
            tratamento: f.tratamento.trim().toUpperCase(),
            cultivar: f.cultivar.trim(),
            embalagem: f.embalagem.trim().toUpperCase(),
            ...endereco!,
            bags: bagsNum!,
            fora_da_lista: true,
            descarte,
            observacao: f.observacao.trim() || null,
          }).finally(() => {
            enviandoRef.current = false
            setSalvando(false)
          })
        }}
      >
        <div>
          <label className={ROTULO_CAMPO}>Lote *</label>
          <input
            value={f.lote}
            onChange={(e) => muda('lote')(e.target.value)}
            placeholder="SV0891056060482"
            className={INPUT}
          />
        </div>
        <div>
          <label className={ROTULO_CAMPO}>Cultivar * (da lista)</label>
          <select
            value={f.cultivar}
            onChange={(e) => muda('cultivar')(e.target.value)}
            className={INPUT}
          >
            <option value="">—</option>
            {cultivares.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div>
          <label className={ROTULO_CAMPO}>Tratamento * (do cadastro)</label>
          <select
            value={f.tratamento}
            onChange={(e) => muda('tratamento')(e.target.value)}
            className={INPUT}
          >
            {tratamentos.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <div>
          <label className={ROTULO_CAMPO}>Embalagem *</label>
          <select
            value={f.embalagem}
            onChange={(e) => muda('embalagem')(e.target.value)}
            className={INPUT}
          >
            <option value="">—</option>
            {embalagens.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div>
          <label className={ROTULO_CAMPO}>Armazém *</label>
          {armazemFixo ? (
            <ArmazemFixo armazem={armazemFixo} />
          ) : (
            <SeletorArmazem valor={f.armazem} aoMudar={muda('armazem')} />
          )}
        </div>
        <div>
          <label className={ROTULO_CAMPO}>Bloco * (1–44)</label>
          <SeletorBloco valor={f.bloco} aoMudar={muda('bloco')} />
        </div>
        <div>
          <label className={ROTULO_CAMPO}>Quadra * (1 = parede)</label>
          <SeletorQuadra valor={f.quadra} aoMudar={muda('quadra')} />
        </div>
        <div>
          <label className={ROTULO_CAMPO}>Bags *</label>
          <input
            value={f.bags}
            onChange={(e) => muda('bags')(e.target.value)}
            inputMode="decimal"
            placeholder="0"
            className={INPUT}
          />
        </div>
        <label
          className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-sm sm:col-span-2 lg:col-span-4 ${
            descarte
              ? 'border-red-500 bg-red-50 text-red-800 dark:border-red-600 dark:bg-red-950/40 dark:text-red-300'
              : 'border-stone-300 dark:border-stone-700'
          }`}
        >
          <input
            type="checkbox"
            checked={descarte}
            onChange={(e) => setDescarte(e.target.checked)}
            className="h-5 w-5 accent-red-600"
          />
          <span>
            <b>É DESCARTE</b>
            <span className="block text-xs opacity-80">
              entra no mapa marcado como DESCARTE, em vermelho — não vai para carga
            </span>
          </span>
        </label>
        <div className="sm:col-span-2 lg:col-span-4">
          <label className={ROTULO_CAMPO}>Observações</label>
          <textarea
            value={f.observacao}
            onChange={(e) => muda('observacao')(e.target.value)}
            rows={2}
            maxLength={500}
            placeholder={descarte ? 'ex.: motivo do descarte, estado da embalagem…' : 'opcional'}
            className={INPUT}
          />
        </div>
        <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-4">
          <Botao tipo="submit" variante="primario" disabled={!valido || salvando}>
            {salvando ? 'Gravando…' : inicial ? 'Salvar alterações' : 'Adicionar fora da lista'}
          </Botao>
          <Botao onClick={aoCancelar}>Cancelar</Botao>
          {faltaEndereco && f.quadra && (
            <span className="self-center text-xs text-amber-700 dark:text-amber-400">
              Falta: {faltaEndereco}
            </span>
          )}
        </div>
      </form>
    </Cartao>
  )
}

// ================================================================
// Conferência: contado × SAP, com filtro por situação e CSV
// ================================================================

interface RecontagemInfo {
  id: string
  recontadoEm: string | null
  primeira: number | null
}

/** Descarte e observações dos lançamentos, por lote|tratamento|embalagem. */
interface ExtrasCombinacao {
  descarte: boolean
  observacoes: string[]
}

function ConferenciaCartao({
  inv, linhas, aberto, referencia, extras, recontagem,
}: {
  inv: api.InventarioLinha
  linhas: LinhaInventario[]
  aberto: boolean
  /** Contra o que se compara: a lista do SAP ou o mapa do armazém (13/10/2026). */
  referencia: 'SAP' | 'mapa'
  extras: Map<string, ExtrasCombinacao>
  /** Recontagem no físico (10/09/2026) — só com o inventário FECHADO. */
  recontagem?: {
    podeRecontar: boolean
    de: Map<string, RecontagemInfo>
    onRecontar: (resultadoId: string, bags: number) => void
  }
}) {
  const [busca, setBusca] = useState('')
  const [filtro, setFiltro] = useState<Set<SituacaoInventario>>(new Set())
  // linha em recontagem (chave lote|trat|emb) e o valor digitado
  const [recontando, setRecontando] = useState<string | null>(null)
  const [valorReconta, setValorReconta] = useState('')
  // só os cartões-resumo à vista; a lista completa abre sob demanda — com o
  // galpão inteiro ela passa de 700 linhas (pedido do Arion, 05/09/2026)
  const [mostrarLista, setMostrarLista] = useState(false)
  // inventário de um armazém compara com o MAPA: "fora do SAP" vira "fora do mapa"
  const ref = referencia === 'mapa' ? 'Mapa' : 'SAP'
  const rotulo = (sit: SituacaoInventario) =>
    sit === 'fora_do_sap' && referencia === 'mapa' ? 'Fora do mapa' : ROTULO_SITUACAO[sit]

  const porSituacao = useMemo(() => {
    const c = new Map<SituacaoInventario, number>()
    for (const l of linhas) c.set(l.situacao, (c.get(l.situacao) ?? 0) + 1)
    return c
  }, [linhas])

  const contadas = linhas.filter((l) => l.contado != null)
  const acuracidade =
    contadas.length === 0
      ? null
      : Math.round((contadas.filter((l) => l.situacao === 'bate').length / contadas.length) * 100)

  const visiveis = linhas.filter((l) => {
    if (filtro.size > 0 && !filtro.has(l.situacao)) return false
    const q = busca.trim().toLowerCase()
    if (!q) return true
    return [l.cultivar ?? '', l.lote, l.tratamento, l.embalagem].some((v) =>
      v.toLowerCase().includes(q),
    )
  })

  const alternarChip = (s: SituacaoInventario) =>
    setFiltro((f) => {
      const novo = new Set(f)
      if (novo.has(s)) novo.delete(s)
      else novo.add(s)
      return novo
    })

  return (
    <Cartao
      titulo={
        aberto
          ? `Conferência — ao vivo (contagem × ${referencia === 'mapa' ? 'mapa do armazém' : 'lista do SAP'} até agora)`
          : 'Conferência — resultado congelado no fechamento'
      }
      acoes={
        <Botao
          disabled={linhas.length === 0}
          onClick={() =>
            exportarCsv(`inventario-${inv.titulo.replace(/[^\p{L}\p{N}]+/gu, '-')}`, [
              ['Situação', 'Cultivar', 'Lote', 'Tratamento', 'Embalagem', 'Contado (bg)', `${ref} (bg)`, 'Diferença (bg)', 'Descarte', 'Observações'],
              ...linhas.map((l) => {
                const ex = extras.get(chaveInventario(l.lote, l.tratamento, l.embalagem))
                return [
                  rotulo(l.situacao),
                  l.cultivar ?? '',
                  l.lote,
                  l.tratamento,
                  l.embalagem,
                  l.contado ?? '',
                  l.sistema ?? '',
                  l.diferenca,
                  ex?.descarte ? 'SIM' : '',
                  ex?.observacoes.join(' | ') ?? '',
                ]
              }),
            ])
          }
        >
          Exportar CSV
        </Botao>
      }
    >
      {linhas.length === 0 ? (
        <Vazio>Nada pra comparar ainda — insira a lista e lance a contagem.</Vazio>
      ) : (
        <>
          <div className="mb-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
            {ORDEM_CHIPS.map((s) => {
              const qtd = porSituacao.get(s) ?? 0
              const ativo = filtro.has(s)
              return (
                <button
                  key={s}
                  onClick={() => {
                    alternarChip(s)
                    // tocar num cartão já abre a lista filtrada nele
                    setMostrarLista(true)
                  }}
                  // cartão ATIVO nunca desabilita: se a situação zerar com o
                  // filtro ligado, ainda dá pra desligá-lo (varredura 04/09)
                  disabled={qtd === 0 && !ativo}
                  title="Toque pra ver só esta situação na lista"
                  className={`rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-40 ${
                    ativo
                      ? 'border-green-700 bg-green-50 ring-1 ring-green-700 dark:bg-green-950/40'
                      : 'border-stone-200 hover:bg-stone-50 dark:border-stone-800 dark:hover:bg-stone-800/60'
                  }`}
                >
                  <span className={`block text-xl font-bold ${COR_NUMERO[s]}`}>
                    {inteiro(qtd)}
                  </span>
                  <span className="text-xs text-stone-500 dark:text-stone-400">
                    {rotulo(s)}
                  </span>
                </button>
              )
            })}
          </div>
          {acuracidade != null && (
            <p className="mb-3 text-xs text-stone-500 dark:text-stone-400">
              Acuracidade das contadas: <b>{acuracidade}%</b>
            </p>
          )}

          <button
            onClick={() => setMostrarLista((v) => !v)}
            className="mb-3 flex w-full items-center justify-between rounded-lg border border-stone-200 px-3 py-2.5 text-sm font-medium hover:bg-stone-50 dark:border-stone-800 dark:hover:bg-stone-800/60"
          >
            <span>
              Lista da conferência{' '}
              <span className="text-stone-500 dark:text-stone-400">
                ({inteiro(visiveis.length)} linha(s))
              </span>
            </span>
            <span className="text-xs text-stone-500 dark:text-stone-400">
              {mostrarLista ? '▴ esconder' : '▾ mostrar'}
            </span>
          </button>

          {mostrarLista && (
            <>
          <input
            value={busca}
            onChange={(e) => setBusca(e.target.value)}
            placeholder="Buscar cultivar, lote, tratamento…"
            className={`${INPUT} mb-3 max-w-sm`}
          />

          <Tabela
            cabecalho={[
              'Situação', 'Cultivar', 'Lote', 'Tratamento', 'Emb.', '#Contado', `#${ref}`, '#Diferença',
              ...(recontagem ? [''] : []),
            ]}
          >
            {visiveis.map((l) => {
              const chave = `${l.lote}|${l.tratamento}|${l.embalagem}`
              const info = recontagem?.de.get(chave)
              const ex = extras.get(chaveInventario(l.lote, l.tratamento, l.embalagem))
              return (
              <tr
                key={chave}
                className="border-t border-stone-100 dark:border-stone-800/60"
              >
                <td className="px-2 py-1.5">
                  <Tag cor={COR_SITUACAO[l.situacao]}>{rotulo(l.situacao)}</Tag>
                  {info?.recontadoEm && (
                    <span
                      title={`1ª contagem: ${info.primeira != null ? fmtBg(info.primeira) : 'não contado'} · recontado em ${dataHoraCurta(info.recontadoEm)}`}
                    >
                      <Tag cor="alerta" className="ml-1">recontado</Tag>
                    </span>
                  )}
                  {ex?.descarte && <Tag cor="perigo" className="ml-1">descarte</Tag>}
                  {ex && ex.observacoes.length > 0 && (
                    <span
                      className="mt-0.5 block max-w-56 truncate text-xs text-amber-700 dark:text-amber-400"
                      title={ex.observacoes.join('\n')}
                    >
                      obs: {ex.observacoes.join(' · ')}
                    </span>
                  )}
                </td>
                <td className="px-2 py-1.5">{l.cultivar ?? '—'}</td>
                <td className="px-2 py-1.5 font-mono text-xs">{l.lote}</td>
                <td className="px-2 py-1.5">{l.tratamento}</td>
                <td className="px-2 py-1.5 text-xs">{l.embalagem}</td>
                <td className="px-2 py-1.5 text-right">{fmtBg(l.contado)}</td>
                <td className="px-2 py-1.5 text-right">{fmtBg(l.sistema)}</td>
                <td
                  className={`px-2 py-1.5 text-right font-medium ${
                    l.situacao === 'bate'
                      ? 'text-stone-400'
                      : l.situacao === 'nao_contado'
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {fmtDif(l.diferenca)}
                </td>
                {recontagem && (
                  <td className="px-2 py-1.5 text-right">
                    {recontagem.podeRecontar && info?.id && (
                      recontando === chave ? (
                        <span className="flex items-center justify-end gap-1">
                          <input
                            value={valorReconta}
                            onChange={(e) => setValorReconta(e.target.value)}
                            inputMode="decimal"
                            placeholder="bags"
                            autoFocus
                            className="w-20 rounded-md border border-stone-300 px-2 py-1 text-right text-xs dark:border-stone-700 dark:bg-stone-800"
                          />
                          <Botao
                            variante="primario"
                            disabled={parseBags(valorReconta) == null}
                            onClick={() => {
                              const bags = parseBags(valorReconta)
                              if (bags == null) return
                              recontagem.onRecontar(info.id, bags)
                              setRecontando(null)
                              setValorReconta('')
                            }}
                          >
                            OK
                          </Botao>
                          <button
                            onClick={() => {
                              setRecontando(null)
                              setValorReconta('')
                            }}
                            className="rounded px-1.5 py-1 text-stone-400 hover:text-red-600"
                          >
                            ×
                          </button>
                        </span>
                      ) : (
                        <button
                          onClick={() => {
                            setRecontando(chave)
                            setValorReconta('')
                          }}
                          title="Contou de novo no físico? Grava o valor recontado nesta linha — a 1ª contagem fica no rastro"
                          className="rounded-md border border-stone-300 px-2.5 py-1.5 text-xs font-medium whitespace-nowrap hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800"
                        >
                          Recontar
                        </button>
                      )
                    )}
                  </td>
                )}
              </tr>
            )})}
          </Tabela>
          {visiveis.length === 0 && (
            <p className="mt-3 text-center text-sm text-stone-500">
              Nenhuma linha com esse filtro.
            </p>
          )}
            </>
          )}
        </>
      )}
    </Cartao>
  )
}
