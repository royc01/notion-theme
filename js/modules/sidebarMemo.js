// ========================================
// 模块：侧边栏备注功能
// ========================================

import { config } from './config.js';

let isEnabled = false, editorNode = null, dragTimeout = null, dragMutationObserver = null, editorMutationObserver = null, editorMutationRefreshTimer = null, kernelMemoSyncController = null, kernelMemoSyncQueued = false, connectionCleanup = null, activeConnectionItem = null, refreshRetryTimer = null, initializationRetryTimer = null;
const editorBindings = new Map();
const pendingOffsets = new Map();

// 配置常量
const CONFIG = {
    SIDEBAR_WIDTH: 230,
    MARGIN: 10,
    EDITING_MARGIN: 5,
    MIN_INPUT_HEIGHT: 60,
    CONNECTION_OPACITY: 0.5,
    Z_INDEX_EDITING: 999
};

const autoResizeDiv = div => { 
    div.style.height = 'auto'; 
    div.style.height = (div.scrollHeight + 1) + 'px'; 
};

// 确保光标正确定位到最后一个字符后
const setCursorPositionToEnd = el => {
    const range = document.createRange();
    const selection = window.getSelection();
    
    // 清除现有选择
    selection.removeAllRanges();
    
    // 将光标定位到内容末尾
    if (el.lastChild) {
        range.setStartAfter(el.lastChild);
    } else {
        range.selectNodeContents(el);
        range.collapse(false);
    }
    
    selection.addRange(range);
    el.focus();
};

// 获取块节点
const getBlockNode = el => { 
    while (el && !el.dataset.nodeId) el = el.parentElement;
    return el && el.closest('[data-type="NodeBlockQueryEmbed"]')?.dataset.nodeId ? 
        el.closest('[data-type="NodeBlockQueryEmbed"]') : el;
};

// 检查块类型是否有效（用于行内备注；表格内的备注归属到表格块）
const isValidBlockTypeForInlineMemo = block => {
    return block && ['NodeParagraph', 'NodeHeading', 'NodeTable'].includes(block.getAttribute('data-type'));
};

// 检查是否在嵌入块内
const isInsideEmbedBlock = blockEl => {
    return blockEl?.closest('[data-type="NodeBlockQueryEmbed"]');
};

// 获取备注内容的 HTML 格式
const getMemoContentHtml = memoItem => {
    return memoItem.querySelector('.memo-content-view')?.innerHTML.replace(/<br>/g, '\n') || '';
};

// 获取行内备注定位信息
const getInlineMemoLocator = memoRef => {
    const isElement = memoRef instanceof Element;
    const rawIndex = isElement ? memoRef.getAttribute('data-memo-index') : memoRef?.index;
    const rawCount = isElement ? memoRef.getAttribute('data-memo-element-count') : (memoRef?.elements?.length ?? memoRef?.elementCount);
    const index = Number.isFinite(Number(rawIndex)) ? Number(rawIndex) : -1;
    const elementCount = Math.max(1, Number.isFinite(Number(rawCount)) ? Number(rawCount) : 1);
    const content = typeof memoRef === 'string' ? memoRef : (isElement ? getMemoContentHtml(memoRef) : (memoRef?.content || ''));
    return { index, elementCount, content };
};

// 根据定位信息获取行内备注元素
const getInlineMemoSpans = (blockEl, memoRef, memoSpans = Array.from(blockEl.querySelectorAll('span[data-type*="inline-memo"]'))) => {
    const { index, elementCount, content } = getInlineMemoLocator(memoRef);
    if (index >= 0) {
        const targetSpans = memoSpans.slice(index, index + elementCount);
        if (targetSpans.length && (!content || targetSpans[0].getAttribute('data-inline-memo-content') === content)) {
            return targetSpans;
        }
    }
    return memoSpans.filter(span => span.getAttribute('data-inline-memo-content') === content).slice(0, elementCount);
};

const cancelMemoOffset = sidebar => {
    const frame = pendingOffsets.get(sidebar);
    if (frame !== undefined) cancelAnimationFrame(frame);
    pendingOffsets.delete(sidebar);
};

// 恢复编辑区最小宽度
const restoreMainMinWidth = main => {
    if (!main) return;
    const previous = main.dataset.sidebarMemoPrevMinWidth;
    if (previous === undefined) return;
    if (previous) main.style.minWidth = previous;
    else main.style.removeProperty('min-width');
    delete main.dataset.sidebarMemoPrevMinWidth;
};

// 富文本标题也有自己的 protyle-content，必须从正文向上查找。
const getProtyleContent = main => main?.closest('.protyle-content') || null;

const getEditorMains = root => Array.from(root?.querySelectorAll('div.protyle-wysiwyg') || [])
    .filter(main => !main.closest('.protyle-title'));

const getSideBar = main => {
    const content = getProtyleContent(main);
    return content?.querySelector(':scope > #protyle-sidebar') || null;
};

const cleanupObservers = () => {
    editorBindings.forEach(binding => binding.cleanup());
    editorBindings.clear();
    pendingOffsets.forEach(frame => cancelAnimationFrame(frame));
    pendingOffsets.clear();
};

const stopEditorMutationObserver = () => {
    editorMutationObserver?.disconnect();
    editorMutationObserver = null;
    clearTimeout(editorMutationRefreshTimer);
    editorMutationRefreshTimer = null;
};

const getEditorDocumentId = main => {
    return main?.getAttribute('data-doc-id') ||
        main?.closest('.protyle')?.getAttribute('data-id') ||
        main?.closest('[data-root-id]')?.getAttribute('data-root-id') || null;
};

// 内核完成保存时，编辑器偶尔不会把首次新增的块备注回写到当前 DOM。
// 以当前打开文档的内核数据为准补齐 memo 属性，随后复用现有侧栏渲染逻辑。
const syncBlockMemosFromKernel = async () => {
    if (!isEnabled || !editorNode) return;
    if (kernelMemoSyncController) {
        kernelMemoSyncQueued = true;
        return;
    }

    const editors = getEditorMains(editorNode)
        .map(main => ({ main, documentId: getEditorDocumentId(main) }))
        .filter(({ documentId }) => Boolean(documentId));
    if (!editors.length) return;

    const controller = new AbortController();
    kernelMemoSyncController = controller;
    try {
        const documentIds = [...new Set(editors.map(({ documentId }) => documentId))];
        const quotedIds = documentIds.map(id => `'${id.replace(/'/g, "''")}'`).join(',');
        const response = await fetch('/api/query/sql', {
            method: 'POST',
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Token ${window.siyuan?.config?.api?.token ?? ''}`
            },
            body: JSON.stringify({
                stmt: `SELECT id, root_id, memo FROM blocks WHERE root_id IN (${quotedIds}) AND memo <> ''`
            })
        });
        if (!response.ok) return;

        const result = await response.json().catch(() => null);
        if (result?.code !== 0 || !Array.isArray(result.data)) return;
        if (!isEnabled || !editorNode || controller.signal.aborted) return;

        const memosByDocument = new Map(documentIds.map(id => [id, new Map()]));
        result.data.forEach(({ id, root_id: rootId, memo }) => {
            if (id && memosByDocument.has(rootId)) {
                memosByDocument.get(rootId).set(id, memo);
            }
        });

        editors.forEach(({ main, documentId }) => {
            if (!main.isConnected || getEditorDocumentId(main) !== documentId) return;

            const currentMemos = memosByDocument.get(documentId) || new Map();
            const previousMemos = main._sidebarMemoKernelMemos || new Map();
            if (!currentMemos.size && !previousMemos.size) return;
            let changed = false;

            main.querySelectorAll('[data-node-id]').forEach(block => {
                const blockId = block.dataset.nodeId;
                const kernelMemo = currentMemos.get(blockId);
                const domMemo = block.getAttribute('memo');

                if (kernelMemo !== undefined && domMemo !== kernelMemo) {
                    block.setAttribute('memo', kernelMemo);
                    changed = true;
                } else if (kernelMemo === undefined && previousMemos.has(blockId) && domMemo === previousMemos.get(blockId)) {
                    block.removeAttribute('memo');
                    changed = true;
                }
            });

            main._sidebarMemoKernelMemos = currentMemos;
            if (changed) editorBindings.get(main)?.scheduleRefresh();
        });
    } catch (e) {
        // 内核暂不可用时继续使用 DOM 监听，不影响既有功能。
    } finally {
        if (kernelMemoSyncController === controller) {
            kernelMemoSyncController = null;
            if (kernelMemoSyncQueued && isEnabled) scheduleMemoRefresh();
            kernelMemoSyncQueued = false;
        }
    }
};

const stopKernelMemoSync = () => {
    kernelMemoSyncController?.abort();
    kernelMemoSyncController = null;
    kernelMemoSyncQueued = false;
};

// 编辑器在应用事务时可能会替换整个块，导致原先绑定在单个编辑器上的监听器失效。
// 监听布局容器可覆盖首次新增备注以及随后发生的编辑器重建。
const observeEditorMutations = () => {
    if (!editorNode || editorMutationObserver) return;

    editorMutationObserver = new MutationObserver(mutations => {
        const hasEditorChange = mutations.some(mutation => {
            const target = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
            // 正文内容由各自的观察器处理；这里只发现编辑器的增删。
            if (target?.closest?.('div.protyle-wysiwyg')) return false;

            return [...mutation.addedNodes, ...mutation.removedNodes].some(node => {
                const element = node.nodeType === Node.ELEMENT_NODE ? node : null;
                return element?.matches?.('div.protyle-wysiwyg') || Boolean(element?.querySelector?.('div.protyle-wysiwyg'));
            });
        });
        if (!hasEditorChange) return;

        clearTimeout(editorMutationRefreshTimer);
        editorMutationRefreshTimer = setTimeout(() => {
            if (isEnabled) refreshEditor();
        }, 100);
    });

    editorMutationObserver.observe(editorNode, {
        childList: true,
        subtree: true
    });
};

// 思源完成事务后，编辑器 DOM 可能会在 MutationObserver 的首次回调之后才更新。
// 仅在事务稳定后同步一次，避免为侧栏备注持续轮询内核 SQL 接口。
const scheduleMemoRefresh = () => {
    if (!isEnabled) return;
    clearTimeout(refreshRetryTimer);
    refreshRetryTimer = setTimeout(() => {
        refreshRetryTimer = null;
        if (isEnabled) {
            void syncBlockMemosFromKernel();
        }
    }, 400);
};

// 持久化块更新
const persistBlockUpdate = async (blockEl) => {
    const blockId = blockEl.dataset.nodeId;
    try {
        const response = await fetch('/api/block/updateBlock', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Token ${window.siyuan?.config?.api?.token ?? ''}`
            },
            body: JSON.stringify({
                // updateBlock 只接受 markdown 或 dom；html 会被新版内核拒绝。
                dataType: 'dom',
                data: blockEl.outerHTML,
                id: blockId
            })
        });
        if (!response.ok) return false;
        const result = await response.json().catch(() => null);
        return typeof result?.code === 'number' ? result.code === 0 : true;
    } catch (e) {
        return false;
    }
};

// 块备注属于块的 IAL 属性。通过属性接口保存，避免 updateBlock 在新版内核中
// 因完整块 DOM 校验失败而回滚备注删除。
const persistBlockMemo = async (blockEl, memo) => {
    const blockId = blockEl.dataset.nodeId;
    try {
        const response = await fetch('/api/attr/setBlockAttrs', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Token ${window.siyuan?.config?.api?.token ?? ''}`
            },
            body: JSON.stringify({
                id: blockId,
                // null 是内核约定的“删除该属性”。
                attrs: { memo: memo || null }
            })
        });
        if (!response.ok) return false;
        const result = await response.json().catch(() => null);
        return typeof result?.code === 'number' ? result.code === 0 : true;
    } catch (e) {
        return false;
    }
};

const updateInlineMemoGroup = async (blockEl, memoRef, newContent) => {
    const targetSpans = getInlineMemoSpans(blockEl, memoRef);
    if (!targetSpans.length) return false;

    const previousContents = targetSpans.map(span => span.getAttribute('data-inline-memo-content') || '');
    targetSpans.forEach(span => {
        span.setAttribute('data-inline-memo-content', newContent);
    });

    const updated = await persistBlockUpdate(blockEl);
    if (updated) return true;

    targetSpans.forEach((span, index) => {
        span.setAttribute('data-inline-memo-content', previousContents[index]);
    });
    return false;
};

const removeInlineMemoGroup = async (blockEl, memoRef) => {
    const targetSpans = getInlineMemoSpans(blockEl, memoRef);
    if (!targetSpans.length) return false;

    const previousStates = targetSpans.map(span => ({
        dataType: span.getAttribute('data-type'),
        memoContent: span.getAttribute('data-inline-memo-content')
    }));

    targetSpans.forEach(span => {
        const types = (span.getAttribute('data-type') || '').split(' ').filter(t => t && t !== 'inline-memo');
        if (types.length) {
            span.setAttribute('data-type', types.join(' '));
        } else {
            span.removeAttribute('data-type');
        }
        span.removeAttribute('data-inline-memo-content');
    });

    const updated = await persistBlockUpdate(blockEl);
    if (updated) return true;

    targetSpans.forEach((span, index) => {
        const previousState = previousStates[index];
        if (previousState.dataType) {
            span.setAttribute('data-type', previousState.dataType);
        } else {
            span.removeAttribute('data-type');
        }
        if (previousState.memoContent !== null) {
            span.setAttribute('data-inline-memo-content', previousState.memoContent);
        } else {
            span.removeAttribute('data-inline-memo-content');
        }
    });
    return false;
};

// 高亮同组行内备注
const highlightInlineMemoGroup = (blockEl, memoRef) => {
    const targetSpans = getInlineMemoSpans(blockEl, memoRef);
    targetSpans.forEach(span => span.classList.add('memo-span-highlight'));
    return targetSpans[targetSpans.length - 1];
};

// 创建备注连线
const createMemoConnection = (memoDiv, memoSpan) => { 
    removeMemoConnection(); 
    if (!memoDiv || !memoSpan) return; 
    activeConnectionItem = memoDiv;
    
    const container = document.createElement('div'); 
    container.id = 'memo-connection-container'; 
    container.style = 'position:fixed;top:0;left:0;width:100vw;height:100vh;pointer-events:none;z-index:998;will-change:transform;'; 
    container.innerHTML = `
        <svg style="position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;opacity:${CONFIG.CONNECTION_OPACITY};">
            <path stroke="var(--Sv-dock-item--activefocus-background)" stroke-width="2" fill="none" stroke-dasharray="6,4" stroke-linecap="round">
                <animate attributeName="stroke-dashoffset" from="20" to="-20" dur="1.5s" repeatCount="indefinite"/>
            </path>
        </svg>`; 
    document.body.appendChild(container); 
    
    const path = container.querySelector('path'); 
    let settleRafId = null;
    let pathRafId = null;
    let settleUntil = 0;
    const updatePath = () => { 
        const a = memoDiv.getBoundingClientRect(), b = memoSpan.getBoundingClientRect(); 
        if (!a.width || !b.width) return; 
        const sx = b.right, sy = b.top + b.height / 2, ex = a.left - 6, ey = a.top + a.height / 2; 
        const o = Math.min(Math.abs(ex - sx) * 0.5, 200); 
        path.setAttribute('d', `M${sx} ${sy}C${sx + o} ${sy},${ex - o} ${ey},${ex} ${ey}`); 
    }; 
    const scheduleSettledUpdates = (duration = 360) => {
        settleUntil = Math.max(settleUntil, performance.now() + duration);
        if (settleRafId !== null) return;
        const tick = () => {
            updatePath();
            if (performance.now() < settleUntil) {
                settleRafId = requestAnimationFrame(tick);
            } else {
                settleRafId = null;
            }
        };
        settleRafId = requestAnimationFrame(tick);
    };
    const onTransitionEvent = e => {
        if (e.target !== memoDiv) return;
        if (e.propertyName === 'transform' || e.propertyName === 'top') {
            scheduleSettledUpdates();
        }
    };

    updatePath(); 
    scheduleSettledUpdates();
    const onScroll = () => {
        if (settleRafId !== null || pathRafId !== null) return;
        pathRafId = requestAnimationFrame(() => {
            pathRafId = null;
            updatePath();
        });
    };
    window.addEventListener('scroll', onScroll, true); 
    window.addEventListener('resize', onScroll); 
    memoDiv.addEventListener('transitionrun', onTransitionEvent);
    memoDiv.addEventListener('transitionstart', onTransitionEvent);
    memoDiv.addEventListener('transitionend', onTransitionEvent);
    
    connectionCleanup = () => { 
        if (pathRafId !== null) cancelAnimationFrame(pathRafId);
        if (settleRafId !== null) {
            cancelAnimationFrame(settleRafId);
            settleRafId = null;
        }
        window.removeEventListener('scroll', onScroll, true); 
        window.removeEventListener('resize', onScroll); 
        memoDiv.removeEventListener('transitionrun', onTransitionEvent);
        memoDiv.removeEventListener('transitionstart', onTransitionEvent);
        memoDiv.removeEventListener('transitionend', onTransitionEvent);
        container.remove(); 
        connectionCleanup = null; 
    }; 
};

// 移除备注连线
const removeMemoConnection = () => {
    activeConnectionItem = null;
    connectionCleanup?.();
};

// 判断某块及其父块是否折叠
const isAnyAncestorFolded = block => {
    for (let current = block; current; current = current.parentElement) {
        if (current.getAttribute?.('fold') === '1') return true;
    }
    return false;
};

// 监听拖拽标题变化
const observeDragTitle = () => {
    if (dragMutationObserver) return;
    
    const setupObserver = () => {
        const dragEl = document.getElementById('drag');
        if (!dragEl) { 
            dragTimeout = setTimeout(setupObserver, 1000); 
            return; 
        }
        
        dragMutationObserver = new MutationObserver(refreshEditor);
        dragMutationObserver.observe(dragEl, { attributes: true, attributeFilter: ['title'] });
    };
    
    setupObserver();
};

const unobserveDragTitle = () => {
    dragMutationObserver?.disconnect(); 
    dragMutationObserver = null;
    dragTimeout && clearTimeout(dragTimeout); 
    dragTimeout = null;
};

// 刷新侧边栏备注位置
const refreshMemoOffset = (main, sidebar) => {
    if (!sidebar.childElementCount || pendingOffsets.has(sidebar)) return;
    pendingOffsets.set(sidebar, requestAnimationFrame(() => {
        pendingOffsets.delete(sidebar);
        let lastBottom = 0;
        const content = getProtyleContent(main);
        if (!isEnabled || !content || !sidebar.isConnected || !main.getClientRects().length) return;
                
        const items = Array.from(sidebar.querySelectorAll('.memo-item'))
            .filter(item => item.style.display !== 'none');
        if (!items.length) return;
        const contentRect = content.getBoundingClientRect();
        const contentTop = contentRect.top + content.clientTop - content.scrollTop;
        const blocks = new Map();
        main.querySelectorAll('div[data-node-id]').forEach(block => {
            if (!blocks.has(block.dataset.nodeId)) blocks.set(block.dataset.nodeId, block);
        });
        const blockRects = new Map();
        const inlineSpans = new Map();
                
        // 先集中读取尺寸，再统一写入，避免每张卡片都触发一次同步布局。
        const positions = items.map(memoItem => {
            const nodeId = memoItem.getAttribute('data-node-id');
            const memoType = memoItem.getAttribute('data-memo-type');
            const block = blocks.get(nodeId);
            if (!block) return null;
                    
            // 行内备注只处理 NodeParagraph 和 NodeHeading
            const isValidBlockType = memoType === 'block' || isValidBlockTypeForInlineMemo(block);
            if (!isValidBlockType) return null;
                    
            if (!blockRects.has(block)) blockRects.set(block, block.getBoundingClientRect());
            const blockRect = blockRects.get(block);
            const itemHeight = memoItem.offsetHeight;
            let targetTop = 0;
                
            if (memoType === 'block') {
                // 块备注与块顶部对齐
                targetTop = blockRect.top - contentTop - itemHeight / 2;
            } else {
                // 行内备注定位到同组最后一个元素
                if (!inlineSpans.has(block)) {
                    inlineSpans.set(block, Array.from(block.querySelectorAll('span[data-type*="inline-memo"]')));
                }
                const targetSpans = getInlineMemoSpans(block, memoItem, inlineSpans.get(block));
                const targetSpan = targetSpans[targetSpans.length - 1];
                const targetRect = targetSpan ? targetSpan.getBoundingClientRect() : blockRect;
                targetTop = targetRect.top - contentTop + targetRect.height / 2 - itemHeight / 2;
            }
                
            // 处理备注项重叠
            const isEditing = memoItem.classList.contains('editing');
            if (isEditing) {
                // 编辑态使用更紧凑的间距
                targetTop = Math.max(targetTop, lastBottom + CONFIG.EDITING_MARGIN);
            } else {
                // 非编辑态保持正常间距
                targetTop = Math.max(targetTop, lastBottom + CONFIG.MARGIN);
            }
                
            lastBottom = targetTop + itemHeight;
            return { memoItem, top: `${targetTop}px` };
        });
        positions.forEach(position => {
            if (position && position.memoItem.style.top !== position.top) {
                position.memoItem.style.top = position.top;
            }
        });
    }));
};

// 添加侧边栏
const addSideBar = main => {
    const content = getProtyleContent(main);
    const sidebar = getSideBar(main);
    
    if (!sidebar && content) {
        restoreMainMinWidth(main);
        const newSidebar = document.createElement('div'); 
        newSidebar.id = 'protyle-sidebar';
        content.appendChild(newSidebar);
        newSidebar.style.cssText = `position:absolute;top:0;right:8px;width:${CONFIG.SIDEBAR_WIDTH}px;`;
        return newSidebar;
    }
    
    return sidebar;
};

// 处理备注编辑和保存
const handleMemoEdit = (memoDiv, el, main, sidebar) => {
    const memoType = memoDiv.getAttribute('data-memo-type');
    const isBlockMemo = memoType === 'block';
    const documentId = getEditorDocumentId(main);
    const binding = editorBindings.get(main);
    let saving = false;
    let finished = false;
    let blurTimer = null;
    
    // 获取旧值
    const old = isBlockMemo ? 
        (el.getAttribute('memo') || '') : 
        (memoDiv.querySelector('.memo-content-view')?.innerHTML.replace(/<br>/g, '\n') || '');
    
    const input = document.createElement('div');
    input.className = 'memo-edit-input';
    input.contentEditable = 'true';
    input.innerHTML = old.replace(/\n/g, '<br>');
    input.setAttribute('placeholder', '输入备注内容...');
    input.style.cssText = `width:100%;min-height:${CONFIG.MIN_INPUT_HEIGHT}px;padding:6px;border:1px solid var(--b3-theme-primary);border-radius:8px;font-size:0.8em;resize:vertical;box-sizing:border-box;overflow:auto;outline:none;white-space:pre-wrap;word-break:break-all;overflow-y:hidden;`;
    input.addEventListener('input', () => autoResizeDiv(input));
    
    const save = async () => {
        if (saving || finished || !isEnabled || !input.isConnected || getEditorDocumentId(main) !== documentId) return;
        saving = true;
        clearTimeout(blurTimer);
        const normalizedValue = input.innerHTML.replace(/<div>/gi, '\n').replace(/<\/div>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<p>/gi, '\n').replace(/<\/p>/gi, '').replace(/&nbsp;/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
        let saved = true;

        if (normalizedValue !== old) {
            const nodeId = memoDiv.getAttribute('data-node-id');
            const blockEl = main.querySelector(`div[data-node-id="${nodeId}"]`);
            if (!blockEl) {
                saved = false;
            } else if (isBlockMemo) {
                const previousMemo = blockEl.getAttribute('memo');
                blockEl.setAttribute('memo', normalizedValue);
                saved = await persistBlockMemo(blockEl, normalizedValue);
                if (!saved) {
                    if (previousMemo === null) {
                        blockEl.removeAttribute('memo');
                    } else {
                        blockEl.setAttribute('memo', previousMemo);
                    }
                }
            } else {
                saved = await updateInlineMemoGroup(blockEl, memoDiv, normalizedValue);
            }
        }

        finished = true;
        dispose();
        if (!isEnabled || !sidebar.isConnected || getEditorDocumentId(main) !== documentId) return;
        memoDiv.classList.remove('editing');
        memoDiv.style.zIndex = '';
        refreshSideBarMemos(main, sidebar, null, true);
        if (!saved) {
            refreshMemoOffset(main, sidebar);
        }
    };
    
    // 失焦或快捷键时保存
    input.onblur = () => {
        clearTimeout(blurTimer);
        blurTimer = setTimeout(() => {
            if (document.activeElement !== input) void save();
        }, 100);
    };
    const dispose = () => {
        clearTimeout(blurTimer);
        input.onblur = null;
        input.onkeydown = null;
        binding?.editCleanups.delete(dispose);
    };
    binding?.editCleanups.add(dispose);
    
    input.onkeydown = e => { 
        if ((e.key === 'Enter' && e.ctrlKey) || e.key === 'Escape') { 
            e.preventDefault(); 
            void save(); 
        } else if (e.key === 'a' && e.ctrlKey) { 
            e.preventDefault(); 
            const range = document.createRange(); 
            range.selectNodeContents(input); 
            const selection = window.getSelection(); 
            selection.removeAllRanges(); 
            selection.addRange(range); 
        }
    };
    
    input.addEventListener('paste', e => {
        e.preventDefault();
        const text = e.clipboardData?.getData('text');
        text && document.execCommand('insertText', false, text);
    }, true);
    
    autoResizeDiv(input); 
    return input;
};

const collectSidebarMemoState = main => {
    const isReadonly = main.getAttribute?.('data-readonly') === 'true';

    // 是否仅显示块备注
    const isBlockMemoMode = document.documentElement.hasAttribute('savor-sidebar-block-memo');
    
    // 获取当前编辑区所有块
    const allBlocks = Array.from(main.querySelectorAll('[data-node-id]'));
    
    // 建立块顺序映射
    const blockOrderMap = new Map();
    const blocksById = new Map();
    allBlocks.forEach((block, index) => {
        blockOrderMap.set(block.dataset.nodeId, index);
        if (!blocksById.has(block.dataset.nodeId)) blocksById.set(block.dataset.nodeId, block);
    });
    
    // 一次收集行内备注，避免对每个普通段落都执行一次查询。
    const inlineMemosByBlock = new Map();
    if (!isBlockMemoMode) {
        main.querySelectorAll('span[data-type*="inline-memo"]').forEach(span => {
            const block = span.closest('[data-node-id]');
            if (!block || blocksById.get(block.dataset.nodeId) !== block || !isValidBlockTypeForInlineMemo(block)) return;
            if (!inlineMemosByBlock.has(block)) inlineMemosByBlock.set(block, []);
            inlineMemosByBlock.get(block).push(span);
        });
    }

    const allMemos = [];
    
    blocksById.forEach(block => {
        const blockId = block.dataset.nodeId;
        
        // 收集块备注
        if (block.hasAttribute('memo')) {
            allMemos.push({
                type: 'block',
                content: block.getAttribute('memo') || '',
                text: '<svg width="14" height="14"><use xlink:href="#iconM"></use></svg> ',
                blockId: blockId,
                elements: [],
                index: -1,
                blockOrder: blockOrderMap.get(blockId)
            });
        }
        
        // 收集行内备注
        if (!isBlockMemoMode) {
            // 行内备注只处理 NodeParagraph 和 NodeHeading
            const isValidBlockType = isValidBlockTypeForInlineMemo(block);
            if (isValidBlockType) {
                // 收集当前块里的行内备注
                const inlineMemos = inlineMemosByBlock.get(block) || [];
                const memoGroups = [];
                
                for (let i = 0; i < inlineMemos.length; i++) {
                    const el = inlineMemos[i];
                    const memoContent = el.getAttribute('data-inline-memo-content') || '';
                    const memoText = el.textContent || '';
                    
                    // 合并相邻且内容相同的行内备注
                    let isAdjacentAndSame = false;
                    if (memoGroups.length > 0) {
                        const lastGroup = memoGroups[memoGroups.length - 1];
                        const lastElement = lastGroup.elements[lastGroup.elements.length - 1].element;
                        
                        // 检查是否紧邻
                        let nextSibling = lastElement.nextSibling;
                        while (nextSibling && nextSibling.nodeType === Node.TEXT_NODE && nextSibling.textContent.trim() === '') {
                            nextSibling = nextSibling.nextSibling;
                        }
                        
                        if (nextSibling === el && lastGroup.content === memoContent) {
                            isAdjacentAndSame = true;
                        }
                    }
                    
                    if (isAdjacentAndSame) {
                        // 合并到当前组
                        const currentGroup = memoGroups[memoGroups.length - 1];
                        currentGroup.elements.push({
                            element: el,
                            index: i
                        });
                        
                        // 记录展示文本
                        if (!currentGroup.texts.includes(memoText)) {
                            currentGroup.texts.push(memoText);
                        }
                    } else {
                        // 创建新组
                        memoGroups.push({
                            elements: [{
                                element: el,
                                index: i
                            }],
                            texts: [memoText],
                            content: memoContent
                        });
                    }
                }
                
                // 写入分组后的行内备注
                memoGroups.forEach(group => {
                    const memoBlock = getBlockNode(group.elements[0].element);
                    const memoBlockId = memoBlock?.dataset.nodeId || blockId;
                    const combinedText = group.texts.join('');
                    
                    allMemos.push({
                        elements: group.elements,
                        type: 'inline',
                        content: group.content,
                        text: combinedText,
                        blockId: blockId,
                        blockOrder: blockOrderMap.get(memoBlockId)
                    });
                });
            }
        }
    });
    
    // 按块顺序排序
    allMemos.sort((a, b) => a.blockOrder - b.blockOrder);

    // 计算块折叠状态
    const blockFoldStates = new Map();
    allMemos.forEach(memoData => {
        if (!blockFoldStates.has(memoData.blockId)) {
            const block = blocksById.get(memoData.blockId);
            blockFoldStates.set(memoData.blockId, block && isAnyAncestorFolded(block));
        }
    });

    const visibleMemoCount = allMemos.reduce((count, memoData) => {
        return count + (blockFoldStates.get(memoData.blockId) ? 0 : 1);
    }, 0);

    const signature = JSON.stringify({
        isReadonly,
        isBlockMemoMode,
        memos: allMemos.map(memoData => ({
            blockId: memoData.blockId,
            type: memoData.type,
            content: memoData.content,
            text: memoData.text,
            index: memoData.elements?.[0]?.index ?? memoData.index ?? -1,
            elementCount: memoData.elements?.length || 0,
            folded: Boolean(blockFoldStates.get(memoData.blockId))
        }))
    });

    return {
        allMemos,
        blocksById,
        blockFoldStates,
        isReadonly,
        signature,
        visibleMemoCount
    };
};

// 刷新侧边栏备注
const refreshSideBarMemos = (main, sidebar, memoState = null, force = false) => {
    if (!isEnabled || !sidebar.isConnected) return;
    if (!force && isSidebarMemoEditing(sidebar)) {
        refreshMemoOffset(main, sidebar);
        return;
    }
    const {
        allMemos,
        blocksById,
        blockFoldStates,
        isReadonly,
        signature,
        visibleMemoCount
    } = memoState || collectSidebarMemoState(main);
    
    if (!force && sidebar.dataset.memoSignature === signature) {
        refreshMemoOffset(main, sidebar);
        return;
    }
    if (activeConnectionItem && sidebar.contains(activeConnectionItem)) {
        removeMemoConnection();
        main.querySelectorAll('.memo-span-highlight').forEach(el => el.classList.remove('memo-span-highlight'));
    }
    sidebar.innerHTML = '';
    const frag = document.createDocumentFragment();

    // 没有备注时清理状态并返回
    if (allMemos.length === 0) { 
        sidebar.dataset.memoSignature = signature;
        sidebar.removeAttribute('data-memo-count'); 
        
        // 即使没有备注也要移除 Sv-memo 类
        const protyleContent = getProtyleContent(main);
        if (protyleContent) {
            protyleContent.classList.remove('Sv-memo');
        }
        editorBindings.get(main)?.observeSizes();
        
        return; 
    }

    sidebar.dataset.memoSignature = signature;

    // 清理高亮和连线
    const clearMemoHighlights = () => {
        removeMemoConnection();
        main.querySelectorAll('.memo-span-highlight').forEach(el => el.classList.remove('memo-span-highlight'));
    };

    const deleteMemo = async item => {
        const nodeId = item.getAttribute('data-node-id');
        const memoType = item.getAttribute('data-memo-type');
        const blockEl = main.querySelector(`div[data-node-id="${nodeId}"]`);
        if (!blockEl || isInsideEmbedBlock(blockEl)) return;

        clearMemoHighlights();

        let deleted = false;
        const isValidBlockType = memoType === 'block' || isValidBlockTypeForInlineMemo(blockEl);
        if (isValidBlockType) {
            if (memoType === 'block') {
                const previousMemo = blockEl.getAttribute('memo');
                blockEl.removeAttribute('memo');
                deleted = await persistBlockMemo(blockEl, '');
                if (!deleted) {
                    if (previousMemo === null) {
                        blockEl.removeAttribute('memo');
                    } else {
                        blockEl.setAttribute('memo', previousMemo);
                    }
                }
            } else {
                deleted = await removeInlineMemoGroup(blockEl, item);
            }
        }

        refreshSideBarMemos(main, sidebar);
        if (!deleted) refreshMemoOffset(main, sidebar);
    };

    // 处理悬停进入
    const handleMemoEnter = item => {
        if (item === activeConnectionItem) return;
        clearMemoHighlights();

        const nodeId = item.getAttribute('data-node-id');
        const memoType = item.getAttribute('data-memo-type');
        const blockEl = main.querySelector(`div[data-node-id="${nodeId}"]`);
        if (!blockEl) return;

        const isValidBlockType = memoType === 'block' || isValidBlockTypeForInlineMemo(blockEl);
        if (!isValidBlockType) return;

        if (memoType === 'block') {
            blockEl.classList.add('memo-span-highlight');
            createMemoConnection(item, blockEl);
            return;
        }

        const targetSpan = highlightInlineMemoGroup(blockEl, item);
        if (targetSpan) {
            createMemoConnection(item, targetSpan);
        }
    };
    
    // 渲染备注项
    allMemos.forEach(memoData => {
        const block = blocksById.get(memoData.blockId);
        if (!block) return;
        
        const isBlockFolded = blockFoldStates.get(memoData.blockId) || false;
        const { content: memo, text } = memoData;
        
        const memoDiv = document.createElement('div');
        memoDiv.className = 'memo-item';
        memoDiv.setAttribute('data-node-id', memoData.blockId);
        memoDiv.setAttribute('data-memo-index', memoData.type === 'inline' ? (memoData.elements?.[0]?.index ?? -1) : -1);
        memoDiv.setAttribute('data-memo-type', memoData.type);
        
        // 记录合并元素数量
        memoData.type === 'inline' && memoDiv.setAttribute('data-memo-element-count', memoData.elements?.length || 1);
        
        memoDiv.style.cssText = 'margin:0px 0px 8px;padding:8px;border-radius:8px;position:absolute;width:100%;box-sizing:border-box;transition:top 0.3s cubic-bezier(0.4,0,0.2,1),transform 0.3s cubic-bezier(0.4,0,0.2,1);box-shadow:rgba(0, 0, 0, 0.03) 0px 12px 20px, var(--b3-border-color) 0px 0px 0px 1px inset;';
        
        // 折叠块内的备注默认隐藏
        memoDiv.style.display = isBlockFolded ? 'none' : '';
        
        const formattedDisplayText = text;
        
        const memoContentStyle = isReadonly ? 'cursor:auto;' : 'cursor:pointer;';
        memoDiv.innerHTML = `<div class="memo-title-with-dot" style="font-weight:bold;margin-bottom:4px;font-size:0.9em;display:flex;"><span class="memo-title-dot"></span>${formattedDisplayText}</div><div class="memo-content-view" style="${memoContentStyle}font-size:0.8em;margin-bottom:4px;">${memo ? memo.replace(/\n/g, '<br>') : '<span style="color:#bbb;">点击编辑备注...</span>'}</div>`;
        
        const titleDiv = memoDiv.querySelector('.memo-title-with-dot');
        // 创建删除按钮
        if (titleDiv && !isReadonly) {
            const isInsideEmbedBlockResult = isInsideEmbedBlock(block);
            
            // 嵌入块内不显示删除按钮
            if (!isInsideEmbedBlockResult) {
                const deleteBtn = document.createElement('button');
                deleteBtn.innerHTML = `<svg class="b3-menu__icon" style="vertical-align:middle;"><use xlink:href="#iconTrashcan"></use></svg>`;
                deleteBtn.style.cssText = 'position:absolute;top:6px;right:6px;padding:0;border:none;border-radius:6px;cursor:pointer;z-index:2;';
                deleteBtn.setAttribute('data-action', 'delete'); 
                deleteBtn.addEventListener('click', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    void deleteMemo(memoDiv);
                });
                titleDiv.appendChild(deleteBtn);
            }
        }
        
        const memoContentDiv = memoDiv.querySelector('.memo-content-view');
        if (!isReadonly) {
            memoContentDiv.onclick = (e) => {
                e.stopPropagation();
                if (memoDiv.classList.contains('editing')) return;
                
                const nodeId = memoDiv.getAttribute('data-node-id');
                const memoType = memoDiv.getAttribute('data-memo-type');
                const blockEl = main.querySelector(`div[data-node-id="${nodeId}"]`);
                
                const isInsideEmbedBlockResult = isInsideEmbedBlock(blockEl);
                
                // 嵌入块内不允许编辑
                if (isInsideEmbedBlockResult) return;
                
                if (blockEl) {
                    // 行内备注只处理 NodeParagraph 和 NodeHeading
                    const isValidBlockType = memoType === 'block' || isValidBlockTypeForInlineMemo(blockEl);
                    if (isValidBlockType) {
                        // 思源可能替换同 ID 的块；每次操作都从当前正文定位。
                        const targetElement = memoType === 'block' ? blockEl : getInlineMemoSpans(blockEl, memoDiv)[0];
                        if (!targetElement) return;
                        
                        const input = handleMemoEdit(memoDiv, targetElement, main, sidebar);
                        memoContentDiv.replaceWith(input);
                        memoDiv.classList.add('editing');
                        memoDiv.style.zIndex = `${CONFIG.Z_INDEX_EDITING}`;
                        input.focus();
                        setCursorPositionToEnd(input);
                        autoResizeDiv(input);
                        refreshMemoOffset(main, sidebar);
                    }
                }
            };
        }
        
        memoDiv.addEventListener('mouseenter', () => handleMemoEnter(memoDiv));
        memoDiv.addEventListener('mouseleave', clearMemoHighlights);
        frag.appendChild(memoDiv);
    });
    
    sidebar.setAttribute('data-memo-count', `共 ${visibleMemoCount} 个备注`); 
    sidebar.appendChild(frag);
    editorBindings.get(main)?.observeSizes();

    // 绑定删除事件
    refreshMemoOffset(main, sidebar);
    const protyleContent = getProtyleContent(main);
    // 根据当前是否存在备注，维护 Sv-memo 类
    if (protyleContent) {
        if (visibleMemoCount > 0) {
            protyleContent.classList.add('Sv-memo');
        } else {
            protyleContent.classList.remove('Sv-memo');
        }
    }
};

// 判断侧栏备注是否处于编辑中
const isSidebarMemoEditing = sidebar => {
    return Boolean(sidebar?.querySelector('.memo-item.editing, .memo-edit-input'));
};

// 每个正文只绑定一次；普通输入不会重新创建其他编辑器的观察器。
const createEditorBinding = (main, sidebar, content) => {
    let refreshTimer = null;
    let disposed = false;
    let documentId = getEditorDocumentId(main);
    const editCleanups = new Set();
    const clearHighlights = () => {
        if (activeConnectionItem && sidebar.contains(activeConnectionItem)) removeMemoConnection();
        main.querySelectorAll('.memo-span-highlight').forEach(el => el.classList.remove('memo-span-highlight'));
    };
    const refresh = () => {
        clearTimeout(refreshTimer);
        refreshTimer = null;
        if (disposed || !isEnabled || !main.isConnected || !sidebar.isConnected) return;
        const currentDocumentId = getEditorDocumentId(main);
        if (documentId !== currentDocumentId) {
            documentId = currentDocumentId;
            editCleanups.forEach(dispose => dispose());
            clearHighlights();
            sidebar.innerHTML = '';
            delete sidebar.dataset.memoSignature;
            delete main._sidebarMemoKernelMemos;
            scheduleMemoRefresh();
        }
        refreshSideBarMemos(main, sidebar);
    };
    const scheduleRefresh = () => {
        if (disposed) return;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(refresh, 100);
    };
    const hasMemoMarkup = node => {
        if (node.nodeType !== Node.ELEMENT_NODE) return false;
        return node.matches('[memo], span[data-type*="inline-memo"]') ||
            Boolean(node.querySelector('[memo], span[data-type*="inline-memo"]'));
    };
    const containsInlineMemo = node => {
        if (node?.closest?.('span[data-type*="inline-memo"]')) return true;
        const block = node?.closest?.('[data-node-id]');
        return Boolean(block?.querySelector?.('span[data-type*="inline-memo"]'));
    };
    // Only changes that may alter memo state need a full document scan.
    const observer = new MutationObserver(mutations => {
        const memoChanged = mutations.some(mutation => {
            const target = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
            if (mutation.type === 'attributes') {
                if (mutation.attributeName !== 'data-type') return true;
                return mutation.oldValue?.includes('inline-memo') ||
                    target?.matches?.('span[data-type*="inline-memo"], [memo]') ||
                    Boolean(target?.querySelector?.('span[data-type*="inline-memo"]'));
            }
            if (mutation.type === 'characterData') return Boolean(containsInlineMemo(target));
            return Boolean(containsInlineMemo(target)) ||
                [...mutation.addedNodes, ...mutation.removedNodes].some(hasMemoMarkup);
        });
        if (memoChanged) scheduleRefresh();
        else refreshMemoOffset(main, sidebar);
    });
    observer.observe(main, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ['data-inline-memo-content', 'data-readonly', 'data-type', 'data-doc-id', 'fold', 'memo']
    });
    const resizeObserver = new ResizeObserver(() => {
        if (!disposed) refreshMemoOffset(main, sidebar);
    });
    const observeSizes = () => {
        resizeObserver.disconnect();
        resizeObserver.observe(main);
        resizeObserver.observe(content);
        resizeObserver.observe(sidebar);
        sidebar.querySelectorAll('.memo-item').forEach(item => resizeObserver.observe(item));
    };
    // 图片加载可移动正文内部的锚点，即使正文总高度没有改变。
    const onLoad = () => refreshMemoOffset(main, sidebar);
    main.addEventListener('load', onLoad, true);
    return {
        sidebar,
        content,
        editCleanups,
        refresh,
        scheduleRefresh,
        observeSizes,
        cleanup() {
            disposed = true;
            observer.disconnect();
            resizeObserver.disconnect();
            clearTimeout(refreshTimer);
            cancelMemoOffset(sidebar);
            main.removeEventListener('load', onLoad, true);
            editCleanups.forEach(dispose => dispose());
            clearHighlights();
            delete main._sidebarMemoKernelMemos;
            sidebar.remove();
            content.classList.remove('Sv-memo');
            restoreMainMinWidth(main);
        }
    };
};
        
// 仅在编辑器增删或切换时协调绑定，正文变化由各自的观察器处理。
const refreshEditor = () => {
    if (!isEnabled || !editorNode) return;
    const mains = new Set(getEditorMains(editorNode));
    editorBindings.forEach((binding, main) => {
        if (!mains.has(main) || binding.content !== getProtyleContent(main) || !binding.sidebar.isConnected) {
            binding.cleanup();
            editorBindings.delete(main);
        }
    });
    let hasNewEditor = false;
    mains.forEach(main => {
        let binding = editorBindings.get(main);
        if (!binding) {
            const sidebar = addSideBar(main);
            const content = getProtyleContent(main);
            if (!sidebar || !content) return;
            binding = createEditorBinding(main, sidebar, content);
            editorBindings.set(main, binding);
            hasNewEditor = true;
        }
        binding.refresh();
    });
    if (hasNewEditor) scheduleMemoRefresh();
};

// 切换侧边栏
const openSideBar = (open, save = false) => {
    clearTimeout(initializationRetryTimer);
    initializationRetryTimer = null;
    if (isEnabled === open) return;
    
    if (!editorNode && open) {
        editorNode = document.querySelector('div.layout__center');
        if (!editorNode) {
            initializationRetryTimer = setTimeout(() => openSideBar(open, save), 100);
            return;
        }
    }
    
    isEnabled = open;
    
    if (open) {
        window.siyuan?.eventBus?.on('loaded-protyle', refreshEditor);
        window.siyuan?.eventBus?.on('transaction-end', scheduleMemoRefresh);
        refreshEditor(); 
        clearTimeout(refreshRetryTimer);
        refreshRetryTimer = null;
        observeEditorMutations();
        void syncBlockMemosFromKernel();
        observeDragTitle();
    } else {
        window.siyuan?.eventBus?.off('loaded-protyle', refreshEditor);
        window.siyuan?.eventBus?.off('transaction-end', scheduleMemoRefresh);
        clearTimeout(refreshRetryTimer);
        refreshRetryTimer = null;
        stopEditorMutationObserver();
        stopKernelMemoSync();
        removeMemoConnection();
        cleanupObservers();
        
        getEditorMains(editorNode).forEach(main => {
            getSideBar(main)?.remove();
            const protyleContent = getProtyleContent(main);
            protyleContent?.classList.remove('Sv-memo');
            restoreMainMinWidth(main);
        });
        
        unobserveDragTitle();
    }
    
    save && config.set('sidebarMemoEnabled', open ? '1' : '0');
};

const init = () => {
    editorNode = document.querySelector('div.layout__center');
    const shouldEnable = document.documentElement.hasAttribute('savor-sidebar-memo') || 
                        document.documentElement.hasAttribute('savor-sidebar-block-memo');
    openSideBar(shouldEnable, true);
};

// 清理函数
const cleanupSidebarMemo = () => {
    try {
        openSideBar(false);
    } catch (e) {}
    
    dragMutationObserver?.disconnect();
    dragMutationObserver = null;
    
    dragTimeout && clearTimeout(dragTimeout);
    dragTimeout = null;

    clearTimeout(refreshRetryTimer);
    refreshRetryTimer = null;

    stopEditorMutationObserver();
    stopKernelMemoSync();
    
    removeMemoConnection();
    cleanupObservers();
    clearTimeout(initializationRetryTimer);
    initializationRetryTimer = null;
    
    isEnabled = false;
    editorNode = null;
    connectionCleanup = null;

    document.querySelectorAll('div.protyle-wysiwyg').forEach(main => {
        getSideBar(main)?.remove();
        restoreMainMinWidth(main);
    });
    
    document.querySelectorAll('.protyle-content.Sv-memo').forEach(el => {
        el.classList.remove('Sv-memo');
    });
};

// 初始化侧边栏备注模块
export const initSidebarMemoModule = () => {
    window.sidebarMemo = {
        init,
        openSideBar,
        isEnabled: () => isEnabled,
        setEnabled: enabled => openSideBar(enabled, true),
        unobserveDragTitle
    };
    window.cleanupSidebarMemo = cleanupSidebarMemo;
    init();
};

export { cleanupSidebarMemo };
