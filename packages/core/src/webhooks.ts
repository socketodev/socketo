import { createWebhookSignature } from './auth'
import type { DispatchWebhookOptions, WebhookPayload } from './types'

const MAX_ATTEMPTS = 2
const RETRY_DELAY_MS = 1000

export async function dispatchWebhookEvent(
  options: DispatchWebhookOptions,
): Promise<void> {
  const {
    endpoints,
    appKey,
    appSecret,
    event,
    fetchFn = globalThis.fetch,
    timeoutMs = 5000,
    onError,
  } = options

  const matchingEndpoints = endpoints.filter(
    (ep) => ep.isEnabled !== false && ep.events.includes(event.name),
  )

  if (matchingEndpoints.length === 0) return

  const payload: WebhookPayload = {
    time_ms: Date.now(),
    events: [event],
  }
  const rawBody = JSON.stringify(payload)
  const signature = createWebhookSignature(rawBody, appSecret)

  await Promise.all(
    matchingEndpoints.map(async (ep) => {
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

          if (response.ok) return
          if (last || !(response.status === 429 || response.status >= 500)) {
            const statusText = response.statusText
              ? ` ${response.statusText}`
              : ''
            onError?.(
              new Error(
                `Webhook delivery to ${ep.url} failed with HTTP ${response.status}${statusText}`,
              ),
              ep,
            )
            return
          }
        } catch (err) {
          if (last) {
            onError?.(err instanceof Error ? err : new Error(String(err)), ep)
            return
          }
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
      }
    }),
  )
}
