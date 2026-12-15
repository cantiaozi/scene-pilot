/** Canonical tool names. snake_case only: MCP clients reject dots (ADR-07). */
export const TOOL_NAMES = [
  'scene_describe',
  'scene_find',
  'scene_set_visibility',
  'camera_set',
  'camera_animate',
  'field_list',
  'field_show',
  'slice_set',
  'streamlines_configure',
  'probe_query',
  'view_capture',
  'report_compose',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const WRITE_TOOLS = new Set<ToolName>([
  'scene_set_visibility',
  'camera_set',
  'camera_animate',
  'field_show',
  'slice_set',
  'streamlines_configure',
  'report_compose',
]);

export const READ_TOOLS = new Set<ToolName>([
  'scene_describe',
  'scene_find',
  'field_list',
  'probe_query',
  'view_capture',
]);

/** Destructive tools require `confirm: true`. MVP has none, but the level is reserved. */
export const DESTRUCTIVE_TOOLS = new Set<ToolName>();

export const TOOL_TITLES: Record<ToolName, string> = {
  scene_describe: '查看场景信息',
  scene_find: '按条件查找实体',
  scene_set_visibility: '显示/隐藏实体',
  camera_set: '设置相机',
  camera_animate: '相机动画',
  field_list: '列出可用场',
  field_show: '显示场云图',
  slice_set: '设置剖切面',
  streamlines_configure: '配置流线',
  probe_query: '探针取值',
  view_capture: '截图/多视图',
  report_compose: '生成报告',
};

export const TOOL_SUMMARIES: Record<ToolName, string> = {
  scene_describe: '读取实体列表、包围盒、字段和当前视图状态。写操作前必须先调用。',
  scene_find: '按名称片段、类型或字段查找实体，返回不超过 20 个匹配 id。',
  scene_set_visibility: '批量显示或隐藏实体，返回新状态与截图。',
  camera_set: '切换到六视图/等轴测、对准实体或 fitAll，返回新相机与截图。',
  camera_animate: '动画转场到目标视角（≤600ms），用于演示与出图前摆位。',
  field_list: '列出可用标量/矢量场及其范围、单位，用于获取真实字段名。',
  field_show: '显示场云图，可切 colormap、范围、分量；不重建几何。',
  slice_set: '设置/关闭 x/y/z 剖切面，位置需在模型包围盒内。',
  streamlines_configure: '开关流线并调整粗细、速度、颜色。',
  probe_query: '在实体表面取场值，返回数值、单位和世界坐标。',
  view_capture: '按指定分辨率截图；可一次合成前/上/左/等轴测多视图。',
  report_compose: '生成单页 HTML + PNG 后处理报告，包含多视图、标题与探针表。',
};

export const INTERNAL_OPS = [
  '__snapshot',
  '__restore',
  '__capture',
  '__await_frame',
  '__pick',
  '__cua',
  '__chat',
  '__ping',
] as const;

export type InternalOp = (typeof INTERNAL_OPS)[number];

export function isToolName(value: string): value is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(value);
}

export function isWriteTool(value: string): value is ToolName {
  return isToolName(value) && WRITE_TOOLS.has(value);
}

export function isReadTool(value: string): value is ToolName {
  return isToolName(value) && READ_TOOLS.has(value);
}
