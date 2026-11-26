# Contributing to Integ®ate-RP

Contributions are welcome! To keep the repository clean, portable, and ready for self-hosters:

1. **No Personal Defaults**: Never commit hardcoded PINs, auth tokens, worker URLs, Firebase URLs, device IDs, `config.json`, or local user paths.
2. **UI Color Discipline**: Stick to the Obsidian Slate (`#090A0E`), Warm Amber (`#F59E0B`), Champagne Bronze (`#C88A58`), and Lavender (`#C4B5FD`) palette across PC and Android views.
3. **Verify Before Opening a PR**:
   - PC Gateway / Frontend: run `node --check pc-controller/server.js` and `node --check pc-controller/public/setup-wizard.js`.
   - Android App: run `cd android-app && .\gradlew.bat assembleDebug` (or `./gradlew assembleDebug` on Linux/macOS).
