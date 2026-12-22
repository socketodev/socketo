// Everything the local server knows, in memory (one app, gone on exit).

import { randomUUID } from 'node:crypto'

export type Platform = 'android' | 'ios'
export type Provider = 'fcm' | 'apns'

export interface PushTarget {
  readonly token: string
  readonly provider: Provider
  readonly sandbox: boolean
}

export interface Device extends PushTarget {
  readonly deviceId: string
  readonly userId: string
  readonly platform: Platform
  readonly updatedAt: number
}

// start.md → Register the device: registering one more removes the one with the oldest update.
const DEVICES_PER_USER = 20

export class State {
  readonly devices = new Map<string, Device>()
  readonly topics = new Map<string, Set<string>>()

  // A token is one phone: a new registration takes it over from any other device (start.md → Register the device).
  #dropToken(token: string, keep: string) {
    for (const device of this.devices.values()) {
      if (device.token === token && device.deviceId !== keep) {
        this.devices.delete(device.deviceId)
      }
    }
  }

  userDevices(userId: string): Array<Device> {
    return [...this.devices.values()].filter(
      (device) => device.userId === userId,
    )
  }

  registerDevice(
    userId: string,
    platform: Platform,
    target: PushTarget,
  ): string {
    const deviceId = randomUUID()
    this.#dropToken(target.token, deviceId)
    this.devices.set(deviceId, {
      ...target,
      deviceId,
      userId,
      platform,
      updatedAt: Date.now(),
    })
    const owned = this.userDevices(userId).sort(
      (a, b) => a.updatedAt - b.updatedAt,
    )
    for (const device of owned.slice(
      0,
      Math.max(0, owned.length - DEVICES_PER_USER),
    )) {
      this.devices.delete(device.deviceId)
    }
    return deviceId
  }

  // http-api.md → Import devices: null when the token is already registered, or the user has
  // DEVICES_PER_USER devices; nothing is taken over or removed for an import.
  importDevice(
    userId: string,
    platform: Platform,
    target: PushTarget,
  ): string | null {
    const known = [...this.devices.values()].some(
      (device) => device.token === target.token,
    )
    return known || this.userDevices(userId).length >= DEVICES_PER_USER
      ? null
      : this.registerDevice(userId, platform, target)
  }

  // false when the device is not this user's (or gone), or an APNs token for an Android device.
  updateDevice(userId: string, deviceId: string, target: PushTarget): boolean {
    const device = this.devices.get(deviceId)
    if (
      device?.userId !== userId ||
      (target.provider === 'apns' && device.platform !== 'ios')
    ) {
      return false
    }
    this.#dropToken(target.token, deviceId)
    this.devices.set(deviceId, { ...device, ...target, updatedAt: Date.now() })
    return true
  }

  unregisterDevice(userId: string, deviceId: string) {
    if (this.devices.get(deviceId)?.userId === userId) {
      this.devices.delete(deviceId)
    }
  }

  unregisterUserDevices(userId: string) {
    for (const device of this.userDevices(userId)) {
      this.devices.delete(device.deviceId)
    }
  }

  subscribe(topic: string, userId: string) {
    const subscribers = this.topics.get(topic) ?? new Set()
    subscribers.add(userId)
    this.topics.set(topic, subscribers)
  }

  unsubscribe(topic: string, userId: string) {
    this.topics.get(topic)?.delete(userId)
  }
}
