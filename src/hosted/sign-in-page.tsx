import { renderToStaticMarkup } from 'react-dom/server';
import { Icon } from '../client/components.js';

// Sign-in must render before the authenticated dashboard assets are available.
const styles = `
  * { box-sizing: border-box; }
  body { margin: 0; padding: clamp(24px, 12vh, 100px) 16px; background: #f5f6f2;
    color: #182d28; font: 1rem/1.45 'Segoe UI', system-ui, sans-serif; }
  main { max-width: 25rem; margin-inline: auto; }
  header { display: flex; align-items: center; gap: 10px; margin-bottom: 20px;
    font-size: 1.3rem; font-weight: 650; letter-spacing: -.035em; }
  header .icon { width: 36px; height: 36px; padding: 7px; border-radius: 10px;
    color: #173e3c; background: #d5ed9c; }
  section { border: 1px solid #dfe7e2; border-radius: 13px; padding: clamp(20px, 5vw, 32px);
    background: white; box-shadow: 0 2px 5px #182f2410; }
  h1 { margin: 0 0 20px; font-size: 1.75rem; line-height: 1.15; letter-spacing: -.045em; }
  form, label { display: grid; gap: 18px; }
  label { gap: 7px; color: #31483f; font-size: .875rem; font-weight: 600; }
  input, button { min-height: 44px; border-radius: 8px; font: inherit; }
  input { width: 100%; min-width: 0; padding: 9px 12px; border: 1px solid #dce4dd;
    color: #182d28; font-size: 1rem; font-weight: 400; }
  button { border: 0; background: #146550; color: white; font-weight: 600; cursor: pointer; }
  button:hover { background: #0b493c; }
  :focus-visible { outline: 3px solid #146550; outline-offset: 2px; }
  [role=alert] { margin: 0 0 18px; padding: 10px 12px; border: 1px solid #eed7cf;
    border-radius: 8px; background: #fff6f3; color: #9e5045; font-size: .875rem; }
`;

export function signInPage(error?: string) {
  return (
    '<!doctype html>' +
    renderToStaticMarkup(
      <html lang="en">
        <head>
          <meta charSet="utf-8" />
          <meta name="viewport" content="width=device-width,initial-scale=1" />
          <title>Sign in | Stockbridge</title>
          <style>{styles}</style>
        </head>
        <body>
          <main>
            <header>
              <Icon name="box" /> Stockbridge
            </header>
            <section aria-labelledby="sign-in-heading">
              <h1 id="sign-in-heading">Sign in</h1>
              {error && <p role="alert">{error}</p>}
              <form method="post" action="/">
                <label>
                  Username
                  <input name="username" autoComplete="username" required />
                </label>
                <label>
                  Password
                  <input type="password" name="password" autoComplete="current-password" required />
                </label>
                <button type="submit">Sign in</button>
              </form>
            </section>
          </main>
        </body>
      </html>,
    )
  );
}
