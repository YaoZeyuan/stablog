import axios, { AxiosRequestConfig, AxiosResponse } from 'axios'
import RequestConfig from '~/src/config/request.js'
import logger from '~/src/library/logger.js'
import request from 'request-promise'
import _ from 'lodash'
import { LogEventCode, LogLevel, LogStage, LogStatus } from '~/src/shared/logging/log_contract.js'

// 创建axios实例
const http = axios.create({
  timeout: RequestConfig.timeoutMs,
  headers: {
    // 加上ua
    'User-Agent': RequestConfig.ua,
    cookie: RequestConfig.cookie,
  },
})

// @ts-ignore
// http.defaults.jar = cookieJar
class Http {
  /**
   * 封装get方法
   * @param url
   * @param config
   */
  static async get(url: string, config: AxiosRequestConfig = {}) {
    const response = await Http.getResponse(url, config)
    return response?.data ?? {}
  }

  /**
   * 统一 GET 边界；需要状态码或最终重定向地址的调用方使用本方法。
   * Cookie 与 UA 仍由公共层在请求发起时统一注入。
   */
  static async getResponse(url: string, config: AxiosRequestConfig = {}): Promise<AxiosResponse> {
    const startedAt = Date.now()
    const endpoint = new URL(url).pathname
    logger.event({ eventCode: LogEventCode.HTTP_REQUEST_START, stage: LogStage.HTTP, status: LogStatus.START, level: LogLevel.INFO, message: `HTTP请求开始：GET ${endpoint}`, details: { method: 'GET', endpoint, params: config.params } })
    // 请求失败自动抛出异常
    try {
      const response = await http
      .get(
        url,
        // @ts-ignore
        {
          // @ts-ignore
          ...config,
          headers: {
            // 加上ua
            'user-agent': RequestConfig.ua,
            cookie: RequestConfig.cookie,
            ...config.headers,
          },
        },
      )
      const record = response?.data ?? {}
      logger.event({ eventCode: LogEventCode.HTTP_REQUEST_SUCCESS, stage: LogStage.HTTP, status: LogStatus.SUCCESS, level: LogLevel.INFO, durationMs: Date.now() - startedAt, message: `HTTP请求完成：GET ${endpoint}`, details: { method: 'GET', endpoint, statusCode: response.status, resultType: Array.isArray(record) ? 'array' : typeof record } })
      return response
    } catch (error) {
      logger.event({ eventCode: LogEventCode.HTTP_REQUEST_FAILURE, stage: LogStage.HTTP, status: LogStatus.FAILURE, level: LogLevel.ERROR, durationMs: Date.now() - startedAt, message: `HTTP请求失败：GET ${endpoint}`, error: logger.serializeError(error), details: { method: 'GET', endpoint } })
      throw error
    }
  }

  /**
   * axios封装的arraybuffer由于使用了stream, 重复次数多了之后会出现stream卡死的情况, 且不可恢复
   * 因此改用request封装图片下载请求
   * @param url
   */
  static async downloadImg(url: string): Promise<request.RequestPromise> {
    const startedAt = Date.now()
    const endpoint = new URL(url).pathname
    logger.event({ eventCode: LogEventCode.HTTP_REQUEST_START, stage: LogStage.HTTP, status: LogStatus.START, level: LogLevel.DEBUG, message: `图片请求开始：GET ${endpoint}`, details: { method: 'GET', endpoint } })
    try {
      const response = await request({ url, method: 'get', encoding: null, timeout: RequestConfig.timeoutMs })
      logger.event({ eventCode: LogEventCode.HTTP_REQUEST_SUCCESS, stage: LogStage.HTTP, status: LogStatus.SUCCESS, level: LogLevel.DEBUG, durationMs: Date.now() - startedAt, message: `图片请求完成：GET ${endpoint}`, details: { method: 'GET', endpoint, byteLength: Buffer.isBuffer(response) ? response.length : undefined } })
      return response
    } catch (error) {
      logger.event({ eventCode: LogEventCode.HTTP_REQUEST_FAILURE, stage: LogStage.HTTP, status: LogStatus.FAILURE, level: LogLevel.WARN, durationMs: Date.now() - startedAt, message: `图片请求失败：GET ${endpoint}`, error: logger.serializeError(error), details: { method: 'GET', endpoint } })
      throw error
    }
  }

  static rawClient = http
}

export default Http
