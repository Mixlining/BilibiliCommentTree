# BewlyCat 评论树同步追踪 · v1.8.5 → v1.8.10

2026-12-26 从本地 BewlyCat 仓库核对原生评论树的增量，按功能移植到 BilibiliCommentTree `main`。本轮保留脚本版本 `0.2.7` 和现有五项设置。

| 项目 | 取值 |
| --- | --- |
| [上次同步基线](track-bewlycat-v1.8.5.md) | `63682e51f2b42baf7883b0112a5c01ad63962f8f` |
| **本次核对终点 / 下次同步基线** | **`07bbead86abbda398ed7ca2cbc649323e0e25515`**（`v1.8.10-1-g07bbead8`） |
| 上游增量 | 228 个提交，623 个文件有变更 |
| 脚本同步前的提交 | `6670a0c` |

## 已同步的行为

| 上游提交 | 脚本中的变化 | 主要文件 |
| --- | --- | --- |
| `689c5184` | 批量加载只显示一层遮罩。固定高度容器内的加载提示跟随可视区域，关闭容器时清除滚动偏移。先释放加载占位高度，再计算引导线与吸底栏。窄屏下分页与展开栏可换行。 | `src/core/constants.ts`、`container.ts`、`tree.ts`、`pagination.ts` |
| `fec3fc95` | 选页后空闲预取相邻页，限制完整单页缓存。按楼层共享父评关系，用户翻页和批量加载优先。 | `src/core/pageCache.ts`、`pagination.ts`、`tree.ts`、`constants.ts`、`src/patch.ts` |
| `f05ff456` | 直接跳页时先保留已加载的相邻页，再释放旧的累计列表。读取命中的缓存时更新使用顺序。给分页栏的键盘焦点环预留空间。 | `src/core/pageCache.ts`、`pagination.ts`、`tree.ts`、`constants.ts` |
| `53189854` | 合并同一楼层同一帧的组件更新。同步重绘后跳过已排队的重复更新。连续切换 `#reply` 时清除旧目标的定时器。 | `src/patch.ts`、`src/core/tree.ts` |
| `ce7b12d8` | 批量加载指示器的颜色回退到 B 站 `--brand_blue`。保留本地减少动画设置下的 2.4 秒周期。 | `src/core/constants.ts`、`src/styles/localUi.scss`（沿用） |

## 缓存边界

- **完整单页** 按楼层身份和每页条数区分。每组最多保留最近使用的 5 页，最多保留 64 组。淘汰一组时取消它的预取。浏览器支持时使用 `requestIdleCallback`，否则用可取消的定时器。
- **累计列表** 保存用户主动加载的页，可以超过 5 页。登录后在「更多」模式点击批量加载，每次从最早缺失页开始补至多 5 页。选页成功才清理之前的累计页，失败时恢复原页。
- **父评关系** 按 `oid|type|root` 共享，最近使用的 64 个楼层可在组件重建后复用。完整单页被淘汰时，已记录的父子关系、作者、头像和正文仍可用于离页引用。

相邻页预取由脚本的页码下拉框触发，B 站原生页码按钮沿用原有请求流程。选到第 8 页后，后台依次尝试第 9、7 页，跳过已缓存或越界的页。切换目标页、组件断开、页面隐藏或树状显示关闭后，过期结果不会用于刷新父评。没有访问或预取到第 3 页时，该页的父评可能持续显示占位。

## 本地适配与排除项

- 保留原生 `<select>`、夜间分页文字、容器高度预览、同步 GM 存储和错误提示。连续深链仍在最后一次定位检查时提示目标缺失。
- 点赞更新时让渲染列表和累计列表继续引用同一个数组。否则单页缓存会把累计内容误当成当前页，重新选页或切回「分页」时会显示多页。
- 「收起后续同级」仍使用完整同级列表计算恢复控件。上游按可见节点筛选的逻辑可能让只剩一个可见节点的分支失去 `+` 控件，详见[上次的回归记录](track-bewlycat-v1.8.5.md#三上游回归警告)。
- 排除 `23695252` 的本地规则过滤、AI 过滤、扩展主题和全站加载动画替换、图片查看器、宽屏及 Vue 动态页。几何算法和评论树 SCSS 的纯格式差异沿用本地风格。

## 验证

`pnpm lint`、`pnpm typecheck`、`pnpm build`、`git diff --check` 和 `node --check dist/bilibili-comment-tree.user.js` 均通过。

构建产物通过了 Node 内存检查，覆盖脚本权限与单一菜单、相邻页请求顺序、取消与过期响应、缓存淘汰、跳页失败回滚、批量补页、点赞后切页、同级折叠恢复、重绘合并、连续深链和容器滚动偏移。请求、计时器及布局读数使用受控输入。

尚未在真实 B 站页面验证。浏览器回归时重点观察窄屏焦点环是否完整、滚动后遮罩是否居中、吸底栏是否只在遮挡回复时铺底，以及快速跳页后的阅读位置和引导线。

## 下次核对

在 BewlyCat 仓库中先查完整变更列表，再按路径缩小范围，留意注入逻辑是否拆分。

```sh
git diff --name-status 07bbead8..HEAD
git log --oneline 07bbead8..HEAD -- src/inject src/utils/commentReplyPageCache.ts src/utils/commentReplyTree.ts src/utils/lazyLoad.ts src/styles/commentReplyTree.scss src/styles/adaptedStyles/common/comments.scss src/styles/adaptedStyles/shadowDom/comments.scss src/logic/storage.ts src/components/Settings/BilibiliFeaturesEnhancement/Comments
```
