# BewlyCat 评论树同步记录 · `07bbead8` → `ce1e2e93`

2026-12-31，BilibiliCommentTree 从 `v0.2.8`（`673fffb`）更新到 `v0.2.9`。核对本地 BewlyCat `main` 的 81 个提交、148 个变动文件，移植 7 个评论树修复及 1 个相关样式改动。

| 基线 | 上游提交 |
| --- | --- |
| [上次同步](track-bewlycat-v1.8.10.md) | `07bbead86abbda398ed7ca2cbc649323e0e25515` |
| **本次终点及下次起点** | **`ce1e2e9316aa09ec029c288263daef5065eacb85`**（`v1.8.10-82-gce1e2e93`） |

## 同步内容

| 上游提交 | 用户可见行为 | 对应文件 |
| --- | --- | --- |
| `a295b645` | 普通回复排在原生折叠区和加载指示器之前。折叠区节点被替换后重新监听尺寸变化，避免引导线穿过折叠区。 | `src/core/constants.ts`、`tree.ts`、`src/shared/treeGeometry.ts` |
| `81a54ef1`、`14afab7a` | 预取时请求折叠信息。跳页恢复目标页，累计加载保留同一折叠区的交互状态。切换登录身份后不再复用旧身份的完整单页。 | `src/core/dom.ts`、`pageCache.ts`、`pagination.ts`、`src/shared/treeGeometry.ts` |
| `af3c42cb`、`4e42a604`、`25a4387a` | 同一回复组件依次请求列表。原生收起、切换楼层或更新选页后，迟到结果不能覆盖当前内容。首次展开失败保留预览和重试入口。 | `src/core/pagination.ts`、`constants.ts` |
| `dd62a681` | 请求期间的本地点赞会同步到回滚快照，单独的点赞更新无法让失败的翻页被判为成功。 | `src/core/pagination.ts` |
| `ce1e2e93` | 批量加载时在 `#expander-contents` 上使用 `isolation: isolate`，将遮罩层级限制在回复区内。 | `src/core/constants.ts` |

## 布局与缓存边界

- 原生 `#fold` 由 B 站管理，树上的 `＋/－` 只控制脚本自己的分支和同级折叠。只有回复节点都在同一个连续的 Lit 列表区块内时才移动整组节点。遇到折叠区、其他区块边界或未知节点时只用 CSS `order` 排列。
- 完整单页按楼层、每页条数和用户身份分组。优先使用组件提供的 `mid`、`uid` 或 `id`。未登录归入 `guest`，已登录但缺少标识时统一归入 `auth`。每组最多 5 页，最多 64 组。跨页父评关系仍按楼层共享。
- 预取携带 `enable_fold=1`。有 `fold` 属性的组件只有在目标页折叠信息已知时才直接恢复缓存，已确认没有折叠区也算已知。脱离原请求的缓存不会保留悬空的加载状态。
- 关闭树状显示后仍可选页和复用已访问的单页，停用相邻页预取。原生分页和累计加载都使用同一组件的请求队列。

## 脚本适配

保留同步 GM 存储、5 项设置、原生 `<select>`、高度预览、现有错误提示以及[同级折叠恢复逻辑](track-bewlycat-v1.8.5.md#三上游回归警告)。没有移植扩展的过滤、输入框、玻璃风格或宽屏布局。

原站未抛错且列表未更新时静默回滚。当前操作明确抛错时仍由 `src/ui/status.ts` 提示。脚本接管已展开的分页时，在首次选页前保存当前页。请求被取代后，旧操作不能回滚新内容、触发提示或调整滚动位置。

批量加载在追加和最终合并前核对楼层及账号。组件断开再挂载后，用户可以重新发起批量加载。账号变化且目标页码相同时也会重新请求。加载模式和身份同时变化时，旧身份的列表不能作为新身份的预览或回滚快照。

## 验证

- 通过 `pnpm lint`、`pnpm typecheck`、`pnpm build`、`node --check dist/bilibili-comment-tree.user.js` 和 `git diff --check`。
- 对构建产物进行 64 组 Node 内存检查，覆盖脚本头和菜单、连续与跨区块布局、折叠区替换、缓存淘汰、预取取消、登录身份切换、加载与点赞并发、收起后的迟到响应、失败回滚和重试。逐项移除 12 处本地保护后，均可复现对应回归。
- 请求、组件状态和布局读数采用受控输入。尚未在真实 B 站页面验证引导线位置、滚动与遮罩层叠。

## 下次同步

在 BewlyCat 仓库先检查完整变更列表，再按路径核对原生评论树逻辑。

```sh
git diff --name-status ce1e2e93..HEAD
git log --oneline ce1e2e93..HEAD -- src/inject src/utils/commentReplyPageCache.ts src/utils/commentReplyTree.ts src/utils/lazyLoad.ts src/styles/commentReplyTree.scss src/styles/adaptedStyles/common/comments.scss src/styles/adaptedStyles/shadowDom/comments.scss src/logic/storage.ts src/components/Settings/BilibiliFeaturesEnhancement/Comments
```
