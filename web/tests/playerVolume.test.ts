import { expect, test } from 'bun:test'
import { vPlayerVolume } from '../src/playerVolume'

function player() {
  const media = Object.assign(new EventTarget(), { volume: 1, muted: false }) as HTMLMediaElement
  vPlayerVolume.mounted(media)
  return media
}

test('shares volume, silence and mute across mounted and newly opened players', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let stored = 'invalid'
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => stored,
    setItem: (_: string, value: string) => { stored = value },
  } })
  try {
    const first = player()
    const second = player()
    expect(first.volume).toBe(1)
    first.volume = .26
    first.muted = true
    first.dispatchEvent(new Event('volumechange'))
    expect(JSON.parse(stored)).toEqual({ volume: .26, muted: true })
    second.dispatchEvent(new Event('play'))
    expect([second.volume, second.muted]).toEqual([.26, true])
    second.volume = 0
    second.muted = false
    vPlayerVolume.beforeUnmount(second)
    vPlayerVolume.beforeUnmount(first)
    const third = player()
    expect([third.volume, third.muted]).toEqual([0, false])
    vPlayerVolume.beforeUnmount(third)
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})
