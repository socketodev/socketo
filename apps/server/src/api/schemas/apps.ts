import {
  isValidChannelName,
  isValidEventName,
  isValidSocketId,
} from '@socketo/core'
import { z } from 'zod'

// Pusher's HTTP API limits, so code tested here behaves the same on Pusher.
const CHANNEL_LIMIT = 100
const eventName = z.string().refine((name) => isValidEventName(name), {
  message: 'Invalid event name',
})
const channelName = z
  .string()
  .refine((channel) => isValidChannelName(channel), {
    message: 'Invalid channel name',
  })
const socketId = z.string().refine((id) => isValidSocketId(id), {
  message: 'Invalid socket_id',
})

export const querySchema = z
  .object({
    auth_key: z.string(),
    auth_timestamp: z.string(),
    auth_version: z.string(),
    auth_signature: z.string(),
    body_md5: z.string().optional(),
  })
  .catchall(z.string())

export const eventSchema = z
  .object({
    name: eventName,
    channels: z.array(channelName).nonempty().max(CHANNEL_LIMIT).optional(),
    channel: channelName.optional(),
    data: z.string(),
    socket_id: socketId.optional(),
    info: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.channels && !data.channel) {
      ctx.addIssue({
        code: 'custom',
        message: 'Either channels or channel is required',
        path: ['channels'],
      })
    }
  })

export type Event = z.infer<typeof eventSchema>

export const batchEventSchema = z.object({
  batch: z
    .array(
      z.object({
        name: eventName,
        channel: channelName,
        data: z.string(),
        socket_id: socketId.optional(),
        info: z.string().optional(),
      }),
    )
    .nonempty()
    .max(10),
})

export type BatchEvent = z.infer<typeof batchEventSchema>
