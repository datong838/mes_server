/**
 * http/credentials.ts —— 从服务端环境变量读 IM 应用凭据（仅内存，不落盘、不回给客户端）。
 */
import type { ImAppCredentials } from '../poll/fetch.js';

export function readEnvCreds(): ImAppCredentials | null {
  const sdkAppId = Number(process.env.IM_SDKAPPID ?? 0);
  const secretKey = process.env.IM_SECRETKEY ?? '';
  const adminIdentifier = process.env.IM_ADMIN_IDENTIFIER ?? 'administrator';
  if (!Number.isInteger(sdkAppId) || sdkAppId <= 0 || secretKey.length === 0) return null;
  return { sdkAppId, secretKey, adminIdentifier };
}
