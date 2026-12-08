# 0044 一次性偏好迁移：独立 flag、写值校验后落标记

Status: accepted（2026-12-08）；#194/#203 的迁移已合入 develop，#208 修正写入结果校验；真机验收见 #194 note 4396、#203 note 4544。

日期：2026-12-08

关联：GitLab #194、#203、#208；ADR 0040（语音默认值与迁移）、ADR 0005（分支图默认不限，补写于同日）。

## 背景

两个默认值在同一条发布线上被显式变更：

- 语音识别默认方式由「系统识别」改为「DeepSeek 云端 ASR」（#194 note 4377：**所有人重置为云端**，一次性、幂等，迁移后用户手动切换仍要记住）；
- Git 分支图上限默认由「5」改为「不限制」（#203 正文；已保存 5/10 的用户一并重置）。

两者都要求「把老用户的已保存偏好重置为新默认值，但只做一次」。初版实现先写值、再无条件写迁移标记，两次 `SharedPreferences` 写入的 `Future<bool>` 都被忽略（`dsh-mobile-app/lib/voice_prefs.dart:70-79` 的旧形态，#208 正文）：

- `setString` 返回 `false`（未持久化）但 `setBool` 成功 → 迁移被永久标记完成、旧值仍在，后续启动不再重试；
- `setBool` 返回 `false` 也被当作成功（`methodRevision++`、返回 `true`）。

另一个风险是同一进程内多处并发触发迁移（会话页与设置页各持一个 `VoicePrefs`），重复写、重复计数。

## 决策

### 1. 每次默认值变更用独立 migration flag，与偏好 key 分离

- 语音：偏好 key `voice_method`，迁移 flag `voice_method_default_cloud_migrated_v1`（`dsh-mobile-app/lib/voice_prefs.dart:19-29`）。
- 分支图：偏好 key `dsh_mr_git_graph_branch_limit`，迁移 flag `git_graph_limit_default_unlimited_migrated_v1`（`dsh-mobile-app/lib/git_graph_prefs.dart:15-20`）。
- flag 的语义只有一条：`true` = 「这次默认值迁移已执行过」，此后该迁移永远 no-op；偏好 key 只表达用户当前选择，不承担「迁移是否发生」的信息。
- 命名固定 `*_migrated_v1`；不新增第二个 flag 表达同一迁移，也不要复用偏好 key 的「缺失」当作迁移标记（缺失无法区分「新装」与「迁移失败」）。

### 2. 固定顺序：读 flag → 写值 → 校验 bool → 成功才落 flag

`writeValueThenFlag` 是唯一实现（`dsh-mobile-app/lib/prefs_migration.dart:55-65`）：

1. `flag == true` → 返回「未迁移」（no-op，不写任何东西）；
2. `setString(valueKey, value)`，返回 `false` → **不写 flag**，返回「未迁移」，下次启动重试；
3. 值写成功 → `setBool(flagKey, true)`，其返回值原样作为「本次是否完成迁移」；
4. 值已写、flag 写失败 → 返回「未迁移」，下次重写同值（幂等）后再尝试落 flag。

- 「成功」的判据是两次写入都返回 `true`，而不是「代码跑到最后一行」。
- 偏好值由稳定的 `storageValue` 序列化（`GitGraphBranchLimit.unlimited.storageValue`、`VoicePreference.serialize(...)`），不写枚举名（`dsh-mobile-app/lib/git_models.dart:8-20`；`voice_input.dart:808-825`）。

### 3. 幂等 + 不覆盖迁移后的用户选择

- 重跑同一迁移的结果不变：flag 未落时重写新默认值；flag 已落时 no-op（决策 2）。
- 用户在迁移之后手动切换，由正常保存路径持久化（`AppStore.setGitGraphBranchLimit`、`VoicePrefs.saveMethod`），不会被迁移再次覆盖——因为 flag 已落（`dsh-mobile-app/lib/voice_prefs.dart:58-62`；`git_graph_prefs.dart:39-46`；flag 判定见 `prefs_migration.dart:62`）。
- 迁移不做「值不同才写」的优化：重写同值是幂等路径的一部分，不做值比较可避免「读到旧值就跳过、flag 仍没落」的半完成状态。

### 4. 进程内串行：同一迁移只写一次

- 每个迁移持有静态 `Future` 队列（`_migrationQueue`），并发调用按序执行；flag 在真正写入前检查，保证同一进程内只迁移一次（`voice_prefs.dart:35-44`、`:69-90`；`git_graph_prefs.dart:22-29`、`:39-58`）。
- 队列里的失败不传染后续调用：每轮重新判断 flag，下一轮仍会重试（`voice_prefs.dart:69-90`；`git_graph_prefs.dart:39-58` 的队列封装）。
- 串行只在进程内；跨进程（多实例同时启动）没有锁，靠「写值 → 校验 → 落 flag」收敛到同一默认值（不保证只写一次），见下方未验证项。

### 5. 启动时机：读取偏好之前、`runApp` 之前；失败不阻塞启动

- `main()` 在 `runApp` 前先跑语音迁移、再跑分支图迁移；分支图迁移必须早于 `store.loadPrefs` 读取档位（`dsh-mobile-app/lib/main.dart:52-73`、`:117`）。
- 迁移异常只记日志、不阻塞启动：`loadMethod` 与档位解析各自还有「缺失/未知 → 新默认」的兜底（`voice_prefs.dart:51-56`；`git_models.dart:27-35`；`main.dart:59-72`）。
- 迁移返回 `true` 才递增变更通知（`VoicePrefs.methodRevision`）或记「已重置」日志，便于排查「为什么这次启动改了默认值」。

### 6. 持久层可注入，失败路径必须能测

- `PrefsStore` 是最小接口（`getBool`/`getString`/`setBool`/`setString`），`SharedPreferencesStore` 是生产实现；测试替身可模拟 `setString=false` / `setBool=false`（`prefs_migration.dart:16-48`）。
- 两个迁移都把 `PrefsStore` 作为可选构造参数注入，生产用默认实现（`voice_prefs.dart:42-52`；`git_graph_prefs.dart:25-33`）。
- 测试覆盖：值写失败不落 flag、flag 写失败返回未迁移、成功只迁移一次、用户改回不被覆盖（`dsh-mobile-app/test/issue208_migration_write_result_test.dart`；#208 验收）。

### 7. 两个实例的差异只在「迁移什么」

| 迁移 | 值来源 | 迁移后默认 | 依据 |
|---|---|---|---|
| 语音默认方式 | `VoicePreference.serialize(VoicePreference.defaultMethod)` = `deepseek-cloud` | 云端 ASR | #194 note 4377；`voice_input.dart:818` |
| 分支图上限 | `GitGraphBranchLimit.unlimited.storageValue` = `unlimited` | 不限制 | #203 正文；`git_models.dart:27-35` |

两者共用同一 helper 与同一 flag 语义，不各写一套写入顺序。

## Consequences

### 收益

- 不会再出现「迁移被标记完成、值却没写」的永久错配；写入失败会在下次启动重试（#208）。
- 默认值变更与「用户选择」解耦：偏好 key 只存当前选择，flag 只存迁移事实，两者可独立排查。
- 模式可复用：下次默认值变更只需新增一个 flag 与一处调用，不需要再想一遍写入顺序。
- 迁移可在启动阶段同步完成，不需要 UI 提示或迁移向导。

### 代价与约束

- 迁移是**强制重置**：已保存过偏好的用户会失去原选择一次（语音由系统识别变云端、分支图由 5 变不限）。语音一侧有明示裁决（#194 note 4377）；分支图一侧的「是否一并重置」在 #203 正文列为待确认项，按同一模式执行，见 ADR 0005 的补充。不是实现副作用。
- flag 一旦写成功就不可自动重试：若「值已写、flag 已落」之后用户又手动改回旧值，迁移不会再次覆盖——这正是「不覆盖用户选择」的代价。
- 新增默认值迁移必须记得在 `main()` 的 `runApp` 之前调用，且早于对应偏好的读取；漏调用会表现为「新装生效、老用户不生效」。
- 迁移只在进程内串行：极端情况下多个进程同时首启，会重复写同值（结果一致），但仍会各写一次 flag；本仓库没有多进程启动 App 的形态，未做跨进程锁。

### 未验证

- **真实 Android 上 `SharedPreferences` 写入失败的实际触发与重试链路**（磁盘满/IO 错误）：失败注入由测试替身覆盖，真机未实测（#208「待确认」）。
- 「值已写、flag 未落」时进程被杀，下次启动重写同值再落 flag 的真实时序未在真机验证；单测用假 store 覆盖同一分支。
- 跨进程/多实例同时启动的重复迁移未验证（见决策 4 的代价）。
