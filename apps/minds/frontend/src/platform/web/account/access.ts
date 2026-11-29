// What stands between the web's page and its account: the browser session
// with the connector, and, for an account that has a master password, the
// account's data key, which the tab holds only once the password has
// unwrapped it. An account with no master password opens with no question:
// its key is one the connector hands to its signed-in owner.

import type { AccountAccess, AccountAccessGate } from "../../account/access";
import type { DataKeyStore } from "./dataKey";
import { sessionFailureSentence } from "./session";
import type { WebSession } from "./session";

export function createWebAccess(
  session: WebSession,
  dataKey: DataKeyStore,
): AccountAccessGate {
  return {
    async read(): Promise<AccountAccess> {
      const read = await session.read();
      if (read.kind === "UNREACHABLE")
        return {
          kind: "UNREACHABLE",
          detail: sessionFailureSentence(read.outcome),
        };
      if (read.kind === "SIGNED_OUT") {
        // A sign-out, here or on the accounts pages, takes the device's keys
        // with it, so the master password guards the secrets again for
        // whoever signs in next.
        await dataKey.forget();
        return { kind: "SIGNED_OUT", signInUrl: session.signInUrl() };
      }
      const accountId = read.account.user_id;
      const loaded = await dataKey.loadForAccount(accountId);
      if (!loaded.ok)
        return { kind: "UNREACHABLE", detail: sessionFailureSentence(loaded) };
      if (loaded.body.key !== null) return { kind: "OPEN", accountId };
      return { kind: "LOCKED", accountId, email: read.account.email };
    },
  };
}
