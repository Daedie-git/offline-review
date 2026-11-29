import * as vscode from 'vscode';
import { formatReviewLabel, Review } from '../types';
import { ReviewRegistry } from '../services/reviewRegistry';

export class ReviewsProvider implements vscode.TreeDataProvider<ReviewItem> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ReviewItem | undefined>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
    private readonly managerChange: vscode.Disposable;

    constructor(private readonly reviewRegistry: ReviewRegistry) {
        this.managerChange = this.reviewRegistry.onDidChange(() => this.refresh());
    }

    getTreeItem(element: ReviewItem): vscode.TreeItem {
        return element;
    }

    getChildren(): ReviewItem[] {
        const activeId = this.reviewRegistry.getActiveReview()?.id;
        return this.reviewRegistry.listReviews().map(
            review => new ReviewItem(review, review.id === activeId)
        );
    }

    refresh(): void {
        this._onDidChangeTreeData.fire(undefined);
    }

    dispose(): void {
        this.managerChange.dispose();
        this._onDidChangeTreeData.dispose();
    }
}

export class ReviewItem extends vscode.TreeItem {
    constructor(
        public readonly review: Review,
        isActive: boolean
    ) {
        super(formatReviewLabel(review), vscode.TreeItemCollapsibleState.None);

        const created = new Date(review.createdAt).toLocaleString();
        if (review.mode === 'uncommitted') {
            this.tooltip = `Uncommitted changes on ${review.branch}\nCreated: ${created}`;
            this.iconPath = new vscode.ThemeIcon('git-commit');
        } else {
            this.tooltip = review.baseBranch === review.targetBranch
                ? `Primary branch self-review (intentionally empty)\nCreated: ${created}`
                : `Branch review\nCreated: ${created}`;
            this.iconPath = new vscode.ThemeIcon('git-pull-request');
        }

        this.contextValue = 'localPr';
        this.description = isActive
            ? `active · ${review.mode}`
            : review.mode;
        if (isActive) {
            this.iconPath = new vscode.ThemeIcon('check', new vscode.ThemeColor('charts.green'));
        }

        this.command = {
            command: 'localPrReview.activateReview',
            title: 'Activate Review',
            arguments: [this],
        };
    }
}
