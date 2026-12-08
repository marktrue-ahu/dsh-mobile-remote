# 分支图分页采用 tip 绑定的短期快照

Status: accepted

多分支提交图不能把移动端已加载列表当作完整拓扑，也不能在分页期间随引用变化而悄悄换到另一段历史。分支图首次请求因此以经过授权仓库内的“引用名称 + tip OID”选择集建立短期快照，后续请求使用绑定该选择集、仓库、排序语义和 TTL 的不透明排他游标；引用或上下文变化时返回 `graph-stale`，由用户显式刷新。快照只需固定查询身份和边界，不要求保存完整提交列表，从而在拓扑一致性、服务端资源和大仓库分页之间取得平衡。

## 补充（2026-11-12，issue #86）

快照与 HTTP 传输方式无关：POST 首屏创建的 `snapshotId` 可用 GET 续页，GET 首屏也可用 POST 续页；`cursor` 与 tip 绑定、TTL 语义不变。选择集从 5 扩展为 5/10/不限（服务端 POST 最多 128），tip 数量会增加 `git log` 并集与深分页成本，仍由同一 25s deadline、snapshot TTL 与分页上限约束。

## 补充（2026-12-08，issue #203 / #210）

**默认档位由「5」改为「不限制」，并做一次性迁移。** `GitGraphBranchLimit.fallback` 现为 `unlimited`，未知/缺失值也回落到它；迁移前保存过的 `'5'` / `'10'` 仍能被解析（`dsh-mobile-app/lib/git_models.dart:8-35`）。重置范围是**所有已保存档位（含 5/10）**：#203 正文把「已保存 5/10 的用户是否一并重置」列为待确认项，实现按 #194 的「所有人重置」模式执行，未保留「只改新装」的路径（#194 note 4377）。迁移用独立 flag `git_graph_limit_default_unlimited_migrated_v1`，在 `main()` 读取偏好之前把已保存档位重置为 `unlimited`；「写值 → 校验返回值 → 落 flag」的顺序与语义见 ADR 0044（`dsh-mobile-app/lib/git_graph_prefs.dart:11-20`、`:39-58`；`main.dart:65-70`）。

**「不限」走 all 模式，边界与选择集模式不同。** 不限档不发 `tips`，改为 `all=true` 的分支图查询，因此不受 tips 上限约束，而受自己的四项边界：`MAX_GRAPH_ALL_REFS = 4096`（超出 `400 graph-too-many-refs`）、`MAX_GRAPH_ALL_SCAN = 5000`（提交扫描上限）、每页 `GRAPH_ALL_PAGE_SIZE = 16`（动态分页）、软超时 `GRAPH_DEADLINE_MS = 25s`（`lib/git-read-service.js:7-13`、`:346-348`、`:380-382`）。**`MAX_GRAPH_TIPS_POST = 128` / `MAX_GRAPH_TIPS_GET = 32` 只是选择集模式的 tips 数组上限，不是总分支数上限**；5/10 档与 all 档的失败码因此不同（#203 第三节）。

**切档必须与打开路径一致。** 在图内把档位切到「不限」且宿主支持 all 模式时，控制器直接进入 `openAllGraph(forceAll: true)`，与「设置里为不限后打开」走同一条路径；否则 `graphAll` 会被清成 false 而筛选按钮仍显示，UI 与数据不一致（`dsh-mobile-app/lib/git_browser_controller.dart:391-419`、`:304-307`；#203 第二节）。

**旧宿主只做运行时降级，不改写用户偏好。** 宿主无 `graphTips`/POST 时：控制器一次性把本次运行的档位 clamp 到 5（`git_browser_controller.dart:676-690`），界面提示「该电脑端不支持全部分支图，暂按最多 5 个勾选分支显示」；但**不得**调用 `store.setGitGraphBranchLimit` 把全局偏好写回 5——否则用户在新宿主上的「不限」默认会被连一次旧宿主永久改写。偏好保持原值，下次连新宿主仍按偏好进入 all 模式（`screens/git_browser_sheet.dart:1318-1345`、`:2024-2034`；#210）。这是对「偏好是用户选择、能力不足只是本次降级」这条边界的修补。

**未验证**：「连一次旧宿主后偏好仍为 `unlimited`、重连新宿主自动进入 all 模式」只有单测覆盖（`dsh-mobile-app/test/issue203_git_graph_switch_test.dart` 的 `graphTipsMax: null` fixture），没有真机旧宿主环境验证；all 模式的 4096 refs / 5000 提交 / 25s 软超时在真实大仓库上的表现也没有真机数据。

## Consequences

- provider 必须验证引用名称确实解析到请求中的 tip OID，并返回所有选中 tip 可达提交的去重并集；不得接受任意 OID、静默跟随移动后的引用或回退到 `--all`。
- 快照有效时，多页拼接必须无重复、无遗漏；无法验证快照、游标、仓库或引用仍一致时，宁可失效并刷新，也不混合两次查询结果。
- App 收到仓库变化事件时保留当前图并提示刷新；新增或替换筛选分支会创建新快照，不与旧快照分页混用。
- provider 可以保存轻量快照绑定并按不可变 tip 重新查询，无需把完整提交图常驻内存；TTL、页大小和输出上限仍由服务端控制。
