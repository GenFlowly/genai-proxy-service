import { Icon } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import { ThemeMode, useTheme } from './ThemeContext'
import styles from './ThemeToggle.module.css'

const OPTIONS: { id: ThemeMode; icon: string; label: string }[] = [
    { id: 'light', icon: ICONS.SUN, label: 'Light theme' },
    { id: 'system', icon: ICONS.LAPTOP, label: 'System theme' },
    { id: 'dark', icon: ICONS.MOON, label: 'Dark theme' },
]

/** The navbar's light / system / dark switch, as in the web app's navbar. */
export default function ThemeToggle() {
    const { themeMode, setThemeMode } = useTheme()

    return (
        <div className={styles.toggle} role="group" aria-label="Theme" data-testid="theme-toggle">
            <div className={styles.slider} data-active={themeMode} />
            {OPTIONS.map((option) => (
                <button
                    key={option.id}
                    type="button"
                    className={`${styles.option} ${themeMode === option.id ? styles.active : ''}`}
                    onClick={() => setThemeMode(option.id)}
                    title={option.label}
                    aria-label={option.label}
                    aria-pressed={themeMode === option.id}
                    data-testid={`theme-toggle-${option.id}`}
                >
                    <Icon src={option.icon} size={12} />
                </button>
            ))}
        </div>
    )
}
