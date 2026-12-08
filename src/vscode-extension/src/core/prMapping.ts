/*
 * Decision rationale: Pull request threads of Azure DevOps and GitHub in one shape
 *
 * What: Converts thread payloads of the Azure DevOps REST API and the GitHub GraphQL API into RemoteThread,
 * and builds the request bodies that create a thread on file lines.
 *
 * Why: The diff shows threads of both hosts the same way; the two APIs describe positions, status and
 * authors differently.
 *
 * Decision: Pure functions over the documented JSON, so they are unit-tested without network access.
 * GitHub threads come from GraphQL because only GraphQL exposes isResolved and the thread id needed to resolve.
 *
 * Consequences:
 *   - Azure DevOps system threads (votes, pushes) and file-less threads are skipped; they have no place in a diff.
 *   - A GitHub thread whose line no longer exists on the head (outdated) is shown at its original line.
 */

import { RemoteComment, RemoteThread, Side } from './threads';

// ---- Azure DevOps ----

interface AdoPosition { line: number; offset: number }

interface AdoComment {
    id: number;
    parentCommentId?: number;
    author?: { displayName?: string };
    content?: string;
    publishedDate?: string;
    commentType?: string | number;
    isDeleted?: boolean;
}

export interface AdoThread {
    id: number;
    status?: string | number;
    isDeleted?: boolean;
    threadContext?: {
        filePath?: string;
        rightFileStart?: AdoPosition;
        rightFileEnd?: AdoPosition;
        leftFileStart?: AdoPosition;
        leftFileEnd?: AdoPosition;
    } | null;
    comments?: AdoComment[];
}

const adoResolvedStatuses = new Set(['fixed', 'wontfix', 'closed', 'bydesign', '2', '3', '4', '5']);

export function adoThreadsToRemote(threads: AdoThread[], pullRequestUrl: string): RemoteThread[] {
    const result: RemoteThread[] = [];
    for (const thread of threads) {
        const context = thread.threadContext;
        if (thread.isDeleted || !context?.filePath) {
            continue;
        }
        const comments = (thread.comments ?? []).filter(c => !c.isDeleted && !isSystemComment(c));
        if (comments.length === 0) {
            continue;
        }
        const right = context.rightFileStart;
        const left = context.leftFileStart;
        // A file-level thread has no position at all; it belongs to the head file.
        const side: Side = left && !right ? 'base' : 'head';
        const start = side === 'head' ? right : left;
        const end = (side === 'head' ? context.rightFileEnd : context.leftFileEnd) ?? start;
        result.push({
            id: String(thread.id),
            url: `${pullRequestUrl}?discussionId=${thread.id}`,
            path: context.filePath.replace(/^\/+/, ''),
            side,
            startLine: start?.line ?? 1,
            endLine: Math.max(start?.line ?? 1, end?.line ?? 1),
            resolved: adoResolvedStatuses.has(String(thread.status ?? '').toLowerCase()),
            comments: comments.map(adoComment),
        });
    }
    return result;
}

export function adoComment(comment: AdoComment): RemoteComment {
    return {
        id: String(comment.id),
        authorName: comment.author?.displayName ?? 'Azure DevOps user',
        body: comment.content ?? '',
        createdAt: comment.publishedDate ?? new Date(0).toISOString(),
    };
}

function isSystemComment(comment: AdoComment): boolean {
    return comment.commentType === 'system' || comment.commentType === 3;
}

export interface AdoCreateThreadInput {
    path: string;
    side: Side;
    startLine: number;
    endLine: number;
    /** 1-based column after the last character of the end line. */
    endOffset: number;
    body: string;
    changeTrackingId?: number;
    iterationId?: number;
}

export function adoCreateThreadBody(input: AdoCreateThreadInput): unknown {
    const start = { line: input.startLine, offset: 1 };
    const end = { line: input.endLine, offset: Math.max(1, input.endOffset) };
    const threadContext: Record<string, unknown> = { filePath: `/${input.path.replace(/^\/+/, '')}` };
    if (input.side === 'head') {
        threadContext.rightFileStart = start;
        threadContext.rightFileEnd = end;
    } else {
        threadContext.leftFileStart = start;
        threadContext.leftFileEnd = end;
    }
    const body: Record<string, unknown> = {
        comments: [{ parentCommentId: 0, content: input.body, commentType: 1 }],
        status: 1,
        threadContext,
    };
    if (input.changeTrackingId !== undefined && input.iterationId !== undefined) {
        body.pullRequestThreadContext = {
            changeTrackingId: input.changeTrackingId,
            iterationContext: { firstComparingIteration: 1, secondComparingIteration: input.iterationId },
        };
    }
    return body;
}

// ---- GitHub ----

export const githubThreadsQuery = `
query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved path line startLine originalLine originalStartLine diffSide
          comments(first: 100) { nodes { databaseId body createdAt url author { login } } }
        }
      }
    }
  }
}`;

export interface GitHubThreadNode {
    id: string;
    isResolved: boolean;
    path: string;
    line: number | null;
    startLine: number | null;
    originalLine: number | null;
    originalStartLine: number | null;
    diffSide: 'LEFT' | 'RIGHT';
    comments: { nodes: { databaseId: number; body: string; createdAt: string; url: string; author: { login: string } | null }[] };
}

export function githubThreadsToRemote(nodes: GitHubThreadNode[]): RemoteThread[] {
    const result: RemoteThread[] = [];
    for (const node of nodes) {
        const comments = node.comments.nodes;
        if (comments.length === 0) {
            continue;
        }
        const end = node.line ?? node.originalLine ?? 1;
        const start = node.startLine ?? node.originalStartLine ?? end;
        result.push({
            id: node.id,
            url: comments[0].url,
            replyToId: String(comments[0].databaseId),
            path: node.path,
            side: node.diffSide === 'LEFT' ? 'base' : 'head',
            startLine: Math.min(start, end),
            endLine: end,
            resolved: node.isResolved,
            comments: comments.map(c => ({
                id: String(c.databaseId),
                authorName: c.author?.login ?? 'ghost',
                body: c.body,
                createdAt: c.createdAt,
            })),
        });
    }
    return result;
}

export function githubCreateCommentBody(path: string, side: Side, startLine: number, endLine: number, body: string, commitId: string): Record<string, unknown> {
    const githubSide = side === 'base' ? 'LEFT' : 'RIGHT';
    const request: Record<string, unknown> = { body, commit_id: commitId, path, line: endLine, side: githubSide };
    if (startLine < endLine) {
        request.start_line = startLine;
        request.start_side = githubSide;
    }
    return request;
}
