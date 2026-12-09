// What a person sees when they open the bridge in a browser.

const RELEASE_ZIP =
  'https://github.com/nguyenvanduocit/vite-plugin-ai-annotator/releases/latest/download/ai-annotator-chrome-extension.zip'
const REPO = 'https://github.com/nguyenvanduocit/vite-plugin-ai-annotator'

export const HOME_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AI Annotator bridge</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0f14; color: #d7e2ee; font: 16px/1.6 system-ui, sans-serif; }
  main { max-width: 640px; margin: 0 auto; padding: 56px 24px; }
  h1 { font-size: 28px; margin: 0 0 8px; }
  .lead { color: #9fb0c2; margin: 0 0 32px; }
  .status { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; color: #2ee6a6; margin-bottom: 24px; }
  .status::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: #2ee6a6; }
  a.button { display: inline-block; background: #11324a; border: 1px solid #1f5f8b; color: #d7e2ee; padding: 10px 16px; border-radius: 8px; text-decoration: none; font-weight: 600; }
  a.button:hover { background: #164462; }
  ol { padding-left: 20px; }
  li { margin-bottom: 8px; }
  code { background: #121a23; padding: 2px 6px; border-radius: 4px; font-size: 14px; }
  .muted { color: #7d8b99; font-size: 14px; margin-top: 40px; }
  a { color: #6cc4ff; }
</style>
</head>
<body>
<main>
  <div class="status">Bridge online</div>
  <h1>AI Annotator bridge</h1>
  <p class="lead">Point at elements on any website from a Chrome side panel, then give an AI agent a link that can read your picks and drive your browser.</p>

  <p><a class="button" href="${RELEASE_ZIP}">Download the Chrome extension</a></p>

  <ol>
    <li>Unzip the download.</li>
    <li>Open <code>chrome://extensions</code>, turn on <strong>Developer mode</strong>, click <strong>Load unpacked</strong> and pick the unzipped folder.</li>
    <li>Click the extension icon to open the side panel.</li>
    <li>Click <strong>Pick element</strong>, click what you want and add a comment to each. Pick on as many sites as you like.</li>
    <li>Click <strong>Copy for agent</strong> and paste it to your agent. Each copy is a new link holding the picks you had, then the panel clears, so your next picks go to your next agent. The link returns instructions the agent follows on its own.</li>
  </ol>

  <p class="muted">A link works only while the side panel is open, and <strong>Revoke</strong> in the panel's Sent list kills one link. Source and docs: <a href="${REPO}">${REPO.replace('https://', '')}</a></p>
</main>
</body>
</html>
`
