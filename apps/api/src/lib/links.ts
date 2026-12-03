/** Public base for tracked links: LINK_BASE_URL, else the web origin (Next proxies /r/* to the API). */
export function linkBaseFrom(env: { LINK_BASE_URL?: string | undefined; APP_URL: string }): string {
  return (env.LINK_BASE_URL ?? env.APP_URL).replace(/\/$/, '');
}
