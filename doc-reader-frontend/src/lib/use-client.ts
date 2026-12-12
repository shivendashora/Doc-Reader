"use client";

import { useSyncExternalStore } from "react";
import { getToken } from "./api";

const noSubscribe = () => () => {};

/** The page's query string (empty while prerendering on the server). */
export function useSearchString(): string {
  return useSyncExternalStore(noSubscribe, () => window.location.search, () => "");
}

/** Whether a login token is stored (false while prerendering on the server). */
export function useHasToken(): boolean {
  return useSyncExternalStore(noSubscribe, () => getToken() !== null, () => false);
}
