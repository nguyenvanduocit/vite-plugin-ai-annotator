// The side panel's session on the bridge server: open it, keep the Subscribe
// stream alive, run each command and send back its outcome.
import { Code, ConnectError, createClient } from '@connectrpc/connect'
import { createConnectTransport } from '@connectrpc/connect-web'
import { PanelService, type Snip, type SnipStyles } from '../../gen/annotator/v1/bridge_pb'
import { execute } from './commands'

export type BridgeStatus = 'connecting' | 'live' | 'reconnecting' | 'expired' | 'closed'

export interface Bridge {
  putSnips(snips: Snip[]): Promise<void>
  putSnipImage(snipId: string, png: Uint8Array): Promise<void>
  putSnipStyles(snipId: string, styles: SnipStyles): Promise<void>
  /** Freezes the picks into a bucket with its own agent link. */
  createBucket(title: string, snips: Snip[]): Promise<{ bucketId: string; link: string }>
  revokeBucket(bucketId: string): Promise<void>
  close(): void
}

const RECONNECT_DELAY_MS = 2000

export async function openBridge(serverUrl: string, onStatus: (status: BridgeStatus) => void): Promise<Bridge> {
  const client = createClient(PanelService, createConnectTransport({ baseUrl: serverUrl, useBinaryFormat: true }))
  onStatus('connecting')
  const { panelSecret } = await client.openSession({})
  const headers = { Authorization: `Bearer ${panelSecret}` }
  const abort = new AbortController()

  const subscribeLoop = async (): Promise<void> => {
    while (!abort.signal.aborted) {
      try {
        const stream = client.subscribe({}, { headers, signal: abort.signal })
        onStatus('live')
        for await (const { command } of stream) {
          if (!command || command.action.case === 'keepalive') continue
          void execute(command.action)
            .then((result) => client.complete({ commandId: command.id, result }, { headers }))
            .catch((error: unknown) => console.error('[annotator] complete failed', error))
        }
      } catch (error) {
        if (abort.signal.aborted) break
        if (ConnectError.from(error).code === Code.Unauthenticated) {
          onStatus('expired')
          return
        }
      }
      if (abort.signal.aborted) break
      onStatus('reconnecting')
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS))
    }
    onStatus('closed')
  }
  void subscribeLoop()

  return {
    putSnips: async (snips) => {
      await client.putSnips({ snips }, { headers })
    },
    putSnipImage: async (snipId, png) => {
      await client.putSnipImage({ snipId, png }, { headers })
    },
    putSnipStyles: async (snipId, styles) => {
      await client.putSnipStyles({ snipId, styles }, { headers })
    },
    createBucket: async (title, snips) => {
      const { bucketId, link } = await client.createBucket({ title, snips }, { headers })
      return { bucketId, link }
    },
    revokeBucket: async (bucketId) => {
      await client.revokeBucket({ bucketId }, { headers })
    },
    close: () => abort.abort(),
  }
}
