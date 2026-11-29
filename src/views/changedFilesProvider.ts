import * as vscode from 'vscode';
import * as path from 'path';
import {
    CommitInfo,
    DiffPlan,
    FileChange,
    Review,
    PreparedDiffState,
} from '../types';
import { FileDiffUris, GitService, parseDiffDocumentUri } from '../git/gitService';
import { StorageService } from '../storage/storageService';
import { ReviewRegistry } from '../services/reviewRegistry';
import { isEffectiveReviewProjection, ReviewAnchorResolver } from '../comments/reviewAnchorResolver';
import { errorMessage } from '../util/guards';

export type ChangedFileTreeItem = SectionItem | FolderItem | FileChangeItem | CommitItem | MessageItem;

export class ChangedFilesProvider implements vscode.TreeDataProvider<ChangedFileTreeItem> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ChangedFileTreeItem | undefined>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private files: readonly FileChange[] = [];
    private commits: readonly CommitInfo[] = [];
    private plan: DiffPlan | undefined;
    /** File rows of the current files section, to recognise replaced rows cheaply. */
    private currentRows = new WeakSet<FileChangeItem>();
    /** Folder of each nested file item, for getParent (reveal, expand). */
    private readonly fileParents = new WeakMap<FileChangeItem, FolderItem>();
    private preparedState: PreparedDiffState | undefined;
    private reviewedFiles = new Set<string>();
    private filesSection: SectionItem | undefined;
    private commitsSection: SectionItem | undefined;
    private requestGeneration = 0;

    constructor(
        private readonly gitService: GitService,
        private readonly storageService: StorageService,
        private readonly reviewRegistry: ReviewRegistry,
        private readonly anchorResolver?: ReviewAnchorResolver
    ) {
        this.reviewedFiles = new Set(reviewRegistry.getReviewedFiles());
    }

    getTreeItem(element: ChangedFileTreeItem): vscode.TreeItem {
        return element;
    }

    getChildren(element?: ChangedFileTreeItem): ChangedFileTreeItem[] {
        if (!element) {
            return this.buildRootSections();
        }
        if (element instanceof SectionItem) {
            return element.getChildren();
        }
        if (element instanceof FolderItem) {
            return element.children;
        }
        return [];
    }

    getParent(element: ChangedFileTreeItem): ChangedFileTreeItem | undefined {
        if (element instanceof FileChangeItem) {
            // A nested file's parent is its folder, not the Files section.
            return this.fileParents.get(element) ?? this.filesSection;
        }
        if (element instanceof FolderItem) {
            return this.filesSection;
        }
        if (element instanceof CommitItem) {
            return this.commitsSection;
        }
        return undefined;
    }

    private buildRootSections(): ChangedFileTreeItem[] {
        if (!this.plan) {
            return [];
        }
        if (this.files.length === 0 && this.commits.length === 0) {
            return this.plan.kind === 'worktree'
                ? [new MessageItem('No uncommitted changes', 'HEAD and the working tree are identical.')]
                : [new MessageItem('No changes between these branches', 'The saved target commit matches its merge base.')];
        }

        this.filesSection ??= new SectionItem(
            'Files',
            'files',
            this.buildFileTree(),
            this.files.length
        );
        this.commitsSection ??= new SectionItem(
            'Commits',
            'commits',
            this.buildCommitList(),
            this.commits.length,
            vscode.TreeItemCollapsibleState.Collapsed
        );
        return [this.filesSection, this.commitsSection];
    }

    private buildFileTree(): ChangedFileTreeItem[] {
        this.currentRows = new WeakSet();
        const commentCounts = this.getCommentCounts();
        const groups = new Map<string, FileChange[]>();
        const rootFiles: FileChange[] = [];

        for (const file of this.files) {
            const slashIndex = file.filePath.lastIndexOf('/');
            if (slashIndex === -1) {
                rootFiles.push(file);
            } else {
                const directory = file.filePath.substring(0, slashIndex);
                const directoryFiles = groups.get(directory) ?? [];
                directoryFiles.push(file);
                groups.set(directory, directoryFiles);
            }
        }

        const items: ChangedFileTreeItem[] = [];
        for (const directory of [...groups.keys()].sort()) {
            const children = (groups.get(directory) ?? [])
                .sort((left, right) => left.filePath.localeCompare(right.filePath))
                .map(file => this.createFileItem(file, commentCounts, true));
            const folder = new FolderItem(directory, children, this.plan?.worktreeRoot);
            for (const child of children) {
                this.fileParents.set(child, folder);
            }
            items.push(folder);
        }
        for (const file of rootFiles.sort((left, right) => left.filePath.localeCompare(right.filePath))) {
            items.push(this.createFileItem(file, commentCounts, false));
        }
        return items;
    }

    private buildCommitList(): CommitItem[] {
        return this.commits.map(commit => new CommitItem(commit));
    }

    private createFileItem(
        file: FileChange,
        commentCounts: Map<string, number>,
        useBasename: boolean
    ): FileChangeItem {
        if (!this.plan) {
            throw new Error('Cannot create a changed-file item without a DiffPlan');
        }
        const item = new FileChangeItem(
            file,
            this.plan,
            this.gitService.getFileDiffUris(this.plan, file),
            commentCounts.get(file.filePath) ?? 0,
            useBasename
        );
        item.checkboxState = this.reviewedFiles.has(file.filePath)
            ? vscode.TreeItemCheckboxState.Checked
            : vscode.TreeItemCheckboxState.Unchecked;
        this.currentRows.add(item);
        return item;
    }

    private getCommentCounts(): Map<string, number> {
        const counts = new Map<string, number>();
        if (!this.plan) {
            return counts;
        }
        const state = this.anchorResolver?.getAppliedState(this.plan);
        if (!state) {
            return counts;
        }
        for (const projection of state.projections) {
            const thread = projection.thread;
            if (thread.state === 'unresolved' && isEffectiveReviewProjection(projection)) {
                counts.set(
                    thread.filePath,
                    (counts.get(thread.filePath) ?? 0) + 1
                );
            }
        }
        return counts;
    }

    setFileItemReviewed(item: FileChangeItem, checked: boolean): void {
        const { filePath, oldFilePath, status } = item.fileChange;
        if (!this.plan || !sameComparison(item.diffPlan, this.plan)
            || !this.files.some(file => file.filePath === filePath && file.oldFilePath === oldFilePath && file.status === status)) {
            return;
        }
        this.setFileReviewed(filePath, checked);
        // Membership check without building rows: the set holds the rows of
        // the files section as last built, and is replaced on every rebuild.
        if (!this.filesSection || !this.currentRows.has(item)) {
            // The event came from a row that was since replaced (an identical
            // refresh, or a redraw for another late click): redraw so the
            // current row shows the state just saved.
            this.fireChange();
        }
    }

    setFileReviewed(filePath: string, checked: boolean): void {
        if (checked) {
            this.reviewedFiles.add(filePath);
        } else {
            this.reviewedFiles.delete(filePath);
        }

        const activeReview = this.reviewRegistry.getActiveReview();
        if (activeReview && activeReview.id === this.plan?.reviewId) {
            this.reviewRegistry.setReviewedFiles([...this.reviewedFiles]);
        }
    }

    /**
     * Resolve and query a review without changing visible provider state. This is
     * the async half used by an extension coordinator before an atomic apply.
     */
    async prepareRefresh(input: Review | DiffPlan, signal?: AbortSignal): Promise<PreparedDiffState> {
        const plan = isDiffPlan(input)
            ? freezeDiffPlan(input)
            : await this.gitService.prepareDiffPlan(input);
        const review = isDiffPlan(input)
            ? this.reviewRegistry.listReviews().find(candidate => candidate.id === plan.reviewId)
            : input;
        const annotatedFiles = plan.kind === 'worktree' ? new Set(
            this.storageService.loadCommentsForReview(plan.reviewId)?.threads.map(thread => thread.filePath)
        ) : undefined;
        const [files, commits] = await Promise.all([
            this.gitService.getChangedFiles(plan, signal, annotatedFiles),
            this.gitService.getCommitsForDiff(plan),
        ]);

        return Object.freeze({
            plan,
            files: Object.freeze(files.map(file => Object.freeze({ ...file }))),
            commits: Object.freeze(commits.map(commit => Object.freeze({ ...commit }))),
            reviewedFiles: Object.freeze([...(review?.reviewedFiles ?? [])]),
        });
    }

    /**
     * Synchronously publish a prepared state and invalidate older async refreshes.
     * Coordinators can apply this and then update comments/decorations as one turn.
     */
    applyPreparedState(state: PreparedDiffState): void {
        this.requestGeneration++;
        this.commitPreparedState(state);
    }

    /** Prepare and apply unless a newer request supersedes this one. */
    async refresh(input: Review | DiffPlan): Promise<boolean> {
        const generation = ++this.requestGeneration;
        try {
            const state = await this.prepareRefresh(input);
            if (generation !== this.requestGeneration) {
                return false;
            }
            this.commitPreparedState(state);
            return true;
        } catch (error: unknown) {
            if (generation !== this.requestGeneration) {
                return false;
            }
            this.files = [];
            this.commits = [];
            this.plan = undefined;
            this.preparedState = undefined;
            this.filesSection = undefined;
            this.commitsSection = undefined;
            vscode.window.showErrorMessage(`Failed to prepare review diff: ${errorMessage(error)}`);
            this._onDidChangeTreeData.fire(undefined);
            return false;
        }
    }

    private commitPreparedState(state: PreparedDiffState): void {
        this.preparedState = state;
        this.plan = state.plan;
        this.files = state.files;
        this.commits = state.commits;
        this.reviewedFiles = new Set(state.reviewedFiles);
        this.filesSection = undefined;
        this.commitsSection = undefined;
        this._onDidChangeTreeData.fire(undefined);
    }

    /** Adopt the scan's hash baselines without replacing any displayed file rows or URIs. */
    updateWorktreeHashBaselines(plan: DiffPlan, files: readonly FileChange[]): void {
        if (this.preparedState?.plan === plan) {
            this.preparedState = Object.freeze({ ...this.preparedState, files });
        }
    }

    getPreparedState(): PreparedDiffState | undefined {
        return this.preparedState;
    }

    getDiffPlan(): DiffPlan | undefined {
        return this.plan;
    }

    getAllExpandableItems(): ChangedFileTreeItem[] {
        this.buildRootSections();
        const items: ChangedFileTreeItem[] = [];
        if (this.filesSection) {
            items.push(this.filesSection);
            for (const child of this.filesSection.getChildren()) {
                if (child instanceof FolderItem) {
                    items.push(child);
                }
            }
        }
        if (this.commitsSection) {
            items.push(this.commitsSection);
        }
        return items;
    }

    getAllFileItems(): FileChangeItem[] {
        this.buildRootSections();
        const items: FileChangeItem[] = [];
        if (!this.filesSection) {
            return items;
        }
        for (const child of this.filesSection.getChildren()) {
            if (child instanceof FileChangeItem) {
                items.push(child);
            } else if (child instanceof FolderItem) {
                items.push(...child.children);
            }
        }
        return items;
    }

    getAllFilePaths(): string[] {
        return this.files.map(file => file.filePath);
    }

    /** Navigation may rebind an old tab, but never across review/worktree owners. */
    getFileItemForUri(uri: vscode.Uri): FileChangeItem | undefined {
        const plan = this.plan;
        if (!plan) {
            return undefined;
        }
        const items = this.getAllFileItems();
        const exact = items.find(item => item.leftUri.toString() === uri.toString()
            || item.rightUri.toString() === uri.toString());
        if (exact) {
            return exact;
        }
        if (uri.scheme === 'file') {
            const relative = path.relative(plan.worktreeRoot, uri.fsPath).split(path.sep).join('/');
            return items.find(item => item.fileChange.filePath === relative);
        }
        const parsed = parseDiffDocumentUri(uri);
        if (!parsed || parsed.reviewId !== plan.reviewId || !parsed.worktreeRoot
            || path.relative(parsed.worktreeRoot, plan.worktreeRoot) !== '') {
            return undefined;
        }
        return items.find(item => parsed.filePath === (parsed.side === 'original'
            ? item.fileChange.oldFilePath ?? item.fileChange.filePath
            : item.fileChange.filePath));
    }

    clearReviewProgress(): void {
        this.requestGeneration++;
        this.reviewedFiles.clear();
        if (this.preparedState) {
            this.preparedState = Object.freeze({ ...this.preparedState, reviewedFiles: [] });
        }
        this.fireChange();
    }

    clear(): void {
        this.requestGeneration++;
        this.files = [];
        this.commits = [];
        this.plan = undefined;
        this.preparedState = undefined;
        this.reviewedFiles.clear();
        this.filesSection = undefined;
        this.commitsSection = undefined;
        this._onDidChangeTreeData.fire(undefined);
    }

    fireChange(): void {
        this.filesSection = undefined;
        this.commitsSection = undefined;
        this._onDidChangeTreeData.fire(undefined);
    }

    dispose(): void {
        this.requestGeneration++;
        this._onDidChangeTreeData.dispose();
    }
}

export class SectionItem extends vscode.TreeItem {
    constructor(
        label: string,
        public readonly sectionType: 'files' | 'commits',
        private readonly children: ChangedFileTreeItem[],
        count: number,
        collapsibleState: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.Expanded
    ) {
        super(label, collapsibleState);
        this.description = `${count}`;
        this.contextValue = 'section';
        this.iconPath = sectionType === 'files'
            ? new vscode.ThemeIcon('files')
            : new vscode.ThemeIcon('git-commit');
    }

    getChildren(): ChangedFileTreeItem[] {
        return this.children;
    }
}

export class FolderItem extends vscode.TreeItem {
    constructor(
        public readonly folderPath: string,
        public readonly children: FileChangeItem[],
        worktreeRoot?: string
    ) {
        super(folderPath, vscode.TreeItemCollapsibleState.Expanded);
        this.iconPath = vscode.ThemeIcon.Folder;
        this.contextValue = 'folder';
        this.description = `${children.length}`;

        if (worktreeRoot) {
            this.resourceUri = vscode.Uri.joinPath(vscode.Uri.file(worktreeRoot), folderPath);
        }
    }
}

export class FileChangeItem extends vscode.TreeItem {
    readonly leftUri: vscode.Uri;
    readonly rightUri: vscode.Uri;
    readonly commentUri: vscode.Uri;

    constructor(
        public readonly fileChange: FileChange,
        public readonly diffPlan: DiffPlan,
        uris: FileDiffUris,
        public readonly commentCount: number = 0,
        useBasename: boolean = false
    ) {
        const displayName = useBasename
            ? fileChange.filePath.substring(fileChange.filePath.lastIndexOf('/') + 1)
            : fileChange.filePath;
        super(displayName, vscode.TreeItemCollapsibleState.None);
        this.leftUri = uris.left;
        this.rightUri = uris.right;
        this.commentUri = fileChange.status === 'deleted' ? uris.left : uris.right;

        this.resourceUri = vscode.Uri.joinPath(
            vscode.Uri.file(diffPlan.worktreeRoot),
            fileChange.filePath
        );

        const statusLabel = fileChange.status.charAt(0).toUpperCase();
        const commentLabel = commentCount > 0
            ? ` (${commentCount} unresolved comment${commentCount === 1 ? '' : 's'})`
            : '';
        this.tooltip = `${fileChange.status}: ${fileChange.filePath}${commentLabel}`;
        this.description = commentCount > 0 ? `${statusLabel}  💬 ${commentCount}` : statusLabel;
        this.contextValue = 'fileChange';

        switch (fileChange.status) {
            case 'added':
                this.iconPath = new vscode.ThemeIcon(
                    'diff-added',
                    new vscode.ThemeColor('gitDecoration.addedResourceForeground')
                );
                break;
            case 'deleted':
                this.iconPath = new vscode.ThemeIcon(
                    'diff-removed',
                    new vscode.ThemeColor('gitDecoration.deletedResourceForeground')
                );
                break;
            case 'renamed':
                this.iconPath = new vscode.ThemeIcon(
                    'diff-renamed',
                    new vscode.ThemeColor('gitDecoration.renamedResourceForeground')
                );
                break;
            default:
                this.iconPath = new vscode.ThemeIcon(
                    'diff-modified',
                    new vscode.ThemeColor('gitDecoration.modifiedResourceForeground')
                );
                break;
        }

        this.command = {
            command: 'localPrReview.openDiff',
            title: 'Open Diff',
            arguments: [this],
        };
    }
}

export class CommitItem extends vscode.TreeItem {
    constructor(public readonly commit: CommitInfo) {
        super(commit.message, vscode.TreeItemCollapsibleState.None);
        this.description = commit.relativeDate;
        this.tooltip = `${commit.shortHash} by ${commit.author}\n${commit.message}\n${commit.relativeDate}`;
        this.iconPath = new vscode.ThemeIcon('git-commit');
        this.contextValue = 'commit';
    }
}

export class MessageItem extends vscode.TreeItem {
    constructor(label: string, tooltip?: string) {
        super(label, vscode.TreeItemCollapsibleState.None);
        this.tooltip = tooltip;
        this.iconPath = new vscode.ThemeIcon('info');
        this.contextValue = 'message';
    }
}

function sameComparison(previous: DiffPlan, current: DiffPlan): boolean {
    if (previous.reviewId !== current.reviewId || previous.worktreeRoot !== current.worktreeRoot) return false;
    if (previous.kind === 'worktree' && current.kind === 'worktree') {
        return previous.planId === current.planId && previous.branch === current.branch && previous.headCommit === current.headCommit;
    }
    return previous.kind === 'branch' && current.kind === 'branch'
        && previous.baseBranch === current.baseBranch && previous.targetBranch === current.targetBranch
        && previous.baseCommit === current.baseCommit && previous.mergeBaseCommit === current.mergeBaseCommit
        && previous.targetCommit === current.targetCommit;
}

function isDiffPlan(value: Review | DiffPlan): value is DiffPlan {
    return 'kind' in value && (value.kind === 'branch' || value.kind === 'worktree');
}

function freezeDiffPlan(plan: DiffPlan): DiffPlan {
    if (plan.kind === 'branch') {
        const left = Object.freeze({ kind: 'git' as const, ref: plan.left.ref });
        const right = Object.freeze({ kind: 'git' as const, ref: plan.right.ref });
        return Object.freeze({
            kind: 'branch' as const,
            reviewId: plan.reviewId,
            worktreeRoot: plan.worktreeRoot,
            baseBranch: plan.baseBranch,
            targetBranch: plan.targetBranch,
            baseCommit: plan.baseCommit,
            mergeBaseCommit: plan.mergeBaseCommit,
            targetCommit: plan.targetCommit,
            left,
            right,
        });
    }

    const left = Object.freeze({ kind: 'git' as const, ref: plan.left.ref });
    const right = Object.freeze({
        kind: 'worktree' as const,
        reviewId: plan.right.reviewId,
        headCommit: plan.right.headCommit,
        planId: plan.right.planId,
        worktreeRoot: plan.right.worktreeRoot,
    });
    return Object.freeze({
        kind: 'worktree' as const,
        reviewId: plan.reviewId,
        worktreeRoot: plan.worktreeRoot,
        branch: plan.branch,
        headCommit: plan.headCommit,
        planId: plan.planId,
        left,
        right,
    });
}
