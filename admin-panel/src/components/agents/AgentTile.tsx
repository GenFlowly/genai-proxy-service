import { Fragment } from 'react'
import { Icon } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { agentCategory, categoryLabel } from '../../lib/agents'
import { shortDate } from '../../lib/format'
import { AgentResponse } from '../../models/requestAgents.models'
import { AgentPath, pathText } from './agentPath'
import styles from './AgentTile.module.css'

/** An action an agent serves, and whether it runs. */
export interface ServedAction {
    label: string
    on: boolean
}

interface AgentTileProps {
    agent: AgentResponse
    path: AgentPath
    served: ServedAction[]
    createdBy: string
    /** The foot's short facts: "JSON · gpt-5.4-nano", "max 8 rounds". */
    detail: string
    selected: boolean
    /** 📱 A collapsed tile: chips, name and the path as one line; tapping opens it. */
    collapsed?: boolean
    onSelect: () => void
}

const STEP_CLASS = {
    llm: styles.stepLlm,
    memory: styles.stepMemory,
    human: styles.stepHuman,
    flow: styles.stepFlow,
    other: styles.stepOther,
}

/**
 * One agent on the Agents page, as the board draws it: what it serves (or Unassigned) and its
 * category, its name, its steps with the tool loop marked, and who made it, its short facts and
 * when it last changed. A long name ends in an ellipsis; the full name is its tooltip.
 */
export default function AgentTile({ agent, path, served, createdBy, detail, selected, collapsed = false, onSelect }: AgentTileProps) {
    const date = shortDate(agent.updatedAt ?? agent.createdAt)
    return (
        <article
            className={`${styles.tile} ${selected ? styles.selected : ''} ${collapsed ? styles.collapsed : ''}`}
            onClick={onSelect}
            data-testid={`agent-tile-${agent.graphId}`}
            data-selected={selected}
        >
            <div className={styles.head}>
                {agent.isTemplate && <span className={`${styles.chip} ${styles.chipTemplate}`}>Template</span>}
                {agent.isDefault && <span className={`${styles.chip} ${styles.chipDefault}`}>Conversation default</span>}
                {served.map((action) => (
                    <span key={action.label} className={`${styles.chip} ${action.on ? styles.chipOk : styles.chipWarn}`}>
                        {action.on ? action.label : `${action.label} · off`}
                    </span>
                ))}
                {!(collapsed && served.length > 0) && <span className={styles.chip}>{categoryLabel(agentCategory(agent))}</span>}
                {!agent.isDefault && served.length === 0 && <span className={styles.chip}>Unassigned</span>}
                {collapsed && (
                    <>
                        <span className={styles.spacer} />
                        <Icon src={ICONS.ALT_ARROW_RIGHT} size={14} className={styles.expand} />
                    </>
                )}
            </div>
            <h3 className={styles.name}>
                <button
                    type="button"
                    className={styles.nameButton}
                    title={agent.name}
                    aria-pressed={selected}
                    onClick={(event) => {
                        event.stopPropagation()
                        onSelect()
                    }}
                >
                    {agent.name}
                </button>
            </h3>
            {collapsed ? (
                <div className={styles.foot}>
                    <span className={styles.pathLine}>{pathText(path)}</span>
                    {date && <><span aria-hidden="true">·</span><span>{date}</span></>}
                </div>
            ) : (
                <>
                    <div className={styles.path} data-testid="agent-tile-path">
                        {path.steps.map((step, index) => (
                            <Fragment key={step.id}>
                                {index === 1 && path.folded > 0 && (
                                    <>
                                        <span className={`${styles.step} ${styles.stepFolded}`}>+{path.folded}</span>
                                        <Icon src={ICONS.ALT_ARROW_RIGHT} size={12} className={styles.arrow} />
                                    </>
                                )}
                                <span className={`${styles.step} ${STEP_CLASS[step.kind]}`} title={step.title}>
                                    <span className={styles.stepTitle}>{step.title}</span>
                                    {step.loops && (
                                        <Icon src={ICONS.REFRESH} size={12} className={styles.loop} alt="Calls tools in a loop" data-testid="agent-tile-loop" />
                                    )}
                                </span>
                                <Icon src={ICONS.ALT_ARROW_RIGHT} size={12} className={styles.arrow} />
                            </Fragment>
                        ))}
                        <span className={`${styles.step} ${styles.stepEnd}`}>End</span>
                    </div>
                    <div className={styles.foot}>
                        <span>Created by: <b>{createdBy}</b></span>
                        {detail && <><span aria-hidden="true">·</span><span>{detail}</span></>}
                        {date && <><span aria-hidden="true">·</span><span>{date}</span></>}
                    </div>
                </>
            )}
        </article>
    )
}
