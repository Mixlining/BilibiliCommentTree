import COMMENT_REPLY_TREE_GUIDES_CSS from '../styles/commentReplyTree.scss?inline'
import LOCAL_UI_CSS from '../styles/localUi.scss?inline'

export const SCRIPT_NAME = 'BilibiliCommentTree'

// 组件补丁标记，避免重复 patch 同一个原型
export const COMMENT_COMPONENT_PATCHED = Symbol('bewly-comment-component-patched')
export const COMMENT_REPLY_PAGINATION_PATCHED = Symbol('bewly-comment-reply-pagination-patched')
export const COMMENT_REPLIES_DISCONNECT_PATCHED = Symbol('bewly-comment-replies-disconnect-patched')

export const pendingCommentEnhancements = new WeakSet<object>()
export const commentRepliesRenderers = new Set<any>()
export const commentReplyTreeStates = new WeakMap<object, CommentReplyTreeState>()
export const commentReplyTreeEpochs = new WeakMap<object, number>()
export const commentReplyPaginationStates = new WeakMap<object, CommentReplyPaginationState>()
export const commentReplyPaginationModeStates = new WeakMap<object, boolean>()
export const pendingCommentReplyTreeLayoutUpdates = new WeakSet<object>()

export const MAX_COMMENT_REPLY_TREE_DEPTH = 10
export const MIN_COMMENT_REPLY_TREE_CONTENT_WIDTH = 150
export const COMPACT_COMMENT_REPLY_TREE_CONTAINER_WIDTH = 640
export const DEFAULT_COMMENT_REPLY_TREE_INDENT_STEP = 32
export const COMPACT_COMMENT_REPLY_TREE_INDENT_STEP = 24
export const COMMENT_REPLY_TREE_MIN_GUIDE_GAP = 4
export const COMMENT_REPLY_TREE_FALLBACK_AVATAR_RADIUS = 12
export const COMMENT_REPLY_TREE_INDENT_STEP = 'var(--bew-comment-reply-indent-step, var(--bew-space-8, 32px))'
export const COMMENT_REPLY_TREE_GUIDES_ID = 'bewly-comment-reply-tree-guides'
export const COMMENT_REPLY_EXPAND_ALL_ID = 'bewly-comment-expand-all-replies'
export const COMMENT_REPLY_PAGE_SELECT_ID = 'bewly-comment-reply-page-select'
export const COMMENT_REPLY_PAGE_HEAD_ID = 'bewly-comment-reply-page-head'
export const COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE = 'data-bewly-comment-expand-all-loading'
// B 站分页项使用从 0 开始的 idx；-1 已被原生用于省略号，-2 留给我们的
// 「展开全部」动作，避免把它误当成真实页码。
export const COMMENT_REPLY_EXPAND_ALL_IDX = -2
// 「展开全部」每次最多顺序加载的回复页数，后续点击继续补齐。
export const COMMENT_REPLY_BATCH_PAGE_LIMIT = 5
export const COMMENT_REPLY_TREE_ROOT_KEY = 'thread-root'
export const COMMENT_REPLY_CONTAINER_ATTRIBUTE = 'data-bewly-comment-reply-container'
export const COMMENT_REPLY_FOOTER_STUCK_ATTRIBUTE = 'data-bewly-comment-reply-footer-stuck'
export const COMMENT_REPLY_CONTAINER_HEIGHT_VAR = '--bew-comment-reply-container-height'
export const COMMENT_REPLY_SCROLL_TOP_VAR = '--bew-comment-reply-scroll-top'
// 设置面板拖动高度时使用的文档级预览变量；未设置时完全沿用上游高度。
export const COMMENT_REPLY_CONTAINER_PREVIEW_HEIGHT_VAR = '--bew-comment-reply-container-preview-height'
export const COMMENT_REPLY_TREE_CONTAINER_MIN_HEIGHT = 240
export const COMMENT_REPLY_TREE_CONTAINER_MAX_HEIGHT = 960
export const COMMENT_REPLY_TREE_CONTAINER_DEFAULT_HEIGHT = 480
export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

// 文案硬编码中文（来源：BewlyCat src/_locales/cmn-CN.yml）
export const LOADING_TEXT = '加载中…'
export const LOAD_MORE_TEXT = '加载更多'
export const EXPAND_ALL_TEXT = '加载全部'
export const ALL_PAGES_TEXT = '全部'
export const SELECT_REPLY_PAGE_TEXT = '选择回复页码'

export function buildPaginationPageNumberText(page: number): string {
  return `第${page}页`
}

export function buildPaginationPageTotalText(totalPage: number): string {
  return `，共 ${totalPage} 页`
}

const BRANCH_COLLAPSE_LABEL = '收起此评论及回复'
const BRANCH_EXPAND_LABEL = '展开此评论及回复'
const TAIL_COLLAPSE_LABEL = '收起后续同级评论'
const TAIL_EXPAND_LABEL = '展开后续同级评论'
export const OFFPAGE_REPLY_WORD = '回复'
export const OFFPAGE_BADGE_TEXT = '不在本页'
export const MISSING_PARENT_LABEL = '评论不在本页或已丢失'
export const COMMENT_REPLY_OFFPAGE_PARENT_SNIPPET_MAX = 96

export function getCommentReplyBranchLabel(collapsed: boolean): string {
  return collapsed ? BRANCH_EXPAND_LABEL : BRANCH_COLLAPSE_LABEL
}

export function getCommentReplyTailLabel(collapsed: boolean): string {
  return collapsed ? TAIL_EXPAND_LABEL : TAIL_COLLAPSE_LABEL
}

export function buildOffpageParentTitle(authorName: string): string {
  return `回复 @${authorName} · 不在本页`
}

/** 楼中楼已见过的回复关系（跨分页保留，用于父节点不在当前页时回溯挂载） */
export interface CommentReplyTreeCachedMeta {
  authorName: string | null
  /** 头像地址，供离页父评占位显示真实头像 */
  avatarUrl: string | null
  ctime: number | null
  /** 纯文本正文（已去掉「回复 @」前缀），用于离页父评引用 */
  messageText: string | null
  parentRpid: string | null
  rootRpid: string | null
}

export interface CommentReplyTreeState {
  metaIdentity?: string
  collapsedNodeKeys: Set<string>
  /** 收起某条评论之后的全部同级评论（及子树） */
  collapsedTailKeys: Set<string>
  /**
   * 按 rpid 缓存回复的 parent/root 等关系。
   * 翻页后用缓存补齐缺失的父评论占位层级。
   */
  replyMetaByRpid: Map<string, CommentReplyTreeCachedMeta>
  enabled: boolean
  nextOriginalOrder: number
  originalOrderByRenderer: WeakMap<HTMLElement, number>
  observedTargets?: Set<HTMLElement>
  resizeObserver?: ResizeObserver
  observedReplyContainer?: HTMLElement
  replyContainerMutationObserver?: MutationObserver
  replyContainerScrollAbort?: AbortController
  imageLoadAbort?: AbortController
  imageLoadListeners?: WeakSet<HTMLImageElement>
  layoutUpdateRaf?: number
  /** 锚点未就绪时的重试次数，防止无限 rAF */
  layoutRetryCount?: number
}

export interface CommentReplyTreeNode {
  authorName: string | null
  renderer: HTMLElement
  rpid: string | null
  parentRpid: string | null
  rootRpid: string | null
  ctime: number | null
  originalOrder: number
  children: CommentReplyTreeNode[]
  /**
   * 直接 parent 是否在当前页 DOM。
   * 缺失的父评论由独立占位节点表达层级。
   */
  directParentVisible: boolean
  /** 直接父回复作者（当前页或跨页缓存） */
  directParentAuthorName: string | null
  /** 直接父回复正文摘要（跨页缓存） */
  directParentMessageText: string | null
}

export interface CommentReplyPaginationState {
  identity: string
  userScope: string
  pages: Map<number, any[]>
  pageFolds?: Map<number, any>
  currentPage: number
  mergedList?: any[]
  mergedFold?: any
  collapsedList?: any[]
  suppressInvalidatedResultRestore?: boolean
  pending?: {
    page: number
    beforeList: any[]
    beforeFold?: any
    layoutReservation?: CommentReplyLayoutReservation
  }
  loading?: Promise<any>
  expandAllLoading?: Promise<void>
  allRepliesExpanded?: boolean
  /** 直接选页只显示目标页；之后的「加载更多」从该页继续追加。 */
  pageJump?: { previousPage: number, allRepliesExpanded?: boolean }
  /**
   * 从已渲染回复组件捕获的用户交互状态。楼中楼接口可能返回点赞前的
   * 缓存数据，后续分页合并时需要以本地刚完成的操作为准。
   */
  interactionByRpid?: Map<string, CommentReplyInteractionState>
  /** 批量加载期间固定树缩进，避免每个用户信息更新都横向重排。 */
  frozenTreeIndentStep?: number
  expandAllLayoutKey?: string
}

export interface CommentReplyInteractionState {
  action?: number
  like?: number
}

/** 平级评论之间的「收起后续」控件 */
export interface CommentReplyTreeTailCollapse {
  collapsed: boolean
  hiddenCount: number
  key: string
  x: number
  y: number
}

export interface CommentReplyLayoutReservation {
  appliedMinHeight: string
  anchorHost: HTMLElement
  container: HTMLElement
  previousMinHeight: string
  previousOverflowAnchor: string
}

export const COMMENT_SHADOW_STYLE_PATCHES: Record<string, { id: string, css: string }> = {
  'bili-comment-thread-renderer': {
    id: 'bewly-comment-thread-style',
    css: `
      :host {
        position: relative;
      }

      :is(#comment, bili-comment-renderer)[data-bewly-comment-reply-collapsed] {
        box-sizing: border-box;
        height: var(--bew-space-6, 24px) !important;
        min-height: var(--bew-space-6, 24px) !important;
        overflow: hidden !important;
        visibility: hidden !important;
      }

      ${COMMENT_REPLY_TREE_GUIDES_CSS}
    `,
  },
  'bili-comment-replies-renderer': {
    id: 'bewly-comment-replies-style',
    css: `
      #spinner {
        z-index: 10;
        background: var(--bew-comment-replies-mask-bg, rgba(var(--bg1_rgb), 0.85)) !important;
      }

      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}]) #spinner {
        top: var(${COMMENT_REPLY_SCROLL_TOP_VAR}, 0px);
        bottom: auto;
        height: 100%;
      }

      /*
       * --bew-text-* 仅 BewlyCat 宿主提供；本脚本必须回退到 B 站原生变量，
       * 否则声明在计算值阶段失效，文本会继承宿主的黑色。
       */
      #pagination {
        flex-wrap: wrap;
        row-gap: var(--bew-space-1, 4px);
        color: var(--bew-text-2, var(--text2, #61666d)) !important;
      }

      #pagination-head:has(+ #${COMMENT_REPLY_PAGE_HEAD_ID}) {
        display: none !important;
      }

      #${COMMENT_REPLY_PAGE_HEAD_ID} {
        display: inline-flex;
        align-items: center;
        white-space: nowrap;
      }

      #${COMMENT_REPLY_PAGE_SELECT_ID} {
        min-width: var(--bew-space-6, 24px);
        min-height: var(--bew-space-6, 24px);
        padding: 0 var(--bew-space-1, 4px);
        border: 0;
        border-radius: var(--bew-radius-sm, 4px);
        background: transparent;
        color: var(--bew-text-2, var(--text2, #61666d));
        font: inherit;
        cursor: pointer;
        vertical-align: baseline;
      }

      #${COMMENT_REPLY_PAGE_SELECT_ID}:is(:hover, :active):not(:disabled) {
        color: var(--bew-theme-color, #00aeec);
        background: var(--bew-fill-1, var(--graph_bg_thin, #f1f2f3));
      }

      #${COMMENT_REPLY_PAGE_SELECT_ID}:focus-visible {
        outline: var(--bew-space-0-5, 2px) solid var(--bew-theme-color, #00aeec);
        outline-offset: var(--bew-space-0-5, 2px);
      }

      #${COMMENT_REPLY_PAGE_SELECT_ID}:disabled {
        opacity: 0.6;
        cursor: wait;
      }

      #${COMMENT_REPLY_PAGE_SELECT_ID} option {
        background: var(--bew-bg, var(--bg1, #fff));
        color: var(--bew-text-1, var(--text1, #18191c));
      }

      #view-more:has(> #${COMMENT_REPLY_EXPAND_ALL_ID}) {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        row-gap: var(--bew-space-1, 4px);
        width: 100%;
        box-sizing: border-box;
      }

      /* 展开后的按钮属于 Lit 分页列表，用 CSS 排列，不移动其 DOM 节点。 */
      #pagination:has(#pagination-body > [data-idx="${COMMENT_REPLY_EXPAND_ALL_IDX}"]) {
        width: 100%;
        box-sizing: border-box;
      }

      #pagination:has(#pagination-body > [data-idx="${COMMENT_REPLY_EXPAND_ALL_IDX}"]) #pagination-body {
        display: contents;
      }

      #pagination:has(#pagination-body > [data-idx="${COMMENT_REPLY_EXPAND_ALL_IDX}"]) #pagination-foot {
        order: 1;
      }

      #pagination #pagination-body > [data-idx="${COMMENT_REPLY_EXPAND_ALL_IDX}"] {
        order: 2;
        flex-shrink: 0;
        margin-inline-start: var(--bew-space-6, 24px);
        margin-inline-end: 0;
      }

      #${COMMENT_REPLY_EXPAND_ALL_ID} {
        flex-shrink: 0;
        min-height: var(--bew-space-6, 24px);
        margin-inline-start: var(--bew-space-6, 24px);
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--bew-text-3, var(--text3, #9499a0));
        font: inherit;
        line-height: inherit;
        cursor: pointer;
        white-space: nowrap;
      }

      #${COMMENT_REPLY_EXPAND_ALL_ID}:active:not(:disabled) {
        transform: scale(0.98);
      }

      #${COMMENT_REPLY_EXPAND_ALL_ID}:focus-visible {
        outline: 2px solid var(--bew-theme-color, #00aeec);
        outline-offset: 2px;
        border-radius: var(--bew-radius-sm, 4px);
      }

      #${COMMENT_REPLY_EXPAND_ALL_ID}:disabled {
        color: var(--bew-text-3, var(--text3, #9499a0));
        cursor: wait;
      }

      :host([${COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE}]) {
        cursor: wait;
      }

      /* 批量加载期间只显示一层遮罩，避免与原生 #spinner 叠加。 */
      :host([${COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE}]) #spinner {
        display: none !important;
      }

      :host([${COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE}]) #expander-contents {
        position: relative;
        min-height: var(--bew-space-10, 40px);
        isolation: isolate;
      }

      :host([${COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE}]) #expander-contents::before {
        content: '';
        position: absolute;
        inset: 0;
        z-index: 2147483646;
        background: var(--bew-comment-replies-mask-bg, rgba(var(--bg1_rgb), 0.85));
        pointer-events: auto;
      }

      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}][${COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE}]) #expander-contents::before {
        top: var(${COMMENT_REPLY_SCROLL_TOP_VAR}, 0px);
        bottom: auto;
        height: 100%;
      }

      :host([${COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE}]) #expander-contents::after {
        content: '';
        position: sticky;
        bottom: var(--bew-space-6, 24px);
        z-index: 2147483647;
        order: 2147483647;
        flex-shrink: 0;
        align-self: center;
        width: var(--bew-space-6, 24px);
        height: var(--bew-space-6, 24px);
        margin-top: calc(var(--bew-space-6, 24px) * -1);
        box-sizing: border-box;
        border: 2px solid color-mix(in srgb, var(--bew-comment-spinner-color, var(--brand_blue, currentColor)) 25%, transparent);
        border-top-color: var(--bew-comment-spinner-color, var(--brand_blue, currentColor));
        border-radius: 50%;
        animation: bewly-comment-expand-all-spin 0.8s linear infinite;
        pointer-events: none;
      }

      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}][${COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE}]) #expander-contents::after {
        position: absolute;
        top: calc(var(${COMMENT_REPLY_SCROLL_TOP_VAR}, 0px) + 50%);
        left: 50%;
        bottom: auto;
        margin: calc(var(--bew-space-6, 24px) / -2) 0 0 calc(var(--bew-space-6, 24px) / -2);
      }

      @keyframes bewly-comment-expand-all-spin {
        to {
          transform: rotate(360deg);
        }
      }

      :host([data-bewly-comment-reply-tree]) {
        --bew-comment-reply-branch-radius: var(--bew-radius-lg, 12px);
        --bew-comment-reply-indent-step: var(--bew-space-8, 32px);
      }

      :host([data-bewly-comment-reply-tree]) #expander-contents {
        position: relative;
        /*
         * 树序优先连同 repeat 边界注释整段写入 DOM（见 setCommentReplyRendererOrder）；
         * flex order 作为兜底，在识别不到边界时仍保持正确的视觉顺序。
         */
        display: flex;
        flex-direction: column;
        align-items: stretch;
      }

      :host([data-bewly-comment-reply-tree]) #expander-contents > :is(bili-comment-reply-renderer, bili-comment-renderer, .bewly-comment-missing-parent)[data-bewly-comment-reply-depth] {
        box-sizing: border-box;
        display: block;
        padding-inline-start: var(--bew-comment-reply-indent, 0px);
        width: 100%;
        order: var(--bew-comment-reply-order, 0);
      }

      /*
       * B 站原生楼中楼折叠区 #fold 与加载指示器 #spinner 等非回复直系子块
       * 不能以默认 order: 0 插在 order: 0 与 order: 1 的回复之间，否则树线会穿过它们。
       * 其他未知非回复直系子节点（含未来原生区块或第三方脚本插入节点）用 :where() 降权兜底排在回复树之后，
       * 不覆盖其样式且不使用 !important，避免过度侵入。
       */
      :host([data-bewly-comment-reply-tree]) #expander-contents > :where(:not(bili-comment-reply-renderer, bili-comment-renderer, .bewly-comment-missing-parent, #fold, #spinner, #expander-footer, #${COMMENT_REPLY_TREE_GUIDES_ID})) {
        order: 2147483644;
      }

      :host([data-bewly-comment-reply-tree]) #expander-contents > #fold {
        order: 2147483645;
      }

      :host([data-bewly-comment-reply-tree]) #expander-contents > #spinner {
        order: 2147483646;
      }

      :host([data-bewly-comment-reply-tree]) #expander-contents > #expander-footer {
        order: 2147483647;
      }

      :host([data-bewly-comment-reply-tree]) #expander-contents > :is(bili-comment-reply-renderer, bili-comment-renderer, .bewly-comment-missing-parent)[data-bewly-comment-reply-hidden] {
        display: none !important;
      }

      :host([data-bewly-comment-reply-tree]) #expander-contents > :is(bili-comment-reply-renderer, bili-comment-renderer, .bewly-comment-missing-parent)[data-bewly-comment-reply-collapsed] {
        box-sizing: border-box;
        height: var(--bew-space-6, 24px) !important;
        min-height: var(--bew-space-6, 24px) !important;
        overflow: hidden !important;
        visibility: hidden !important;
      }

      /*
       * 展开后的回复树放进固定高度容器，超出时只在容器内滚动，
       * 避免回复很多（尤其「展开全部」）时把整层评论和页面撑得过长。
       */
      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}]) #expander-contents {
        max-height: var(${COMMENT_REPLY_CONTAINER_PREVIEW_HEIGHT_VAR}, var(${COMMENT_REPLY_CONTAINER_HEIGHT_VAR}, 480px));
        overflow-y: auto;
        overflow-x: hidden;
        /*
         * 容器嵌在页面正文流中，不能使用 overscroll-behavior: contain：
         * Chrome 会对未溢出的滚动容器同样生效，指针停在回复区时滚轮会被吞掉；
         * 溢出时滚到边界也无法继续滚动页面。保留默认滚动链。
         */
        /* 滚动条出现/消失都不改变可用宽度，避免缩进与线条被反复重算 */
        scrollbar-gutter: stable;
        /*
         * 吸底收起栏的 z-index 只在容器内比较。B 站吸底评论框（fixed, z-index: 1）
         * 在 DOM 中位于楼层之前，同级比较时会被收起栏/「共 x 条回复」盖住。
         */
        isolation: isolate;
      }

      /* 原生「收起回复」在回复列表末尾；滚动时钉在容器底边保持可达 */
      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}]) #expander-contents > #expander-footer {
        position: sticky;
        bottom: 0;
        z-index: 1;
        box-sizing: border-box;
        /* 给原生页码选择器的焦点环留出空间，避免被滚动容器裁切。 */
        padding-block: calc(var(--bew-space-1, 4px) + var(--bew-space-0-5, 2px));
        transition: background-color var(--bew-duration-fast, 150ms) var(--bew-ease-standard, ease);
      }

      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}]) #expander-contents > #expander-footer:has(#pagination),
      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}][${COMMENT_REPLY_FOOTER_STUCK_ATTRIBUTE}]) #expander-contents > #expander-footer {
        padding-inline: var(--bew-space-2, 8px);
      }

      /*
       * 仅在容器溢出且未滚到底部（底栏压在下方回复上）时铺底防叠字，
       * 避免未展开的「共 x 条回复」出现实色横条。
       */
      :host([${COMMENT_REPLY_CONTAINER_ATTRIBUTE}][${COMMENT_REPLY_FOOTER_STUCK_ATTRIBUTE}]) #expander-contents > #expander-footer {
        /* 只依赖 B 站原生背景变量，明暗主题自动适配 */
        background: var(--bg1, #fff);
      }

      .bewly-comment-missing-parent__body {
        display: flex;
        align-items: flex-start;
        gap: var(--bew-space-2, 8px);
        padding-block: var(--bew-space-3, 12px);
        color: var(--bew-text-2, var(--text2, #61666d));
        font-size: var(--bew-font-size-caption, 12px);
        line-height: var(--bew-line-height-caption, 16px);
        overflow-wrap: anywhere;
      }

      .bewly-comment-missing-parent__avatar {
        display: grid;
        place-items: center;
        flex: 0 0 var(--bew-space-6, 24px);
        height: var(--bew-space-6, 24px);
        border-radius: var(--bew-radius-full, 50%);
        background: var(--bew-fill-2, var(--bg2, #f1f2f3));
        overflow: hidden;
      }

      .bewly-comment-missing-parent__avatar img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }

      .bewly-comment-missing-parent[data-cached] .bewly-comment-missing-parent__body {
        color: var(--bew-text-1, var(--text1, #18191c));
        font-size: var(--bew-font-size-body, 15px);
        line-height: var(--bew-line-height-body, 24px);
      }

      ${COMMENT_REPLY_TREE_GUIDES_CSS}
      ${LOCAL_UI_CSS}
    `,
  },
}

export const COMMENT_REPLY_OFFPAGE_PARENT_ID = 'bewly-reply-offpage-parent'
export const COMMENT_REPLY_OFFPAGE_PARENT_STYLE_ID = 'bewly-reply-offpage-parent-style'
export const COMMENT_REPLY_OFFPAGE_PARENT_CSS = `
  #${COMMENT_REPLY_OFFPAGE_PARENT_ID} {
    display: block;
    box-sizing: border-box;
    margin: 0 0 var(--bew-space-2, 8px);
    padding: 0;
    border: none;
    background: transparent;
    font-size: var(--bew-font-size-caption, 12px);
    line-height: var(--bew-line-height-caption, 16px);
    color: var(--bew-text-3, var(--text3, #9499a0));
  }

  #${COMMENT_REPLY_OFFPAGE_PARENT_ID} .bewly-reply-offpage-parent__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--bew-space-1, 4px) var(--bew-space-2, 8px);
    margin: 0;
    font-weight: var(--bew-font-weight-regular, 400);
    color: var(--bew-text-3, var(--text3, #9499a0));
  }

  #${COMMENT_REPLY_OFFPAGE_PARENT_ID} .bewly-reply-offpage-parent__reply-word {
    flex: 0 0 auto;
  }

  #${COMMENT_REPLY_OFFPAGE_PARENT_ID} .bewly-reply-offpage-parent__at {
    flex: 0 1 auto;
    color: var(--bew-theme-color, #00a1d6);
    font-weight: var(--bew-font-weight-medium, 500);
    word-break: break-all;
  }

  #${COMMENT_REPLY_OFFPAGE_PARENT_ID} .bewly-reply-offpage-parent__badge {
    flex: 0 0 auto;
    padding: 0 var(--bew-space-1, 4px);
    border-radius: var(--bew-badge-radius, 9999px);
    border: 1px solid var(--bew-text-3, var(--text3, #9499a0));
    background: transparent;
    font-size: 11px;
    line-height: 16px;
    font-weight: var(--bew-font-weight-regular, 400);
    color: var(--bew-text-3, var(--text3, #9499a0));
  }

  /* 有正文缓存：仅文字下方浅色虚线，不拉满整行 */
  #${COMMENT_REPLY_OFFPAGE_PARENT_ID} .bewly-reply-offpage-parent__quote {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    margin: var(--bew-space-1, 4px) 0 0;
    padding: 0;
    border: none;
    background: transparent;
    overflow: hidden;
    font-weight: var(--bew-font-weight-regular, 400);
    color: var(--bew-text-3, var(--text3, #9499a0));
    word-break: break-word;
    text-decoration: underline;
    text-decoration-style: dashed;
    text-decoration-thickness: 1px;
    text-underline-offset: 3px;
    text-decoration-color: color-mix(in srgb, var(--bew-text-3, #9499a0) 45%, transparent);
  }

  #${COMMENT_REPLY_OFFPAGE_PARENT_ID}[data-mode="compact"] .bewly-reply-offpage-parent__quote {
    display: none;
  }
`

/**
 * 线条模式下，有父级引导线的回复会隐藏正文前的「回复 @xxx :」
 * 实际 DOM：
 * <p id="contents">
 *   <span>回复 </span>
 *   <a data-type="mention">@用户</a>
 *   <span> : 正文...</span>
 * </p>
 */
export const REPLY_AT_PREFIX_WORD = /^(?:回复|回覆|Reply(?:\s+to)?)\s*$/i
export const REPLY_AT_PREFIX_SINGLE = /^(?:回复|回覆|Reply(?:\s+to)?)\s*[^\s:：]+\s*[:：]\s*/i
export const REPLY_AT_COLON_PREFIX = /^\s*[:：]\s*/
