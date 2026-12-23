import { createWebhookSignature } from './auth'
import type {
  DispatchWebhookOptions,
  WebhookEvent,
  WebhookPayload,
} from './types'

const MAX_ATTEMPTS = 2
const RETRY_DELAY_MS = 1000

// An endpoint's URL for an error message, without its query: a token there must not reach logs.
function displayUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return '(invalid URL)'
  }
}

// Collects the events raised in one turn of work (a socket closing in 50 presence channels raises
// 100) and hands them to send together, once the turn's synchronous code is done.
export function batchWebhookEvents(
  send: (events: Array<WebhookEvent>) => void,
): (event: WebhookEvent) => void {
  let pending: Array<WebhookEvent> = []
  return (event) => {
    pending.push(event)
    if (pending.length > 1) {
      return
    }
    queueMicrotask(() => {
      const events = pending
      pending = []
      send(events)
    })
  }
}

export async function dispatchWebhookEvents(
  options: DispatchWebhookOptions,
): Promise<void> {
  const {
    endpoints,
    appKey,
    appSecret,
    events,
    fetchFn = globalThis.fetch,
    timeoutMs = 5000,
    onError,
  } = options
  const time_ms = Date.now()

  await Promise.all(
    endpoints.map(async (ep) => {
      const matching = events.filter((event) => ep.events.includes(event.name))
      if (ep.isEnabled === false || matching.length === 0) {
        return
      }
      const payload: WebhookPayload = { time_ms, events: matching }
      const rawBody = JSON.stringify(payload)
      const signature = createWebhookSignature(rawBody, appSecret)

      // One retry, a second later, on 429, 5xx or a network error; other 4xx
      // fail at once. A retry sends the same body (same time_ms), so a receiver can
      // drop a duplicate.
      for (let attempt = 1; ; attempt += 1) {
        const last = attempt >= MAX_ATTEMPTS
        try {
          const response = await fetchFn(ep.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Pusher-Key': appKey,
              'X-Pusher-Signature': signature,
            },
            body: rawBody,
            signal: AbortSignal.timeout(timeoutMs),
          })

          if (response.ok) {
            return
          }
          if (last || !(response.status === 429 || response.status >= 500)) {
            const statusText = response.statusText
              ? ` ${response.statusText}`
              : ''
            onError?.(
              new Error(
                `Webhook delivery to ${displayUrl(ep.url)} failed with HTTP ${response.status}${statusText}`,
              ),
              ep,
            )
            return
          }
        } catch (error) {
          if (last) {
            onError?.(
              error instanceof Error ? error : new Error(String(error)),
              ep,
            )
            return
          }
        }
        await new Promise((resolve) => {
          setTimeout(resolve, RETRY_DELAY_MS)
        })
      }
    }),
  )
}
