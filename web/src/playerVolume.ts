const key = 'mediachat-player-volume'
type Level = { volume: number, muted: boolean }
const applied = new WeakMap<HTMLMediaElement, Level>()
let latest: Level | undefined

function readLevel() {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (typeof saved?.volume === 'number' && saved.volume >= 0 && saved.volume <= 1 &&
        typeof saved.muted === 'boolean') return saved as Level
  } catch {}
  return latest
}

function restore(player: HTMLMediaElement) {
  const saved = readLevel()
  if (saved) {
    player.muted = saved.muted
    player.volume = saved.volume
  }
  applied.set(player, { volume: player.volume, muted: player.muted })
}

function changed(player: HTMLMediaElement) {
  const last = applied.get(player)
  return last?.volume !== player.volume || last.muted !== player.muted
}

function save(this: HTMLMediaElement) {
  // Restoring a level also fires volumechange, sometimes after another player has opened.
  if (!changed(this)) return
  latest = { volume: this.volume, muted: this.muted }
  applied.set(this, latest)
  try { localStorage.setItem(key, JSON.stringify(latest)) } catch {}
}

function onPlay(this: HTMLMediaElement) {
  if (changed(this)) save.call(this)
  else restore(this)
}

export const vPlayerVolume = {
  mounted(player: HTMLMediaElement) {
    restore(player)
    player.addEventListener('volumechange', save)
    player.addEventListener('play', onPlay)
  },
  beforeUnmount(player: HTMLMediaElement) {
    save.call(player)
    player.removeEventListener('volumechange', save)
    player.removeEventListener('play', onPlay)
    applied.delete(player)
  },
}
