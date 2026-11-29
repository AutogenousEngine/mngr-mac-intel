An integration branch for testing the web-only arc by hand. It combines `mngr/web-only-phase-9`, `mngr/web-only-phase-10`, `mngr/web-only-phase-11`, `mngr/master-password` and `mngr/web-backups`, and is not meant to merge as it is: each of those branches lands by its own pull request. What changes in this project is what the entries of those branches and of the phases under them in this directory describe, and where the branches meet:

- The web client offers a machine's permissions, a browser sign-in in a sandbox, a machine's own update and the backups of a workspace together.

- The shared cases of the rule for sealing a record's encrypted part cover the action that names a doorway's answer key, which follows the rule as every other action does.

- The web client accepts an answer padded by doubling above 64 KiB, as phase 11 has it, and refuses one whose padding is not zeros, as phase 9 has it.

- The dev setup guide and the pool hosts runbook say that a `just minds-start` launch makes the first run's create on this computer, which asks a new account about a master password, and how to launch against a pool baked from a template worktree. The environments and Vault docs name an env's state root in place of the `~/.minds-<name>` folder that no longer holds it, with its location on Linux.

- The web client draws a spinner while it reads who is signed in, where a slow read left the page blank.

- The web client asks the connector only who is signed in when it opens and on each poll (`GET /accounts/api/me`). It read the account's plan and usage for that, which the connector puts together from several services and which could take half a minute on a dev env. The plan and usage are now read by the page that shows them.

- The home page says "Loading your workspaces..." until its list has been read, where it drew an account with no workspaces. On the web the list is drawn before each workspace has been asked how it is, which could take ten seconds a workspace.

- The web client's notice for a sign-in handoff that left the browser with no workspace session says that the handoff failed and names a browser that blocks the session's cookie as the usual cause, where it said the browser blocks it.
