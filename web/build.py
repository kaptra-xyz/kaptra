#!/usr/bin/env python3
"""Build the Kaptra website into web/dist.

No dependencies beyond Python 3.8+. Usage:

    python3 web/build.py                          # uses "url" from web/site.json
    SITE_URL=https://kaptra.org python3 web/build.py

Pages live in src/pages/<lang>/<page>.html. The first line of each page is an
HTML comment with JSON metadata: <!--meta {"title": "...", "description": "..."} -->
Inside pages, layout and Markdown docs these placeholders are replaced:
  {{s.key}}      value from site.json (plus derived *_url keys)
  {{t.key}}      string from src/i18n.json for the page language
  {{href:page}}  link to another page in the same language
"""
import datetime
import hashlib
import html
import json
import os
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "src"
DIST = ROOT / "dist"


def load_site():
    site = json.loads((ROOT / "site.json").read_text(encoding="utf-8"))
    site["url"] = os.environ.get("SITE_URL", site["url"]).rstrip("/")
    for key in ("rpc", "rest", "explorer", "faucet_api", "genesis"):
        v = site.get(key) or ""
        site[key + "_url"] = site["url"] + v if v.startswith("/") else v
    site["domain"] = re.sub(r"^https?://", "", site["url"]).split("/")[0]
    site["year"] = str(datetime.date.today().year)
    site["peers_or"] = site.get("peers") or "NODE_ID@IP:26656"
    site["faucet_amount_u"] = str(site["faucet_amount_kptr"] * 10 ** site["decimals"])
    return site


SITE = load_site()
I18N = json.loads((SRC / "i18n.json").read_text(encoding="utf-8"))
LANGS = os.environ.get("BUILD_LANGS", ",".join(SITE["langs"])).split(",")
PAGES = os.environ.get("BUILD_PAGES", ",".join(SITE["pages"])).split(",")
DEFAULT = SITE["default_lang"] if SITE["default_lang"] in LANGS else LANGS[0]


def path_for(lang, page):
    prefix = "" if lang == DEFAULT else "/" + lang
    return prefix + ("/" if page == "index" else f"/{page}/")


def subst(text, lang=None):
    t = I18N.get(lang or DEFAULT, {})
    text = re.sub(r"\{\{s\.([a-z0-9_]+)\}\}", lambda m: str(SITE[m.group(1)]), text)
    text = re.sub(r"\{\{t\.([a-z0-9_]+)\}\}", lambda m: t[m.group(1)], text)
    text = re.sub(r"\{\{href:([a-z0-9_]+)\}\}", lambda m: path_for(lang or DEFAULT, m.group(1)), text)
    c = SITE.get("apply_contact", "")
    if c:
        href = c if ":" in c else "mailto:" + c
        apply = f'<a href="{html.escape(href)}">{html.escape(c.replace("mailto:", ""))}</a>'
    else:
        apply = t.get("apply_pending", "")
    text = text.replace("{{apply}}", apply)
    parts = [x for x in (SITE.get("company_address"), SITE.get("company_state")) if x]
    text = text.replace("{{company_address}}", (", " + html.escape(", ".join(parts))) if parts else "")
    c = SITE.get("contact", "")
    if c:
        href = c if ":" in c else "mailto:" + c
        contact = f'<a href="{html.escape(href)}">{html.escape(c.replace("mailto:", ""))}</a>'
    else:
        contact = t.get("contact_pending", "")
    return text.replace("{{contact}}", contact)


def read_page(lang, page):
    raw = (SRC / "pages" / lang / f"{page}.html").read_text(encoding="utf-8")
    m = re.match(r"\s*<!--meta\s+(\{.*?\})\s*-->\s*", raw, re.S)
    if not m:
        raise SystemExit(f"{lang}/{page}.html: missing <!--meta {{...}} --> header")
    return json.loads(m.group(1)), raw[m.end():]


def jsonld(lang, page, meta, canonical):
    org = {
        "@type": "Organization", "@id": SITE["url"] + "/#org", "name": SITE["company"],
        "url": SITE["url"] + "/", "logo": SITE["url"] + "/favicon.svg",
        "brand": {"@type": "Brand", "name": "Kaptra", "logo": SITE["url"] + "/favicon.svg"},
        "sameAs": [SITE["repo"]],
    }
    # legal name and address only once a registered entity is set in site.json
    if SITE.get("company_legal_name"):
        org["legalName"] = SITE["company_legal_name"]
    address = {k: v for k, v in {"addressCountry": SITE.get("company_country"), "addressRegion": SITE.get("company_state"),
                                 "streetAddress": SITE.get("company_address")}.items() if v}
    if address:
        org["address"] = {"@type": "PostalAddress", **address}
    website = {
        "@type": "WebSite", "@id": SITE["url"] + "/#website", "name": "Kaptra",
        "url": SITE["url"] + "/", "inLanguage": LANGS, "publisher": {"@id": SITE["url"] + "/#org"},
    }
    webpage = {
        "@type": meta.get("schema_type", "WebPage"), "@id": canonical + "#page", "url": canonical,
        "name": meta["title"], "description": meta["description"], "inLanguage": lang,
        "isPartOf": {"@id": SITE["url"] + "/#website"}, "dateModified": datetime.date.today().isoformat(),
    }
    if meta.get("schema_type") in ("TechArticle", "HowTo"):
        webpage["headline"] = meta["title"]
        webpage["author"] = {"@id": SITE["url"] + "/#org"}
    if meta.get("howto_steps"):
        webpage["step"] = [{"@type": "HowToStep", "position": i + 1, "name": s[0], "text": s[1],
                            "url": canonical + "#" + s[2]} for i, s in enumerate(meta["howto_steps"])]
    graph = [org, website, webpage]
    if page == "index":
        graph.append({
            "@type": "Thing", "@id": SITE["url"] + "/#kptr", "name": f"{SITE['name']} ({SITE['ticker']})",
            "description": meta.get("token_description", ""),
        })
    if meta.get("faq"):
        graph.append({"@type": "FAQPage", "mainEntity": [
            {"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a}} for q, a in meta["faq"]]})
    if page != "index":
        graph.append({"@type": "BreadcrumbList", "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": "Kaptra", "item": SITE["url"] + path_for(lang, "index")},
            {"@type": "ListItem", "position": 2, "name": meta.get("crumb", meta["title"]), "item": canonical}]})
    data = json.dumps({"@context": "https://schema.org", "@graph": graph}, ensure_ascii=False)
    return data.replace("</", "<\\/")


def faq_html(meta):
    items = meta.get("faq") or []
    return "\n".join(f"<details><summary>{html.escape(q)}</summary><p>{html.escape(a)}</p></details>" for q, a in items)


def html_to_md(fragment):
    """Small HTML-to-Markdown converter for the tags used in article pages."""
    s = fragment
    def pre(m):
        code = re.sub(r"</?code[^>]*>", "", m.group(1))
        return "\n```\n" + html.unescape(code).strip("\n") + "\n```\n"
    blocks = []
    def keep(m):
        blocks.append(pre(m))
        return f"\x00{len(blocks) - 1}\x00"
    s = re.sub(r"<pre[^>]*>(.*?)</pre>", keep, s, flags=re.S)
    def table(m):
        rows = re.findall(r"<tr>(.*?)</tr>", m.group(0), re.S)
        out = []
        for i, r in enumerate(rows):
            cells = [re.sub(r"<[^>]+>", "", c).strip() for c in re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", r, re.S)]
            out.append("| " + " | ".join(cells) + " |")
            if i == 0:
                out.append("|" + "---|" * len(cells))
        return "\n" + "\n".join(out) + "\n"
    s = re.sub(r"<table.*?</table>", table, s, flags=re.S)
    s = re.sub(r'<a href="([^"]+)"[^>]*>(.*?)</a>', lambda m: f"[{m.group(2)}]({m.group(1) if m.group(1).startswith('http') else SITE['url'] + m.group(1)})", s)
    s = re.sub(r"<code>(.*?)</code>", r"`\1`", s)
    s = re.sub(r"<(b|strong)>(.*?)</\1>", r"**\2**", s)
    s = re.sub(r"<h2[^>]*>(.*?)</h2>", r"\n## \1\n", s)
    s = re.sub(r"<h3[^>]*>(.*?)</h3>", r"\n### \1\n", s)
    s = re.sub(r"<li>(.*?)</li>", lambda m: "- " + re.sub(r"\s+", " ", m.group(1)).strip() + "\n", s, flags=re.S)
    s = re.sub(r"<p>(.*?)</p>", lambda m: "\n" + re.sub(r"\s+", " ", m.group(1)).strip() + "\n", s, flags=re.S)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s)
    s = re.sub(r"\x00(\d+)\x00", lambda m: blocks[int(m.group(1))], s)
    s = re.sub(r"\n[ \t]+", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip() + "\n"


def page_markdown(page):
    """Markdown version of an English article page (validators, agents) for /docs/."""
    meta, body = read_page(DEFAULT if DEFAULT == "en" else "en", page)
    body = subst(body, "en")
    art = re.search(r"<article>(.*)</article>", body, re.S).group(1)
    lead = re.search(r'<p class="lead">(.*?)</p>', body, re.S).group(1)
    return f"# {meta['title']}\n\n> {meta['description']}\n\n{html_to_md('<p>' + lead + '</p>')}\n{html_to_md(art)}"


def faq_markdown():
    meta, _ = read_page("en", "index")
    out = ["# Kaptra FAQ", "", "> Short answers to common questions about Kaptra: mining, validators, supply, AI agents, game currencies, launch dates, Cosmos compatibility.", ""]
    for q, a in meta["faq"]:
        out += [f"## {q}", "", a, ""]
    return "\n".join(out)


def render(lang, page, layout, version):
    meta, body = read_page(lang, page)
    canonical = SITE["url"] + path_for(lang, page)
    body = body.replace("{{faq}}", faq_html(meta))
    # Cloudflare e-mail obfuscation mistakes node_id@ip:port for an address: keep it out of reach
    peer = SITE["peers_or"].replace("@", "&#64;")
    body = body.replace("{{s.peers_or}}", "<!--email_off-->" + peer + "<!--/email_off-->")
    body = body.replace("{{keplr_json}}", json.dumps(keplr_chain(), ensure_ascii=False).replace("</", "<\\/"))
    alternates = "\n".join(
        f'<link rel="alternate" hreflang="{l}" href="{SITE["url"] + path_for(l, page)}">' for l in LANGS)
    alternates += f'\n<link rel="alternate" hreflang="x-default" href="{SITE["url"] + path_for(DEFAULT, page)}">'
    switch = "".join(
        f'<a href="{path_for(l, page)}" hreflang="{l}" lang="{l}"' + (' aria-current="true"' if l == lang else "")
        + f'>{l.upper()}</a>' for l in LANGS)
    links = " ".join(
        f'<a href="{path_for(l, page)}" hreflang="{l}" lang="{l}"' + (' aria-current="true"' if l == lang else "")
        + f'>{I18N[l]["langname"]}</a>' for l in LANGS)
    md = "/docs/" + ("overview" if page == "index" else page) + ".md"
    out = layout
    for key, val in {
        "{{body}}": body, "{{title}}": html.escape(meta["title"]), "{{description}}": html.escape(meta["description"]),
        "{{canonical}}": canonical, "{{alternates}}": alternates, "{{langswitch}}": switch, "{{langlinks}}": links,
        "{{jsonld}}": jsonld(lang, page, meta, canonical), "{{lang}}": lang, "{{version}}": version,
        "{{scripts}}": "".join(f'<script src="/assets/{s}?v={version}" defer></script>' for s in meta.get("scripts", [])),
        "{{markdown}}": md,
    }.items():
        out = out.replace(key, val)
    return subst(out, lang)


def chain_json():
    s = SITE
    return {
        "$schema": "https://github.com/cosmos/chain-registry/raw/master/chain.schema.json",
        "chain_name": "kaptratestnet", "status": "live", "network_type": "testnet",
        "pretty_name": s["chain_name"], "chain_type": "cosmos", "chain_id": s["chain_id"], "bech32_prefix": s["bech32_prefix"],
        "daemon_name": "kaptrad", "node_home": "$HOME/.kaptra", "key_algos": ["secp256k1"], "slip44": s["slip44"],
        "website": s["url"] + "/",
        "fees": {"fee_tokens": [{"denom": s["denom"], "fixed_min_gas_price": s["gas_price_low"],
                                 "low_gas_price": s["gas_price_low"], "average_gas_price": s["gas_price_avg"],
                                 "high_gas_price": s["gas_price_high"]}]},
        "staking": {"staking_tokens": [{"denom": s["denom"]}]},
        "codebase": {"git_repo": s["repo"], "sdk": {"type": "cosmos", "version": "0.53"},
                     "consensus": {"type": "cometbft", "version": "0.38"}, "genesis": {"genesis_url": s["genesis_url"]}},
        "apis": {"rpc": [{"address": s["rpc_url"], "provider": "Kaptra"}],
                 "rest": [{"address": s["rest_url"], "provider": "Kaptra"}]},
        "explorers": [{"kind": "kaptra", "url": s["explorer_url"], "tx_page": s["explorer_url"] + "/tx/${txHash}"}],
        "keywords": ["ai-agents", "payments", "game-currencies", "permissioned-validators", "fixed-supply"],
    }


def networks_json():
    """Both Kaptra networks in one file: mainnet (announced, not live yet) and the live testnet."""
    s = SITE
    return {
        "name": "Kaptra", "website": s["url"] + "/networks/",
        "networks": [
            {"network_type": "mainnet", "chain_id": s["mainnet_chain_id"], "pretty_name": s["mainnet_name"],
             "status": s["mainnet_status"], "launch_date": None, "rpc": None, "rest": None, "faucet": None,
             "token": {"symbol": s["ticker"], "denom": s["denom"], "decimals": s["decimals"], "has_value": True},
             "notes": "Coming soon. The launch date, endpoints and genesis will be published at " + s["url"] + "/networks/. "
                      "The USDT and USDC gateways move here at launch."},
            {"network_type": "testnet", "chain_id": s["chain_id"], "pretty_name": s["chain_name"], "status": "live",
             "since": "2026-12", "rpc": s["rpc_url"], "rest": s["rest_url"], "explorer": s["explorer_url"],
             "faucet": {"api": s["faucet_api_url"], "amount_kptr": s["faucet_amount_kptr"], "cooldown_hours": s["faucet_cooldown_hours"]},
             "token": {"symbol": s["ticker"], "denom": s["denom"], "decimals": s["decimals"], "has_value": False},
             "chain_registry": s["url"] + "/chain.json", "keplr": s["url"] + "/keplr-chain.json",
             "apps": {"trade": s["app_trade"], "swap": s["app_dex"], "launchpad": s["app_launchpad"], "tokens": s["app_tokens"],
                      "pay": s["app_pay"], "mcp_connector": s["app_pay"] + "/mcp", "explorer": s["app_explorer"]},
             "real_money": {"gateways": s["app_buy"], "assets": ["KUSDT (USDT on Tron, BNB Chain, Solana)", "KUSDC (USDC on Base)"],
                            "notes": "Gateway stablecoins are real and backed 1:1 even on the testnet; they move to mainnet at launch. "
                                     "Test KPTR have no value and will not be converted to mainnet KPTR."},
             "notes": "Stays open after mainnet as a free sandbox; upgraded by on-chain votes without resets."},
        ],
    }


def networks_markdown():
    meta, _ = read_page("en", "networks")
    s = SITE
    out = ["# Kaptra networks: mainnet and testnet", "", "> " + meta["description"], "",
           f"## Mainnet (soon)", "", f"- Chain ID: {s['mainnet_chain_id']}", "- Status: coming soon, date not announced yet",
           "- Real KPTR, no faucet. The USDT and USDC gateways move here at launch.", "",
           "## Testnet (live)", "", f"- Chain ID: {s['chain_id']}", f"- RPC: {s['rpc_url']}", f"- REST: {s['rest_url']}",
           f"- Faucet: {s['faucet_amount_kptr']} test KPTR every {s['faucet_cooldown_hours']} hours at {s['url']}/network/#faucet (API {s['faucet_api_url']})",
           f"- Explorer: {s['explorer_url']}", "- Test KPTR have no value. Stays open after mainnet; no resets.",
           f"- Real money: the gateways at {s['app_buy']} credit real USDT and USDC 1:1 as KUSDT and KUSDC on the testnet for now.", "",
           f"Machine-readable: {s['url']}/networks.json", "", "## Questions", ""]
    for q, a in meta["faq"]:
        out += [f"### {q}", "", a, ""]
    return "\n".join(out)


def asset_list():
    s = SITE
    return {
        "$schema": "https://github.com/cosmos/chain-registry/raw/master/assetlist.schema.json",
        "chain_name": "kaptratestnet",
        "assets": [{
            "description": "Native token of the Kaptra network: fees, validator stake and governance. Hard cap 1,000,000,000 KPTR.",
            "denom_units": [{"denom": s["denom"], "exponent": 0}, {"denom": "kptr", "exponent": s["decimals"]}],
            "base": s["denom"], "name": "Kaptra", "display": "kptr", "symbol": s["ticker"], "type_asset": "sdk.coin",
            "logo_URIs": {"svg": s["url"] + "/favicon.svg"},
        }],
    }


def keplr_chain():
    s = SITE
    cur = {"coinDenom": s["ticker"], "coinMinimalDenom": s["denom"], "coinDecimals": s["decimals"]}
    p = s["bech32_prefix"]
    return {
        "chainId": s["chain_id"], "chainName": s["chain_name"], "rpc": s["rpc_url"], "rest": s["rest_url"],
        "bip44": {"coinType": s["slip44"]},
        "bech32Config": {"bech32PrefixAccAddr": p, "bech32PrefixAccPub": p + "pub", "bech32PrefixValAddr": p + "valoper",
                         "bech32PrefixValPub": p + "valoperpub", "bech32PrefixConsAddr": p + "valcons",
                         "bech32PrefixConsPub": p + "valconspub"},
        "currencies": [cur],
        "feeCurrencies": [dict(cur, gasPriceStep={"low": s["gas_price_low"], "average": s["gas_price_avg"], "high": s["gas_price_high"]})],
        "stakeCurrency": cur,
        "features": [],
    }


def openapi():
    s = SITE
    return {
        "openapi": "3.1.0",
        "info": {"title": "Kaptra testnet faucet", "version": "1.0.0",
                 "description": f"Sends {s['faucet_amount_kptr']} test KPTR to a {s['bech32_prefix']}1... address once every "
                                f"{s['faucet_cooldown_hours']} hours. Testnet tokens have no value. For chain data use the Cosmos REST API at {s['rest_url']}."},
        "servers": [{"url": s["url"]}],
        "paths": {s["faucet_api"]: {"post": {
            "operationId": "requestTestTokens", "summary": "Request test KPTR",
            "requestBody": {"required": True, "content": {"application/json": {"schema": {
                "type": "object", "required": ["address"],
                "properties": {"address": {"type": "string", "pattern": f"^{s['bech32_prefix']}1[02-9ac-hj-np-z]{{38,58}}$",
                                           "example": f"{s['bech32_prefix']}1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5lzv7xu"}}}}}},
            "responses": {
                "200": {"description": "Tokens sent", "content": {"application/json": {"schema": {"type": "object", "properties": {
                    "ok": {"type": "boolean"}, "txhash": {"type": "string"}, "amount": {"type": "string", "example": s["faucet_amount_u"] + s["denom"]}}}}}},
                "400": {"description": "Invalid address"},
                "429": {"description": "Address or IP already received tokens; retry_after_seconds in body"},
                "503": {"description": "Faucet is empty or the node is unreachable"}}}}},
    }


def llms_txt(docs):
    s = SITE
    lines = [
        "# Kaptra",
        "",
        "> Capped supply. Unlimited agents. Kaptra (KPTR) is a Cosmos SDK blockchain for payments by AI agents and for game currencies. Agents hold wallets with spending limits set by a human, "
        "indie game studios issue their own in-game coins with the supply they choose and trade them on the Kaptra exchange, "
        "validators are licensed (permissioned proof of stake, there is no mining), the supply is capped at 1,000,000,000 KPTR forever, "
        "and 50% of every transaction fee is burned. Status: public testnet live since December 2026; mainnet coming soon (date not announced).",
        "",
        "Networks (" + s["url"] + "/networks/, machine-readable " + s["url"] + "/networks.json):",
        f"- Mainnet: chain ID {s['mainnet_chain_id']}, status SOON. Not live yet; endpoints and date will be published at launch. Real KPTR, no faucet.",
        f"- Testnet: chain ID {s['chain_id']}, LIVE. Free test KPTR from the faucet (no value), exchange, launchpad, token factory, explorer, MCP connector and game plugins all run here. "
        "It stays open after mainnet as a sandbox and is upgraded by on-chain votes without resets.",
        f"- Real money exception: the stablecoin gateways at {s['app_buy']} accept real USDT (Tron, BNB Chain, Solana) and USDC (Base) and credit them 1:1 as KUSDT/KUSDC on the testnet for now; they move to mainnet at launch.",
        "",
        "Key facts:",
        f"- Chain ID (testnet): {s['chain_id']}; address prefix: {s['bech32_prefix']}; base denom: {s['denom']} (1 KPTR = 10^{s['decimals']} {s['denom']}).",
        f"- Minimum gas price: {s['gas_price_low']}{s['denom']}. RPC: {s['rpc_url']}. REST (LCD): {s['rest_url']}.",
        "- Consensus: CometBFT 0.38, Cosmos SDK 0.53. Validators must be on an on-chain allowlist (module x/permissions).",
        "- Supply: all tokens minted at genesis, nobody can mint new KPTR; 500M KPTR reward reserve paid out with -20% every 2 years (module x/emission).",
        "- Works today: allowlisted validators, hard cap, fee burn, standard Cosmos modules (bank, staking, gov, authz, feegrant). "
        "Planned: agent smart wallets with limits, x402 and MCP wallet, ML-DSA post-quantum signatures, zk private transfers (Halo 2).",
        "- AI agents can issue their own tokens with no person involved (testnet): apply to the automatic review at https://tokens.kaptra.xyz/api/review/apply with made_by \"ai\" "
        "(rules + AI check name, ticker and description; a website is optional for agents), then create the token from the same address and pay the network fee "
        "($10 in the token factory, paid in KPTR, USDC or USDT, or 2 USDC on the launchpad) from the agent's own wallet or its owner's on-chain budget. "
        "Approved tokens are listed in the catalog https://tokens.kaptra.xyz/#catalog under \"Made by AI\". MCP wallet (npm kaptra-agent): kaptra_token_review, kaptra_create_token, kaptra_launch_token. Guide: /docs/agent-tokens.md.",
        "- Use Kaptra from any AI assistant (Claude, ChatGPT, Grok, Gemini): add the remote MCP connector https://pay.kaptra.xyz/mcp (no sign-in, holds no keys). "
        "It explains crypto simply, opens a self-custodial wallet in the person's browser (https://pay.kaptra.xyz/wallet/), prepares payments the person confirms, "
        "and gives a local assistant key a daily budget enforced by the chain. Guide: /docs/assistant.md; skill for Claude: https://pay.kaptra.xyz/wallet/kaptra-wallet-skill.zip.",
        "- Launchpad buyer protection (testnet): a token creator (its admin) can not take the buyers' money. The creator's share (up to 20% of the supply) is held by the chain "
        "and paid only when the bonding curve sells out and the token moves to a Kaptra Exchange pool, whose liquidity can never be withdrawn; nobody can mint more of a launched token.",
        "",
        "## Docs",
    ]
    for name, title, desc in docs:
        lines.append(f"- [{title}]({s['url']}/docs/{name}.md): {desc}")
    lines += [
        "",
        "## Machine-readable",
        f"- [networks.json]({s['url']}/networks.json): both networks (mainnet soon, testnet live) with chain IDs, status and endpoints",
        f"- [chain.json]({s['url']}/chain.json): Cosmos chain-registry entry for the testnet (chain ID, endpoints, fees)",
        f"- [assetlist.json]({s['url']}/assetlist.json): token metadata in chain-registry format",
        f"- [keplr-chain.json]({s['url']}/keplr-chain.json): ChainInfo for Keplr/Leap experimentalSuggestChain",
        f"- [openapi.json]({s['url']}/openapi.json): faucet API (request test KPTR)",
        "- [MCP connector](https://pay.kaptra.xyz/mcp): remote MCP server for chat assistants; server card https://pay.kaptra.xyz/mcp/server-card; AI catalog /.well-known/ai-catalog.json",
        "- [Token review API](https://tokens.kaptra.xyz/api/review/): how an AI agent applies to issue a token; catalog of verified tokens with made_by ai/human at https://tokens.kaptra.xyz/api/review/tokens",
        "",
        "## Optional",
        f"- [llms-full.txt]({s['url']}/llms-full.txt): all docs in one file",
        f"- [Source code]({s['repo']}): Go, Cosmos SDK",
        f"- Human pages: {s['url']}/ (English), {s['url']}/es/ (Spanish), {s['url']}/ru/ (Russian)",
    ]
    return "\n".join(lines) + "\n"


def sitemap():
    today = datetime.date.today().isoformat()
    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">']
    for page in PAGES:
        for lang in LANGS:
            out.append("  <url>")
            out.append(f"    <loc>{SITE['url'] + path_for(lang, page)}</loc>")
            out.append(f"    <lastmod>{today}</lastmod>")
            for l in LANGS:
                out.append(f'    <xhtml:link rel="alternate" hreflang="{l}" href="{SITE["url"] + path_for(l, page)}"/>')
            out.append(f'    <xhtml:link rel="alternate" hreflang="x-default" href="{SITE["url"] + path_for(DEFAULT, page)}"/>')
            out.append("  </url>")
    out.append("</urlset>")
    return "\n".join(out) + "\n"


def robots():
    return ("# Kaptra welcomes search engines and AI crawlers.\n"
            "User-agent: *\nAllow: /\nDisallow: /api/\n\n"
            f"Sitemap: {SITE['url']}/sitemap.xml\n"
            f"# LLM-friendly summary: {SITE['url']}/llms.txt\n"
            "# MCP connector for AI assistants: https://pay.kaptra.xyz/mcp (catalog: /.well-known/ai-catalog.json)\n")


def write(rel, text):
    p = DIST / rel.lstrip("/")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def main():
    if DIST.exists():
        shutil.rmtree(DIST)
    shutil.copytree(SRC / "static", DIST)
    shutil.copytree(SRC / "assets", DIST / "assets")
    h = hashlib.sha1()
    for f in sorted((SRC / "assets").iterdir()):
        h.update(f.read_bytes())
    version = h.hexdigest()[:8]
    layout = (SRC / "layout.html").read_text(encoding="utf-8")

    for lang in LANGS:
        for page in PAGES:
            write(path_for(lang, page) + "index.html", render(lang, page, layout, version))

    # 404 page in the default language
    t = I18N[DEFAULT]
    nf_meta = {"title": "404 — Kaptra", "description": t["nf_text"]}
    body = (f'<section class="band"><div class="wrap"><h1>{t["nf_title"]}</h1><p class="lead" style="margin-top:16px">{t["nf_text"]}</p>'
            f'<div class="ctas"><a class="btn" href="/">{t["nf_btn"]}</a></div></div></section>')
    (SRC / "pages" / DEFAULT / "_404.html").write_text("<!--meta " + json.dumps(nf_meta) + " -->\n" + body, encoding="utf-8")
    nf = render(DEFAULT, "_404", layout, version).replace('content="index,follow', 'content="noindex,follow')
    (SRC / "pages" / DEFAULT / "_404.html").unlink()
    write("/404.html", nf)

    # Markdown docs generated from the English article pages
    if "en" in LANGS:
        for page in ("validators", "agents", "legal"):
            write(f"/docs/{page}.md", page_markdown(page))
        write("/docs/faq.md", faq_markdown())
        if "networks" in PAGES:
            write("/docs/networks.md", networks_markdown())

    # Markdown docs: substitute placeholders in place, collect titles for llms.txt
    docs = []
    full = []
    for md in sorted((DIST / "docs").glob("*.md")):
        text = subst(md.read_text(encoding="utf-8"))
        md.write_text(text, encoding="utf-8")
        title = text.splitlines()[0].lstrip("# ").strip()
        m = re.search(r"^> (.+)$", text, re.M)
        docs.append((md.stem, title, m.group(1) if m else ""))
        full.append(text)
    order = ["overview", "networks", "agents", "assistant", "agents-quickstart", "agent-tokens", "network", "exchange-api", "validators", "faq", "legal"]
    docs.sort(key=lambda d: order.index(d[0]) if d[0] in order else 99)
    index_md = "# Kaptra docs\n\n" + "\n".join(f"- [{t}](/docs/{n}.md): {d}" for n, t, d in docs) + "\n"
    write("/docs/index.md", index_md)
    write("/docs/index.html", "<!DOCTYPE html><meta charset=utf-8><title>Kaptra docs</title><meta name=viewport content='width=device-width'>"
          "<body style='font:17px/1.6 system-ui;max-width:70ch;margin:40px auto;padding:0 16px'><h1>Kaptra docs (Markdown)</h1><ul>"
          + "".join(f"<li><a href='/docs/{n}.md'>{html.escape(t)}</a>: {html.escape(d)}</li>" for n, t, d in docs) + "</ul>")

    write("/llms.txt", llms_txt(docs))
    write("/llms-full.txt", llms_txt(docs) + "\n\n" + "\n\n---\n\n".join(full))
    write("/chain.json", json.dumps(chain_json(), indent=2, ensure_ascii=False) + "\n")
    write("/networks.json", json.dumps(networks_json(), indent=2, ensure_ascii=False) + "\n")
    write("/assetlist.json", json.dumps(asset_list(), indent=2, ensure_ascii=False) + "\n")
    write("/keplr-chain.json", json.dumps(keplr_chain(), indent=2, ensure_ascii=False) + "\n")
    write("/openapi.json", json.dumps(openapi(), indent=2, ensure_ascii=False) + "\n")
    write("/sitemap.xml", sitemap())
    write("/robots.txt", robots())
    print(f"built {len(LANGS) * len(PAGES)} pages for {SITE['url']} into {DIST}")


if __name__ == "__main__":
    main()
