/**
 * Phoenix ERP V3 — API Client
 * 所有请求经 Next.js rewrites 代理到 NestJS 后端 (3100)
 */

import type { CrudListResponse, PaginationParams } from "@/types";
import { dispatchAuthExpired } from "@/lib/auth-dispatch";
import { BROWSER_LOGIN_KEY, isSameRefreshedSession, readBrowserLogin, refreshAndPersistSession, sharedLoginId, adoptSharedAccessToken } from "@/lib/auth-session";

const API_BASE = "/api";

// ── Token 管理 ──────────────────────────────────────────────
function getToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    // ✅ 优先读取 phoenix_token（AuthContext 的存储方式）
    const direct = sessionStorage.getItem("phoenix_token");
    if (direct) return adoptSharedAccessToken(direct);
    // 兜底：兼容旧版存储方式（phoenix_user.token）
    const user = JSON.parse(sessionStorage.getItem("phoenix_user") || "null");
    return user?.token ?? null;
  } catch {
    return null;
  }
}

// ── 静默 Refresh —— 当 token 剩余时间 < REFRESH_THRESHOLD 时主动续期 ───────
// 用户全程无感：每次 API 调用前都顺路检查；并发请求共享同一次 refresh
const REFRESH_THRESHOLD_SEC = 30 * 60;   // 剩余 <30min 即续期
let refreshPromise: Promise<string | null> | null = null;

function decodeExp(t: string): number | null {
  try {
    const payload = t.split('.')[1];
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof json.exp === 'number' ? json.exp : null;
  } catch { return null; }
}

async function tryRefresh(currentToken: string): Promise<string | null> {
  // 多个并发请求只发一次 refresh
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      return await refreshAndPersistSession(currentToken);
    } catch { return null; }
    finally {
      // 留一段冷却窗口避免风暴
      setTimeout(() => { refreshPromise = null; }, 1500);
    }
  })();
  return refreshPromise;
}

async function ensureFreshToken(): Promise<void> {
  const t = getToken();
  if (!t) return;
  const exp = decodeExp(t);
  if (!exp) return;
  const remaining = exp - Math.floor(Date.now() / 1000);
  if (remaining > 0 && remaining < REFRESH_THRESHOLD_SEC) {
    await tryRefresh(t);
  }
}

// ── 基础请求封装 ─────────────────────────────────────────────
// 韧性策略（生产稳定性兜底）：
//   - 401:   重试 1 次（网络抖动 / 后端冷启等"伪 401"），仍失败则抛
//   - 5xx:   指数退避 800ms / 2000ms，共 3 次
//   - 网络错误 (fetch reject)：等同 5xx 处理
//   - 其它 4xx（403/404 等业务错误）：不重试，直接抛
//
// 401 真失败 → 抛带 code='AUTH_EXPIRED' 的 Error，由全局 hook
// (window 'api:auth-expired' event) 接管跳转 + 友好提示
const RETRY_DELAYS_MS = [800, 2000];   // 5xx 重试时序
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type AuthSubcode = 'NO_TOKEN' | 'TOKEN_EXPIRED' | 'INVALID_TOKEN' | 'PERMS_CHANGED';
export interface ApiError extends Error {
  status?: number;
  code?: 'AUTH_EXPIRED' | 'SERVER' | 'NETWORK';
  subcode?: AuthSubcode;
  errors?: string[];
  businessCode?: string;
  details?: Partial<Record<'gradeCode'|'dailyLogId'|'remaining'|'currentVersion'|'documentNo'|'blockingDocumentNo'|'existingDocumentId', string | number>>;
}

function makeError(message: string, status?: number, code?: ApiError['code'], subcode?: AuthSubcode, silent?: boolean, errors?: string[]): ApiError {
  const e = new Error(message) as ApiError;
  e.status = status; e.code = code; e.subcode = subcode; e.errors = errors;
  // G25-B：派发全局 api-error 事件，ToastContext 自动 show error toast
  //   401 已有专门 dispatchAuthExpired 处理（跳登录），这里不重复
  //   G70：silent=true 的请求（如可选总览 strip）不弹全局 toast，静默降级
  if (typeof window !== 'undefined' && status !== 401 && !silent) {
    window.dispatchEvent(new CustomEvent('api-error', {
      detail: { message, status, code, subcode, errors }
    }));
  }
  return e;
}

type BoundSession = { token: string; hadSharedToken: boolean; loginId: string | null };

export function captureBoundSession(): BoundSession {
  const token = getToken();
  return {
    token: token ?? '',
    loginId: readBrowserLogin(token),
    hadSharedToken: typeof window !== 'undefined' && localStorage.getItem('phoenix_token') !== null,
  };
}

export function assertBoundSession(boundSession?: BoundSession): string | null {
  const current = getToken();
  if (!boundSession) return current;
  const shared = typeof window === 'undefined' ? null : localStorage.getItem('phoenix_token');
  if (boundSession.loginId) {
    if (shared && sharedLoginId(shared) === boundSession.loginId &&
      current && sessionStorage.getItem(BROWSER_LOGIN_KEY) === boundSession.loginId) return shared;
  } else if (isSameRefreshedSession(boundSession.token, current ?? '') &&
    (!(boundSession.hadSharedToken || shared !== null) || shared === current)) {
    return current;
  }
  throw new DOMException('Session changed', 'AbortError');
}

async function rawFetch(path: string, options: RequestInit, attempt: number, max5xxRetries: number, signal?: AbortSignal, boundSession?: BoundSession): Promise<Response> {
  const token = assertBoundSession(boundSession);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const headers: HeadersInit = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };
  try {
    return await fetch(`${API_BASE}${path}`, { ...options, headers, signal });
  } catch (netErr) {
    if (netErr instanceof Error && netErr.name === 'AbortError') throw netErr; // propagate immediately — no retry
    // 网络层失败按 5xx 处理
    if (attempt < max5xxRetries) {
      await sleep(RETRY_DELAYS_MS[attempt] ?? 2000);
      return rawFetch(path, options, attempt + 1, max5xxRetries, signal, boundSession);
    }
    throw makeError(netErr instanceof Error && netErr.message || '网络连接失败，请检查网络后重试', undefined, 'NETWORK');
  }
}

async function request<T = unknown>(
  path: string,
  options: RequestInit & { signal?: AbortSignal; silent?: boolean; bindSession?: boolean | BoundSession; retry?: boolean } = {}
): Promise<T> {
  const { signal, silent, bindSession, retry = true, ...fetchOptions } = options;
  const transportRetries=retry?2:0;
  const boundSession = bindSession === true ? captureBoundSession() : bindSession || undefined;
  // 主动静默 refresh：若 token 即将到期就先续期再发请求（用户全程无感）
  // 跳过 refresh 端点自身避免递归
  if (!bindSession && !path.startsWith('/auth/refresh')) {
    await ensureFreshToken();
  }

  const dispatchedToken = boundSession ? assertBoundSession(boundSession) : null;
  let res = await rawFetch(path, fetchOptions, 0, transportRetries, signal, boundSession);

  // 收到 TOKEN_EXPIRED → 兜底再 refresh 一次重试（处理"刚好卡在边界过期"的场景）
  if (!bindSession && res.status === 401 && !path.startsWith('/auth/refresh')) {
    const body = await res.clone().json().catch(() => ({})) as { subcode?: AuthSubcode };
    if (body.subcode === 'TOKEN_EXPIRED') {
      const current = getToken();
      if (current) {
        const newTok = await tryRefresh(current);
        if (newTok) {
          // 用新 token 重发原请求
          res = await rawFetch(path, fetchOptions, 0, transportRetries, signal, boundSession);
        }
      }
    }
  }

  // 401 一次"伪 401"重试（网络抖动 / 后端 502 透传出 401 等）
  if (retry && res.status === 401) {
    await sleep(800);
    res = await rawFetch(path, fetchOptions, 0, 2, signal, boundSession);
  }

  // 5xx 指数退避
  let attempt = 0;
  while (retry && res.status >= 500 && attempt < RETRY_DELAYS_MS.length) {
    await sleep(RETRY_DELAYS_MS[attempt]);
    res = await rawFetch(path, fetchOptions, 0, 2, signal, boundSession);
    attempt++;
  }

  assertBoundSession(boundSession);
  if (res.status === 401) {
    // 读取后端标准化 subcode
    const errBody = await res.json().catch(() => ({})) as { subcode?: AuthSubcode; message?: string };
    const activeToken = assertBoundSession(boundSession);
    // A late 401 for a credential already renewed must not log the user out.
    if (boundSession && dispatchedToken !== activeToken && !retry) {
      throw makeError(errBody.message || '登录已续期，请重试', 401, 'AUTH_EXPIRED', errBody.subcode, true);
    }
    const subcode: AuthSubcode = errBody.subcode || 'INVALID_TOKEN';
    const message = errBody.message || '登录已过期，请重新登录';

    // 通知全局拦截器；reason 字段决定登录页提示文案
    // 通过共享防抖函数派发（与 AuthFetchInterceptor 共用同一个冷却锁，避免重复事件）
    {
      const reason = subcode === 'PERMS_CHANGED' ? 'perms_changed' : 'expired';
      dispatchAuthExpired(reason);
    }
    throw makeError(message, 401, 'AUTH_EXPIRED', subcode);
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: res.statusText })) as {
      message?: string | string[];
      msg?: string;
      errors?: unknown;
      code?: unknown;
      [key: string]: unknown;
    };
    assertBoundSession(boundSession);
    const validationErrors = Array.isArray(err?.errors)
      ? err.errors.map(item => String(item).trim()).filter(Boolean)
      : [];
    const baseMessage = (Array.isArray(err?.message) ? err.message.join('；') : err?.message)
      || err?.msg
      || `请求失败 (HTTP ${res.status})`;
    const message = validationErrors.length > 0
      ? `${baseMessage}：${validationErrors.join('；')}`
      : baseMessage;
    const error = makeError(message, res.status, res.status >= 500 ? 'SERVER' : undefined, undefined, silent, validationErrors);
    if (typeof err.code === 'string') error.businessCode = err.code;
    error.details = {};
    for (const field of ['gradeCode','dailyLogId','remaining','currentVersion','documentNo','blockingDocumentNo','existingDocumentId'] as const) {
      const value = err[field];
      if (typeof value === 'number' || typeof value === 'string') error.details[field] = value;
    }
    throw error;
  }

  const data = await res.json();
  assertBoundSession(boundSession);
  // 审批提交后，后端经 ApprovalHintInterceptor 注入 __approvalHint（下一审批人）→ 派发全局事件，
  // 由 ToastContext 统一弹"已提交给 X 审批"。所有走审批的业务接口自动生效。
  if (data && typeof data === 'object' && (data as { __approvalHint?: unknown }).__approvalHint && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('approval-hint', { detail: (data as { __approvalHint: unknown }).__approvalHint }));
  }
  return data as T;
}

// ── Auth ─────────────────────────────────────────────
export interface LoginResponse {
  code: number;
  token: string;
  user_info: {
    userId: number;
    username: string;
    realNameZh: string;
    role: string;
    permissions: string[];
    storeCode?: string;
    store_code?: string;
    locale?: string;
    sub: number;
  };
}

export const authApi = {
  login: (username: string, password: string) =>
    request<LoginResponse>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
};

// ── Generic CRUD ─────────────────────────────────────────────
export const crudApi = {
  list: <T = Record<string, unknown>>(
    table: string,
    params: PaginationParams = {},
    opts: { signal?: AbortSignal; silent?: boolean } = {}
  ): Promise<CrudListResponse<T>> => {
    const qs = new URLSearchParams();
    // 将 page/pageSize 转换为后端期望的 limit/offset
    const { page, pageSize, ...rest } = params as Record<string, unknown>;
    const _page = Number(page) || 1;
    const _size = Number(pageSize) || 20;
    qs.set("limit",  String(_size));
    qs.set("offset", String((_page - 1) * _size));
    Object.entries(rest).forEach(([k, v]) => {
      if (v !== undefined && v !== "") qs.set(k, String(v));
    });
    return request<CrudListResponse<T>>(
      `/crud/${table}?${qs.toString()}`,
      { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.silent ? { silent: true } : {}) }
    );
  },

  get: <T = Record<string, unknown>>(table: string, id: number | string) =>
    request<T>(`/crud/${table}/${encodeURIComponent(String(id))}`),

  create: <T = Record<string, unknown>>(
    table: string,
    data: Record<string, unknown>
  ) =>
    request<T>(`/crud/${table}`, {
      method: "POST",
      body: JSON.stringify(data),
    }),

  update: <T = Record<string, unknown>>(
    table: string,
    id: number | string,
    data: Record<string, unknown>
  ) =>
    request<T>(`/crud/${table}/${encodeURIComponent(String(id))}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),

  delete: (table: string, id: number | string) =>
    request(`/crud/${table}/${encodeURIComponent(String(id))}`, { method: "DELETE" }),
};

// ── 数据字典 ─────────────────────────────────────────────────
export const dictApi = {
  getByType: (dictType: string) =>
    crudApi.list("sys_dict", { dict_type: dictType, limit: 200 }),
};

// Production management MVP endpoints. These wrappers keep the farm pages on
// the transactional APIs instead of the deprecated Generic CRUD write paths.
export const farmProductionApi = {
  listVetFlocks: () => request<{code:number;data:Record<string,unknown>[]}>('/farm/vet/flocks'),
  listVetMedications: (params: Record<string,string>) => request<{code:number;data:Record<string,unknown>[]}>('/farm/vet/medications?'+new URLSearchParams(params)),
  listImmuneVaccines: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params);
    return request<{ code: number; data: Record<string, unknown>[] }>(`/farm/immune/vaccines${qs.toString() ? `?${qs}` : ''}`);
  },
  listImmuneInventoryBatches: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params);
    return request<{ code: number; data: Record<string, unknown>[] }>(`/farm/immune/lots${qs.toString() ? `?${qs}` : ''}`);
  },
  listImmunePlans: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params);
    return request<{ code: number; data: Record<string, unknown>[] }>(`/farm/immune/plans${qs.toString() ? `?${qs}` : ''}`);
  },
  createImmunePlan: (body: Record<string, unknown>) =>
    request<{ code: number; data: Record<string, unknown> }>('/farm/immune/plans', { method: 'POST', body: JSON.stringify(body) }),
  executeImmunePlan: (id: number, body: Record<string, unknown> = {}) =>
    request<{ code: number; data: Record<string, unknown> }>(`/farm/immune/plans/${id}/execute`, { method: 'POST', body: JSON.stringify(body) }),
  cancelImmunePlan: (id: number) =>
    request<{ code: number; data: Record<string, unknown> }>(`/farm/immune/plans/${id}/cancel`, { method: 'POST', body: JSON.stringify({}) }),
  listMedicationRecords: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params);
    return request<{ code: number; data: Record<string, unknown>[] }>(`/farm/medication-records${qs.toString() ? `?${qs}` : ''}`);
  },
  listWithdrawals: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params);
    return request<{ code: number; data: Record<string, unknown>[] }>(`/farm/medication-records/withdrawals${qs.toString() ? `?${qs}` : ''}`);
  },
  createMedicationRecord: (body: Record<string, unknown>) =>
    request<{ code: number; data: Record<string, unknown> }>('/farm/medication-records', { method: 'POST', body: JSON.stringify(body) }),
  cancelMedicationRecord: (id: number) =>
    request<{ code: number; data: Record<string, unknown> }>(`/farm/medication-records/${id}/cancel`, { method: 'POST', body: JSON.stringify({}) }),
  listMedicineLots: (params: Record<string, string>) => {
    const qs = new URLSearchParams(params);
    return request<{ code: number; data: Record<string, unknown>[] }>(`/farm/medicine/lots?${qs}`);
  },
};

export default request;
