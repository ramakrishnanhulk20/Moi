'use client'

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { STOCK_SOURCES, readStockReply, sortStocks, type StockChoice, type StockSource } from '@/lib/stockFeed.ts'

// The price lists are shared for 30 seconds by the server, so asking more often would only read the same answer.
const REFRESH_MS = 30_000

/** The dollar amounts the landing page offers. Each is within what one gift may hold. */
export const AMOUNTS_USD = Object.freeze([10, 25, 50, 100] as const)

/** The stocks on offer: still loading, ready, or not readable from any chain. */
export type StockFeed = Readonly<{ state: 'loading' } | { state: 'ready'; stocks: readonly StockChoice[] } | { state: 'error' }>

/** The stock and amount a visitor has picked. The gift in the hero and the cards under it read the same choice. */
export type GiftChoice = Readonly<{
  feed: StockFeed
  stock: StockChoice | undefined
  amountUsd: number
  pickStock: (id: string) => void
  pickAmount: (amountUsd: number) => void
}>

const Choice = createContext<GiftChoice | null>(null)

async function readSource(source: StockSource): Promise<StockChoice[]> {
  try {
    const response = await fetch(source.path, { headers: { accept: 'application/json' } })
    if (!response.ok) return []
    return readStockReply(await response.json(), source) ?? []
  } catch {
    return []
  }
}

// What each chain's list last read as, and which chains have answered at least once. A chain that fails keeps its
// last list on screen: a price a minute old beats an empty card.
type Lists = Readonly<{ bySource: Readonly<Record<string, readonly StockChoice[]>>; answered: readonly string[] }>

function useStockFeed(): StockFeed {
  const [lists, setLists] = useState<Lists>({ bySource: {}, answered: [] })
  // A slow answer must not overwrite a newer one that came back first.
  const asked = useRef(0)
  const applied = useRef<Record<string, number>>({})

  useEffect(() => {
    let live = true
    // Each chain is read on its own, so a slow one never holds the others back.
    const readOne = async (source: StockSource) => {
      asked.current += 1
      const turn = asked.current
      const stocks = await readSource(source)
      if (!live || turn < (applied.current[source.path] ?? 0)) return
      applied.current[source.path] = turn
      setLists((now) => ({
        bySource: stocks.length > 0 ? { ...now.bySource, [source.path]: stocks } : now.bySource,
        answered: now.answered.includes(source.path) ? now.answered : [...now.answered, source.path],
      }))
    }
    const read = () => {
      for (const source of STOCK_SOURCES) void readOne(source)
    }
    const readIfSeen = () => {
      if (document.visibilityState === 'visible') read()
    }
    read()
    const timer = window.setInterval(readIfSeen, REFRESH_MS)
    document.addEventListener('visibilitychange', readIfSeen)
    return () => {
      live = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', readIfSeen)
    }
  }, [])

  return useMemo<StockFeed>(() => {
    const stocks = sortStocks(Object.values(lists.bySource).flat())
    if (stocks.length > 0) return { state: 'ready', stocks }
    return lists.answered.length === STOCK_SOURCES.length ? { state: 'error' } : { state: 'loading' }
  }, [lists])
}

export function GiftChoiceProvider({ children }: { children: ReactNode }) {
  const feed = useStockFeed()
  const [pickedId, setPickedId] = useState<string | null>(null)
  const [amountUsd, setAmountUsd] = useState<number>(AMOUNTS_USD[1])

  const choice = useMemo<GiftChoice>(() => {
    const stocks = feed.state === 'ready' ? feed.stocks : []
    // Until the visitor picks, the gift holds the first stock of the sorted list that has a price.
    const stock = stocks.find((entry) => entry.id === pickedId) ?? stocks.find((entry) => entry.priceUsd8 !== null) ?? stocks[0]
    return { feed, stock, amountUsd, pickStock: setPickedId, pickAmount: setAmountUsd }
  }, [feed, pickedId, amountUsd])

  return <Choice.Provider value={choice}>{children}</Choice.Provider>
}

export function useGiftChoice(): GiftChoice {
  const choice = useContext(Choice)
  if (choice === null) throw new Error('useGiftChoice needs a GiftChoiceProvider above it.')
  return choice
}
