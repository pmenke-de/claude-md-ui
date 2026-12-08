import { handleLinkClick } from '../lib/router.ts';

export function NotFoundPage() {
  return (
    <div className="page">
      <h1>Seite nicht gefunden</h1>
      <p>
        <a href="/" onClick={handleLinkClick}>
          Zur Startseite
        </a>
      </p>
    </div>
  );
}
