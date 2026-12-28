# magpie-workbuddy-turing-win

Windows 下的 **Magpie 零侵入伴生插件**：与官方 `@magpie-community/opencode-workbuddy-auth@latest` 共存且**完全兼容官方自动更新**，按需调用本机已安装的国内版 WorkBuddy 原生 `turing-sdk` 为国内版 OAuth 请求注入 `X-Device-Token`（空闲 0 常驻内存），缓解国内版频繁 `HTTP 401 / 12153 refresh token revoked` 掉登录问题。

> 本仓库**不包含、不分发**任何腾讯闭源二进制（`.node` / `.dll`）或账号凭据，仅在运行时调用用户本机已合法安装的官方国内版 WorkBuddy 客户端中的 `native/turing-sdk`。

## 工作原理

- 不修改、不复制、不禁用 `@magpie-community/opencode-workbuddy-auth@latest`，官方插件继续负责登录、模型列表、思考强度、工具调用、积分和签到并享受自动更新。
- 在 Magpie 插件宿主进程内幂等包装 `globalThis.fetch`，仅拦截发往国内版 WorkBuddy 域名（`copilot.tencent.com`、`www.workbuddy.cn`、`www.codebuddy.cn`、`wb.tencentbuddy.com` 及国内企业 SSO 子域）且命中目标 OAuth 路由的请求，注入 `X-Device-Token` 并移除冲突的 `X-Machine-ID` / `X-Session-ID`。
- 严格跳过国际版 `workbuddy-ai`、API Key 会话（`X-API-Key` / `ck_` / `pt_`）、`/v2/plugin/login/account` 与 `/v2/report`；若上游插件未来原生携带 `X-Device-Token`，自动退让放行。
- 仅在发起国内版请求且内存缓存满 4 分钟时，以 `ELECTRON_RUN_AS_NODE=1` 无窗口拉起本机 `WorkBuddy.exe`（回退系统 `node`）短时签发后即退出，并发单飞去重，空闲无额外常驻进程。

## 前置条件

1. Windows（x64）并已安装国内版 WorkBuddy 桌面端（插件会自动扫描 `%LOCALAPPDATA%\Programs\WorkBuddy` 及 `C:/D:/E:/F:\Program Files\WorkBuddy` 及其 `versions/` 子目录，且强制校验 `turing-sdk-variant.json` 为 `"domestic"`）。
2. 已安装并启用 Magpie 社区插件 `@magpie-community/opencode-workbuddy-auth@latest`。
3. 同一个国内版账号不要同时在 Magpie 与官方桌面端/其他工具登录，避免一次性 `refresh_token` 互顶。
4. 建议在代理软件规则中将 `copilot.tencent.com`、`codebuddy.cn`、`workbuddy.cn`、`tencentbuddy.com` 设为 `DIRECT` 直连（不含 `workbuddy.ai`）。

## 安装与跨机同步

```bash
magpie plugin add --yes github:unisong/magpie-workbuddy-turing-win
magpie plugin autoupdate github:unisong/magpie-workbuddy-turing-win on
```

通过 `github:` 来源安装后，Magpie 的跨机配置同步会自动将该插件同步到其他电脑（接收端仍需在 Windows 上安装国内版 WorkBuddy 桌面端并配置代理直连规则）。

## 选项说明

可在 Magpie 插件选项中按需覆盖：

- `enabled`（默认 `true`）：是否启用注入；亦可通过环境变量 `MAGPIE_WORKBUDDY_DEVICE_TOKEN=0` 临时关闭。
- `sdkDir`（默认 `""`）：手动指定 `native/turing-sdk` 目录（留空自动探测）。
- `runtimePath`（默认 `""`）：手动指定运行 `turing-worker.cjs` 的 `WorkBuddy.exe` 或 `node.exe`（留空优先匹配同目录官方 Electron）。
- `channelId`（默认 `109144`）、`productVersion`（默认 `"5.13.2"`）、`refreshMinutes`（默认 `4`）、`timeoutMs`（默认 `15000`）。

## 验证与回滚

```bash
# 离线单元测试
npm test

# 本机脱敏签发实测（仅输出前缀、长度与耗时）
npm run test:live

# 停用或卸载
magpie plugin off github:unisong/magpie-workbuddy-turing-win
magpie plugin rm github:unisong/magpie-workbuddy-turing-win
```

## 免责声明

本项目为个人学习与排障用途的第三方非官方插件，与腾讯及 WorkBuddy / CodeBuddy 官方无任何关联。使用第三方插件或多账号池可能违反相关服务条款并带来账号限制风险，请自行评估并承担责任。
