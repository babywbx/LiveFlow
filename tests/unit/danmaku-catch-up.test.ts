import { describe, expect, it } from 'vitest'

import {
  createDanmakuEngine,
  InvalidDanmakuMessageError,
  type DanmakuEngine,
  type DanmakuMessage,
  type DanmakuPolicy,
  type DanmakuRenderer,
  type DanmakuRenderPosition,
} from '../../src/danmaku/index.js'
import { CONTRACT_VERSION } from '../../src/index.js'
import { FakeClock } from '../fixtures/fake-clock.js'

const WIDTH = 400
const SPEED = (WIDTH + 50) / 4_000

interface Fixture {
  readonly clock: FakeClock
  readonly engine: DanmakuEngine
  readonly lanes: Map<string, number>
  readonly rows: Map<string, DanmakuRenderPosition>
}

function message(id: string, mode: DanmakuMessage['mode'] = 'scroll'): DanmakuMessage {
  return { id, receivedAt: 0, text: id, mode, priority: 0 }
}

function createFixture(
  height: number,
  policy: Partial<DanmakuPolicy> = {},
  layout: 'lanes' | 'stack' = 'lanes',
): Fixture {
  const clock = new FakeClock()
  const lanes = new Map<string, number>()
  const rows = new Map<string, DanmakuRenderPosition>()
  const renderer: DanmakuRenderer = {
    measure: (messages) => messages.map((item) => ({ id: item.id, width: 50, height: 20 })),
    render(frame): void {
      for (const id of frame.unmounts) rows.delete(id)
      for (const item of frame.mounts) {
        lanes.set(item.message.id, item.lane)
        rows.set(item.message.id, { id: item.message.id, x: item.x, y: item.y })
      }
      for (const update of frame.updates) rows.set(update.id, update)
    },
    resize: () => {},
    setPaused: () => {},
    destroy: () => {},
  }
  const engine = createDanmakuEngine({
    contractVersion: CONTRACT_VERSION,
    renderer,
    clock,
    layout,
    viewport: { width: WIDTH, height },
    policy: { laneHeight: 20, laneGap: 10, scrollDurationMs: 4_000, ...policy },
  })
  return { clock, engine, lanes, rows }
}

function rowX(fixture: Fixture, id: string): number {
  const row = fixture.rows.get(id)
  if (row === undefined) throw new Error(`Missing row ${id}.`)
  return row.x
}

describe('danmaku catch-up placement', () => {
  it('mounts a message where it would be after the elapsed time', () => {
    const fixture = createFixture(20)
    fixture.engine.push(message('a'), { elapsedMs: 2_000 })
    fixture.clock.advanceBy(16)

    expect(rowX(fixture, 'a')).toBeCloseTo(WIDTH - 2_016 * SPEED, 6)
    fixture.clock.advanceBy(2_000)
    expect(fixture.rows.has('a')).toBe(false)
    expect(fixture.engine.getMetrics()).toMatchObject({ displayed: 1, dropped: 0 })
    fixture.engine.destroy()
  })

  it('drops a message whose display time already passed', () => {
    const fixture = createFixture(20)
    expect(fixture.engine.push(message('a'), { elapsedMs: 4_000 })).toEqual({ accepted: true })
    expect(fixture.engine.push(message('b'), { elapsedMs: Infinity })).toEqual({ accepted: true })
    fixture.clock.advanceBy(16)

    expect(fixture.rows.size).toBe(0)
    expect(fixture.engine.getMetrics().droppedByReason.expired).toBe(2)
    fixture.engine.destroy()
  })

  it('rejects a negative or non-numeric elapsed time with a typed error', () => {
    const fixture = createFixture(20)
    for (const elapsedMs of [-1, Number.NaN]) {
      expect(() => fixture.engine.push(message('a'), { elapsedMs })).toThrow(
        InvalidDanmakuMessageError,
      )
    }
    expect(fixture.engine.getMetrics().received).toBe(0)
    fixture.engine.destroy()
  })

  it('moves a caught-up message to a free lane instead of covering a visible one', () => {
    const fixture = createFixture(40)
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)
    fixture.engine.push(message('b'), { elapsedMs: 100 })
    fixture.clock.advanceBy(16)

    expect(fixture.lanes.get('a')).toBe(0)
    expect(fixture.lanes.get('b')).toBe(1)
    fixture.engine.destroy()
  })

  it('shares a lane when the caught-up message is far enough ahead', () => {
    const fixture = createFixture(20)
    fixture.engine.push(message('a'), { elapsedMs: 1_000 })
    fixture.engine.push(message('b'))
    fixture.clock.advanceBy(16)
    fixture.clock.advanceBy(16)

    expect(fixture.lanes.get('a')).toBe(0)
    expect(fixture.lanes.get('b')).toBe(0)
    expect(rowX(fixture, 'b') - (rowX(fixture, 'a') + 50)).toBeGreaterThanOrEqual(10)
    fixture.engine.destroy()
  })

  it('drops a caught-up message with no room at once instead of waiting for a lane', () => {
    const fixture = createFixture(20, { scrollOverlapStartRatio: 0.5 })
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)
    fixture.engine.push(message('b'), { elapsedMs: 300 })
    fixture.clock.advanceBy(16)

    expect(fixture.rows.has('b')).toBe(false)
    expect(fixture.engine.getMetrics()).toMatchObject({ pendingDepth: 0, dropped: 1 })
    expect(fixture.engine.getMetrics().droppedByReason.noLane).toBe(1)
    fixture.engine.destroy()
  })

  it('does not count paused time toward the elapsed time', () => {
    const fixture = createFixture(20)
    fixture.engine.pause()
    fixture.engine.push(message('a'), { elapsedMs: 1_000 })
    fixture.clock.advanceBy(5_000)
    fixture.engine.resume()
    fixture.clock.advanceBy(16)

    expect(rowX(fixture, 'a')).toBeCloseTo(WIDTH - 1_016 * SPEED, 6)
    fixture.engine.destroy()
  })

  it('keeps earlier starts ahead so a resize does not reorder a shared lane', () => {
    const fixture = createFixture(20, { scrollOverlapStartRatio: 0.5 })
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(400)
    fixture.engine.push(message('b'), { elapsedMs: 2_000 })
    fixture.clock.advanceBy(16)
    const before = { a: rowX(fixture, 'a'), b: rowX(fixture, 'b') }
    expect(fixture.lanes.get('b')).toBe(0)

    fixture.engine.resize({ width: WIDTH, height: 20 })

    expect(rowX(fixture, 'a')).toBeCloseTo(before.a, 6)
    expect(rowX(fixture, 'b')).toBeCloseTo(before.b, 6)
    fixture.engine.destroy()
  })

  it('shortens a fixed message by the elapsed time', () => {
    const fixture = createFixture(20, { fixedDurationMs: 1_000 })
    fixture.engine.push(message('a', 'top'), { elapsedMs: 600 })
    fixture.clock.advanceBy(16)
    expect(fixture.rows.has('a')).toBe(true)

    fixture.clock.advanceBy(400)
    expect(fixture.rows.has('a')).toBe(false)
    fixture.engine.destroy()
  })

  it('ignores the elapsed time in the stack layout', () => {
    const fixture = createFixture(100, {}, 'stack')
    fixture.engine.push(message('a'))
    fixture.clock.advanceBy(16)
    fixture.engine.push(message('b'), { elapsedMs: 60_000 })
    fixture.clock.advanceBy(16)

    expect([...fixture.rows.keys()]).toEqual(['a', 'b'])
    expect(fixture.engine.getMetrics().droppedByReason.expired).toBe(0)
    fixture.engine.destroy()
  })
})
