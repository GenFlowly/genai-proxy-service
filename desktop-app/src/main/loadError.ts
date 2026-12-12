import { APP_NAME } from './config';
import { dataPage, simplePage } from './page';

/** The page shown when the web app can't be reached, with a link that tries again. */
export function loadErrorPage(startUrl: string, description: string): string {
  return dataPage(simplePage(`Can't reach ${APP_NAME}`, description, [{ href: startUrl, label: 'Try again' }]));
}
