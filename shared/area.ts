/** The shapes Chunky can fill. The corners are the ones Chunky uses itself, so the line on the map is where it really stops */
export const SHAPES = ['square', 'circle', 'rectangle', 'ellipse', 'diamond', 'triangle', 'pentagon', 'hexagon', 'star'] as const
export type Shape = (typeof SHAPES)[number]
/** The order chunks are made in */
export const ORDERS = ['region', 'concentric', 'spiral', 'loop'] as const
export type Order = (typeof ORDERS)[number]

/** Only these two have a second size. Chunky ignores it for the others */
export const hasTwoSizes = (shape: Shape) => shape === 'rectangle' || shape === 'ellipse'

export interface Area {
  x: number
  z: number
  radius: number
  /** How far it goes north and south, when that differs */
  radiusZ: number
  shape: Shape
}

/** The corners in blocks, in order. A circle gets enough of them to look round */
export function outline({ x, z, radius, radiusZ, shape }: Area): [number, number][] {
  const far = hasTwoSizes(shape) ? radiusZ : radius
  const ring = (count: number, from: number, size = 1) => Array.from({ length: count }, (_, i): [number, number] => {
    const turn = ((from + (i * 360) / count) * Math.PI) / 180
    return [x + Math.cos(turn) * radius * size, z + Math.sin(turn) * far * size]
  })
  if (shape === 'circle' || shape === 'ellipse') return ring(72, 0)
  if (shape === 'diamond') return ring(4, 0)
  if (shape === 'pentagon') return ring(5, 54)
  if (shape === 'hexagon') return ring(6, 0)
  if (shape === 'triangle') return [[x + radius, z + radius], [x - radius, z + radius], [x, z - radius]]
  if (shape === 'star') {
    const inner = ring(5, 90, Math.sin(Math.PI / 10) / Math.sin((3 * Math.PI) / 10))
    return ring(5, 54).flatMap((p, i) => [p, inner[i]!])
  }
  return [[x - radius, z - far], [x + radius, z - far], [x + radius, z + far], [x - radius, z + far]]
}

export function chunksIn(area: Area): number {
  const p = outline(area)
  const twice = p.reduce((sum, [x, z], i) => {
    const [nx, nz] = p[(i + 1) % p.length]!
    return sum + x * nz - nx * z
  }, 0)
  return Math.ceil(Math.abs(twice) / 2 / 256)
}
