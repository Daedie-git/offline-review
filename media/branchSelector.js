'use strict';

(() => {
    const vscode = acquireVsCodeApi();
    let allBranches = [];
    let allWorktrees = [];
    let selectedWorktreeRoot = '';
    let activeIndex = -1;
    let currentValue = '';
    let searching = false;
    let mode = 'branch';
    let currentBranch = '';
    let compareBranch = '';
    let gitUnavailable = false;
    let remotesUnavailable = false;

    const worktreeSelect = document.getElementById('worktreeSelect');
    const baseInput = document.getElementById('baseInput');
    const baseDropdown = document.getElementById('baseDropdown');
    const baseField = document.getElementById('baseField');
    const status = document.getElementById('status');
    const btnUncommitted = document.getElementById('btnUncommitted');
    const btnActive = document.getElementById('btnActive');
    const activeSub = document.getElementById('activeSub');
    const retryGit = document.getElementById('retryGit');

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) {
            node.className = className;
        }
        if (text !== undefined) {
            node.textContent = text;
        }
        return node;
    }

    function filtered(query) {
        const q = query.toLowerCase();
        return allBranches
            .filter(branch => !q || branch.toLowerCase().includes(q))
            .slice(0, 50);
    }

    function render() {
        const items = filtered(baseInput.value);
        if (items.length === 0) {
            baseDropdown.replaceChildren(element('div', 'no-results', 'No matching branches'));
        } else {
            baseDropdown.replaceChildren(...items.map(branch => {
                const item = element(
                    'div',
                    branch === currentValue ? 'dropdown-item selected' : 'dropdown-item',
                    branch
                );
                item.dataset.branch = branch;
                if (branch.includes('/')) {
                    item.append(element('span', 'remote-tag', 'remote'));
                }
                return item;
            }));
        }
        baseDropdown.classList.add('visible');
    }

    function hide() {
        baseDropdown.classList.remove('visible');
        activeIndex = -1;
    }

    function select(branch) {
        baseInput.value = currentValue;
        hide();
        baseInput.blur();
        vscode.postMessage({ type: 'selectBase', branch });
        updateStatus();
    }

    function renderWorktrees() {
        worktreeSelect.replaceChildren(...allWorktrees.map(worktree => {
            const state = worktree.detached
                ? 'detached @ ' + String(worktree.headCommit || '').slice(0, 8)
                : (worktree.branch || 'unknown branch');
            const option = element(
                'option',
                undefined,
                (worktree.isLocal ? 'Local — ' : '') + state + ' — ' + worktree.root
            );
            option.value = worktree.root;
            return option;
        }));
        worktreeSelect.value = selectedWorktreeRoot;
        worktreeSelect.disabled = allWorktrees.length === 0;
    }

    /** Replace the status line with text runs; `{ strong }` parts render bold. */
    function setStatus(...parts) {
        status.replaceChildren(...parts.map(part => typeof part === 'string'
            ? document.createTextNode(part)
            : element('strong', undefined, part.strong)));
    }

    function updateStatus() {
        btnUncommitted.classList.toggle('active', mode === 'uncommitted');
        btnActive.classList.toggle('active', mode === 'branch');
        baseField.classList.toggle('disabled', mode === 'uncommitted');
        activeSub.textContent = currentValue ? 'vs ' + currentValue : 'vs base';
        retryGit.hidden = !gitUnavailable && !remotesUnavailable;
        if (gitUnavailable) {
            setStatus('Git unavailable');
            return;
        }
        const compare = compareBranch || currentBranch;
        if (mode === 'uncommitted') {
            setStatus('Active: ', { strong: 'uncommitted' }, ' on ', { strong: compare || '?' },
                '. Comments stay with this review.');
        } else if (compare && currentValue === compare) {
            setStatus({ strong: 'Primary branch self-review' },
                ': intentionally empty. Use Uncommitted for working-tree changes.');
        } else {
            setStatus('Active: ', { strong: compare || '?' }, ' vs ',
                { strong: currentValue || '?' }, '. Saved branch reviews work from any checkout.');
        }
        if (remotesUnavailable) status.append(document.createTextNode(' Remote branches unavailable.'));
    }

    retryGit.onclick = () => vscode.postMessage({ type: 'requestState' });
    worktreeSelect.onfocus = () => vscode.postMessage({ type: 'refreshWorktrees' });
    worktreeSelect.onchange = () => {
        const root = worktreeSelect.value;
        if (root && root !== selectedWorktreeRoot) {
            vscode.postMessage({ type: 'selectWorktree', root });
        }
    };
    btnUncommitted.onclick = () => vscode.postMessage({ type: 'reviewUncommitted' });
    btnActive.onclick = () => vscode.postMessage({ type: 'reviewActiveBranch' });

    baseInput.onfocus = () => {
        searching = true;
        activeIndex = -1;
        vscode.postMessage({ type: 'refreshBranches' });
        render();
    };
    baseInput.oninput = render;
    baseInput.onblur = () => {
        searching = false;
        baseInput.value = currentValue;
        setTimeout(hide, 150);
    };
    baseInput.onkeydown = event => {
        const items = [...baseDropdown.querySelectorAll('.dropdown-item')];
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            activeIndex = Math.max(0, Math.min(items.length - 1, activeIndex + step));
            items.forEach((item, index) => item.classList.toggle('active', index === activeIndex));
        } else if (event.key === 'Enter' && items[activeIndex]) {
            event.preventDefault();
            select(items[activeIndex].dataset.branch);
        } else if (event.key === 'Escape') {
            baseInput.value = currentValue;
            hide();
            baseInput.blur();
        }
    };
    baseDropdown.onmousedown = event => event.preventDefault();
    baseDropdown.onclick = event => {
        const item = event.target.closest('.dropdown-item');
        if (item) {
            select(item.dataset.branch);
        }
    };

    window.addEventListener('message', event => {
        const msg = event.data;
        if (msg.type === 'branches') {
            allBranches = msg.branches || [];
            if (baseDropdown.classList.contains('visible')) {
                render();
            }
        } else if (msg.type === 'worktrees') {
            allWorktrees = msg.worktrees || [];
            selectedWorktreeRoot = msg.selectedRoot || '';
            renderWorktrees();
        } else if (msg.type === 'setState') {
            gitUnavailable = Boolean(msg.gitUnavailable);
            remotesUnavailable = Boolean(msg.remotesUnavailable);
            if (msg.base !== undefined) {
                currentValue = msg.base || '';
                if (!searching) baseInput.value = currentValue;
            }
            if (msg.mode) {
                mode = msg.mode;
            }
            if (msg.currentBranch !== undefined) {
                currentBranch = msg.currentBranch;
            }
            if (msg.compare !== undefined) {
                compareBranch = msg.compare || '';
            }
            if (msg.selectedWorktreeRoot !== undefined) {
                selectedWorktreeRoot = msg.selectedWorktreeRoot || '';
                renderWorktrees();
            }
            updateStatus();
        }
    });

    vscode.postMessage({ type: 'requestState' });
})();
