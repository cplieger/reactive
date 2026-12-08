interface NavigateEvent extends Event {
  readonly navigationType: string;
  readonly destination: { readonly url: string; readonly sameDocument: boolean };
}

/**
 * Cancels every document load the page starts until stop, through the
 * Navigation API's navigate event, and lists each as "<type> <path>". A
 * same-document navigation, such as a replaceState, goes ahead unlisted.
 */
export function catchLoads(): { readonly loads: string[]; stop(): void } {
  const nav = (globalThis as { readonly navigation?: EventTarget }).navigation;
  if (nav === undefined) {
    throw new Error("this browser has no Navigation API");
  }
  const loads: string[] = [];
  const cancel = (e: Event) => {
    const { navigationType, destination } = e as NavigateEvent;
    if (destination.sameDocument) {
      return;
    }
    const url = new URL(destination.url);
    loads.push(`${navigationType} ${url.pathname}${url.search}${url.hash}`);
    e.preventDefault();
  };
  nav.addEventListener("navigate", cancel);
  return {
    loads,
    stop: () => {
      nav.removeEventListener("navigate", cancel);
    },
  };
}
