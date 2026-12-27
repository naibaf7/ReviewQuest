import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

export const mediaRoot = (extension: vscode.Uri) => vscode.Uri.joinPath(extension, 'media');

/** Load one of the bundled pages from media/ into a webview, allowing nothing but its own script and styles. */
export function mountPage(web: vscode.Webview, extension: vscode.Uri, page: 'webview' | 'launcher') {
  const media = mediaRoot(extension);
  web.options = { enableScripts: true, localResourceRoots: [media] };
  const nonce = randomBytes(16).toString('hex');
  const url = (file: string) => web.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
  web.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${url(`${page}.css`)}">
<title>ReviewQuest</title>
</head>
<body><div id="root"></div><script nonce="${nonce}" src="${url(`${page}.js`)}"></script></body>
</html>`;
}
