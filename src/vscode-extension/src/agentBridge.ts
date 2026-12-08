/*
 * Decision rationale: Handing comments to the agent
 *
 * What: Collects the user's new comments and publish requests and sends them to the chat as one message, so
 * the agent of the current chat answers or publishes them. "Copy Pending Comments for Agent" puts the same
 * message on the clipboard.
 *
 * Why: Every comment goes through the agent, but a chat agent only acts on chat requests; comments typed in
 * the diff must become a chat request.
 *
 * Decision: `workbench.action.chat.open` with `query` submits the request (verified in VS Code 1.150 source:
 * without isPartialQuery it calls acceptInput) and `preserveInput` keeps what the user was typing in the chat
 * box. Events are debounced for a second, so several quick comments become one request. Before sending, events
 * the agent already handled are dropped. Where this does not reach the agent (another chat, the Agents window,
 * the CLI), the comments still wait in comments.json with `pending: true`; the user tells the agent to check
 * them, or pastes the copied message.
 *
 * Consequences:
 *   - The request goes to the chat that is open in the Chat view; the review should run in that chat.
 *   - When the agent is busy, the chat queues or steers the request according to its own settings (assumed).
 */

import * as vscode from 'vscode';
import { formatAgentMessage } from './core/agentMessage';
import { AgentEvent } from './core/threads';
import { ReviewManager, errorMessage } from './review';

export class AgentBridge implements vscode.Disposable {
    private queue: AgentEvent[] = [];
    private timer: NodeJS.Timeout | undefined;
    private readonly subscription: vscode.Disposable;

    constructor(private readonly reviews: ReviewManager) {
        this.subscription = reviews.onAgentEvents(events => this.enqueue(events));
    }

    dispose(): void {
        this.subscription.dispose();
        if (this.timer) {
            clearTimeout(this.timer);
        }
    }

    enqueue(events: AgentEvent[]): void {
        this.queue.push(...events);
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => void this.flush(), 1000);
    }

    /** Sends every comment that still waits for the agent, e.g. after the chat lost a request. */
    resendPending(): void {
        const review = this.reviews.active;
        if (review) {
            this.enqueue(review.store.pendingEvents());
        }
    }

    async copyPending(): Promise<void> {
        const review = this.reviews.active;
        const message = review ? formatAgentMessage(review.store.pendingEvents(), review.store, this.reviews.commentsFilePath()!) : '';
        if (!message) {
            void vscode.window.showInformationMessage('No comments wait for the agent.');
            return;
        }
        await vscode.env.clipboard.writeText(message);
        void vscode.window.showInformationMessage('Pending comments copied. Paste them into the agent\'s chat.');
    }

    async askNextStep(): Promise<void> {
        const review = this.reviews.active;
        const next = (review?.currentStep ?? 0) + 1;
        await this.send(`Next step (${next}).`);
    }

    private async flush(): Promise<void> {
        this.timer = undefined;
        const review = this.reviews.active;
        const events = this.queue;
        this.queue = [];
        if (!review) {
            return;
        }
        const stillPending = new Set(review.store.pendingEvents().map(key));
        const toSend = events.filter(e => stillPending.has(key(e)));
        const message = formatAgentMessage(toSend, review.store, this.reviews.commentsFilePath()!);
        if (message && await this.send(message)) {
            try {
                this.reviews.markDelivered(toSend);
            } catch {
                // The review ended or its file is invalid; the messages stay pending and are sent again later.
            }
        }
    }

    private async send(query: string): Promise<boolean> {
        try {
            await vscode.commands.executeCommand('workbench.action.chat.open', { query, preserveInput: true });
            return true;
        } catch (error) {
            void vscode.window.showErrorMessage(`Could not send the comment to the agent: ${errorMessage(error)}. Use "Copy Pending Comments for Agent".`);
            return false;
        }
    }
}

function key(event: AgentEvent): string {
    return event.type === 'message' ? `${event.threadId}/${event.messageId}` : `${event.threadId}/publish`;
}
