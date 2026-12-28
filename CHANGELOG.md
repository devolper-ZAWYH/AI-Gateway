# Changelog

All notable changes to AI Gate are documented here.

---

## [Unreleased]

### Security
- **Sites now ask before using the microphone, camera or clipboard.** Any site opened in AI Gate used to get all three without a prompt. Answers are per site: **Allow** lasts until the app quits, **Always Allow** is saved, and **Settings → Advanced → Site permissions** clears them.
- **Login cookies are encrypted on disk.** Cookies saved by earlier versions are re-saved encrypted on first launch. This is one-way: going back to an older version signs you out.
- **Electron 34 → 45**, with electron-builder 26, electron-context-menu 5 and patched versions of other vulnerable packages. Electron 45 needs macOS 13 or later.
- **Sites can only open your browser right after a click, tap or Enter**, one link each time.
- **Provider views only load web addresses**, always in the provider session and without Node access. The add and edit forms now say so when an address is not valid.

### Added
- **One-command setup** for Windows and macOS (`npm run setup`), and [SETUP.md](SETUP.md) so Claude can do the whole installation.

### Changed
- New ZAWYH AI icon.
- Removed the original project's support button, notices, funding links and Flatpak files.
- Update checks and in-app notices now come from `devolper-ZAWYH/AI-Gateway` instead of the original project.

### Fixed
- **Start with Windows** failed when the install path contained a space. Settings now also reports an error if the change could not be made.

---

Earlier changes are in the Git history.
