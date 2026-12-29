import type { Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { serve as listen } from '@hono/node-server'
import type { App } from './app.ts'

/** Resolves when the server accepts connections, and rejects when it cannot use its address. */
export function startServer(app: App): Promise<AddressInfo> {
  const { serverHost, serverPort } = app.settings
  const { promise, resolve, reject } = Promise.withResolvers<AddressInfo>()

  const server = listen(
    {
      hostname: serverHost,
      port: serverPort,
      overrideGlobalObjects: false,
      async fetch(adapted, { incoming, outgoing }) {
        // The constructor of a native request refuses this method.
        if (adapted.method === 'TRACE') return new Response(null, { status: 501 })
        // The adapter's own object passes `instanceof Request`, but `new Request(object)` throws.
        const raw = new Request(adapted.url, {
          method: adapted.method,
          headers: adapted.headers,
          body: adapted.body,
          duplex: 'half',
          signal: adapted.signal,
        })
        const response = await app.handle(raw, { remoteAddress: incoming.socket.remoteAddress })
        // Else a busy client sends its next request on this connection, just when the server closes it.
        const isStopping = !server.listening
        if (isStopping) (outgoing as ServerResponse).setHeader('connection', 'close')
        return response
      },
    },
    (address) => {
      server.off('error', reject)
      resolve(address)
    },
  ) as Server
  server.once('error', reject)

  stopOnSignal(server, app)
  process.on('unhandledRejection', (error) => app.system.log('A promise was rejected, and nothing handled it.', error))
  return promise
}

const SWEEP_INTERVAL = 50

function stopOnSignal(server: Server, app: App): void {
  const stop = () => {
    // A second signal then ends the process, as Node does by default.
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)

    // `close` ends only the connections that are idle now, and not those that become idle later.
    const sweep = setInterval(() => server.closeIdleConnections(), SWEEP_INTERVAL)
    server.close(() => clearInterval(sweep))

    // Not cleared when the server has closed: a handler whose client has gone can still keep the process alive.
    const limit = app.settings.serverShutdownTimeout
    setTimeout(() => {
      server.closeAllConnections()
      app.system.log(`The server stopped after ${limit} seconds, while work was still in progress.`)
      process.exit(0)
    }, limit * 1000).unref()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}
