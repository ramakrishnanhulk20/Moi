import { parseAbi } from 'viem'

// The few calls this package makes to Base's B20 precompiles, copied from base-std's IB20.sol, IERC8056.sol,
// IPolicyRegistry.sol and IB20Factory.sol. They are precompiles, so there is no
// compiled artifact to generate these from.
export const b20TokenAbi = parseAbi([
  'function policyId(bytes32 policyScope) view returns (uint64)',
  'function isPaused(uint8 feature) view returns (bool)',
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
])

export const policyRegistryAbi = parseAbi([
  'function isAuthorized(uint64 policyId, address account) view returns (bool)',
])

export const b20FactoryAbi = parseAbi(['function isB20Initialized(address token) view returns (bool)'])

// A token's refusal reaches the vault's caller as the token's own error, so these are decoded alongside the
// vault's errors when a simulated claim reverts.
export const b20ErrorsAbi = parseAbi([
  'error ContractPaused(uint8 feature)',
  'error PolicyForbids(bytes32 policyScope, uint64 policyId)',
  'error InvalidReceiver(address receiver)',
  'error InvalidSender(address sender)',
  'error InsufficientBalance(address sender, uint256 balance, uint256 needed)',
])
