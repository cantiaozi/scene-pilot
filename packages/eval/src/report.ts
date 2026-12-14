import type { EvalReport } from './types.js';

function fmt(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function buildMarkdown(report: EvalReport, options: { node: string; platform: string; runDir: string }): string {
  const lines: string[] = [];
  lines.push('# ScenePilot 系统评测报告');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 运行环境：Node ${options.node} · ${options.platform}`);
  lines.push(`- 评测模式：MockPort + SimulatedBridge（无头系统评测，复用生产 reducer / 工具管线 / Agent loop）`);
  lines.push(`- 用例数：${report.total}`);
  lines.push(`- 产物目录：\`${options.runDir}\``);
  lines.push('');
  lines.push('## 指标');
  lines.push('');
  lines.push('| 指标 | 值 | 目标 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| 成功率 | **${(report.successRate * 100).toFixed(1)}%** (${report.passed}/${report.total}) | ≥ 85% |`);
  lines.push(`| 平均工具步数 | ${report.avgSteps.toFixed(2)} | ≤ 6 |`);
  lines.push(`| 中位耗时 | ${fmt(report.medianDurationMs)} | — |`);
  lines.push(`| P95 耗时 | ${fmt(report.p95DurationMs)} | ≤ 30s |`);
  lines.push('');
  lines.push('## 明细');
  lines.push('');
  lines.push('| # | 类别 | 指令 | 结果 | 步数 | 耗时 | 失败归因 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const result of report.results) {
    const reason = result.reasons.length > 0 ? result.reasons.join('；') : '—';
    lines.push(
      `| ${result.case.id} | ${result.case.category} | ${result.case.instruction} | ${
        result.passed ? '✅' : '❌'
      } | ${result.steps} | ${fmt(result.durationMs)} | ${reason} |`,
    );
  }
  const failures = report.results.filter((result) => !result.passed);
  if (failures.length > 0) {
    lines.push('');
    lines.push('## 失败详情');
    lines.push('');
    for (const failure of failures) {
      lines.push(`### ${failure.case.id} · ${failure.case.instruction}`);
      lines.push('');
      lines.push(`- 状态：${failure.status}${failure.errorCode ? ` (${failure.errorCode})` : ''}`);
      lines.push(`- 失败归因：${failure.reasons.join('；')}`);
      lines.push(`- Agent 回答：${failure.summary}`);
      if (failure.traceFile) lines.push(`- 轨迹：\`${failure.traceFile}\``);
      lines.push('');
    }
  }
  lines.push('');
  lines.push('> 说明：该报告是**系统评测**，验证工具契约、状态机、错误处理与 Mock 编排；GPU 渲染、截图清晰度与真实 LLM 表现由浏览器 E2E / 手动模型评测覆盖。');
  lines.push('');
  return lines.join('\n');
}
