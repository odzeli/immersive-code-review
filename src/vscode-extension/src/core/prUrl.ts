/*
 * Decision rationale: Pull request URL parsing
 *
 * What: Turns an Azure DevOps or GitHub pull request URL into the coordinates the REST APIs need.
 *
 * Why: The agent passes the PR link the user gave; the extension must talk to the right host without
 * asking the user for organization, project or repository again.
 *
 * Decision: Azure DevOps URLs are parsed generically as `<collection>/<project>/_git/<repo>/pullrequest/<id>`,
 * which covers dev.azure.com, *.visualstudio.com (with or without DefaultCollection) and on-premises servers.
 * GitHub is any other host with `/<owner>/<repo>/pull/<n>`; github.com uses api.github.com, other hosts are
 * treated as GitHub Enterprise Server with `/api/v3`.
 *
 * Consequences:
 *   - GitHub Enterprise Cloud with data residency (*.ghe.com) uses api.<host>; other layouts are assumed.
 */

export interface AzureDevOpsPr {
    host: 'azureDevOps';
    url: string;
    collectionUrl: string;
    project: string;
    repository: string;
    id: number;
}

export interface GitHubPr {
    host: 'github';
    url: string;
    apiBase: string;
    graphqlUrl: string;
    owner: string;
    repo: string;
    number: number;
}

export type PullRequestRef = AzureDevOpsPr | GitHubPr;

export function parsePullRequestUrl(raw: string): PullRequestRef {
    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        throw new Error(`Not a URL: ${raw}`);
    }
    const path = url.pathname.replace(/\/+$/, '');

    const ado = /^(.*)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)$/i.exec(path);
    if (ado) {
        const collectionUrl = `${url.protocol}//${url.host}${ado[1]}`;
        return {
            host: 'azureDevOps',
            url: `${collectionUrl}/${ado[2]}/_git/${ado[3]}/pullrequest/${ado[4]}`,
            collectionUrl,
            project: decodeURIComponent(ado[2]),
            repository: decodeURIComponent(ado[3]),
            id: Number(ado[4]),
        };
    }

    const gh = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(path);
    if (gh) {
        const host = url.host.toLowerCase();
        let apiBase: string;
        let graphqlUrl: string;
        if (host === 'github.com' || host === 'www.github.com') {
            apiBase = 'https://api.github.com';
            graphqlUrl = 'https://api.github.com/graphql';
        } else if (host.endsWith('.ghe.com')) {
            apiBase = `https://api.${host}`;
            graphqlUrl = `https://api.${host}/graphql`;
        } else {
            apiBase = `${url.protocol}//${url.host}/api/v3`;
            graphqlUrl = `${url.protocol}//${url.host}/api/graphql`;
        }
        return {
            host: 'github',
            url: `${url.protocol}//${url.host}/${gh[1]}/${gh[2]}/pull/${gh[3]}`,
            apiBase,
            graphqlUrl,
            owner: gh[1],
            repo: gh[2],
            number: Number(gh[3]),
        };
    }

    throw new Error(`Not an Azure DevOps or GitHub pull request URL: ${raw}`);
}

export function describePullRequest(pr: PullRequestRef): string {
    return pr.host === 'azureDevOps' ? `PR ${pr.id} · ${pr.repository}` : `${pr.owner}/${pr.repo}#${pr.number}`;
}
