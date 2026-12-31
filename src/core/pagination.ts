import type { CommentReplyInteractionState, CommentReplyLayoutReservation, CommentReplyPaginationState } from './constants'
import type { CommentReplyPageCache } from './pageCache'
import { getCommentReplyTreeMode, isCommentReplyLoadMoreEnabled } from '../settings'
import { resolveMergedCommentReplyFold, resolvePendingCommentReplyFoldTransition, sanitizeCommentReplyFoldForCache } from '../shared/treeGeometry'
import { showErrorToast } from '../ui/status'
import {
  ALL_PAGES_TEXT,
  buildPaginationPageNumberText,
  buildPaginationPageTotalText,
  COMMENT_REPLIES_DISCONNECT_PATCHED,
  COMMENT_REPLY_BATCH_PAGE_LIMIT,
  COMMENT_REPLY_EXPAND_ALL_ID,
  COMMENT_REPLY_EXPAND_ALL_IDX,
  COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE,
  COMMENT_REPLY_PAGE_HEAD_ID,
  COMMENT_REPLY_PAGE_SELECT_ID,
  COMMENT_REPLY_PAGINATION_PATCHED,
  commentReplyPaginationStates,
  commentReplyTreeEpochs,
  EXPAND_ALL_TEXT,
  LOAD_MORE_TEXT,
  LOADING_TEXT,
  SCRIPT_NAME,
  SELECT_REPLY_PAGE_TEXT,
} from './constants'
import {
  findCommentComponentLifecycleMethod,
  findCommentPropertyDescriptor,
  findCommentRepliesRendererHost,
  getCommentReplyData,
  getCommentReplyDataScope,
  getCommentReplyInvisibleIds,
  getCommentReplyPaginationIdentity,
  getCommentReplyUserScope,
  getReplyRpid,
  isCommentReplyRenderer,
} from './dom'
import { getCommentReplyPageCache } from './pageCache'
import {
  clearCommentReplyTreeState,
  rememberCommentReplyRelations,
  updateCommentReplyTree,
} from './tree'

interface CommentReplyConfirmedSnapshot {
  scope: string
  page: number
  list: any[]
  fold: any | null
}

interface CommentReplyActiveListBaseline {
  scope: string
  list: unknown
  interactions?: Map<string, CommentReplyInteractionState>
}

interface CommentReplyRequestQueue {
  /** 每次新请求、原生收起或失效操作递增；用于取消排队中的旧意图并识别过期在途请求。 */
  epoch: number
  /** 同一 renderer 的串行执行链尾（永远 fulfilled，失败不卡队）。 */
  tail: Promise<void> | null
  /** 当前已入队且尚未完成结算的请求数，用于阻塞中间态缓存写入。 */
  pendingCount: number
  /** 当前在途原生 getList 的 list 基准与期间本地交互，用于区分扩展回写与原站写入。 */
  activeListBaseline?: CommentReplyActiveListBaseline
  /** 最近一次原生 handleRevert 后的收起态快照，供累计与分页模式迟到请求恢复。 */
  revertedSnapshot?: {
    scope: string
    list: any[]
  }
}

const commentReplyRendererDataScopes = new WeakMap<object, string>()
const commentReplyConfirmedSnapshots = new WeakMap<object, CommentReplyConfirmedSnapshot>()
const commentReplyRequestQueues = new WeakMap<object, CommentReplyRequestQueue>()
const commentReplyFoldHooked = new WeakSet<object>()
const commentReplyActiveInFlightFolds = new WeakSet<object>()
const commentReplySettledInFlightFolds = new WeakSet<object>()

export function updateCommentReplyPaginationHead(component: any) {
  const head = component?.shadowRoot?.querySelector('#pagination-head') as HTMLElement | null | undefined
  if (!head)
    return
  const totalPage = getCommentReplyTotalPage(component)
  if (component.showPagination !== true || totalPage <= 1 || typeof component.handleChangePage !== 'function') {
    restoreCommentReplyPaginationHead(component)
    return
  }

  // 单独渲染完整分页头，不改写 Lit 管理的文本（原生可能把总页数放在同一节点）。
  let pageHead = head.parentElement?.querySelector<HTMLElement>(`#${COMMENT_REPLY_PAGE_HEAD_ID}`)
  if (!pageHead) {
    pageHead = document.createElement('span')
    pageHead.id = COMMENT_REPLY_PAGE_HEAD_ID
    head.after(pageHead)
  }
  let select = pageHead.querySelector<HTMLSelectElement>(`#${COMMENT_REPLY_PAGE_SELECT_ID}`)
  if (!select) {
    select = document.createElement('select')
    select.id = COMMENT_REPLY_PAGE_SELECT_ID
    select.addEventListener('click', event => event.stopPropagation())
    select.addEventListener('change', (event) => {
      event.stopPropagation()
      void jumpToCommentReplyPage(component, Number((event.currentTarget as HTMLSelectElement).value))
    })
    pageHead.append(select, document.createElement('span'))
  }
  const state = commentReplyPaginationStates.get(component)
  const allExpanded = state?.allRepliesExpanded === true
  const optionsKey = `${totalPage}|${allExpanded}`
  if (select.dataset.optionsKey !== optionsKey) {
    const options = document.createDocumentFragment()
    if (allExpanded) {
      const option = document.createElement('option')
      option.value = ''
      option.textContent = ALL_PAGES_TEXT
      option.disabled = true
      option.hidden = true
      options.appendChild(option)
    }
    for (let page = 1; page <= totalPage; page += 1) {
      const option = document.createElement('option')
      option.value = String(page)
      option.textContent = buildPaginationPageNumberText(page)
      options.appendChild(option)
    }
    select.replaceChildren(options)
    select.dataset.optionsKey = optionsKey
  }
  select.value = allExpanded ? '' : String(Number(component.currentPage) || 1)
  select.disabled = Boolean(state?.loading || state?.expandAllLoading || component.showSpinner)
  select.title = SELECT_REPLY_PAGE_TEXT
  select.setAttribute('aria-label', select.title)
  const totalLabel = buildPaginationPageTotalText(totalPage)
  const summary = select.nextElementSibling
  if (summary && summary.textContent !== totalLabel)
    summary.textContent = totalLabel
}

export function restoreCommentReplyPaginationHead(component: any) {
  const head = component?.shadowRoot?.querySelector('#pagination-head') as HTMLElement | null | undefined
  if (!head)
    return
  head.parentElement?.querySelector(`#${COMMENT_REPLY_PAGE_HEAD_ID}`)?.remove()
}

export function rememberCommentReplyPages(renderer: any, cache: CommentReplyPageCache) {
  const currentScope = getCommentReplyDataScope(renderer)
  const ownerScope = commentReplyRendererDataScopes.get(renderer)
  // 身份或账号变更后、新身份尚未完成有效请求前，renderer 上的 list/fold 仍属旧身份，禁止写入新缓存。
  if (ownerScope && ownerScope !== currentScope)
    return
  if (!ownerScope)
    commentReplyRendererDataScopes.set(renderer, currentScope)

  const state = commentReplyPaginationStates.get(renderer)
  const invisibleIds = getCommentReplyInvisibleIds(renderer)
  if (invisibleIds.size) {
    cache.updateReplies(replies =>
      replies.filter(reply => !invisibleIds.has(getReplyRpid(reply) ?? '')),
    )
  }
  if (
    renderer.showPagination !== true
    || renderer.showSpinner
    || state?.loading
    || hasActiveCommentReplyRequest(renderer)
  ) {
    return
  }
  const page = Number(renderer.currentPage) || 1
  const isMergedView = state?.mergedList === renderer.list
  // 累计列表并非完整单页，不能当作当前页写进缓存。
  const replies = isMergedView ? state?.pages.get(page) : renderer.list
  if (Array.isArray(replies)) {
    // 原生组件可能原地修改 list，缓存保留独立的单页数组。
    const visible = replies.filter(reply => !invisibleIds.has(getReplyRpid(reply) ?? ''))
    const hasFoldProperty = 'fold' in renderer
    let foldMeta: { hasFoldMeta: boolean, fold: any | null } | undefined
    if (hasFoldProperty) {
      if (isMergedView) {
        if (state?.pageFolds?.has(page)) {
          const pageFold = state.pageFolds.get(page)
          const syncedFold
            = pageFold
              && renderer.fold
              && !renderer.fold.loading
              && pageFold.paginationStr
              && pageFold.paginationStr === renderer.fold.paginationStr
              ? renderer.fold
              : pageFold
          foldMeta = {
            hasFoldMeta: true,
            fold: renderer.user ? sanitizeCommentReplyFoldForCache(syncedFold) : null,
          }
        }
        else {
          foldMeta = { hasFoldMeta: false, fold: null }
        }
      }
      else {
        foldMeta = {
          hasFoldMeta: true,
          fold: renderer.user ? sanitizeCommentReplyFoldForCache(renderer.fold) : null,
        }
      }
    }
    cache.remember(page, visible, foldMeta)
    rememberCommentReplyRelations(renderer, visible)
  }
}

/** 选页后只展示目标页，释放累计旧页前保留相邻页，避免随后空闲预取重复请求。 */
function preserveAdjacentCommentReplyPages(
  renderer: any,
  state: CommentReplyPaginationState,
  cache: CommentReplyPageCache | undefined,
  targetPage: number,
  invisibleIds: Set<string>,
) {
  if (!cache)
    return
  const hasFoldProperty = 'fold' in renderer
  for (const neighborPage of [targetPage - 1, targetPage + 1]) {
    const existing = cache.getEntry(neighborPage)
    const neighborFold = hasFoldProperty ? state.pageFolds?.get(neighborPage) : undefined
    const hasNewerLoadedFold = Boolean(
      hasFoldProperty && neighborFold?.loaded && !existing?.fold?.loaded,
    )
    if (existing && (!hasFoldProperty || (existing.hasFoldMeta && !hasNewerLoadedFold)))
      continue
    const neighbor = state.pages.get(neighborPage)
    if (!Array.isArray(neighbor))
      continue
    const visible = restoreCommentReplyInteractionState(
      state,
      invisibleIds.size
        ? neighbor.filter(reply => !invisibleIds.has(getReplyRpid(reply) ?? ''))
        : neighbor.slice(),
    )
    const foldMeta = hasFoldProperty
      ? state.pageFolds?.has(neighborPage)
        ? {
            hasFoldMeta: true,
            fold: renderer.user
              ? sanitizeCommentReplyFoldForCache(state.pageFolds.get(neighborPage))
              : null,
          }
        : { hasFoldMeta: false, fold: null }
      : undefined
    cache.remember(neighborPage, visible, foldMeta)
    rememberCommentReplyRelations(renderer, visible)
  }
}

async function jumpToCommentReplyPage(renderer: any, page: number) {
  const identity = getCommentReplyPaginationIdentity(renderer)
  const userScope = getCommentReplyUserScope(renderer)
  const currentScope = `${identity}|${userScope}`
  const ownerScope = commentReplyRendererDataScopes.get(renderer)
  const existingState = commentReplyPaginationStates.get(renderer)
  const scopeChanged = Boolean(
    (ownerScope && ownerScope !== currentScope)
    || (existingState
      && (existingState.identity !== identity || existingState.userScope !== userScope)),
  )
  let state = existingState
  if (isCommentReplyLoadMoreEnabled()) {
    state = getCommentReplyPaginationState(renderer)
  }
  else if (scopeChanged && state) {
    // 模式和账号可能在同一帧变化，不能命中旧账号尚未清理的累计页。
    clearCommentReplyPaginationState(renderer, false)
    state = undefined
  }
  if (
    !Number.isInteger(page)
    || page < 1
    || page > getCommentReplyTotalPage(renderer)
    || renderer.showPagination !== true
    || renderer.showSpinner
    || state?.loading
    || state?.expandAllLoading
  ) {
    updateCommentReplyPaginationHead(renderer)
    return
  }
  if (scopeChanged && 'fold' in renderer)
    renderer.fold = null
  const previousPage = Number(renderer.currentPage) || 1
  const cache = getCommentReplyPageCache(renderer)
  if (cache) {
    if (!scopeChanged)
      rememberCommentReplyPages(renderer, cache)
    // 用户选页优先于后台预取；迟到的旧请求不能覆盖选中的页。
    cache.stop()
  }
  if (page === previousPage && !state?.mergedList && !scopeChanged) {
    if (!renderer.user && 'fold' in renderer)
      renderer.fold = null
    updateCommentReplyPaginationHead(renderer)
    prefetchAdjacentCommentReplyPages(renderer)
    return
  }
  const scrollSnapshot = captureCommentReplyScrollSnapshot(renderer)
  const queue = getCommentReplyRequestQueue(renderer)
  // 已访问过的页直接从缓存恢复，避免再次请求时 B 站暂时只返回当前页，
  // 也避免切页过程中旧回复短暂消失导致树关系被判定为「不在本页」。
  // 折叠元数据未知时回退原生请求，避免误清空原生折叠入口。
  {
    const hasFoldProperty = 'fold' in renderer
    const cachedEntry = cache?.getEntry(page)
    const statePage = state?.pages.get(page)
    const hasStateFold = Boolean(state?.pageFolds?.has(page))
    const cachedPage = cachedEntry?.replies ?? statePage
    const foldMetaKnown = !hasFoldProperty
      ? true
      : Boolean(cachedEntry?.hasFoldMeta || hasStateFold)
    if (cachedPage && foldMetaKnown) {
      const invisibleIds = getCommentReplyInvisibleIds(renderer)
      const visiblePage = cachedPage.filter(
        reply => !invisibleIds.has(getReplyRpid(reply) ?? ''),
      )
      const restoredPage = state
        ? restoreCommentReplyInteractionState(state, visiblePage)
        : visiblePage
      const rawFold = hasStateFold
        ? state?.pageFolds?.get(page)
        : cachedEntry?.hasFoldMeta
          ? cachedEntry.fold
          : null
      const restoredFold
        = hasFoldProperty && renderer.user ? sanitizeCommentReplyFoldForCache(rawFold) : null
      if (state) {
        // 选页后只展示目标页；释放累计旧页前保留相邻页进单页缓存，避免随后空闲预取重复请求。
        preserveAdjacentCommentReplyPages(renderer, state, cache, page, invisibleIds)
        state.pages.clear()
        state.pages.set(page, restoredPage)
        state.pageFolds?.clear()
        if (hasFoldProperty)
          (state.pageFolds ??= new Map()).set(page, restoredFold)
        state.currentPage = page
        state.mergedList = restoredPage
        state.mergedFold = hasFoldProperty ? restoredFold : undefined
        state.allRepliesExpanded = false
      }
      renderer.currentPage = page
      renderer.list = restoredPage
      if (hasFoldProperty)
        renderer.fold = restoredFold
      queue.epoch += 1
      queue.revertedSnapshot = undefined
      commentReplyRendererDataScopes.set(renderer, currentScope)
      commentReplyConfirmedSnapshots.set(renderer, {
        scope: currentScope,
        page,
        list: restoredPage,
        fold: hasFoldProperty ? restoredFold : null,
      })
      renderer.requestUpdate?.()
      scheduleCommentReplyPaginationTreeUpdate(renderer)
      restoreCommentReplyScrollSnapshot(scrollSnapshot)
      updateCommentReplyPaginationHead(renderer)
      prefetchAdjacentCommentReplyPages(renderer)
      return
    }
  }
  if (isCommentReplyLoadMoreEnabled() && state) {
    state.pageJump = {
      previousPage,
      allRepliesExpanded: state?.allRepliesExpanded,
    }
  }
  else if (!scopeChanged && !queue.pendingCount && Array.isArray(renderer.list)) {
    // 脚本可能接管已展开的原生分页。首次选页也要能恢复原页，并保留请求期间的点赞和折叠操作。
    commentReplyConfirmedSnapshots.set(renderer, {
      scope: currentScope,
      page: previousPage,
      list: renderer.list.slice(),
      fold: renderer.user ? renderer.fold ?? null : null,
    })
  }
  // 原生 handleChangePage 会同步发起 getList 并推进序号。被取代的操作不再回滚、提示或校正滚动。
  let requestEpoch: number | undefined
  const isCurrentJump = () => renderer.isConnected
    && currentScope === getCommentReplyDataScope(renderer)
    && (requestEpoch === undefined || queue.epoch === requestEpoch)
  try {
    // 原生分页可能忽略同页请求，但账号或楼层变化后，同一页码也要重新取数。
    const result = scopeChanged && page === previousPage && typeof renderer.getList === 'function'
      ? renderer.getList()
      : renderer.handleChangePage({ idx: page - 1, clickable: true })
    requestEpoch = queue.epoch
    updateCommentReplyPaginationHead(renderer)
    await result
    if (isCurrentJump() && state?.loading)
      await state.loading
  }
  catch (error) {
    if (!isCurrentJump())
      return
    if (!isCommentReplyLoadMoreEnabled() && renderer.showPagination === true)
      restoreAfterFailedCommentReplyRequest(renderer)
    console.warn(`[${SCRIPT_NAME}] Failed to change comment reply page.`, error)
    showErrorToast(`第 ${page} 页回复加载失败，请稍后重试`)
  }
  finally {
    if (!isCurrentJump()) {
      scrollSnapshot.controller.abort()
    }
    else {
      if (state)
        state.pageJump = undefined
      restoreCommentReplyScrollSnapshot(scrollSnapshot)
      updateCommentReplyPaginationHead(renderer)
      if (Number(renderer.currentPage) === page && !renderer.showSpinner)
        prefetchAdjacentCommentReplyPages(renderer)
    }
  }
}

function prefetchAdjacentCommentReplyPages(renderer: any) {
  const cache = getCommentReplyPageCache(renderer)
  if (!cache || getCommentReplyTreeMode() === null)
    return
  rememberCommentReplyPages(renderer, cache)
  const identity = getCommentReplyPaginationIdentity(renderer)
  const userScope = getCommentReplyUserScope(renderer)
  const [oid, type, root] = identity.split('|')
  const currentPage = Number(renderer.currentPage) || 1
  const isActive = () => renderer.isConnected
    && !document.hidden
    && !renderer.showSpinner
    && !commentReplyPaginationStates.get(renderer)?.expandAllLoading
    && (Number(renderer.currentPage) || 1) === currentPage
    && renderer.showPagination === true
    && getCommentReplyTreeMode() !== null
    && identity === getCommentReplyPaginationIdentity(renderer)
    && userScope === getCommentReplyUserScope(renderer)
  const refreshParents = (replies?: any[]) => {
    if (!isActive() || commentReplyPaginationStates.get(renderer)?.loading)
      return
    const missing = renderer.shadowRoot?.querySelectorAll('.bewly-comment-missing-parent') as NodeListOf<HTMLElement> | undefined
    if (!missing?.length)
      return
    const loadedIds = replies ? new Set(replies.map(getReplyRpid)) : undefined
    if (loadedIds && !Array.from(missing).some(node => loadedIds.has(node.dataset.parentRpid ?? '')))
      return
    const snapshot = captureCommentReplyScrollSnapshot(renderer)
    updateCommentReplyTree(renderer)
    restoreCommentReplyScrollSnapshot(snapshot)
  }
  void cache.prefetch(
    { oid, type, root, currentPage, totalPage: getCommentReplyTotalPage(renderer), hasUser: Boolean(renderer.user) },
    isActive,
    (replies) => {
      rememberCommentReplyRelations(renderer, replies)
      refreshParents(replies)
    },
  )
    .catch((error: unknown) => console.warn(`[${SCRIPT_NAME}] Failed to cache adjacent reply pages.`, error))
    .finally(() => refreshParents())
  refreshParents()
}

export function clearCommentReplyPaginationState(renderer: any, restoreCurrentPage: boolean) {
  const state = commentReplyPaginationStates.get(renderer)
  if (!state)
    return
  const scope = `${state.identity}|${state.userScope}`
  const scopeChanged = scope !== getCommentReplyDataScope(renderer)
  const isMergedView = state.mergedList && renderer.list === state.mergedList
  // 切换模式时只清除仍由旧身份持有的累计列表，不能把旧单页确认为新身份的快照。
  if (scopeChanged && isMergedView)
    renderer.list = []
  const original = state.pages.get(state.currentPage)
  if (restoreCurrentPage && !scopeChanged && isMergedView && original) {
    const restoredList = original.slice()
    renderer.list = restoredList
    if ('fold' in renderer && state.pageFolds?.has(state.currentPage)) {
      const pageFold = state.pageFolds.get(state.currentPage)
      renderer.fold = resolveMergedCommentReplyFold(renderer.fold, pageFold, {
        hasUser: Boolean(renderer.user),
        pageJump: renderer.fold?.paginationStr !== pageFold?.paginationStr,
      })
    }
    commentReplyConfirmedSnapshots.set(renderer, {
      scope,
      page: state.currentPage,
      list: restoredList,
      fold: 'fold' in renderer ? (renderer.user ? renderer.fold : null) : null,
    })
    renderer.requestUpdate?.()
  }
  else if ((scopeChanged || !restoreCurrentPage || !renderer.user) && 'fold' in renderer) {
    // 评论身份/账号切换或登出时立即清空旧折叠区，避免残留到新会话或污染新账号缓存。
    renderer.fold = null
  }
  releaseCommentReplyLayoutReservation(state.pending?.layoutReservation)
  state.pending = undefined
  state.loading = undefined
  state.expandAllLoading = undefined
  state.frozenTreeIndentStep = undefined
  state.expandAllLayoutKey = undefined
  state.mergedFold = undefined
  renderer.removeAttribute?.(COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE)
  renderer.removeAttribute?.('aria-busy')
  state.pages.clear()
  state.pageFolds?.clear()
  commentReplyPaginationStates.delete(renderer)
  // 切换分页模式或评论身份时立即刷新，不再等旧 Promise 结算。
  renderer.requestUpdate?.()
}

/**
 * 结束当前「加载更多」的 UI 会话，但保留已累计页。请求本身由 B 站
 * 组件持有，无法可靠 abort；树分支收起时可恢复迟到结果，原生收起则必须忽略它。
 */
export function invalidateCommentReplyPaginationLoading(renderer: any) {
  const state = commentReplyPaginationStates.get(renderer)
  if (!state || (!state.pending && !state.loading))
    return

  releaseCommentReplyLayoutReservation(state.pending?.layoutReservation)
  if (!state.mergedList && state.pages.size > 0)
    state.mergedList = mergeCommentReplyPaginationPages(state)
  if (state.mergedList)
    renderer.list = state.mergedList
  if ('fold' in renderer && state.pending)
    state.mergedFold = state.pending.beforeFold
  getCommentReplyRequestQueue(renderer).epoch += 1
  state.pending = undefined
  state.loading = undefined
  renderer.requestUpdate?.()
}

export function suspendCommentReplyPaginationForNativeCollapse(
  renderer: any,
  captureCollapsedList: boolean,
) {
  const state = commentReplyPaginationStates.get(renderer)
  if (!state)
    return
  state.suppressInvalidatedResultRestore = true
  state.allRepliesExpanded = false
  state.frozenTreeIndentStep = undefined
  state.expandAllLayoutKey = undefined
  state.mergedFold = undefined
  if (captureCollapsedList && Array.isArray(renderer.list))
    state.collapsedList = renderer.list.slice()
  invalidateCommentReplyPaginationLoading(renderer)
}

function getCommentReplyPaginationState(renderer: any): CommentReplyPaginationState {
  const identity = getCommentReplyPaginationIdentity(renderer)
  const userScope = getCommentReplyUserScope(renderer)
  const currentScope = `${identity}|${userScope}`
  const existing = commentReplyPaginationStates.get(renderer)
  if (existing && existing.identity === identity && existing.userScope === userScope)
    return existing
  if (existing) {
    // 确保记录旧数据归属，防止清空状态后紧接着的缓存写入把旧数据写进新账号缓存。
    if (!commentReplyRendererDataScopes.has(renderer)) {
      commentReplyRendererDataScopes.set(renderer, `${existing.identity}|${existing.userScope}`)
    }
    clearCommentReplyPaginationState(renderer, false)
  }
  else if (!commentReplyRendererDataScopes.has(renderer)) {
    commentReplyRendererDataScopes.set(renderer, currentScope)
  }
  const state: CommentReplyPaginationState = {
    identity,
    userScope,
    pages: new Map(),
    currentPage: Number(renderer.currentPage) || 1,
    allRepliesExpanded: false,
  }
  commentReplyPaginationStates.set(renderer, state)
  return state
}

function mergeCommentReplyPaginationPageFolds(
  state: CommentReplyPaginationState,
  hasUser: boolean,
  excludePage?: number,
): any | null {
  if (!hasUser || !state.pageFolds?.size)
    return null
  let mergedFold: any = null
  for (const [pageNumber, pageFold] of [...state.pageFolds.entries()].sort(([a], [b]) => a - b)) {
    if (excludePage !== undefined && pageNumber === excludePage)
      continue
    mergedFold = resolveMergedCommentReplyFold(mergedFold, pageFold, {
      hasUser,
      pageJump: false,
    })
  }
  return mergedFold
}

function getCommentReplyRequestQueue(renderer: any): CommentReplyRequestQueue {
  let queue = commentReplyRequestQueues.get(renderer)
  if (!queue) {
    queue = { epoch: 0, tail: null, pendingCount: 0 }
    commentReplyRequestQueues.set(renderer, queue)
  }
  return queue
}

function hasActiveCommentReplyRequest(renderer: any): boolean {
  return (commentReplyRequestQueues.get(renderer)?.pendingCount ?? 0) > 0
}

/**
 * 对同一 renderer 的原生列表请求做按实例串行化：
 * - 无前序在途请求时同步启动，零额外微任务开销，保持原站行为；
 * - 有前序在途请求时严格排队等待其完成并清理后再执行，消除同微任务交错与共享 list/fold 覆写；
 * - 任何同步抛出或异步拒绝均不会阻塞队列后续请求，且不阻塞其他 renderer 实例。
 */
function enqueueSerializedCommentReplyRequest<T>(
  queue: CommentReplyRequestQueue,
  run: () => T | Promise<T>,
): T | Promise<T> {
  const prevTail = queue.tail
  queue.pendingCount += 1
  let released = false
  const release = () => {
    if (released)
      return
    released = true
    queue.pendingCount = Math.max(0, queue.pendingCount - 1)
    if (queue.pendingCount === 0)
      queue.tail = null
  }
  const invoke = (): T | Promise<T> => {
    let result: T | Promise<T>
    try {
      result = run()
    }
    catch (error) {
      release()
      throw error
    }
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).then(
        (value) => {
          release()
          return value
        },
        (error) => {
          release()
          throw error
        },
      )
    }
    release()
    return result
  }

  if (!prevTail) {
    const result = invoke()
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      const tail = Promise.resolve(result).then(
        () => undefined,
        () => undefined,
      )
      queue.tail = tail
      void tail.finally(() => {
        if (queue.tail === tail && queue.pendingCount === 0)
          queue.tail = null
      })
    }
    return result
  }

  const queued = prevTail.then(() => invoke())
  const tail = queued.then(
    () => undefined,
    () => undefined,
  )
  queue.tail = tail
  void tail.finally(() => {
    if (queue.tail === tail && queue.pendingCount === 0)
      queue.tail = null
  })
  return queued
}

function hasCommentReplyListChanged(
  currentList: unknown,
  listBeforeCall: unknown,
  listBeforeSnapshot: unknown[] | null,
): boolean {
  if (currentList !== listBeforeCall)
    return true
  if (!Array.isArray(currentList) || listBeforeSnapshot === null)
    return false
  if (currentList.length !== listBeforeSnapshot.length)
    return true
  return currentList.some(
    (reply: any, idx: number) => (getReplyRpid(reply) ?? reply) !== listBeforeSnapshot[idx],
  )
}

function restoreCommentReplyViewMoreRetryIfNeeded(renderer: any) {
  if (
    renderer.showPagination !== true
    && renderer.showViewMore === false
    && (renderer.count === undefined
      || (Array.isArray(renderer.list) && Number(renderer.count) > renderer.list.length))
  ) {
    renderer.showViewMore = true
  }
}

function restoreConfirmedCommentReplySnapshot(
  renderer: any,
  liveScope: string,
  confirmed: CommentReplyConfirmedSnapshot,
) {
  renderer.currentPage = confirmed.page
  renderer.list = confirmed.list
  if ('fold' in renderer) {
    const restoredFold = renderer.user
      ? confirmed.fold
      && typeof confirmed.fold === 'object'
      && commentReplySettledInFlightFolds.has(confirmed.fold)
        ? sanitizeCommentReplyFoldForCache(confirmed.fold)
        : confirmed.fold
      : null
    renderer.fold = restoredFold
  }
  const liveState = commentReplyPaginationStates.get(renderer)
  if (liveState && `${liveState.identity}|${liveState.userScope}` === liveScope) {
    liveState.mergedList = confirmed.list
    if ('fold' in renderer)
      liveState.mergedFold = renderer.fold
  }
  renderer.requestUpdate?.()
}

/** 当前身份的正常请求失败（原站吞错未改写 list）时恢复：有快照回滚快照，无快照保留原生预览并恢复重试入口。 */
function restoreAfterFailedCommentReplyRequest(renderer: any) {
  const liveScope = getCommentReplyDataScope(renderer)
  const confirmed = commentReplyConfirmedSnapshots.get(renderer)
  if (confirmed && confirmed.scope === liveScope) {
    restoreConfirmedCommentReplySnapshot(renderer, liveScope, confirmed)
    return
  }
  const ownerScope = commentReplyRendererDataScopes.get(renderer)
  if (ownerScope && ownerScope !== liveScope && ownerScope !== '__unconfirmed__') {
    // 切换身份后的首次请求失败，上一身份的列表不能作为当前预览。
    renderer.list = []
    if ('fold' in renderer)
      renderer.fold = null
  }
  // 首次展开失败：保留请求前可信的原生预览，不清空 renderer.list，并恢复「点击查看」重试入口，
  // 同时标记未确认以禁止将预览列表登记为完整单页缓存。
  commentReplyRendererDataScopes.set(renderer, '__unconfirmed__')
  const liveState = commentReplyPaginationStates.get(renderer)
  if (liveState && `${liveState.identity}|${liveState.userScope}` === liveScope) {
    liveState.mergedList = undefined
    liveState.mergedFold = undefined
  }
  restoreCommentReplyViewMoreRetryIfNeeded(renderer)
  renderer.requestUpdate?.()
}

/** 已失效请求（收起、跨身份或已被新请求取代）完成后，撤销其对共享 list/fold 的改写。 */
function restoreAfterStaleCommentReplyRequest(renderer: any, queue: CommentReplyRequestQueue) {
  const liveScope = getCommentReplyDataScope(renderer)
  if (queue.revertedSnapshot && queue.revertedSnapshot.scope === liveScope) {
    renderer.list = queue.revertedSnapshot.list.slice()
    if ('fold' in renderer)
      renderer.fold = null
    renderer.requestUpdate?.()
    return
  }
  const confirmed = commentReplyConfirmedSnapshots.get(renderer)
  if (confirmed && confirmed.scope === liveScope) {
    restoreConfirmedCommentReplySnapshot(renderer, liveScope, confirmed)
    return
  }
  // 跨身份过期请求且新身份尚无确认快照：清空旧请求写入的 list 与 fold 并标为未确认，阻止污染新缓存。
  renderer.list = []
  if ('fold' in renderer)
    renderer.fold = null
  commentReplyRendererDataScopes.set(renderer, '__unconfirmed__')
  const liveState = commentReplyPaginationStates.get(renderer)
  if (liveState && `${liveState.identity}|${liveState.userScope}` === liveScope) {
    liveState.mergedList = undefined
    liveState.mergedFold = undefined
  }
  renderer.requestUpdate?.()
}

function onCommentReplyFoldWrite(renderer: any, _previousFold: any, nextFold: any) {
  const state = commentReplyPaginationStates.get(renderer)
  const pending = state?.pending
  if (!pending) {
    // 无在途分页请求时，仅同步已加载态（`nextFold.loaded`）的用户交互/折叠成功结果，
    // 避免失效的迟到 getList 写入同 paginationStr 的未加载初始对象覆盖 state.mergedFold。
    if (nextFold && !nextFold.loading && nextFold.loaded) {
      if (state) {
        if (
          state.mergedFold
          && nextFold.paginationStr
          && state.mergedFold.paginationStr === nextFold.paginationStr
        ) {
          state.mergedFold = nextFold
        }
        state.pageFolds?.forEach((pageFold, pageNumber) => {
          if (
            pageFold
            && nextFold.paginationStr
            && pageFold.paginationStr === nextFold.paginationStr
          ) {
            state.pageFolds?.set(pageNumber, nextFold)
          }
        })
      }
      const confirmed = commentReplyConfirmedSnapshots.get(renderer)
      if (
        confirmed
        && confirmed.scope === getCommentReplyDataScope(renderer)
        && confirmed.fold
        && nextFold.paginationStr
        && confirmed.fold.paginationStr === nextFold.paginationStr
      ) {
        confirmed.fold = nextFold
      }
    }
    return
  }
  pending.beforeFold = resolvePendingCommentReplyFoldTransition(pending.beforeFold, nextFold, {
    beforeFoldStillActive: Boolean(
      pending.beforeFold
      && typeof pending.beforeFold === 'object'
      && commentReplyActiveInFlightFolds.has(pending.beforeFold),
    ),
  })
}

function ensureCommentReplyFoldObserver(renderer: any) {
  if (!renderer || typeof renderer !== 'object' || commentReplyFoldHooked.has(renderer))
    return
  const ownDescriptor = Object.getOwnPropertyDescriptor(renderer, 'fold')
  if (!ownDescriptor || !ownDescriptor.configurable)
    return
  if ('value' in ownDescriptor) {
    let currentValue = ownDescriptor.value
    Object.defineProperty(renderer, 'fold', {
      configurable: true,
      enumerable: ownDescriptor.enumerable ?? true,
      get() {
        return currentValue
      },
      set(value: any) {
        const previousFold = currentValue
        currentValue = value
        onCommentReplyFoldWrite(renderer, previousFold, value)
      },
    })
    commentReplyFoldHooked.add(renderer)
  }
  else if (typeof ownDescriptor.set === 'function') {
    Object.defineProperty(renderer, 'fold', {
      configurable: true,
      enumerable: ownDescriptor.enumerable ?? true,
      get() {
        return ownDescriptor.get ? Reflect.apply(ownDescriptor.get, renderer, []) : undefined
      },
      set(value: any) {
        const previousFold = ownDescriptor.get
          ? Reflect.apply(ownDescriptor.get, renderer, [])
          : undefined
        Reflect.apply(ownDescriptor.set!, renderer, [value])
        onCommentReplyFoldWrite(renderer, previousFold, value)
      },
    })
    commentReplyFoldHooked.add(renderer)
  }
}

function mergeCommentReplyPaginationPages(state: CommentReplyPaginationState): any[] {
  return mergeCommentReplyLists(
    ...[...state.pages.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, page]) => page),
  )
}

function mergeCommentReplyLists(...lists: any[][]): any[] {
  const merged: any[] = []
  const seen = new Set<string>()
  lists.forEach((list) => {
    list.forEach((reply) => {
      const rpid = getReplyRpid(reply)
      if (rpid) {
        if (seen.has(rpid))
          return
        seen.add(rpid)
      }
      merged.push(reply)
    })
  })
  return merged
}

/** 保留第一次出现的位置，但用最后一次出现的数据覆盖同一条回复。 */
function mergeCommentReplyListsPreferringLatest(...lists: any[][]): any[] {
  const merged: any[] = []
  const indexByRpid = new Map<string, number>()
  const indexByReply = new Map<any, number>()
  lists.forEach((list) => {
    list.forEach((reply) => {
      const rpid = getReplyRpid(reply)
      const existingIndex = rpid
        ? indexByRpid.get(rpid)
        : indexByReply.get(reply)
      if (existingIndex !== undefined) {
        merged[existingIndex] = reply
        return
      }
      const index = merged.length
      merged.push(reply)
      if (rpid)
        indexByRpid.set(rpid, index)
      else
        indexByReply.set(reply, index)
    })
  })
  return merged
}

function getCommentReplyInteractionState(component: any): CommentReplyInteractionState | null {
  const reply = getCommentReplyData(component)
  const actionRenderer = component?.localName === 'bili-comment-action-buttons-renderer'
    ? component
    : component?.shadowRoot?.querySelector('bili-comment-action-buttons-renderer')
  if (!actionRenderer) {
    if (!reply)
      return null
    const interaction: CommentReplyInteractionState = {}
    const action = Number(reply.action)
    const like = Number(reply.like)
    if (Number.isFinite(action))
      interaction.action = action
    if (Number.isFinite(like))
      interaction.like = like
    return interaction.action !== undefined || interaction.like !== undefined
      ? interaction
      : null
  }

  const interaction: CommentReplyInteractionState = {}
  if (typeof actionRenderer.isLike === 'boolean' && typeof actionRenderer.isDislike === 'boolean')
    interaction.action = actionRenderer.isLike ? 1 : actionRenderer.isDislike ? 2 : 0

  const likeCount = Number(actionRenderer.likeCount)
  if (Number.isFinite(likeCount))
    interaction.like = likeCount

  return interaction.action !== undefined || interaction.like !== undefined
    ? interaction
    : null
}

function applyCommentReplyInteraction(
  reply: any,
  rpid: string,
  interaction: CommentReplyInteractionState,
): any {
  if (getReplyRpid(reply) !== rpid)
    return reply
  const actionMatches = interaction.action === undefined || Number(reply?.action) === interaction.action
  const likeMatches = interaction.like === undefined || Number(reply?.like) === interaction.like
  if (actionMatches && likeMatches)
    return reply
  return {
    ...reply,
    ...(interaction.action === undefined ? {} : { action: interaction.action }),
    ...(interaction.like === undefined ? {} : { like: interaction.like }),
  }
}

function applyCommentReplyInteractionToList(
  list: any[] | undefined,
  rpid: string,
  interaction: CommentReplyInteractionState,
): any[] | undefined {
  if (!Array.isArray(list))
    return list
  let changed = false
  const nextList = list.map((reply) => {
    const nextReply = applyCommentReplyInteraction(reply, rpid, interaction)
    changed ||= nextReply !== reply
    return nextReply
  })
  return changed ? nextList : list
}

export function syncRenderedCommentReplyInteraction(actionRenderer: any) {
  const reply = getCommentReplyData(actionRenderer)
  const rpid = getReplyRpid(reply)
  const interaction = getCommentReplyInteractionState(actionRenderer)
  const repliesRenderer = findCommentRepliesRendererHost(actionRenderer) as any
  if (!rpid || !interaction || !repliesRenderer)
    return

  const previousList = repliesRenderer.list
  const nextList = applyCommentReplyInteractionToList(previousList, rpid, interaction)
  const currentScope = getCommentReplyDataScope(repliesRenderer)
  const queue = commentReplyRequestQueues.get(repliesRenderer)
  if (nextList !== previousList) {
    repliesRenderer.list = nextList
    if (queue?.activeListBaseline && queue.activeListBaseline.scope === currentScope) {
      // 仅当原站尚未改写 list（仍为上次基准）时推进基准，避免将扩展自身点赞回写误判为原站成功。
      if (queue.activeListBaseline.list === previousList)
        queue.activeListBaseline.list = nextList
      ;(queue.activeListBaseline.interactions ??= new Map()).set(rpid, interaction)
    }
  }
  if (queue?.revertedSnapshot && queue.revertedSnapshot.scope === currentScope) {
    queue.revertedSnapshot.list
      = applyCommentReplyInteractionToList(queue.revertedSnapshot.list, rpid, interaction)
        ?? queue.revertedSnapshot.list
  }
  const confirmed = commentReplyConfirmedSnapshots.get(repliesRenderer)
  if (confirmed && confirmed.scope === currentScope) {
    confirmed.list
      = confirmed.list === previousList && Array.isArray(nextList)
        ? nextList
        : (applyCommentReplyInteractionToList(confirmed.list, rpid, interaction)
          ?? confirmed.list)
  }

  getCommentReplyPageCache(repliesRenderer)?.updateReplies(
    page => applyCommentReplyInteractionToList(page, rpid, interaction) ?? page,
  )
  const state = commentReplyPaginationStates.get(repliesRenderer)
  if (!state)
    return
  const interactionByRpid = state.interactionByRpid ?? new Map()
  interactionByRpid.set(rpid, interaction)
  state.interactionByRpid = interactionByRpid
  // 单页缓存靠引用识别累计列表。点赞后仍须共用同一数组，避免将多页误存为当前页。
  state.mergedList = state.mergedList === previousList
    ? nextList
    : applyCommentReplyInteractionToList(state.mergedList, rpid, interaction)
  state.collapsedList = applyCommentReplyInteractionToList(state.collapsedList, rpid, interaction)
  if (state.pending) {
    state.pending.beforeList = applyCommentReplyInteractionToList(
      state.pending.beforeList,
      rpid,
      interaction,
    ) ?? state.pending.beforeList
  }
  state.pages.forEach((page, pageNumber) => {
    const nextPage = applyCommentReplyInteractionToList(page, rpid, interaction)
    if (nextPage && nextPage !== page)
      state.pages.set(pageNumber, nextPage)
  })
}

function getRenderedCommentReplyData(renderer: any): any[] {
  const root = renderer?.shadowRoot as ShadowRoot | null | undefined
  const container = root?.querySelector<HTMLElement>('#expander-contents')
  if (!container)
    return []
  return Array.from(container.children)
    .filter(isCommentReplyRenderer)
    .map((component) => {
      const reply = getCommentReplyData(component)
      const rpid = getReplyRpid(reply)
      const interaction = getCommentReplyInteractionState(component)
      return reply && rpid && interaction
        ? applyCommentReplyInteraction(reply, rpid, interaction)
        : reply
    })
    .filter((reply): reply is object => Boolean(reply))
}

function captureCommentReplyInteractionState(
  state: CommentReplyPaginationState,
  replies: any[],
) {
  const interactionByRpid = state.interactionByRpid ?? new Map()
  replies.forEach((reply) => {
    const rpid = getReplyRpid(reply)
    if (!rpid)
      return
    const interaction: CommentReplyInteractionState = {}
    if (Number.isFinite(Number(reply?.action)))
      interaction.action = Number(reply.action)
    if (Number.isFinite(Number(reply?.like)))
      interaction.like = Number(reply.like)
    if (interaction.action !== undefined || interaction.like !== undefined)
      interactionByRpid.set(rpid, interaction)
  })
  state.interactionByRpid = interactionByRpid
}

function restoreCommentReplyInteractionState(
  state: CommentReplyPaginationState,
  replies: any[],
): any[] {
  const interactionByRpid = state.interactionByRpid
  if (!interactionByRpid?.size)
    return replies
  return replies.map((reply) => {
    const rpid = getReplyRpid(reply)
    const interaction = rpid ? interactionByRpid.get(rpid) : undefined
    if (!interaction)
      return reply
    const actionMatches = interaction.action === undefined || Number(reply?.action) === interaction.action
    const likeMatches = interaction.like === undefined || Number(reply?.like) === interaction.like
    if (actionMatches && likeMatches)
      return reply
    return {
      ...reply,
      ...(interaction.action === undefined ? {} : { action: interaction.action }),
      ...(interaction.like === undefined ? {} : { like: interaction.like }),
    }
  })
}

function getNewCommentReplyPage(beforeList: any[], loadedList: any[]): any[] {
  const existingRpids = new Set(
    beforeList.map(getReplyRpid).filter((rpid): rpid is string => Boolean(rpid)),
  )
  const existingReplies = new Set(beforeList)
  const newRpids = new Set<string>()
  return loadedList.filter((reply) => {
    const rpid = getReplyRpid(reply)
    if (rpid) {
      if (existingRpids.has(rpid) || newRpids.has(rpid))
        return false
      newRpids.add(rpid)
      return true
    }
    return !existingReplies.has(reply)
  })
}

function getCommentReplyTotalPage(renderer: any): number {
  const totalPage = Number(renderer?.totalPage)
  if (Number.isSafeInteger(totalPage) && totalPage > 0)
    return totalPage
  const count = Number(renderer?.count)
  const pageSize = Number(renderer?.pageSize)
  const estimatedPages = Math.ceil(count / pageSize)
  return pageSize > 0 && Number.isSafeInteger(estimatedPages) && estimatedPages > 0 ? estimatedPages : 1
}

function isCommentReplyPaginationComplete(renderer: any): boolean {
  const totalPage = getCommentReplyTotalPage(renderer)
  const pages = commentReplyPaginationStates.get(renderer)?.pages
  return Boolean(pages && pages.size === totalPage
    && [...pages.keys()].every(page => page >= 1 && page <= totalPage))
}

function getCommentReplyBatchLabel(renderer: any): string {
  const totalPage = getCommentReplyTotalPage(renderer)
  const pages = commentReplyPaginationStates.get(renderer)?.pages
  const loadedPages = pages ? [...pages.keys()].filter(page => page >= 1 && page <= totalPage).length : 0
  return totalPage - loadedPages > COMMENT_REPLY_BATCH_PAGE_LIMIT
    ? `加载 ${COMMENT_REPLY_BATCH_PAGE_LIMIT} 页`
    : EXPAND_ALL_TEXT
}

/** 等待一次 B 站回复请求结算；兼容旧版本组件未返回 Promise 的情况。 */
async function waitForCommentReplyPaginationRequest(
  renderer: any,
  state: CommentReplyPaginationState,
): Promise<void> {
  const loading = state.loading
  if (loading) {
    await loading
    return
  }

  // getList 在少数 B 站版本中不是 async 方法，但会先打开 spinner，
  // 所以短暂轮询状态，避免「展开全部」在请求刚发出时提前结束。
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (state.loading) {
      await state.loading
      return
    }
    // 某些旧版组件没有公开 showSpinner 属性；只有明确回到 false
    // 时才认为请求已结束，避免在 Promise 尚未挂上 state 时提前退出。
    if (renderer?.showSpinner === false)
      return
    await new Promise<void>(resolve => window.setTimeout(resolve, 50))
  }
}

/**
 * 每次顺序加载最多 5 个未加载的回复页，后续点击继续补齐。
 *
 * 必须逐页等待：B 站回复接口按页返回，且组件自身只允许一个在途
 * 请求。复用已 patch 的 getList 可以继续使用去重、树关系缓存和布局
 * 占位逻辑，不会额外发起绕过 B 站组件的请求。
 */
function expandAllCommentReplies(renderer: any): Promise<void> {
  const state = getCommentReplyPaginationState(renderer)
  if (state.expandAllLoading)
    return state.expandAllLoading

  const scope = `${state.identity}|${state.userScope}`
  const isCurrentBatch = () => commentReplyPaginationStates.get(renderer) === state
    && getCommentReplyDataScope(renderer) === scope
    && !state.suppressInvalidatedResultRestore

  getCommentReplyPageCache(renderer)?.stop()
  // 组件临时断开后可能原样挂回，主动批量加载重新开始会话。
  state.suppressInvalidatedResultRestore = false
  state.allRepliesExpanded = false
  state.frozenTreeIndentStep = undefined
  state.expandAllLayoutKey = undefined
  renderer.setAttribute?.(COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE, '')
  renderer.setAttribute?.('aria-busy', 'true')

  const operation = (async () => {
    if (!isCommentReplyLoadMoreEnabled() || !renderer?.user)
      return

    let loadedPages = 0
    const pagesBeforeExpand = new Set(state.pages.keys())
    // 首次展开请求的页也计入本次额度，避免第一次实际加载 6 页。
    // 允许在原生「点击查看」尚未打开分页时直接使用本按钮。
    if (renderer.showPagination !== true) {
      const handleViewMore = renderer.handleViewMore
      if (typeof handleViewMore !== 'function')
        return
      handleViewMore.call(renderer, { stopPropagation() {} })
      await waitForCommentReplyPaginationRequest(renderer, state)
      loadedPages = [...state.pages.keys()].filter(page => !pagesBeforeExpand.has(page)).length
    }

    while (
      isCommentReplyLoadMoreEnabled()
      && renderer.showPagination === true
      && isCurrentBatch()
      && !isCommentReplyPaginationComplete(renderer)
      && loadedPages < COMMENT_REPLY_BATCH_PAGE_LIMIT
    ) {
      const handleChangePage = renderer.handleChangePage
      if (typeof handleChangePage !== 'function')
        break

      // 直接跳页后前面的页可能尚未加载，从最早缺失页补齐。
      let nextPage = 1
      while (state.pages.has(nextPage) && nextPage <= getCommentReplyTotalPage(renderer))
        nextPage += 1
      handleChangePage.call(renderer, {
        idx: nextPage - 1,
        clickable: true,
      })
      await waitForCommentReplyPaginationRequest(renderer, state)
      loadedPages += 1

      // 防止某个版本的原生组件在请求失败后不推进页码而陷入循环。
      if (!state.pages.has(nextPage) && !state.loading)
        break
    }

    // 末页请求返回时账号或楼层可能已经切换，合并列表之前就要检查归属。
    if (!isCurrentBatch())
      return
    state.allRepliesExpanded = Boolean(
      renderer.showPagination === true
      && isCommentReplyPaginationComplete(renderer),
    )
    // 每批完成后合并已加载页；跳页后也能重新显示之前加载的回复。
    if (renderer.showPagination === true && state.pages.size > 0) {
      state.mergedList = restoreCommentReplyInteractionState(state, mergeCommentReplyPaginationPages(state))
      renderer.list = state.mergedList
      commentReplyConfirmedSnapshots.set(renderer, {
        scope,
        page: Number(renderer.currentPage) || state.currentPage,
        list: state.mergedList,
        fold: 'fold' in renderer ? (renderer.user ? renderer.fold : null) : null,
      })
      scheduleCommentReplyPaginationTreeUpdate(renderer)
    }
  })().catch((error) => {
    if (isCurrentBatch())
      throw error
  })

  state.expandAllLoading = operation
  operation.finally(() => {
    if (commentReplyPaginationStates.get(renderer) !== state)
      return
    state.expandAllLoading = undefined
    state.frozenTreeIndentStep = undefined
    state.expandAllLayoutKey = undefined
    renderer.removeAttribute?.(COMMENT_REPLY_EXPAND_ALL_LOADING_ATTRIBUTE)
    renderer.removeAttribute?.('aria-busy')
    renderer.requestUpdate?.()
    requestAnimationFrame(() => {
      if (renderer.isConnected && getCommentReplyTreeMode() !== null) {
        updateCommentReplyPaginationHead(renderer)
        updateCommentReplyTree(renderer)
      }
    })
  }).catch(() => {
    // 调用方会在控制台记录错误；finally 中的状态清理仍需执行。
  })
  return operation
}

export function updateCommentReplyExpandAllControl(renderer: any) {
  const root = renderer?.shadowRoot as ShadowRoot | null | undefined
  if (!root)
    return

  const existing = root.querySelector<HTMLButtonElement>(`#${COMMENT_REPLY_EXPAND_ALL_ID}`)
  const state = commentReplyPaginationStates.get(renderer)
  // 分页状态下按钮由 paginationItems 提供；如果再把 DOM 快捷按钮
  // 插入 pagination-foot，就会出现两个「加载全部」。
  if (renderer.showPagination === true) {
    existing?.remove()
    return
  }
  const canShow = Boolean(
    isCommentReplyLoadMoreEnabled()
    && renderer.user
    && state?.allRepliesExpanded !== true
    && (
      renderer.showViewMore === true
        ? Number(renderer.count) > Number(renderer.pageSize || 0)
        : false
    ),
  )

  if (!canShow) {
    existing?.remove()
    return
  }

  const target = root.querySelector<HTMLElement>('#view-more')
  if (!target)
    return

  const button = existing ?? document.createElement('button')
  button.id = COMMENT_REPLY_EXPAND_ALL_ID
  button.type = 'button'
  button.className = 'bewly-comment-expand-all-replies'
  button.textContent = state?.expandAllLoading
    ? LOADING_TEXT
    : getCommentReplyBatchLabel(renderer)
  button.disabled = Boolean(state?.expandAllLoading)
  button.setAttribute('aria-label', button.textContent)
  button.title = button.textContent
  button.onclick = (event) => {
    event.preventDefault()
    event.stopPropagation()
    void expandAllCommentReplies(renderer).catch((error) => {
      console.warn(`[${SCRIPT_NAME}] Failed to expand all comment replies.`, error)
      showErrorToast('展开全部回复失败，请稍后重试')
    })
  }
  if (button.parentElement !== target)
    target.appendChild(button)
}

interface CommentReplyScrollSnapshot {
  controller: AbortController
  windowX: number
  windowY: number
  anchor: HTMLElement | null
  anchorTop: number
  elements: Array<{ element: HTMLElement, left: number, top: number }>
}

const activeCommentReplyScrollRestores = new WeakMap<HTMLElement, AbortController>()

/** B 站替换回复节点时可能触发 scroll anchoring，切页后恢复原视口位置。 */
function captureCommentReplyScrollSnapshot(renderer: any): CommentReplyScrollSnapshot {
  const elements: CommentReplyScrollSnapshot['elements'] = []
  const anchor = (renderer?.shadowRoot?.querySelector?.(`#${COMMENT_REPLY_PAGE_HEAD_ID}, #pagination-head:not(:has(+ #${COMMENT_REPLY_PAGE_HEAD_ID}))`) as HTMLElement | null) ?? null
  const anchorTop = anchor?.getBoundingClientRect().top ?? 0
  const controller = new AbortController()
  if (anchor) {
    activeCommentReplyScrollRestores.get(anchor)?.abort()
    activeCommentReplyScrollRestores.set(anchor, controller)
  }
  // 从请求前捕获位置时就监听用户操作，等待响应期间的滚动也应取消恢复。
  for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    window.addEventListener(name, () => controller.abort(), {
      signal: controller.signal,
      passive: true,
      capture: true,
    })
  }
  let node: Node | null = renderer ?? null
  const visited = new Set<Node>()
  while (node && !visited.has(node)) {
    visited.add(node)
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node)
      const canScroll = /auto|scroll|overlay/.test(`${style.overflow} ${style.overflowY} ${style.overflowX}`)
      if (canScroll && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) {
        elements.push({ element: node, left: node.scrollLeft, top: node.scrollTop })
      }
    }
    if (node.parentNode) {
      node = node.parentNode
    }
    else if (node instanceof ShadowRoot) {
      node = node.host
    }
    else {
      const root = node.getRootNode()
      node = root instanceof ShadowRoot ? root.host : null
    }
  }
  // 回复容器在 renderer 的 shadow root 内部，向上遍历祖先不会包含它。
  // 必须放在最后：elements[0] 仍需是最外层滚动容器，否则恢复时的锚点校正
  // 会不断把内层容器往下推。
  const replyContainer = renderer?.shadowRoot?.querySelector?.('#expander-contents') as HTMLElement | null
  if (replyContainer && replyContainer.scrollHeight > replyContainer.clientHeight)
    elements.push({ element: replyContainer, left: replyContainer.scrollLeft, top: replyContainer.scrollTop })
  return { controller, anchor, anchorTop, elements, windowX: window.scrollX, windowY: window.scrollY }
}

function restoreCommentReplyScrollSnapshot(snapshot: CommentReplyScrollSnapshot | undefined) {
  if (!snapshot || snapshot.controller.signal.aborted)
    return
  const { controller } = snapshot
  const restore = () => {
    if (controller.signal.aborted)
      return
    // B 站页面可能全局开启 smooth scrolling；切页定位必须使用即时滚动，
    // 否则恢复动作尚未完成时下一帧又会被平滑动画推走。
    try {
      window.scrollTo({ left: snapshot.windowX, top: snapshot.windowY, behavior: 'instant' })
    }
    catch {
      window.scrollTo(snapshot.windowX, snapshot.windowY)
    }
    snapshot.elements.forEach(({ element, left, top }) => {
      if (element.isConnected) {
        element.scrollLeft = left
        element.scrollTop = top
      }
    })
    if (snapshot.anchor?.isConnected) {
      const offset = snapshot.anchor.getBoundingClientRect().top - snapshot.anchorTop
      if (Math.abs(offset) > 0.5) {
        const container = snapshot.elements[0]?.element
        if (container?.isConnected) {
          container.scrollTop += offset
        }
        else {
          try {
            window.scrollBy({ top: offset, left: 0, behavior: 'instant' })
          }
          catch {
            window.scrollBy(0, offset)
          }
        }
      }
    }
  }
  restore()
  // Lit 更新、树状布局和图片尺寸结算可能跨越多个 frame；持续约 1 秒
  // 校正锚点，覆盖异步内容到达造成的二次位移。
  let remainingFrames = 60
  const settle = () => {
    if (controller.signal.aborted)
      return
    restore()
    remainingFrames -= 1
    if (remainingFrames > 0)
      requestAnimationFrame(settle)
    else
      controller.abort()
  }
  requestAnimationFrame(settle)
}

const activeCommentReplyLayoutReservations = new WeakMap<HTMLElement, CommentReplyLayoutReservation>()

function reserveCommentReplyLayoutHeight(renderer: any): CommentReplyLayoutReservation | undefined {
  const root = renderer?.shadowRoot as ShadowRoot | null | undefined
  const container = root?.querySelector<HTMLElement>('#expander-contents')
  if (!container)
    return undefined

  const height = Math.ceil(container.getBoundingClientRect().height)
  if (height <= 0)
    return undefined

  const existingReservation = activeCommentReplyLayoutReservations.get(container)
  const anchorHost = renderer instanceof HTMLElement ? renderer : container
  const reservation = {
    appliedMinHeight: `${height}px`,
    anchorHost,
    container,
    previousMinHeight: existingReservation?.previousMinHeight ?? container.style.minHeight,
    previousOverflowAnchor: existingReservation?.previousOverflowAnchor
      ?? anchorHost.style.getPropertyValue('overflow-anchor'),
  }
  container.style.minHeight = reservation.appliedMinHeight
  anchorHost.style.setProperty('overflow-anchor', 'none')
  activeCommentReplyLayoutReservations.set(container, reservation)
  return reservation
}

function releaseCommentReplyLayoutReservation(
  reservation: CommentReplyLayoutReservation | undefined,
) {
  if (!reservation)
    return
  const {
    anchorHost,
    appliedMinHeight,
    container,
    previousMinHeight,
    previousOverflowAnchor,
  } = reservation
  if (activeCommentReplyLayoutReservations.get(container) !== reservation)
    return
  activeCommentReplyLayoutReservations.delete(container)
  if (container.style.minHeight === appliedMinHeight)
    container.style.minHeight = previousMinHeight
  if (anchorHost.style.getPropertyValue('overflow-anchor') === 'none') {
    if (previousOverflowAnchor)
      anchorHost.style.setProperty('overflow-anchor', previousOverflowAnchor)
    else
      anchorHost.style.removeProperty('overflow-anchor')
  }
}

function scheduleCommentReplyPaginationTreeUpdate(
  renderer: any,
  layoutReservation?: CommentReplyLayoutReservation,
) {
  const treeEpoch = commentReplyTreeEpochs.get(renderer) ?? 0
  try {
    renderer.requestUpdate?.()
  }
  catch (error) {
    releaseCommentReplyLayoutReservation(layoutReservation)
    throw error
  }
  requestAnimationFrame(() => requestAnimationFrame(() => {
    // 先释放加载期占位高度，再重算树状线条与吸底栏状态，避免沿用旧高度误判溢出。
    releaseCommentReplyLayoutReservation(layoutReservation)
    if (
      renderer.isConnected
      && getCommentReplyTreeMode() !== null
      && (commentReplyTreeEpochs.get(renderer) ?? 0) === treeEpoch
    ) {
      updateCommentReplyTree(renderer)
    }
  }))
}

export function patchCommentReplyPaginationPrototype(classConstructor: any) {
  const prototype = classConstructor?.prototype as object | undefined
  if (!prototype || (prototype as any)[COMMENT_REPLY_PAGINATION_PATCHED])
    return
  const getListDescriptor = findCommentPropertyDescriptor(prototype, 'getList')
  const originalGetList = getListDescriptor?.value
  if (typeof originalGetList === 'function') {
    Object.defineProperty(prototype, 'getList', {
      configurable: true,
      writable: true,
      value(this: any, ...args: any[]) {
        getCommentReplyPageCache(this)?.stop()
        const queue = getCommentReplyRequestQueue(this)
        const requestScope = getCommentReplyDataScope(this)
        const targetPage = Number(this.currentPage) || 1
        if ('fold' in this)
          ensureCommentReplyFoldObserver(this)
        if (!isCommentReplyLoadMoreEnabled()) {
          const ownerScopeAtCall = commentReplyRendererDataScopes.get(this)
          const isScopeStaleAtCall = Boolean(
            ownerScopeAtCall && ownerScopeAtCall !== requestScope,
          )
          clearCommentReplyPaginationState(this, !isScopeStaleAtCall)
          const requestEpoch = (queue.epoch += 1)
          queue.revertedSnapshot = undefined
          return enqueueSerializedCommentReplyRequest(queue, () => {
            if (queue.epoch !== requestEpoch || getCommentReplyDataScope(this) !== requestScope) {
              return undefined
            }
            this.currentPage = targetPage
            const ownerScope = commentReplyRendererDataScopes.get(this)
            if (ownerScope && ownerScope !== requestScope && 'fold' in this)
              this.fold = null
            const listBaseline: CommentReplyActiveListBaseline = {
              scope: requestScope,
              list: this.list,
            }
            const listBeforeSnapshot = Array.isArray(listBaseline.list)
              ? listBaseline.list.map((reply: any) => getReplyRpid(reply) ?? reply)
              : null
            queue.activeListBaseline = listBaseline
            const clearActiveListBaseline = () => {
              if (queue.activeListBaseline === listBaseline)
                queue.activeListBaseline = undefined
            }
            const finalizePaginationModeGetList = () => {
              clearActiveListBaseline()
              const isLatest
                = queue.epoch === requestEpoch && getCommentReplyDataScope(this) === requestScope
              if (!isLatest) {
                restoreAfterStaleCommentReplyRequest(this, queue)
                return
              }
              if (!hasCommentReplyListChanged(this.list, listBaseline.list, listBeforeSnapshot)) {
                restoreAfterFailedCommentReplyRequest(this)
                return
              }
              if (listBaseline.interactions?.size && Array.isArray(this.list)) {
                let updatedList = this.list
                listBaseline.interactions.forEach((interaction, rpid) => {
                  updatedList
                    = applyCommentReplyInteractionToList(updatedList, rpid, interaction)
                      ?? updatedList
                })
                this.list = updatedList
              }
              this.currentPage = targetPage
              commentReplyRendererDataScopes.set(this, requestScope)
              commentReplyConfirmedSnapshots.set(this, {
                scope: requestScope,
                page: targetPage,
                list: this.list,
                fold: 'fold' in this ? (this.user ? this.fold : null) : null,
              })
            }
            let res: any
            try {
              res = Reflect.apply(originalGetList, this, args)
            }
            catch (error) {
              clearActiveListBaseline()
              throw error
            }
            if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
              return Promise.resolve(res).then(
                (val) => {
                  finalizePaginationModeGetList()
                  return val
                },
                (error) => {
                  clearActiveListBaseline()
                  throw error
                },
              )
            }
            finalizePaginationModeGetList()
            return res
          })
        }
        const state = getCommentReplyPaginationState(this)
        if (state.loading)
          return state.loading
        const requestEpoch = (queue.epoch += 1)
        queue.revertedSnapshot = undefined
        const pageJump = state.pageJump
        state.pageJump = undefined
        // 重新展开后进入了新的加载会话，不再受上次原生收起限制。
        state.suppressInvalidatedResultRestore = false
        state.collapsedList = undefined
        state.allRepliesExpanded = false
        if (!state.expandAllLoading) {
          state.frozenTreeIndentStep = undefined
          state.expandAllLayoutKey = undefined
        }
        const layoutReservation = reserveCommentReplyLayoutHeight(this)
        const pending = {
          page: targetPage,
          beforeList: [] as any[],
          beforeFold: undefined as any,
          layoutReservation,
        }
        state.pending = pending
        const promise = Promise.resolve(
          enqueueSerializedCommentReplyRequest(queue, () => {
            // 排队期间已被更新请求、原生收起或身份切换作废：直接放弃，不触发原站请求。
            if (
              state.pending !== pending
              || queue.epoch !== requestEpoch
              || getCommentReplyDataScope(this) !== requestScope
              || commentReplyPaginationStates.get(this) !== state
            ) {
              releaseCommentReplyLayoutReservation(layoutReservation)
              if (state.pending === pending) {
                state.pending = undefined
                state.loading = undefined
              }
              return undefined
            }
            this.currentPage = targetPage
            const ownerScope = commentReplyRendererDataScopes.get(this)
            const isScopeStale = Boolean(ownerScope && ownerScope !== requestScope)
            const invisibleIds = getCommentReplyInvisibleIds(this)
            if (invisibleIds.size) {
              state.pages.forEach((page, pageNumber) => {
                state.pages.set(
                  pageNumber,
                  page.filter((reply: any) => !invisibleIds.has(getReplyRpid(reply) ?? '')),
                )
              })
              if (state.mergedList) {
                state.mergedList = state.mergedList.filter(
                  (reply: any) => !invisibleIds.has(getReplyRpid(reply) ?? ''),
                )
              }
            }
            // 原生组件可能替换 list，也可能原地改写。请求前先保存独立的
            // 累计列表快照，后续始终以它为基础追加新页；若身份或账号已切换，
            // 禁止携带旧身份的展示列表与折叠态进入新会话。
            const currentList
              = !isScopeStale && Array.isArray(this.list)
                ? this.list.filter((reply: any) => !invisibleIds.has(getReplyRpid(reply) ?? ''))
                : []
            const renderedList = !isScopeStale
              ? getRenderedCommentReplyData(this).filter(
                  (reply: any) => !invisibleIds.has(getReplyRpid(reply) ?? ''),
                )
              : []
            // 回复组件会先更新本地点赞/发表评论结果，但 renderer.list 与分页
            // 缓存不一定同步。保留原顺序，同时让当前 list 和实际 DOM 数据
            // 覆盖旧缓存，避免下一页返回的旧数据把交互状态回滚。
            captureCommentReplyInteractionState(state, renderedList)
            const beforeList = isScopeStale
              ? []
              : restoreCommentReplyInteractionState(
                  state,
                  mergeCommentReplyListsPreferringLatest(
                    state.mergedList ?? [],
                    currentList,
                    renderedList,
                  ),
                )
            const previousMergedList = state.mergedList
            state.mergedList = beforeList
            const hasFoldProperty = 'fold' in this
            if (isScopeStale && hasFoldProperty)
              this.fold = null
            // 重建收起前保留的累计折叠状态时排除本次正在重新请求的页，
            // 避免同页服务端已取消折叠时把该页旧折叠内容重新拼回来。
            const retainedPageFold
              = !pageJump && !isScopeStale && hasFoldProperty
                ? mergeCommentReplyPaginationPageFolds(state, Boolean(this.user), targetPage)
                : null
            const beforeFold = hasFoldProperty
              ? isScopeStale
                ? null
                : (this.fold ?? retainedPageFold)
              : undefined
            pending.beforeList = beforeList
            pending.beforeFold = beforeFold
            const restoreFailedPageJump = () => {
              if (
                !pageJump || state.pending !== pending
                || queue.epoch !== requestEpoch || getCommentReplyDataScope(this) !== requestScope
              ) {
                return
              }
              this.currentPage = pageJump.previousPage
              this.list = restoreCommentReplyInteractionState(
                state,
                previousMergedList ?? pending.beforeList,
              )
              if (hasFoldProperty) {
                const restoredFold = this.user
                  ? pending.beforeFold
                  && typeof pending.beforeFold === 'object'
                  && commentReplySettledInFlightFolds.has(pending.beforeFold)
                    ? sanitizeCommentReplyFoldForCache(pending.beforeFold)
                    : pending.beforeFold
                  : null
                this.fold = restoredFold
                state.mergedFold = restoredFold
              }
              state.mergedList = this.list
              state.allRepliesExpanded = pageJump.allRepliesExpanded
              const confirmed = commentReplyConfirmedSnapshots.get(this)
              if (
                confirmed
                && confirmed.scope === requestScope
                && confirmed.page === pageJump.previousPage
              ) {
                confirmed.list = this.list
              }
              this.requestUpdate?.()
            }
            const listBaseline: CommentReplyActiveListBaseline = {
              scope: requestScope,
              list: this.list,
            }
            const listBeforeSnapshot = Array.isArray(listBaseline.list)
              ? listBaseline.list.map((reply: any) => getReplyRpid(reply) ?? reply)
              : null
            queue.activeListBaseline = listBaseline
            const clearActiveListBaseline = () => {
              if (queue.activeListBaseline === listBaseline)
                queue.activeListBaseline = undefined
            }
            let result: any
            try {
              result = Reflect.apply(originalGetList, this, args)
            }
            catch (error) {
              clearActiveListBaseline()
              restoreFailedPageJump()
              if (state.pending === pending) {
                releaseCommentReplyLayoutReservation(layoutReservation)
                state.pending = undefined
                state.loading = undefined
              }
              throw error
            }
            return Promise.resolve(result).then(
              (value) => {
                clearActiveListBaseline()
                const isLatestRequest
                  = queue.epoch === requestEpoch && getCommentReplyDataScope(this) === requestScope
                if (state.pending === pending) {
                  if (!isLatestRequest) {
                    releaseCommentReplyLayoutReservation(layoutReservation)
                    state.pending = undefined
                    state.loading = undefined
                    restoreAfterStaleCommentReplyRequest(this, queue)
                    return value
                  }
                  if (
                    !hasCommentReplyListChanged(this.list, listBaseline.list, listBeforeSnapshot)
                  ) {
                    // 原站 getList 在网络或业务错误时会内部吞错并直接 resolve，不修改 list；
                    // 区分跳页失败与普通/首次展开失败：首次展开保留可信预览并恢复重试入口。
                    if (pageJump) {
                      restoreFailedPageJump()
                    }
                    else {
                      restoreAfterFailedCommentReplyRequest(this)
                    }
                    releaseCommentReplyLayoutReservation(layoutReservation)
                    state.pending = undefined
                    state.loading = undefined
                    this.requestUpdate?.()
                    return value
                  }
                  state.pending = undefined
                  state.loading = undefined
                  if (
                    isCommentReplyLoadMoreEnabled()
                    && state.identity === getCommentReplyPaginationIdentity(this)
                    && state.userScope === getCommentReplyUserScope(this)
                    && Array.isArray(this.list)
                  ) {
                    commentReplyRendererDataScopes.set(this, requestScope)
                    const latestInvisibleIds = getCommentReplyInvisibleIds(this)
                    const retainedBeforeList = (pageJump ? [] : pending.beforeList).filter(
                      (reply: any) => !latestInvisibleIds.has(getReplyRpid(reply) ?? ''),
                    )
                    const loadedList = restoreCommentReplyInteractionState(
                      state,
                      this.list.filter(
                        (reply: any) => !latestInvisibleIds.has(getReplyRpid(reply) ?? ''),
                      ),
                    )
                    const loadedFold = hasFoldProperty ? this.fold : undefined
                    const page = getNewCommentReplyPage(retainedBeforeList, loadedList)
                    if (pageJump) {
                      preserveAdjacentCommentReplyPages(
                        this,
                        state,
                        getCommentReplyPageCache(this),
                        pending.page,
                        latestInvisibleIds,
                      )
                      state.pages.clear()
                      state.pageFolds?.clear()
                    }
                    state.pages.forEach((cachedPage, pageNumber) => {
                      state.pages.set(
                        pageNumber,
                        cachedPage.filter(
                          (reply: any) => !latestInvisibleIds.has(getReplyRpid(reply) ?? ''),
                        ),
                      )
                    })
                    // pages 始终保存原生完整单页，供切回「分页」模式时恢复。
                    state.pages.set(pending.page, loadedList)
                    if (hasFoldProperty) {
                      ;(state.pageFolds ??= new Map()).set(
                        pending.page,
                        this.user ? sanitizeCommentReplyFoldForCache(loadedFold) : null,
                      )
                    }
                    state.pages.forEach((cachedPage, pageNumber) => {
                      state.pages.set(
                        pageNumber,
                        restoreCommentReplyInteractionState(state, cachedPage),
                      )
                    })
                    this.currentPage = pending.page
                    state.currentPage = pending.page
                    const merged = mergeCommentReplyLists(retainedBeforeList, page)
                    state.allRepliesExpanded
                      = !pageJump
                        && isCommentReplyPaginationComplete(this)
                        && merged.length === mergeCommentReplyPaginationPages(state).length
                    state.mergedList = merged
                    this.list = merged
                    if (hasFoldProperty) {
                      const effectiveBeforeFold
                        = pending.beforeFold
                          && typeof pending.beforeFold === 'object'
                          && commentReplySettledInFlightFolds.has(pending.beforeFold)
                          ? sanitizeCommentReplyFoldForCache(pending.beforeFold)
                          : pending.beforeFold
                      const mergedFold = resolveMergedCommentReplyFold(
                        effectiveBeforeFold,
                        loadedFold,
                        {
                          hasUser: Boolean(this.user),
                          pageJump: Boolean(pageJump),
                        },
                      )
                      state.mergedFold = mergedFold
                      this.fold = mergedFold
                    }
                    commentReplyConfirmedSnapshots.set(this, {
                      scope: requestScope,
                      page: pending.page,
                      list: merged,
                      fold: hasFoldProperty ? this.fold : null,
                    })
                    scheduleCommentReplyPaginationTreeUpdate(this, layoutReservation)
                  }
                  else {
                    releaseCommentReplyLayoutReservation(layoutReservation)
                  }
                }
                else if (
                  commentReplyPaginationStates.get(this) === state
                  && state.identity === getCommentReplyPaginationIdentity(this)
                  && state.userScope === getCommentReplyUserScope(this)
                ) {
                  if (state.suppressInvalidatedResultRestore && state.collapsedList) {
                    // 原生收起后迟到的请求会先将 list/fold 改成展开单页，立即恢复收起态缓存。
                    this.list = state.collapsedList
                    if (hasFoldProperty)
                      this.fold = null
                    this.requestUpdate?.()
                  }
                  else if (!state.pending && !state.loading && state.mergedList) {
                    // 树分支折叠后的迟到请求恢复折叠前有效会话的列表与折叠区，丢弃失效请求的折叠结果。
                    this.list = state.mergedList
                    if (hasFoldProperty) {
                      const restoredFold = this.user
                        ? state.mergedFold
                        && typeof state.mergedFold === 'object'
                        && commentReplySettledInFlightFolds.has(state.mergedFold)
                          ? sanitizeCommentReplyFoldForCache(state.mergedFold)
                          : (state.mergedFold ?? null)
                        : null
                      this.fold = restoredFold
                    }
                    scheduleCommentReplyPaginationTreeUpdate(this)
                  }
                  else if (!isLatestRequest) {
                    restoreAfterStaleCommentReplyRequest(this, queue)
                  }
                }
                else {
                  // 旧账号/旧楼层请求在身份切换后迟到完成，立即恢复新会话已确认快照或清空脏写。
                  releaseCommentReplyLayoutReservation(layoutReservation)
                  restoreAfterStaleCommentReplyRequest(this, queue)
                }
                return value
              },
              (error) => {
                clearActiveListBaseline()
                restoreFailedPageJump()
                if (state.pending === pending) {
                  releaseCommentReplyLayoutReservation(layoutReservation)
                  state.pending = undefined
                  state.loading = undefined
                }
                throw error
              },
            )
          }),
        )
        state.loading = promise
        this.requestUpdate?.()
        return promise
      },
    })
  }

  const changePageDescriptor = findCommentPropertyDescriptor(prototype, 'handleChangePage')
  const originalChangePage = changePageDescriptor?.value
  if (typeof originalChangePage === 'function') {
    Object.defineProperty(prototype, 'handleChangePage', {
      configurable: true,
      writable: true,
      value(this: any, ...args: any[]) {
        if (!isCommentReplyLoadMoreEnabled())
          return Reflect.apply(originalChangePage, this, args)
        const pageItem = args[0]
        if (pageItem?.idx === COMMENT_REPLY_EXPAND_ALL_IDX) {
          return expandAllCommentReplies(this).catch((error) => {
            console.warn(`[${SCRIPT_NAME}] Failed to expand all comment replies.`, error)
            showErrorToast('展开全部回复失败，请稍后重试')
          })
        }
        const currentScope = getCommentReplyDataScope(this)
        const ownerScope = commentReplyRendererDataScopes.get(this)
        const isScopeCurrent = ownerScope === currentScope
        const state = getCommentReplyPaginationState(this)
        if (state.loading)
          return state.loading
        const currentPage = Number(this.currentPage) || 1
        if (
          isScopeCurrent
          && !state.pages.has(currentPage)
          && Array.isArray(this.list)
          && this.list !== state.mergedList
        ) {
          state.pages.set(currentPage, this.list.slice())
          state.currentPage = currentPage
        }
        // 有些原生版本会忽略相同页码；跳页、展开全部补齐缺失页或身份切换后当前页未加载时直接发起 getList。
        if (
          pageItem?.idx === currentPage - 1
          && (state.pageJump || !state.pages.has(currentPage) || !isScopeCurrent)
        ) {
          return this.getList()
        }
        return Reflect.apply(originalChangePage, this, args)
      },
    })
  }

  const paginationDescriptor = findCommentPropertyDescriptor(prototype, 'paginationItems')
  const originalPaginationItems = paginationDescriptor?.get
  if (typeof originalPaginationItems === 'function') {
    Object.defineProperty(prototype, 'paginationItems', {
      configurable: true,
      get(this: any) {
        const items = Reflect.apply(originalPaginationItems, this, [])
        queueMicrotask(() => updateCommentReplyPaginationHead(this))
        if (!isCommentReplyLoadMoreEnabled() || this.showPagination !== true || !Array.isArray(items))
          return items
        // 该 getter 在 Lit 渲染中调用，增强失败时退回原生分页，不能中断渲染。
        try {
          const state = getCommentReplyPaginationState(this)
          const currentPage = Number(this.currentPage) || 1
          if (state.loading || state.expandAllLoading) {
            return [{ text: LOADING_TEXT, idx: currentPage, clickable: false }]
          }
          if (state.allRepliesExpanded) {
            return []
          }
          const totalPage = Number(this.totalPage) || 0
          const hasNext = currentPage < totalPage

          return [
            ...(hasNext ? [{ text: LOAD_MORE_TEXT, idx: currentPage, clickable: true }] : []),
            {
              text: getCommentReplyBatchLabel(this),
              idx: COMMENT_REPLY_EXPAND_ALL_IDX,
              clickable: true,
            },
          ]
        }
        catch (error) {
          console.warn(`[${SCRIPT_NAME}] Failed to build reply pagination items.`, error)
          return items
        }
      },
    })
  }

  const revertDescriptor = findCommentPropertyDescriptor(prototype, 'handleRevert')
  const originalRevert = revertDescriptor?.value
  if (typeof originalRevert === 'function') {
    Object.defineProperty(prototype, 'handleRevert', {
      configurable: true,
      writable: true,
      value(this: any, ...args: any[]) {
        const queue = getCommentReplyRequestQueue(this)
        queue.epoch += 1
        const cleanup = (captureCollapsedList: boolean) => {
          try {
            // 原生收起只结束未完成请求；已加载页必须留给下次展开继续追加。
            suspendCommentReplyPaginationForNativeCollapse(this, captureCollapsedList)
            clearCommentReplyTreeState(this)
            if (captureCollapsedList) {
              queue.revertedSnapshot = {
                scope: getCommentReplyDataScope(this),
                list: Array.isArray(this.list) ? this.list.slice() : [],
              }
            }
          }
          catch (error) {
            console.warn(`[${SCRIPT_NAME}] Failed to reset reply pagination state.`, error)
          }
        }
        cleanup(false)
        let result: any
        try {
          result = Reflect.apply(originalRevert, this, args)
        }
        catch (error) {
          cleanup(true)
          throw error
        }
        // 原生收起会同步改写 list/展示状态，调用后再清一次布局会话。
        cleanup(true)
        return result
      },
    })
  }
  const foldDescriptor = findCommentPropertyDescriptor(prototype, 'fold')
  if (
    foldDescriptor
    && foldDescriptor.configurable !== false
    && (typeof foldDescriptor.get === 'function' || typeof foldDescriptor.set === 'function')
  ) {
    Object.defineProperty(prototype, 'fold', {
      configurable: true,
      enumerable: foldDescriptor.enumerable ?? false,
      get(this: any) {
        return foldDescriptor.get ? Reflect.apply(foldDescriptor.get, this, []) : undefined
      },
      set(this: any, value: any) {
        const previousFold = foldDescriptor.get
          ? Reflect.apply(foldDescriptor.get, this, [])
          : undefined
        if (foldDescriptor.set)
          Reflect.apply(foldDescriptor.set, this, [value])
        onCommentReplyFoldWrite(this, previousFold, value)
      },
    })
  }

  const foldToggleDescriptor = findCommentPropertyDescriptor(prototype, 'handleFoldToggle')
  const originalFoldToggle = foldToggleDescriptor?.value
  if (typeof originalFoldToggle === 'function') {
    Object.defineProperty(prototype, 'handleFoldToggle', {
      configurable: true,
      writable: true,
      value(this: any, ...args: any[]) {
        const foldBefore = 'fold' in this ? this.fold : undefined
        const result = Reflect.apply(originalFoldToggle, this, args)
        const foldAfterStart = 'fold' in this ? this.fold : undefined
        if (
          foldAfterStart
          && foldAfterStart !== foldBefore
          && foldAfterStart.loading === true
          && result
          && typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
          const inFlight = foldAfterStart
          commentReplyActiveInFlightFolds.add(inFlight)
          return Promise.resolve(result).finally(() => {
            commentReplyActiveInFlightFolds.delete(inFlight)
            commentReplySettledInFlightFolds.add(inFlight)
            const currentPending = commentReplyPaginationStates.get(this)?.pending
            if (currentPending && currentPending.beforeFold === inFlight) {
              const liveFold = 'fold' in this ? this.fold : undefined
              currentPending.beforeFold
                = liveFold
                  && !liveFold.loading
                  && liveFold.paginationStr
                  && liveFold.paginationStr === inFlight.paginationStr
                  ? liveFold
                  : sanitizeCommentReplyFoldForCache(inFlight)
            }
            if ('fold' in this && this.fold === inFlight && this.fold?.loading) {
              this.fold = sanitizeCommentReplyFoldForCache(inFlight)
            }
          })
        }
        return result
      },
    })
  }

  Object.defineProperty(prototype, COMMENT_REPLY_PAGINATION_PATCHED, {
    configurable: true,
    value: true,
  })
}

/**
 * B 站 SPA 会直接移除整层回复组件，不一定触发 handleRevert。普通 Set
 * 若不在 disconnectedCallback 清理，会把旧组件、Shadow DOM 与分页数据
 * 永久保留到下一次设置刷新。
 */
export function patchCommentRepliesRendererDisconnect(classConstructor: any) {
  const prototype = classConstructor?.prototype as object | undefined
  if (!prototype || (prototype as any)[COMMENT_REPLIES_DISCONNECT_PATCHED])
    return

  const originalDisconnected = findCommentComponentLifecycleMethod(prototype, 'disconnectedCallback')
  Object.defineProperty(prototype, 'disconnectedCallback', {
    configurable: true,
    writable: true,
    value(this: any, ...args: any[]) {
      let result: any
      try {
        if (originalDisconnected)
          result = Reflect.apply(originalDisconnected, this, args)
        return result
      }
      finally {
        // 分页状态保存在 WeakMap 中；临时折叠后若复用同一实例仍可恢复，
        // 这里只释放会形成强引用的树布局与全局可迭代集合。
        try {
          suspendCommentReplyPaginationForNativeCollapse(this, true)
          getCommentReplyPageCache(this)?.stop()
          clearCommentReplyTreeState(this)
        }
        catch (error) {
          console.warn(`[${SCRIPT_NAME}] Failed to clean up reply renderer state.`, error)
        }
      }
    },
  })
  Object.defineProperty(prototype, COMMENT_REPLIES_DISCONNECT_PATCHED, {
    configurable: true,
    value: true,
  })
}
