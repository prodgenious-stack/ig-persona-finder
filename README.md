# IG Persona Finder

A Chrome extension for finding and reviewing Instagram leads. Version 0.1.5 fixes a timing issue that could disconnect the dashboard when a search page was still loading.

## Install

1. Download and extract this repository. Keep the extracted folder in a stable location.
2. Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select the `extension` folder containing `manifest.json`.
3. Sign in to Instagram in the same browser profile. Open the extension dashboard and enter your own Gemini API key in **Settings**.

## Update from version 0.1.4 on Mac

If you have the existing installation at `~/instagram Like automaiton/extension`, follow [START-HERE.txt](START-HERE.txt). The Mac updater checks the installed files and backs them up before replacing them. Keep your existing extension installed to retain local run history.

## Running the extension

Choose a search or use an open Instagram page, set your targeting criteria, and start a run. The dashboard saves progress locally. Pause a run to edit exclusions or export results as CSV.

On HTTP 429, leave the run paused until Instagram loads normally and any dashboard cooldown expires. The connection fix cannot remove a server rate limit. Automated collection can lead to account restrictions. Use the extension only with permission and follow Instagram's terms.

## Tests

Run the offline suite with Node.js 20.17 or later from the repository root.

```sh
node --experimental-default-type=module --test tests/*.mjs
```

Tests simulate browser and service responses. They do not use real Instagram or Gemini accounts. Keep API keys, exports, and local configuration out of commits.
