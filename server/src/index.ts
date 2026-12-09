// AI Annotator bridge Worker: connects agents to a Chrome side panel over ConnectRPC.
// Each session is one Durable Object (SessionObject); this Worker only routes to it.

import { HOME_HTML } from './home'
import { parseToken, bearer } from './token'

export { SessionObject } from './session'

export interface Env {
  SESSIONS: DurableObjectNamespace
}

const OPEN_SESSION = '/annotator.v1.PanelService/OpenSession'
const RPC_PREFIXES = ['/annotator.v1.PanelService/', '/annotator.v1.AgentService/']

function unauthenticated(message: string): Response {
  return Response.json({ code: 'unauthenticated', message }, { status: 401 })
}

function sessionStub(env: Env, sessionId: string): DurableObjectStub | undefined {
  try {
    return env.SESSIONS.get(env.SESSIONS.idFromString(sessionId))
  } catch {
    return undefined
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)

    if (pathname === '/health') return new Response('OK')

    if (pathname === '/' && request.method === 'GET') {
      return new Response(HOME_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }

    if (pathname === OPEN_SESSION) return env.SESSIONS.get(env.SESSIONS.newUniqueId()).fetch(request)

    if (RPC_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
      const token = bearer(request.headers)
      const stub = token && sessionStub(env, token.sessionId)
      return stub ? stub.fetch(request) : unauthenticated('missing or malformed Authorization: Bearer <token>')
    }

    // Link pages and images: /s/<link token>[/shots|snips/<id>.png]
    const link = /^\/s\/([^/]+)(?:\/(?:shots|snips)\/[0-9a-f-]+\.png)?$/.exec(pathname)?.[1]
    if (link && request.method === 'GET') {
      const token = parseToken(link)
      const stub = token && sessionStub(env, token.sessionId)
      if (stub) return stub.fetch(request)
    }

    return new Response('not found', { status: 404 })
  },
} satisfies ExportedHandler<Env>
