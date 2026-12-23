import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  boundsCenter,
  boundsRadius,
  boundsSize,
  computeCamera,
  DEFAULT_BACKGROUND,
  type CameraPreset,
  type CameraState,
  type FieldMeta,
  type PickResult,
  type ProbeResult,
  type SceneState,
  type Vec3,
} from '@scenepilot/protocol';
import { createBackgroundTexture } from './render/background.js';
import { createColormapTexture, updateColormapTexture } from './render/colormap.js';
import {
  createFieldMaterial,
  disposeFieldMaterial,
  type FieldMaterialHandle,
} from './render/fieldMaterial.js';
import { nextFrame } from './render/frame.js';
import { PickPass } from './render/pickPass.js';
import { createStreamlines, disposeStreamlines, type StreamlineHandle } from './render/streamlines.js';
import { EntityIndex, applyEntityFaceRanges } from './scene/entityIndex.js';
import { PartHighlight } from './scene/partHighlight.js';
import { canvasToPngBase64, composeTiles, type TileInput } from './capture/compose.js';
import type {
  CaptureOptions,
  CaptureResult,
  ModelBundle,
  PngCapture,
  RendererBackend,
  ScreenPoint,
  ViewerOptions,
  ViewerStats,
} from './types.js';

const COMPONENT_INDEX = { magnitude: 0, x: 1, y: 2, z: 3 } as const;

const VIEW_LABELS: Record<string, string> = {
  front: '前视图 Front',
  back: '后视图 Back',
  left: '左视图 Left',
  right: '右视图 Right',
  top: '俯视图 Top',
  bottom: '仰视图 Bottom',
  iso: '等轴测 Iso',
};

function toVec3(v: THREE.Vector3): Vec3 {
  return [v.x, v.y, v.z];
}

function samePose(a: CameraState, b: CameraState): boolean {
  const eps = 1e-4;
  const eq = (x: Vec3, y: Vec3): boolean =>
    Math.abs(x[0] - y[0]) < eps && Math.abs(x[1] - y[1]) < eps && Math.abs(x[2] - y[2]) < eps;
  return eq(a.position, b.position) && eq(a.target, b.target) && eq(a.up, b.up);
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

interface CameraAnimation {
  start: number;
  duration: number;
  fromPosition: THREE.Vector3;
  fromTarget: THREE.Vector3;
  fromUp: THREE.Vector3;
  toPosition: THREE.Vector3;
  toTarget: THREE.Vector3;
  toUp: THREE.Vector3;
}

export class Viewer {
  private readonly options: ViewerOptions;
  private container: HTMLElement | null = null;
  private renderer: THREE.WebGPURenderer | null = null;
  private backend: RendererBackend | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private controls: OrbitControls | null = null;
  private state: SceneState | null = null;
  private index = new EntityIndex();
  private fieldHandle: FieldMaterialHandle | null = null;
  private colormapTexture: THREE.DataTexture | null = null;
  private currentColormap: string | null = null;
  private backgroundTexture: THREE.CanvasTexture | null = null;
  private backgroundKey: string | null = null;
  private readonly fieldOrder = new Map<string, number>();
  private readonly fieldMeta = new Map<string, FieldMeta>();
  private streamlines: StreamlineHandle | null = null;
  private streamlineSpeed = 1;
  private streamlineVisible = false;
  private pickPass: PickPass | null = null;
  private slicePlane: THREE.Plane | null = null;
  private sliceHelper: THREE.Group | null = null;
  /** WebGPU performs local clipping through scene-graph ClippingGroup nodes. */
  private clipGroup: THREE.ClippingGroup | null = null;
  private probeGroup: THREE.Group | null = null;
  private probeMeshes = new Map<string, THREE.Mesh>();
  private probeGeometry: THREE.SphereGeometry | null = null;
  private probeMaterial: THREE.MeshBasicMaterial | null = null;
  private hoverHighlight: PartHighlight | null = null;
  private selectedHighlights = new Map<string, PartHighlight>();
  private hoveredEntityId: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private animationFrame = 0;
  private disposed = true;
  private captureActive = false;
  private frameCount = 0;
  private fps = 60;
  private statsAt = 0;
  private lastFrameAt = 0;
  private readonly raycaster = new THREE.Raycaster();
  private hoverThrottle: number | null = null;
  private pointerDown: { x: number; y: number; at: number } | null = null;
  private cameraAnimation: CameraAnimation | null = null;
  private cameraWaiters: (() => void)[] = [];
  private lastSelectionKey = '';
  private lastProbeKey = '';

  constructor(options: ViewerOptions = {}) {
    this.options = options;
  }

  async mount(container: HTMLElement, bundle: ModelBundle): Promise<void> {
    this.dispose();
    this.disposed = false;
    this.container = container;
    this.index = new EntityIndex();
    this.scene = new THREE.Scene();
    this.setBackground(this.options.background ?? DEFAULT_BACKGROUND);

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    const renderer = new THREE.WebGPURenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
      forceWebGL: this.options.forceBackend === 'webgl',
    });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Tone mapping is applied by SurfaceNodeMaterial (fieldMaterial.ts) so
    // unlit overlays, the background and the LUT keep their original colors.
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.domElement.className = 'scene-canvas';
    container.appendChild(renderer.domElement);
    this.renderer = renderer;

    try {
      await renderer.init();
    } catch (error) {
      this.dispose();
      throw new Error(
        `无法初始化渲染器（WebGPU 与 WebGL2 均不可用）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const activeBackend = renderer.backend as unknown as { isWebGPUBackend?: boolean };
    this.backend = activeBackend.isWebGPUBackend === true ? 'webgpu' : 'webgl';
    renderer.domElement.dataset.backend = this.backend;
    if (this.backend === 'webgl') {
      console.warn('[ScenePilot] WebGPU 不可用，已回退到 WebGL2 后端。');
    }

    const radius = Math.max(0.5, boundsRadius(bundle.model.bounds));
    // Allow computer-use / manual zoom-out far enough to shrink the model to a
    // few pixels; keep the far plane well beyond the maximum orbit distance.
    const camera = new THREE.PerspectiveCamera(45, width / height, radius * 0.01, radius * 2000);
    camera.up.set(0, 0, 1);
    camera.layers.enable(1);
    this.camera = camera;

    this.addLights(radius);
    this.addGrid(bundle, radius);

    const fieldCount = Math.min(4, bundle.fields.length);
    bundle.fields.slice(0, fieldCount).forEach((field, i) => {
      this.fieldOrder.set(field.name, i);
      this.fieldMeta.set(field.name, field);
    });

    const colormapTexture = createColormapTexture('turbo');
    this.colormapTexture = colormapTexture;
    const fieldHandle = createFieldMaterial(fieldCount, colormapTexture);
    this.fieldHandle = fieldHandle;

    const clipGroup = new THREE.ClippingGroup();
    clipGroup.name = 'clippable-model';
    clipGroup.enabled = false;
    this.clipGroup = clipGroup;
    this.scene.add(clipGroup);

    for (const item of bundle.entities) {
      const geometry = item.geometry;
      if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, fieldHandle.baseMaterial);
      mesh.name = item.entity.name;
      mesh.userData.entityId = item.entity.id;
      mesh.visible = item.entity.visible;
      mesh.layers.set(0);
      clipGroup.add(mesh);
      this.index.add(item.entity, mesh);
    }
    this.index.ensureAttributes(fieldCount);
    applyEntityFaceRanges(this.index);

    this.setupStreamlines(bundle);
    this.setupSliceHelper(bundle);
    this.setupOverlays(radius);
    this.setupPartHighlights();
    this.pickPass = new PickPass(renderer, this.scene, camera, this.index);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.075;
    controls.rotateSpeed = 0.85;
    controls.zoomSpeed = 0.9;
    controls.panSpeed = 0.8;
    controls.screenSpacePanning = true;
    controls.minDistance = radius * 0.15;
    controls.maxDistance = radius * 500;
    controls.addEventListener('end', this.handleControlsEnd);
    this.controls = controls;

    this.resizeObserver = new ResizeObserver(this.handleResize);
    this.resizeObserver.observe(container);
    renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    renderer.domElement.addEventListener('pointerup', this.handlePointerUp);
    renderer.domElement.addEventListener('pointermove', this.handlePointerMove);
    renderer.domElement.addEventListener('pointerleave', this.handlePointerLeave);

    this.statsAt = performance.now();
    this.lastFrameAt = this.statsAt;
    await renderer.compileAsync(this.scene, camera);
    this.animationFrame = requestAnimationFrame(this.loop);
    this.handleResize();
    await nextFrame();
  }

  private setBackground(color: string): void {
    if (!this.scene || color === this.backgroundKey) return;
    this.backgroundTexture?.dispose();
    this.backgroundTexture = createBackgroundTexture(color);
    this.scene.background = this.backgroundTexture;
    this.backgroundKey = color;
  }

  private addLights(radius: number): void {
    if (!this.scene) return;
    const hemisphere = new THREE.HemisphereLight(0xf7fbff, 0xd4dde2, 1.35);
    this.scene.add(hemisphere);
    const key = new THREE.DirectionalLight(0xffffff, 2.45);
    key.position.set(radius * 3.2, -radius * 4.2, radius * 5.2);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x5aa2ff, 0.95);
    rim.position.set(-radius * 4.5, radius * 2.5, radius * 1.8);
    this.scene.add(rim);
    const fill = new THREE.DirectionalLight(0xffb27a, 0.42);
    fill.position.set(-radius * 1.5, -radius * 3.5, -radius * 1.2);
    this.scene.add(fill);
  }

  private addGrid(bundle: ModelBundle, radius: number): void {
    if (!this.scene) return;
    const center = boundsCenter(bundle.model.bounds);
    const grid = new THREE.GridHelper(radius * 5, 22, 0x9aa8b4, 0xd2dae1);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(center[0], center[1], bundle.model.bounds.min[2] - radius * 0.04);
    const material = Array.isArray(grid.material) ? grid.material[0] : grid.material;
    material.transparent = true;
    material.opacity = 0.72;
    material.depthWrite = false;
    grid.layers.set(1);
    grid.name = 'grid';
    this.scene.add(grid);
  }

  private setupStreamlines(bundle: ModelBundle): void {
    if (!this.scene || !bundle.streamlines || bundle.streamlines.length < 6) return;
    const handle = createStreamlines(bundle.streamlines);
    handle.object.visible = false;
    this.scene.add(handle.object);
    this.streamlines = handle;
  }

  private setupSliceHelper(bundle: ModelBundle): void {
    if (!this.scene) return;
    const group = new THREE.Group();
    group.name = 'slice-helper';
    const planeGeometry = new THREE.PlaneGeometry(1, 1);
    const planeMaterial = new THREE.MeshBasicMaterial({
      color: 0x0062ff,
      transparent: true,
      opacity: 0.05,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    const plane = new THREE.Mesh(planeGeometry, planeMaterial);
    plane.layers.set(1);
    plane.renderOrder = 5;
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(planeGeometry),
      new THREE.LineBasicMaterial({ color: 0x0062ff, transparent: true, opacity: 0.5, toneMapped: false }),
    );
    edges.layers.set(1);
    edges.renderOrder = 6;
    group.add(plane, edges);
    group.visible = false;
    this.scene.add(group);
    this.sliceHelper = group;
    this.slicePlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
    void bundle;
  }

  private setupOverlays(radius: number): void {
    if (!this.scene) return;
    const probes = new THREE.Group();
    probes.name = 'probes';
    this.scene.add(probes);
    this.probeGroup = probes;
    this.probeGeometry = new THREE.SphereGeometry(Math.max(0.012, radius * 0.014), 18, 12);
    this.probeMaterial = new THREE.MeshBasicMaterial({
      color: 0xf97316,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
      toneMapped: false,
    });
  }

  private setupPartHighlights(): void {
    if (!this.scene) return;
    this.hoverHighlight = new PartHighlight(0x0062ff, 0.24);
    (this.clipGroup ?? this.scene).add(this.hoverHighlight.mesh);
  }

  private syncClipping(): void {
    if (!this.clipGroup) return;
    const enabled = Boolean(this.slicePlane && this.state?.display.slice?.enabled);
    this.clipGroup.enabled = enabled;
    this.clipGroup.clippingPlanes = enabled && this.slicePlane ? [this.slicePlane] : [];
  }

  private setHoveredEntity(id: string | null, notify = true): void {
    if (this.hoveredEntityId === id) return;
    this.hoveredEntityId = id;
    this.refreshHoverHighlight();
    if (notify) this.options.onHover?.(id);
  }

  /**
   * Highlight a part because its scene-tree row is hovered. The UI already
   * shows that row, so this must not echo back through `onHover`.
   */
  setExternalHover(id: string | null): void {
    this.setHoveredEntity(id, false);
  }

  private refreshHoverHighlight(): void {
    const hover = this.hoverHighlight;
    if (!hover) return;
    const id = this.hoveredEntityId;
    if (!id || !this.state) {
      hover.setVisible(false);
      this.renderNow();
      return;
    }
    const mesh = this.index.meshFor(id);
    const entity = this.state.entities[id];
    if (!mesh || !entity?.visible || this.state.selection.includes(id)) {
      hover.setVisible(false);
      this.renderNow();
      return;
    }
    hover.setSource(mesh);
    hover.setVisible(true);
    this.renderNow();
  }

  getHoveredEntityId(): string | null {
    return this.hoveredEntityId;
  }

  /** Apply a new SceneState; the renderer only processes differences (AD-05). */
  applyState(next: SceneState, prev: SceneState): void {
    if (this.disposed) return;
    const previous = this.state;
    this.state = next;
    this.applyVisibility(next);
    this.applyDisplay(next);
    this.applyCamera(next.camera, previous?.camera ?? prev.camera, previous === null);
    this.applySelection(next);
    this.applyProbes(next);
    this.renderNow();
  }

  private applyVisibility(next: SceneState): void {
    for (const entity of Object.values(next.entities)) {
      const mesh = this.index.meshFor(entity.id);
      if (mesh) mesh.visible = entity.visible;
    }
    if (this.hoveredEntityId) {
      if (next.entities[this.hoveredEntityId]?.visible === false) {
        this.setHoveredEntity(null);
      } else {
        this.refreshHoverHighlight();
      }
    }
    for (const [id, highlight] of this.selectedHighlights) {
      const entity = next.entities[id];
      const mesh = this.index.meshFor(id);
      highlight.setVisible(Boolean(entity?.visible && mesh?.visible));
    }
  }

  private applyDisplay(next: SceneState): void {
    this.setBackground(next.display.background);
    const handle = this.fieldHandle;
    const field = next.display.field;
    if (handle && this.colormapTexture) {
      if (field) {
        const index = this.fieldOrder.get(field.name);
        handle.uniforms.uFieldIndex.value = index ?? 0;
        handle.uniforms.uComponent.value = COMPONENT_INDEX[field.component];
        handle.uniforms.uRange.value.set(field.range[0], field.range[1]);
        if (field.colormap !== this.currentColormap) {
          updateColormapTexture(this.colormapTexture, field.colormap);
          this.currentColormap = field.colormap;
        }
      }
      const activeMaterial = field && field.visible ? handle.fieldMaterial : handle.baseMaterial;
      for (const mesh of this.index.allMeshes()) {
        if (mesh.material !== activeMaterial) mesh.material = activeMaterial;
      }
    }

    const slice = next.display.slice;
    if (this.slicePlane && handle) {
      if (slice) {
        const normal =
          slice.axis === 'x'
            ? new THREE.Vector3(1, 0, 0)
            : slice.axis === 'y'
              ? new THREE.Vector3(0, 1, 0)
              : new THREE.Vector3(0, 0, 1);
        this.slicePlane.normal.copy(normal);
        this.slicePlane.constant = -slice.position;
      }
      this.syncClipping();
    }
    if (this.sliceHelper && slice) {
      const normal =
        slice.axis === 'x'
          ? new THREE.Vector3(1, 0, 0)
          : slice.axis === 'y'
            ? new THREE.Vector3(0, 1, 0)
            : new THREE.Vector3(0, 0, 1);
      const center = boundsCenter(next.model.bounds);
      this.sliceHelper.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
      const axisIndex = slice.axis === 'x' ? 0 : slice.axis === 'y' ? 1 : 2;
      const offset = slice.position - center[axisIndex];
      this.sliceHelper.position.set(
        center[0] + normal.x * offset,
        center[1] + normal.y * offset,
        center[2] + normal.z * offset,
      );
      const size = boundsSize(next.model.bounds);
      const crossSection =
        slice.axis === 'x'
          ? { x: size[2], y: size[1] }
          : slice.axis === 'y'
            ? { x: size[0], y: size[2] }
            : { x: size[0], y: size[1] };
      this.sliceHelper.scale.set(
        Math.max(0.05, crossSection.x * 1.08),
        Math.max(0.05, crossSection.y * 1.08),
        1,
      );
      this.sliceHelper.visible = slice.enabled;
    }

    const stream = next.display.streamlines;
    this.streamlineVisible = stream.enabled;
    this.streamlineSpeed = stream.speed;
    if (this.streamlines) {
      this.streamlines.object.visible = stream.enabled;
      this.streamlines.material.linewidth = stream.width;
      this.streamlines.material.color.set(stream.color);
    }
  }

  private applyCamera(next: CameraState, previous: CameraState, first: boolean): void {
    if (!this.camera || !this.controls) return;
    if (!first && samePose(next, previous)) return;
    if (first || !next.animateMs) {
      this.snapCamera(next);
      return;
    }
    this.startCameraAnimation(next);
  }

  private snapCamera(camera: CameraState): void {
    if (!this.camera || !this.controls) return;
    this.stopCameraAnimation();
    this.camera.position.set(camera.position[0], camera.position[1], camera.position[2]);
    this.camera.up.set(camera.up[0], camera.up[1], camera.up[2]);
    this.controls.target.set(camera.target[0], camera.target[1], camera.target[2]);
    this.camera.lookAt(this.controls.target);
    this.controls.update();
    this.renderNow();
  }

  private startCameraAnimation(camera: CameraState): void {
    if (!this.camera || !this.controls) return;
    const duration = Math.min(600, Math.max(0, camera.animateMs ?? 0));
    if (duration <= 0) {
      this.snapCamera(camera);
      return;
    }
    this.stopCameraAnimation();
    this.controls.enabled = false;
    this.cameraAnimation = {
      start: performance.now(),
      duration,
      fromPosition: this.camera.position.clone(),
      fromTarget: this.controls.target.clone(),
      fromUp: this.camera.up.clone(),
      toPosition: new THREE.Vector3(camera.position[0], camera.position[1], camera.position[2]),
      toTarget: new THREE.Vector3(camera.target[0], camera.target[1], camera.target[2]),
      toUp: new THREE.Vector3(camera.up[0], camera.up[1], camera.up[2]),
    };
  }

  private updateCameraAnimation(now: number): void {
    const animation = this.cameraAnimation;
    if (!animation || !this.camera || !this.controls) return;
    const t = Math.min(1, Math.max(0, (now - animation.start) / animation.duration));
    const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    this.camera.position.lerpVectors(animation.fromPosition, animation.toPosition, e);
    this.controls.target.lerpVectors(animation.fromTarget, animation.toTarget, e);
    this.camera.up.lerpVectors(animation.fromUp, animation.toUp, e).normalize();
    this.camera.lookAt(this.controls.target);
    if (t >= 1) {
      this.camera.position.copy(animation.toPosition);
      this.camera.up.copy(animation.toUp);
      this.controls.target.copy(animation.toTarget);
      this.camera.lookAt(this.controls.target);
      this.cameraAnimation = null;
      this.controls.enabled = true;
      this.resolveCameraWaiters();
    }
  }

  private stopCameraAnimation(): void {
    this.cameraAnimation = null;
    if (this.controls) this.controls.enabled = true;
    this.resolveCameraWaiters();
  }

  private resolveCameraWaiters(): void {
    const waiters = this.cameraWaiters;
    this.cameraWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  waitForCamera(): Promise<void> {
    if (!this.cameraAnimation) return Promise.resolve();
    return new Promise((resolve) => {
      this.cameraWaiters.push(resolve);
    });
  }

  private applySelection(next: SceneState): void {
    const key = next.selection.join(',');
    if (key === this.lastSelectionKey) return;
    this.lastSelectionKey = key;
    if (!this.scene) return;
    const selected = new Set(next.selection);
    for (const [id, highlight] of this.selectedHighlights) {
      if (!selected.has(id)) {
        highlight.mesh.removeFromParent();
        highlight.dispose();
        this.selectedHighlights.delete(id);
      }
    }
    for (const id of selected) {
      const mesh = this.index.meshFor(id);
      const entity = next.entities[id];
      let highlight = this.selectedHighlights.get(id);
      if (!mesh || !entity?.visible) {
        highlight?.setVisible(false);
        continue;
      }
      if (!highlight) {
        highlight = new PartHighlight(0xf97316, 0.4);
        (this.clipGroup ?? this.scene).add(highlight.mesh);
        this.selectedHighlights.set(id, highlight);
      }
      highlight.setSource(mesh);
      highlight.setVisible(true);
    }
    this.refreshHoverHighlight();
  }

  private applyProbes(next: SceneState): void {
    const key = next.probes.map((probe) => `${probe.id}:${probe.value}`).join('|');
    if (key === this.lastProbeKey) return;
    this.lastProbeKey = key;
    const group = this.probeGroup;
    if (!group || !this.probeGeometry || !this.probeMaterial) return;
    const ids = new Set(next.probes.map((probe) => probe.id));
    for (const [id, mesh] of this.probeMeshes) {
      if (!ids.has(id)) {
        group.remove(mesh);
        this.probeMeshes.delete(id);
      }
    }
    for (const probe of next.probes) {
      let mesh = this.probeMeshes.get(probe.id);
      if (!mesh) {
        mesh = new THREE.Mesh(this.probeGeometry, this.probeMaterial);
        mesh.renderOrder = 999;
        mesh.layers.set(1);
        mesh.userData.probeId = probe.id;
        group.add(mesh);
        this.probeMeshes.set(probe.id, mesh);
      }
      mesh.position.set(probe.world[0], probe.world[1], probe.world[2]);
    }
  }

  private handleControlsEnd = (): void => {
    if (this.disposed || this.captureActive || this.cameraAnimation || !this.camera || !this.controls) return;
    const pose = {
      position: toVec3(this.camera.position),
      target: toVec3(this.controls.target),
      up: toVec3(this.camera.up),
    };
    this.options.onCameraChange?.(pose);
  };

  private handleResize = (): void => {
    if (!this.renderer || !this.camera || !this.container) return;
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  };

  private handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.pointerDown = { x: event.clientX, y: event.clientY, at: performance.now() };
  };

  private handlePointerUp = (event: PointerEvent): void => {
    if (event.button !== 0 || !this.pointerDown) return;
    const down = this.pointerDown;
    this.pointerDown = null;
    const distance = Math.hypot(event.clientX - down.x, event.clientY - down.y);
    if (distance > 5 || performance.now() - down.at > 800) return;
    const rect = this.renderer?.domElement.getBoundingClientRect();
    if (!rect) return;
    void this.pick(event.clientX - rect.left, event.clientY - rect.top).then((pick) => {
      if (!this.disposed) this.options.onPick?.(pick);
    });
  };

  private handlePointerMove = (event: PointerEvent): void => {
    const rect = this.renderer?.domElement.getBoundingClientRect();
    if (!rect) return;
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (this.hoverThrottle !== null) return;
    this.hoverThrottle = window.setTimeout(() => {
      this.hoverThrottle = null;
      this.updateHover(x, y);
    }, 60);
  };

  private handlePointerLeave = (): void => {
    this.setHoveredEntity(null);
    if (this.renderer) this.renderer.domElement.style.cursor = 'grab';
  };

  private updateHover(x: number, y: number): void {
    if (!this.camera || !this.renderer) return;
    const entityId = this.findEntityAt(x, y);
    this.setHoveredEntity(entityId);
    this.renderer.domElement.style.cursor = entityId ? 'pointer' : 'grab';
  }

  /** CPU raycast for part-level hover; throttled to ~16 Hz, never on click. */
  private findEntityAt(x: number, y: number): string | null {
    if (!this.camera || !this.renderer) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ndc = new THREE.Vector2((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const meshes = this.index.allMeshes().filter((mesh) => mesh.visible);
    if (meshes.length === 0) return null;
    const hits = this.raycaster.intersectObjects(meshes, false);
    const slice = this.state?.display.slice;
    for (const hit of hits) {
      const mesh = hit.object as THREE.Mesh;
      const entityId = mesh.userData.entityId as string | undefined;
      if (!entityId) continue;
      if (slice?.enabled) {
        const axisIndex = slice.axis === 'x' ? 0 : slice.axis === 'y' ? 1 : 2;
        if (hit.point.getComponent(axisIndex) < slice.position - 1e-6) continue;
      }
      return entityId;
    }
    return null;
  }

  async pick(screenX: number, screenY: number): Promise<PickResult | null> {
    if (!this.pickPass || !this.renderer) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const result = await this.pickPass.pick(
      { x: screenX, y: screenY },
      { width: rect.width, height: rect.height },
    );
    if (this.disposed) return null;
    if (!result) return null;
    const entity = this.index.entityAt(result.entityIndex);
    if (!entity) return null;
    const fallback = boundsCenter(entity.bounds);
    const worldPoint: Vec3 = result.point ? toVec3(result.point) : fallback;
    const localFace = result.faceIndex ?? 0;
    const faceStart = entity.faceRange?.[0] ?? 0;
    return {
      entityId: entity.id,
      entityName: entity.name,
      faceIndex: faceStart + localFace,
      worldPoint,
      screenPoint: [screenX, screenY],
    };
  }

  async probe(entityId: string, field: string, screenPoint?: ScreenPoint): Promise<ProbeResult | null> {
    if (!this.state) return null;
    const mesh = this.index.meshFor(entityId);
    const fieldIndex = this.fieldOrder.get(field);
    const meta = this.fieldMeta.get(field);
    if (!mesh || fieldIndex === undefined || !meta) return null;
    const geometry = mesh.geometry;
    const attribute = geometry.getAttribute(`a_field_${fieldIndex}`);
    if (!attribute) return null;

    let indices: number[] = [];
    let worldPoint: Vec3 | null = null;

    if (screenPoint) {
      const picked = await this.pick(screenPoint.x, screenPoint.y);
      if (this.disposed || !this.state) return null;
      if (picked && picked.entityId === entityId) {
        worldPoint = picked.worldPoint;
        const localFace = Math.max(0, picked.faceIndex - (this.state.entities[entityId]?.faceRange?.[0] ?? 0));
        const indexAttribute = geometry.getIndex();
        for (let k = 0; k < 3; k += 1) {
          if (indexAttribute) indices.push(indexAttribute.getX(localFace * 3 + k));
          else indices.push(localFace * 3 + k);
        }
      }
    }

    if (indices.length === 0) {
      const position = geometry.getAttribute('position');
      if (!position) return null;
      const center = boundsCenter(this.state.entities[entityId]?.bounds ?? this.state.model.bounds);
      let nearest = 0;
      let nearestDistance = Infinity;
      for (let i = 0; i < position.count; i += 1) {
        const dx = position.getX(i) - center[0];
        const dy = position.getY(i) - center[1];
        const dz = position.getZ(i) - center[2];
        const distance = dx * dx + dy * dy + dz * dz;
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearest = i;
        }
      }
      indices = [nearest];
      worldPoint = [position.getX(nearest), position.getY(nearest), position.getZ(nearest)];
    }

    const values = indices.map((index) => attribute.getX(index));
    const value = values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length);
    return {
      entityId,
      field,
      value: Math.round(value * 10000) / 10000,
      unit: meta.unit ?? '',
      worldPoint: worldPoint ?? [0, 0, 0],
    };
  }

  project(world: Vec3): { x: number; y: number; visible: boolean } {
    if (!this.camera || !this.renderer) return { x: 0, y: 0, visible: false };
    const vector = new THREE.Vector3(world[0], world[1], world[2]).project(this.camera);
    const rect = this.renderer.domElement.getBoundingClientRect();
    return {
      x: (vector.x * 0.5 + 0.5) * rect.width,
      y: (-vector.y * 0.5 + 0.5) * rect.height,
      visible: vector.z >= -1 && vector.z <= 1,
    };
  }

  async capture(options: CaptureOptions = {}): Promise<CaptureResult> {
    if (!this.renderer || !this.camera || !this.state) {
      throw new Error('Viewer not mounted');
    }
    const width = clampInt(options.width ?? 1280, 256, 3840);
    const height = clampInt(options.height ?? 960, 256, 2160);
    const views = options.views && options.views.length > 0 ? options.views : null;

    this.stopCameraAnimation();
    this.captureActive = true;
    const renderer = this.renderer;
    const camera = this.camera;
    const controls = this.controls;
    const previousAspect = camera.aspect;
    const previousPosition = camera.position.clone();
    const previousUp = camera.up.clone();
    const previousTarget = controls ? controls.target.clone() : new THREE.Vector3();
    const previousControlsEnabled = controls?.enabled ?? false;
    if (controls) controls.enabled = false;
    const hoverVisible = this.hoverHighlight?.mesh.visible ?? false;
    const selectedVisibility = new Map<string, boolean>();
    for (const [id, highlight] of this.selectedHighlights) {
      selectedVisibility.set(id, highlight.mesh.visible);
    }
    if (this.hoverHighlight) this.hoverHighlight.mesh.visible = false;
    for (const highlight of this.selectedHighlights.values()) highlight.setVisible(false);

    try {
      if (!views) {
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        const canvas = await this.renderToCanvas(width, height);
        return { canvas, width, height };
      }

      const columns = views.length <= 2 ? 2 : views.length === 3 ? 3 : 2;
      const rows = Math.ceil(views.length / columns);
      const tileWidth = Math.max(128, Math.floor(width / columns));
      const tileHeight = Math.max(128, Math.floor(height / rows));
      const tiles: TileInput[] = [];

      for (const view of views) {
        const target = computeCamera(this.state, { preset: view as CameraPreset, fitAll: true });
        camera.position.set(...target.position);
        camera.up.set(...target.up);
        camera.lookAt(new THREE.Vector3(...target.target));
        if (controls) controls.target.set(...target.target);
        camera.aspect = tileWidth / tileHeight;
        // Portrait tiles need extra distance so the model is not cropped horizontally.
        if (camera.aspect < 1) {
          const offset = camera.position.clone().sub(controls?.target ?? new THREE.Vector3(...target.target));
          offset.multiplyScalar(1 / camera.aspect);
          camera.position.copy(controls?.target ?? new THREE.Vector3(...target.target)).add(offset);
        }
        camera.updateProjectionMatrix();
        const tile = await this.renderToCanvas(tileWidth, tileHeight);
        tiles.push({ canvas: tile, label: VIEW_LABELS[view] ?? view });
      }

      const composed = composeTiles(tiles, columns, width, height, this.state.display.background);
      return { canvas: composed, width, height };
    } finally {
      camera.aspect = previousAspect;
      camera.position.copy(previousPosition);
      camera.up.copy(previousUp);
      camera.lookAt(previousTarget);
      camera.updateProjectionMatrix();
      if (controls) {
        controls.target.copy(previousTarget);
        controls.enabled = previousControlsEnabled;
        controls.update();
      }
      this.captureActive = false;
      if (this.hoverHighlight) this.hoverHighlight.mesh.visible = hoverVisible;
      for (const [id, highlight] of this.selectedHighlights) {
        highlight.setVisible(selectedVisibility.get(id) ?? false);
      }
      renderer.render(this.scene!, camera);
    }
  }

  /**
   * Render into an offscreen output target and read it back. Copying/drawing
   * from the presented WebGPU canvas is unreliable (the swapchain is cleared
   * after presentation), while an output target gives deterministic pixels on
   * both WebGPU and the WebGL2 backend.
   */
  private async renderToCanvas(width: number, height: number): Promise<HTMLCanvasElement> {
    const renderer = this.renderer;
    const scene = this.scene;
    const camera = this.camera;
    if (!renderer || !scene || !camera) throw new Error('Viewer not mounted');

    const target = new THREE.RenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      generateMipmaps: false,
    });
    target.texture.name = 'scenepilot-capture-target';
    const previousOutput = renderer.getOutputRenderTarget();
    const previousTarget = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(null);
      renderer.setOutputRenderTarget(target);
      renderer.render(scene, camera);
      const data = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const rowBytes = width * 4;
      if (bytes.length < rowBytes * height) {
        throw new Error(`Capture readback too small: ${bytes.length} < ${rowBytes * height}`);
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('2D canvas context unavailable for capture');
      const image = context.createImageData(width, height);
      const backend = renderer.backend as unknown as { isWebGLBackend?: boolean };
      if (backend.isWebGLBackend === true) {
        for (let y = 0; y < height; y += 1) {
          const source = (height - 1 - y) * rowBytes;
          image.data.set(bytes.subarray(source, source + rowBytes), y * rowBytes);
        }
      } else {
        image.data.set(bytes.subarray(0, rowBytes * height));
      }
      context.putImageData(image, 0, 0);
      return canvas;
    } finally {
      renderer.setOutputRenderTarget(previousOutput);
      renderer.setRenderTarget(previousTarget);
      target.dispose();
    }
  }

  async capturePng(options: CaptureOptions = {}): Promise<PngCapture> {
    const result = await this.capture(options);
    return { data: canvasToPngBase64(result.canvas), width: result.width, height: result.height };
  }

  renderNow(): void {
    if (!this.renderer || !this.camera || !this.scene || this.captureActive) return;
    this.renderer.render(this.scene, this.camera);
  }

  getStats(): ViewerStats {
    const renderer = this.renderer;
    return {
      fps: Math.round(this.fps),
      drawCalls: renderer?.info.render.drawCalls ?? 0,
      triangles: renderer?.info.render.triangles ?? 0,
      lines: renderer?.info.render.lines ?? 0,
      textures: renderer?.info.memory.textures ?? 0,
      geometries: renderer?.info.memory.geometries ?? 0,
    };
  }

  getCanvas(): HTMLCanvasElement | null {
    return this.renderer?.domElement ?? null;
  }

  /** Active renderer backend after `mount()` resolved (`null` while unmounted). */
  getBackend(): RendererBackend | null {
    return this.backend;
  }

  getEntityFaceRanges(): Record<string, [number, number]> {
    const result: Record<string, [number, number]> = {};
    for (const entity of this.index.entityList()) {
      if (entity.faceRange) result[entity.id] = entity.faceRange;
    }
    return result;
  }

  getEntityBounds(): Record<string, [number, number, number, number, number, number]> {
    const result: Record<string, [number, number, number, number, number, number]> = {};
    for (const entity of this.index.entityList()) {
      result[entity.id] = [
        entity.bounds.min[0],
        entity.bounds.min[1],
        entity.bounds.min[2],
        entity.bounds.max[0],
        entity.bounds.max[1],
        entity.bounds.max[2],
      ];
    }
    return result;
  }

  private loop = (now: number): void => {
    if (this.disposed) return;
    this.animationFrame = requestAnimationFrame(this.loop);
    if (!this.renderer || !this.camera || !this.scene || this.captureActive) return;
    const delta = Math.min(0.1, Math.max(0, (now - this.lastFrameAt) / 1000));
    this.lastFrameAt = now;
    this.controls?.update();
    this.updateCameraAnimation(now);
    if (this.streamlines && this.streamlineVisible) {
        this.streamlines.dashOffset.value -= delta * (0.8 + this.streamlineSpeed * 0.9);
    }
    this.renderer.render(this.scene, this.camera);
    this.frameCount += 1;
    const elapsed = now - this.statsAt;
    if (elapsed >= 500) {
      this.fps = (this.frameCount * 1000) / elapsed;
      this.frameCount = 0;
      this.statsAt = now;
      this.options.onStats?.(this.getStats());
    }
  };

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
    this.cameraAnimation = null;
    this.resolveCameraWaiters();
    if (this.hoverThrottle !== null) window.clearTimeout(this.hoverThrottle);
    this.hoverThrottle = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.controls?.dispose();
    this.controls = null;
    const canvas = this.renderer?.domElement;
    if (canvas) {
      canvas.removeEventListener('pointerdown', this.handlePointerDown);
      canvas.removeEventListener('pointerup', this.handlePointerUp);
      canvas.removeEventListener('pointermove', this.handlePointerMove);
      canvas.removeEventListener('pointerleave', this.handlePointerLeave);
    }
    this.pickPass?.dispose();
    this.pickPass = null;
    disposeStreamlines(this.streamlines);
    this.streamlines = null;
    disposeFieldMaterial(this.fieldHandle);
    this.fieldHandle = null;
    this.colormapTexture?.dispose();
    this.colormapTexture = null;
    this.currentColormap = null;
    this.backgroundTexture?.dispose();
    this.backgroundTexture = null;
    this.backgroundKey = null;
    if (this.scene) {
      if (this.hoverHighlight) this.hoverHighlight.mesh.removeFromParent();
      for (const highlight of this.selectedHighlights.values()) {
        highlight.mesh.removeFromParent();
      }
    }
    this.hoverHighlight?.dispose();
    this.hoverHighlight = null;
    for (const highlight of this.selectedHighlights.values()) highlight.dispose();
    this.selectedHighlights.clear();
    this.hoveredEntityId = null;
    this.probeGeometry?.dispose();
    this.probeGeometry = null;
    this.probeMaterial?.dispose();
    this.probeMaterial = null;
    this.probeMeshes.clear();
    this.scene?.traverse((object) => {
      if (
        object instanceof THREE.Mesh ||
        object instanceof THREE.Line ||
        object instanceof THREE.LineSegments ||
        object instanceof THREE.Points
      ) {
        const geometry = (object as THREE.Mesh).geometry;
        if (geometry) geometry.dispose();
        const material = (object as THREE.Mesh).material;
        const list = Array.isArray(material) ? material : material ? [material] : [];
        for (const item of list) item.dispose();
      }
    });
    this.scene?.clear();
    this.scene = null;
    if (this.renderer) {
      const renderer = this.renderer;
      renderer.domElement.remove();
      // dispose() awaits a pending init(); swallow the rejection when init()
      // failed (WebGPU and WebGL2 both unavailable) so mounting stays handled.
      void renderer.dispose().catch(() => undefined);
    }
    this.renderer = null;
    this.backend = null;
    this.camera = null;
    this.container = null;
    this.state = null;
    this.fieldOrder.clear();
    this.fieldMeta.clear();
    this.probeGroup = null;
    this.sliceHelper = null;
    this.clipGroup = null;
    this.lastSelectionKey = '';
    this.lastProbeKey = '';
  }
}
