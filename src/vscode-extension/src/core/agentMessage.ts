/*
 * Decision rationale: What the agent reads about review threads
 *
 * What: Builds the chat message that hands new user comments to the agent, and the thread listing returned
 * by the review_listComments tool.
 *
 * Why: The user writes comments in the diff, but only the agent decides what to do with them; the hand-over
 * message must be short for the user who sees it in chat and precise for the agent that acts on it.
 *
 * Decision: The chat message quotes the user's text and names the thread ids, then points the agent to the
 * tools. Full details (all messages, kinds, links) come from review_listComments, so the chat stays readable.
 *
 * Consequences:
 *   - The message is in English regardless of the user's language; the skill answers in the user's language.
 */

import { AgentEvent, ReviewThread, ThreadStore } from './threads';

const maxQuoteLength = 400;

export function formatAgentMessage(events: AgentEvent[], store: ThreadStore, commentsFile: string): string {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const event of events) {
        const key = event.type === 'message' ? `${event.threadId}/${event.messageId}` : `${event.threadId}/publish`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        const thread = store.get(event.threadId);
        if (!thread) {
            continue;
        }
        const where = `${thread.path}:${lineSpan(thread)}${thread.side === 'base' ? ' (base side)' : ''}`;
        if (event.type === 'publishRequest') {
            lines.push(`- \`${thread.id}\` · publish this discussion to the PR · ${where}`);
            continue;
        }
        const message = thread.messages.find(m => m.id === event.messageId);
        if (!message) {
            continue;
        }
        const intent = message.toPr ? 'for the PR' : thread.kind === 'pr' ? 'reply in a PR thread' : thread.kind === 'prDraft' ? 'for the PR' : 'discussion';
        lines.push(`- \`${thread.id}\` · ${intent} · ${where}: ${quote(message.body)}`);
    }
    if (lines.length === 0) {
        return '';
    }
    return [
        'Review comments from the diff (immersive-code-review, section 7):',
        ...lines,
        '',
        'Read them with review_listComments, then answer with review_reply or publish with review_publishToPr.',
        `Without the review_* tools, read and edit ${commentsFile} as the skill describes.`,
    ].join('\n');
}

export function describeThreads(threads: readonly ReviewThread[], hasPullRequest: boolean): string {
    if (threads.length === 0) {
        return 'No review threads match.';
    }
    const view = threads.map(t => ({
        id: t.id,
        kind: t.kind,
        file: t.path,
        side: t.side,
        lines: lineSpan(t),
        step: t.step,
        resolved: t.resolved,
        outdated: t.outdated || undefined,
        publishRequested: t.publishRequested || undefined,
        linkedThread: t.linkedThreadId,
        pullRequestUrl: t.remote?.url,
        draft: t.draft,
        publish: t.publish,
        messages: t.messages.map(m => ({
            author: m.author,
            name: m.authorName,
            text: m.body,
            pending: m.pending || undefined,
            forPullRequest: m.toPr || undefined,
        })),
    }));
    const header = hasPullRequest
        ? 'A pull request is attached: review_publishToPr posts to it.'
        : 'No pull request is attached: review_publishToPr keeps the text as a draft.';
    return `${header}\n${JSON.stringify(view, null, 2)}`;
}

function lineSpan(thread: ReviewThread): string {
    return thread.startLine === thread.endLine ? `${thread.startLine}` : `${thread.startLine}-${thread.endLine}`;
}

function quote(text: string): string {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    const cut = oneLine.length > maxQuoteLength ? `${oneLine.slice(0, maxQuoteLength)}…` : oneLine;
    return `«${cut}»`;
}
