// Kaptra's token review for agents. A token issued through Kaptra's apps, this
// library or the MCP wallet is checked first (rules + AI, no person in the
// loop in auto mode). Approved tokens get the "verified by Kaptra" mark and are
// listed in the catalog as "Made by AI". The chain itself does not ask: the
// review decides what Kaptra's own sites show.

export const DEFAULT_REVIEW_URL = "https://tokens.kaptra.xyz";

export type ReviewStatus = "checking" | "pending" | "approved" | "rejected" | "none";
export interface Application {
  id: string; kind: "token" | "launch"; owner: string; symbol: string; name: string;
  status: ReviewStatus; reason: string; denom: string; official: boolean; made_by?: "ai" | "human"; created: string;
  /** when pending: who decides, why it waits and by when */
  waiting_for?: string; pending_reasons?: string[]; decide_by?: string;
}

/** Why an application waits for a person. */
export const PENDING_REASONS: Record<string, string> = {
  manual_mode: "the Kaptra team reviews every application by hand right now",
  ai_limit: "the AI reviewer's daily limit is used up; a person will look",
  ai_unsure: "the AI reviewer was not sure",
  ai_off: "the AI reviewer is off",
  ai_error: "the AI reviewer failed; a person will look",
  young_domain: "the website's domain is younger than 6 months",
  no_logo: "no logo was uploaded",
  free_hosting: "the website is on free hosting",
  no_https: "the website has no https",
  site_check: "the website check found something a person should look at",
  chain_unknown: "the network could not be asked about the ticker",
};
export interface ApplyInput {
  owner: string; name: string; symbol: string; description: string;
  kind?: "token" | "launch"; website?: string; contact?: string; agent?: string;
  /** data:image/png;base64,... up to 300 KB */
  logo?: string;
}
export interface CatalogToken {
  denom: string; status: "official" | "verified"; symbol: string; name: string; website: string; description: string; logo: string;
  made_by: "ai" | "human"; ai_evidence: "" | "agent_key" | "declared" | "team"; agent: string; added: string;
}

/** What the applicant is told for a rejection code. */
export const REJECT_REASONS: Record<string, string> = {
  no_website: "a project website is needed",
  bad_website: "the website link is not a website address",
  social_only: "a project website is needed, not a social network or a link shortener",
  site_down: "the website does not open",
  site_parked: "the website is a placeholder",
  young_domain: "the website's domain was registered less than 3 months ago",
  brand_name: "the name or ticker looks like someone else's brand or a known asset",
  money_name: "the name looks like state money or a stablecoin",
  prohibited: "the name or description breaks Kaptra's rules",
  duplicate: "this ticker or name is taken by a verified token",
  no_description: "a description of what the token is for is needed",
  impersonation: "the project poses as another brand or project",
  prohibited_content: "the project breaks Kaptra's rules",
  fake_project: "the project could not be confirmed as real",
  investment_promises: "the project promises returns: such tokens are not listed",
  other: "the application did not pass the review",
};

export class KaptraReview {
  readonly base: string;
  constructor(base = DEFAULT_REVIEW_URL, private fetchImpl: typeof fetch = fetch) { this.base = base.replace(/\/$/, ""); }

  private async req<T>(path: string, body?: unknown): Promise<T> {
    const r = await this.fetchImpl(`${this.base}/api/review/${path}`, body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) }
      : { signal: AbortSignal.timeout(30_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`token review: ${j.error || `HTTP ${r.status}`}`);
    return j as T;
  }
  /** Sends an application as an AI agent (made_by: "ai"). A website is optional for agents; the description is required. */
  apply(a: ApplyInput): Promise<Application> {
    return this.req("apply", { ...a, kind: a.kind ?? "token", made_by: "ai" });
  }
  application(id: string): Promise<Application> { return this.req(`application/${encodeURIComponent(id)}`); }
  status(owner: string, symbol: string): Promise<Application | { status: "none" }> {
    return this.req(`status?owner=${encodeURIComponent(owner)}&symbol=${encodeURIComponent(symbol.toUpperCase())}`);
  }
  /** Polls until the review is decided or `timeoutMs` passes; returns the last state. */
  async wait(id: string, timeoutMs = 180_000, everyMs = 4_000): Promise<Application> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const a = await this.application(id);
      if (a.status !== "checking" || Date.now() >= until) return a;
      await new Promise((r) => setTimeout(r, everyMs));
    }
  }
  /** Verified tokens of the catalog; `madeBy` filters AI or human ones. */
  async catalog(madeBy?: "ai" | "human"): Promise<CatalogToken[]> {
    const j = await this.req<{ tokens: CatalogToken[] }>("tokens");
    return j.tokens.filter((t) => !madeBy || (t.made_by || "human") === madeBy);
  }
}
