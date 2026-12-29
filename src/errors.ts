import { STATUS_CODES } from 'node:http'
import { inspect } from 'node:util'
import type { App } from './app.ts'
import type { Request } from './request.ts'

export class HttpError extends Error {
  readonly status: number
  readonly headers: Record<string, string>

  constructor(status: number, message = STATUS_CODES[status] ?? 'Error', headers: Record<string, string> = {}) {
    super(message)
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError(`An HTTP error needs a status from 400 to 599, not ${status}.`)
    }
    this.name = 'HttpError'
    this.status = status
    this.headers = Object.fromEntries(new Headers(headers))
  }
}

/** A failure that the user can repair. A command shows it without a stack. */
export class CommandError extends Error {}

export function abort(status: number, message?: string): never {
  throw new HttpError(status, message)
}

/** Never throws, so that every failure still gets an answer. */
export function renderError(error: unknown, request: Request, app: App): Response {
  if (error instanceof HttpError) return errorResponse(request, error.status, error.message, error.headers)

  const stoppedByDeadline = request.signal.aborted && error instanceof Error && error.cause === request.signal.reason
  if (!stoppedByDeadline) app.system.log(`${request.method} ${request.url.pathname} failed.`, error)

  if (!app.settings.appDebug) return errorResponse(request, 500, 'Server Error')
  if (wantsJson(request)) return errorResponse(request, 500, textOf(error))
  return errorResponse(request, 500, 'Server Error', {}, inspect(error))
}

function textOf(error: unknown): string {
  return error instanceof Error && typeof error.message === 'string' ? error.message : inspect(error)
}

function errorResponse(
  request: Request,
  status: number,
  message: string,
  headers: Record<string, string> = {},
  details?: string,
): Response {
  if (wantsJson(request)) return Response.json({ message }, { status, headers })

  return new Response(errorPage(status, message, details), {
    status,
    headers: { ...headers, 'content-type': 'text/html; charset=utf-8' },
  })
}

function wantsJson(request: Request): boolean {
  const { pathname } = request.url
  if (pathname === '/api' || pathname.startsWith('/api/')) return true
  return !request.headers.has('x-inertia') && prefersJson(request.headers.get('accept') ?? '')
}

function prefersJson(accept: string): boolean {
  let preferred = ''
  let highest = 0
  for (const range of accept.toLowerCase().split(',')) {
    const [type = '', ...parameters] = range.split(';').map((part) => part.trim())
    const quality = parameters.find((parameter) => parameter.startsWith('q='))
    const weight = quality === undefined ? 1 : Number(quality.slice('q='.length))
    if (weight > highest) {
      preferred = type
      highest = weight
    }
  }
  return preferred.endsWith('/json') || preferred.endsWith('+json')
}

function errorPage(status: number, message: string, details?: string): string {
  const title = `${status} ${escapeHtml(message)}`
  const stack = details === undefined ? '' : `<pre>${escapeHtml(details)}</pre>\n`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
</head>
<body>
<h1>${title}</h1>
${stack}</body>
</html>
`
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character)
}
