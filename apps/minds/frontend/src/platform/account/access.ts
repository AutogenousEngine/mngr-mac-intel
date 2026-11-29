// What stands between a page and the account it is for.
//
// A platform whose pages are served with their accounts already open (the
// desktop, where the local backend holds every account's keys) answers that
// nothing does. A platform that holds one account's key in the page itself
// has two things that can: the account is signed out of this browser, or it
// has a master password that has yet to be entered here.

/** - `OPEN`: nothing stands in the way. `accountId` is the one account the
 *   platform shows, or null where the page was told its account some other
 *   way.
 * - `SIGNED_OUT`: no account is signed in. `signInUrl` is where signing in
 *   happens, and brings the browser back to this page.
 * - `LOCKED`: the account is signed in, has a master password, and its data
 *   key is not held here. Entering the password
 *   (`account.masterPassword.unlock`) is what opens it.
 * - `UNREACHABLE`: the account could not be asked about. */
export type AccountAccess =
  | { readonly kind: "OPEN"; readonly accountId: string | null }
  | { readonly kind: "SIGNED_OUT"; readonly signInUrl: string }
  | {
      readonly kind: "LOCKED";
      readonly accountId: string;
      readonly email: string;
    }
  | { readonly kind: "UNREACHABLE"; readonly detail: string };

export interface AccountAccessGate {
  read(): Promise<AccountAccess>;
}
