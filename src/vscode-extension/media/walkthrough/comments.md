# Comments in the diff

The agent's explanations of the current step are expanded in the diff; other steps are folded.

Every comment you write goes to the agent:

| You write | What happens |
| --- | --- |
| plain text, e.g. *why is this a singleton?* | A **discussion**. The agent answers in chat and in the thread. It stays on your machine |
| `PR: keep the old overload for callers` | A **comment for the pull request**. The agent polishes it into English and the extension publishes it |

A discussion has a **Publish to PR** button: the agent writes the PR comment from what you said in the thread.

Before publishing, the extension checks that the PR head still equals the reviewed head; if the author pushed, it asks
to update the review first. Without a PR, PR comments are kept as drafts until the PR exists.

If a comment did not reach the chat, run **Copy Pending Comments for Agent** and paste it.
