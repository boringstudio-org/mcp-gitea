# Release Process

This project follows a semi-automated release process using `standard-version` and Gitea Actions.

## Prerequisites

*   **NPM Token**: Ensure `NPM_TOKEN` is set in the repository secrets for automated publishing.
*   **Permissions**: You need permission to push tags to the repository.

## Steps to Release

Since direct pushes to `main` are forbidden, we use a Pull Request workflow.

1.  **Prepare the Release (Branch)**
    Create a new branch for the release (e.g., `release/v1.7.2`).
    Run the release script **without tagging** to bump the version and update the changelog.
    ```bash
    npm run release -- --skip.tag
    ```

2.  **Push & Merge**
    Push the branch and open a Pull Request to `main`.
    ```bash
    git push origin release/v1.7.2
    ```
    Merge the Pull Request into `main`.

3.  **Tag & Deploy**
    After the code is successfully merged into `main`:
    1.  Switch to `main` and pull the latest changes.
        ```bash
        git checkout main
        git pull origin main
        ```
    2.  Create the tag on the merge commit.
        ```bash
        git tag v1.7.2
        ```
    3.  Push the tag to trigger the deployment.
        ```bash
        git push origin v1.7.2
        ```

    The Gitea Action workflow will trigger:
    *   Verify the tag is on `main`
    *   Install dependencies
    *   Publish the package to NPM

## Troubleshooting

*   **Tag not triggering build?** Ensure the tag format matches `v*` (e.g., `v1.0.0`).
*   **Workflow failed on "Verify tag is on main"?** This usually happens if you tagged a commit on a feature branch that was subsequently "Squashed" when merging. Always tag the commit *after* it lands on `main`.
*   **Publish failed?** Check the Gitea Actions logs and verify the `NPM_TOKEN` validity.

## Security & History Cleaning

If sensitive data (tokens, keys, .env files) is accidentally committed, **do not** just delete the file. You must remove it from the git history to prevent leaks.

**Recommended Tools:**
*   [BFG Repo-Cleaner](https://rtyley.github.io/bfg-repo-cleaner/)
*   [git-filter-repo](https://github.com/newren/git-filter-repo)
