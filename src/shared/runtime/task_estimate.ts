export type TaskEstimateInput = {
  estimatedMblogCount: number
  requestIntervalSeconds: number
  isSkipGeneratePdf: boolean
  knownRequestCount?: number
  actualNetworkRequestCount?: number
  cacheHits?: number
}

export type TaskEstimate = {
  estimatedMblogCount: number
  simulatedRequestCount: number
  knownRequestCount: number
  actualNetworkRequestCount: number
  cacheHits: number
  estimatedRequestSeconds: number
  estimatedPdfRenderSeconds: number
  estimatedTotalSeconds: number
}

/** Conservative preflight estimate: one simulated request per ten posts. */
export function calculateTaskEstimate(input: TaskEstimateInput): TaskEstimate {
  const estimatedMblogCount = nonNegativeInteger(input.estimatedMblogCount)
  const requestIntervalSeconds = Math.max(10, nonNegativeInteger(input.requestIntervalSeconds))
  const simulatedRequestCount = estimatedMblogCount === 0 ? 0 : Math.ceil(estimatedMblogCount / 10)
  const knownRequestCount = nonNegativeInteger(input.knownRequestCount ?? simulatedRequestCount)
  const actualNetworkRequestCount = nonNegativeInteger(input.actualNetworkRequestCount ?? 0)
  const cacheHits = nonNegativeInteger(input.cacheHits ?? 0)
  const remainingRequestCount = Math.max(0, Math.max(simulatedRequestCount, knownRequestCount) - actualNetworkRequestCount - cacheHits)
  const estimatedRequestSeconds = remainingRequestCount * requestIntervalSeconds
  const estimatedPdfRenderSeconds = input.isSkipGeneratePdf ? 0 : estimatedMblogCount
  return {
    estimatedMblogCount,
    simulatedRequestCount,
    knownRequestCount,
    actualNetworkRequestCount,
    cacheHits,
    estimatedRequestSeconds,
    estimatedPdfRenderSeconds,
    estimatedTotalSeconds: estimatedRequestSeconds + estimatedPdfRenderSeconds,
  }
}

function nonNegativeInteger(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}
