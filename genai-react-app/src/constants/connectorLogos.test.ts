import fs from 'fs'
import path from 'path'
import * as simpleIcons from 'simple-icons'
import type { SimpleIcon } from 'simple-icons'
import { CONNECTOR_LOGOS } from './connectorLogos'
import type { ConnectorCatalogResponse } from '../services/connectorsService'

const CATALOG = path.resolve(__dirname, '../../../genai-proxy-server/src/main/resources/connectors/catalog.json')
const LOCALES = path.resolve(__dirname, '../i18n/locales')

/**
 * The cloud serves the popular connectors from its reviewed file; this app holds only their texts
 * and logos. These hold the two against that file, so a new entry can't reach the page untranslated
 * or as a letter while Simple Icons has its logo.
 */
const catalog: ConnectorCatalogResponse = JSON.parse(fs.readFileSync(CATALOG, 'utf8'))

const lookup = (tree: unknown, key: string): unknown => key.split('.')
    .reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), tree)

const bySlug = new Map(
    Object.values(simpleIcons as Record<string, unknown>)
        .filter((icon): icon is SimpleIcon => typeof icon === 'object' && icon !== null && 'slug' in icon && 'svg' in icon)
        .map(icon => [icon.slug, icon])
)

test('the catalog file is there and lists entries', () => {
    expect(catalog.entries.length).toBeGreaterThan(0)
})

test.each(fs.readdirSync(LOCALES))('every catalog description has a text in %s', locale => {
    const translation = JSON.parse(fs.readFileSync(path.join(LOCALES, locale, 'translation.json'), 'utf8'))
    const missing = catalog.entries.filter(entry => typeof lookup(translation, entry.descriptionKey) !== 'string')
    expect(missing.map(entry => entry.descriptionKey)).toEqual([])
})

test('every catalog logo Simple Icons has is bundled: add it to connectorLogos.ts', () => {
    const missing = catalog.entries.filter(entry => bySlug.has(entry.logo) && !CONNECTOR_LOGOS[entry.logo])
    expect(missing.map(entry => entry.logo)).toEqual([])
})

test('the bundled logos are the ones the catalog uses, as Simple Icons draws them', () => {
    const used = new Set(catalog.entries.map(entry => entry.logo))
    expect(Object.keys(CONNECTOR_LOGOS).filter(slug => !used.has(slug))).toEqual([])
    for (const [slug, address] of Object.entries(CONNECTOR_LOGOS)) {
        expect(decodeURIComponent(address.slice(address.indexOf(',') + 1))).toBe(bySlug.get(slug)?.svg)
    }
})
