/*
 * Decision rationale: The Immersive Code Review tree
 *
 * What: The tree in the Source Control side bar: the review header, the presented steps with their files, and
 * "All changes" with every changed file, like the Git changes list. The tree follows the active editor: when a
 * changed file's diff becomes active (from the tree, a link in chat, a tab switch), its row is selected.
 *
 * Why: The user wants the same entry point as the built-in Git view, but organized by the review steps and
 * opening the merge-base ↔ head diff instead of the working-tree diff. A diff opened from chat must show in the
 * tree too, so the user sees which step it belongs to.
 *
 * Decision: Two levels, step → files. A click on a file opens the diff of the whole file; the changed lines are
 * visible in the diff itself, so hunk nodes would only repeat them. A file touched by several steps appears under
 * each of them. The tree is rebuilt on every review change; it is small (tens of nodes), so no incremental updates.
 * Following the editor: a row of the file that is already selected stays (the user clicked it under a step); else
 * the current step's row, the first step's row, or the row under "All changes". The tree is revealed only while it
 * is visible, because TreeView.reveal opens a hidden view and would switch the side bar away from the Explorer.
 * The one exception is the first file a chat link opens in a review: then the view is opened on purpose, once per
 * review and window, so the user finds the step list next to the diff; later links leave the side bar alone.
 *
 * Consequences:
 *   - Warnings (clone not at head, PR moved, comments waiting for the agent) appear as header rows, not as notifications.
 *   - A collapsed step expands when the tree follows a file in it; keyboard focus stays in the editor.
 *   - Closing the view after the first link keeps it closed for the rest of the review in this window.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import { ChangedFile } from './core/gitParsing';
import { describePullRequest } from './core/prUrl';
import { PresentedStep, StepFile, stepOfFile } from './core/report';
import { ReviewManager } from './review';

type Node =
    | { type: 'info'; label: string; description?: string; icon: string; tooltip?: string; command?: vscode.Command }
    | { type: 'step'; step: PresentedStep }
    | { type: 'file'; file: StepFile; step: PresentedStep }
    | { type: 'all'; files: ChangedFile[] }
    | { type: 'changed'; file: ChangedFile };

const statusLetter: Record<ChangedFile['status'], string> = {
    added: 'A',
    modified: 'M',
    deleted: 'D',
    renamed: 'R',
    copied: 'C',
    typeChanged: 'T',
};

/** The Immersive Code Review view: the tree and its following of the active editor. */
export class StepsView implements vscode.Disposable {
    private readonly provider: StepsTreeProvider;
    private readonly view: vscode.TreeView<Node>;
    private readonly disposables: vscode.Disposable[] = [];
    private timer: NodeJS.Timeout | undefined;
    /** The review whose first chat link already opened this view. */
    private shownForReview: string | undefined;

    constructor(private readonly reviews: ReviewManager) {
        this.provider = new StepsTreeProvider(reviews);
        this.view = vscode.window.createTreeView('immersiveReview.steps', { treeDataProvider: this.provider });
        this.disposables.push(
            this.view,
            vscode.window.onDidChangeActiveTextEditor(() => this.schedule()),
            vscode.window.tabGroups.onDidChangeTabs(() => this.schedule()),
            this.view.onDidChangeVisibility(e => {
                if (e.visible) {
                    this.schedule();
                }
            }),
        );
    }

    dispose(): void {
        clearTimeout(this.timer);
        this.disposables.forEach(d => d.dispose());
    }

    /** Opens the view at a file the first time a link opens a file of the active review. */
    async showOnFirstLink(filePath: string): Promise<void> {
        const review = this.reviews.active;
        if (!review || this.shownForReview === review.id) {
            return;
        }
        this.shownForReview = review.id;
        const node = this.provider.nodeOf(filePath);
        if (!this.view.visible && node) {
            await Promise.resolve(this.view.reveal(node, { select: true, focus: false })).catch(() => undefined);
        }
    }

    // Debounced: one diff opening fires several tab and editor events, and a redirected link replaces its tab.
    private schedule(): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.followActiveEditor(), 100);
    }

    private async followActiveEditor(): Promise<void> {
        if (!this.view.visible || !this.reviews.active) {
            return;
        }
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        const uri = input instanceof vscode.TabInputTextDiff ? input.modified : input instanceof vscode.TabInputText ? input.uri : undefined;
        const location = uri ? this.reviews.locate(uri) : undefined;
        if (!location) {
            return;
        }
        const selected = this.view.selection[0];
        if (selected && (selected.type === 'file' || selected.type === 'changed') && selected.file.path === location.path) {
            return;
        }
        const node = this.provider.nodeOf(location.path);
        if (node) {
            // The tree may be rebuilding at the same moment; the next editor change reveals again.
            await Promise.resolve(this.view.reveal(node, { select: true, focus: false })).catch(() => undefined);
        }
    }
}

export class StepsTreeProvider implements vscode.TreeDataProvider<Node> {
    private readonly changeEmitter = new vscode.EventEmitter<Node | undefined>();
    readonly onDidChangeTreeData = this.changeEmitter.event;

    constructor(private readonly reviews: ReviewManager) {
        reviews.onDidChange(() => this.changeEmitter.fire(undefined));
    }

    getTreeItem(node: Node): vscode.TreeItem {
        const review = this.reviews.active!;
        switch (node.type) {
            case 'info': {
                const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
                item.description = node.description;
                item.tooltip = node.tooltip;
                item.iconPath = new vscode.ThemeIcon(node.icon);
                item.command = node.command;
                return item;
            }
            case 'step': {
                const current = review.currentStep === node.step.number;
                const done = review.currentStep !== undefined && node.step.number < review.currentStep;
                const item = new vscode.TreeItem(`${node.step.number}. ${node.step.title}`,
                    current ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
                item.id = `step-${node.step.number}`;
                item.description = `${node.step.files.length} file${node.step.files.length === 1 ? '' : 's'}${current ? ' · current' : ''}`;
                item.iconPath = new vscode.ThemeIcon(current ? 'debug-stackframe' : done ? 'pass' : 'circle-outline');
                item.contextValue = 'step';
                item.tooltip = `Utility steps: ${node.step.utilitySteps.join(', ')}`;
                return item;
            }
            case 'file': {
                const item = new vscode.TreeItem(this.reviews.documentUri(node.file.path, 'head'), vscode.TreeItemCollapsibleState.None);
                item.id = `step-${node.step.number}/${node.file.path}`;
                item.label = path.posix.basename(node.file.path);
                item.description = path.posix.dirname(node.file.path);
                item.contextValue = 'file';
                item.command = { command: 'immersiveReview.openDiff', title: 'Open Diff', arguments: [{ path: node.file.path }] };
                return item;
            }
            case 'all': {
                const item = new vscode.TreeItem('All changes', vscode.TreeItemCollapsibleState.Collapsed);
                item.id = 'all-changes';
                item.description = `${node.files.length} files`;
                item.iconPath = new vscode.ThemeIcon('git-compare');
                return item;
            }
            case 'changed': {
                const item = new vscode.TreeItem(this.reviews.documentUri(node.file.path, 'head'), vscode.TreeItemCollapsibleState.None);
                item.id = `all/${node.file.path}`;
                item.label = path.posix.basename(node.file.path);
                const renamed = node.file.oldPath ? ` ← ${node.file.oldPath}` : '';
                item.description = `${statusLetter[node.file.status]} · ${path.posix.dirname(node.file.path)}${renamed}`;
                item.contextValue = 'file';
                item.command = { command: 'immersiveReview.openDiff', title: 'Open Diff', arguments: [{ path: node.file.path }] };
                return item;
            }
        }
    }

    getChildren(node?: Node): Node[] {
        const review = this.reviews.active;
        if (!review) {
            // A review folder found in the workspace that could not be opened; empty otherwise, so the welcome text shows.
            const error = this.reviews.lastOpenError;
            return error && !node ? [{ type: 'info', label: error, icon: 'error', tooltip: error }] : [];
        }
        if (!node) {
            return [...this.header(), ...review.steps.map(step => ({ type: 'step' as const, step })), { type: 'all', files: review.changedFiles }];
        }
        switch (node.type) {
            case 'step':
                return node.step.files.map(file => ({ type: 'file' as const, file, step: node.step }));
            case 'all':
                return node.files.map(file => ({ type: 'changed' as const, file }));
            default:
                return [];
        }
    }

    getParent(node: Node): Node | undefined {
        switch (node.type) {
            case 'file':
                return { type: 'step', step: node.step };
            case 'changed':
                return { type: 'all', files: this.reviews.active?.changedFiles ?? [] };
            default:
                return undefined;
        }
    }

    /** The row a file is revealed at: under its step (see stepOfFile), else under "All changes". */
    nodeOf(filePath: string): Node | undefined {
        const review = this.reviews.active;
        if (!review) {
            return undefined;
        }
        const step = stepOfFile(review.steps, review.currentStep, filePath);
        const file = step?.files.find(f => f.path === filePath);
        if (step && file) {
            return { type: 'file', file, step };
        }
        const changed = review.changedFiles.find(f => f.path === filePath);
        return changed ? { type: 'changed', file: changed } : undefined;
    }

    private header(): Node[] {
        const review = this.reviews.active!;
        const nodes: Node[] = [];
        const title = review.pr ? describePullRequest(review.pr) : `${review.head}`;
        nodes.push({
            type: 'info',
            label: title,
            description: `${review.baseCommit.slice(0, 8)}…${review.headCommit.slice(0, 8)}`,
            icon: review.pr ? 'git-pull-request' : 'git-branch',
            tooltip: `${review.repoRoot}\nbase ${review.base} (merge-base ${review.baseCommit})\nhead ${review.head} (${review.headCommit})`,
            command: review.pr ? { command: 'vscode.open', title: 'Open Pull Request', arguments: [vscode.Uri.parse(review.pr.url)] } : undefined,
        });
        for (const warning of this.reviews.warnings()) {
            const isError = warning.startsWith('Error: ');
            nodes.push({ type: 'info', label: warning.replace(/^(Warning|Error): /, ''), icon: isError ? 'error' : 'warning', tooltip: warning });
        }
        const waiting = review.store.pendingEvents().length;
        if (waiting > 0) {
            nodes.push({
                type: 'info',
                label: `${waiting} comment${waiting === 1 ? '' : 's'} waiting for the agent`,
                description: 'send again',
                icon: 'comment-unresolved',
                command: { command: 'immersiveReview.resendPending', title: 'Send to the agent' },
            });
        }
        return nodes;
    }
}
