/*
 * Decision rationale: The active review, backed by its files
 *
 * What: Holds the active review and keeps it in sync with its folder `<git dir>/immersive-review/<id>/`
 * (review.json, cluster-changes.json, comments.json). Every action of the tools, commands and the comment UI
 * is a change of these files; external edits of the files (an agent without the extension's tools) are picked
 * up by a file watcher and applied to the tree, the diff comments and pending publications.
 *
 * Why: The files are the source of truth, so the review works wherever an agent can write files (Agents window,
 * CLI), and the tools stay thin wrappers over the same files.
 *
 * Decision:
 *   - Loading has two phases: an async one that runs git for the commits in the files, and a synchronous one that
 *     reads all three files again, validates them and swaps the in-memory state in one step (retrying when the
 *     files changed during git). So the state the extension writes from is never older than what it marked as read.
 *   - Loads, reloads and review_start run one at a time. A change (sync) re-reads its file, absorbs an external edit
 *     made a moment ago with all its side effects, validates the result against the schema and writes the whole
 *     file atomically (temp file + rename). Our own writes are recognised by content and do not trigger a reload.
 *   - An invalid file is never overwritten: the review keeps its last good state, reports the error in the view
 *     and in tool results, and refuses changes until the file is fixed.
 *   - Network operations (sync, publish, resolve on the host) run one at a time; before publishing, the PR's
 *     current head is compared with the reviewed head, and a moved head blocks the publication.
 *   - Reviews are discovered in the git dirs of the workspace folders: any file change in a review folder retries
 *     opening it, so a review an agent writes by hand, in any order, opens once it is complete. At startup, when no
 *     remembered review opens, the most recently changed review folder of the workspace opens.
 *   - review_start never takes over an existing review of the same pull request or branch silently: the agent passes
 *     the user's choice, "continue" (keep comments, plan and step; remap lines to a new head) or "new" (the old files
 *     move to <git dir>/immersive-review-archive/, which no watcher sees). review_find describes the existing review
 *     (created, last changed, reviewed head against the current one) so the user can choose.
 *
 * Consequences:
 *   - The right side of every diff is the working file; a clone that is not at the head commit or has uncommitted
 *     changes in reviewed files is reported as a warning.
 *   - Only one review is active at a time; a newly written review elsewhere replaces it.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { checkTools } from './core/environment';
import { ExistingReview, describeExistingReview } from './core/existingReview';
import { ChangedFile, DiffHunk, parseNameStatus, parsePorcelainPaths, parseZeroContextHunks } from './core/gitParsing';
import { PullRequestRef, describePullRequest, parsePullRequestUrl } from './core/prUrl';
import { PlanItem, PresentedStep, Report, buildPresentedSteps } from './core/report';
import {
    ReviewFile,
    ReviewFileError,
    clusterChangesFileName,
    commentsFileName,
    parseClusterChangesFile,
    parseCommentsFile,
    parseReviewFile,
    reviewFileName,
    serializeFile,
    supportedVersion,
} from './core/reviewFiles';
import { AgentEvent, ReviewThread, Side, ThreadStore } from './core/threads';
import { runGit } from './git';
import { PullRequestClient, createPullRequestClient } from './pr/prClient';
import { commitUri, emptyRef, parseCommitUri, workingFileUri } from './uris';

const activeFolderKey = 'immersiveReview.activeReviewFolder';
const reviewFileNames = [reviewFileName, clusterChangesFileName, commentsFileName];

export interface ActiveReview {
    id: string;
    folder: string;
    repoRoot: string;
    report: Report;
    base: string;
    head: string;
    baseCommit: string;
    headCommit: string;
    prUrl?: string;
    pr?: PullRequestRef;
    plan: PlanItem[];
    steps: PresentedStep[];
    changedFiles: ChangedFile[];
    currentStep?: number;
    store: ThreadStore;
    /** HEAD of the clone when it differs from headCommit. */
    checkedOutHead?: string;
    /** Head of the pull request on the host when it moved past headCommit. */
    remoteHead?: string;
    /** Reviewed files with uncommitted changes in the clone. */
    dirtyFiles: string[];
    /** The last error reading the review files; changes are refused while it is set. */
    fileError?: string;
}

export interface StartInput {
    repo: string;
    stepsFile: string;
    prUrl?: string;
    plan?: PlanItem[];
    /** Required when a review of this pull request or branch exists: the user's choice. */
    existing?: 'continue' | 'new';
}

export interface FindInput {
    repo: string;
    prUrl?: string;
    /** Without a pull request: the --head value given to the utility. */
    branch?: string;
    /** The head commit about to be reviewed, to tell how current the existing review is. */
    head?: string;
}

export class ReviewManager implements vscode.Disposable {
    private review: ActiveReview | undefined;
    private client: PullRequestClient | undefined;
    private clientUrl: string | undefined;
    /** review_start is writing a review folder; discovery must not open it meanwhile. */
    private starting = false;
    private networkQueue: Promise<void> = Promise.resolve();
    private fileQueue: Promise<void> = Promise.resolve();
    private readonly publishing = new Set<string>();
    /** Posted to the pull request, but not yet recorded in comments.json (the file was invalid at that moment). */
    private readonly unsavedPublications = new Map<string, (store: ThreadStore) => unknown>();
    private readonly lastWritten = new Map<string, string>();
    private folderWatcher: vscode.Disposable | undefined;
    private discoveryWatchers: vscode.Disposable[] = [];
    private readonly discoveryTimers = new Map<string, NodeJS.Timeout>();
    private reloadTimer: NodeJS.Timeout | undefined;
    private dirtyTimer: NodeJS.Timeout | undefined;
    private openError: string | undefined;
    private readonly disposables: vscode.Disposable[] = [];
    private readonly changeEmitter = new vscode.EventEmitter<void>();
    private readonly agentEventEmitter = new vscode.EventEmitter<AgentEvent[]>();
    private readonly stepEmitter = new vscode.EventEmitter<number>();

    readonly onDidChange = this.changeEmitter.event;
    /** User actions that the agent must handle. */
    readonly onAgentEvents = this.agentEventEmitter.event;
    /** The current step changed in review.json outside the extension's tools. */
    readonly onDidChangeStepExternally = this.stepEmitter.event;

    constructor(private readonly context: vscode.ExtensionContext) {
        this.disposables.push(
            vscode.workspace.onDidSaveTextDocument(document => {
                if (this.review && this.locate(document.uri)) {
                    this.scheduleDirtyCheck();
                }
            }),
            vscode.workspace.onDidChangeWorkspaceFolders(() => void this.discover()),
        );
    }

    get active(): ActiveReview | undefined {
        return this.review;
    }

    get hasPullRequest(): boolean {
        return !!this.client;
    }

    /** Why the last review folder found in the workspace could not be opened. */
    get lastOpenError(): string | undefined {
        return this.openError;
    }

    dispose(): void {
        this.folderWatcher?.dispose();
        this.discoveryWatchers.forEach(w => w.dispose());
        this.disposables.forEach(d => d.dispose());
        this.changeEmitter.dispose();
        this.agentEventEmitter.dispose();
        this.stepEmitter.dispose();
    }

    // ---- lifecycle ----

    async restore(): Promise<void> {
        const folder = this.context.globalState.get<string>(activeFolderKey);
        if (folder && fs.existsSync(path.join(folder, reviewFileName))) {
            try {
                await this.open(folder);
            } catch {
                await this.context.globalState.update(activeFolderKey, undefined);
            }
        }
        await this.discover();
    }

    /** Opens the review in a folder that holds review.json, cluster-changes.json and comments.json. */
    async open(folder: string): Promise<void> {
        await this.serial(() => this.refresh(folder));
        this.openError = undefined;
        await this.context.globalState.update(activeFolderKey, folder);
    }

    async start(input: StartInput): Promise<string> {
        this.starting = true;
        try {
            return await this.startNow(input);
        } finally {
            this.starting = false;
        }
    }

    private async startNow(input: StartInput): Promise<string> {
        const reportText = await fs.promises.readFile(input.stepsFile, 'utf8');
        const report = parseClusterChangesFile(reportText, path.basename(input.stepsFile));
        const notes: string[] = [];

        const tools = await checkTools();
        const hasTypeScript = report.steps.some(s => s.hunks.some(h => h.language === 'typescript'));
        if (tools.dotnet) {
            throw new Error(tools.dotnet);
        }
        if (tools.node) {
            if (hasTypeScript) {
                throw new Error(tools.node);
            }
            notes.push(`Note: ${tools.node} This review has no TypeScript changes, so it is not needed now.`);
        }

        const repoRoot = path.normalize((await runGit(input.repo, ['rev-parse', '--show-toplevel'])).trim());
        const gitDir = (await runGit(repoRoot, ['rev-parse', '--absolute-git-dir'])).trim();
        const pr = input.prUrl ? parsePullRequestUrl(input.prUrl) : undefined;
        const id = reviewId(pr, report.head);
        const folder = path.join(gitDir, 'immersive-review', id);
        if (fs.existsSync(path.join(folder, reviewFileName)) && !input.existing) {
            throw new Error(`A review of this ${pr ? 'pull request' : 'branch'} already exists in ${folder}. Call review_find, show the user when it was created and how current it is, ask whether to continue it or start a new one, then call review_start with existing "continue" or "new".`);
        }

        await this.serial(async () => {
            if (input.existing === 'new' && fs.existsSync(path.join(folder, reviewFileName))) {
                const archive = await this.archive(gitDir, id, folder);
                notes.push(`The previous review was archived to ${archive}.`);
            }
            await fs.promises.mkdir(folder, { recursive: true });
            const previousReview = tryParse(() => parseReviewFile(this.readText(folder, reviewFileName) ?? ''));
            const previousReport = tryParse(() => parseClusterChangesFile(this.readText(folder, clusterChangesFileName) ?? ''));
            const sameHead = previousReport?.headCommit === report.headCommit;
            // Threads of a previous run move to the new head lines; an active review of this folder knows its head itself.
            const active = this.isActive(folder) ? this.review : undefined;
            const remapFrom = previousReport && !sameHead ? (active?.headCommit ?? previousReport.headCommit) : undefined;

            this.writeText(folder, clusterChangesFileName, reportText);
            if (this.readText(folder, commentsFileName) === undefined) {
                this.writeText(folder, commentsFileName, serializeFile({ version: supportedVersion, threads: [] }));
            }
            const createdAt = previousReview ? previousReview.createdAt : new Date().toISOString();
            const reviewFile: ReviewFile = {
                version: supportedVersion,
                repo: repoRoot,
                ...(pr ? { prUrl: pr.url } : {}),
                ...(createdAt ? { createdAt } : {}),
                plan: input.plan ?? previousReview?.plan ?? [],
                ...(sameHead && previousReview?.currentStep ? { currentStep: previousReview.currentStep } : {}),
            };
            this.writeText(folder, reviewFileName, serializeFile(reviewFile));
            await this.refresh(folder, remapFrom);
        });
        this.openError = undefined;
        await this.context.globalState.update(activeFolderKey, folder);

        if (this.client) {
            try {
                await this.refreshPullRequest();
            } catch (error) {
                notes.push(`Pull request threads could not be read: ${errorMessage(error)}`);
            }
        }
        const review = this.review!;
        const lines = [
            `Review ${review.id} started in the Immersive Code Review view: ${review.steps.length} presented steps, ${review.changedFiles.length} changed files.`,
            `Review files: ${folder}`,
            pr ? `Pull request: ${describePullRequest(pr)} (${pr.url}).` : 'No pull request: comments for the PR are kept as drafts.',
            ...this.warnings(),
            ...notes,
        ];
        const pending = review.store.pendingEvents();
        if (pending.length > 0) {
            lines.push(`${pending.length} user comment(s) still wait for you: call review_listComments with pendingOnly.`);
        }
        return lines.join('\n');
    }

    /** Describes the review of this pull request or branch, when one exists, for the user's continue-or-new choice. */
    async find(input: FindInput): Promise<string> {
        const repoRoot = path.normalize((await runGit(input.repo, ['rev-parse', '--show-toplevel'])).trim());
        const gitDir = (await runGit(repoRoot, ['rev-parse', '--absolute-git-dir'])).trim();
        const pr = input.prUrl ? parsePullRequestUrl(input.prUrl) : undefined;
        if (!pr && !input.branch) {
            throw new Error('Pass prUrl, or branch (the --head value given to the utility) when there is no pull request.');
        }
        const id = reviewId(pr, input.branch ?? '');
        const folder = path.join(gitDir, 'immersive-review', id);
        if (!fs.existsSync(path.join(folder, reviewFileName))) {
            return `No review exists for this ${pr ? 'pull request' : 'branch'} (${folder}). Call review_start without "existing" to start a new one.`;
        }
        return describeExistingReview(await this.inspect(repoRoot, id, folder, input.head), new Date());
    }

    private async inspect(repoRoot: string, id: string, folder: string, currentHead: string | undefined): Promise<ExistingReview> {
        const errors: string[] = [];
        const read = <T>(name: string, parse: (text: string) => T): T | undefined => {
            try {
                return parse(this.readText(folder, name) ?? '');
            } catch (error) {
                errors.push(errorMessage(error));
                return undefined;
            }
        };
        const reviewFile = read(reviewFileName, parseReviewFile);
        const report = read(clusterChangesFileName, parseClusterChangesFile);
        const threads = this.readText(folder, commentsFileName) === undefined ? [] : read(commentsFileName, parseCommentsFile)?.threads ?? [];
        const times = reviewFileNames.map(name => path.join(folder, name)).filter(file => fs.existsSync(file)).map(file => fs.statSync(file).mtimeMs);

        const reviewedHead = report?.headCommit;
        let commitsSince: number | undefined;
        if (reviewedHead && currentHead) {
            const mergeBase = (await runGit(repoRoot, ['merge-base', reviewedHead, currentHead], true)).trim();
            if (mergeBase && mergeBase === reviewedHead) {
                const count = Number((await runGit(repoRoot, ['rev-list', '--count', `${reviewedHead}..${currentHead}`], true)).trim());
                commitsSince = Number.isFinite(count) ? count : undefined;
            }
        }
        let stepTitles: string[] = [];
        if (reviewFile && report) {
            try {
                stepTitles = buildPresentedSteps(report, reviewFile.plan).map(s => s.title);
            } catch (error) {
                errors.push(errorMessage(error));
            }
        }
        return {
            id,
            folder,
            createdAt: reviewFile?.createdAt,
            folderCreatedAt: fs.statSync(folder).birthtime.toISOString(),
            lastChangedAt: new Date(Math.max(...times)).toISOString(),
            prUrl: reviewFile?.prUrl,
            reviewedHead,
            currentHead,
            commitsSince,
            stepTitles,
            currentStep: reviewFile?.currentStep,
            threads,
            shownInView: this.isActive(folder),
            error: errors.length > 0 ? errors.join(' ') : undefined,
        };
    }

    /** Moves the files of a review folder to <git dir>/immersive-review-archive/, outside the folders the extension watches. */
    private async archive(gitDir: string, id: string, folder: string): Promise<string> {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const target = path.join(gitDir, 'immersive-review-archive', `${id}-${stamp}`);
        await fs.promises.cp(folder, target, { recursive: true });
        for (const name of reviewFileNames) {
            await fs.promises.rm(path.join(folder, name), { force: true });
            this.lastWritten.delete(path.join(folder, name));
        }
        if (this.isActive(folder)) {
            // Results of the old review's publications must not land on threads of the new one.
            this.unsavedPublications.clear();
        }
        return target;
    }

    async end(): Promise<void> {
        await this.serial(async () => {
            this.folderWatcher?.dispose();
            this.folderWatcher = undefined;
            this.review = undefined;
            this.client = undefined;
            this.clientUrl = undefined;
            this.unsavedPublications.clear();
        });
        await this.context.globalState.update(activeFolderKey, undefined);
        this.fire();
    }

    warnings(): string[] {
        const review = this.review;
        if (!review) {
            return [];
        }
        const result: string[] = [];
        if (review.fileError) {
            result.push(`Error: ${review.fileError} The review shows the last valid state and refuses changes until the file is fixed.`);
        }
        if (this.unsavedPublications.size > 0) {
            result.push(`Warning: ${this.unsavedPublications.size} comment(s) were published to the pull request but are not recorded in comments.json yet; they are recorded once the file is valid (they are not published again).`);
        }
        if (review.checkedOutHead) {
            result.push(`Warning: the clone is at ${review.checkedOutHead.slice(0, 8)}, not at the head commit ${review.headCommit.slice(0, 8)}. The right side of the diffs and the line numbers do not match the reviewed version.`);
        }
        if (review.dirtyFiles.length > 0) {
            const shown = review.dirtyFiles.slice(0, 5).join(', ');
            const more = review.dirtyFiles.length > 5 ? ` and ${review.dirtyFiles.length - 5} more` : '';
            result.push(`Warning: uncommitted changes in ${review.dirtyFiles.length} reviewed file(s): ${shown}${more}. The right side of the diff shows them, so lines may not match the pull request.`);
        }
        if (review.remoteHead) {
            result.push(`Warning: the pull request moved to ${review.remoteHead.slice(0, 8)} since this review (head ${review.headCommit.slice(0, 8)}). Update the clone, rerun cluster-changes and call review_start again; publishing is blocked until then.`);
        }
        return result;
    }

    requireReview(): ActiveReview {
        if (!this.review) {
            throw new Error('No review is active. Run cluster-changes and call review_start first.');
        }
        return this.review;
    }

    commentsFilePath(): string | undefined {
        return this.review ? path.join(this.review.folder, commentsFileName) : undefined;
    }

    // ---- paths ----

    changedFile(relativePath: string): ChangedFile | undefined {
        const key = relativePath.toLowerCase();
        return this.review?.changedFiles.find(f => f.path.toLowerCase() === key);
    }

    /** A path argument from the agent: relative with / or \, or absolute inside the clone. */
    toRelative(file: string): string {
        const review = this.requireReview();
        let relative = file;
        if (path.isAbsolute(file)) {
            relative = path.relative(review.repoRoot, file);
            if (relative.startsWith('..')) {
                throw new Error(`${file} is outside the reviewed clone ${review.repoRoot}.`);
            }
        }
        relative = relative.replace(/\\/g, '/').replace(/^\.\//, '');
        return this.changedFile(relative)?.path ?? relative;
    }

    /** The document of a thread side: the working file (head) or the merge-base version (base). */
    documentUri(relativePath: string, side: Side): vscode.Uri {
        const review = this.requireReview();
        const file = this.changedFile(relativePath);
        if (side === 'head') {
            return file?.status === 'deleted' ? commitUri(review.repoRoot, relativePath, emptyRef) : workingFileUri(review.repoRoot, relativePath);
        }
        if (file?.status === 'added') {
            return commitUri(review.repoRoot, relativePath, emptyRef);
        }
        return commitUri(review.repoRoot, file?.oldPath ?? relativePath, review.baseCommit);
    }

    /** Which changed file and side a document shows, when it belongs to the review. */
    locate(uri: vscode.Uri): { path: string; side: Side } | undefined {
        const review = this.review;
        if (!review) {
            return undefined;
        }
        if (uri.scheme === 'file') {
            const relative = path.relative(review.repoRoot, uri.fsPath);
            if (relative.startsWith('..') || path.isAbsolute(relative)) {
                return undefined;
            }
            const file = this.changedFile(relative.replace(/\\/g, '/'));
            return file ? { path: file.path, side: 'head' } : undefined;
        }
        const parsed = parseCommitUri(uri);
        if (!parsed || path.normalize(parsed.repoRoot).toLowerCase() !== review.repoRoot.toLowerCase()) {
            return undefined;
        }
        const key = parsed.relativePath.toLowerCase();
        if (parsed.ref === emptyRef) {
            const file = this.changedFile(parsed.relativePath);
            return file ? { path: file.path, side: file.status === 'deleted' ? 'head' : 'base' } : undefined;
        }
        const file = review.changedFiles.find(f => (f.oldPath ?? f.path).toLowerCase() === key);
        return file ? { path: file.path, side: 'base' } : undefined;
    }

    // ---- steps ----

    setCurrentStep(step: number): PresentedStep {
        const review = this.requireReview();
        const presented = review.steps.find(s => s.number === step);
        if (!presented) {
            throw new Error(`Step ${step} does not exist; the review has ${review.steps.length} steps.`);
        }
        this.mutateReviewFile(file => {
            file.currentStep = step;
        });
        return presented;
    }

    // ---- threads ----

    addExplanation(file: string, side: Side, startLine: number, endLine: number, text: string, step?: number): ReviewThread {
        const review = this.requireReview();
        checkLines(startLine, endLine);
        checkText(text);
        if (step !== undefined && (!Number.isInteger(step) || step < 1)) {
            throw new Error(`step must be a whole number of 1 or more; got ${step}.`);
        }
        const relative = this.toRelative(file);
        return this.mutateComments(store => store.addExplanation(relative, side, startLine, endLine, text, step ?? review.currentStep));
    }

    userThread(location: { path: string; side: Side }, startLine: number, endLine: number, text: string): ReviewThread {
        const { thread, event } = this.mutateComments(store => store.addUserThread(location.path, location.side, startLine, endLine, text, prefix()));
        this.agentEventEmitter.fire([event]);
        return thread;
    }

    userMessage(threadId: string, text: string): void {
        const event = this.mutateComments(store => store.addUserMessage(threadId, text, prefix()));
        this.agentEventEmitter.fire([event]);
    }

    requestPublish(threadId: string): void {
        const event = this.mutateComments(store => store.requestPublish(threadId));
        this.agentEventEmitter.fire([event]);
    }

    agentReply(threadId: string, text: string, resolve?: boolean): ReviewThread {
        checkText(text);
        return this.mutateComments(store => store.addAgentReply(threadId, text, resolve));
    }

    markDelivered(events: AgentEvent[]): void {
        this.mutateComments(store => store.markDelivered(events));
    }

    markThreadsDelivered(threadIds: string[]): void {
        this.mutateComments(store => store.markThreadsDelivered(threadIds));
    }

    resolveLocal(threadIds: string[], resolved: boolean): string {
        const review = this.requireReview();
        const remote = threadIds.filter(id => review.store.require(id).kind === 'pr');
        const local = threadIds.filter(id => !remote.includes(id));
        this.mutateComments(store => store.setResolved(local, resolved));
        const skipped = remote.length > 0 ? ` Skipped pull request threads (the user resolves them): ${remote.join(', ')}.` : '';
        return `${resolved ? 'Resolved' : 'Reopened'}: ${local.join(', ') || 'none'}.${skipped}`;
    }

    /** The user pressed Resolve or Reopen: pull request threads change on the host too. */
    async resolveByUser(threadId: string, resolved: boolean): Promise<void> {
        return this.exclusive(async () => {
            const thread = this.requireReview().store.require(threadId);
            if (thread.remote && this.client) {
                await this.client.setResolved(thread.remote, resolved);
            }
            this.mutateComments(store => store.setResolved([threadId], resolved));
        });
    }

    /**
     * Publishes text for a thread, or for new lines when no thread is given (a PR comment the user wrote in chat).
     * Records the request in comments.json first, exactly as an agent without tools would.
     */
    async publishToPr(input: { threadId?: string; text: string; file?: string; startLine?: number; endLine?: number; side?: Side }): Promise<string> {
        checkText(input.text);
        let threadId = input.threadId;
        if (threadId) {
            this.mutateComments(store => store.requestPublication(threadId!, input.text));
        } else {
            if (!input.file || input.startLine === undefined) {
                throw new Error('Pass threadId, or file and startLine (and endLine) for a new pull request comment.');
            }
            const startLine = input.startLine;
            const endLine = input.endLine ?? startLine;
            checkLines(startLine, endLine);
            const relative = this.toRelative(input.file);
            const thread = this.mutateComments(store => store.addAgentPrDraft(relative, input.side ?? 'head', startLine, endLine, input.text));
            threadId = thread.id;
        }
        await this.processPublication(threadId);
        const thread = this.requireReview().store.require(threadId);
        switch (thread.publish?.status) {
            case 'published':
                return `Published (thread ${threadId}): ${thread.publish.url ?? thread.remote?.url ?? ''}`;
            case 'draft':
                return `No pull request is attached, so the text is kept as a draft in thread ${threadId}. Publish it again after review_start with the PR URL.`;
            case 'failed':
                return `Error: nothing was published for thread ${threadId}. ${thread.publish.error}`;
            default:
                return `Publication of thread ${threadId} is still pending.`;
        }
    }

    async refreshPullRequest(): Promise<void> {
        return this.exclusive(async () => {
            if (!this.client) {
                return;
            }
            const remote = await this.client.listThreads();
            this.mutateComments(store => store.syncRemote(remote));
            const head = await this.client.headCommit();
            const review = this.requireReview();
            review.remoteHead = head && head !== review.headCommit ? head : undefined;
            this.fire();
        });
    }

    // ---- publication ----

    private processPendingPublications(): void {
        const ids = new Set([...(this.review?.store.pendingPublications() ?? []).map(t => t.id), ...this.unsavedPublications.keys()]);
        for (const id of ids) {
            this.processPublication(id).catch(() => undefined);
        }
    }

    private async processPublication(threadId: string): Promise<void> {
        if (this.publishing.has(threadId)) {
            // Another call is publishing this thread; wait for it instead of publishing twice.
            await this.exclusive(async () => undefined);
            return;
        }
        this.publishing.add(threadId);
        try {
            await this.exclusive(() => this.publishNow(threadId));
        } finally {
            this.publishing.delete(threadId);
        }
    }

    private async publishNow(threadId: string): Promise<void> {
        const review = this.requireReview();
        const unsaved = this.unsavedPublications.get(threadId);
        if (unsaved) {
            // Already on the pull request; only the record in comments.json is missing. Never publish it again.
            if (!review.store.get(threadId)) {
                this.unsavedPublications.delete(threadId);
                return;
            }
            this.mutateComments(unsaved);
            this.unsavedPublications.delete(threadId);
            return;
        }
        this.absorbExternalComments(review);
        const thread = review.store.get(threadId);
        if (!thread || thread.publish?.status !== 'pending') {
            return;
        }
        const text = thread.publish.text;
        if (!this.client) {
            this.mutateComments(store => store.applyKeptAsDraft(threadId, text));
            return;
        }
        let result: (store: ThreadStore) => unknown;
        try {
            const head = await this.client.headCommit();
            if (head && head !== review.headCommit) {
                review.remoteHead = head;
                throw new Error(`The pull request head is now ${head.slice(0, 8)}, but this review shows ${review.headCommit.slice(0, 8)}, so the comment could land on the wrong line. Update the clone, rerun cluster-changes and review_start, then publish again.`);
            }
            if (thread.kind === 'pr') {
                if (!thread.remote) {
                    throw new Error(`Thread ${threadId} has no pull request thread to reply to.`);
                }
                const comment = await this.client.reply(thread.remote, text);
                result = store => store.applyReplyPublished(threadId, comment);
            } else {
                const remote = await this.client.createThread({
                    path: thread.path,
                    side: thread.side,
                    startLine: thread.startLine,
                    endLine: thread.endLine,
                    endOffset: await this.lineEndOffset(thread),
                    body: text,
                    headCommit: review.headCommit,
                });
                const kind = thread.kind;
                result = store => kind === 'prDraft' ? store.applyDraftPublished(threadId, remote) : store.applyDiscussionPublished(threadId, remote);
            }
        } catch (error) {
            // Nothing was posted. If even the failure cannot be recorded, the request stays pending and is retried.
            try {
                this.mutateComments(store => store.failPublication(threadId, errorMessage(error)));
            } catch {
                // comments.json is invalid right now; the next valid reload retries the publication.
            }
            return;
        }
        try {
            this.mutateComments(result);
        } catch {
            // Posted, but comments.json cannot be written now (invalid or ended). Keep the result, so the request is
            // recorded once the file is valid again instead of being published a second time.
            this.unsavedPublications.set(threadId, result);
            this.fire();
        }
    }

    // ---- loading ----

    /**
     * Loads a review folder and makes it the active review. Callers run it through `serial`.
     * `remapFrom`: the head the local threads were written against, when it differs from the report's head.
     */
    private async refresh(folder: string, remapFrom?: string): Promise<void> {
        for (let attempt = 0; attempt < 5; attempt++) {
            // Async phase: what git says about the commits in the files.
            const reviewText = this.readText(folder, reviewFileName);
            const reportText = this.readText(folder, clusterChangesFileName);
            if (reviewText === undefined || reportText === undefined) {
                throw new ReviewFileError(`${folder} is not a review folder (yet): it needs ${reviewFileName} and ${clusterChangesFileName}.`);
            }
            const reviewFile = parseReviewFile(reviewText);
            const report = parseClusterChangesFile(reportText);
            const repoRoot = path.normalize(reviewFile.repo);
            const active = this.isActive(folder) ? this.review : undefined;
            const oldHead = remapFrom ?? (active && active.headCommit !== report.headCommit ? active.headCommit : undefined);
            const threadsForPaths = tryParse(() => parseCommentsFile(this.readText(folder, commentsFileName) ?? ''))?.threads ?? [];
            const [nameStatus, head, hunks] = await Promise.all([
                runGit(repoRoot, ['diff', '--name-status', '-M', '-z', report.baseCommit, report.headCommit]),
                runGit(repoRoot, ['rev-parse', 'HEAD'], true),
                oldHead ? headHunks(repoRoot, oldHead, report.headCommit, threadsForPaths) : Promise.resolve(undefined),
            ]);

            // Sync phase: read everything again, build the whole new state (everything that can fail), then write and swap.
            if (this.readText(folder, reviewFileName) !== reviewText || this.readText(folder, clusterChangesFileName) !== reportText) {
                continue;
            }
            const commentsText = this.readText(folder, commentsFileName);
            const store = new ThreadStore(commentsText === undefined ? [] : parseCommentsFile(commentsText).threads);
            if (hunks) {
                store.remapHeadLines(hunks);
            }
            const steps = buildPresentedSteps(report, reviewFile.plan);
            const previousStep = active?.currentStep;
            const next: ActiveReview = {
                id: path.basename(folder),
                folder,
                repoRoot,
                report,
                base: report.base,
                head: report.head,
                baseCommit: report.baseCommit,
                headCommit: report.headCommit,
                prUrl: reviewFile.prUrl,
                pr: reviewFile.prUrl ? parsePullRequestUrl(reviewFile.prUrl) : undefined,
                plan: reviewFile.plan,
                steps,
                changedFiles: parseNameStatus(nameStatus),
                currentStep: validStep(reviewFile.currentStep, steps),
                store,
                checkedOutHead: head.trim() && head.trim() !== report.headCommit ? head.trim() : undefined,
                remoteHead: active && active.headCommit === report.headCommit ? active.remoteHead : undefined,
                dirtyFiles: active ? active.dirtyFiles : [],
            };
            if (hunks) {
                this.writeText(folder, commentsFileName, serializeFile({ version: supportedVersion, threads: store.toJSON() }));
            } else if (commentsText !== undefined) {
                this.lastWritten.set(path.join(folder, commentsFileName), commentsText);
            }
            this.lastWritten.set(path.join(folder, reviewFileName), reviewText);
            this.lastWritten.set(path.join(folder, clusterChangesFileName), reportText);
            this.review = next;
            this.updateClient();
            if (!active) {
                this.watchFolder(folder);
            }
            this.fire();

            await this.checkDirty();
            this.processPendingPublications();
            if (active && next.currentStep !== undefined && next.currentStep !== previousStep && this.review === next) {
                this.stepEmitter.fire(next.currentStep);
            }
            return;
        }
        throw new ReviewFileError('The review files kept changing while they were read; try again.');
    }

    /** Applies edits made to the review files outside the extension. */
    async reloadFromDisk(): Promise<void> {
        await this.serial(async () => {
            const review = this.review;
            if (!review) {
                return;
            }
            const changed = reviewFileNames.some(name => this.readText(review.folder, name) !== this.lastWritten.get(path.join(review.folder, name)));
            if (!changed && !review.fileError) {
                return;
            }
            try {
                await this.refresh(review.folder);
            } catch (error) {
                if (this.isActive(review.folder) && this.review) {
                    this.review.fileError = errorMessage(error);
                    this.fire();
                }
            }
        });
    }

    private watchFolder(folder: string): void {
        this.folderWatcher?.dispose();
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(folder), '*.json'));
        const schedule = () => this.scheduleReload();
        watcher.onDidChange(schedule);
        watcher.onDidCreate(schedule);
        watcher.onDidDelete(schedule);
        this.folderWatcher = watcher;
    }

    private scheduleReload(): void {
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
        }
        this.reloadTimer = setTimeout(() => void this.reloadFromDisk(), 150);
    }

    // ---- changes ----

    /** An edit of comments.json made outside since our last read or write: take it over, with its side effects. */
    private absorbExternalComments(review: ActiveReview): void {
        const file = path.join(review.folder, commentsFileName);
        const text = this.readText(review.folder, commentsFileName);
        if (text === undefined || text === this.lastWritten.get(file)) {
            return;
        }
        try {
            review.store = new ThreadStore(parseCommentsFile(text).threads);
        } catch (error) {
            review.fileError = errorMessage(error);
            this.fire();
            throw new Error(review.fileError);
        }
        this.lastWritten.set(file, text);
        this.fire();
        setTimeout(() => this.processPendingPublications(), 0);
    }

    /** Read the file again, apply the change, validate, write the whole file. */
    private mutateComments<T>(change: (store: ThreadStore) => T): T {
        const review = this.requireReview();
        this.absorbExternalComments(review);
        if (review.fileError) {
            throw new Error(review.fileError);
        }
        const before = JSON.parse(JSON.stringify(review.store.toJSON())) as ReviewThread[];
        const result = change(review.store);
        const text = serializeFile({ version: supportedVersion, threads: review.store.toJSON() });
        try {
            parseCommentsFile(text);
        } catch (error) {
            review.store = new ThreadStore(before);
            throw new Error(`The change was not saved, because it would make comments.json invalid: ${errorMessage(error)}`);
        }
        this.writeText(review.folder, commentsFileName, text);
        this.fire();
        return result;
    }

    private mutateReviewFile(change: (file: ReviewFile) => void): void {
        const review = this.requireReview();
        if (review.fileError) {
            throw new Error(review.fileError);
        }
        const name = path.join(review.folder, reviewFileName);
        const text = this.readText(review.folder, reviewFileName) ?? '';
        const file = parseReviewFile(text);
        if (text !== this.lastWritten.get(name)) {
            this.applyReviewFile(review, file, false);
        }
        change(file);
        const updated = serializeFile(file);
        parseReviewFile(updated);
        this.writeText(review.folder, reviewFileName, updated);
        this.applyReviewFile(review, file, true);
    }

    /** Takes over plan, current step and pull request URL of a review.json. */
    private applyReviewFile(review: ActiveReview, file: ReviewFile, ownChange: boolean): void {
        if (JSON.stringify(file.plan) !== JSON.stringify(review.plan)) {
            review.plan = file.plan;
            review.steps = buildPresentedSteps(review.report, file.plan);
        }
        const step = validStep(file.currentStep, review.steps);
        const stepChanged = step !== review.currentStep;
        review.currentStep = step;
        if (file.prUrl !== review.prUrl) {
            review.prUrl = file.prUrl;
            review.pr = file.prUrl ? parsePullRequestUrl(file.prUrl) : undefined;
            this.updateClient();
            void this.refreshPullRequest().catch(() => undefined);
        }
        this.fire();
        if (stepChanged && step !== undefined && !ownChange) {
            this.stepEmitter.fire(step);
        }
    }

    private updateClient(): void {
        const review = this.review;
        if (review?.prUrl !== this.clientUrl) {
            this.client = review?.pr ? createPullRequestClient(review.pr, this.context.secrets) : undefined;
            this.clientUrl = review?.prUrl;
        }
    }

    private readText(folder: string, name: string): string | undefined {
        try {
            return fs.readFileSync(path.join(folder, name), 'utf8');
        } catch {
            return undefined;
        }
    }

    private writeText(folder: string, name: string, text: string): void {
        const file = path.join(folder, name);
        const temp = `${file}.${process.pid}.tmp`;
        this.lastWritten.set(file, text);
        fs.writeFileSync(temp, text, 'utf8');
        fs.renameSync(temp, file);
    }

    private isActive(folder: string): boolean {
        return !!this.review && path.normalize(this.review.folder).toLowerCase() === path.normalize(folder).toLowerCase();
    }

    // ---- discovery and checks ----

    private async discover(): Promise<void> {
        this.discoveryWatchers.forEach(w => w.dispose());
        this.discoveryWatchers = [];
        const existing: { folder: string; changed: number }[] = [];
        for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
            if (workspaceFolder.uri.scheme !== 'file') {
                continue;
            }
            const gitDir = (await runGit(workspaceFolder.uri.fsPath, ['rev-parse', '--absolute-git-dir'], true)).trim();
            if (!gitDir) {
                continue;
            }
            // Any of the three files: the agent may write them in any order, seconds apart.
            const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), 'immersive-review/*/*.json'));
            const onReviewFile = (uri: vscode.Uri) => this.onDiscovered(path.dirname(uri.fsPath));
            watcher.onDidCreate(onReviewFile);
            watcher.onDidChange(onReviewFile);
            this.discoveryWatchers.push(watcher);
            existing.push(...existingReviewFolders(path.join(gitDir, 'immersive-review')));
        }
        // A review written before this window started (or whose remembered folder was lost) opens without a file change.
        const latest = existing.sort((a, b) => b.changed - a.changed)[0];
        if (!this.review && latest) {
            this.onDiscovered(latest.folder);
        }
    }

    private onDiscovered(folder: string): void {
        if (this.isActive(folder) || this.starting) {
            return;
        }
        const key = path.normalize(folder).toLowerCase();
        const pending = this.discoveryTimers.get(key);
        if (pending) {
            clearTimeout(pending);
        }
        this.discoveryTimers.set(key, setTimeout(() => {
            this.discoveryTimers.delete(key);
            if (this.isActive(folder) || this.starting) {
                return;
            }
            this.open(folder).catch(error => {
                // Retried on the next change of any file in the folder; shown in the view meanwhile.
                this.openError = `${folder}: ${errorMessage(error)}`;
                this.fire();
            });
        }, 500));
    }

    private scheduleDirtyCheck(delay = 1000): void {
        if (this.dirtyTimer) {
            clearTimeout(this.dirtyTimer);
        }
        this.dirtyTimer = setTimeout(() => void this.checkDirty(), delay);
    }

    private async checkDirty(): Promise<void> {
        const review = this.review;
        if (!review) {
            return;
        }
        const paths = review.changedFiles.filter(f => f.status !== 'deleted').map(f => f.path);
        const dirty: string[] = [];
        for (let i = 0; i < paths.length; i += 200) {
            const output = await runGit(review.repoRoot, ['status', '--porcelain=v1', '-z', '--', ...paths.slice(i, i + 200)], true);
            dirty.push(...parsePorcelainPaths(output));
        }
        const current = this.review;
        if (current && current.folder === review.folder && JSON.stringify(dirty) !== JSON.stringify(current.dirtyFiles)) {
            current.dirtyFiles = dirty;
            this.fire();
        }
    }

    private async lineEndOffset(thread: ReviewThread): Promise<number> {
        try {
            const document = await vscode.workspace.openTextDocument(this.documentUri(thread.path, thread.side));
            const line = Math.min(thread.endLine, document.lineCount) - 1;
            return document.lineAt(Math.max(0, line)).text.length + 1;
        } catch {
            return 1;
        }
    }

    // Network operations that read or change pull request threads run one at a time, so a sync never
    // applies a thread list fetched before a publish that finished in the meantime.
    private exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.networkQueue.then(operation, operation);
        this.networkQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    // Loads, reloads and review_start run one at a time.
    private serial<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.fileQueue.then(operation, operation);
        this.fileQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private fire(): void {
        void vscode.commands.executeCommand('setContext', 'immersiveReview.active', !!this.review);
        void vscode.commands.executeCommand('setContext', 'immersiveReview.hasPullRequest', !!this.client);
        this.changeEmitter.fire();
    }
}

async function headHunks(repoRoot: string, oldHead: string, newHead: string, threads: readonly ReviewThread[]): Promise<Map<string, DiffHunk[]>> {
    const result = new Map<string, DiffHunk[]>();
    const paths = [...new Set(threads.filter(t => t.side === 'head' && t.kind !== 'pr').map(t => t.path))];
    for (const file of paths) {
        const diff = await runGit(repoRoot, ['diff', '-U0', '--no-color', oldHead, newHead, '--', file], true);
        result.set(file, parseZeroContextHunks(diff));
    }
    return result;
}

function reviewId(pr: PullRequestRef | undefined, head: string): string {
    const raw = !pr
        ? `branch-${head}`
        : pr.host === 'azureDevOps'
            ? `ado-${pr.project}-${pr.repository}-${pr.id}`
            : `gh-${pr.owner}-${pr.repo}-${pr.number}`;
    return raw.replace(/[^\w.-]+/g, '_');
}

function validStep(step: number | undefined, steps: PresentedStep[]): number | undefined {
    return step !== undefined && step <= steps.length ? step : undefined;
}

function checkLines(startLine: number, endLine: number): void {
    if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < startLine) {
        throw new Error(`Lines must be whole numbers of 1 or more, with endLine not before startLine; got ${startLine}-${endLine}.`);
    }
}

function checkText(text: string): void {
    if (typeof text !== 'string' || text.trim().length === 0) {
        throw new Error('The text is empty.');
    }
}

function tryParse<T>(parse: () => T): T | undefined {
    try {
        return parse();
    } catch {
        return undefined;
    }
}

function prefix(): string {
    return vscode.workspace.getConfiguration('immersiveReview').get<string>('prCommentPrefix') || 'PR:';
}

/** Review folders under `<git dir>/immersive-review` that have both files needed to open, with the time review.json changed. */
function existingReviewFolders(root: string): { folder: string; changed: number }[] {
    let names: string[];
    try {
        names = fs.readdirSync(root);
    } catch {
        return [];
    }
    return names.flatMap(name => {
        const folder = path.join(root, name);
        try {
            const changed = fs.statSync(path.join(folder, reviewFileName)).mtimeMs;
            return fs.existsSync(path.join(folder, clusterChangesFileName)) ? [{ folder, changed }] : [];
        } catch {
            return [];
        }
    });
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
