import {
  SYNTHETIC_ENTITY_ALIASES,
  SYNTHETIC_FIELD_ALIASES,
  type Bounds,
  type CameraPreset,
  type Digest,
  type Entity,
  type FieldMeta,
  type SceneDescribeData,
  type ToolName,
  type ToolResult,
} from '@scenepilot/protocol';
import type { ChatMessage, ChatPort, ChatRequest, ChatResponse } from './types.js';

interface PlannedCall {
  tool: ToolName;
  args: Record<string, unknown>;
  note: string;
}

interface ToolOutcome {
  tool: string;
  result: ToolResult;
}

interface MockContext {
  digest: Digest;
  describe: SceneDescribeData;
}

interface EntityRef {
  id: string;
  name: string;
  type: string;
  visible: boolean;
}

function tokensFor(text: string): { promptTokens: number; completionTokens: number; totalTokens: number } {
  const total = Math.ceil(text.length / 3);
  return { promptTokens: 0, completionTokens: total, totalTokens: total };
}

function matchEntities(text: string, entities: EntityRef[]): string[] {
  const lower = text.toLowerCase();
  const matched: string[] = [];
  for (const entity of entities) {
    const aliases = SYNTHETIC_ENTITY_ALIASES[entity.id] ?? [];
    if (
      lower.includes(entity.name.toLowerCase()) ||
      aliases.some((alias) => lower.includes(alias.toLowerCase()))
    ) {
      matched.push(entity.id);
    }
  }
  return [...new Set(matched)];
}

function resolveField(text: string, fields: FieldMeta[]): string | null {
  const lower = text.toLowerCase();
  for (const field of fields) {
    if (lower.includes(field.name.toLowerCase())) return field.name;
    const aliases = SYNTHETIC_FIELD_ALIASES[field.name] ?? [];
    if (aliases.some((alias) => lower.includes(alias.toLowerCase()))) return field.name;
  }
  return null;
}

function parseColormap(text: string): string | null {
  if (/turbo/i.test(text)) return 'turbo';
  if (/viridis/i.test(text)) return 'viridis';
  if (/coolwarm|冷暖|红蓝/i.test(text)) return 'coolwarm';
  if (/grayscale|灰度|灰阶/i.test(text)) return 'grayscale';
  return null;
}

function parseRange(text: string): [number, number] | null {
  const plusMinus = text.match(/±\s*(\d+(?:\.\d+)?)/);
  if (plusMinus) {
    const value = Number(plusMinus[1]);
    return [-value, value];
  }
  const bracket = text.match(/\[\s*(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)\s*\]/);
  if (bracket) return sortedRange(Number(bracket[1]), Number(bracket[2]));
  const range = text.match(
    /(?:范围|range)?\s*(-?\d+(?:\.\d+)?)\s*(?:到|至|~|～|—|–|to)\s*(-?\d+(?:\.\d+)?)/i,
  );
  if (range) return sortedRange(Number(range[1]), Number(range[2]));
  return null;
}

function sortedRange(a: number, b: number): [number, number] {
  return a <= b ? [a, b] : [b, a];
}

function parseComponent(text: string): string {
  if (/x\s*(?:分量|component)|X\s*分量/i.test(text)) return 'x';
  if (/y\s*(?:分量|component)|Y\s*分量/i.test(text)) return 'y';
  if (/z\s*(?:分量|component)|Z\s*分量/i.test(text)) return 'z';
  return 'magnitude';
}

function parsePreset(text: string): CameraPreset | null {
  if (/等轴测|轴测|iso|左前\s*45|右前\s*45|斜视|3\/4/i.test(text)) return 'iso';
  if (/俯视|顶视|从上往下|top\s*view/i.test(text)) return 'top';
  if (/仰视|底视|从下往上|bottom\s*view/i.test(text)) return 'bottom';
  if (/前视|正视图|正前|front\s*view/i.test(text)) return 'front';
  if (/后视|back\s*view/i.test(text)) return 'back';
  if (/左视|left\s*view/i.test(text)) return 'left';
  if (/右视|right\s*view/i.test(text)) return 'right';
  return null;
}

function parseViews(text: string): CameraPreset[] | null {
  if (/四视图|四个视图/.test(text)) return ['front', 'top', 'left', 'iso'];
  if (/三视图|三个视图/.test(text)) return ['front', 'top', 'left'];
  const views: CameraPreset[] = [];
  if (/前视图|正视图|front\s*view/i.test(text)) views.push('front');
  if (/俯视图|顶视图|top\s*view/i.test(text)) views.push('top');
  if (/左视图|left\s*view/i.test(text)) views.push('left');
  if (/等轴测视图|iso\s*view/i.test(text)) views.push('iso');
  return views.length > 0 ? [...new Set(views)] : null;
}

function parseSize(text: string): { width: number; height: number } | null {
  const explicit = text.match(/(\d{3,4})\s*[×xX*]\s*(\d{3,4})/);
  if (explicit) {
    return { width: Number(explicit[1]), height: Number(explicit[2]) };
  }
  if (/4K/i.test(text)) return { width: 3840, height: 2160 };
  if (/2K/i.test(text)) return { width: 1920, height: 1080 };
  if (/1080p?/i.test(text)) return { width: 1920, height: 1080 };
  return null;
}

function clampPosition(value: number, axis: string, bounds: Bounds): number {
  const index = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  const min = bounds.min[index];
  const max = bounds.max[index];
  if (!Number.isFinite(value)) return (min + max) / 2;
  if (value < min || value > max) return (min + max) / 2;
  return value;
}

function entityNames(ids: string[], entities: EntityRef[]): string {
  return ids.map((id) => entities.find((entity) => entity.id === id)?.name ?? id).join('、');
}

const REPEAT_COMMAND =
  /(再执行一次|再执行一遍|重新执行|重复执行|重做|上一条命令|上一条指令|上一步|再来一次|再跑一次|again|repeat)/i;

/**
 * Rule-based planner for Mock mode. It is deliberately not an LLM: it only
 * needs to cover the 24 evaluation instructions deterministically, using the
 * digest from scene_describe to resolve real ids and field names.
 *
 * The last user message is the current instruction; earlier user messages are
 * conversation history. Follow-ups such as "再执行一次上一条命令" resolve to
 * the previous instruction.
 */
export class MockPort implements ChatPort {
  readonly id = 'mock';
  private started = false;
  private plan: PlannedCall[] | null = null;
  private step = 0;
  private toolMessagesSeen = 0;
  private outcomes: ToolOutcome[] = [];
  private notes: string[] = [];
  private userText = '';
  private contextCache: MockContext | null = null;
  private clarification: string | null = null;

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (!this.started && !this.userText) {
      const userMessages = request.messages.filter((message) => message.role === 'user');
      const current = userMessages[userMessages.length - 1]?.content ?? '';
      const previous = userMessages.length > 1 ? userMessages[userMessages.length - 2].content : null;
      this.userText = previous && REPEAT_COMMAND.test(current) ? previous : current;
    }

    if (!this.started) {
      this.started = true;
      return this.toolCall('scene_describe', { detail: 'full' }, '我先查看场景，获取真实的实体与字段。');
    }

    this.consumeToolMessages(request.messages);
    const last = this.outcomes[this.outcomes.length - 1];
    if (last && !last.result.ok && last.result.error) {
      this.notes.push(`「${last.tool}」未成功（${last.result.error.code}），已跳过`);
      this.repairPlan(last);
    }

    if (this.plan === null) {
      const context = this.findContext();
      if (!context) {
        return this.final('需要澄清：当前无法读取场景状态，请确认浏览器已连接后重试。');
      }
      this.contextCache = context;
      this.plan = this.buildPlan(context);
    }

    const next = this.plan.shift();
    if (!next) return this.final(this.buildSummary());

    this.step += 1;
    this.notes.push(next.note);
    return this.toolCall(next.tool, next.args, next.note);
  }

  private consumeToolMessages(messages: ChatMessage[]): void {
    const toolMessages = messages.filter((message) => message.role === 'tool');
    for (let i = this.toolMessagesSeen; i < toolMessages.length; i += 1) {
      const message = toolMessages[i];
      if (message.role !== 'tool') continue;
      try {
        const result = JSON.parse(message.content) as ToolResult;
        if (result && typeof result === 'object' && 'ok' in result) {
          this.outcomes.push({ tool: message.name, result });
        }
      } catch {
        // ignore non-JSON tool payloads
      }
    }
    this.toolMessagesSeen = toolMessages.length;
  }

  private findContext(): MockContext | null {
    for (let i = this.outcomes.length - 1; i >= 0; i -= 1) {
      const outcome = this.outcomes[i];
      if (outcome.tool !== 'scene_describe' || !outcome.result.ok) continue;
      const describe = outcome.result.data as SceneDescribeData | undefined;
      const digest = outcome.result.digest;
      if (describe && digest) return { digest, describe };
    }
    return null;
  }

  private repairPlan(last: ToolOutcome): void {
    if (!this.plan) return;
    const code = last.result.error?.code;
    const nextTool = this.plan[0]?.tool;
    if (code === 'PRECONDITION' && nextTool === 'slice_set' && this.contextCache) {
      const fallback = this.defaultField(this.contextCache.describe.fields);
      if (fallback) {
        this.plan.unshift({
          tool: 'field_show',
          args: {
            name: fallback.name,
            colormap: 'turbo',
            range: [fallback.min, fallback.max],
            component: 'magnitude',
          },
          note: `补前置步骤：显示 ${fallback.name} 云图`,
        });
      }
    }
  }

  private defaultField(fields: FieldMeta[]): FieldMeta | undefined {
    return fields.find((field) => field.name === 'PressureCoefficient') ?? fields[0];
  }

  private buildPlan(context: MockContext): PlannedCall[] {
    const text = this.userText;
    const entities: EntityRef[] = context.describe.entities.map((entity: Entity) => ({
      id: entity.id,
      name: entity.name,
      type: entity.type,
      visible: entity.visible,
    }));
    const fields = context.describe.fields;
    const bounds = context.describe.model.bounds;
    const plan: PlannedCall[] = [];

    if (
      /(?:最大|最小|top\s*\d+|前\s*\d+\s*个)/i.test(text) &&
      /面|压力|压力系数/i.test(text)
    ) {
      this.clarification =
        'P0 的 probe_query 只支持实体级探针，不支持面级 Top-N 查询。请指定一个实体做探针，或先按实体筛选。';
      return [];
    }

    if (/重置|恢复默认|reset/i.test(text) && plan.length === 0) {
      const resetPlan: PlannedCall[] = [
        {
          tool: 'scene_set_visibility',
          args: { ids: entities.map((entity) => entity.id), visible: true },
          note: '显示全部实体',
        },
        { tool: 'slice_set', args: { enabled: false }, note: '关闭剖切面' },
        { tool: 'streamlines_configure', args: { enabled: false }, note: '关闭流线' },
        { tool: 'camera_set', args: { preset: 'iso', fitAll: true }, note: '相机回到等轴测全览' },
      ];
      return resetPlan;
    }

    const fieldName = resolveField(text, fields);
    const colormap = parseColormap(text);
    const range = parseRange(text);
    const component = parseComponent(text);
    const preset = parsePreset(text);
    const views = parseViews(text);
    const size = parseSize(text);
    const mentioned = matchEntities(text, entities);

    // 1. Visibility
    this.addVisibility(plan, text, entities);

    // 2. Field colormap
    const fieldMentioned =
      fieldName !== null &&
      /云图|色带|colormap|范围|场|压力|速度|温度|压力系数|pressure|velocity|temperature|看|显示|上色|着色/i.test(
        text,
      );
    const hideField = /(?:隐藏|关闭|取消|不显示)[^，。]{0,6}(?:云图|场|色带)/i.test(text);
    const fallbackField = this.defaultField(fields);
    const activeFieldName =
      fieldName ??
      (/(?:云图|色带|colormap)/i.test(text)
        ? context.digest.display.field?.name ?? fallbackField?.name ?? null
        : null);

    if (fieldMentioned && fieldName) {
      const meta = fields.find((field) => field.name === fieldName);
      const current = context.digest.display.field;
      const useRange =
        range ?? (current?.name === fieldName ? current.range : [meta?.min ?? -1, meta?.max ?? 1]);
      const useColormap = colormap ?? (current?.colormap ?? 'turbo');
      plan.push({
        tool: 'field_show',
        args: {
          name: fieldName,
          colormap: useColormap,
          range: useRange,
          component: fieldName === 'Velocity' ? component : 'magnitude',
          visible: !hideField,
        },
        note: `显示 ${fieldName} 云图（${useColormap}，[${useRange[0]}, ${useRange[1]}]）`,
      });
    }

    // 3. Slice
    const sliceTerm =
      /剖切|剖面|切片|切面|切一刀|切一下|沿\s*[xyzXYZ]\s*(?:轴)?\s*(?:切|剖)|[xyzXYZ]\s*[=＝]\s*-?\d/i.test(
        text,
      );
    const sliceDisable =
      /(?:关闭|取消|隐藏|去掉|不要)[^，。]{0,6}(?:剖切|切片|切面|剖面)|(?:剖切|切片|切面|剖面)[^，。]{0,4}(?:关闭|取消|隐藏|去掉)/.test(
        text,
      );
    let sliceEnabled = false;
    if (sliceTerm) {
      if (sliceDisable) {
        plan.push({ tool: 'slice_set', args: { enabled: false }, note: '关闭剖切面' });
      } else {
        const explicit = text.match(/([xyzXYZ])\s*[=＝]\s*(-?\d+(?:\.\d+)?)/);
        const axisOnly = text.match(/沿\s*([xyzXYZ])\s*(?:轴)?\s*(?:切|剖)/);
        const axis = (explicit?.[1] ?? axisOnly?.[1] ?? 'y').toLowerCase();
        const rawPosition = explicit?.[2] !== undefined ? Number(explicit[2]) : 0;
        const position = clampPosition(rawPosition, axis, bounds);
        plan.push({
          tool: 'slice_set',
          args: { enabled: true, axis, position },
          note: `${axis}=${position} 剖切`,
        });
        sliceEnabled = true;
      }
    }

    // 4. Streamlines
    if (/流线|streamline/i.test(text)) {
      const enabled =
        !/(?:关闭|取消|隐藏|去掉|不要)[^，。]{0,4}流线|流线[^，。]{0,4}(?:关闭|取消|隐藏|去掉)/.test(
          text,
        );
      const widthMatch = text.match(/粗细\s*(\d+(?:\.\d+)?)/);
      const speedMatch = text.match(/速度\s*(\d+(?:\.\d+)?)/);
      const colorMatch = text.match(/#[0-9a-fA-F]{6}/);
      plan.push({
        tool: 'streamlines_configure',
        args: {
          enabled,
          ...(widthMatch ? { width: Number(widthMatch[1]) } : {}),
          ...(speedMatch ? { speed: Number(speedMatch[1]) } : {}),
          ...(colorMatch ? { color: colorMatch[0] } : {}),
        },
        note: enabled ? '开启流线' : '关闭流线',
      });
    }

    // 5. Camera
    const cameraIntent = /相机|视角|镜头|视图|对准|朝向|全览|fit/i.test(text);
    if (preset || (cameraIntent && mentioned.length > 0 && /对准|朝向|看/.test(text))) {
      const target = mentioned[0];
      plan.push({
        tool: 'camera_set',
        args: {
          ...(preset ? { preset } : {}),
          ...(target && /对准|朝向/.test(text) ? { target } : {}),
          fitAll: true,
        },
        note: preset
          ? `相机切换到 ${preset}`
          : `相机对准 ${entityNames(target ? [target] : [], entities)}`,
      });
    } else if (/全览|fitall|fit\s*all/i.test(text)) {
      plan.push({ tool: 'camera_set', args: { fitAll: true }, note: '相机全览' });
    }

    // 6. Probe
    const probeTerm = /探针|探测|测量|读数|取值|读一下|读.*值|取.*值|probe/i.test(text);
    if (probeTerm) {
      const probeField = activeFieldName ?? context.digest.display.field?.name ?? fallbackField?.name;
      if (probeField) {
        const target = mentioned[0] ?? entities[0]?.id;
        if (target) {
          plan.push({
            tool: 'probe_query',
            args: { entityId: target, field: probeField },
            note: `探针 ${entityNames([target], entities)} · ${probeField}`,
          });
        }
      }
    }

    // 7. Capture / report
    const wantsReport = /报告|report/i.test(text);
    const captureTerm =
      /截图|出图|导出|保存|PNG|三视图|四视图|多视图|分辨率|1080p?|2K|4K|\d{3,4}\s*[×xX*]\s*\d{3,4}/i.test(
        text,
      );

    if (wantsReport) {
      const quoted = text.match(/[“"]([^”"]{2,40})[”"]/);
      const title = quoted?.[1] ?? (activeFieldName ? `${activeFieldName} 后处理报告` : 'ScenePilot 后处理报告');
      plan.push({
        tool: 'report_compose',
        args: {
          title,
          views: views ?? ['front', 'top', 'left'],
          includeProbes:
            /探针/.test(text) || this.outcomes.some((outcome) => outcome.tool === 'probe_query'),
        },
        note: `生成报告「${title}」`,
      });
    } else if (captureTerm || (views && /出|截|生成|画|导出/.test(text))) {
      plan.push({
        tool: 'view_capture',
        args: {
          ...(size ? { width: size.width, height: size.height } : {}),
          ...(views ? { views } : {}),
        },
        note: views
          ? `${views.join('/')} 多视图截图${size ? ` ${size.width}×${size.height}` : ''}`
          : `当前视角截图${size ? ` ${size.width}×${size.height}` : ''}`,
      });
    }

    // 8. Pure query tools
    if (plan.length === 0 && this.wantsFieldList(text)) {
      plan.push({ tool: 'field_list', args: {}, note: '列出可用场' });
    }
    if (plan.length === 0 && this.wantsFind(text) && mentioned.length > 0) {
      const target = mentioned[0];
      const entity = entities.find((item) => item.id === target);
      const nameLike = target.includes('wing') ? 'Wing' : entity?.name ?? 'Wing';
      plan.push({ tool: 'scene_find', args: { nameLike }, note: `查找 ${nameLike}` });
    }

    // 9. Slice requires a visible field
    if (
      sliceEnabled &&
      !plan.some((call) => call.tool === 'field_show') &&
      !context.digest.display.field?.visible
    ) {
      const fallback = this.defaultField(fields);
      if (fallback) {
        plan.unshift({
          tool: 'field_show',
          args: {
            name: fallback.name,
            colormap: context.digest.display.field?.colormap ?? 'turbo',
            range: [fallback.min, fallback.max],
            component: 'magnitude',
          },
          note: `补前置步骤：显示 ${fallback.name} 云图`,
        });
      }
    }

    return plan.slice(0, 11);
  }

  private addVisibility(plan: PlannedCall[], text: string, entities: EntityRef[]): void {
    const hide = new Set<string>();
    const show = new Set<string>();

    const onlyMatch = text.match(/只(?:看|显示|保留|要)\s*([^，。,.!?；;并且]+)/);
    if (onlyMatch?.[1]) {
      const keep = matchEntities(onlyMatch[1], entities);
      if (keep.length > 0) {
        for (const entity of entities) {
          if (!keep.includes(entity.id)) hide.add(entity.id);
        }
      }
    }

    for (const match of text.matchAll(/(?:隐藏|关掉|不显示|去掉)\s*([^，。,.!?；;并且]+)/g)) {
      for (const id of matchEntities(match[1], entities)) hide.add(id);
    }
    for (const match of text.matchAll(/(?:显示|打开|开启)\s*([^，。,.!?；;并且]+)/g)) {
      if (/全部|所有/.test(match[1])) {
        for (const entity of entities) show.add(entity.id);
      } else {
        for (const id of matchEntities(match[1], entities)) show.add(id);
      }
    }
    for (const match of text.matchAll(/(?:把|将)\s*([^，。,.!?；;并且]+?)\s*(?:隐藏|关掉|藏起来)/g)) {
      for (const id of matchEntities(match[1], entities)) hide.add(id);
    }
    if (/显示全部|全部显示|都显示|全部可见/.test(text)) {
      for (const entity of entities) show.add(entity.id);
    }

    const englishHide = text.match(/\bhide\s+(?:the\s+)?([a-z]+)/i);
    if (englishHide?.[1]) {
      for (const id of matchEntities(englishHide[1], entities)) hide.add(id);
    }

    for (const id of show) hide.delete(id);

    if (hide.size > 0) {
      const ids = [...hide];
      plan.push({
        tool: 'scene_set_visibility',
        args: { ids, visible: false },
        note: `隐藏 ${entityNames(ids, entities)}`,
      });
    }
    if (show.size > 0) {
      const ids = [...show];
      plan.push({
        tool: 'scene_set_visibility',
        args: { ids, visible: true },
        note: `显示 ${entityNames(ids, entities)}`,
      });
    }
  }

  private wantsFieldList(text: string): boolean {
    return /有哪些场|什么场|可用场|字段列表|列出.*场|场.*列表|fields?\b/i.test(text);
  }

  private wantsFind(text: string): boolean {
    return /找(一下|出|到)?|查(一下|找)?|哪(个|些)|在哪|id|位置/i.test(text);
  }

  private toolCall(tool: ToolName, args: Record<string, unknown>, content: string): ChatResponse {
    return {
      content,
      toolCalls: [{ id: `mock_${this.step}_${tool}`, name: tool, arguments: args }],
      usage: tokensFor(content),
    };
  }

  private final(content: string): ChatResponse {
    return { content, toolCalls: [], usage: tokensFor(content) };
  }

  private latestDigest(): Digest | undefined {
    for (let i = this.outcomes.length - 1; i >= 0; i -= 1) {
      if (this.outcomes[i].result.ok && this.outcomes[i].result.digest) {
        return this.outcomes[i].result.digest;
      }
    }
    return this.contextCache?.digest;
  }

  private buildSummary(): string {
    if (this.clarification) return `需要澄清：${this.clarification}`;
    const context = this.contextCache;
    if (!context) return '需要澄清：当前没有可用的场景状态。';

    const queryAnswer = this.answerQuery(context);
    if (queryAnswer) return queryAnswer;

    const fieldListOutcome = this.outcomes.find(
      (outcome) => outcome.tool === 'field_list' && outcome.result.ok,
    );
    const findOutcome = this.outcomes.find(
      (outcome) => outcome.tool === 'scene_find' && outcome.result.ok,
    );
    const parts: string[] = [];

    if (fieldListOutcome) {
      const fields = fieldListOutcome.result.data as Array<{
        name: string;
        dimension: number;
        min: number;
        max: number;
        unit?: string;
      }>;
      parts.push(
        `可用场：${fields
          .map(
            (field) =>
              `${field.name}（${field.dimension === 3 ? 'vector' : 'scalar'}，${field.min}–${field.max}${
                field.unit ? ` ${field.unit}` : ''
              }）`,
          )
          .join('、')}`,
      );
    }
    if (findOutcome) {
      const found = findOutcome.result.data as { ids?: string[]; matches?: { name: string }[] };
      parts.push(
        `匹配实体：${(found.matches ?? []).map((item) => item.name).join('、') || '无'}（id: ${
          (found.ids ?? []).join(', ') || '无'
        }）`,
      );
    }

    const notes = this.notes.filter(
      (note) => !note.startsWith('列出可用场') && !note.startsWith('查找'),
    );
    if (notes.length > 0) {
      parts.push(`已完成：${notes.slice(0, 8).join('；')}`);
    }

    const digest = this.latestDigest();
    if (digest) {
      const field = digest.display.field
        ? `${digest.display.field.name}（${digest.display.field.colormap}，[${digest.display.field.range.join(
            ', ',
          )}]）`
        : '未显示';
      const slice = digest.display.slice?.enabled
        ? `${digest.display.slice.axis}=${digest.display.slice.position}`
        : '关闭';
      parts.push(
        `当前 r${digest.revision}：场 ${field}；剖切 ${slice}；流线 ${
          digest.display.streamlines.enabled ? '开启' : '关闭'
        }；相机 ${digest.camera.preset ?? 'custom'}；探针 ${digest.probeCount} 个`,
      );
    }

    if (parts.length === 0) {
      const visible = context.digest.entities
        .filter((entity) => entity.visible)
        .map((entity) => entity.name);
      return `场景 ${context.digest.model.name} 共有 ${context.digest.entityCount} 个实体（可见：${visible.join(
        '、',
      )}），${context.digest.fieldCount} 个场。你可以说“看压力系数 turbo ±1”“y=0 切一刀”“出三视图”。`;
    }

    return `${parts.join('。')}。`;
  }

  private answerQuery(context: MockContext): string | null {
    const text = this.userText;
    const digest = this.latestDigest() ?? context.digest;

    if (this.wantsFieldList(text)) {
      const outcome = this.outcomes.find((item) => item.tool === 'field_list' && item.result.ok);
      if (outcome) {
        const fields = outcome.result.data as Array<{
          name: string;
          dimension: number;
          min: number;
          max: number;
          unit?: string;
        }>;
        return `可用场：${fields
          .map(
            (field) =>
              `${field.name}（${field.dimension === 3 ? 'vector3' : 'scalar'}，${field.min}–${field.max}${
                field.unit ? ` ${field.unit}` : ''
              }）`,
          )
          .join('、')}。`;
      }
      return `可用场：${context.describe.fields
        .map(
          (field) =>
            `${field.name}（${field.dimension === 3 ? 'vector3' : 'scalar'}，${field.min}–${field.max}${
              field.unit ? ` ${field.unit}` : ''
            }）`,
        )
        .join('、')}。`;
    }

    if (this.wantsFind(text)) {
      const outcome = this.outcomes.find((item) => item.tool === 'scene_find' && item.result.ok);
      if (outcome) {
        const data = outcome.result.data as { ids?: string[]; matches?: { name: string }[] };
        return `匹配到 ${data.ids?.length ?? 0} 个实体：${(data.matches ?? [])
          .map((item) => item.name)
          .join('、')}；id 为 ${(data.ids ?? []).join(', ')}。`;
      }
    }

    if (/几个实体|多少实体|实体.*(数量|几个|列表)|一共有.*实体/.test(text)) {
      const names = digest.entities.map((entity) => `${entity.name}(${entity.id})`).join('、');
      return `场景共有 ${digest.entityCount} 个实体：${names}。`;
    }
    if (/当前.*(视图|相机)|现在.*(视角|相机)|相机.*(状态|在哪)/.test(text)) {
      const camera = digest.camera;
      return `当前相机 preset=${camera.preset ?? 'custom'}，位置 [${camera.position
        .map((v) => v.toFixed(2))
        .join(', ')}]，目标 [${camera.target.map((v) => v.toFixed(2)).join(', ')}]。`;
    }
    if (/哪些.*(可见|显示)|隐藏.*(哪些|什么)|显示状态/.test(text)) {
      const visible = digest.entities.filter((entity) => entity.visible).map((entity) => entity.name);
      const hidden = digest.entities.filter((entity) => !entity.visible).map((entity) => entity.name);
      return `可见实体：${visible.join('、') || '无'}；隐藏实体：${hidden.join('、') || '无'}。`;
    }
    if (/模型.*(名称|名字|叫什么)|单位|坐标系|三角面|面数|多大/.test(text)) {
      return `模型 ${digest.model.name}（id ${digest.model.id}），单位 ${digest.model.unit}，${
        digest.model.upAxis
      }-up，共 ${digest.entityCount} 个实体、${digest.fieldCount} 个场。`;
    }
    if (/帮助|能做什么|怎么用|示例/.test(text)) {
      return '我可以：显示场云图、切换色带/范围、x/y/z 剖切、开关流线、显隐实体、设置相机、读取探针、出三视图/自定义分辨率截图、生成 HTML+PNG 报告。试着说：“看压力系数 turbo ±1，y=0 切一刀，出三视图”。';
    }
    return null;
  }
}

export function createMockPort(): MockPort {
  return new MockPort();
}
