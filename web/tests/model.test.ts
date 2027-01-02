import { describe, expect, test } from 'bun:test'
import { isValidCapeDimensions, Wardrobe, type Custom, type Look } from '../src/model'

type DrawCall = { img: unknown, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number }

function mockCanvas(width = 720, height = 800) {
  const draws: DrawCall[] = []
  const ctx = {
    imageSmoothingEnabled: true,
    fillStyle: '',
    resetTransform() {},
    clearRect() {},
    translate() {},
    scale() {},
    rotate() {},
    transform() {},
    save() {},
    restore() {},
    beginPath() {},
    ellipse() {},
    fill() {},
    fillRect() {},
    drawImage(img: unknown, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number) {
      draws.push({ img, sx, sy, sw, sh, dx, dy, dw, dh })
    },
  }
  return {
    draws,
    canvas: {
      width,
      height,
      getContext: () => ctx,
    } as unknown as HTMLCanvasElement,
  }
}

function fakeTexture(width: number, height: number, name: string): Custom {
  return { name, image: { width, height } as unknown as ImageBitmap }
}

describe('cape validation and UV orientation', () => {
  test('validates proportional 2:1 cape sizes within 64x32..1024x512', () => {
    expect(isValidCapeDimensions(64, 32)).toBe(true)
    expect(isValidCapeDimensions(128, 64)).toBe(true)
    expect(isValidCapeDimensions(256, 128)).toBe(true)
    expect(isValidCapeDimensions(512, 256)).toBe(true)
    expect(isValidCapeDimensions(1024, 512)).toBe(true)
    expect(isValidCapeDimensions(32, 16)).toBe(false)
    expect(isValidCapeDimensions(64, 64)).toBe(false)
    expect(isValidCapeDimensions(128, 32)).toBe(false)
    expect(isValidCapeDimensions(2048, 1024)).toBe(false)
    expect(isValidCapeDimensions(100, 49)).toBe(false)
  })

  test('renders outer cape face from (1,1,10,16) scaled proportionally for HD capes', () => {
    for (const scale of [1, 2, 4, 8]) {
      const cape = fakeTexture(64 * scale, 32 * scale, `cape-${scale}x`)
      const look: Look = { skin: null, cape, wings: null, thin: false }
      const { canvas, draws } = mockCanvas()

      // Viewing from behind (angle=180) must sample outer face (1*s, 1*s, 10*s, 16*s), not inner (12*s, 1*s)
      expect(Wardrobe.draw(canvas, look, 180, 'cape', 0)).toBe(true)
      expect(draws).toHaveLength(1)
      expect(draws[0]).toMatchObject({
        img: cape.image,
        sx: 1 * scale,
        sy: 1 * scale,
        sw: 10 * scale,
        sh: 16 * scale,
      })

      // Viewing inner face (angle=0) must sample (12*s, 1*s, 10*s, 16*s)
      const inner = mockCanvas()
      expect(Wardrobe.draw(inner.canvas, look, 0, 'cape', 0)).toBe(true)
      expect(inner.draws).toHaveLength(1)
      expect(inner.draws[0]).toMatchObject({
        img: cape.image,
        sx: 12 * scale,
        sy: 1 * scale,
        sw: 10 * scale,
        sh: 16 * scale,
      })

      // Tile thumbnail also scales proportionally
      const thumb = mockCanvas(32, 32)
      expect(Wardrobe.tile(thumb.canvas, look, 'cape')).toBe(true)
      expect(thumb.draws[0]).toMatchObject({
        img: cape.image,
        sx: 1 * scale,
        sy: 1 * scale,
        sw: 10 * scale,
        sh: 16 * scale,
      })
    }
  })

  test('never renders cape and wings at the same time', () => {
    const skin = fakeTexture(64, 64, 'skin')
    const cape = fakeTexture(128, 64, 'cape')
    const wings = fakeTexture(64, 32, 'wings')
    const look: Look = { skin, cape, wings, thin: false }

    const wingsView = mockCanvas()
    expect(Wardrobe.draw(wingsView.canvas, look, 180, 'wings', 0)).toBe(true)
    expect(wingsView.draws.some(d => d.img === wings.image)).toBe(true)
    expect(wingsView.draws.some(d => d.img === cape.image)).toBe(false)

    const capeView = mockCanvas()
    expect(Wardrobe.draw(capeView.canvas, look, 180, 'cape', 0)).toBe(true)
    expect(capeView.draws.some(d => d.img === cape.image)).toBe(true)
    expect(capeView.draws.some(d => d.img === wings.image)).toBe(false)

    const skinView = mockCanvas()
    expect(Wardrobe.draw(skinView.canvas, look, 180, 'skin', 0)).toBe(true)
    expect(skinView.draws.some(d => d.img === cape.image)).toBe(true)
    expect(skinView.draws.some(d => d.img === wings.image)).toBe(false)
  })

  test('paints the cape over the lower body from rear angles', () => {
    const skin = fakeTexture(64, 64, 'skin')
    const cape = fakeTexture(1024, 512, 'cape')
    const look: Look = { skin, cape, wings: null, thin: false }
    for (const [yaw, pitch] of [[164, 8], [172, -12], [195, 25]]) {
      const { canvas, draws } = mockCanvas()
      Wardrobe.draw(canvas, look, yaw, 'cape', pitch)
      const capeIndex = draws.findIndex(draw => draw.img === cape.image)
      expect(capeIndex).toBeGreaterThan(0)
      expect(draws.slice(capeIndex).some(draw => draw.img === skin.image && draw.sh === 12)).toBe(false)
    }
  })
})
