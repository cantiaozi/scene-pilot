import { isWriteTool, type Digest, type ToolResult } from '@scenepilot/protocol';

export interface VerifyOutcome {
  ok: boolean;
  message: string;
}

function samePair(a: unknown, b: unknown): boolean {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === 2 &&
    b.length === 2 &&
    Math.abs(Number(a[0]) - Number(b[0])) < 1e-6 &&
    Math.abs(Number(a[1]) - Number(b[1])) < 1e-6
  );
}

/**
 * Deterministic self-check. Screenshots are now fed to the multimodal
 * deepseek-flash model as tool-result image blocks, but visual judgement is
 * non-deterministic and cannot be unit-tested, so hard state invariants are
 * still asserted here. The model sees the same screenshot and can self-correct
 * on the next turn.
 */
export function verifyToolResult(
  tool: string,
  args: Record<string, unknown>,
  result: ToolResult,
): VerifyOutcome {
  if (!result.ok) {
    return { ok: false, message: `工具返回错误：${result.error?.code ?? 'INTERNAL'}` };
  }
  if (!isWriteTool(tool) || tool === 'report_compose') {
    return { ok: true, message: '只读操作，无需状态断言' };
  }
  const digest = result.digest;
  if (!digest) {
    return { ok: false, message: '写操作未返回状态摘要（digest）' };
  }
  switch (tool) {
    case 'scene_set_visibility': {
      const ids = Array.isArray(args.ids) ? args.ids.filter((id): id is string => typeof id === 'string') : [];
      const visible = args.visible === true;
      const entries = digest.entities.filter((entity) => ids.includes(entity.id));
      if (entries.length === 0) return { ok: false, message: '摘要中没有目标实体，无法确认显隐结果' };
      const mismatch = entries.filter((entity) => entity.visible !== visible);
      return mismatch.length === 0
        ? { ok: true, message: `${ids.length} 个实体显隐状态与请求一致` }
        : { ok: false, message: `${mismatch.map((e) => e.id).join(', ')} 的显隐状态与请求不一致` };
    }
    case 'camera_set':
    case 'camera_animate': {
      const preset = typeof args.preset === 'string' ? args.preset : null;
      if (preset && digest.camera.preset !== preset) {
        return { ok: false, message: `相机预设为 ${digest.camera.preset ?? 'null'}，期望 ${preset}` };
      }
      return { ok: true, message: '相机参数已更新' };
    }
    case 'field_show': {
      const field = digest.display.field;
      if (!field) return { ok: false, message: '摘要中没有场显示状态' };
      if (field.name !== args.name) {
        return { ok: false, message: `当前字段为 ${field.name}，期望 ${String(args.name)}` };
      }
      if (args.colormap && field.colormap !== args.colormap) {
        return { ok: false, message: `colormap 为 ${field.colormap}，期望 ${String(args.colormap)}` };
      }
      if (args.range && !samePair(field.range, args.range)) {
        return { ok: false, message: `range 为 [${field.range.join(', ')}]，与请求不一致` };
      }
      if (typeof args.visible === 'boolean' && field.visible !== args.visible) {
        return { ok: false, message: `场可见性为 ${field.visible}，期望 ${args.visible}` };
      }
      return { ok: true, message: `${field.name} 云图已生效（${field.colormap}）` };
    }
    case 'slice_set': {
      const slice = digest.display.slice;
      const enabled = args.enabled === true;
      if (!slice || slice.enabled !== enabled) {
        return { ok: false, message: `剖切 enabled=${slice?.enabled ?? false}，期望 ${enabled}` };
      }
      if (enabled && args.axis && slice.axis !== args.axis) {
        return { ok: false, message: `剖切轴为 ${slice.axis}，期望 ${String(args.axis)}` };
      }
      if (enabled && typeof args.position === 'number' && Math.abs(slice.position - args.position) > 1e-6) {
        return { ok: false, message: `剖切位置为 ${slice.position}，期望 ${args.position}` };
      }
      return { ok: true, message: enabled ? `剖切 ${slice.axis}=${slice.position} 已生效` : '剖切已关闭' };
    }
    case 'streamlines_configure': {
      const streamlines = digest.display.streamlines;
      if (streamlines.enabled !== (args.enabled === true)) {
        return { ok: false, message: `流线 enabled=${streamlines.enabled}，与请求不一致` };
      }
      return { ok: true, message: streamlines.enabled ? '流线已开启' : '流线已关闭' };
    }
    default:
      return { ok: true, message: '无需断言' };
  }
}

export function digestSummary(digest: Digest | undefined): string {
  if (!digest) return '（无状态摘要）';
  const entities = digest.entities.map((entity) => `${entity.name}${entity.visible ? '' : '(隐藏)'}`).join('、');
  const field = digest.display.field
    ? `${digest.display.field.name}/${digest.display.field.colormap}/[${digest.display.field.range.join(',')}]`
    : '无';
  return `r${digest.revision} · 实体 ${entities} · 场 ${field} · 剖切 ${
    digest.display.slice?.enabled ? `${digest.display.slice.axis}=${digest.display.slice.position}` : '关'
  } · 流线 ${digest.display.streamlines.enabled ? '开' : '关'} · 相机 ${digest.camera.preset ?? 'custom'}`;
}
