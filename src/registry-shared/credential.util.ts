import type { Request } from 'express';
import { bearerToken, parseBasicAuth, parseCookies } from '../common/http.util';

export interface RegistryCredential {
  sid?: string;
  bearer?: string;
  basic?: { username: string; password: string };
}

/**
 * registry 协议头的凭据解析（npm/pypi 共用骨架，只负责"解出什么凭据"，
 * 不负责"认不认"——两类客户端的 Basic 语义有意不对称，判定留在各自控制器）：
 * - npm 写路径只认 API 令牌；
 * - twine legacy 同时接受令牌与账号口令。
 */
export function readRegistryCredential(req: Request): RegistryCredential {
  const sid = parseCookies(req.header('cookie'))['yj_sid'];
  return {
    sid,
    bearer: bearerToken(req.header('authorization')) || undefined,
    basic: parseBasicAuth(req.header('authorization')) || undefined,
  };
}
