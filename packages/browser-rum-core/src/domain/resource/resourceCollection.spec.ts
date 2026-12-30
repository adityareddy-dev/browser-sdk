import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { RelativeTime, Duration, ServerDuration, TimeStamp } from '@datadog/js-core/time'
import type { MatchOption, TaskQueue } from '@datadog/browser-core'
import { elapsed, getTimeOrigin, ONE_DAY, ONE_SECOND, toServerDuration } from '@datadog/js-core/time'
import { createTaskQueue, display, RequestType, ResourceType } from '@datadog/browser-core'
import type { Clock } from '@datadog/browser-core/test'
import { mockClock, registerCleanupTask, replaceMockable } from '@datadog/browser-core/test'
import {
  collectAndValidateRawRumEvents,
  createPerformanceEntry,
  mockDocumentReadyState,
  mockPerformanceObserver,
  mockRumConfiguration,
} from '../../../test'
import type {
  RumPerformanceEntry,
  RumPerformanceNavigationTiming,
  RumPerformanceResourceTiming,
} from '../../browser/performanceObservable'
import { RumPerformanceEntryType } from '../../browser/performanceObservable'
import { getNavigationEntry } from '../../browser/performanceUtils'
import type { RumResourceEventDomainContext } from '../../domainContext.types'
import type { RawRumEvent, RawRumResourceEvent } from '../../rawRumEvent.types'
import { RumEventType } from '../../rawRumEvent.types'
import type { MatchHeader, RumConfiguration } from '../configuration'
import { validateAndBuildRumConfiguration } from '../configuration'
import type { RawRumEventCollectedData } from '../lifeCycle'
import { LifeCycle, LifeCycleEventType } from '../lifeCycle'
import type { RequestCompleteEvent } from '../requestCollection'
import { getDocumentTraceId, INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD } from '../tracing/getDocumentTraceId'
import { createSpanIdentifier, createTraceIdentifier } from '../tracing/identifier'
import { REQUEST_MATCHING_DELAY, startResourceCollection } from './resourceCollection'

function buildMatchHeadersForAllUrls(headerNames: MatchOption[]): MatchHeader[] {
  return headerNames.map((name) => ({ name }))
}

const HANDLING_STACK_REGEX = /^Error: \n\s+at <anonymous> @/
const baseConfiguration = mockRumConfiguration()

describe('resourceCollection', () => {
  let lifeCycle: LifeCycle
  let notifyPerformanceEntries: (entries: RumPerformanceEntry[]) => void
  let rawRumEvents: Array<RawRumEventCollectedData<RawRumEvent>> = []
  let taskQueuePushSpy: Mock<TaskQueue['push']>
  let clock: Clock

  function setupResourceCollection(partialConfig: Partial<RumConfiguration> = { trackResources: true }) {
    const { triggerOnDomLoaded } = mockDocumentReadyState()
    lifeCycle = new LifeCycle()
    const taskQueue = createTaskQueue()
    replaceMockable(createTaskQueue, () => taskQueue)
    taskQueuePushSpy = vi.spyOn(taskQueue, 'push').mockReturnValue(undefined)
    const startResult = startResourceCollection(lifeCycle, { ...baseConfiguration, ...partialConfig }, vi.fn())

    rawRumEvents = collectAndValidateRawRumEvents(lifeCycle)

    registerCleanupTask(() => {
      startResult.stop()
    })

    return { triggerOnDomLoaded }
  }

  beforeEach(() => {
    clock = mockClock()
    ;({ notifyPerformanceEntries } = mockPerformanceObserver())
  })

  it('should create resource from performance entry', () => {
    setupResourceCollection()

    const performanceEntry = createPerformanceEntry(RumPerformanceEntryType.RESOURCE, {
      encodedBodySize: 42,
      decodedBodySize: 51,
      transferSize: 63,
      renderBlockingStatus: 'blocking',
      deliveryType: 'cache',
      responseStart: 250 as RelativeTime,
    })
    notifyPerformanceEntries([performanceEntry])
    runTasks()

    expect(rawRumEvents[0].startClocks.relative).toBe(200 as RelativeTime)
    expect(rawRumEvents[0].rawRumEvent).toEqual({
      date: expect.any(Number),
      resource: {
        id: expect.any(String),
        duration: (100 * 1e6) as ServerDuration,
        size: 51,
        encoded_body_size: 42,
        decoded_body_size: 51,
        transfer_size: 63,
        type: ResourceType.IMAGE,
        url: 'https://resource.com/valid',
        download: expect.any(Object),
        first_byte: expect.any(Object),
        status_code: 200,
        protocol: 'HTTP/1.0',
        delivery_type: 'cache',
        render_blocking_status: 'blocking',
        method: undefined,
        graphql: undefined,
      },
      type: RumEventType.RESOURCE,
      _dd: {
        discarded: false,
      },
    })
    expect(rawRumEvents[0].domainContext).toEqual({
      performanceEntry,
      isManual: false,
      isWebSocket: false,
      isAborted: false,
      handlingStack: undefined,
      requestInit: undefined,
      requestInput: undefined,
      response: undefined,
      error: undefined,
      xhr: undefined,
    })
  })

  it('should create resource from completed XHR request', () => {
    setupResourceCollection()
    const xhr = new XMLHttpRequest()
    notifyRequest({
      request: {
        duration: 100 as Duration,
        method: 'GET',
        startClocks: { relative: 200 as RelativeTime, timeStamp: 123456789 as TimeStamp },
        status: 200,
        type: RequestType.XHR,
        url: 'https://resource.com/valid',
        xhr,
        isAborted: false,
      },
    })

    expect(rawRumEvents[0].startClocks.relative).toBe(200 as RelativeTime)
    expect(rawRumEvents[0].rawRumEvent).toEqual({
      date: expect.any(Number),
      resource: {
        id: expect.any(String),
        duration: (100 * 1e6) as ServerDuration,
        method: 'GET',
        status_code: 200,
        delivery_type: 'cache',
        protocol: 'HTTP/1.0',
        type: ResourceType.XHR,
        url: 'https://resource.com/valid',
        render_blocking_status: 'non-blocking',
        size: undefined,
        encoded_body_size: undefined,
        decoded_body_size: undefined,
        transfer_size: undefined,
        download: { duration: 100000000 as ServerDuration, start: 0 as ServerDuration },
        first_byte: { duration: 0 as ServerDuration, start: 0 as ServerDuration },
        graphql: undefined,
      },
      type: RumEventType.RESOURCE,
      _dd: {
        discarded: false,
      },
    })
    expect(rawRumEvents[0].domainContext).toEqual({
      xhr,
      performanceEntry: expect.any(Object),
      isAborted: false,
      handlingStack: expect.stringMatching(HANDLING_STACK_REGEX),
      isManual: false,
      isWebSocket: false,
      requestInit: undefined,
      requestInput: undefined,
      response: undefined,
      error: undefined,
    })
  })

  describe('GraphQL metadata enrichment', () => {
    interface TestCase {
      requestType: RequestType
      name: string
    }

    const testCases: TestCase[] = [
      { requestType: RequestType.FETCH, name: 'FETCH' },
      { requestType: RequestType.XHR, name: 'XHR' },
    ]

    testCases.forEach(({ requestType, name }) => {
      describe(`for ${name} requests`, () => {
        function createRequest(requestType: RequestType, url: string, requestBody: string) {
          const baseRequest = {
            type: requestType,
            url,
            method: 'POST' as const,
          }

          if (requestType === RequestType.FETCH) {
            return {
              ...baseRequest,
              init: {
                method: 'POST' as const,
                body: requestBody,
              },
              input: url,
              requestBody,
            }
          }
          {
            // XHR
            return {
              ...baseRequest,
              requestBody,
              status: 200,
              duration: 100 as Duration,
              startClocks: { relative: 200 as RelativeTime, timeStamp: 123456789 as TimeStamp },
              isAborted: false,
            }
          }
        }

        it('should enrich resource with GraphQL metadata when the URL matches allowedGraphQlUrls', () => {
          setupResourceCollection({
            trackResources: true,
            allowedGraphQlUrls: [{ match: 'https://api.example.com/graphql', trackPayload: true }],
          })

          const requestBody = JSON.stringify({
            query: 'query GetUser($id: ID!) { user(id: $id) { name email } }',
            operationName: 'GetUser',
            variables: { id: '123' },
          })

          notifyRequest({
            request: createRequest(requestType, 'https://api.example.com/graphql', requestBody),
          })

          expect(rawRumEvents[0].rawRumEvent).toEqual(
            expect.objectContaining({
              resource: expect.objectContaining({
                graphql: {
                  operationType: 'query',
                  operationName: 'GetUser',
                  variables: '{"id":"123"}',
                  payload: 'query GetUser($id: ID!) { user(id: $id) { name email } }',
                },
              }),
            })
          )
        })

        it('should not enrich resource with GraphQL metadata when URL does not match', () => {
          setupResourceCollection({
            trackResources: true,
            allowedGraphQlUrls: [{ match: '/graphql', trackPayload: false }],
          })

          const requestBody = JSON.stringify({
            query: 'query GetUser { user { name } }',
          })

          notifyRequest({
            request: createRequest(requestType, 'https://api.example.com/api/rest', requestBody),
          })

          const resourceEvent = rawRumEvents[0].rawRumEvent as any
          expect(resourceEvent.resource.graphql).toBeUndefined()
        })

        it('should not include payload when trackPayload is false', () => {
          setupResourceCollection({
            trackResources: true,
            allowedGraphQlUrls: [{ match: 'https://api.example.com/graphql', trackPayload: false }],
          })

          const requestBody = JSON.stringify({
            query: 'mutation CreateUser { createUser { id } }',
            operationName: 'CreateUser',
            variables: { name: 'John' },
          })

          notifyRequest({
            request: createRequest(requestType, 'https://api.example.com/graphql', requestBody),
          })

          expect(rawRumEvents[0].rawRumEvent).toEqual(
            expect.objectContaining({
              resource: expect.objectContaining({
                graphql: {
                  operationType: 'mutation',
                  operationName: 'CreateUser',
                  variables: '{"name":"John"}',
                  payload: undefined,
                },
              }),
            })
          )
        })
      })
    })
  })

  describe('HTTP response metadata enrichment', () => {
    it('should extract content-type from performance entry when available', () => {
      setupResourceCollection()

      notifyPerformanceEntries([
        createPerformanceEntry(RumPerformanceEntryType.RESOURCE, {
          contentType: 'image/png',
        }),
      ])
      runTasks()

      expect(rawRumEvents[0].rawRumEvent).toEqual(
        expect.objectContaining({
          resource: expect.objectContaining({
            response: {
              headers: {
                'content-type': 'image/png',
              },
            },
          }),
        })
      )
    })

    it('should not include response when no content-type is available', () => {
      setupResourceCollection()

      notifyPerformanceEntries([createPerformanceEntry(RumPerformanceEntryType.RESOURCE, {})])
      runTasks()

      const resourceEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(resourceEvent.resource.response).toBeUndefined()
    })
  })

  it('creates a resource from a performance entry without a matching request', () => {
    setupResourceCollection({ trackResources: true })

    notifyPerformanceEntries([
      createPerformanceEntry(RumPerformanceEntryType.RESOURCE, {
        initiatorType: RequestType.FETCH,
      }),
    ])
    runTasks()

    expect(rawRumEvents.length).toBe(1)
    expect(rawRumEvents[0].startClocks.relative).toBe(200 as RelativeTime)
    expect(rawRumEvents[0].rawRumEvent).toEqual({
      date: expect.any(Number),
      resource: {
        id: expect.any(String),
        duration: (100 * 1e6) as ServerDuration,
        method: undefined,
        status_code: 200,
        delivery_type: 'cache',
        protocol: 'HTTP/1.0',
        type: ResourceType.FETCH,
        url: 'https://resource.com/valid',
        render_blocking_status: 'non-blocking',
        size: undefined,
        encoded_body_size: undefined,
        decoded_body_size: undefined,
        transfer_size: undefined,
        download: { duration: 100000000 as ServerDuration, start: 0 as ServerDuration },
        first_byte: { duration: 0 as ServerDuration, start: 0 as ServerDuration },
        graphql: undefined,
      },
      type: RumEventType.RESOURCE,
      _dd: {
        discarded: false,
      },
    })
    expect(rawRumEvents[0].domainContext).toEqual({
      performanceEntry: expect.any(Object),
      isManual: false,
      isWebSocket: false,
      isAborted: false,
      handlingStack: undefined,
      requestInit: undefined,
      requestInput: undefined,
      response: undefined,
      error: undefined,
      xhr: undefined,
    })
  })

  describe('when trackResource is false', () => {
    describe('and resource is not traced', () => {
      it('should not collect a resource from a performance entry', () => {
        setupResourceCollection({ trackResources: false })

        notifyPerformanceEntries([createPerformanceEntry(RumPerformanceEntryType.RESOURCE)])
        runTasks()

        expect(rawRumEvents.length).toBe(0)
      })

      it('should not collect a resource from a completed XHR request', () => {
        setupResourceCollection({ trackResources: false })
        notifyRequest({
          request: {
            type: RequestType.XHR,
          },
        })

        expect(rawRumEvents.length).toBe(0)
      })
    })

    describe('and resource is traced', () => {
      it('should collect the initial document navigation entry', () => {
        replaceMockable(getDocumentTraceId, () => '1234')
        const { triggerOnDomLoaded } = setupResourceCollection({ trackResources: false })

        triggerOnDomLoaded()
        runTasks()

        expect(rawRumEvents.length).toBe(1)
        expect((rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd.discarded).toBe(true)
      })

      it('should collect a resource from a completed XHR request', () => {
        setupResourceCollection({ trackResources: false })
        notifyRequest({
          request: {
            type: RequestType.XHR,
            traceId: createTraceIdentifier(),
            spanId: createSpanIdentifier(),
            traceSampled: true,
          },
        })

        expect(rawRumEvents.length).toBe(1)
        expect((rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd.discarded).toBe(true)
      })
    })
  })

  it('should create resource from completed fetch request', () => {
    setupResourceCollection()
    const response = new Response()
    notifyRequest({
      request: {
        duration: 100 as Duration,
        method: 'GET',
        startClocks: { relative: 200 as RelativeTime, timeStamp: 123456789 as TimeStamp },
        status: 200,
        type: RequestType.FETCH,
        url: 'https://resource.com/valid',
        response,
        input: 'https://resource.com/valid',
        init: { headers: { foo: 'bar' } },
        isAborted: false,
      },
    })

    expect(rawRumEvents[0].startClocks.relative).toBe(200 as RelativeTime)
    expect(rawRumEvents[0].rawRumEvent).toEqual({
      date: expect.any(Number),
      resource: {
        id: expect.any(String),
        duration: (100 * 1e6) as ServerDuration,
        method: 'GET',
        status_code: 200,
        delivery_type: 'cache',
        protocol: 'HTTP/1.0',
        type: ResourceType.FETCH,

        render_blocking_status: 'non-blocking',
        size: undefined,
        encoded_body_size: undefined,
        decoded_body_size: undefined,
        transfer_size: undefined,
        download: { duration: 100000000 as ServerDuration, start: 0 as ServerDuration },
        first_byte: { duration: 0 as ServerDuration, start: 0 as ServerDuration },
        url: 'https://resource.com/valid',
        graphql: undefined,
      },
      type: RumEventType.RESOURCE,
      _dd: {
        discarded: false,
      },
    })
    expect(rawRumEvents[0].domainContext).toEqual({
      performanceEntry: expect.any(Object),
      response,
      requestInput: 'https://resource.com/valid',
      requestInit: { headers: { foo: 'bar' } },
      error: undefined,
      isAborted: false,
      handlingStack: expect.stringMatching(HANDLING_STACK_REGEX),
      isManual: false,
      isWebSocket: false,
      xhr: undefined,
    })
  })
  ;[null, undefined, 42, {}].forEach((input: any) => {
    it(`should support ${
      typeof input === 'object' ? JSON.stringify(input) : String(input)
    } as fetch input parameter`, () => {
      setupResourceCollection()
      notifyRequest({
        request: { type: RequestType.FETCH, input },
      })

      expect(rawRumEvents.length).toBe(1)
      expect((rawRumEvents[0].domainContext as RumResourceEventDomainContext).requestInput).toBe(input)
    })
  })

  it('should include the error in failed fetch requests', () => {
    setupResourceCollection()
    const error = new Error()
    notifyRequest({
      request: { type: RequestType.FETCH, error },
    })

    expect(rawRumEvents[0].domainContext).toEqual(
      expect.objectContaining({
        error,
      })
    )
  })

  it('should discard 0 status code', () => {
    setupResourceCollection()
    const performanceEntry = createPerformanceEntry(RumPerformanceEntryType.RESOURCE, { responseStatus: 0 })
    notifyPerformanceEntries([performanceEntry])
    runTasks()
    expect((rawRumEvents[0].rawRumEvent as RawRumResourceEvent).resource.status_code).toBeUndefined()
  })

  describe('network headers', () => {
    describe('Fetch', () => {
      it('should extract matching response headers from Fetch', () => {
        setupResourceCollection({
          trackResourceHeaders: buildMatchHeadersForAllUrls(['content-type', 'cache-control']),
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', {
              headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache', 'X-Other': 'ignored' },
            }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response).toEqual({
          headers: {
            'content-type': 'text/html',
            'cache-control': 'no-cache',
          },
        })
      })

      it('should extract matching request headers from Fetch', () => {
        setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(['x-custom']) })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            init: { headers: { 'X-Custom': 'my-value', 'X-Other': 'ignored' } },
            response: new Response(''),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.request).toEqual({
          headers: { 'x-custom': 'my-value' },
        })
      })

      it('should extract request headers from Fetch Request input', () => {
        setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(['x-custom']) })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            input: new Request('https://example.com', { headers: { 'X-Custom': 'from-request' } }),
            response: new Response(''),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.request).toEqual({
          headers: { 'x-custom': 'from-request' },
        })
      })
    })

    describe('XHR', () => {
      it('should extract matching response headers from XHR', () => {
        setupResourceCollection({
          trackResourceHeaders: buildMatchHeadersForAllUrls(['content-type', 'cache-control']),
        })

        const xhr = new XMLHttpRequest()
        vi.spyOn(xhr, 'getAllResponseHeaders').mockReturnValue(
          'Content-Type: application/json\r\nCache-Control: max-age=300\r\nX-Other: ignored\r\n'
        )

        notifyRequest({
          request: { type: RequestType.XHR, xhr },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response).toEqual({
          headers: {
            'content-type': 'application/json',
            'cache-control': 'max-age=300',
          },
        })
      })

      // TODO: Remove this test when we support request headers for XHR
      it('should not extract request headers from XHR', () => {
        setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(['content-type']) })

        const xhr = new XMLHttpRequest()
        vi.spyOn(xhr, 'getAllResponseHeaders').mockReturnValue('Content-Type: text/html\r\n')

        notifyRequest({
          request: { type: RequestType.XHR, xhr },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.request).toBeUndefined()
      })
    })

    it('should not collect headers when trackResourceHeaders is empty', () => {
      setupResourceCollection({ trackResourceHeaders: [] })

      notifyRequest({
        request: {
          type: RequestType.FETCH,
          response: new Response('', { headers: { 'content-type': 'text/html', 'cache-control': 'no-cache' } }),
          input: new Request('https://example.com/resource', { headers: { 'x-some-header': 'some-value' } }),
        },
      })

      const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(event.resource.request).toBeUndefined()
      expect(event.resource.response).toBeUndefined()
    })

    it('should override perf entry content-type with network content-type', () => {
      setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(['content-type']) })

      notifyRequest({
        request: {
          type: RequestType.FETCH,
          response: new Response('', { headers: { 'Content-Type': 'application/json' } }),
        },
        performanceEntryOverrides: { contentType: 'text/html' },
      })

      const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(event.resource.response!.headers!['content-type']).toBe('application/json')
    })

    it('should preserve perf entry content-type when no request object', () => {
      setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(['content-type']) })

      notifyPerformanceEntries([createPerformanceEntry(RumPerformanceEntryType.RESOURCE, { contentType: 'image/png' })])
      runTasks()

      const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(event.resource.response!.headers!['content-type']).toBe('image/png')
    })

    it('should lowercase header names', () => {
      setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(['x-custom-header']) })

      notifyRequest({
        request: {
          type: RequestType.FETCH,
          response: new Response('', { headers: { 'X-Custom-Header': 'value' } }),
        },
      })

      const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(event.resource.response!.headers!['x-custom-header']).toBe('value')
    })

    it('should support RegExp matchers', () => {
      setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls([/^x-custom/]) })

      notifyRequest({
        request: {
          type: RequestType.FETCH,
          response: new Response('', { headers: { 'X-Custom-One': 'a', 'X-Custom-Two': 'b', 'Cache-Control': 'no' } }),
        },
      })

      const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(event.resource.response!.headers!['x-custom-one']).toBe('a')
      expect(event.resource.response!.headers!['x-custom-two']).toBe('b')
      expect(event.resource.response!.headers!['cache-control']).toBeUndefined()
    })

    it('should support function matchers', () => {
      setupResourceCollection({
        trackResourceHeaders: buildMatchHeadersForAllUrls([(name: string) => name.startsWith('x-')]),
      })

      notifyRequest({
        request: {
          type: RequestType.FETCH,
          response: new Response('', { headers: { 'X-Foo': 'bar', 'Content-Type': 'text/html' } }),
        },
      })

      const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(event.resource.response!.headers!['x-foo']).toBe('bar')
      expect(event.resource.response!.headers!['content-type']).toBeUndefined()
    })

    it('should collect default headers when name is absent', () => {
      setupResourceCollection({ trackResourceHeaders: [{ location: 'response' }] })

      notifyRequest({
        request: {
          type: RequestType.FETCH,
          response: new Response('', {
            headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache', 'X-Other': 'ignored' },
          }),
        },
      })

      const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
      expect(event.resource.response).toEqual({
        headers: {
          'content-type': 'text/html',
          'cache-control': 'no-cache',
        },
      })
    })

    describe('forbidden headers', () => {
      const forbiddenHeaders = [
        'authorization',
        'x-api-key',
        'x-access-token',
        'x-auth-token',
        'x-session-token',
        'x-forwarded-for',
        'x-real-ip',
        'cf-connecting-ip',
        'true-client-ip',
        'x-csrf-token',
        'x-xsrf-token',
        'x-security-token',
      ]

      forbiddenHeaders.forEach((header) => {
        it(`should not capture forbidden response header: ${header}`, () => {
          setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(forbiddenHeaders) })

          notifyRequest({
            request: {
              type: RequestType.FETCH,
              response: new Response('', { headers: { [header]: 'secret-value' } }),
            },
          })

          const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
          expect(event.resource.response?.headers?.[header]).toBeUndefined()
        })

        it(`should not capture forbidden request header: ${header}`, () => {
          setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(forbiddenHeaders) })

          notifyRequest({
            request: {
              type: RequestType.FETCH,
              init: { headers: { [header]: 'secret-value' } },
              response: new Response(''),
            },
          })

          const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
          expect(event.resource.request?.headers?.[header]).toBeUndefined()
        })
      })
    })

    describe('limit headers size', () => {
      it('should truncate header values exceeding the max length', () => {
        const displaySpy = vi.spyOn(display, 'warn').mockReturnValue(undefined)
        setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(['x-long']) })
        const longValue = 'a'.repeat(200)

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'X-Long': longValue } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response!.headers!['x-long']).toBe('a'.repeat(128))
        expect(displaySpy).toHaveBeenCalledExactlyOnceWith(
          'Header "x-long" value was truncated from 200 to 128 characters.'
        )
      })

      it('should limit the number of collected headers', () => {
        const displaySpy = vi.spyOn(display, 'warn').mockReturnValue(undefined)
        const headerNames = Array.from({ length: 101 }, (_, i) => `x-header-${i}`)
        setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(headerNames) })

        const headerEntries: Record<string, string> = {}
        for (const name of headerNames) {
          headerEntries[name] = 'value'
        }

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: headerEntries }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(Object.keys(event.resource.response!.headers!).length).toBe(100)
        expect(displaySpy).toHaveBeenCalledExactlyOnceWith(
          'Maximum number of headers (100) has been reached. Further headers are dropped.'
        )
      })

      it('should only count headers that pass filtering toward the limit', () => {
        vi.spyOn(display, 'warn').mockReturnValue(undefined)
        const allowedHeaders = Array.from({ length: 100 }, (_, i) => `x-header-${i}`)
        // Include a forbidden header name in the matchers - it won't be counted
        const allMatchers = [...allowedHeaders, 'authorization', 'x-extra']
        setupResourceCollection({ trackResourceHeaders: buildMatchHeadersForAllUrls(allMatchers) })

        const headerEntries: Record<string, string> = {}
        // The forbidden header comes first but should not count toward the limit
        headerEntries['Authorization'] = 'secret'
        for (const name of allowedHeaders) {
          headerEntries[name] = 'value'
        }
        headerEntries['X-Extra'] = 'extra-value'

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: headerEntries }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        const collectedHeaders = event.resource.response!.headers!
        expect(Object.keys(collectedHeaders).length).toBe(100)
        expect(collectedHeaders['authorization']).toBeUndefined()
      })
    })

    describe('URL-scoped filtering', () => {
      it('should only capture matching headers for a given URL', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ url: 'https://resource.com', name: 'x-api-version' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', {
              headers: { 'X-Api-Version': '2', 'Content-Type': 'text/html' },
            }),
          },
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            url: 'https://other.com/endpoint',
            response: new Response('', {
              headers: { 'X-Api-Version': '3' },
            }),
          },
        })

        const matchingEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(matchingEvent.resource.response!.headers!['x-api-version']).toBe('2')
        expect(matchingEvent.resource.response!.headers!['content-type']).toBeUndefined()

        const nonMatchingEvent = rawRumEvents[1].rawRumEvent as RawRumResourceEvent
        expect(nonMatchingEvent.resource.response?.headers).toBeUndefined()
      })

      it('should not capture headers when no URL rule matches', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ url: 'https://other.example.com', name: 'content-type' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'Content-Type': 'text/html' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response).toBeUndefined()
      })

      it('should merge matchers from multiple matching rules', () => {
        setupResourceCollection({
          trackResourceHeaders: [
            { url: 'https://resource.com', name: 'x-first', location: 'response' },
            { url: /resource\.com/, name: 'x-second', location: 'response' },
          ],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'X-First': 'a', 'X-Second': 'b' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response!.headers!['x-first']).toBe('a')
        expect(event.resource.response!.headers!['x-second']).toBe('b')
      })

      it('should use startsWith for string URL matchers', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ url: 'https://resource.com', name: 'x-test', location: 'response' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'X-Test': 'value' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response!.headers!['x-test']).toBe('value')
      })
    })

    describe('per-direction filtering', () => {
      it('should capture only response headers when location is response', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ name: 'content-type', location: 'response' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            init: { headers: { 'X-Custom': 'value' } },
            response: new Response('', { headers: { 'Content-Type': 'text/html' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response).toEqual({ headers: { 'content-type': 'text/html' } })
        expect(event.resource.request).toBeUndefined()
      })

      it('should capture only request headers when location is request', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ name: 'x-custom', location: 'request' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            init: { headers: { 'X-Custom': 'value' } },
            response: new Response('', { headers: { 'Content-Type': 'text/html' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.request).toEqual({ headers: { 'x-custom': 'value' } })
        expect(event.resource.response).toBeUndefined()
      })

      it('should apply different matchers per direction', () => {
        setupResourceCollection({
          trackResourceHeaders: [
            { name: 'x-request-id', location: 'request' },
            { name: 'content-type', location: 'response' },
          ],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            init: { headers: { 'X-Request-Id': 'abc', 'Content-Type': 'application/json' } },
            response: new Response('', { headers: { 'Content-Type': 'text/html', 'X-Request-Id': '123' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.request!.headers!['x-request-id']).toBe('abc')
        expect(event.resource.request!.headers!['content-type']).toBeUndefined()
        expect(event.resource.response!.headers!['content-type']).toBe('text/html')
        expect(event.resource.response!.headers!['x-request-id']).toBeUndefined()
      })
    })

    describe('extractor', () => {
      it('should extract value with RegExp capture group', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ name: 'cache-control', extractor: /max-age=(\d+)/, location: 'response' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'Cache-Control': 'public, max-age=3600' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response!.headers!['cache-control']).toBe('3600')
      })

      it('should use full match when no capture group', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ name: 'cache-control', extractor: /max-age=\d+/, location: 'response' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'Cache-Control': 'public, max-age=3600' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response!.headers!['cache-control']).toBe('max-age=3600')
      })

      it('should skip header when extractor does not match', () => {
        setupResourceCollection({
          trackResourceHeaders: [{ name: 'cache-control', extractor: /max-age=(\d+)/, location: 'response' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'Cache-Control': 'no-cache' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response?.headers?.['cache-control']).toBeUndefined()
      })

      it('should extract consistently when extractor has global flag', () => {
        const globalExtractor = /max-age=(\d+)/g
        setupResourceCollection({
          trackResourceHeaders: [{ name: 'cache-control', extractor: globalExtractor, location: 'response' }],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'Cache-Control': 'public, max-age=3600' } }),
          },
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'Cache-Control': 'public, max-age=7200' } }),
          },
        })

        const firstEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        const secondEvent = rawRumEvents[1].rawRumEvent as RawRumResourceEvent
        expect(firstEvent.resource.response!.headers!['cache-control']).toBe('3600')
        expect(secondEvent.resource.response!.headers!['cache-control']).toBe('7200')
      })

      it('first matching matcher wins', () => {
        setupResourceCollection({
          trackResourceHeaders: [
            { name: 'cache-control', extractor: /max-age=(\d+)/, location: 'response' },
            { name: 'cache-control', location: 'response' },
          ],
        })

        notifyRequest({
          request: {
            type: RequestType.FETCH,
            response: new Response('', { headers: { 'Cache-Control': 'public, max-age=3600' } }),
          },
        })

        const event = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(event.resource.response!.headers!['cache-control']).toBe('3600')
      })
    })
  })

  describe('tracing info', () => {
    it('should be processed from traced initial document', () => {
      replaceMockable(getDocumentTraceId, () => '1234')
      const { triggerOnDomLoaded } = setupResourceCollection()

      triggerOnDomLoaded()
      runTasks()

      const privateFields = (rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd
      expect(privateFields).toBeDefined()
      expect(privateFields.trace_id).toBe('1234')
      expect(privateFields.span_id).toEqual(expect.any(String))
    })

    it('should be processed from sampled completed request', () => {
      setupResourceCollection()
      notifyRequest({
        request: {
          traceSampled: true,
          spanId: createSpanIdentifier(),
          traceId: createTraceIdentifier(),
        },
      })
      const privateFields = (rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd
      expect(privateFields.trace_id).toBeDefined()
      expect(privateFields.span_id).toBeDefined()
    })

    it('should not be processed from not sampled completed request', () => {
      setupResourceCollection()
      notifyRequest({
        request: {
          traceSampled: false,
          spanId: createSpanIdentifier(),
          traceId: createTraceIdentifier(),
        },
      })
      const privateFields = (rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd
      expect(privateFields.trace_id).not.toBeDefined()
      expect(privateFields.span_id).not.toBeDefined()
    })

    it('should pull traceSampleRate from config if present', () => {
      const config = validateAndBuildRumConfiguration({
        clientToken: 'xxx',
        applicationId: 'xxx',
        traceSampleRate: 60,
      })!
      setupResourceCollection(config)

      notifyRequest({
        request: {
          traceSampled: true,
          spanId: createSpanIdentifier(),
          traceId: createTraceIdentifier(),
        },
      })
      const privateFields = (rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd
      expect(privateFields.rule_psr).toEqual(0.6)
    })

    it('should not define rule_psr if traceSampleRate is undefined', () => {
      const config = validateAndBuildRumConfiguration({
        clientToken: 'xxx',
        applicationId: 'xxx',
      })!
      setupResourceCollection(config)

      notifyRequest({
        request: {
          traceSampled: true,
          spanId: createSpanIdentifier(),
          traceId: createTraceIdentifier(),
        },
      })
      const privateFields = (rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd
      expect(privateFields.rule_psr).toBeUndefined()
    })

    it('should define rule_psr to 0 if traceSampleRate is set to 0', () => {
      const config = validateAndBuildRumConfiguration({
        clientToken: 'xxx',
        applicationId: 'xxx',
        traceSampleRate: 0,
      })!
      setupResourceCollection(config)

      notifyRequest({
        request: {
          traceSampled: true,
          spanId: createSpanIdentifier(),
          traceId: createTraceIdentifier(),
        },
      })
      const privateFields = (rawRumEvents[0].rawRumEvent as RawRumResourceEvent)._dd
      expect(privateFields.rule_psr).toEqual(0)
    })

    describe('initial document tracing across cache and revalidation', () => {
      it('attaches the exact trace id for a fresh HTTP 200 HTML navigation with valid meta tags and does not propagate it to subsequent resources', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/',
          responseStatus: 200,
          deliveryType: '',
          transferSize: 578,
          encodedBodySize: 278,
          decodedBodySize: 278,
        })
        appendDocumentTraceMeta('51000', String(getTimeOrigin()))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        notifyPerformanceEntries([
          createPerformanceEntry(RumPerformanceEntryType.RESOURCE, {
            initiatorType: RequestType.FETCH,
            name: 'https://example.com/ping',
          }),
        ])
        runTasks()

        expect(rawRumEvents).toHaveLength(2)

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(documentEvent.resource.type).toBe(ResourceType.DOCUMENT)
        expect(documentEvent.resource.status_code).toBe(200)
        expect(documentEvent.resource.delivery_type).toBe('other')
        expect(documentEvent.resource.transfer_size).toBe(578)
        expect(documentEvent._dd.trace_id).toBe('51000')
        expect(documentEvent._dd.span_id).toMatch(/^\d+$/)

        const subsequentEvent = rawRumEvents[1].rawRumEvent as RawRumResourceEvent
        expect(subsequentEvent.resource.type).toBe(ResourceType.FETCH)
        expect(subsequentEvent._dd.trace_id).toBeUndefined()
        expect(subsequentEvent._dd.span_id).toBeUndefined()
      })

      it('attaches the exact trace id for a fresh HTTP 200 HTML navigation with a valid trace comment', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/comment',
          responseStatus: 200,
          deliveryType: '',
          transferSize: 540,
          encodedBodySize: 240,
          decodedBodySize: 240,
        })
        appendDocumentTraceComment(`DATADOG;trace-id=51010;trace-time=${getTimeOrigin()}`)
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(documentEvent.resource.type).toBe(ResourceType.DOCUMENT)
        expect(documentEvent.resource.status_code).toBe(200)
        expect(documentEvent.resource.delivery_type).toBe('other')
        expect(documentEvent._dd.trace_id).toBe('51010')
        expect(documentEvent._dd.span_id).toMatch(/^\d+$/)
      })

      it('omits trace attribution for a cached HTML response when trace metadata is outdated', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/cache',
          responseStatus: 200,
          deliveryType: 'cache',
          transferSize: 0,
          encodedBodySize: 278,
          decodedBodySize: 278,
        })
        appendDocumentTraceMeta('51001', String(getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(documentEvent.resource.type).toBe(ResourceType.DOCUMENT)
        expect(documentEvent.resource.delivery_type).toBe('cache')
        expect(documentEvent.resource.transfer_size).toBe(0)
        expect(documentEvent._dd.trace_id).toBeUndefined()
        expect(documentEvent._dd.span_id).toBeUndefined()
      })

      it('retains the original render trace id for a cached HTML response within the staleness threshold', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/cache',
          responseStatus: 200,
          deliveryType: 'cache',
          transferSize: 0,
          encodedBodySize: 278,
          decodedBodySize: 278,
        })
        appendDocumentTraceMeta('51001', String(getTimeOrigin() - 10 * ONE_SECOND))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(documentEvent.resource.type).toBe(ResourceType.DOCUMENT)
        expect(documentEvent.resource.delivery_type).toBe('cache')
        expect(documentEvent.resource.transfer_size).toBe(0)
        expect(documentEvent._dd.trace_id).toBe('51001')
        expect(documentEvent._dd.span_id).toMatch(/^\d+$/)
      })

      it('omits trace attribution for an HTTP 304 revalidation when cached trace metadata is outdated', () => {
        mockNavigationPerformanceEntry(
          {
            name: 'https://example.com/validate',
            responseStatus: 304,
            deliveryType: 'cache',
            transferSize: 300,
            encodedBodySize: 278,
            decodedBodySize: 278,
          },
          [createServerTimingEntry('response', '51003')]
        )
        appendDocumentTraceMeta('51002', String(getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD - 1))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        const domainContext = rawRumEvents[0].domainContext as RumResourceEventDomainContext
        expect(documentEvent.resource.type).toBe(ResourceType.DOCUMENT)
        expect(documentEvent.resource.status_code).toBe(304)
        expect(documentEvent.resource.delivery_type).toBe('cache')
        expect(documentEvent.resource.transfer_size).toBe(300)
        expect(documentEvent._dd.trace_id).toBeUndefined()
        expect(documentEvent._dd.span_id).toBeUndefined()
        expect(domainContext.performanceEntry.serverTiming).toEqual([
          expect.objectContaining({ name: 'response', description: '51003' }),
        ])
      })

      it('retains the cached render trace id on HTTP 304 revalidation within the staleness threshold and preserves Server-Timing on domainContext', () => {
        mockNavigationPerformanceEntry(
          {
            name: 'https://example.com/validate',
            responseStatus: 304,
            deliveryType: 'cache',
            transferSize: 300,
            encodedBodySize: 278,
            decodedBodySize: 278,
          },
          [createServerTimingEntry('response', '51003')]
        )
        appendDocumentTraceMeta('51002', String(getTimeOrigin() - 10 * ONE_SECOND))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        const domainContext = rawRumEvents[0].domainContext as RumResourceEventDomainContext
        expect(documentEvent.resource.status_code).toBe(304)
        expect(documentEvent.resource.delivery_type).toBe('cache')
        expect(documentEvent.resource.transfer_size).toBe(300)
        expect(documentEvent._dd.trace_id).toBe('51002')
        expect(documentEvent._dd.span_id).toMatch(/^\d+$/)
        expect(domainContext.performanceEntry.serverTiming).toEqual([
          expect.objectContaining({ name: 'response', description: '51003' }),
        ])
      })

      it('does not attach a trace id from Server-Timing alone when HTML trace metadata is missing', () => {
        mockNavigationPerformanceEntry(
          {
            name: 'https://example.com/missing',
            responseStatus: 200,
            deliveryType: '',
            transferSize: 486,
            encodedBodySize: 200,
            decodedBodySize: 200,
          },
          [createServerTimingEntry('response', '51006')]
        )
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        const domainContext = rawRumEvents[0].domainContext as RumResourceEventDomainContext
        expect(documentEvent._dd.trace_id).toBeUndefined()
        expect(documentEvent._dd.span_id).toBeUndefined()
        expect(domainContext.performanceEntry.serverTiming).toEqual([
          expect.objectContaining({ name: 'response', description: '51006' }),
        ])
      })

      it('keeps the HTML render trace id on an HTTP 200 serving a recently cached body while preserving mismatched Server-Timing on domainContext', () => {
        mockNavigationPerformanceEntry(
          {
            name: 'https://example.com/old-body',
            responseStatus: 200,
            deliveryType: '',
            transferSize: 578,
            encodedBodySize: 278,
            decodedBodySize: 278,
          },
          [createServerTimingEntry('response', '51004')]
        )
        appendDocumentTraceMeta('99998', String(getTimeOrigin() - 10 * ONE_SECOND))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        const domainContext = rawRumEvents[0].domainContext as RumResourceEventDomainContext
        expect(documentEvent.resource.status_code).toBe(200)
        expect(documentEvent.resource.delivery_type).toBe('other')
        expect(documentEvent._dd.trace_id).toBe('99998')
        expect(documentEvent._dd.span_id).toMatch(/^\d+$/)
        expect(domainContext.performanceEntry.serverTiming).toEqual([
          expect.objectContaining({ name: 'response', description: '51004' }),
        ])
      })

      it('omits trace attribution when meta tags are outdated even if a fresh trace comment is present', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/precedence',
          responseStatus: 200,
          deliveryType: '',
          transferSize: 632,
          encodedBodySize: 332,
          decodedBodySize: 332,
        })
        appendDocumentTraceMeta('99997', String(getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD - 1))
        appendDocumentTraceComment(`DATADOG;trace-id=51011;trace-time=${getTimeOrigin()}`)
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(documentEvent._dd.trace_id).toBeUndefined()
        expect(documentEvent._dd.span_id).toBeUndefined()
      })

      it('omits trace attribution and skips collection when trackResources is false and trace time is invalid', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/invalid',
          responseStatus: 200,
          deliveryType: '',
          transferSize: 568,
          encodedBodySize: 268,
          decodedBodySize: 268,
        })
        appendDocumentTraceMeta('51007', 'NaN')
        const { triggerOnDomLoaded } = setupResourceCollection({ trackResources: false })

        triggerOnDomLoaded()
        runTasks()

        expect(rawRumEvents).toHaveLength(0)
      })

      it('currently attaches a non-positive numeric trace id from meta tags', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/zero-id',
          responseStatus: 200,
          deliveryType: '',
          transferSize: 578,
          encodedBodySize: 278,
          decodedBodySize: 278,
        })
        appendDocumentTraceMeta('0', String(getTimeOrigin()))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(documentEvent._dd.trace_id).toBe('0')
        expect(documentEvent._dd.span_id).toMatch(/^\d+$/)
      })

      it('currently attaches a trace id with a future trace timestamp from meta tags', () => {
        mockNavigationPerformanceEntry({
          name: 'https://example.com/future',
          responseStatus: 200,
          deliveryType: '',
          transferSize: 578,
          encodedBodySize: 278,
          decodedBodySize: 278,
        })
        appendDocumentTraceMeta('99999', String(getTimeOrigin() + ONE_DAY))
        const { triggerOnDomLoaded } = setupResourceCollection()

        triggerOnDomLoaded()
        runTasks()

        const documentEvent = rawRumEvents[0].rawRumEvent as RawRumResourceEvent
        expect(documentEvent._dd.trace_id).toBe('99999')
        expect(documentEvent._dd.span_id).toMatch(/^\d+$/)
      })
    })
  })

  it('should collect handlingStack from completed fetch request', () => {
    setupResourceCollection()
    const response = new Response()
    notifyRequest({ request: { type: RequestType.FETCH, response } })
    const domainContext = rawRumEvents[0].domainContext as RumResourceEventDomainContext

    expect(domainContext.handlingStack).toMatch(HANDLING_STACK_REGEX)
  })

  it('should collect handlingStack from completed XHR request', () => {
    setupResourceCollection()
    const xhr = new XMLHttpRequest()
    notifyRequest({ request: { type: RequestType.XHR, xhr } })

    const domainContext = rawRumEvents[0].domainContext as RumResourceEventDomainContext

    expect(domainContext.handlingStack).toMatch(HANDLING_STACK_REGEX)
  })

  describe('initial document resource', () => {
    it('should wait until the document is interactive', () => {
      const { triggerOnDomLoaded } = setupResourceCollection()

      expect(taskQueuePushSpy).not.toHaveBeenCalled()
      triggerOnDomLoaded()
      expect(taskQueuePushSpy).toHaveBeenCalledTimes(1)
    })

    it('should use responseEnd as duration', () => {
      const { triggerOnDomLoaded } = setupResourceCollection()

      triggerOnDomLoaded()
      runTasks()

      const navigationEntry = getNavigationEntry()
      const start = Math.min(navigationEntry.startTime, navigationEntry.fetchStart) as RelativeTime
      expect((rawRumEvents[0].rawRumEvent as RawRumResourceEvent).resource.duration).toBe(
        toServerDuration(elapsed(start, navigationEntry.responseEnd))
      )
    })
  })

  it('collects handle resources in different tasks', () => {
    setupResourceCollection()

    notifyPerformanceEntries([
      createPerformanceEntry(RumPerformanceEntryType.RESOURCE),
      createPerformanceEntry(RumPerformanceEntryType.RESOURCE),
      createPerformanceEntry(RumPerformanceEntryType.RESOURCE),
    ])

    expect(taskQueuePushSpy).toHaveBeenCalledTimes(3)

    expect(rawRumEvents.length).toBe(0)

    taskQueuePushSpy.mock.calls.forEach(([task], index) => {
      task()
      expect(rawRumEvents.length).toBe(index + 1)
    })
  })

  function runTasks() {
    // Request-type entries are queued through a `setTimeout(…, REQUEST_MATCHING_DELAY)` before
    // they reach the task queue — advance past it so they get pushed.
    clock.tick(REQUEST_MATCHING_DELAY)
    taskQueuePushSpy.mock.calls.forEach(([task]) => {
      task()
    })
    taskQueuePushSpy.mockClear()
  }

  function notifyRequest({
    request,
    notifyPerformanceEntry = true,
    performanceEntryOverrides,
  }: {
    request?: Partial<RequestCompleteEvent>
    notifyPerformanceEntry?: boolean
    performanceEntryOverrides?: Partial<RumPerformanceResourceTiming>
  } = {}) {
    const requestCompleteEvent = {
      duration: 100 as Duration,
      method: 'GET',
      startClocks: { relative: 200 as RelativeTime, timeStamp: 123456789 as TimeStamp },
      status: 200,
      type: RequestType.XHR,
      url: 'https://resource.com/valid',
      handlingStack:
        'Error: \n  at <anonymous> @ http://localhost/foo.js:1:2\n    at <anonymous> @ http://localhost/vendor.js:1:2',
      ...request,
    } satisfies Partial<RequestCompleteEvent> as RequestCompleteEvent

    lifeCycle.notify(LifeCycleEventType.REQUEST_COMPLETED, requestCompleteEvent)

    if (notifyPerformanceEntry) {
      notifyPerformanceEntries([
        createPerformanceEntry(RumPerformanceEntryType.RESOURCE, {
          initiatorType: requestCompleteEvent.type === RequestType.FETCH ? 'fetch' : 'xmlhttprequest',
          name: requestCompleteEvent.url,
          ...performanceEntryOverrides,
        }),
      ])
    }

    runTasks()
  }

  function appendDocumentTraceMeta(traceId: string, traceTime: string) {
    const idMeta = document.createElement('meta')
    idMeta.name = 'dd-trace-id'
    idMeta.content = traceId
    document.head.appendChild(idMeta)

    const timeMeta = document.createElement('meta')
    timeMeta.name = 'dd-trace-time'
    timeMeta.content = traceTime
    document.head.appendChild(timeMeta)

    registerCleanupTask(() => {
      idMeta.remove()
      timeMeta.remove()
    })
  }

  function appendDocumentTraceComment(content: string) {
    const comment = document.createComment(content)
    document.insertBefore(comment, document.firstChild)
    registerCleanupTask(() => {
      comment.remove()
    })
  }

  function createServerTimingEntry(name: string, description: string, duration = 0): PerformanceServerTiming {
    return {
      name,
      description,
      duration,
      toJSON: () => ({ name, description, duration }),
    }
  }

  function mockNavigationPerformanceEntry(
    overrides: Partial<RumPerformanceNavigationTiming>,
    serverTiming?: PerformanceServerTiming[]
  ) {
    const entry = createPerformanceEntry(RumPerformanceEntryType.NAVIGATION, overrides)
    const entryWithServerTiming = serverTiming ? { ...entry, serverTiming } : entry
    notifyPerformanceEntries([entryWithServerTiming])
    return entryWithServerTiming
  }
})
