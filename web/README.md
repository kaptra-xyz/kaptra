# Kaptra website

A static site in three languages (English first, then Spanish and Russian): a
testnet page with "add to Keplr/Leap" and a faucet, a validator guide, a page
for AI agent developers, and machine-readable data (llms.txt, chain.json,
Markdown docs).

Building needs only Python 3.8+, no libraries and no Node.

```bash
python3 web/build.py                                  # build into web/dist
SITE_URL=https://example.org python3 web/build.py     # with the real site URL
cd web/dist && python3 -m http.server 8080            # preview: http://localhost:8080
```

## Layout

```
site.json              network and site settings: URL, chain-id, gas, RPC/REST, faucet, languages
build.py               builder: pages, sitemap.xml, robots.txt, llms.txt, chain.json, openapi.json
src/layout.html        shared template: <head> with SEO, menu, footer
src/i18n.json          menu and footer strings in three languages
src/pages/<lang>/      page content
src/assets/            site.css, site.js, network.js (Keplr, faucet, live numbers)
src/static/            favicon, og.png, docs/*.md (network overview and parameters)
faucet/faucet.py       faucet service (Python, no dependencies), calls kaptrad tx bank send
deploy/                nginx, systemd unit for the faucet, publish script
```

Page text may use `{{s.chain_id}}`, `{{s.rpc_url}}` and any other field of
`site.json`, plus `{{href:validators}}` for a link to a page in the same
language. After changing network parameters, edit `site.json` and rebuild.

The Markdown versions of the guides (`/docs/validators.md`, `/docs/agents.md`,
`/docs/faq.md`) are generated from the English pages: edit the page, not the .md.

## Publishing

On a server with a running node (RPC on 127.0.0.1:26657, REST on 127.0.0.1:1317,
`[api] enable = true` in `app.toml`):

```bash
sudo apt install -y nginx python3
sudo SITE_URL=https://<domain> ./web/deploy/deploy-site.sh
```

The script builds the site into `/var/www/kaptra`, installs the nginx config and
runs the faucet as the `kaptra-faucet` service. The faucet sends from the
`faucet` key in `/var/lib/kaptra/node0` (test keyring), 100 KPTR per address and
per IP every 24 hours.

| Path | What |
|---|---|
| `/`, `/ru/`, `/es/` | site |
| `/rpc/` | CometBFT RPC (proxy to 26657) |
| `/rest/` | Cosmos REST (proxy to 1317) |
| `/api/faucet` | faucet |

The site URL comes from `url` in `site.json` or from `SITE_URL`. For an https
URL the script calls `deploy/server-domain.sh <domain>` after replacing the nginx
config to restore the HTTPS block.

## SEO and AI-readable data

- Every page has its own title, description, canonical, hreflang for three
  languages plus x-default, Open Graph and a Twitter card.
- schema.org JSON-LD: Organization, WebSite, FAQPage, HowTo, TechArticle, BreadcrumbList.
- `sitemap.xml` with language alternates; `robots.txt` allows search engines and AI crawlers.
- `llms.txt` and `llms-full.txt`: short and full project descriptions for language models.
- `chain.json` and `assetlist.json` in Cosmos chain registry format,
  `keplr-chain.json` for wallets, `openapi.json` for the faucet API.
