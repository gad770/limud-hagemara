# לימוד הגמרא

This is a static app. Serve the repository over HTTP for local development (`python3 -m http.server 8080`) and use HTTPS in production. Opening `index.html` directly from disk does not load the ES modules or enable offline installation.

- `content/catalog.mjs` contains the chapter index and study-word terms used by the home screen. Lesson text, vocabulary, checkpoints and court cases live in one JSON file per chapter under `content/`; the general Aramaic dictionary is loaded separately.
- The service worker saves the app shell and caches chapter content as it is visited. The home screen's offline download button saves all chapter data and the dictionary explicitly. Installation is available through the in-app button or the browser's Add to Home Screen feature. Clear the browser's site data only after exporting a backup if you need to retain local progress.
- Bump `cacheName` in `sw.js` whenever deploying a change to any cached asset, including the curriculum, so installed clients receive a consistent release.
- Keep `previousCurriculumCache` only when the old and new chapter JSON files are identical; this preserves downloaded lessons during a shell-only update. Remove the migration when changing curriculum JSON.
- The home button resumes the current unit, including saved translation drafts, Gemara question progress and completed vocabulary games. In-progress minigame moves are not saved. Remembered identity and the study bookmark stay on this device.
- Read-aloud uses the browser's Hebrew voice. Offline playback requires a locally installed voice; the Aramaic pronunciation guides are approximations rather than recordings.
- Apply the Firestore rules before enabling the new cloud client. The rules prevent listing or deleting documents and overwriting username claims. A synchronization PIN and name still provide access to one profile across devices; this is not equivalent to authenticated, account-scoped Firestore access. Avoid using it for sensitive data.
- Cloud writes retry on reconnect or through the sync status control. Concurrent progress changes combine by unit; when the same setting changes on two devices, the newer value is used. A confirmed backup restore explicitly replaces the active profile's cloud snapshot.

Run the content and synchronization tests with `node --test tests/*.test.mjs`.
