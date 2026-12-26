# BilibiliCommentTree

按回复关系整理 bilibili 评论区楼中楼的 Tampermonkey 脚本：**树状排序、引导线与折叠**。

抽取自 [BewlyCat](https://github.com/keleus/BewlyCat) 扩展的原生评论区树状改造功能（`src/inject/index.ts` 评论树部分），以独立 userscript 形态运行，不依赖任何扩展框架。

## 功能

- **树状排列**：楼中楼按回复关系重排（父回复紧邻子回复），子回复按时间升序；主评论顺序跟随 B 站（默认热度）
- **SVG 引导线**：父头像到子头像的树状连线，随布局自动重算（图片加载、展开收起、窗口缩放）
- **折叠**：任意父级分支折叠/展开；平级评论之间可「收起后续同级」
- **三种展示模式**：线条-收起主评论 / 线条-不收起主评论 / 缩进-无收起功能
- **楼中楼加载方式** 可选「更多」或「分页」。登录后在「更多」模式下可按顺序分批补齐回复，每次最多加载 5 页
- **固定高度回复容器**：可把楼中楼放进固定高度（默认 480px）的滚动容器，引导线随内容滚动、无需逐帧重算，避免回复过多撑长页面（默认关闭，设置面板开启）
- **原生设置面板**：Tampermonkey 菜单打开右侧非模态面板，5 项配置即时生效；高度滑块拖动时实时预览，松手后保存，支持一键恢复默认
- **错误提示**：翻页、展开全部或深链未定位到评论时，顶部弹出可关闭的原生 toast，4 秒后自动消失
- **离页父评标注** 优先显示已获取的父评正文和头像。父评所在页尚未加载时显示占位
- **深链定位** 连续跳转到不同的 `#reply{rpid}` 链接时，按最新目标重新计算引导线
- **明暗主题**：颜色全部回退到 B 站原生 CSS 变量（`--bg1`/`--text2`/`--line_regular` 等），跟随页面明暗自动适配
- **现代平台原语**：设置面板与提示使用 `<dialog popover>` / `popover` 进入 top layer，带 `@starting-style` 进出场与 `prefers-reduced-motion` 适配

## 安装

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 5.5.1 或更新版本（按当前同步 GM API 与菜单入口核对）
2. 点击[安装最新版本](https://github.com/Mixlining/BilibiliCommentTree/releases/latest/download/bilibili-comment-tree.user.js)，Tampermonkey 会打开安装页
3. 访问任意带评论区的 bilibili 页面（视频页、专栏、动态等）即可生效

现代浮层以 **Chrome 150+ / Chromium 内核**为基线；更旧内核不保证设置面板与错误提示的 top layer 表现。

通过上面的 Release 链接安装后，脚本头包含 `@updateURL` / `@downloadURL`，油猴会按自身更新间隔检查并提示新版本。

本地开发时可直接导入 `pnpm build` 生成的 `dist/bilibili-comment-tree.user.js`。

## 使用

Tampermonkey 菜单只保留一个入口：**评论树设置…**。点击后右侧打开非模态设置面板，页面仍可操作：

| 设置项 | 说明 |
| --- | --- |
| 启用树状显示 | 功能总开关；关闭后保留现有配置 |
| 树状样式 | 线条-收起主评论 / 线条-不收起主评论 / 缩进-无收起功能 |
| 回复加载 | 更多（累计加载）/ 分页 |
| 固定高度容器 | 固定高度楼中楼滚动容器（默认关闭） |
| 容器高度 | 240–960px；拖动时实时预览，松手后保存 |
| 恢复默认 | 回到启用、线条-不收起主评论、累计加载、容器关闭、480px |

所有改动即时生效，并通过 `GM_setValue` 持久化、多标签页自动同步。

### 跳页与跨页回复

用页码下拉框跳转后，只显示选中的一页。「更多」模式可从这一页继续向下追加，也可点击「加载 5 页」或「加载全部」从最早缺失的页开始补齐。开启固定高度容器后，批量加载的指示器会保持在容器的可视区域内。

启用树状显示时，选页后脚本会在浏览器空闲时预取下一页和上一页。每个楼层最多缓存最近使用的 5 个完整单页，已展开的累计列表不受这个上限影响。

例如，直接跳到第 8 页时，只会尝试预取第 9 页和第 7 页。如果父评在从未加载的第 3 页，停在第 8 页会继续显示占位。查看第 3 页后再返回，就能用已缓存的父评信息补齐引用。

## 开发

```bash
pnpm install
pnpm dev        # 开发模式（vite-plugin-monkey 热重载，需在 Tampermonkey 中安装 dev 版脚本并允许访问文件网址）
pnpm build      # 构建产物 dist/bilibili-comment-tree.user.js
pnpm lint       # ESLint
pnpm typecheck  # tsc --noEmit
```

模块来源、自有设置层职责和验证边界见 [架构说明](docs/architecture.md)。上游变更与本地适配见 [BewlyCat v1.8.10 同步记录](docs/track-bewlycat-v1.8.10.md)。

## 与原 BewlyCat 扩展的差异

- 不移植 Bewly 主题配色层：样式直接回退 B 站原生变量，视觉与 B 站原生一致
- 不移植上游 902 行自定义下拉，分页继续使用原生 `<select>`；设置入口收敛为单一 GM 菜单 + 页内原生面板
- 折叠状态为会话内存级（`WeakMap`），刷新页面后重置（与原扩展行为一致）
- 不包含 IP 属地/性别图标/楼主标识等评论外观微调
- 排序行为保持原样（树状排列本身即排序），未新增排序选项
- 代码内部 DOM 标记（类名 `bewly-*`、属性 `data-bewly-*`、CSS 变量回退 `--bew-*`）沿用上游命名，均为纯内部标识符

## 风险说明

本脚本深度依赖 B 站评论 Lit Web Components 的内部结构（`bili-comment-thread-renderer`、`#expander-contents`、`getList`/`handleChangePage` 等生命周期与属性）。B 站前端改版可能导致功能失效，届时需跟随上游 BewlyCat 的适配更新。
