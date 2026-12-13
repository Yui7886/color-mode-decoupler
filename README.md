# 颜色模式解耦器 · Color Mode Decoupler

一个 Tampermonkey 用户脚本：接管网站对 `prefers-color-scheme` 的自动判断，由脚本独立决定站点使用浅色还是深色，使**站点配色与操作系统、浏览器设置彻底解耦**。

- 系统是深色，但希望某个站点保持浅色 —— 可以。
- 系统是浅色，但希望某个站点用深色主题 —— 也可以。
- 切换即时生效，无需刷新页面。

脚本文件：[color-mode-decoupler.user.js](./color-mode-decoupler.user.js)

---

## 功能特性

| 能力 | 说明 |
| --- | --- |
| JS 检测劫持 | 伪造 `window.matchMedia('(prefers-color-scheme: …)')` 的返回值，站点用 JS 判断配色时读到脚本指定的模式 |
| CSS 媒体查询改写 | 改写 `@media (prefers-color-scheme: dark)` 等条件，让纯 CSS 实现的配色也能翻转 |
| UA 配色覆盖 | 强制 `:root` 的 `color-scheme`，覆盖 `light-dark()`、滚动条、表单控件等浏览器原生配色 |
| 即时切换 | 切换时主动派发 `change` 事件，站点无需刷新即可重新渲染 |
| 按站点记忆 | 每个域名单独保存设置，未设置时回落到全局默认 |
| 三种入口 | 悬浮按钮、快捷键 `Alt+Shift+D`、油猴菜单 |

---

## 安装

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（Violentmonkey 亦可）。
2. 打开扩展管理面板 → 新建脚本，将 [color-mode-decoupler.user.js](./color-mode-decoupler.user.js) 的内容整体粘贴覆盖，保存。
3. 打开任意网站，右下角出现圆形悬浮按钮即安装成功。

> 只希望在特定网站生效时，把脚本头部的 `@match *://*/*` 改为目标域名，例如 `@match https://github.com/*`。

---

## 使用

### 悬浮按钮

右下角圆形按钮显示当前模式，点击循环切换：

```
自（自动） → 浅（浅色） → 深（深色） → 自 …
```

### 快捷键

`Alt + Shift + D` 循环切换（在输入框内不触发）。

### 油猴菜单

在 Tampermonkey 扩展菜单中可执行：

- 自动（跟随浏览器）
- 强制浅色
- 强制深色
- 把当前模式设为全局默认
- 清除当前站点设置
- 显示 / 隐藏悬浮按钮

### 模式语义

| 模式 | 行为 |
| --- | --- |
| `auto` | 完全交还给浏览器，与未安装脚本时一致（默认） |
| `light` | 无视系统设置，站点按浅色渲染 |
| `dark` | 无视系统设置，站点按深色渲染 |

---

## 工作原理

站点判断配色通常有两条互不相干的路径，脚本分别接管。

### 1. JS 层：接管 `matchMedia`

脚本以 `@run-at document-start` 运行，在页面任何脚本执行之前注入钩子（通过内联 `<script>` 注入页面上下文；被 CSP 拦截时退回直接挂载 `unsafeWindow`）。

对含 `prefers-color-scheme` 的查询返回伪造的 `MediaQueryList`：

- `matches` 按脚本模式计算；
- `media` 保持原始查询字符串；
- `onchange` / `addEventListener` / `removeEventListener` / `addListener` / `removeListener` 全部支持；
- 切换模式时同步派发 `change` 事件。

查询中的其它条件（宽度、方向等）不会被伪造：脚本把配色条件替换成恒真 / 恒假条件后，仍然交给浏览器真实求值，例如

```
(prefers-color-scheme: dark) and (min-width: 600px)
```

在强制深色时等价于

```
(min-width: 0px) and (min-width: 600px)
```

### 2. CSS 层：改写样式表

`@media` 条件无法被 JS 直接改值，因此脚本直接改写样式表本身：

- **同源样式表**：读取 `cssRules`，把媒体条件替换为恒真 `(min-width: 0px)` 或恒假 `(min-width: 1px) and (max-width: 0px)`；
- **跨域样式表**：`cssRules` 不可读时，用 `GM_xmlhttpRequest` 取回原文，重写条件并把 `url()` / `@import` 绝对化，再以 `<style>` 原位顶替原 `<link>`；
- **规则登记表**：原始条件按「样式表 + 规则路径」持久登记，而不是挂在 CSS 对象上 —— Chrome 的 CSSOM 包装对象会被重建，挂在对象上的属性在两次切换之间会丢失，导致无法还原；
- **动态样式**：`MutationObserver` 监听新增的 `<style>` / `<link>`，并捕获样式表 `load` 事件，SPA 后续注入的样式同样会被处理。

### 3. 状态层

模式通过 `GM_setValue` 按站点持久化，未设置时读取全局默认值，默认 `auto`。

### 存储键

| 键 | 含义 | 默认 |
| --- | --- | --- |
| `cmd:global-mode` | 全局默认模式 | `auto` |
| `cmd:site-mode:<hostname>` | 单站点覆盖模式 | 空（跟随全局） |
| `cmd:fab-visible` | 悬浮按钮是否显示 | `true` |

---

## 已验证行为

在 Chromium 中实测（测试时浏览器处于深色模式），依次切换四种状态：

| 状态 | `matchMedia` 结果 | `color-scheme` | 媒体条件 | 页面背景 |
| --- | --- | --- | --- | --- |
| 自动 | 深色 | 未干预 | 原始 `(prefers-color-scheme: dark)` | `rgb(16, 16, 16)` |
| 浅色 | 浅色 | `light` | 恒假条件 | `rgb(255, 255, 255)` |
| 深色 | 深色 | `dark` | 恒真条件 | `rgb(16, 16, 16)` |
| 自动 | 深色 | 未干预 | 原始条件已还原 | `rgb(16, 16, 16)` |

同时验证了切换时 `change` 事件正常派发、切回自动后样式表完全还原。

---

## 已知边界

- **Shadow DOM**：不处理自定义元素内部样式表中的媒体查询。
- **像素级探测**：站点若通过 Canvas 取色或 `getComputedStyle` 读取背景色来推断配色，无法拦截。
- **没有深色主题的站点**：强制深色只会翻转 `color-scheme`，不会凭空生成深色皮肤（这与 Dark Reader 一类「反色」方案不同）。
- **跨域样式表顶替**：依赖 `GM_xmlhttpRequest`（已声明 `@connect *`）；严格 CSP 环境下会退回为仅处理同源样式。
- **CSS-in-JS 动态改规则**：站点整体重写样式表内容时，规则路径可能位移，极少数情况下需要刷新页面恢复。

---

## 开发说明

- 纯原生 JavaScript，无构建步骤、无第三方依赖。
- 脚本头已声明权限：`GM_getValue`、`GM_setValue`、`GM_registerMenuCommand`、`GM_xmlhttpRequest`、`unsafeWindow`。
- 调试时将脚本内 `var DEBUG = false;` 改为 `true`，可在控制台查看接管日志。

## 许可

MIT
