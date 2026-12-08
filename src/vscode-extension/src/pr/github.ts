/*
 * Decision rationale: GitHub pull request review threads
 *
 * What: Reads, creates, answers and resolves review threads of a GitHub pull request.
 *
 * Why: The diff mirrors the PR's review threads and publishes the agent's polished comments to them.
 *
 * Decision: GraphQL for reading and resolving (only GraphQL exposes thread ids and isResolved), REST for
 * creating comments and replies (simpler line/side addressing). Authentication uses the VS Code GitHub
 * session ("github", or "github-enterprise" for other hosts), so no token is stored by the extension.
 *
 * Consequences:
 *   - REST returns only the new comment, so after creating a thread the threads are read again to find its id.
 *   - GitHub accepts a line comment only on lines that are part of the pull request diff; the error is passed to the agent.
 */

import * as vscode from 'vscode';
import { GitHubThreadNode, githubCreateCommentBody, githubThreadsQuery, githubThreadsToRemote } from '../core/prMapping';
import { GitHubPr } from '../core/prUrl';
import { RemoteComment, RemoteThread, RemoteThreadLink } from '../core/threads';
import { CreateThreadInput, PullRequestClient, readJson } from './prClient';

interface ThreadsPage {
    data?: {
        repository?: {
            pullRequest?: {
                headRefOid: string;
                reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GitHubThreadNode[] };
            };
        };
    };
    errors?: { message: string }[];
}

export class GitHubClient implements PullRequestClient {
    constructor(private readonly pr: GitHubPr) {}

    async listThreads(): Promise<RemoteThread[]> {
        const nodes: GitHubThreadNode[] = [];
        let cursor: string | null = null;
        do {
            const page: ThreadsPage = await this.graphql<ThreadsPage>(githubThreadsQuery, {
                owner: this.pr.owner,
                repo: this.pr.repo,
                number: this.pr.number,
                cursor,
            });
            const pullRequest = page.data?.repository?.pullRequest;
            if (!pullRequest) {
                throw new Error(`Pull request ${this.pr.url} was not found or is not visible to the signed-in GitHub account.`);
            }
            nodes.push(...pullRequest.reviewThreads.nodes);
            cursor = pullRequest.reviewThreads.pageInfo.hasNextPage ? pullRequest.reviewThreads.pageInfo.endCursor : null;
        } while (cursor);
        return githubThreadsToRemote(nodes);
    }

    async createThread(input: CreateThreadInput): Promise<RemoteThread> {
        const created = await this.rest<{ id: number }>(
            'POST',
            `/repos/${this.pr.owner}/${this.pr.repo}/pulls/${this.pr.number}/comments`,
            githubCreateCommentBody(input.path, input.side, input.startLine, input.endLine, input.body, input.headCommit),
            'Creating a pull request comment',
        );
        const threads = await this.listThreads();
        const thread = threads.find(t => t.replyToId === String(created.id));
        if (!thread) {
            throw new Error('GitHub created the comment, but its review thread was not found. Refresh the pull request comments.');
        }
        return thread;
    }

    async reply(thread: RemoteThreadLink, body: string): Promise<RemoteComment> {
        if (!thread.replyToId) {
            throw new Error('This GitHub thread has no first comment id to reply to. Refresh the pull request comments.');
        }
        const created = await this.rest<{ id: number; body: string; created_at: string; user?: { login: string } }>(
            'POST',
            `/repos/${this.pr.owner}/${this.pr.repo}/pulls/${this.pr.number}/comments/${thread.replyToId}/replies`,
            { body },
            'Replying in a pull request thread',
        );
        return { id: String(created.id), authorName: created.user?.login ?? 'you', body: created.body, createdAt: created.created_at };
    }

    async setResolved(thread: RemoteThreadLink, resolved: boolean): Promise<void> {
        const mutation = resolved
            ? 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }'
            : 'mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }';
        await this.graphql(mutation, { id: thread.id });
    }

    async headCommit(): Promise<string | undefined> {
        const pull = await this.rest<{ head?: { sha?: string } }>('GET', `/repos/${this.pr.owner}/${this.pr.repo}/pulls/${this.pr.number}`, undefined, 'Reading the pull request');
        return pull.head?.sha;
    }

    private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
        const response = await fetch(this.pr.graphqlUrl, {
            method: 'POST',
            headers: await this.headers(),
            body: JSON.stringify({ query, variables }),
        });
        const result = await readJson<T & { errors?: { message: string }[] }>(response, 'GitHub GraphQL request');
        if (result.errors?.length) {
            throw new Error(`GitHub GraphQL request failed: ${result.errors.map(e => e.message).join('; ')}`);
        }
        return result;
    }

    private async rest<T>(method: string, path: string, body: unknown, what: string): Promise<T> {
        const response = await fetch(`${this.pr.apiBase}${path}`, {
            method,
            headers: await this.headers(),
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return readJson<T>(response, what);
    }

    private async headers(): Promise<Record<string, string>> {
        const provider = this.pr.apiBase === 'https://api.github.com' ? 'github' : 'github-enterprise';
        const session = await vscode.authentication.getSession(provider, ['repo'], { createIfNone: true });
        return {
            Authorization: `Bearer ${session.accessToken}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
        };
    }
}
