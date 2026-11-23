import { isAddress, isAddressEqual, type Address } from 'viem'

export type Ticker = 'AAPL' | 'AMZN' | 'GOOGL' | 'META' | 'MSFT' | 'MSTR' | 'NVDA' | 'SNDK' | 'SPCX' | 'TSLA'

/** One launch stock: its Base token, its Chainlink feed proxy and its Aero USDC pool. */
export type Stock = Readonly<{ ticker: Ticker; token: Address; feed: Address; pool: Address; tickSpacing: 10 }>

function stock(ticker: Ticker, token: Address, feed: Address, pool: Address): Stock {
  return Object.freeze({ ticker, token, feed, pool, tickSpacing: 10 })
}

/**
 * The ten stocks Moi launches with: each token, its Aero pool and its Chainlink feed, verified live by prove:quote.
 * Every pool trades USDC as token0 against the stock as token1 at tick spacing 10 on Aero's current CL factory.
 * The token's symbol never identifies it: Coinbase can rename a token, so everything keys on the address.
 */
export const LAUNCH_STOCKS: readonly Stock[] = Object.freeze([
  stock(
    'AAPL',
    '0xb200000000000000000000C2e324d24d7eEcd1fb',
    '0x787f13dEa48Db0897CbCDD985de77809D837F988',
    '0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6',
  ),
  stock(
    'AMZN',
    '0xb200000000000000000000d9192b6B456483C2E8',
    '0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295',
    '0x532e0F46d1e528507FC9454d5847C231f23bDDf6',
  ),
  stock(
    'GOOGL',
    '0xb2000000000000000000002D0BA3164cc74f58B7',
    '0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2',
    // One published list prints this pool with a letter in the wrong case; this is the checksummed form.
    '0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3',
  ),
  stock(
    'META',
    '0xb2000000000000000000008bC8786B856E61707C',
    '0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D',
    '0xd072410fa13D242e1d53721Bcf7AF02e3455DC96',
  ),
  stock(
    'MSFT',
    '0xB200000000000000000000Ab99cFa739E253872B',
    '0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c',
    '0x2740C0faAb738F6e346e545fDE02aEF9B1A01ee7',
  ),
  stock(
    'MSTR',
    '0xb2000000000000000000004884b426556b92883d',
    '0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a',
    '0x66DCd42E6314B287110922AE36cB2a8bdEECc153',
  ),
  stock(
    'NVDA',
    '0xb20000000000000000000078ee7ce2fE4908108C',
    '0x04689a41629776563E6822F76f2e57D148d28513',
    '0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC',
  ),
  stock(
    'SNDK',
    '0xb200000000000000000000397293Cb8cda9a10c5',
    '0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA',
    '0x2836e062a3fe75943a7F4A552E2365b98E414E75',
  ),
  stock(
    'SPCX',
    '0xb2000000000000000000007b9fcbd005511aCBd5',
    '0x6A634B235903C4ad6376892180d6fF8612e3Fa68',
    '0x880dB7Dda4407D99508574E680d067D1164B3cFE',
  ),
  stock(
    'TSLA',
    '0xb2000000000000000000001e800a7f5189430cD0',
    '0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4',
    '0x7A33000372f3F028f074182CCb9d16cBEEfBF920',
  ),
])

/**
 * The launch stock whose token is `address`, or undefined. Matches on the address alone, compared in one
 * normalized form (C32). A mixed-case address with a wrong checksum is treated as a typo and matches nothing.
 */
export function stockByToken(address: string): Stock | undefined {
  if (typeof address !== 'string' || !isAddress(address)) return undefined
  return LAUNCH_STOCKS.find((candidate) => isAddressEqual(candidate.token, address))
}

/**
 * True only when `candidate` is one of LAUNCH_STOCKS field for field, so a caller cannot pair a listed token
 * with a feed or pool of its own choosing.
 */
export function isLaunchStock(candidate: Stock): boolean {
  if (typeof candidate !== 'object' || candidate === null) return false
  const pinned = stockByToken(candidate.token)
  return (
    pinned !== undefined &&
    candidate.ticker === pinned.ticker &&
    typeof candidate.feed === 'string' &&
    typeof candidate.pool === 'string' &&
    isAddress(candidate.feed) &&
    isAddress(candidate.pool) &&
    isAddressEqual(candidate.feed, pinned.feed) &&
    isAddressEqual(candidate.pool, pinned.pool) &&
    candidate.tickSpacing === pinned.tickSpacing
  )
}
