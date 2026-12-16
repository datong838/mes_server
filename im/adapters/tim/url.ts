/**
 * adapters/tim/url.ts —— 腾讯云 IM REST URL 构造（sdkappid/identifier/usersig/random/contenttype）。
 *
 * 抽出的目的：此前 poll/fetch.ts、poll/messages.ts、group/provision.ts 三处各写一份
 * 相同查询串拼接，改一处容易漂移；统一到本文件后，签名与参数顺序只有一份实现。
 */
import { IM_CONSOLE_HOST } from './endpoints.js';

export interface TimRestUrlParams {
  path: string;
  sdkAppId: number;
  identifier: string;
  userSig: string;
  random: number;
}

export function buildTimRestUrl(params: TimRestUrlParams): string {
  const qp = new URLSearchParams({
    sdkappid: String(params.sdkAppId),
    identifier: params.identifier,
    usersig: params.userSig,
    random: String(params.random),
    contenttype: 'json',
  });
  return `https://${IM_CONSOLE_HOST}${params.path}?${qp.toString()}`;
}
