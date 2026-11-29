// The request by which a client changes an account's data key, as the
// desktop's backend builds it in imbue/minds/desktop_client/master_password.py.
// A change of key is one request to the connector (`POST /sync/rekey`) that
// replaces the account's key bundle and every sealed blob together, or changes
// nothing. It is built from the connector's own listing of the account's
// sealed blobs (`GET /sync/sealed-blobs`), each row at the revision it was
// listed at, and built again from a fresh listing when the connector answers
// that the blobs moved meanwhile.
//
// `rekey-cases.json` at the front end's root holds the cases both
// implementations are tested against.

import type { components } from "../../../generated/connector";
import { connectorResult } from "../../connector/api";
import type { ConnectorApi } from "../../connector/api";
import { connectorFailureOf } from "../../connector/failure";
import type { JsonObject, RequestOutcome } from "../../result";
import { isImbueCloudProviderKind } from "./recordChanges";
import {
  aeadDecrypt,
  aeadEncrypt,
  base64ToBytes,
  bytesToBase64,
  MalformedCiphertextError,
  WrongPasswordOrCorruptDataError,
} from "./secretbox";
import type { KeyBundle } from "./secretbox";

/** How many times a rekey the connector refuses because the account's sealed
 * blobs moved is built again, from a fresh listing of them. */
export const REKEY_REBUILD_LIMIT = 3;

const REFUSED_STATUS = 409;
const BUNDLE_CHANGED_CODE = "bundle_changed";
const BLOBS_CHANGED_CODE = "blobs_changed";
const MASTER_PASSWORD_REQUIRED_CODE = "master_password_required";

/** Every sealed blob an account holds, as the connector lists them. */
export type SealedBlobs = components["schemas"]["SealedBlobsResponse"];

export type RekeyRequest = components["schemas"]["RekeyRequest"];

/** Rows that hold a sealed blob, by what names each. */
export interface SealedBlobKeys {
  /** Records, by workspace id. */
  readonly workspaceIds: readonly string[];
  readonly documents: readonly {
    readonly kind: string;
    readonly docId: string;
  }[];
}

/** The keys a rekey is built with. */
export interface RekeyKeys {
  /** The key the client opens blobs with. */
  readonly heldKey: Uint8Array;
  /** Also tried on the part of an Imbue Cloud record that the held key does
   * not open; null to try the held key alone. */
  readonly defaultKey: Uint8Array | null;
  /** The key every blob is sealed under again. */
  readonly newKey: Uint8Array;
}

/** Whether any row is named. */
export function hasSealedBlobKeys(keys: SealedBlobKeys): boolean {
  return keys.workspaceIds.length > 0 || keys.documents.length > 0;
}

/** What, among an account's sealed blobs, only a master password may
 * protect: every document's payload, and the encrypted part of every record
 * that is not an Imbue Cloud record, destroyed ones included. */
export function findRemovalBlockers(blobs: SealedBlobs): SealedBlobKeys {
  return {
    workspaceIds: blobs.records
      .filter((record) => !isImbueCloudProviderKind(record.provider_kind))
      .map((record) => record.workspace_id),
    documents: blobs.documents.map((document) => ({
      kind: document.kind,
      docId: document.doc_id,
    })),
  };
}

/** A sealed blob sealed again under `newKey`, or null when none of
 * `openingKeys` opens it. */
async function resealedBlob(
  encodedBlob: string,
  openingKeys: readonly Uint8Array[],
  newKey: Uint8Array,
): Promise<string | null> {
  let blob: Uint8Array;
  try {
    blob = base64ToBytes(encodedBlob);
  } catch {
    return null;
  }
  for (const key of openingKeys) {
    let plaintext: Uint8Array;
    try {
      plaintext = await aeadDecrypt(key, blob);
    } catch (error) {
      if (
        error instanceof WrongPasswordOrCorruptDataError ||
        error instanceof MalformedCiphertextError
      )
        continue;
      throw error;
    }
    return bytesToBase64(await aeadEncrypt(newKey, plaintext));
  }
  return null;
}

/** The rekey that seals every blob of `blobs` under the new key, each row at
 * the revision it was listed at.
 *
 * `expectedWrappedDek` is the wrapped key of the bundle the connector is
 * expected to store, or null when it is expected to store none. `bundle` is
 * the bundle the account is to be left with, or null to leave it with none.
 *
 * A blob that does not open is listed with no new blob, and the connector
 * leaves it as stored: it was unreadable before and is unreadable after. */
export async function buildRekeyRequest(
  blobs: SealedBlobs,
  keys: RekeyKeys,
  expectedWrappedDek: string | null,
  bundle: KeyBundle | null,
): Promise<RekeyRequest> {
  // CLEANUP: remove the default-key read of a part the account's own key does not
  // open once no desktop from before the default key is supported.
  const keysForAnImbueCloudPart =
    keys.defaultKey === null ? [keys.heldKey] : [keys.heldKey, keys.defaultKey];
  return {
    expected_wrapped_dek: expectedWrappedDek,
    // `updated_at` is the connector's own stamp, which a request leaves out.
    bundle: bundle as RekeyRequest["bundle"],
    records: await Promise.all(
      blobs.records.map(async (record) => ({
        workspace_id: record.workspace_id,
        revision: record.revision,
        encrypted_secrets: await resealedBlob(
          record.encrypted_secrets,
          isImbueCloudProviderKind(record.provider_kind)
            ? keysForAnImbueCloudPart
            : [keys.heldKey],
          keys.newKey,
        ),
      })),
    ),
    documents: await Promise.all(
      blobs.documents.map(async (document) => ({
        kind: document.kind,
        doc_id: document.doc_id,
        revision: document.revision,
        encrypted_payload: await resealedBlob(
          document.encrypted_payload,
          [keys.heldKey],
          keys.newKey,
        ),
      })),
    ),
  };
}

/** What a listing of the account's sealed blobs calls for: the rekey to
 * send, or what stands in the way of sending one. */
export type RekeyPlan =
  | { readonly kind: "SEND"; readonly request: RekeyRequest }
  | { readonly kind: "BLOCKED"; readonly blockers: SealedBlobKeys };

/** How an account's rekey ended.
 *
 * - `ACCEPTED`: the bundle and every blob were replaced together.
 * - `BUNDLE_CHANGED`: the stored bundle is not the one the rekey expected.
 * - `BLOCKED`: nothing was sent, or the connector refused it, because the
 *   account would be left holding what only a master password may protect.
 * - `BLOBS_KEPT_CHANGING`: the blobs were still moving after every rebuilt
 *   request.
 *
 * Nothing was changed in any case but the first. */
export type RekeyEnd =
  | { readonly kind: "ACCEPTED" }
  | { readonly kind: "BUNDLE_CHANGED" }
  | { readonly kind: "BLOCKED"; readonly blockers: SealedBlobKeys }
  | { readonly kind: "BLOBS_KEPT_CHANGING" }
  | { readonly kind: "REQUEST_FAILED"; readonly outcome: RequestOutcome };

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The rows a refusal of the rekey names. */
function namedSealedBlobs(fields: JsonObject): SealedBlobKeys {
  const records: unknown = fields["records"];
  const documents: unknown = fields["documents"];
  return {
    workspaceIds: (Array.isArray(records) ? records : [])
      .filter(isJsonObject)
      .map((record) => record["workspace_id"])
      .filter((workspaceId) => typeof workspaceId === "string"),
    documents: (Array.isArray(documents) ? documents : [])
      .filter(isJsonObject)
      .flatMap((document) => {
        const { kind, doc_id: docId } = document;
        return typeof kind === "string" && typeof docId === "string"
          ? [{ kind, docId }]
          : [];
      }),
  };
}

/** Send a rekey built from the account's sealed blobs, building it again
 * each time they are found to have moved, up to `REKEY_REBUILD_LIMIT` times.
 * `plan` answers what a listing calls for. */
export async function rekeyUntilAccepted(
  api: ConnectorApi,
  plan: (blobs: SealedBlobs) => Promise<RekeyPlan>,
): Promise<RekeyEnd> {
  for (let attempt = 0; attempt <= REKEY_REBUILD_LIMIT; attempt++) {
    const listed = await connectorResult(api.GET("/sync/sealed-blobs"));
    if (!listed.ok) return { kind: "REQUEST_FAILED", outcome: listed };
    const planned = await plan(listed.body);
    if (planned.kind === "BLOCKED") return planned;
    const sent = await connectorResult(
      api.POST("/sync/rekey", { body: planned.request }),
    );
    if (sent.ok) return { kind: "ACCEPTED" };
    const refusal = connectorFailureOf(sent);
    if (sent.status !== REFUSED_STATUS)
      return { kind: "REQUEST_FAILED", outcome: sent };
    if (refusal.code === BLOBS_CHANGED_CODE) continue;
    if (refusal.code === BUNDLE_CHANGED_CODE) return { kind: "BUNDLE_CHANGED" };
    if (refusal.code === MASTER_PASSWORD_REQUIRED_CODE)
      return { kind: "BLOCKED", blockers: namedSealedBlobs(refusal.fields) };
    return { kind: "REQUEST_FAILED", outcome: sent };
  }
  return { kind: "BLOBS_KEPT_CHANGING" };
}
