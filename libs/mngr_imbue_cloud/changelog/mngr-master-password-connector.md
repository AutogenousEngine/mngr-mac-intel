- `mngr imbue_cloud sync` gains the verbs of an optional master password (`specs/master-password/spec.md`): `default-key` prints the data key of an account that has none, `sealed-blobs` lists every record and document holding a client-encrypted blob, and `rekey` replaces the key bundle and all of those blobs together.

- `sync bundle push` takes `--if-absent` and `--if-wrapped-dek <base64>`, and a bundle's `key_check` is passed through. `sync records push` and `sync documents push` send a `sealing_key_check` member, which they used to drop.

- The connector's refusals over an account's data key are typed (`ImbueCloudDataKeyError` and its subclasses), and the JSON error carries their `code`, with the rows a refusal names under `records` and `documents`.

- `ImbueCloudRecordFormatTooNewError` carries the stored row, printed under `stored`.
