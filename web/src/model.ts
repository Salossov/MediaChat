export type Part = 'skin' | 'cape' | 'wings'
export type LookSource = 'custom' | 'official'
export type Custom = { image: ImageBitmap, name: string, source?: string, kind?: LookSource }
export type Look = Record<Part, Custom | null> & { thin: boolean }
export const MAX_CAPE_WIDTH = 1024
export const MAX_CAPE_HEIGHT = 512
export function isValidCapeDimensions(width: number, height: number): boolean {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height)
    && width >= 64 && height >= 32
    && width <= MAX_CAPE_WIDTH && height <= MAX_CAPE_HEIGHT
    && width === height * 2
}
export interface HeadPose {
  yaw: number
  pitch: number
}
type Point = [number,number,number]
type Texture = ImageBitmap | HTMLCanvasElement
export const Wardrobe = (() => {
  const texture = (look: Look, part: Part): Texture | null => look[part]?.image ?? null
  function tile(canvas: HTMLCanvasElement, look: Look, part: Part): boolean {
    const g = canvas.getContext('2d')!
    g.imageSmoothingEnabled = false
    g.clearRect(0, 0, canvas.width, canvas.height)
    const img = texture(look, part)
    if (!img) return false
    if (part === 'skin') {
      for (const x of [8, 40]) g.drawImage(img, x, 8, 8, 8, 0, 0, canvas.width, canvas.height)
    } else if (part === 'cape') {
      const ux = img.width / 64, uy = img.height / 32
      g.drawImage(img, ux, uy, 10 * ux, 16 * uy, 7, 0, 18, 32)
    } else {
      for (let j = 0; j < 2; j++) {
        g.save()
        if (j) { g.translate(32, 0); g.scale(-1, 1) }
        g.translate(5, 2); g.rotate(.18)
        g.drawImage(img, 36, 2, 10, 20, 0, 0, 12, 26)
        g.restore()
      }
    }
    return true
  }
  function draw(canvas: HTMLCanvasElement, look: Look, degrees: number, part: Part, pitch = 8, head?: HeadPose): boolean {
    const g = canvas.getContext('2d')!
    g.resetTransform()
    g.clearRect(0, 0, canvas.width, canvas.height)
    const body = texture(look, 'skin')
    const cape = texture(look, 'cape')
    const wings = texture(look, 'wings')
    const drawAccessoryOnly = !body && ((part === 'cape' && !!cape) || (part === 'wings' && !!wings))
    if (!body && !drawAccessoryOnly) return false

    const scale = Math.min(canvas.width / 36, canvas.height / 40)
    g.translate(canvas.width / 2, canvas.height / 2)
    g.scale(scale, scale)
    g.imageSmoothingEnabled = false
    const angle = degrees * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle)
    const tilt = Math.max(-35, Math.min(45, pitch)) * Math.PI / 180, cp = Math.cos(tilt), sp = Math.sin(tilt)
    const shadowAlpha = Math.max(0, Math.min(1, (tilt + 0.12) / 0.25))
    if (shadowAlpha > 0) {
      g.fillStyle = `rgba(12,11,32,${(0.6 * shadowAlpha).toFixed(3)})`
      g.beginPath(); g.ellipse(0, 16 * cp, 9, Math.max(1.2, 1.8 + Math.max(0, sp - 0.14) * 7), 0, 0, Math.PI * 2); g.fill()
    }
    const project = ([x, y, z]: Point) => {
      const x1 = x * c - z * s, z1 = z * c + x * s
      return [x1, y * cp + z1 * sp, z1 * cp - y * sp]
    }
    const headYaw = ((head?.yaw ?? 0) * Math.PI) / 180
    const headPitch = ((head?.pitch ?? 0) * Math.PI) / 180
    const hasHeadPose = Math.abs(headYaw) > 1e-5 || Math.abs(headPitch) > 1e-5
    const chy = Math.cos(headYaw), shy = Math.sin(headYaw)
    const chp = Math.cos(headPitch), shp = Math.sin(headPitch)
    const projectHead = ([x, y, z]: Point) => {
      // Rotate head around the neck pivot [0, -8, 0] in body space.
      const ny = y + 8
      const py = ny * chp + z * shp
      const pz = z * chp - ny * shp
      const yx = x * chy - pz * shy
      const yz = pz * chy + x * shy
      return project([yx, -8 + py, yz])
    }
    type Face = { depth: number, paint: () => void }
    const bodyFaces: Face[] = [], headFaces: Face[] = [], accessoryFaces: Face[] = []
    function box(img: Texture | null, center: Point, w: number, h: number, d: number, u: number, v: number, extra = 0, roll = 0, mirror = false, projector = project, faces = bodyFaces) {
      const X = w / 2 + extra, Y = h / 2 + extra, Z = d / 2 + extra
      const point = (x: number, y: number, z: number) => projector([center[0] + x * Math.cos(roll) - y * Math.sin(roll), center[1] + y * Math.cos(roll) + x * Math.sin(roll), center[2] + z])
      function face(a: Point, b: Point, e: Point, tx: number, ty: number, tw: number, th: number, shade: number) {
        const [ax, ay, az] = point(...a), [bx, by, bz] = point(...b), [ex, ey, ez] = point(...e)
        if ((bx - ax) * (ey - ay) - (by - ay) * (ex - ax) <= 0.001) return
        faces.push({
          depth: (bz + ez) / 2,
          paint() {
            g.save()
            g.transform((bx - ax) / tw, (by - ay) / tw, (ex - ax) / th, (ey - ay) / th, ax, ay)
            if (mirror) { g.translate(tw, 0); g.scale(-1, 1) }
            if (img) g.drawImage(img, u + tx, v + ty, tw, th, 0, 0, tw, th)
            else { g.fillStyle = '#9291a2'; g.fillRect(0, 0, tw, th) }
            if (shade && !extra) { g.fillStyle = 'rgba(12,10,32,' + shade + ')'; g.fillRect(0, 0, tw, th) }
            g.restore()
          }
        })
      }
      face([-X, -Y, Z], [X, -Y, Z], [-X, Y, Z], d, d, w, h, 0)
      face([X, -Y, -Z], [-X, -Y, -Z], [X, Y, -Z], 2 * d + w, d, w, h, .04)
      face([-X, -Y, -Z], [-X, -Y, Z], [-X, Y, -Z], 0, d, d, h, .24)
      face([X, -Y, Z], [X, -Y, -Z], [X, Y, Z], w + d, d, d, h, .2)
      face([-X, -Y, -Z], [X, -Y, -Z], [-X, -Y, Z], d, 0, w, d, 0)
      face([-X, Y, Z], [X, Y, Z], [-X, Y, -Z], d + w, 0, w, d, .3)
    }
    // Minecraft rotates cloak 180 deg around Y: outer visible face (-Z in player space) maps to (1,1,10,16),
    // inner face (+Z against player back) maps to (12,1,10,16), sides swap, and UVs scale proportionally for 2:1 HD capes.
    function capeBox(img: Texture, center: Point, w: number, h: number, d: number) {
      const X = w / 2, Y = h / 2, Z = d / 2
      const ux = img.width / 64, uy = img.height / 32
      const point = (x: number, y: number, z: number) => project([center[0] + x, center[1] + y, center[2] + z - (y + Y) * .1])
      function face(a: Point, b: Point, e: Point, tx: number, ty: number, tw: number, th: number, shade: number) {
        const [ax, ay, az] = point(...a), [bx, by, bz] = point(...b), [ex, ey, ez] = point(...e)
        if ((bx - ax) * (ey - ay) - (by - ay) * (ex - ax) <= 0.001) return
        accessoryFaces.push({
          depth: (bz + ez) / 2,
          paint() {
            g.save()
            g.transform((bx - ax) / tw, (by - ay) / tw, (ex - ax) / th, (ey - ay) / th, ax, ay)
            g.drawImage(img, tx * ux, ty * uy, tw * ux, th * uy, 0, 0, tw, th)
            if (shade) { g.fillStyle = 'rgba(12,10,32,' + shade + ')'; g.fillRect(0, 0, tw, th) }
            g.restore()
          }
        })
      }
      face([X, -Y, -Z], [-X, -Y, -Z], [X, Y, -Z], d, d, w, h, .04)
      face([-X, -Y, Z], [X, -Y, Z], [-X, Y, Z], 2 * d + w, d, w, h, 0)
      face([X, -Y, Z], [X, -Y, -Z], [X, Y, Z], 0, d, d, h, .2)
      face([-X, -Y, -Z], [-X, -Y, Z], [-X, Y, -Z], w + d, d, d, h, .24)
      face([X, -Y, Z], [-X, -Y, Z], [X, -Y, -Z], d, 0, w, d, 0)
      face([X, Y, -Z], [-X, Y, -Z], [X, Y, Z], d + w, 0, w, d, .3)
    }
    if (body) {
      const thin = look.thin ? 3 : 4
      function layer(position: Point, w: number, h: number, d: number, x: number, y: number, u: number, v: number, projector = project, faces = bodyFaces) {
        box(body!, position, w, h, d, x, y, 0, 0, false, projector, faces)
        box(body!, position, w, h, d, u, v, h === 8 ? .35 : .18, 0, false, projector, faces)
      }
      layer([0, -12, 0], 8, 8, 8, 0, 0, 32, 0, hasHeadPose ? projectHead : project, headFaces)
      layer([0, -2, 0], 8, 12, 4, 16, 16, 16, 32)
      layer([-4 - thin / 2, -2, 0], thin, 12, 4, 40, 16, 40, 32)
      layer([4 + thin / 2, -2, 0], thin, 12, 4, 32, 48, 48, 48)
      layer([-2, 10, 0], 4, 12, 4, 0, 16, 0, 32)
      layer([2, 10, 0], 4, 12, 4, 16, 48, 0, 48)
    }
    if (part === 'wings') {
      const z = body ? -4 : 0
      for (const side of [-1, 1]) box(wings, [side * 6.4, 2, z], 10, 20, 2, 22, 0, 0, -side * .28, side === 1, project, accessoryFaces)
    } else if (cape) {
      capeBox(cape, [0, 0, body ? -2.85 : 0], 10, 16, 1)
    }
    const paint = (faces: Face[]) => faces.sort((a, b) => a.depth - b.depth).forEach(face => face.paint())
    // The torso and limbs lie entirely in front of the accessory. Sort the two groups across
    // that plane so a long leg face cannot paint over the cape when viewed from behind.
    if (c >= 0) paint(accessoryFaces)
    if (accessoryFaces.length && c < 0 && sp > 0) {
      paint(bodyFaces)
      paint(accessoryFaces)
      paint(headFaces)
    } else {
      paint(bodyFaces.concat(headFaces))
      if (c < 0) paint(accessoryFaces)
    }
    return true
  }
  return { draw, tile, texture }
})()
