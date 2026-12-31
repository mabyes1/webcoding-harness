const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

const STYLE =
  'body{font-family:system-ui,sans-serif;max-width:400px;margin:4rem auto;padding:1rem;color:#1a1a1a}' +
  'h1{font-size:1.3rem}code{word-break:break-all}' +
  'input{width:100%;padding:.6rem;margin:.4rem 0 1rem;box-sizing:border-box;font-size:1rem}' +
  'button{width:100%;padding:.7rem;background:#0b5cad;color:#fff;border:0;border-radius:4px;font-size:1rem;cursor:pointer}' +
  'button[disabled]{opacity:.6;cursor:default}.error{color:#b00020}.muted{color:#555;font-size:.9rem}';

export type Language = 'en' | 'zh-TW';

/** The language for a person's browser: the first one it asks for, when there is a translation. */
export function languageOf(request: Request): Language {
  return /^\s*zh/i.test(request.headers.get('accept-language') ?? '') ? 'zh-TW' : 'en';
}

const CHINESE: Record<string, string> = {
  'Authorize WebCoding Harness': '授權 WebCoding Harness',
  'Allow access to this computer?': '要允許存取這台電腦嗎？',
  '{0} wants to read, edit and run code here through WebCoding Harness.': '{0} 想透過 WebCoding Harness 在這台電腦上讀取、修改和執行程式。',
  'An application': '某個應用程式',
  'After you approve, you are sent back to {0}.': '允許之後，會帶你回到 {0}。',
  'Server password': '登入密碼',
  Approve: '允許',
  'Approving...': '處理中…',
  'Forgot it? On that computer, right-click the WebCoding Harness tray icon and choose {0}, or open {1} in the {2} folder of your user profile.':
    '忘記密碼？在那台電腦的 WebCoding Harness 系統匣圖示按右鍵，選{0}，或打開使用者資料夾裡 {2} 的 {1}。',
  'Copy login password': '「複製登入密碼」',
  'Wrong password.': '密碼不對。',
  'Too many wrong passwords. Try again in {0} seconds.': '密碼錯太多次了，請 {0} 秒後再試。',
  'Cannot authorize': '無法授權',
  'This sign-in link cannot be used': '這個登入連結不能用',
  'Go back to the application you were connecting from and start connecting again.': '請回到剛才的應用程式，重新連接一次。',
  'Too many requests. Wait a minute and try again.': '請求太頻繁，請等一分鐘再試。',
  'Too many attempts. Wait a minute and try again.': '嘗試太多次，請等一分鐘再試。',
  'The login form was not submitted correctly.': '登入表單沒有正確送出。',
};

/** `text` in `language`, with {0}, {1} filled in. A text without a translation, such as a detail for developers, stays English. */
export function say(language: Language, text: string, ...values: (string | number)[]): string {
  const said = language === 'zh-TW' ? (CHINESE[text] ?? text) : text;
  return said.replace(/\{(\d)\}/g, (_match, index: string) => String(values[Number(index)] ?? ''));
}

function page(language: Language, title: string, body: string, nonce?: string): string {
  return (
    `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8">` +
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
export function loginPage(fields: LoginPageFields, clientName: string | undefined, nonce: string, language: Language, error = ''): string {
  const t = (text: string, ...values: string[]) => say(language, text, ...values);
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
    language,
    t('Authorize WebCoding Harness'),
    `<h1>${t('Allow access to this computer?')}</h1>` +
      `<p>${t('{0} wants to read, edit and run code here through WebCoding Harness.', `<strong>${escapeHtml(clientName || t('An application'))}</strong>`)}</p>` +
      `<p class="muted">${t('After you approve, you are sent back to {0}.', `<code>${escapeHtml(redirectHost)}</code>`)}</p>` +
      (error ? `<p class="error">${escapeHtml(error)}</p>` : '') +
      '<form method="POST" action="/oauth/authorize" id="login">' +
      hidden +
      `<label for="password">${t('Server password')}</label>` +
      '<input type="password" id="password" name="password" autocomplete="current-password" required autofocus>' +
      `<button type="submit" id="submit">${t('Approve')}</button>` +
      '</form>' +
      `<p class="muted">${t(
        'Forgot it? On that computer, right-click the WebCoding Harness tray icon and choose {0}, or open {1} in the {2} folder of your user profile.',
        `<strong>${t('Copy login password')}</strong>`,
        '<code>oauth-password.txt</code>',
        '<code>.webcoding-harness</code>',
      )}</p>` +
      // Submitting twice would mint two codes and leave the client holding a stale one.
      `<script nonce="${nonce}">document.getElementById('login').addEventListener('submit',function(){` +
      "var b=document.getElementById('submit');b.disabled=true;b.textContent=" + JSON.stringify(t('Approving...')) + ';});</script>',
    nonce,
  );
}

/** A dead end the person can act on: what went wrong and what to do next. */
export function errorPage(problem: string, language: Language): string {
  return page(
    language,
    say(language, 'Cannot authorize'),
    `<h1>${say(language, 'This sign-in link cannot be used')}</h1>` +
      `<p class="error">${escapeHtml(say(language, problem))}</p>` +
      `<p>${say(language, 'Go back to the application you were connecting from and start connecting again.')}</p>`,
  );
}
