# Publishing the game plugins

Everything is in `games/`.

## 1. Server on npm (`kaptra-game-server`)

Part of the **Publish libraries** workflow: Actions → Publish libraries → Run
workflow (target `npm`). The version comes from `games/server/package.json`; an
already published version is skipped. Uses the `NPM_TOKEN` secret.

Studios then run `npx kaptra-game-server init`.

## 2. Godot Asset Library

1. The library downloads a zip from a public GitHub repository. Either submit
   this repository or a separate one with the contents of `games/godot/`
   (`addons/kaptra`, `example`, `project.godot`).
2. https://godotengine.org/asset-library/asset → Submit Asset.
3. Category **Scripts**, Godot **4.3**, License **Apache-2.0**, repository URL,
   download commit (full hash), icon URL (raw link to a 128×128 PNG).
4. Moderation usually takes a few days.

## 3. Unity

* **Directly**: Package Manager → Add package from git URL
  `https://github.com/<owner>/<repo>.git?path=games/unity/com.kaptra.currency`.
* **OpenUPM**: submit the public repository at https://openupm.com/packages/add/.
* **Unity Asset Store**: publisher account at https://publisher.unity.com,
  upload with Asset Store Publishing Tools, screenshots and description. Review
  can take several weeks. Present it as "In-game currency / economy"; the store
  is stricter with blockchain packages.

## 4. Web (itch.io and portals)

The studio server serves `kaptra-game.js` at `/kaptra-game.js`; nothing to publish separately.

## Notes

* **Steam** does not allow games with blockchain tokens: leave the currency out of a Steam build.
* Submit a new studio currency for review at https://tokens.kaptra.xyz so Kaptra sites show it as verified.

## Unity Asset Store package

In `games/unity/assetstore/`:

* `build.py` builds `KaptraGameCurrency.unitypackage` (`Assets/Kaptra Game Currency`:
  code, a Clicker sample scene, documentation).
* `Documentation.md`: buyer documentation (shipped in the package).
* `Listing.md`: store listing texts, category, tags.
* `media/`: icon 160×160, card 420×280, cover 1950×1300, social 1200×630 and two
  1920×1080 screenshots (`render.cjs` renders them from `art.html`).

Build check without Unity: `dotnet build games/unity/check` (also runs in CI).
