# 本地/预发布通道的同版本内容更新

状态：已接受（2026-12-17，GitLab #236 实现并合入）。补充 [ADR 0024](0024-npm-registry-is-the-only-auto-update-source.md) 与 [ADR 0025](0025-develop-alpha-tags-and-global-build.md)，不改变 npm 插件/载体的包身份与公开正式版的全局 monotonic build 约束。

## 背景

按 2026-12-16 本地源发版政策（见本机 AGENT-RULES），本地 alpha 测试包不占用全局发布 build 号、复用当前公共发布前沿（如 `3.4.3+84`）并只发布到本机 Verdaccio。App 的界面/逻辑修改需要新 APK，但既有 App 更新判定只比较版本号与 build（`verdictFor`，相等即 `upToDate`），于是每次本地 App 改动都必须手动重装，无法满足「App 能自动更新、安装后版本号不变」。不能用伪造 manifest 版本号或跳号绕过（发布预检、真实身份与防降级约束禁止）。

## 决策

1. **仅本地/预发布通道允许同版本内容更新**：当宿主固定发布的配对插件版本为预发布（SemVer core 含 `-`，如 `-alpha.N`/`-rc.N`；stable 永久不适用）、本机与远端 App 的 core 与 build 完全相等、且宿主固定发布的 `release.app.sha256` 合法时，调用 App 已安装 APK 的 SHA-256 与远端摘要比较：不同 → `updateAvailable`；相同、缺少/非法摘要、读取失败或非预发布 → `upToDate`。既有 core/build 比较与 `remoteOlder` 防降级优先；版本更高/更低不依赖内容哈希。不伪造 manifest 版本或 build，不跳过下载 size/sha256 与 APK 签名校验。
2. **安装与安装后确认以内容身份为准**：同版本候选沿用现有固定 URL、size/sha256 校验、APK 签名预检、插件先行复核与系统安装器（仍由系统确认，非静默）。安装后确认（`_verifyInstalledApp`）在本地版本等于目标版本时，必须已安装 APK 的 SHA-256 等于 `release.app.sha256` 且插件健康才算完成；内容不一致或无法读取时保留更新记录/候选并提示「安装尚未完成…可重试」，不得把取消、失败或未完成安装误判为已更新。
3. **识别使用真实 APK 摘要**：Android 由原生通道读取当前已安装 base APK（`applicationInfo.sourceDir`）的流式 SHA-256；非 Android/旧原生/异常返回 null 时保守按 `upToDate`/待安装处理。宿主无需改变 manifest 字段（已有 `app.sha256`）。
4. **自动检查接线**：App 在启动且 bootstrap 刷新成功后、以及回到前台且连接就绪时执行静默自动检查（未配置/未连接/进行中/节流窗口内跳过，失败静默、不残留检查状态）；命中只写入更新候选由首页横幅提示，由用户确认后进入既有下载/校验/系统安装流程。不改变手动「检查 App 更新」、两端更新门禁与重启接续语义。
5. **首次引导与真机边界**：不含本逻辑的已发布本地 APK 需手动安装一次含本逻辑的构建（版本仍可不变）；之后同通道 App 内容变化才能自动提示。真机须验证 Android 系统安装器是否允许同 versionCode 覆盖；若被拒只能卸载重装或另行递增版本，不得伪造版本绕过。

## 后果

- 本地/预发布通道可在不改变 App 版本与 build（如 `3.4.3+84`）、不占用全局 build 号的前提下更新 App 内容；安装后设置仍显示同一版本号。
- 公开正式版（stable）继续遵循 ADR 0024/0025：同版本不重发、不复用版本号，更新判定仍先比较版本与 build；npm 插件与载体包身份约束不变。
- 自动检查只覆盖启动 bootstrap 成功与回前台连接就绪两个触发点（启动刷新失败/未配置后重连、运行中首次连接/切换档案不会立即触发，属已知边界，可后续扩展）；同版本候选横幅复用现有「发现新版本」文案，体验可在真机评估。
- 普通版本更新同样执行安装后内容确认；若设备 `sourceDir` APK 字节与发布清单哈希不一致会停在待安装状态（本项目单 APK 直装，风险待真机验证）。
- 实现与契约见 `docs/03-api.md` §2.2、`docs/02-architecture.md` §14；测试见 `dsh-mobile-app/test/issue236_update_hash_test.dart`（23 tests）及既有更新测试；未验证项由 GitLab #236 note 记录（真机同码覆盖、真实宿主/旧原生、首次引导）。
