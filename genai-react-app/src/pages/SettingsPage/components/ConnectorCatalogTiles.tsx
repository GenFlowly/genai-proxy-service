import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Grid, GridCol, Icon, StatusPill } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { CONNECTOR_LOGOS } from '../../../constants/connectorLogos'
import { CatalogEntry, Connector, getConnectorCatalog, sameServerAddress } from '../../../services/connectorsService'
import styles from './ConnectorCatalogTiles.module.scss'

interface Props {
    /** The person's connectors, to show an entry already connected as such. */
    connectors: Connector[]
    /** A tile not connected yet: open the connect form for it. */
    onPick: (entry: CatalogEntry) => void
    /** A tile already connected: show its connection. */
    onOpenConnected: (connector: Connector) => void
}

type CatalogState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; entries: CatalogEntry[] }

/** The popular connectors as tiles: logo, name, one line, and whether a key is needed. */
export function ConnectorCatalogTiles({ connectors, onPick, onOpenConnected }: Props): React.ReactElement {
    const { t } = useTranslation()
    const { getAccessTokenSilently } = useAuth()
    const [catalog, setCatalog] = useState<CatalogState>({ status: 'loading' })

    useEffect(() => {
        let current = true
        getAccessTokenSilently()
            .then(getConnectorCatalog)
            .then(({ entries }) => { if (current) setCatalog({ status: 'ready', entries }) })
            .catch(error => {
                console.error(error)
                if (current) setCatalog({ status: 'failed' })
            })
        return () => { current = false }
    }, [getAccessTokenSilently])

    if (catalog.status === 'loading') {
        return <p className={styles.note} data-testid="connector-catalog-loading">{t('settingsPage.connectorsSettings.catalogLoading')}</p>
    }
    if (catalog.status === 'failed') {
        return <p className={styles.note} data-testid="connector-catalog-failed">{t('settingsPage.connectorsSettings.catalogFailed')}</p>
    }

    return (
        <Grid gap="sm" data-testid="connector-catalog">
            {catalog.entries.map(entry => {
                const connected = connectors.find(connector => connector.kind === 'mcp' && sameServerAddress(connector.ref, entry.address))
                const logo = CONNECTOR_LOGOS[entry.logo]
                return (
                    <GridCol key={entry.id} span={12} md={6} lg={4}>
                        <button
                            type="button"
                            className={styles.tile}
                            onClick={() => (connected ? onOpenConnected(connected) : onPick(entry))}
                            data-testid={`catalog-tile-${entry.id}`}
                        >
                            <span className={styles.logo} aria-hidden="true">
                                {logo
                                    ? <Icon src={logo} size={22} data-testid={`catalog-logo-${entry.id}`} />
                                    : <span className={styles.letter} data-testid={`catalog-letter-${entry.id}`}>{entry.name.charAt(0)}</span>}
                            </span>
                            <span className={styles.text}>
                                <span className={styles.name}>{entry.name}</span>
                                <span className={styles.description}>{t(entry.descriptionKey)}</span>
                            </span>
                            <span className={styles.state}>
                                {connected ? (
                                    <StatusPill kind="ok" data-testid={`catalog-connected-${entry.id}`}>
                                        {t('settingsPage.connectorsSettings.catalogConnected')}
                                    </StatusPill>
                                ) : (
                                    <span className={styles.connects} data-testid={`catalog-connects-${entry.id}`}>
                                        {entry.connects === 'key'
                                            ? t('settingsPage.connectorsSettings.catalogKey')
                                            : t('settingsPage.connectorsSettings.catalogNoKey')}
                                    </span>
                                )}
                            </span>
                        </button>
                    </GridCol>
                )
            })}
        </Grid>
    )
}
