/*
 * Decision rationale: Describing an existing review before a new one starts
 *
 * What: Builds the text review_find returns about a review folder that already exists for a pull request or
 * branch: when it was created and last changed, which head it reviewed compared with the head now, the progress
 * and the comments, and what the agent must ask the user.
 *
 * Why: A review request starts a new review unless the user chooses to continue the existing one, and the user
 * can only choose when they see how old and how current that review is.
 *
 * Decision: A pure function over facts the ReviewManager gathers from the files and git, so the wording is tested
 * without VS Code. Freshness compares commits, not times: a review goes stale when the code moves, not the clock.
 *
 * Consequences:
 *   - A review written before review.json recorded createdAt reports the folder creation time, marked as approximate.
 */

import { ReviewThread } from './threads';

export interface ExistingReview {
    id: string;
    folder: string;
    /** From review.json; absent in reviews created before it was recorded. */
    createdAt?: string;
    folderCreatedAt: string;
    lastChangedAt: string;
    prUrl?: string;
    reviewedHead?: string;
    /** The head the agent is about to review. */
    currentHead?: string;
    /** Commits from reviewedHead to currentHead; undefined when reviewedHead is not in currentHead's history. */
    commitsSince?: number;
    stepTitles: string[];
    currentStep?: number;
    threads: readonly ReviewThread[];
    shownInView: boolean;
    /** Why the review files cannot be read. */
    error?: string;
}

export function describeExistingReview(review: ExistingReview, now: Date): string {
    const created = review.createdAt
        ? `Created: ${formatTime(review.createdAt, now)}`
        : `Created: about ${formatTime(review.folderCreatedAt, now)} (folder creation time; this review predates recorded creation times)`;
    const lines = [
        `A review already exists: ${review.id}`,
        `Folder: ${review.folder}`,
        created,
        `Last change: ${formatTime(review.lastChangedAt, now)}`,
        review.prUrl ? `Pull request: ${review.prUrl}` : 'Pull request: none',
        `Freshness: ${freshness(review)}`,
        `Progress: ${progress(review)}`,
        `Comments: ${comments(review.threads, now)}`,
        `Shown in the Immersive Code Review view of this window: ${review.shownInView ? 'yes' : 'no'}`,
    ];
    if (review.error) {
        lines.push(`Its files cannot be read: ${review.error} It can only be replaced by a new review until the files are fixed.`);
    }
    lines.push('Show these facts to the user and ask whether to continue this review or start a new one (the existing one is archived, not deleted). Then call review_start with existing "continue" or "new".');
    return lines.join('\n');
}

function freshness(review: ExistingReview): string {
    const reviewed = review.reviewedHead;
    const current = review.currentHead;
    if (!reviewed) {
        return 'unknown, cluster-changes.json cannot be read.';
    }
    if (!current) {
        return `reviewed head ${short(reviewed)}; pass head to compare it with the current one.`;
    }
    if (sameCommit(reviewed, current)) {
        return `up to date, it reviewed the current head ${short(current)}.`;
    }
    if (review.commitsSince !== undefined) {
        return `outdated, the head moved ${review.commitsSince} commit(s) past the reviewed ${short(reviewed)} to ${short(current)}. Continuing reruns the utility on the new head; local comments move to the new lines.`;
    }
    return `outdated, the reviewed ${short(reviewed)} is not in the history of the current head ${short(current)} (rewritten history, or the commit is missing locally).`;
}

function progress(review: ExistingReview): string {
    const count = review.stepTitles.length;
    if (count === 0) {
        return 'no presented steps.';
    }
    const plan = review.stepTitles.map((title, i) => `${i + 1}. ${title}`).join('; ');
    const current = review.currentStep;
    return current
        ? `step ${current} of ${count} (${review.stepTitles[current - 1]}). Steps: ${plan}`
        : `not started, ${count} steps. Steps: ${plan}`;
}

function comments(threads: readonly ReviewThread[], now: Date): string {
    if (threads.length === 0) {
        return 'none.';
    }
    const kinds = { explanation: 0, discussion: 0, prDraft: 0, pr: 0 };
    for (const thread of threads) {
        kinds[thread.kind]++;
    }
    const open = threads.filter(t => !t.resolved).length;
    const waiting = threads.reduce((n, t) => n + t.messages.filter(m => m.pending).length, 0);
    const lastMessage = threads.flatMap(t => t.messages.map(m => m.createdAt)).sort().pop();
    const parts = [
        `${threads.length} thread(s), ${open} open: ${kinds.explanation} explanation, ${kinds.discussion} discussion, ${kinds.prDraft} for the PR, ${kinds.pr} PR thread(s).`,
    ];
    if (waiting > 0) {
        parts.push(`${waiting} user message(s) still wait for the agent.`);
    }
    if (lastMessage) {
        parts.push(`Last message: ${formatTime(lastMessage, now)}.`);
    }
    return parts.join(' ');
}

function formatTime(iso: string, now: Date): string {
    const time = new Date(iso);
    const stamp = `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    return `${stamp} (${age(now.getTime() - time.getTime())})`;
}

function age(ms: number): string {
    const minutes = Math.max(0, Math.round(ms / 60_000));
    if (minutes < 60) {
        return `${minutes} min ago`;
    }
    const hours = Math.round(minutes / 60);
    if (hours < 48) {
        return `${hours} h ago`;
    }
    return `${Math.round(hours / 24)} days ago`;
}

function sameCommit(a: string, b: string): boolean {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x.startsWith(y) || y.startsWith(x);
}

function short(sha: string): string {
    return sha.slice(0, 8);
}
