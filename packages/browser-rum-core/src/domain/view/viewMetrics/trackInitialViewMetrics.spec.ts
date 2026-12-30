import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { Duration, RelativeTime } from '@datadog/js-core/time'
import { clocksOrigin, ONE_MINUTE } from '@datadog/js-core/time'
import { DOM_EVENT } from '@datadog/js-core/dom'
import type { Clock } from '@datadog/browser-core/test'
import {
  createNewEvent,
  mockClock,
  registerCleanupTask,
  restorePageVisibility,
  setPageVisibility,
} from '@datadog/browser-core/test'
import type { RumPerformanceEntry, RumPerformanceNavigationTiming } from '../../../browser/performanceObservable'
import { RumPerformanceEntryType } from '../../../browser/performanceObservable'
import { createPerformanceEntry, mockPerformanceObserver, mockRumConfiguration } from '../../../../test'
import { trackInitialViewMetrics } from './trackInitialViewMetrics'

describe('trackInitialViewMetrics', () => {
  let clock: Clock
  let scheduleViewUpdateSpy: Mock<() => void>
  let setLoadEventSpy: Mock<(loadEvent: Duration) => void>
  let notifyPerformanceEntries: (entries: RumPerformanceEntry[]) => void

  beforeEach(() => {
    ;({ notifyPerformanceEntries } = mockPerformanceObserver())

    scheduleViewUpdateSpy = vi.fn()
    setLoadEventSpy = vi.fn()
    clock = mockClock()
  })

  function startTracking() {
    const tracking = trackInitialViewMetrics(
      mockRumConfiguration(),
      clocksOrigin(),
      setLoadEventSpy,
      scheduleViewUpdateSpy
    )
    registerCleanupTask(tracking.stop)
    return tracking
  }

  it('should merge metrics from various sources', () => {
    const { initialViewMetrics } = startTracking()
    notifyPerformanceEntries([
      createPerformanceEntry(RumPerformanceEntryType.NAVIGATION),
      createPerformanceEntry(RumPerformanceEntryType.PAINT),
    ])

    clock.tick(0)

    expect(scheduleViewUpdateSpy).toHaveBeenCalledTimes(2)
    expect(initialViewMetrics).toEqual({
      navigationTimings: expect.any(Object),
      firstContentfulPaint: 123 as Duration,
    })
  })

  it('calls the `setLoadEvent` callback when the loadEvent timing is known', () => {
    startTracking()
    notifyPerformanceEntries([createPerformanceEntry(RumPerformanceEntryType.PAINT)])

    clock.tick(0)

    expect(setLoadEventSpy).toHaveBeenCalledExactlyOnceWith(expect.any(Number))
  })

  describe('prerendered pages', () => {
    let entry: RumPerformanceNavigationTiming

    beforeEach(() => {
      entry = createPerformanceEntry(RumPerformanceEntryType.NAVIGATION, { activationStart: 0 as RelativeTime })
      notifyPerformanceEntries([
        entry,
        createPerformanceEntry(RumPerformanceEntryType.VISIBILITY_STATE, { name: 'hidden' }),
      ])
      Object.defineProperty(document, 'prerendering', { configurable: true, get: () => !entry.activationStart })
      setPageVisibility('hidden')
      registerCleanupTask(() => {
        Reflect.deleteProperty(document, 'prerendering')
        restorePageVisibility()
      })
    })

    function activate(activationStart = 500, visibility: 'visible' | 'hidden' = 'visible') {
      clock.tick(activationStart)
      entry.activationStart = activationStart as RelativeTime
      setPageVisibility(visibility)
      document.dispatchEvent(createNewEvent('prerenderingchange'))
    }

    function paint(startTime: number) {
      notifyPerformanceEntries([
        createPerformanceEntry(RumPerformanceEntryType.PAINT, { startTime: startTime as RelativeTime }),
        createPerformanceEntry(RumPerformanceEntryType.LARGEST_CONTENTFUL_PAINT, {
          startTime: startTime as RelativeTime,
        }),
      ])
    }

    it('measures paints from activation when tracking starts during prerendering', () => {
      const { initialViewMetrics } = startTracking()
      activate()
      paint(525)
      clock.tick(0)

      expect(initialViewMetrics.firstContentfulPaint).toBe(25 as Duration)
      expect(initialViewMetrics.largestContentfulPaint).toMatchObject({
        value: 25,
        subParts: { loadDelay: 0, loadTime: 0, renderDelay: 25 },
      })
      expect(initialViewMetrics.navigationTimings).toMatchObject({ firstByte: 0, domContentLoaded: 345 })
      expect(setLoadEventSpy).toHaveBeenCalledExactlyOnceWith(567 as Duration)
    })

    it('ignores the prerender delay and initial hidden entry when tracking starts at activation', () => {
      const activationStart = 10 * ONE_MINUTE
      activate(activationStart)
      const { initialViewMetrics } = startTracking()
      paint(activationStart + 25)

      expect(initialViewMetrics.firstContentfulPaint).toBe(25 as Duration)
      expect(initialViewMetrics.largestContentfulPaint?.value).toBe(25 as RelativeTime)
    })

    it('only counts the part of the LCP resource load after activation', () => {
      const url = 'https://example.com/image.jpg'
      activate()
      const { initialViewMetrics } = startTracking()
      notifyPerformanceEntries([
        createPerformanceEntry(RumPerformanceEntryType.RESOURCE, {
          name: url,
          startTime: 450 as RelativeTime,
          requestStart: 455 as RelativeTime,
          responseEnd: 510 as RelativeTime,
        }),
        createPerformanceEntry(RumPerformanceEntryType.LARGEST_CONTENTFUL_PAINT, {
          startTime: 525 as RelativeTime,
          url,
        }),
      ])

      expect(initialViewMetrics.largestContentfulPaint).toMatchObject({
        value: 25,
        resourceUrl: url,
        subParts: { loadDelay: 0, loadTime: 10, renderDelay: 15 },
      })
    })

    it('reports buffered paints before activation as zero only after activation', () => {
      const { initialViewMetrics } = startTracking()
      paint(490)
      clock.tick(0)
      expect(initialViewMetrics.firstContentfulPaint).toBeUndefined()
      expect(initialViewMetrics.largestContentfulPaint).toBeUndefined()

      activate()
      clock.tick(0)
      expect(initialViewMetrics.firstContentfulPaint).toBe(0 as Duration)
      expect(initialViewMetrics.largestContentfulPaint).toMatchObject({
        value: 0,
        subParts: { loadDelay: 0, loadTime: 0, renderDelay: 0 },
      })
    })

    it('discards paints when the page is still hidden at activation', () => {
      const { initialViewMetrics } = startTracking()
      activate(500, 'hidden')
      setPageVisibility('visible')
      paint(525)

      expect(initialViewMetrics.firstContentfulPaint).toBeUndefined()
      expect(initialViewMetrics.largestContentfulPaint).toBeUndefined()
    })

    it('discards paints after a real hide following activation', () => {
      activate()
      notifyPerformanceEntries([
        createPerformanceEntry(RumPerformanceEntryType.VISIBILITY_STATE, {
          name: 'hidden',
          startTime: 520 as RelativeTime,
        }),
      ])
      const { initialViewMetrics } = startTracking()
      paint(525)

      expect(initialViewMetrics.firstContentfulPaint).toBeUndefined()
      expect(initialViewMetrics.largestContentfulPaint).toBeUndefined()
    })

    it('compares interactions against the unadjusted paint time', () => {
      const { initialViewMetrics } = startTracking()
      activate()
      window.dispatchEvent(createNewEvent(DOM_EVENT.KEY_DOWN, { timeStamp: 520 }))
      paint(525)

      expect(initialViewMetrics.firstContentfulPaint).toBe(25 as Duration)
      expect(initialViewMetrics.largestContentfulPaint).toBeUndefined()
    })

    it('can stop tracking before activation', () => {
      const { initialViewMetrics, stop } = startTracking()
      stop()
      activate()
      paint(525)
      clock.tick(0)

      expect(initialViewMetrics).toEqual({})
      expect(scheduleViewUpdateSpy).not.toHaveBeenCalled()
    })
  })
})
