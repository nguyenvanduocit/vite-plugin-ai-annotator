// Tokens are `<session id>.<secret>`: the Worker routes on the session id (a
// Durable Object id), the session object checks the secret.

export interface Token {
  sessionId: string
  secret: string
}

/** 32 random bytes as hex. */
export function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function parseToken(token: string): Token | undefined {
  const [sessionId, secret, ...rest] = token.split('.')
  if (!sessionId || !secret || rest.length > 0) return undefined
  if (!/^[0-9a-f]{64}$/.test(sessionId) || !/^[0-9a-f]{64}$/.test(secret)) return undefined
  return { sessionId, secret }
}

export function bearer(headers: Headers): Token | undefined {
  const value = headers.get('Authorization')
  return value?.startsWith('Bearer ') ? parseToken(value.slice('Bearer '.length).trim()) : undefined
}

/** Constant-time comparison of two hex secrets. */
export function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
