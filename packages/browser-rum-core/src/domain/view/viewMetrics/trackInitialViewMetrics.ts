import { addEventListener } from '@datadog/js-core/dom'
import type { ClocksState, Duration, RelativeTime } from '@datadog/js-core/time'
import { relativeToClocks } from '@datadog/js-core/time'
import { getNavigationEntry } from '../../../browser/performanceUtils'
import type { RumConfiguration } from '../../configuration'
import { trackFirstContentfulPaint } from './trackFirstContentfulPaint'
import type { NavigationTimings } from './trackNavigationTimings'
import { trackNavigationTimings } from './trackNavigationTimings'
import type { LargestContentfulPaint } from './trackLargestContentfulPaint'
import { trackLargestContentfulPaint } from './trackLargestContentfulPaint'
import { trackFirstHidden } from './trackFirstHidden'

export interface InitialViewMetrics {
  firstContentfulPaint?: Duration
  navigationTimings?: NavigationTimings
  largestContentfulPaint?: LargestContentfulPaint
}

export function trackInitialViewMetrics(
  configuration: RumConfiguration,
  viewStart: ClocksState,
  setLoadEvent: (loadEnd: Duration) => void,
  scheduleViewUpdate: () => void
) {
  const initialViewMetrics: InitialViewMetrics = {}

  // Wait until activationStart is known. Both paint observers replay buffered entries.
  let stop: () => void
  if ('prerendering' in document && document.prerendering) {
    stop = addEventListener(document, 'prerenderingchange', start, { once: true }).stop
  } else {
    start()
  }

  return { initialViewMetrics, stop: () => stop() }

  function start() {
    const activationStart = getNavigationEntry().activationStart ?? (0 as RelativeTime)
    const { stop: stopNavigationTracking } = trackNavigationTimings((navigationTimings) => {
      setLoadEvent(navigationTimings.loadEvent)
      initialViewMetrics.navigationTimings = navigationTimings
      scheduleViewUpdate()
    })

    // A prerender starts hidden. Keep later hides on the original performance timeline.
    const firstHidden = trackFirstHidden(activationStart ? relativeToClocks(activationStart) : viewStart)
    const { stop: stopFCPTracking } = trackFirstContentfulPaint(
      firstHidden,
      activationStart,
      (firstContentfulPaint) => {
        initialViewMetrics.firstContentfulPaint = firstContentfulPaint
        scheduleViewUpdate()
      }
    )

    const { stop: stopLCPTracking } = trackLargestContentfulPaint(
      configuration,
      firstHidden,
      activationStart,
      window,
      (largestContentfulPaint) => {
        initialViewMetrics.largestContentfulPaint = largestContentfulPaint
        scheduleViewUpdate()
      }
    )

    stop = () => {
      stopNavigationTracking()
      stopFCPTracking()
      stopLCPTracking()
      firstHidden.stop()
    }
  }
}
