# 0002. 观察类工具收敛成 `look` 三档 + `canvas` 底层链

日期：2026-11-28
状态：已采纳

## 背景

屏幕观察曾经有 9 个并列工具：`see` / `vision` / `vlm` / `glance` / `recognize` / `scan` / `trace` /
`look` / `animeface`。它们的区别对调用方不可见（都返回"看到了什么"），但没有一个能说清
"这个场景该用哪个"，结果是每次都要试。

同时存在真实的成本差异：本地 VLM 推理约 10 秒，本地 OCR+UIA 约 2 秒，纯截图 0.3 秒。
工具名不体现成本，调用方就可能为了看一眼屏幕花掉 10 秒。

## 决定

**一个入口 + 成本梯度**：

```
look({ mode })         mode = 'peek'（截图，~0.3s）| 'read'（OCR+元素，~2s）| 'understand'（VLM，~10s）
look({ mode: 'auto' }) 按问题成本梯度自己选，并在返回里给出 tier / why / cost
```

- `peek` / `read` / `understand` 是同一件事的三个成本档，不是三种能力。
- 删除 `see` / `vision` / `vlm` / `glance` / `recognize`（能力全部并入 look）。
- 保留 `animeface`（专项检测，语义不同）、`char`（角色库，有状态）。
- `canvas`（info / scan / trace）保留为**位图底层**：只有要画图形才走这条链，日常看屏幕不走。

配套：控制面只有一个总闸 `turbo`（加上 `localModel.maxSpeed`），面板上用**一个档位滑块**表达
"极速 / 快速 / 完整"，因为这三个开关本来就是同一条降级链，独立开关看不出关系。

## 后果

- 工具总数从 71 降到 63（后续又把 status 并入 health、observe_task_stop 并入 action），观察类从 9 个到 4 个（look / canvas / animeface / char）。
- 调用方按 `mode` 表达意图，成本立刻可见；`turbo` 打开时 `auto` 直接降级到 `read`，
  返回 `why: 'turbo-skips-vlm'`（实测可复现）。
- **连带成本**：所有引用旧工具名的测试全部失效（recognize / see / vision / vlm / glance）。
  2026-11-28 一次性修完：control-plane、focus-link、shared-buffer-smoke。
  教训：**删工具前先 grep 测试目录**，不然改动当天看着是绿的，第二天全红。
