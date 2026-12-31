import { siCloudflare, siGithub, siHuggingface, siLinear, siStripe, siSupabase } from 'simple-icons'
import type { SimpleIcon } from 'simple-icons'

/**
 * The logos of the popular connectors, by Simple Icons slug (CC0), bundled one by one: the page
 * loads nothing from elsewhere. Each is an svg data address for the Icon component, which paints
 * it with currentColor, so it follows the theme. A slug missing here is shown as a letter.
 * connectorLogos.test.ts fails when the catalog names a slug Simple Icons has and this map lacks.
 */
const ICONS: SimpleIcon[] = [siCloudflare, siGithub, siHuggingface, siLinear, siStripe, siSupabase]

const asDataAddress = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

export const CONNECTOR_LOGOS: Readonly<Record<string, string>> = Object.fromEntries(
    ICONS.map(icon => [icon.slug, asDataAddress(icon.svg)])
)
