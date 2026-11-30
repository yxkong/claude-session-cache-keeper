# 应用、插件与发布规则

更新源固定为 GitHub 的 `yxkong/claude-session-cache-keeper` 正式 Release。插件 ID `session-cache-keeper@yxkong-cache-tools`、桥接协议 1 和用户数据目录保持稳定。应用和插件独立编号，版本必须对应各自实际变化。

## 使用与安装

应用启动时以及每六小时检查一次更新，自动下载当前系统可用且兼容的更新。右上角“检查更新”可立即重试；下载完成显示“安装更新”。下载核对来源、大小和 SHA-256，原生应用更新还核验 Tauri 签名。下载不修改保活开关。

正在工作、续热或开启保活时禁止安装。空闲时点击“重启应用安装”，替换同一路径的应用并重新打开，不创建第二个应用副本。安装失败保留错误，允许重新下载。下载缓存不作为独立安装版本保留；应用成功安装后移除安装缓存，插件安装后移除暂存包。

插件安装只改变磁盘内容。目标会话须重载后报告新版本；旧模块没有替换时，待任务结束后重启 Claude。安装版本和连接实际加载版本分开显示。每条新连接默认关闭，用户明确保存的模型自动保活规则除外。

0.3.0 Electron 可以下载并校验 Tauri 安装包后手动替换；0.5.0 起启用签名原生更新。Linux 原生更新仅适用于 AppImage；DEB 保留校验下载和手动安装。更新签名与 Apple/Windows 系统代码签名不同，不能把 ad-hoc 签名声明为系统公证。

## 唯一版本规则

- 应用版本同步于 `package.json`、npm lock、Cargo manifest/lock 和 `INDEX.md`；插件版本同步于插件清单、执行器报告和 `INDEX.md`。
- 本地验收统一使用下一正式版本的 `-local.N` 后缀，例如 `0.5.0-local.1`。未发布 0.5.0 时不为本地验证擅自升到 0.6.0。
- `node scripts/release-version.mjs --local N` 同步本地版本；验收结束运行 `npm run release:prepare` 去除后缀，再运行 `npm run release:check`。发布标签必须为 `v<应用版本>`。
- local 版本只存在于本地验收阶段；正式提交和 push 前必须完成稳定版本同步。正式发布入口拒绝 local、版本不一致、标签不匹配、缺失平台或缺失签名；已公开版本不可覆盖。

## 发布闭环

1. 对照当前已发布版本合并现行基线，保留既有功能；按变更面完成组件、Rust、插件合成回归、实际 Mac 窗口和成品检查。不得为验证发送真实收费请求。
2. 完成稳定版本准备、diff 和隐私检查。用户已授权提交、push、发布时，直接提交主线并推送对应标签；未授权不得自行发布。
3. 三端 CI 在目标系统构建、测试和核验安装包。全部通过才汇总当前版本白名单文件，生成独立插件包、`cachekeeper-update.json`、`tauri-latest.json` 和 SHA256SUMS。
4. 先上传草稿全部附件，再公开 Release；回读标签、版本、附件、摘要和签名。构建成功不等于目标系统桌面运行，未运行项标记 NOT_RUN。
5. 本机从 GitHub 下载并安装正式版本，核对实际运行版本、安装路径和唯一实例；更新连接插件并区分已安装与已加载版本。成功后清理本次 local 构建、试装副本及过期安装缓存，只保留一份日用应用，不删除用户数据或无关工作。

`release-config.json` 是仓库、协议、最低应用版本和更新公钥的唯一配置入口；私钥只由发布环境秘密注入，不进入源码或发布包。`npm run package` 生成当前平台安装器，`npm run verify` 检查体积、资源、架构、签名及本机路径泄漏。Mac 默认 Intel 与 Apple Silicon 通用包。发布物来自显式白名单；历史文件不混入新版本。

复现入口：`npm run build`、`npm test`、`npm run test:rust`、`npm run test:plugin`、`npm run release:check`、`npm run package`、`npm run verify`。实际证据见 `verification.md` 及对应 GitHub Actions。
