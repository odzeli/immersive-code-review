/*
 * Decision rationale: Extension entry point
 *
 * What: Creates the review services, registers the tree, comments, link redirect, agent tools, commands,
 * the status bar entry, the periodic pull request sync and the requirements check.
 *
 * Why: The parts depend on one ReviewManager and must be created in order and disposed together.
 *
 * Decision: Activation on startup finished, because the agent tools must exist before the agent's first
 * call and a review restored from the previous session must show its comments without user action.
 * The requirements check runs after activation without blocking it, so a missing runtime or MCP server is
 * offered for installation before the first review rather than failing in the middle of one.
 *
 * Consequences:
 *   - Periodic sync runs only while a review with a pull request is active; failures are shown in the status bar tooltip, not as pop-ups.
 */

import * as vscode from 'vscode';
import { AgentBridge } from './agentBridge';
import { ReviewComments } from './commentsUi';
import { describePullRequest } from './core/prUrl';
import { CommitContentProvider, DiffOpener, DiffTarget } from './diffs';
import { LinkRedirect } from './linkRedirect';
import { azureDevOpsPatSecret } from './pr/azureDevOps';
import { ReviewManager, errorMessage } from './review';
import { Requirements } from './requirements';
import { StepsView } from './stepsView';
import { registerTools } from './tools';
import { baseScheme } from './uris';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const reviews = new ReviewManager(context);
    const diffs = new DiffOpener(reviews);
    const comments = new ReviewComments(reviews);
    const tree = new StepsView(reviews);
    const links = new LinkRedirect(reviews, diffs, path => tree.showOnFirstLink(path));
    const agent = new AgentBridge(reviews);
    const requirements = new Requirements(context);
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    const sync = new PullRequestSync(reviews, status);

    context.subscriptions.push(
        reviews, comments, links, agent, tree, requirements, status, sync,
        vscode.workspace.registerTextDocumentContentProvider(baseScheme, new CommitContentProvider()),
        ...registerTools(reviews, diffs),

        command('immersiveReview.send', (reply: vscode.CommentReply) => comments.send(reply)),
        command('immersiveReview.publishThread', (thread: vscode.CommentThread) => {
            const id = comments.idOf(thread);
            if (id) {
                reviews.requestPublish(id);
            }
        }),
        command('immersiveReview.openRemoteThread', (thread: vscode.CommentThread) => {
            const id = comments.idOf(thread);
            const url = id ? reviews.active?.store.get(id)?.remote?.url : undefined;
            if (url) {
                void vscode.env.openExternal(vscode.Uri.parse(url));
            }
        }),
        command('immersiveReview.resolveThread', async (thread: vscode.CommentThread) => {
            const id = comments.idOf(thread);
            if (id) {
                await reviews.resolveByUser(id, true);
            }
        }),
        command('immersiveReview.reopenThread', async (thread: vscode.CommentThread) => {
            const id = comments.idOf(thread);
            if (id) {
                await reviews.resolveByUser(id, false);
            }
        }),
        command('immersiveReview.openDiff', (target: DiffTarget) => diffs.openFile(target)),
        command('immersiveReview.openStepChanges', (node: { step: { number: number } }) => diffs.openStep(node.step.number)),
        command('immersiveReview.openFileWithoutDiff', (node: { file: { path: string } }) =>
            links.openWithoutDiff(reviews.documentUri(node.file.path, 'head'))),
        command('immersiveReview.askNextStep', () => agent.askNextStep()),
        command('immersiveReview.openWalkthrough', () =>
            vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#gettingStarted`, false)),
        command('immersiveReview.resendPending', () => agent.resendPending()),
        command('immersiveReview.copyPendingForAgent', () => agent.copyPending()),
        command('immersiveReview.openReview', async () => {
            const picked = await vscode.window.showOpenDialog({
                canSelectFolders: true,
                canSelectFiles: false,
                title: 'Review folder (<git dir>/immersive-review/<id>) with review.json, cluster-changes.json and comments.json',
            });
            if (picked?.[0]) {
                await reviews.open(picked[0].fsPath);
            }
        }),
        command('immersiveReview.openReviewFiles', () => {
            const file = reviews.commentsFilePath();
            if (file) {
                void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
            }
        }),
        reviews.onDidChangeStepExternally(step => void diffs.openStep(step).catch(error => vscode.window.showErrorMessage(errorMessage(error)))),
        command('immersiveReview.refreshPullRequest', () => sync.run(true)),
        command('immersiveReview.setAzureDevOpsPat', async () => {
            const pat = await vscode.window.showInputBox({
                title: 'Azure DevOps personal access token',
                prompt: 'Scope: Code (read & write). Leave empty to remove the stored token and use Microsoft sign-in.',
                password: true,
                ignoreFocusOut: true,
            });
            if (pat === undefined) {
                return;
            }
            if (pat.trim()) {
                await context.secrets.store(azureDevOpsPatSecret, pat.trim());
            } else {
                await context.secrets.delete(azureDevOpsPatSecret);
            }
        }),
        command('immersiveReview.endReview', () => reviews.end()),
        command('immersiveReview.checkRequirements', () => requirements.check()),
        reviews.onDidChange(() => updateStatus(reviews, status)),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('immersiveReview.prSyncIntervalMinutes')) {
                sync.schedule();
            }
        }),
    );

    await reviews.restore();
    updateStatus(reviews, status);
    sync.schedule();
    void requirements.checkOnStartup().catch(() => undefined);
}

export function deactivate(): void {}

function command(id: string, handler: (...args: any[]) => unknown): vscode.Disposable {
    return vscode.commands.registerCommand(id, async (...args: any[]) => {
        try {
            await handler(...args);
        } catch (error) {
            void vscode.window.showErrorMessage(errorMessage(error));
        }
    });
}

function updateStatus(reviews: ReviewManager, status: vscode.StatusBarItem): void {
    const review = reviews.active;
    if (!review) {
        status.hide();
        return;
    }
    const step = review.currentStep ? ` · step ${review.currentStep}/${review.steps.length}` : ` · ${review.steps.length} steps`;
    const waiting = review.store.pendingEvents().length;
    status.text = `$(git-pull-request) ${review.pr ? describePullRequest(review.pr) : review.head}${step}${waiting ? ` · $(comment-unresolved) ${waiting}` : ''}`;
    status.command = 'immersiveReview.steps.focus';
    status.show();
}

class PullRequestSync implements vscode.Disposable {
    private timer: NodeJS.Timeout | undefined;
    private running = false;

    constructor(private readonly reviews: ReviewManager, private readonly status: vscode.StatusBarItem) {
        reviews.onDidChange(() => {
            if (!this.timer) {
                this.schedule();
            }
        });
    }

    dispose(): void {
        this.stop();
    }

    schedule(): void {
        this.stop();
        const minutes = vscode.workspace.getConfiguration('immersiveReview').get<number>('prSyncIntervalMinutes', 5);
        if (minutes > 0 && this.reviews.hasPullRequest) {
            this.timer = setInterval(() => void this.run(false), minutes * 60_000);
        }
    }

    async run(userAction: boolean): Promise<void> {
        if (this.running || !this.reviews.hasPullRequest) {
            return;
        }
        this.running = true;
        try {
            await this.reviews.refreshPullRequest();
            this.status.tooltip = `Pull request comments synced at ${new Date().toLocaleTimeString()}`;
        } catch (error) {
            this.status.tooltip = `Pull request sync failed: ${errorMessage(error)}`;
            if (userAction) {
                throw error;
            }
        } finally {
            this.running = false;
        }
    }

    private stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }
}
