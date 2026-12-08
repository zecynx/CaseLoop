# UI 视觉语言本地化与 Security 本地化

- 日期：2026-12-08
- 项目：CaseLoop
- 状态：已完成并验证

## 1. 背景

产品矩阵不再使用共享包或 monorepo。QueryJudge（QJ）作为视觉参照，CaseLoop 保留独立仓库、独立用户体系、独立部署，但 UI 语言与 QJ 对齐。

本次改动同时把之前抽出的 security 能力以本地源码形式落回 CaseLoop，避免任何跨仓库依赖。

## 2. UI 改动

### 2.1 本地 token 与主题

新增/本地化：

- `packages/web/src/ui/tokens.css` — 与 QJ 同源的颜色、字体、间距、圆角、状态色、grade 色板，包含 light/dark。
- `packages/web/src/ui/fonts.css` — Inter + IBM Plex Mono。
- `packages/web/src/ui/base.css` — box-sizing、body、链接、selection、focus 等基础样式。
- `packages/web/src/ui/compat.css` — 把 CL 旧变量名（`--fg`、`--border`、`--bg-subtle`、`--danger-fg` 等）映射到 canonical token。
- `packages/web/src/ui/theme/{core,vue}.ts` — 本地主题控制器与 Vue 单例。
- `packages/web/src/ui/theme/ThemeToggle.vue` — 本地切换按钮，不依赖 Element Plus 图标。
- `packages/web/vite.config.ts` — 内置 no-flash 启动脚本，不再依赖共享 Vite 插件。

主题约定：

- 存储键：`cl-theme`
- 默认：跟随系统；用户可手动切 light/dark
- 启动脚本在首屏 CSS 前注入，刷新不闪

### 2.2 视觉调整

- 圆角收敛到 QJ 的 `0`；badge 继续使用 pill。
- `UiButton` 的 primary / danger 改用 `--accent-fill` / `--danger-fill` + `--on-*`。
- `UiBadge` 与状态类样式改用 `*-soft` + `*-on-tint`。
- `CasesPage` 的 preset chip、`PatrolPage` 的 layer chip 改用 `--accent-fill` + `--on-accent`。
- 补齐原先未定义的 `--bg-subtle`、`--space-1`、`--space-2`，由本地 tokens/compat 提供。
- 登录/初始化页增加主题切换，未登录用户也能切换。
- 保留 CaseLoop 的全高布局（`html, body, #app { height: 100% }`）与全局 `ui-*` 组件 CSS；这些类被页面直接使用，不能像 TL 那样整体删除。

### 2.3 未做的事

- 没有引入 Element Plus；CaseLoop 继续使用本地 plain CSS 组件。
- 没有共享组件库；只共享（复制）token、基础样式和主题机制。

## 3. Security 改动

新增本地源码：

- `packages/core/src/security/{errors,credentials,tokens,index}.ts`

行为：

- AES-256-GCM，`enc:v1:<base64(iv)>:<base64(ciphertext+tag)>`
- 64 hex / 44 base64 key 解析
- token 生成（32 bytes hex）与 SHA-256 哈希
- 错误分类：`CredentialKeyMissingError`、`CredentialKeyInvalidError`、`CredentialFormatError`、`CredentialDecryptionError`
- 保留旧密文兼容 fixture

本地 shim：

- `packages/core/src/crypto/credentials.ts` → re-export 本地 security
- `packages/core/src/auth/token.ts` → 使用本地 token helpers

不再依赖 `@searchlab/security`。

## 4. 验证

- `pnpm --filter worker test`：40 files / **388 tests** 通过
- `pnpm --filter @caseloop/core test`：3 files / **9 tests** 通过
- `pnpm --filter web test`：4 files / **13 tests** 通过
- `pnpm --filter web build`：通过
- `pnpm --filter worker exec tsc --noEmit`：通过
- `pnpm --filter @caseloop/core typecheck`：通过
- 构建产物 token 扫描：无未定义 CSS 变量
- 浏览器计算样式（light/dark）：
  - light：`--bg #FAFAF7`、`--surface #FFFFFF`、`--text #1A1D21`、`--accent #0267FE`
  - dark：`--bg #09090b`、`--surface #111113`、`--text #fafafa`、`--accent #68A8FD`
  - primary 按钮：`--accent-fill` + 白色文字
  - 登录页主题切换可点击并持久化到 `cl-theme`

## 5. 维护约定

- QJ 仍是视觉参照。QJ 的 `tokens.css` 核心值变化时，手动同步本仓库的 `tokens.css`。
- 不再引入共享包/monorepo。
- security 修复需要同时检查 TrafficLab 与 CaseLoop 的本地副本；建议维护一份两边的 security checklist。
- 新增页面时优先使用 `src/ui/tokens.css` 与 `compat.css` 中的变量，不写裸 hex。
