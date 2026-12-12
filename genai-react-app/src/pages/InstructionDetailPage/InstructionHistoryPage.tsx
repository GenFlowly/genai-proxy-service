import React from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { DetailShell, detailStyles as styles } from '../../components/DetailPage/DetailParts'
import VersionHistory from '../../components/VersionHistory/VersionHistory'
import { useResponsiveBreakpoints } from '../../hooks/useResponsiveBreakpoints'
import { instructionPath, useInstructionPage } from './instructionDetail'

/** An instruction's versions on their own page: compare any two, restore one into your draft. */
export default function InstructionHistoryPage(): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { isNarrow } = useResponsiveBreakpoints()
    const { instructionId, latest, role, loading } = useInstructionPage()
    const detailPath = instructionPath(instructionId)

    return (
        <DetailShell
            narrow={isNarrow}
            title={t('instructionDetail.page.versions')}
            subtitle={latest?.name}
            breadcrumbs={[
                { label: t('instructionDetail.instructionDetailPage.breadcrumbInstructions'), onClick: () => navigate('/instructions') },
                { label: latest?.name || t('instructionDetail.page.title'), onClick: () => navigate(detailPath) },
                { label: t('instructionDetail.page.versions') },
            ]}
            back={{ label: t('instructionDetail.page.back'), to: detailPath }}
            data-testid="instruction-history-page"
        >
            {loading && <div className={styles.state}>{t('instructionDetail.page.loading')}</div>}
            {latest && (
                <VersionHistory
                    type="instructions"
                    entityId={instructionId}
                    editable={role !== 'VIEW'}
                    onRestored={() => navigate(instructionPath(instructionId, '/edit'))}
                    onOpenDraft={() => navigate(instructionPath(instructionId, '/edit'))}
                    viewPath={version => instructionPath(instructionId, '', { version: String(version) })}
                />
            )}
        </DetailShell>
    )
}
