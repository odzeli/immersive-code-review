/*
 * Decision rationale: Agent tools of the review
 *
 * What: Registers the review_* language model tools the immersive-code-review skill calls: find an existing review,
 * start a review, show a step, add explanation comments, read, answer, resolve and publish threads.
 *
 * Why: The tools are the skill's only way to act on the review, so every run takes the same path, and a tool
 * result carries warnings and errors back to the agent, which reports them to the user.
 *
 * Decision: Thin wrappers over ReviewManager, which writes the review files. Errors are returned as text
 * starting with "Error:" instead of thrown, which keeps the agent's turn going so it can report them.
 *
 * Consequences:
 *   - The tools exist only where VS Code runs this extension's tools for the chat agent; elsewhere the skill stops with a failure report.
 */

import * as vscode from 'vscode';
import { describeThreads } from './core/agentMessage';
import { PlanItem } from './core/report';
import { Side } from './core/threads';
import { DiffOpener } from './diffs';
import { ReviewManager, errorMessage } from './review';

interface StartInput { repo: string; stepsFile: string; prUrl?: string; plan?: PlanItem[]; existing?: 'continue' | 'new' }
interface FindInput { repo: string; prUrl?: string; branch?: string; head?: string }
interface ShowStepInput { step: number }
interface AddCommentInput { file: string; startLine: number; endLine: number; side?: Side; step?: number; text: string }
interface ListInput { threadIds?: string[]; pendingOnly?: boolean; includeResolved?: boolean }
interface ReplyInput { threadId: string; text: string; resolve?: boolean }
interface ResolveInput { threadIds: string[]; resolved?: boolean }
interface PublishInput { threadId?: string; text: string; file?: string; startLine?: number; endLine?: number; side?: Side }

export function registerTools(reviews: ReviewManager, diffs: DiffOpener): vscode.Disposable[] {
    return [
        tool<FindInput>('review_find', 'Looking for an existing review', async input => reviews.find(input)),
        tool<StartInput>('review_start', 'Starting the review', async input => reviews.start(input)),
        tool<ShowStepInput>('review_showStep', 'Opening the step diff', async input => {
            const step = reviews.setCurrentStep(input.step);
            await diffs.openStep(step.number);
            const files = step.files.map(f => `- ${f.path}: ${f.hunks.map(h => h.newRange.count > 0 ? `+${h.newRange.start},${h.newRange.count}` : `-${h.oldRange.start},${h.oldRange.count}`).join(' ')}`);
            return [`Step ${step.number} · ${step.title} is open in the diff.`, ...files, ...reviews.warnings()].join('\n');
        }),
        tool<AddCommentInput>('review_addComment', 'Adding a comment to the diff', async input => {
            const thread = reviews.addExplanation(input.file, input.side ?? 'head', input.startLine, input.endLine, input.text, input.step);
            return `Added explanation ${thread.id} on ${thread.path}:${thread.startLine}-${thread.endLine} (${thread.side}).`;
        }),
        tool<ListInput>('review_listComments', 'Reading review comments', async input => {
            await reviews.reloadFromDisk();
            const review = reviews.requireReview();
            const pending = new Set(review.store.pendingEvents().map(e => e.threadId));
            const threads = review.store.all().filter(t =>
                (!input.threadIds || input.threadIds.includes(t.id)) &&
                (!input.pendingOnly || pending.has(t.id)) &&
                (input.includeResolved || input.threadIds || !t.resolved));
            const listing = [describeThreads(threads, reviews.hasPullRequest), ...reviews.warnings()].join('\n');
            if (threads.some(t => t.messages.some(m => m.pending && !m.delivered))) {
                reviews.markThreadsDelivered(threads.map(t => t.id));
            }
            return listing;
        }),
        tool<ReplyInput>('review_reply', 'Replying in the review thread', async input => {
            const thread = reviews.agentReply(input.threadId, input.text, input.resolve);
            return `Replied in ${thread.id}${thread.resolved ? ' and resolved it' : ''}.`;
        }),
        tool<ResolveInput>('review_resolve', 'Resolving review threads', async input => reviews.resolveLocal(input.threadIds, input.resolved ?? true)),
        tool<PublishInput>('review_publishToPr', 'Publishing to the pull request', async input => reviews.publishToPr(input)),
    ];
}

function tool<T>(name: string, progress: string, run: (input: T) => Promise<string>): vscode.Disposable {
    return vscode.lm.registerTool<T>(name, {
        prepareInvocation: () => ({ invocationMessage: progress }),
        invoke: async options => {
            let text: string;
            try {
                text = await run(options.input);
            } catch (error) {
                text = `Error: ${errorMessage(error)}`;
            }
            return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
        },
    });
}
