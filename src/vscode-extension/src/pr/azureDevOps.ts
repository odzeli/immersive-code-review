/*
 * Decision rationale: Azure DevOps pull request threads
 *
 * What: Reads, creates, answers and resolves pull request threads through the Azure DevOps REST API 7.1.
 *
 * Why: Azure DevOps has no VS Code extension that shows PR threads in a diff, so the review keeps them in
 * sync itself.
 *
 * Decision: Authentication tries, in order: a personal access token the user stored with the
 * "Set Azure DevOps Personal Access Token" command, then a Microsoft Entra session from VS Code for the
 * Azure DevOps resource (optionally in a configured tenant). A new thread carries the file's
 * changeTrackingId and the latest iteration, as the Azure DevOps UI does, so it lands on the right diff.
 *
 * Consequences:
 *   - Organizations that block Entra tokens for third-party apps need the PAT (Code: read & write).
 *   - Azure DevOps answers an unauthenticated call with HTTP 203 and a sign-in page; readJson reports it as a sign-in problem.
 */

import * as vscode from 'vscode';
import { AdoThread, adoComment, adoCreateThreadBody, adoThreadsToRemote } from '../core/prMapping';
import { AzureDevOpsPr } from '../core/prUrl';
import { RemoteComment, RemoteThread, RemoteThreadLink } from '../core/threads';
import { CreateThreadInput, PullRequestClient, readJson } from './prClient';

export const azureDevOpsPatSecret = 'immersiveReview.azureDevOps.pat';
const azureDevOpsResource = '499b84ac-1321-427f-aa17-267ca6975798/.default';
const apiVersion = 'api-version=7.1';

export class AzureDevOpsClient implements PullRequestClient {
    private readonly base: string;

    constructor(private readonly pr: AzureDevOpsPr, private readonly secrets: vscode.SecretStorage) {
        this.base = `${pr.collectionUrl}/${encodeURIComponent(pr.project)}/_apis/git/repositories/${encodeURIComponent(pr.repository)}/pullRequests/${pr.id}`;
    }

    async listThreads(): Promise<RemoteThread[]> {
        // Positions are tracked to the latest iteration; without $iteration they stay where the thread was created.
        const iteration = await this.latestIteration().catch(() => undefined);
        const tracking = iteration === undefined ? '' : `$iteration=${iteration}&`;
        const data = await this.request<{ value: AdoThread[] }>('GET', `/threads?${tracking}${apiVersion}`, undefined, 'Reading pull request threads');
        return adoThreadsToRemote(data.value ?? [], this.pr.url);
    }

    async createThread(input: CreateThreadInput): Promise<RemoteThread> {
        const tracking = await this.changeTracking(input.path);
        const body = adoCreateThreadBody({ ...input, changeTrackingId: tracking?.changeTrackingId, iterationId: tracking?.iterationId });
        const created = await this.request<AdoThread>('POST', `/threads?${apiVersion}`, body, 'Creating a pull request thread');
        const [thread] = adoThreadsToRemote([created], this.pr.url);
        if (!thread) {
            throw new Error('Azure DevOps created the thread but returned it without file position.');
        }
        return thread;
    }

    async reply(thread: RemoteThreadLink, body: string): Promise<RemoteComment> {
        const created = await this.request<Parameters<typeof adoComment>[0]>(
            'POST',
            `/threads/${thread.id}/comments?${apiVersion}`,
            { parentCommentId: 1, content: body, commentType: 1 },
            'Replying in a pull request thread',
        );
        return adoComment(created);
    }

    async setResolved(thread: RemoteThreadLink, resolved: boolean): Promise<void> {
        await this.request('PATCH', `/threads/${thread.id}?${apiVersion}`, { status: resolved ? 'fixed' : 'active' }, 'Changing the thread status');
    }

    async headCommit(): Promise<string | undefined> {
        const data = await this.request<{ lastMergeSourceCommit?: { commitId?: string } }>('GET', `?${apiVersion}`, undefined, 'Reading the pull request');
        return data.lastMergeSourceCommit?.commitId;
    }

    private async latestIteration(): Promise<number | undefined> {
        const iterations = await this.request<{ value: { id: number }[] }>('GET', `/iterations?${apiVersion}`, undefined, 'Reading iterations');
        return iterations.value?.[iterations.value.length - 1]?.id;
    }

    private async changeTracking(path: string): Promise<{ changeTrackingId: number; iterationId: number } | undefined> {
        try {
            const last = await this.latestIteration();
            if (last === undefined) {
                return undefined;
            }
            const changes = await this.request<{ changeEntries: { changeTrackingId: number; item?: { path?: string } }[] }>(
                'GET',
                `/iterations/${last}/changes?${apiVersion}&$top=2000`,
                undefined,
                'Reading iteration changes',
            );
            const target = `/${path.replace(/^\/+/, '')}`.toLowerCase();
            const entry = changes.changeEntries?.find(e => e.item?.path?.toLowerCase() === target);
            return entry ? { changeTrackingId: entry.changeTrackingId, iterationId: last } : undefined;
        } catch {
            // Position-only threads still work; the tracking id only pins them to the iteration.
            return undefined;
        }
    }

    private async request<T>(method: string, suffix: string, body: unknown, what: string): Promise<T> {
        const response = await fetch(`${this.base}${suffix}`, {
            method,
            headers: {
                Authorization: await this.authorization(),
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (response.status === 203 || response.status === 401) {
            throw new Error(`${what} failed: Azure DevOps did not accept the sign-in. Run "Immersive Review: Set Azure DevOps Personal Access Token" with a token that has Code (read & write).`);
        }
        return readJson<T>(response, what);
    }

    private async authorization(): Promise<string> {
        const pat = await this.secrets.get(azureDevOpsPatSecret);
        if (pat) {
            return `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;
        }
        const scopes = [azureDevOpsResource];
        const tenant = vscode.workspace.getConfiguration('immersiveReview').get<string>('azureDevOps.tenantId');
        if (tenant) {
            scopes.push(`VSCODE_TENANT:${tenant}`);
        }
        const session = await vscode.authentication.getSession('microsoft', scopes, { createIfNone: true });
        return `Bearer ${session.accessToken}`;
    }
}
