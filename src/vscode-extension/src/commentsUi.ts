/*
 * Decision rationale: Review threads in the diff
 *
 * What: Renders every review thread with the VS Code Comments API on the diff sides (the working file on the
 * right, the merge-base version on the left) and turns the user's input in the comment box into thread messages.
 *
 * Why: The user reads the agent's explanations and talks to the agent inside the diff, and pull request
 * threads appear where they belong in the code.
 *
 * Decision: One CommentController owned by the extension; the ThreadStore is the single source of truth and
 * the VS Code threads are re-rendered from it after every change. The comment box has a single "Send" action:
 * every message goes to the agent, and the PR prefix decides whether it is meant for the pull request.
 * The host's built-in session comments (addComment) were rejected: they cannot carry pull request threads,
 * kinds or a publish action.
 *
 * Consequences:
 *   - Commenting is offered on changed files only.
 *   - Explanation threads of the current step are expanded, those of other steps collapsed.
 */

import * as vscode from 'vscode';
import { ReviewThread, threadContextValue, threadLabel } from './core/threads';
import { ReviewManager, errorMessage } from './review';

export class ReviewComments implements vscode.Disposable {
    private readonly controller: vscode.CommentController;
    private readonly rendered = new Map<string, vscode.CommentThread>();
    private readonly disposables: vscode.Disposable[] = [];
    private lastStep: number | undefined;

    constructor(private readonly reviews: ReviewManager) {
        this.controller = vscode.comments.createCommentController('immersiveReview', 'Immersive Review');
        this.controller.options = {
            prompt: 'Ask the agent, or start with PR: to post to the pull request',
            placeHolder: 'Message for the agent. Start with PR: for a pull request comment.',
        };
        this.controller.commentingRangeProvider = {
            provideCommentingRanges: (document: vscode.TextDocument) => {
                if (!this.reviews.locate(document.uri)) {
                    return [];
                }
                return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
            },
        };
        this.disposables.push(this.controller, reviews.onDidChange(() => this.render()));
        this.render();
    }

    dispose(): void {
        this.rendered.forEach(t => t.dispose());
        this.disposables.forEach(d => d.dispose());
    }

    /** The "Send" button of the comment box. */
    send(reply: vscode.CommentReply): void {
        const text = reply.text.trim();
        if (!text) {
            return;
        }
        try {
            const threadId = this.idOf(reply.thread);
            if (threadId) {
                this.reviews.userMessage(threadId, text);
                return;
            }
            const location = this.reviews.locate(reply.thread.uri);
            if (!location) {
                throw new Error('This file is not part of the active review.');
            }
            const range = reply.thread.range ?? new vscode.Range(0, 0, 0, 0);
            // The temporary thread VS Code created for the new comment is replaced by the rendered one.
            reply.thread.dispose();
            this.reviews.userThread(location, range.start.line + 1, range.end.line + 1, text);
        } catch (error) {
            void vscode.window.showErrorMessage(errorMessage(error));
        }
    }

    idOf(thread: vscode.CommentThread): string | undefined {
        for (const [id, rendered] of this.rendered) {
            if (rendered === thread) {
                return id;
            }
        }
        return undefined;
    }

    private render(): void {
        const review = this.reviews.active;
        const threads = review?.store.all() ?? [];
        const stepChanged = review?.currentStep !== this.lastStep;
        this.lastStep = review?.currentStep;
        const live = new Set(threads.map(t => t.id));
        for (const [id, thread] of this.rendered) {
            if (!live.has(id)) {
                thread.dispose();
                this.rendered.delete(id);
            }
        }
        for (const thread of threads) {
            try {
                this.renderThread(thread, review!.currentStep, stepChanged);
            } catch {
                // A thread on a file that left the review is kept in the state but not shown.
            }
        }
    }

    private renderThread(thread: ReviewThread, currentStep: number | undefined, stepChanged: boolean): void {
        const uri = this.reviews.documentUri(thread.path, thread.side);
        const range = new vscode.Range(thread.startLine - 1, 0, thread.endLine - 1, 0);
        let rendered = this.rendered.get(thread.id);
        if (rendered && rendered.uri.toString() !== uri.toString()) {
            rendered.dispose();
            rendered = undefined;
        }
        if (!rendered) {
            rendered = this.controller.createCommentThread(uri, range, []);
            rendered.collapsibleState = this.initialState(thread, currentStep);
            this.rendered.set(thread.id, rendered);
        } else if (thread.kind === 'explanation' && stepChanged) {
            rendered.collapsibleState = this.initialState(thread, currentStep);
        }
        rendered.range = range;
        rendered.label = threadLabel(thread);
        rendered.contextValue = threadContextValue(thread);
        rendered.canReply = true;
        rendered.state = thread.resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
        rendered.comments = thread.messages.map(m => ({
            body: new vscode.MarkdownString(m.body),
            mode: vscode.CommentMode.Preview,
            author: { name: m.author === 'user' ? 'You' : m.author === 'agent' ? 'Agent' : m.authorName ?? 'Reviewer' },
            label: m.pending ? 'waiting for the agent' : m.toPr ? 'for the PR' : undefined,
            timestamp: new Date(m.createdAt),
        }));
    }

    private initialState(thread: ReviewThread, currentStep: number | undefined): vscode.CommentThreadCollapsibleState {
        if (thread.resolved) {
            return vscode.CommentThreadCollapsibleState.Collapsed;
        }
        if (thread.kind === 'explanation') {
            return thread.step === currentStep ? vscode.CommentThreadCollapsibleState.Expanded : vscode.CommentThreadCollapsibleState.Collapsed;
        }
        return thread.messages.some(m => m.pending) ? vscode.CommentThreadCollapsibleState.Expanded : vscode.CommentThreadCollapsibleState.Collapsed;
    }
}
