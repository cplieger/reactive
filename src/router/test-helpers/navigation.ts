/** Shadows window.navigation with undefined, as in a browser without the Navigation API, until the returned function runs. */
export function hideNavigation(): () => void {
  const own = Object.getOwnPropertyDescriptor(window, "navigation");
  Object.defineProperty(window, "navigation", { value: undefined, configurable: true });
  return () => {
    if (own === undefined) {
      delete (window as { navigation?: unknown }).navigation;
    } else {
      Object.defineProperty(window, "navigation", own);
    }
  };
}
