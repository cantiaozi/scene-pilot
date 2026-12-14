export interface ParamSpecBase {
  description: string;
  required?: boolean;
  default?: unknown;
}

export interface StringParamSpec extends ParamSpecBase {
  kind: 'string';
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

export interface NumberParamSpec extends ParamSpecBase {
  kind: 'number';
  minimum?: number;
  maximum?: number;
  integer?: boolean;
}

export interface BooleanParamSpec extends ParamSpecBase {
  kind: 'boolean';
}

export interface StringArrayParamSpec extends ParamSpecBase {
  kind: 'stringArray';
  enum?: readonly string[];
  minItems?: number;
  maxItems?: number;
}

export interface NumberPairParamSpec extends ParamSpecBase {
  kind: 'numberPair';
  minimum?: number;
  maximum?: number;
}

export type ParamSpec =
  | StringParamSpec
  | NumberParamSpec
  | BooleanParamSpec
  | StringArrayParamSpec
  | NumberPairParamSpec;

export type ParamSpecs = Record<string, ParamSpec>;

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; issues: ValidationIssue[] };

export type JsonSchema = Record<string, unknown>;

export interface JsonSchemaObject extends JsonSchema {
  type: 'object';
  properties: Record<string, JsonSchema>;
  required: string[];
  additionalProperties: false;
}

export function requiredParams(input: ParamSpecs): string[] {
  return Object.entries(input)
    .filter(([, spec]) => spec.required === true)
    .map(([name]) => name);
}

function propertySchema(spec: ParamSpec): JsonSchema {
  const schema: JsonSchema = { description: spec.description };
  if (spec.default !== undefined) schema.default = spec.default;
  switch (spec.kind) {
    case 'string':
      schema.type = 'string';
      if (spec.enum) schema.enum = [...spec.enum];
      if (spec.minLength !== undefined) schema.minLength = spec.minLength;
      if (spec.maxLength !== undefined) schema.maxLength = spec.maxLength;
      if (spec.pattern !== undefined) schema.pattern = spec.pattern;
      break;
    case 'number':
      schema.type = spec.integer ? 'integer' : 'number';
      if (spec.minimum !== undefined) schema.minimum = spec.minimum;
      if (spec.maximum !== undefined) schema.maximum = spec.maximum;
      break;
    case 'boolean':
      schema.type = 'boolean';
      break;
    case 'stringArray': {
      schema.type = 'array';
      const items: JsonSchema = { type: 'string' };
      if (spec.enum) items.enum = [...spec.enum];
      schema.items = items;
      if (spec.minItems !== undefined) schema.minItems = spec.minItems;
      if (spec.maxItems !== undefined) schema.maxItems = spec.maxItems;
      break;
    }
    case 'numberPair':
      schema.type = 'array';
      schema.items = {
        type: 'number',
        ...(spec.minimum !== undefined ? { minimum: spec.minimum } : {}),
        ...(spec.maximum !== undefined ? { maximum: spec.maximum } : {}),
      };
      schema.minItems = 2;
      schema.maxItems = 2;
      break;
    default: {
      const exhaustive: never = spec;
      void exhaustive;
    }
  }
  return schema;
}

export function toJsonSchema(input: ParamSpecs): JsonSchemaObject {
  const properties: Record<string, JsonSchema> = {};
  for (const [name, spec] of Object.entries(input)) {
    properties[name] = propertySchema(spec);
  }
  return {
    type: 'object',
    properties,
    required: requiredParams(input),
    additionalProperties: false,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateOne(spec: ParamSpec, value: unknown): string | null {
  switch (spec.kind) {
    case 'string': {
      if (typeof value !== 'string') return '必须是字符串';
      if (spec.minLength !== undefined && value.length < spec.minLength) {
        return `长度不能少于 ${spec.minLength}`;
      }
      if (spec.maxLength !== undefined && value.length > spec.maxLength) {
        return `长度不能超过 ${spec.maxLength}`;
      }
      if (spec.enum && !spec.enum.includes(value)) return `只能是 ${spec.enum.join(' / ')}`;
      if (spec.pattern && !new RegExp(spec.pattern).test(value)) return `格式不匹配 ${spec.pattern}`;
      return null;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '必须是有限数字';
      if (spec.integer && !Number.isInteger(value)) return '必须是整数';
      if (spec.minimum !== undefined && value < spec.minimum) return `不能小于 ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `不能大于 ${spec.maximum}`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : '必须是布尔值';
    case 'stringArray': {
      if (!Array.isArray(value)) return '必须是字符串数组';
      if (spec.minItems !== undefined && value.length < spec.minItems) {
        return `至少需要 ${spec.minItems} 项`;
      }
      if (spec.maxItems !== undefined && value.length > spec.maxItems) {
        return `最多允许 ${spec.maxItems} 项`;
      }
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        if (typeof item !== 'string') return `第 ${i + 1} 项必须是字符串`;
        if (spec.enum && !spec.enum.includes(item)) {
          return `第 ${i + 1} 项只能是 ${spec.enum.join(' / ')}`;
        }
      }
      return null;
    }
    case 'numberPair': {
      if (!Array.isArray(value) || value.length !== 2) return '必须是长度为 2 的数字数组';
      for (let i = 0; i < 2; i += 1) {
        const item = value[i];
        if (typeof item !== 'number' || !Number.isFinite(item)) return `第 ${i + 1} 项必须是有限数字`;
        if (spec.minimum !== undefined && item < spec.minimum) return `第 ${i + 1} 项不能小于 ${spec.minimum}`;
        if (spec.maximum !== undefined && item > spec.maximum) return `第 ${i + 1} 项不能大于 ${spec.maximum}`;
      }
      return null;
    }
    default: {
      const exhaustive: never = spec;
      return `未知参数类型 ${String((exhaustive as { kind?: string }).kind)}`;
    }
  }
}

export function validateArgs(input: ParamSpecs, args: unknown): ValidationResult {
  if (!isPlainObject(args)) {
    return { ok: false, issues: [{ path: '', message: '参数必须是 JSON 对象' }] };
  }

  const issues: ValidationIssue[] = [];
  const value: Record<string, unknown> = {};

  for (const key of Object.keys(args)) {
    if (!(key in input)) {
      issues.push({ path: key, message: `未知参数；可用参数：${Object.keys(input).join(' / ')}` });
    }
  }

  for (const [name, spec] of Object.entries(input)) {
    const raw = args[name];
    if (raw === undefined) {
      if (spec.required) {
        issues.push({ path: name, message: '缺少必填参数' });
      } else if (spec.default !== undefined) {
        value[name] = spec.default;
      }
      continue;
    }
    const error = validateOne(spec, raw);
    if (error) {
      issues.push({ path: name, message: error });
    } else {
      value[name] = raw;
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value };
}

export function formatIssues(issues: ValidationIssue[]): string {
  return issues
    .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
    .join('；');
}
