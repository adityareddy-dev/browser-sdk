import { describe, expect, it } from 'vitest'
import type { TimeStamp } from '@datadog/js-core/time'
import { getTimeOrigin, ONE_DAY } from '@datadog/js-core/time'
import {
  createDocumentTraceData,
  findTraceComment,
  getDocumentTraceDataFromMeta,
  getDocumentTraceId,
  INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD,
} from './getDocumentTraceId'

const HTML_DOCTYPE = '\n<!DOCTYPE html>\n'
const HTML_CONTENT = '\n<html><head></head><body></body></html>\n'

describe('getDocumentTraceId', () => {
  it('gets a trace id found from a document comment', () => {
    expect(
      getDocumentTraceId(
        createDocument(
          `<!-- DATADOG;trace-id=foo;trace-time=${getTimeOrigin()} -->
          ${HTML_DOCTYPE}
          <html>
            <head>
            </head>
            <body>
            </body>
          </html>`
        )
      )
    ).toEqual('foo')
  })

  it('gets a trace id found from meta tags', () => {
    expect(
      getDocumentTraceId(
        createDocument(
          `${HTML_DOCTYPE}
          <html>
            <head>
              <meta name="dd-trace-id" content="foo" />
              <meta name="dd-trace-time" content="${getTimeOrigin()}" />
            </head>
            <body>
            </body>
          </html>`
        )
      )
    ).toEqual('foo')
  })

  it('uses the meta strategy in priority', () => {
    expect(
      getDocumentTraceId(
        createDocument(
          `<!-- DATADOG;trace-id=comment;trace-time=${getTimeOrigin()} -->
          ${HTML_DOCTYPE}
          <html>
            <head>
              <meta name="dd-trace-id" content="meta" />
              <meta name="dd-trace-time" content="${getTimeOrigin()}" />
            </head>
            <body>
            </body>
          </html>`
        )
      )
    ).toEqual('meta')
  })

  it('returns undefined if nothing is present', () => {
    expect(getDocumentTraceId(createDocument(HTML_DOCTYPE + HTML_CONTENT))).toEqual(undefined)
  })

  it('ignores the trace id if it has been created too long ago', () => {
    expect(
      getDocumentTraceId(
        createDocument(`<!-- DATADOG;trace-id=foo;trace-time=${
          getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD
        } -->
          ${HTML_DOCTYPE}
          <html>
            <head>
            </head>
            <body>
            </body>
          </html>`)
      )
    ).toBe(undefined)
  })

  it('gets a trace id from meta tags just inside the outdated threshold', () => {
    expect(
      getDocumentTraceId(
        createMetaDocument('51012', String(getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD + 1))
      )
    ).toBe('51012')
  })

  it('ignores the meta trace id at the exact outdated threshold', () => {
    expect(
      getDocumentTraceId(
        createMetaDocument('51013', String(getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD))
      )
    ).toBe(undefined)
  })

  it('ignores the meta trace id past the outdated threshold', () => {
    expect(
      getDocumentTraceId(
        createMetaDocument('51014', String(getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD - 1))
      )
    ).toBe(undefined)
  })

  it('does not fall back to a fresh comment when meta tags are valid but outdated', () => {
    expect(
      getDocumentTraceId(
        createDocument(
          `<!-- DATADOG;trace-id=51011;trace-time=${getTimeOrigin()} -->
          ${HTML_DOCTYPE}
          <html>
            <head>
              <meta name="dd-trace-id" content="99997" />
              <meta name="dd-trace-time" content="${
                getTimeOrigin() - INITIAL_DOCUMENT_OUTDATED_TRACE_ID_THRESHOLD - 1
              }" />
            </head>
            <body>
            </body>
          </html>`
        )
      )
    ).toBe(undefined)
  })

  it('falls back to a fresh comment when meta trace time is invalid', () => {
    expect(
      getDocumentTraceId(
        createDocument(
          `<!-- DATADOG;trace-id=51011;trace-time=${getTimeOrigin()} -->
          ${HTML_DOCTYPE}
          <html>
            <head>
              <meta name="dd-trace-id" content="99997" />
              <meta name="dd-trace-time" content="NaN" />
            </head>
            <body>
            </body>
          </html>`
        )
      )
    ).toBe('51011')
  })

  it('ignores the trace id when meta trace time is invalid, zero, or negative', () => {
    expect(getDocumentTraceId(createMetaDocument('51007', 'NaN'))).toBe(undefined)
    expect(getDocumentTraceId(createMetaDocument('51007', '0'))).toBe(undefined)
    expect(getDocumentTraceId(createMetaDocument('51007', '-1000'))).toBe(undefined)
  })

  it('supports 128-bit hexadecimal trace ids from meta tags', () => {
    const hexTraceId = '0123456789abcdef0123456789abcdef'
    expect(getDocumentTraceId(createMetaDocument(hexTraceId, String(getTimeOrigin())))).toBe(hexTraceId)
  })

  it('currently returns non-positive and malformed trace ids without format validation', () => {
    expect(getDocumentTraceId(createMetaDocument('0', String(getTimeOrigin())))).toBe('0')
    expect(getDocumentTraceId(createMetaDocument('-1', String(getTimeOrigin())))).toBe('-1')
    expect(getDocumentTraceId(createMetaDocument('bad-id', String(getTimeOrigin())))).toBe('bad-id')
  })

  it('currently returns the trace id when trace time is in the future', () => {
    expect(getDocumentTraceId(createMetaDocument('99999', String(getTimeOrigin() + ONE_DAY)))).toBe('99999')
  })
})

describe('getDocumentTraceDataFromMeta', () => {
  it('gets data from meta', () => {
    expect(
      getDocumentTraceDataFromMeta(
        createDocument(
          `${HTML_DOCTYPE}
          <html>
            <head>
              <meta name="dd-trace-id" content="123" />
              <meta name="dd-trace-time" content="456" />
            </head>
            <body>
            </body>
          </html>`
        )
      )
    ).toEqual({ traceId: '123', traceTime: 456 as TimeStamp })
  })

  it('returns undefined if a meta is missing', () => {
    expect(
      getDocumentTraceDataFromMeta(
        createDocument(
          `${HTML_DOCTYPE}
          <html>
            <head>
              <meta name="dd-trace-id" content="123" />
            </head>
            <body>
            </body>
          </html>`
        )
      )
    ).toEqual(undefined)
  })
})

describe('findTraceComment', () => {
  const DATADOG_COMMENT = '\n<!-- DATADOG;foo=bar -->\n'

  it('returns undefined if no comment is present', () => {
    expect(findTraceComment(createDocument(HTML_DOCTYPE + HTML_CONTENT))).toBe(undefined)
  })

  it('returns undefined if no body is present', () => {
    expect(findTraceComment(createDocument(`${HTML_DOCTYPE}<html></html>`))).toBe(undefined)
  })

  it('finds a comment before the doctype', () => {
    expect(findTraceComment(createDocument(DATADOG_COMMENT + HTML_DOCTYPE + HTML_CONTENT))).toBe('foo=bar')
  })

  it('finds a comment before the HTML content', () => {
    expect(findTraceComment(createDocument(HTML_DOCTYPE + DATADOG_COMMENT + HTML_CONTENT))).toBe('foo=bar')
  })

  it('finds a comment after the HTML content', () => {
    expect(findTraceComment(createDocument(HTML_DOCTYPE + HTML_CONTENT + DATADOG_COMMENT))).toBe('foo=bar')
  })

  it('finds a comment at the end of the body', () => {
    expect(findTraceComment(createDocument(`${HTML_DOCTYPE}<html><body>${DATADOG_COMMENT}</body></html>`))).toBe(
      'foo=bar'
    )
  })

  it("doesn't match comments without the DATADOG; prefix", () => {
    expect(findTraceComment(createDocument(`${HTML_DOCTYPE}${HTML_CONTENT}<!-- foo=bar -->`))).toBe(undefined)
  })

  it("doesn't look for comments nested below the body", () => {
    expect(
      findTraceComment(createDocument(`${HTML_DOCTYPE}<html><body><div>${DATADOG_COMMENT}</div></body></html>`))
    ).toBe(undefined)
  })

  it('finds a comment surrounded by newlines', () => {
    expect(findTraceComment(createDocument(`<!--\nDATADOG;foo=bar\n-->${HTML_DOCTYPE}${HTML_CONTENT}`))).toBe('foo=bar')
  })
})

describe('createDocumentTraceData', () => {
  it('parses a trace comment', () => {
    expect(createDocumentTraceData('123', '456')).toEqual({
      traceId: '123',
      traceTime: 456 as TimeStamp,
    })
  })

  it('returns undefined if the time is not a number', () => {
    expect(createDocumentTraceData('123', '4x6')).toBe(undefined)
    expect(createDocumentTraceData('123', 'NaN')).toBe(undefined)
  })

  it('returns undefined if the time is zero', () => {
    expect(createDocumentTraceData('123', '0')).toBe(undefined)
  })

  it('returns undefined if the time is missing', () => {
    expect(createDocumentTraceData('123', undefined)).toBe(undefined)
  })

  it('returns undefined if the trace id is missing', () => {
    expect(createDocumentTraceData(undefined, '456')).toBe(undefined)
  })

  it('returns undefined if the trace id is empty', () => {
    expect(createDocumentTraceData('', '456')).toBe(undefined)
  })
})

function createDocument(content: string) {
  return new DOMParser().parseFromString(content, 'text/html')
}

function createMetaDocument(traceId: string, traceTime: string) {
  return createDocument(
    `${HTML_DOCTYPE}
    <html>
      <head>
        <meta name="dd-trace-id" content="${traceId}" />
        <meta name="dd-trace-time" content="${traceTime}" />
      </head>
      <body>
      </body>
    </html>`
  )
}
