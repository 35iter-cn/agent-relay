import type { SlackApiFn, SlackApiResult, SlackFetch } from "../types.ts";

export function createSlackApi(fetchFn: SlackFetch) {
  function apiFor(token: string): SlackApiFn {
    return async (method: string, params: Record<string, unknown>): Promise<SlackApiResult> => {
      const res = await fetchFn(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(params),
      });
      const body = (await res.json().catch(() => null)) as SlackApiResult | null;
      return body ?? { ok: false, error: "unreadable-body" };
    };
  }

  function apiFormFor(token: string): SlackApiFn {
    return async (method: string, params: Record<string, unknown>): Promise<SlackApiResult> => {
      const res = await fetchFn(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: new URLSearchParams(
          Object.entries(params ?? {}).map(([k, v]) => [k, String(v ?? "")] as [string, string]),
        ).toString(),
      });
      const body = (await res.json().catch(() => null)) as SlackApiResult | null;
      return body ?? { ok: false, error: "unreadable-body" };
    };
  }

  return { apiFor, apiFormFor };
}
