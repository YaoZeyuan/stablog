import { describe, expect, it } from 'vitest'
import { calculateTaskEstimate } from '../../src/shared/runtime/task_estimate.js'

describe('任务耗时估算', () => {
  it.each([
    [0, 0], [1, 1], [10, 1], [11, 2], [50, 5], [51, 6],
  ])('按每十条微博一次请求估算 %i 条微博', (mblogCount, requestCount) => {
    expect(calculateTaskEstimate({
      estimatedMblogCount: mblogCount,
      requestIntervalSeconds: 10,
      isSkipGeneratePdf: true,
    }).simulatedRequestCount).toBe(requestCount)
  })

  it('分别计算自定义请求间隔和每条一秒的 PDF 渲染耗时', () => {
    expect(calculateTaskEstimate({
      estimatedMblogCount: 51,
      requestIntervalSeconds: 20,
      isSkipGeneratePdf: false,
    })).toMatchObject({
      estimatedRequestSeconds: 120,
      estimatedPdfRenderSeconds: 51,
      estimatedTotalSeconds: 171,
    })
  })

  it('跳过 PDF 并使用实际任务与缓存动态扣减剩余请求', () => {
    expect(calculateTaskEstimate({
      estimatedMblogCount: 50,
      requestIntervalSeconds: 10,
      isSkipGeneratePdf: true,
      knownRequestCount: 8,
      actualNetworkRequestCount: 3,
      cacheHits: 2,
    })).toMatchObject({
      estimatedRequestSeconds: 30,
      estimatedPdfRenderSeconds: 0,
      estimatedTotalSeconds: 30,
    })
  })
})
