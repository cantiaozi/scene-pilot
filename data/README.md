# 数据目录

ScenePilot 默认不需要任何外部下载数据：内置合成飞机的几何以 GLB 资产 `apps/web/public/models/synthetic-aircraft.glb` 入库，由 `GLTFLoader` 加载（可用 `pnpm export:glb` 从 `scripts/export-aircraft-glb.mjs` 重新生成）；解析场函数来自 `packages/protocol/src/demo/synthetic.ts`，在模型加载后按顶点位置写入场属性。

如需加载真实公开算例，把转换后的文件放在这里（仓库不入库大文件），并使用：

```text
http://localhost:5173/?token=...&glb=data/mycase/model.glb&meta=data/mycase/scene.meta.json&fields=data/mycase/fields.json&bin=data/mycase/fields.bin&name=MyCase
```

格式要求（公开标准，无私有容器）：

- `model.glb`：glTF 2.0，Z-up，单位米，CCW 绕序；
- `scene.meta.json`：实体索引、包围盒、faceRange、glTF mesh 映射；
- `fields.json` + `fields.bin`：按顶点顺序的 Float32 场数据。

建议来源（需自行遵守原许可并署名）：Khronos glTF-Sample-Assets、three.js examples、OpenFOAM tutorials、SU2 tutorials、NASA CFD validation。

不要将任何私有格式、内部数据或未授权数据放入本目录。
