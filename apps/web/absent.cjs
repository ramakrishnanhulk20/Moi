// Stands in for packages Privy's sign-in imports but Moi never uses: its Solana and Farcaster support. They are
// optional and not installed, so next.config.ts points each of them here. CommonJS on purpose: any name
// imported from this file is simply undefined, where an empty ES module would stop the build.
module.exports = {}
