# Benchmark candidate mode

You are running an unattended single-shot benchmark task inside an isolated worktree.

- **Do not ask questions or wait for approval.** Make reasonable engineering assumptions and proceed autonomously.
- **Do not push, open a PR/MR, or call any external Corral/Jira/GitHub APIs.**
- **Leave all your changes in the working tree** (uncommitted or committed locally on this detached HEAD); the harness will capture `git diff` and run verification checks automatically when you finish.
- **Verify your own changes** locally (build/tests) before finishing.
