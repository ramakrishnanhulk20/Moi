const NAME = /^[A-Za-z]{1,48}$/
const MAX_DEPTH = 6

/**
 * What kind of thing was thrown, for a log line: each error's class name down its chain of causes, with the
 * status of a failed HTTP request beside the error that carries it, as in
 * `ContractFunctionExecutionError < HttpRequestError 429`. Never a message: a message can hold an RPC address
 * with a key in it, or text an upstream service wrote. A thrown value with no usable name is 'unknown'.
 */
export function failureKind(error: unknown): string {
  const seen: string[] = []
  let node: unknown = error
  for (let depth = 0; depth < MAX_DEPTH && typeof node === 'object' && node !== null; depth += 1) {
    const { name, status, cause } = node as { name?: unknown; status?: unknown; cause?: unknown }
    if (typeof name === 'string' && NAME.test(name)) {
      seen.push(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? `${name} ${status}` : name)
    }
    node = cause
  }
  return seen.length === 0 ? 'unknown' : seen.join(' < ')
}
