/*
 * Decision rationale: The PR Review tree
 *
 * What: The tree in the Source Control side bar: the review header, the presented steps with their files, and
 * "All changes" with every changed file, like the Git changes list.
 *
 * Why: The user wants the same entry point as the built-in Git view, but organized by the review steps and
 * opening the merge-base ↔ head diff instead of the working-tree diff.
 *
 * Decision: Two levels, step → files. A click on a file opens the diff of the whole file; the changed lines are
 * visible in the diff itself, so hunk nodes would only repeat them. A file touched by several steps appears under
 * each of them. The tree is rebuilt on every review change; it is small (tens of nodes), so no incremental updates.
 *
 * Consequences:
 *   - Warnings (clone not at head, PR moved, comments waiting for the agent) appear as header rows, not as notifications.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import { ChangedFile } from './core/gitParsing';
import { describePullRequest } from './core/prUrl';
import { PresentedStep, StepFile } from './core/report';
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
