/*
 * Decision rationale: Review threads and their life cycle
 *
 * What: The in-memory model of every review thread in the diff (agent explanations, local discussions, drafts
 * for the pull request, pull request threads) and the rules that move a thread between these kinds.
 *
 * Why: All user comments go through the agent, so the extension must remember which user messages still wait
 * for the agent, which threads are local only, and which ones mirror a pull request thread.
 *
 * Decision: One pure store with explicit transitions, kept free of the VS Code API so the rules are testable:
 *   - a new thread whose text starts with the PR prefix is a `prDraft`, any other new thread is a `discussion`;
 *   - a discussion never leaves the machine; "Publish to PR" only marks it, the agent then writes the text and
 *     a separate `pr` thread is created and linked;
 *   - a `pr` thread mirrors the host: a sync replaces its messages with the remote ones and keeps only local
 *     messages that still wait for the agent;
 *   - the agent's answer or publication handles only the user messages it has seen (sent to chat or listed),
 *     so a message written while the agent works is never lost or silently marked as answered.
 * The rejected alternative was posting user text to the PR immediately, which would send questions meant for
 * the agent (and untranslated text) to the author.
 *
 * Consequences:
 *   - The original wording of a user message that the agent published is not kept in the thread; it stays in chat.
 */

import { DiffHunk, mapLine } from './gitParsing';

export type ThreadKind = 'explanation' | 'discussion' | 'prDraft' | 'pr';
export type Side = 'head' | 'base';
export type Author = 'user' | 'agent' | 'prReviewer';

export interface ThreadMessage {
    id: string;
    author: Author;
    authorName?: string;
    body: string;
    createdAt: string;
    /** A user message the agent has not answered or acted on yet. */
    pending?: boolean;
    /** The agent has seen this pending message (sent to chat or listed by review_listComments). */
    delivered?: boolean;
    /** The user wrote it with the PR prefix: publish it to the pull request. */
    toPr?: boolean;
    remoteId?: string;
}

export interface RemoteThreadLink {
    id: string;
    url: string;
    /** GitHub: database id of the first comment, which replies attach to. */
    replyToId?: string;
}

export interface ReviewThread {
    id: string;
    kind: ThreadKind;
    path: string;
    side: Side;
    startLine: number;
    endLine: number;
    step?: number;
    resolved: boolean;
    messages: ThreadMessage[];
    remote?: RemoteThreadLink;
    /** Discussion: the user pressed "Publish to PR" and the agent has not published yet. */
    publishRequested?: boolean;
    /** Discussion: the pr thread created from it. pr thread: the discussion it came from. */
    linkedThreadId?: string;
    /** prDraft without a pull request: the agent's final text, published when a PR appears. */
    draft?: string;
    /** The lines were rewritten after the thread was written; its position is approximate. */
    outdated?: boolean;
    /** A publication request: the agent writes 'pending' with the text, the extension records the result. */
    publish?: PublishRequest;
}

export interface PublishRequest {
    status: 'pending' | 'published' | 'draft' | 'failed';
    text: string;
    url?: string;
    error?: string;
    at?: string;
}

export interface RemoteComment {
    id: string;
    authorName: string;
    body: string;
    createdAt: string;
}

export interface RemoteThread {
    id: string;
    url: string;
    replyToId?: string;
    path: string;
    side: Side;
    startLine: number;
    endLine: number;
    resolved: boolean;
    comments: RemoteComment[];
}

export type AgentEvent =
    | { type: 'message'; threadId: string; messageId: string }
    | { type: 'publishRequest'; threadId: string };

export class ThreadStore {
    private nextId: number;
    private readonly threads: ReviewThread[];

    constructor(threads?: readonly ReviewThread[], private readonly now: () => Date = () => new Date()) {
        this.threads = threads ? threads.map(t => ({ ...t, messages: t.messages.map(m => ({ ...m })) })) : [];
        // Ids are t<n> / m<n> from one counter; the agent may add threads and messages by hand, so continue after the largest.
        const numbers = this.threads.flatMap(t => [t.id, ...t.messages.map(m => m.id)]).map(id => /^[tm](\d+)$/.exec(id)?.[1]).filter(Boolean).map(Number);
        this.nextId = numbers.length > 0 ? Math.max(...numbers) + 1 : 1;
    }

    toJSON(): ReviewThread[] {
        return this.threads;
    }

    all(): readonly ReviewThread[] {
        return this.threads;
    }

    get(id: string): ReviewThread | undefined {
        return this.threads.find(t => t.id === id);
    }

    require(id: string): ReviewThread {
        const thread = this.get(id);
        if (!thread) {
            throw new Error(`Unknown review thread: ${id}`);
        }
        return thread;
    }

    addExplanation(path: string, side: Side, startLine: number, endLine: number, body: string, step?: number): ReviewThread {
        const thread: ReviewThread = {
            id: this.newThreadId(),
            kind: 'explanation',
            path,
            side,
            startLine,
            endLine: Math.max(startLine, endLine),
            step,
            resolved: false,
            messages: [this.message('agent', body)],
        };
        this.threads.push(thread);
        return thread;
    }

    /** A new thread the user started in the diff. */
    addUserThread(path: string, side: Side, startLine: number, endLine: number, text: string, prefix: string): { thread: ReviewThread; event: AgentEvent } {
        const parsed = parsePrPrefix(text, prefix);
        const message = { ...this.message('user', parsed.body), pending: true, toPr: parsed.toPr || undefined };
        const thread: ReviewThread = {
            id: this.newThreadId(),
            kind: parsed.toPr ? 'prDraft' : 'discussion',
            path,
            side,
            startLine,
            endLine: Math.max(startLine, endLine),
            resolved: false,
            messages: [message],
        };
        this.threads.push(thread);
        return { thread, event: { type: 'message', threadId: thread.id, messageId: message.id } };
    }

    /** A reply the user wrote in an existing thread. */
    addUserMessage(threadId: string, text: string, prefix: string): AgentEvent {
        const thread = this.require(threadId);
        const parsed = parsePrPrefix(text, prefix);
        const message = { ...this.message('user', parsed.body), pending: true, toPr: parsed.toPr || undefined };
        thread.messages.push(message);
        thread.resolved = false;
        return { type: 'message', threadId, messageId: message.id };
    }

    requestPublish(threadId: string): AgentEvent {
        const thread = this.require(threadId);
        if (thread.kind !== 'discussion' && thread.kind !== 'explanation') {
            throw new Error(`Thread ${threadId} is a ${thread.kind} thread; only a local discussion can be published.`);
        }
        thread.publishRequested = true;
        return { type: 'publishRequest', threadId };
    }

    addAgentReply(threadId: string, body: string, resolve?: boolean): ReviewThread {
        const thread = this.require(threadId);
        thread.messages.push(this.message('agent', body));
        this.clearPending(thread);
        if (resolve !== undefined) {
            thread.resolved = resolve;
        }
        return thread;
    }

    setResolved(threadIds: string[], resolved: boolean): ReviewThread[] {
        const changed: ReviewThread[] = [];
        for (const id of threadIds) {
            const thread = this.require(id);
            thread.resolved = resolved;
            changed.push(thread);
        }
        return changed;
    }

    /** prDraft without a pull request: keep the agent's final text until a PR exists. */
    applyKeptAsDraft(threadId: string, text: string): ReviewThread {
        const thread = this.require(threadId);
        thread.draft = text;
        thread.publish = { status: 'draft', text, at: this.now().toISOString() };
        thread.messages.push(this.message('agent', `Draft for the pull request, published when a pull request exists:\n\n${text}`));
        this.clearPending(thread);
        return thread;
    }

    /** The agent asks to publish text for this thread; the extension performs it. */
    requestPublication(threadId: string, text: string): ReviewThread {
        const thread = this.require(threadId);
        thread.publish = { status: 'pending', text };
        return thread;
    }

    /** A PR comment that did not start in the diff (the user wrote it in chat): a prDraft with a publication request. */
    addAgentPrDraft(path: string, side: Side, startLine: number, endLine: number, text: string): ReviewThread {
        const thread: ReviewThread = {
            id: this.newThreadId(),
            kind: 'prDraft',
            path,
            side,
            startLine,
            endLine: Math.max(startLine, endLine),
            resolved: false,
            messages: [this.message('agent', `Comment for the pull request:\n\n${text}`)],
            publish: { status: 'pending', text },
        };
        this.threads.push(thread);
        return thread;
    }

    pendingPublications(): ReviewThread[] {
        return this.threads.filter(t => t.publish?.status === 'pending');
    }

    failPublication(threadId: string, error: string): ReviewThread {
        const thread = this.require(threadId);
        thread.publish = { status: 'failed', text: thread.publish?.text || '(none)', error, at: this.now().toISOString() };
        return thread;
    }

    /** A prDraft was published: it becomes the mirror of the new pull request thread. */
    applyDraftPublished(threadId: string, remote: RemoteThread): ReviewThread {
        const thread = this.require(threadId);
        thread.kind = 'pr';
        thread.draft = undefined;
        thread.remote = { id: remote.id, url: remote.url, replyToId: remote.replyToId };
        thread.messages = [...remote.comments.map(c => this.remoteMessage(c, remote.id)), ...thread.messages.filter(isUnseen)];
        thread.resolved = remote.resolved;
        thread.publish = this.published(thread, remote.url);
        return thread;
    }

    /** A discussion was published: a new pr thread mirrors it and the discussion links to it. */
    applyDiscussionPublished(threadId: string, remote: RemoteThread): ReviewThread {
        const discussion = this.require(threadId);
        const pr: ReviewThread = {
            id: this.newThreadId(),
            kind: 'pr',
            path: discussion.path,
            side: discussion.side,
            startLine: discussion.startLine,
            endLine: discussion.endLine,
            resolved: remote.resolved,
            remote: { id: remote.id, url: remote.url, replyToId: remote.replyToId },
            linkedThreadId: discussion.id,
            messages: remote.comments.map(c => this.remoteMessage(c, remote.id)),
        };
        this.threads.push(pr);
        discussion.publishRequested = false;
        discussion.linkedThreadId = pr.id;
        discussion.publish = this.published(discussion, remote.url);
        discussion.messages.push(this.message('agent', `Published to the pull request: [open](${remote.url})`));
        this.clearPending(discussion);
        return pr;
    }

    /** A reply was posted in a pr thread: the user messages it answered give way to the posted comment. */
    applyReplyPublished(threadId: string, comment: RemoteComment): ReviewThread {
        const thread = this.require(threadId);
        const unseen = thread.messages.filter(isUnseen);
        thread.messages = [...thread.messages.filter(m => !m.pending), this.remoteMessage(comment, thread.remote?.id ?? thread.id), ...unseen];
        thread.publish = this.published(thread, thread.remote?.url);
        return thread;
    }

    /** Mirrors the pull request threads. Returns the ids of threads that changed. */
    syncRemote(remoteThreads: RemoteThread[]): string[] {
        const changed: string[] = [];
        const seen = new Set<string>();
        for (const remote of remoteThreads) {
            seen.add(remote.id);
            let thread = this.threads.find(t => t.remote?.id === remote.id);
            if (!thread) {
                thread = {
                    id: this.newThreadId(),
                    kind: 'pr',
                    path: remote.path,
                    side: remote.side,
                    startLine: remote.startLine,
                    endLine: remote.endLine,
                    resolved: remote.resolved,
                    remote: { id: remote.id, url: remote.url, replyToId: remote.replyToId },
                    messages: [],
                };
                this.threads.push(thread);
            }
            const pendingLocal = thread.messages.filter(m => m.pending);
            const messages = [...remote.comments.map(c => this.remoteMessage(c, remote.id)), ...pendingLocal];
            const before = JSON.stringify([thread.messages, thread.resolved, thread.startLine, thread.endLine, thread.path]);
            thread.messages = messages;
            thread.resolved = remote.resolved;
            thread.path = remote.path;
            thread.side = remote.side;
            thread.startLine = remote.startLine;
            thread.endLine = remote.endLine;
            if (JSON.stringify([thread.messages, thread.resolved, thread.startLine, thread.endLine, thread.path]) !== before) {
                changed.push(thread.id);
            }
        }
        for (let i = this.threads.length - 1; i >= 0; i--) {
            const thread = this.threads[i];
            if (thread.kind === 'pr' && thread.remote && !seen.has(thread.remote.id) && !thread.messages.some(m => m.pending)) {
                this.threads.splice(i, 1);
                changed.push(thread.id);
            }
        }
        return changed;
    }

    /** The head moved: local head-side threads follow their code through `-U0` hunks of old head → new head. */
    remapHeadLines(hunksByPath: Map<string, DiffHunk[]>): void {
        for (const thread of this.threads) {
            if (thread.side !== 'head' || thread.kind === 'pr') {
                continue;
            }
            const hunks = hunksByPath.get(thread.path);
            if (!hunks || hunks.length === 0) {
                continue;
            }
            const start = mapLine(thread.startLine, hunks);
            const end = mapLine(thread.endLine, hunks);
            thread.startLine = start.line;
            thread.endLine = Math.max(start.line, end.line);
            if (start.moved || end.moved) {
                thread.outdated = true;
            }
        }
    }

    pendingEvents(): AgentEvent[] {
        const events: AgentEvent[] = [];
        for (const thread of this.threads) {
            if (thread.publishRequested) {
                events.push({ type: 'publishRequest', threadId: thread.id });
            }
            for (const message of thread.messages) {
                if (message.pending) {
                    events.push({ type: 'message', threadId: thread.id, messageId: message.id });
                }
            }
        }
        return events;
    }

    /** The agent has seen these events (they were sent to chat). */
    markDelivered(events: AgentEvent[]): void {
        for (const event of events) {
            if (event.type === 'message') {
                const message = this.get(event.threadId)?.messages.find(m => m.id === event.messageId);
                if (message?.pending) {
                    message.delivered = true;
                }
            }
        }
    }

    /** The agent has read these threads (review_listComments). */
    markThreadsDelivered(threadIds: string[]): void {
        for (const id of threadIds) {
            for (const message of this.get(id)?.messages ?? []) {
                if (message.pending) {
                    message.delivered = true;
                }
            }
        }
    }

    // Only messages the agent has seen count as handled; one written while the agent worked stays pending.
    private clearPending(thread: ReviewThread): void {
        for (const message of thread.messages) {
            if (message.pending && message.delivered) {
                message.pending = undefined;
                message.delivered = undefined;
            }
        }
    }

    private published(thread: ReviewThread, url: string | undefined): PublishRequest {
        return { status: 'published', text: thread.publish?.text || '(published)', url, at: this.now().toISOString() };
    }

    private newThreadId(): string {
        return `t${this.nextId++}`;
    }

    private message(author: Author, body: string): ThreadMessage {
        return { id: `m${this.nextId++}`, author, body, createdAt: this.now().toISOString() };
    }

    private remoteMessage(comment: RemoteComment, remoteThreadId: string): ThreadMessage {
        return {
            id: `r${remoteThreadId}-${comment.id}`,
            author: 'prReviewer',
            authorName: comment.authorName,
            body: comment.body,
            createdAt: comment.createdAt,
            remoteId: comment.id,
        };
    }
}

function isUnseen(message: ThreadMessage): boolean {
    return !!message.pending && !message.delivered;
}

export function parsePrPrefix(text: string, prefix: string): { toPr: boolean; body: string } {
    const trimmed = text.trimStart();
    const p = prefix.trim();
    if (p.length > 0 && trimmed.toLowerCase().startsWith(p.toLowerCase())) {
        return { toPr: true, body: trimmed.slice(p.length).trimStart() };
    }
    return { toPr: false, body: text.trim() };
}

export function threadContextValue(thread: ReviewThread): string {
    return [thread.kind, thread.resolved ? 'isResolved' : 'isOpen', thread.remote ? 'remote' : undefined]
        .filter(Boolean)
        .join(' ');
}

export function threadLabel(thread: ReviewThread): string {
    const waiting = thread.messages.some(m => m.pending) || thread.publishRequested ? ' · waiting for the agent' : '';
    const outdated = thread.outdated ? ' · outdated' : '';
    const publish = thread.publish?.status === 'pending' ? ' · publishing' : thread.publish?.status === 'failed' ? ' · publishing failed' : '';
    switch (thread.kind) {
        case 'explanation':
            return `Step ${thread.step ?? '?'}${outdated}`;
        case 'discussion':
            return `💬 Discussion${thread.linkedThreadId ? ' · published' : ''}${publish}${waiting}${outdated}`;
        case 'prDraft':
            return `📝 For the PR${thread.draft ? ' · draft, no PR yet' : ''}${publish}${waiting}${outdated}`;
        case 'pr':
            return `📤 PR comment${thread.resolved ? ' · resolved' : ''}${publish}${waiting}`;
    }
}
