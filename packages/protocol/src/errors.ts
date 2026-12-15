export const ERROR_CODES = [
  'INVALID_ARG',
  'NOT_FOUND',
  'PRECONDITION',
  'OUT_OF_BOUNDS',
  'BRIDGE_UNAVAILABLE',
  'TIMEOUT',
  'CONFLICT',
  'LOOP_DETECTED',
  'STEP_LIMIT',
  'NEEDS_CONFIRM',
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ToolError {
  code: ErrorCode;
  message: string;
  hint?: string;
  details?: unknown;
}

const DEFAULT_HINTS: Record<ErrorCode, string> = {
  INVALID_ARG: '请检查参数类型与取值，必要时先调用 scene_describe / field_list 获取合法值。',
  NOT_FOUND: '实体或字段不存在，请先调用 scene_describe 获取真实 id。',
  PRECONDITION: '前置条件不满足，请先完成必要的查询或显示操作。',
  OUT_OF_BOUNDS: '位置超出模型范围，请使用 scene_describe 返回的 bounds 修正数值。',
  BRIDGE_UNAVAILABLE: '请先在浏览器打开终端打印的带 token 的地址，再重试。',
  TIMEOUT: '操作超时，请减少负载（关闭流线或降低截图分辨率）后重试一次。',
  CONFLICT: '场景已变化，请重新调用 scene_describe 获取最新状态。',
  LOOP_DETECTED: '检测到重复操作，请换一个思路，或向用户请求澄清。',
  STEP_LIMIT: '已达到工具步数/LLM 调用上限，请总结当前进展或把任务拆小后重试。',
  NEEDS_CONFIRM: '该操作具有破坏性，需要用户明确确认后重试。',
  INTERNAL: '内部错误，请重试一次；仍失败则停止并说明原因。',
};

export function hintFor(code: ErrorCode): string {
  return DEFAULT_HINTS[code];
}

/** Thrown by pure state transitions; always carries a model-facing hint. */
export class ToolFailure extends Error {
  readonly code: ErrorCode;
  readonly hint: string;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, hint?: string, details?: unknown) {
    super(message);
    this.name = 'ToolFailure';
    this.code = code;
    this.hint = hint ?? DEFAULT_HINTS[code];
    this.details = details;
  }

  toToolError(): ToolError {
    const out: ToolError = { code: this.code, message: this.message, hint: this.hint };
    if (this.details !== undefined) out.details = this.details;
    return out;
  }
}

export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolFailure) return error.toToolError();
  if (isToolError(error)) return error;
  if (error instanceof Error) {
    return { code: 'INTERNAL', message: error.message, hint: DEFAULT_HINTS.INTERNAL };
  }
  return { code: 'INTERNAL', message: String(error), hint: DEFAULT_HINTS.INTERNAL };
}

export function isToolError(value: unknown): value is ToolError {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.code === 'string' && typeof v.message === 'string';
}

export function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}
