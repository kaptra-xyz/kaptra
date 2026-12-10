# Asset Store listing: Kaptra Game Currency

Fill these into the Publisher Portal draft. Rewrite the texts a little in your own
words before submitting: Unity can reject descriptions that read as fully AI-written.

**Package name**: Kaptra Game Currency
**Category**: Tools › Integration
**Price**: Free
**Unity version**: 2022.3 (submit from 2022.3 LTS or newer)
**Render pipelines**: not applicable (no graphics; works with Built-in, URP and HDRP)
**Keywords/tags**: currency, economy, shop, rewards, coins, in-game currency, store, monetization, WebGL, backend

## Summary (short description)

Give your game its own currency: rewards, an item shop and player balances that can't be duplicated. A few lines of C#.

## Description

**Requires a free server you run yourself (kaptra-game-server, Node.js). Creating your currency costs $10 once (paid in KPTR: 100 KPTR while KPTR has no market price) on the Kaptra network; after that your studio wallet pays small network fees (about 0.0004 KPTR per transaction). No sign-up, no subscription.**

Kaptra Game Currency adds a real in-game currency to your project. Players earn coins for playing and spend them in your shop. Balances are kept on the Kaptra network, so they can't be duplicated, survive reinstalls and are the same on every device the player logs in from.

Key features
• A few lines of C#: Earn("level_complete"), Buy("extra_life"), Balance()
• Your rules on your server: reward amounts, cooldowns, daily limits and prices live in one JSON file, so a modified game can't print coins
• No keys or secrets in your build: the game holds only a player session token
• Guest login out of the box, or log players in with your own accounts
• Kaptra Balance Text component shows the balance in any Text or TextMeshPro
• async/await API, works in WebGL, Android, iOS and desktop builds
• Sample scene: a tiny clicker you can run in a minute
• No dependencies

How it works
Your game talks to kaptra-game-server, a small free server you run on any host (a $5 VPS, Railway, Fly.io or your PC while testing). It holds your studio key, checks every reward against your limits and pays the network fees for your players. Setup takes about ten minutes; the documentation walks through it step by step.

Please note
Steam does not allow games that use blockchain-based currencies. Use this package for web (itch.io and portals), mobile and other desktop stores, and check each store's rules for in-game currencies.

## Technical details

• Unity 2022.3 or newer
• Runtime: KaptraClient, KaptraResult, KaptraBalanceText; namespace Kaptra
• Uses UnityWebRequest; no third-party libraries
• Server: kaptra-game-server (Node.js 20+), install with npx kaptra-game-server init
• Documentation: Documentation/Kaptra Game Currency.md

## Media

| Slot | File | Size |
|---|---|---|
| Icon | media/icon.png | 160×160 |
| Card | media/card.png | 420×280 |
| Cover | media/cover.png | 1950×1300 |
| Social media | media/social.png | 1200×630 |
| Screenshots | media/code.png, media/how.png + 2 from Unity (see below) | 1920×1080 |

Screenshots from Unity (take them yourself, 2 minutes): open the Clicker sample
scene with the server running, press Play, press "Finish level" twice and buy an
item; capture the Game view. Then a second one of the Inspector with
Kaptra Balance Text wired to a TextMeshPro text.
