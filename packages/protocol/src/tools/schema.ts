import { AXES, CAMERA_PRESETS, CAPTURE_VIEWS, COLORMAPS, FIELD_COMPONENTS } from '../version.js';
import type { JsonSchemaObject, ParamSpec, ParamSpecs } from './params.js';
import { toJsonSchema } from './params.js';
import type { ToolName } from './names.js';
import { READ_TOOLS, TOOL_NAMES, TOOL_SUMMARIES, TOOL_TITLES, WRITE_TOOLS } from './names.js';

export interface ToolExample {
  args: Record<string, unknown>;
  note?: string;
}

export interface ToolDefinition {
  name: ToolName;
  title: string;
  description: string;
  sideEffect: 'read' | 'write';
  input: ParamSpecs;
  examples: ToolExample[];
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchemaObject;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean };
}

const requestId = (): ParamSpec => ({
  kind: 'string',
  description: '客户端生成的幂等请求 id；重复请求返回缓存结果（可选）',
  minLength: 1,
  maxLength: 100,
});

const entityId = (description: string): ParamSpec => ({
  kind: 'string',
  description,
  minLength: 1,
  maxLength: 64,
});

const fieldName = (description: string): ParamSpec => ({
  kind: 'string',
  description,
  minLength: 1,
  maxLength: 64,
});

export const toolSchemas: Record<ToolName, ToolDefinition> = {
  scene_describe: {
    name: 'scene_describe',
    title: TOOL_TITLES.scene_describe,
    description:
      '查看场景信息：实体 id/名称/类型/包围盒/可见性、字段列表、当前显示与相机状态。任何写操作前都必须先调用本工具。',
    sideEffect: 'read',
    input: {
      detail: {
        kind: 'string',
        description: 'summary 返回精简分页信息；full 额外返回字段与视图细节',
        enum: ['summary', 'full'],
        default: 'summary',
      },
      page: { kind: 'number', description: '实体分页页码，从 1 开始', integer: true, minimum: 1, default: 1 },
      requestId: requestId(),
    },
    examples: [{ args: { detail: 'full' }, note: '任务开始时读取真实实体 id 与字段名' }],
  },

  scene_find: {
    name: 'scene_find',
    title: TOOL_TITLES.scene_find,
    description:
      '按名称片段、实体类型或字段查找实体，返回匹配的实体 id（最多 20 个）。用于“机翼/机身”这类自然语言指代。',
    sideEffect: 'read',
    input: {
      nameLike: { kind: 'string', description: '名称片段，不区分大小写，例如 wing / 机身', minLength: 1, maxLength: 64 },
      type: {
        kind: 'string',
        description: '实体类型过滤',
        enum: ['body', 'surface', 'component', 'other'],
      },
      field: fieldName('要求实体具有该字段（P0 场为全局场）'),
      requestId: requestId(),
    },
    examples: [{ args: { nameLike: 'Wing' }, note: '查找所有机翼实体' }],
  },

  scene_set_visibility: {
    name: 'scene_set_visibility',
    title: TOOL_TITLES.scene_set_visibility,
    description:
      '批量显示或隐藏实体。ids 必须来自 scene_describe / scene_find；返回新状态与 512×384 截图。',
    sideEffect: 'write',
    input: {
      ids: {
        kind: 'stringArray',
        description: '实体 id 数组，必须是已存在的 id',
        minItems: 1,
        maxItems: 200,
        required: true,
      },
      visible: { kind: 'boolean', description: 'true 显示，false 隐藏', required: true },
      requestId: requestId(),
    },
    examples: [{ args: { ids: ['e_wing_left', 'e_wing_right'], visible: false }, note: '隐藏左右机翼' }],
  },

  camera_set: {
    name: 'camera_set',
    title: TOOL_TITLES.camera_set,
    description:
      '设置相机：六视图/等轴测预设、对准某个实体、或 fitAll 全览。坐标系 Z-up，单位米。返回新相机参数与截图。',
    sideEffect: 'write',
    input: {
      preset: { kind: 'string', description: '相机预设视角', enum: [...CAMERA_PRESETS] },
      target: entityId('相机对准的实体 id；不传则保持当前目标'),
      fitAll: { kind: 'boolean', description: '是否缩放到可见实体全览' },
      requestId: requestId(),
    },
    examples: [
      { args: { preset: 'iso', fitAll: true }, note: '左前上方等轴测全览' },
      { args: { preset: 'top', target: 'e_fuselage' }, note: '对准机身俯视' },
    ],
  },

  camera_animate: {
    name: 'camera_animate',
    title: TOOL_TITLES.camera_animate,
    description: '相机动画转场到目标视角，时长 ≤600ms；返回完成信号与截图。用于演示与出图前摆位。',
    sideEffect: 'write',
    input: {
      preset: { kind: 'string', description: '目标预设视角', enum: [...CAMERA_PRESETS] },
      target: entityId('动画后对准的实体 id'),
      durationMs: { kind: 'number', description: '动画时长（毫秒），0–600', minimum: 0, maximum: 600, default: 400 },
      requestId: requestId(),
    },
    examples: [{ args: { preset: 'front', durationMs: 500 }, note: '500ms 平滑转到前视图' }],
  },

  field_list: {
    name: 'field_list',
    title: TOOL_TITLES.field_list,
    description: '列出可用场：名称、维度、最小值、最大值、单位。写 field_show 前必须先用本工具或 scene_describe 获取真实字段名。',
    sideEffect: 'read',
    input: {
      scope: entityId('可选：限定实体范围；P0 场为全局场，scope 仅作校验'),
      requestId: requestId(),
    },
    examples: [{ args: {}, note: '列出 PressureCoefficient / Velocity / Temperature' }],
  },

  field_show: {
    name: 'field_show',
    title: TOOL_TITLES.field_show,
    description:
      '显示标量场云图。colormap 只能是 turbo/viridis/coolwarm/grayscale；range 必须是递增二元组；标量字段 component 只能是 magnitude。不重建几何。',
    sideEffect: 'write',
    input: {
      name: { ...fieldName('字段名，必须来自 field_list / scene_describe'), required: true },
      colormap: { kind: 'string', description: '色带', enum: [...COLORMAPS] },
      range: { kind: 'numberPair', description: '显示范围 [min, max]，min < max' },
      component: { kind: 'string', description: '矢量场分量；标量场只能 magnitude', enum: [...FIELD_COMPONENTS] },
      visible: { kind: 'boolean', description: '是否显示云图，默认 true', default: true },
      requestId: requestId(),
    },
    examples: [
      {
        args: { name: 'PressureCoefficient', colormap: 'turbo', range: [-1, 1] },
        note: '压力系数 turbo 色带 ±1',
      },
    ],
  },

  slice_set: {
    name: 'slice_set',
    title: TOOL_TITLES.slice_set,
    description:
      '设置或关闭 x/y/z 剖切面（GPU clipping）。位置必须在模型包围盒内；启用前必须先 field_show。',
    sideEffect: 'write',
    input: {
      enabled: { kind: 'boolean', description: 'true 启用剖切，false 关闭', required: true },
      axis: { kind: 'string', description: '剖切轴', enum: [...AXES] },
      position: { kind: 'number', description: '剖切位置（米），需在模型对应轴范围内' },
      requestId: requestId(),
    },
    examples: [{ args: { enabled: true, axis: 'y', position: 0 }, note: '沿 y=0 剖切' }],
  },

  streamlines_configure: {
    name: 'streamlines_configure',
    title: TOOL_TITLES.streamlines_configure,
    description: '开关流线并调整粗细（0.5–8）、速度（0–20）、颜色（#rrggbb）。流线为预生成几何，不更新顶点缓冲。',
    sideEffect: 'write',
    input: {
      enabled: { kind: 'boolean', description: '是否显示流线', required: true },
      width: { kind: 'number', description: '线宽，默认 1.6', minimum: 0.5, maximum: 8 },
      speed: { kind: 'number', description: '流动速度，默认 1', minimum: 0, maximum: 20 },
      color: {
        kind: 'string',
        description: '流线颜色，#rrggbb',
        pattern: '^#[0-9a-fA-F]{6}$',
      },
      requestId: requestId(),
    },
    examples: [{ args: { enabled: true, width: 2, speed: 1.5 }, note: '开启流线并加粗' }],
  },

  probe_query: {
    name: 'probe_query',
    title: TOOL_TITLES.probe_query,
    description:
      '在实体表面取场值：传 entityId + field，可选 screenPoint（CSS 像素）指定拾取点。返回 value、unit、worldPoint，并在场景中留下探针标记。',
    sideEffect: 'read',
    input: {
      entityId: { ...entityId('要探测的实体 id'), required: true },
      field: { ...fieldName('要读取的字段名'), required: true },
      screenPoint: {
        kind: 'numberPair',
        description: '画布屏幕坐标 [x, y]（CSS 像素），用于面级拾取；不传则用实体中心',
        minimum: 0,
        maximum: 8192,
      },
      requestId: requestId(),
    },
    examples: [{ args: { entityId: 'e_fuselage', field: 'PressureCoefficient' }, note: '读取机身压力系数' }],
  },

  view_capture: {
    name: 'view_capture',
    title: TOOL_TITLES.view_capture,
    description:
      '截图：指定分辨率（默认 1280×960）；views 传入多个视角时合成一张带标签的拼图，并临时切换相机后恢复。',
    sideEffect: 'read',
    input: {
      width: { kind: 'number', description: '宽度像素，256–3840', integer: true, minimum: 256, maximum: 3840 },
      height: { kind: 'number', description: '高度像素，256–2160', integer: true, minimum: 256, maximum: 2160 },
      views: {
        kind: 'stringArray',
        description: '多视图列表；不传则截当前视角',
        enum: [...CAPTURE_VIEWS],
        minItems: 1,
        maxItems: 4,
      },
      requestId: requestId(),
    },
    examples: [
      { args: { width: 1920, height: 1080 }, note: '导出当前视角 1080p' },
      { args: { views: ['front', 'top', 'left'], width: 1280 }, note: '前/上/左三视图合成' },
    ],
  },

  report_compose: {
    name: 'report_compose',
    title: TOOL_TITLES.report_compose,
    description:
      '生成单页后处理报告：多视图拼图 + 标题 + 探针表，输出 HTML 文件与 PNG 预览路径（reports/ 目录）。',
    sideEffect: 'write',
    input: {
      title: { kind: 'string', description: '报告标题', minLength: 1, maxLength: 100, required: true },
      views: {
        kind: 'stringArray',
        description: '报告包含的视角',
        enum: [...CAPTURE_VIEWS],
        minItems: 1,
        maxItems: 4,
        default: ['front', 'top', 'left'],
      },
      includeProbes: { kind: 'boolean', description: '是否附探针数据表', default: true },
      requestId: requestId(),
    },
    examples: [
      { args: { title: '压力系数三视图报告', views: ['front', 'top', 'left'] }, note: '标准三视图报告' },
    ],
  },
};

export const toolList: ToolDefinition[] = TOOL_NAMES.map((name) => toolSchemas[name]);

export function getToolDefinition(name: string): ToolDefinition | undefined {
  return (TOOL_NAMES as readonly string[]).includes(name)
    ? toolSchemas[name as ToolName]
    : undefined;
}

export function toolInputJsonSchema(name: ToolName): JsonSchemaObject {
  return toJsonSchema(toolSchemas[name].input);
}

export function toMcpToolDefinitions(): McpToolDefinition[] {
  return toolList.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: toJsonSchema(tool.input),
    annotations: {
      readOnlyHint: READ_TOOLS.has(tool.name),
      destructiveHint: false,
      idempotentHint: READ_TOOLS.has(tool.name),
    },
  }));
}

export function isSideEffectWrite(name: ToolName): boolean {
  return WRITE_TOOLS.has(name);
}

/** Generate the markdown tool contract table used by README / docs. */
export function renderToolContractMarkdown(): string {
  const lines = [
    '| # | 工具 | 说明 | 参数 | 类型 |',
    '| --- | --- | --- | --- | --- |',
  ];
  toolList.forEach((tool, index) => {
    const params = Object.entries(tool.input)
      .filter(([name]) => name !== 'requestId')
      .map(([name, spec]) => {
        const required = spec.required ? '' : '?';
        let type: string = spec.kind;
        if (spec.kind === 'string' && spec.enum) type = spec.enum.join('\\|');
        if (spec.kind === 'stringArray' && spec.enum) type = `${spec.enum.join('\\|')}[]`;
        if (spec.kind === 'numberPair') type = '[number, number]';
        return `${name}${required}: ${type}`;
      })
      .join('<br>');
    lines.push(`| ${index + 1} | \`${tool.name}\` | ${tool.title} | ${params || '—'} | ${tool.sideEffect} |`);
  });
  return lines.join('\n');
}

export { TOOL_SUMMARIES };
