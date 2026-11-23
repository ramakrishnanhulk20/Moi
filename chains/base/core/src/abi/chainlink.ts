// The AggregatorV3Interface calls this package makes, as listed in Chainlink's API reference.
// The stock price feeds and the Base sequencer uptime feed share it.

const roundOutputs = [
  { name: 'roundId', type: 'uint80' },
  { name: 'answer', type: 'int256' },
  { name: 'startedAt', type: 'uint256' },
  { name: 'updatedAt', type: 'uint256' },
  { name: 'answeredInRound', type: 'uint80' },
] as const

export const aggregatorV3Abi = [
  { type: 'function', name: 'latestRoundData', stateMutability: 'view', inputs: [], outputs: roundOutputs },
  {
    type: 'function',
    name: 'getRoundData',
    stateMutability: 'view',
    inputs: [{ name: '_roundId', type: 'uint80' }],
    outputs: roundOutputs,
  },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint8' }] },
  { type: 'function', name: 'description', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'string' }] },
] as const
