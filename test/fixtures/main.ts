import { createApp, run } from '../../src/index.ts'
import type { Middleware } from '../../src/index.ts'

const timing: Middleware = (request, next) => next(request)

const app = createApp({
  config: { trustedProxies: ['127.0.0.1'], trustedHosts: [] },
  routes: {
    web(route) {
      route
        .get('/', () => new Response('ok'))
        .name('home')
        .middleware(timing)
      route.get('/slow', async () => {
        console.log('slow started')
        await new Promise((resolve) => setTimeout(resolve, 500))
        return new Response('done')
      })
      route
        .get('/hang', () => {
          console.log('hang started')
          setInterval(() => {}, 1000)
          return new Promise(() => {})
        })
        .timeout(0)
      route.get('/raw', (request) => new Response(new Request(request.raw).url))
      route.get('/url', (request) => new Response(request.url.href))
      route.post('/echo', async (request) => {
        console.log('echo started')
        const { a } = await request.input()
        console.log('echo read')
        return new Response(String(String(a).length))
      })
      route.get('/late', () => {
        void Promise.reject(new Error('nobody waits for this'))
        return new Response('ok')
      })
      route.get('/name', () => new Response(app.settings.appName))
    },
    api(route) {
      route.get('/version', () => new Response('1'))
    },
  },
})

await run(app)
