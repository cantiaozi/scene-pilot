import { readdirSync } from 'node:fs';
import type { ChatReply } from '@scenepilot/protocol';
import type { SimulatedBridge } from './simulatedBridge.js';
import type { CaseResult, EvalCase } from './types.js';

export interface EvaluationContext {
  bridge: SimulatedBridge;
  reply: ChatReply;
  reportsDir: string;
}

function approx(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6;
}

function countReports(directory: string): number {
  try {
    return readdirSync(directory).filter((name) => name.endsWith('.html')).length;
  } catch {
    return 0;
  }
}

export function evaluateCase(testCase: EvalCase, context: EvaluationContext): CaseResult {
  const { bridge, reply, reportsDir } = context;
  const state = bridge.getState();
  const expect = testCase.expect;
  const reasons: string[] = [];

  const expectedStatus = expect.status ?? 'done';
  if (reply.status !== expectedStatus) {
    reasons.push(`状态 ${reply.status}，期望 ${expectedStatus}${reply.error ? `（${reply.error.code}）` : ''}`);
  }

  if (expect.field) {
    const field = state.display.field;
    if (!field) {
      reasons.push('未显示任何场');
    } else {
      if (field.name !== expect.field.name) reasons.push(`字段 ${field.name} ≠ ${expect.field.name}`);
      if (expect.field.colormap && field.colormap !== expect.field.colormap) {
        reasons.push(`colormap ${field.colormap} ≠ ${expect.field.colormap}`);
      }
      if (expect.field.range) {
        if (!approx(field.range[0], expect.field.range[0]) || !approx(field.range[1], expect.field.range[1])) {
          reasons.push(`range [${field.range.join(', ')}] ≠ [${expect.field.range.join(', ')}]`);
        }
      }
      if (expect.field.visible !== undefined && field.visible !== expect.field.visible) {
        reasons.push(`场可见性 ${field.visible} ≠ ${expect.field.visible}`);
      }
    }
  }

  if (expect.slice) {
    const slice = state.display.slice;
    if (!slice) {
      reasons.push('没有剖切状态');
    } else {
      if (slice.enabled !== expect.slice.enabled) reasons.push(`剖切开关 ${slice.enabled} ≠ ${expect.slice.enabled}`);
      if (expect.slice.axis && slice.axis !== expect.slice.axis) reasons.push(`剖切轴 ${slice.axis} ≠ ${expect.slice.axis}`);
      if (expect.slice.position !== undefined && !approx(slice.position, expect.slice.position)) {
        reasons.push(`剖切位置 ${slice.position} ≠ ${expect.slice.position}`);
      }
    }
  }

  if (expect.streamlines !== undefined && state.display.streamlines.enabled !== expect.streamlines) {
    reasons.push(`流线 ${state.display.streamlines.enabled} ≠ ${expect.streamlines}`);
  }

  if (expect.visibility) {
    for (const [name, visible] of Object.entries(expect.visibility)) {
      const entity = Object.values(state.entities).find((item) => item.name === name);
      if (!entity) {
        reasons.push(`找不到实体 ${name}`);
      } else if (entity.visible !== visible) {
        reasons.push(`${name} visible=${entity.visible} ≠ ${visible}`);
      }
    }
  }

  if (expect.cameraPreset && state.camera.preset !== expect.cameraPreset) {
    reasons.push(`相机 ${state.camera.preset ?? 'null'} ≠ ${expect.cameraPreset}`);
  }

  if (expect.probesAtLeast !== undefined && state.probes.length < expect.probesAtLeast) {
    reasons.push(`探针 ${state.probes.length} < ${expect.probesAtLeast}`);
  }

  const captures = bridge.captures.filter((capture) => capture.explicit);
  if (expect.capturesAtLeast !== undefined && captures.length < expect.capturesAtLeast) {
    reasons.push(`截图 ${captures.length} < ${expect.capturesAtLeast}`);
  }
  if (expect.captureWidth !== undefined) {
    const widths = captures.map((capture) => capture.width);
    if (!widths.includes(expect.captureWidth)) {
      reasons.push(`截图宽度 ${widths.join('/') || '无'} 未包含 ${expect.captureWidth}`);
    }
  }

  if (expect.reportsAtLeast !== undefined) {
    const reports = countReports(reportsDir);
    if (reports < expect.reportsAtLeast) reasons.push(`报告 ${reports} < ${expect.reportsAtLeast}`);
  }

  if (expect.answerContains) {
    for (const text of expect.answerContains) {
      if (!reply.summary.includes(text)) reasons.push(`回答缺少「${text}」`);
    }
  }

  if (expect.maxSteps !== undefined && reply.steps > expect.maxSteps) {
    reasons.push(`步数 ${reply.steps} > ${expect.maxSteps}`);
  }

  return {
    case: testCase,
    passed: reasons.length === 0,
    steps: reply.steps,
    durationMs: reply.durationMs,
    status: reply.status,
    summary: reply.summary,
    reasons,
    ...(reply.traceFile ? { traceFile: reply.traceFile } : {}),
    ...(reply.error ? { errorCode: reply.error.code } : {}),
  };
}
