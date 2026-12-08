/*
 * Decision rationale: File versions at the merge-base commit
 *
 * What: Serves read-only documents with a file's content at a commit (the left side of review diffs) and
 * opens single-file diffs and the multi-file diff of a step.
 *
 * Why: The left side must be the merge-base version, which the VS Code Git extension only serves for its own
 * repositories and refs; the review clone may be outside the workspace.
 *
 * Decision: An own `immersive-review:` scheme backed by `git show <commit>:<path>`. The right side is the
 * working file, so go-to-definition, search and the editor features work on the reviewed code.
 * Step diffs use the built-in multi-diff editor (`vscode.changes`).
 *
 * Consequences:
 *   - Content is cached per URI; a commit never changes, so the cache is never invalidated.
 */

import * as path from 'path';
import * as vscode from 'vscode';
import { runGit } from './git';
import { ReviewManager } from './review';
import { emptyRef, parseCommitUri } from './uris';

export class CommitContentProvider implements vscode.TextDocumentContentProvider {
    private readonly cache = new Map<string, string>();

    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const key = uri.toString();
        const cached = this.cache.get(key);
        if (cached !== undefined) {
            return cached;
        }
        const parsed = parseCommitUri(uri);
        if (!parsed || parsed.ref === emptyRef) {
            return '';
        }
        const content = await runGit(parsed.repoRoot, ['show', `${parsed.ref}:${parsed.relativePath}`], true);
        this.cache.set(key, content);
        return content;
    }
}

export interface DiffTarget {
    path: string;
    line?: number;
    side?: 'head' | 'base';
}

export class DiffOpener {
    constructor(private readonly reviews: ReviewManager) {}

    async openFile(target: DiffTarget, options: { preview?: boolean; viewColumn?: vscode.ViewColumn } = {}): Promise<void> {
        const review = this.reviews.requireReview();
        const relative = this.reviews.toRelative(target.path);
        const right = this.reviews.documentUri(relative, 'head');
        const file = this.reviews.changedFile(relative);
        if (!file) {
            const editor = await vscode.window.showTextDocument(right, { preview: options.preview, viewColumn: options.viewColumn });
            if (target.line) {
                reveal(editor, target.line);
            }
            return;
        }
        const left = this.reviews.documentUri(relative, 'base');
        const title = `${path.posix.basename(relative)} (${shortRef(review.base)} ↔ ${shortRef(review.head)})`;
        const line = Math.max(1, target.line ?? this.firstChangedLine(relative) ?? 1);
        await vscode.commands.executeCommand('vscode.diff', left, right, title, {
            preview: options.preview,
            viewColumn: options.viewColumn,
            selection: new vscode.Range(line - 1, 0, line - 1, 0),
        });
        if (target.side === 'base') {
            // The selection option applies to the modified side; base lines are revealed on the original side.
            const original = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === left.toString());
            if (original) {
                reveal(original, line);
            }
        }
    }

    async openStep(stepNumber: number): Promise<void> {
        const review = this.reviews.requireReview();
        const step = review.steps.find(s => s.number === stepNumber);
        if (!step) {
            throw new Error(`Step ${stepNumber} does not exist.`);
        }
        if (step.files.length === 1) {
            const file = step.files[0];
            const hunk = file.hunks[0];
            await this.openFile({ path: file.path, line: hunk && hunk.newRange.count > 0 ? hunk.newRange.start : hunk?.oldRange.start, side: hunk && hunk.newRange.count === 0 ? 'base' : 'head' });
            return;
        }
        const resources = step.files.map(f => {
            const right = this.reviews.documentUri(f.path, 'head');
            return [right, this.reviews.documentUri(f.path, 'base'), right] as [vscode.Uri, vscode.Uri, vscode.Uri];
        });
        await vscode.commands.executeCommand('vscode.changes', `Step ${step.number} · ${step.title}`, resources);
    }

    private firstChangedLine(relative: string): number | undefined {
        const review = this.reviews.requireReview();
        for (const step of review.steps) {
            const file = step.files.find(f => f.path === relative);
            const hunk = file?.hunks.find(h => h.newRange.count > 0);
            if (hunk) {
                return hunk.newRange.start;
            }
        }
        return undefined;
    }
}

function reveal(editor: vscode.TextEditor, line: number): void {
    const position = new vscode.Position(Math.max(0, line - 1), 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function shortRef(ref: string): string {
    return /^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 8) : ref.replace(/^refs\/(heads|remotes)\//, '');
}
