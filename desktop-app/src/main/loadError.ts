import { dataPage, simplePage } from './page';

/** The page shown when the web app can't be reached, with a link that tries again. */
export function loadErrorPage(startUrl: string, description: string): string {
  return dataPage(simplePage("Can't reach Unbiase AI", description, [{ href: startUrl, label: 'Try again' }]));
}
