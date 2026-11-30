/** URL helpers shared by search and navigation. Pure functions. */

export function navigationUrl(text: string): string | null {
  if (/\s/.test(text)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return URL.canParse(text) ? text : null;

  const authority = text.split(/[/?#]/, 1)[0];
  const host = authority.replace(/:\d+$/, "");
  const local = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f:.]+\])$/i.test(host);
  const domain = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)$/iu.test(host);
  if (!local && !domain) return null;
  const url = (local ? "http://" : "https://") + text;
  return URL.canParse(url) ? url : null;
}

/** "https://www.github.com/" → "github.com" */
export function shortUrl(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
}
