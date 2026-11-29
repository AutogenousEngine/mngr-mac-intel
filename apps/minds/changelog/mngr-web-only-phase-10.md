A workspace's machine can update its own software, from either client (`specs/web-desktop-consolidation/phase_10_machine_update.md`).

- A workspace's Updates tab shows a "Machine software" card for a workspace whose machine runs a doorway that can update itself: the version it runs and when it last checked, a newer version with an "Update" button, what an update is doing while it runs, and how the last one ended. An update that did not start correctly says the machine went back to the version before, with the end of the install's log under "See details" and "Try again". The card is the same on the desktop and on the web, and is not drawn for a workspace on the user's own computer.

- The titlebar's pill asks for a machine's update when the version it runs is older than a security floor the app is built with (`DOORWAY_SECURITY_FLOOR_VERSION`, which no release raises yet).

- The machine client has an `update` group (`read`, `check`, `start`) over the doorway's three new operations, and `doorway.forgetStatus`, which a finished update calls so the new doorway's operations are read. A machine is checked against its workspace's release channel, and again when that channel changes.

- On the web, an action a machine's software is too old for says to update it under Updates in the workspace's settings, where the machine can update itself.

- The app ships the doorway's installer and no package: a machine that is to run the doorway installs it from Imbue's apt repository, `release` or, on a development or CI env, `dev` (`doorway_repository` in `client.toml`), on the channel the app itself follows. A checkout that ran `just doorway-package` installs the package it built, on every pass. A checkout that still holds the package directory of an earlier build of the doorway, whose manifest the forward refuses, offers the doorway to no machine and says to build it again.

- `apps/minds/release-channels.toml` documents the tables that say which doorway release each channel serves and the digests of each release's packages. None is declared yet.

- The release runbook gains a step that releases and promotes the doorway, a setup page describes the repository and its keys (`docs/deploy/setup/doorway-repository.md`), and the runbook says that no desktop release is cut from a `main` that holds phases 7 to 9 of the consolidation without phase 10.
