import React, { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { InputTextWithHint, PillButton, TextEditor } from '@genflowly/component-library'
import { DetailShell, detailStyles as styles } from '../../components/DetailPage/DetailParts'
import { useAuth } from '../../context/AuthContext'
import { ModerationError } from '../../services/moderationService'
import { useToast } from '../../context/ToastContext'
import { useResponsiveBreakpoints } from '../../hooks/useResponsiveBreakpoints'
import { createInstruction } from '../../services/instructionService'
import InstructionDraftEditor from './InstructionDraftEditor'
import { instructionPath, useInstructionPage } from './instructionDetail'

/**
 * Writing an instruction: a new one (`/instructions/new`), or your draft of
 * one (`/instructions/:id/edit`, `?version=N` to restore an older one into it).
 */
export default function InstructionEditPage({ isNew = false }: { isNew?: boolean }): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { isNarrow } = useResponsiveBreakpoints()
    const { getAccessTokenSilently, isAuthenticated, isInstructionsLoaded, loginWithRedirect } = useAuth()
    const { showToast } = useToast()
    const { instructionId, latest, shown, older, role, loading, refreshInstructions } = useInstructionPage()

    const [name, setName] = useState<string | null>(null)
    const [text, setText] = useState<string | null>(null)
    const [saving, setSaving] = useState(false)

    useEffect(() => {
        if (isNew && isInstructionsLoaded && !isAuthenticated) loginWithRedirect({ appState: { returnTo: window.location.pathname } })
    }, [isNew, isInstructionsLoaded, isAuthenticated, loginWithRedirect])

    useEffect(() => {
        if (!isNew && latest && role === 'VIEW') navigate(instructionPath(instructionId), { replace: true })
    }, [isNew, latest, role, instructionId, navigate])

    const currentName = name ?? ''
    const currentText = text ?? ''
    const detailPath = isNew ? '/instructions' : instructionPath(instructionId)

    const create = async () => {
        if (!currentText.trim()) return
        setSaving(true)
        try {
            const created = await createInstruction(await getAccessTokenSilently(), {
                instruction: currentText,
                instructionName: currentName || undefined,
            })
            showToast(t('instructionDetail.page.saved', { version: created.version }))
            navigate(instructionPath(created.id), { replace: true })
        } catch (error) {
            console.error('Failed to save instruction', error)
            showToast(error instanceof ModerationError ? t('moderation.saveRefusedByFilter') : t('instructionDetail.instructionDetailPage.saveFailedAlert'))
        } finally {
            setSaving(false)
        }
    }

    const title = isNew ? t('instructionDetail.page.newTitle') : t('instructionDetail.page.editTitle')

    return (
        <DetailShell
            narrow={isNarrow}
            title={title}
            subtitle={!isNew && latest ? latest.name : undefined}
            breadcrumbs={[
                { label: t('instructionDetail.instructionDetailPage.breadcrumbInstructions'), onClick: () => navigate('/instructions') },
                ...(!isNew && latest ? [{ label: latest.name, onClick: () => navigate(detailPath) }] : []),
                { label: title },
            ]}
            back={{ label: isNew ? t('instructionDetail.page.backToList') : t('instructionDetail.page.back'), to: detailPath }}
            data-testid="instruction-edit-page"
        >
            {!isNew && loading && <div className={styles.state}>{t('instructionDetail.page.loading')}</div>}
            {!isNew && latest && role !== 'VIEW' && (
                <InstructionDraftEditor
                    instruction={latest}
                    restoreFrom={older ? shown : undefined}
                    narrow={isNarrow}
                    onClose={() => navigate(detailPath)}
                    onStale={refreshInstructions}
                    onCommitted={version => {
                        showToast(t('versionDraft.committed', { version }))
                        refreshInstructions()
                        navigate(detailPath, { replace: true })
                    }}
                />
            )}
            {isNew && (
                <>
                    <InputTextWithHint
                        hint={t('instructionDetail.instructionDetailPage.nameHint')}
                        placeholder={t('instructionDetail.instructionDetailPage.namePlaceholder')}
                        value={currentName}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value)}
                    />
                    <TextEditor
                        id="instruction-edit-editor"
                        value={currentText}
                        onChange={setText}
                        disableCache
                        height={isNarrow ? '50vh' : '480px'}
                        fullWidth
                        data-testid="instruction-edit-text"
                    />
                    <div className={isNarrow ? styles.stickyActions : styles.desktopActions}>
                        <PillButton variant="secondary" label={t('instructionDetail.page.cancel')} onClick={() => navigate(detailPath)} disabled={saving} />
                        <PillButton
                            label={saving ? t('instructionDetail.instructionDetailPage.savingLabel') : t('instructionDetail.page.create')}
                            onClick={create}
                            disabled={saving || !currentText.trim()}
                            data-testid="instruction-save"
                        />
                    </div>
                </>
            )}
        </DetailShell>
    )
}
