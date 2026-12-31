const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

const STYLE =
  'body{font-family:system-ui,sans-serif;max-width:400px;margin:4rem auto;padding:1rem;color:#1a1a1a}' +
  'h1{font-size:1.3rem}code{word-break:break-all}' +
  'input{width:100%;padding:.6rem;margin:.4rem 0 1rem;box-sizing:border-box;font-size:1rem}' +
  'button{width:100%;padding:.7rem;background:#0b5cad;color:#fff;border:0;border-radius:4px;font-size:1rem;cursor:pointer}' +
  'button[disabled]{opacity:.6;cursor:default}.error{color:#b00020}.muted{color:#555;font-size:.9rem}';

function page(title: string, body: string, nonce?: string): string {
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(title)}</title><style${nonce ? ` nonce="${nonce}"` : ''}>${STYLE}</style></head><body>${body}</body></html>`
  );
}

export interface LoginPageFields {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  resource: string;
}

/** The page where the person who runs this server types its password to let a client in. */
export function loginPage(fields: LoginPageFields, clientName: string | undefined, nonce: string, error = ''): string {
  const hidden = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
    .join('');
  let redirectHost = fields.redirect_uri;
  try {
    redirectHost = new URL(fields.redirect_uri).host;
  } catch {
    // Shown as written; the server validated it before rendering.
  }
  return page(
    'Authorize WebCoding Harness',
    '<h1>Allow access to this computer?</h1>' +
      `<p><strong>${escapeHtml(clientName || 'An application')}</strong> wants to read, edit and run code here through WebCoding Harness.</p>` +
      `<p class="muted">After you approve, you are sent back to <code>${escapeHtml(redirectHost)}</code>.</p>` +
      (error ? `<p class="error">${escapeHtml(error)}</p>` : '') +
      '<form method="POST" action="/oauth/authorize" id="login">' +
      hidden +
      '<label for="password">Server password</label>' +
      '<input type="password" id="password" name="password" autocomplete="current-password" required autofocus>' +
      '<button type="submit" id="submit">Approve</button>' +
      '</form>' +
      '<p class="muted">Forgot it? On that computer, right-click the WebCoding Harness tray icon and choose <em>Copy login password</em>, ' +
      'or open <code>oauth-password.txt</code> in the <code>.webcoding-harness</code> folder of your user profile.</p>' +
      // Submitting twice would mint two codes and leave the client holding a stale one.
      `<script nonce="${nonce}">document.getElementById('login').addEventListener('submit',function(){` +
      "var b=document.getElementById('submit');b.disabled=true;b.textContent='Approving...';});</script>",
    nonce,
  );
}

/** A dead end the person can act on: what went wrong and what to do next. */
export function errorPage(problem: string): string {
  return page(
    'Cannot authorize',
    '<h1>This sign-in link cannot be used</h1>' +
      `<p class="error">${escapeHtml(problem)}</p>` +
      '<p>Go back to the application you were connecting from and start connecting again.</p>',
  );
}
