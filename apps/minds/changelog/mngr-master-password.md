A master password is now optional, per account, and the same on the desktop and the web (`specs/master-password/spec.md`).

- An account with no master password uses a default key, which the connector derives and each signed-in client fetches. Under it a client syncs only the encrypted part of Imbue Cloud workspaces' records, so those workspaces open on every device with no question. The secrets of every other workspace, and cloud connections, still need a master password, and the web's mirror of backup credentials asks such a workspace for none until then. An account that has one behaves as before.

- Each account's card under Settings > Accounts has a "Master password" section, on both clients: it sets one, changes it with no need of the old one, removes it, or enters it on a device where the account is locked. Remove is held, beside a list of what the password protects, while the account holds a cloud connection or a workspace that is not on Imbue Cloud whose record carries secrets. The section of Settings > Studio is gone, one password is no longer applied to every account, and an empty new password no longer clears anything.

- Every form that takes a master password submits on Enter, the home page's unlock banner included, which enters the password of the window's account alone.

- On the web, an account with no master password opens with no question. The gate is drawn only for a browser with no session and for an account whose master password has yet to be entered there. Its "Set a master password" form is gone, and its wording no longer says that Imbue cannot read a workspace's keys, which is false of a workspace on Imbue Cloud.

- Creating a workspace that is not on Imbue Cloud, with backups, under an account with no master password asks once whether to set one: in a dialog of the create form and of the template create page, and as a step of the first run. "Not now" is kept for that account on that computer (`[master_password].declined_for_local_backups` in `config.toml`), and forgotten when a master password is set there. The workspace's Backup page then says that its backups can be restored from this computer only, with a link to the account's card.

- `POST /api/v1/workspaces` refuses such a create with `409` and the code `master_password_required` until the account's owner has answered, so an agent's create is refused in a sentence it passes on to the user, as the Imbue Studio skill tells it to. A create with backups off, or on Imbue Cloud, needs no answer.

- A workspace whose changes this computer has failed to write to its synced record for five minutes shows a "Not synced" chip on its card, with the reason. A change the desktop cannot make to a record's encrypted part is kept and tried again once the record or the key has moved, where it was dropped before, and a record the connector says a newer app wrote becomes read-only.

- A card no longer shows "No access from this device", which nothing produces now, and only a listed workspace that is not on Imbue Cloud is told to set a master password to reach its backups. The security boundaries audit and the lost-device runbook cover an account with no master password.

- New backend routes, behind one front-end interface on both clients (`account.masterPassword`), each naming one account and taking the window's session cookie alone, so an agent on the same machine is refused too: `GET /ui/api/accounts/<user_id>/master-password`, and `POST .../set`, `.../change`, `.../remove`, `.../unlock` and `.../decline-local-backups`. `/_chrome/backup-password` and `/_chrome/sync-unlock` are removed, with `is_master_password_set` from `GET /ui/api/settings`. The create form's defaults say whether the account has a master password and whether it declined one, and `GET /api/v1/workspaces/<id>/backups` answers `is_restorable_from_this_device_only`.

- Setting a master password makes a new random key and replaces the stored bundle and every sealed blob in one request to the connector, or changes nothing. Changing one wraps the same key. A new password has at least 8 Unicode code points, counted as typed.

- Both clients check that the key they hold is still the account's, by a check value the stored bundle carries, and drop one that is not. A password changed on another device asks no client that holds the key for the new one, one set anew elsewhere locks the others, and one removed elsewhere returns them to the default key. The desktop checks on every sync pass and no longer uploads its copy of a bundle the connector lacks, so a removed password cannot come back from a device.

- Unlocking on the desktop reads the bundle from the connector, and so needs it: a password changed elsewhere unlocks at the first attempt.

- Every write of a sealed blob names the key it was sealed under, and a client the connector refuses for that key checks its key at once. A record write the connector refuses for want of a master password is sent again without its encrypted part, so a rename made with it still lands.

- The desktop reads a stored key bundle strictly too, and password files from before workspace sync no longer carry a password over.

- A desktop from before this release shows "Enter your master password" for an account that has none, once a newer client has synced the keys of its Imbue Cloud workspaces, and nothing unlocks it there. Update that desktop. The workspaces it created keep working meanwhile.

- Both implementations are held to shared cases: `secrets-encryption-cases.json`, `record-write-cases.json`, and the new `rekey-cases.json`.
