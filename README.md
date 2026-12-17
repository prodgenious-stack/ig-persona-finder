# IG Persona Finder

A Chrome extension for finding and reviewing Instagram leads.

## Version 0.1.6

Start a **new run** with **Strata: Realtors (ICP v2)**. It defaults to your open Instagram page and requires posts to teach agents how to get leads or clients. Check the displayed URL and choose your lead target. Older runs and custom presets keep their existing criteria. You can enable the filter on other presets under Content to search.

- Open-page runs stay on that source for discovery. They may scroll deeper and visit qualifying posts and profiles. When the page runs dry, start a new run on a different search. Exact searches can use related hashtags only if you enable that option.
- The strict filter screens captions locally, then asks Gemini to identify the main lesson and quote supporting caption text during ranking. It skips unsupported links and can miss relevant videos whose only evidence is audio, on-screen text or hashtags.
- Check the Posts tab for evidence and the Leads table or CSV for like and comment links. Strict mode skips historical liker lists. Engagement does not establish buying intent. Profile information can still come from the existing cache.

## Install

1. Download and extract this repository. Keep the extracted folder in a stable location.
2. Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select the `extension` folder containing `manifest.json`.
3. Sign in to Instagram in the same browser profile. Open the extension dashboard and enter your own Gemini API key in **Settings**.

## Update from version 0.1.5 on Mac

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
