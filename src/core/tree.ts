import type { CommentReplyAvatarAnchor, CommentReplyTreeBranch } from '../shared/treeGeometry'
import type { CommentReplyTreeCachedMeta, CommentReplyTreeNode, CommentReplyTreeState, CommentReplyTreeTailCollapse } from './constants'
import { getCommentReplyTreeMode, isCommentReplyContainerEnabled, isCommentReplyLoadMoreEnabled } from '../settings'
import {
  formatCommentReplyGuideCoordinate,
  getCommentReplyBranchPath,
  getCommentReplyBranchToggleY,
} from '../shared/treeGeometry'
import { notifyCommentReplyDeepLinkMiss } from '../ui/deep-link-status'
import {
  COMMENT_REPLY_CONTAINER_ATTRIBUTE,
  COMMENT_REPLY_EXPAND_ALL_ID,
  COMMENT_REPLY_FOOTER_STUCK_ATTRIBUTE,
  COMMENT_REPLY_SCROLL_TOP_VAR,
  COMMENT_REPLY_TREE_FALLBACK_AVATAR_RADIUS,
  COMMENT_REPLY_TREE_GUIDES_ID,
  COMMENT_REPLY_TREE_INDENT_STEP,
  COMMENT_REPLY_TREE_MIN_GUIDE_GAP,
  COMMENT_REPLY_TREE_ROOT_KEY,
  COMMENT_SHADOW_STYLE_PATCHES,
  commentRepliesRenderers,
  commentReplyPaginationModeStates,
  commentReplyPaginationStates,
  commentReplyTreeEpochs,
  commentReplyTreeStates,
  COMPACT_COMMENT_REPLY_TREE_CONTAINER_WIDTH,
  COMPACT_COMMENT_REPLY_TREE_INDENT_STEP,
  DEFAULT_COMMENT_REPLY_TREE_INDENT_STEP,
  getCommentReplyBranchLabel,
  getCommentReplyTailLabel,
  MAX_COMMENT_REPLY_TREE_DEPTH,
  MIN_COMMENT_REPLY_TREE_CONTENT_WIDTH,
  MISSING_PARENT_LABEL,
  pendingCommentReplyTreeLayoutUpdates,
  SCRIPT_NAME,
  SVG_NAMESPACE,
} from './constants'
import { applyCommentReplyContainer } from './container'
import {
  ensureCommentShadowStyle,
  getCommentRendererAuthorName,
  getCommentReplyData,
  getCommentReplyInvisibleIds,
  getCommentReplyPaginationIdentity,
  getReplyAuthorName,
  getReplyParentRpid,
  getReplyRootRpid,
  getReplyRpid,
  isCommentReplyRenderer,
} from './dom'
import { clearCommentReplyOffpageParentLabel, updateCommentReplyOffpageParentLabel } from './offpage'
import {
  getCommentReplyPageCache,
  MAX_COMMENT_REPLY_CROSS_PAGE_CACHE_THREADS,
} from './pageCache'
import {
  clearCommentReplyPaginationState,
  invalidateCommentReplyPaginationLoading,
  rememberCommentReplyPages,
  suspendCommentReplyPaginationForNativeCollapse,
  updateCommentReplyExpandAllControl,
  updateCommentReplyPaginationHead,
} from './pagination'
import { setCommentReplyAtPrefixHidden } from './prefix'
import {
  getCommentRendererMessageText,
  getReplyAtAuthorFromMessage,
  getReplyMessageText,
  pickRicherReplyMessageText,
} from './replyText'

export function getCommentReplyTreeState(component: object): CommentReplyTreeState {
  let state = commentReplyTreeStates.get(component)
  if (!state) {
    state = {
      collapsedNodeKeys: new Set(),
      collapsedTailKeys: new Set(),
      replyMetaByRpid: new Map(),
      enabled: false,
      nextOriginalOrder: 0,
      originalOrderByRenderer: new WeakMap(),
    }
    commentReplyTreeStates.set(component, state)
  }
  const identity = getCommentReplyPaginationIdentity(component)
  const shared = getCommentReplyCrossPageMeta(identity)
  if (shared && state.replyMetaByRpid !== shared) {
    // 身份补齐或楼层缓存被淘汰后重建时，保留此实例已见的关系。
    if (!state.metaIdentity || state.metaIdentity === identity) {
      for (const [rpid, meta] of state.replyMetaByRpid) {
        if (!shared.has(rpid))
          shared.set(rpid, meta)
      }
    }
    state.replyMetaByRpid = shared
    state.metaIdentity = identity
  }
  return state
}

function isCommentReplyTreeRootParent(parentRpid: string | null, rootRpid: string | null, selfRpid: string | null): boolean {
  if (!parentRpid || parentRpid === '0')
    return true
  if (selfRpid && parentRpid === selfRpid)
    return true
  if (rootRpid && parentRpid === rootRpid)
    return true
  return false
}

/** 写入/合并当前页见到的回复关系，供跨页挂载回溯 */
export function cacheCommentReplyTreeMeta(
  metaByRpid: Map<string, CommentReplyTreeCachedMeta>,
  replyItem: any,
  extras?: { messageText?: string | null },
): CommentReplyTreeCachedMeta | null {
  const rpid = getReplyRpid(replyItem)
  if (!rpid)
    return null

  const previous = metaByRpid.get(rpid)
  const fromData = getReplyMessageText(replyItem)
  const messageText = pickRicherReplyMessageText(
    pickRicherReplyMessageText(previous?.messageText, fromData),
    extras?.messageText ?? null,
  )
  const next: CommentReplyTreeCachedMeta = {
    authorName: getReplyAuthorName(replyItem) ?? previous?.authorName ?? null,
    avatarUrl: replyItem?.member?.avatar ?? previous?.avatarUrl ?? null,
    ctime: getCommentReplyCtime(replyItem) ?? previous?.ctime ?? null,
    messageText,
    parentRpid: getReplyParentRpid(replyItem) ?? previous?.parentRpid ?? null,
    rootRpid: getReplyRootRpid(replyItem) ?? previous?.rootRpid ?? null,
  }
  metaByRpid.set(rpid, next)
  return next
}

/** 把已访问页的回复关系同步到树缓存；切到另一页时父评仍可被解析。 */
function cacheCommentReplyTreeMetaList(
  state: CommentReplyTreeState,
  replies: any[] | undefined,
) {
  if (!Array.isArray(replies))
    return
  replies.forEach(reply => cacheCommentReplyTreeMeta(state.replyMetaByRpid, reply))
}

// B 站切页时可能销毁并重建 replies renderer；按楼层身份保留已见回复的
// parent/root 与正文摘要，重建后仍能解析跨页父子关系。
const commentReplyCrossPageMetaCaches = new Map<string, Map<string, CommentReplyTreeCachedMeta>>()

function getCommentReplyCrossPageMeta(identity: string) {
  if (!identity.split('|').every(Boolean))
    return
  let cached = commentReplyCrossPageMetaCaches.get(identity)
  if (!cached)
    cached = new Map()
  else
    commentReplyCrossPageMetaCaches.delete(identity)
  commentReplyCrossPageMetaCaches.set(identity, cached)
  while (commentReplyCrossPageMetaCaches.size > MAX_COMMENT_REPLY_CROSS_PAGE_CACHE_THREADS) {
    const oldest = commentReplyCrossPageMetaCaches.keys().next().value
    if (oldest === undefined)
      break
    commentReplyCrossPageMetaCaches.delete(oldest)
  }
  return cached
}

export function rememberCommentReplyRelations(renderer: any, replies: any[]) {
  if (getCommentReplyTreeMode() === null)
    return
  const meta = getCommentReplyCrossPageMeta(getCommentReplyPaginationIdentity(renderer))
  if (meta)
    replies.forEach(reply => cacheCommentReplyTreeMeta(meta, reply))
}

interface CommentReplyTreeParentResolve {
  /** 用于缩进/引导线的最近可见祖先；undefined 表示挂在楼中楼根下 */
  visualParent: CommentReplyTreeNode | undefined
  /** 直接 parent 是否在当前页 */
  directParentVisible: boolean
  /** 直接父回复作者（用于跨页时展示「回复了谁」） */
  directParentAuthorName: string | null
  /** 直接父回复正文（跨页缓存摘要） */
  directParentMessageText: string | null
}

/**
 * 在当前可见节点中解析父节点：直接 parent 不在页内时，
 * 沿 replyMetaByRpid 向上找最近仍在 DOM 的祖先。
 * 同时记录真实直接父是否在本页，供 UI 保留「回复 @xxx」。
 */
function resolveCommentReplyTreeParentNode(
  node: CommentReplyTreeNode,
  nodeByRpid: Map<string, CommentReplyTreeNode>,
  metaByRpid: Map<string, CommentReplyTreeCachedMeta>,
): CommentReplyTreeParentResolve {
  const directParentRpid = node.parentRpid
  if (!directParentRpid || isCommentReplyTreeRootParent(directParentRpid, node.rootRpid, node.rpid)) {
    return {
      visualParent: undefined,
      directParentVisible: true,
      directParentAuthorName: null,
      directParentMessageText: null,
    }
  }

  const directInDom = nodeByRpid.get(directParentRpid)
  const directMeta = metaByRpid.get(directParentRpid)
  const directParentAuthorName = (
    directInDom?.authorName
    ?? directMeta?.authorName
    ?? null
  )
  const directParentMessageText = (
    directMeta?.messageText
    ?? null
  )

  if (directInDom && directInDom !== node) {
    return {
      visualParent: directInDom,
      directParentVisible: true,
      directParentAuthorName,
      directParentMessageText,
    }
  }

  // 直接父不在本页：沿缓存向上找最近可见祖先
  let parentRpid: string | null = directMeta?.parentRpid ?? null
  if (!node.rootRpid && directMeta?.rootRpid)
    node.rootRpid = directMeta.rootRpid

  const seen = new Set<string>([directParentRpid])
  if (node.rpid)
    seen.add(node.rpid)

  while (parentRpid) {
    if (seen.has(parentRpid))
      break
    seen.add(parentRpid)

    if (isCommentReplyTreeRootParent(parentRpid, node.rootRpid, node.rpid)) {
      return {
        visualParent: undefined,
        directParentVisible: false,
        directParentAuthorName,
        directParentMessageText,
      }
    }

    const parentNode = nodeByRpid.get(parentRpid)
    if (parentNode && parentNode !== node) {
      return {
        visualParent: parentNode,
        directParentVisible: false,
        directParentAuthorName,
        directParentMessageText,
      }
    }

    const cachedParent = metaByRpid.get(parentRpid)
    if (!cachedParent) {
      return {
        visualParent: undefined,
        directParentVisible: false,
        directParentAuthorName,
        directParentMessageText,
      }
    }

    if (!node.rootRpid && cachedParent.rootRpid)
      node.rootRpid = cachedParent.rootRpid

    parentRpid = cachedParent.parentRpid
  }

  return {
    visualParent: undefined,
    directParentVisible: false,
    directParentAuthorName,
    directParentMessageText,
  }
}

function disconnectCommentReplyTreeResizeObserver(state: CommentReplyTreeState) {
  state.resizeObserver?.disconnect()
  state.resizeObserver = undefined
  state.observedTargetsKey = undefined
  state.replyContainerMutationObserver?.disconnect()
  state.replyContainerMutationObserver = undefined
  state.replyContainerScrollAbort?.abort()
  state.replyContainerScrollAbort = undefined
  state.observedReplyContainer = undefined
  state.imageLoadAbort?.abort()
  state.imageLoadAbort = undefined
  state.imageLoadListeners = undefined
  if (state.layoutUpdateRaf !== undefined) {
    cancelAnimationFrame(state.layoutUpdateRaf)
    state.layoutUpdateRaf = undefined
  }
}

/** 吸底栏只在遮住回复时铺底，加载遮罩随滚动保持在容器可视区域。 */
function syncCommentReplyFooterStuckState(component: any, replyContainer: HTMLElement | null) {
  if (!(component instanceof HTMLElement))
    return

  if (!component.hasAttribute(COMMENT_REPLY_CONTAINER_ATTRIBUTE) || !replyContainer) {
    component.removeAttribute(COMMENT_REPLY_FOOTER_STUCK_ATTRIBUTE)
    replyContainer?.style.removeProperty(COMMENT_REPLY_SCROLL_TOP_VAR)
    return
  }

  const { scrollHeight, clientHeight, scrollTop } = replyContainer
  const isOverflowing = scrollHeight > clientHeight + 1
  const isAtBottom = scrollTop + clientHeight >= scrollHeight - 1
  component.toggleAttribute(COMMENT_REPLY_FOOTER_STUCK_ATTRIBUTE, isOverflowing && !isAtBottom)
  const nextScrollTop = `${isOverflowing ? Math.max(0, Math.round(scrollTop)) : 0}px`
  if (replyContainer.style.getPropertyValue(COMMENT_REPLY_SCROLL_TOP_VAR) !== nextScrollTop)
    replyContainer.style.setProperty(COMMENT_REPLY_SCROLL_TOP_VAR, nextScrollTop)
}

/**
 * 原生「收起回复」会在后续展开时复用组件实例。此时上一次展开的
 * 折叠状态、父子关系和布局偏移都已失效，必须作为同一个会话整体清理。
 */
export function clearCommentReplyTreeState(component: any) {
  commentReplyTreeEpochs.set(component, (commentReplyTreeEpochs.get(component) ?? 0) + 1)
  const state = commentReplyTreeStates.get(component)
  if (state)
    disconnectCommentReplyTreeResizeObserver(state)

  if (component instanceof HTMLElement) {
    const root = component.shadowRoot
    const replyContainer = root?.querySelector<HTMLElement>('#expander-contents')
    if (replyContainer) {
      removeCommentReplyTreeGuides(component, replyContainer)
      replyContainer.querySelectorAll('.bewly-comment-missing-parent').forEach(node => node.remove())
      const replyRenderers = Array.from(replyContainer.children).filter(isCommentReplyRenderer)
      // 树序已写入 DOM；原生收起/重新展开前按首次出现顺序还原，与列表数据一致。
      if (state?.enabled) {
        const getOrder = (renderer: HTMLElement) => (
          state.originalOrderByRenderer.get(renderer) ?? Number.MAX_SAFE_INTEGER
        )
        moveCommentReplyRendererNodes(
          replyContainer,
          [...replyRenderers].sort((a, b) => getOrder(a) - getOrder(b)),
        )
      }
      replyRenderers
        .forEach((renderer) => {
          delete renderer.dataset.bewlyCommentReplyDepth
          delete renderer.dataset.bewlyCommentReplyHidden
          delete renderer.dataset.bewlyCommentReplyCollapsed
          renderer.style.removeProperty('--bew-comment-reply-indent')
          renderer.style.removeProperty('--bew-comment-reply-order')
          setCommentReplyAtPrefixHidden(renderer, false)
          clearCommentReplyOffpageParentLabel(renderer)
        })
    }
    getCommentReplyTreeRootRenderer(component)
      ?.removeAttribute('data-bewly-comment-reply-collapsed')
    root?.querySelector(`#${COMMENT_REPLY_EXPAND_ALL_ID}`)?.remove()
    component.removeAttribute('data-bewly-comment-reply-tree')
    applyCommentReplyContainer(component, false)
    component.style.removeProperty('--bew-comment-reply-indent-step')
  }

  pendingCommentReplyTreeLayoutUpdates.delete(component)
  commentReplyTreeStates.delete(component)
  commentRepliesRenderers.delete(component)
}

/**
 * 主评论图文加载/展开会把楼中楼整体下推；仅 observe 回复容器时
 * ResizeObserver 不会因「上方变高导致位移」触发，线条会错位。
 * 同时监听楼层 host、主评论与回复容器，并在图片 load 后重算。
 */
export function scheduleCommentReplyTreeLayoutUpdate(component: any) {
  if (!component || pendingCommentReplyTreeLayoutUpdates.has(component))
    return

  const treeEpoch = commentReplyTreeEpochs.get(component) ?? 0
  pendingCommentReplyTreeLayoutUpdates.add(component)
  requestAnimationFrame(() => {
    if ((commentReplyTreeEpochs.get(component) ?? 0) !== treeEpoch)
      return
    // 分页、折叠等同步操作可能已经完成本轮更新。
    if (!pendingCommentReplyTreeLayoutUpdates.delete(component) || !component.isConnected)
      return
    try {
      updateCommentReplyTree(component)
    }
    catch (error) {
      console.warn(`[${SCRIPT_NAME}] Failed to update comment reply tree.`, error)
    }
  })
}

/**
 * 原生「收起回复」会在后续展开时复用组件实例；SPA 直接移除整层回复
 * 组件时也依赖断连清理。相关 disconnect patch 见 pagination.ts。
 */
function observeCommentReplyTreeLayout(
  component: any,
  state: CommentReplyTreeState,
  replyContainer: HTMLElement,
) {
  const threadRoot = getCommentReplyTreeThreadRoot(component)
  const threadHost = threadRoot?.host instanceof HTMLElement ? threadRoot.host : null
  const mainRenderer = getCommentReplyTreeRootRenderer(component)
  const targets = new Set<HTMLElement>()
  const addTarget = (target: Element | null | undefined) => {
    if (target instanceof HTMLElement)
      targets.add(target)
  }
  addTarget(replyContainer)
  addTarget(threadHost)
  addTarget(mainRenderer)
  addTarget(component)

  // 主评论图片和正文可能分别位于多层 shadow root；只观察外层 renderer
  // 在某些布局下无法捕获内部图片高度变化，导致回复坐标仍停留在旧位置。
  const layoutTargetSelector = '#body, #main, #header, #content, #pictures, #footer, #user-avatar, bili-comment-pictures-renderer, bili-rich-text, img'
  const collectNestedLayoutTargets = (root: ParentNode) => {
    root.querySelectorAll<HTMLElement>(layoutTargetSelector).forEach(addTarget)
    root.querySelectorAll<HTMLElement>('*').forEach((element) => {
      if (element.shadowRoot)
        collectNestedLayoutTargets(element.shadowRoot)
    })
  }
  if (threadRoot)
    collectNestedLayoutTargets(threadRoot)
  else if (component instanceof HTMLElement && component.shadowRoot)
    collectNestedLayoutTargets(component.shadowRoot)

  const targetList = [...targets]
  const targetsKey = targetList.map(el => `${el.localName}#${el.id || ''}`).join('|')

  if (state.observedTargetsKey !== targetsKey || !state.resizeObserver) {
    disconnectCommentReplyTreeResizeObserver(state)
    state.observedTargetsKey = targetsKey
    state.resizeObserver = new ResizeObserver(() => {
      if (!component?.isConnected) {
        disconnectCommentReplyTreeResizeObserver(state)
        return
      }
      scheduleCommentReplyTreeLayoutUpdate(component)
    })
    targetList.forEach(target => state.resizeObserver?.observe(target))
  }

  // 删除/屏蔽回复时，B 站有时直接从列表移除 renderer，不触发回复组件自身的
  // update；仅依赖 ResizeObserver 可能错过这一帧，导致楼层 shadow root 内的线条
  // 没有按剩余回复重新绘制。
  if (state.observedReplyContainer !== replyContainer || !state.replyContainerMutationObserver) {
    state.replyContainerMutationObserver?.disconnect()
    const observer = new MutationObserver((mutations) => {
      if (!component?.isConnected) {
        observer.disconnect()
        return
      }

      const isTreeGuideNode = (node: Node) => (
        node instanceof Element
        && (node.id === COMMENT_REPLY_TREE_GUIDES_ID
          || Boolean(node.closest('.bewly-comment-missing-parent'))
          || Boolean(node.closest(`#${COMMENT_REPLY_TREE_GUIDES_ID}`)))
      )
      const hasExternalChildListMutation = mutations.some(({ target, addedNodes, removedNodes }) => {
        if (target instanceof Element && (target.id === COMMENT_REPLY_TREE_GUIDES_ID
          || target.closest('.bewly-comment-missing-parent')
          || target.closest(`#${COMMENT_REPLY_TREE_GUIDES_ID}`))) {
          return false
        }

        return [...Array.from(addedNodes), ...Array.from(removedNodes)]
          .some(node => !isTreeGuideNode(node))
      })
      if (hasExternalChildListMutation)
        scheduleCommentReplyTreeLayoutUpdate(component)
    })
    observer.observe(replyContainer, { childList: true })
    state.replyContainerScrollAbort?.abort()
    const scrollAbort = new AbortController()
    replyContainer.addEventListener(
      'scroll',
      () => syncCommentReplyFooterStuckState(component, replyContainer),
      { passive: true, signal: scrollAbort.signal },
    )
    state.replyContainerScrollAbort = scrollAbort
    state.observedReplyContainer = replyContainer
    state.replyContainerMutationObserver = observer
  }

  // 每次更新都补一次图片监听，避免图片/嵌套 shadow 在首次更新后才挂载时漏监听。
  // 主评论/回复内图片异步解码完成也会改变高度。
  const imageRoot = threadHost ?? component
  if (imageRoot instanceof HTMLElement) {
    const abort = state.imageLoadAbort ?? new AbortController()
    state.imageLoadAbort = abort
    const imageLoadListeners = state.imageLoadListeners ?? new WeakSet<HTMLImageElement>()
    state.imageLoadListeners = imageLoadListeners
    const onImageLayout = () => scheduleCommentReplyTreeLayoutUpdate(component)
    const listenImages = (root: ParentNode) => {
      root.querySelectorAll('img').forEach((img) => {
        if (img.complete || imageLoadListeners.has(img))
          return
        imageLoadListeners.add(img)
        img.addEventListener('load', onImageLayout, { once: true, signal: abort.signal })
        img.addEventListener('error', onImageLayout, { once: true, signal: abort.signal })
      })
      root.querySelectorAll<HTMLElement>('*').forEach((element) => {
        if (element.shadowRoot)
          listenImages(element.shadowRoot)
      })
    }
    listenImages(imageRoot)
    if (imageRoot.shadowRoot)
      listenImages(imageRoot.shadowRoot)
  }
}

function getCommentReplyOriginalOrder(state: CommentReplyTreeState, renderer: HTMLElement): number {
  let originalOrder = state.originalOrderByRenderer.get(renderer)
  if (originalOrder === undefined) {
    originalOrder = state.nextOriginalOrder
    state.nextOriginalOrder += 1
    state.originalOrderByRenderer.set(renderer, originalOrder)
  }
  return originalOrder
}

function getCommentReplyCtime(replyItem: any): number | null {
  const ctime = replyItem?.ctime
  if (ctime === null || ctime === undefined || ctime === '')
    return null

  const numericCtime = Number(ctime)
  return Number.isFinite(numericCtime) ? numericCtime : null
}

function compareCommentReplyTreeNodes(a: CommentReplyTreeNode, b: CommentReplyTreeNode): number {
  if (a.ctime !== null && b.ctime !== null && a.ctime !== b.ctime)
    return a.ctime - b.ctime
  if (a.ctime !== null && b.ctime === null)
    return -1
  if (a.ctime === null && b.ctime !== null)
    return 1
  return a.originalOrder - b.originalOrder
}

function getCommentReplyIndent(depth: number): string {
  if (depth <= 0)
    return '0px'
  if (depth === 1)
    return COMMENT_REPLY_TREE_INDENT_STEP

  return `calc(${Array.from({ length: depth }).fill(COMMENT_REPLY_TREE_INDENT_STEP).join(' + ')})`
}

function getCommentReplyTreeIndentStep(
  replyContainer: HTMLElement,
  orderedNodes: Array<{ depth: number, node: CommentReplyTreeNode }>,
  maxDepthOverride?: number,
): number {
  const preferredIndentStep = replyContainer.clientWidth <= COMPACT_COMMENT_REPLY_TREE_CONTAINER_WIDTH
    ? COMPACT_COMMENT_REPLY_TREE_INDENT_STEP
    : DEFAULT_COMMENT_REPLY_TREE_INDENT_STEP
  const observedMaxDepth = orderedNodes.reduce((maximum, { depth }) => Math.max(maximum, depth), 0)
  const maxDepth = Math.max(observedMaxDepth, maxDepthOverride ?? 0)
  if (maxDepth <= 0)
    return preferredIndentStep

  const availableIndentWidth = Math.max(
    0,
    replyContainer.clientWidth - MIN_COMMENT_REPLY_TREE_CONTENT_WIDTH,
  )
  const fittedIndentStep = availableIndentWidth / maxDepth
  const minimumGuideIndentStep = orderedNodes.reduce((minimum, { node }) => {
    const avatar = node.renderer.shadowRoot?.querySelector<HTMLElement>('#user-avatar')
      ?? node.renderer.shadowRoot?.querySelector<HTMLElement>('bili-avatar')
    const avatarWidth = avatar?.getBoundingClientRect().width ?? 0
    const avatarRadius = avatarWidth > 0
      ? avatarWidth / 2
      : COMMENT_REPLY_TREE_FALLBACK_AVATAR_RADIUS
    return Math.max(minimum, avatarRadius + COMMENT_REPLY_TREE_MIN_GUIDE_GAP)
  }, COMMENT_REPLY_TREE_FALLBACK_AVATAR_RADIUS + COMMENT_REPLY_TREE_MIN_GUIDE_GAP)

  // 优先保留正文最小宽度；空间不足时也至少让子头像位于父头像中心右侧，
  // 否则深层节点会落在同一列，引导线会因没有水平分支空间而消失。
  return Math.max(minimumGuideIndentStep, Math.min(preferredIndentStep, fittedIndentStep))
}

/** 引导线坐标原点。回复容器开启后图层挂在滚动容器内部，原点需要从视口 rect 换算到滚动内容坐标系。 */
interface CommentReplyGuideOrigin {
  height: number
  left: number
  top: number
  width: number
}

function getCommentReplyAvatarAnchor(
  renderer: HTMLElement,
  containerRect: CommentReplyGuideOrigin,
): CommentReplyAvatarAnchor | null {
  const avatar = renderer.shadowRoot?.querySelector<HTMLElement>('#user-avatar')
    ?? renderer.shadowRoot?.querySelector<HTMLElement>('bili-avatar')
    ?? renderer.querySelector<HTMLElement>('.bewly-comment-missing-parent__avatar')
  const avatarRect = avatar?.getBoundingClientRect()
  const hasValidAvatar = Boolean(avatarRect && avatarRect.width > 0 && avatarRect.height > 0)

  // 折叠后主体 visibility:hidden + overflow:hidden，头像尺寸可能不可用，回退到渲染器自身矩形
  if (renderer.hasAttribute('data-bewly-comment-reply-collapsed')) {
    const rendererRect = renderer.getBoundingClientRect()
    const fallbackHeight = Number.parseFloat(
      getComputedStyle(renderer).getPropertyValue('--bew-space-6'),
    ) || 24
    const height = rendererRect.height > 0 ? rendererRect.height : fallbackHeight
    if (rendererRect.width <= 0 && height <= 0)
      return null

    const centerY = rendererRect.top + height / 2 - containerRect.top
    const centerX = hasValidAvatar
      ? avatarRect!.left + avatarRect!.width / 2 - containerRect.left
      : rendererRect.left + 20 - containerRect.left
    const left = hasValidAvatar
      ? avatarRect!.left - containerRect.left
      : centerX - 12

    return {
      bottom: centerY,
      centerX,
      centerY,
      left,
      toggleY: centerY,
    }
  }

  if (!hasValidAvatar || !avatarRect)
    return null

  const footer = renderer.shadowRoot?.querySelector<HTMLElement>('#footer')
  const footerRect = footer?.getBoundingClientRect()
  const avatarBottom = avatarRect.bottom - containerRect.top
  const footerCenterY = footerRect && footerRect.height > 0
    ? footerRect.top + footerRect.height / 2 - containerRect.top
    : avatarBottom

  return {
    bottom: avatarBottom,
    centerX: avatarRect.left + avatarRect.width / 2 - containerRect.left,
    centerY: avatarRect.top + avatarRect.height / 2 - containerRect.top,
    left: avatarRect.left - containerRect.left,
    toggleY: Math.max(avatarBottom, footerCenterY),
  }
}

function getCommentReplyTreeThreadRoot(component: HTMLElement): ShadowRoot | null {
  const rootNode = component.getRootNode()
  if (!(rootNode instanceof ShadowRoot) || rootNode.host.localName !== 'bili-comment-thread-renderer')
    return null

  return rootNode
}

function getCommentReplyTreeRootRenderer(component: HTMLElement): HTMLElement | null {
  const threadRoot = getCommentReplyTreeThreadRoot(component)
  if (!threadRoot)
    return null

  return threadRoot.querySelector<HTMLElement>('#comment')
    ?? threadRoot.querySelector<HTMLElement>('bili-comment-renderer')
}

function getCommentReplyTreeNodeKey(node: CommentReplyTreeNode): string {
  return node.rpid ? `reply:${node.rpid}` : `order:${node.originalOrder}`
}

/** 收起 parent 下 afterSibling 之后的全部同级评论 */
function getCommentReplyTailCollapseKey(parentKey: string, afterSiblingKey: string): string {
  return `tail:${parentKey}:after:${afterSiblingKey}`
}

function removeCommentReplyTreeGuides(
  component: HTMLElement,
  replyContainer: HTMLElement,
) {
  replyContainer.querySelector(`#${COMMENT_REPLY_TREE_GUIDES_ID}`)?.remove()
  getCommentReplyTreeThreadRoot(component)
    ?.querySelector(`#${COMMENT_REPLY_TREE_GUIDES_ID}`)
    ?.remove()
}

function collectCommentReplyTailHiddenRenderers(
  state: CommentReplyTreeState,
  parentKey: string,
  siblings: CommentReplyTreeNode[],
  hiddenRenderers: Set<HTMLElement>,
) {
  let hideRemaining = false
  siblings.forEach((sibling, index) => {
    if (hideRemaining) {
      const markSubtree = (node: CommentReplyTreeNode) => {
        hiddenRenderers.add(node.renderer)
        node.children.forEach(markSubtree)
      }
      markSubtree(sibling)
      return
    }

    if (index >= siblings.length - 1)
      return

    const tailKey = getCommentReplyTailCollapseKey(parentKey, getCommentReplyTreeNodeKey(sibling))
    if (state.collapsedTailKeys.has(tailKey))
      hideRemaining = true
  })
}

function updateCommentReplyTreeVisibility(
  component: HTMLElement,
  state: CommentReplyTreeState,
  orderedNodes: Array<{ depth: number, node: CommentReplyTreeNode }>,
  rootNodes: CommentReplyTreeNode[],
  collapseParentBody: boolean,
) {
  const hideDescendantsAtDepth: boolean[] = []
  const rootBranchCollapsed = state.collapsedNodeKeys.has(COMMENT_REPLY_TREE_ROOT_KEY)
  // 仅「收起主评论」模式才折叠父节点本体；「不收起主评论」只隐藏子回复
  getCommentReplyTreeRootRenderer(component)
    ?.toggleAttribute('data-bewly-comment-reply-collapsed', collapseParentBody && rootBranchCollapsed)

  const hiddenByTail = new Set<HTMLElement>()
  collectCommentReplyTailHiddenRenderers(state, COMMENT_REPLY_TREE_ROOT_KEY, rootNodes, hiddenByTail)
  orderedNodes.forEach(({ node }) => {
    if (node.children.length > 1)
      collectCommentReplyTailHiddenRenderers(state, getCommentReplyTreeNodeKey(node), node.children, hiddenByTail)
  })

  orderedNodes.forEach(({ depth, node }) => {
    const hiddenByAncestor = depth === 0
      ? rootBranchCollapsed
      : hideDescendantsAtDepth[depth - 1] === true
    const hidden = hiddenByAncestor || hiddenByTail.has(node.renderer)
    const branchCollapsed = state.collapsedNodeKeys.has(getCommentReplyTreeNodeKey(node))
    const collapsedBody = !hidden && collapseParentBody && branchCollapsed
    node.renderer.toggleAttribute('data-bewly-comment-reply-hidden', hidden)
    node.renderer.toggleAttribute('data-bewly-comment-reply-collapsed', collapsedBody)
    // 任一模式下父分支收起都隐藏子树；父本体是否折叠由 collapseParentBody 决定
    hideDescendantsAtDepth[depth] = hidden || branchCollapsed
    hideDescendantsAtDepth.length = depth + 1
  })
}

function toggleCommentReplyTreeBranch(
  component: HTMLElement,
  state: CommentReplyTreeState,
  branchKey: string,
) {
  if (state.collapsedNodeKeys.has(branchKey)) {
    state.collapsedNodeKeys.delete(branchKey)
  }
  else {
    invalidateCommentReplyPaginationLoading(component)
    state.collapsedNodeKeys.add(branchKey)
  }
  updateCommentReplyTree(component)
}

function toggleCommentReplyTreeTail(
  component: HTMLElement,
  state: CommentReplyTreeState,
  tailKey: string,
) {
  if (state.collapsedTailKeys.has(tailKey)) {
    state.collapsedTailKeys.delete(tailKey)
  }
  else {
    invalidateCommentReplyPaginationLoading(component)
    state.collapsedTailKeys.add(tailKey)
  }
  updateCommentReplyTree(component)
}

function createCommentReplyTreeTailElement(
  component: HTMLElement,
  state: CommentReplyTreeState,
  tail: CommentReplyTreeTailCollapse,
  toggleHitRadius: number,
  toggleNodeRadius: number,
): SVGGElement {
  const coordinate = formatCommentReplyGuideCoordinate
  const symbolHalfSize = toggleNodeRadius / 2
  const tailGroup = document.createElementNS(SVG_NAMESPACE, 'g')
  tailGroup.classList.add('bewly-comment-reply-tail')
  tailGroup.setAttribute('role', 'button')
  tailGroup.setAttribute('tabindex', '0')
  tailGroup.setAttribute('aria-expanded', String(!tail.collapsed))
  tailGroup.setAttribute('aria-label', getCommentReplyTailLabel(tail.collapsed))

  const nodeHitArea = document.createElementNS(SVG_NAMESPACE, 'circle')
  nodeHitArea.classList.add('bewly-comment-reply-tail__node-hit')
  nodeHitArea.setAttribute('cx', coordinate(tail.x))
  nodeHitArea.setAttribute('cy', coordinate(tail.y))
  nodeHitArea.setAttribute('r', coordinate(toggleHitRadius))
  tailGroup.appendChild(nodeHitArea)

  const focusRing = document.createElementNS(SVG_NAMESPACE, 'circle')
  focusRing.classList.add('bewly-comment-reply-tail__focus')
  focusRing.setAttribute('cx', coordinate(tail.x))
  focusRing.setAttribute('cy', coordinate(tail.y))
  focusRing.setAttribute('r', coordinate(toggleHitRadius - 2))
  tailGroup.appendChild(focusRing)

  const toggleNode = document.createElementNS(SVG_NAMESPACE, 'circle')
  toggleNode.classList.add('bewly-comment-reply-tail__node')
  toggleNode.setAttribute('cx', coordinate(tail.x))
  toggleNode.setAttribute('cy', coordinate(tail.y))
  toggleNode.setAttribute('r', coordinate(toggleNodeRadius))
  tailGroup.appendChild(toggleNode)

  const toggleSymbol = document.createElementNS(SVG_NAMESPACE, 'path')
  toggleSymbol.classList.add('bewly-comment-reply-tail__symbol')
  const horizontalSymbol = `M ${coordinate(tail.x - symbolHalfSize)} ${coordinate(tail.y)} H ${coordinate(tail.x + symbolHalfSize)}`
  const verticalSymbol = `M ${coordinate(tail.x)} ${coordinate(tail.y - symbolHalfSize)} V ${coordinate(tail.y + symbolHalfSize)}`
  toggleSymbol.setAttribute('d', tail.collapsed ? `${horizontalSymbol} ${verticalSymbol}` : horizontalSymbol)
  tailGroup.appendChild(toggleSymbol)

  const toggleTail = () => toggleCommentReplyTreeTail(component, state, tail.key)
  tailGroup.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    toggleTail()
  })
  tailGroup.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ')
      return
    event.preventDefault()
    event.stopPropagation()
    toggleTail()
  })

  return tailGroup
}

function buildCommentReplyTreeTailCollapses(
  state: CommentReplyTreeState,
  parentKey: string,
  parentAnchor: CommentReplyAvatarAnchor,
  siblings: CommentReplyTreeNode[],
  avatarAnchorByNode: Map<CommentReplyTreeNode, CommentReplyAvatarAnchor>,
  toggleHitRadius: number,
): CommentReplyTreeTailCollapse[] {
  if (siblings.length < 2)
    return []

  let firstHiddenIndex = siblings.length
  for (let index = 0; index < siblings.length - 1; index += 1) {
    const tailKey = getCommentReplyTailCollapseKey(parentKey, getCommentReplyTreeNodeKey(siblings[index]))
    if (state.collapsedTailKeys.has(tailKey)) {
      firstHiddenIndex = index + 1
      break
    }
  }

  const tails: CommentReplyTreeTailCollapse[] = []

  // 已收起后续：+ 使用展开时缓存的位置，避免随布局上缩后断线
  if (firstHiddenIndex < siblings.length) {
    const afterSibling = siblings[firstHiddenIndex - 1]
    const afterAnchor = avatarAnchorByNode.get(afterSibling)
    if (afterAnchor) {
      const key = getCommentReplyTailCollapseKey(parentKey, getCommentReplyTreeNodeKey(afterSibling))
      // 收起后按当前可见评论定位，旧的间隔可能已随子树折叠而消失。
      const y = Math.max(afterAnchor.bottom + toggleHitRadius, afterAnchor.toggleY)
      tails.push({
        collapsed: true,
        hiddenCount: siblings.length - firstHiddenIndex,
        key,
        x: parentAnchor.centerX,
        y,
      })
    }
    return tails
  }

  // 未收起：在相邻平级评论之间放置收起后续控件
  for (let index = 0; index < siblings.length - 1; index += 1) {
    const current = siblings[index]
    const next = siblings[index + 1]
    const currentAnchor = avatarAnchorByNode.get(current)
    const nextAnchor = avatarAnchorByNode.get(next)
    if (!currentAnchor || !nextAnchor)
      continue

    const gap = nextAnchor.centerY - currentAnchor.centerY
    if (gap < toggleHitRadius * 2)
      continue

    const key = getCommentReplyTailCollapseKey(parentKey, getCommentReplyTreeNodeKey(current))
    const y = currentAnchor.centerY + gap / 2
    tails.push({
      collapsed: false,
      hiddenCount: siblings.length - index - 1,
      key,
      x: parentAnchor.centerX,
      y,
    })
  }

  return tails
}

function createCommentReplyTreeBranchElement(
  component: HTMLElement,
  state: CommentReplyTreeState,
  branch: CommentReplyTreeBranch,
  pathData: string,
  toggleHitRadius: number,
  toggleNodeRadius: number,
  toggleY: number,
): SVGGElement {
  const coordinate = formatCommentReplyGuideCoordinate
  const symbolHalfSize = toggleNodeRadius / 2
  const branchGroup = document.createElementNS(SVG_NAMESPACE, 'g')
  branchGroup.classList.add('bewly-comment-reply-branch')
  branchGroup.setAttribute('role', 'button')
  branchGroup.setAttribute('tabindex', '0')
  branchGroup.setAttribute('aria-expanded', String(!branch.collapsed))
  branchGroup.setAttribute('aria-label', getCommentReplyBranchLabel(branch.collapsed))

  const visiblePath = document.createElementNS(SVG_NAMESPACE, 'path')
  visiblePath.classList.add('bewly-comment-reply-branch__line')
  visiblePath.setAttribute('d', pathData)
  branchGroup.appendChild(visiblePath)

  const hitPath = document.createElementNS(SVG_NAMESPACE, 'path')
  hitPath.classList.add('bewly-comment-reply-branch__hit')
  hitPath.setAttribute('d', pathData)
  branchGroup.appendChild(hitPath)

  const nodeHitArea = document.createElementNS(SVG_NAMESPACE, 'circle')
  nodeHitArea.classList.add('bewly-comment-reply-branch__node-hit')
  nodeHitArea.setAttribute('cx', coordinate(branch.parentAnchor.centerX))
  nodeHitArea.setAttribute('cy', coordinate(toggleY))
  nodeHitArea.setAttribute('r', coordinate(toggleHitRadius))
  branchGroup.appendChild(nodeHitArea)

  const focusRing = document.createElementNS(SVG_NAMESPACE, 'circle')
  focusRing.classList.add('bewly-comment-reply-branch__focus')
  focusRing.setAttribute('cx', coordinate(branch.parentAnchor.centerX))
  focusRing.setAttribute('cy', coordinate(toggleY))
  focusRing.setAttribute('r', coordinate(toggleHitRadius - 2))
  branchGroup.appendChild(focusRing)

  const toggleNode = document.createElementNS(SVG_NAMESPACE, 'circle')
  toggleNode.classList.add('bewly-comment-reply-branch__node')
  toggleNode.setAttribute('cx', coordinate(branch.parentAnchor.centerX))
  toggleNode.setAttribute('cy', coordinate(toggleY))
  toggleNode.setAttribute('r', coordinate(toggleNodeRadius))
  branchGroup.appendChild(toggleNode)

  const toggleSymbol = document.createElementNS(SVG_NAMESPACE, 'path')
  toggleSymbol.classList.add('bewly-comment-reply-branch__symbol')
  const horizontalSymbol = `M ${coordinate(branch.parentAnchor.centerX - symbolHalfSize)} ${coordinate(toggleY)} H ${coordinate(branch.parentAnchor.centerX + symbolHalfSize)}`
  const verticalSymbol = `M ${coordinate(branch.parentAnchor.centerX)} ${coordinate(toggleY - symbolHalfSize)} V ${coordinate(toggleY + symbolHalfSize)}`
  toggleSymbol.setAttribute('d', branch.collapsed ? `${horizontalSymbol} ${verticalSymbol}` : horizontalSymbol)
  branchGroup.appendChild(toggleSymbol)

  // 仅「收起主评论」且父节点本体被折叠时显示昵称；「不收起主评论」父正文仍在，无需昵称
  if (branch.collapsed && branch.collapseParentBody) {
    const authorLabel = document.createElementNS(SVG_NAMESPACE, 'text')
    authorLabel.classList.add('bewly-comment-reply-branch__author')
    authorLabel.setAttribute('x', coordinate(branch.parentAnchor.centerX + toggleHitRadius + 4))
    authorLabel.setAttribute('y', coordinate(toggleY))
    authorLabel.setAttribute('dominant-baseline', 'middle')
    authorLabel.textContent = branch.parentAuthorName || '…'
    branchGroup.appendChild(authorLabel)
  }

  const toggleBranch = () => toggleCommentReplyTreeBranch(component, state, branch.key)
  branchGroup.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    toggleBranch()
  })
  branchGroup.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ')
      return
    event.preventDefault()
    event.stopPropagation()
    toggleBranch()
  })

  return branchGroup
}

function isCommentReplyTreeNodeVisible(node: CommentReplyTreeNode): boolean {
  return !node.renderer.hasAttribute('data-bewly-comment-reply-hidden')
}

function renderCommentReplyTreeGuides(
  component: HTMLElement,
  state: CommentReplyTreeState,
  replyContainer: HTMLElement,
  orderedNodes: Array<{ depth: number, node: CommentReplyTreeNode }>,
  rootNodes: CommentReplyTreeNode[],
  collapseParentBody: boolean,
) {
  const threadRoot = getCommentReplyTreeThreadRoot(component)
  // 属性挂在回复渲染器 host 上（CSS 用 :host([...]) 匹配），不是 #expander-contents
  const containerEnabled = component.hasAttribute(COMMENT_REPLY_CONTAINER_ATTRIBUTE)
  const replyRect = replyContainer.getBoundingClientRect()
  /*
   * 容器模式下引导线图层改挂在滚动容器内部：线条随内容一起滚动、由容器自身裁切，
   * 滚动时无需逐帧重算整棵树。坐标必须换算到滚动内容坐标系，否则线条会停在旧位置。
   */
  const origin: CommentReplyGuideOrigin = containerEnabled
    ? {
        height: replyRect.height,
        left: replyRect.left,
        top: replyRect.top - replyContainer.scrollTop,
        width: replyRect.width,
      }
    : threadRoot
      ? threadRoot.host.getBoundingClientRect()
      : replyRect
  const guideContainer: HTMLElement | ShadowRoot = containerEnabled
    ? replyContainer
    : (threadRoot ?? replyContainer)
  // 布局未就绪（宽度为 0 或高度异常小）时不画线，避免未展开/图片未加载时的错位
  if (origin.width <= 0 || origin.height <= 0)
    return

  if (threadRoot) {
    const threadStylePatch = COMMENT_SHADOW_STYLE_PATCHES['bili-comment-thread-renderer']
    ensureCommentShadowStyle(threadRoot, threadStylePatch.id, threadStylePatch.css)
  }

  const nodes = orderedNodes.map(({ node }) => node)
  const avatarAnchorByNode = new Map<CommentReplyTreeNode, CommentReplyAvatarAnchor>()
  let missingVisibleAvatar = false
  nodes.forEach((node) => {
    if (!isCommentReplyTreeNodeVisible(node))
      return
    const anchor = getCommentReplyAvatarAnchor(node.renderer, origin)
    if (anchor) {
      avatarAnchorByNode.set(node, anchor)
      return
    }
    // 可见节点却拿不到锚点：多半是删除/屏蔽后的过渡节点或尚未完成布局。
    // 跳过该节点继续绘制其余分支，避免单个异常节点清空整棵树。
    missingVisibleAvatar = true
  })
  const retryLayout = () => {
    const retries = state.layoutRetryCount ?? 0
    if (retries >= 12)
      return
    state.layoutRetryCount = retries + 1
    scheduleCommentReplyTreeLayoutUpdate(component)
  }

  // 主评论锚点同样需要有效，否则根分支线会整体错位；容器模式不画根分支，无需校验
  if (threadRoot && !containerEnabled) {
    const mainRenderer = getCommentReplyTreeRootRenderer(component)
    if (mainRenderer && !getCommentReplyAvatarAnchor(mainRenderer, origin)) {
      retryLayout()
      return
    }
  }

  if (!missingVisibleAvatar)
    state.layoutRetryCount = 0

  const componentStyle = getComputedStyle(component)
  const branchRadius = Number.parseFloat(
    componentStyle.getPropertyValue('--bew-comment-reply-branch-radius'),
  ) || 12
  const toggleHitRadius = Number.parseFloat(componentStyle.getPropertyValue('--bew-space-3')) || 12
  const toggleNodeRadius = Number.parseFloat(componentStyle.getPropertyValue('--bew-radius-half')) || 6
  const branches: CommentReplyTreeBranch[] = []
  const tails: CommentReplyTreeTailCollapse[] = []

  const visibleRootNodes = rootNodes.filter(isCommentReplyTreeNodeVisible)
  const threadRootRenderer = getCommentReplyTreeRootRenderer(component)
  const rootBranchCollapsed = state.collapsedNodeKeys.has(COMMENT_REPLY_TREE_ROOT_KEY)
  /*
   * 容器模式下主评论位于滚动区上方，根分支的锚点、主干与 −/+ 都会落在
   * 滚动内容坐标系之外，既裁切又没法稳定对齐。这里直接不画主评论那条线，
   * 收起整层改用容器底边的原生「收起回复」。
   */
  const threadRootAnchor = containerEnabled
    ? null
    : (threadRootRenderer ? getCommentReplyAvatarAnchor(threadRootRenderer, origin) : null)
  // 分支收起后即使子回复全隐藏，也保留控件以便展开
  if (threadRootAnchor && (rootNodes.length > 0 || rootBranchCollapsed)) {
    let rootTrunkExtendY: number | undefined
    // 父分支未收起时，才在同级回复间提供「收起后续」
    if (!rootBranchCollapsed) {
      const rootTails = buildCommentReplyTreeTailCollapses(
        state,
        COMMENT_REPLY_TREE_ROOT_KEY,
        threadRootAnchor,
        rootNodes,
        avatarAnchorByNode,
        toggleHitRadius,
      )
      tails.push(...rootTails)
      rootTrunkExtendY = rootTails.find(tail => tail.collapsed)?.y
    }

    branches.push({
      childAnchors: visibleRootNodes
        .map(node => avatarAnchorByNode.get(node))
        .filter((anchor): anchor is CommentReplyAvatarAnchor => Boolean(anchor))
        .filter(anchor => anchor.left > threadRootAnchor.centerX),
      collapsed: rootBranchCollapsed,
      collapseParentBody,
      key: COMMENT_REPLY_TREE_ROOT_KEY,
      parentAnchor: threadRootAnchor,
      parentAuthorName: getCommentRendererAuthorName(threadRootRenderer),
      trunkExtendY: rootTrunkExtendY,
    })
  }

  nodes.forEach((node) => {
    if (!isCommentReplyTreeNodeVisible(node))
      return

    let parentAnchor = avatarAnchorByNode.get(node)
    if (!parentAnchor) {
      // 折叠后可能首次未写入 map，再解析一次锚点
      const resolvedAnchor = getCommentReplyAvatarAnchor(node.renderer, origin)
      if (resolvedAnchor) {
        parentAnchor = resolvedAnchor
        avatarAnchorByNode.set(node, resolvedAnchor)
      }
    }
    if (!parentAnchor || node.children.length === 0)
      return

    const nodeBranchCollapsed = state.collapsedNodeKeys.has(getCommentReplyTreeNodeKey(node))
    const visibleChildren = node.children.filter(isCommentReplyTreeNodeVisible)

    let nodeTrunkExtendY: number | undefined
    if (!nodeBranchCollapsed && node.children.length > 1) {
      const nodeTails = buildCommentReplyTreeTailCollapses(
        state,
        getCommentReplyTreeNodeKey(node),
        parentAnchor,
        node.children,
        avatarAnchorByNode,
        toggleHitRadius,
      )
      tails.push(...nodeTails)
      nodeTrunkExtendY = nodeTails.find(tail => tail.collapsed)?.y
    }

    branches.push({
      childAnchors: visibleChildren
        .map(child => avatarAnchorByNode.get(child))
        .filter((anchor): anchor is CommentReplyAvatarAnchor => Boolean(anchor))
        .filter(anchor => anchor.left > parentAnchor.centerX),
      collapsed: nodeBranchCollapsed,
      collapseParentBody,
      key: getCommentReplyTreeNodeKey(node),
      parentAnchor,
      parentAuthorName: node.authorName ?? getCommentRendererAuthorName(node.renderer),
      trunkExtendY: nodeTrunkExtendY,
    })
  })

  const renderedBranches = branches
    .map((branch) => {
      const pathData = getCommentReplyBranchPath(
        branch,
        branchRadius,
        toggleHitRadius,
      )
      if (!pathData)
        return null

      const toggleY = getCommentReplyBranchToggleY(branch, toggleHitRadius)
      return { branch, pathData, toggleY }
    })
    .filter((entry): entry is {
      branch: CommentReplyTreeBranch
      pathData: string
      toggleY: number
    } => Boolean(entry))
  if (renderedBranches.length === 0 && tails.length === 0) {
    if (missingVisibleAvatar) {
      // 新布局尚未具备足够锚点时保留上一帧，避免先清空线条再等待重试。
      retryLayout()
      return
    }
    // 布局有效但已经没有可绘制分支（例如最后一条回复被删除），清理旧线条。
    removeCommentReplyTreeGuides(component, replyContainer)
    return
  }

  const minimumX = Math.min(
    0,
    ...renderedBranches.map(({ branch }) => branch.parentAnchor.centerX - toggleHitRadius),
    ...tails.map(tail => tail.x - toggleHitRadius),
  )
  const minimumY = Math.min(
    0,
    ...renderedBranches.map(({ branch, toggleY }) => Math.min(
      branch.parentAnchor.bottom,
      toggleY - toggleHitRadius,
    )),
    ...tails.map(tail => tail.y - toggleHitRadius),
  )
  const maximumY = Math.max(
    // 容器内只覆盖实际线条和控件。旧 SVG 会参与 scrollHeight 计算，
    // 以容器高度作为下限会让折叠后的图层持续撑住旧的滚动范围。
    containerEnabled ? 0 : origin.height,
    ...renderedBranches.flatMap(({ branch, toggleY }) => [
      branch.parentAnchor.centerY,
      branch.parentAnchor.bottom + toggleHitRadius * 2,
      toggleY + toggleHitRadius,
      ...branch.childAnchors.map(anchor => anchor.centerY),
    ]),
    ...tails.map(tail => tail.y + toggleHitRadius),
  )
  const layerWidth = Math.max(1, origin.width - minimumX)
  const layerHeight = Math.max(1, maximumY - minimumY)
  const guideLayer = document.createElementNS(SVG_NAMESPACE, 'svg')
  guideLayer.id = COMMENT_REPLY_TREE_GUIDES_ID
  guideLayer.classList.add('bewly-comment-reply-tree-guides')
  guideLayer.setAttribute('focusable', 'false')
  guideLayer.setAttribute('viewBox', `${minimumX} ${minimumY} ${layerWidth} ${layerHeight}`)
  guideLayer.setAttribute('preserveAspectRatio', 'none')
  guideLayer.style.left = `${minimumX}px`
  guideLayer.style.top = `${minimumY}px`
  guideLayer.style.right = 'auto'
  guideLayer.style.bottom = 'auto'
  guideLayer.style.width = `${layerWidth}px`
  guideLayer.style.height = `${layerHeight}px`

  renderedBranches.forEach(({ branch, pathData, toggleY }) => {
    guideLayer.appendChild(createCommentReplyTreeBranchElement(
      component,
      state,
      branch,
      pathData,
      toggleHitRadius,
      toggleNodeRadius,
      toggleY,
    ))
  })
  tails.forEach((tail) => {
    guideLayer.appendChild(createCommentReplyTreeTailElement(
      component,
      state,
      tail,
      toggleHitRadius,
      toggleNodeRadius,
    ))
  })
  // 只有新图层已完整创建后才替换旧图层；中途布局失败时旧线条仍可保留。
  removeCommentReplyTreeGuides(component, replyContainer)
  guideContainer.appendChild(guideLayer)
  if (missingVisibleAvatar)
    retryLayout()
}

/**
 * 给回复设置视觉顺序，并在结构可识别时同步调整 DOM 顺序。
 *
 * `bili-comment-replies-renderer` 的列表由 keyed repeat 渲染。回复 host
 * 两侧的注释节点是 repeat 的边界；以前通过 insertBefore 只移动 host 会把
 * host 与边界拆开，下一次列表更新时 Lit 会把旧节点再插入一次。
 *
 * 只用 flex order 时视觉顺序与 DOM 顺序不一致，跨多条回复拖选/复制会按
 * DOM 顺序跳过子回复（#1327）。因此按 repeat 自身移动 part 的方式，把
 * 「边界注释 + host + 边界注释」整段移动；识别不到边界时只保留 flex order。
 */
function setCommentReplyRendererOrder(
  currentRenderers: HTMLElement[],
  orderedRenderers: HTMLElement[],
  replyContainer?: HTMLElement,
): boolean {
  const orderByRenderer = new Map(
    orderedRenderers.map((renderer, index) => [renderer, index] as const),
  )
  currentRenderers.forEach((renderer) => {
    const order = orderByRenderer.get(renderer)
    if (order === undefined)
      renderer.style.removeProperty('--bew-comment-reply-order')
    else
      renderer.style.setProperty('--bew-comment-reply-order', String(order))
  })
  return replyContainer
    ? moveCommentReplyRendererNodes(replyContainer, orderedRenderers)
    : false
}

function isLitRepeatItemMarker(node: Node | null): node is Comment {
  return node?.nodeType === Node.COMMENT_NODE && (node as Comment).data === ''
}

/** repeat 的每一项是 `<!----> host <!---->`；缺失父评占位不属于任何 part。 */
function getCommentReplyRendererNodeGroup(renderer: HTMLElement): Node[] | null {
  if (!isCommentReplyRenderer(renderer))
    return [renderer]

  const start = renderer.previousSibling
  const end = renderer.nextSibling
  return isLitRepeatItemMarker(start) && isLitRepeatItemMarker(end)
    ? [start, renderer, end]
    : null
}

/** 返回是否实际移动了节点，调用方据此丢弃自身引起的 childList 记录。 */
function moveCommentReplyRendererNodes(
  replyContainer: HTMLElement,
  orderedRenderers: HTMLElement[],
): boolean {
  const groups: Node[][] = []
  for (const renderer of orderedRenderers) {
    if (renderer.parentNode !== replyContainer)
      return false
    const group = getCommentReplyRendererNodeGroup(renderer)
    if (!group)
      return false
    groups.push(group)
  }
  if (groups.length < 2)
    return false

  // 以 DOM 中最后一个 repeat 项之后的节点为插入终点，它属于 repeat 的结束
  // 边界；占位节点可能停在其前后，跳过它们以免落到 #expander-footer 之后。
  const groupStarts = new Set(groups.map(group => group[0]))
  let lastLitGroupEnd: Node | null = null
  for (const node of Array.from(replyContainer.childNodes)) {
    if (isLitRepeatItemMarker(node) && node.nextSibling instanceof HTMLElement
      && isCommentReplyRenderer(node.nextSibling) && groupStarts.has(node)) {
      lastLitGroupEnd = node.nextSibling.nextSibling
    }
  }
  if (!lastLitGroupEnd)
    return false
  let reference: Node | null = lastLitGroupEnd.nextSibling
  while (reference && groupStarts.has(reference))
    reference = reference.nextSibling

  let moved = false
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index]
    if (group[group.length - 1].nextSibling !== reference) {
      group.forEach(node => replyContainer.insertBefore(node, reference))
      moved = true
    }
    reference = group[0]
  }
  return moved
}

function getCommentReplyTreeLayoutKey(replyRenderers: HTMLElement[]): string {
  return replyRenderers.map((renderer, index) => {
    const rpid = getReplyRpid(getCommentReplyData(renderer))
    return rpid ? `r:${rpid}` : `i:${index}`
  }).join('|')
}

/** 缺失父评也占据真实树节点；相同父 ID 共用占位，加载到原评论后移除。 */
function addMissingCommentReplyTreeParents(
  nodes: CommentReplyTreeNode[],
  metaByRpid: Map<string, CommentReplyTreeCachedMeta>,
  replyContainer: HTMLElement,
) {
  const nodeByRpid = new Map(nodes.filter(node => node.rpid).map(node => [node.rpid!, node]))
  const existing = new Map(Array.from(
    replyContainer.querySelectorAll<HTMLElement>('.bewly-comment-missing-parent'),
  ).map(renderer => [renderer.dataset.parentRpid!, renderer]))
  const retained = new Set<string>()
  // 新增的占位也继续补齐已知父链；ID 去重同时阻止循环缓存无限扩展。
  for (let index = 0; index < nodes.length; index++) {
    const child = nodes[index]
    const rpid = child.parentRpid
    if (isCommentReplyTreeRootParent(rpid, child.rootRpid, child.rpid) || !rpid || nodeByRpid.has(rpid))
      continue

    const meta = metaByRpid.get(rpid)
    const authorName = meta?.authorName ?? getReplyAtAuthorFromMessage(getCommentReplyData(child.renderer))
    let renderer = existing.get(rpid)
    if (!renderer) {
      renderer = document.createElement('div')
      renderer.className = 'bewly-comment-missing-parent'
      renderer.dataset.parentRpid = rpid
      const body = document.createElement('div')
      body.className = 'bewly-comment-missing-parent__body'
      const avatar = document.createElement('span')
      avatar.className = 'bewly-comment-missing-parent__avatar'
      avatar.textContent = '?'
      avatar.setAttribute('aria-hidden', 'true')
      const text = document.createElement('span')
      text.className = 'bewly-comment-missing-parent__text'
      body.append(avatar, text)
      renderer.append(body)
    }
    const text = renderer.querySelector<HTMLElement>('.bewly-comment-missing-parent__text')!
    // 缓存已提供原正文时直接载入父评论，不能仍标记为「不在本页」。
    const content = `${authorName ? `@${authorName} · ` : ''}${meta?.messageText || MISSING_PARENT_LABEL}`
    if (text.textContent !== content)
      text.textContent = content
    renderer.toggleAttribute('data-cached', Boolean(meta?.messageText))
    const avatar = renderer.querySelector<HTMLElement>('.bewly-comment-missing-parent__avatar')!
    const avatarUrl = typeof meta?.avatarUrl === 'string' && /^(?:https?:)?\/\//.test(meta.avatarUrl)
      ? meta.avatarUrl
      : null
    if (meta?.messageText && avatarUrl) {
      let image = avatar.querySelector('img')
      if (!image) {
        image = document.createElement('img')
        image.alt = ''
        avatar.replaceChildren(image)
      }
      if (image.getAttribute('src') !== avatarUrl)
        image.setAttribute('src', avatarUrl)
    }
    else {
      const avatarText = meta?.messageText ? authorName?.slice(0, 1) || '·' : '?'
      if (avatar.textContent !== avatarText)
        avatar.textContent = avatarText
    }
    if (renderer.parentElement !== replyContainer)
      replyContainer.append(renderer)
    retained.add(rpid)
    const parent: CommentReplyTreeNode = {
      authorName,
      renderer,
      rpid,
      parentRpid: meta?.parentRpid ?? null,
      rootRpid: meta?.rootRpid ?? child.rootRpid,
      ctime: meta?.ctime ?? child.ctime,
      originalOrder: child.originalOrder,
      children: [],
      directParentVisible: true,
      directParentAuthorName: null,
      directParentMessageText: null,
    }
    nodeByRpid.set(rpid, parent)
    nodes.push(parent)
  }
  existing.forEach((renderer, rpid) => {
    if (!retained.has(rpid))
      renderer.remove()
  })
}

function buildCommentReplyTreeOrder(
  nodes: CommentReplyTreeNode[],
  metaByRpid: Map<string, CommentReplyTreeCachedMeta> = new Map(),
): Array<{
  depth: number
  node: CommentReplyTreeNode
}> {
  const nodeByRpid = new Map<string, CommentReplyTreeNode>()
  nodes.forEach((node) => {
    if (node.rpid && !nodeByRpid.has(node.rpid))
      nodeByRpid.set(node.rpid, node)
  })

  const rootNodes: CommentReplyTreeNode[] = []
  nodes.forEach((node) => {
    // 当前页没有直接父节点时，沿缓存的 parent 链挂到最近可见祖先
    const resolved = resolveCommentReplyTreeParentNode(node, nodeByRpid, metaByRpid)
    node.directParentVisible = resolved.directParentVisible
    node.directParentAuthorName = resolved.directParentAuthorName
    node.directParentMessageText = resolved.directParentMessageText
    // 父评昵称未缓存时，从子评正文「回复 @xxx」回退
    if (!node.directParentAuthorName && node.parentRpid && !node.directParentVisible) {
      const replyItem = getCommentReplyData(node.renderer)
      node.directParentAuthorName = getReplyAtAuthorFromMessage(replyItem)
    }
    if (resolved.visualParent)
      resolved.visualParent.children.push(node)
    else
      rootNodes.push(node)
  })

  rootNodes.sort(compareCommentReplyTreeNodes)
  nodes.forEach(node => node.children.sort(compareCommentReplyTreeNodes))

  // Keep every branch contiguous: parent first, then its time-ordered children.
  const orderedNodes: Array<{ depth: number, node: CommentReplyTreeNode }> = []
  const visitedRenderers = new Set<HTMLElement>()
  const visitNode = (node: CommentReplyTreeNode, depth: number) => {
    if (visitedRenderers.has(node.renderer))
      return

    visitedRenderers.add(node.renderer)
    orderedNodes.push({ node, depth: Math.min(depth, MAX_COMMENT_REPLY_TREE_DEPTH) })
    node.children.forEach(child => visitNode(child, depth + 1))
  }

  rootNodes.forEach(node => visitNode(node, 0))
  // 兜底遍历循环引用等没有根的分支，确保每个渲染器都恰好处理一次。
  nodes
    .filter(node => !visitedRenderers.has(node.renderer))
    .sort(compareCommentReplyTreeNodes)
    .forEach(node => visitNode(node, 0))

  return orderedNodes
}

export function updateCommentReplyTree(component: any) {
  pendingCommentReplyTreeLayoutUpdates.delete(component)
  const root = component?.shadowRoot as ShadowRoot | null | undefined
  if (!root)
    return

  commentRepliesRenderers.add(component)
  const treeMode = getCommentReplyTreeMode()
  const paginationEnabled = isCommentReplyLoadMoreEnabled()
  if (commentReplyPaginationModeStates.get(component) !== paginationEnabled) {
    commentReplyPaginationModeStates.set(component, paginationEnabled)
    component.requestUpdate?.()
  }
  if (!paginationEnabled) {
    clearCommentReplyPaginationState(component, true)
  }
  updateCommentReplyPaginationHead(component)
  const existingState = commentReplyTreeStates.get(component)
  const paginationState = commentReplyPaginationStates.get(component)
  const pageCache = getCommentReplyPageCache(component)
  if (pageCache)
    rememberCommentReplyPages(component, pageCache)
  if (treeMode === null && !existingState?.enabled) {
    component.removeAttribute('data-bewly-comment-reply-tree')
    applyCommentReplyContainer(component, false)
    return
  }

  const replyContainer = root.querySelector<HTMLElement>('#expander-contents')
  if (!replyContainer)
    return

  // 在原生「点击查看」旁补充快捷入口；进入分页后改由 paginationItems
  // 提供同一个动作项。控件只在登录且「更多」模式下显示。
  updateCommentReplyExpandAllControl(component)

  const replyRenderers = Array.from(replyContainer.children)
    .filter(isCommentReplyRenderer)
  const state = getCommentReplyTreeState(component)
  // 分页缓存中的其他页不会出现在当前 DOM，但其中的 parent/root 关系
  // 仍应参与树解析，避免切页后出现「评论不在本页或已丢失」的空占位。
  paginationState?.pages.forEach(page => cacheCommentReplyTreeMetaList(state, page))
  getCommentReplyInvisibleIds(component).forEach(rpid => state.replyMetaByRpid.delete(rpid))
  replyRenderers.forEach(renderer => getCommentReplyOriginalOrder(state, renderer))

  // 批量加载时，回复节点本身会先后经历 data、用户信息、IP 标签等多次
  // 更新。节点集合没有变化时无需反复重画整棵树；等新页挂载或批量结束
  // 后再统一计算，避免现有评论随每个 IP 标签的到达而来回缩进。
  const expandAllLoading = Boolean(paginationState?.expandAllLoading)
  const layoutKey = expandAllLoading
    ? getCommentReplyTreeLayoutKey(replyRenderers)
    : ''
  if (treeMode !== null
    && expandAllLoading
    && state.enabled
    && paginationState?.expandAllLayoutKey === layoutKey) {
    updateCommentReplyExpandAllControl(component)
    return
  }
  if (paginationState)
    paginationState.expandAllLayoutKey = expandAllLoading ? layoutKey : undefined

  const enabled = treeMode !== null
  const showGuides = treeMode === 'lineCollapseMain' || treeMode === 'lineKeepMain'
  // true：收起时折叠所有父节点本体；false：收起时父节点保持显示，仅隐藏子回复
  const collapseParentBody = treeMode === 'lineCollapseMain'
  const containerEnabled = enabled && isCommentReplyContainerEnabled()
  component.toggleAttribute('data-bewly-comment-reply-tree', enabled)
  applyCommentReplyContainer(component, containerEnabled)
  /*
   * 容器模式不再绘制主评论那条线，根分支的 −/+ 也就没有入口。
   * 必须在应用可见性之前复位，否则此前收起过的楼层会一直隐藏且无法展开。
   */
  if (containerEnabled) {
    state.collapsedNodeKeys.delete(COMMENT_REPLY_TREE_ROOT_KEY)
    // 根级「收起后续」也失去了展开入口；保留分支内部仍可操作的折叠。
    const rootTailPrefix = getCommentReplyTailCollapseKey(COMMENT_REPLY_TREE_ROOT_KEY, '')
    for (const key of state.collapsedTailKeys) {
      if (key.startsWith(rootTailPrefix))
        state.collapsedTailKeys.delete(key)
    }
  }

  if (!enabled) {
    disconnectCommentReplyTreeResizeObserver(state)
    component.style.removeProperty('--bew-comment-reply-indent-step')
    removeCommentReplyTreeGuides(component, replyContainer)
    replyContainer.querySelectorAll('.bewly-comment-missing-parent').forEach(node => node.remove())
    state.collapsedNodeKeys.clear()
    state.collapsedTailKeys.clear()
    if (state.enabled) {
      const originalOrder = [...replyRenderers].sort((a, b) => (
        getCommentReplyOriginalOrder(state, a) - getCommentReplyOriginalOrder(state, b)
      ))
      setCommentReplyRendererOrder(replyRenderers, originalOrder, replyContainer)
    }

    replyRenderers.forEach((replyRenderer) => {
      delete replyRenderer.dataset.bewlyCommentReplyDepth
      delete replyRenderer.dataset.bewlyCommentReplyHidden
      delete replyRenderer.dataset.bewlyCommentReplyCollapsed
      replyRenderer.style.removeProperty('--bew-comment-reply-indent')
      replyRenderer.style.removeProperty('--bew-comment-reply-order')
      setCommentReplyAtPrefixHidden(replyRenderer, false)
      clearCommentReplyOffpageParentLabel(replyRenderer)
    })
    delete getCommentReplyTreeRootRenderer(component)?.dataset.bewlyCommentReplyCollapsed
    state.enabled = false
    return
  }

  // 仅缩进模式关闭全部折叠
  if (!showGuides) {
    state.collapsedNodeKeys.clear()
    state.collapsedTailKeys.clear()
  }

  observeCommentReplyTreeLayout(component, state, replyContainer)

  const nodes: CommentReplyTreeNode[] = replyRenderers.map((replyRenderer) => {
    const replyItem = getCommentReplyData(replyRenderer)
    // 同步 data + DOM 正文进缓存，翻页后仍可引用父评摘要
    const fromDomMessage = getCommentRendererMessageText(replyRenderer)
    const cachedMeta = cacheCommentReplyTreeMeta(state.replyMetaByRpid, replyItem, { messageText: fromDomMessage })
    const rpid = getReplyRpid(replyItem) ?? null
    // 当前页 data 偶发缺字段时回退到跨页缓存
    const parentRpid = getReplyParentRpid(replyItem) ?? cachedMeta?.parentRpid ?? null
    const rootRpid = getReplyRootRpid(replyItem) ?? cachedMeta?.rootRpid ?? null
    return {
      authorName: getReplyAuthorName(replyItem) ?? cachedMeta?.authorName ?? null,
      renderer: replyRenderer,
      rpid,
      parentRpid: isCommentReplyTreeRootParent(parentRpid, rootRpid, rpid) ? null : parentRpid,
      rootRpid,
      ctime: getCommentReplyCtime(replyItem) ?? cachedMeta?.ctime ?? null,
      originalOrder: getCommentReplyOriginalOrder(state, replyRenderer),
      children: [],
      directParentVisible: true,
      directParentAuthorName: null,
      directParentMessageText: null,
    }
  })

  // DOM 兜底数据也可能来自已隐藏的回复。
  getCommentReplyInvisibleIds(component).forEach(rpid => state.replyMetaByRpid.delete(rpid))
  addMissingCommentReplyTreeParents(nodes, state.replyMetaByRpid, replyContainer)
  const orderedNodes = buildCommentReplyTreeOrder(nodes, state.replyMetaByRpid)
  const rootNodes = orderedNodes
    .filter(({ depth }) => depth === 0)
    .map(({ node }) => node)
  if (expandAllLoading && paginationState && paginationState.frozenTreeIndentStep === undefined) {
    // 按最大支持深度预留空间，保证后续页出现更深层回复时也不需要
    // 重新缩放已有节点；批量结束后再恢复正常的自适应计算。
    paginationState.frozenTreeIndentStep = getCommentReplyTreeIndentStep(
      replyContainer,
      orderedNodes,
      MAX_COMMENT_REPLY_TREE_DEPTH,
    )
  }
  const indentStep = expandAllLoading && paginationState?.frozenTreeIndentStep !== undefined
    ? paginationState.frozenTreeIndentStep
    : getCommentReplyTreeIndentStep(replyContainer, orderedNodes)
  component.style.setProperty('--bew-comment-reply-indent-step', `${indentStep}px`)
  orderedNodes.forEach(({ depth, node }) => {
    node.renderer.dataset.bewlyCommentReplyDepth = String(depth)
    node.renderer.style.setProperty('--bew-comment-reply-indent', getCommentReplyIndent(depth))
  })
  updateCommentReplyTreeVisibility(component, state, orderedNodes, rootNodes, collapseParentBody)
  const movedReplyNodes = setCommentReplyRendererOrder(
    nodes.map(node => node.renderer),
    orderedNodes.map(({ node }) => node.renderer),
    replyContainer,
  )
  // 本次重排已基于当前 DOM 完成，丢弃自身移动产生的记录，避免多排一帧。
  if (movedReplyNodes)
    state.replyContainerMutationObserver?.takeRecords()
  // 父节点展示：
  // - 直接父在本页：引导线/缩进表达层级；线条模式隐藏正文「回复 @xxx」
  // - 直接父不在本页且有正文缓存：引用卡展示原正文
  // - 直接父不在本页无正文但有 parent rpid：紧凑「回复 @… + 不在本页」
  orderedNodes.forEach(({ node }) => {
    const parentOffpage = Boolean(node.parentRpid && !node.directParentVisible)
    const hasCachedBody = Boolean(node.directParentMessageText?.trim())
    // 有正文缓存 或 仅有离页父 ID 都展示我们的标注
    const showOffpageLabel = Boolean(parentOffpage && (hasCachedBody || node.parentRpid))
    // 展示自有标注时隐藏原生前缀，避免「回复 @」重复
    const hideNativePrefix = showOffpageLabel
      ? true
      : (showGuides && !parentOffpage)
    setCommentReplyAtPrefixHidden(node.renderer, hideNativePrefix)
    updateCommentReplyOffpageParentLabel(node.renderer, {
      authorName: node.directParentAuthorName,
      messageText: node.directParentMessageText,
      parentRpid: node.parentRpid,
      show: showOffpageLabel,
    })
  })
  if (showGuides) {
    renderCommentReplyTreeGuides(
      component,
      state,
      replyContainer,
      orderedNodes,
      rootNodes,
      collapseParentBody,
    )
  }
  else {
    removeCommentReplyTreeGuides(component, replyContainer)
  }
  syncCommentReplyFooterStuckState(component, replyContainer)
  updateCommentReplyExpandAllControl(component)
  state.enabled = true
}

export function refreshCommentReplyTrees() {
  commentRepliesRenderers.forEach((component) => {
    if (!component?.isConnected) {
      // 原生收起可能暂时移除同一组件实例，保留其已加载页。
      suspendCommentReplyPaginationForNativeCollapse(component, true)
      clearCommentReplyTreeState(component)
      return
    }

    updateCommentReplyTree(component)
  })
}

/**
 * 带 #reply{rpid} 的深链会触发 B 站：滚动定位、展开楼中楼、高亮目标评论。
 * 这些步骤常在我们首次画线之后才完成，导致线条错位。在结算窗口内多次重算。
 */
const COMMENT_REPLY_DEEP_LINK_RE = /#reply(\d+)/i
const commentReplyDeepLinkSettleTimers: number[] = []
let commentReplyDeepLinkScrollUntil = 0
let commentReplyDeepLinkScrollScheduled = false

export function getCommentReplyDeepLinkId(): string | null {
  const match = location.hash.match(COMMENT_REPLY_DEEP_LINK_RE)
  return match?.[1] ?? null
}

export function clearCommentReplyDeepLinkSettlement() {
  while (commentReplyDeepLinkSettleTimers.length > 0) {
    const timer = commentReplyDeepLinkSettleTimers.pop()
    if (timer !== undefined)
      window.clearTimeout(timer)
  }
  commentReplyDeepLinkScrollUntil = 0
}

export function scheduleCommentReplyDeepLinkSettlement(reason: 'immediate' | 'hash' = 'hash') {
  if (!getCommentReplyDeepLinkId() || getCommentReplyTreeMode() === null)
    return

  // 单条回复的更新已经按楼层调度，不再因此重绘全页所有回复树。
  if (commentReplyDeepLinkSettleTimers.length > 0 && reason !== 'immediate')
    return

  clearCommentReplyDeepLinkSettlement()
  // 覆盖：首屏渲染、展开楼中楼、滚动动画、高亮样式、图片解码
  const delays = reason === 'immediate'
    ? [0, 50, 120, 280, 500, 900, 1500, 2500, 4000]
    : [0, 100, 300, 600, 1000, 1800, 3000, 5000]
  commentReplyDeepLinkScrollUntil = Date.now() + Math.max(...delays) + 500

  delays.forEach((delay, index) => {
    let timer = 0
    timer = window.setTimeout(() => {
      const timerIndex = commentReplyDeepLinkSettleTimers.indexOf(timer)
      if (timerIndex >= 0)
        commentReplyDeepLinkSettleTimers.splice(timerIndex, 1)

      // 深链结算时允许更多锚点重试
      commentRepliesRenderers.forEach((component) => {
        const state = commentReplyTreeStates.get(component)
        if (state)
          state.layoutRetryCount = 0
      })
      refreshCommentReplyTrees()
      if (index === delays.length - 1)
        notifyCommentReplyDeepLinkMiss(getCommentReplyDeepLinkId())
    }, delay)
    commentReplyDeepLinkSettleTimers.push(timer)
  })
}

function onCommentReplyDeepLinkScrollOrResize() {
  if (
    Date.now() > commentReplyDeepLinkScrollUntil
    || !getCommentReplyDeepLinkId()
    || getCommentReplyTreeMode() === null
  ) {
    return
  }
  if (commentReplyDeepLinkScrollScheduled)
    return
  commentReplyDeepLinkScrollScheduled = true
  requestAnimationFrame(() => {
    commentReplyDeepLinkScrollScheduled = false
    refreshCommentReplyTrees()
  })
}

export function initDeepLinkListeners() {
  window.addEventListener('hashchange', () => {
    clearCommentReplyDeepLinkSettlement()
    if (getCommentReplyDeepLinkId())
      scheduleCommentReplyDeepLinkSettlement('hash')
  })
  window.addEventListener('scroll', onCommentReplyDeepLinkScrollOrResize, { passive: true, capture: true })
  window.addEventListener('resize', onCommentReplyDeepLinkScrollOrResize, { passive: true })
  // 部分浏览器滚动结束事件
  window.addEventListener('scrollend', onCommentReplyDeepLinkScrollOrResize, { passive: true, capture: true } as AddEventListenerOptions)

  if (getCommentReplyDeepLinkId())
    scheduleCommentReplyDeepLinkSettlement('immediate')
}
