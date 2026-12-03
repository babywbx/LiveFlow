import { describe, expect, it } from 'vitest'

import {
  createDanmakuEngine,
  DanmakuRendererError,
  type DanmakuEngine,
  type DanmakuLayout,
  type DanmakuMeasurement,
  type DanmakuMessage,
  type DanmakuPolicy,
  type DanmakuRenderer,
  type DanmakuRenderFrame,
  type DanmakuRenderPosition,
  type DanmakuViewport,
} from '../../src/danmaku/index.js'
import { CONTRACT_VERSION } from '../../src/index.js'
import { FakeClock } from '../fixtures/fake-clock.js'

class SizedRenderer implements DanmakuRenderer {
  readonly frames: DanmakuRenderFrame[] = []
  readonly lanes = new Map<string, number>()
  width = 50
  height = 20
  perCall = Number.POSITIVE_INFINITY
  failing = false
  viewportWidth = 0
  readonly measuredAt: number[] = []

  measure(messages: readonly DanmakuMessage[]): readonly DanmakuMeasurement[] {
    if (this.failing) throw new Error('measure failed')
    this.measuredAt.push(this.viewportWidth)
    return messages
      .slice(0, this.perCall)
      .map((message) => ({ id: message.id, width: this.width, height: this.height }))
  }

  render(frame: DanmakuRenderFrame): void {
    this.frames.push(frame)
    for (const item of frame.mounts) this.lanes.set(item.message.id, item.lane)
  }

  resize(viewport: DanmakuViewport): void {
    this.viewportWidth = viewport.width
  }

  setPaused(): void {}

  destroy(): void {}

  rows(): Map<string, DanmakuRenderPosition> {
    const rows = new Map<string, DanmakuRenderPosition>()
    for (const frame of this.frames) {
      for (const id of frame.unmounts) rows.delete(id)
      for (const item of frame.mounts) {
        rows.set(item.message.id, { id: item.message.id, x: item.x, y: item.y })
      }
      for (const update of frame.updates) rows.set(update.id, update)
    }
    return rows
  }
}

interface Fixture {
  readonly clock: FakeClock
  readonly renderer: SizedRenderer
  readonly engine: DanmakuEngine
}

function message(id: string): DanmakuMessage {
  return { id, receivedAt: 0, text: id, mode: 'scroll', priority: 0 }
}

function createFixture(
  height: number,
  policy: Partial<DanmakuPolicy> = {},
  layout: DanmakuLayout = 'lanes',
  maxMountsPerFrame = 8,
): Fixture {
  const clock = new FakeClock()
  const renderer = new SizedRenderer()
  const engine = createDanmakuEngine({
    contractVersion: CONTRACT_VERSION,
    renderer,
    clock,
    layout,
    viewport: { width: 400, height },
    limits: { maxMountsPerFrame },
    policy: { laneHeight: 20, laneGap: 10, stackGap: 4, stackGlideMs: 0, ...policy },
  })
  return { clock, renderer, engine }
}

function row(fixture: Fixture, id: string): DanmakuRenderPosition {
  const position = fixture.renderer.rows().get(id)
  if (position === undefined) throw new Error(`Missing row ${id}.`)
  return position
}

describe('danmaku remeasure on resize', () => {
  it('keeps the left edge of a scrolling message and reports its new width', () => {
    const fixture = createFixture(20)
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(992)
    const before = row(fixture, 'a').x

    fixture.renderer.width = 80
    fixture.engine.resize({ width: 400, height: 20 }, undefined, { remeasure: true })

    expect(row(fixture, 'a').x).toBeCloseTo(before, 6)
    expect(row(fixture, 'a').width).toBe(80)
    fixture.clock.advanceBy(16)
    expect(row(fixture, 'a').width).toBeUndefined()
    fixture.engine.destroy()
  })

  it('keeps the left edge in the fixed duration mode as well', () => {
    const fixture = createFixture(20, { scrollDurationMs: 4_000 })
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(992)
    const before = row(fixture, 'a').x

    fixture.renderer.width = 120
    fixture.engine.resize({ width: 400, height: 20 }, undefined, { remeasure: true })

    expect(row(fixture, 'a').x).toBeCloseTo(before, 6)
    fixture.clock.advanceBy(16)
    expect(row(fixture, 'a').x).toBeLessThan(before)
    fixture.engine.destroy()
  })

  it('measures every visible message even when the renderer caps each call', () => {
    const fixture = createFixture(60, {}, 'lanes', 4)
    fixture.renderer.perCall = 1
    for (const id of ['a', 'b', 'c']) fixture.engine.push(message(id))
    fixture.clock.advanceBy(64)

    fixture.renderer.width = 70
    fixture.engine.resize({ width: 400, height: 60 }, undefined, { remeasure: true })

    const updates = fixture.renderer.frames.at(-1)?.updates ?? []
    expect(updates.map((update) => [update.id, update.width])).toEqual([
      ['a', 70],
      ['b', 70],
      ['c', 70],
    ])
    fixture.engine.destroy()
  })

  it('pushes a leading message back so a grown trailing one keeps its gap', () => {
    const fixture = createFixture(20, { scrollOverlapStartRatio: 0.8 })
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(800)
    fixture.engine.push(message('b'))
    fixture.clock.advanceBy(16)
    expect(fixture.renderer.lanes.get('b')).toBe(0)

    fixture.renderer.width = 150
    fixture.engine.resize({ width: 400, height: 20 }, undefined, { remeasure: true })

    const leading = row(fixture, 'a')
    const trailing = row(fixture, 'b')
    expect(trailing.x - (leading.x + 150)).toBeGreaterThanOrEqual(10 - 1e-9)
    fixture.engine.destroy()
  })

  it('unmounts the later of two messages that overlap once they grow', () => {
    const fixture = createFixture(20)
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(1_008)
    fixture.engine.push(message('b'))
    fixture.clock.advanceBy(16)
    expect(fixture.renderer.lanes.get('b')).toBe(0)

    fixture.renderer.width = 150
    fixture.engine.resize({ width: 400, height: 20 }, undefined, { remeasure: true })

    expect([...fixture.renderer.rows().keys()]).toEqual(['a'])
    expect(fixture.engine.getMetrics().droppedByReason.noLane).toBe(1)
    fixture.engine.destroy()
  })

  it('unmounts a message that grew taller than the remaining lanes', () => {
    const fixture = createFixture(20)
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)

    fixture.renderer.height = 30
    fixture.engine.resize({ width: 400, height: 20 }, undefined, { remeasure: true })

    expect(fixture.renderer.rows().has('a')).toBe(false)
    expect(fixture.engine.getMetrics().droppedByReason.noLane).toBe(1)
    fixture.engine.destroy()
  })

  it('restacks list rows with their new heights', () => {
    const fixture = createFixture(200, {}, 'stack')
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)
    fixture.engine.push(message('b'))
    fixture.clock.advanceBy(16)
    expect(row(fixture, 'b').y - row(fixture, 'a').y).toBe(24)

    fixture.renderer.height = 30
    fixture.engine.resize({ width: 400, height: 200 }, undefined, { remeasure: true })

    expect(row(fixture, 'b').y - row(fixture, 'a').y).toBe(34)
    expect(row(fixture, 'b').y + 30).toBe(200)
    fixture.engine.push(message('c'))
    fixture.clock.advanceBy(16)
    expect(row(fixture, 'c').y - row(fixture, 'b').y).toBe(34)
    fixture.engine.destroy()
  })

  it('measures list rows at the width they are resized to', () => {
    const fixture = createFixture(200, {}, 'stack')
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)

    fixture.engine.resize({ width: 240, height: 200 }, undefined, { remeasure: true })

    expect(fixture.renderer.measuredAt.at(-1)).toBe(240)
    fixture.engine.destroy()
  })

  it('fails the engine with a renderer error when remeasuring throws', () => {
    const fixture = createFixture(20)
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)

    fixture.renderer.failing = true
    expect(() =>
      fixture.engine.resize({ width: 400, height: 20 }, undefined, { remeasure: true }),
    ).toThrow(DanmakuRendererError)
    expect(() => fixture.engine.push(message('b'))).toThrow(DanmakuRendererError)
    fixture.engine.destroy()
  })

  it('leaves sizes alone without the remeasure option', () => {
    const fixture = createFixture(20)
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)

    fixture.renderer.width = 80
    fixture.engine.resize({ width: 400, height: 20 })

    expect(row(fixture, 'a').width).toBeUndefined()
    fixture.engine.destroy()
  })
})
