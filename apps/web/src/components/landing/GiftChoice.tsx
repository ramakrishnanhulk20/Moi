'use client'

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { STOCK_SOURCES, readStockReply, type StockChoice, type StockSource } from '@/lib/stockFeed.ts'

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

function useStockFeed(): StockFeed {
  const [feed, setFeed] = useState<StockFeed>({ state: 'loading' })

  useEffect(() => {
    let live = true
    const read = async () => {
      const stocks = (await Promise.all(STOCK_SOURCES.map(readSource))).flat()
      if (!live) return
      // A failed read keeps the list already on screen: a price a minute old beats an empty card.
      setFeed((shown) => (stocks.length > 0 ? { state: 'ready', stocks } : shown.state === 'ready' ? shown : { state: 'error' }))
    }
    const readIfSeen = () => {
      if (document.visibilityState === 'visible') void read()
    }
    void read()
    const timer = window.setInterval(readIfSeen, REFRESH_MS)
    document.addEventListener('visibilitychange', readIfSeen)
    return () => {
      live = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', readIfSeen)
    }
  }, [])

  return feed
}

export function GiftChoiceProvider({ children }: { children: ReactNode }) {
  const feed = useStockFeed()
  const [pickedId, setPickedId] = useState<string | null>(null)
  const [amountUsd, setAmountUsd] = useState<number>(AMOUNTS_USD[1])

  const choice = useMemo<GiftChoice>(() => {
    const stocks = feed.state === 'ready' ? feed.stocks : []
    // Until the visitor picks, the gift holds the first stock that has a price.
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
