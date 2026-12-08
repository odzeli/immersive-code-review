import * as vscode from 'vscode';
import { PullRequestRef } from '../core/prUrl';
import { RemoteComment, RemoteThread, RemoteThreadLink, Side } from '../core/threads';
import { AzureDevOpsClient } from './azureDevOps';
import { GitHubClient } from './github';

export interface CreateThreadInput {
    path: string;
    side: Side;
    startLine: number;
    endLine: number;
    /** 1-based column after the last character of the end line. */
    endOffset: number;
    body: string;
    headCommit: string;
}

export interface PullRequestClient {
    listThreads(): Promise<RemoteThread[]>;
    createThread(input: CreateThreadInput): Promise<RemoteThread>;
    reply(thread: RemoteThreadLink, body: string): Promise<RemoteComment>;
    setResolved(thread: RemoteThreadLink, resolved: boolean): Promise<void>;
    headCommit(): Promise<string | undefined>;
}

export function createPullRequestClient(pr: PullRequestRef, secrets: vscode.SecretStorage): PullRequestClient {
    return pr.host === 'azureDevOps' ? new AzureDevOpsClient(pr, secrets) : new GitHubClient(pr);
}

export async function readJson<T>(response: Response, what: string): Promise<T> {
    const text = await response.text();
    if (!response.ok) {
        throw new Error(`${what} failed: HTTP ${response.status} ${response.statusText}. ${text.slice(0, 500)}`);
    }
    try {
        return JSON.parse(text) as T;
    } catch {
        throw new Error(`${what} failed: the server did not return JSON (HTTP ${response.status}). This usually means the sign-in was not accepted.`);
    }
}
