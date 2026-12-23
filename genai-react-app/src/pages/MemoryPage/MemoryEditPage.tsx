import React from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { DetailShell, detailStyles as styles } from '../../components/DetailPage/DetailParts'
import { useAuth } from '../../context/AuthContext'
import { useToast } from '../../context/ToastContext'
import { useResponsiveBreakpoints } from '../../hooks/useResponsiveBreakpoints'
import { reloadMemory } from '../../services/memoriesService'
import MemoryDraftEditor from './MemoryDraftEditor'
import { scopeTitle } from './memoryLabels'
import { memorySubPath, useMemoryPage } from './memoryDetail'

/**
 * Your draft of a memory on its own page (phones). `?version=N` restores an
 * older version into it.
 */
export default function MemoryEditPage(): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { isNarrow } = useResponsiveBreakpoints()
    const { getAccessTokenSilently } = useAuth()
    const { showToast } = useToast()
    const { params, detailQuery, memory, names, scope } = useMemoryPage()

    const asked = Number(params.get('version'))
    const restoreFrom = memory && asked && asked !== memory.version ? asked : undefined
    const detailPath = memory ? memorySubPath(memory.memoryId, '', scope) : '/memory'

    return (
        <DetailShell
            narrow={isNarrow}
            title={t('memoryPage.page.editTitle')}
            subtitle={scope ? scopeTitle(scope, names) : undefined}
            titleParts={[t('memoryPage.page.editTitle'), memory?.text, t('memoryPage.title')]}
            breadcrumbs={[
                { label: t('memoryPage.title'), onClick: () => navigate('/memory') },
                { label: t('memoryPage.page.title'), onClick: () => navigate(detailPath) },
                { label: t('memoryPage.page.editTitle') },
            ]}
            back={{ label: t('memoryPage.page.back'), to: detailPath }}
            data-testid="memory-edit-page"
        >
            {detailQuery.isPending && <div className={styles.state}>{t('memoryPage.list.loading')}</div>}
            {detailQuery.isError && <div className={styles.state}>{t('memoryPage.detail.loadFailed')}</div>}
            {memory && (
                <MemoryDraftEditor
                    memory={memory}
                    restoreFrom={restoreFrom}
                    onShowHistory={() => navigate(memorySubPath(memory.memoryId, '/history', scope))}
                    onClose={() => navigate(detailPath)}
                    onStale={() => { detailQuery.refetch() }}
                    onCommitted={async version => {
                        showToast(t('versionDraft.committed', { version }))
                        await reloadMemory(await getAccessTokenSilently(), memory.memoryId).catch(() => detailQuery.refetch())
                        navigate(detailPath, { replace: true })
                    }}
                />
            )}
        </DetailShell>
    )
}
